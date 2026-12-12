const fs = require("fs");
const { ENV_FILE_PATH, kKnownVars } = require("./constants");
const { withFileLockSync, writeFileAtomic } = require("./utils/safe-file");
const {
  kBootManagedEnvKeys,
  getDeploymentEnvBaseline,
  resolveEnvFileOverlay,
} = require("./deployment-only-env");
const { stripLineBreaks, normalizeEnvKey } = require("./utils/env-values");
const { formatEnvValue, parseEnvFileContent } = require("./utils/env-file-format");

const kEnvWatchDebounceMs = 250;
let envWatchDebounceTimer = null;
let envWatchListener = null;
let lastLoadedEnvSignature = null;
let pendingSelfWriteSignature = null;

// One entry per key, at its last position. Its value is the one boot and
// reload apply (resolveEnvFileOverlay): the last non-empty value, so Envars
// shows the live value of "KEY=a" then "KEY=" and the next save keeps it.
// Trailing whitespace is dropped: the line trim on read always dropped it from
// a bare value, and inside quotes it would now survive, so a key pasted with a
// trailing space would reach the provider with it.
const normalizeEnvVars = (vars) => {
  const byKey = new Map();
  for (const entry of vars || []) {
    const key = normalizeEnvKey(entry?.key || "");
    if (!key) continue;
    const value = stripLineBreaks(entry?.value || "").trimEnd();
    const earlier = byKey.get(key);
    byKey.delete(key);
    byKey.set(key, { key, value: value || earlier?.value || "" });
  }
  return Array.from(byKey.values());
};

// Every line in file order, duplicates included: the effective value of a
// duplicated key is its last non-empty line (resolveEnvFileOverlay), so a
// signature that collapsed duplicates would miss an edit to that line.
// Deployment-only keys are left out because a reload never applies them.
const buildEnvSignature = (vars) =>
  JSON.stringify(
    (vars || [])
      .map((entry) => [normalizeEnvKey(entry?.key || ""), stripLineBreaks(entry?.value || "")])
      .filter(([key]) => key && !kDeploymentOnlyEnvKeys.has(key)),
  );

const readRawEnvFile = () => parseEnvFileContent(fs.readFileSync(ENV_FILE_PATH, "utf8"));

const readEnvFile = () => {
  try {
    return normalizeEnvVars(readRawEnvFile());
  } catch {
    return [];
  }
};

class EnvFileReadError extends Error {
  constructor(message, { filePath = ENV_FILE_PATH, cause } = {}) {
    super(message);
    this.name = "EnvFileReadError";
    this.code = "ENV_FILE_UNREADABLE";
    this.filePath = filePath;
    if (cause) this.cause = cause;
    if (cause?.code) this.errnoCode = cause.code;
  }
}

// Strict variant for write and secret-redaction sources: a legitimately-absent
// file (ENOENT) is empty, but a real read failure (EACCES/EIO) THROWS
// EnvFileReadError so callers fail closed instead of wiping existing settings.
const readEnvFileStrict = () => {
  try {
    return normalizeEnvVars(readRawEnvFile());
  } catch (error) {
    if (error?.code === "ENOENT") return [];
    const reason = error?.message || String(error || "read failed");
    const suffix =
      error?.code && !reason.includes(String(error.code))
        ? ` (${error.code})`
        : "";
    throw new EnvFileReadError(`Could not read ${ENV_FILE_PATH}: ${reason}${suffix}`, {
      filePath: ENV_FILE_PATH,
      cause: error,
    });
  }
};

// Keys already reported as not exactly writable, so each is logged once per
// process rather than on every save.
const inexactEnvKeysReported = new Set();

// Atomic (temp+rename): a reader — including the fs.watchFile watcher's
// signature check — never observes a torn .env. The self-write signature is
// recorded exactly as before so the watcher still suppresses our own writes.
// Values are written shell-safe (utils/env-file-format.js), and the file ends
// with a newline so an appended line never joins the last one.
const writeEnvFile = (vars) => {
  const lines = [];
  const normalizedVars = normalizeEnvVars(vars);
  for (const { key, value } of normalizedVars) {
    const { text, exact } = formatEnvValue(value);
    if (!exact && !inexactEnvKeysReported.has(key)) {
      inexactEnvKeysReported.add(key);
      console.warn(
        `[alphaclaw] .env: ${key} mixes a single quote with a double quote, $, backtick or backslash; bash reads it exactly but OpenClaw's dotenv does not. Change it in Envars.`,
      );
    }
    lines.push(`${key}=${text}`);
  }
  // Secret-bearing: 0600 on a fresh inode (umask-default 0644 leaked API keys
  // to every same-host reader).
  writeFileAtomic(ENV_FILE_PATH, lines.length ? `${lines.join("\n")}\n` : "", { mode: 0o600 });
  pendingSelfWriteSignature = buildEnvSignature(normalizedVars);
};

// Locked read-modify-write for concurrent writers (UI route vs agent-admin
// API vs CLI). Atomic writes alone prevent torn files, not lost updates —
// two unserialized read-modify-write cycles still clobber each other. Uses the
// strict reader so an existing-but-unreadable .env fails closed instead of
// being treated as empty and wiped. Returning null skips writing.
const updateEnvFile = (mutator) =>
  withFileLockSync(ENV_FILE_PATH, () => {
    const current = readEnvFileStrict();
    const result = mutator(current);
    if (result === null) return current;
    const next = normalizeEnvVars(result ?? current);
    writeEnvFile(next);
    return next;
  });

// Deployment-only keys are never applied from the (agent-writable) .env, at
// boot or at runtime. The shared list lives in ./deployment-only-env so this
// runtime reloadEnv skip and the boot skip in bin/alphaclaw.js can never
// drift apart.
const kDeploymentOnlyEnvKeys = new Set(
  require("./deployment-only-env").kDeploymentOnlyEnvKeys,
);
const kReloadSkippedKeys = new Set([...kDeploymentOnlyEnvKeys, ...kBootManagedEnvKeys]);

const readRawEnvEntries = () => {
  try {
    return readRawEnvFile().map(({ key, value }) => ({
      key: normalizeEnvKey(key),
      value: stripLineBreaks(value),
    }));
  } catch {
    return [];
  }
};

// A reload makes process.env what a fresh boot would make it: the deployment
// environment recorded at boot, overlaid with the .env file's non-empty values
// (resolveEnvFileOverlay, the rule bin/alphaclaw.js uses). A key whose .env
// line is empty or gone falls back to its deployment value, and is removed
// only when the deployment never set it. Without a recorded baseline (a
// caller that did not boot through bin) an empty or missing key is removed.
// Deployment-only and boot-managed keys are never touched.
const reloadEnv = () => {
  const entries = readRawEnvEntries();
  const overlay = resolveEnvFileOverlay(entries);
  const baseline = getDeploymentEnvBaseline();
  const signature = buildEnvSignature(entries);
  // Key names only, never values: whatever a key is called, its value may be
  // a credential (a database URL with an embedded password, for one).
  const added = [];
  const updated = [];
  const restored = [];
  const removed = [];

  const keys = new Set([...entries.map(({ key }) => key), ...kKnownVars.map((v) => v.key)]);
  for (const key of keys) {
    if (!key || kReloadSkippedKeys.has(key)) continue;
    const current = process.env[key];
    const fromFile = overlay.get(key);
    const fromDeployment = baseline?.[key] || undefined;
    const target = fromFile ?? fromDeployment;
    if (target === undefined) {
      if (current) {
        removed.push(key);
        delete process.env[key];
      }
      continue;
    }
    if (target === current) continue;
    if (fromFile === undefined) restored.push(key);
    else (current ? updated : added).push(key);
    process.env[key] = target;
  }

  const changes = [
    ["added", added],
    ["changed", updated],
    ["restored from deployment env", restored],
    ["removed", removed],
  ].filter(([, keys]) => keys.length);
  if (changes.length) {
    console.log(
      `[alphaclaw] Env updated: ${changes.map(([label, keys]) => `${label} ${keys.join(", ")}`).join("; ")}`,
    );
  }

  lastLoadedEnvSignature = signature;
  return changes.length > 0;
};

const readEnvFileSignature = () => {
  try {
    return buildEnvSignature(readRawEnvFile());
  } catch {
    return null;
  }
};

const stopEnvWatcher = () => {
  if (envWatchDebounceTimer) {
    clearTimeout(envWatchDebounceTimer);
    envWatchDebounceTimer = null;
  }
  if (envWatchListener) {
    const listener = envWatchListener;
    envWatchListener = null;
    try {
      fs.unwatchFile(ENV_FILE_PATH, listener);
    } catch {}
  }
};

const startEnvWatcher = () => {
  stopEnvWatcher();
  try {
    const listener = () => {
      if (envWatchDebounceTimer) clearTimeout(envWatchDebounceTimer);
      envWatchDebounceTimer = setTimeout(() => {
        envWatchDebounceTimer = null;
        const signature = readEnvFileSignature();
        if (signature && signature === pendingSelfWriteSignature) {
          pendingSelfWriteSignature = null;
          lastLoadedEnvSignature = signature;
          return;
        }
        pendingSelfWriteSignature = null;
        if (signature && signature === lastLoadedEnvSignature) return;
        console.log(
          `[alphaclaw] ${ENV_FILE_PATH} changed externally, reloading...`,
        );
        reloadEnv();
      }, kEnvWatchDebounceMs);
      envWatchDebounceTimer.unref?.();
    };
    envWatchListener = listener;
    fs.watchFile(ENV_FILE_PATH, { interval: 2000 }, listener);
  } catch {
    envWatchListener = null;
  }
};

module.exports = {
  EnvFileReadError,
  normalizeEnvVars,
  normalizeEnvKey,
  readEnvFile,
  readEnvFileStrict,
  writeEnvFile,
  updateEnvFile,
  reloadEnv,
  startEnvWatcher,
  stopEnvWatcher,
};
