const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { kOpenclawManagedDir } = require("./constants");
const { getProcessBootId } = require("./boot-id");
const { writeFileAtomic } = require("./utils/safe-file");
const { sanitizeRequestedBy, sanitizeExecutedBy } = require("./restart-attribution");

const kRestartIntentSchemaVersion = 2;
const kRestartIntentFileName = "alphaclaw-restart-intent.json";
const kRestartIntentFilePath = path.join(kOpenclawManagedDir, kRestartIntentFileName);
const kMaxActiveAliases = 64;
const kMaxTerminalReceipts = 32;
const kTerminalReceiptRetentionMs = 24 * 60 * 60 * 1000;
const kStoreMode = 0o600;

const kIntentModes = new Set(["idle", "at", "now"]);
const kIntentStates = new Set([
  "waiting",
  "committed",
  "suspended_failed",
  "prelaunch_refused",
]);
const kTerminalStatuses = new Set([
  "succeeded",
  "failed",
  "interrupted",
  "cancelled",
  "superseded",
  "applied_by_other",
]);

class RestartIntentStoreUnreadableError extends Error {
  constructor(message, { filePath = null, cause = null } = {}) {
    super(message);
    this.name = "RestartIntentStoreUnreadableError";
    this.code = "RESTART_INTENT_UNREADABLE";
    this.filePath = filePath;
    if (cause) this.cause = cause;
  }
}

const canonicalJson = (value) => {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value ?? null);
};

const sha256Hex = (value) =>
  crypto.createHash("sha256").update(String(value ?? "")).digest("hex");

const hashIdempotencyKey = (key) => sha256Hex(String(key || ""));

const computeRequestDigest = ({ when = "idle", force = false, quietMinutes = null, at = null } = {}) =>
  sha256Hex(
    canonicalJson({
      when: String(when || "idle"),
      force: force === true,
      quietMinutes: Number.isFinite(quietMinutes) ? Number(quietMinutes) : null,
      at: Number.isFinite(at) ? Number(at) : null,
    }),
  );

const isValidAlias = (alias) =>
  Boolean(
    alias &&
      typeof alias === "object" &&
      !Array.isArray(alias) &&
      typeof alias.principal === "string" &&
      alias.principal.length > 0 &&
      (alias.keyHash === null || typeof alias.keyHash === "string") &&
      (alias.confirmId === null || alias.confirmId === undefined || typeof alias.confirmId === "string") &&
      (alias.requestDigest === null || alias.requestDigest === undefined || typeof alias.requestDigest === "string"),
  );

const isValidActiveIntent = (intent) => {
  if (intent === null) return true;
  if (!intent || typeof intent !== "object" || Array.isArray(intent)) return false;
  if (!kIntentModes.has(intent.mode)) return false;
  if (!kIntentStates.has(intent.state)) return false;
  if (typeof intent.queueId !== "string" || !intent.queueId.trim()) return false;
  if (!Number.isFinite(Number(intent.queuedAt))) return false;
  if (intent.mode === "at" && (!Number.isFinite(Number(intent.at)) || Number(intent.at) <= 0)) {
    return false;
  }
  if (!Array.isArray(intent.activeAliases) || !intent.activeAliases.every(isValidAlias)) {
    return false;
  }
  return true;
};

const isValidTerminalReceipt = (receipt) =>
  Boolean(
    receipt &&
      typeof receipt === "object" &&
      !Array.isArray(receipt) &&
      typeof receipt.queueId === "string" &&
      receipt.queueId.trim() &&
      kTerminalStatuses.has(receipt.status) &&
      Number.isFinite(Number(receipt.completedAt)) &&
      Array.isArray(receipt.aliases) &&
      receipt.aliases.every(isValidAlias),
  );

const isRestartIntentDocument = (parsed) => {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
  if (parsed.schemaVersion !== kRestartIntentSchemaVersion) return false;
  if (!Number.isInteger(parsed.intentGeneration) || parsed.intentGeneration < 0) return false;
  if (!isValidActiveIntent(parsed.activeIntent)) return false;
  if (!Array.isArray(parsed.terminalReceipts)) return false;
  if (!parsed.terminalReceipts.every(isValidTerminalReceipt)) return false;
  if (
    parsed.lastVerifiedLaunch !== undefined &&
    parsed.lastVerifiedLaunch !== null &&
    (typeof parsed.lastVerifiedLaunch !== "object" || Array.isArray(parsed.lastVerifiedLaunch))
  ) {
    return false;
  }
  return true;
};

const cloneDoc = (doc) => JSON.parse(JSON.stringify(doc));

const createEmptyDoc = (bootId) => ({
  schemaVersion: kRestartIntentSchemaVersion,
  bootId: String(bootId || ""),
  intentGeneration: 0,
  activeIntent: null,
  terminalReceipts: [],
  lastVerifiedLaunch: null,
});

const mintQueueId = () => `rq_${crypto.randomBytes(10).toString("hex")}`;

const createRestartIntentStore = ({
  managedDir = kOpenclawManagedDir,
  intentFilePath = null,
  legacyScheduleFilePath = null,
  fsModule = fs,
  now = () => Date.now(),
  getBootId = () => getProcessBootId(),
  logger = console,
} = {}) => {
  const filePath = intentFilePath || path.join(managedDir, kRestartIntentFileName);
  const bootId = String(getBootId());
  let loaded = false;
  let doc = createEmptyDoc(bootId);
  let stateChangeListeners = new Set();

  const notifyChange = () => {
    for (const listener of [...stateChangeListeners]) {
      try {
        listener();
      } catch {}
    }
  };

  const persistAtomic = (nextDoc) => {
    const serialized = JSON.stringify(nextDoc, null, 2) + "\n";
    try {
      writeFileAtomic(filePath, serialized, { fsModule, mode: kStoreMode });
    } catch (error) {
      throw Object.assign(
        new Error(`Could not persist restart intent state: ${error?.code || error?.message || error}`),
        { code: "restart_state_write_failed", cause: error },
      );
    }
  };

  const commit = (mutator) => {
    ensureLoaded();
    const prev = doc;
    const draft = cloneDoc(prev);
    const result = mutator(draft);
    if (result && result.__abortCommit === true) {
      return result.value;
    }
    persistAtomic(draft);
    doc = draft;
    notifyChange();
    return result;
  };

  const pruneTerminalReceipts = (draft, nowMs) => {
    const kept = draft.terminalReceipts.filter(
      (receipt) => nowMs - Number(receipt.completedAt || 0) <= kTerminalReceiptRetentionMs,
    );
    draft.terminalReceipts = kept.slice(-kMaxTerminalReceipts);
  };

  const tryMigrateLegacySchedule = () => {
    if (!legacyScheduleFilePath) return null;
    let raw;
    try {
      raw = fsModule.readFileSync(legacyScheduleFilePath, "utf8");
    } catch (error) {
      if (error?.code === "ENOENT") return null;
      return null;
    }
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return null;
    }
    const at = Number(parsed?.at);
    if (!Number.isFinite(at) || at <= 0) return null;
    const migrated = createEmptyDoc(bootId);
    migrated.intentGeneration = 1;
    migrated.activeIntent = {
      mode: "at",
      queueId: mintQueueId(),
      state: "waiting",
      queuedAt: Number(parsed?.createdAt) || now(),
      updatedAt: now(),
      at,
      quietMs: 0,
      minReasonRevision: 0,
      committedReasonRevision: null,
      syntheticReasonAdded: false,
      requestedBy: { principal: "session_owner", reportedClient: "setup-ui", source: "api:scheduled_restart" },
      executedBy: null,
      reason: null,
      trigger: "scheduled",
      operationId: null,
      failure: null,
      activeAliases: [],
    };
    persistAtomic(migrated);
    // F13: retire legacy file ONLY AFTER verified migration write so downgrade
    // cannot resurrect a cancelled timer.
    try {
      fsModule.unlinkSync(legacyScheduleFilePath);
    } catch {}
    return migrated;
  };

  const ensureLoaded = () => {
    if (loaded) return;
    let raw;
    try {
      raw = fsModule.readFileSync(filePath, "utf8");
    } catch (error) {
      if (error?.code === "ENOENT") {
        const migrated = tryMigrateLegacySchedule();
        doc = migrated || createEmptyDoc(bootId);
        loaded = true;
        return;
      }
      throw new RestartIntentStoreUnreadableError(
        `Could not read ${path.basename(filePath)}: ${error?.code || error?.message || error}`,
        { filePath, cause: error },
      );
    }
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      throw new RestartIntentStoreUnreadableError(
        `${path.basename(filePath)} is not valid JSON: ${error?.message || "parse error"}`,
        { filePath, cause: error },
      );
    }
    if (!isRestartIntentDocument(parsed)) {
      throw new RestartIntentStoreUnreadableError(
        `${path.basename(filePath)} has an invalid schema`,
        { filePath },
      );
    }
    doc = parsed;
    loaded = true;
  };

  const makeTerminalReceipt = (intent, {
    status,
    operationId = null,
    completedAt = now(),
    durationMs = null,
    downtimeMs = null,
    how = null,
    code = null,
    lastConfirmedPhase = null,
    safeSummary = null,
    executedBy = null,
    coveredReasonRevision = null,
    spawnGeneration = null,
    effectiveInputsHash = null,
    supersededByOperationId = null,
  } = {}) => ({
    queueId: intent.queueId,
    mode: intent.mode,
    status,
    operationId: operationId ?? intent.operationId ?? null,
    queuedAt: intent.queuedAt,
    completedAt,
    durationMs: Number.isFinite(durationMs) ? Math.round(durationMs) : null,
    downtimeMs: Number.isFinite(downtimeMs) ? Math.round(downtimeMs) : null,
    how: how ? String(how).slice(0, 32) : null,
    code: code ? String(code).slice(0, 64) : null,
    lastConfirmedPhase: lastConfirmedPhase ? String(lastConfirmedPhase).slice(0, 64) : null,
    safeSummary: safeSummary ? String(safeSummary).slice(0, 240) : null,
    requestedBy: sanitizeRequestedBy(intent.requestedBy),
    executedBy: sanitizeExecutedBy(executedBy || intent.executedBy),
    coveredReasonRevision: Number.isInteger(coveredReasonRevision) ? coveredReasonRevision : null,
    spawnGeneration: Number.isInteger(spawnGeneration) ? spawnGeneration : null,
    effectiveInputsHash: typeof effectiveInputsHash === "string" ? effectiveInputsHash : null,
    ...(supersededByOperationId ? { supersededByOperationId } : {}),
    aliases: Array.isArray(intent.activeAliases) ? cloneDoc(intent.activeAliases) : [],
  });

  const appendReceipt = (draft, receipt) => {
    pruneTerminalReceipts(draft, now());
    draft.terminalReceipts = draft.terminalReceipts.filter((item) => item.queueId !== receipt.queueId);
    draft.terminalReceipts.push(receipt);
    if (draft.terminalReceipts.length > kMaxTerminalReceipts) {
      draft.terminalReceipts = draft.terminalReceipts.slice(-kMaxTerminalReceipts);
    }
  };

  const reconcileOnBoot = ({ lastRestartRecord = null, lastOperationRecord = null } = {}) => {
    ensureLoaded();
    const nowMs = now();
    const active = doc.activeIntent;
    const needsBootReconcile = active && active.state === "committed" && doc.bootId !== bootId;
    const hasExpiredReceipts = doc.terminalReceipts.some(
      (receipt) => nowMs - Number(receipt.completedAt || 0) > kTerminalReceiptRetentionMs,
    );
    if (!needsBootReconcile && !hasExpiredReceipts && doc.bootId === bootId) {
      return { reconciled: false, activeIntent: getActiveIntent() };
    }
    return commit((draft) => {
      pruneTerminalReceipts(draft, nowMs);
      if (draft.activeIntent && draft.activeIntent.state === "committed" && draft.bootId !== bootId) {
        const opId = draft.activeIntent.operationId;
        const verifiedByOp =
          opId &&
          lastOperationRecord?.operationId === opId &&
          lastOperationRecord?.status === "succeeded";
        const verifiedByBox =
          opId &&
          lastRestartRecord?.opId === opId &&
          lastRestartRecord?.outcome === "ready";
        if (verifiedByOp || verifiedByBox) {
          const verifiedOp = verifiedByOp ? lastOperationRecord : null;
          const verifiedBox = verifiedByBox ? lastRestartRecord : null;
          const rawBoxFinished = verifiedBox?.finishedAt;
          const parsedBoxFinished =
            typeof rawBoxFinished === "string" ? Date.parse(rawBoxFinished) : Number(rawBoxFinished);
          const boxCompletedAt =
            Number.isFinite(parsedBoxFinished) && parsedBoxFinished > 0 ? parsedBoxFinished : null;
          const opCompletedAt =
            Number.isFinite(Number(verifiedOp?.completedAt)) && Number(verifiedOp?.completedAt) > 0
              ? Number(verifiedOp.completedAt)
              : null;
          const receipt = makeTerminalReceipt(draft.activeIntent, {
            status: "succeeded",
            operationId: opId,
            completedAt: opCompletedAt || boxCompletedAt || nowMs,
            durationMs: verifiedOp?.durationMs ?? verifiedBox?.durationMs ?? null,
            downtimeMs: verifiedOp?.downtimeMs ?? verifiedBox?.downtimeMs ?? null,
            how: verifiedOp?.how ?? verifiedBox?.how ?? null,
            safeSummary: "Gateway restart verified ready before AlphaClaw reboot",
            coveredReasonRevision: draft.activeIntent.committedReasonRevision ?? draft.activeIntent.minReasonRevision,
          });
          appendReceipt(draft, receipt);
          draft.activeIntent = null;
          draft.intentGeneration += 1;
        } else {
          const phase = "committed_before_alphaclaw_restart";
          const failure = {
            operationId: opId || null,
            code: "interrupted",
            message: "AlphaClaw restarted while this gateway restart was in progress; verify gateway status before retrying.",
            hint: "Check GET /api/restart-status and GET /api/box/restart before requesting another restart.",
            lastConfirmedPhase: phase,
            failedAt: nowMs,
          };
          if (draft.activeIntent.mode === "now" || draft.activeIntent.mode === "at") {
            const receipt = makeTerminalReceipt(draft.activeIntent, {
              status: "interrupted",
              operationId: opId,
              completedAt: nowMs,
              code: "interrupted",
              lastConfirmedPhase: phase,
              safeSummary: failure.message,
            });
            appendReceipt(draft, receipt);
            draft.activeIntent = null;
          } else {
            draft.activeIntent.state = "suspended_failed";
            draft.activeIntent.updatedAt = nowMs;
            draft.activeIntent.failure = failure;
          }
          draft.intentGeneration += 1;
        }
      }
      draft.bootId = bootId;
      return { reconciled: Boolean(needsBootReconcile), activeIntent: draft.activeIntent ? cloneDoc(draft.activeIntent) : null };
    });
  };

  const getActiveIntent = () => {
    ensureLoaded();
    return doc.activeIntent ? cloneDoc(doc.activeIntent) : null;
  };

  const getGeneration = () => {
    ensureLoaded();
    return doc.intentGeneration;
  };

  const getLastVerifiedLaunch = () => {
    ensureLoaded();
    return doc.lastVerifiedLaunch ? cloneDoc(doc.lastVerifiedLaunch) : null;
  };

  // True for any active deferred/timed intent (mode "idle" or "at") — keeps
  // the TCP down→up heuristic disabled while either queued mode is armed.
  const hasActiveDeferredIntent = () => {
    try {
      ensureLoaded();
      return Boolean(doc.activeIntent && doc.activeIntent.mode !== "now");
    } catch {
      return false;
    }
  };

  // True only for an active idle-queued intent — used by Dismiss so dismissing
  // clears timed ("at") schedules while preserving explicit idle queues.
  const hasActiveIdleIntent = () => {
    try {
      ensureLoaded();
      return Boolean(doc.activeIntent && doc.activeIntent.mode === "idle");
    } catch {
      return false;
    }
  };

  const buildAlias = ({ principal, keyHash = null, confirmId = null, requestDigest = null, force = false } = {}) => {
    if (!keyHash && !confirmId) return null;
    return {
      principal: String(principal || "unknown"),
      keyHash: keyHash ? String(keyHash) : null,
      confirmId: confirmId ? String(confirmId) : null,
      requestDigest: requestDigest ? String(requestDigest) : null,
      createdAt: now(),
      force: force === true,
    };
  };

  const findMatchingAliasInList = (aliases, { principal, keyHash = null, confirmId = null }) => {
    if (!Array.isArray(aliases)) return null;
    for (const alias of aliases) {
      if (!alias) continue;
      if (principal && alias.principal !== principal) continue;
      if (keyHash && alias.keyHash === keyHash) return alias;
      if (confirmId && alias.confirmId === confirmId) return alias;
    }
    return null;
  };

  const lookupByIdempotencyKey = ({ principal, keyHash, requestDigest }) => {
    ensureLoaded();
    if (!keyHash) return { kind: "none" };
    const nowMs = now();
    const active = doc.activeIntent;
    if (active) {
      const hit = findMatchingAliasInList(active.activeAliases, { principal, keyHash });
      if (hit) {
        if (hit.requestDigest && requestDigest && hit.requestDigest !== requestDigest) {
          return { kind: "conflict", queueId: active.queueId };
        }
        return { kind: "match_active", intent: cloneDoc(active) };
      }
    }
    for (let i = doc.terminalReceipts.length - 1; i >= 0; i -= 1) {
      const receipt = doc.terminalReceipts[i];
      if (nowMs - Number(receipt.completedAt || 0) > kTerminalReceiptRetentionMs) continue;
      const hit = findMatchingAliasInList(receipt.aliases, { principal, keyHash });
      if (hit) {
        if (hit.requestDigest && requestDigest && hit.requestDigest !== requestDigest) {
          return { kind: "conflict", queueId: receipt.queueId };
        }
        return { kind: "match_terminal", receipt: cloneDoc(receipt) };
      }
    }
    return { kind: "none" };
  };

  const ownsEntry = (entry, { principal, isAdmin }) => {
    if (isAdmin) return true;
    if (!principal) return false;
    if (entry.requestedBy?.principal === principal) return true;
    const aliases = entry.activeAliases || entry.aliases || [];
    return aliases.some((alias) => alias?.principal === principal);
  };

  const lookupByQueueId = ({ queueId, principal, isAdmin = false }) => {
    ensureLoaded();
    const target = String(queueId || "").trim();
    if (!target) return null;
    if (doc.activeIntent && doc.activeIntent.queueId === target) {
      if (!ownsEntry(doc.activeIntent, { principal, isAdmin })) return null;
      return { active: true, intent: cloneDoc(doc.activeIntent) };
    }
    const nowMs = now();
    for (let i = doc.terminalReceipts.length - 1; i >= 0; i -= 1) {
      const receipt = doc.terminalReceipts[i];
      if (receipt.queueId !== target) continue;
      if (nowMs - Number(receipt.completedAt || 0) > kTerminalReceiptRetentionMs) return null;
      if (!ownsEntry(receipt, { principal, isAdmin })) return null;
      return { active: false, receipt: cloneDoc(receipt) };
    }
    return null;
  };

  const lookupByHandle = ({ principal, isAdmin = false, keyHash = null, confirmId = null }) => {
    ensureLoaded();
    if (!keyHash && !confirmId) return null;
    const matchPrincipal = isAdmin ? null : principal;
    if (doc.activeIntent) {
      const hit = findMatchingAliasInList(doc.activeIntent.activeAliases, {
        principal: matchPrincipal,
        keyHash,
        confirmId,
      });
      if (hit) return { active: true, intent: cloneDoc(doc.activeIntent) };
    }
    const nowMs = now();
    for (let i = doc.terminalReceipts.length - 1; i >= 0; i -= 1) {
      const receipt = doc.terminalReceipts[i];
      if (nowMs - Number(receipt.completedAt || 0) > kTerminalReceiptRetentionMs) continue;
      const hit = findMatchingAliasInList(receipt.aliases, {
        principal: matchPrincipal,
        keyHash,
        confirmId,
      });
      if (hit) return { active: false, receipt: cloneDoc(receipt) };
    }
    return null;
  };

  const appendAliasToIntent = (intent, alias) => {
    if (!alias) return { ok: true };
    const existing = intent.activeAliases.find(
      (entry) =>
        entry.principal === alias.principal &&
        ((alias.keyHash && entry.keyHash === alias.keyHash) ||
          (alias.confirmId && entry.confirmId === alias.confirmId)),
    );
    if (existing) {
      if (alias.confirmId && !existing.confirmId) existing.confirmId = alias.confirmId;
      return { ok: true };
    }
    if (intent.activeAliases.length >= kMaxActiveAliases) {
      return { ok: false, code: "restart_alias_limit_reached", status: 429 };
    }
    intent.activeAliases.push(alias);
    return { ok: true };
  };

  // Admit or coalesce a when:"idle" restart intent atomically.
  const admitIdleIntent = ({
    quietMs,
    reasonRevision = 0,
    syntheticReasonAdded = false,
    requestedBy,
    reason = null,
    alias = null,
  }) =>
    commit((draft) => {
      const nowMs = now();
      const active = draft.activeIntent;
      const builtAlias = alias ? buildAlias(alias) : null;

      if (active) {
        if (active.state === "suspended_failed") {
          return {
            __abortCommit: true,
            value: {
              ok: false,
              status: 409,
              code: "restart_suspended_failed",
              intent: cloneDoc(active),
            },
          };
        }
        if (active.state === "prelaunch_refused") {
          return {
            __abortCommit: true,
            value: {
              ok: false,
              status: 409,
              code: "restart_prelaunch_refused",
              intent: cloneDoc(active),
            },
          };
        }
        if (active.state === "committed") {
          // F7: frozen spawn membership — never attach an uncovered edit to an
          // already-committed/spawned operation (applies to running now, idle, and at restarts).
          const covered = active.committedReasonRevision ?? active.minReasonRevision ?? 0;
          if (reasonRevision > covered) {
            return {
              __abortCommit: true,
              value: {
                ok: false,
                status: 409,
                code: "restart_in_progress_uncovered",
                intent: cloneDoc(active),
              },
            };
          }
          const aliasRes = appendAliasToIntent(active, builtAlias);
          if (!aliasRes.ok) return { __abortCommit: true, value: aliasRes };
          active.updatedAt = nowMs;
          draft.intentGeneration += 1;
          return { ok: true, coalesced: true, attached: true, intent: cloneDoc(active) };
        }
        if (active.mode === "at") {
          return {
            __abortCommit: true,
            value: {
              ok: false,
              status: 409,
              code: "schedule_conflict",
              existingSchedule: { queueId: active.queueId, mode: active.mode, at: active.at },
            },
          };
        }
        // Coalesce into waiting idle intent: preserve oldest queuedAt and
        // strictest quietMs, bump minReasonRevision, attach alias. Keep
        // intentGeneration stable when execution conditions did not change so
        // duplicate polling/retries never abort an in-flight quiet probe.
        const prevQuietMs = Number(active.quietMs) || 0;
        const prevMinRev = Number(active.minReasonRevision) || 0;
        const nextQuietMs = Math.max(prevQuietMs, Number(quietMs) || 0);
        const nextMinRev = Math.max(prevMinRev, Number(reasonRevision) || 0);
        const conditionsChanged = nextQuietMs !== prevQuietMs || nextMinRev !== prevMinRev;
        const reasonAdded = Boolean(reason && !active.reason);
        if (!builtAlias && !conditionsChanged && !reasonAdded) {
          return { __abortCommit: true, value: { ok: true, coalesced: true, attached: false, intent: cloneDoc(active) } };
        }
        const aliasRes = appendAliasToIntent(active, builtAlias);
        if (!aliasRes.ok) return { __abortCommit: true, value: aliasRes };
        active.quietMs = nextQuietMs;
        active.minReasonRevision = nextMinRev;
        if (reasonAdded) active.reason = reason;
        active.updatedAt = nowMs;
        if (conditionsChanged) {
          draft.intentGeneration += 1;
        }
        return { ok: true, coalesced: true, attached: false, intent: cloneDoc(active) };
      }

      const newIntent = {
        mode: "idle",
        queueId: mintQueueId(),
        state: "waiting",
        queuedAt: nowMs,
        updatedAt: nowMs,
        at: null,
        quietMs: Math.max(0, Number(quietMs) || 0),
        minReasonRevision: Number(reasonRevision) || 0,
        committedReasonRevision: null,
        syntheticReasonAdded: syntheticReasonAdded === true,
        requestedBy: sanitizeRequestedBy(requestedBy),
        executedBy: null,
        reason: reason || null,
        trigger: "deferred_idle",
        operationId: null,
        failure: null,
        activeAliases: builtAlias ? [builtAlias] : [],
      };
      draft.activeIntent = newIntent;
      draft.intentGeneration += 1;
      return { ok: true, coalesced: false, attached: false, intent: cloneDoc(newIntent) };
    });

  // Schedule mode:"at" (supersedes a waiting idle/at intent atomically; refuses
  // over a committed/running intent).
  const scheduleTimedIntent = ({ at, reasonRevision = 0, requestedBy }) =>
    commit((draft) => {
      const nowMs = now();
      const active = draft.activeIntent;
      if (active && active.state === "committed") {
        return {
          __abortCommit: true,
          value: {
            ok: false,
            status: 409,
            code: "restart_already_starting",
            operationId: active.operationId,
            queueId: active.queueId,
          },
        };
      }
      let transferredSynthetic = false;
      if (active) {
        transferredSynthetic = active.syntheticReasonAdded === true;
        appendReceipt(
          draft,
          makeTerminalReceipt(active, {
            status: "superseded",
            completedAt: nowMs,
            safeSummary: `Superseded by scheduled restart for ${new Date(at).toISOString()}`,
          }),
        );
      }
      const next = {
        mode: "at",
        queueId: mintQueueId(),
        state: "waiting",
        queuedAt: nowMs,
        updatedAt: nowMs,
        at,
        quietMs: 0,
        minReasonRevision: Number(reasonRevision) || 0,
        committedReasonRevision: null,
        syntheticReasonAdded: transferredSynthetic,
        requestedBy: sanitizeRequestedBy(requestedBy),
        executedBy: null,
        reason: null,
        trigger: "scheduled",
        operationId: null,
        failure: null,
        activeAliases: [],
      };
      draft.activeIntent = next;
      draft.intentGeneration += 1;
      return { ok: true, intent: cloneDoc(next), displacedSynthetic: false };
    });

  // Atomically commit an immediate (when:"now" / force:true) restart intent,
  // superseding any waiting/suspended/refused intent while preserving its aliases.
  const commitImmediateIntent = ({
    operationId,
    reasonRevision = 0,
    requestedBy,
    executedBy,
    reason = null,
    force = false,
    alias = null,
  }) =>
    commit((draft) => {
      const nowMs = now();
      const active = draft.activeIntent;
      let displacedSynthetic = false;
      if (active && active.state !== "committed") {
        displacedSynthetic = active.syntheticReasonAdded === true;
        appendReceipt(
          draft,
          makeTerminalReceipt(active, {
            status: "superseded",
            completedAt: nowMs,
            supersededByOperationId: operationId,
            safeSummary: force
              ? "Superseded by operator forced restart"
              : "Superseded by immediate restart",
          }),
        );
        draft.activeIntent = null;
      }
      const builtAlias = alias ? buildAlias(alias) : null;
      if (active && active.state === "committed") {
        const aliasRes = appendAliasToIntent(active, builtAlias);
        if (!aliasRes.ok) return { __abortCommit: true, value: aliasRes };
        active.updatedAt = nowMs;
        draft.intentGeneration += 1;
        return { ok: true, intent: cloneDoc(active), displacedSynthetic: false };
      }
      const next = {
        mode: "now",
        queueId: mintQueueId(),
        state: "committed",
        queuedAt: nowMs,
        updatedAt: nowMs,
        at: null,
        quietMs: 0,
        minReasonRevision: Number(reasonRevision) || 0,
        committedReasonRevision: Number(reasonRevision) || 0,
        syntheticReasonAdded: false,
        requestedBy: sanitizeRequestedBy(requestedBy),
        executedBy: sanitizeExecutedBy(executedBy),
        reason: reason || null,
        trigger: force ? "force" : "immediate",
        operationId,
        failure: null,
        activeAliases: builtAlias ? [builtAlias] : [],
      };
      draft.activeIntent = next;
      draft.intentGeneration += 1;
      return { ok: true, intent: cloneDoc(next), displacedSynthetic };
    });

  // Commit boundary for a deferred/scheduled intent: freezes membership and
  // persists state:"committed" + operationId BEFORE stopping the gateway.
  const commitActiveIntent = ({
    expectedGeneration,
    expectedQueueId,
    operationId,
    committedReasonRevision,
    executedBy,
  }) =>
    commit((draft) => {
      const active = draft.activeIntent;
      if (
        !active ||
        active.state !== "waiting" ||
        (expectedGeneration != null && draft.intentGeneration !== expectedGeneration) ||
        (expectedQueueId && active.queueId !== expectedQueueId)
      ) {
        return { __abortCommit: true, value: { ok: false, code: "intent_changed" } };
      }
      active.state = "committed";
      active.operationId = operationId;
      active.committedReasonRevision = Number(committedReasonRevision) || active.minReasonRevision || 0;
      active.executedBy = sanitizeExecutedBy(executedBy);
      active.updatedAt = now();
      draft.intentGeneration += 1;
      return { ok: true, intent: cloneDoc(active) };
    });

  const stampCommittedCoverage = ({ operationId, coveredReasonRevision }) =>
    commit((draft) => {
      const active = draft.activeIntent;
      if (!active || active.state !== "committed" || active.operationId !== operationId) {
        return { __abortCommit: true, value: false };
      }
      if (Number.isInteger(coveredReasonRevision)) {
        active.committedReasonRevision = coveredReasonRevision;
        active.updatedAt = now();
      }
      return true;
    });

  // Atomically verify coverage and attach a joiner's alias to an in-flight
  // committed restart (used by both immediate and deferred attachment paths).
  const attachAliasToCommitted = ({ operationId, reasonRevision = 0, alias = null, checkCoverage = true }) =>
    commit((draft) => {
      const active = draft.activeIntent;
      if (!active || active.state !== "committed" || (operationId && active.operationId !== operationId)) {
        return { __abortCommit: true, value: { ok: true, found: false, intent: null } };
      }
      if (checkCoverage) {
        const covered = active.committedReasonRevision ?? active.minReasonRevision ?? 0;
        if (Number(reasonRevision) > Number(covered)) {
          return {
            __abortCommit: true,
            value: {
              ok: false,
              status: 409,
              code: "restart_in_progress_uncovered",
              intent: cloneDoc(active),
            },
          };
        }
      }
      const builtAlias = alias ? buildAlias(alias) : null;
      if (!builtAlias) {
        return { __abortCommit: true, value: { ok: true, found: true, intent: cloneDoc(active) } };
      }
      const aliasRes = appendAliasToIntent(active, builtAlias);
      if (!aliasRes.ok) return { __abortCommit: true, value: aliasRes };
      active.updatedAt = now();
      draft.intentGeneration += 1;
      return { ok: true, found: true, intent: cloneDoc(active) };
    });

  const settleCommittedSuccess = ({
    operationId,
    durationMs = null,
    downtimeMs = null,
    how = null,
    coveredReasonRevision = null,
    spawnGeneration = null,
    spawnBootId = null,
    effectiveInputsHash = null,
  }) =>
    commit((draft) => {
      const nowMs = now();
      const active = draft.activeIntent;
      const launch = {
        operationId,
        completedAt: nowMs,
        coveredReasonRevision: Number.isInteger(coveredReasonRevision)
          ? coveredReasonRevision
          : active?.committedReasonRevision ?? active?.minReasonRevision ?? 0,
        spawnGeneration: Number.isInteger(spawnGeneration) ? spawnGeneration : null,
        spawnBootId: spawnBootId || bootId,
        effectiveInputsHash: typeof effectiveInputsHash === "string" ? effectiveInputsHash : null,
      };
      draft.lastVerifiedLaunch = launch;

      if (active && active.operationId === operationId) {
        const receipt = makeTerminalReceipt(active, {
          status: "succeeded",
          operationId,
          completedAt: nowMs,
          durationMs,
          downtimeMs,
          how,
          safeSummary: "Gateway restarted cleanly",
          coveredReasonRevision: launch.coveredReasonRevision,
          spawnGeneration: launch.spawnGeneration,
          effectiveInputsHash: launch.effectiveInputsHash,
        });
        appendReceipt(draft, receipt);
        draft.activeIntent = null;
        draft.intentGeneration += 1;
        return { settled: true, receipt: cloneDoc(receipt) };
      }
      return { settled: false, receipt: null };
    });

  // F7: Post-commit failure suspends a deferred intent cleanly (NO 30s retry
  // storm) and settles an immediate intent into terminalReceipts as failed.
  const settleCommittedFailure = ({
    operationId,
    code = "restart_failed",
    message = "Gateway restart failed",
    hint = null,
    lastConfirmedPhase = null,
    requeueOnBusyRefusal = false,
  }) =>
    commit((draft) => {
      const nowMs = now();
      const active = draft.activeIntent;
      if (!active || active.operationId !== operationId) {
        return { __abortCommit: true, value: { settled: false } };
      }
      // Pre-stop graceful-ask refusal (old gateway still serving, work arrived
      // right after final probe): return a deferred idle intent to waiting so
      // the 30s watcher retries cleanly once quiet instead of requiring manual intervention.
      const busyCount = Number(active.consecutiveBusyRefusals || 0);
      if (requeueOnBusyRefusal && active.mode === "idle" && busyCount < 3) {
        active.state = "waiting";
        active.operationId = null;
        active.committedReasonRevision = null;
        active.executedBy = null;
        active.failure = null;
        active.consecutiveBusyRefusals = busyCount + 1;
        active.updatedAt = nowMs;
        draft.intentGeneration += 1;
        return { settled: false, suspended: false, requeued: true, intent: cloneDoc(active) };
      }
      const failure = {
        operationId,
        code: String(code || "restart_failed").slice(0, 64),
        message: String(message || "Gateway restart failed").slice(0, 300),
        hint: hint ? String(hint).slice(0, 300) : null,
        lastConfirmedPhase: lastConfirmedPhase ? String(lastConfirmedPhase).slice(0, 64) : null,
        failedAt: nowMs,
      };
      if (active.mode === "now" || active.mode === "at") {
        const receipt = makeTerminalReceipt(active, {
          status: "failed",
          operationId,
          completedAt: nowMs,
          code: failure.code,
          lastConfirmedPhase: failure.lastConfirmedPhase,
          safeSummary: failure.message,
        });
        appendReceipt(draft, receipt);
        draft.activeIntent = null;
        draft.intentGeneration += 1;
        return { settled: true, suspended: false, receipt: cloneDoc(receipt) };
      }
      active.state = "suspended_failed";
      active.updatedAt = nowMs;
      active.failure = failure;
      draft.intentGeneration += 1;
      return { settled: false, suspended: true, intent: cloneDoc(active) };
    });

  // F14: Hard prelaunch-hook / required-plugins refusal pauses the deferred
  // intent cleanly instead of hammering the hook every 30s.
  const suspendPrelaunchRefused = ({
    expectedGeneration,
    expectedQueueId,
    code = "prelaunch_refused",
    message = "Gateway prelaunch check refused the restart",
    hint = null,
  }) =>
    commit((draft) => {
      const active = draft.activeIntent;
      if (
        !active ||
        (expectedGeneration != null && draft.intentGeneration !== expectedGeneration) ||
        (expectedQueueId && active.queueId !== expectedQueueId)
      ) {
        return { __abortCommit: true, value: { updated: false } };
      }
      active.state = "prelaunch_refused";
      active.updatedAt = now();
      active.failure = {
        operationId: null,
        code: String(code || "prelaunch_refused").slice(0, 64),
        message: String(message || "Gateway prelaunch check refused the restart").slice(0, 300),
        hint: hint ? String(hint).slice(0, 300) : "Resolve the prelaunch hold, then cancel or trigger a fresh restart.",
        lastConfirmedPhase: "prelaunch",
        failedAt: now(),
      };
      draft.intentGeneration += 1;
      return { updated: true, intent: cloneDoc(active) };
    });

  // Conditional cancel (pre-commit only!). Returns 409 if already committed.
  // Legacy unqualified cancels (no queueId) target timed ("at") schedules only
  // so a stale tab cancelling a timed schedule never cancels an unrelated idle queue.
  const cancelActiveIntent = ({ queueId = null } = {}) =>
    commit((draft) => {
      const active = draft.activeIntent;
      if (!active || active.mode === "now") {
        if (queueId) {
          return { __abortCommit: true, value: { ok: false, status: 404, code: "restart_request_not_found" } };
        }
        return { __abortCommit: true, value: { ok: true, cancelled: false, queueId: null, syntheticReasonAdded: false } };
      }
      if (!queueId && active.mode !== "at") {
        return {
          __abortCommit: true,
          value: {
            ok: false,
            status: 409,
            code: "queue_id_required",
            currentQueueId: active.queueId,
          },
        };
      }
      if (queueId && active.queueId !== queueId) {
        return {
          __abortCommit: true,
          value: {
            ok: false,
            status: 409,
            code: "queue_id_mismatch",
            currentQueueId: active.queueId,
          },
        };
      }
      if (active.state === "committed") {
        return {
          __abortCommit: true,
          value: {
            ok: false,
            status: 409,
            code: "restart_already_starting",
            operationId: active.operationId,
            queueId: active.queueId,
          },
        };
      }
      const nowMs = now();
      const syntheticReasonAdded = active.syntheticReasonAdded === true;
      const cancelledQueueId = active.queueId;
      const receipt = makeTerminalReceipt(active, {
        status: "cancelled",
        completedAt: nowMs,
        safeSummary: "Queued restart cancelled by operator",
      });
      appendReceipt(draft, receipt);
      draft.activeIntent = null;
      draft.intentGeneration += 1;
      return {
        ok: true,
        cancelled: true,
        queueId: cancelledQueueId,
        syntheticReasonAdded,
        receipt: cloneDoc(receipt),
      };
    });

  // Settle a waiting/suspended/refused intent when a verified managed launch
  // (e.g. watchdog recovery or boot launch) already applied all pending revisions.
  const onVerifiedManagedLaunch = ({
    operationId = null,
    coveredReasonRevision = 0,
    spawnGeneration = null,
    spawnBootId = null,
    effectiveInputsHash = null,
    by = "gateway_launch",
    hasUncoveredReasons = false,
  } = {}) =>
    commit((draft) => {
      const nowMs = now();
      const resolvedBootId = spawnBootId || bootId;
      const resolvedGen = Number.isInteger(spawnGeneration) ? spawnGeneration : null;
      const existing = draft.lastVerifiedLaunch;
      const sameLaunch =
        Boolean(existing) &&
        resolvedGen != null &&
        existing.spawnGeneration === resolvedGen &&
        existing.spawnBootId === resolvedBootId;
      const mergedOpId = operationId || (sameLaunch ? existing.operationId : null) || null;
      const mergedHash =
        (typeof effectiveInputsHash === "string" && effectiveInputsHash) ||
        (sameLaunch && typeof existing.effectiveInputsHash === "string" ? existing.effectiveInputsHash : null) ||
        null;
      const mergedCovered = sameLaunch
        ? Math.max(Number(coveredReasonRevision) || 0, Number(existing.coveredReasonRevision) || 0)
        : Number(coveredReasonRevision) || 0;
      draft.lastVerifiedLaunch = {
        operationId: mergedOpId,
        completedAt: sameLaunch && Number.isFinite(Number(existing.completedAt)) ? existing.completedAt : nowMs,
        coveredReasonRevision: mergedCovered,
        spawnGeneration: resolvedGen,
        spawnBootId: resolvedBootId,
        effectiveInputsHash: mergedHash,
      };
      const active = draft.activeIntent;
      if (
        !hasUncoveredReasons &&
        active &&
        active.mode !== "now" &&
        active.state !== "committed" &&
        Number(coveredReasonRevision) >= Number(active.minReasonRevision || 0)
      ) {
        const receipt = makeTerminalReceipt(active, {
          status: "applied_by_other",
          operationId: mergedOpId,
          completedAt: nowMs,
          safeSummary: `Changes applied by verified gateway launch (${by})`,
          coveredReasonRevision: mergedCovered,
          spawnGeneration: resolvedGen,
          effectiveInputsHash: mergedHash,
        });
        appendReceipt(draft, receipt);
        draft.activeIntent = null;
        draft.intentGeneration += 1;
        return { settled: true, receipt: cloneDoc(receipt) };
      }
      return { settled: false, receipt: null };
    });

  const onChange = (listener) => {
    if (typeof listener !== "function") return () => {};
    stateChangeListeners.add(listener);
    return () => stateChangeListeners.delete(listener);
  };

  return {
    filePath,
    ensureLoaded,
    reconcileOnBoot,
    getActiveIntent,
    getGeneration,
    getLastVerifiedLaunch,
    hasActiveDeferredIntent,
    hasActiveIdleIntent,
    lookupByIdempotencyKey,
    lookupByQueueId,
    lookupByHandle,
    admitIdleIntent,
    scheduleTimedIntent,
    commitImmediateIntent,
    commitActiveIntent,
    stampCommittedCoverage,
    attachAliasToCommitted,
    settleCommittedSuccess,
    settleCommittedFailure,
    suspendPrelaunchRefused,
    cancelActiveIntent,
    onVerifiedManagedLaunch,
    onChange,
  };
};

module.exports = {
  kRestartIntentSchemaVersion,
  kRestartIntentFileName,
  kRestartIntentFilePath,
  kMaxActiveAliases,
  kMaxTerminalReceipts,
  kTerminalReceiptRetentionMs,
  RestartIntentStoreUnreadableError,
  isRestartIntentDocument,
  hashIdempotencyKey,
  computeRequestDigest,
  createRestartIntentStore,
};
