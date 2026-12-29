const fs = require("fs");
const os = require("os");
const path = require("path");
const express = require("express");
const request = require("supertest");

const {
  createModelCatalogCache,
  kModelCatalogBootstrapSource,
  kModelCatalogLoadTimeoutMs,
} = require("../../lib/server/model-catalog-cache");
const { registerModelRoutes } = require("../../lib/server/routes/models");
const { kFallbackOnboardingModels } = require("../../lib/server/constants");

const flushPromises = async () => {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
};

const createModelDeps = () => {
  const deps = {
    shellCmd: vi.fn(),
    execFileCmd: vi.fn(),
    gitSync: vi.fn(async () => null),
    gatewayEnv: vi.fn(() => ({ OPENCLAW_GATEWAY_TOKEN: "token" })),
    parseJsonFromNoisyOutput: vi.fn(() => ({})),
    normalizeOnboardingModels: vi.fn(() => []),
    readOpenclawVersion: vi.fn(() => "2026.4.15"),
    isOnboarded: vi.fn(() => true),
    readEnvFile: vi.fn(() => []),
    writeEnvFile: vi.fn(),
    reloadEnv: vi.fn(() => true),
    authProfiles: {
      getModelConfig: vi.fn(() => ({ primary: null, configuredModels: {} })),
      listProfiles: vi.fn(() => []),
      loadAuthStore: vi.fn(() => ({ profiles: {}, order: {} })),
      setModelConfig: vi.fn(),
      upsertProfile: vi.fn(),
      getEnvVarForApiKeyProvider: vi.fn((provider) =>
        provider === "openai" ? "OPENAI_API_KEY" : "",
      ),
      listApiKeyProviders: vi.fn(() => ["openai"]),
      getDefaultProfileIdForApiKeyProvider: vi.fn((provider) =>
        provider ? `${provider}:default` : "",
      ),
      upsertApiKeyProfileForEnvVar: vi.fn(),
      removeApiKeyProfileForEnvVar: vi.fn(),
      setAuthOrder: vi.fn(),
      syncConfigAuthReferencesForAgent: vi.fn(),
      removeProfile: vi.fn(),
    },
  };
  return deps;
};

// Every createApp() call mints a temp root; without cleanup a full run leaks
// one directory per test into os.tmpdir() (upstream #123/#71).
const kTempDirs = [];
afterEach(() => {
  while (kTempDirs.length) {
    fs.rmSync(kTempDirs.pop(), { recursive: true, force: true });
  }
});

const createApp = (deps) => {
  const app = express();
  app.use(express.json());
  const tempRoot = fs.mkdtempSync(
    path.join(os.tmpdir(), "alphaclaw-routes-models-"),
  );
  kTempDirs.push(tempRoot);
  const modelCatalogCache = createModelCatalogCache({
    cachePath: path.join(tempRoot, "cache", "model-catalog.json"),
    execFileCmd: deps.execFileCmd,
    gatewayEnv: deps.gatewayEnv,
    parseJsonFromNoisyOutput: deps.parseJsonFromNoisyOutput,
    normalizeOnboardingModels: deps.normalizeOnboardingModels,
    readOpenclawVersion: deps.readOpenclawVersion,
    shouldStartDynamicRefresh: deps.isOnboarded,
  });
  registerModelRoutes({
    app,
    ...deps,
    modelCatalogCache,
  });
  return app;
};

describe("server/routes/models", () => {
  it.each(["profile", "delete", "config"])("awaits the gateway auth refresh after a %s mutation", async (operation) => {
    const deps = createModelDeps();
    let finish;
    deps.authProfiles.refreshGatewayAuth = vi.fn(() => new Promise((resolve) => { finish = resolve; }));
    deps.authProfiles.removeProfile.mockReturnValue(true);
    const app = createApp(deps);
    const pending = operation === "profile"
      ? request(app).put("/api/models/auth/openai:default").send({ type: "api_key", provider: "openai", key: "synthetic" })
      : operation === "delete" ? request(app).delete("/api/models/auth/openai:default")
      : request(app).put("/api/models/config").send({ configuredModels: {} });
    let settled = false;
    const response = pending.then((res) => { settled = true; return res; });
    await vi.waitFor(() => expect(deps.authProfiles.refreshGatewayAuth).toHaveBeenCalledOnce());
    expect(settled).toBe(false);
    finish({ authRuntimeRefreshed: false, restartRequired: true, warning: "Saved; restart required" });
    const result = await response;
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ ok: true, authRuntimeRefreshed: false, restartRequired: true });
  });

  it("POST /api/models/refresh starts a catalog load even when the cache is fresh", async () => {
    const deps = createModelDeps();
    deps.execFileCmd.mockResolvedValue("noise");
    deps.parseJsonFromNoisyOutput.mockReturnValue({
      models: [{ key: "openai/gpt-6-astra", name: "GPT-6 Astra" }],
    });
    deps.normalizeOnboardingModels.mockReturnValue([
      { key: "openai/gpt-6-astra", provider: "openai", label: "GPT-6 Astra" },
    ]);
    const app = createApp(deps);

    await request(app).get("/api/models");
    await flushPromises();
    const fresh = await request(app).get("/api/models");
    expect(fresh.body).toEqual(expect.objectContaining({ source: "openclaw", stale: false }));
    expect(deps.execFileCmd).toHaveBeenCalledTimes(1);

    const res = await request(app).post("/api/models/refresh");

    expect(res.status).toBe(200);
    expect(res.body).toEqual(
      expect.objectContaining({ ok: true, source: "cache", stale: true, refreshing: true }),
    );
    await vi.waitFor(() => expect(deps.execFileCmd).toHaveBeenCalledTimes(2));
  });

  it("bootstraps with the bundled catalog, then returns normalized models from openclaw output", async () => {
    const deps = createModelDeps();
    deps.execFileCmd.mockResolvedValue("noise");
    deps.parseJsonFromNoisyOutput.mockReturnValue({
      models: [{ key: "openai/gpt-5.1-codex", name: "GPT" }],
    });
    deps.normalizeOnboardingModels.mockReturnValue([
      { key: "openai/gpt-5.1-codex", provider: "openai", label: "GPT" },
    ]);
    const app = createApp(deps);

    const res = await request(app).get("/api/models");

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      ok: true,
      source: kModelCatalogBootstrapSource,
      fetchedAt: null,
      stale: true,
      refreshing: true,
      models: kFallbackOnboardingModels,
    });
    expect(deps.execFileCmd).toHaveBeenCalledWith("openclaw", ["models", "list", "--all", "--json"], expect.objectContaining({
      env: { OPENCLAW_GATEWAY_TOKEN: "token" },
      timeoutMs: kModelCatalogLoadTimeoutMs,
      processGroup: true,
    }));

    await flushPromises();

    const refreshed = await request(app).get("/api/models");

    expect(refreshed.status).toBe(200);
    expect(refreshed.body).toEqual(
      expect.objectContaining({
        ok: true,
        source: "openclaw",
        stale: false,
        refreshing: false,
        fetchedAt: expect.any(Number),
        models: [{ key: "openai/gpt-5.1-codex", provider: "openai", label: "GPT" }],
      }),
    );
  });

  it("serves the bundled catalog while a dynamic refresh resolves empty", async () => {
    const deps = createModelDeps();
    deps.execFileCmd.mockResolvedValue("{}");
    deps.parseJsonFromNoisyOutput.mockReturnValue({ models: [] });
    deps.normalizeOnboardingModels.mockReturnValue([]);
    const app = createApp(deps);

    const res = await request(app).get("/api/models");

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      ok: true,
      source: kModelCatalogBootstrapSource,
      fetchedAt: null,
      stale: true,
      refreshing: true,
      models: kFallbackOnboardingModels,
    });
  });

  it("serves the bundled catalog when the dynamic refresh command throws", async () => {
    const deps = createModelDeps();
    deps.execFileCmd.mockRejectedValue(new Error("boom"));
    const app = createApp(deps);

    const res = await request(app).get("/api/models");

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      ok: true,
      source: kModelCatalogBootstrapSource,
      fetchedAt: null,
      stale: true,
      refreshing: true,
      models: kFallbackOnboardingModels,
    });
  });

  it("serves the bundled catalog without launching openclaw before onboarding", async () => {
    const deps = createModelDeps();
    deps.isOnboarded.mockReturnValue(false);
    const app = createApp(deps);

    const res = await request(app).get("/api/models");

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      ok: true,
      source: kModelCatalogBootstrapSource,
      fetchedAt: null,
      stale: true,
      refreshing: false,
      models: kFallbackOnboardingModels,
    });
    expect(deps.execFileCmd).not.toHaveBeenCalled();
  });

  it("returns thinking options for a model key on GET /api/models/thinking-options", async () => {
    const deps = createModelDeps();
    const app = createApp(deps);

    const res = await request(app).get(
      "/api/models/thinking-options?modelKey=anthropic/claude-opus-4-7",
    );

    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.modelKey).toBe("anthropic/claude-opus-4-7");
    expect(Array.isArray(res.body.levels)).toBe(true);
    expect(res.body.levels.length).toBeGreaterThan(1);
    expect(res.body.levels.some((entry) => entry.id === "off")).toBe(true);
    expect(typeof res.body.modelDefault).toBe("string");
    expect(typeof res.body.inheritedDefault).toBe("string");
  });

  it("returns model status payload on GET /api/models/status", async () => {
    const deps = createModelDeps();
    deps.shellCmd.mockResolvedValue("{}");
    deps.parseJsonFromNoisyOutput.mockReturnValue({
      resolvedDefault: "openai/gpt-5.1-codex",
      fallbacks: ["anthropic/claude-opus-4-6"],
      imageModel: "google/gemini-3.1-pro-preview",
    });
    const app = createApp(deps);

    const res = await request(app).get("/api/models/status");

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      ok: true,
      modelKey: "openai/gpt-5.1-codex",
      fallbacks: ["anthropic/claude-opus-4-6"],
      imageModel: "google/gemini-3.1-pro-preview",
    });
  });

  it("recovers model status payload from failed command output", async () => {
    const deps = createModelDeps();
    const err = new Error("plugin load failed");
    err.stdout =
      'prefix\n{"resolvedDefault":"openai/gpt-5.1-codex","fallbacks":["anthropic/claude-opus-4-6"],"imageModel":"google/gemini-3.1-pro-preview"}\n';
    err.stderr =
      '[plugins] google failed to load from /app/node_modules/openclaw/dist/extensions/google/index.js';
    deps.shellCmd.mockRejectedValue(err);
    deps.parseJsonFromNoisyOutput.mockImplementation((raw) =>
      String(raw).includes("resolvedDefault")
        ? {
            resolvedDefault: "openai/gpt-5.1-codex",
            fallbacks: ["anthropic/claude-opus-4-6"],
            imageModel: "google/gemini-3.1-pro-preview",
          }
        : null,
    );
    const app = createApp(deps);

    const res = await request(app).get("/api/models/status");

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      ok: true,
      modelKey: "openai/gpt-5.1-codex",
      fallbacks: ["anthropic/claude-opus-4-6"],
      imageModel: "google/gemini-3.1-pro-preview",
    });
  });

  it("validates modelKey on POST /api/models/set", async () => {
    const deps = createModelDeps();
    const app = createApp(deps);

    const res = await request(app).post("/api/models/set").send({ modelKey: "invalid" });

    expect(res.status).toBe(400);
    expect(res.body).toEqual({ ok: false, error: "Missing modelKey" });
    expect(deps.execFileCmd).not.toHaveBeenCalled();
  });

  it("sets model when modelKey is valid (argv form, no shell)", async () => {
    const deps = createModelDeps();
    deps.execFileCmd.mockResolvedValue("");
    const app = createApp(deps);

    const res = await request(app)
      .post("/api/models/set")
      .send({ modelKey: "openai/gpt-5.1-codex" });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true });
    expect(deps.execFileCmd).toHaveBeenCalledWith(
      "openclaw",
      ["models", "set", "--", "openai/gpt-5.1-codex"],
      {
        env: { OPENCLAW_GATEWAY_TOKEN: "token" },
        timeout: 30000,
      },
    );
  });

  it("passes a nested provider/vendor/model id through unharmed (allow-legit)", async () => {
    const deps = createModelDeps();
    deps.execFileCmd.mockResolvedValue("");
    const app = createApp(deps);

    const res = await request(app)
      .post("/api/models/set")
      .send({ modelKey: "openrouter/vendor/model" });

    expect(res.status).toBe(200);
    expect(deps.execFileCmd).toHaveBeenCalledWith(
      "openclaw",
      ["models", "set", "--", "openrouter/vendor/model"],
      expect.any(Object),
    );
  });

  it("never shell-interprets an injection payload in modelKey (C1)", async () => {
    const deps = createModelDeps();
    deps.execFileCmd.mockResolvedValue("");
    const app = createApp(deps);

    const payload = "a/b$(touch /tmp/pwn)";
    const res = await request(app)
      .post("/api/models/set")
      .send({ modelKey: payload });

    // The payload is passed as a single inert argv element — never through /bin/sh.
    expect(res.status).toBe(200);
    expect(deps.shellCmd).not.toHaveBeenCalled();
    expect(deps.execFileCmd).toHaveBeenCalledWith(
      "openclaw",
      ["models", "set", "--", payload],
      expect.any(Object),
    );
  });

  it("re-syncs auth references on PUT /api/models/config", async () => {
    const deps = createModelDeps();
    deps.shellCmd.mockResolvedValue("");
    const app = createApp(deps);

    const res = await request(app).put("/api/models/config").send({
      primary: "openai-codex/gpt-5.3-codex",
      configuredModels: {
        "openai-codex/gpt-5.3-codex": {},
      },
    });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true });
    expect(deps.authProfiles.setModelConfig).toHaveBeenCalledWith({
      primary: "openai-codex/gpt-5.3-codex",
      configuredModels: {
        "openai-codex/gpt-5.3-codex": {},
      },
    });
    expect(deps.authProfiles.syncConfigAuthReferencesForAgent).toHaveBeenCalledWith(
      undefined,
    );
    expect(deps.gitSync).toHaveBeenCalledWith({
      message: "models: update config",
      file: "openclaw.json",
    });
  });

  it("prefills default api-key auth profiles from env vars on GET /api/models/config", async () => {
    const deps = createModelDeps();
    deps.readEnvFile.mockReturnValue([{ key: "GEMINI_API_KEY", value: "AI-live-123" }]);
    deps.authProfiles.listApiKeyProviders.mockReturnValue(["google"]);
    deps.authProfiles.getEnvVarForApiKeyProvider.mockImplementation((provider) =>
      provider === "google" ? "GEMINI_API_KEY" : "",
    );
    const app = createApp(deps);

    const res = await request(app).get("/api/models/config");

    expect(res.status).toBe(200);
    expect(res.body.authProfiles).toEqual([
      {
        id: "google:default",
        type: "api_key",
        provider: "google",
        key: "AI-live-123",
      },
    ]);
  });

  it("writes API-key model auth changes back to env vars", async () => {
    const deps = createModelDeps();
    deps.shellCmd.mockResolvedValue("");
    deps.readEnvFile.mockReturnValue([{ key: "OPENAI_API_KEY", value: "" }]);
    const app = createApp(deps);

    const res = await request(app).put("/api/models/config").send({
      profiles: [
        {
          id: "openai:default",
          type: "api_key",
          provider: "openai",
          key: "sk-live-123",
        },
      ],
    });

    expect(res.status).toBe(200);
    expect(deps.writeEnvFile).toHaveBeenCalledWith([
      { key: "OPENAI_API_KEY", value: "sk-live-123" },
    ]);
    expect(deps.reloadEnv).toHaveBeenCalledTimes(1);
  });

  it("removes API-key env vars when profile key is cleared", async () => {
    const deps = createModelDeps();
    deps.shellCmd.mockResolvedValue("");
    deps.readEnvFile.mockReturnValue([{ key: "OPENAI_API_KEY", value: "sk-live-123" }]);
    const app = createApp(deps);

    const res = await request(app).put("/api/models/config").send({
      profiles: [
        {
          id: "openai:default",
          type: "api_key",
          provider: "openai",
          key: "",
        },
      ],
    });

    expect(res.status).toBe(200);
    expect(deps.writeEnvFile).toHaveBeenCalledWith([]);
    expect(deps.reloadEnv).toHaveBeenCalledTimes(1);
  });

  it("writes newly supported provider API keys back to env vars", async () => {
    const deps = createModelDeps();
    deps.shellCmd.mockResolvedValue("");
    deps.authProfiles.getEnvVarForApiKeyProvider.mockImplementation((provider) =>
      provider === "zai" ? "ZAI_API_KEY" : "",
    );
    deps.readEnvFile.mockReturnValue([{ key: "ZAI_API_KEY", value: "" }]);
    const app = createApp(deps);

    const res = await request(app).put("/api/models/config").send({
      profiles: [
        {
          id: "zai:default",
          type: "api_key",
          provider: "zai",
          key: "zai-live-123",
        },
      ],
    });

    expect(res.status).toBe(200);
    expect(deps.writeEnvFile).toHaveBeenCalledWith([
      { key: "ZAI_API_KEY", value: "zai-live-123" },
    ]);
    expect(deps.reloadEnv).toHaveBeenCalledTimes(1);
  });

  it("syncs env-backed api-key profiles into auth storage on PUT /api/models/config", async () => {
    const deps = createModelDeps();
    deps.shellCmd.mockResolvedValue("");
    deps.readEnvFile.mockReturnValue([{ key: "GEMINI_API_KEY", value: "AI-live-123" }]);
    deps.authProfiles.listApiKeyProviders.mockReturnValue(["google"]);
    deps.authProfiles.getEnvVarForApiKeyProvider.mockImplementation((provider) =>
      provider === "google" ? "GEMINI_API_KEY" : "",
    );
    const app = createApp(deps);

    const res = await request(app).put("/api/models/config").send({
      primary: "google/gemini-3.1-pro-preview",
      configuredModels: {
        "google/gemini-3.1-pro-preview": {},
      },
    });

    expect(res.status).toBe(200);
    expect(deps.authProfiles.upsertApiKeyProfileForEnvVar).toHaveBeenCalledWith(
      "google",
      "AI-live-123",
      undefined,
    );
  });
});

describe("GET and PUT /api/models/config?agentId=", () => {
  it("reads and saves the model settings of that agent", async () => {
    const deps = createModelDeps();
    deps.authProfiles.assertModelAgent = vi.fn();
    const app = createApp(deps);
    expect((await request(app).get("/api/models/config?agentId=research")).status).toBe(200);
    expect(deps.authProfiles.getModelConfig).toHaveBeenCalledWith("research");
    const res = await request(app).put("/api/models/config?agentId=research").send({ primary: "openai/gpt-5" });
    expect(res.status).toBe(200);
    expect(deps.authProfiles.setModelConfig).toHaveBeenCalledWith({ primary: "openai/gpt-5", agentId: "research" });
  });

  it("answers 404 for an unknown agent before anything is written", async () => {
    const deps = createModelDeps();
    const notFound = () => {
      throw Object.assign(new Error('Agent "ghost" not found'), { code: "AGENT_NOT_FOUND" });
    };
    deps.authProfiles.assertModelAgent = vi.fn(notFound);
    deps.authProfiles.getModelConfig.mockImplementation(notFound);
    const app = createApp(deps);
    expect((await request(app).get("/api/models/config?agentId=ghost")).status).toBe(404);
    const res = await request(app).put("/api/models/config?agentId=ghost").send({
      primary: "openai/gpt-5",
      profiles: [{ id: "openai:default", type: "api_key", provider: "openai", key: "synthetic" }],
      authOrder: { openai: ["openai:default"] },
    });
    expect(res.status).toBe(404);
    for (const write of ["upsertProfile", "setAuthOrder", "setModelConfig", "syncConfigAuthReferencesForAgent"]) {
      expect(deps.authProfiles[write]).not.toHaveBeenCalled();
    }
    expect(deps.writeEnvFile).not.toHaveBeenCalled();
  });
});

describe("server/routes/models auth-store reads and writes", () => {
  it("PUT /api/models/config orders every auth-store write before the openclaw.json model write", async () => {
    const deps = createModelDeps();
    const order = [];
    deps.authProfiles.upsertProfile.mockImplementation(() => order.push("upsertProfile"));
    deps.authProfiles.setAuthOrder.mockImplementation(() => order.push("setAuthOrder"));
    deps.authProfiles.setModelConfig.mockImplementation(() => order.push("setModelConfig"));
    deps.authProfiles.syncConfigAuthReferencesForAgent.mockImplementation(() =>
      order.push("syncConfigAuthReferencesForAgent"),
    );
    const app = createApp(deps);
    const res = await request(app)
      .put("/api/models/config")
      .send({
        primary: "openai/gpt-5.1-codex",
        profiles: [{ id: "openai:default", type: "api_key", provider: "openai", key: "sk-1" }],
        authOrder: { openai: ["openai:default"] },
      });
    expect(res.status).toBe(200);
    expect(order).toEqual([
      "upsertProfile",
      "setAuthOrder",
      "setModelConfig",
      "syncConfigAuthReferencesForAgent",
    ]);
  });

  // R8: an unreadable store's lenient read is the "unavailable" marker; the
  // routes carry it additively so configured credentials read as
  // unavailable, never as removed.
  it("GET /api/models/config and /api/models/auth carry unavailable:true + reason while the store is unavailable, and omit them otherwise", async () => {
    const deps = createModelDeps();
    deps.authProfiles.loadAuthStore.mockReturnValue({
      version: 1,
      profiles: {},
      unavailable: true,
      reason: "AUTH_STORE_UNREADABLE",
    });
    const app = createApp(deps);

    const config = await request(app).get("/api/models/config");
    expect(config.status).toBe(200);
    expect(config.body).toEqual(
      expect.objectContaining({ ok: true, authProfiles: [], authOrder: {}, unavailable: true, reason: "AUTH_STORE_UNREADABLE" }),
    );
    const auth = await request(app).get("/api/models/auth");
    expect(auth.status).toBe(200);
    expect(auth.body).toEqual({
      ok: true,
      profiles: [],
      order: {},
      unavailable: true,
      reason: "AUTH_STORE_UNREADABLE",
    });

    deps.authProfiles.loadAuthStore.mockReturnValue({ version: 1, profiles: {}, order: {} });
    const available = await request(app).get("/api/models/auth");
    expect(available.body).toEqual({ ok: true, profiles: [], order: {} });
    expect(available.body.unavailable).toBeUndefined();
  });

  it("marks a gateway restart when a save sets or replaces an AlphaClaw-owned provider key, and only then", async () => {
    const deps = createModelDeps();
    deps.authProfiles.getEnvVarForApiKeyProvider.mockImplementation((provider) =>
      ({ particle: "PARTICLE_API_KEY", openai: "OPENAI_API_KEY" })[provider] || "",
    );
    deps.restartRequiredState = { markRequired: vi.fn(), hasReason: vi.fn(() => false) };
    const app = createApp(deps);

    const openai = await request(app).put("/api/models/auth/openai:default").send({ type: "api_key", provider: "openai", key: "sk-routes-1" });
    expect(openai.status).toBe(200);
    expect(deps.restartRequiredState.markRequired).not.toHaveBeenCalledWith("env_vars_changed");

    const particle = await request(app).put("/api/models/auth/particle:default").send({ type: "api_key", provider: "particle", key: "pai-routes-1" });
    expect(particle.status).toBe(200);
    expect(deps.writeEnvFile).toHaveBeenLastCalledWith(expect.arrayContaining([{ key: "PARTICLE_API_KEY", value: "pai-routes-1" }]));
    expect(deps.restartRequiredState.markRequired).toHaveBeenCalledWith("env_vars_changed");

    deps.restartRequiredState.markRequired.mockClear();
    deps.readEnvFile.mockReturnValue([{ key: "PARTICLE_API_KEY", value: "pai-routes-1" }]);
    const unchanged = await request(app).put("/api/models/auth/particle:default").send({ type: "api_key", provider: "particle", key: "pai-routes-1" });
    expect(unchanged.status).toBe(200);
    expect(deps.restartRequiredState.markRequired).not.toHaveBeenCalledWith("env_vars_changed");
  });

  it("auth-store write failures map to 500", async () => {
    const deps = createModelDeps();
    deps.authProfiles.upsertProfile.mockImplementation(() => {
      throw new Error("schema drift");
    });
    const app = createApp(deps);
    const res = await request(app)
      .put("/api/models/auth/openai:default")
      .send({ type: "api_key", provider: "openai", key: "sk-1" });
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ ok: false, error: "schema drift" });
  });

  describe("model check (ALPH-47)", () => {
    const lastRun = { checkedAt: "2026-10-26T15:00:00.000Z", probe: true, results: [], problems: 0 };
    const makeModelCheck = () => ({
      run: vi.fn(async () => lastRun),
      getLastRun: vi.fn(() => lastRun),
      isRunning: vi.fn(() => false),
    });

    it("GET returns the last run and recent failures; 503 without a check", async () => {
      const deps = createModelDeps();
      expect((await request(createApp(deps)).get("/api/models/check")).status).toBe(503);
      deps.modelCheck = makeModelCheck();
      deps.modelFailureWatch = { getState: () => ({ failures: [{ model: "fx/a" }] }) };
      const res = await request(createApp(deps)).get("/api/models/check");
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ ok: true, running: false, lastRun, failures: [{ model: "fx/a" }] });
    });

    it("POST runs the check with the given refs and probe flag", async () => {
      const deps = createModelDeps();
      deps.modelCheck = makeModelCheck();
      const app = createApp(deps);
      const all = await request(app).post("/api/models/check").send({});
      expect(all.status).toBe(200);
      expect(all.body).toEqual({ ok: true, ...lastRun });
      expect(deps.modelCheck.run).toHaveBeenLastCalledWith({ refs: null, probe: true });
      await request(app).post("/api/models/check").send({ refs: [" meta/muse-wonder-1.0 "], probe: false });
      expect(deps.modelCheck.run).toHaveBeenLastCalledWith({ refs: ["meta/muse-wonder-1.0"], probe: false });
    });

    it.each([
      [{ probe: "yes" }],
      [{ refs: "meta/x" }],
      [{ refs: ["no-slash"] }],
      [{ refs: ["a/b; rm -rf /"] }],
      [{ refs: Array.from({ length: 51 }, (_, i) => `p/m${i}`) }],
    ])("POST rejects %j with a 400", async (body) => {
      const deps = createModelDeps();
      deps.modelCheck = makeModelCheck();
      const res = await request(createApp(deps)).post("/api/models/check").send(body);
      expect(res.status).toBe(400);
      expect(deps.modelCheck.run).not.toHaveBeenCalled();
    });
  });
});
