const ensurePluginsShell = (cfg = {}) => {
  if (!cfg.plugins || typeof cfg.plugins !== "object") cfg.plugins = {};
  if (!cfg.plugins.load || typeof cfg.plugins.load !== "object") {
    cfg.plugins.load = {};
  }
  if (!Array.isArray(cfg.plugins.load.paths)) cfg.plugins.load.paths = [];
  if (!cfg.plugins.entries || typeof cfg.plugins.entries !== "object") {
    cfg.plugins.entries = {};
  }
};

// OpenClaw's own memory plugin. A non-empty plugins.allow list that leaves it
// out makes 2026.11.5+ `openclaw memory …` commands refuse to run, even though
// the gateway loads it anyway as the default memory slot. When plugins.allow is
// absent or empty, OpenClaw applies no allowlist and loads all default-on
// bundled plugins alongside explicitly enabled entries — creating a restrictive
// plugins.allow from scratch would silently disable every default-on bundled
// plugin (document-extract, web-readability, browser, bundled providers, etc.).
// So AlphaClaw only appends to plugins.allow when an operator has already opted
// into a non-empty allowlist.
const kMemoryCorePluginId = "memory-core";

const normalizeAllowEntry = (entry) =>
  typeof entry === "string" ? entry.trim().toLowerCase() : "";

const hasExplicitPluginAllowlist = (cfg = {}) =>
  Array.isArray(cfg?.plugins?.allow) &&
  cfg.plugins.allow.some((entry) => Boolean(normalizeAllowEntry(entry)));

const hasAllowedPlugin = (allow, pluginId) => {
  const target = normalizeAllowEntry(pluginId);
  return (
    Boolean(target) &&
    allow.some((entry) => normalizeAllowEntry(entry) === target)
  );
};

const ensureMemoryCoreAllowed = (cfg = {}) => {
  if (
    !hasExplicitPluginAllowlist(cfg) ||
    hasAllowedPlugin(cfg.plugins.allow, kMemoryCorePluginId)
  ) {
    return false;
  }
  cfg.plugins.allow.push(kMemoryCorePluginId);
  return true;
};

const ensurePluginAllowed = ({ cfg = {}, pluginKey = "" }) => {
  const normalizedPluginKey = String(pluginKey || "").trim();
  if (!normalizedPluginKey || !hasExplicitPluginAllowlist(cfg)) return false;
  let changed = false;
  if (!hasAllowedPlugin(cfg.plugins.allow, normalizedPluginKey)) {
    cfg.plugins.allow.push(normalizedPluginKey);
    changed = true;
  }
  if (ensureMemoryCoreAllowed(cfg)) changed = true;
  return changed;
};

const removePluginFromAllowlist = ({ cfg = {}, pluginKey = "" }) => {
  if (!Array.isArray(cfg?.plugins?.allow)) return false;
  const target = normalizeAllowEntry(pluginKey);
  const before = cfg.plugins.allow;
  const next = target
    ? before.filter((entry) => normalizeAllowEntry(entry) !== target)
    : before;
  if (next.every((entry) => typeof entry === "string" && !entry.trim())) {
    delete cfg.plugins.allow;
    return true;
  }
  if (next.length === before.length) return false;
  cfg.plugins.allow = next;
  return true;
};

const isBlankPluginAllowlist = (allow) =>
  Array.isArray(allow) &&
  allow.every((entry) => typeof entry === "string" && !entry.trim());

module.exports = {
  kMemoryCorePluginId,
  hasExplicitPluginAllowlist,
  ensureMemoryCoreAllowed,
  ensurePluginsShell,
  ensurePluginAllowed,
  removePluginFromAllowlist,
  isBlankPluginAllowlist,
};
