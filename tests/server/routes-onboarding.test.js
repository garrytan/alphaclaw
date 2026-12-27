const fs = require("fs");
const path = require("path");
const os = require("os");
const express = require("express");
const request = require("supertest");

const { registerOnboardingRoutes } = require("../../lib/server/routes/onboarding");
const { kSetupDir } = require("../../lib/server/constants");
const { createAsyncMutex } = require("../../lib/server/utils/async-mutex");

const createBaseDeps = ({ onboarded = false, hasCodexOauth = false } = {}) => {
  const kOnboardingMarkerPath = "/tmp/alphaclaw/onboarded.json";
  const fsMock = {
    mkdirSync: vi.fn(),
    existsSync: vi.fn((targetPath) =>
      onboarded ? targetPath === kOnboardingMarkerPath : false,
    ),
    statSync: vi.fn(() => {
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    }),
    readdirSync: vi.fn(() => []),
    copyFileSync: vi.fn(),
    rmSync: vi.fn(),
    readFileSync: vi.fn(() => "{}"),
    writeFileSync: vi.fn(),
    appendFileSync: vi.fn(),
  };
  // writeFileAtomic writes `<path>.<pid>.tmp` then renames; replay the most
  // recent write at the rename target so assertions (and per-test content
  // maps) keyed by the final path keep working.
  // A rename carries the bytes and the mode, never the temp file's "wx" flag.
  fsMock.renameSync = vi.fn((sourcePath, targetPath) => {
    const sourceWrite = [...fsMock.writeFileSync.mock.calls]
      .reverse()
      .find(([writtenPath]) => writtenPath === sourcePath);
    if (!sourceWrite) return;
    const [, contents, { flag, ...options } = {}] = sourceWrite;
    if (Object.keys(options).length === 0) {
      fsMock.writeFileSync(targetPath, contents);
    } else {
      fsMock.writeFileSync(targetPath, contents, options);
    }
  });
  return {
    fs: fsMock,
    constants: {
      OPENCLAW_DIR: "/tmp/openclaw",
      WORKSPACE_DIR: "/tmp/openclaw/workspace",
      kOnboardingMarkerPath,
      kSystemVars: new Set(["WEBHOOK_TOKEN", "OPENCLAW_GATEWAY_TOKEN"]),
      kKnownKeys: new Set([
        "OPENAI_API_KEY",
        "GITHUB_TOKEN",
        "GITHUB_WORKSPACE_REPO",
        "TELEGRAM_BOT_TOKEN",
        "SLACK_BOT_TOKEN",
      ]),
    },
    shellCmd: vi.fn(async () => ""),
    execFileCmd: vi.fn(async () => ""),
    gatewayEnv: vi.fn(() => ({
      HOME: "/tmp/alphaclaw",
      OPENCLAW_HOME: "/tmp/alphaclaw",
      OPENCLAW_CONFIG_PATH: "/tmp/openclaw/openclaw.json",
      OPENCLAW_GATEWAY_TOKEN: "tok",
      OPENCLAW_NO_RESPAWN: "1",
      OPENCLAW_STATE_DIR: "/tmp/openclaw",
      XDG_CONFIG_HOME: "/tmp/openclaw",
      NODE_COMPILE_CACHE: "/tmp/alphaclaw/cache/openclaw-compile-cache",
    })),
    readEnvFile: vi.fn(() => []),
    writeEnvFile: vi.fn(),
    reloadEnv: vi.fn(),
    isOnboarded: vi.fn(() => onboarded),
    resolveGithubRepoUrl: vi.fn((value) => value),
    resolveModelProvider: vi.fn((modelKey) => String(modelKey).split("/")[0]),
    hasCodexOauthProfile: vi.fn(() => hasCodexOauth),
    authProfiles: {
      getEnvVarForApiKeyProvider: vi.fn((provider) => {
        const envKeys = {
          anthropic: "ANTHROPIC_API_KEY",
          openai: "OPENAI_API_KEY",
          google: "GEMINI_API_KEY",
        };
        return envKeys[provider] || "";
      }),
      upsertApiKeyProfileForEnvVar: vi.fn(),
      syncConfigAuthReferencesForAgent: vi.fn(),
    },
    ensureGatewayProxyConfig: vi.fn(),
    getBaseUrl: vi.fn(() => "https://example.com"),
    runOnboardedBootSequence: vi.fn(),
  };
};

const createApp = (deps) => {
  const app = express();
  app.use(express.json());
  registerOnboardingRoutes({ app, ...deps });
  return app;
};

const makeValidBody = () => ({
  modelKey: "openai/gpt-5.1-codex",
  vars: [
    { key: "OPENAI_API_KEY", value: "sk-test-123456789" },
    { key: "GITHUB_TOKEN", value: "ghp_test_123456789" },
    { key: "GITHUB_WORKSPACE_REPO", value: "owner/repo" },
    { key: "TELEGRAM_BOT_TOKEN", value: "telegram_123456789" },
  ],
});

const mockGithubVerifyAndCreate = ({
  repoStatus = 404,
  repoOk = false,
  createOk = true,
  scopes = "repo",
  login = "owner",
} = {}) => {
  global.fetch.mockResolvedValueOnce({
    ok: true,
    headers: { get: () => scopes },
    json: async () => ({ login }),
  });
  global.fetch.mockResolvedValueOnce({
    ok: repoOk,
    status: repoStatus,
    statusText: repoStatus === 404 ? "Not Found" : "OK",
    json: async () => ({ message: repoStatus === 404 ? "Not Found" : "exists" }),
  });
  if (repoStatus === 404 && login === "owner") {
    global.fetch.mockResolvedValueOnce({
      ok: true,
      headers: { get: () => "" },
      json: async () => [],
    });
  }
  global.fetch.mockResolvedValueOnce({
    ok: createOk,
    status: createOk ? 201 : 400,
    statusText: createOk ? "Created" : "Bad Request",
    json: async () => (createOk ? {} : { message: "create failed" }),
  });
};

// The workspace repo is set up with one `git` argv per step (no shell).
const gitCallsOf = (deps) =>
  deps.execFileCmd.mock.calls
    .filter(([file]) => file === "git")
    .map(([, args]) => args.join(" "));

describe("server/routes/onboarding", () => {
  beforeEach(() => {
    global.fetch = vi.fn();
  });

  it("returns onboard status from dependency", async () => {
    const deps = createBaseDeps({ onboarded: true });
    const app = createApp(deps);

    const res = await request(app).get("/api/onboard/status");

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ onboarded: true });
  });

  it("short-circuits when already onboarded", async () => {
    const deps = createBaseDeps({ onboarded: true });
    const app = createApp(deps);

    const res = await request(app).post("/api/onboard").send(makeValidBody());

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: false, error: "Already onboarded" });
  });

  it("validates missing vars array", async () => {
    const deps = createBaseDeps();
    const app = createApp(deps);

    const res = await request(app).post("/api/onboard").send({ modelKey: "openai/gpt-5.1" });

    expect(res.status).toBe(400);
    expect(res.body).toEqual({ ok: false, error: "Missing vars array" });
  });

  it("validates missing model selection", async () => {
    const deps = createBaseDeps();
    const app = createApp(deps);

    const res = await request(app).post("/api/onboard").send({ vars: [] });

    expect(res.status).toBe(400);
    expect(res.body).toEqual({ ok: false, error: "A model selection is required" });
  });

  it("rejects overly large env var values before running onboarding", async () => {
    const deps = createBaseDeps();
    const app = createApp(deps);
    const body = makeValidBody();
    body.vars = body.vars.map((entry) =>
      entry.key === "OPENAI_API_KEY"
        ? { ...entry, value: "x".repeat(5000) }
        : entry,
    );

    const res = await request(app).post("/api/onboard").send(body);

    expect(res.status).toBe(400);
    expect(res.body).toEqual({
      ok: false,
      error: "Value too long for OPENAI_API_KEY (max 4096 chars)",
    });
    expect(deps.shellCmd).not.toHaveBeenCalled();
  });

  it("requires codex oauth or an OpenAI API key for openai-codex provider", async () => {
    const deps = createBaseDeps({ hasCodexOauth: false });
    const app = createApp(deps);

    const body = {
      modelKey: "openai-codex/gpt-5.3-codex",
      vars: [
        { key: "GITHUB_TOKEN", value: "ghp_test_123456789" },
        { key: "GITHUB_WORKSPACE_REPO", value: "owner/repo" },
        { key: "TELEGRAM_BOT_TOKEN", value: "telegram_123456789" },
      ],
    };

    const res = await request(app).post("/api/onboard").send(body);

    expect(res.status).toBe(400);
    expect(res.body).toEqual({
      ok: false,
      error: "Connect OpenAI Codex OAuth or add an OpenAI API key before continuing",
    });
  });

  it("requires codex oauth or an OpenAI API key for canonical GPT-5.5", async () => {
    const deps = createBaseDeps({ hasCodexOauth: false });
    const app = createApp(deps);

    const res = await request(app).post("/api/onboard").send({
      modelKey: "openai/gpt-5.5",
      vars: [
        { key: "GITHUB_TOKEN", value: "ghp_test_123456789" },
        { key: "GITHUB_WORKSPACE_REPO", value: "owner/repo" },
        { key: "TELEGRAM_BOT_TOKEN", value: "telegram_123456789" },
      ],
    });

    expect(res.status).toBe(400);
    expect(res.body).toEqual({
      ok: false,
      error: "Connect OpenAI Codex OAuth or add an OpenAI API key before continuing",
    });
  });

  it("rejects anthropic setup tokens with the wrong prefix", async () => {
    const deps = createBaseDeps();
    const app = createApp(deps);

    const res = await request(app).post("/api/onboard").send({
      modelKey: "anthropic/claude-opus-4-6",
      vars: [
        { key: "ANTHROPIC_TOKEN", value: "sk-ant-api03-not-a-setup-token" },
        { key: "GITHUB_TOKEN", value: "ghp_test_123456789" },
        { key: "GITHUB_WORKSPACE_REPO", value: "owner/repo" },
        { key: "TELEGRAM_BOT_TOKEN", value: "telegram_123456789" },
      ],
    });

    expect(res.status).toBe(400);
    expect(res.body).toEqual({
      ok: false,
      error: "ANTHROPIC_TOKEN must start with sk-ant-oat01-",
    });
    expect(deps.shellCmd).not.toHaveBeenCalled();
  });

  it("returns github error when repository check fails", async () => {
    const deps = createBaseDeps();
    const app = createApp(deps);
    global.fetch.mockRejectedValue(new Error("network down"));

    const res = await request(app).post("/api/onboard").send(makeValidBody());

    expect(res.status).toBe(400);
    expect(res.body).toEqual({
      ok: false,
      error: "GitHub verification error: network down",
    });
    expect(deps.writeEnvFile).toHaveBeenCalledTimes(1);
    expect(deps.reloadEnv).toHaveBeenCalledTimes(1);
  });

  it("allows existing source repos owned by a different accessible org", async () => {
    const deps = createBaseDeps();
    const app = createApp(deps);
    global.fetch
      .mockResolvedValueOnce({
        ok: true,
        headers: { get: () => "repo" },
        json: async () => ({ login: "owner" }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        statusText: "OK",
        json: async () => ({ full_name: "my-org/source-repo" }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        statusText: "OK",
        json: async () => [{ sha: "abc123" }],
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => [
          { name: "package.json", type: "file" },
          { name: "src", type: "dir" },
        ],
      });
    deps.shellCmd.mockResolvedValueOnce("");

    const verifyRes = await request(app).post("/api/onboard/github/verify").send({
      repo: "my-org/source-repo",
      token: "ghp_test_123456789",
      mode: "existing",
    });

    expect(verifyRes.status).toBe(200);
    expect(verifyRes.body).toMatchObject({
      ok: true,
      repoExists: true,
      repoIsEmpty: false,
    });
  });

  it("allows new workspace repos owned by organizations when github verification passes", async () => {
    const deps = createBaseDeps();
    const app = createApp(deps);
    global.fetch
      .mockResolvedValueOnce({
        ok: true,
        headers: { get: () => "repo" },
        json: async () => ({ login: "tokudu" }),
      })
      .mockResolvedValueOnce({
        status: 404,
        ok: false,
        statusText: "Not Found",
        json: async () => ({ message: "Not Found" }),
      })
      .mockResolvedValueOnce({
        ok: true,
        headers: { get: () => "" },
        json: async () => [{ login: "make-stories" }],
      });

    const res = await request(app).post("/api/onboard/github/verify").send({
      repo: "make-stories/new-repo",
      token: "ghp_test_123456789",
      mode: "new",
    });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      ok: true,
      repoExists: false,
      repoIsEmpty: false,
      tempDir: null,
    });
  });

  it("rejects new workspace repos with an owner typo during github verification", async () => {
    const deps = createBaseDeps();
    const app = createApp(deps);
    global.fetch
      .mockResolvedValueOnce({
        ok: true,
        headers: { get: () => "repo" },
        json: async () => ({ login: "chrysbtest" }),
      })
      .mockResolvedValueOnce({
        status: 404,
        ok: false,
        statusText: "Not Found",
        json: async () => ({ message: "Not Found" }),
      })
      .mockResolvedValueOnce({
        ok: true,
        headers: { get: () => "" },
        json: async () => [],
      });

    const res = await request(app).post("/api/onboard/github/verify").send({
      repo: "chrybtest/test81",
      token: "ghp_test_123456789",
      mode: "new",
    });

    expect(res.status).toBe(400);
    expect(res.body.ok).toBe(false);
    expect(res.body.error).toContain('Repository owner "chrybtest"');
    expect(res.body.error).toContain('authenticated GitHub user "chrysbtest"');
  });

  it("surfaces a hidden repo-name conflict during github verification", async () => {
    const deps = createBaseDeps();
    const app = createApp(deps);
    global.fetch
      .mockResolvedValueOnce({
        ok: true,
        headers: { get: () => "repo" },
        json: async () => ({ login: "owner" }),
      })
      .mockResolvedValueOnce({
        status: 404,
        ok: false,
        statusText: "Not Found",
        json: async () => ({ message: "Not Found" }),
      })
      .mockResolvedValueOnce({
        ok: true,
        headers: { get: () => "" },
        json: async () => [{ name: "repo", full_name: "owner/repo" }],
      });

    const res = await request(app).post("/api/onboard/github/verify").send({
      repo: "owner/repo",
      token: "github_pat_hidden_repo_token",
      mode: "new",
    });

    expect(res.status).toBe(400);
    expect(res.body.ok).toBe(false);
    expect(res.body.error).toContain('Repository "owner/repo" already exists');
    expect(res.body.error).toContain("cannot inspect");
  });

  it("installs deterministic hourly git sync cron during successful onboarding", async () => {
    const deps = createBaseDeps();
    deps.fs.readFileSync.mockImplementation((p) => {
      if (p === "/tmp/openclaw/openclaw.json") return "{}";
      if (p === path.join(kSetupDir, "core-prompts", "TOOLS.md")) return "Setup: {{SETUP_UI_URL}}";
      if (p === path.join(kSetupDir, "hourly-git-sync.sh")) return "echo Auto-commit hourly sync";
      return "{}";
    });
    const app = createApp(deps);
    mockGithubVerifyAndCreate();

    const res = await request(app).post("/api/onboard").send(makeValidBody());

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true });
    const progressRes = await request(app).get("/api/onboard/progress");
    expect(progressRes.status).toBe(200);
    expect(progressRes.body).toMatchObject({
      active: false,
      stage: "starting_gateway",
      message: "Starting gateway...",
    });
    expect(deps.runOnboardedBootSequence).toHaveBeenCalledTimes(1);
    expect(deps.authProfiles.upsertApiKeyProfileForEnvVar).toHaveBeenCalledWith(
      "openai",
      "sk-test-123456789",
    );
    expect(deps.authProfiles.syncConfigAuthReferencesForAgent).toHaveBeenCalledTimes(1);
    // ONE merged hardening file (rules + tools map) written atomically —
    // a separate TOOLS.md extra is rejected on OpenClaw 2026.8.1+.
    const agentsWriteCall = deps.fs.writeFileSync.mock.calls.find(
      ([target]) => target === "/tmp/openclaw/workspace/hooks/bootstrap/AGENTS.md",
    );
    expect(agentsWriteCall).toBeTruthy();
    expect(agentsWriteCall[1]).toContain("https://example.com");
    expect(deps.fs.copyFileSync).not.toHaveBeenCalledWith(
      path.join(kSetupDir, "core-prompts", "AGENTS.md"),
      expect.anything(),
    );
    const toolsWriteCall = deps.fs.writeFileSync.mock.calls.find(
      ([path]) => path === "/tmp/openclaw/workspace/hooks/bootstrap/TOOLS.md",
    );
    expect(toolsWriteCall).toBeUndefined();

    expect(deps.fs.writeFileSync).toHaveBeenCalledWith(
      "/tmp/openclaw/.alphaclaw/hourly-git-sync.sh",
      expect.stringContaining("Auto-commit hourly sync"),
      expect.objectContaining({ mode: 0o755 }),
    );

    expect(deps.fs.writeFileSync).toHaveBeenCalledWith(
      "/etc/cron.d/openclaw-hourly-sync",
      // The install's offset minute, never :00 (issue #140).
      expect.stringMatching(
        /\n([1-9]|[1-5][0-9]) \* \* \* \* root bash "\/tmp\/openclaw\/\.alphaclaw\/hourly-git-sync\.sh"/,
      ),
      expect.objectContaining({ mode: 0o644 }),
    );

    expect(deps.fs.writeFileSync).toHaveBeenCalledWith(
      "/tmp/alphaclaw/onboarded.json",
      expect.stringContaining('"reason": "onboarding_complete"'),
    );

    const initialPushCall = deps.execFileCmd.mock.calls.find(
      ([file, args]) =>
        file === "alphaclaw" && Array.isArray(args) && args.join(" ") === "git-sync -m initial setup",
    );
    expect(initialPushCall).toBeTruthy();

    const gitInitCall = gitCallsOf(deps).find(
      (args) => args === "remote add origin https://github.com/owner/repo.git",
    );
    expect(gitInitCall).toBeTruthy();
    expect(gitInitCall).not.toContain("ghp_test_123456789");

    const openclawWriteCall = deps.fs.writeFileSync.mock.calls.find(
      ([path]) => path === "/tmp/openclaw/openclaw.json",
    );
    expect(openclawWriteCall).toBeTruthy();
    const writtenConfig = JSON.parse(openclawWriteCall[1]);
    expect(writtenConfig.hooks.internal.enabled).toBe(true);
    expect(writtenConfig.hooks.internal.entries["bootstrap-extra-files"]).toEqual({
      enabled: true,
      paths: ["hooks/bootstrap/AGENTS.md", "hooks/bootstrap/reference/AGENTS.md"],
    });
  });

  it("supports read-only onboarding without rewriting the existing config", async () => {
    const deps = createBaseDeps();
    deps.fs.existsSync.mockImplementation(
      (targetPath) => targetPath === "/tmp/openclaw/openclaw.json",
    );
    deps.fs.readFileSync.mockImplementation((p) => {
      if (p === "/tmp/openclaw/openclaw.json") {
        return JSON.stringify({
          agents: { defaults: { model: { primary: "openai/gpt-5.1-codex" } } },
          channels: { telegram: { enabled: true } },
        });
      }
      return "{}";
    });
    deps.ensureOwnedProviders = vi.fn();
    deps.resolveExecApprovalsBackend = vi.fn();
    const app = createApp(deps);

    const res = await request(app).post("/api/onboard").send({
      modelKey: "openai/gpt-5.1-codex",
      readOnlyMode: true,
      vars: [
        { key: "OPENAI_API_KEY", value: "sk-test-123456789" },
        { key: "TELEGRAM_BOT_TOKEN", value: "telegram_123456789" },
      ],
    });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true });
    expect(deps.runOnboardedBootSequence).toHaveBeenCalledTimes(1);
    expect(deps.ensureGatewayProxyConfig).not.toHaveBeenCalled();
    expect(deps.ensureOwnedProviders).not.toHaveBeenCalled();
    expect(deps.resolveExecApprovalsBackend).not.toHaveBeenCalled();
    expect(deps.authProfiles.upsertApiKeyProfileForEnvVar).not.toHaveBeenCalled();
    expect(deps.authProfiles.syncConfigAuthReferencesForAgent).not.toHaveBeenCalled();
    // No openclaw, git or git-sync process, through either runner.
    expect(deps.execFileCmd).not.toHaveBeenCalled();
    expect(deps.shellCmd).not.toHaveBeenCalled();
    // Nothing at all lands in the OpenClaw folder.
    for (const write of [
      deps.fs.writeFileSync,
      deps.fs.renameSync,
      deps.fs.mkdirSync,
      deps.fs.copyFileSync,
      deps.fs.rmSync,
      deps.fs.appendFileSync,
    ]) {
      expect(
        write.mock.calls.some(([first, second]) =>
          [first, second].some((value) =>
            String(value).startsWith("/tmp/openclaw"),
          ),
        ),
      ).toBe(false);
    }
    expect(
      deps.fs.writeFileSync.mock.calls.some(
        ([pathValue]) => pathValue === "/tmp/openclaw/openclaw.json",
      ),
    ).toBe(false);
    expect(deps.fs.writeFileSync).toHaveBeenCalledWith(
      "/tmp/alphaclaw/onboarded.json",
      expect.stringContaining('"readOnly": true'),
    );
  });

  it("accepts the existing repo of a read-only setup and never creates one", async () => {
    const deps = createBaseDeps();
    deps.fs.existsSync.mockImplementation((p) => p === "/tmp/openclaw/openclaw.json");
    deps.fs.readFileSync.mockImplementation(() => "{}");
    const reply = (status, body) => ({ ok: status < 400, status, headers: new Headers(), json: async () => body, text: async () => JSON.stringify(body) });
    const originalFetch = global.fetch;
    let status = 200;
    global.fetch = vi.fn(async (url) =>
      String(url).endsWith("/user") ? reply(200, { login: "owner" }) : reply(status, status === 200 ? [{ sha: "a" }] : {}),
    );
    const onboard = () =>
      request(createApp(deps)).post("/api/onboard").send({
        readOnlyMode: true,
        vars: [
          { key: "GITHUB_TOKEN", value: "ghp_test_123456789" },
          { key: "GITHUB_WORKSPACE_REPO", value: "owner/repo" },
        ],
      });
    try {
      expect((await onboard()).body).toEqual({ ok: true });
      status = 404;
      expect((await onboard()).body.error).toContain("not found");
      expect(global.fetch.mock.calls.some(([, init]) => init?.method === "POST")).toBe(false);
    } finally {
      global.fetch = originalFetch;
    }
  });

  it("keeps cron config but skips system cron writes when disabled by runtime env", async () => {
    const previousValue = process.env.ALPHACLAW_SKIP_SYSTEM_CRON_INSTALL;
    process.env.ALPHACLAW_SKIP_SYSTEM_CRON_INSTALL = "true";
    try {
      const deps = createBaseDeps();
      deps.fs.readFileSync.mockImplementation((p) => {
        if (p === "/tmp/openclaw/openclaw.json") return "{}";
        if (p === path.join(kSetupDir, "core-prompts", "TOOLS.md")) return "Setup: {{SETUP_UI_URL}}";
        if (p === path.join(kSetupDir, "hourly-git-sync.sh")) return "echo Auto-commit hourly sync";
        return "{}";
      });
      const app = createApp(deps);
      mockGithubVerifyAndCreate();

      const res = await request(app).post("/api/onboard").send(makeValidBody());

      expect(res.status).toBe(200);
      expect(deps.fs.writeFileSync).toHaveBeenCalledWith(
        "/tmp/openclaw/cron/system-sync.json",
        expect.stringContaining('"enabled": true'),
      );
      expect(deps.fs.writeFileSync).not.toHaveBeenCalledWith(
        "/etc/cron.d/openclaw-hourly-sync",
        expect.anything(),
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

  it("rejects onboarding when workspace repo already exists", async () => {
    const deps = createBaseDeps();
    deps.fs.readFileSync.mockImplementation((p) => {
      if (p === "/tmp/openclaw/openclaw.json") return "{}";
      if (p === path.join(kSetupDir, "hourly-git-sync.sh")) return "echo Auto-commit hourly sync";
      return "{}";
    });
    const app = createApp(deps);
    mockGithubVerifyAndCreate({ repoStatus: 200, repoOk: true, createOk: true });

    const res = await request(app).post("/api/onboard").send(makeValidBody());

    expect(res.status).toBe(400);
    expect(res.body.ok).toBe(false);
    expect(res.body.error).toContain('Repository "owner/repo" already exists');
  });

  it("seeds anthropic api key auth profile during onboarding", async () => {
    const deps = createBaseDeps();
    deps.fs.readFileSync.mockImplementation((p) => {
      if (p === "/tmp/openclaw/openclaw.json") return "{}";
      if (p === path.join(kSetupDir, "core-prompts", "TOOLS.md")) return "Setup: {{SETUP_UI_URL}}";
      if (p === path.join(kSetupDir, "hourly-git-sync.sh")) return "echo Auto-commit hourly sync";
      return "{}";
    });
    const app = createApp(deps);
    mockGithubVerifyAndCreate();

    const res = await request(app).post("/api/onboard").send({
      modelKey: "anthropic/claude-opus-4-6",
      vars: [
        { key: "ANTHROPIC_API_KEY", value: "sk-ant-api03-123456789" },
        { key: "GITHUB_TOKEN", value: "ghp_test_123456789" },
        { key: "GITHUB_WORKSPACE_REPO", value: "owner/repo" },
        { key: "TELEGRAM_BOT_TOKEN", value: "telegram_123456789" },
      ],
    });

    expect(res.status).toBe(200);
    expect(deps.authProfiles.upsertApiKeyProfileForEnvVar).toHaveBeenCalledWith(
      "anthropic",
      "sk-ant-api03-123456789",
    );
    expect(deps.authProfiles.syncConfigAuthReferencesForAgent).toHaveBeenCalledTimes(1);
  });

  it("seeds API-key auth profiles only after openclaw onboard has stored its own credential", async () => {
    // OpenClaw (2026.10.4 and 2026.10.6) refuses a provider that already holds a stored
    // credential ("Replacement credential saved but inactive", exit 1), so a
    // profile seeded before onboard failed every fresh API-key onboarding.
    const deps = createBaseDeps();
    const app = createApp(deps);
    mockGithubVerifyAndCreate();

    const res = await request(app).post("/api/onboard").send(makeValidBody());

    expect(res.status).toBe(200);
    const onboardIndex = deps.execFileCmd.mock.calls.findIndex(
      ([file, args]) => file === "openclaw" && args[0] === "onboard",
    );
    const modelsSetIndex = deps.execFileCmd.mock.calls.findIndex(
      ([file, args]) => file === "openclaw" && args[0] === "models" && args[1] === "set",
    );
    expect(onboardIndex).toBeGreaterThanOrEqual(0);
    expect(deps.authProfiles.upsertApiKeyProfileForEnvVar).toHaveBeenCalledWith(
      "openai",
      "sk-test-123456789",
    );
    const seededAt = deps.authProfiles.upsertApiKeyProfileForEnvVar.mock.invocationCallOrder[0];
    expect(seededAt).toBeGreaterThan(deps.execFileCmd.mock.invocationCallOrder[onboardIndex]);
    expect(seededAt).toBeLessThan(deps.execFileCmd.mock.invocationCallOrder[modelsSetIndex]);
  });

  it("writes AlphaClaw's provider blocks after openclaw onboard and before models set, from the submitted key", async () => {
    const deps = createBaseDeps();
    deps.ensureOwnedProviders = vi.fn(() => ({ ok: true, changed: true, results: [] }));
    deps.authProfiles.getEnvVarForApiKeyProvider.mockImplementation((provider) => (provider === "particle" ? "PARTICLE_API_KEY" : ""));
    const app = createApp(deps);
    mockGithubVerifyAndCreate();

    const res = await request(app).post("/api/onboard").send({
      modelKey: "particle/particle-ai/particle-1",
      vars: [
        { key: "PARTICLE_API_KEY", value: "pai-onboarding-test-123456789" },
        { key: "GITHUB_TOKEN", value: "ghp_test_123456789" },
        { key: "GITHUB_WORKSPACE_REPO", value: "owner/repo" },
      ],
    });

    expect(res.status).toBe(200);
    expect(deps.ensureOwnedProviders).toHaveBeenCalledTimes(1);
    const [{ openclawDir, env }] = deps.ensureOwnedProviders.mock.calls[0];
    expect(openclawDir).toBe("/tmp/openclaw");
    expect(env.PARTICLE_API_KEY).toBe("pai-onboarding-test-123456789");
    const calls = deps.execFileCmd.mock.calls;
    const onboardIndex = calls.findIndex(([file, args]) => file === "openclaw" && args[0] === "onboard");
    const modelsSetIndex = calls.findIndex(([file, args]) => file === "openclaw" && args[0] === "models" && args[1] === "set");
    expect(calls[modelsSetIndex][1]).toEqual(["models", "set", "--", "particle/particle-ai/particle-1"]);
    const ensuredAt = deps.ensureOwnedProviders.mock.invocationCallOrder[0];
    expect(onboardIndex).toBeGreaterThanOrEqual(0);
    expect(ensuredAt).toBeGreaterThan(deps.execFileCmd.mock.invocationCallOrder[onboardIndex]);
    expect(ensuredAt).toBeLessThan(deps.execFileCmd.mock.invocationCallOrder[modelsSetIndex]);
    expect(deps.authProfiles.upsertApiKeyProfileForEnvVar).toHaveBeenCalledWith("particle", "pai-onboarding-test-123456789");
  });

  it("still seeds API-key auth profiles when an import skips openclaw onboard", async () => {
    const deps = createBaseDeps();
    mockGithubVerifyAndCreate();
    deps.fs.existsSync.mockImplementation((targetPath) => targetPath === "/tmp/openclaw/openclaw.json");
    const app = createApp(deps);

    const res = await request(app).post("/api/onboard").send({ ...makeValidBody(), importMode: true });

    expect(res.status).toBe(200);
    expect(
      deps.execFileCmd.mock.calls.some(([file, args]) => file === "openclaw" && args[0] === "onboard"),
    ).toBe(false);
    expect(deps.authProfiles.upsertApiKeyProfileForEnvVar).toHaveBeenCalledWith(
      "openai",
      "sk-test-123456789",
    );
  });

  it("removes stale anthropic token env state when onboarding with an api key", async () => {
    const deps = createBaseDeps();
    deps.readEnvFile.mockReturnValue([
      { key: "ANTHROPIC_TOKEN", value: "sk-ant-oat01-stale-token" },
      { key: "GITHUB_TOKEN", value: "ghp_old" },
    ]);
    deps.fs.readFileSync.mockImplementation((p) => {
      if (p === "/tmp/openclaw/openclaw.json") return "{}";
      if (p === path.join(kSetupDir, "core-prompts", "TOOLS.md")) return "Setup: {{SETUP_UI_URL}}";
      if (p === path.join(kSetupDir, "hourly-git-sync.sh")) return "echo Auto-commit hourly sync";
      return "{}";
    });
    const app = createApp(deps);
    mockGithubVerifyAndCreate();

    const res = await request(app).post("/api/onboard").send({
      modelKey: "anthropic/claude-opus-4-6",
      vars: [
        { key: "ANTHROPIC_API_KEY", value: "sk-ant-api-fresh-123456789" },
        { key: "GITHUB_TOKEN", value: "ghp_test_123456789" },
        { key: "GITHUB_WORKSPACE_REPO", value: "owner/repo" },
        { key: "TELEGRAM_BOT_TOKEN", value: "telegram_123456789" },
      ],
    });

    expect(res.status).toBe(200);
    expect(deps.writeEnvFile).toHaveBeenCalled();
    const savedVars = deps.writeEnvFile.mock.calls.at(-1)[0];
    expect(savedVars.some((entry) => entry.key === "ANTHROPIC_TOKEN")).toBe(false);

    const onboardCall = deps.execFileCmd.mock.calls.find(
      ([file, args]) => file === "openclaw" && args[0] === "onboard",
    );
    expect(onboardCall).toBeTruthy();
    const onboardArgs = onboardCall[1];
    expect(onboardArgs).toContain("--anthropic-api-key");
    expect(onboardArgs).not.toContain("--token-provider");
    expect(onboardArgs).not.toContain("sk-ant-oat01-stale-token");
    expect(onboardCall[2]).toMatchObject({
      env: expect.objectContaining({
        HOME: expect.any(String),
        OPENCLAW_CONFIG_PATH: "/tmp/openclaw/openclaw.json",
        OPENCLAW_STATE_DIR: "/tmp/openclaw",
        XDG_CONFIG_HOME: "/tmp/openclaw",
      }),
    });
  });

  it("sanitizes onboarding command failures to avoid leaking secrets", async () => {
    const deps = createBaseDeps();
    const app = createApp(deps);
    mockGithubVerifyAndCreate();
    deps.execFileCmd.mockRejectedValueOnce(
      new Error('Command failed: openclaw onboard --openai-api-key "sk-test-secret-value"'),
    );

    const res = await request(app).post("/api/onboard").send(makeValidBody());

    expect(res.status).toBe(500);
    expect(res.body).toEqual({
      ok: false,
      error: "Onboarding command failed. Please verify credentials and try again.",
    });
  });

  it("redacts fine-grained GitHub tokens from onboarding errors", async () => {
    const deps = createBaseDeps();
    const app = createApp(deps);
    mockGithubVerifyAndCreate();
    deps.execFileCmd.mockRejectedValueOnce(
      new Error('boom github_pat_super_secret_value openclaw onboard'),
    );

    const res = await request(app).post("/api/onboard").send(makeValidBody());

    expect(res.status).toBe(500);
    expect(res.body.ok).toBe(false);
    expect(res.body.error).not.toContain("github_pat_super_secret_value");
    expect(res.body.error).toContain("***");
  });

  it("returns a helpful OOM message when onboarding runs out of memory", async () => {
    const deps = createBaseDeps();
    const app = createApp(deps);
    mockGithubVerifyAndCreate();
    deps.execFileCmd.mockRejectedValueOnce(
      new Error("FATAL ERROR: Ineffective mark-compacts near heap limit Allocation failed - JavaScript heap out of memory"),
    );

    const res = await request(app).post("/api/onboard").send(makeValidBody());

    expect(res.status).toBe(500);
    expect(res.body).toEqual({
      ok: false,
      error:
        "Onboarding ran out of memory. Please retry, and if it persists increase instance memory.",
    });
  });

  it("returns a helpful GitHub permissions message for repo access failures", async () => {
    const deps = createBaseDeps();
    const app = createApp(deps);
    mockGithubVerifyAndCreate();
    const err = new Error("Command failed: openclaw onboard");
    err.stderr = "remote: Permission to owner/repo denied to user";
    deps.execFileCmd.mockRejectedValueOnce(err);

    const res = await request(app).post("/api/onboard").send(makeValidBody());

    expect(res.status).toBe(500);
    expect(res.body).toEqual({
      ok: false,
      error:
        "GitHub access failed. Verify your token permissions and workspace repo, then try again.",
    });
  });

  it("returns a helpful provider auth message for invalid credentials", async () => {
    const deps = createBaseDeps();
    const app = createApp(deps);
    mockGithubVerifyAndCreate();
    deps.execFileCmd.mockRejectedValueOnce(new Error("invalid_api_key"));

    const res = await request(app).post("/api/onboard").send(makeValidBody());

    expect(res.status).toBe(500);
    expect(res.body).toEqual({
      ok: false,
      error:
        "Model provider authentication failed. Check your API key/token and try again.",
    });
  });

  it("fills missing imported env refs with placeholders during import onboarding", async () => {
    const deps = createBaseDeps();
    mockGithubVerifyAndCreate();
    const files = new Map([
      [
        "/tmp/openclaw/openclaw.json",
        JSON.stringify({
          env: {
            vars: {
              NOTION_API_KEY: "${NOTION_API_KEY}",
            },
          },
          hooks: {
            token: "${WEBHOOK_TOKEN}",
            transformsDir: "/root/.openclaw/hooks/transforms",
          },
          channels: {
            $include: "channels.json",
          },
          gateway: {
            auth: {
              token: "${GATEWAY_AUTH_TOKEN}",
            },
          },
          talk: {
            apiKey: "${ELEVENLABS_API_KEY}",
          },
        }),
      ],
      [
        "/tmp/openclaw/channels.json",
        JSON.stringify({
          slack: {
            botToken: "${SLACK_BOT_TOKEN}",
            appToken: "${SLACK_APP_TOKEN}",
            userToken: "${SLACK_USER_TOKEN}",
          },
        }),
      ],
      ["/tmp/openclaw/.git", "gitdir"],
      [path.join(kSetupDir, "core-prompts", "TOOLS.md"), "Setup: {{SETUP_UI_URL}}"],
      [path.join(kSetupDir, "hourly-git-sync.sh"), "echo Auto-commit hourly sync"],
    ]);
    deps.fs.existsSync.mockImplementation((targetPath) => files.has(targetPath));
    deps.fs.readFileSync.mockImplementation((targetPath) => files.get(targetPath) || "{}");
    deps.fs.writeFileSync.mockImplementation((targetPath, contents) => {
      files.set(targetPath, String(contents));
    });
    const app = createApp(deps);

    const res = await request(app).post("/api/onboard").send({
      ...makeValidBody(),
      vars: makeValidBody().vars.map((entry) =>
        entry.key === "GITHUB_WORKSPACE_REPO"
          ? { ...entry, value: "owner/target-repo" }
          : entry,
      ),
      importMode: true,
    });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true });
    expect(deps.writeEnvFile).toHaveBeenCalledWith(
      expect.arrayContaining([
        { key: "GITHUB_WORKSPACE_REPO", value: "owner/target-repo" },
        { key: "SLACK_BOT_TOKEN", value: "placeholder" },
        { key: "SLACK_APP_TOKEN", value: "placeholder" },
        { key: "SLACK_USER_TOKEN", value: "placeholder" },
        { key: "ELEVENLABS_API_KEY", value: "placeholder" },
        { key: "NOTION_API_KEY", value: "placeholder" },
      ]),
    );
    expect(
      deps.writeEnvFile.mock.calls.some(([vars]) =>
        Array.isArray(vars) &&
        vars.some((entry) => entry.key === "GATEWAY_AUTH_TOKEN"),
      ),
    ).toBe(false);
    expect(files.get("/tmp/openclaw/openclaw.json")).toContain(
      '"token": "${OPENCLAW_GATEWAY_TOKEN}"',
    );
    expect(files.get("/tmp/openclaw/openclaw.json")).toContain(
      '"botToken": "${TELEGRAM_BOT_TOKEN}"',
    );
    expect(files.get("/tmp/openclaw/openclaw.json")).toContain(
      '"usage-tracker"',
    );
    expect(files.get("/tmp/openclaw/openclaw.json")).toContain(
      '"bootstrap-extra-files"',
    );
    expect(files.get("/tmp/openclaw/openclaw.json")).toContain(
      '"strictInlineEval": false',
    );
    expect(files.get("/tmp/openclaw/openclaw.json")).not.toContain(
      '"transformsDir"',
    );
    // Exec approvals live in SQLite on the pin: onboarding never creates the
    // legacy file (issue #23).
    expect(files.has("/tmp/openclaw/exec-approvals.json")).toBe(false);
    expect(gitCallsOf(deps)).toContain(
      "remote add origin https://github.com/owner/target-repo.git",
    );
    expect(deps.execFileCmd).toHaveBeenCalledWith(
      "openclaw",
      ["models", "set", "--", "openai/gpt-5.1-codex"],
      expect.objectContaining({
        env: expect.objectContaining({ OPENCLAW_GATEWAY_TOKEN: "tok" }),
      }),
    );
  });

  it("does not treat nested openclaw config as an imported config during completion", async () => {
    const deps = createBaseDeps();
    mockGithubVerifyAndCreate();
    const files = new Map([
      [
        "/tmp/openclaw/.openclaw/openclaw.json",
        JSON.stringify({
          agents: {
            defaults: {
              model: {
                primary: "openai/gpt-5.1-codex",
              },
            },
          },
        }),
      ],
      [path.join(kSetupDir, "core-prompts", "TOOLS.md"), "Setup: {{SETUP_UI_URL}}"],
      [path.join(kSetupDir, "hourly-git-sync.sh"), "echo Auto-commit hourly sync"],
    ]);
    deps.fs.existsSync.mockImplementation((targetPath) => files.has(targetPath));
    deps.fs.readFileSync.mockImplementation((targetPath) => files.get(targetPath) || "{}");
    deps.fs.writeFileSync.mockImplementation((targetPath, contents) => {
      files.set(targetPath, String(contents));
    });
    const app = createApp(deps);

    const res = await request(app).post("/api/onboard").send({
      ...makeValidBody(),
      importMode: true,
    });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true });
    expect(
      deps.execFileCmd.mock.calls.some(
        ([file, args]) => file === "openclaw" && args[0] === "onboard",
      ),
    ).toBe(true);
    expect(gitCallsOf(deps).some((args) => args.startsWith("remote set-url"))).toBe(false);
    expect(gitCallsOf(deps)).toContain("remote add origin https://github.com/owner/repo.git");
  });

  it("creates the target repo during import onboarding before git-sync", async () => {
    const deps = createBaseDeps();
    mockGithubVerifyAndCreate({
      repoStatus: 404,
      repoOk: false,
      createOk: true,
      login: "owner",
    });
    const files = new Map([
      ["/tmp/openclaw/openclaw.json", JSON.stringify({ gateway: { auth: {} } })],
      ["/tmp/openclaw/.git", "gitdir"],
      [path.join(kSetupDir, "core-prompts", "TOOLS.md"), "Setup: {{SETUP_UI_URL}}"],
      [path.join(kSetupDir, "hourly-git-sync.sh"), "echo Auto-commit hourly sync"],
    ]);
    deps.fs.existsSync.mockImplementation((targetPath) => files.has(targetPath));
    deps.fs.readFileSync.mockImplementation((targetPath) => files.get(targetPath) || "{}");
    deps.fs.writeFileSync.mockImplementation((targetPath, contents) => {
      files.set(targetPath, String(contents));
    });
    const app = createApp(deps);

    const res = await request(app).post("/api/onboard").send({
      ...makeValidBody(),
      vars: makeValidBody().vars.map((entry) =>
        entry.key === "GITHUB_WORKSPACE_REPO"
          ? { ...entry, value: "owner/import-target" }
          : entry,
      ),
      importMode: true,
    });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true });
    expect(global.fetch).toHaveBeenCalledWith(
      "https://api.github.com/user/repos",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({
          name: "import-target",
          private: true,
          auto_init: false,
        }),
      }),
    );
    expect(gitCallsOf(deps)).toContain(
      "remote add origin https://github.com/owner/import-target.git",
    );
    expect(
      deps.execFileCmd.mock.calls.some(([file, args]) =>
        file === "alphaclaw" &&
        Array.isArray(args) &&
        args.join(" ").includes("git-sync -m imported existing setup via AlphaClaw"),
      ),
    ).toBe(true);
  });

  it("rejects nested .openclaw import sources during scan", async () => {
    const deps = createBaseDeps();
    const tempDir = path.join(os.tmpdir(), "alphaclaw-import-nested");
    deps.fs.existsSync.mockImplementation((targetPath) => targetPath === tempDir);
    deps.fs.statSync.mockImplementation((targetPath) => {
      if (targetPath === tempDir || targetPath === `${tempDir}/.openclaw`) {
        return { isFile: () => false, isDirectory: () => true };
      }
      if (targetPath === `${tempDir}/.openclaw/openclaw.json`) {
        return { isFile: () => true, isDirectory: () => false };
      }
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    });
    deps.fs.readdirSync.mockImplementation((targetPath) => {
      if (targetPath === tempDir) {
        return [{ name: ".openclaw", isFile: () => false, isDirectory: () => true }];
      }
      if (targetPath === `${tempDir}/.openclaw`) {
        return [{ name: "openclaw.json", isFile: () => true, isDirectory: () => false }];
      }
      return [];
    });
    deps.fs.readFileSync.mockImplementation((targetPath) =>
      targetPath === `${tempDir}/.openclaw/openclaw.json` ? "{}" : "{}",
    );
    const app = createApp(deps);

    const res = await request(app).post("/api/onboard/import/scan").send({ tempDir });

    expect(res.status).toBe(400);
    expect(res.body).toEqual({
      ok: false,
      error:
        "This import source contains a nested .openclaw config. Point the source at the OpenClaw root itself, or at a workspace-only repo instead.",
    });
  });

  it("promotes workspace-only imports into WORKSPACE_DIR", async () => {
    const deps = createBaseDeps();
    const tempDir = path.join(os.tmpdir(), "alphaclaw-import-workspace");
    deps.fs.existsSync.mockImplementation((targetPath) => {
      if (
        targetPath === tempDir ||
        targetPath === `${tempDir}/workspace` ||
        targetPath === `${tempDir}/workspace/skills` ||
        targetPath === `${tempDir}/workspace/skills/email`
      ) {
        return true;
      }
      return false;
    });
    deps.fs.statSync.mockImplementation((targetPath) => {
      if (
        targetPath === tempDir ||
        targetPath === `${tempDir}/workspace` ||
        targetPath === `${tempDir}/workspace/skills` ||
        targetPath === `${tempDir}/workspace/skills/email`
      ) {
        return { isFile: () => false, isDirectory: () => true };
      }
      if (targetPath === `${tempDir}/workspace/skills/email/SKILL.md`) {
        return { isFile: () => true, isDirectory: () => false };
      }
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    });
    deps.fs.readdirSync.mockImplementation((targetPath) => {
      if (targetPath === tempDir) {
        return [{ name: "workspace", isFile: () => false, isDirectory: () => true }];
      }
      if (targetPath === `${tempDir}/workspace`) {
        return [{ name: "skills", isFile: () => false, isDirectory: () => true }];
      }
      if (targetPath === `${tempDir}/workspace/skills`) {
        return [{ name: "email", isFile: () => false, isDirectory: () => true }];
      }
      if (targetPath === `${tempDir}/workspace/skills/email`) {
        return [{ name: "SKILL.md", isFile: () => true, isDirectory: () => false }];
      }
      return [];
    });
    deps.fs.readFileSync.mockImplementation(() => "{}");
    const app = createApp(deps);

    const res = await request(app).post("/api/onboard/import/apply").send({
      tempDir,
      approvedSecrets: [],
      skipSecretExtraction: true,
    });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      ok: true,
      sourceLayout: {
        kind: "workspace-only",
        supported: true,
        promoteSourceSubdir: "workspace",
      },
    });
    expect(deps.fs.renameSync).toHaveBeenCalledWith(
      `${tempDir}/workspace`,
      deps.constants.WORKSPACE_DIR,
    );
  });

  it("allows import apply when OPENCLAW_DIR already has partial runtime state", async () => {
    const deps = createBaseDeps();
    const rootDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "alphaclaw-routes-import-"),
    );
    const tempDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "alphaclaw-import-route-"),
    );
    const openclawDir = path.join(rootDir, ".openclaw");
    const workspaceDir = path.join(openclawDir, "workspace");

    deps.fs = fs;
    deps.constants = {
      ...deps.constants,
      OPENCLAW_DIR: openclawDir,
      WORKSPACE_DIR: workspaceDir,
      kOnboardingMarkerPath: path.join(rootDir, "onboarded.json"),
    };

    try {
      fs.mkdirSync(path.join(openclawDir, "agents", "main", "agent"), {
        recursive: true,
      });
      fs.writeFileSync(
        path.join(openclawDir, "exec-approvals.json"),
        JSON.stringify({ version: 1 }, null, 2),
      );
      fs.writeFileSync(
        path.join(openclawDir, "agents", "main", "agent", "auth-profiles.json"),
        JSON.stringify({ version: 1, profiles: {} }, null, 2),
      );

      fs.writeFileSync(
        path.join(tempDir, "openclaw.json"),
        JSON.stringify(
          {
            channels: {
              $include: "channels.json",
            },
            hooks: {
              token: "repo-hook-token",
            },
          },
          null,
          2,
        ),
      );
      fs.writeFileSync(
        path.join(tempDir, "channels.json"),
        JSON.stringify(
          {
            telegram: {
              botToken: "${TELEGRAM_BOT_TOKEN}",
            },
          },
          null,
          2,
        ),
      );

      const app = createApp(deps);
      const res = await request(app).post("/api/onboard/import/apply").send({
        tempDir,
        approvedSecrets: [],
        skipSecretExtraction: true,
      });

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        ok: true,
        sourceLayout: {
          kind: "full-openclaw-root",
          supported: true,
          promoteSourceSubdir: "",
        },
      });
      expect(
        JSON.parse(fs.readFileSync(path.join(openclawDir, "channels.json"), "utf8")),
      ).toEqual({
        telegram: {
          botToken: "${TELEGRAM_BOT_TOKEN}",
        },
      });
      expect(fs.existsSync(path.join(openclawDir, "exec-approvals.json"))).toBe(
        true,
      );
      expect(
        fs.existsSync(
          path.join(openclawDir, "agents", "main", "agent", "auth-profiles.json"),
        ),
      ).toBe(true);
    } finally {
      fs.rmSync(rootDir, { recursive: true, force: true });
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("skips all deployment authority settings from an approved real dotenv import", async () => {
    const { kDeploymentOnlyEnvKeys } = require("../../lib/server/deployment-only-env");
    const { detectSecrets } = require("../../lib/server/onboarding/import/secret-detector");
    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "alphaclaw-import-authority-live-"));
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "alphaclaw-import-authority-source-"));
    const deps = createBaseDeps();
    const openclawDir = path.join(rootDir, ".openclaw");
    deps.fs = fs;
    deps.constants = {
      ...deps.constants,
      OPENCLAW_DIR: openclawDir,
      WORKSPACE_DIR: path.join(openclawDir, "workspace"),
      kOnboardingMarkerPath: path.join(rootDir, "onboarded.json"),
    };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      fs.writeFileSync(path.join(tempDir, "openclaw.json"), "{}");
      fs.writeFileSync(path.join(tempDir, ".env"), [
        ...kDeploymentOnlyEnvKeys.map((key) => `${key}=synthetic-untrusted-value`),
        "CUSTOM_FLAG=allowed",
      ].join("\n"));
      const approvedSecrets = detectSecrets({ fs, baseDir: tempDir, envFiles: [".env"] });
      expect(approvedSecrets).toHaveLength(kDeploymentOnlyEnvKeys.length + 1);
      const res = await request(createApp(deps)).post("/api/onboard/import/apply").send({ tempDir, approvedSecrets });
      expect(res.status).toBe(200);
      expect(res.body.skippedReservedKeys).toEqual(kDeploymentOnlyEnvKeys);
      expect(deps.writeEnvFile).toHaveBeenCalledExactlyOnceWith([{ key: "CUSTOM_FLAG", value: "allowed" }]);
      expect(deps.reloadEnv).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(warn.mock.calls)).not.toContain("synthetic-untrusted-value");
    } finally {
      warn.mockRestore();
      fs.rmSync(rootDir, { recursive: true, force: true });
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("returns unresolved placeholder review data after import apply", async () => {
    const deps = createBaseDeps();
    const tempDir = path.join(os.tmpdir(), "alphaclaw-import-placeholder-review");
    const fileEntry = (name) => ({
      name,
      isFile: () => true,
      isDirectory: () => false,
    });
    const dirEntry = (name) => ({
      name,
      isFile: () => false,
      isDirectory: () => true,
    });
    const files = new Map([
      [
        path.join(tempDir, "openclaw.json"),
        JSON.stringify({
          env: {
            vars: {
              NOTION_API_KEY: "${NOTION_API_KEY}",
            },
          },
          channels: {
            $include: "channels.json",
          },
          gateway: {
            auth: {
              token: "${GATEWAY_AUTH_TOKEN}",
            },
          },
          hooks: {
            token: "repo-hook-token",
          },
        }),
      ],
      [
        path.join(tempDir, "channels.json"),
        JSON.stringify({
          slack: {
            botToken: "${SLACK_BOT_TOKEN}",
            appToken: "${SLACK_APP_TOKEN}",
          },
        }),
      ],
    ]);
    const directories = new Set([tempDir]);
    deps.readEnvFile.mockReturnValue([
      { key: "NOTION_API_KEY", value: "notion-live-value" },
    ]);
    deps.fs.existsSync.mockImplementation(
      (targetPath) => directories.has(targetPath) || files.has(targetPath),
    );
    deps.fs.statSync.mockImplementation((targetPath) => {
      if (directories.has(targetPath)) {
        return { isFile: () => false, isDirectory: () => true };
      }
      if (files.has(targetPath)) {
        return { isFile: () => true, isDirectory: () => false };
      }
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    });
    deps.fs.readdirSync.mockImplementation((targetPath) => {
      if (targetPath === tempDir) {
        return [fileEntry("openclaw.json"), fileEntry("channels.json")];
      }
      if (targetPath === deps.constants.OPENCLAW_DIR) {
        return [];
      }
      if (targetPath === path.join(tempDir, "workspace")) {
        return [];
      }
      return [];
    });
    deps.fs.readFileSync.mockImplementation((targetPath) => files.get(targetPath) || "{}");
    deps.fs.writeFileSync.mockImplementation((targetPath, contents) => {
      files.set(targetPath, String(contents));
    });
    deps.fs.renameSync.mockImplementation((sourcePath, targetPath) => {
      // writeFileAtomic (fix wave PR 7): `<path>.<pid>.tmp` → path replays the
      // temp write at its final path, like the default mock does.
      if (/\.tmp$/.test(String(sourcePath)) && files.has(sourcePath)) {
        files.set(targetPath, files.get(sourcePath));
        files.delete(sourcePath);
        return;
      }
      if (sourcePath === tempDir && targetPath === deps.constants.OPENCLAW_DIR) {
        directories.delete(tempDir);
        directories.add(targetPath);
        for (const [filePath, contents] of [...files.entries()]) {
          if (!filePath.startsWith(`${sourcePath}/`)) continue;
          files.delete(filePath);
          files.set(`${targetPath}${filePath.slice(sourcePath.length)}`, contents);
        }
        return;
      }
      throw new Error(`Unexpected rename from ${sourcePath} to ${targetPath}`);
    });
    const app = createApp(deps);

    const res = await request(app).post("/api/onboard/import/apply").send({
      tempDir,
      approvedSecrets: [],
      skipSecretExtraction: true,
    });

    expect(res.status).toBe(200);
    expect(res.body.placeholderReview).toEqual({
      found: true,
      count: 2,
      vars: [
        { key: "SLACK_APP_TOKEN", status: "missing" },
        { key: "SLACK_BOT_TOKEN", status: "missing" },
      ],
    });
    expect(files.get(path.join(deps.constants.OPENCLAW_DIR, "openclaw.json"))).toContain(
      '"token": "${OPENCLAW_GATEWAY_TOKEN}"',
    );
    expect(files.get(path.join(deps.constants.OPENCLAW_DIR, "openclaw.json"))).toContain(
      '"token": "${WEBHOOK_TOKEN}"',
    );
  });

  it("keeps imported channels enabled and clears pairing allowlists during import apply", async () => {
    const deps = createBaseDeps();
    const tempDir = path.join(os.tmpdir(), "alphaclaw-import-reset-pairings");
    const fileEntry = (name) => ({
      name,
      isFile: () => true,
      isDirectory: () => false,
    });
    const dirEntry = (name) => ({
      name,
      isFile: () => false,
      isDirectory: () => true,
    });
    const files = new Map([
      [
        path.join(tempDir, "openclaw.json"),
        JSON.stringify({
          channels: {
            $include: "channels.json",
          },
        }),
      ],
      [
        path.join(tempDir, "channels.json"),
        JSON.stringify({
          telegram: {
            enabled: true,
            botToken: "${TELEGRAM_BOT_TOKEN}",
            dmPolicy: "allowlist",
            accounts: {
              midas: {
                enabled: true,
                allowFrom: ["legacy-user"],
              },
            },
            groupAllowFrom: ["telegram-user"],
            groups: {
              "-100123": {
                enabled: true,
              },
            },
          },
          discord: {
            enabled: true,
            dmPolicy: "allowlist",
            token: "${DISCORD_BOT_TOKEN}",
            allowFrom: ["discord-user"],
          },
        }),
      ],
      [
        path.join(tempDir, "credentials", "telegram-main-allowFrom.json"),
        JSON.stringify({
          allowFrom: ["telegram-user"],
          source: "imported",
        }),
      ],
      [
        path.join(tempDir, "credentials", "discord-main-allowFrom.json"),
        JSON.stringify({
          allowFrom: ["discord-user"],
          source: "imported",
        }),
      ],
    ]);
    const directories = new Set([tempDir, path.join(tempDir, "credentials")]);
    deps.fs.existsSync.mockImplementation(
      (targetPath) => directories.has(targetPath) || files.has(targetPath),
    );
    deps.fs.statSync.mockImplementation((targetPath) => {
      if (directories.has(targetPath)) {
        return { isFile: () => false, isDirectory: () => true };
      }
      if (files.has(targetPath)) {
        return { isFile: () => true, isDirectory: () => false };
      }
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    });
    deps.fs.readdirSync.mockImplementation((targetPath) => {
      if (targetPath === tempDir) {
        return [
          fileEntry("openclaw.json"),
          fileEntry("channels.json"),
          dirEntry("credentials"),
        ];
      }
      if (targetPath === path.join(tempDir, "credentials")) {
        return [
          fileEntry("telegram-main-allowFrom.json"),
          fileEntry("discord-main-allowFrom.json"),
        ];
      }
      if (targetPath === deps.constants.OPENCLAW_DIR) {
        return [];
      }
      if (targetPath === path.join(deps.constants.OPENCLAW_DIR, "credentials")) {
        return ["telegram-main-allowFrom.json", "discord-main-allowFrom.json"];
      }
      return [];
    });
    deps.fs.readFileSync.mockImplementation(
      (targetPath) => files.get(targetPath) || "{}",
    );
    deps.fs.writeFileSync.mockImplementation((targetPath, contents) => {
      files.set(targetPath, String(contents));
    });
    deps.fs.renameSync.mockImplementation((sourcePath, targetPath) => {
      // writeFileAtomic (fix wave PR 7): `<path>.<pid>.tmp` → path replays the
      // temp write at its final path, like the default mock does.
      if (/\.tmp$/.test(String(sourcePath)) && files.has(sourcePath)) {
        files.set(targetPath, files.get(sourcePath));
        files.delete(sourcePath);
        return;
      }
      if (sourcePath === tempDir && targetPath === deps.constants.OPENCLAW_DIR) {
        for (const directoryPath of [...directories]) {
          if (
            directoryPath === sourcePath ||
            directoryPath.startsWith(`${sourcePath}/`)
          ) {
            directories.delete(directoryPath);
            directories.add(`${targetPath}${directoryPath.slice(sourcePath.length)}`);
          }
        }
        for (const [filePath, contents] of [...files.entries()]) {
          if (!filePath.startsWith(`${sourcePath}/`)) continue;
          files.delete(filePath);
          files.set(`${targetPath}${filePath.slice(sourcePath.length)}`, contents);
        }
        return;
      }
      throw new Error(`Unexpected rename from ${sourcePath} to ${targetPath}`);
    });
    const app = createApp(deps);

    const res = await request(app).post("/api/onboard/import/apply").send({
      tempDir,
      approvedSecrets: [],
      skipSecretExtraction: true,
    });

    expect(res.status).toBe(200);
    expect(
      JSON.parse(files.get(path.join(deps.constants.OPENCLAW_DIR, "channels.json"))),
    ).toEqual({
      telegram: {
        enabled: true,
        botToken: "${TELEGRAM_BOT_TOKEN}",
        dmPolicy: "pairing",
        groupAllowFrom: [],
        groups: {
          "-100123": {
            enabled: true,
          },
        },
      },
      discord: {
        enabled: true,
        dmPolicy: "pairing",
        token: "${DISCORD_BOT_TOKEN}",
        allowFrom: [],
      },
    });
    expect(
      JSON.parse(
        files.get(
          path.join(
            deps.constants.OPENCLAW_DIR,
            "credentials",
            "telegram-main-allowFrom.json",
          ),
        ),
      ),
    ).toEqual({
      allowFrom: [],
      source: "imported",
    });
    expect(
      JSON.parse(
        files.get(
          path.join(
            deps.constants.OPENCLAW_DIR,
            "credentials",
            "discord-main-allowFrom.json",
          ),
        ),
      ),
    ).toEqual({
      allowFrom: [],
      source: "imported",
    });
  });

  it("returns prefill values from included channel config files during import apply", async () => {
    const deps = createBaseDeps();
    const tempDir = path.join(os.tmpdir(), "alphaclaw-import-prefill-includes");
    const fileEntry = (name) => ({
      name,
      isFile: () => true,
      isDirectory: () => false,
    });
    const files = new Map([
      [
        path.join(tempDir, "openclaw.json"),
        JSON.stringify({
          channels: {
            $include: "channels.json",
          },
        }),
      ],
      [
        path.join(tempDir, "channels.json"),
        JSON.stringify({
          discord: {
            enabled: true,
            token: "MTQ3discord-secret",
          },
        }),
      ],
    ]);
    const directories = new Set([tempDir]);
    deps.fs.existsSync.mockImplementation(
      (targetPath) => directories.has(targetPath) || files.has(targetPath),
    );
    deps.fs.statSync.mockImplementation((targetPath) => {
      if (directories.has(targetPath)) {
        return { isFile: () => false, isDirectory: () => true };
      }
      if (files.has(targetPath)) {
        return { isFile: () => true, isDirectory: () => false };
      }
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    });
    deps.fs.readdirSync.mockImplementation((targetPath) => {
      if (targetPath === tempDir) {
        return [fileEntry("openclaw.json"), fileEntry("channels.json")];
      }
      if (targetPath === deps.constants.OPENCLAW_DIR) {
        return [];
      }
      return [];
    });
    deps.fs.readFileSync.mockImplementation(
      (targetPath) => files.get(targetPath) || "{}",
    );
    deps.fs.writeFileSync.mockImplementation((targetPath, contents) => {
      files.set(targetPath, String(contents));
    });
    deps.fs.renameSync.mockImplementation((sourcePath, targetPath) => {
      // writeFileAtomic (fix wave PR 7): `<path>.<pid>.tmp` → path replays the
      // temp write at its final path, like the default mock does.
      if (/\.tmp$/.test(String(sourcePath)) && files.has(sourcePath)) {
        files.set(targetPath, files.get(sourcePath));
        files.delete(sourcePath);
        return;
      }
      if (sourcePath === tempDir && targetPath === deps.constants.OPENCLAW_DIR) {
        directories.delete(tempDir);
        directories.add(targetPath);
        for (const [filePath, contents] of [...files.entries()]) {
          if (!filePath.startsWith(`${sourcePath}/`)) continue;
          files.delete(filePath);
          files.set(`${targetPath}${filePath.slice(sourcePath.length)}`, contents);
        }
        return;
      }
      throw new Error(`Unexpected rename from ${sourcePath} to ${targetPath}`);
    });
    const app = createApp(deps);

    const res = await request(app).post("/api/onboard/import/apply").send({
      tempDir,
      approvedSecrets: [],
      skipSecretExtraction: true,
    });

    expect(res.status).toBe(200);
    expect(res.body.preFill).toEqual({
      DISCORD_BOT_TOKEN: "MTQ3discord-secret",
    });
  });

  it("canonicalizes imported env refs for known config paths during import apply", async () => {
    const deps = createBaseDeps();
    const tempDir = path.join(os.tmpdir(), "alphaclaw-import-canonical-env-ref");
    const fileEntry = (name) => ({
      name,
      isFile: () => true,
      isDirectory: () => false,
    });
    const files = new Map([
      [
        path.join(tempDir, "openclaw.json"),
        JSON.stringify({
          tools: {
            web: {
              search: {
                provider: "brave",
                apiKey: "${REDACTED_USE_ENV_VAR}",
              },
            },
          },
        }),
      ],
      [path.join(tempDir, ".env"), "REDACTED_USE_ENV_VAR=brave-live-value\n"],
    ]);
    const directories = new Set([tempDir]);
    deps.fs.existsSync.mockImplementation(
      (targetPath) => directories.has(targetPath) || files.has(targetPath),
    );
    deps.fs.statSync.mockImplementation((targetPath) => {
      if (directories.has(targetPath)) {
        return { isFile: () => false, isDirectory: () => true };
      }
      if (files.has(targetPath)) {
        return { isFile: () => true, isDirectory: () => false };
      }
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    });
    deps.fs.readdirSync.mockImplementation((targetPath) => {
      if (targetPath === tempDir) {
        return [fileEntry("openclaw.json"), fileEntry(".env")];
      }
      if (targetPath === deps.constants.OPENCLAW_DIR) {
        return [];
      }
      return [];
    });
    deps.fs.readFileSync.mockImplementation(
      (targetPath) => files.get(targetPath) || "{}",
    );
    deps.fs.writeFileSync.mockImplementation((targetPath, contents) => {
      files.set(targetPath, String(contents));
    });
    deps.fs.renameSync.mockImplementation((sourcePath, targetPath) => {
      // writeFileAtomic (fix wave PR 7): `<path>.<pid>.tmp` → path replays the
      // temp write at its final path, like the default mock does.
      if (/\.tmp$/.test(String(sourcePath)) && files.has(sourcePath)) {
        files.set(targetPath, files.get(sourcePath));
        files.delete(sourcePath);
        return;
      }
      if (sourcePath === tempDir && targetPath === deps.constants.OPENCLAW_DIR) {
        directories.delete(tempDir);
        directories.add(targetPath);
        for (const [filePath, contents] of [...files.entries()]) {
          if (!filePath.startsWith(`${sourcePath}/`)) continue;
          files.delete(filePath);
          files.set(`${targetPath}${filePath.slice(sourcePath.length)}`, contents);
        }
        return;
      }
      throw new Error(`Unexpected rename from ${sourcePath} to ${targetPath}`);
    });
    const app = createApp(deps);

    const res = await request(app).post("/api/onboard/import/apply").send({
      tempDir,
      approvedSecrets: [
        {
          file: ".env",
          configPath: ".env:REDACTED_USE_ENV_VAR",
          key: "REDACTED_USE_ENV_VAR",
          value: "brave-live-value",
          maskedValue: "brav****alue",
          suggestedEnvVar: "REDACTED_USE_ENV_VAR",
          confidence: "high",
          source: "env-file",
          fileName: ".env",
        },
      ],
      skipSecretExtraction: false,
    });

    expect(res.status).toBe(200);
    expect(res.body.placeholderReview).toEqual({
      found: false,
      count: 0,
      vars: [],
    });
    expect(res.body.canonicalizedEnvRefs).toBe(1);
    expect(deps.writeEnvFile).toHaveBeenCalledWith([
      { key: "BRAVE_API_KEY", value: "brave-live-value" },
    ]);
    const importedConfig = files.get(
      path.join(deps.constants.OPENCLAW_DIR, "openclaw.json"),
    );
    expect(importedConfig).toContain('"apiKey": "${BRAVE_API_KEY}"');
    expect(importedConfig).not.toContain("REDACTED_USE_ENV_VAR");
  });

  it("rejects import apply when approved secrets were not in the server scan", async () => {
    const deps = createBaseDeps();
    const tempDir = path.join(os.tmpdir(), "alphaclaw-import-invalid-secret");
    const files = new Map([
      [
        path.join(tempDir, "openclaw.json"),
        JSON.stringify({
          models: {
            providers: {
              openai: {
                apiKey: "sk-live-real-secret",
              },
            },
          },
        }),
      ],
    ]);
    deps.fs.existsSync.mockImplementation(
      (targetPath) => targetPath === tempDir || files.has(targetPath),
    );
    deps.fs.statSync.mockImplementation((targetPath) => {
      if (targetPath === tempDir) {
        return { isFile: () => false, isDirectory: () => true };
      }
      if (files.has(targetPath)) {
        return { isFile: () => true, isDirectory: () => false };
      }
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    });
    deps.fs.readdirSync.mockImplementation((targetPath) => {
      if (targetPath === tempDir) {
        return [{ name: "openclaw.json", isFile: () => true, isDirectory: () => false }];
      }
      return [];
    });
    deps.fs.readFileSync.mockImplementation((targetPath) => files.get(targetPath) || "{}");
    const app = createApp(deps);

    const res = await request(app).post("/api/onboard/import/apply").send({
      tempDir,
      approvedSecrets: [
        {
          file: "../outside.json",
          configPath: "models.providers.openai.apiKey",
          value: "sk-live-real-secret",
          suggestedEnvVar: "BAD KEY",
        },
      ],
      skipSecretExtraction: false,
    });

    expect(res.status).toBe(400);
    expect(res.body).toEqual({
      ok: false,
      error: "Invalid approved secrets payload",
    });
    expect(deps.writeEnvFile).not.toHaveBeenCalled();
  });
});

describe("server/routes/onboarding additional coverage", () => {
  it("initializes the workspace repo with git argv in OPENCLAW_DIR, in order", async () => {
    const deps = createBaseDeps();
    mockHappyPathFiles(deps);
    const app = createApp(deps);
    mockGithubVerifyAndCreate();

    const res = await request(app).post("/api/onboard").send(makeValidBody());

    expect(res.status).toBe(200);
    expect(gitCallsOf(deps)).toEqual([
      "init -b main",
      "remote add origin https://github.com/owner/repo.git",
      "config user.email agent@alphaclaw.md",
      "config user.name AlphaClaw Agent",
    ]);
    for (const [file, , opts] of deps.execFileCmd.mock.calls) {
      if (file === "git") expect(opts).toEqual({ cwd: "/tmp/openclaw" });
    }
    expect(deps.shellCmd).not.toHaveBeenCalled();
  });

  it("stops the git setup at the first failing step", async () => {
    const deps = createBaseDeps();
    mockHappyPathFiles(deps);
    deps.execFileCmd.mockImplementation(async (file, args) => {
      if (file === "git" && args[0] === "remote") throw new Error("fatal: remote origin already exists");
      return "";
    });
    const app = createApp(deps);
    mockGithubVerifyAndCreate();

    const res = await request(app).post("/api/onboard").send(makeValidBody());

    expect(res.status).toBe(500);
    expect(gitCallsOf(deps)).toEqual([
      "init -b main",
      "remote add origin https://github.com/owner/repo.git",
    ]);
  });

  const { getImportedPlaceholderReview } = require("../../lib/server/onboarding");

  beforeEach(() => {
    global.fetch = vi.fn();
  });

  const mockHappyPathFiles = (deps) => {
    deps.fs.readFileSync.mockImplementation((p) => {
      if (p === "/tmp/openclaw/openclaw.json") return "{}";
      if (p === path.join(kSetupDir, "core-prompts", "TOOLS.md"))
        return "Setup: {{SETUP_UI_URL}}";
      if (p === path.join(kSetupDir, "hourly-git-sync.sh"))
        return "echo Auto-commit hourly sync";
      return "{}";
    });
  };

  it("maps repo-exists shell failures to a friendly message", async () => {
    const deps = createBaseDeps();
    const app = createApp(deps);
    mockGithubVerifyAndCreate();
    deps.execFileCmd.mockRejectedValueOnce(
      new Error("fatal: remote repo already exists on origin"),
    );

    const res = await request(app).post("/api/onboard").send(makeValidBody());

    expect(res.status).toBe(500);
    expect(res.body).toEqual({
      ok: false,
      error:
        "Repository setup failed because the target repo already exists or is unavailable.",
    });
  });

  it("maps network shell failures to a friendly message", async () => {
    const deps = createBaseDeps();
    const app = createApp(deps);
    mockGithubVerifyAndCreate();
    deps.execFileCmd.mockRejectedValueOnce(new Error("connect ETIMEDOUT 1.2.3.4:443"));

    const res = await request(app).post("/api/onboard").send(makeValidBody());

    expect(res.status).toBe(500);
    expect(res.body).toEqual({
      ok: false,
      error: "Network error during onboarding. Please retry in a minute.",
    });
  });

  it("short-circuits github verification when already onboarded", async () => {
    const deps = createBaseDeps({ onboarded: true });
    const app = createApp(deps);

    const res = await request(app).post("/api/onboard/github/verify").send({
      repo: "owner/repo",
      token: "ghp_token",
    });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: false, error: "Already onboarded" });
  });

  it("requires repo and token for github verification", async () => {
    const deps = createBaseDeps();
    const app = createApp(deps);

    const res = await request(app)
      .post("/api/onboard/github/verify")
      .send({ repo: "", token: "" });

    expect(res.status).toBe(400);
    expect(res.body).toEqual({
      ok: false,
      error: "GitHub token and workspace repo are required",
    });
  });

  it("returns a sanitized 500 when github verification throws", async () => {
    const deps = createBaseDeps();
    deps.resolveGithubRepoUrl.mockImplementation(() => {
      throw new Error("resolver exploded");
    });
    const app = createApp(deps);

    const res = await request(app).post("/api/onboard/github/verify").send({
      repo: "owner/repo",
      token: "ghp_token",
    });

    expect(res.status).toBe(500);
    expect(res.body.ok).toBe(false);
    expect(res.body.error).toContain("resolver exploded");
  });

  it("returns clone failures from existing-mode github verification", async () => {
    const deps = createBaseDeps();
    deps.execFileCmd.mockImplementationOnce(async (file) => {
      if (file === "git") throw new Error("clone blew up");
      return "";
    });
    global.fetch
      .mockResolvedValueOnce({
        ok: true,
        headers: { get: () => "repo" },
        json: async () => ({ login: "owner" }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ full_name: "owner/source" }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => [{ sha: "abc" }],
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => [{ name: "src", type: "dir" }],
      });
    const app = createApp(deps);

    const res = await request(app).post("/api/onboard/github/verify").send({
      repo: "owner/source",
      token: "ghp_token",
      mode: "existing",
    });

    expect(res.status).toBe(400);
    expect(res.body).toEqual({
      ok: false,
      error: "Failed to clone repo: clone blew up",
    });
  });

  it("short-circuits import scan when already onboarded", async () => {
    const deps = createBaseDeps({ onboarded: true });
    const app = createApp(deps);

    const res = await request(app)
      .post("/api/onboard/import/scan")
      .send({ tempDir: path.join(os.tmpdir(), "alphaclaw-import-x") });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: false, error: "Already onboarded" });
  });

  it("rejects import scans with invalid temp directories", async () => {
    const deps = createBaseDeps();
    const app = createApp(deps);

    const res = await request(app)
      .post("/api/onboard/import/scan")
      .send({ tempDir: "/etc/passwd" });

    expect(res.status).toBe(400);
    expect(res.body).toEqual({ ok: false, error: "Invalid temp directory" });
  });

  it("rejects import scans when the temp directory is gone", async () => {
    const deps = createBaseDeps();
    const app = createApp(deps);

    const res = await request(app)
      .post("/api/onboard/import/scan")
      .send({ tempDir: path.join(os.tmpdir(), "alphaclaw-import-missing") });

    expect(res.status).toBe(400);
    expect(res.body).toEqual({ ok: false, error: "Temp directory not found" });
  });

  it("returns scan results with secrets and prefill values", async () => {
    const deps = createBaseDeps();
    const tempDir = path.join(os.tmpdir(), "alphaclaw-import-scan-ok");
    const configPath = path.join(tempDir, "openclaw.json");
    const config = JSON.stringify({
      models: {
        providers: {
          openai: { apiKey: "sk-live-super-secret-key-123456" },
        },
      },
      channels: {
        telegram: { botToken: "123456:telegram-bot-secret" },
      },
    });
    deps.fs.existsSync.mockImplementation(
      (targetPath) => targetPath === tempDir || targetPath === configPath,
    );
    deps.fs.statSync.mockImplementation((targetPath) => {
      if (targetPath === tempDir) {
        return { isFile: () => false, isDirectory: () => true };
      }
      if (targetPath === configPath) {
        return { isFile: () => true, isDirectory: () => false };
      }
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    });
    deps.fs.readdirSync.mockImplementation((targetPath) =>
      targetPath === tempDir
        ? [{ name: "openclaw.json", isFile: () => true, isDirectory: () => false }]
        : [],
    );
    deps.fs.readFileSync.mockImplementation((targetPath) => {
      if (targetPath === configPath) return config;
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    });
    const app = createApp(deps);

    const res = await request(app)
      .post("/api/onboard/import/scan")
      .send({ tempDir });

    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.sourceLayout.kind).toBe("full-openclaw-root");
    expect(
      res.body.secrets.some(
        (secret) => secret.configPath === "models.providers.openai.apiKey",
      ),
    ).toBe(true);
    expect(res.body.preFill.TELEGRAM_BOT_TOKEN).toBe("123456:telegram-bot-secret");
  });

  it("returns a sanitized 500 when import scan throws", async () => {
    const deps = createBaseDeps();
    const tempDir = path.join(os.tmpdir(), "alphaclaw-import-scan-throws");
    deps.fs.existsSync.mockImplementation((targetPath) => {
      if (targetPath === tempDir) throw new Error("existsSync exploded");
      return false;
    });
    const app = createApp(deps);

    const res = await request(app)
      .post("/api/onboard/import/scan")
      .send({ tempDir });

    expect(res.status).toBe(500);
    expect(res.body.ok).toBe(false);
    expect(res.body.error).toContain("existsSync exploded");
  });

  it("short-circuits import apply when already onboarded", async () => {
    const deps = createBaseDeps({ onboarded: true });
    const app = createApp(deps);

    const res = await request(app)
      .post("/api/onboard/import/apply")
      .send({ tempDir: path.join(os.tmpdir(), "alphaclaw-import-x") });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: false, error: "Already onboarded" });
  });

  it("rejects import apply with invalid temp directories", async () => {
    const deps = createBaseDeps();
    const app = createApp(deps);

    const res = await request(app)
      .post("/api/onboard/import/apply")
      .send({ tempDir: "/etc/passwd" });

    expect(res.status).toBe(400);
    expect(res.body).toEqual({ ok: false, error: "Invalid temp directory" });
  });

  it("rejects import apply when the temp directory is gone", async () => {
    const deps = createBaseDeps();
    const app = createApp(deps);

    const res = await request(app)
      .post("/api/onboard/import/apply")
      .send({ tempDir: path.join(os.tmpdir(), "alphaclaw-import-missing") });

    expect(res.status).toBe(400);
    expect(res.body).toEqual({ ok: false, error: "Temp directory not found" });
  });

  it("rejects nested .openclaw sources during import apply", async () => {
    const deps = createBaseDeps();
    const tempDir = path.join(os.tmpdir(), "alphaclaw-import-nested-apply");
    const nestedConfig = `${tempDir}/.openclaw/openclaw.json`;
    deps.fs.existsSync.mockImplementation((targetPath) => targetPath === tempDir);
    deps.fs.statSync.mockImplementation((targetPath) => {
      if (targetPath === tempDir || targetPath === `${tempDir}/.openclaw`) {
        return { isFile: () => false, isDirectory: () => true };
      }
      if (targetPath === nestedConfig) {
        return { isFile: () => true, isDirectory: () => false };
      }
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    });
    deps.fs.readdirSync.mockReturnValue([]);
    deps.fs.readFileSync.mockReturnValue("{}");
    const app = createApp(deps);

    const res = await request(app)
      .post("/api/onboard/import/apply")
      .send({ tempDir });

    expect(res.status).toBe(400);
    expect(res.body.ok).toBe(false);
    expect(res.body.error).toContain("nested .openclaw config");
  });

  it("returns a 500 when clone promotion fails", async () => {
    const deps = createBaseDeps();
    const tempDir = path.join(os.tmpdir(), "alphaclaw-import-promote-fail");
    const configPath = path.join(tempDir, "openclaw.json");
    deps.fs.existsSync.mockImplementation(
      (targetPath) => targetPath === tempDir || targetPath === configPath,
    );
    deps.fs.statSync.mockImplementation((targetPath) => {
      if (targetPath === tempDir) {
        return { isFile: () => false, isDirectory: () => true };
      }
      if (targetPath === configPath) {
        return { isFile: () => true, isDirectory: () => false };
      }
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    });
    deps.fs.readdirSync.mockImplementation((targetPath) =>
      targetPath === tempDir
        ? [{ name: "openclaw.json", isFile: () => true, isDirectory: () => false }]
        : [],
    );
    deps.fs.readFileSync.mockImplementation((targetPath) =>
      targetPath === configPath ? "{}" : "{}",
    );
    deps.fs.renameSync.mockImplementation(() => {
      throw new Error("EPERM: rename blocked");
    });
    const app = createApp(deps);

    const res = await request(app)
      .post("/api/onboard/import/apply")
      .send({ tempDir, skipSecretExtraction: true });

    expect(res.status).toBe(500);
    expect(res.body).toEqual({
      ok: false,
      error: "Failed to promote clone: EPERM: rename blocked",
    });
  });

  const buildApplyDeps = ({ tempDir, config, existingEnv }) => {
    const deps = createBaseDeps();
    const configPath = path.join(tempDir, "openclaw.json");
    const files = new Map([[configPath, config]]);
    const directories = new Set([tempDir]);
    deps.readEnvFile.mockReturnValue(existingEnv);
    deps.fs.existsSync.mockImplementation(
      (targetPath) => directories.has(targetPath) || files.has(targetPath),
    );
    deps.fs.statSync.mockImplementation((targetPath) => {
      if (directories.has(targetPath)) {
        return { isFile: () => false, isDirectory: () => true };
      }
      if (files.has(targetPath)) {
        return { isFile: () => true, isDirectory: () => false };
      }
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    });
    deps.fs.readdirSync.mockImplementation((targetPath) =>
      targetPath === tempDir
        ? [{ name: "openclaw.json", isFile: () => true, isDirectory: () => false }]
        : [],
    );
    deps.fs.readFileSync.mockImplementation((targetPath) => {
      if (files.has(targetPath)) return files.get(targetPath);
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    });
    deps.fs.writeFileSync.mockImplementation((targetPath, contents) => {
      files.set(targetPath, String(contents));
    });
    deps.fs.renameSync.mockImplementation((sourcePath, targetPath) => {
      directories.delete(sourcePath);
      directories.add(targetPath);
      for (const [filePath, contents] of [...files.entries()]) {
        if (!filePath.startsWith(`${sourcePath}/`)) continue;
        files.delete(filePath);
        files.set(`${targetPath}${filePath.slice(sourcePath.length)}`, contents);
      }
    });
    return deps;
  };

  it("replaces existing github and secret env vars during import apply", async () => {
    const tempDir = path.join(os.tmpdir(), "alphaclaw-import-env-replace");
    const deps = buildApplyDeps({
      tempDir,
      config: JSON.stringify({
        tools: {
          web: { search: { provider: "brave", apiKey: "brave-live-secret-123" } },
        },
      }),
      existingEnv: [
        { key: "GITHUB_TOKEN", value: "ghp_old" },
        { key: "GITHUB_WORKSPACE_REPO", value: "owner/old-repo" },
        { key: "BRAVE_API_KEY", value: "stale-brave" },
      ],
    });
    const app = createApp(deps);

    const res = await request(app).post("/api/onboard/import/apply").send({
      tempDir,
      githubToken: "ghp_new_token",
      githubRepo: "owner/new-repo",
      approvedSecrets: [
        {
          file: "openclaw.json",
          configPath: "tools.web.search.apiKey",
          value: "brave-live-secret-123",
          suggestedEnvVar: "BRAVE_API_KEY",
        },
      ],
      skipSecretExtraction: false,
    });

    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(deps.writeEnvFile).toHaveBeenCalledWith([
      { key: "GITHUB_TOKEN", value: "ghp_new_token" },
      { key: "GITHUB_WORKSPACE_REPO", value: "owner/new-repo" },
      { key: "BRAVE_API_KEY", value: "brave-live-secret-123" },
    ]);
    expect(deps.reloadEnv).toHaveBeenCalledTimes(1);
  });

  it("appends github env vars during import apply when none exist", async () => {
    const tempDir = path.join(os.tmpdir(), "alphaclaw-import-env-append");
    const deps = buildApplyDeps({
      tempDir,
      config: JSON.stringify({ channels: {} }),
      existingEnv: [],
    });
    const app = createApp(deps);

    const res = await request(app).post("/api/onboard/import/apply").send({
      tempDir,
      githubToken: "ghp_new_token",
      githubRepo: "owner/new-repo",
      approvedSecrets: [],
      skipSecretExtraction: true,
    });

    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(deps.writeEnvFile).toHaveBeenCalledWith([
      { key: "GITHUB_TOKEN", value: "ghp_new_token" },
      { key: "GITHUB_WORKSPACE_REPO", value: "owner/new-repo" },
    ]);
  });

  it("cleans up the temp clone and returns 500 when import apply throws", async () => {
    const tempDir = path.join(os.tmpdir(), "alphaclaw-import-apply-throws");
    const deps = buildApplyDeps({
      tempDir,
      config: JSON.stringify({ channels: {} }),
      existingEnv: [],
    });
    deps.writeEnvFile.mockImplementation(() => {
      throw new Error("env write exploded");
    });
    const app = createApp(deps);

    const res = await request(app).post("/api/onboard/import/apply").send({
      tempDir,
      githubToken: "ghp_new_token",
      skipSecretExtraction: true,
    });

    expect(res.status).toBe(500);
    expect(res.body.ok).toBe(false);
    expect(res.body.error).toContain("env write exploded");
  });

  it("removes env vars submitted with empty values during onboarding", async () => {
    const deps = createBaseDeps();
    deps.readEnvFile.mockReturnValue([{ key: "BRAVE_API_KEY", value: "old" }]);
    mockHappyPathFiles(deps);
    const app = createApp(deps);
    mockGithubVerifyAndCreate();

    const body = makeValidBody();
    body.vars.push({ key: "BRAVE_API_KEY", value: "" });
    const res = await request(app).post("/api/onboard").send(body);

    expect(res.status).toBe(200);
    const savedVars = deps.writeEnvFile.mock.calls.at(-1)[0];
    expect(savedVars.some((entry) => entry.key === "BRAVE_API_KEY")).toBe(false);
  });

  it("removes stale anthropic api key env state when onboarding with a token", async () => {
    const deps = createBaseDeps();
    deps.readEnvFile.mockReturnValue([
      { key: "ANTHROPIC_API_KEY", value: "sk-ant-api03-stale" },
    ]);
    mockHappyPathFiles(deps);
    const app = createApp(deps);
    mockGithubVerifyAndCreate();

    const res = await request(app).post("/api/onboard").send({
      modelKey: "anthropic/claude-opus-4-6",
      vars: [
        { key: "ANTHROPIC_TOKEN", value: "sk-ant-oat01-fresh-token" },
        { key: "GITHUB_TOKEN", value: "ghp_test_123456789" },
        { key: "GITHUB_WORKSPACE_REPO", value: "owner/repo" },
        { key: "TELEGRAM_BOT_TOKEN", value: "telegram_123456789" },
      ],
    });

    expect(res.status).toBe(200);
    const savedVars = deps.writeEnvFile.mock.calls.at(-1)[0];
    expect(savedVars.some((entry) => entry.key === "ANTHROPIC_API_KEY")).toBe(false);
    expect(savedVars.some((entry) => entry.key === "ANTHROPIC_TOKEN")).toBe(true);
  });

  it("re-points the git remote when an imported .git appears mid-onboarding", async () => {
    const deps = createBaseDeps();
    mockHappyPathFiles(deps);
    let gitChecks = 0;
    deps.fs.existsSync.mockImplementation((targetPath) => {
      if (targetPath === "/tmp/openclaw/.git") {
        gitChecks += 1;
        return gitChecks > 1;
      }
      return false;
    });
    const app = createApp(deps);
    mockGithubVerifyAndCreate();

    const res = await request(app)
      .post("/api/onboard")
      .send({ ...makeValidBody(), importMode: true });

    expect(res.status).toBe(200);
    expect(gitCallsOf(deps)).toEqual([
      "remote set-url origin https://github.com/owner/repo.git",
      "config user.email agent@alphaclaw.md",
      "config user.name AlphaClaw Agent",
    ]);
  });

  it("fails onboarding when the model cannot be set", async () => {
    const deps = createBaseDeps();
    mockHappyPathFiles(deps);
    deps.execFileCmd.mockImplementation(async (file, args) => {
      if (file === "openclaw" && args[0] === "models" && args[1] === "set") {
        throw new Error("unknown model");
      }
      return "";
    });
    const app = createApp(deps);
    mockGithubVerifyAndCreate();

    const res = await request(app).post("/api/onboard").send(makeValidBody());

    expect(res.status).toBe(500);
    expect(res.body.ok).toBe(false);
    expect(res.body.error).toContain("failed to set model");
  });

  it("completes onboarding even when the initial git push fails", async () => {
    const deps = createBaseDeps();
    mockHappyPathFiles(deps);
    let pushRejected = false;
    deps.execFileCmd.mockImplementation(async (file, args) => {
      if (file === "alphaclaw" && Array.isArray(args) && args[0] === "git-sync") {
        pushRejected = true;
        throw new Error("push rejected");
      }
      return "";
    });
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const app = createApp(deps);
      mockGithubVerifyAndCreate();

      const res = await request(app).post("/api/onboard").send(makeValidBody());

      expect(res.status).toBe(200);
      expect(res.body).toEqual({ ok: true });
      expect(pushRejected).toBe(true);
      expect(errorSpy).toHaveBeenCalledWith(
        "[onboard] Git push error:",
        "push rejected",
      );
      expect(deps.fs.writeFileSync).toHaveBeenCalledWith(
        "/tmp/alphaclaw/onboarded.json",
        expect.stringContaining('"reason": "onboarding_complete"'),
      );
      expect(deps.runOnboardedBootSequence).toHaveBeenCalledTimes(1);
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("rejects overlapping POST /api/onboard with 409 and runs onboarding once for the first submission", async () => {
    const deps = createBaseDeps();
    mockHappyPathFiles(deps);
    let markerWritten = false;
    deps.fs.existsSync.mockImplementation(
      (targetPath) => markerWritten && targetPath === deps.constants.kOnboardingMarkerPath,
    );
    deps.fs.writeFileSync.mockImplementation((targetPath) => {
      if (targetPath === deps.constants.kOnboardingMarkerPath) {
        markerWritten = true;
      }
    });

    let onboardArrived;
    const onboardStarted = new Promise((resolve) => {
      onboardArrived = resolve;
    });
    let releaseOnboard;
    const onboardGate = new Promise((resolve) => {
      releaseOnboard = resolve;
    });

    const recordedSteps = [];
    deps.execFileCmd.mockImplementation(async (file, args) => {
      if (file === "openclaw" && args[0] === "onboard") {
        recordedSteps.push("onboard");
        if (recordedSteps.length === 1) {
          onboardArrived();
          await onboardGate;
        }
      } else if (file === "openclaw" && args[0] === "models" && args[1] === "set") {
        recordedSteps.push(`models:${args[args.length - 1]}`);
      } else if (file === "alphaclaw" && args[0] === "git-sync") {
        recordedSteps.push("git-sync");
      }
      return "";
    });

    const app = createApp(deps);
    mockGithubVerifyAndCreate();
    mockGithubVerifyAndCreate();

    const firstBody = { ...makeValidBody(), modelKey: "openai/gpt-6.2-astra" };
    const secondBody = { ...makeValidBody(), modelKey: "openai/gpt-6.3-astra" };

    const firstPromise = request(app)
      .post("/api/onboard")
      .send(firstBody)
      .then((res) => res);
    try {
      await onboardStarted;

      const secondRes = await request(app).post("/api/onboard").send(secondBody);
      expect(secondRes.status).toBe(409);
      expect(secondRes.body).toEqual({
        ok: false,
        code: "onboarding_in_progress",
        error: "Setup is already in progress",
      });

      const progressDuringRun = await request(app).get("/api/onboard/progress");
      expect(progressDuringRun.status).toBe(200);
      expect(progressDuringRun.body).toMatchObject({
        active: true,
        stage: "running_openclaw_onboard",
      });

      releaseOnboard();
      const firstRes = await firstPromise;
      expect(firstRes.status).toBe(200);
      expect(firstRes.body).toEqual({ ok: true });

      expect(recordedSteps).toEqual([
        "onboard",
        "models:openai/gpt-6.2-astra",
        "git-sync",
      ]);
      expect(deps.runOnboardedBootSequence).toHaveBeenCalledTimes(1);

      const progressAfterRun = await request(app).get("/api/onboard/progress");
      expect(progressAfterRun.body).toMatchObject({
        active: false,
        stage: "starting_gateway",
      });

      const thirdRes = await request(app).post("/api/onboard").send(secondBody);
      expect(thirdRes.status).toBe(200);
      expect(thirdRes.body).toEqual({ ok: false, error: "Already onboarded" });
    } finally {
      releaseOnboard();
      await firstPromise.catch(() => {});
    }
  });

  it("rejects POST /api/onboard/import/apply with 409 while POST /api/onboard is in progress", async () => {
    const previousSkipCron = process.env.ALPHACLAW_SKIP_SYSTEM_CRON_INSTALL;
    process.env.ALPHACLAW_SKIP_SYSTEM_CRON_INSTALL = "true";
    const rootDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "alphaclaw-routes-onboard-lock-"),
    );
    const tempDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "alphaclaw-import-route-"),
    );
    let releaseOnboard = () => {};
    let onboardPromise = null;
    try {
      const openclawDir = path.join(rootDir, ".openclaw");
      const workspaceDir = path.join(openclawDir, "workspace");
      fs.mkdirSync(path.join(tempDir, "workspace", "skills", "email"), {
        recursive: true,
      });
      fs.writeFileSync(
        path.join(tempDir, "workspace", "skills", "email", "SKILL.md"),
        "# Email\n",
      );

      const deps = createBaseDeps();
      deps.fs = fs;
      deps.constants = {
        ...deps.constants,
        OPENCLAW_DIR: openclawDir,
        WORKSPACE_DIR: workspaceDir,
        kOnboardingMarkerPath: path.join(rootDir, "onboarded.json"),
      };
      let onboardArrived;
      const onboardStarted = new Promise((resolve) => {
        onboardArrived = resolve;
      });
      const onboardGate = new Promise((resolve) => {
        releaseOnboard = resolve;
      });
      deps.execFileCmd.mockImplementation(async (file, args) => {
        if (file === "git" && args[0] === "init") {
          fs.mkdirSync(path.join(openclawDir, ".git"), { recursive: true });
        }
        if (file === "openclaw" && args[0] === "onboard") {
          onboardArrived();
          await onboardGate;
          fs.mkdirSync(openclawDir, { recursive: true });
          fs.writeFileSync(path.join(openclawDir, "openclaw.json"), "{}");
        }
        return "";
      });

      const app = createApp(deps);
      mockGithubVerifyAndCreate();

      onboardPromise = request(app)
        .post("/api/onboard")
        .send(makeValidBody())
        .then((res) => res);
      await onboardStarted;

      const importRes = await request(app).post("/api/onboard/import/apply").send({
        tempDir,
        approvedSecrets: [],
        skipSecretExtraction: true,
      });
      expect(importRes.status).toBe(409);
      expect(importRes.body).toEqual({
        ok: false,
        code: "onboarding_in_progress",
        error: "Setup is already in progress",
      });
      expect(fs.existsSync(tempDir)).toBe(true);
      expect(
        fs.existsSync(path.join(workspaceDir, "skills", "email", "SKILL.md")),
      ).toBe(false);

      const progressDuringRun = await request(app).get("/api/onboard/progress");
      expect(progressDuringRun.body).toMatchObject({
        active: true,
        stage: "running_openclaw_onboard",
      });

      releaseOnboard();
      const onboardRes = await onboardPromise;
      expect(onboardRes.status).toBe(200);
      expect(onboardRes.body).toEqual({ ok: true });
      expect(deps.runOnboardedBootSequence).toHaveBeenCalledTimes(1);
    } finally {
      releaseOnboard();
      await onboardPromise?.catch(() => {});
      if (previousSkipCron === undefined) {
        delete process.env.ALPHACLAW_SKIP_SYSTEM_CRON_INSTALL;
      } else {
        process.env.ALPHACLAW_SKIP_SYSTEM_CRON_INSTALL = previousSkipCron;
      }
      fs.rmSync(rootDir, { recursive: true, force: true });
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("rejects POST /api/onboard with 409 while POST /api/onboard/import/apply is in progress, then allows sequential onboarding", async () => {
    const previousSkipCron = process.env.ALPHACLAW_SKIP_SYSTEM_CRON_INSTALL;
    process.env.ALPHACLAW_SKIP_SYSTEM_CRON_INSTALL = "true";
    const rootDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "alphaclaw-routes-import-lock-"),
    );
    const tempDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "alphaclaw-import-route-"),
    );
    let releaseInitialHold = () => {};
    let importPromise = null;
    try {
      const openclawDir = path.join(rootDir, ".openclaw");
      const workspaceDir = path.join(openclawDir, "workspace");
      fs.mkdirSync(path.join(tempDir, "workspace", "skills", "email"), {
        recursive: true,
      });
      fs.writeFileSync(
        path.join(tempDir, "workspace", "skills", "email", "SKILL.md"),
        "# Email\n",
      );

      const baseLock = createAsyncMutex();
      let importEnteredLock;
      const importInFlight = new Promise((resolve) => {
        importEnteredLock = resolve;
      });
      releaseInitialHold = await baseLock.acquire();
      let intercepted = false;
      const mutationLock = {
        runExclusive: (fn, options) => {
          if (!intercepted) {
            intercepted = true;
            importEnteredLock();
          }
          return baseLock.runExclusive(fn, options);
        },
      };

      const deps = createBaseDeps();
      deps.fs = fs;
      deps.mutationLock = mutationLock;
      deps.constants = {
        ...deps.constants,
        OPENCLAW_DIR: openclawDir,
        WORKSPACE_DIR: workspaceDir,
        kOnboardingMarkerPath: path.join(rootDir, "onboarded.json"),
      };
      deps.execFileCmd.mockImplementation(async (file, args) => {
        if (file === "git" && args[0] === "init") {
          fs.mkdirSync(path.join(openclawDir, ".git"), { recursive: true });
        }
        if (file === "openclaw" && args[0] === "onboard") {
          fs.mkdirSync(openclawDir, { recursive: true });
          fs.writeFileSync(path.join(openclawDir, "openclaw.json"), "{}");
        }
        return "";
      });

      const app = createApp(deps);

      importPromise = request(app)
        .post("/api/onboard/import/apply")
        .send({
          tempDir,
          approvedSecrets: [],
          skipSecretExtraction: true,
        })
        .then((res) => res);
      await importInFlight;

      const withFailFastTimeout = (promise, label) => {
        let timer;
        return Promise.race([
          promise,
          new Promise((_, reject) => {
            timer = setTimeout(
              () => reject(new Error(`${label} did not fail fast with 409`)),
              2000,
            );
          }),
        ]).finally(() => clearTimeout(timer));
      };

      const racingOnboardRes = await withFailFastTimeout(
        request(app).post("/api/onboard").send(makeValidBody()),
        "POST /api/onboard",
      );
      expect(racingOnboardRes.status).toBe(409);
      expect(racingOnboardRes.body).toEqual({
        ok: false,
        code: "onboarding_in_progress",
        error: "Setup is already in progress",
      });

      const racingImportRes = await withFailFastTimeout(
        request(app).post("/api/onboard/import/apply").send({
          tempDir,
          approvedSecrets: [],
          skipSecretExtraction: true,
        }),
        "POST /api/onboard/import/apply",
      );
      expect(racingImportRes.status).toBe(409);
      expect(racingImportRes.body).toEqual({
        ok: false,
        code: "onboarding_in_progress",
        error: "Setup is already in progress",
      });

      const progressWhileImporting = await request(app).get("/api/onboard/progress");
      expect(progressWhileImporting.body).toMatchObject({
        active: false,
        stage: "idle",
      });
      expect(deps.execFileCmd).not.toHaveBeenCalled();

      releaseInitialHold();
      const importRes = await importPromise;
      expect(importRes.status).toBe(200);
      expect(importRes.body.ok).toBe(true);

      mockGithubVerifyAndCreate();
      const afterImportRes = await request(app)
        .post("/api/onboard")
        .send({ ...makeValidBody(), importMode: true });
      expect(afterImportRes.status).toBe(200);
      expect(afterImportRes.body).toEqual({ ok: true });
      expect(deps.runOnboardedBootSequence).toHaveBeenCalledTimes(1);
    } finally {
      releaseInitialHold();
      await importPromise?.catch(() => {});
      if (previousSkipCron === undefined) {
        delete process.env.ALPHACLAW_SKIP_SYSTEM_CRON_INSTALL;
      } else {
        process.env.ALPHACLAW_SKIP_SYSTEM_CRON_INSTALL = previousSkipCron;
      }
      fs.rmSync(rootDir, { recursive: true, force: true });
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("releases the onboarding admission lock after failed attempts so a retry succeeds cleanly", async () => {
    const deps = createBaseDeps();
    mockHappyPathFiles(deps);
    let onboardAttempts = 0;
    deps.execFileCmd.mockImplementation(async (file, args) => {
      if (file === "openclaw" && args[0] === "onboard") {
        onboardAttempts += 1;
        if (onboardAttempts === 1) {
          throw new Error("command failed: openclaw onboard");
        }
      }
      return "";
    });
    const app = createApp(deps);

    const invalidRes = await request(app)
      .post("/api/onboard")
      .send({ modelKey: "openai/gpt-6.3-astra" });
    expect(invalidRes.status).toBe(400);
    expect(invalidRes.body.ok).toBe(false);

    mockGithubVerifyAndCreate();
    const failedRes = await request(app).post("/api/onboard").send(makeValidBody());
    expect(failedRes.status).toBe(500);
    expect(failedRes.body.ok).toBe(false);
    expect(deps.runOnboardedBootSequence).not.toHaveBeenCalled();

    const failedProgress = await request(app).get("/api/onboard/progress");
    expect(failedProgress.body).toMatchObject({
      active: false,
      stage: "failed",
    });

    mockGithubVerifyAndCreate();
    const retryRes = await request(app).post("/api/onboard").send(makeValidBody());
    expect(retryRes.status).toBe(200);
    expect(retryRes.body).toEqual({ ok: true });
    expect(onboardAttempts).toBe(2);
    expect(deps.runOnboardedBootSequence).toHaveBeenCalledTimes(1);
  });

  it("skips credential pairing cleanup when the credentials dir is unreadable", () => {
    const openclawDir = "/tmp/openclaw-review";
    const mockFs = {
      existsSync: (targetPath) =>
        targetPath === path.join(openclawDir, "credentials"),
      readdirSync: () => {
        throw new Error("EACCES: readdir denied");
      },
      readFileSync: () => {
        throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      },
      writeFileSync: vi.fn(),
    };

    const review = getImportedPlaceholderReview({
      fs: mockFs,
      openclawDir,
      envVars: [],
      systemVars: new Set(),
      normalizeConfig: true,
    });

    expect(review).toEqual({ found: false, count: 0, vars: [] });
    expect(mockFs.writeFileSync).not.toHaveBeenCalled();
  });

  it("skips invalid configs and already-empty credential allowlists", () => {
    const openclawDir = "/tmp/openclaw-review-2";
    const credentialsDir = path.join(openclawDir, "credentials");
    const configPath = path.join(openclawDir, "openclaw.json");
    const emptyAllowPath = path.join(credentialsDir, "telegram-main-allowFrom.json");
    const writes = [];
    const mockFs = {
      existsSync: (targetPath) =>
        targetPath === credentialsDir ||
        targetPath === configPath ||
        targetPath === emptyAllowPath,
      readdirSync: () => ["telegram-main-allowFrom.json", "notes.txt"],
      readFileSync: (targetPath) => {
        if (targetPath === configPath) return "this is not json";
        if (targetPath === emptyAllowPath) {
          return JSON.stringify({ allowFrom: [] });
        }
        throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      },
      writeFileSync: (targetPath) => writes.push(targetPath),
    };

    const review = getImportedPlaceholderReview({
      fs: mockFs,
      openclawDir,
      envVars: [],
      systemVars: new Set(),
      normalizeConfig: true,
    });

    expect(review).toEqual({ found: false, count: 0, vars: [] });
    expect(writes).toEqual([]);
  });
});
