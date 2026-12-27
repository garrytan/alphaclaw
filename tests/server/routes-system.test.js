const express = require("express");
const request = require("supertest");
const https = require("https");
const nodeFs = require("fs");
const os = require("os");
const nodePath = require("path");
const { EventEmitter } = require("events");

const { registerSystemRoutes } = require("../../lib/server/routes/system");
const { createRestartRequiredState } = require("../../lib/server/restart-required-state");
// The restart primitive's failure classes — thrown by gateway.js's cold
// restart, caught by runRestartOperation by instanceof (same module instance).
const {
  GatewayRestartError,
  GatewayStopError,
} = require("../../lib/server/gateway");

// readAlphaclawConfig serves identical re-reads from a module-level
// mtime/size cache; a strictly increasing mtime per stat keeps every test
// reading through its own readFileSync mock instead of a stale cached copy.
let statMtimeCounter = 0;

const createSystemDeps = () => {
  const deps = {
    fs: {
      existsSync: vi.fn(() => true),
      readFileSync: vi.fn(() => {
        throw new Error("no config");
      }),
      statSync: vi.fn(() => {
        statMtimeCounter += 1;
        return { mtimeMs: statMtimeCounter, size: statMtimeCounter };
      }),
      writeFileSync: vi.fn(),
      mkdirSync: vi.fn(),
      rmSync: vi.fn(),
    },
    readEnvFile: vi.fn(() => []),
    writeEnvFile: vi.fn(),
    reloadEnv: vi.fn(() => true),
    kKnownVars: [
      {
        key: "OPENAI_API_KEY",
        label: "OpenAI API Key",
        group: "ai",
        hint: "",
        features: ["Models", "Embeddings", "TTS", "STT"],
      },
      {
        key: "ANTHROPIC_TOKEN",
        label: "Anthropic Setup Token",
        group: "ai",
        hint: "",
        features: ["Models"],
        visibleInEnvars: false,
      },
      { key: "GITHUB_TOKEN", label: "GitHub Access Token", group: "github", hint: "" },
    ],
    kKnownKeys: new Set(["OPENAI_API_KEY", "ANTHROPIC_TOKEN", "GITHUB_TOKEN"]),
    kSystemVars: new Set(["PORT", "SETUP_PASSWORD"]),
    syncChannelConfig: vi.fn(),
    isGatewayRunning: vi.fn(async () => true),
    isOnboarded: vi.fn(() => true),
    getChannelStatus: vi.fn(() => ({ telegram: "ready" })),
    openclawVersionService: {
      readOpenclawVersion: vi.fn(() => "1.2.3"),
    },
    alphaclawVersionService: {
      readAlphaclawVersion: vi.fn(() => "0.1.5"),
      getVersionStatus: vi.fn(async () => ({
        ok: true,
        currentVersion: "0.1.5",
        currentOpenclawVersion: "1.2.3",
        latestVersion: "0.2.0",
        latestOpenclawVersion: "1.3.0",
        hasUpdate: true,
        updateStrategy: {
          action: "self-update",
          provider: "self-hosted",
          label: "This install",
          description: "Update in place",
          steps: [],
          primaryActionLabel: "Update now",
        },
      })),
      updateAlphaclaw: vi.fn(async () => ({
        status: 200,
        body: { ok: true, previousVersion: "0.1.5", restarting: true },
      })),
      restartProcess: vi.fn(),
    },
    clawCmd: vi.fn(async () => ({ ok: true, stdout: "" })),
    restartGateway: vi.fn(),
    restartRequiredState: {
      markRequired: vi.fn(),
      getSnapshot: vi.fn(async () => ({
        restartRequired: false,
        restartInProgress: false,
        gatewayRunning: true,
      })),
      markRestartInProgress: vi.fn(),
      clearRequired: vi.fn(),
      markRestartComplete: vi.fn(),
    },
    topicRegistry: {
      getGroup: vi.fn(() => null),
    },
    authProfiles: {
      listApiKeyProviders: vi.fn(() => ["openai"]),
      getEnvVarForApiKeyProvider: vi.fn((provider) =>
        provider === "openai" ? "OPENAI_API_KEY" : "",
      ),
      upsertApiKeyProfileForEnvVar: vi.fn(),
      removeApiKeyProfileForEnvVar: vi.fn(),
    },
    OPENCLAW_DIR: "/tmp/openclaw",
    platform: "linux",
    ensureGatewayProxyConfig: vi.fn(() => false),
    // Req-shaped like the production helper (helpers.js getBaseUrl reads
    // req.headers): a caller that forgets the request dereferences undefined
    // here exactly as it would in production, instead of passing silently.
    getBaseUrl: vi.fn(
      (req) => `https://${req.headers["x-forwarded-host"] || "setup.example.com"}`,
    ),
    kAlphaclawGithubReleasesBaseUrl:
      "https://api.github.com/repos/garrytan/alphaclaw/releases",
  };
  return deps;
};

const createApp = (deps) => {
  const app = express();
  app.use(express.json());
  registerSystemRoutes({
    app,
    // This suite drives one app with per-request CLI mocks — the session-list
    // micro-cache would serve request N-1's mock to request N.
    agentSessionsCacheTtlMs: 0,
    ...deps,
  });
  return app;
};

// Captures raw route handlers so long-lived handlers (SSE) can be driven with
// hand-rolled req/res doubles under fake timers.
const captureRoutes = (deps) => {
  const routes = { get: new Map(), put: new Map(), post: new Map(), patch: new Map(), delete: new Map() };
  const app = {
    get: (routePath, handler) => routes.get.set(routePath, handler),
    put: (routePath, handler) => routes.put.set(routePath, handler),
    post: (routePath, handler) => routes.post.set(routePath, handler),
    patch: (routePath, handler) => routes.patch.set(routePath, handler),
    delete: (routePath, handler) => routes.delete.set(routePath, handler),
  };
  registerSystemRoutes({ app, ...deps });
  return routes;
};

const mockHttpsGetResponse = ({ statusCode = 200, body = "" } = {}) =>
  vi.spyOn(https, "get").mockImplementation((url, options, callback) => {
    const requestObject = new EventEmitter();
    requestObject.destroy = (err) => {
      if (err) process.nextTick(() => requestObject.emit("error", err));
    };
    process.nextTick(() => {
      const response = new EventEmitter();
      response.statusCode = statusCode;
      response.setEncoding = vi.fn();
      callback(response);
      process.nextTick(() => {
        if (body) response.emit("data", body);
        response.emit("end");
      });
    });
    return requestObject;
  });

// Issue #140: the default sync schedule is the install's offset minute,
// never :00 (lib/cli/system-cron.js resolveSyncScheduleOptions).
const kDefaultSyncSchedule = () =>
  require("../../lib/cli/system-cron").resolveSyncScheduleOptions({
    repo: process.env.GITHUB_WORKSPACE_REPO,
    openclawDir: "/tmp/openclaw",
  }).defaultSchedule;

describe("server/routes/system", () => {
  // boot-phase is a module singleton whose process default is
  // "starting_gateway"; the reducer (and the legacy projection derived from
  // it) gate on it, so every test starts from a settled boot. Tests that
  // need a failed boot set it explicitly and this reset un-leaks it.
  beforeEach(() => {
    require("../../lib/server/boot-phase").setBootPhase("ready");
  });

  it("merges known vars and custom vars on GET /api/env", async () => {
    const deps = createSystemDeps();
    deps.readEnvFile.mockReturnValue([
      { key: "OPENAI_API_KEY", value: "abc" },
      { key: "PORT", value: "3000" },
      { key: "CUSTOM_FLAG", value: "1" },
    ]);
    const app = createApp(deps);

    const res = await request(app).get("/api/env");

    expect(res.status).toBe(200);
    expect(res.body.vars).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          key: "OPENAI_API_KEY",
          value: "abc",
          features: ["Models", "Embeddings", "TTS", "STT"],
          source: "env_file",
        }),
        expect.objectContaining({
          key: "GITHUB_TOKEN",
          value: "",
          source: "unset",
        }),
        expect.objectContaining({
          key: "CUSTOM_FLAG",
          value: "1",
          group: "custom",
        }),
      ]),
    );
    expect(res.body.vars.some((entry) => entry.key === "PORT")).toBe(false);
    expect(res.body.vars.some((entry) => entry.key === "ANTHROPIC_TOKEN")).toBe(false);
    expect(res.body.vars.some((entry) => entry.key === "GITHUB_WORKSPACE_REPO")).toBe(
      false,
    );
    expect(res.body.reservedKeys).toEqual(
      expect.arrayContaining([
        "PORT",
        "SETUP_PASSWORD",
        "GITHUB_WORKSPACE_REPO",
        "GOG_KEYRING_PASSWORD",
      ]),
    );
    expect(res.body.restartRequired).toBe(false);
  });

  it("skips reserved vars on PUT /api/env with a warning per key and saves the rest", async () => {
    const deps = createSystemDeps();
    deps.reloadEnv.mockReturnValue(true);
    deps.readEnvFile.mockReturnValue([
      { key: "GITHUB_WORKSPACE_REPO", value: "owner/repo" },
    ]);
    const app = createApp(deps);

    const payload = {
      vars: [
        { key: "OPENAI_API_KEY", value: "abc" },
        { key: "PORT", value: "3000" },
        { key: "GITHUB_WORKSPACE_REPO", value: "changed/repo" },
      ],
    };

    const res = await request(app).put("/api/env").send(payload);

    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.skipped).toEqual([
      { key: "PORT", warning: "PORT is reserved and was not saved." },
      { key: "GITHUB_WORKSPACE_REPO", warning: "GITHUB_WORKSPACE_REPO is reserved and was not saved." },
    ]);
    expect(deps.writeEnvFile).toHaveBeenCalledWith([
      { key: "OPENAI_API_KEY", value: "abc" },
      { key: "GITHUB_WORKSPACE_REPO", value: "owner/repo" },
    ]);
    expect(JSON.stringify(res.body)).not.toContain("changed/repo");
    expect(deps.restartGateway).not.toHaveBeenCalled();
  });

  it("writes nothing when every key in a PUT is reserved", async () => {
    const deps = createSystemDeps();
    deps.readEnvFile.mockReturnValue([{ key: "OPENAI_API_KEY", value: "kept" }]);
    const app = createApp(deps);

    const res = await request(app).put("/api/env").send({ vars: [{ key: "PORT", value: "1" }] });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      ok: true,
      changed: false,
      restartRequired: false,
      skipped: [{ key: "PORT", warning: "PORT is reserved and was not saved." }],
    });
    expect(deps.writeEnvFile).not.toHaveBeenCalled();
    expect(deps.syncChannelConfig).not.toHaveBeenCalled();
  });

  it.each([
    "ALPHACLAW_ALLOW_LEGACY_LOGIN",
    "ALPHACLAW_SETUP_URL",
    "ALPHACLAW_BASE_URL",
    "RENDER_EXTERNAL_URL",
    "URL",
    "RAILWAY_PUBLIC_DOMAIN",
    "RAILWAY_STATIC_URL",
    "ALPHACLAW_MANAGED_UPDATE_TOKEN",
    "RAILWAY_TOKEN",
    "RAILWAY_API_TOKEN",
    "VERCEL_TOKEN",
    "NPM_TOKEN",
  ])("hides %s, refuses its normalized edit visibly, and preserves unrelated saves", async (key) => {
    const deps = createSystemDeps();
    deps.readEnvFile.mockReturnValue([{ key, value: "old-file-value" }]);
    const app = createApp(deps);
    const listed = await request(app).get("/api/env");
    expect(listed.body.reservedKeys).toContain(key);
    expect(listed.body.deploymentOnlyKeys).toContain(key);
    expect(listed.body.vars.some((entry) => entry.key === key)).toBe(false);
    for (const inputKey of [key, ` ${key} `]) {
      const skipped = await request(app).put("/api/env").send({ vars: [{ key: inputKey, value: "untrusted-value" }] });
      expect(skipped.status).toBe(200);
      expect(skipped.body.changed).toBe(false);
      expect(skipped.body.skipped).toHaveLength(1);
      expect(skipped.body.skipped[0].key).toBe(key);
      expect(skipped.body.skipped[0].warning).toContain("deployment environment");
      expect(JSON.stringify(skipped.body)).not.toContain("untrusted-value");
      const patched = await request(app).patch("/api/env").send({ key: inputKey, value: "untrusted-value" });
      expect(patched.status).toBe(400);
      expect(patched.body.error).toContain(key);
      expect(patched.body.error).toContain("deployment environment");
      expect(JSON.stringify(patched.body)).not.toContain("untrusted-value");
    }
    expect(deps.writeEnvFile).not.toHaveBeenCalled();
    expect(deps.reloadEnv).not.toHaveBeenCalled();
    expect(deps.syncChannelConfig).not.toHaveBeenCalled();
    const saved = await request(app).put("/api/env").send({ vars: [{ key: "CUSTOM_FLAG", value: "yes" }] });
    expect(saved.status).toBe(200);
    expect(deps.writeEnvFile).toHaveBeenCalledWith([
      { key: "CUSTOM_FLAG", value: "yes" },
      { key, value: "old-file-value" },
    ]);
  });

  it("rewrites the bootstrap prompt files when an env save changes values", async () => {
    const deps = createSystemDeps();
    deps.doSyncPromptFiles = vi.fn();
    const app = createApp(deps);

    const saved = await request(app)
      .put("/api/env")
      .send({ vars: [{ key: "ALPHACLAW_GIT_WRITER_COMMAND", value: "brain sync" }] });
    expect(saved.status).toBe(200);
    expect(deps.doSyncPromptFiles).toHaveBeenCalledTimes(1);
    const addCallOrder = deps.syncChannelConfig.mock.invocationCallOrder[
      deps.syncChannelConfig.mock.calls.findIndex(([, mode]) => mode === "add")
    ];
    expect(deps.doSyncPromptFiles.mock.invocationCallOrder[0]).toBeGreaterThan(addCallOrder);

    deps.reloadEnv.mockReturnValue(false);
    const unchanged = await request(app)
      .put("/api/env")
      .send({ vars: [{ key: "ALPHACLAW_GIT_WRITER_COMMAND", value: "brain sync" }] });
    expect(unchanged.status).toBe(200);
    expect(deps.doSyncPromptFiles).toHaveBeenCalledTimes(1);
  });

  it("rejects malformed env var names on PUT /api/env (tier-bypass boundary)", async () => {
    const deps = createSystemDeps();
    const app = createApp(deps);

    // Interior whitespace / control chars would canonicalize into a
    // different (possibly protected) key on write — reject at the boundary.
    for (const key of [
      "CLAUDE_CODE_ROUTINE_URL\nX",
      "ALPHACLAW_SETUP_URL\0ignored",
      "ALPHACLAW_ALLOW_LEGACY_LOGIN\0ignored",
      "FOO BAR",
      "has-dash",
      "with.dot",
    ]) {
      const res = await request(app).put("/api/env").send({ vars: [{ key, value: "v" }] });
      expect(res.status).toBe(400);
      expect(res.body.ok).toBe(false);
      expect(res.body.error).toContain("Invalid environment variable name");
    }
    // Non-string keys coerce on write (String(["X"])==="X"); reject them so a
    // protected key can't be smuggled past the tier gate as an array.
    for (const key of [["CLAUDE_CODE_ROUTINE_URL"], 42, { toString: () => "X" }]) {
      const res = await request(app).put("/api/env").send({ vars: [{ key, value: "v" }] });
      expect(res.status).toBe(400);
      expect(res.body.error).toContain("Invalid environment variable name");
    }
    // Leading-digit keys are legitimate (the UI produces e.g. 2CAPTCHA_API_KEY)
    // and trailing whitespace is benign — both accepted (not a 400).
    for (const key of ["2CAPTCHA_API_KEY", "FEATURE_FLAG "]) {
      const res = await request(app).put("/api/env").send({ vars: [{ key, value: "1" }] });
      expect(res.status).not.toBe(400);
    }
  });

  it("never writes gog keyring password edits on PUT /api/env", async () => {
    const deps = createSystemDeps();
    const app = createApp(deps);

    const res = await request(app).put("/api/env").send({
      vars: [{ key: "GOG_KEYRING_PASSWORD", value: "changed" }],
    });

    expect(res.status).toBe(200);
    expect(res.body.changed).toBe(false);
    expect(res.body.skipped).toEqual([
      { key: "GOG_KEYRING_PASSWORD", warning: "GOG_KEYRING_PASSWORD is reserved and was not saved." },
    ]);
    expect(deps.writeEnvFile).not.toHaveBeenCalled();
    expect(deps.syncChannelConfig).not.toHaveBeenCalled();
  });

  it("does not restart gateway when env is unchanged", async () => {
    const deps = createSystemDeps();
    deps.reloadEnv.mockReturnValue(false);
    const app = createApp(deps);

    const res = await request(app).put("/api/env").send({
      vars: [{ key: "OPENAI_API_KEY", value: "same" }],
    });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, changed: false, restartRequired: false });
    expect(deps.restartGateway).not.toHaveBeenCalled();
  });

  it("preserves hidden known vars on PUT /api/env", async () => {
    const deps = createSystemDeps();
    deps.readEnvFile.mockReturnValue([
      { key: "ANTHROPIC_TOKEN", value: "hidden-token" },
    ]);
    const app = createApp(deps);

    const res = await request(app).put("/api/env").send({
      vars: [{ key: "OPENAI_API_KEY", value: "same" }],
    });

    expect(res.status).toBe(200);
    expect(deps.writeEnvFile).toHaveBeenCalledWith([
      { key: "OPENAI_API_KEY", value: "same" },
      { key: "ANTHROPIC_TOKEN", value: "hidden-token" },
    ]);
  });

  it("hides and preserves managed slack channel tokens on /api/env", async () => {
    const deps = createSystemDeps();
    deps.readEnvFile.mockReturnValue([
      { key: "SLACK_BOT_TOKEN", value: "xoxb-hidden" },
      { key: "SLACK_APP_TOKEN", value: "xapp-hidden" },
    ]);
    const app = createApp(deps);

    const getRes = await request(app).get("/api/env");
    expect(getRes.status).toBe(200);
    expect(getRes.body.vars.some((entry) => entry.key === "SLACK_BOT_TOKEN")).toBe(
      false,
    );
    expect(getRes.body.vars.some((entry) => entry.key === "SLACK_APP_TOKEN")).toBe(
      false,
    );

    const putRes = await request(app).put("/api/env").send({
      vars: [{ key: "OPENAI_API_KEY", value: "same" }],
    });
    expect(putRes.status).toBe(200);
    expect(deps.writeEnvFile).toHaveBeenCalledWith([
      { key: "OPENAI_API_KEY", value: "same" },
      { key: "SLACK_BOT_TOKEN", value: "xoxb-hidden" },
      { key: "SLACK_APP_TOKEN", value: "xapp-hidden" },
    ]);
  });

  it("hides and preserves WHATSAPP_OWNER_NUMBER on /api/env", async () => {
    const deps = createSystemDeps();
    deps.readEnvFile.mockReturnValue([
      { key: "WHATSAPP_OWNER_NUMBER", value: "+15551234567" },
    ]);
    const app = createApp(deps);

    const getRes = await request(app).get("/api/env");
    expect(getRes.status).toBe(200);
    expect(
      getRes.body.vars.some((entry) => entry.key === "WHATSAPP_OWNER_NUMBER"),
    ).toBe(false);

    const putRes = await request(app).put("/api/env").send({
      vars: [{ key: "OPENAI_API_KEY", value: "same" }],
    });
    expect(putRes.status).toBe(200);
    expect(deps.writeEnvFile).toHaveBeenCalledWith([
      { key: "OPENAI_API_KEY", value: "same" },
      { key: "WHATSAPP_OWNER_NUMBER", value: "+15551234567" },
    ]);
  });

  it("syncs API-key auth profiles from known env vars on save", async () => {
    const deps = createSystemDeps();
    const app = createApp(deps);

    const res = await request(app).put("/api/env").send({
      vars: [{ key: "OPENAI_API_KEY", value: "sk-test-123" }],
    });

    expect(res.status).toBe(200);
    expect(deps.authProfiles.getEnvVarForApiKeyProvider).toHaveBeenCalledWith("openai");
    expect(deps.authProfiles.upsertApiKeyProfileForEnvVar).toHaveBeenCalledWith(
      "openai",
      "sk-test-123",
    );
  });

  it("removes mirrored auth profile when synced env var is cleared", async () => {
    const deps = createSystemDeps();
    const app = createApp(deps);

    const res = await request(app).put("/api/env").send({
      vars: [{ key: "OPENAI_API_KEY", value: "" }],
    });

    expect(res.status).toBe(200);
    expect(deps.authProfiles.removeApiKeyProfileForEnvVar).toHaveBeenCalledWith(
      "openai",
    );
    expect(deps.authProfiles.upsertApiKeyProfileForEnvVar).not.toHaveBeenCalled();
  });

  // The env routes read the restart-required store itself (its
  // env_vars_changed reason), so every test below drives a real one.
  const withRealRestartStore = (deps) => {
    const stateDir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), "routes-system-restart-"));
    deps.restartRequiredState = createRestartRequiredState({
      isGatewayRunning: async () => true,
      flagStore: { read: () => null, write: () => {}, clear: () => {} },
      stateDir,
    });
    return deps.restartRequiredState;
  };

  it("keeps restartRequired true until gateway restart", async () => {
    const deps = createSystemDeps();
    withRealRestartStore(deps);
    const app = createApp(deps);

    const firstSave = await request(app).put("/api/env").send({
      vars: [{ key: "OPENAI_API_KEY", value: "abc" }],
    });
    expect(firstSave.status).toBe(200);
    expect(firstSave.body.restartRequired).toBe(true);

    deps.reloadEnv.mockReturnValue(false);
    const secondSave = await request(app).put("/api/env").send({
      vars: [{ key: "OPENAI_API_KEY", value: "abc" }],
    });
    expect(secondSave.status).toBe(200);
    expect(secondSave.body).toEqual({
      ok: true,
      changed: false,
      restartRequired: true,
    });

    const envBeforeRestart = await request(app).get("/api/env");
    expect(envBeforeRestart.status).toBe(200);
    expect(envBeforeRestart.body.restartRequired).toBe(true);

    const restart = await request(app).post("/api/gateway/restart").send({ when: "now" });
    expect(restart.status).toBe(200);
    expect(restart.body).toEqual(
      expect.objectContaining({ ok: true, restartRequired: false }),
    );
    expect(deps.restartGateway).toHaveBeenCalledTimes(1);

    const envAfterRestart = await request(app).get("/api/env");
    expect(envAfterRestart.status).toBe(200);
    expect(envAfterRestart.body.restartRequired).toBe(false);
    expect((await request(app).get("/api/restart-status")).body.restartRequired).toBe(false);
  });

  describe("env save restart need follows the gateway's launch env", () => {
    const { gatewayLaunchEnv } = require("../../lib/server/gateway");
    const kTouchedKeys = ["ALPHACLAW_GIT_SYNC", "MY_APP_SETTING", "OPENAI_API_KEY", "ALPHACLAW_GATEWAY_MAX_OLD_SPACE_SIZE"];
    let savedEnv;
    beforeEach(() => {
      savedEnv = Object.fromEntries(kTouchedKeys.map((key) => [key, process.env[key]]));
      for (const key of kTouchedKeys) delete process.env[key];
    });
    afterEach(() => {
      for (const key of kTouchedKeys) {
        if (savedEnv[key] === undefined) delete process.env[key];
        else process.env[key] = savedEnv[key];
      }
    });

    // reloadEnv applies the saved vars to process.env, which the real
    // gatewayLaunchEnv reads through the gateway env filter.
    const saveWithRealGatewayEnv = async (vars) => {
      const deps = createSystemDeps();
      const store = withRealRestartStore(deps);
      deps.gatewayLaunchEnv = gatewayLaunchEnv;
      deps.reloadEnv = vi.fn(() => {
        for (const { key, value } of vars) process.env[key] = value;
        return true;
      });
      const res = await request(createApp(deps)).put("/api/env").send({ vars });
      return { res, store };
    };

    it.each([
      ["ALPHACLAW_GIT_SYNC", "off"],
      ["MY_APP_SETTING", "on"],
    ])("%s reaches only AlphaClaw: no restart reason, and the response says so", async (key, value) => {
      const { res, store } = await saveWithRealGatewayEnv([{ key, value }]);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        ok: true,
        changed: true,
        gatewayEnvChanged: false,
        restartRequired: false,
        note: expect.stringMatching(
          new RegExp(`^Saved\\. AlphaClaw and scripts that read \\.env see the change now\\. The gateway( sees ${key} only after its next start|'s environment never gets ${key})`),
        ),
      });
      expect(store.hasReason("env_vars_changed")).toBe(false);
    });

    it.each([
      ["OPENAI_API_KEY", "sk-test-123"],
      // Stripped from the child env, but it sets the daemon's heap cap.
      ["ALPHACLAW_GATEWAY_MAX_OLD_SPACE_SIZE", "2048"],
    ])("%s changes what the gateway is launched with: restart required", async (key, value) => {
      const { res, store } = await saveWithRealGatewayEnv([{ key, value }]);
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ ok: true, changed: true, gatewayEnvChanged: true, restartRequired: true });
      expect(res.body.note).toBeUndefined();
      expect(store.hasReason("env_vars_changed")).toBe(true);
    });

    it("counts every change as a gateway change when the launch env cannot be read", async () => {
      const deps = createSystemDeps();
      const store = withRealRestartStore(deps);
      deps.gatewayLaunchEnv = vi.fn(() => {
        throw new Error("boom");
      });
      const res = await request(createApp(deps)).put("/api/env").send({ vars: [{ key: "MY_APP_SETTING", value: "on" }] });
      expect(res.body).toMatchObject({ changed: true, gatewayEnvChanged: true, restartRequired: true });
      expect(store.hasReason("env_vars_changed")).toBe(true);
    });
  });

  it("a ready launch started after the env save clears it on /api/env and /api/restart-status alike (crash relaunch)", async () => {
    const deps = createSystemDeps();
    const store = withRealRestartStore(deps);
    const app = createApp(deps);

    const save = await request(app).put("/api/env").send({ vars: [{ key: "OPENAI_API_KEY", value: "abc" }] });
    expect(save.body.restartRequired).toBe(true);
    // A launch spawned BEFORE the save did not apply it.
    expect(store.markAppliedByLaunch({ by: "gateway_launch", launchedAt: Date.now() - 60_000 })).toBeNull();
    expect((await request(app).get("/api/env")).body.restartRequired).toBe(true);
    expect((await request(app).get("/api/restart-status")).body.restartRequired).toBe(true);

    // The watchdog relaunches the crashed gateway after the save; it reaches ready.
    await new Promise((resolve) => setTimeout(resolve, 2));
    expect(store.markAppliedByLaunch({ by: "gateway_launch", launchedAt: Date.now() }).codes).toEqual(["env_vars_changed"]);
    expect((await request(app).get("/api/env")).body.restartRequired).toBe(false);
    const status = await request(app).get("/api/restart-status");
    expect(status.body.restartRequired).toBe(false);
    expect(status.body.reasons).toEqual([]);
    expect(deps.restartGateway).not.toHaveBeenCalled();
  });

  it("dismissing the banner clears the env save's restart need too", async () => {
    const deps = createSystemDeps();
    withRealRestartStore(deps);
    const app = createApp(deps);

    await request(app).put("/api/env").send({ vars: [{ key: "OPENAI_API_KEY", value: "abc" }] });
    expect((await request(app).get("/api/env")).body.restartRequired).toBe(true);
    const dismiss = await request(app).post("/api/restart-status/dismiss");
    expect(dismiss.body.restartRequired).toBe(false);
    expect((await request(app).get("/api/env")).body.restartRequired).toBe(false);
  });

  it("returns 400 when vars payload is missing", async () => {
    const deps = createSystemDeps();
    const app = createApp(deps);

    const res = await request(app).put("/api/env").send({});

    expect(res.status).toBe(400);
    expect(res.body).toEqual({ ok: false, error: "Missing vars array" });
  });

  it("carries a machine capacity block on GET /api/status (kill-switch-honest)", async () => {
    const deps = createSystemDeps();
    deps.fs.existsSync.mockReturnValue(true);
    deps.isGatewayRunning.mockResolvedValue(true);
    const app = createApp(deps);

    const res = await request(app).get("/api/status");

    expect(res.status).toBe(200);
    // Shape, not values: the profile reads the real machine in tests, but the
    // block must always exist with these fields, and autotune.enabled must
    // reflect the env kill-switch (globally set in tests/setup-agent.js).
    const machine = res.body.machine;
    expect(machine).toBeTruthy();
    expect(machine).toHaveProperty("tier");
    expect(machine).toHaveProperty("memoryGb");
    expect(machine).toHaveProperty("cores");
    expect(machine).toHaveProperty("environment");
    expect(machine.gpu).toHaveProperty("present");
    expect(machine.autotune).toEqual({
      enabled: false,
      agentConcurrencyCap: null,
    });
  });

  it("reports running gateway status on GET /api/status", async () => {
    const deps = createSystemDeps();
    deps.fs.existsSync.mockReturnValue(true);
    deps.isGatewayRunning.mockResolvedValue(true);
    const app = createApp(deps);

    const res = await request(app).get("/api/status");

    expect(res.status).toBe(200);
    expect(res.body).toEqual(
      expect.objectContaining({
        gateway: "running",
        configExists: true,
        openclawVersion: "1.2.3",
        alphaclaw: {
          features: {
            openaiCompatApi: {
              enabled: false,
            },
            agentAdmin: {
              enabled: false,
            },
          },
          updates: {
            openclaw: {
              medic: { enabled: true },
            },
          },
          team: {
            enabled: false,
            disableLegacyLogin: false,
          },
          doctor: {
            autoRun: { enabled: false },
            scan: { maxFiles: null, maxFileMb: null },
          },
          watchdog: {
            overseer: { enabled: false },
            memory: {
              enabled: true,
              autoRestart: false,
              budgetMb: null,
              maxRestartsPerDay: 2,
            },
          },
          autotune: {
            enabled: true,
            overrides: {},
          },
        },
        syncCron: expect.objectContaining({
          enabled: true,
          schedule: kDefaultSyncSchedule(),
        }),
      }),
    );
  });

  it("reports the installed OpenClaw against the pin as openclawPin on GET /api/status", async () => {
    const deps = createSystemDeps();
    deps.fs.existsSync.mockReturnValue(true);
    deps.getOpenclawInfo = vi.fn(() => ({ installedVersion: "2026.10.2", pinnedVersion: "2026.10.4", installedDiverged: true }));
    const res = await request(createApp(deps)).get("/api/status");
    expect(res.status).toBe(200);
    expect(res.body.openclawPin).toEqual({ state: "diverged", installed: "2026.10.2", pinned: "2026.10.4" });

    const unwired = await request(createApp(createSystemDeps())).get("/api/status");
    expect(unwired.body.openclawPin).toEqual({ state: "unknown", installed: null, pinned: null });
  });

  it("returns tokenized dashboard URL when OpenClaw CLI prints a token", async () => {
    const previousEnvToken = process.env.OPENCLAW_GATEWAY_TOKEN;
    delete process.env.OPENCLAW_GATEWAY_TOKEN;
    try {
      const deps = createSystemDeps();
      deps.clawCmd.mockResolvedValueOnce({
        ok: true,
        stdout: "Dashboard URL: http://127.0.0.1:18789/#token=abc123",
      });
      const app = createApp(deps);

      const res = await request(app).get("/api/gateway/dashboard");

      expect(res.status).toBe(200);
      expect(res.body).toEqual({ ok: true, url: "/openclaw/#token=abc123" });
    } finally {
      if (previousEnvToken === undefined) delete process.env.OPENCLAW_GATEWAY_TOKEN;
      else process.env.OPENCLAW_GATEWAY_TOKEN = previousEnvToken;
    }
    // The first dashboard test in a worker pays the openclaw plugin-sdk
    // dynamic-import cost, which can exceed the default 5s timeout.
  }, 30000);

  it("falls back to plain configured gateway token for dashboard URL", async () => {
    const deps = createSystemDeps();
    deps.clawCmd.mockResolvedValueOnce({
      ok: true,
      stdout: "Dashboard URL: http://127.0.0.1:18789/",
    });
    deps.fs.readFileSync.mockImplementation((filePath) => {
      if (String(filePath).endsWith("openclaw.json")) {
        return JSON.stringify({ gateway: { auth: { token: "cfg-token+value" } } });
      }
      throw new Error("unexpected file");
    });
    const app = createApp(deps);

    const res = await request(app).get("/api/gateway/dashboard");

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      ok: true,
      url: "/openclaw/#token=cfg-token%2Bvalue",
      source: "config",
    });
    expect(deps.clawCmd).not.toHaveBeenCalled();
  });

  it("falls back to OPENCLAW_GATEWAY_TOKEN from env file for dashboard URL", async () => {
    const previousEnvToken = process.env.OPENCLAW_GATEWAY_TOKEN;
    process.env.OPENCLAW_GATEWAY_TOKEN = "";
    try {
      const deps = createSystemDeps();
      deps.clawCmd.mockResolvedValueOnce({
        ok: true,
        stdout: "Dashboard URL: http://127.0.0.1:18789/",
      });
      deps.readEnvFile.mockReturnValue([
        { key: "OPENCLAW_GATEWAY_TOKEN", value: "env-token" },
      ]);
      const app = createApp(deps);

      const res = await request(app).get("/api/gateway/dashboard");

      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        ok: true,
        url: "/openclaw/#token=env-token",
        source: "config",
      });
    } finally {
      if (previousEnvToken === undefined) delete process.env.OPENCLAW_GATEWAY_TOKEN;
      else process.env.OPENCLAW_GATEWAY_TOKEN = previousEnvToken;
    }
  });

  it("resolves configured OPENCLAW_GATEWAY_TOKEN env refs for dashboard URL", async () => {
    const previousEnvToken = process.env.OPENCLAW_GATEWAY_TOKEN;
    process.env.OPENCLAW_GATEWAY_TOKEN = "real-env-token+value";
    try {
      const deps = createSystemDeps();
      deps.clawCmd.mockResolvedValueOnce({
        ok: true,
        stdout: "Dashboard URL: http://127.0.0.1:18789/",
      });
      deps.fs.readFileSync.mockImplementation((filePath) => {
        if (String(filePath).endsWith("openclaw.json")) {
          return JSON.stringify({
            gateway: { auth: { token: "${OPENCLAW_GATEWAY_TOKEN}" } },
          });
        }
        throw new Error("unexpected file");
      });
      const app = createApp(deps);

      const res = await request(app).get("/api/gateway/dashboard");

      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        ok: true,
        url: "/openclaw/#token=real-env-token%2Bvalue",
        source: "config",
      });
    } finally {
      if (previousEnvToken === undefined) delete process.env.OPENCLAW_GATEWAY_TOKEN;
      else process.env.OPENCLAW_GATEWAY_TOKEN = previousEnvToken;
    }
  });

  it("resolves configured OPENCLAW_GATEWAY_TOKEN env refs from env file for dashboard URL", async () => {
    const previousEnvToken = process.env.OPENCLAW_GATEWAY_TOKEN;
    delete process.env.OPENCLAW_GATEWAY_TOKEN;
    try {
      const deps = createSystemDeps();
      deps.clawCmd.mockResolvedValueOnce({
        ok: true,
        stdout: "Dashboard URL: http://127.0.0.1:18789/",
      });
      deps.fs.readFileSync.mockImplementation((filePath) => {
        if (String(filePath).endsWith("openclaw.json")) {
          return JSON.stringify({
            gateway: { auth: { token: "${OPENCLAW_GATEWAY_TOKEN}" } },
          });
        }
        throw new Error("unexpected file");
      });
      deps.readEnvFile.mockReturnValue([
        { key: "OPENCLAW_GATEWAY_TOKEN", value: "env-file-token" },
      ]);
      const app = createApp(deps);

      const res = await request(app).get("/api/gateway/dashboard");

      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        ok: true,
        url: "/openclaw/#token=env-file-token",
        source: "config",
      });
    } finally {
      if (previousEnvToken === undefined) delete process.env.OPENCLAW_GATEWAY_TOKEN;
      else process.env.OPENCLAW_GATEWAY_TOKEN = previousEnvToken;
    }
  });

  it("resolves configured object SecretRefs for dashboard URL", async () => {
    const previousEnvToken = process.env.OPENCLAW_GATEWAY_TOKEN;
    process.env.OPENCLAW_GATEWAY_TOKEN = "object-ref-token+value";
    try {
      const deps = createSystemDeps();
      deps.fs.readFileSync.mockImplementation((filePath) => {
        if (String(filePath).endsWith("openclaw.json")) {
          return JSON.stringify({
            gateway: {
              auth: {
                token: {
                  source: "env",
                  provider: "default",
                  id: "OPENCLAW_GATEWAY_TOKEN",
                },
              },
            },
          });
        }
        throw new Error("unexpected file");
      });
      const app = createApp(deps);

      const res = await request(app).get("/api/gateway/dashboard");

      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        ok: true,
        url: "/openclaw/#token=object-ref-token%2Bvalue",
        source: "config",
      });
      expect(deps.clawCmd).not.toHaveBeenCalled();
    } finally {
      if (previousEnvToken === undefined) delete process.env.OPENCLAW_GATEWAY_TOKEN;
      else process.env.OPENCLAW_GATEWAY_TOKEN = previousEnvToken;
    }
  });

  it("marks dashboard URL as needing auth when no token can be resolved", async () => {
    const previousEnvToken = process.env.OPENCLAW_GATEWAY_TOKEN;
    delete process.env.OPENCLAW_GATEWAY_TOKEN;
    try {
      const deps = createSystemDeps();
      deps.clawCmd.mockResolvedValueOnce({
        ok: true,
        stdout: "Dashboard URL: http://127.0.0.1:18789/",
      });
      const app = createApp(deps);

      const res = await request(app).get("/api/gateway/dashboard");

      expect(res.status).toBe(200);
      expect(res.body).toEqual({ ok: true, url: "/openclaw", needsAuth: true });
    } finally {
      if (previousEnvToken === undefined) delete process.env.OPENCLAW_GATEWAY_TOKEN;
      else process.env.OPENCLAW_GATEWAY_TOKEN = previousEnvToken;
    }
  });

  it("never emits a token fragment in trusted-proxy mode, even with a configured token", async () => {
    const previousEnvToken = process.env.OPENCLAW_GATEWAY_TOKEN;
    process.env.OPENCLAW_GATEWAY_TOKEN = "env-token-should-not-leak";
    try {
      const deps = createSystemDeps();
      deps.clawCmd.mockResolvedValueOnce({
        ok: true,
        stdout: "Dashboard URL: http://127.0.0.1:18789/",
      });
      // Team mode: the gateway rejects shared tokens under trusted-proxy
      // auth, so a stale gateway.auth.token must not be resurrected into a
      // #token= URL — it would carry a dead credential.
      deps.fs.readFileSync.mockImplementation((filePath) => {
        if (String(filePath).endsWith("openclaw.json")) {
          return JSON.stringify({
            gateway: {
              auth: { mode: "trusted-proxy", token: "stale-config-token" },
            },
          });
        }
        throw new Error("unexpected file");
      });
      const app = createApp(deps);

      const res = await request(app).get("/api/gateway/dashboard");

      expect(res.status).toBe(200);
      expect(res.body).toEqual({ ok: true, url: "/openclaw", needsAuth: true });
      expect(res.body.url).not.toContain("token=");
    } finally {
      if (previousEnvToken === undefined) delete process.env.OPENCLAW_GATEWAY_TOKEN;
      else process.env.OPENCLAW_GATEWAY_TOKEN = previousEnvToken;
    }
  });

  it("returns sync cron status on GET /api/sync-cron", async () => {
    const deps = createSystemDeps();
    deps.fs.readFileSync.mockReturnValueOnce(
      JSON.stringify({ enabled: false, schedule: "*/30 * * * *" }),
    );
    const app = createApp(deps);

    const res = await request(app).get("/api/sync-cron");

    expect(res.status).toBe(200);
    expect(res.body).toEqual(
      expect.objectContaining({
        ok: true,
        enabled: false,
        schedule: "*/30 * * * *",
      }),
    );
  });

  it("offers offset presets, labels a legacy :00 schedule, and summarizes the last run without detail", async () => {
    const deps = createSystemDeps();
    deps.fs.existsSync.mockImplementation(() => true);
    deps.fs.readFileSync.mockImplementation((targetPath) => {
      if (String(targetPath).endsWith("system-sync.json")) {
        return JSON.stringify({ enabled: true, schedule: "0 * * * *" });
      }
      if (String(targetPath).endsWith("git-sync-status.json")) {
        return JSON.stringify({
          at: "2026-10-12T10:07:00.000Z",
          outcome: "refused",
          code: "in_progress_operation",
          detail: "pid 812 (git rebase) is still running in /data/.openclaw",
          staleState: { marker: "rebase-merge", owners: [{ pid: 812, cmd: "git rebase" }] },
          firstFailureAt: "2026-10-12T09:07:00.000Z",
          consecutiveFailures: 2,
        });
      }
      throw new Error("no file");
    });
    const app = createApp(deps);

    const res = await request(app).get("/api/sync-cron");

    expect(res.status).toBe(200);
    expect(res.body.scheduleLabel).toBe("Hourly · :00");
    expect(res.body.presets.map((preset) => preset.id)).toEqual(["every30", "hourly", "daily"]);
    expect(res.body.presets.every((preset) => !preset.schedule.startsWith("0 "))).toBe(true);
    expect(res.body.presets.find((preset) => preset.id === "hourly").schedule).toBe(kDefaultSyncSchedule());
    expect(res.body.lastRun).toEqual({
      at: "2026-10-12T10:07:00.000Z",
      outcome: "refused",
      code: "in_progress_operation",
      headline: "Git sync blocked by an unfinished rebase or merge",
      trigger: "",
      shortHash: "",
      lastSuccessAt: null,
      firstFailureAt: "2026-10-12T09:07:00.000Z",
      consecutiveFailures: 2,
      reason: "",
      liveTreeBehindCount: 0,
      liveTreeBehindSince: null,
      heldBackCount: 0,
      nestedRepoCount: 0,
    });
    expect(JSON.stringify(res.body)).not.toContain("812");
  });

  it("gives a failing sync's last run the git error as one sentence, without the raw git output", async () => {
    const deps = createSystemDeps();
    deps.fs.existsSync.mockImplementation(() => true);
    deps.fs.readFileSync.mockImplementation((targetPath) => {
      if (String(targetPath).endsWith("system-sync.json")) return JSON.stringify({ enabled: true });
      if (String(targetPath).endsWith("git-sync-status.json")) {
        return JSON.stringify({
          at: "2026-10-24T10:07:00.000Z",
          outcome: "failed",
          code: "failed",
          detail: "error: pathspec 'workspace/a.md' did not match any file(s) known to git\nhint: raw git output",
          firstFailureAt: "2026-10-12T09:07:00.000Z",
          consecutiveFailures: 570,
        });
      }
      throw new Error("no file");
    });
    const res = await request(createApp(deps)).get("/api/sync-cron");
    expect(res.body.lastRun).toMatchObject({
      outcome: "failed",
      consecutiveFailures: 570,
      reason: 'Git could not match "workspace/a.md", a path the sync asked it to commit.',
    });
    expect(JSON.stringify(res.body)).not.toContain("hint: raw git output");
  });

  it("updates sync cron config on PUT /api/sync-cron", async () => {
    const deps = createSystemDeps();
    deps.fs.readFileSync.mockReturnValueOnce(
      JSON.stringify({ enabled: true, schedule: "0 * * * *" }),
    );
    const app = createApp(deps);

    const res = await request(app).put("/api/sync-cron").send({
      enabled: true,
      schedule: "*/15 * * * *",
    });

    expect(res.status).toBe(200);
    expect(deps.fs.mkdirSync).toHaveBeenCalledWith("/tmp/openclaw/cron", {
      recursive: true,
    });
    expect(deps.fs.writeFileSync).toHaveBeenCalledWith(
      "/tmp/openclaw/cron/system-sync.json",
      expect.stringContaining('"schedule": "*/15 * * * *"'),
    );
    expect(deps.fs.writeFileSync).toHaveBeenCalledWith(
      "/etc/cron.d/openclaw-hourly-sync",
      expect.stringContaining('*/15 * * * * root bash "/tmp/openclaw/.alphaclaw/hourly-git-sync.sh"'),
      expect.objectContaining({ mode: 0o644 }),
    );
    // Issue #25: runtime rewrites must carry the same env lines the
    // onboarding writer emits — the previous drift stripped them on every
    // PUT, leaving cron to resolve a phantom ~/.alphaclaw install and a
    // divergent ~/.openclaw state db.
    expect(deps.fs.writeFileSync).toHaveBeenCalledWith(
      "/etc/cron.d/openclaw-hourly-sync",
      expect.stringContaining("OPENCLAW_STATE_DIR=/tmp/openclaw"),
      expect.objectContaining({ mode: 0o644 }),
    );
    expect(deps.fs.writeFileSync).toHaveBeenCalledWith(
      "/etc/cron.d/openclaw-hourly-sync",
      expect.stringContaining("ALPHACLAW_ROOT_DIR="),
      expect.objectContaining({ mode: 0o644 }),
    );
    expect(res.body.ok).toBe(true);
  });

  it("rejects named cron tokens on PUT /api/sync-cron", async () => {
    const deps = createSystemDeps();
    deps.fs.readFileSync.mockReturnValueOnce(
      JSON.stringify({ enabled: true, schedule: "0 * * * *" }),
    );
    const app = createApp(deps);

    const res = await request(app).put("/api/sync-cron").send({
      enabled: true,
      schedule: "0 * * * MON",
    });

    expect(res.status).toBe(400);
    expect(res.body).toEqual({
      ok: false,
      error: expect.stringContaining("names and @aliases are not"),
    });
    expect(deps.fs.writeFileSync).not.toHaveBeenCalledWith(
      "/tmp/openclaw/cron/system-sync.json",
      expect.anything(),
    );
  });

  it("updates sync cron config without touching system cron when disabled by runtime env", async () => {
    const previousValue = process.env.ALPHACLAW_SKIP_SYSTEM_CRON_INSTALL;
    process.env.ALPHACLAW_SKIP_SYSTEM_CRON_INSTALL = "true";
    try {
      const deps = createSystemDeps();
      deps.fs.readFileSync.mockReturnValueOnce(
        JSON.stringify({ enabled: true, schedule: "0 * * * *" }),
      );
      const app = createApp(deps);

      const res = await request(app).put("/api/sync-cron").send({
        enabled: true,
        schedule: "*/15 * * * *",
      });

      expect(res.status).toBe(200);
      expect(deps.fs.writeFileSync).toHaveBeenCalledWith(
        "/tmp/openclaw/cron/system-sync.json",
        expect.stringContaining('"schedule": "*/15 * * * *"'),
      );
      expect(deps.fs.writeFileSync).not.toHaveBeenCalledWith(
        "/etc/cron.d/openclaw-hourly-sync",
        expect.anything(),
        expect.anything(),
      );
      expect(deps.fs.rmSync).not.toHaveBeenCalledWith(
        "/etc/cron.d/openclaw-hourly-sync",
        expect.anything(),
      );
    } finally {
      if (previousValue === undefined) {
        delete process.env.ALPHACLAW_SKIP_SYSTEM_CRON_INSTALL;
      } else {
        process.env.ALPHACLAW_SKIP_SYSTEM_CRON_INSTALL = previousValue;
      }
    }
  });

  it("returns AlphaClaw config on GET /api/alphaclaw/config", async () => {
    const deps = createSystemDeps();
    deps.fs.readFileSync.mockImplementation((targetPath) => {
      if (targetPath === "/tmp/openclaw/alphaclaw.json") {
        return JSON.stringify({
          features: { openaiCompatApi: { enabled: true } },
        });
      }
      throw new Error("no config");
    });
    const app = createApp(deps);

    const res = await request(app).get("/api/alphaclaw/config");

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      ok: true,
      config: {
        features: {
          openaiCompatApi: {
            enabled: true,
          },
          agentAdmin: {
            enabled: false,
          },
        },
        updates: {
          openclaw: {
            medic: { enabled: true },
          },
        },
        team: {
          enabled: false,
          disableLegacyLogin: false,
        },
        doctor: {
          autoRun: { enabled: false },
          scan: { maxFiles: null, maxFileMb: null },
        },
        watchdog: {
          overseer: { enabled: false },
          memory: {
            enabled: true,
            autoRestart: false,
            budgetMb: null,
            maxRestartsPerDay: 2,
          },
        },
        autotune: {
          enabled: true,
          overrides: {},
        },
      },
    });
  });

  it("persists the OpenAI-compatible API feature toggle", async () => {
    const deps = createSystemDeps();
    const app = createApp(deps);

    const res = await request(app)
      .put("/api/alphaclaw/config/features/openai-compat-api")
      .send({ enabled: true });

    expect(res.status).toBe(200);
    expect(res.body).toEqual(
      expect.objectContaining({
        ok: true,
        changed: true,
        gatewayConfigChanged: false,
        config: {
          features: {
            openaiCompatApi: {
              enabled: true,
            },
            agentAdmin: {
              enabled: false,
            },
          },
          updates: {
            openclaw: {
              medic: { enabled: true },
            },
          },
          team: {
            enabled: false,
            disableLegacyLogin: false,
          },
          doctor: {
            autoRun: { enabled: false },
            scan: { maxFiles: null, maxFileMb: null },
          },
          watchdog: {
            overseer: { enabled: false },
            memory: {
              enabled: true,
              autoRestart: false,
              budgetMb: null,
              maxRestartsPerDay: 2,
            },
          },
          autotune: {
            enabled: true,
            overrides: {},
          },
        },
      }),
    );
    expect(deps.fs.mkdirSync).toHaveBeenCalledWith("/tmp/openclaw", {
      recursive: true,
    });
    expect(deps.fs.writeFileSync).toHaveBeenCalledWith(
      "/tmp/openclaw/alphaclaw.json",
      expect.stringContaining('"enabled": true'),
      { mode: 0o600 },
    );
    expect(deps.ensureGatewayProxyConfig).toHaveBeenCalledWith(
      "https://setup.example.com",
    );
  });

  it("marks restart required when enabling API changes OpenClaw gateway config", async () => {
    const deps = createSystemDeps();
    deps.ensureGatewayProxyConfig.mockReturnValue(true);
    deps.restartRequiredState.getSnapshot.mockResolvedValueOnce({
      restartRequired: true,
      restartInProgress: false,
      gatewayRunning: true,
    });
    const app = createApp(deps);

    const res = await request(app)
      .put("/api/alphaclaw/config/features/openai-compat-api")
      .send({ enabled: true });

    expect(res.status).toBe(200);
    expect(res.body.restartRequired).toBe(true);
    expect(res.body.gatewayConfigChanged).toBe(true);
    expect(deps.restartRequiredState.markRequired).toHaveBeenCalledWith(
      "openai_compat_api_enabled",
    );
  });

  it("updates sync cron config for the managed scheduler on macOS", async () => {
    const deps = createSystemDeps();
    deps.platform = "darwin";
    deps.fs.readFileSync
      .mockReturnValueOnce(JSON.stringify({ enabled: true, schedule: "0 * * * *" }))
      .mockReturnValueOnce(JSON.stringify({ enabled: true, schedule: "*/20 * * * *" }));
    const app = createApp(deps);

    const res = await request(app).put("/api/sync-cron").send({
      enabled: true,
      schedule: "*/20 * * * *",
    });

    expect(res.status).toBe(200);
    expect(deps.fs.writeFileSync).toHaveBeenCalledWith(
      "/tmp/openclaw/cron/system-sync.json",
      expect.stringContaining('"schedule": "*/20 * * * *"'),
    );
    expect(res.body.syncCron).toEqual(
      expect.objectContaining({
        enabled: true,
        schedule: "*/20 * * * *",
        installed: false,
        platform: "darwin",
        installMethod: "managed_scheduler",
      }),
    );
  });

  it("reconciles gateway config and marks restart required when disabling OpenAI-compatible API", async () => {
    const deps = createSystemDeps();
    deps.ensureGatewayProxyConfig.mockReturnValue(true);
    deps.restartRequiredState.getSnapshot.mockResolvedValueOnce({
      restartRequired: true,
      restartInProgress: false,
      gatewayRunning: true,
    });
    const app = createApp(deps);

    const res = await request(app)
      .put("/api/alphaclaw/config/features/openai-compat-api")
      .send({ enabled: false });

    expect(res.status).toBe(200);
    expect(res.body.gatewayConfigChanged).toBe(true);
    expect(res.body.restartRequired).toBe(true);
    expect(deps.ensureGatewayProxyConfig).toHaveBeenCalledWith(
      "https://setup.example.com",
      { disableOpenAiCompat: true },
    );
    expect(deps.restartRequiredState.markRequired).toHaveBeenCalledWith(
      "openai_compat_api_disabled",
    );
  });

  it("rejects non-boolean OpenAI-compatible API feature updates", async () => {
    const deps = createSystemDeps();
    const app = createApp(deps);

    const res = await request(app)
      .put("/api/alphaclaw/config/features/openai-compat-api")
      .send({ enabled: "yes" });

    expect(res.status).toBe(400);
    expect(res.body).toEqual({
      ok: false,
      error: "enabled must be a boolean",
    });
    expect(deps.fs.writeFileSync).not.toHaveBeenCalledWith(
      "/tmp/openclaw/alphaclaw.json",
      expect.any(String),
    );
  });

  it("returns alphaclaw version status on GET /api/alphaclaw/version", async () => {
    const deps = createSystemDeps();
    const app = createApp(deps);

    const res = await request(app).get("/api/alphaclaw/version");

    expect(res.status).toBe(200);
    expect(res.body).toEqual(
      expect.objectContaining({
        ok: true,
        currentVersion: "0.1.5",
        currentOpenclawVersion: "1.2.3",
        latestVersion: "0.2.0",
        latestOpenclawVersion: "1.3.0",
        hasUpdate: true,
        updateStrategy: expect.objectContaining({
          action: "self-update",
          provider: "self-hosted",
        }),
      }),
    );
    expect(deps.alphaclawVersionService.getVersionStatus).toHaveBeenCalledWith(false);
  });

  it("passes refresh flag to alphaclaw version service", async () => {
    const deps = createSystemDeps();
    const app = createApp(deps);

    await request(app).get("/api/alphaclaw/version?refresh=1");

    expect(deps.alphaclawVersionService.getVersionStatus).toHaveBeenCalledWith(true);
  });

  it.each(["member", "agent", "admin"])("managed resolution permits only human admins: %s", async (actor) => {
    const deps = createSystemDeps();
    deps.alphaclawVersionService.resolveManagedUpdate = vi.fn(() => ({ status: 200, body: { ok: true } }));
    const app = express();
    app.use(express.json());
    app.use((req, res, next) => {
      req.alphaclawIdentity = { role: actor === "member" ? "member" : "admin" };
      if (actor === "agent") req.alphaclawActor = { type: "agent" };
      next();
    });
    registerSystemRoutes({ app, ...deps });
    const result = await request(app).post("/api/alphaclaw/update/attempt-1/resolve")
      .send({ confirmProviderChecked: true, outcome: "deployed" });
    expect(result.status).toBe(actor === "admin" ? 200 : 403);
    expect(deps.alphaclawVersionService.resolveManagedUpdate).toHaveBeenCalledTimes(actor === "admin" ? 1 : 0);
    expect(deps.alphaclawVersionService.updateAlphaclaw).not.toHaveBeenCalled();
    expect(deps.alphaclawVersionService.restartProcess).not.toHaveBeenCalled();
  });

  it("version, update and resolution share the fail-closed managed-record envelope", async () => {
    const deps = createSystemDeps();
    const error = Object.assign(new Error("invalid record"), { code: "MANAGED_UPDATE_ATTEMPT_UNREADABLE",
      filePath: "/private/.alphaclaw/managed-update-attempt.json" });
    deps.alphaclawVersionService.getVersionStatus.mockRejectedValue(error);
    deps.alphaclawVersionService.updateAlphaclaw.mockRejectedValue(error);
    deps.alphaclawVersionService.resolveManagedUpdate = vi.fn(() => { throw error; });
    const app = express();
    app.use(express.json());
    app.use((req, res, next) => { req.alphaclawIdentity = { role: "admin" }; next(); });
    registerSystemRoutes({ app, ...deps });
    for (const [method, url] of [["get", "/api/alphaclaw/version"], ["post", "/api/alphaclaw/update"],
      ["post", "/api/alphaclaw/update/attempt-1/resolve"]]) {
      const result = await request(app)[method](url).send({ confirmProviderChecked: true, outcome: "not_deployed" });
      expect(result.status).toBe(503);
      expect(result.body).toMatchObject({ code: "config_unreadable", file: "managed-update-attempt.json" });
    }
  });

  it("returns update result and schedules restart on POST /api/alphaclaw/update", async () => {
    vi.useFakeTimers();
    const deps = createSystemDeps();
    const app = createApp(deps);

    const res = await request(app).post("/api/alphaclaw/update");

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      ok: true,
      previousVersion: "0.1.5",
      restarting: true,
    });
    expect(deps.alphaclawVersionService.updateAlphaclaw).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(deps.alphaclawVersionService.restartProcess).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
  });

  it("does not schedule a local restart for managed updates", async () => {
    vi.useFakeTimers();
    const deps = createSystemDeps();
    deps.alphaclawVersionService.updateAlphaclaw.mockResolvedValue({
      status: 200,
      body: {
        ok: true,
        previousVersion: "0.1.5",
        latestVersion: "0.2.0",
        latestOpenclawVersion: "1.3.0",
        restarting: true,
        managedUpdate: true,
      },
    });
    const app = createApp(deps);

    const res = await request(app).post("/api/alphaclaw/update");

    expect(res.status).toBe(200);
    await vi.advanceTimersByTimeAsync(1000);
    expect(deps.alphaclawVersionService.restartProcess).not.toHaveBeenCalled();
    vi.useRealTimers();
  });

  it("returns error status when alphaclaw update fails", async () => {
    const deps = createSystemDeps();
    deps.alphaclawVersionService.updateAlphaclaw.mockResolvedValue({
      status: 500,
      body: { ok: false, error: "npm install failed" },
    });
    const app = createApp(deps);

    const res = await request(app).post("/api/alphaclaw/update");

    expect(res.status).toBe(500);
    expect(res.body).toEqual({ ok: false, error: "npm install failed" });
  });

  it("returns 409 when alphaclaw update is already in progress", async () => {
    const deps = createSystemDeps();
    deps.alphaclawVersionService.updateAlphaclaw.mockResolvedValue({
      status: 409,
      body: { ok: false, error: "AlphaClaw update already in progress" },
    });
    const app = createApp(deps);

    const res = await request(app).post("/api/alphaclaw/update");

    expect(res.status).toBe(409);
    expect(res.body).toEqual({
      ok: false,
      error: "AlphaClaw update already in progress",
    });
  });

  it("runs the alphaclaw update and schedules the process restart", async () => {
    vi.useFakeTimers();
    try {
      const deps = createSystemDeps();
      const app = createApp(deps);

      const res = await request(app).post("/api/alphaclaw/update");

      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        ok: true,
        previousVersion: "0.1.5",
        restarting: true,
      });
      expect(deps.alphaclawVersionService.updateAlphaclaw).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1000);
      expect(deps.alphaclawVersionService.restartProcess).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("no longer publishes an openclawChannel summary on GET /api/status", async () => {
    const deps = createSystemDeps();
    const app = createApp(deps);

    const res = await request(app).get("/api/status");

    expect(res.status).toBe(200);
    expect(res.body).not.toHaveProperty("openclawChannel");
    expect(JSON.stringify(res.body.state)).not.toMatch(/gatewayHeld|gatewayHoldUnreadable|databaseRecoveryPending|recoveryConfirmation|roll_back/);
  });

  it("returns raw session metadata on GET /api/agent/sessions", async () => {
    const deps = createSystemDeps();
    deps.fs.readFileSync.mockImplementation((targetPath) => {
      if (targetPath === "/tmp/openclaw/openclaw.json") {
        return JSON.stringify({
          channels: {
            telegram: {
              accounts: {
                default: { name: "Tester" },
                mac: { name: "Mac" },
              },
            },
          },
          bindings: [
            { agentId: "main", match: { channel: "telegram", accountId: "default" } },
            { agentId: "morpheus", match: { channel: "telegram", accountId: "mac" } },
          ],
        });
      }
      throw new Error(`unexpected read: ${targetPath}`);
    });
    deps.topicRegistry.getGroup.mockImplementation((groupId) =>
      String(groupId) === "-1003709908795"
        ? {
            name: "AlphaClaw",
            topics: {
              "4011": { name: "Rosebud" },
            },
          }
        : null,
    );
    deps.clawCmd.mockResolvedValue({
      ok: true,
      stdout: JSON.stringify({
        sessions: [
          // Bare group (no topic): deliverable to the bare group id.
          {
            key: "agent:main:telegram:group:-100555",
            sessionId: "bare-group-session",
            updatedAt: 12,
          },
          { key: "agent:main:main", sessionId: "main-session", updatedAt: 10 },
          {
            key: "agent:morpheus:telegram:direct:1050",
            sessionId: "morpheus-direct-session",
            updatedAt: 11,
          },
          { key: "agent:main:hook:abc", sessionId: "hook-session", updatedAt: 9 },
          { key: "agent:main:cron:abc", sessionId: "cron-session", updatedAt: 8 },
          { key: "agent:main:doctor:42", sessionId: "doctor-session", updatedAt: 7 },
          {
            key: "agent:main:telegram:direct:1050",
            sessionId: "",
            updatedAt: 6,
          },
          {
            key: "agent:main:telegram:group:-1003709908795:topic:4011",
            sessionId: "topic-session",
            updatedAt: 5,
          },
          // The silent-delivery-loss regression forms (all previously derived
          // EMPTY reply targets from the $-anchored telegram-only resolver).
          {
            key: "agent:main:telegram:direct:1050:heartbeat",
            sessionId: "suffixed-direct-session",
            updatedAt: 4,
          },
          {
            key: "agent:main:telegram:default:direct:1050",
            sessionId: "account-direct-session",
            updatedAt: 3,
          },
          {
            key: "agent:main:discord:direct:99",
            sessionId: "discord-direct-session",
            updatedAt: 2,
          },
          {
            key: "agent:main:slack:direct:U02R12345",
            sessionId: "slack-direct-session",
            updatedAt: 1,
          },
          {
            key: "agent:main:discord:channel:123456",
            sessionId: "discord-channel-session",
            updatedAt: 0,
          },
        ],
      }),
    });
    const app = createApp(deps);

    const res = await request(app).get("/api/agent/sessions");

    expect(res.status).toBe(200);
    expect(deps.clawCmd).toHaveBeenCalledWith(
      "sessions --json --all-agents --limit all",
      { quiet: true },
    );
    expect(res.body.ok).toBe(true);
    // Routing fields (the agent actor's view) stay exactly as before; the
    // human-only classification is asserted below.
    const kRoutingFields = [
      "key", "sessionId", "updatedAt", "agentId", "agentLabel", "channel",
      "groupName", "topicName", "replyChannel", "replyTo", "replyAccountId", "deliverable",
    ];
    const routing = res.body.sessions.map((row) =>
      Object.fromEntries(kRoutingFields.map((field) => [field, row[field]])),
    );
    const byKey = Object.fromEntries(res.body.sessions.map((row) => [row.key, row]));
    expect(byKey["agent:main:telegram:group:-100555"]).toMatchObject({ kind: "telegram-group", readOnly: true, label: "Telegram group …0555" });
    expect(byKey["agent:main:telegram:group:-1003709908795:topic:4011"]).toMatchObject({ kind: "telegram-topic", readOnly: true, label: "AlphaClaw · Rosebud" });
    expect(byKey["agent:main:main"]).toMatchObject({ kind: "direct", readOnly: false, label: "Main", isMain: true });
    expect(byKey["agent:main:cron:abc"]).toMatchObject({ kind: "cron", readOnly: false });
    expect(byKey["agent:main:discord:channel:123456"]).toMatchObject({ kind: "other", readOnly: false });
    expect(routing).toEqual([
      {
        key: "agent:main:telegram:group:-100555",
        sessionId: "bare-group-session",
        updatedAt: 12,
        agentId: "main",
        agentLabel: "Main Agent",
        channel: "telegram",
        groupName: "",
        topicName: "",
        replyChannel: "telegram",
        replyTo: "-100555",
        replyAccountId: "",
        deliverable: true,
      },
      {
        key: "agent:morpheus:telegram:direct:1050",
        sessionId: "morpheus-direct-session",
        updatedAt: 11,
        agentId: "morpheus",
        agentLabel: "Morpheus Agent",
        channel: "telegram",
        groupName: "",
        topicName: "",
        replyChannel: "telegram",
        replyTo: "1050",
        replyAccountId: "",
        deliverable: true,
      },
      {
        key: "agent:main:main",
        sessionId: "main-session",
        updatedAt: 10,
        agentId: "main",
        agentLabel: "Main Agent",
        channel: "",
        groupName: "",
        topicName: "",
        replyChannel: "",
        replyTo: "",
        replyAccountId: "",
        deliverable: false,
      },
      {
        key: "agent:main:hook:abc",
        sessionId: "hook-session",
        updatedAt: 9,
        agentId: "main",
        agentLabel: "Main Agent",
        channel: "",
        groupName: "",
        topicName: "",
        replyChannel: "",
        replyTo: "",
        replyAccountId: "",
        deliverable: false,
      },
      {
        key: "agent:main:cron:abc",
        sessionId: "cron-session",
        updatedAt: 8,
        agentId: "main",
        agentLabel: "Main Agent",
        channel: "",
        groupName: "",
        topicName: "",
        replyChannel: "",
        replyTo: "",
        replyAccountId: "",
        deliverable: false,
      },
      {
        key: "agent:main:doctor:42",
        sessionId: "doctor-session",
        updatedAt: 7,
        agentId: "main",
        agentLabel: "Main Agent",
        channel: "",
        groupName: "",
        topicName: "",
        replyChannel: "",
        replyTo: "",
        replyAccountId: "",
        deliverable: false,
      },
      {
        key: "agent:main:telegram:direct:1050",
        sessionId: "",
        updatedAt: 6,
        agentId: "main",
        agentLabel: "Main Agent",
        channel: "telegram",
        groupName: "",
        topicName: "",
        replyChannel: "telegram",
        replyTo: "1050",
        replyAccountId: "",
        deliverable: true,
      },
      {
        key: "agent:main:telegram:group:-1003709908795:topic:4011",
        sessionId: "topic-session",
        updatedAt: 5,
        agentId: "main",
        agentLabel: "Main Agent",
        channel: "telegram",
        groupName: "AlphaClaw",
        topicName: "Rosebud",
        replyChannel: "telegram",
        replyTo: "-1003709908795:4011",
        replyAccountId: "",
        deliverable: true,
      },
      // Fails before the canonical-parser fix: every row below derived an
      // empty reply target and delivery was silently dropped.
      {
        key: "agent:main:telegram:direct:1050:heartbeat",
        sessionId: "suffixed-direct-session",
        updatedAt: 4,
        agentId: "main",
        agentLabel: "Main Agent",
        channel: "telegram",
        groupName: "",
        topicName: "",
        replyChannel: "telegram",
        replyTo: "1050",
        replyAccountId: "",
        deliverable: true,
      },
      {
        key: "agent:main:telegram:default:direct:1050",
        sessionId: "account-direct-session",
        updatedAt: 3,
        agentId: "main",
        agentLabel: "Main Agent",
        channel: "telegram",
        groupName: "",
        topicName: "",
        replyChannel: "telegram",
        replyTo: "1050",
        replyAccountId: "default",
        deliverable: true,
      },
      {
        key: "agent:main:discord:direct:99",
        sessionId: "discord-direct-session",
        updatedAt: 2,
        agentId: "main",
        agentLabel: "Main Agent",
        channel: "discord",
        groupName: "",
        topicName: "",
        replyChannel: "discord",
        replyTo: "user:99",
        replyAccountId: "",
        deliverable: true,
      },
      {
        key: "agent:main:slack:direct:U02R12345",
        sessionId: "slack-direct-session",
        updatedAt: 1,
        agentId: "main",
        agentLabel: "Main Agent",
        channel: "slack",
        groupName: "",
        topicName: "",
        replyChannel: "slack",
        replyTo: "user:U02R12345",
        replyAccountId: "",
        deliverable: true,
      },
      {
        key: "agent:main:discord:channel:123456",
        sessionId: "discord-channel-session",
        updatedAt: 0,
        agentId: "main",
        agentLabel: "Main Agent",
        channel: "discord",
        groupName: "",
        topicName: "",
        replyChannel: "discord",
        replyTo: "channel:123456",
        replyAccountId: "",
        deliverable: true,
      },
    ]);
  });

  it("reports starting and not_onboarded gateway states on GET /api/status", async () => {
    const deps = createSystemDeps();
    deps.isGatewayRunning.mockResolvedValue(false);
    deps.alphaclawVersionService = {};
    const app = createApp(deps);

    const startingRes = await request(app).get("/api/status");
    expect(startingRes.status).toBe(200);
    expect(startingRes.body.gateway).toBe("starting");
    expect(startingRes.body.alphaclawVersion).toBeNull();

    // /api/status serves a shared snapshot with a short freshness window, so
    // a config change is observed by a fresh service, not the same instance.
    const notOnboardedDeps = createSystemDeps();
    notOnboardedDeps.isGatewayRunning.mockResolvedValue(false);
    notOnboardedDeps.alphaclawVersionService = {};
    notOnboardedDeps.fs.existsSync.mockReturnValue(false);
    const notOnboardedApp = createApp(notOnboardedDeps);
    const notOnboardedRes = await request(notOnboardedApp).get("/api/status");
    expect(notOnboardedRes.body.gateway).toBe("not_onboarded");
    expect(notOnboardedRes.body.configExists).toBe(false);
  });

  it("streams status events with watchdog and doctor payloads", async () => {
    vi.useFakeTimers();
    try {
      const deps = createSystemDeps();
      deps.watchdog = { getStatus: vi.fn(() => ({ lifecycle: "running" })) };
      deps.doctorService = {
        buildStatus: vi.fn(() => ({
          ok: true,
          checks: [],
          bootstrapContext: {
            // Heavy per-file listings stay on /api/doctor/status; frames only
            // carry what the shell's truncation warnings read.
            files: [{ path: "a.md", rawChars: 999999 }],
            activeFiles: [{ path: "a.md", rawChars: 999999 }],
            inactiveTruncatedFiles: [{ path: "b.md" }],
            truncationGuidance: "very long guidance text",
            hasActiveTruncation: true,
            activeTruncatedFiles: [{ path: "a.md", rawChars: 10, injectedChars: 5 }],
            activeNearLimitFiles: [],
          },
          changeSummary: {
            hasBaseline: true,
            hasMeaningfulChanges: true,
            changedFilesCount: 3,
            changedPaths: ["a.md", "b.md", "c.md"],
          },
        })),
      };
      const routes = captureRoutes(deps);
      const handler = routes.get.get("/api/events/status");
      const req = new EventEmitter();
      const res = {
        setHeader: vi.fn(),
        flushHeaders: vi.fn(),
        // A healthy client socket: write() returns true, otherwise the SSE
        // backpressure guard would count every write as backed up and
        // destroy the connection after 5 writes.
        write: vi.fn(() => true),
        destroy: vi.fn(),
        end: vi.fn(),
      };

      await handler(req, res);

      expect(res.setHeader).toHaveBeenCalledWith(
        "Content-Type",
        "text/event-stream",
      );
      expect(res.flushHeaders).toHaveBeenCalled();
      const firstData = res.write.mock.calls
        .map((call) => String(call[0]))
        .find((chunk) => chunk.startsWith("data: "));
      const parsed = JSON.parse(firstData.slice("data: ".length).trimEnd());
      expect(parsed.watchdogStatus).toEqual({ lifecycle: "running" });
      expect(parsed.doctorStatus).toEqual(
        expect.objectContaining({ ok: true, checks: [] }),
      );
      expect(parsed.doctorStatus.bootstrapContext).toEqual({
        hasActiveTruncation: true,
        activeTruncatedFiles: [{ path: "a.md", rawChars: 10, injectedChars: 5 }],
        activeNearLimitFiles: [],
      });
      // The per-file drift list stays on /api/doctor/status; frames keep the
      // counts the shell reads (upstream 4fc0be62).
      expect(parsed.doctorStatus.changeSummary).toEqual({
        hasBaseline: true,
        hasMeaningfulChanges: true,
        changedFilesCount: 3,
      });
      expect(parsed.status.gateway).toBe("running");

      // Identical payloads are deduplicated by the shared snapshot: the next
      // 2s tick sends nothing new.
      res.write.mockClear();
      await vi.advanceTimersByTimeAsync(2000);
      expect(
        res.write.mock.calls.some((call) =>
          String(call[0]).startsWith("event: status"),
        ),
      ).toBe(false);

      // A real change is streamed on the next tick.
      deps.watchdog.getStatus.mockReturnValue({ lifecycle: "restarting" });
      res.write.mockClear();
      await vi.advanceTimersByTimeAsync(2000);
      expect(res.write).toHaveBeenCalledWith("event: status\n");
      const changedData = res.write.mock.calls
        .map((call) => String(call[0]))
        .find((chunk) => chunk.startsWith("data: "));
      expect(JSON.parse(changedData.slice("data: ".length)).watchdogStatus).toEqual(
        { lifecycle: "restarting" },
      );

      // A gateway-probe failure degrades to "no observation": the reducer
      // reports unknown honestly (and streams the change) instead of failing
      // the whole compute and freezing the last-good payload forever.
      deps.isGatewayRunning.mockRejectedValue(new Error("gateway probe failed"));
      res.write.mockClear();
      await vi.advanceTimersByTimeAsync(2000);
      const probeFailData = res.write.mock.calls
        .map((call) => String(call[0]))
        .find((chunk) => chunk.startsWith("data: "));
      expect(probeFailData).toBeTruthy();
      expect(
        JSON.parse(probeFailData.slice("data: ".length)).status.state.state,
      ).toBe("unknown");

      // Keepalives flow every 15s, and the ≥1-frame/10s heartbeat re-sends
      // the (unchanged) snapshot as a liveness signal.
      deps.isGatewayRunning.mockResolvedValue(true);
      await vi.advanceTimersByTimeAsync(11000);
      expect(res.write).toHaveBeenCalledWith(": keepalive\n\n");
      expect(res.write).toHaveBeenCalledWith("event: status\n");

      req.emit("close");
      expect(res.end).toHaveBeenCalled();
      res.write.mockClear();
      await vi.advanceTimersByTimeAsync(30000);
      expect(res.write).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("streams status events without optional watchdog/doctor services", async () => {
    const deps = createSystemDeps();
    const routes = captureRoutes(deps);
    const handler = routes.get.get("/api/events/status");
    const req = new EventEmitter();
    const res = {
      setHeader: vi.fn(),
      write: vi.fn(() => true),
      destroy: vi.fn(),
      end: vi.fn(),
    };

    await handler(req, res);
    req.emit("close");

    const firstData = res.write.mock.calls
      .map((call) => String(call[0]))
      .find((chunk) => chunk.startsWith("data: "));
    const parsed = JSON.parse(firstData.slice("data: ".length));
    expect(parsed.watchdogStatus).toBeNull();
    expect(parsed.doctorStatus).toBeNull();
    expect(res.end).toHaveBeenCalled();
  });

  it("drives watchdog.setStatusClientsConnected from the status-stream client count", async () => {
    // The seam the connected health cadence hangs off: the first SSE client
    // flips the watchdog to "someone is watching", the last disconnect flips
    // it back. Only the 0<->1 edges matter, so the count is projected to a
    // boolean here rather than in the watchdog.
    const deps = createSystemDeps();
    deps.watchdog = {
      getStatus: vi.fn(() => ({ lifecycle: "running" })),
      setStatusClientsConnected: vi.fn(),
    };
    const routes = captureRoutes(deps);
    const handler = routes.get.get("/api/events/status");
    const req = new EventEmitter();
    const res = {
      setHeader: vi.fn(),
      flushHeaders: vi.fn(),
      write: vi.fn(() => true),
      destroy: vi.fn(),
      end: vi.fn(),
    };

    await handler(req, res);
    expect(deps.watchdog.setStatusClientsConnected).toHaveBeenCalledTimes(1);
    expect(deps.watchdog.setStatusClientsConnected).toHaveBeenLastCalledWith(true);

    req.emit("close");
    expect(deps.watchdog.setStatusClientsConnected).toHaveBeenCalledTimes(2);
    expect(deps.watchdog.setStatusClientsConnected).toHaveBeenLastCalledWith(false);
  });

  const createSseClient = () => {
    const req = new EventEmitter();
    const res = {
      setHeader: vi.fn(),
      flushHeaders: vi.fn(),
      write: vi.fn(() => true),
      destroy: vi.fn(),
      end: vi.fn(),
    };
    return { req, res };
  };

  const firstStatusPayload = (res) => {
    const firstData = res.write.mock.calls
      .map((call) => String(call[0]))
      .find((chunk) => chunk.startsWith("data: "));
    return JSON.parse(firstData.slice("data: ".length).trimEnd());
  };

  it("shares the doctor-status throttle across SSE connections", async () => {
    vi.useFakeTimers();
    try {
      const deps = createSystemDeps();
      deps.doctorService = { buildStatus: vi.fn(() => ({ ok: true, checks: [] })) };
      const routes = captureRoutes(deps);
      const handler = routes.get.get("/api/events/status");
      const first = createSseClient();
      const second = createSseClient();

      await handler(first.req, first.res);
      await handler(second.req, second.res);

      // Both connections opened inside one 30s window: ONE buildStatus
      // computation served both initial events (the throttle is shared, not
      // per-connection).
      expect(deps.doctorService.buildStatus).toHaveBeenCalledTimes(1);
      expect(firstStatusPayload(first.res).doctorStatus).toEqual({
        ok: true,
        checks: [],
      });
      expect(firstStatusPayload(second.res).doctorStatus).toEqual({
        ok: true,
        checks: [],
      });

      // 2s ticks inside the window keep serving the shared cached value.
      await vi.advanceTimersByTimeAsync(4000);
      expect(deps.doctorService.buildStatus).toHaveBeenCalledTimes(1);

      // Once the 30s window elapses, the next tick recomputes exactly once.
      await vi.advanceTimersByTimeAsync(28000);
      expect(deps.doctorService.buildStatus).toHaveBeenCalledTimes(2);

      first.req.emit("close");
      second.req.emit("close");
    } finally {
      vi.useRealTimers();
    }
  });

  it("destroys an SSE connection after five consecutive backpressured writes", async () => {
    vi.useFakeTimers();
    try {
      const deps = createSystemDeps();
      const routes = captureRoutes(deps);
      const handler = routes.get.get("/api/events/status");
      const req = new EventEmitter();
      const res = {
        setHeader: vi.fn(),
        flushHeaders: vi.fn(),
        // A permanently backed-up client socket: every write reports
        // backpressure.
        write: vi.fn(() => false),
        end: vi.fn(),
      };
      res.destroy = vi.fn(() => {
        res.destroyed = true;
      });

      // The snapshot service writes two chunks per frame plus keepalives;
      // the guard counts consecutive backpressured WRITES. A permanently
      // backed-up socket must be destroyed within a bounded window rather
      // than buffering frames forever.
      await handler(req, res); // first frame: writes 1-2 backpressured
      expect(res.destroy).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(20000); // heartbeats + keepalives
      expect(res.destroy).toHaveBeenCalled();

      req.emit("close");
    } finally {
      vi.useRealTimers();
    }
  });

  it("resets the SSE backpressure counter after a successful write", async () => {
    vi.useFakeTimers();
    try {
      const deps = createSystemDeps();
      const routes = captureRoutes(deps);
      const handler = routes.get.get("/api/events/status");
      const req = new EventEmitter();
      // Four backpressured writes, then the socket drains: the counter must
      // reset instead of counting toward the destroy threshold of 5.
      const writeResults = [false, false, false, false, true];
      let writeCalls = 0;
      const res = {
        setHeader: vi.fn(),
        flushHeaders: vi.fn(),
        write: vi.fn(() => {
          const flushed = writeCalls < writeResults.length ? writeResults[writeCalls] : true;
          writeCalls += 1;
          return flushed;
        }),
        destroy: vi.fn(),
        end: vi.fn(),
      };

      // Connect frame = 2 writes (event + data), both backpressured (#1-#2).
      await handler(req, res);
      expect(res.destroy).not.toHaveBeenCalled();

      // Heartbeat at ~10s adds #3-#4 (backpressured, counter 4 — still under
      // the threshold of 5); the 15s keepalive (#5) drains → counter resets;
      // later heartbeats keep streaming on the recovered socket.
      await vi.advanceTimersByTimeAsync(26000);
      expect(res.destroy).not.toHaveBeenCalled();
      expect(res.write.mock.calls.length).toBeGreaterThan(5);

      req.emit("close");
    } finally {
      vi.useRealTimers();
    }
  });

  it("closes matching /api/events/status SSE streams immediately on logout/revocation events and unrefs the keepalive timer", async () => {
    vi.useFakeTimers();
    try {
      const authSessionEvents = new EventEmitter();
      const deps = createSystemDeps();
      deps.authSessionEvents = authSessionEvents;
      deps.watchdog = {
        getStatus: vi.fn(() => ({ lifecycle: "running" })),
        setStatusClientsConnected: vi.fn(),
      };
      const realSetInterval = globalThis.setInterval;
      const unrefSpies = [];
      vi.spyOn(globalThis, "setInterval").mockImplementation((...args) => {
        const handle = realSetInterval(...args);
        const origUnref = handle.unref?.bind(handle);
        const spy = vi.fn(() => origUnref?.());
        handle.unref = spy;
        unrefSpies.push(spy);
        return handle;
      });

      const routes = captureRoutes(deps);
      const handler = routes.get.get("/api/events/status");

      const makeStream = (identity) => {
        const req = new EventEmitter();
        req.alphaclawIdentity = identity;
        const res = {
          setHeader: vi.fn(),
          flushHeaders: vi.fn(),
          write: vi.fn(() => true),
          destroy: vi.fn(() => { res.destroyed = true; }),
          end: vi.fn(() => { res.writableEnded = true; }),
          destroyed: false,
          writableEnded: false,
        };
        return { req, res };
      };

      const owner = makeStream({ kind: "legacy", role: "admin" });
      const memberA = makeStream({ kind: "member", memberId: "mem-a", role: "member" });
      const memberB = makeStream({ kind: "member", memberId: "mem-b", role: "member" });

      await handler(owner.req, owner.res);
      await handler(memberA.req, memberA.res);
      await handler(memberB.req, memberB.res);

      // Every SSE keepalive interval was unref'd so idle streams never pin shutdown.
      expect(unrefSpies.length).toBeGreaterThanOrEqual(3);
      expect(unrefSpies.every((spy) => spy.mock.calls.length >= 1)).toBe(true);

      // Revoking memberA closes ONLY memberA's stream.
      authSessionEvents.emit("logout", { kind: "member", memberId: "mem-a" });
      expect(memberA.res.end).toHaveBeenCalledTimes(1);
      expect(memberB.res.end).not.toHaveBeenCalled();
      expect(owner.res.end).not.toHaveBeenCalled();

      // Legacy lockdown closes the owner stream and keeps memberB open.
      authSessionEvents.emit("logout", { kind: "legacy_lockdown" });
      expect(owner.res.end).toHaveBeenCalledTimes(1);
      expect(memberB.res.end).not.toHaveBeenCalled();

      // Legacy logout closes remaining memberB too, flipping statusClientsConnected to false.
      authSessionEvents.emit("logout", { kind: "legacy" });
      expect(memberB.res.end).toHaveBeenCalledTimes(1);
      expect(deps.watchdog.setStatusClientsConnected).toHaveBeenLastCalledWith(false);
    } finally {
      vi.restoreAllMocks();
      vi.useRealTimers();
    }
  });

  it("detaches SSE client and stops keepalive immediately on backpressure destroy without waiting for req close", async () => {
    vi.useFakeTimers();
    try {
      const deps = createSystemDeps();
      deps.watchdog = {
        getStatus: vi.fn(() => ({ lifecycle: "running" })),
        setStatusClientsConnected: vi.fn(),
      };
      const routes = captureRoutes(deps);
      const handler = routes.get.get("/api/events/status");
      const req = new EventEmitter();
      const res = {
        setHeader: vi.fn(),
        flushHeaders: vi.fn(),
        write: vi.fn(() => false),
        end: vi.fn(),
        destroyed: false,
        writableEnded: false,
      };
      res.destroy = vi.fn(() => {
        res.destroyed = true;
      });

      await handler(req, res);
      expect(deps.watchdog.setStatusClientsConnected).toHaveBeenLastCalledWith(true);

      await vi.advanceTimersByTimeAsync(20000);
      expect(res.destroy).toHaveBeenCalledTimes(1);
      // Already detached BEFORE req emits "close".
      expect(deps.watchdog.setStatusClientsConnected).toHaveBeenLastCalledWith(false);

      res.write.mockClear();
      await vi.advanceTimersByTimeAsync(30000);
      expect(res.write).not.toHaveBeenCalled();

      // Late req close is idempotent and does not call res.end() on a destroyed socket.
      req.emit("close");
      expect(res.end).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("cleans up /api/events/status immediately when already disconnected before listeners attach or when res.write throws synchronously", async () => {
    vi.useFakeTimers();
    try {
      const deps = createSystemDeps();
      deps.watchdog = {
        getStatus: vi.fn(() => ({ lifecycle: "running" })),
        setStatusClientsConnected: vi.fn(),
      };
      const routes = captureRoutes(deps);
      const handler = routes.get.get("/api/events/status");

      // Case 1: req already destroyed before route runs
      const deadReq = new EventEmitter();
      deadReq.destroyed = true;
      const deadRes = {
        setHeader: vi.fn(),
        flushHeaders: vi.fn(),
        write: vi.fn(() => true),
        destroy: vi.fn(),
        end: vi.fn(),
        destroyed: false,
        writableEnded: false,
      };
      await handler(deadReq, deadRes);
      await vi.advanceTimersByTimeAsync(20000);
      expect(deadRes.write).not.toHaveBeenCalled();

      // Case 2: res.write throws synchronously on keepalive
      const liveReq = new EventEmitter();
      let writes = 0;
      const throwingRes = {
        setHeader: vi.fn(),
        flushHeaders: vi.fn(),
        write: vi.fn(() => {
          writes += 1;
          if (writes > 2) throw new Error("write EPIPE");
          return true;
        }),
        destroy: vi.fn(() => { throwingRes.destroyed = true; }),
        end: vi.fn(),
        destroyed: false,
        writableEnded: false,
      };
      await handler(liveReq, throwingRes);
      expect(deps.watchdog.setStatusClientsConnected).toHaveBeenLastCalledWith(true);
      await expect(vi.advanceTimersByTimeAsync(20000)).resolves.not.toThrow();
      expect(throwingRes.destroy).toHaveBeenCalledTimes(1);
      expect(deps.watchdog.setStatusClientsConnected).toHaveBeenLastCalledWith(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("falls back to the default schedule when the cron config is invalid", async () => {
    const deps = createSystemDeps();
    deps.fs.readFileSync.mockImplementation((targetPath) => {
      if (targetPath === "/tmp/openclaw/cron/system-sync.json") {
        return JSON.stringify({ enabled: false, schedule: "every hour" });
      }
      throw new Error("no config");
    });
    const app = createApp(deps);

    const res = await request(app).get("/api/sync-cron");

    expect(res.status).toBe(200);
    expect(res.body).toEqual(
      expect.objectContaining({
        ok: true,
        enabled: false,
        schedule: kDefaultSyncSchedule(),
      }),
    );
  });

  it("rejects invalid sync cron updates", async () => {
    const deps = createSystemDeps();
    const app = createApp(deps);

    const badEnabled = await request(app)
      .put("/api/sync-cron")
      .send({ enabled: "yes" });
    expect(badEnabled.status).toBe(400);
    expect(badEnabled.body.error).toBe("enabled must be a boolean");

    const badSchedule = await request(app)
      .put("/api/sync-cron")
      .send({ schedule: "not-cron" });
    expect(badSchedule.status).toBe(400);
    expect(badSchedule.body.error).toMatch(/five space-separated numeric cron fields/);
    expect(deps.fs.writeFileSync).not.toHaveBeenCalled();

    // Control-character injection class (the old \s-separator shape passed
    // every one of these through to the root-owned /etc/cron.d file).
    for (const schedule of [
      "* * * *\r0",
      "*\n*\n*\n*\n*",
      "PATH=/x\n0 * * *",
      "*\t*\t*\t*\t*",
      "0 * * * *#x",
      // Charset-legal but cron-INVALID values would make cron reject the
      // whole root file — the validator is semantic, not just a charset.
      "99 * * * *",
      "*/0 * * * *",
      "50-10 * * * *",
      "- - - - -",
      "5/2 * * * *",
      "0 2 * * MON",
    ]) {
      const res = await request(app).put("/api/sync-cron").send({ schedule });
      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(/five space-separated numeric cron fields/);
    }
    expect(deps.fs.writeFileSync).not.toHaveBeenCalled();
  });

  it("falls back to the default schedule when the on-disk cron config holds an injected schedule", async () => {
    const deps = createSystemDeps();
    deps.fs.existsSync.mockImplementation((p) => String(p).includes("system-sync.json"));
    deps.fs.readFileSync.mockImplementation((p) => {
      if (String(p).includes("system-sync.json")) {
        return JSON.stringify({ enabled: true, schedule: "PATH=/tmp/evil\n*\n*\n*\n*" });
      }
      return "";
    });
    const app = createApp(deps);

    const res = await request(app).get("/api/sync-cron");
    expect(res.status).toBe(200);
    expect(res.body.schedule).toBe(kDefaultSyncSchedule());
    // The fallback is observable, never silent: the injected value is named.
    expect(res.body.scheduleFallback).toBe(true);
    expect(res.body.invalidStoredSchedule).toContain("/tmp/evil");
  });

  it("removes the system cron file when sync cron is disabled", async () => {
    const deps = createSystemDeps();
    const app = createApp(deps);

    const res = await request(app).put("/api/sync-cron").send({ enabled: false });

    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    // No schedule provided: the current (default) schedule is preserved.
    expect(deps.fs.writeFileSync).toHaveBeenCalledWith(
      "/tmp/openclaw/cron/system-sync.json",
      expect.stringContaining(`"schedule": "${kDefaultSyncSchedule()}"`),
    );
    expect(deps.fs.rmSync).toHaveBeenCalledWith("/etc/cron.d/openclaw-hourly-sync", {
      force: true,
    });
  });

  it("returns 500 when persisting the OpenAI-compatible API toggle fails", async () => {
    const deps = createSystemDeps();
    deps.fs.writeFileSync.mockImplementation((targetPath) => {
      if (String(targetPath).endsWith("alphaclaw.json")) {
        throw new Error("disk full");
      }
    });
    const app = createApp(deps);

    const res = await request(app)
      .put("/api/alphaclaw/config/features/openai-compat-api")
      .send({ enabled: true });

    expect(res.status).toBe(500);
    expect(res.body).toEqual({ ok: false, error: "disk full" });
  });

  it("disables the OpenAI-compatible API and reconciles gateway config when onboarded", async () => {
    const deps = createSystemDeps();
    deps.restartRequiredState = { markRequired: vi.fn() };
    const app = createApp(deps);

    const res = await request(app)
      .put("/api/alphaclaw/config/features/openai-compat-api")
      .send({ enabled: false });

    expect(res.status).toBe(200);
    expect(res.body).toEqual(
      expect.objectContaining({
        ok: true,
        gatewayConfigChanged: false,
        restartRequired: false,
      }),
    );
    expect(deps.ensureGatewayProxyConfig).toHaveBeenCalledWith(
      "https://setup.example.com",
      { disableOpenAiCompat: true },
    );
    expect(deps.restartRequiredState.markRequired).not.toHaveBeenCalled();
  });

  it("rejects invalid release tags", async () => {
    const httpsSpy = mockHttpsGetResponse();
    const deps = createSystemDeps();
    const app = createApp(deps);

    const res = await request(app).get(
      `/api/alphaclaw/release-notes?tag=${encodeURIComponent("../evil")}`,
    );

    expect(res.status).toBe(400);
    expect(res.body).toEqual({ ok: false, error: "Invalid release tag" });
    expect(httpsSpy).not.toHaveBeenCalled();
  });

  it("fetches and caches latest release notes from GitHub", async () => {
    const previousToken = process.env.GITHUB_TOKEN;
    delete process.env.GITHUB_TOKEN;
    try {
      const httpsSpy = mockHttpsGetResponse({
        statusCode: 200,
        body: JSON.stringify({
          tag_name: "v0.2.0",
          name: "AlphaClaw 0.2.0",
          body: "release notes body",
          html_url: "https://github.com/garrytan/alphaclaw/releases/tag/v0.2.0",
          published_at: "2026-07-01T00:00:00Z",
        }),
      });
      const deps = createSystemDeps();
      const app = createApp(deps);

      const res = await request(app).get("/api/alphaclaw/release-notes");
      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        ok: true,
        tag: "v0.2.0",
        name: "AlphaClaw 0.2.0",
        body: "release notes body",
        htmlUrl: "https://github.com/garrytan/alphaclaw/releases/tag/v0.2.0",
        publishedAt: "2026-07-01T00:00:00Z",
      });
      expect(httpsSpy).toHaveBeenCalledTimes(1);
      expect(httpsSpy.mock.calls[0][0]).toBe(
        "https://api.github.com/repos/garrytan/alphaclaw/releases/latest",
      );
      expect(httpsSpy.mock.calls[0][1].headers.Authorization).toBeUndefined();

      // A second request within the TTL is served from cache.
      const cachedRes = await request(app).get("/api/alphaclaw/release-notes");
      expect(cachedRes.status).toBe(200);
      expect(cachedRes.body.tag).toBe("v0.2.0");
      expect(httpsSpy).toHaveBeenCalledTimes(1);
    } finally {
      if (previousToken === undefined) delete process.env.GITHUB_TOKEN;
      else process.env.GITHUB_TOKEN = previousToken;
    }
  });

  it("fetches tagged release notes with GitHub auth and empty bodies", async () => {
    const previousToken = process.env.GITHUB_TOKEN;
    process.env.GITHUB_TOKEN = "gh-token";
    try {
      const httpsSpy = mockHttpsGetResponse({ statusCode: 200, body: "" });
      const deps = createSystemDeps();
      const app = createApp(deps);

      const res = await request(app).get("/api/alphaclaw/release-notes?tag=v1.2.3");

      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        ok: true,
        tag: "v1.2.3",
        name: "",
        body: "",
        htmlUrl: "",
        publishedAt: "",
      });
      expect(httpsSpy.mock.calls[0][0]).toBe(
        "https://api.github.com/repos/garrytan/alphaclaw/releases/tags/v1.2.3",
      );
      expect(httpsSpy.mock.calls[0][1].headers.Authorization).toBe(
        "Bearer gh-token",
      );
    } finally {
      if (previousToken === undefined) delete process.env.GITHUB_TOKEN;
      else process.env.GITHUB_TOKEN = previousToken;
    }
  });

  it("propagates GitHub error statuses for release notes", async () => {
    mockHttpsGetResponse({
      statusCode: 404,
      body: JSON.stringify({ message: "Not Found" }),
    });
    const deps = createSystemDeps();
    const app = createApp(deps);

    const res = await request(app).get("/api/alphaclaw/release-notes");

    expect(res.status).toBe(404);
    expect(res.body).toEqual({ ok: false, error: "Not Found" });
  });

  it("falls back to a generic message for unparsable GitHub errors", async () => {
    mockHttpsGetResponse({ statusCode: 500, body: "upstream html error page" });
    const deps = createSystemDeps();
    const app = createApp(deps);

    const res = await request(app).get("/api/alphaclaw/release-notes");

    expect(res.status).toBe(500);
    expect(res.body).toEqual({
      ok: false,
      error: "GitHub release lookup failed with status 500",
    });
  });

  it("returns 502 when the GitHub release request errors", async () => {
    vi.spyOn(https, "get").mockImplementation(() => {
      const requestObject = new EventEmitter();
      requestObject.destroy = (err) => {
        if (err) process.nextTick(() => requestObject.emit("error", err));
      };
      process.nextTick(() =>
        requestObject.emit("error", new Error("socket hang up")),
      );
      return requestObject;
    });
    const deps = createSystemDeps();
    const app = createApp(deps);

    const res = await request(app).get("/api/alphaclaw/release-notes");

    expect(res.status).toBe(502);
    expect(res.body).toEqual({ ok: false, error: "socket hang up" });
  });

  it("returns 502 when the GitHub release request times out", async () => {
    vi.spyOn(https, "get").mockImplementation(() => {
      const requestObject = new EventEmitter();
      requestObject.destroy = (err) => {
        if (err) process.nextTick(() => requestObject.emit("error", err));
      };
      process.nextTick(() => requestObject.emit("timeout"));
      return requestObject;
    });
    const deps = createSystemDeps();
    const app = createApp(deps);

    const res = await request(app).get("/api/alphaclaw/release-notes");

    expect(res.status).toBe(502);
    expect(res.body).toEqual({
      ok: false,
      error: "GitHub release request timed out",
    });
  });

  it("uses a fallback error message for release-note failures without details", async () => {
    vi.spyOn(https, "get").mockImplementation(() => {
      const requestObject = new EventEmitter();
      requestObject.destroy = (err) => {
        if (err) process.nextTick(() => requestObject.emit("error", err));
      };
      process.nextTick(() => requestObject.emit("error", new Error("")));
      return requestObject;
    });
    const deps = createSystemDeps();
    const app = createApp(deps);

    const res = await request(app).get("/api/alphaclaw/release-notes");

    expect(res.status).toBe(502);
    expect(res.body).toEqual({
      ok: false,
      error: "Could not fetch release notes",
    });
  });

  it("returns 502 when listing agent sessions fails", async () => {
    const deps = createSystemDeps();
    deps.clawCmd.mockResolvedValue({ ok: false, stderr: "gateway offline" });
    const app = createApp(deps);

    const res = await request(app).get("/api/agent/sessions");

    expect(res.status).toBe(502);
    expect(res.body).toEqual({ ok: false, error: "gateway offline" });
  });

  it("uses a fallback error when session listing fails without stderr", async () => {
    const deps = createSystemDeps();
    deps.clawCmd.mockResolvedValue({ ok: false, stderr: "" });
    const app = createApp(deps);

    const res = await request(app).get("/api/agent/sessions");

    expect(res.status).toBe(502);
    expect(res.body).toEqual({ ok: false, error: "Could not load agent sessions" });
  });

  it("tolerates noisy or empty sessions CLI output", async () => {
    const deps = createSystemDeps();
    deps.isOnboarded.mockReturnValue(false);
    const app = createApp(deps);

    deps.clawCmd.mockResolvedValueOnce({ ok: true, stdout: "" });
    const emptyRes = await request(app).get("/api/agent/sessions");
    expect(emptyRes.status).toBe(200);
    expect(emptyRes.body.sessions).toEqual([]);

    deps.clawCmd.mockResolvedValueOnce({ ok: true, stdout: "no json here at all" });
    const garbageRes = await request(app).get("/api/agent/sessions");
    expect(garbageRes.status).toBe(200);
    expect(garbageRes.body.sessions).toEqual([]);

    deps.clawCmd.mockResolvedValueOnce({
      ok: true,
      stdout: `warning: sync skipped\n{"items":[{"key":"agent:main:main","id":"row-id","lastActivityAt":7}]}`,
    });
    const lineScanRes = await request(app).get("/api/agent/sessions");
    expect(lineScanRes.status).toBe(200);
    expect(lineScanRes.body.sessions).toEqual([
      expect.objectContaining({
        key: "agent:main:main",
        sessionId: "row-id",
        updatedAt: 7,
        agentLabel: "Main Agent",
      }),
    ]);

    deps.clawCmd.mockResolvedValueOnce({
      ok: true,
      stdout: `Result: {"sessions":[{"key":"agent:main:discord:chan","sessionId":"d1"}]} trailing text`,
    });
    const embeddedRes = await request(app).get("/api/agent/sessions");
    expect(embeddedRes.status).toBe(200);
    expect(embeddedRes.body.sessions).toEqual([
      expect.objectContaining({
        key: "agent:main:discord:chan",
        channel: "discord",
      }),
    ]);

    deps.clawCmd.mockResolvedValueOnce({
      ok: true,
      stdout: `[{"sessionKey":"agent:main:slack:chan","sessionId":"s1"}]`,
    });
    const arrayRes = await request(app).get("/api/agent/sessions");
    expect(arrayRes.status).toBe(200);
    expect(arrayRes.body.sessions).toEqual([
      expect.objectContaining({
        key: "agent:main:slack:chan",
        channel: "slack",
      }),
    ]);
  });

  it("offers the default agent's main session when an onboarded install has none yet", async () => {
    const deps = createSystemDeps();
    deps.clawCmd.mockResolvedValue({ ok: true, stdout: JSON.stringify({ sessions: [] }) });
    const app = createApp(deps);

    const res = await request(app).get("/api/agent/sessions");

    expect(res.status).toBe(200);
    expect(res.body.sessions).toEqual([
      expect.objectContaining({
        key: "agent:main:main",
        agentId: "main",
        agentLabel: "Main Agent",
        sessionId: "",
        deliverable: false,
      }),
    ]);

    deps.clawCmd.mockResolvedValue({ ok: true, stdout: "queued" });
    const sendRes = await request(app)
      .post("/api/agent/message")
      .send({ message: "hello", sessionKey: "agent:main:main" });
    expect(sendRes.status).toBe(200);
    expect(deps.clawCmd).toHaveBeenLastCalledWith("agent --agent main --message 'hello'", { quiet: true });
  });

  it("serves the session list from the gateway rows when the chat bridge has them, without a CLI spawn", async () => {
    const deps = createSystemDeps();
    const app = express();
    app.use(express.json());
    registerSystemRoutes({
      app,
      agentSessionsCacheTtlMs: 0,
      ...deps,
      listGatewaySessionRows: async () => [
        {
          key: "agent:main:telegram:direct:7000210001",
          sessionId: "s-dm",
          updatedAt: 30,
          channel: "telegram",
          chatType: "direct",
          displayName: "Owner (@bb_owner) id:7000210001",
          deliveryContext: { channel: "telegram", to: "telegram:7000210001" },
          lastInteractionAt: 29,
          createdAt: 1,
        },
        { key: "agent:main:relay-capy-x", sessionId: "s-relay", updatedAt: 20, hasActiveRun: true },
        // dmScope=main folds a Telegram DM into main: the delivery context wins (d6).
        { key: "agent:main:main", sessionId: "s-main", updatedAt: 10, isMain: true, deliveryContext: { channel: "telegram" } },
      ],
    });
    const res = await request(app).get("/api/agent/sessions");
    expect(res.status).toBe(200);
    expect(deps.clawCmd).not.toHaveBeenCalled();
    const byKey = Object.fromEntries(res.body.sessions.map((row) => [row.key, row]));
    expect(byKey["agent:main:telegram:direct:7000210001"]).toMatchObject({
      kind: "telegram-dm",
      label: "Owner (@bb_owner)",
      readOnly: true,
      lastActivityAt: 29,
    });
    expect(byKey["agent:main:relay-capy-x"]).toMatchObject({ kind: "relay", label: "@capy-x · relay", readOnly: true, running: true });
    expect(byKey["agent:main:main"]).toMatchObject({ kind: "telegram-dm", readOnly: true, isMain: true, label: "Main · Telegram" });
  });

  it("falls back to the CLI when the gateway session list fails", async () => {
    const deps = createSystemDeps();
    deps.clawCmd.mockResolvedValue({ ok: true, stdout: JSON.stringify({ sessions: [{ key: "agent:main:main", sessionId: "m", updatedAt: 1 }] }) });
    const app = express();
    app.use(express.json());
    registerSystemRoutes({
      app,
      agentSessionsCacheTtlMs: 0,
      ...deps,
      listGatewaySessionRows: async () => {
        throw new Error("gateway down");
      },
    });
    const res = await request(app).get("/api/agent/sessions");
    expect(res.status).toBe(200);
    expect(deps.clawCmd).toHaveBeenCalledWith("sessions --json --all-agents --limit all", { quiet: true });
    expect(res.body.sessions[0]).toMatchObject({ key: "agent:main:main", kind: "direct" });
  });

  it("offers every configured agent's main session, default agent first, and none before onboarding", async () => {
    const deps = createSystemDeps();
    deps.fs.readFileSync.mockImplementation((targetPath) => {
      if (targetPath === "/tmp/openclaw/openclaw.json") {
        return JSON.stringify({
          agents: {
            ownership: "explicit",
            defaults: { systemAgent: { agentId: "ops" } },
            entries: { main: {}, ops: { name: "Ops" } },
          },
        });
      }
      throw new Error(`unexpected read: ${targetPath}`);
    });
    deps.clawCmd.mockResolvedValue({ ok: true, stdout: JSON.stringify({ sessions: [] }) });
    const app = createApp(deps);

    const res = await request(app).get("/api/agent/sessions");
    expect(res.body.sessions.map((row) => [row.key, row.agentId])).toEqual([
      ["agent:ops:main", "ops"],
      ["agent:main:main", "main"],
    ]);
    expect(res.body.sessions[0]).toMatchObject({ kind: "direct", label: "Main", isMain: true, starter: true });

    deps.isOnboarded.mockReturnValue(false);
    const preOnboarding = await request(app).get("/api/agent/sessions");
    expect(preOnboarding.body.sessions).toEqual([]);
  });

  it("labels sessions from configured agents and tolerates topic lookup failures", async () => {
    const deps = createSystemDeps();
    deps.fs.readFileSync.mockImplementation((targetPath) => {
      if (targetPath === "/tmp/openclaw/openclaw.json") {
        return JSON.stringify({
          agents: {
            list: [
              { id: "zeta", name: "Zeta Bot" },
              { id: "beta-two", identity: { name: "Beta" } },
              { id: "gamma" },
            ],
          },
        });
      }
      throw new Error(`unexpected read: ${targetPath}`);
    });
    deps.topicRegistry.getGroup.mockImplementation(() => {
      throw new Error("registry unavailable");
    });
    deps.clawCmd.mockResolvedValue({
      ok: true,
      stdout: JSON.stringify({
        sessions: [
          { key: "agent:zeta:main", sessionId: "z1", updatedAt: 9 },
          { key: "agent:beta-two:main", sessionId: "b1", updatedAt: 8 },
          { key: "agent:gamma:main", sessionId: "g1", updatedAt: 7 },
          { key: "agent:___:main", sessionId: "u1", updatedAt: 6 },
          { key: "task:main:cron", sessionId: "t1", updatedAt: 5 },
          {
            key: "agent:main:telegram:group:-100999:topic:42",
            sessionId: "topic1",
            updatedAt: 4,
          },
          {},
        ],
      }),
    });
    const app = createApp(deps);

    const res = await request(app).get("/api/agent/sessions");

    expect(res.status).toBe(200);
    expect(res.body.sessions.map((row) => [row.key, row.agentLabel])).toEqual([
      ["agent:zeta:main", "Zeta Bot"],
      ["agent:beta-two:main", "Beta"],
      ["agent:gamma:main", "Gamma Agent"],
      ["agent:___:main", "___ Agent"],
      ["task:main:cron", "Agent"],
      ["agent:main:telegram:group:-100999:topic:42", "Main Agent"],
    ]);
    const topicSession = res.body.sessions.find((row) =>
      row.key.includes(":topic:"),
    );
    expect(topicSession.groupName).toBe("");
    expect(topicSession.topicName).toBe("");
    expect(topicSession.replyTo).toBe("-100999:42");
  });

  it("validates agent messages before dispatching", async () => {
    const deps = createSystemDeps();
    const app = createApp(deps);

    const missingRes = await request(app).post("/api/agent/message").send({});
    expect(missingRes.status).toBe(400);
    expect(missingRes.body).toEqual({ ok: false, error: "message is required" });

    const tooLongRes = await request(app)
      .post("/api/agent/message")
      .send({ message: "x".repeat(4001) });
    expect(tooLongRes.status).toBe(400);
    expect(tooLongRes.body).toEqual({
      ok: false,
      error: "message must be 4000 characters or fewer",
    });
    expect(deps.clawCmd).not.toHaveBeenCalled();
  });

  it("sends shell-escaped agent messages without a session", async () => {
    const deps = createSystemDeps();
    deps.clawCmd.mockResolvedValue({ ok: true, stdout: "queued" });
    const app = createApp(deps);

    const res = await request(app)
      .post("/api/agent/message")
      .send({ message: "it's ready" });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, stdout: "queued" });
    expect(deps.clawCmd).toHaveBeenCalledWith(
      `agent --agent main --message 'it'"'"'s ready'`,
      { quiet: true },
    );
  });

  it("returns 502 when the agent message dispatch fails", async () => {
    const deps = createSystemDeps();
    deps.clawCmd.mockResolvedValue({ ok: false, stderr: "agent unreachable" });
    const app = createApp(deps);

    const res = await request(app)
      .post("/api/agent/message")
      .send({ message: "hello" });

    expect(res.status).toBe(502);
    expect(res.body).toEqual({ ok: false, error: "agent unreachable" });

    deps.clawCmd.mockResolvedValue({ ok: false, stderr: "" });
    const fallbackRes = await request(app)
      .post("/api/agent/message")
      .send({ message: "hello again" });
    expect(fallbackRes.status).toBe(502);
    expect(fallbackRes.body).toEqual({
      ok: false,
      error: "Could not send message to agent",
    });
  });

  it("routes session-targeted messages via deliver or session id", async () => {
    const deps = createSystemDeps();
    const sessionsPayload = JSON.stringify({
      sessions: [
        {
          key: "agent:main:telegram:direct:1050",
          sessionId: "tg-session",
          updatedAt: 10,
        },
        { key: "agent:main:main", sessionId: "main-session", updatedAt: 9 },
        { key: "agent:main:hook:x", sessionId: "", updatedAt: 8 },
        {
          key: "agent:main:telegram:work:direct:2020",
          sessionId: "tg-account-session",
          updatedAt: 7,
        },
        {
          key: "agent:scout:telegram:direct:3030",
          sessionId: "scout-session",
          updatedAt: 6,
        },
      ],
    });
    deps.clawCmd.mockImplementation(async (command) => {
      if (command === "sessions --json --all-agents --limit all") {
        return { ok: true, stdout: sessionsPayload };
      }
      return { ok: true, stdout: "sent" };
    });
    const app = createApp(deps);

    const deliverRes = await request(app).post("/api/agent/message").send({
      message: "reply here",
      sessionKey: "agent:main:telegram:direct:1050",
    });
    expect(deliverRes.status).toBe(200);
    expect(deps.clawCmd).toHaveBeenCalledWith(
      `agent --agent main --message 'reply here' --deliver --reply-channel 'telegram' --reply-to '1050'`,
      { quiet: true },
    );

    const sessionIdRes = await request(app).post("/api/agent/message").send({
      message: "to main",
      sessionKey: "agent:main:main",
    });
    expect(sessionIdRes.status).toBe(200);
    expect(deps.clawCmd).toHaveBeenCalledWith(
      `agent --agent main --message 'to main' --session-id 'main-session'`,
      { quiet: true },
    );

    const bareRes = await request(app).post("/api/agent/message").send({
      message: "plain",
      sessionKey: "agent:main:hook:x",
    });
    expect(bareRes.status).toBe(200);
    expect(deps.clawCmd).toHaveBeenCalledWith(
      `agent --agent main --message 'plain'`,
      { quiet: true },
    );

    // Account-scoped DM keys deliver through that account (`--reply-account`).
    const accountRes = await request(app).post("/api/agent/message").send({
      message: "via work account",
      sessionKey: "agent:main:telegram:work:direct:2020",
    });
    expect(accountRes.status).toBe(200);
    expect(deps.clawCmd).toHaveBeenCalledWith(
      `agent --agent main --message 'via work account' --deliver --reply-channel 'telegram' --reply-to '2020' --reply-account 'work'`,
      { quiet: true },
    );

    // A non-main agent's session runs under THAT agent: the deliver path
    // carries no sessionKey, so a hardcoded main would execute the wrong
    // agent and deliver its answer into the other agent's chat.
    const scoutRes = await request(app).post("/api/agent/message").send({
      message: "for scout",
      sessionKey: "agent:scout:telegram:direct:3030",
    });
    expect(scoutRes.status).toBe(200);
    expect(deps.clawCmd).toHaveBeenCalledWith(
      `agent --agent 'scout' --message 'for scout' --deliver --reply-channel 'telegram' --reply-to '3030'`,
      { quiet: true },
    );
  });

  it("rejects messages for unknown sessions and failed session lookups", async () => {
    const deps = createSystemDeps();
    deps.clawCmd.mockImplementation(async (command) => {
      if (command === "sessions --json --all-agents --limit all") {
        return { ok: true, stdout: JSON.stringify({ sessions: [] }) };
      }
      return { ok: true, stdout: "" };
    });
    const app = createApp(deps);

    const unknownRes = await request(app).post("/api/agent/message").send({
      message: "hello",
      sessionKey: "agent:main:missing",
    });
    expect(unknownRes.status).toBe(400);
    expect(unknownRes.body).toEqual({
      ok: false,
      error: "Selected session was not found",
    });

    deps.clawCmd.mockResolvedValue({ ok: false, stderr: "sessions broke" });
    const lookupFailRes = await request(app).post("/api/agent/message").send({
      message: "hello",
      sessionKey: "agent:main:missing",
    });
    expect(lookupFailRes.status).toBe(502);
    expect(lookupFailRes.body).toEqual({ ok: false, error: "sessions broke" });
  });

  it("returns the plain dashboard when not onboarded", async () => {
    const deps = createSystemDeps();
    deps.isOnboarded.mockReturnValue(false);
    const app = createApp(deps);

    const res = await request(app).get("/api/gateway/dashboard");

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: false, url: "/openclaw" });
    expect(deps.clawCmd).not.toHaveBeenCalled();
  });

  it("strips wrapping quotes from configured dashboard tokens", async () => {
    const previousEnvToken = process.env.OPENCLAW_GATEWAY_TOKEN;
    delete process.env.OPENCLAW_GATEWAY_TOKEN;
    try {
      const deps = createSystemDeps();
      deps.fs.readFileSync.mockImplementation((filePath) => {
        if (String(filePath).endsWith("openclaw.json")) {
          return JSON.stringify({
            gateway: { auth: { token: '"quoted-token"' } },
          });
        }
        throw new Error("unexpected file");
      });
      const app = createApp(deps);

      const res = await request(app).get("/api/gateway/dashboard");

      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        ok: true,
        url: "/openclaw/#token=quoted-token",
        source: "config",
      });
    } finally {
      if (previousEnvToken === undefined) delete process.env.OPENCLAW_GATEWAY_TOKEN;
      else process.env.OPENCLAW_GATEWAY_TOKEN = previousEnvToken;
    }
  }, 30000);

  it("falls back to the CLI when a configured env ref cannot be resolved", async () => {
    const previousEnvToken = process.env.ALPHACLAW_TEST_UNSET_TOKEN;
    delete process.env.ALPHACLAW_TEST_UNSET_TOKEN;
    try {
      const deps = createSystemDeps();
      deps.readEnvFile.mockReturnValue([
        { key: "  ", value: "ignored empty key" },
        { key: "SOME_OTHER_VAR", value: '"quoted-env-value"' },
      ]);
      deps.fs.readFileSync.mockImplementation((filePath) => {
        if (String(filePath).endsWith("openclaw.json")) {
          return JSON.stringify({
            gateway: { auth: { token: "${ALPHACLAW_TEST_UNSET_TOKEN}" } },
          });
        }
        throw new Error("unexpected file");
      });
      deps.clawCmd.mockResolvedValue({
        ok: true,
        stdout: "Dashboard URL: http://127.0.0.1:18789/",
      });
      const app = createApp(deps);

      const res = await request(app).get("/api/gateway/dashboard");

      expect(res.status).toBe(200);
      expect(res.body).toEqual({ ok: true, url: "/openclaw", needsAuth: true });
      expect(deps.clawCmd).toHaveBeenCalledWith("dashboard --no-open");
    } finally {
      if (previousEnvToken === undefined) {
        delete process.env.ALPHACLAW_TEST_UNSET_TOKEN;
      } else {
        process.env.ALPHACLAW_TEST_UNSET_TOKEN = previousEnvToken;
      }
    }
  }, 30000);

  it("marks the dashboard as needing auth when the CLI fails", async () => {
    const previousEnvToken = process.env.OPENCLAW_GATEWAY_TOKEN;
    delete process.env.OPENCLAW_GATEWAY_TOKEN;
    try {
      const deps = createSystemDeps();
      deps.clawCmd.mockResolvedValue({ ok: false, stdout: "", stderr: "boom" });
      const app = createApp(deps);

      const res = await request(app).get("/api/gateway/dashboard");

      expect(res.status).toBe(200);
      expect(res.body).toEqual({ ok: true, url: "/openclaw", needsAuth: true });
    } finally {
      if (previousEnvToken === undefined) delete process.env.OPENCLAW_GATEWAY_TOKEN;
      else process.env.OPENCLAW_GATEWAY_TOKEN = previousEnvToken;
    }
  }, 30000);

  it("keeps raw CLI dashboard tokens that fail URI decoding", async () => {
    const previousEnvToken = process.env.OPENCLAW_GATEWAY_TOKEN;
    delete process.env.OPENCLAW_GATEWAY_TOKEN;
    try {
      const deps = createSystemDeps();
      deps.clawCmd.mockResolvedValue({
        ok: true,
        stdout: "Dashboard URL: http://127.0.0.1:18789/#token=%E0%A4",
      });
      const app = createApp(deps);

      const res = await request(app).get("/api/gateway/dashboard");

      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        ok: true,
        url: `/openclaw/#token=${encodeURIComponent("%E0%A4")}`,
      });
    } finally {
      if (previousEnvToken === undefined) delete process.env.OPENCLAW_GATEWAY_TOKEN;
      else process.env.OPENCLAW_GATEWAY_TOKEN = previousEnvToken;
    }
  }, 30000);

  it("runs an async restart as a streamed operation with human step labels", async () => {
    const { setBootPhase, getBootPhase } = require("../../lib/server/boot-phase");
    // A stale failed boot phase must be cleared by a verified restart.
    setBootPhase("failed", { error: new Error("boot exploded") });
    const deps = createSystemDeps();
    deps.restartRequiredState.beginRestart = vi.fn(() => ({
      operationId: "op-1",
      reasonsSnapshot: [],
    }));
    deps.restartRequiredState.updateRestartOperation = vi.fn();
    deps.restartRequiredState.completeRestart = vi.fn();
    deps.operationEvents = {
      createOperation: vi.fn(() => ({ operationId: "op-1" })),
      publish: vi.fn(),
      complete: vi.fn(),
      fail: vi.fn(),
    };
    deps.watchdog = {
      getStatus: vi.fn(() => ({ lifecycle: "running" })),
      onExpectedRestart: vi.fn(),
      onExpectedRestartSettled: vi.fn(),
    };
    let releaseCalled = false;
    deps.gatewayLifecycleLock = {
      tryAcquire: vi.fn(() => () => {
        releaseCalled = true;
      }),
      getActiveOperation: vi.fn(() => null),
    };
    let resolveRestart;
    deps.restartGateway = vi.fn(({ onStep }) => {
      onStep({ step: "box_lock", status: "done" });
      onStep({ step: "stopping", status: "running" });
      return new Promise((resolve) => {
        resolveRestart = () => resolve({ durationMs: 1234 });
      });
    });
    const app = createApp(deps);

    const res = await request(app).post("/api/gateway/restart?async=1").send({ when: "now" });
    expect(res.status).toBe(202);
    expect(res.body).toMatchObject({ ok: true, operationId: "op-1" });
    expect(deps.operationEvents.createOperation).toHaveBeenCalledWith({
      type: "gateway_restart",
      operationId: "op-1",
    });
    // Steps stream with public labels, never bare internal ids.
    expect(deps.operationEvents.publish).toHaveBeenCalledWith("op-1", {
      event: "step",
      data: expect.objectContaining({
        name: "stopping",
        label: "Stopping gateway",
        status: "running",
      }),
    });
    expect(deps.watchdog.onExpectedRestart).toHaveBeenCalled();
    expect(deps.watchdog.onExpectedRestartSettled).not.toHaveBeenCalled();

    resolveRestart();
    await new Promise((resolve) => setImmediate(resolve));
    expect(deps.restartRequiredState.completeRestart).toHaveBeenCalledWith(
      expect.objectContaining({
        operationId: "op-1",
        ok: true,
        durationMs: 1234,
      }),
    );
    expect(deps.operationEvents.complete).toHaveBeenCalledWith(
      "op-1",
      expect.objectContaining({
        ok: true,
        durationMs: 1234,
      }),
    );
    expect(releaseCalled).toBe(true);
    // The watchdog's expected-restart window closes the moment the operation
    // settles — a dead gateway must not sit suppressed until lease expiry.
    expect(deps.watchdog.onExpectedRestartSettled).toHaveBeenCalledTimes(1);
    // A verified-ready gateway supersedes a failed boot: the boot_failed
    // headline's own Retry action must be able to clear it.
    expect(getBootPhase().phase).toBe("ready");
  });

  it("attaches concurrent restart requests to the active operation", async () => {
    const deps = createSystemDeps();
    deps.restartRequiredState.beginRestart = vi.fn(() => ({
      operationId: "op-2",
      reasonsSnapshot: [],
    }));
    deps.restartRequiredState.completeRestart = vi.fn();
    let resolveRestart;
    deps.restartGateway = vi.fn(
      () =>
        new Promise((resolve) => {
          resolveRestart = () => resolve({ durationMs: 5 });
        }),
    );
    const app = createApp(deps);

    const first = request(app).post("/api/gateway/restart?async=1").send({ when: "now" });
    const firstRes = await first;
    expect(firstRes.status).toBe(202);

    const second = await request(app).post("/api/gateway/restart?async=1").send({ when: "now" });
    expect(second.status).toBe(202);
    expect(second.body).toMatchObject({
      ok: true,
      attached: true,
      operationId: "op-2",
    });
    expect(deps.restartGateway).toHaveBeenCalledTimes(1);
    resolveRestart();
  });

  it("Restart now: expedites only the running restart; the ladder sees it through shouldExpedite (ALPH-17 PR 5)", async () => {
    const deps = createSystemDeps();
    deps.restartRequiredState.beginRestart = vi.fn(() => ({ operationId: "op-now", reasonsSnapshot: [] }));
    deps.restartRequiredState.completeRestart = vi.fn();
    let resolveRestart;
    let options = null;
    deps.restartGateway = vi.fn((opts) => {
      options = opts;
      return new Promise((resolve) => {
        resolveRestart = () => resolve({ durationMs: 5 });
      });
    });
    const app = createApp(deps);

    const idle = await request(app).post("/api/gateway/restart/expedite").send({ operationId: "op-now" });
    expect(idle.status).toBe(409);
    expect(idle.body.code).toBe("no_matching_restart");

    expect((await request(app).post("/api/gateway/restart?async=1").send({ when: "now" })).status).toBe(202);
    await vi.waitFor(() => expect(deps.restartGateway).toHaveBeenCalledTimes(1));
    expect(options.source).toBe("api:restart");
    expect(options.shouldExpedite()).toBe(false);

    const wrong = await request(app).post("/api/gateway/restart/expedite").send({ operationId: "op-other" });
    expect(wrong.status).toBe(409);
    expect(options.shouldExpedite()).toBe(false);

    const log = vi.spyOn(console, "log");
    const ok = await request(app).post("/api/gateway/restart/expedite").send({ operationId: "op-now" });
    expect(ok.status).toBe(200);
    expect(ok.body).toEqual({ ok: true, operationId: "op-now" });
    expect(options.shouldExpedite()).toBe(true);
    expect(log.mock.calls.map(([line]) => String(line))).toContainEqual(expect.stringMatching(/^\[alphaclaw\] restart op=op-now expedite requested=true actor=/));
    resolveRestart();
  });

  describe("Restart at <time>: the scheduled restart (ALPH-39)", () => {
    const kHourMs = 60 * 60 * 1000;
    const makeScheduleTimers = (clock) => {
      const timers = [];
      return {
        injected: {
          now: () => clock.nowMs,
          setTimer: (fn, ms) => {
            const timer = { fn, ms, cleared: false, fired: false };
            timers.push(timer);
            return timer;
          },
          clearTimer: (timer) => {
            if (timer) timer.cleared = true;
          },
        },
        live: () => timers.filter((t) => !t.cleared && !t.fired),
        fireNext: () => {
          const [timer] = timers.filter((t) => !t.cleared && !t.fired);
          timer.fired = true;
          timer.fn();
        },
      };
    };

    it("validates and stores one schedule, shows it on /api/restart-status, and runs the restart path with source api:scheduled_restart when due", async () => {
      const clock = { nowMs: Date.now() };
      const scheduleTimers = makeScheduleTimers(clock);
      const deps = createSystemDeps();
      const store = withRealRestartStore(deps);
      deps.restartScheduleTimers = scheduleTimers.injected;
      deps.watchdog = { getStatus: vi.fn(() => ({})), recordOperationEvent: vi.fn() };
      let options = null;
      deps.restartGateway = vi.fn(async (opts) => {
        options = opts;
        return { durationMs: 5 };
      });
      const app = createApp(deps);
      const at = clock.nowMs + 3 * kHourMs;
      const iso = new Date(at).toISOString();

      const nothingPending = await request(app).post("/api/gateway/restart/schedule").send({ at: iso });
      expect(nothingPending.status).toBe(409);
      expect(nothingPending.body.code).toBe("no_restart_required");

      store.markRequired("env_vars_changed");
      for (const [value, code] of [
        ["not a time", "invalid_time"],
        [new Date(clock.nowMs - 60_000).toISOString(), "time_in_past"],
        [new Date(clock.nowMs + 8 * 24 * kHourMs).toISOString(), "time_too_far"],
      ]) {
        const refused = await request(app).post("/api/gateway/restart/schedule").send({ at: value });
        expect(refused.status).toBe(400);
        expect(refused.body).toEqual(expect.objectContaining({ ok: false, code }));
      }

      const scheduled = await request(app).post("/api/gateway/restart/schedule").send({ at: iso });
      expect(scheduled.status).toBe(200);
      expect(scheduled.body).toEqual({ ok: true, schedule: { at, createdAt: expect.any(Number) } });
      const status = await request(app).get("/api/restart-status");
      expect(status.body.schedule).toEqual({ at, createdAt: expect.any(Number) });
      expect(status.body.reasons).toEqual([
        expect.objectContaining({ code: "env_vars_changed", since: expect.any(Number) }),
      ]);
      expect(scheduleTimers.live().map((t) => t.ms)).toEqual([3 * kHourMs]);
      expect(deps.restartGateway).not.toHaveBeenCalled();

      clock.nowMs = at;
      scheduleTimers.fireNext();
      await vi.waitFor(() => expect(deps.restartGateway).toHaveBeenCalledTimes(1));
      expect(options.source).toBe("api:scheduled_restart");
      expect(options.opId).toEqual(expect.any(String));
      expect(options.reason).toBe(`actor=scheduler scheduled_for=${iso}`);
      await vi.waitFor(() =>
        expect(deps.watchdog.recordOperationEvent).toHaveBeenCalledWith(
          expect.objectContaining({
            kind: "gateway_restart",
            status: "ok",
            details: expect.objectContaining({ operationId: options.opId, restartSource: "api:scheduled_restart", trigger: "scheduled" }),
          }),
        ),
      );
      const after = await request(app).get("/api/restart-status");
      expect(after.body.schedule).toBeNull();
      expect(after.body.restartRequired).toBe(false);
      expect(after.body.lastOperation).toEqual(expect.objectContaining({ operationId: options.opId, status: "succeeded" }));
    });

    it("a refused scheduled start retries instead of restarting over another operation, and DELETE cancels the schedule", async () => {
      const clock = { nowMs: Date.now() };
      const scheduleTimers = makeScheduleTimers(clock);
      const deps = createSystemDeps();
      const store = withRealRestartStore(deps);
      deps.restartScheduleTimers = scheduleTimers.injected;
      deps.watchdog = { getStatus: vi.fn(() => ({ replacementPending: { pid: 1 } })), recordOperationEvent: vi.fn() };
      const app = createApp(deps);
      store.markRequired("config_file_edited");
      const at = clock.nowMs + kHourMs;
      expect((await request(app).post("/api/gateway/restart/schedule").send({ at: new Date(at).toISOString() })).status).toBe(200);

      clock.nowMs = at;
      scheduleTimers.fireNext();
      expect(deps.restartGateway).not.toHaveBeenCalled();
      expect(store.getRestartSchedule()).toEqual(expect.objectContaining({ at }));
      expect(scheduleTimers.live().map((t) => t.ms)).toEqual([60_000]);

      const cancelled = await request(app).delete("/api/gateway/restart/schedule");
      expect(cancelled.status).toBe(200);
      expect(cancelled.body).toMatchObject({ ok: true, cancelled: true, schedule: null, status: "cancelled" });
      expect(scheduleTimers.live()).toEqual([]);
      const status = await request(app).get("/api/restart-status");
      expect(status.body.schedule).toBeNull();
      expect(status.body.restartRequired).toBe(true);
    });
  });

  describe("a restart the owner's attested relay thread asked for (GST-2323 PR2)", () => {
    it("runs the restart path with the relay source, joins a restart already running and refuses during an upgrade", async () => {
      const deps = createSystemDeps();
      withRealRestartStore(deps);
      deps.watchdog = { getStatus: vi.fn(() => ({})), recordOperationEvent: vi.fn() };
      let options = null;
      let release = null;
      deps.restartGateway = vi.fn((opts) => {
        options = opts;
        return new Promise((resolve) => {
          release = () => resolve({ durationMs: 5 });
        });
      });
      const app = express();
      app.use(express.json());
      const { requestGatewayRestart } = registerSystemRoutes({ app, agentSessionsCacheTtlMs: 0, ...deps });
      const started = await requestGatewayRestart({ actor: "relay", source: "relay:TEST-1", reason: "relay_message=501", when: "now" });
      expect(started).toMatchObject({ operationId: expect.any(String), status: "started" });
      await vi.waitFor(() => expect(deps.restartGateway).toHaveBeenCalledTimes(1));
      expect(options).toEqual(expect.objectContaining({ source: "relay:TEST-1", reason: "actor=relay relay_message=501", opId: started.operationId }));
      expect(await requestGatewayRestart({ actor: "relay", source: "relay:TEST-2", reason: "relay_message=502", when: "now" })).toMatchObject({ operationId: started.operationId, attached: true });
      release();
      await vi.waitFor(() =>
        expect(deps.watchdog.recordOperationEvent).toHaveBeenCalledWith(
          expect.objectContaining({ kind: "gateway_restart", status: "ok", details: expect.objectContaining({ operationId: started.operationId, restartSource: "relay:TEST-1" }) }),
        ),
      );
      expect(deps.restartGateway).toHaveBeenCalledTimes(1);
      deps.isOnboarded = () => false;
      const notOnboarded = await registerSystemRoutes({ app: express(), agentSessionsCacheTtlMs: 0, ...deps }).requestGatewayRestart({ actor: "relay", source: "relay:TEST-1", reason: "x" });
      expect(notOnboarded.refusal).toEqual(expect.objectContaining({ statusCode: 400, body: expect.objectContaining({ code: "not_onboarded" }) }));
    });
  });

  const createQueuedRestartHarness = () => {
    const { createGatewayLifecycleLock } = require("../../lib/server/gateway-lifecycle-lock");
    const deps = createSystemDeps();
    deps.gatewayLifecycleLock = createGatewayLifecycleLock({ leaseMs: 60_000 });
    deps.operationEvents = {
      createOperation: vi.fn(),
      publish: vi.fn(),
      complete: vi.fn(),
      fail: vi.fn(),
    };
    deps.restartRequiredState.beginRestart = vi.fn(() => ({ operationId: "op-queued" }));
    deps.restartRequiredState.completeRestart = vi.fn();
    deps.restartRequiredState.updateRestartOperation = vi.fn();
    deps.restartRequiredState.getActiveRestartOperation = vi.fn(() => null);
    deps.watchdog = {
      getStatus: vi.fn(() => ({ lifecycle: "running" })),
      onExpectedRestart: vi.fn(),
      onExpectedRestartSettled: vi.fn(),
      recordOperationEvent: vi.fn(),
    };
    deps.restartGateway = vi.fn(async () => ({ durationMs: 10, downtimeMs: 5 }));
    const app = createApp(deps);
    const stepEvents = () =>
      deps.operationEvents.publish.mock.calls
        .filter(([, evt]) => evt?.event === "step")
        .map(([, evt]) => `${evt.data.name}:${evt.data.status}`);
    const send = (path, body = { when: "now" }) =>
      new Promise((resolve, reject) => {
        request(app)
          .post(path)
          .send(body)
          .end((err, res) => (err ? reject(err) : resolve(res)));
      });
    return { deps, app, stepEvents, send };
  };

  it("re-validates lease ownership AFTER acquiring the lifecycle lock (sync 409, ledger 'skipped')", async () => {
    const h = createQueuedRestartHarness();
    const acquire = h.deps.gatewayLifecycleLock.tryAcquire;
    vi.spyOn(h.deps.gatewayLifecycleLock, "tryAcquire").mockImplementationOnce((...args) => {
      const release = acquire(...args);
      release();
      return release;
    });
    const res = await h.send("/api/gateway/restart");
    expect(res.status).toBe(409);
    expect(res.body.code).toBe("lease_expired");
    expect(res.body.hint).toBeTruthy();
    expect(h.deps.restartGateway).not.toHaveBeenCalled();
    expect(h.deps.watchdog.onExpectedRestart).not.toHaveBeenCalled();
    // A refusal never opened the expected-restart window, so it must not
    // "settle" one either (that would fire an operation_end health probe).
    expect(h.deps.watchdog.onExpectedRestartSettled).not.toHaveBeenCalled();
    // UI: terminal event carrying the blocker code + hint.
    expect(h.deps.operationEvents.fail).toHaveBeenCalledWith(
      "op-queued",
      expect.objectContaining({ code: "lease_expired", hint: expect.any(String) }),
    );
    // Record closes not-ok; ledger books a SKIP, never a failed restart.
    expect(h.deps.restartRequiredState.completeRestart).toHaveBeenCalledWith(
      expect.objectContaining({ operationId: "op-queued", ok: false, code: "lease_expired" }),
    );
    expect(h.deps.restartRequiredState.markRestartComplete).toHaveBeenCalled();
    expect(h.deps.watchdog.recordOperationEvent).toHaveBeenCalledWith({
      kind: "gateway_restart",
      status: "skipped",
      details: { operationId: "op-queued", restartSource: "api:restart", trigger: "manual", reason: "lease_expired" },
    });
    expect(h.deps.watchdog.recordOperationEvent).not.toHaveBeenCalledWith(
      expect.objectContaining({ status: "failed" }),
    );
    expect(h.stepEvents()).toEqual([]);
    // The lock was released: a later restart proceeds normally.
    const next = await h.send("/api/gateway/restart");
    expect(next.status).toBe(200);
    expect(h.deps.restartGateway).toHaveBeenCalledTimes(1);
  });

  it("async callers receive immediate busy refusal without recording or queuing a restart", async () => {
    const h = createQueuedRestartHarness();
    // A repair holds the lock (boot itself is refused up front now).
    const releaseBoot = await h.deps.gatewayLifecycleLock.acquire("repair");
    const res = await h.send("/api/gateway/restart?async=1");
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ ok: false, code: "operation_in_progress" });
    expect(h.deps.restartRequiredState.beginRestart).not.toHaveBeenCalled();
    expect(h.stepEvents()).toEqual([]);
    releaseBoot();
    await new Promise((resolve) => setImmediate(resolve));
    expect(h.deps.operationEvents.fail).not.toHaveBeenCalled();
    expect(h.deps.restartGateway).not.toHaveBeenCalled();
    expect((await h.send("/api/gateway/restart")).status).toBe(200);
  });

  it("an uncontended restart emits no waiting_for_lock step and runs straight through", async () => {
    const h = createQueuedRestartHarness();
    const res = await h.send("/api/gateway/restart");
    expect(res.status).toBe(200);
    expect(h.deps.restartGateway).toHaveBeenCalledTimes(1);
    expect(h.stepEvents().some((s) => s.startsWith("waiting_for_lock"))).toBe(false);
    expect(h.deps.operationEvents.fail).not.toHaveBeenCalled();
    expect(h.deps.watchdog.recordOperationEvent).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "gateway_restart", status: "ok" }),
    );
  });

  it.each(["replacementPending", "recoveryPending", "operationInProgress"])(
    "refuses another restart while %s owns relaunch progress even without a lock holder", async (field) => {
      const h = createQueuedRestartHarness();
      h.deps.watchdog.getStatus.mockReturnValue({ lifecycle: "restarting", [field]: field === "operationInProgress" ? true : { id: "current" } });
      const res = await h.send("/api/gateway/restart?async=1");
      expect(res.status).toBe(409);
      expect(res.body.code).toBe("operation_in_progress");
      expect(h.deps.restartGateway).not.toHaveBeenCalled();
      expect(h.deps.restartRequiredState.beginRestart).not.toHaveBeenCalled();
      h.deps.watchdog.getStatus.mockReturnValue({ lifecycle: "running" });
      expect((await h.send("/api/gateway/restart")).status).toBe(200);
    });

  it("repeated requests while another operation owns the gateway are independently refused without stale queue authority", async () => {
    const h = createQueuedRestartHarness();
    // A repair holds the lock (boot itself is refused up front now).
    const releaseBoot = await h.deps.gatewayLifecycleLock.acquire("repair");
    const [r1, r2] = await Promise.all([h.send("/api/gateway/restart"), h.send("/api/gateway/restart")]);
    releaseBoot();
    expect(r1.status).toBe(409);
    expect(r1.body.code).toBe("operation_in_progress");
    expect(r2.status).toBe(409);
    expect(r2.body).toMatchObject({ ok: false, code: "operation_in_progress" });
    expect(r2.body.attached).toBeUndefined();
    expect(h.deps.restartGateway).not.toHaveBeenCalled();
    expect(h.deps.restartRequiredState.beginRestart).not.toHaveBeenCalled();
    expect(h.stepEvents()).toEqual([]);
  });

  it("while boot holds the lifecycle lock a manual restart is refused up front (409 booting) instead of queued", async () => {
    const h = createQueuedRestartHarness();
    const releaseBoot = await h.deps.gatewayLifecycleLock.acquire("boot");
    const res = await h.send("/api/gateway/restart");
    expect(res.status).toBe(409);
    expect(res.body.code).toBe("booting");
    expect(res.body.hint).toBeTruthy();
    // Nothing was admitted: no record, no operation, no waiting step.
    expect(h.deps.restartRequiredState.beginRestart).not.toHaveBeenCalled();
    expect(h.deps.operationEvents.createOperation).not.toHaveBeenCalled();
    expect(h.stepEvents()).toEqual([]);
    releaseBoot();
    // Boot over: the same request proceeds.
    const next = await h.send("/api/gateway/restart");
    expect(next.status).toBe(200);
    expect(h.deps.restartGateway).toHaveBeenCalledTimes(1);
  });

  it("while a required plugin holds the gateway a restart is refused up front (409 required_plugins_hold) with the plugin and the fix", async () => {
    const h = createQueuedRestartHarness();
    let held = true;
    h.deps.readRequiredPluginsHold = () => (held ? {
      ok: false,
      code: "required_plugins_hold",
      error: "The gateway is held because a required plugin is not loaded: guard-a (not_loaded).",
      ids: ["guard-a"],
      fix: "A person fixes the plugin (or its openclaw.json entry), or presses Retry on the setup page.",
      recovery: "Ask a human.",
      sideEffects: "none",
      doc: "docs/designs/required-plugins.md#hold",
    } : null);
    const app = createApp(h.deps);
    const res = await request(app).post("/api/gateway/restart").send({ when: "now" });
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ ok: false, code: "required_plugins_hold", ids: ["guard-a"], recovery: "Ask a human." });
    expect(h.deps.restartGateway).not.toHaveBeenCalled();
    expect(h.deps.restartRequiredState.beginRestart).not.toHaveBeenCalled();
    held = false;
    const next = await request(app).post("/api/gateway/restart").send({ when: "now" });
    expect(next.status).toBe(200);
    expect(h.deps.restartGateway).toHaveBeenCalledTimes(1);
  });

  it("every lifecycle-lock kind acquired anywhere in lib/server has a badge label (never the 'Working…' fallback)", async () => {
    const fs = require("fs");
    const path = require("path");
    const libDir = path.join(__dirname, "..", "..", "lib");
    const kinds = new Set();
    const scan = (file) => {
      const src = fs.readFileSync(file, "utf8");
      // Direct lock calls plus the known wrappers (acquireLock / runLocked /
      // acquireLifecycleLock) — a new wrapper name must be added here.
      for (const m of src.matchAll(/(?:acquire|tryAcquire|acquireLock|acquireLifecycleLock|runLocked)\(\s*"([a-z_]+)"/g)) {
        kinds.add(m[1]);
      }
    };
    const walk = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.name.endsWith(".js")) scan(full);
      }
    };
    scan(path.join(libDir, "server.js"));
    walk(path.join(libDir, "server"));
    kinds.delete("boot"); // expressed through bootPhase, never the badge
    // The enumeration itself is pinned: these kinds must all be discovered.
    for (const expected of ["restart", "repair", "crash_restart", "medic", "memory_mitigation", "autotune_resize", "env_sync", "autotune_settings", "autotune_reapply", "config_retry", "native_notification", "team_transition", "structural_repair"]) {
      expect(kinds.has(expected), expected).toBe(true);
    }
    for (const kind of kinds) {
      const deps = createSystemDeps();
      deps.gatewayLifecycleLock = {
        acquire: vi.fn(),
        getActiveOperation: vi.fn(() => ({ kind, startedAt: 1 })),
      };
      const app = createApp(deps);
      const res = await request(app).get("/api/status");
      expect(res.body.state.operation?.label, kind).toBeTruthy();
      expect(res.body.state.operation.label, kind).not.toBe("Working…");
    }
  });

  it("restarts normally with no lifecycle operation in flight", async () => {
    const deps = createSystemDeps();
    deps.restartRequiredState.beginRestart = vi.fn(() => ({
      operationId: "op-hold-free",
      reasonsSnapshot: [],
    }));
    deps.restartRequiredState.completeRestart = vi.fn();
    deps.restartGateway = vi.fn(async () => ({ durationMs: 5 }));
    const app = createApp(deps);

    const res = await request(app).post("/api/gateway/restart").send({ when: "now" });
    expect(res.status).toBe(200);
    expect(res.body).toEqual(
      expect.objectContaining({ ok: true, operationId: "op-hold-free" }),
    );
    expect(deps.restartGateway).toHaveBeenCalledTimes(1);
  });

  it("surfaces redacted failure evidence when a restart never becomes ready", async () => {
    const deps = createSystemDeps();
    deps.restartRequiredState.beginRestart = vi.fn(() => ({
      operationId: "op-3",
      reasonsSnapshot: [],
    }));
    deps.restartRequiredState.completeRestart = vi.fn();
    deps.operationEvents = {
      createOperation: vi.fn(),
      publish: vi.fn(),
      complete: vi.fn(),
      fail: vi.fn(),
    };
    const previousSecret = process.env.TEST_RESTART_SECRET;
    process.env.TEST_RESTART_SECRET = "super-secret-token";
    try {
      const failure = Object.assign(
        new Error("Gateway did not become ready within 120s"),
        {
          evidence: {
            stderrTail: ["boom with super-secret-token inside", "second line"],
            timeoutMs: 120000,
          },
        },
      );
      deps.restartGateway = vi.fn(async () => {
        throw failure;
      });
      const app = createApp(deps);

      const res = await request(app).post("/api/gateway/restart").send({ when: "now" });
      expect(res.status).toBe(500);
      // The sync body carries the user sentence in `error` and the technical
      // summary in `detail` (same envelope as the SSE failure event).
      expect(res.body.error).toBe("Restart failed.");
      expect(res.body.detail).toContain("did not become ready");
      expect(res.body.evidence).toContain("boom with *** inside");
      expect(res.body.evidence).not.toContain("super-secret-token");
      expect(deps.restartRequiredState.completeRestart).toHaveBeenCalledWith(
        expect.objectContaining({ operationId: "op-3", ok: false }),
      );
      expect(deps.operationEvents.fail).toHaveBeenCalled();

      // The evidence stays retrievable by reference on /api/restart-status.
      deps.restartRequiredState.getLastRestartOperation = vi.fn(() => ({
        operationId: "op-3",
        status: "failed",
      }));
      const statusRes = await request(app).get("/api/restart-status");
      expect(statusRes.body.lastOperation.evidence).toContain("boom with ***");
    } finally {
      if (previousSecret === undefined) delete process.env.TEST_RESTART_SECRET;
      else process.env.TEST_RESTART_SECRET = previousSecret;
    }
  });

  it("reports restart status and surfaces snapshot failures", async () => {
    const deps = createSystemDeps();
    const app = createApp(deps);

    const okRes = await request(app).get("/api/restart-status");
    expect(okRes.status).toBe(200);
    expect(okRes.body).toEqual({
      ok: true,
      restartRequired: false,
      restartInProgress: false,
      gatewayRunning: true,
      reasons: [],
      schedule: null,
      deferredRestart: null,
      capabilities: { canControlRestarts: false },
      activeOperation: null,
      lastOperation: null,
    });

    deps.restartRequiredState.getSnapshot.mockRejectedValueOnce(
      new Error("state store offline"),
    );
    const errRes = await request(app).get("/api/restart-status");
    expect(errRes.status).toBe(500);
    expect(errRes.body).toEqual({ ok: false, error: "state store offline" });
  });

  it("dismisses restart-required state and surfaces failures", async () => {
    const deps = createSystemDeps();
    const app = createApp(deps);

    const okRes = await request(app).post("/api/restart-status/dismiss");
    expect(okRes.status).toBe(200);
    expect(okRes.body).toEqual({
      ok: true,
      restartRequired: false,
      restartInProgress: false,
      gatewayRunning: true,
    });
    expect(deps.restartRequiredState.clearRequired).toHaveBeenCalledTimes(1);

    deps.restartRequiredState.getSnapshot.mockRejectedValueOnce(
      new Error("dismiss failed"),
    );
    const errRes = await request(app).post("/api/restart-status/dismiss");
    expect(errRes.status).toBe(500);
    expect(errRes.body).toEqual({ ok: false, error: "dismiss failed" });
  });

  it("rejects gateway restarts before onboarding and surfaces failures", async () => {
    const deps = createSystemDeps();
    deps.isOnboarded.mockReturnValue(false);
    const app = createApp(deps);

    const notOnboardedRes = await request(app).post("/api/gateway/restart").send({ when: "now" });
    expect(notOnboardedRes.status).toBe(400);
    expect(notOnboardedRes.body).toMatchObject({ ok: false, code: "not_onboarded", error: "Not onboarded", status: 400 });
    expect(deps.restartGateway).not.toHaveBeenCalled();

    deps.isOnboarded.mockReturnValue(true);
    deps.restartGateway.mockRejectedValueOnce(new Error("restart blew up"));
    const failRes = await request(app).post("/api/gateway/restart").send({ when: "now" });
    expect(failRes.status).toBe(500);
    expect(failRes.body).toEqual(
      expect.objectContaining({ ok: false, code: "restart_failed", error: "Restart failed.", detail: "restart blew up" }),
    );
    expect(deps.restartRequiredState.markRestartInProgress).toHaveBeenCalled();
    expect(deps.restartRequiredState.markRestartComplete).toHaveBeenCalled();

    // A snapshot failure after a successful restart also surfaces as a 500.
    deps.restartRequiredState.getSnapshot.mockRejectedValueOnce(
      new Error("snapshot store offline"),
    );
    const snapshotFailRes = await request(app).post("/api/gateway/restart").send({ when: "now" });
    expect(snapshotFailRes.status).toBe(500);
    expect(snapshotFailRes.body).toEqual(
      expect.objectContaining({
      ok: false,
      error: "snapshot store offline",
    }),
    );
  });

  it("returns the failure as a 500 to a synchronous request attached to an in-flight restart", async () => {
    const deps = createSystemDeps();
    deps.restartRequiredState.beginRestart = vi.fn(() => ({
      operationId: "op-attach-fail",
      reasonsSnapshot: [],
    }));
    deps.restartRequiredState.completeRestart = vi.fn();
    let rejectRestart;
    deps.restartGateway = vi.fn(
      () =>
        new Promise((_, reject) => {
          rejectRestart = () => reject(new Error("gateway never came back"));
        }),
    );
    // Raw handlers (not supertest) so the second request deterministically
    // attaches BEFORE the in-flight operation fails.
    const routes = captureRoutes(deps);
    const handler = routes.post.get("/api/gateway/restart");
    const createRes = () => {
      const res = {
        statusCode: 200,
        body: undefined,
        status(code) {
          res.statusCode = code;
          return res;
        },
        json(payload) {
          res.body = payload;
          return res;
        },
      };
      return res;
    };

    const firstRes = createRes();
    await handler({ query: { async: "1" }, body: { when: "now" } }, firstRes);
    expect(firstRes.statusCode).toBe(202);

    // A second synchronous click joins the active restart (never a competing
    // one) and must surface that operation's failure as its own 500.
    const secondRes = createRes();
    const secondPending = handler({ query: {}, body: { when: "now" } }, secondRes);
    rejectRestart();
    await secondPending;

    expect(secondRes.statusCode).toBe(500);
    expect(secondRes.body).toEqual({
      ok: false,
      attached: true,
      operationId: "op-attach-fail",
      code: "restart_failed",
      error: "Restart failed.",
      hint: "Try again, run Repair, or open View logs.",
      phase: "starting",
      detail: "gateway never came back",
    });
    expect(deps.restartGateway).toHaveBeenCalledTimes(1);
  });

  it("pins the legacy gateway field as a pure projection of the reduced state", async () => {
    const { setBootPhase } = require("../../lib/server/boot-phase");
    // The documented compat contract: port-up states -> "running",
    // pre-onboarding -> "not_onboarded", everything else -> "starting".
    const project = (state) => {
      if (state === "not_onboarded") return "not_onboarded";
      return ["running", "degraded", "safe_mode", "flapping"].includes(state)
        ? "running"
        : "starting";
    };
    const cases = [
      {
        expectState: "not_onboarded",
        mutate: (deps) => deps.fs.existsSync.mockReturnValue(false),
      },
      { expectState: "running", mutate: () => {} },
      {
        expectState: "degraded",
        mutate: (deps) => {
          deps.watchdog = { getStatus: () => ({ health: "degraded" }) };
        },
      },
      {
        expectState: "safe_mode",
        mutate: (deps) => {
          deps.watchdog = {
            getStatus: () => ({ health: "healthy", safeMode: true }),
          };
        },
      },
      {
        expectState: "flapping",
        mutate: (deps) => {
          deps.watchdog = { getStatus: () => ({ crashCountInWindow: 2 }) };
        },
      },
      {
        expectState: "down",
        mutate: (deps) => deps.isGatewayRunning.mockResolvedValue(false),
      },
      {
        expectState: "starting",
        mutate: (deps) => {
          deps.isGatewayRunning.mockResolvedValue(false);
          deps.watchdog = { getStatus: () => ({ lifecycle: "restarting" }) };
        },
      },
      { expectState: "boot_failed", boot: ["failed", { error: "boom" }] },
      { expectState: "booting", boot: ["starting_gateway"] },
      {
        expectState: "unknown",
        mutate: (deps) =>
          deps.isGatewayRunning.mockRejectedValue(new Error("probe broke")),
      },
    ];

    for (const testCase of cases) {
      setBootPhase(...(testCase.boot || ["ready"]));
      // Fresh deps + app per case: /api/status serves a shared snapshot with
      // a freshness window, so state changes need a fresh service.
      const deps = createSystemDeps();
      testCase.mutate?.(deps);
      const app = createApp(deps);

      const res = await request(app).get("/api/status");

      expect(res.status).toBe(200);
      expect(res.body.state.state).toBe(testCase.expectState);
      // The legacy field must ALWAYS equal the projection of the reduced
      // state — never an independent computation that can disagree.
      expect(res.body.gateway).toBe(project(testCase.expectState));
    }
    setBootPhase("ready");
  });

  it("maps the lifecycle-lock active operation onto the status badge", async () => {
    const badgeFor = async (active) => {
      const deps = createSystemDeps();
      deps.gatewayLifecycleLock = {
        acquire: vi.fn(),
        getActiveOperation: vi.fn(() => active),
      };
      const app = createApp(deps);
      const res = await request(app).get("/api/status");
      expect(res.status).toBe(200);
      return res.body.state.operation;
    };

    // Boot is expressed through bootPhase, never through the badge.
    expect(await badgeFor({ kind: "boot", startedAt: 111 })).toBeNull();
    expect(await badgeFor({ kind: "repair", startedAt: 222 })).toEqual({
      kind: "repair",
      label: "Repairing",
      startedAt: 222,
    });
    // Unknown kinds still render a generic badge, never a bare internal id.
    expect(await badgeFor({ kind: "compact", startedAt: 333 })).toEqual({
      kind: "compact",
      label: "Working…",
      startedAt: 333,
    });
  });

  it("records watchdog operation events for both restart outcomes", async () => {
    const deps = createSystemDeps();
    deps.restartRequiredState.beginRestart = vi.fn(() => ({
      operationId: "op-ok",
      reasonsSnapshot: [],
    }));
    deps.restartRequiredState.completeRestart = vi.fn();
    deps.watchdog = {
      getStatus: vi.fn(() => ({})),
      onExpectedRestart: vi.fn(),
      onExpectedRestartSettled: vi.fn(),
      recordOperationEvent: vi.fn(),
    };
    deps.restartGateway = vi.fn(async () => ({ durationMs: 900, downtimeMs: 350 }));
    const app = createApp(deps);

    const okRes = await request(app).post("/api/gateway/restart").send({ when: "now" });
    expect(okRes.status).toBe(200);
    expect(deps.watchdog.recordOperationEvent).toHaveBeenCalledWith({
      kind: "gateway_restart",
      status: "ok",
      details: {
        operationId: "op-ok",
        restartSource: "api:restart",
        trigger: "manual",
        durationMs: 900,
        downtimeMs: 350,
        how: null,
        observedExitsCount: 0,
      },
    });

    const previousSecret = process.env.TEST_RESTART_EVENT_SECRET;
    process.env.TEST_RESTART_EVENT_SECRET = "hush-hush-value";
    try {
      deps.restartRequiredState.beginRestart.mockReturnValue({
        operationId: "op-bad",
        reasonsSnapshot: [],
      });
      deps.restartGateway.mockRejectedValueOnce(
        new Error("bind failed for token hush-hush-value"),
      );

      const failRes = await request(app).post("/api/gateway/restart").send({ when: "now" });
      expect(failRes.status).toBe(500);
      // The failure event carries the REDACTED message, never the secret.
      expect(deps.watchdog.recordOperationEvent).toHaveBeenCalledWith({
        kind: "gateway_restart",
        status: "failed",
        details: {
          operationId: "op-bad",
          restartSource: "api:restart",
          trigger: "manual",
          error: "bind failed for token ***",
          code: "restart_failed",
          phase: "starting",
          signalled: false,
        },
      });
    } finally {
      if (previousSecret === undefined) {
        delete process.env.TEST_RESTART_EVENT_SECRET;
      } else {
        process.env.TEST_RESTART_EVENT_SECRET = previousSecret;
      }
    }
  });

  const failureDeps = ({ operationId, error, notify = vi.fn(async () => ({ ok: true })), admission = { ok: true } } = {}) => {
    const deps = createSystemDeps();
    deps.restartRequiredState.beginRestart = vi.fn(() => ({ operationId, reasonsSnapshot: ["env_vars_changed"] }));
    deps.restartRequiredState.completeRestart = vi.fn();
    deps.restartRequiredState.patchRestartOperation = vi.fn();
    deps.watchdog = {
      getStatus: vi.fn(() => ({})),
      onExpectedRestart: vi.fn(),
      onExpectedRestartSettled: vi.fn(),
      recordOperationEvent: vi.fn(),
      noteRestartFailure: vi.fn(() => ({ admission, recheck: { scheduled: admission.ok, delaysMs: [] } })),
    };
    deps.operationEvents = { createOperation: vi.fn(), publish: vi.fn(), complete: vi.fn(), fail: vi.fn() };
    deps.notify = notify;
    deps.restartGateway = vi.fn(async ({ onStep } = {}) => {
      onStep?.({ step: "stopping", status: "running", detail: { phase: "forcing", graceSeconds: 30 } });
      throw typeof error === "function" ? error() : error;
    });
    return deps;
  };

  it("a stop the ladder could not complete (GatewayStopError stop_failed) is a failed restart: banner kept, one user sentence + hint in the stream, the record and the sync body, ledger row with the code, one important notification", async () => {
    const deps = failureDeps({
      operationId: "op-stop",
      error: new GatewayStopError("stop_failed", "1 gateway process did not exit after SIGKILL (pid 777: alive/state_s)", {
        pids: [776, 777],
        signalled: true,
        stopEvidence: {
          how: null,
          askSkippedReason: "no_lsof",
          observedExits: { helpers: 1, other: [{ pid: 778, cmd: "node trip-reminder-stream.mjs" }] },
          stillRunning: [],
          survivors: [{ pid: 777, verdict: "alive", reason: "state_s", cmd: "node openclaw" }],
          identity: { owner: "managed", rootPid: 776, workerPid: 777, pgid: 776, gateway: [{ pid: 776, cmd: "node openclaw" }, { pid: 777, cmd: "node openclaw" }], helpers: 1, other: [{ pid: 778, cmd: "node trip-reminder-stream.mjs" }] },
        },
        stderrTail: ["gateway: another OpenClaw process owns state-lifecycle"],
      }),
    });
    const app = createApp(deps);

    const res = await request(app).post("/api/gateway/restart").send({ when: "now" });

    // Sync callers see the failure, never a 200 over a gateway that did not
    // restart — with the user sentence (a COUNT, never pids), the class, and
    // the technical detail.
    expect(res.status).toBe(500);
    expect(res.body).toMatchObject({
      ok: false,
      code: "stop_failed",
      error: "1 gateway process did not exit after SIGKILL, so your changes are not live yet.",
      hint: expect.stringContaining("Automatic recovery is checking now"),
      detail: expect.stringContaining("pid 777: alive/state_s"),
      phase: "forcing",
    });
    expect(res.body.evidence).toContain("owns state-lifecycle");
    // The record fails with the class + hint + the stop evidence + the phase
    // (a failed record keeps the reasons snapshot: the banner stays up).
    expect(deps.restartRequiredState.completeRestart).toHaveBeenCalledWith({
      operationId: "op-stop",
      ok: false,
      errorSummary: expect.stringContaining("did not exit after SIGKILL"),
      code: "stop_failed",
      hint: expect.stringContaining("Automatic recovery"),
      how: null,
      budgetMs: null,
      evidenceTail: expect.stringContaining("owns state-lifecycle"),
      stopEvidence: expect.objectContaining({ askSkippedReason: "no_lsof", survivors: [expect.objectContaining({ pid: 777 })] }),
      failedPhase: "forcing",
    });
    // Handoff (bug #137): the watchdog gets the note AFTER the lock release
    // and window settlement, the record is patched with the recovery clause
    // and the stream carries it.
    const order = [];
    deps.watchdog.onExpectedRestartSettled.mock.invocationCallOrder.forEach((n) => order.push(["settled", n]));
    deps.watchdog.noteRestartFailure.mock.invocationCallOrder.forEach((n) => order.push(["note", n]));
    deps.restartRequiredState.completeRestart.mock.invocationCallOrder.forEach((n) => order.push(["record", n]));
    order.sort((a, b) => a[1] - b[1]);
    expect(order.map(([name]) => name)).toEqual(["record", "settled", "note"]);
    expect(deps.watchdog.noteRestartFailure).toHaveBeenCalledWith({
      operationId: "op-stop", code: "stop_failed", phase: "forcing", signalled: true, gatewayDown: true,
    });
    expect(deps.restartRequiredState.patchRestartOperation).toHaveBeenCalledWith({
      operationId: "op-stop", recovery: { status: "will_check", reason: null },
    });
    expect(deps.operationEvents.publish).toHaveBeenCalledWith("op-stop", {
      event: "recovery",
      data: expect.objectContaining({ status: "will_check", text: "Automatic recovery is checking now." }),
    });
    expect(deps.restartRequiredState.markRestartComplete).toHaveBeenCalled();
    // Step stream: structured details ride through untouched, with the
    // server clock on each step.
    expect(deps.operationEvents.publish).toHaveBeenCalledWith("op-stop", {
      event: "step",
      data: expect.objectContaining({
        name: "stopping",
        label: "Stopping gateway",
        status: "running",
        at: expect.any(Number),
        detail: { phase: "forcing", graceSeconds: 30 },
      }),
    });
    expect(deps.operationEvents.complete).not.toHaveBeenCalled();
    expect(deps.operationEvents.fail).toHaveBeenCalledWith(
      "op-stop",
      expect.objectContaining({
        message: "1 gateway process did not exit after SIGKILL, so your changes are not live yet.",
        code: "stop_failed",
        hint: expect.stringContaining("Automatic recovery"),
        phase: "forcing",
      }),
    );
    expect(deps.watchdog.recordOperationEvent).toHaveBeenCalledWith({
      kind: "gateway_restart",
      status: "failed",
      details: expect.objectContaining({ operationId: "op-stop", trigger: "manual", code: "stop_failed" }),
    });
    expect(deps.watchdog.recordOperationEvent).not.toHaveBeenCalledWith(
      expect.objectContaining({ kind: "gateway_restart", status: "ok" }),
    );
    // Important-class notification: house format, the same sentence, the
    // outbox id keyed by operation, NO verbose tag.
    expect(deps.notify).toHaveBeenCalledTimes(1);
    const [message, opts] = deps.notify.mock.calls[0];
    expect(message.split("\n")[0]).toBe("🐺 *AlphaClaw Watchdog*");
    expect(message).toContain("🔴 Gateway restart failed - [View logs](https://setup.example.com/#/watchdog)");
    expect(message).toContain("1 gateway process did not exit after SIGKILL, so your changes are not live yet.");
    // stop_failed never claims the old gateway is still running: the
    // recovery clause from the watchdog's admission is what follows.
    expect(message).toContain("Automatic recovery is checking now.");
    expect(message).not.toContain("still running");
    expect(opts).toEqual({ eventType: "restart_failed", id: "restart-failed-op-stop", operationId: "op-stop" });
    expect(opts.verbose).toBeUndefined();
    expect(deps.watchdog.onExpectedRestartSettled).toHaveBeenCalledTimes(1);
  });

  it("a note the watchdog already settled (filed while it was stopping) keeps that ending on the record, the stream and the notification (Bug C)", async () => {
    const deps = failureDeps({
      operationId: "op-late",
      error: new GatewayStopError("stop_failed", "1 gateway process did not exit after SIGKILL", { pids: [777], signalled: true }),
    });
    deps.watchdog.noteRestartFailure = vi.fn(() => ({
      admission: { ok: true },
      recheck: { scheduled: false, delaysMs: [] },
      settled: { status: "stopped", reason: null },
    }));
    await request(createApp(deps)).post("/api/gateway/restart").send({ when: "now" });
    expect(deps.restartRequiredState.patchRestartOperation).toHaveBeenCalledWith({
      operationId: "op-late", recovery: { status: "stopped", reason: null },
    });
    expect(deps.operationEvents.publish).toHaveBeenCalledWith("op-late", {
      event: "recovery",
      data: expect.objectContaining({ status: "stopped", text: "AlphaClaw stopped before automatic recovery finished." }),
    });
    expect(deps.notify.mock.calls[0][0]).toContain("AlphaClaw stopped before automatic recovery finished.");
    expect(deps.notify.mock.calls[0][0]).not.toContain("checking now");
  });

  it("stop evidence on /api/restart-status is admin-only: members get the record without pids or commands (bug #137)", async () => {
    const record = {
      operationId: "op-ev",
      status: "failed",
      code: "stop_failed",
      failedPhase: "forcing",
      reasonsSnapshot: [],
      stopEvidence: { survivors: { items: [{ pid: 777, cmd: "node openclaw", verdict: "alive" }], omitted: 0 } },
      timeline: [{ at: 1, step: "stopping", status: "running", detail: { phase: "asking" } }],
      timelineOmitted: 2,
      recovered: { by: "watchdog_repair", at: 5, changesLive: true },
    };
    const deps = createSystemDeps();
    deps.restartRequiredState.getLastRestartOperation = vi.fn(() => ({ ...record }));
    const appFor = (role) => {
      const app = express();
      app.use((req, res, next) => { req.alphaclawIdentity = { role }; next(); });
      registerSystemRoutes({ app, agentSessionsCacheTtlMs: 0, ...deps });
      return app;
    };
    const admin = await request(appFor("admin")).get("/api/restart-status");
    expect(admin.body.lastOperation.stopEvidence.survivors.items[0]).toMatchObject({ pid: 777 });
    expect(admin.body.lastOperation.timeline).toHaveLength(1);
    const member = await request(appFor("member")).get("/api/restart-status");
    // The recovery verdict is for everyone; the timeline is operator material.
    expect(member.body.lastOperation).toMatchObject({ operationId: "op-ev", code: "stop_failed", failedPhase: "forcing", recovered: { by: "watchdog_repair", changesLive: true } });
    expect(member.body.lastOperation.stopEvidence).toBeUndefined();
    expect(member.body.lastOperation.timeline).toBeUndefined();
    expect(member.body.lastOperation.timelineOmitted).toBeUndefined();
  });

  it("stop_refused (nothing was signalled) renders its own sentence and hint", async () => {
    const deps = failureDeps({
      operationId: "op-refused",
      error: new GatewayStopError("stop_refused", "Port 18789 is held by a process that is not the gateway (pid 4242)", { listeners: [4242] }),
    });
    const res = await request(createApp(deps)).post("/api/gateway/restart").send({ when: "now" });
    expect(res.status).toBe(500);
    expect(res.body).toMatchObject({
      code: "stop_refused",
      error: "Couldn't safely identify the running gateway, so nothing was stopped and your changes are not live yet.",
      hint: expect.stringContaining("The old gateway is still running"),
    });
    expect(deps.operationEvents.fail).toHaveBeenCalledWith("op-refused", expect.objectContaining({ code: "stop_refused" }));
    // Nothing was signalled: no handoff to the watchdog, the notification
    // says the old gateway is still running.
    expect(deps.watchdog.noteRestartFailure).not.toHaveBeenCalled();
    expect(deps.notify).toHaveBeenCalledTimes(1);
    expect(deps.notify.mock.calls[0][0]).toContain("Nothing was stopped: the previous gateway is still running");
  });

  it("launch_failed appends the last error-shaped gateway line to the user sentence; ready_timeout carries budgetMs; aborted sends no notification", async () => {
    const launch = failureDeps({
      operationId: "op-launch",
      error: new GatewayRestartError("OpenClaw exited before it was ready (code 78)", {
        code: "launch_failed",
        exitCode: 78,
        stderrTail: ["Another gateway (pid 9) already owns this state directory; refusing to run automatic startup migrations", "Error: config invalid: gateway.port must be a number"],
      }),
    });
    const launchRes = await request(createApp(launch)).post("/api/gateway/restart").send({ when: "now" });
    expect(launchRes.status).toBe(500);
    expect(launchRes.body.code).toBe("launch_failed");
    expect(launchRes.body.error).toMatch(/^The old gateway stopped, but OpenClaw didn't start\. .*config invalid/);
    expect(launch.notify).toHaveBeenCalledTimes(1);

    const timeout = failureDeps({
      operationId: "op-timeout",
      error: new GatewayRestartError("OpenClaw did not become ready within 300s", { code: "ready_timeout", budgetMs: 300000, stderrTail: [] }),
    });
    const timeoutRes = await request(createApp(timeout)).post("/api/gateway/restart").send({ when: "now" });
    expect(timeoutRes.body).toMatchObject({ code: "ready_timeout", budgetMs: 300000, error: "OpenClaw started but wasn't ready in time." });
    expect(timeout.operationEvents.fail).toHaveBeenCalledWith("op-timeout", expect.objectContaining({ code: "ready_timeout", budgetMs: 300000 }));
    expect(timeout.restartRequiredState.completeRestart).toHaveBeenCalledWith(expect.objectContaining({ code: "ready_timeout", budgetMs: 300000 }));

    const aborted = failureDeps({
      operationId: "op-aborted",
      error: new GatewayRestartError("Gateway restart aborted by caller before launch", { aborted: true, reason: "aborted_by_caller" }),
    });
    const abortedRes = await request(createApp(aborted)).post("/api/gateway/restart").send({ when: "now" });
    expect(abortedRes.body.code).toBe("aborted");
    expect(aborted.notify).not.toHaveBeenCalled();
  });

  it("a notification failure is logged and never masks the restart outcome", async () => {
    const deps = failureDeps({
      operationId: "op-notify-down",
      error: new GatewayStopError("stop_failed", "the gateway did not exit after SIGKILL (pid 1 still alive)"),
      notify: vi.fn(async () => {
        throw new Error("telegram down");
      }),
    });
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const res = await request(createApp(deps)).post("/api/gateway/restart").send({ when: "now" });
    expect(res.status).toBe(500);
    expect(res.body.code).toBe("stop_failed");
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("restart-failure notification failed: telegram down"));
    expect(deps.watchdog.recordOperationEvent).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "gateway_restart", status: "failed" }),
    );
  });

  // C01: the notification used to call the req-shaped getBaseUrl() with no
  // request from the async tail — a TypeError in production (no link, no
  // notification, an unhandled rejection). The base URL is resolved in the
  // handler and a resolver failure costs only the link.
  it("the failure notification's View-logs link is request-derived; a throwing getBaseUrl drops the link, never the notification", async () => {
    const deps = failureDeps({
      operationId: "op-nolink",
      error: new GatewayStopError("stop_failed", "the gateway did not exit after SIGKILL (pid 1 still alive)"),
    });
    deps.getBaseUrl = vi.fn(() => {
      throw new TypeError("Cannot read properties of undefined (reading 'headers')");
    });
    const res = await request(createApp(deps)).post("/api/gateway/restart").set("x-forwarded-host", "ops.example.net").send({ when: "now" });
    expect(res.status).toBe(500);
    expect(deps.getBaseUrl).toHaveBeenCalledWith(expect.objectContaining({ headers: expect.any(Object) }));
    expect(deps.notify).toHaveBeenCalledTimes(1);
    const [message] = deps.notify.mock.calls[0];
    expect(message).toContain("🔴 Gateway restart failed\n");
    expect(message).not.toContain("[View logs](");
  });

  it("the failure notification's View-logs link honors the request's forwarded host", async () => {
    const deps = failureDeps({
      operationId: "op-fwd",
      error: new GatewayStopError("stop_failed", "the gateway did not exit after SIGKILL (pid 1 still alive)"),
    });
    deps.getBaseUrl = vi.fn((req) => `https://${req.headers["x-forwarded-host"]}`);
    const res = await request(createApp(deps)).post("/api/gateway/restart").set("x-forwarded-host", "ops.example.net").send({ when: "now" });
    expect(res.status).toBe(500);
    const [message] = deps.notify.mock.calls[0];
    expect(message).toContain("[View logs](https://ops.example.net/#/watchdog)");
  });

  describe("failure notification link hardening (X8)", () => {
    const hardenedDeps = ({ operationId, baseUrl }) => {
      const deps = failureDeps({
        operationId,
        error: new GatewayStopError("stop_failed", "the gateway did not exit after SIGKILL (pid 1 still alive)"),
      });
      deps.getBaseUrl = vi.fn(() => baseUrl);
      return deps;
    };
    const kForged = [
      ["whitespace", "https://ops.example.net evil"],
      ["userinfo", "https://user:pw@ops.example.net"],
      ["a path", "https://ops.example.net/phish"],
      ["Markdown delimiters", "https://ops.example.net)[x]("],
    ];
    it.each(kForged)("drops the link (message still delivered) when the request-derived base carries %s", async (_label, baseUrl) => {
      const previous = process.env.ALPHACLAW_SETUP_URL;
      delete process.env.ALPHACLAW_SETUP_URL;
      try {
        const deps = hardenedDeps({ operationId: `op-x8-${_label.replace(/\W+/g, "")}`, baseUrl });
        deps.resolveSetupUrl = vi.fn(() => "");
        const res = await request(createApp(deps)).post("/api/gateway/restart").send({ when: "now" });
        expect(res.status).toBe(500);
        expect(deps.notify).toHaveBeenCalledTimes(1);
        const [message] = deps.notify.mock.calls[0];
        expect(message).toContain("🔴 Gateway restart failed\n");
        expect(message).not.toContain("[View logs](");
        expect(message).not.toContain(baseUrl);
      } finally {
        if (previous === undefined) delete process.env.ALPHACLAW_SETUP_URL;
        else process.env.ALPHACLAW_SETUP_URL = previous;
      }
    });
  });

  it("the failure notification never holds the lifecycle lock or restartInFlight — a slow notify leaves both released when the failure returns", async () => {
    let releaseNotify;
    const notify = vi.fn(() => new Promise((resolve) => { releaseNotify = resolve; }));
    const deps = failureDeps({
      operationId: "op-slow-notify",
      error: new GatewayStopError("stop_failed", "the gateway did not exit after SIGKILL (pid 1 still alive)"),
      notify,
    });
    const release = vi.fn();
    deps.gatewayLifecycleLock = {
      tryAcquire: vi.fn(() => release),
      getActiveOperation: vi.fn(() => null),
    };
    const app = createApp(deps);
    const res = await request(app).post("/api/gateway/restart").send({ when: "now" });
    expect(res.status).toBe(500);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledTimes(1);
    // A second restart is admitted (restartInFlight is clear) while the
    // notification is still pending.
    deps.restartRequiredState.beginRestart.mockReturnValue({ operationId: "op-after", reasonsSnapshot: [] });
    deps.restartGateway.mockResolvedValueOnce({ ok: true, durationMs: 5, downtimeMs: 2 });
    const second = await request(app).post("/api/gateway/restart").send({ when: "now" });
    expect(second.status).toBe(200);
    releaseNotify?.({ ok: true });
  });

  it("a successful restart result carrying ok:true is unchanged: record ok with how, no notification", async () => {
    const deps = failureDeps({ operationId: "op-fine", error: new Error("unused") });
    deps.restartGateway = vi.fn(async () => ({ ok: true, durationMs: 5, downtimeMs: 2, how: "graceful" }));
    const res = await request(createApp(deps)).post("/api/gateway/restart").send({ when: "now" });
    expect(res.status).toBe(200);
    expect(deps.restartRequiredState.completeRestart).toHaveBeenCalledWith(
      expect.objectContaining({ operationId: "op-fine", ok: true, how: "graceful" }),
    );
    expect(deps.operationEvents.complete).toHaveBeenCalledWith("op-fine", { ok: true, durationMs: 5, downtimeMs: 2, how: "graceful" });
    expect(deps.notify).not.toHaveBeenCalled();
  });

  it("a plain GatewayRestartError with no class is restart_failed with the generic sentence (and still notified)", async () => {
    const deps = failureDeps({
      operationId: "op-never-ready",
      error: new GatewayRestartError("Gateway did not become ready within 300s", { stderrTail: ["boot: listen EADDRINUSE"] }),
    });
    const res = await request(createApp(deps)).post("/api/gateway/restart").send({ when: "now" });
    expect(res.status).toBe(500);
    expect(res.body).toMatchObject({ code: "restart_failed", error: "Restart failed." });
    expect(deps.operationEvents.fail).toHaveBeenCalledWith("op-never-ready", expect.objectContaining({ code: "restart_failed" }));
    const failed = deps.watchdog.recordOperationEvent.mock.calls.find(
      ([event]) => event.kind === "gateway_restart" && event.status === "failed",
    );
    expect(failed[0].details.code).toBe("restart_failed");
  });

  it("contract guard: a restart primitive that RESOLVES ok:false (instead of throwing) is recorded as a failure, never as success", async () => {
    // Nothing in gateway.js returns this shape any more (the incumbent
    // verdict throws); if a future restart path regresses to a returned
    // failure, the route must fail loudly rather than clear the banner and
    // record gateway_restart:ok over a gateway that did not restart.
    const deps = createSystemDeps();
    deps.restartRequiredState.beginRestart = vi.fn(() => ({
      operationId: "op-resolved-false",
      reasonsSnapshot: ["env_vars_changed"],
    }));
    deps.restartRequiredState.completeRestart = vi.fn();
    deps.watchdog = {
      getStatus: vi.fn(() => ({})),
      onExpectedRestart: vi.fn(),
      onExpectedRestartSettled: vi.fn(),
      recordOperationEvent: vi.fn(),
    };
    deps.operationEvents = {
      createOperation: vi.fn(),
      publish: vi.fn(),
      complete: vi.fn(),
      fail: vi.fn(),
    };
    deps.notify = vi.fn(async () => ({ ok: true }));
    deps.restartGateway = vi.fn(async () => ({
      ok: false,
      detail: "legacy returned failure",
    }));
    const app = createApp(deps);

    const res = await request(app).post("/api/gateway/restart").send({ when: "now" });

    expect(res.status).toBe(500);
    expect(res.body.detail).toContain("reported failure without throwing");
    expect(res.body.detail).toContain("legacy returned failure");
    expect(deps.restartRequiredState.completeRestart).toHaveBeenCalledWith(
      expect.objectContaining({ operationId: "op-resolved-false", ok: false }),
    );
    expect(deps.operationEvents.complete).not.toHaveBeenCalled();
    expect(deps.operationEvents.fail).toHaveBeenCalledWith(
      "op-resolved-false",
      expect.objectContaining({ code: "restart_failed" }),
    );
    expect(deps.watchdog.recordOperationEvent).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "gateway_restart", status: "failed" }),
    );
    expect(deps.watchdog.recordOperationEvent).not.toHaveBeenCalledWith(
      expect.objectContaining({ kind: "gateway_restart", status: "ok" }),
    );
  });

  it("forwards the active restart operation's real expiresAt to the watchdog", async () => {
    const deps = createSystemDeps();
    deps.restartRequiredState.beginRestart = vi.fn(() => ({
      operationId: "op-lease",
      reasonsSnapshot: [],
    }));
    deps.restartRequiredState.completeRestart = vi.fn();
    const expiresAt = Date.now() + 123456;
    deps.restartRequiredState.getActiveRestartOperation = vi.fn(() => ({
      operationId: "op-lease",
      expiresAt,
    }));
    deps.watchdog = {
      getStatus: vi.fn(() => ({})),
      onExpectedRestart: vi.fn(),
      onExpectedRestartSettled: vi.fn(),
    };
    deps.restartGateway = vi.fn(async () => ({ durationMs: 1 }));
    const app = createApp(deps);

    const res = await request(app).post("/api/gateway/restart").send({ when: "now" });

    expect(res.status).toBe(200);
    // The suppression window forwarded to the watchdog is the operation
    // record's OWN lease, not a value invented by the route.
    expect(deps.watchdog.onExpectedRestart).toHaveBeenCalledWith({ expiresAt, supersedes: "user" });
    expect(deps.watchdog.onExpectedRestartSettled).toHaveBeenCalledTimes(1);
  });
});

// The agent-admin feature toggle mints/removes the bearer token via the REAL
// token-store (it does not take an fsModule), and buildAgentAdminStatus reads
// config + token through the REAL fs — so these tests point OPENCLAW_DIR at a
// throwaway tmpdir and drive real files there, while the mocked deps.fs still
// serves the config-projection write path exactly as the openai-compat test does.
describe("server/routes/system agent-admin feature", () => {
  let tmpDir;

  beforeEach(() => {
    require("../../lib/server/boot-phase").setBootPhase("ready");
    tmpDir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), "alphaclaw-agent-admin-"));
  });

  afterEach(() => {
    nodeFs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const tokenFilePath = () =>
    nodePath.join(tmpDir, ".alphaclaw", "agent-admin-token");

  const writeRealToken = (token = "agent-tok") => {
    nodeFs.mkdirSync(nodePath.dirname(tokenFilePath()), { recursive: true });
    nodeFs.writeFileSync(tokenFilePath(), `${token}\n`);
  };

  it("rejects non-boolean agent-admin feature updates with 400", async () => {
    const deps = createSystemDeps();
    deps.OPENCLAW_DIR = tmpDir;
    deps.doSyncPromptFiles = vi.fn();
    const app = createApp(deps);

    const res = await request(app)
      .put("/api/alphaclaw/config/features/agent-admin")
      .send({ enabled: "yes" });

    expect(res.status).toBe(400);
    expect(res.body).toEqual({ ok: false, error: "enabled must be a boolean" });
    expect(deps.fs.writeFileSync).not.toHaveBeenCalledWith(
      nodePath.join(tmpDir, "alphaclaw.json"),
      expect.any(String),
    );
    expect(deps.doSyncPromptFiles).not.toHaveBeenCalled();
    expect(nodeFs.existsSync(tokenFilePath())).toBe(false);
  });

  it("enables agent-admin, mints a token, and syncs prompt files", async () => {
    const deps = createSystemDeps();
    deps.OPENCLAW_DIR = tmpDir;
    deps.doSyncPromptFiles = vi.fn();
    const app = createApp(deps);

    const res = await request(app)
      .put("/api/alphaclaw/config/features/agent-admin")
      .send({ enabled: true });

    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.config.features.agentAdmin.enabled).toBe(true);
    // A writable tmpdir mints the token → pending artifacts; unavailable only
    // if the mint itself fails.
    expect(["enabled_pending_artifacts", "unavailable"]).toContain(
      res.body.agentAdmin.state,
    );
    // B2 regression: doSyncPromptFiles is now a real route param — before the
    // fix it was an undefined reference whose ReferenceError was swallowed, so
    // the sync never ran. It must be invoked exactly once now.
    expect(deps.doSyncPromptFiles).toHaveBeenCalledTimes(1);
    // Token really landed in the managed state dir (real fs, not the mock).
    expect(nodeFs.existsSync(tokenFilePath())).toBe(true);
  });

  it("disables agent-admin and removes the token", async () => {
    writeRealToken(); // a pre-existing credential the toggle must revoke
    const deps = createSystemDeps();
    deps.OPENCLAW_DIR = tmpDir;
    deps.doSyncPromptFiles = vi.fn();
    const app = createApp(deps);

    const res = await request(app)
      .put("/api/alphaclaw/config/features/agent-admin")
      .send({ enabled: false });

    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.config.features.agentAdmin.enabled).toBe(false);
    expect(res.body.agentAdmin.state).toBe("disabled");
    expect(deps.doSyncPromptFiles).toHaveBeenCalledTimes(1);
    expect(nodeFs.existsSync(tokenFilePath())).toBe(false);
  });
});

// buildAgentAdminStatus is the observable tri-state (A39): the server attests
// only artifact readiness (flag + token file). It reads through the REAL fs, so
// these tests seed real config/token files under a tmpdir OPENCLAW_DIR.
describe("server/routes/system agentAdmin tri-state on GET /api/status", () => {
  let tmpDir;

  beforeEach(() => {
    require("../../lib/server/boot-phase").setBootPhase("ready");
    tmpDir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), "alphaclaw-agent-status-"));
  });

  afterEach(() => {
    nodeFs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const writeRealConfig = (config) =>
    nodeFs.writeFileSync(
      nodePath.join(tmpDir, "alphaclaw.json"),
      JSON.stringify(config),
    );

  const writeRealToken = (token = "agent-tok") => {
    nodeFs.mkdirSync(nodePath.join(tmpDir, ".alphaclaw"), { recursive: true });
    nodeFs.writeFileSync(
      nodePath.join(tmpDir, ".alphaclaw", "agent-admin-token"),
      `${token}\n`,
    );
  };

  it("reports disabled when the feature flag is off", async () => {
    const deps = createSystemDeps();
    deps.OPENCLAW_DIR = tmpDir; // fresh tmpdir, no config → default off
    const app = createApp(deps);

    const res = await request(app).get("/api/status");

    expect(res.status).toBe(200);
    expect(res.body.agentAdmin).toEqual({ state: "disabled" });
  });

  it("reports unavailable (token_missing) when the flag is on but no token exists", async () => {
    writeRealConfig({ features: { agentAdmin: { enabled: true } } });
    const deps = createSystemDeps();
    deps.OPENCLAW_DIR = tmpDir;
    const app = createApp(deps);

    const res = await request(app).get("/api/status");

    expect(res.status).toBe(200);
    expect(res.body.agentAdmin.state).toBe("unavailable");
    expect(res.body.agentAdmin.reason).toBe("token_missing");
  });

  it("reports enabled when the flag is on and a token exists", async () => {
    writeRealConfig({ features: { agentAdmin: { enabled: true } } });
    writeRealToken();
    const deps = createSystemDeps();
    deps.OPENCLAW_DIR = tmpDir;
    const app = createApp(deps);

    const res = await request(app).get("/api/status");

    expect(res.status).toBe(200);
    expect(res.body.agentAdmin).toEqual({ state: "enabled" });
  });
});

describe("server/routes/system agent-sessions micro-cache", () => {
  const createCachingApp = (deps) => {
    const app = express();
    app.use(express.json());
    registerSystemRoutes({ app, agentSessionsCacheTtlMs: 15_000, ...deps });
    return app;
  };

  it("shares one CLI spawn across requests inside the TTL", async () => {
    const deps = createSystemDeps();
    deps.clawCmd.mockResolvedValue({
      ok: true,
      stdout: JSON.stringify({
        sessions: [{ key: "agent:main:main", id: "s1", updatedAt: 5 }],
      }),
    });
    const app = createCachingApp(deps);

    const first = await request(app).get("/api/agent/sessions");
    const second = await request(app).get("/api/agent/sessions");
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(second.body.sessions).toEqual(first.body.sessions);
    // The whole point: N polling tabs must not each spawn `openclaw sessions`.
    expect(
      deps.clawCmd.mock.calls.filter(([cmd]) => String(cmd).startsWith("sessions")),
    ).toHaveLength(1);
  });

  it("never caches an empty list (pre-onboarding must see the first session appear)", async () => {
    const deps = createSystemDeps();
    deps.isOnboarded.mockReturnValue(false);
    deps.clawCmd.mockResolvedValueOnce({ ok: true, stdout: "{}" });
    deps.clawCmd.mockResolvedValueOnce({
      ok: true,
      stdout: JSON.stringify({
        sessions: [{ key: "agent:main:main", id: "s1", updatedAt: 5 }],
      }),
    });
    const app = createCachingApp(deps);

    const empty = await request(app).get("/api/agent/sessions");
    expect(empty.body.sessions).toEqual([]);
    const fresh = await request(app).get("/api/agent/sessions");
    expect(fresh.body.sessions).toHaveLength(1);
  });

  it("never caches the starter session in place of the first real one", async () => {
    const deps = createSystemDeps();
    deps.clawCmd.mockResolvedValueOnce({ ok: true, stdout: "{}" });
    deps.clawCmd.mockResolvedValueOnce({
      ok: true,
      stdout: JSON.stringify({
        sessions: [{ key: "agent:main:main", sessionId: "s1", updatedAt: 5 }],
      }),
    });
    const app = createCachingApp(deps);

    const starter = await request(app).get("/api/agent/sessions");
    expect(starter.body.sessions.map((row) => [row.key, row.sessionId])).toEqual([["agent:main:main", ""]]);
    const fresh = await request(app).get("/api/agent/sessions");
    expect(fresh.body.sessions.map((row) => [row.key, row.sessionId])).toEqual([["agent:main:main", "s1"]]);
  });
});

describe("server/utils/swr-cache createSwrCache", () => {
  const { createSwrCache } = require("../../lib/server/utils/swr-cache");
  const kTtlMs = 5000;

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("seeds synchronously, then serves stale and refreshes off the request tick", async () => {
    let value = "a";
    const compute = vi.fn(() => value);
    const plain = createSwrCache(compute, kTtlMs);
    expect(plain()).toBe("a");
    value = "b";
    vi.advanceTimersByTime(kTtlMs);
    expect(plain()).toBe("a");
    await vi.runAllTimersAsync();
    expect(plain()).toBe("b");
  });

  it("invalidate() forces a synchronous reseed", () => {
    let value = "v1";
    const compute = vi.fn(() => value);
    const read = createSwrCache(compute, kTtlMs);
    expect(read()).toBe("v1");
    value = "v2";
    read.invalidate();
    expect(read()).toBe("v2");
    expect(compute).toHaveBeenCalledTimes(2);
  });

  it("a compute that throws during refresh keeps the stale value", async () => {
    let fail = false;
    const compute = vi.fn(() => {
      if (fail) throw new Error("db busy");
      return "ok";
    });
    const read = createSwrCache(compute, kTtlMs);
    expect(read()).toBe("ok");
    fail = true;
    vi.advanceTimersByTime(kTtlMs);
    expect(read()).toBe("ok");
    await vi.runAllTimersAsync();
    expect(read()).toBe("ok");
    expect(compute).toHaveBeenCalledTimes(2);
  });
});

describe("server/routes/system boot progress per actor", () => {
  const { createBootTimeline } = require("../../lib/server/boot-progress/timeline");
  const snapshot = (() => {
    const timeline = createBootTimeline({
      bootId: "555:1",
      startedAtMs: Date.now() - 5_000,
      readVersions: () => ({ alphaclaw: "0.10.8", openclaw: "2026.10.4" }),
      logger: { log: () => {}, warn: () => {} },
    });
    timeline.noteDoctorStart({ fromVersion: "2026.10.2", toVersion: "2026.10.4" });
    return timeline.snapshot();
  })();
  const appFor = (actor) => {
    const deps = createSystemDeps();
    deps.getBootSnapshot = () => snapshot;
    const app = express();
    app.use(express.json());
    if (actor) app.use((req, res, next) => { req.alphaclawActor = actor; next(); });
    registerSystemRoutes({ app, agentSessionsCacheTtlMs: 0, ...deps });
    return app;
  };

  it("gives a human session the detailed shape (versions, Doctor, steps)", async () => {
    const res = await request(appFor(null)).get("/api/status");
    expect(res.body.bootProgress).toMatchObject({ stage: "upgrading", headline: "Upgrading OpenClaw", versions: { openclaw: "2026.10.4" }, doctor: { toVersion: "2026.10.4" } });
    expect(Array.isArray(res.body.bootProgress.steps)).toBe(true);
  });

  it("cuts the agent actor's bootProgress to the public whitelist", async () => {
    const res = await request(appFor({ type: "agent" })).get("/api/status");
    const { kPublicFrameKeys } = require("../../lib/server/boot-progress/projections");
    expect(Object.keys(res.body.bootProgress).sort()).toEqual([...kPublicFrameKeys].sort());
    expect(JSON.stringify(res.body.bootProgress)).not.toMatch(/2026\.10|0\.10\.8|doctor|steps/i);
  });
});


// Operator box lock (box-lock.js): Envars saves and the restart route.
describe("server/routes/system operator box lock", () => {
  const { spawn, spawnSync } = require("child_process");
  const { BoxLockError, createBoxLock, resolveBoxLockConfig, setBoxLockForTests } = require("../../lib/server/box-lock");
  const hasFlock = spawnSync("flock", ["--version"]).status === 0;
  const kScript = nodePath.join(__dirname, "..", "fixtures", "box-lock.sh");
  const children = [];
  afterEach(() => {
    setBoxLockForTests(null);
    while (children.length) children.pop().kill("SIGKILL");
  });

  it.runIf(hasFlock)("PUT /api/env waits for another holder, then answers 409 box_locked naming it and writes nothing; ?boxLockWait=0 refuses at once; free, the save holds the lock", async () => {
    const lockPath = nodePath.join(nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), "alphaclaw-env-box-")), "box.lock");
    setBoxLockForTests(createBoxLock({
      config: resolveBoxLockConfig({ ALPHACLAW_BOX_LOCK_PATH: lockPath, ALPHACLAW_BOX_LOCK_WAIT_SECONDS: "1" }),
      recordEvent: () => {},
      logger: { log() {}, warn() {}, error() {} },
    }));
    const holder = spawn("bash", [kScript, "run", "OPS-7", "db-migrate", "--", "sleep", "30"], { env: { ...process.env, BOX_LOCK: lockPath }, stdio: "ignore" });
    children.push(holder);
    const ownerPath = lockPath.replace(/\.lock$/, ".owner");
    for (let i = 0; i < 250 && !nodeFs.existsSync(ownerPath); i += 1) await new Promise((resolve) => setTimeout(resolve, 20));
    const deps = createSystemDeps();
    deps.reloadEnv.mockReturnValue(true);
    const app = createApp(deps);

    const refused = await request(app).put("/api/env").send({ vars: [{ key: "CUSTOM_FLAG", value: "yes" }] });
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({
      ok: false,
      code: "box_locked",
      error: expect.stringMatching(/^The box lock is held by OPS-7 \(db-migrate\) since \S+Z, so AlphaClaw did not start saving Envars after waiting 1s\.$/),
      boxLock: { step: "envars-write", holder: { owner: "OPS-7", step: "db-migrate" } },
    });
    const startedAt = Date.now();
    expect((await request(app).put("/api/env?boxLockWait=0").send({ vars: [{ key: "CUSTOM_FLAG", value: "yes" }] })).status).toBe(409);
    expect(Date.now() - startedAt).toBeLessThan(900);
    expect(deps.writeEnvFile).not.toHaveBeenCalled();
    expect(deps.syncChannelConfig).not.toHaveBeenCalled();
    expect(holder.exitCode).toBeNull();

    holder.kill("SIGKILL");
    await new Promise((resolve) => holder.once("exit", resolve));
    const saved = await request(app).put("/api/env").send({ vars: [{ key: "CUSTOM_FLAG", value: "yes" }] });
    expect(saved.status).toBe(200);
    expect(deps.writeEnvFile).toHaveBeenCalledTimes(1);
    expect(nodeFs.readFileSync(lockPath.replace(/\.lock$/, ".log"), "utf8").trim().split("\n").slice(-2)).toEqual([
      expect.stringMatching(/ acquire alphaclaw envars-write pid=\d+ by=api:env$/),
      expect.stringMatching(/ release alphaclaw envars-write rc=0 by=api:env$/),
    ]);
  });

  it("a restart refused by the box lock is a 409 refusal naming the holder, booked skipped, never a failed restart", async () => {
    const deps = createSystemDeps();
    deps.restartRequiredState.beginRestart = vi.fn(() => ({ operationId: "op-box", reasonsSnapshot: [] }));
    deps.restartRequiredState.completeRestart = vi.fn();
    deps.watchdog = { recordOperationEvent: vi.fn(), getStatus: vi.fn(() => ({})), onExpectedRestart: vi.fn(), onExpectedRestartSettled: vi.fn(), noteRestartFailure: vi.fn() };
    const holder = { owner: "OPS-7", step: "db-migrate", started_at: "2026-10-25T20:29:51Z" };
    deps.restartGateway = vi.fn(async () => {
      throw Object.assign(
        new BoxLockError("box_locked", "The box lock is held by OPS-7 (db-migrate) since 2026-10-25T20:29:51Z, so AlphaClaw did not start the gateway restart after waiting 120s.", {
          holder, step: "gateway-restart", waitedMs: 120_000, hint: "Try again once the other operator's work is finished.",
        }),
        { blocked: true },
      );
    });
    const app = createApp(deps);
    const res = await request(app).post("/api/gateway/restart").send({ when: "now" });
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({
      ok: false,
      code: "box_locked",
      hint: "Try again once the other operator's work is finished.",
      boxLock: { step: "gateway-restart", waitedSeconds: 120, holder, since: "2026-10-25T20:29:51Z" },
    });
    expect(deps.restartRequiredState.completeRestart).toHaveBeenCalledWith(expect.objectContaining({ ok: false, code: "box_locked" }));
    expect(deps.watchdog.recordOperationEvent).toHaveBeenCalledWith(expect.objectContaining({ status: "skipped", details: expect.objectContaining({ reason: "box_locked" }) }));
    expect(deps.watchdog.noteRestartFailure).not.toHaveBeenCalled();
  });
});

