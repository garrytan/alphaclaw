const fs = require("fs");
const path = require("path");
const { writeFileAtomic, withFileLockSync } = require("./utils/safe-file");
const {
  describeOnDiskAgents,
  normalizeAgentsShapeForRead,
  canonicalizeAgentsForWrite,
} = require("./openclaw-config-migrations");

const resolveOpenclawConfigPath = ({ openclawDir }) =>
  path.join(openclawDir, "openclaw.json");

// openclaw itself accepts JSON5 / ${ENV} / $include configs that this parser
// cannot read. A parse failure here therefore does NOT mean the config is
// broken — it means alphaclaw must not rewrite it, or it would wipe the
// operator's config. Read-only consumers keep the old fallback behavior;
// write-back paths must use readOpenclawConfigForWrite, which fails closed.
class OpenclawConfigReadError extends Error {
  constructor(message, { configPath, cause } = {}) {
    super(message);
    this.name = "OpenclawConfigReadError";
    this.code = "OPENCLAW_CONFIG_UNREADABLE";
    this.configPath = configPath;
    if (cause) this.cause = cause;
  }
}

const kConfigCacheMaxEntries = 64;
// Guard against coarse filesystem mtime/ctime ticks (1-4ms on Linux ext4/tmpfs)
// where an equal-length external write inside the same tick leaves stat fields
// unchanged.
const kRacyStatWindowMs = 50;
const openclawConfigCache = new Map();

const invalidateOpenclawConfigCache = (configPath = null) => {
  if (!configPath) {
    openclawConfigCache.clear();
    return;
  }
  openclawConfigCache.delete(path.resolve(configPath));
};

const readStatSignature = (resolvedPath) => {
  if (typeof fs.statSync !== "function") return null;
  try {
    const stat = fs.statSync(resolvedPath, { bigint: true });
    return {
      dev: stat.dev,
      ino: stat.ino,
      size: stat.size,
      mtime: stat.mtimeNs ?? stat.mtimeMs,
      ctime: stat.ctimeNs ?? stat.ctimeMs,
      mtimeMs: Number(stat.mtimeMs),
      ctimeMs: Number(stat.ctimeMs),
    };
  } catch {
    return null;
  }
};

const statMatches = (cached, sig) =>
  cached.dev === sig.dev &&
  cached.ino === sig.ino &&
  cached.size === sig.size &&
  cached.mtime === sig.mtime &&
  cached.ctime === sig.ctime;

const readOpenclawConfig = ({
  fsModule = fs,
  openclawDir,
  fallback = {},
  configPath = resolveOpenclawConfigPath({ openclawDir }),
} = {}) => {
  const useCache = fsModule === fs;
  const resolvedPath = useCache ? path.resolve(configPath) : null;
  try {
    let sig = null;
    if (useCache) {
      sig = readStatSignature(resolvedPath);
      if (sig) {
        const cached = openclawConfigCache.get(resolvedPath);
        if (cached && statMatches(cached, sig)) {
          return structuredClone(cached.value);
        }
      } else {
        openclawConfigCache.delete(resolvedPath);
      }
    }
    const raw = fsModule.readFileSync(configPath, "utf8");
    // Present beta's keyed `agents.entries` to every reader as `agents.list`.
    const normalized = normalizeAgentsShapeForRead(JSON.parse(raw));
    if (useCache && sig) {
      const latestStatMs = Math.max(sig.mtimeMs, sig.ctimeMs);
      const isRacy =
        Number.isFinite(latestStatMs) &&
        Date.now() - latestStatMs < kRacyStatWindowMs;
      if (!isRacy) {
        if (openclawConfigCache.size >= kConfigCacheMaxEntries) {
          const oldestKey = openclawConfigCache.keys().next().value;
          if (oldestKey !== undefined) openclawConfigCache.delete(oldestKey);
        }
        openclawConfigCache.set(resolvedPath, { ...sig, value: normalized });
        return structuredClone(normalized);
      }
      openclawConfigCache.delete(resolvedPath);
    }
    return normalized;
  } catch {
    if (useCache) openclawConfigCache.delete(resolvedPath);
    return fallback;
  }
};

// Describe the agents roster currently persisted on disk (shape, legacy
// markers, size), so a write can canonicalize relative to it. A
// missing/unparseable file has no roster.
const readOnDiskAgents = ({ fsModule = fs, openclawDir } = {}) => {
  const configPath = resolveOpenclawConfigPath({ openclawDir });
  try {
    return describeOnDiskAgents(JSON.parse(fsModule.readFileSync(configPath, "utf8")));
  } catch {
    return describeOnDiskAgents({});
  }
};

// Single-parse helper shared by readOpenclawConfigForWrite and
// updateOpenclawConfig so the write path never reads/parses openclaw.json twice.
const readParsedConfigForWrite = ({ fsModule = fs, openclawDir } = {}) => {
  const configPath = resolveOpenclawConfigPath({ openclawDir });
  let raw;
  try {
    raw = fsModule.readFileSync(configPath, "utf8");
  } catch (error) {
    if (error && error.code === "ENOENT") return {};
    throw new OpenclawConfigReadError(
      `Cannot read ${configPath}: ${error.message}`,
      { configPath, cause: error },
    );
  }
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("config root is not an object");
    }
    return parsed;
  } catch (error) {
    throw new OpenclawConfigReadError(
      `Refusing to overwrite ${configPath}: existing file is not JSON alphaclaw can parse ` +
        `(openclaw allows JSON5/env includes). Fix or migrate the file manually. (${error.message})`,
      { configPath, cause: error },
    );
  }
};

// Fail-closed read for callers that will write the config back. A missing
// file is a legitimate empty config; an existing file we cannot parse throws.
const readOpenclawConfigForWrite = ({ fsModule = fs, openclawDir } = {}) =>
  normalizeAgentsShapeForRead(
    readParsedConfigForWrite({ fsModule, openclawDir }),
  );

// While Delete Agent has asked the gateway to delete an agent, OpenClaw is
// committing its own config change; an AlphaClaw write landing in that
// window would put the deleted agent back (and Doctor then exits 1 on the
// journaled, trashed agent). Every AlphaClaw config write goes through
// writeOpenclawConfig, so the in-process gate lives here.
class OpenclawConfigWriteBlockedError extends Error {
  constructor(message) {
    super(message);
    this.name = "OpenclawConfigWriteBlockedError";
    this.code = "OPENCLAW_CONFIG_WRITE_BLOCKED";
    this.status = 409;
  }
}

let configWriteGate = null;

const setOpenclawConfigWriteGate = (message) => {
  configWriteGate = message ? String(message) : null;
};

const writeOpenclawConfig = ({
  fsModule = fs,
  openclawDir,
  config = {},
  spacing = 2,
  // When the on-disk roster is already known (e.g. inside updateOpenclawConfig
  // which just read the file), pass it to skip the peek read.
  onDiskAgents,
} = {}) => {
  if (configWriteGate) throw new OpenclawConfigWriteBlockedError(configWriteGate);
  const configPath = resolveOpenclawConfigPath({ openclawDir });
  const onDisk =
    onDiskAgents === undefined
      ? readOnDiskAgents({ fsModule, openclawDir })
      : onDiskAgents;
  // The in-memory config is list-shaped (normalized on read) and may carry
  // AlphaClaw's in-memory `default` marker; write the canonical 2026.10
  // roster (keyed entries, no markers, explicit ownership for fleets).
  const toWrite = canonicalizeAgentsForWrite(config, onDisk);
  writeFileAtomic(configPath, JSON.stringify(toWrite, null, spacing), {
    fsModule,
    mode: 0o600,
  });
  if (fsModule === fs) invalidateOpenclawConfigCache(configPath);
  return configPath;
};

// Serialized read-modify-write for openclaw.json shared by the server and CLI.
const updateOpenclawConfig = ({
  fsModule = fs,
  openclawDir,
  mutate,
  spacing = 2,
} = {}) => {
  const configPath = resolveOpenclawConfigPath({ openclawDir });
  // 1s cap (not 5s): the sync lock busy-waits on the event loop; a contended
  // lock degrades to a fast retryable error instead of a multi-second freeze.
  return withFileLockSync(configPath, () => {
    // Parse once and capture the on-disk roster BEFORE read-normalization
    // flattens agents.entries into agents.list.
    const parsed = readParsedConfigForWrite({ fsModule, openclawDir });
    const onDiskAgents = describeOnDiskAgents(parsed);
    const config = normalizeAgentsShapeForRead(parsed);
    const result = mutate(config) || {};
    // A mutate that changed nothing signals skipWrite — the operator's file
    // must not be round-tripped (mtime churn, format normalization, config
    // watchers) for a read-only decision.
    if (result.skipWrite !== true) {
      writeOpenclawConfig({ fsModule, openclawDir, config, spacing, onDiskAgents });
    }
    return { configPath, config, ...result };
  }, { fsModule, timeoutMs: 1000 });
};

module.exports = {
  resolveOpenclawConfigPath,
  OpenclawConfigReadError,
  OpenclawConfigWriteBlockedError,
  setOpenclawConfigWriteGate,
  invalidateOpenclawConfigCache,
  readOpenclawConfig,
  readOpenclawConfigForWrite,
  readOnDiskAgents,
  updateOpenclawConfig,
  writeOpenclawConfig,
};
