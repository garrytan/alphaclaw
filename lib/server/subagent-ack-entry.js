const path = require("path");
const { ensurePluginsShell, ensurePluginAllowed, removePluginFromAllowlist } = require("./plugin-config");

// The openclaw.json plugin entry that loads AlphaClaw's subagent-ack marker
// plugin (lib/plugin/subagent-ack, GST-5668) on boxes with Telegram. Applied
// inside ensureGatewayProxyConfig's locked writer. Owner-scoped:
// plugins.entries["subagent-ack"].config carries "_alphaclawManaged":
// "subagent-ack", an entry someone else owns is left alone, and a load path to
// another install location is replaced by this one. ALPHACLAW_SUBAGENT_ACK=off
// (deployment env only) removes it.
const kSubagentAckPluginId = "subagent-ack";
const kSubagentAckPluginPath = path.resolve(__dirname, "..", "plugin", "subagent-ack");
const kSubagentAckPathPattern = /[\\/]plugin[\\/]subagent-ack[\\/]?$/;
const kSubagentAckEnvKey = "ALPHACLAW_SUBAGENT_ACK";
const kManagedMarker = "_alphaclawManaged";
const kManagedOwner = "subagent-ack";
const kOffValues = new Set(["0", "off", "false", "no", "disabled"]);

const resolveSubagentAckEnabled = (env = process.env) =>
  !kOffValues.has(String(env?.[kSubagentAckEnvKey] ?? "").trim().toLowerCase());

const buildSubagentAckEntry = () => ({
  enabled: true,
  config: { [kManagedMarker]: kManagedOwner },
});

const resolveDesiredSubagentAckEntry = ({ env = process.env, cfg = null } = {}) => {
  if (!resolveSubagentAckEnabled(env)) return null;
  if (!cfg?.channels?.telegram || typeof cfg.channels.telegram !== "object") return null;
  return buildSubagentAckEntry();
};

const isOurs = (entry) => Boolean(entry) && typeof entry === "object" && entry.config?.[kManagedMarker] === kManagedOwner;

// Returns { changed, conflict }. desired null removes our entry, path and allow.
const applySubagentAckEntry = (cfg, desired, { log = console.log, pluginPath = kSubagentAckPluginPath } = {}) => {
  const existing = cfg?.plugins?.entries?.[kSubagentAckPluginId];
  if (existing && !isOurs(existing)) {
    if (desired) log("[alphaclaw] subagent-ack: plugins.entries." + kSubagentAckPluginId + " is not managed by AlphaClaw; leaving it");
    return { changed: false, conflict: Boolean(desired) };
  }
  if (!desired) {
    if (!existing) return { changed: false, conflict: false };
    delete cfg.plugins.entries[kSubagentAckPluginId];
    if (Array.isArray(cfg.plugins.load?.paths)) {
      cfg.plugins.load.paths = cfg.plugins.load.paths.filter((entry) => !kSubagentAckPathPattern.test(String(entry || "")));
    }
    removePluginFromAllowlist({ cfg, pluginKey: kSubagentAckPluginId });
    log("[alphaclaw] subagent-ack: removed the subagent ack plugin entry");
    return { changed: true, conflict: false };
  }
  const before = JSON.stringify(cfg?.plugins ?? null);
  ensurePluginsShell(cfg);
  ensurePluginAllowed({ cfg, pluginKey: kSubagentAckPluginId });
  cfg.plugins.load.paths = cfg.plugins.load.paths.filter((entry) => entry === pluginPath || !kSubagentAckPathPattern.test(String(entry || "")));
  if (!cfg.plugins.load.paths.includes(pluginPath)) cfg.plugins.load.paths.push(pluginPath);
  cfg.plugins.entries[kSubagentAckPluginId] = { ...(existing || {}), ...desired, config: { ...(existing?.config || {}), ...desired.config } };
  const changed = JSON.stringify(cfg.plugins) !== before;
  if (changed) log("[alphaclaw] subagent-ack: configured the subagent ack plugin entry");
  return { changed, conflict: false };
};

module.exports = {
  kSubagentAckPluginId,
  kSubagentAckPluginPath,
  kSubagentAckEnvKey,
  resolveSubagentAckEnabled,
  buildSubagentAckEntry,
  resolveDesiredSubagentAckEntry,
  applySubagentAckEntry,
};
