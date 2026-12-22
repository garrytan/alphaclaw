const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { collectSecretValues, redactCapabilityUrls, redactSecretText, redactSecrets } = require("../utils/redact");
const { parseEnvFileContent } = require("../utils/env-file-format");
const { timingSafeStringEqual } = require("../utils/timing-safe");
const { readOpenclawConfig } = require("../openclaw-config");
const { relayPaths, kRelayWithheldText } = require("./constants");
const { readInternalSecret, readRelaySecrets } = require("./provision");
const { getDeploymentEnvBaseline, kDeploymentSecretEnvKeys } = require("../deployment-only-env");
const { openReadOnlySqlite } = require("../../plugin/relay-guard/sqlite");

// Text that leaves the box over the relay (the bridge's replies and the box
// agent's own relay_send / relay_reply) is masked first, against the same
// secret set the other off-box paths use: secret-named env values, every
// .env value, the credentials in openclaw.json, and the relay's own
// workspace key, agent tokens and internal secret, plus the remote side's
// binding tokens and wake URLs (remote.db), the agent-admin token and the
// auth-profile keys, and the deployment secrets (SETUP_PASSWORD and the
// platform tokens) by key, from the deployment environment recorded at boot
// and from process.env, whatever env the caller passed. Read on every call,
// so a rotated value is masked without a restart. Everything else derives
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
    return parseEnvFileContent(fsModule.readFileSync(path.join(rootDir, ".env"), "utf8"));
  } catch {
    return [];
  }
};

// GOG_KEYRING_PASSWORD left at its published default (bin/alphaclaw.js sets
// it to the product's name) is not a secret: it is in AlphaClaw's own source,
// and masking it turned every reply that mentioned the product into "***".
// Only that variable at that value is skipped. Every other collected value
// is masked, a plain word included: a password like "bluemonkey" is still a
// secret, and so is any other setting whose value happens to be "alphaclaw".
const kGogKeyringPasswordKey = "GOG_KEYRING_PASSWORD";
const kGogKeyringDefaultPassword = "alphaclaw";
const isKeyringDefault = (key, value) =>
  key === kGogKeyringPasswordKey && timingSafeStringEqual(String(value ?? ""), kGogKeyringDefaultPassword);

const readDeploymentSecretValues = () => {
  const values = [];
  for (const source of [getDeploymentEnvBaseline() || {}, process.env]) {
    for (const key of kDeploymentSecretEnvKeys) {
      if (!isKeyringDefault(key, source[key])) values.push(source[key]);
    }
  }
  return values;
};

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

// Every credential-looking string in each agent's auth-profiles.json.
const kAuthProfileKeyPattern = /^(?:key|api[-_]?key|token|access|refresh|access[-_]?token|refresh[-_]?token|id[-_]?token|secret|client[-_]?secret|password)$/i;
const readAuthProfileValues = (openclawDir, fsModule) => {
  const values = [];
  const walk = (value, key, depth) => {
    if (depth > 8 || value == null) return;
    if (typeof value === "string") {
      if (kAuthProfileKeyPattern.test(key)) values.push(value);
      return;
    }
    if (typeof value !== "object") return;
    for (const [childKey, child] of Object.entries(value)) walk(child, childKey, depth + 1);
  };
  let agents = [];
  try {
    agents = fsModule.readdirSync(path.join(openclawDir, "agents"));
  } catch {
    return values;
  }
  for (const agent of agents) {
    const raw = readFileValue(path.join(openclawDir, "agents", agent, "agent", "auth-profiles.json"), fsModule);
    if (!raw) continue;
    try {
      walk(JSON.parse(raw), "", 0);
    } catch {}
  }
  return values;
};

const collectRelaySecrets = ({ rootDir, env = process.env, fsModule = fs }) => {
  const paths = relayPaths(rootDir);
  const openclawDir = path.join(rootDir, ".openclaw");
  const config = readOpenclawConfig({ fsModule, openclawDir, fallback: null });
  const relay = readRelaySecrets(paths, fsModule);
  const relayValues = [relay?.workspaceKey, ...Object.values(relay?.agents || {}).map((agent) => agent?.token)];
  try {
    relayValues.push(readInternalSecret(paths, fsModule));
  } catch {}
  relayValues.push(...readRemoteValues(paths, fsModule));
  relayValues.push(readProvenanceKeyBody(paths, fsModule));
  relayValues.push(readFileValue(path.join(openclawDir, ".alphaclaw", "agent-admin-token"), fsModule));
  relayValues.push(...readAuthProfileValues(openclawDir, fsModule));
  relayValues.push(...readDeploymentSecretValues());
  return collectSecretValues({
    env: Object.fromEntries(Object.entries(env).filter(([key, value]) => !isKeyringDefault(key, value))),
    envFileVars: [
      ...readEnvFileVars(rootDir, fsModule).filter((entry) => !isKeyringDefault(entry?.key, entry?.value)),
      ...relayValues.map((value) => ({ value })),
    ],
    configObjects: config && typeof config === "object" ? [config] : [],
  });
};

const kZeroWidthPattern = /[\u00ad\u180e\u200b-\u200f\u2060-\u2064\ufeff]/g;
const kMinEncodedLength = 8;
const normalize = (text) => String(text).replace(kZeroWidthPattern, "").replace(/\s+/g, "");

// The base64 characters that depend only on the value's own bytes, for a
// value starting at each of the three byte offsets in a longer encoded run.
const base64Cores = (bytes) => {
  const cores = [];
  for (const offset of [0, 1, 2]) {
    const encoded = Buffer.concat([Buffer.alloc(offset), bytes]).toString("base64");
    const core = encoded.slice([0, 2, 3][offset], Math.floor((bytes.length + offset) / 3) * 4);
    if (core.length >= kMinEncodedLength) cores.push(core, core.replace(/\+/g, "-").replace(/\//g, "_"));
  }
  return cores;
};

// The strings that give away a disguised copy of each collected value: the
// value itself and its base64 cores as they appear in normalized text, and
// its hex form in lowercase.
const disguisedForms = (secrets) => {
  const plain = new Set();
  const hex = new Set();
  for (const secret of secrets) {
    const value = normalize(secret);
    if (value.length < 6) continue;
    plain.add(value);
    if (value.length < kMinEncodedLength) continue;
    const bytes = Buffer.from(value, "utf8");
    hex.add(bytes.toString("hex"));
    for (const core of base64Cores(bytes)) plain.add(core);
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

const maskWith = (values) => {
  const secrets = [...values].sort((a, b) => b.length - a.length);
  const forms = disguisedForms(secrets);
  return (text) => {
    const redacted = redactSecrets(String(text ?? ""), { secrets });
    if (carriesDisguisedSecret(redacted, forms)) return kRelayWithheldText;
    return redactSecretText(redactCapabilityUrls(redacted));
  };
};

// maskText(text) reads the secrets on every call. Reading them and working
// out their disguised forms costs far more than masking one text, so a job
// that masks thousands of texts in a row (the brain archive) uses
// maskText.forPass(): the secrets are read when it calls read(), and every
// value read so far is kept, so one that is removed, or whose file cannot be
// read for a moment, is still masked for as long as the job lasts. secrets
// lists them in the order they were first read, and masker(from) masks the
// ones from that place on.
const createRelayMasker = ({ rootDir, env = process.env, fsModule = fs }) => {
  const collect = () => collectRelaySecrets({ rootDir, env, fsModule });
  const forPass = () => {
    const secrets = [];
    const known = new Set();
    return {
      secrets,
      read: () => {
        for (const value of collect()) {
          if (known.has(value)) continue;
          known.add(value);
          secrets.push(value);
        }
        return secrets.length;
      },
      masker: (from = 0) => maskWith(secrets.slice(from)),
      digest: () => crypto.createHash("sha256").update(JSON.stringify([...secrets].sort())).digest("hex"),
    };
  };
  return Object.assign((text) => maskWith(collect())(text), { forPass });
};

module.exports = { createRelayMasker, collectRelaySecrets };
