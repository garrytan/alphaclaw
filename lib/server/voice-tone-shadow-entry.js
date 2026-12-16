const path = require("path");
const { ensurePluginsShell, ensurePluginAllowed, removePluginFromAllowlist } = require("./plugin-config");

// The openclaw.json plugin entry that loads AlphaClaw's shadow-only Telegram
// voice-tone observer plugin (lib/plugin/voice-tone-shadow) when explicitly
// opted in via deployment-only ALPHACLAW_VOICE_TONE_SHADOW=on on boxes with
// Telegram. Default OFF. Applied inside ensureGatewayProxyConfig's locked
// writer. Owner-scoped: plugins.entries["voice-tone-shadow"].config carries
// "_alphaclawManaged": "voice-tone-shadow", an entry someone else owns is left
// alone, and turning the flag off removes AlphaClaw's entry, load path, and
// allowlist item cleanly.
const kVoiceToneShadowPluginId = "voice-tone-shadow";
const kVoiceToneShadowPluginPath = path.resolve(__dirname, "..", "plugin", "voice-tone-shadow");
const kVoiceToneShadowPathPattern = /[\\/]plugin[\\/]voice-tone-shadow[\\/]?$/;
const kVoiceToneShadowEnvKey = "ALPHACLAW_VOICE_TONE_SHADOW";
const kManagedMarker = "_alphaclawManaged";
const kManagedOwner = "voice-tone-shadow";
const kOnValues = new Set(["1", "on", "true", "yes", "enabled"]);

const resolveVoiceToneShadowEnabled = (env = process.env) =>
  kOnValues.has(String(env?.[kVoiceToneShadowEnvKey] ?? "").trim().toLowerCase());

const resolveConfiguredWorkspaceDir = (cfg, fallbackWorkspaceDir = "") => {
  const fromCfg = typeof cfg?.agents?.defaults?.workspace === "string"
    ? cfg.agents.defaults.workspace.trim()
    : "";
  if (fromCfg && path.isAbsolute(fromCfg)) return fromCfg;
  const fallback = typeof fallbackWorkspaceDir === "string" ? fallbackWorkspaceDir.trim() : "";
  return fallback && path.isAbsolute(fallback) ? fallback : "";
};

const buildVoiceToneShadowEntry = ({ workspaceDir = "" } = {}) => ({
  enabled: true,
  config: {
    [kManagedMarker]: kManagedOwner,
    ...(workspaceDir ? { workspaceDir } : {}),
  },
});

const resolveDesiredVoiceToneShadowEntry = ({ env = process.env, cfg = null, workspaceDir = "" } = {}) => {
  if (!resolveVoiceToneShadowEnabled(env)) return null;
  if (!cfg?.channels?.telegram || typeof cfg.channels.telegram !== "object") return null;
  const effectiveWorkspaceDir = resolveConfiguredWorkspaceDir(cfg, workspaceDir);
  return buildVoiceToneShadowEntry({ workspaceDir: effectiveWorkspaceDir });
};

const isOurs = (entry) =>
  Boolean(entry) && typeof entry === "object" && entry.config?.[kManagedMarker] === kManagedOwner;

// Returns { changed, conflict }. desired null removes our entry, path and allow.
const applyVoiceToneShadowEntry = (cfg, desired, { log = console.log, pluginPath = kVoiceToneShadowPluginPath } = {}) => {
  const existing = cfg?.plugins?.entries?.[kVoiceToneShadowPluginId];
  if (existing && !isOurs(existing)) {
    if (desired) log("[alphaclaw] voice-tone-shadow: plugins.entries." + kVoiceToneShadowPluginId + " is not managed by AlphaClaw; leaving it");
    return { changed: false, conflict: Boolean(desired) };
  }
  if (!desired) {
    if (!existing) return { changed: false, conflict: false };
    delete cfg.plugins.entries[kVoiceToneShadowPluginId];
    if (Array.isArray(cfg.plugins.load?.paths)) {
      cfg.plugins.load.paths = cfg.plugins.load.paths.filter((entry) => !kVoiceToneShadowPathPattern.test(String(entry || "")));
    }
    removePluginFromAllowlist({ cfg, pluginKey: kVoiceToneShadowPluginId });
    log("[alphaclaw] voice-tone-shadow: removed the voice tone shadow plugin entry");
    return { changed: true, conflict: false };
  }
  const before = JSON.stringify(cfg?.plugins ?? null);
  ensurePluginsShell(cfg);
  ensurePluginAllowed({ cfg, pluginKey: kVoiceToneShadowPluginId });
  cfg.plugins.load.paths = cfg.plugins.load.paths.filter((entry) => entry === pluginPath || !kVoiceToneShadowPathPattern.test(String(entry || "")));
  if (!cfg.plugins.load.paths.includes(pluginPath)) cfg.plugins.load.paths.push(pluginPath);
  cfg.plugins.entries[kVoiceToneShadowPluginId] = {
    ...(existing || {}),
    ...desired,
    config: { ...desired.config },
  };
  const changed = JSON.stringify(cfg.plugins) !== before;
  if (changed) log("[alphaclaw] voice-tone-shadow: configured the voice tone shadow plugin entry");
  return { changed, conflict: false };
};

module.exports = {
  kVoiceToneShadowPluginId,
  kVoiceToneShadowPluginPath,
  kVoiceToneShadowEnvKey,
  resolveVoiceToneShadowEnabled,
  resolveConfiguredWorkspaceDir,
  buildVoiceToneShadowEntry,
  resolveDesiredVoiceToneShadowEntry,
  applyVoiceToneShadowEntry,
};
