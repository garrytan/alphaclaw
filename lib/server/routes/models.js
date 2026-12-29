const { kFallbackOnboardingModels, OPENCLAW_DIR } = require("../constants");
const { createModelCatalogCache } = require("../model-catalog-cache");
const { resolveThinkingOptionsForModel } = require("../openclaw-thinking");
const { readOpenclawConfig } = require("../openclaw-config");
const { getCommandOutputCandidates } = require("../utils/command-output");
const { isValidAgentId } = require("../agents/shared");
const { logRejectedInput } = require("../utils/input-audit");
const { wrapAsync } = require("../utils/wrap-async");
const { ensureOwnedProviders, ownedProviderEnvVars } = require("../providers/ensure");
const { noteModelPolicyGaps } = require("../model-policy");

// Reads answer the "store unavailable" marker additively (the existing
// fields keep their shapes) so the UI can say the store is unreadable instead
// of rendering configured credentials as removed.
const storeAvailabilityFields = (store) =>
  store?.unavailable === true
    ? { unavailable: true, reason: store.reason || "AUTH_STORE_UNREADABLE" }
    : {};

// `agentId` reaches path.join in auth-profiles (agents/<id>/agent/…), so it is
// validated at the boundary like every other identifier (fix wave F074): a
// missing/empty value means the default agent; anything that is not a single
// agent-id slug (arrays from repeated query keys included) is a 400 and an
// audit line, never a 500 or an escaped path.
const kInvalidAgentId = Symbol("invalid-agent-id");
const resolveAgentIdParam = (req, res) => {
  const raw = req.query?.agentId;
  if (raw === undefined || raw === "") return undefined;
  if (typeof raw === "string" && isValidAgentId(raw)) return raw.trim();
  logRejectedInput({ req, field: "agentId", reason: "invalid_shape", value: raw });
  res.status(400).json({ ok: false, error: "Invalid agentId" });
  return kInvalidAgentId;
};

// The fail-closed config writer refuses an existing-but-unparseable
// openclaw.json (OpenClaw accepts JSON5 / env includes AlphaClaw does not
// rewrite). Surface that as 503 + code so the UI shows the repair copy and
// never as a generic 500 (fix wave F213).
// Shared envelope (fix wave PR 7): also covers the agent auth store's
// AUTH_STORE_UNREADABLE refusals.
const { sendIfConfigUnreadable } = require("../utils/config-unreadable");

const parseJsonFromShellError = ({
  error,
  parseJsonFromNoisyOutput = () => null,
} = {}) => {
  for (const rawOutput of getCommandOutputCandidates(error)) {
    const parsed = parseJsonFromNoisyOutput(rawOutput);
    if (parsed) return parsed;
  }
  return null;
};

const registerModelRoutes = ({
  app,
  shellCmd,
  execFileCmd,
  gitSync,
  gatewayEnv,
  parseJsonFromNoisyOutput,
  normalizeOnboardingModels,
  readOpenclawVersion,
  readOpenclawVersionAsync,
  isOnboarded = () => true,
  authProfiles,
  readEnvFile,
  writeEnvFile,
  reloadEnv,
  restartRequiredState = null,
  modelCheck = null,
  modelFailureWatch = null,
  isGatewayRunning,
  modelCatalogCache = createModelCatalogCache({
    execFileCmd,
    gatewayEnv,
    parseJsonFromNoisyOutput,
    normalizeOnboardingModels,
    readOpenclawVersion,
    readOpenclawVersionAsync,
    shouldStartDynamicRefresh: isOnboarded,
    isGatewayRunning,
    fallbackModels: kFallbackOnboardingModels,
  }),
}) => {
  const upsertEnvVar = (items, key, value) => {
    const next = Array.isArray(items) ? [...items] : [];
    const existing = next.find((entry) => entry.key === key);
    if (existing) {
      existing.value = value;
      return next;
    }
    next.push({ key, value });
    return next;
  };

  const removeEnvVar = (items, key) => {
    const next = Array.isArray(items) ? [...items] : [];
    return next.filter((entry) => entry.key !== key);
  };

  const readEnvVarMap = () => {
    if (typeof readEnvFile !== "function") return new Map();
    return new Map(
      (readEnvFile() || []).map((entry) => [
        String(entry?.key || "").trim(),
        String(entry?.value || "").trim(),
      ]),
    );
  };

  const buildEnvBackedProfiles = (agentId) => {
    const envMap = readEnvVarMap();
    const providers = authProfiles.listApiKeyProviders?.() || [];
    return providers.flatMap((provider) => {
      const envKey = authProfiles.getEnvVarForApiKeyProvider?.(provider);
      const envValue = String(envMap.get(envKey) || "").trim();
      if (!envKey || !envValue) return [];
      const profileId =
        authProfiles.getDefaultProfileIdForApiKeyProvider?.(provider) ||
        `${provider}:default`;
      return [
        {
          id: profileId,
          type: "api_key",
          provider,
          key: envValue,
        },
      ];
    });
  };

  const mergeProfilesWithEnvFallback = (profiles, agentId) => {
    const mergedProfiles = Array.isArray(profiles) ? [...profiles] : [];
    const profileIndexById = new Map(
      mergedProfiles.map((profile, index) => [profile?.id, index]),
    );
    for (const envProfile of buildEnvBackedProfiles(agentId)) {
      const existingIndex = profileIndexById.get(envProfile.id);
      if (existingIndex === undefined) {
        profileIndexById.set(envProfile.id, mergedProfiles.length);
        mergedProfiles.push(envProfile);
        continue;
      }
      const existingProfile = mergedProfiles[existingIndex] || {};
      const existingValue = String(
        existingProfile?.key || existingProfile?.token || existingProfile?.access || "",
      ).trim();
      if (existingValue) continue;
      mergedProfiles[existingIndex] = {
        ...existingProfile,
        ...envProfile,
      };
    }
    return mergedProfiles;
  };

  const syncEnvVarsForProfiles = (profiles) => {
    if (
      !Array.isArray(profiles) ||
      typeof readEnvFile !== "function" ||
      typeof writeEnvFile !== "function" ||
      typeof reloadEnv !== "function"
    ) {
      return [];
    }
    let nextEnvVars = readEnvFile();
    const changedKeys = [];
    for (const profile of profiles) {
      if (profile?.type !== "api_key") continue;
      const envKey = authProfiles.getEnvVarForApiKeyProvider?.(profile.provider);
      const envValue = String(profile?.key || "").trim();
      if (!envKey) continue;
      const prevValue = String(
        nextEnvVars.find((entry) => entry.key === envKey)?.value || "",
      );
      if (!envValue) {
        if (!prevValue) continue;
        nextEnvVars = removeEnvVar(nextEnvVars, envKey);
        changedKeys.push(envKey);
        continue;
      }
      if (prevValue === envValue) continue;
      nextEnvVars = upsertEnvVar(nextEnvVars, envKey, envValue);
      changedKeys.push(envKey);
    }
    if (!changedKeys.length) return [];
    writeEnvFile(nextEnvVars);
    reloadEnv();
    return changedKeys;
  };

  // AlphaClaw-owned provider blocks refer to their key as ${VAR}, which the
  // gateway resolves from its own env: a changed key needs a gateway restart
  // even when the auth profile refreshed live.
  const applyOwnedProviderKeyChanges = (changedKeys = []) => {
    const ownedKeys = new Set(ownedProviderEnvVars());
    const result = ensureOwnedProviders({ openclawDir: OPENCLAW_DIR, env: process.env });
    if (changedKeys.some((key) => ownedKeys.has(key))) restartRequiredState?.markRequired?.("env_vars_changed");
    return result.warning ? { providerWarning: result.warning } : {};
  };

  const syncProfilesFromEnvVars = (agentId) => {
    if (
      typeof readEnvFile !== "function" ||
      typeof authProfiles.upsertApiKeyProfileForEnvVar !== "function" ||
      typeof authProfiles.removeApiKeyProfileForEnvVar !== "function"
    ) {
      return;
    }
    const envMap = readEnvVarMap();
    const providers = authProfiles.listApiKeyProviders?.() || [];
    for (const provider of providers) {
      const envKey = authProfiles.getEnvVarForApiKeyProvider?.(provider);
      if (!envKey) continue;
      const envValue = String(envMap.get(envKey) || "").trim();
      if (!envValue) {
        authProfiles.removeApiKeyProfileForEnvVar(provider, agentId);
        continue;
      }
      authProfiles.upsertApiKeyProfileForEnvVar(provider, envValue, agentId);
    }
  };

  // ── Existing CLI-backed catalog/status routes ──

  app.get("/api/models", wrapAsync(async (req, res) => {
    const response = await modelCatalogCache.getCatalogResponse();
    return res.json(response);
  }));

  app.post("/api/models/refresh", wrapAsync(async (req, res) => {
    const response = await modelCatalogCache.getCatalogResponse({
      forceRefresh: true,
    });
    return res.json(response);
  }));

  app.get("/api/models/thinking-options", wrapAsync(async (req, res) => {
    const modelKey = String(req.query?.modelKey || "").trim();
    if (!modelKey.includes("/")) {
      return res
        .status(400)
        .json({ ok: false, error: "modelKey is required (provider/model)" });
    }
    try {
      const cfg = readOpenclawConfig({ openclawDir: OPENCLAW_DIR });
      const globalThinkingDefault =
        typeof cfg.agents?.defaults?.thinkingDefault === "string"
          ? cfg.agents.defaults.thinkingDefault.trim()
          : null;
      const agentRuntime = String(
        cfg.agents?.defaults?.models?.[modelKey]?.agentRuntime?.id || "",
      ).trim();
      const { levels, modelDefault } = await resolveThinkingOptionsForModel({
        modelKey,
        agentRuntime,
      });
      const inheritedDefault = globalThinkingDefault || modelDefault || "off";
      return res.json({
        ok: true,
        modelKey,
        levels,
        modelDefault,
        inheritedDefault,
      });
    } catch (err) {
      return res.status(500).json({
        ok: false,
        error: err.message || "Failed to resolve thinking options",
      });
    }
  }));

  app.get("/api/models/status", wrapAsync(async (req, res) => {
    try {
      const output = await shellCmd("openclaw models status --json", {
        env: gatewayEnv(),
        timeout: 20000,
      });
      const parsed = parseJsonFromNoisyOutput(output) || {};
      res.json({
        ok: true,
        modelKey: parsed.resolvedDefault || parsed.defaultModel || null,
        fallbacks: parsed.fallbacks || [],
        imageModel: parsed.imageModel || null,
      });
    } catch (err) {
      const parsed = parseJsonFromShellError({
        error: err,
        parseJsonFromNoisyOutput,
      });
      if (parsed) {
        return res.json({
          ok: true,
          modelKey: parsed.resolvedDefault || parsed.defaultModel || null,
          fallbacks: parsed.fallbacks || [],
          imageModel: parsed.imageModel || null,
        });
      }
      res.json({
        ok: false,
        error: err.message || "Failed to read model status",
      });
    }
  }));

  app.post("/api/models/set", wrapAsync(async (req, res) => {
    const { modelKey } = req.body || {};
    if (!modelKey || typeof modelKey !== "string" || !modelKey.includes("/")) {
      return res.status(400).json({ ok: false, error: "Missing modelKey" });
    }
    try {
      // Argv form (no shell): modelKey is agent-reachable (models.set is a
      // non-denied agent-admin tier), so a shell string here is host RCE. `--`
      // stops option parsing; nested ids like openrouter/vendor/model pass
      // through unharmed.
      await execFileCmd("openclaw", ["models", "set", "--", modelKey], {
        env: gatewayEnv(),
        timeout: 30000,
      });
      modelCatalogCache.markStale();
      res.json({ ok: true });
    } catch (err) {
      res
        .status(400)
        .json({ ok: false, error: err.message || "Failed to set model" });
    }
  }));

  // ── Model check (ALPH-47) ──
  // Whether each configured model's provider accepts it. GET reads the last
  // full check and the recent model_not_found failures; POST runs a check
  // (one tiny request per custom-provider model unless probe is false).

  const kModelRefPattern = /^[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._:@/-]{0,199}$/;
  const kMaxCheckRefs = 50;

  app.get("/api/models/check", (req, res) => {
    if (!modelCheck) return res.status(503).json({ ok: false, error: "Model check is not available" });
    res.json({
      ok: true,
      running: modelCheck.isRunning(),
      lastRun: modelCheck.getLastRun(),
      failures: modelFailureWatch?.getState().failures || [],
    });
  });

  app.post("/api/models/check", wrapAsync(async (req, res) => {
    if (!modelCheck) return res.status(503).json({ ok: false, error: "Model check is not available" });
    const { refs, probe = true } = req.body || {};
    if (typeof probe !== "boolean") {
      return res.status(400).json({ ok: false, error: "probe must be a boolean" });
    }
    if (
      refs !== undefined &&
      (!Array.isArray(refs) ||
        refs.length > kMaxCheckRefs ||
        refs.some((ref) => typeof ref !== "string" || !kModelRefPattern.test(ref.trim())))
    ) {
      return res.status(400).json({ ok: false, error: `refs must be up to ${kMaxCheckRefs} provider/model strings` });
    }
    try {
      const run = await modelCheck.run({ refs: refs?.length ? refs.map((ref) => ref.trim()) : null, probe });
      res.json({ ok: true, ...run });
    } catch (err) {
      if (sendIfConfigUnreadable(res, err)) return;
      res.status(500).json({ ok: false, error: err.message || "Model check failed" });
    }
  }));

  // ── Model config (direct JSON) ──

  app.get("/api/models/config", (req, res) => {
    // Carries stored credentials — never cacheable (F080).
    res.set("Cache-Control", "no-store");
    try {
      const agentId = resolveAgentIdParam(req, res);
      if (agentId === kInvalidAgentId) return;
      const { primary, configuredModels } = authProfiles.getModelConfig(agentId);
      const profiles = mergeProfilesWithEnvFallback(
        authProfiles.listProfiles(agentId),
        agentId,
      );
      const store = authProfiles.loadAuthStore(agentId);
      res.json({
        ok: true,
        primary,
        configuredModels,
        authProfiles: profiles,
        authOrder: store.order || {},
        ...storeAvailabilityFields(store),
      });
    } catch (err) {
      if (sendIfConfigUnreadable(res, err)) return;
      res
        .status(err.code === "AGENT_NOT_FOUND" ? 404 : 500)
        .json({ ok: false, error: err.message || "Failed to read config" });
    }
  });

  app.put("/api/models/config", wrapAsync(async (req, res) => {
    const { primary, configuredModels, profiles, authOrder } = req.body || {};
    const agentId = resolveAgentIdParam(req, res);
      if (agentId === kInvalidAgentId) return;
    if (primary !== undefined && (typeof primary !== "string" || !primary.includes("/"))) {
      return res
        .status(400)
        .json({ ok: false, error: "Invalid primary model key" });
    }
    if (
      configuredModels !== undefined &&
      (typeof configuredModels !== "object" || configuredModels === null || Array.isArray(configuredModels))
    ) {
      return res
        .status(400)
        .json({ ok: false, error: "Invalid configuredModels" });
    }
    // Validate EVERYTHING before the first write (fix wave F078/F212): a null
    // profile entry used to 500 after setModelConfig had already rewritten
    // openclaw.json (partial apply, catalog cache not marked stale), and an
    // array smuggled through the object guard for authOrder.
    if (authOrder !== undefined && (typeof authOrder !== "object" || authOrder === null || Array.isArray(authOrder))) {
      return res.status(400).json({ ok: false, error: "Invalid authOrder" });
    }
    if (profiles !== undefined && !Array.isArray(profiles)) {
      return res.status(400).json({ ok: false, error: "profiles must be an array" });
    }
    if (Array.isArray(profiles)) {
      // Incomplete rows (blank id/type/provider) keep their long-standing
      // contract: skipped, never saved. Shape and type violations are 400s.
      const kValidProfileTypes = new Set(["api_key", "token", "oauth"]);
      for (const [index, entry] of profiles.entries()) {
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
          return res.status(400).json({ ok: false, error: `profiles[${index}] must be an object` });
        }
        if (entry.id !== undefined && entry.id !== null && typeof entry.id !== "string") {
          return res.status(400).json({ ok: false, error: `profiles[${index}].id must be a string` });
        }
        if (entry.type && !kValidProfileTypes.has(entry.type)) {
          return res.status(400).json({ ok: false, error: `profiles[${index}].type must be api_key, token, or oauth` });
        }
        if (entry.provider !== undefined && entry.provider !== null && typeof entry.provider !== "string") {
          return res.status(400).json({ ok: false, error: `profiles[${index}].provider must be a string` });
        }
      }
    }
    try {
      if (agentId) authProfiles.assertModelAgent(agentId);
      let changedKeys = [];
      if (Array.isArray(profiles)) {
        for (const { id: profileId, ...credential } of profiles) {
          if (profileId && credential.type && credential.provider) {
            authProfiles.upsertProfile(profileId, credential, agentId);
          }
        }
        changedKeys = syncEnvVarsForProfiles(profiles);
      }

      syncProfilesFromEnvVars(agentId);
      // Before the selection is persisted, so a Particle primary or fallback
      // never points at a provider block that does not exist yet.
      const providerSync = applyOwnedProviderKeyChanges(changedKeys);

      if (authOrder && typeof authOrder === "object") {
        for (const [provider, order] of Object.entries(authOrder)) {
          if (Array.isArray(order)) {
            authProfiles.setAuthOrder(provider, order, agentId);
          }
        }
      }

      authProfiles.setModelConfig({ primary, configuredModels, agentId });
      const modelPolicy = noteModelPolicyGaps({
        readConfig: () => readOpenclawConfig({ openclawDir: OPENCLAW_DIR }),
        restartRequiredState,
      });

      authProfiles.syncConfigAuthReferencesForAgent(agentId);
      const runtime = await authProfiles.refreshGatewayAuth?.(agentId, restartRequiredState);

      const syncWarning =
        typeof gitSync === "function"
          ? await gitSync({ message: "models: update config", file: "openclaw.json" })
          : null;
      modelCatalogCache.markStale();
      res.json({
        ok: true,
        ...(syncWarning ? { syncWarning } : {}),
        ...runtime,
        ...providerSync,
        ...modelPolicy,
      });
    } catch (err) {
      if (sendIfConfigUnreadable(res, err)) return;
      res
        .status(err.code === "AGENT_NOT_FOUND" ? 404 : 500)
        .json({ ok: false, error: err.message || "Failed to save config" });
    }
  }));

  // ── Auth profiles (direct JSON) ──

  app.get("/api/models/auth", (req, res) => {
    res.set("Cache-Control", "no-store");
    try {
      const agentId = resolveAgentIdParam(req, res);
      if (agentId === kInvalidAgentId) return;
      const profiles = authProfiles.listProfiles(agentId);
      const store = authProfiles.loadAuthStore(agentId);
      res.json({
        ok: true,
        profiles,
        order: store.order || {},
        ...storeAvailabilityFields(store),
      });
    } catch (err) {
      res
        .status(500)
        .json({
          ok: false,
          error: err.message || "Failed to read auth profiles",
        });
    }
  });

  app.put("/api/models/auth/:profileId", wrapAsync(async (req, res) => {
    const { profileId } = req.params;
    const credential = req.body;
    if (
      !profileId ||
      !credential?.type ||
      !credential?.provider
    ) {
      return res
        .status(400)
        .json({ ok: false, error: "Missing profileId, type, or provider" });
    }
    const validTypes = new Set(["api_key", "token", "oauth"]);
    if (!validTypes.has(credential.type)) {
      return res.status(400).json({
        ok: false,
        error: `Invalid credential type: ${credential.type}`,
      });
    }
    try {
      const agentId = resolveAgentIdParam(req, res);
      if (agentId === kInvalidAgentId) return;
      authProfiles.upsertProfile(profileId, credential, agentId);
      const providerSync = applyOwnedProviderKeyChanges(syncEnvVarsForProfiles([{ id: profileId, ...credential }]));
      modelCatalogCache.markStale();
      res.json({ ok: true, ...await authProfiles.refreshGatewayAuth?.(agentId, restartRequiredState), ...providerSync });
    } catch (err) {
      if (sendIfConfigUnreadable(res, err)) return;
      res
        .status(500)
        .json({
          ok: false,
          error: err.message || "Failed to save auth profile",
        });
    }
  }));

  app.delete("/api/models/auth/:profileId", wrapAsync(async (req, res) => {
    const { profileId } = req.params;
    if (!profileId) {
      return res
        .status(400)
        .json({ ok: false, error: "Missing profileId" });
    }
    try {
      const agentId = resolveAgentIdParam(req, res);
      if (agentId === kInvalidAgentId) return;
      const removed = authProfiles.removeProfile(profileId, agentId);
      modelCatalogCache.markStale();
      res.json({ ok: true, removed, ...(removed ? await authProfiles.refreshGatewayAuth?.(agentId, restartRequiredState) : {}) });
    } catch (err) {
      if (sendIfConfigUnreadable(res, err)) return;
      res
        .status(500)
        .json({
          ok: false,
          error: err.message || "Failed to remove auth profile",
        });
    }
  }));

  return modelCatalogCache;
};

module.exports = { registerModelRoutes };
