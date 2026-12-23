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
const os = require("os");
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

// The workspace each configured agent runs in, resolved as OpenClaw does
// (resolveAgentWorkspaceDir): the agent's own, else agents.defaults.workspace
// (itself for the one agent that owns it, a subfolder per agent otherwise),
// else OPENCLAW_WORKSPACE_DIR or the one in the state folder (baseDir). OpenClaw loads an agent's
// plugins from that agent's workspace, so every one of them counts.
const resolveConfigPath = (dir, baseDir) =>
  path.resolve(baseDir, dir.trim().replace(/\$\{([A-Z_][A-Z0-9_]*)\}/g, (match, name) => process.env[name] || match).replace(/^~(?=$|\/)/, os.homedir()));
const workspaceDirsOf = ({ cfg, baseDir }) => {
  const agents = cfg?.agents && typeof cfg.agents === "object" ? cfg.agents : {};
  const text = (value) => (typeof value === "string" ? value.trim() : "");
  const userPath = (dir) => resolveConfigPath(dir, baseDir);
  const fallback = text(process.env.OPENCLAW_WORKSPACE_DIR) ? userPath(process.env.OPENCLAW_WORKSPACE_DIR) : path.join(baseDir, "workspace");
  const rows =
    agents.entries && typeof agents.entries === "object" && !Array.isArray(agents.entries)
      ? Object.entries(agents.entries).map(([id, entry]) => ({ ...entry, id }))
      : Array.isArray(agents.list) ? agents.list : [];
  const roster = (rows.length ? rows : [{ id: "main" }]).map((agent) => ({ id: text(agent?.id).toLowerCase(), workspace: text(agent?.workspace), marked: agent?.default === true }));
  const marked = agents.ownership === "explicit" ? [] : roster.filter((agent) => agent.marked);
  const owner = marked.length === 1 ? marked[0] : roster.length === 1 ? roster[0] : null;
  const shared = text(agents.defaults?.workspace);
  const dirs = roster.map((agent) => {
    if (agent.workspace) return userPath(agent.workspace);
    if (agent === owner) return shared ? userPath(shared) : fallback;
    return shared ? path.join(userPath(shared), agent.id) : path.join(baseDir, "workspace-" + agent.id);
  });
  return [...new Set(!owner && shared ? [...dirs, userPath(shared)] : dirs)];
};

// Folder names OpenClaw's plugin scan skips.
const kUnscannedDirName = /^(\.git|\.hg|\.svn|\.turbo|\.yarn|\.yarn-cache|build|coverage|dist|node_modules|\.openclaw-install-.*|.*\.bak|.*\.backup-.*|.*\.disabled.*)$/i;

// OpenClaw reads manifests as JSON5, so this uses the parser it comes with.
// Text it cannot parse is undefined; kNoParser means there was no parser, so
// nobody knows what the text says.
const kNoParser = Symbol("no JSON5 parser");
const parseJson5 = (text) => {
  try {
    return JSON.parse(text);
  } catch {}
  let json5;
  try {
    json5 = require(require.resolve("json5", { paths: [path.dirname(require.resolve("openclaw"))] }));
  } catch {
    return kNoParser;
  }
  try {
    return json5.parse(text);
  } catch {
    return undefined;
  }
};
const kBundleManifests = Object.freeze([".codex-plugin/plugin.json", ".cursor-plugin/plugin.json", ".claude-plugin/plugin.json", "plugin.json"]);
const kBundleParts = Object.freeze([...kBundleManifests, "skills", "commands", "agents", "hooks/hooks.json", ".mcp.json", ".lsp.json", "settings.json"]);
const slugifyBundleId = (name) => normalizePluginId(name).replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");

// Whether OpenClaw could take the plugin in this folder for the one with this
// id: its own manifest says so, or it is a bundle (loadBundleManifest), whose
// id comes from its name, or its folder's when it gives none.
const mayHavePluginId = (fsImpl, dir, id) => {
  const read = (file) => {
    const bytes = readBounded(fsImpl, path.join(dir, file), kMetadataMaxBytes);
    return bytes ? parseJson5(bytes.toString("utf8")) : undefined;
  };
  const manifest = read("openclaw.plugin.json");
  const bundles = kBundleManifests.map(read);
  if ([manifest, ...bundles].includes(kNoParser)) return true;
  if (normalizePluginId(manifest?.id) === id || bundles.some((bundle) => slugifyBundleId(bundle?.name) === id)) return true;
  return slugifyBundleId(path.basename(dir)) === id && kBundleParts.some((part) => fsImpl.existsSync(path.join(dir, part)));
};
const childFolders = (fsImpl, dir) => {
  try {
    return fsImpl.readdirSync(dir).filter((name) => !kUnscannedDirName.test(name)).map((name) => path.join(dir, name));
  } catch {
    return [];
  }
};

// Whether a plugins.load.paths entry can hold the plugin in a form
// findLoadPathRoots does not read: a folder of plugins, a single file, or a
// path with a ~ or a variable in it. OpenClaw prefers that one.
const mayBeInLoadPaths = ({ cfg, id, fsImpl, baseDir }) =>
  (Array.isArray(cfg?.plugins?.load?.paths) ? cfg.plugins.load.paths : [])
    .filter((entry) => typeof entry === "string" && entry.trim())
    .some((entry) => {
      const target = resolveConfigPath(entry, baseDir);
      if (target.includes("${")) return true;
      if (isFile(fsImpl, target)) return mayHavePluginId(fsImpl, path.dirname(target), id) || normalizePluginId(path.parse(target).name) === id;
      return [target, ...childFolders(fsImpl, target)].some((dir) => mayHavePluginId(fsImpl, dir, id));
    });

// A plugin in <workspace>/.openclaw/extensions replaces one installed by
// hand in the state folder, and never one plugins.load.paths names.
const hasWorkspaceCopy = ({ cfg, id, fsImpl, baseDir }) =>
  !mayBeInLoadPaths({ cfg, id, fsImpl, baseDir }) &&
  workspaceDirsOf({ cfg, baseDir }).some((workspace) => {
    const extensions = path.join(workspace, ".openclaw", "extensions");
    return [extensions, ...childFolders(fsImpl, extensions)].some((dir) => mayHavePluginId(fsImpl, dir, id));
  });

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
      if (roots.length === 0) {
        verdict = hasWorkspaceCopy({ cfg, id, fsImpl, baseDir })
          ? { state: "missing", reason: "workspace_copy" }
          : { state: "unknown" };
      } else {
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

const getAllowlistedPluginIds = (cfg) => idList(cfg?.plugins?.allow) || [];

// OpenClaw 2026.12+ registerTypedHook records blocked hooks in the live
// registry as warn diagnostics ('typed hook "<name>" blocked ...') and
// prepareGatewayPluginLoad logs them verbatim to gateway stdout/stderr as:
//   [plugins] typed hook "<name>" blocked ... (plugin=<id>, source=...)
// plugins.list returns catalog diagnostics (not live registration warnings),
// so AlphaClaw parses both the gateway log stream and any structured fields.
const kAnsiEscapePattern = /\x1b\[[0-9;]*m/g;
const kBlockedHookDiagnosticPattern = /^typed hook\s+"([^"]+)"\s+blocked\b/i;
// OpenClaw 2026.12 gateway console formats:
//   compact: 2026-12-09T17:21:47.123+00:00 [gateway] [plugins] typed hook "<name>" blocked ... (plugin=<id>, source=...)
//   pretty:  17:21:47 [gateway] [plugins] typed hook "<name>" blocked ... (plugin=<id>, source=...)
//   plain:   [gateway] [plugins] typed hook "<name>" blocked ... (plugin=<id>, source=...)
//   json:    {"level":"warn","message":"[plugins] typed hook ... (plugin=<id>, source=...)"}
const kBlockedHookLogLinePattern =
  /^(?:(?:\d{4}-\d{2}-\d{2}[T ])?\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?\s+)?(?:\[[^\]]+\]\s+)*\[plugins\]\s+typed hook\s+"([^"]+)"\s+blocked\b.*\(plugin=([^,)\s]+)(?:,\s*source=[^)]+)?\)\s*$/i;

const matchBlockedHookLine = (candidate) => {
  const cleaned = String(candidate || "").replace(kAnsiEscapePattern, "").trim();
  const match = kBlockedHookLogLinePattern.exec(cleaned);
  if (!match) return null;
  const pluginId = normalizePluginId(match[2]);
  if (!pluginId) return null;
  return { pluginId, hookName: match[1] };
};

const parseBlockedHookDiagnosticLine = (text) => {
  const cleaned = String(text || "").replace(kAnsiEscapePattern, "").trim();
  if (!cleaned) return null;
  const direct = matchBlockedHookLine(cleaned);
  if (direct) return direct;
  if (cleaned.startsWith("{") && cleaned.endsWith("}")) {
    try {
      const parsed = JSON.parse(cleaned);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        for (const field of [parsed.message, parsed.msg, parsed["1"], parsed["0"]]) {
          if (typeof field === "string") {
            const matched = matchBlockedHookLine(field);
            if (matched) return matched;
          }
        }
      }
    } catch {}
  }
  return null;
};

// OpenClaw logs this for a plugin id it found twice, before the gateway
// listens, when it takes the one in an agent's workspace:
//   [plugins] duplicate plugin id detected; global plugin will be overridden by workspace plugin (<path>); ignored plugin source: <path> (plugin=<id>, source=...)
// The paths come from folder names, so an id is taken only from a line that
// has exactly one; any other is a problem for every required plugin.
const kAnyRequiredPlugin = "*";
const kWorkspaceOverridePattern = /\[plugins\]\s+duplicate plugin id [^;]*; \S+ plugin will be overridden by workspace plugin /i;
const parseWorkspaceOverrideLine = (text) => {
  const line = String(text || "").replace(kAnsiEscapePattern, "");
  if (!kWorkspaceOverridePattern.test(line)) return null;
  const ids = [...line.matchAll(/\(plugin=([^,)\s]*)/g)].map((match) => normalizePluginId(match[1]));
  return { pluginId: ids.length === 1 && kPluginIdPattern.test(ids[0]) ? ids[0] : kAnyRequiredPlugin, state: "workspace_copy" };
};
const parsePluginProblemLine = (text) => parseBlockedHookDiagnosticLine(text) || parseWorkspaceOverrideLine(text);

// Plugin problems the gateway logged, id -> state. A bare id is one with
// blocked hooks.
const problemStates = (problems) =>
  new Map(
    (problems || [])
      .map((row) => (typeof row === "string" ? [normalizePluginId(row), "hooks_blocked"] : [normalizePluginId(row?.id), row?.state || "hooks_blocked"]))
      .filter(([id]) => id),
  );

const judgeLoadedIds = ({ loadedIds, blockedHookIds = [], list = kRequiredPlugins }) => {
  const loaded = new Set((loadedIds || []).map(normalizePluginId));
  const blocked = problemStates(blockedHookIds);
  const missing = [
    ...list.malformed.map((token) => ({ id: token, state: "malformed_id" })),
  ];
  for (const id of list.ids) {
    if (!loaded.has(id)) missing.push({ id, state: "not_loaded" });
    else if (blocked.has(id) || blocked.has(kAnyRequiredPlugin)) missing.push({ id, state: blocked.get(id) || blocked.get(kAnyRequiredPlugin) });
  }
  return { verdict: missing.length ? "missing" : "active", missing };
};

const isBlockedHookDiagnostic = (diag) => {
  if (!diag || typeof diag !== "object") return false;
  if (
    diag.kind === "hook_blocked" ||
    diag.code === "hook_blocked" ||
    diag.code === "typed_hook_blocked"
  ) {
    return true;
  }
  return kBlockedHookDiagnosticPattern.test(String(diag.message || "").trim());
};

const collectDiagnosticsByPlugin = (body) => {
  const byId = new Map();
  const add = (id, diag) => {
    const normalized = normalizePluginId(id);
    if (!normalized || !diag || typeof diag !== "object") return;
    let bucket = byId.get(normalized);
    if (!bucket) {
      bucket = [];
      byId.set(normalized, bucket);
    }
    bucket.push(diag);
  };
  const topLists = [body?.diagnostics, body?.registry?.diagnostics];
  for (const list of topLists) {
    if (!Array.isArray(list)) continue;
    for (const diag of list) {
      if (diag && typeof diag === "object" && diag.pluginId) add(diag.pluginId, diag);
    }
  }
  if (Array.isArray(body?.plugins)) {
    for (const entry of body.plugins) {
      const id = normalizePluginId(entry?.id);
      if (!id) continue;
      if (Array.isArray(entry?.diagnostics)) {
        for (const diag of entry.diagnostics) add(id, diag);
      }
      if (Array.isArray(entry?.runtime?.diagnostics)) {
        for (const diag of entry.runtime.diagnostics) add(id, diag);
      }
    }
  }
  return byId;
};

const hasBlockedHooks = (entry, diagnostics = []) => {
  if (
    (Array.isArray(entry?.blockedHooks) && entry.blockedHooks.length > 0) ||
    (Array.isArray(entry?.runtime?.blockedHooks) && entry.runtime.blockedHooks.length > 0) ||
    (Array.isArray(entry?.hooks?.blocked) && entry.hooks.blocked.length > 0) ||
    (Array.isArray(entry?.runtime?.hooks?.blocked) && entry.runtime.hooks.blocked.length > 0)
  ) {
    return true;
  }
  return diagnostics.some(isBlockedHookDiagnostic);
};

const hasErrorDiagnostic = (entry, diagnostics = []) => {
  if (
    String(entry?.state || "").toLowerCase() === "error" ||
    String(entry?.status || "").toLowerCase() === "error" ||
    String(entry?.error || "").trim() !== "" ||
    String(entry?.runtime?.error || "").trim() !== ""
  ) {
    return true;
  }
  return diagnostics.some((diag) => String(diag?.level || "").toLowerCase() === "error");
};

// plugins.list answer: runtime.state must be "active", from a source other than
// an agent workspace, with zero blocked hooks and zero error diagnostics; an
// absent or unhealthy plugin is missing. A malformed answer is unverified.
const judgePluginsList = ({ body, blockedHookIds = [], list = kRequiredPlugins }) => {
  if (!body || !Array.isArray(body.plugins)) return { verdict: "unverified", missing: [] };
  const byId = new Map(body.plugins.map((plugin) => [normalizePluginId(plugin?.id), plugin]));
  const diagnosticsById = collectDiagnosticsByPlugin(body);
  const blocked = problemStates(blockedHookIds);
  const missing = list.malformed.map((token) => ({ id: token, state: "malformed_id" }));
  for (const id of list.ids) {
    const entry = byId.get(id);
    const state = String(entry?.runtime?.state || (entry ? "unknown" : "absent"));
    if (state !== "active") {
      missing.push({ id, state });
      continue;
    }
    if (entry.origin === "workspace") {
      missing.push({ id, state: "workspace_copy" });
      continue;
    }
    const diagnostics = diagnosticsById.get(id) || [];
    if (blocked.has(id) || hasBlockedHooks(entry, diagnostics)) {
      missing.push({ id, state: blocked.get(id) || "hooks_blocked" });
      continue;
    }
    if (hasErrorDiagnostic(entry, diagnostics)) {
      missing.push({ id, state: "diagnostic_error" });
    }
  }
  return { verdict: missing.length ? "missing" : "active", missing };
};

// Inspect plugins named in plugins.allow for runtime errors, error diagnostics,
// or blocked hooks so boot notices surface silently degraded allowlisted plugins.
const findUnhealthyAllowlistedPlugins = ({ body = null, cfg = null, blockedHookIds = [] } = {}) => {
  const allow = getAllowlistedPluginIds(cfg);
  if (allow.length === 0) return [];
  const blocked = problemStates(blockedHookIds);
  const hasBody = Boolean(body && Array.isArray(body.plugins));
  const byId = hasBody
    ? new Map(body.plugins.map((plugin) => [normalizePluginId(plugin?.id), plugin]))
    : new Map();
  const diagnosticsById = hasBody ? collectDiagnosticsByPlugin(body) : new Map();
  const issues = [];
  for (const id of allow) {
    const entry = byId.get(id);
    const diagnostics = diagnosticsById.get(id) || [];
    if (blocked.has(id) || hasBlockedHooks(entry, diagnostics)) {
      issues.push({ id, state: blocked.get(id) || "hooks_blocked" });
      continue;
    }
    if (!hasBody) continue;
    const runtimeState = String(entry?.runtime?.state || "");
    if (runtimeState === "service-failed") {
      issues.push({ id, state: "service-failed" });
      continue;
    }
    if (hasErrorDiagnostic(entry, diagnostics)) {
      issues.push({ id, state: "diagnostic_error" });
    }
  }
  return issues;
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
    if (hasWorkspaceCopy({ cfg, id, fsImpl, baseDir })) hash.update("\0workspace_copy");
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
  getAllowlistedPluginIds,
  parseListeningLine,
  parseBlockedHookDiagnosticLine,
  parsePluginProblemLine,
  kAnyRequiredPlugin,
  judgeLoadedIds,
  judgePluginsList,
  findUnhealthyAllowlistedPlugins,
  computeInputHash,
  describeMissing,
};
