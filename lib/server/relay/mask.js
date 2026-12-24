const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { collectSecretValues, hideShapedWords, redactCapabilityUrls, redactSecretText, redactSecrets } = require("../utils/redact");
const { parseEnvFileContent } = require("../utils/env-file-format");
const { timingSafeStringEqual } = require("../utils/timing-safe");
const { relayPaths, kRelayWithheldText } = require("./constants");
const { readInternalSecret, readRelaySecrets } = require("./provision");
const { getDeploymentEnvBaseline, kDeploymentSecretEnvKeys } = require("../deployment-only-env");
const { isNeverSecretSetting } = require("./not-secret");
const { readOpenclawSecrets, settingsHolding } = require("./openclaw-secrets");
const { openReadOnlySqlite } = require("../../plugin/relay-guard/sqlite");

// Text that leaves the box over the relay (the bridge's replies and the box
// agent's own relay_send / relay_reply) is masked first, against the same
// secret set the other off-box paths use: secret-named env values, every
// .env value but the few that are never secrets (not-secret.js), the
// credentials in openclaw.json, and the relay's own workspace key, agent tokens and internal secret, plus the remote side's
// binding tokens and wake URLs (remote.db), the agent-admin token, the
// credentials OpenClaw keeps in its databases and in each agent's own files
// (openclaw-secrets.js), and the deployment secrets
// (SETUP_PASSWORD and the platform tokens) by key, from the deployment
// environment recorded at boot and from process.env, whatever env the caller
// passed. Read on every call, so a rotated value is masked without a restart. Everything else derives
// from the AlphaClaw root, which the box agent's stdio server gets as
// dirname(relay dir).
//
// Masking is defence in depth, not the boundary: the relay guard plugin is
// what keeps a relay session away from these files. An exact copy is
// redacted in place; a disguised copy (spaced out, split by zero-width
// characters, base64 at any byte alignment, URL-safe base64, hex) withholds
// the whole message, because a partial redaction of an encoding still leaks.
const readEnvFileVars = (rootDir, fsModule) => {
  try {
    const content = fsModule.readFileSync(path.join(rootDir, ".env"), "utf8");
    // A key pasted over several lines: the line format keeps only its first.
    const pasted = (content.match(kPrivateKeyPattern) || []).filter((key) => key.includes("\n"));
    return [...parseEnvFileContent(content), ...pasted.map((value) => ({ key: "", label: "a private key in .env", value }))];
  } catch {
    return [];
  }
};

// The first line of a key pasted over several lines is not a secret by itself.
const kKeyHeaderPattern = /^["']?-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----["']?$/;
const isNeverSecret = (key, value) => isNeverSecretSetting(key, value) || kKeyHeaderPattern.test(String(value ?? "").trim());

const readDeploymentSecretVars = () =>
  [getDeploymentEnvBaseline() || {}, process.env].flatMap((source) =>
    kDeploymentSecretEnvKeys.filter((key) => !isNeverSecretSetting(key, source[key])).map((key) => ({ key, value: source[key] })),
  );

// The remote side's plaintext values: each binding's engine token and wake
// URL, and the URL's path segments on their own (the capability is in the
// path). No remote.db means no remote side yet.
const readRemoteValues = (paths, fsModule) => {
  if (!fsModule.existsSync(paths.remoteDb)) return [];
  const db = openReadOnlySqlite(paths.remoteDb);
  try {
    const values = [];
    for (const row of db.prepare("SELECT agent_token, webhook_url FROM relay_bindings").all()) {
      values.push(row.agent_token, row.webhook_url);
      try {
        values.push(...new URL(String(row.webhook_url)).pathname.split("/").filter((segment) => segment.length >= 16));
      } catch {}
    }
    return values;
  } finally {
    db.close();
  }
};

const readFileValue = (file, fsModule) => {
  try {
    return fsModule.readFileSync(file, "utf8").trim();
  } catch {
    return null;
  }
};

// The base64 body of the relay's provenance signing key, so neither the PEM
// nor the JSON file around it leaves the box.
const readProvenanceKeyBody = (paths, fsModule) => {
  try {
    const pem = JSON.parse(fsModule.readFileSync(paths.provenanceKeyFile, "utf8"))?.privateKeyPem;
    return typeof pem === "string" ? pem.replace(/-----[A-Z ]+-----/g, "").replace(/\s+/g, "") || null : null;
  } catch {
    return null;
  }
};

const readRelayOpenclawSecrets = ({ rootDir, fsModule = fs }) => {
  const openclawDir = path.join(rootDir, ".openclaw");
  return { openclawDir, ...readOpenclawSecrets({ openclawDir, fsModule }) };
};

// { secrets, stored, strict, unreadable, sources }: every value to mask, those
// of them that OpenClaw keeps, those that something other than its databases
// and model files holds now, the OpenClaw stores that could not be read just
// now (openclaw-secrets.js), and where the values came from, for namesOf.
const readSecretsToMask = ({ rootDir, env = process.env, fsModule = fs }) => {
  const paths = relayPaths(rootDir);
  const { openclawDir, config, stores, values: openclawValues, strict, unreadable } = readRelayOpenclawSecrets({ rootDir, fsModule });
  const relay = readRelaySecrets(paths, fsModule);
  const relayVars = [{ label: "the relay's workspace key", value: relay?.workspaceKey }];
  for (const agent of Object.values(relay?.agents || {})) relayVars.push({ label: "a relay agent's token", value: agent?.token });
  try {
    relayVars.push({ label: "the relay's internal secret", value: readInternalSecret(paths, fsModule) });
  } catch {}
  for (const value of readRemoteValues(paths, fsModule)) relayVars.push({ label: "a relay connection's token or wake URL", value });
  relayVars.push({ label: "the relay's signing key", value: readProvenanceKeyBody(paths, fsModule) });
  relayVars.push({ label: "the agent admin token", value: readFileValue(path.join(openclawDir, ".alphaclaw", "agent-admin-token"), fsModule) });
  relayVars.push(...readDeploymentSecretVars());
  const ownEnv = Object.fromEntries(Object.entries(env).filter(([key, value]) => !isNeverSecret(key, value)));
  const ownVars = [...readEnvFileVars(rootDir, fsModule).filter(({ key, value }) => !isNeverSecret(key, value)), ...relayVars];
  const collectWith = (values) => collectSecretValues({ env: ownEnv, envFileVars: [...ownVars, ...values.map((value) => ({ value }))] });
  return { secrets: collectWith(openclawValues), stored: openclawValues, strict: collectWith(strict), unreadable, sources: { ownEnv, ownVars, config, stores } };
};
const collectRelaySecrets = (options) => readSecretsToMask(options).secrets;

// The settings that hold a collected value, by name only. A malformed .env
// line, which also reaches the environment at boot, can have part of a key
// where the name belongs, so only a usual variable name is quoted.
const kVariableNamePattern = /^(?:[A-Z_][A-Z0-9_]{0,99}|[a-z_][a-z0-9_]{0,99})$/;
const variableName = (key) => (kVariableNamePattern.test(key) ? key : "a variable with an unusual name");
const namesOf = (secret, { ownEnv, ownVars, config, stores }) => [
  ...Object.entries(ownEnv).filter(([key, value]) => collectSecretValues({ env: { [key]: value } }).has(secret)).map(([key]) => variableName(key)),
  ...ownVars.filter(({ value }) => timingSafeStringEqual(String(value ?? "").trim(), secret)).map(({ key, label }) => label || variableName(key)),
  ...settingsHolding(secret, { config, stores }),
];

const kZeroWidthPattern = /[\u00ad\u180e\u200b-\u200f\u2060-\u2064\ufeff]/g;
const kMinEncodedLength = 8;
const normalize = (text) => String(text).replace(kZeroWidthPattern, "").replace(/\s+/g, "");

const urlSafe = (base64) => base64.replace(/\+/g, "-").replace(/\//g, "_");

// The base64 characters that depend only on the value's own bytes, for a
// value starting at each of the three byte offsets in a longer encoded run.
const base64Cores = (bytes) => {
  const cores = [];
  for (const offset of [0, 1, 2]) {
    const encoded = Buffer.concat([Buffer.alloc(offset), bytes]).toString("base64");
    const core = encoded.slice([0, 2, 3][offset], Math.floor((bytes.length + offset) / 3) * 4);
    if (core.length >= kMinEncodedLength) cores.push(core, urlSafe(core));
  }
  return cores;
};

const kPrivateKeyPattern = /-----BEGIN ([A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?)-----([\s\S]*?)-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/g;
const kMinKeyBodyLength = 40;
const decodeEscapes = (text) =>
  text
    .replace(/\\+u([0-9a-f]{4})/gi, (match, hex) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/(?:\\+r)?\\+n/g, "\n")
    .replace(/\\+\//g, "/")
    .replace(/\r\n/g, "\n");
const kOpensshMagic = "openssh-key-v1\0";
// The bytes of a key's public half. An OpenSSH key, which Node cannot read, holds
// it after three length-prefixed fields and the number of keys.
const publicHalfOf = ({ pem, bytes }) => {
  try {
    if (bytes.toString("latin1", 0, kOpensshMagic.length) === kOpensshMagic) {
      let at = kOpensshMagic.length;
      for (let field = 0; field < 3; field += 1) at += 4 + bytes.readUInt32BE(at);
      return bytes.subarray(at + 8, at + 8 + bytes.readUInt32BE(at + 4));
    }
    return crypto.createPublicKey(pem).export({ type: "spki", format: "der" });
  } catch {
    return Buffer.alloc(0);
  }
};
// The private keys a value holds, as { pem, lines, bytes }: the value itself, one
// written on a line with \\n for each break (as .env and a service account's
// JSON store it), or one of those in base64. The key is put back on lines of
// the usual length, since the stored one can have lost its line breaks. A
// placeholder between the header lines is not a key.
const privateKeysIn = (secret) => {
  const text = decodeEscapes(secret);
  const compact = text.replace(/\s+/g, "");
  const decoded = /^[A-Za-z0-9+/_-]{100,}={0,2}$/.test(compact) ? decodeEscapes(Buffer.from(compact, "base64").toString("utf8")) : "";
  return [text, decoded].flatMap((source) =>
    [...source.matchAll(kPrivateKeyPattern)].flatMap(([, kind, inner]) => {
      const body = inner.replace(/^[A-Za-z-]+:.*$/gm, "").replace(/\s+/g, "");
      if (body.length < kMinKeyBodyLength || !/^[A-Za-z0-9+/=]+$/.test(body)) return [];
      const lines = body.match(kind.startsWith("OPENSSH") ? /.{1,70}/g : /.{1,64}/g);
      return [{ pem: ["-----BEGIN " + kind + "-----", ...lines, "-----END " + kind + "-----"].join("\n"), lines, bytes: Buffer.from(body, "base64") }];
    }),
  );
};

// A value as it can appear inside other text: as it is, inside a JSON string
// (a line break written as \\n), and the private keys it holds, whole and
// without their header lines.
const spellingsOf = (secret, keys = privateKeysIn(secret)) => {
  const texts = [secret];
  if (secret.includes("-----BEGIN ")) texts.push(secret.replace(/-----[A-Z0-9 ]+-----/g, "").trim());
  for (const { pem, lines } of keys) texts.push(pem, pem.replace(/\n/g, "\r\n"), lines.join("\n"));
  return new Set(texts.flatMap((text) => [text, JSON.stringify(text).slice(1, -1)]));
};

// The strings that give away a disguised copy of each collected value: the
// value itself and its base64 cores as they appear in normalized text, and
// its hex form in lowercase. A value with spaces or line breaks is encoded
// both with and without them.
// A private key is also given away by its bytes in base64 or hex and by any
// full line of its body, but for the lines its public half has too.
const disguisedForms = (secrets) => {
  const plain = new Set();
  const hex = new Set();
  const spellings = secrets.flatMap((secret) => {
    const keys = privateKeysIn(secret);
    for (const key of keys) {
      const { lines, bytes } = key;
      const publicHalf = publicHalfOf(key);
      const byteAt = (index) => (index * lines[0].length * 3) / 4;
      lines.forEach((line, index) => {
        const isPublic = publicHalf.includes(bytes.subarray(Math.ceil(byteAt(index)), Math.floor(byteAt(index + 1))));
        if (line.length >= kMinKeyBodyLength && !isPublic) plain.add(line).add(urlSafe(line));
      });
      hex.add(bytes.toString("hex"));
      for (const core of base64Cores(bytes)) plain.add(core);
    }
    return [...spellingsOf(secret, keys)];
  });
  for (const text of spellings) {
    const value = normalize(text);
    if (value.length < 6) continue;
    plain.add(value);
    if (value.length < kMinEncodedLength) continue;
    for (const encoded of new Set([value, text])) {
      const bytes = Buffer.from(encoded, "utf8");
      hex.add(bytes.toString("hex"));
      for (const core of base64Cores(bytes)) plain.add(core);
    }
  }
  return { plain: [...plain], hex: [...hex] };
};

// Whether text (already redacted for exact copies) still carries a
// collected value in a disguised form.
const carriesDisguisedSecret = (text, forms) => {
  const flat = normalize(text);
  if (forms.plain.some((form) => flat.includes(form))) return true;
  const flatLower = flat.toLowerCase();
  return forms.hex.some((form) => flatLower.includes(form));
};

// onHidesMore is called for a text that is shown with more hidden than the
// settings outside OpenClaw's stores (stored) would hide on their own: it holds
// a value from the stores, has a secret by its shape next to a setting's value,
// or is withheld while a value of several words or lines is among them.
const maskWith = (values, { stored = null, onHidesMore = null } = {}) => {
  const secrets = [...values].sort((a, b) => b.length - a.length);
  const forms = disguisedForms(secrets);
  const fromStores = onHidesMore && stored ? secrets.filter((value) => stored.has(value)) : [];
  const storedForms = disguisedForms(fromStores);
  const isLong = Boolean(onHidesMore) && secrets.some((value) => /\s/.test(value) || spellingsOf(value).size > 1);
  return (text) => {
    const original = String(text ?? "");
    const redacted = redactSecrets(original, { secrets });
    if (carriesDisguisedSecret(redacted, forms)) {
      if (onHidesMore && (isLong || carriesDisguisedSecret(original, storedForms))) onHidesMore();
      return kRelayWithheldText;
    }
    const masked = redactSecretText(redactCapabilityUrls(redacted));
    if (redacted === original) return masked;
    const shaped = redactSecretText(redactCapabilityUrls(original));
    const shown = hideShapedWords({ original, shaped, masked });
    if (onHidesMore && shown !== shaped && (shaped !== original || fromStores.some((value) => original.includes(value)))) onHidesMore();
    return shown;
  };
};

// maskText(text) reads the secrets on every call. Reading them and working
// out their disguised forms costs far more than masking one text, so a job
// that masks thousands of texts in a row (the brain archive) uses
// maskText.forPass(): the secrets are read when it calls read(), and every
// value read so far is kept, so one that is removed, or whose file cannot be
// read for a moment, is still masked for as long as the job lasts. masker()
// masks all of them, and read() returns how many there are: a text masked
// when there were fewer is behind. masker(onHidesMore) reports texts that way.
// unreadable() tells whether that last read() missed one of OpenClaw's stores.
// maskText.unreadableStores() names those stores: a reply is still sent then,
// masked with what they held when last read.
// maskText.withheldFor(text) names the settings whose disguised value had the
// text withheld, never a value, for the owner's notice and the log.
const createRelayMasker = ({ rootDir, env = process.env, fsModule = fs }) => {
  const collect = () => readSecretsToMask({ rootDir, env, fsModule });
  const forPass = () => {
    const secrets = [];
    const known = new Set();
    const stored = new Set();
    const refused = new Set();
    let missed = false;
    return {
      secrets,
      read: () => {
        const { secrets: values, stored: fromOpenclaw, strict, unreadable } = collect();
        for (const value of fromOpenclaw) stored.add(String(value).trim());
        for (const value of strict) refused.add(value);
        missed = unreadable.length > 0;
        for (const value of values) {
          if (known.has(value)) continue;
          known.add(value);
          secrets.push(value);
        }
        return secrets.length;
      },
      unreadable: () => missed,
      // Whether only OpenClaw's databases and model files gave this value. It can
      // be an ordinary word there, so a page is not refused for having it in the
      // names and wording around its messages.
      isFromDatabases: (value) => !refused.has(value),
      masker: (onHidesMore) => maskWith(secrets, { stored, onHidesMore }),
      digest: () => crypto.createHash("sha256").update(JSON.stringify([...secrets].sort())).digest("hex"),
    };
  };
  const unreadableStores = () => readRelayOpenclawSecrets({ rootDir, fsModule }).unreadable;
  const withheldFor = (text) => {
    const { secrets, sources } = collect();
    const redacted = redactSecrets(text, { secrets });
    const names = [...secrets]
      .filter((secret) => carriesDisguisedSecret(redacted, disguisedForms([secret])))
      .flatMap((secret) => {
        const found = namesOf(secret, sources);
        return found.length ? found : ["a credential OpenClaw held earlier"];
      });
    const mask = maskWith(secrets);
    return [...new Set(names.map(mask).map((name) => (name === kRelayWithheldText ? "a setting whose name holds a secret" : name)))];
  };
  return Object.assign((text) => maskWith(collect().secrets)(text), { forPass, unreadableStores, withheldFor });
};

module.exports = { createRelayMasker, collectRelaySecrets };
