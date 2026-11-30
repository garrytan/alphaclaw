// Required plugins (ALPHACLAW_REQUIRED_PLUGINS, deployment env only): the
// plugin ids the gateway must have loaded before AlphaClaw lets it serve.
// OpenClaw skips an enabled plugin it cannot load with only a warning
// (openclaw/openclaw#207906), so a guard plugin can silently be absent. This
// module is the pure half: parsing the list, the pre-launch check that only
// says "missing" when the answer is certain, and the readers for the two
// post-boot sources (the gateway's "server listening" line and plugins.list).
// The hold and its timers live in required-plugins-guard.js. Design:
// docs/designs/required-plugins.md.
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const kRequiredPluginsEnvKey = "ALPHACLAW_REQUIRED_PLUGINS";
const kPluginIdPattern = /^[a-z0-9][a-z0-9._@/-]{0,127}$/;
const kEntryCandidates = Object.freeze(["index.ts", "index.js", "index.mjs", "index.cjs"]);
const kTreeHashMaxFiles = 2000;
const kTreeHashMaxBytes = 50 * 1024 * 1024;
const kTreeHashSkipDirs = new Set(["node_modules", ".git"]);

// OpenClaw compares plugin policy ids lowercased (normalizePluginPolicyId).
const normalizePluginId = (value) => String(value ?? "").trim().toLowerCase();

// A malformed token is kept: it can never resolve, so a typo holds the
// gateway loudly instead of silently dropping a guard from the list.
const parseRequiredPlugins = (raw) => {
  const ids = [];
  const malformed = [];
  for (const token of String(raw || "").split(/[\s,]+/)) {
    if (!token) continue;
    const id = normalizePluginId(token);
    if (!kPluginIdPattern.test(id)) {
      if (!malformed.includes(token.slice(0, 80))) malformed.push(token.slice(0, 80));
      continue;
    }
    if (!ids.includes(id)) ids.push(id);
  }
  return { ids, malformed };
};

// Read once, from the environment AlphaClaw started with: the key is
// deployment-only (deployment-only-env.js), so no .env loader can set it.
const kRequiredPlugins = Object.freeze(parseRequiredPlugins(process.env[kRequiredPluginsEnvKey]));
const isRequiredPluginsConfigured = (list = kRequiredPlugins) =>
  list.ids.length > 0 || list.malformed.length > 0;

const kMetadataMaxBytes = 1024 * 1024;
// Plugin metadata comes from paths openclaw.json names: open without
// blocking (a FIFO never hangs the server), read only a regular file, and
// only up to 1 MB.
const readBounded = (fsImpl, file, maxBytes) => {
  let fd = null;
  try {
    fd = fsImpl.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK || 0));
    const stat = fsImpl.fstatSync(fd);
    if (!stat.isFile() || stat.size > maxBytes) return null;
    const buffer = Buffer.alloc(stat.size);
    let read = 0;
    while (read < stat.size) {
      const n = fsImpl.readSync(fd, buffer, read, stat.size - read, read);
      if (n <= 0) break;
      read += n;
    }
    return buffer.subarray(0, read);
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        fsImpl.closeSync(fd);
      } catch {}
    }
  }
};
const readJson = (fsImpl, file) => {
  const bytes = readBounded(fsImpl, file, kMetadataMaxBytes);
  if (!bytes) return null;
  try {
    return JSON.parse(bytes.toString("utf8"));
  } catch {
    return null;
  }
};
const isFile = (fsImpl, file) => {
  try {
    return fsImpl.statSync(file).isFile();
  } catch {
    return false;
  }
};
const isDir = (fsImpl, dir) => {
  try {
    return fsImpl.statSync(dir).isDirectory();
  } catch {
    return false;
  }
};
const idList = (value) => (Array.isArray(value) ? value.map(normalizePluginId).filter(Boolean) : null);

// The plugin roots plugins.load.paths names whose manifest has this id.
const findLoadPathRoots = ({ cfg, id, fsImpl, baseDir }) => {
  const roots = [];
  const paths = Array.isArray(cfg?.plugins?.load?.paths) ? cfg.plugins.load.paths : [];
  for (const entry of paths) {
    if (typeof entry !== "string" || !entry.trim()) continue;
    const dir = path.resolve(baseDir, entry.trim());
    if (!isDir(fsImpl, dir)) continue;
    const manifest = readJson(fsImpl, path.join(dir, "openclaw.plugin.json"));
    if (manifest && normalizePluginId(manifest.id) === id) roots.push(dir);
  }
  return roots;
};

// "missing" only for what OpenClaw would certainly not load; "unknown" for
// anything this module cannot decide (an install location it does not read,
// an unreadable manifest, a TypeScript entry). The post-boot check decides
// those.
const checkEntryFile = ({ root, fsImpl }) => {
  const pkg = readJson(fsImpl, path.join(root, "package.json"));
  const extensions = pkg?.openclaw?.extensions;
  if (pkg?.openclaw && extensions !== undefined && extensions !== null) {
    if (!Array.isArray(extensions) || extensions.length === 0) return { state: "unknown" };
    if (extensions.some((entry) => typeof entry !== "string" || !entry.trim())) return { state: "unknown" };
    // OpenClaw also resolves a declared entry through openclaw.runtimeExtensions
    // and built candidates (dist/*.js for a .ts entry), so an absent declared
    // file is not a certain miss: the post-boot check decides.
    const absent = extensions.filter((entry) => !isFile(fsImpl, path.resolve(root, entry.trim())));
    return absent.length ? { state: "unknown" } : { state: "ok" };
  }
  return kEntryCandidates.some((name) => isFile(fsImpl, path.join(root, name)))
    ? { state: "ok" }
    : { state: "missing", reason: "entry_file_missing" };
};

const staticPreflight = ({ cfg, list = kRequiredPlugins, fsImpl = fs, baseDir = process.cwd() } = {}) => {
  const results = list.malformed.map((token) => ({ id: token, state: "missing", reason: "malformed_id" }));
  const plugins = cfg?.plugins && typeof cfg.plugins === "object" ? cfg.plugins : {};
  const deny = idList(plugins.deny) || [];
  const allow = idList(plugins.allow);
  const entries = plugins.entries && typeof plugins.entries === "object" ? plugins.entries : {};
  const entryFor = (id) => {
    for (const [key, value] of Object.entries(entries)) {
      if (normalizePluginId(key) === id) return value;
    }
    return undefined;
  };
  for (const id of list.ids) {
    let verdict;
    if (plugins.enabled === false) verdict = { state: "missing", reason: "plugins_disabled" };
    else if (deny.includes(id)) verdict = { state: "missing", reason: "denied" };
    else if (entryFor(id)?.enabled === false) verdict = { state: "missing", reason: "entry_disabled" };
    else if (allow && allow.length > 0 && !allow.includes(id)) verdict = { state: "missing", reason: "not_allowed" };
    else {
      const roots = findLoadPathRoots({ cfg, id, fsImpl, baseDir });
      if (roots.length === 0) verdict = { state: "unknown" };
      else {
        const checks = roots.map((root) => checkEntryFile({ root, fsImpl }));
        verdict = checks.some((check) => check.state === "ok")
          ? { state: "ok" }
          : checks.some((check) => check.state === "unknown")
            ? { state: "unknown" }
            : checks.find((check) => check.state === "missing");
      }
    }
    results.push({ id, ...verdict });
  }
  return { results, missing: results.filter((row) => row.state === "missing") };
};

// OpenClaw logs "http server listening (N plugins: a, b; 2.1s)" after its
// runtime plugins attached (the ids are the registry's loaded ones). null
// when the line does not carry the list (another build's format).
const kListeningPattern = /server listening \((\d+) plugins?(?::\s*([^;)]*))?(?:[;,][^)]*)?\)/i;
const parseListeningLine = (text) => {
  const match = kListeningPattern.exec(String(text || ""));
  if (!match) return null;
  const count = Number(match[1]);
  const ids = String(match[2] || "")
    .split(",")
    .map(normalizePluginId)
    .filter(Boolean);
  if (count !== ids.length) return null;
  return { ids };
};

const judgeLoadedIds = ({ loadedIds, list = kRequiredPlugins }) => {
  const loaded = new Set((loadedIds || []).map(normalizePluginId));
  const missing = [
    ...list.malformed.map((token) => ({ id: token, state: "malformed_id" })),
    ...list.ids.filter((id) => !loaded.has(id)).map((id) => ({ id, state: "not_loaded" })),
  ];
  return { verdict: missing.length ? "missing" : "active", missing };
};

// plugins.list answer: only runtime.state "active" counts; a plugin absent
// from the list is missing. A malformed answer is unverified.
const judgePluginsList = ({ body, list = kRequiredPlugins }) => {
  if (!body || !Array.isArray(body.plugins)) return { verdict: "unverified", missing: [] };
  const byId = new Map(body.plugins.map((plugin) => [normalizePluginId(plugin?.id), plugin]));
  const missing = list.malformed.map((token) => ({ id: token, state: "malformed_id" }));
  for (const id of list.ids) {
    const entry = byId.get(id);
    const state = String(entry?.runtime?.state || (entry ? "unknown" : "absent"));
    if (state === "active") continue;
    missing.push({ id, state });
  }
  return { verdict: missing.length ? "missing" : "active", missing };
};

// Bounded walk of a plugin root: size, mtime and (under the cap) content of
// every file, so a fix anywhere in the plugin counts as a change.
const hashTree = ({ root, fsImpl, hash }) => {
  let files = 0;
  let bytes = 0;
  const walk = (dir) => {
    let names;
    try {
      names = fsImpl.readdirSync(dir).sort();
    } catch {
      hash.update("unreadable:" + dir);
      return;
    }
    for (const name of names) {
      if (files >= kTreeHashMaxFiles) return;
      const file = path.join(dir, name);
      let stat;
      try {
        stat = fsImpl.lstatSync(file);
      } catch {
        continue;
      }
      if (stat.isDirectory()) {
        if (!kTreeHashSkipDirs.has(name)) walk(file);
        continue;
      }
      files += 1;
      hash.update(path.relative(root, file) + "\0" + stat.size + "\0" + Math.round(stat.mtimeMs) + "\0");
      if (stat.isFile() && bytes + stat.size <= kTreeHashMaxBytes) {
        bytes += stat.size;
        try {
          const content = readBounded(fsImpl, file, stat.size);
          if (content) hash.update(content);
        } catch {}
      }
    }
  };
  walk(root);
};

const computeInputHash = ({ cfg, list = kRequiredPlugins, openclawVersion = "", fsImpl = fs, baseDir = process.cwd() } = {}) => {
  const hash = crypto.createHash("sha256");
  const plugins = cfg?.plugins && typeof cfg.plugins === "object" ? cfg.plugins : {};
  hash.update(JSON.stringify({
    list,
    openclawVersion: String(openclawVersion || ""),
    enabled: plugins.enabled ?? null,
    allow: plugins.allow ?? null,
    deny: plugins.deny ?? null,
    paths: plugins.load?.paths ?? null,
  }));
  for (const id of list.ids) {
    const entry = Object.entries(plugins.entries || {}).find(([key]) => normalizePluginId(key) === id)?.[1];
    hash.update("\0entry:" + id + "\0" + JSON.stringify(entry ?? null));
    for (const root of findLoadPathRoots({ cfg, id, fsImpl, baseDir })) hashTree({ root, fsImpl, hash });
  }
  return hash.digest("hex");
};

const describeMissing = (missing) =>
  missing
    .map((row) => {
      const why = row.reason || row.state;
      return row.id + (why ? " (" + why + ")" : "");
    })
    .join(", ");

module.exports = {
  kRequiredPluginsEnvKey,
  kRequiredPlugins,
  isRequiredPluginsConfigured,
  normalizePluginId,
  parseRequiredPlugins,
  staticPreflight,
  parseListeningLine,
  judgeLoadedIds,
  judgePluginsList,
  computeInputHash,
  describeMissing,
};
