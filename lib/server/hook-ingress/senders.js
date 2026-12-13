// Per-sender verification for /hooks (GST-2134 PR 2). Each hook names how its
// sender proves itself: the shared webhook token (the default), a provider
// signature over the exact bytes sent (Circleback, Quo, Verkada, Standard
// Webhooks) or a token AlphaClaw minted for that hook alone. Moving a hook to
// a signed mode keeps the shared token working until the gateway has admitted
// one signed delivery, then for a fixed 24 hours; after that only a human
// reopens it. Policy lives in alphaclaw.json hooksIngress.hooks, secrets in
// <root>/hook-ingress/secrets.json, and a mismatch between them refuses the
// hook instead of reverting it to the shared token.
const crypto = require("crypto");
const fs = require("fs");
const { credentialMatches, hashHookToken, ownTokenMatches } = require("./verify");
const { timingSafeStringEqual } = require("../utils/timing-safe");
const { kSignedPresets, validateSecret, verifySignedDelivery } = require("./signatures");
const { assertHooksPolicyWritable, kHooksPolicyVersion, readHooksPolicy, readSecrets, setHookSecret, updateHooksPolicy } = require("./policy");

const kSignedOverlapMs = 24 * 60 * 60 * 1000;
const kNoticeIntervalMs = 60 * 60 * 1000;
const kInFlightRetryAfterSeconds = 5;
const kMaxIdempotencyKeyLength = 256;
const kSignedSet = new Set(kSignedPresets);
const kSenderSecretPresets = new Set(["standard_webhooks", "circleback", "quo", "agentphone"]);
const kGeneratedSecretPresets = new Set(["verkada", "per_hook_token"]);
const kMaxSigningKeys = 8;
const kReplayTtlMs = Object.freeze({
  standard_webhooks: 7 * 24 * 60 * 60 * 1000,
  quo: 7 * 24 * 60 * 60 * 1000,
  quo_legacy: 60 * 60 * 1000,
  verkada: 60 * 60 * 1000,
  agentphone: 24 * 60 * 60 * 1000,
  circleback: 30 * 24 * 60 * 60 * 1000,
});
const kSignatureHeaderByPreset = Object.freeze({
  standard_webhooks: ["webhook-signature"],
  quo: ["webhook-signature", "openphone-signature"],
  circleback: ["x-signature"],
  verkada: ["verkada-signature"],
  agentphone: ["x-webhook-signature"],
});
const kPresets = Object.freeze([
  { id: "token", label: "Shared webhook token (today)", secretSource: "none", help: "Every hook takes the same WEBHOOK_TOKEN, usually in ?token=." },
  { id: "circleback", label: "Circleback", secretSource: "sender", help: "Paste the automation's signing secret from Circleback." },
  { id: "quo", label: "Quo", secretSource: "sender", help: "Paste the webhook's signing secret from Quo Settings > Webhooks. Each Quo webhook has its own key: save one here, then add the others under Signing keys." },
  { id: "verkada", label: "Verkada", secretSource: "either", help: "Generate a secret here and type it into the Verkada webhook, or paste the shared secret your Verkada webhooks already use." },
  { id: "agentphone", label: "AgentPhone", secretSource: "sender", help: "Paste the secret AgentPhone returned when you created or last updated the webhook (POST /v1/webhooks or the agent's webhook). Updating the webhook can change it, so paste the new one each time." },
  { id: "standard_webhooks", label: "Standard Webhooks", secretSource: "sender", help: "For any sender that signs with the Standard Webhooks scheme (a whsec_ secret)." },
  { id: "per_hook_token", label: "Own token for this hook", secretSource: "alphaclaw", help: "Generate a token only this hook accepts, for senders that cannot sign." },
]);
const kPresetIds = new Set(kPresets.map((preset) => preset.id));
const kRequestFieldPattern = /\b(headers|query|searchParams)\b/;

const headerValue = (headers, name) => {
  const value = headers?.[name];
  return Array.isArray(value) ? value.join(",") : String(value || "");
};

const httpError = (status, message) => Object.assign(new Error(message), { status });

// A signed hook holds its first key in `secret` and any more in
// `extraSecrets`, for a sender that signs each of its webhooks with its own
// key (Quo gives every webhook one, and each event type needs its own
// webhook). An older AlphaClaw reading the entry still verifies with key 1.
// Each key has a stable id (key 1 of an older entry is "primary"), so a
// removal names the key itself and a stale page cannot revoke another one.
const signingKeys = (entry) => [
  { id: entry?.keyId || "primary", secret: entry?.secret, addedAt: entry?.createdAt || null },
  ...(Array.isArray(entry?.extraSecrets) ? entry.extraSecrets : []),
].filter((key) => typeof key?.secret === "string" && key.secret);

const withSigningKeys = (entry, keys) => {
  const { generation, secret, createdAt, extraSecrets, keyId, ...rest } = entry;
  const [first, ...more] = keys;
  return {
    ...rest,
    secret: first.secret,
    keyId: first.id,
    createdAt: first.addedAt,
    ...(more.length ? { extraSecrets: more } : {}),
  };
};

const newKeyId = () => crypto.randomBytes(6).toString("hex");

// The same Quo key with or without its whsec_ prefix is one key.
const sameKey = (mode, a, b) => {
  const bare = (value) => (mode === "quo" && value.startsWith("whsec_") ? value.slice("whsec_".length) : value);
  return timingSafeStringEqual(bare(a), bare(b));
};

const createSenderVerification = ({
  fsModule = fs,
  openclawDir,
  rootDir,
  hasReplayKey = () => false,
  recordReplayKey = () => {},
  deleteReplayKeysByHook = () => 0,
  clearAliasConfirmation = () => 0,
  countAuthMethods = () => ({}),
  listHookNames = () => [],
  getHookSources = () => [],
  getHookUrl = (name) => "/hooks/" + name,
  sendNotice = () => {},
  webhooksUrl = () => "the Webhooks page",
  nowMs = () => Date.now(),
  logger = console,
} = {}) => {
  const pending = new Set();
  const lastNoticeAt = new Map();
  const alerts = new Map();
  const isoAt = (ms) => new Date(ms).toISOString();

  const alert = (hookName, reason, message) => {
    const now = nowMs();
    alerts.set(hookName, { reason, message, at: isoAt(now) });
    const key = hookName + "|" + reason;
    if (now - (lastNoticeAt.get(key) ?? -Infinity) < kNoticeIntervalMs) return;
    lastNoticeAt.set(key, now);
    while (lastNoticeAt.size > 1000) lastNoticeAt.delete(lastNoticeAt.keys().next().value);
    sendNotice(message + " " + webhooksUrl(), "hook-ingress-" + hookName + "-" + reason + "-" + Math.floor(now / kNoticeIntervalMs));
  };

  // { mode, entry, secret } or { failClosed: reason }. Without a readable
  // policy, a hook is on the shared token only when no secret was ever
  // written for it (a signed mode always writes its secret first).
  const resolveHookMode = (hookName) => {
    const policy = readHooksPolicy({ fsModule, openclawDir });
    const secrets = readSecrets({ fsModule, rootDir });
    const secretEntry = secrets.unreadable ? null : secrets.secrets.hooks[hookName] || null;
    if (policy.unreadable) {
      if (secrets.missing || (!secrets.unreadable && !secretEntry)) return { mode: "token", entry: null };
      return { failClosed: "policy_unreadable" };
    }
    const entry = policy.hooks[hookName] || null;
    if (!entry) {
      if (secrets.unreadable || secretEntry) return { failClosed: "policy_missing" };
      return { mode: "token", entry: null };
    }
    const mode = String(entry.mode || "");
    if (mode === "token") return secretEntry ? { failClosed: "policy_secret_mismatch" } : { mode, entry };
    if (!kSignedSet.has(mode) && mode !== "per_hook_token") return { failClosed: "policy_unknown_mode" };
    if (secrets.unreadable) return { failClosed: "secrets_unreadable" };
    if (!secretEntry || secretEntry.preset !== mode || Number(secretEntry.generation) !== Number(entry.generation)) {
      return { failClosed: "secret_missing" };
    }
    return { mode, entry, secret: secretEntry };
  };

  const sharedWindow = (entry, now = nowMs()) => {
    if (!entry?.firstAdmittedAt) return { state: "waiting", open: true, closesAtMs: null };
    const closesAtMs = Date.parse(String(entry.closesAt || ""));
    if (Number.isFinite(closesAtMs) && now < closesAtMs) return { state: "overlap", open: true, closesAtMs };
    return { state: "closed", open: false, closesAtMs: Number.isFinite(closesAtMs) ? closesAtMs : null };
  };

  const recordFirstAdmitted = (hookName, generation) => {
    try {
      updateHooksPolicy({
        fsModule,
        openclawDir,
        mutate: (policy) => {
          const entry = policy.hooks[hookName];
          if (!entry || entry.firstAdmittedAt || Number(entry.generation) !== Number(generation)) return policy;
          const now = nowMs();
          policy.hooks[hookName] = { ...entry, firstAdmittedAt: isoAt(now), closesAt: isoAt(now + kSignedOverlapMs) };
          return policy;
        },
      });
    } catch (err) {
      logger.warn?.("[hooks] could not record the first verified delivery for /hooks/" + hookName + ": " + err.message);
    }
  };

  const refuse = (status, reason, error, detail, extra = {}) => ({ ok: false, status, reason, error, detail, ...extra });

  const sharedTokenVerdict = (hookName, entry) => {
    const window = sharedWindow(entry);
    if (window.state === "waiting") return { ok: true, authMethod: "shared_token" };
    if (window.open) {
      alert(hookName, "migration_not_finished",
        "/hooks/" + hookName + " still received a delivery with the shared webhook token after its sender started verifying. The shared token stops working on it at " +
          isoAt(window.closesAtMs) + "; check the sender's settings in");
      return { ok: true, authMethod: "shared_token" };
    }
    alert(hookName, "shared_token_after_close",
      "AlphaClaw refused a delivery to /hooks/" + hookName + " with the shared webhook token: this hook now takes only verified deliveries. If that sender is real, move it or reopen the shared token in");
    return refuse(401, "shared_token_retired", "Unauthorized", "the shared token no longer works on /hooks/" + hookName);
  };

  // Called for every non-built-in delivery. Returns a verdict, or null to fall
  // through to the shared credential failure path.
  const authenticateSender = ({ hookName, headers, rawBody, presented, credential, takeFailure }) => {
    const resolved = resolveHookMode(hookName);
    if (resolved.failClosed) {
      alert(hookName, resolved.failClosed,
        "AlphaClaw refused deliveries to /hooks/" + hookName + " because its sender verification settings or secret cannot be read (" +
          resolved.failClosed + "). Set it up again in");
      return refuse(503, "hook_policy_" + resolved.failClosed, "Service Unavailable", "the hook's sender verification cannot be read, so AlphaClaw refuses it");
    }
    const { mode, entry, secret } = resolved;
    if (mode === "token") {
      if (!credential.ok) return { ok: true, authMethod: "unchecked" };
      if (presented && credentialMatches(presented, credential.value)) return { ok: true, authMethod: "shared_token" };
      return null;
    }
    if (!credential.ok) {
      return refuse(503, "credential_unresolved", "Service Unavailable", "AlphaClaw cannot read the gateway's hook credential, so it cannot forward a verified delivery");
    }
    const authorization = "Bearer " + credential.value;
    const generation = entry.generation;
    const onAdmitted = entry.firstAdmittedAt ? null : () => recordFirstAdmitted(hookName, generation);
    const reject = (status, reason, detail) => {
      alert(hookName, "rejected",
        "AlphaClaw refused a delivery to /hooks/" + hookName + " (" + reason + "): it did not verify as " + mode + ". If the sender is real, check its secret in");
      const failure = takeFailure();
      if (failure.limited) {
        return refuse(429, "throttled", "Too Many Requests", "too many failed credentials from this client", { retryAfterSeconds: failure.retryAfterSeconds });
      }
      return refuse(status, reason, status === 415 ? "Unsupported Media Type" : "Unauthorized", detail);
    };
    if (mode === "per_hook_token") {
      if (presented && ownTokenMatches(presented, secret.tokenSha256)) {
        return { ok: true, authMethod: "per_hook_token", authorization, onAdmitted };
      }
      if (presented && credentialMatches(presented, credential.value)) return sharedTokenVerdict(hookName, entry);
      if (!presented) return null;
      return reject(401, "bad_credential", "the credential does not match");
    }
    const signatureSent = kSignatureHeaderByPreset[mode].some((name) => headerValue(headers, name));
    if (!signatureSent) {
      if (presented && credentialMatches(presented, credential.value)) return sharedTokenVerdict(hookName, entry);
      return reject(401, "missing_signature", "the delivery carries no " + mode + " signature");
    }
    const encoding = headerValue(headers, "content-encoding").trim().toLowerCase();
    if (encoding && encoding !== "identity") {
      return reject(415, "compressed_body", "a signed delivery must be sent uncompressed");
    }
    const keys = signingKeys(secret);
    const now = nowMs();
    const results = keys.map((key) => verifySignedDelivery({ preset: mode, secret: key.secret, rawBody, headers, nowMs: now }));
    const keyIndex = results.findIndex((result) => result.ok) + 1;
    if (!keyIndex) {
      const reason = (results.find((result) => result.reason === "stale_timestamp") || results[0] || { reason: "no_secret" }).reason;
      return reject(401, reason, "the signature did not verify (" + reason + ")");
    }
    const verified = results[keyIndex - 1];
    if (keys.length > 1) logger.log?.("[hooks] /hooks/" + hookName + " delivery verified with signing key " + keyIndex + " of " + keys.length);
    // Two senders on one hook may reuse a delivery id (Standard Webhooks ids
    // are unique per sender only), so a hook with several keys keeps each
    // key's deliveries apart.
    const replayKey = keys.length > 1 ? keys[keyIndex - 1].id + ":" + verified.replayKey : verified.replayKey;
    const replayTag = mode + ":" + replayKey;
    return {
      ok: true,
      authMethod: "signed",
      authKey: keyIndex,
      authorization,
      onAdmitted,
      signed: {
        preset: mode,
        scheme: verified.scheme,
        replayKey,
        deliveryId: verified.deliveryId || null,
        signedHeaders: verified.signedHeaders || {},
        idempotencyKey: replayTag.length <= kMaxIdempotencyKeyLength
          ? replayTag
          : mode + ":" + crypto.createHash("sha256").update(replayKey).digest("hex"),
      },
    };
  };

  // Bounded replay suppression with at-least-once delivery: a key is stored
  // only after the gateway's 2xx, a concurrent duplicate waits (409), and a
  // crash between the 2xx and the insert can let one retry through again.
  const beginSignedDelivery = (hookName, signed) => {
    const key = hookName + "\n" + signed.replayKey;
    if (pending.has(key)) return { status: "in_flight", retryAfterSeconds: kInFlightRetryAfterSeconds };
    try {
      if (hasReplayKey(hookName, signed.replayKey, nowMs())) return { status: "duplicate" };
    } catch (err) {
      logger.warn?.("[hooks] replay check failed for /hooks/" + hookName + ": " + err.message);
    }
    pending.add(key);
    let settled = false;
    return {
      status: "ok",
      settle: (accepted) => {
        if (settled) return;
        settled = true;
        pending.delete(key);
        if (!accepted) return;
        try {
          const now = nowMs();
          recordReplayKey(hookName, signed.replayKey, now + (kReplayTtlMs[signed.scheme] || kReplayTtlMs[signed.preset] || kReplayTtlMs.circleback), now);
        } catch (err) {
          logger.warn?.("[hooks] could not store the replay key for /hooks/" + hookName + ": " + err.message);
        }
      },
    };
  };

  const ingressStatus = (hookName) => {
    const policy = readHooksPolicy({ fsModule, openclawDir });
    const resolved = resolveHookMode(hookName);
    const entry = policy.unreadable ? null : policy.hooks[hookName] || null;
    const preset = String(entry?.mode || "token");
    const window = sharedWindow(entry);
    let state = "token";
    if (resolved.failClosed) state = "misconfigured";
    else if (preset !== "token") state = window.state;
    let counts = {};
    try {
      counts = countAuthMethods(hookName) || {};
    } catch {}
    let sources = [];
    try {
      sources = getHookSources(hookName) || [];
    } catch {}
    const misconfigured = resolved.failClosed
      ? { reason: resolved.failClosed, message: "This hook's verification settings or secret cannot be read, so AlphaClaw refuses its deliveries. Set it up again below.", at: null }
      : null;
    const keys = resolved.secret && kSignedSet.has(resolved.mode) ? signingKeys(resolved.secret) : [];
    return {
      preset,
      hasSecret: !!resolved.secret,
      signingKeys: keys.map((key, index) => ({ id: key.id, index: index + 1, addedAt: key.addedAt || null })),
      maxSigningKeys: kMaxSigningKeys,
      state,
      firstAdmittedAt: entry?.firstAdmittedAt || null,
      closesAt: entry?.closesAt || null,
      closedAt: state === "closed" ? entry?.closesAt || null : null,
      sharedTokenAccepted: !resolved.failClosed && (preset === "token" || window.open),
      signedUrl: getHookUrl(hookName),
      counts: Object.fromEntries(["signed", "shared_token", "per_hook_token", "rejected"].map((kind) => [kind, counts[kind] || 0])),
      alert: alerts.get(hookName) || misconfigured,
      readsRequestFields: sources.some((text) => kRequestFieldPattern.test(String(text || ""))),
      presets: kPresets,
    };
  };

  const assertHook = (hookName) => {
    if (!listHookNames().includes(hookName)) throw httpError(404, "Webhook not found");
  };

  // On the shared token, the agent can read and rotate the hook's OAuth alias,
  // so a person's confirmation does not survive it. A hook leaving the shared
  // token drops any confirmation it still has (one an older version kept)
  // before its new secret is written, so a failed clear changes nothing. A
  // policy that cannot be read counts as the shared token: clearing errs safe.
  const clearConfirmationIfLeavingToken = (hookName) => {
    const policy = readHooksPolicy({ fsModule, openclawDir });
    const previous = policy.unreadable ? null : policy.hooks[hookName];
    if (!previous || previous.mode === "token") clearAliasConfirmation(hookName);
  };

  // Back on the shared token, the confirmation is cleared first: if that
  // fails, the hook stays where it was.
  const writeMode = (hookName, mode, generation) => {
    if (mode === "token") clearAliasConfirmation(hookName);
    return updateHooksPolicy({
      fsModule,
      openclawDir,
      mutate: (policy) => {
        const previous = policy.hooks[hookName];
        const keepsWindow = previous && previous.mode !== "token" && previous.firstAdmittedAt;
        policy.hooks[hookName] = mode === "token"
          ? { mode: "token", changedAt: isoAt(nowMs()) }
          : {
              mode,
              generation,
              changedAt: isoAt(nowMs()),
              firstAdmittedAt: keepsWindow ? previous.firstAdmittedAt : null,
              closesAt: keepsWindow ? previous.closesAt || null : null,
            };
        return policy;
      },
    });
  };

  // A new first key for a signed hook. On the same method the hook's other
  // keys stay, so replacing key 1 never cuts off the senders of keys 2..n.
  const replacedFirstKey = (hookName, mode, value) => {
    const now = isoAt(nowMs());
    const resolved = resolveHookMode(hookName);
    const first = { id: newKeyId(), secret: value, addedAt: now };
    if (resolved.failClosed || resolved.mode !== mode || !resolved.secret) {
      return withSigningKeys({ preset: mode }, [first]);
    }
    const others = signingKeys(resolved.secret).slice(1).filter((key) => !sameKey(mode, key.secret, value));
    return withSigningKeys(resolved.secret, [first, ...others]);
  };

  // The secret is written first, then the policy names the mode, so a failed
  // second write refuses the hook (the old mode no longer matches its secret)
  // until it is saved again; it never falls back to the shared token. A new
  // secret on a hook that already moved keeps its shared-token window: only
  // reopen gives the shared token back.
  const setIngress = (hookName, { preset, secret } = {}) => {
    assertHook(hookName);
    const mode = String(preset || "");
    if (!kPresetIds.has(mode)) throw httpError(400, "Unknown verification method");
    if (mode === "token") {
      writeMode(hookName, "token");
      setHookSecret({ fsModule, rootDir, name: hookName, entry: null });
      alerts.delete(hookName);
      return ingressStatus(hookName);
    }
    if (mode === "per_hook_token") throw httpError(400, "Generate the token for this method instead");
    const checked = validateSecret(mode, String(secret || ""));
    if (!checked.ok) throw httpError(400, "That signing secret is not valid for " + mode + " (" + checked.reason + ")");
    clearConfirmationIfLeavingToken(hookName);
    const generation = setHookSecret({ fsModule, rootDir, name: hookName, entry: replacedFirstKey(hookName, mode, String(secret)) });
    writeMode(hookName, mode, generation);
    alerts.delete(hookName);
    return ingressStatus(hookName);
  };

  const generateSecret = (hookName, { preset } = {}) => {
    assertHook(hookName);
    const mode = String(preset || "");
    if (!kGeneratedSecretPresets.has(mode)) throw httpError(400, "AlphaClaw generates secrets only for Verkada and own-token hooks");
    const value = crypto.randomBytes(32).toString("base64url");
    const entry = mode === "per_hook_token"
      ? { preset: mode, tokenSha256: hashHookToken(value), createdAt: isoAt(nowMs()) }
      : replacedFirstKey(hookName, mode, value);
    clearConfirmationIfLeavingToken(hookName);
    const generation = setHookSecret({ fsModule, rootDir, name: hookName, entry });
    writeMode(hookName, mode, generation);
    alerts.delete(hookName);
    return { secret: value, ingress: ingressStatus(hookName) };
  };

  // More keys for the hook's current signed method. A new key keeps the
  // shared-token window as it is, like a replaced secret.
  const signedEntryFor = (hookName) => {
    assertHook(hookName);
    const resolved = resolveHookMode(hookName);
    if (resolved.failClosed) throw httpError(503, "This hook's verification settings or secret cannot be read (" + resolved.failClosed + ")");
    if (!kSignedSet.has(resolved.mode)) throw httpError(409, "Only a hook that verifies a sender signature takes more signing keys");
    return resolved;
  };

  const saveSigningKeys = (hookName, resolved, keys) => {
    const generation = setHookSecret({ fsModule, rootDir, name: hookName, entry: withSigningKeys(resolved.secret, keys) });
    writeMode(hookName, resolved.mode, generation);
    alerts.delete(hookName);
    return ingressStatus(hookName);
  };

  const addSigningKey = (hookName, { secret } = {}) => {
    const resolved = signedEntryFor(hookName);
    const value = String(secret || "");
    const checked = validateSecret(resolved.mode, value);
    if (!checked.ok) throw httpError(400, "That signing secret is not valid for " + resolved.mode + " (" + checked.reason + ")");
    const keys = signingKeys(resolved.secret);
    if (keys.some((key) => sameKey(resolved.mode, key.secret, value))) throw httpError(409, "This hook already has that signing key");
    if (keys.length >= kMaxSigningKeys) throw httpError(409, "A hook takes at most " + kMaxSigningKeys + " signing keys");
    return saveSigningKeys(hookName, resolved, [...keys, { id: newKeyId(), secret: value, addedAt: isoAt(nowMs()) }]);
  };

  const removeSigningKey = (hookName, keyId) => {
    const resolved = signedEntryFor(hookName);
    const keys = signingKeys(resolved.secret);
    const id = String(keyId || "");
    if (!keys.some((key) => key.id === id)) throw httpError(409, "That signing key is no longer on this hook; reload to see its keys");
    if (keys.length === 1) throw httpError(409, "This is the hook's only signing key; choose another method to remove it");
    return saveSigningKeys(hookName, resolved, keys.filter((key) => key.id !== id));
  };

  // Undo after the overlap closed: the shared token works for another 24 h.
  const reopen = (hookName) => {
    assertHook(hookName);
    updateHooksPolicy({
      fsModule,
      openclawDir,
      mutate: (policy) => {
        const entry = policy.hooks[hookName];
        if (!entry || entry.mode === "token") throw httpError(409, "This hook already takes the shared token");
        if (!entry.firstAdmittedAt) throw httpError(409, "The shared token still works on this hook");
        const now = nowMs();
        policy.hooks[hookName] = { ...entry, closesAt: isoAt(now + kSignedOverlapMs), reopenedAt: isoAt(now) };
        return policy;
      },
    });
    alerts.delete(hookName);
    return ingressStatus(hookName);
  };

  // Hook deleted or (re)created: its policy, secret and replay keys go. A
  // created hook (GST-2134 PR 3) takes its own token from the start, with the
  // shared token already closed on it; the token is returned once.
  const resetHook = (hookName, { created = false } = {}) => {
    try {
      deleteReplayKeysByHook(hookName);
    } catch {}
    alerts.delete(hookName);
    if (!created) {
      updateHooksPolicy({
        fsModule,
        openclawDir,
        mutate: (policy) => {
          delete policy.hooks[hookName];
          return policy;
        },
      });
      setHookSecret({ fsModule, rootDir, name: hookName, entry: null });
      return null;
    }
    const token = crypto.randomBytes(32).toString("base64url");
    const generation = setHookSecret({
      fsModule,
      rootDir,
      name: hookName,
      entry: { preset: "per_hook_token", tokenSha256: hashHookToken(token), createdAt: isoAt(nowMs()) },
    });
    updateHooksPolicy({
      fsModule,
      openclawDir,
      mutate: (policy) => {
        const now = isoAt(nowMs());
        policy.hooks[hookName] = { mode: "per_hook_token", generation, changedAt: now, firstAdmittedAt: now, closesAt: now };
        return policy;
      },
    });
    return token;
  };

  // A hook AlphaClaw itself delivers to (Gmail push through gog serve): its own
  // token, kept in the secrets file so the sender can be started again, and
  // minted once. Moving it keeps the shared token working until its first
  // own-token delivery the gateway admits, then for 24 h, like any other move.
  const ensureInternalHookToken = (hookName) => {
    const resolved = resolveHookMode(hookName);
    if (resolved.failClosed) throw httpError(503, "The " + hookName + " hook's verification settings cannot be read (" + resolved.failClosed + ")");
    if (resolved.mode === "per_hook_token" && resolved.secret?.token && ownTokenMatches(resolved.secret.token, resolved.secret.tokenSha256)) {
      return resolved.secret.token;
    }
    const token = crypto.randomBytes(32).toString("base64url");
    clearConfirmationIfLeavingToken(hookName);
    const generation = setHookSecret({
      fsModule,
      rootDir,
      name: hookName,
      entry: { preset: "per_hook_token", tokenSha256: hashHookToken(token), token, createdAt: isoAt(nowMs()) },
    });
    writeMode(hookName, "per_hook_token", generation);
    logger.log?.("[hooks] /hooks/" + hookName + " now takes its own token; the shared token stops working on it 24 h after its first delivery with it");
    return token;
  };

  // An OAuth callback alias skips sender verification, so it delivers to a hook
  // off the shared token only when a person made or rotated it while the hook
  // was verifying (GST-2134 PR 3). Returns null when the alias may deliver.
  const authorizeAlias = (hookName, { ownerConfirmed = false } = {}) => {
    const resolved = resolveHookMode(hookName);
    if (resolved.failClosed) {
      return refuse(503, "hook_policy_" + resolved.failClosed, "Service Unavailable", "the hook's sender verification cannot be read, so AlphaClaw refuses it");
    }
    if (resolved.mode === "token" || ownerConfirmed) return null;
    alert(hookName, "alias_unconfirmed",
      "AlphaClaw refused an OAuth callback to /hooks/" + hookName + ": this hook verifies its sender, and its callback URL was made before that or by the agent. Rotate the callback URL once in");
    return refuse(403, "alias_unconfirmed", "Forbidden", "this hook verifies its sender; a person must rotate its OAuth callback URL first");
  };

  // Once per box: every existing hook gets an explicit shared-token entry, so
  // a later missing entry with a secret behind it is refused, never reverted.
  const runHooksPolicyMigration = () => {
    const policy = readHooksPolicy({ fsModule, openclawDir });
    if (policy.unreadable) {
      logger.warn?.("[hooks] sender policy migration skipped: alphaclaw.json is unreadable");
      return { ran: false, reason: "policy_unreadable" };
    }
    if (policy.version >= kHooksPolicyVersion) return { ran: false, reason: "already_ran" };
    let names = [];
    try {
      names = listHookNames();
    } catch {}
    try {
      updateHooksPolicy({
        fsModule,
        openclawDir,
        mutate: (current) => {
          if (current.version >= kHooksPolicyVersion) return current;
          for (const name of names) {
            if (!current.hooks[name]) current.hooks[name] = { mode: "token", changedAt: isoAt(nowMs()) };
          }
          return { ...current, version: kHooksPolicyVersion };
        },
      });
    } catch (err) {
      logger.warn?.("[hooks] sender policy migration failed: " + err.message);
      return { ran: false, reason: "write_failed" };
    }
    return { ran: true, hooks: names.length };
  };

  const assertWritable = () =>
    assertHooksPolicyWritable({ fsModule, openclawDir, rootDir });

  return {
    addSigningKey,
    assertWritable,
    authenticateSender,
    authorizeAlias,
    ensureInternalHookToken,
    beginSignedDelivery,
    generateSecret,
    ingressStatus,
    removeSigningKey,
    reopen,
    resetHook,
    runHooksPolicyMigration,
    setIngress,
  };
};

module.exports = { createSenderVerification, kMaxSigningKeys, kSignedOverlapMs };
