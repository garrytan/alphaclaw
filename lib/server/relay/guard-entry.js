const fs = require("fs");
const path = require("path");
const { kRelayManagedOwner } = require("./constants");
const { readRelayConfig } = require("./config");
const { ensurePluginsShell, ensurePluginAllowed, removePluginFromAllowlist } = require("../plugin-config");
const { isBobochangKidAgentId } = require("../../plugin/relay-guard/policy");

const hasBobochangKidConfigured = (cfg) => {
  const agents = cfg?.agents;
  if (!agents || typeof agents !== "object") return false;
  if (Array.isArray(agents.list)) {
    if (agents.list.some((entry) => isBobochangKidAgentId(entry?.id))) return true;
  }
  if (agents.entries && typeof agents.entries === "object" && !Array.isArray(agents.entries)) {
    if (Object.keys(agents.entries).some((id) => isBobochangKidAgentId(id))) return true;
  }
  return false;
};

// The openclaw.json plugin entry that loads AlphaClaw's relay guard
// (lib/plugin/relay-guard, ALPH-71 H-1), applied inside
// ensureGatewayProxyConfig's locked writer beside the relay MCP entry. It is
// owner-scoped the same way: plugins.entries["relay-guard"].config carries
// "_alphaclawManaged": "relay", an entry someone else owns is left alone, and
// a load path to another install location of the guard is replaced by this
// one. The bridge holds relay messages until the gateway reports the plugin
// active (plugins.list), so a refused or missing entry fails closed.
const kRelayGuardPluginId = "relay-guard";
const kRelayGuardPluginPath = path.resolve(__dirname, "..", "..", "plugin", "relay-guard");
const kRelayGuardPathPattern = /[\\/]plugin[\\/]relay-guard[\\/]?$/;
const kManagedMarker = "_alphaclawManaged";

// delegateAgents and delegateTools (ALPHACLAW_RELAY_DELEGATE_AGENTS and
// _TOOLS) are written only when set, so a box without them keeps the entry it
// has and its gateway is not reloaded. The guard reads a missing
// delegateAgents as no delegates.
const resolveTraceStatePathsFromEnv = (env = process.env) => {
  const out = [];
  for (const key of ["GBRAIN_TRACE_STATE_DIR", "GBRAIN_TRACE_ECHO_HMAC_KEY_PATH"]) {
    const raw = String(env?.[key] || "").trim();
    if (!raw) continue;
    const resolved = path.resolve(raw);
    if (!out.includes(resolved)) out.push(resolved);
  }
  return out;
};

const buildRelayGuardEntry = ({ rootDir, delegateAgents = [], delegateTools = [], traceStatePaths = [] }) => ({
  enabled: true,
  // OpenClaw gives a plugin that is not its own the before_prompt_build hook
  // only with this (GST-7294).
  hooks: { allowConversationAccess: true },
  config: {
    [kManagedMarker]: kRelayManagedOwner,
    rootDir,
    ...(delegateAgents.length ? { delegateAgents } : {}),
    ...(delegateTools.length ? { delegateTools } : {}),
    ...(traceStatePaths.length ? { traceStatePaths } : {}),
  },
});

const resolveDesiredRelayGuardEntry = ({ env = process.env, rootDir }) => {
  const config = readRelayConfig({ env });
  const traceStatePaths = resolveTraceStatePathsFromEnv(env);
  return config.enabled
    ? buildRelayGuardEntry({
        rootDir,
        delegateAgents: config.delegateAgents,
        delegateTools: config.delegateTools,
        traceStatePaths,
      })
    : null;
};

const isOurs = (entry) => Boolean(entry) && typeof entry === "object" && entry.config?.[kManagedMarker] === kRelayManagedOwner;

const canonicalizePluginPath = (targetPath) => {
  const raw = String(targetPath || "").trim();
  if (!raw) return "";
  const resolved = path.resolve(raw);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
};

const isManagedRelayGuardEntry = (cfg, { pluginPath = kRelayGuardPluginPath } = {}) => {
  if (cfg?.plugins?.enabled === false) return false;
  if (Array.isArray(cfg?.plugins?.deny) && cfg.plugins.deny.includes(kRelayGuardPluginId)) return false;
  const entry = cfg?.plugins?.entries?.[kRelayGuardPluginId];
  if (!isOurs(entry) || entry.enabled !== true) return false;
  const expectedPath = canonicalizePluginPath(pluginPath);
  const loadPaths = Array.isArray(cfg?.plugins?.load?.paths) ? cfg.plugins.load.paths : [];
  if (!expectedPath || !loadPaths.some((p) => canonicalizePluginPath(p) === expectedPath)) return false;
  if (Array.isArray(cfg?.plugins?.allow) && cfg.plugins.allow.length > 0 && !cfg.plugins.allow.includes(kRelayGuardPluginId)) return false;
  return true;
};

// Returns { changed, conflict }. desired null removes our entry, path and allow,
// unless a non-owner bobochang-kid profile is configured (in which case the
// guard stays enabled with minimal config so kid tool blocking stays active
// even when ALPHACLAW_RELAY=off).
const applyRelayGuardEntry = (cfg, desired, { log = console.log, pluginPath = kRelayGuardPluginPath, rootDir = null, env = process.env } = {}) => {
  const existing = cfg?.plugins?.entries?.[kRelayGuardPluginId];
  let effectiveDesired = desired;
  if (!effectiveDesired && hasBobochangKidConfigured(cfg)) {
    const retainedRootDir = existing?.config?.rootDir || rootDir;
    if (retainedRootDir) {
      const envTracePaths = resolveTraceStatePathsFromEnv(env);
      const existingTracePaths = Array.isArray(existing?.config?.traceStatePaths)
        ? existing.config.traceStatePaths
        : [];
      const retainedTracePaths = [...new Set([...existingTracePaths, ...envTracePaths])];
      effectiveDesired = buildRelayGuardEntry({ rootDir: retainedRootDir, traceStatePaths: retainedTracePaths });
    }
  }
  if (existing && !isOurs(existing)) {
    if (effectiveDesired) log("[alphaclaw] relay: plugins.entries." + kRelayGuardPluginId + " is not managed by AlphaClaw; leaving it");
    return { changed: false, conflict: Boolean(effectiveDesired) };
  }
  const before = JSON.stringify(cfg?.plugins ?? null);
  if (!effectiveDesired) {
    if (!existing) return { changed: false, conflict: false };
    delete cfg.plugins.entries[kRelayGuardPluginId];
    if (Array.isArray(cfg.plugins.load?.paths)) cfg.plugins.load.paths = cfg.plugins.load.paths.filter((entry) => !kRelayGuardPathPattern.test(String(entry || "")));
    removePluginFromAllowlist({ cfg, pluginKey: kRelayGuardPluginId });
    log("[alphaclaw] relay: removed the relay guard plugin entry (relay off)");
    return { changed: true, conflict: false };
  }
  desired = effectiveDesired;
  ensurePluginsShell(cfg);
  ensurePluginAllowed({ cfg, pluginKey: kRelayGuardPluginId });
  cfg.plugins.load.paths = cfg.plugins.load.paths.filter((entry) => entry === pluginPath || !kRelayGuardPathPattern.test(String(entry || "")));
  if (!cfg.plugins.load.paths.includes(pluginPath)) cfg.plugins.load.paths.push(pluginPath);
  const config = { ...(existing?.config || {}), ...desired.config };
  if (!desired.config.delegateAgents) delete config.delegateAgents;
  if (!desired.config.delegateTools) delete config.delegateTools;
  if (!desired.config.traceStatePaths) delete config.traceStatePaths;
  cfg.plugins.entries[kRelayGuardPluginId] = { ...(existing || {}), ...desired, hooks: { ...(existing?.hooks || {}), ...desired.hooks }, config };
  const changed = JSON.stringify(cfg.plugins) !== before;
  if (changed) log("[alphaclaw] relay: configured the relay guard plugin entry");
  return { changed, conflict: false };
};

const kGbrainContextEngineId = "gbrain-context-engine";
const kBobochangKidId = "bobochang-kid";

const hasGbrainContextEngineInConfig = (cfg) => {
  const plugins = cfg?.plugins;
  if (!plugins || typeof plugins !== "object" || Array.isArray(plugins)) return false;
  if (plugins.slots?.contextEngine === kGbrainContextEngineId) return true;
  if (plugins.entries && Object.prototype.hasOwnProperty.call(plugins.entries, kGbrainContextEngineId)) {
    return true;
  }
  if (Array.isArray(plugins.allow) && plugins.allow.includes(kGbrainContextEngineId)) {
    return true;
  }
  return false;
};

const reconcileBobochangGbrainOptOut = (cfg) => {
  if (!hasBobochangKidConfigured(cfg) || !hasGbrainContextEngineInConfig(cfg)) {
    return { changed: false };
  }
  if (!cfg.plugins || typeof cfg.plugins !== "object") cfg.plugins = {};
  if (!cfg.plugins.entries || typeof cfg.plugins.entries !== "object") cfg.plugins.entries = {};
  const existing = cfg.plugins.entries[kGbrainContextEngineId];
  const entry = existing && typeof existing === "object" && !Array.isArray(existing) ? existing : {};
  const config = entry.config && typeof entry.config === "object" && !Array.isArray(entry.config) ? entry.config : {};
  const before = JSON.stringify(config.excludedAgentIds ?? null);
  const excluded = Array.isArray(config.excludedAgentIds)
    ? config.excludedAgentIds.map((id) => String(id || "").trim()).filter(Boolean)
    : [];
  if (!excluded.includes(kBobochangKidId)) excluded.push(kBobochangKidId);
  const after = JSON.stringify(excluded);
  if (before === after && existing) return { changed: false };
  cfg.plugins.entries[kGbrainContextEngineId] = {
    ...entry,
    config: { ...config, excludedAgentIds: excluded },
  };
  return { changed: true };
};

module.exports = {
  kRelayGuardPluginId,
  kRelayGuardPluginPath,
  buildRelayGuardEntry,
  resolveDesiredRelayGuardEntry,
  isManagedRelayGuardEntry,
  applyRelayGuardEntry,
  reconcileBobochangGbrainOptOut,
};
