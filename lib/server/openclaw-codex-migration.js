const fs = require("fs");
const path = require("path");
const { writeFileAtomic } = require("./utils/safe-file");
const { OpenclawConfigReadError } = require("./openclaw-config");
const { isDeepStrictEqual } = require("node:util");
const { loadAuthStore } = require("./auth-store");
const { listConfiguredAgentDirs } = require("./boot-native-maintenance-stamp");
const {
  resolveCodexMigrationBuild,
  loadOpenclawMigrationApi,
} = require("./openclaw-codex-migration-runtime");

// A second boot has an agents.entries shell even when no model was selected.
// Upstream Doctor treats that shell's implicit default as a Codex route and
// repairs a restrictive plugin allowlist by enabling the external plugin.
// That is a new plugin activation, not a legacy state migration: without an
// installed, consented plugin it turns a healthy recorded build into a loop.
// Compare structured config changes, never upstream's human-readable messages.
const withoutCodexPluginActivation = (cfg) => {
  const copy = structuredClone(cfg);
  const plugins = copy.plugins;
  if (!plugins || typeof plugins !== "object") return copy;
  if (plugins.entries && typeof plugins.entries === "object") {
    const codex = plugins.entries.codex;
    if (codex && typeof codex === "object" && !Array.isArray(codex)) {
      delete codex.enabled;
      if (Object.keys(codex).length === 0) delete plugins.entries.codex;
    }
    if (Object.keys(plugins.entries).length === 0) delete plugins.entries;
  }
  if (Array.isArray(plugins.allow)) {
    plugins.allow = plugins.allow.filter((id) => id !== "codex");
    if (plugins.allow.length === 0) delete plugins.allow;
  }
  if (Object.keys(plugins).length === 0) delete copy.plugins;
  return copy;
};

const writeConfig = (configPath, cfg) => {
  // Atomic (fix wave F051): this runs from bin/alphaclaw.js at boot; a torn
  // openclaw.json here is a gateway that cannot start.
  writeFileAtomic(configPath, `${JSON.stringify(cfg, null, 2)}\n`, { fsModule: fs, mode: 0o600 });
};

// Raw parse on purpose (the migration hands the object to OpenClaw's own
// repair API and writes it back unchanged in shape), but fail CLOSED with the
// shared refusal message instead of a bare SyntaxError from the script.
const readConfigForMigration = (configPath) => {
  const raw = fs.readFileSync(configPath, "utf8");
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("config root is not an object");
    }
    return parsed;
  } catch (error) {
    throw new OpenclawConfigReadError(
      `Refusing to migrate ${configPath}: existing file is not JSON alphaclaw can parse ` +
        `(openclaw allows JSON5/env includes). Fix or migrate the file manually. (${error.message})`,
      { configPath, cause: error },
    );
  }
};

const hasCanonicalCodexOauthProfile = ({ configPath, env }) => {
  const openclawDir =
    String(env?.OPENCLAW_STATE_DIR || "").trim() || path.dirname(configPath);
  const store = loadAuthStore("main", { openclawDir });
  if (!store || store.unavailable) return false;
  return Object.values(store.profiles || {}).some(
    (profile) =>
      profile?.type === "oauth" &&
      profile?.provider === "openai" &&
      profile?.access &&
      profile?.refresh,
  );
};

// The places OpenClaw imports sign-ins from. It reads the folders from the
// environment, and from openclaw.json's env block where that has none or a
// blank one.
const hasLegacySignInFile = ({ cfg, configPath, env: processEnv }) => {
  const env = {
    ...cfg?.env?.vars,
    ...cfg?.env,
    ...Object.fromEntries(Object.entries(processEnv || {}).filter(([, value]) => String(value ?? "").trim())),
  };
  const stateDir = String(env?.OPENCLAW_STATE_DIR || "").trim() || path.dirname(configPath);
  const listAgentDirs = () => {
    try {
      return fs.readdirSync(path.join(stateDir, "agents")).map((id) => path.join(stateDir, "agents", id, "agent"));
    } catch {
      return [];
    }
  };
  const home = env?.OPENCLAW_HOME || env?.HOME || "";
  const expand = (dir) => dir.trim().replace(/^~(?=$|\/)/, home);
  const configured = [
    env?.OPENCLAW_AGENT_DIR,
    env?.PI_CODING_AGENT_DIR,
    ...listConfiguredAgentDirs(cfg).map(([, dir]) => dir),
  ].filter((dir) => typeof dir === "string" && dir.trim()).map(expand);
  const oauthDir = typeof env.OPENCLAW_OAUTH_DIR === "string" && env.OPENCLAW_OAUTH_DIR.trim() ? expand(env.OPENCLAW_OAUTH_DIR) : path.join(stateDir, "credentials");
  return [
    path.join(oauthDir, "oauth.json"),
    ...[...listAgentDirs(), ...configured].flatMap((dir) => ["auth-profiles.json", "auth.json"].map((name) => path.join(dir, name))),
  ].some((file) => fs.existsSync(file));
};

const restoreCanonicalCodexRuntimeModels = ({ configPath, cfg, env }) => {
  if (!hasCanonicalCodexOauthProfile({ configPath, env })) return false;
  const configuredModels = cfg?.agents?.defaults?.models;
  if (!configuredModels || typeof configuredModels !== "object") return false;
  let changed = false;
  for (const [modelKey, modelConfig] of Object.entries(configuredModels)) {
    if (!modelKey.startsWith("openai/gpt-")) continue;
    if (modelConfig?.agentRuntime?.id === "codex") continue;
    configuredModels[modelKey] = {
      ...(modelConfig && typeof modelConfig === "object" ? modelConfig : {}),
      agentRuntime: { id: "codex" },
    };
    changed = true;
  }
  return changed;
};

// Two parts. The config and sign-ins are small. The saved sessions are not:
// OpenClaw reads every session's entry, prompt and report snapshots included,
// in every agent database, which is gigabytes on a large box and slow on a
// machine that has none of it cached. `sessionsOnlyIfRepaired` leaves them out
// unless the first part converted something a saved session may still name.
// `onConfigDone` runs between the parts, unless sign-ins may still be left in
// an old JSON file.
const migrateLegacyCodexState = async ({
  configPath = process.env.OPENCLAW_CONFIG_PATH,
  env = process.env,
  sessionsOnlyIfRepaired = false,
  onConfigDone = () => {},
} = {}) => {
  if (!configPath || !fs.existsSync(configPath)) {
    return { changed: false, changes: [], warnings: [] };
  }

  const cfg = readConfigForMigration(configPath);
  const build = resolveCodexMigrationBuild();
  const routeApi = await loadOpenclawMigrationApi({
    build,
    prefix: "codex-route-warnings",
    functionNames: [
      "maybeRepairCodexRoutes",
      "maybeRepairCodexSessionRoutes",
    ],
  });
  // 2026.9.4+ folded the flat-profile repairs into `auth-profile-repair-*`,
  // whose one public entry runs the whole sequence: collect the profile-id
  // map, migrate JSON stores to SQLite, repair legacy store ids and
  // auth.profiles.
  const authApi = await loadOpenclawMigrationApi({
    build,
    prefix: "auth-profile-repair",
    functionNames: ["repairAuthProfileMigration"],
  });

  const changes = [];
  const warnings = [];
  const routeRepair = routeApi.maybeRepairCodexRoutes({
    cfg,
    env,
    shouldRepair: true,
  });
  const pluginActivationOnly = routeRepair.changes.length > 0 && isDeepStrictEqual(
    withoutCodexPluginActivation(cfg),
    withoutCodexPluginActivation(routeRepair.cfg),
  );
  let nextCfg = pluginActivationOnly ? cfg : routeRepair.cfg;
  if (!pluginActivationOnly) changes.push(...routeRepair.changes);
  warnings.push(...routeRepair.warnings);

  // `shouldRepair` authorizes the legacy store-id repair the way the
  // retired `maybeRepairOpenAICodexAuthProfileStores` preface used to;
  // `confirmAutoFix` answers the SQLite migration's prompt as before.
  const repair = await authApi.repairAuthProfileMigration({
    cfg: nextCfg,
    env,
    prompter: { confirmAutoFix: async () => true, shouldRepair: true },
  });
  nextCfg = repair.config;
  changes.push(...repair.changes, ...(repair.storeChanges || []));
  warnings.push(...repair.warnings);
  const repaired = changes.length > 0 || !isDeepStrictEqual(nextCfg, cfg);
  if (repaired) writeConfig(configPath, nextCfg);

  if (restoreCanonicalCodexRuntimeModels({ configPath, cfg: nextCfg, env })) {
    changes.push("Restored Codex runtime metadata for canonical OpenAI models.");
    writeConfig(configPath, nextCfg);
  }

  // OpenClaw reports a failed import as a warning and keeps the old file.
  if (repair.warnings.length === 0 || !hasLegacySignInFile({ cfg: nextCfg, configPath, env })) onConfigDone();
  if (repaired || !sessionsOnlyIfRepaired) {
    const sessionRepair = await routeApi.maybeRepairCodexSessionRoutes({
      cfg: nextCfg,
      env,
      shouldRepair: true,
    });
    changes.push(...sessionRepair.changes);
    warnings.push(...sessionRepair.warnings);
  }

  return {
    changed: changes.length > 0,
    changes,
    warnings,
  };
};

module.exports = { migrateLegacyCodexState };
