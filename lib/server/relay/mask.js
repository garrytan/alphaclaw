const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { collectSecretValues, hideShapedWords, redactCapabilityUrls, redactSecretText, redactSecrets } = require("../utils/redact");
const { parseEnvFileContent } = require("../utils/env-file-format");
const { timingSafeStringEqual } = require("../utils/timing-safe");
const { relayPaths, kRelayWithheldText } = require("./constants");
const { readInternalSecret, readRelaySecrets } = require("./provision");
const { getDeploymentEnvBaseline, kDeploymentSecretEnvKeys } = require("../deployment-only-env");
const { readOpenclawSecrets } = require("./openclaw-secrets");
const { openReadOnlySqlite } = require("../../plugin/relay-guard/sqlite");

// Text that leaves the box over the relay (the bridge's replies and the box
// agent's own relay_send / relay_reply) is masked first, against the same
// secret set the other off-box paths use: secret-named env values, every
// .env value, the credentials in openclaw.json, and the relay's own
// workspace key, agent tokens and internal secret, plus the remote side's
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

const readRelayOpenclawSecrets = ({ rootDir, fsModule = fs }) => {
  const openclawDir = path.join(rootDir, ".openclaw");
  return { openclawDir, ...readOpenclawSecrets({ openclawDir, fsModule }) };
};

// { secrets, stored, strict, unreadable }: every value to mask, those of them
// that OpenClaw keeps, those that something other than its databases and model
// files holds now, and the OpenClaw stores that could not be read just now
// (openclaw-secrets.js).
const readSecretsToMask = ({ rootDir, env = process.env, fsModule = fs }) => {
  const paths = relayPaths(rootDir);
  const { openclawDir, values: openclawValues, strict, unreadable } = readRelayOpenclawSecrets({ rootDir, fsModule });
  const relay = readRelaySecrets(paths, fsModule);
  const relayValues = [relay?.workspaceKey, ...Object.values(relay?.agents || {}).map((agent) => agent?.token)];
  try {
    relayValues.push(readInternalSecret(paths, fsModule));
  } catch {}
  relayValues.push(...readRemoteValues(paths, fsModule));
  relayValues.push(readProvenanceKeyBody(paths, fsModule));
  relayValues.push(readFileValue(path.join(openclawDir, ".alphaclaw", "agent-admin-token"), fsModule));
  relayValues.push(...readDeploymentSecretValues());
  const ownEnv = Object.fromEntries(Object.entries(env).filter(([key, value]) => !isKeyringDefault(key, value)));
  const ownVars = [...readEnvFileVars(rootDir, fsModule).filter((entry) => !isKeyringDefault(entry?.key, entry?.value)), ...relayValues.map((value) => ({ value }))];
  const collectWith = (values) => collectSecretValues({ env: ownEnv, envFileVars: [...ownVars, ...values.map((value) => ({ value }))] });
  return { secrets: collectWith(openclawValues), stored: openclawValues, strict: collectWith(strict), unreadable };
};
const collectRelaySecrets = (options) => readSecretsToMask(options).secrets;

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

// A value as it can appear inside other text: as it is, inside a JSON string
// (a line break written as \\n), and a PEM key's body without its header.
const spellingsOf = (secret) => {
  const texts = [secret];
  if (secret.includes("-----BEGIN ")) texts.push(secret.replace(/-----[A-Z0-9 ]+-----/g, "").trim());
  return new Set(texts.flatMap((text) => [text, JSON.stringify(text).slice(1, -1)]));
};

// The strings that give away a disguised copy of each collected value: the
// value itself and its base64 cores as they appear in normalized text, and
// its hex form in lowercase. A value with spaces or line breaks is encoded
// both with and without them.
const disguisedForms = (secrets) => {
  const plain = new Set();
  const hex = new Set();
  for (const text of secrets.flatMap((secret) => [...spellingsOf(secret)])) {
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
  return Object.assign((text) => maskWith(collect().secrets)(text), { forPass, unreadableStores });
};

module.exports = { createRelayMasker, collectRelaySecrets };
