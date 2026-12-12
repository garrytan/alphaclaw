const fs = require("fs");
const os = require("os");
const path = require("path");
const express = require("express");
const request = require("supertest");

const { createAsyncMutex } = require("../../lib/server/utils/async-mutex");
const { resetConfigUnreadableNotesForTests } = require("../../lib/server/utils/config-unreadable");
const { resolveGithubRepoUrl, resolveModelProvider } = require("../../lib/server/helpers");

const kModulePathsToClear = [
  "../../lib/server/constants",
  "../../lib/server/env",
  "../../lib/server/deployment-only-env",
  "../../lib/server/onboarding/index",
  "../../lib/server/onboarding/workspace",
  "../../lib/server/routes/onboarding",
];

const clearOnboardingModuleCache = () => {
  for (const modPath of kModulePathsToClear) {
    try {
      delete require.cache[require.resolve(modPath)];
    } catch {}
  }
};

const makePayload = () => ({
  modelKey: "openai/gpt-6.3-astra",
  vars: [
    { key: "GITHUB_WORKSPACE_REPO", value: "fixture/work" },
    { key: "GITHUB_TOKEN", value: "fixture-val" },
  ],
});

const createRealEnvHarness = (
  tmpDir,
  {
    wireStrictExplicitly = true,
    mutationLock = createAsyncMutex(),
    githubMode = "reject",
  } = {},
) => {
  process.env.ALPHACLAW_ROOT_DIR = tmpDir;
  process.env.ALPHACLAW_SKIP_SYSTEM_CRON_INSTALL = "true";
  clearOnboardingModuleCache();

  const constants = require("../../lib/server/constants");
  const envMod = require("../../lib/server/env");
  const { registerOnboardingRoutes } = require("../../lib/server/routes/onboarding");

  const reloadEnv = vi.fn(() => true);
  const runOnboardedBootSequence = vi.fn();
  const ensureOwnedProviders = vi.fn(() => ({ ok: true }));
  const ensureGatewayProxyConfig = vi.fn();
  const execFileCmd = vi.fn(async (file, args) => {
    if (file === "git" && args[0] === "init") {
      fs.mkdirSync(path.join(constants.OPENCLAW_DIR, ".git"), { recursive: true });
    }
    if (file === "openclaw" && args[0] === "onboard") {
      fs.mkdirSync(constants.OPENCLAW_DIR, { recursive: true });
      fs.writeFileSync(path.join(constants.OPENCLAW_DIR, "openclaw.json"), "{}\n");
    }
    return "";
  });

  const fetchMock = vi.fn(async (url) => {
    if (githubMode === "reject") {
      return {
        ok: false,
        status: 503,
        statusText: "Service Unavailable",
        headers: { get: () => "" },
        json: async () => ({ message: "upstream unavailable" }),
      };
    }
    const urlStr = String(url);
    if (urlStr.includes("/commits?")) {
      return {
        ok: false,
        status: 409,
        statusText: "Conflict",
        headers: { get: () => "repo" },
        json: async () => ({ message: "Git Repository is empty." }),
      };
    }
    if (urlStr.endsWith("/user")) {
      return {
        ok: true,
        status: 200,
        statusText: "OK",
        headers: { get: () => "repo" },
        json: async () => ({ login: "fixture" }),
      };
    }
    return {
      ok: true,
      status: 200,
      statusText: "OK",
      headers: { get: () => "repo" },
      json: async () => ({ full_name: "fixture/work" }),
    };
  });
  global.fetch = fetchMock;

  const app = express();
  app.use(express.json());
  registerOnboardingRoutes({
    app,
    fs,
    constants,
    shellCmd: vi.fn(async () => ""),
    execFileCmd,
    gatewayEnv: vi.fn(() => ({ HOME: tmpDir })),
    readEnvFile: envMod.readEnvFile,
    ...(wireStrictExplicitly ? { readEnvFileStrict: envMod.readEnvFileStrict } : {}),
    writeEnvFile: envMod.writeEnvFile,
    ...(wireStrictExplicitly ? { updateEnvFile: envMod.updateEnvFile } : {}),
    mutationLock,
    reloadEnv,
    resolveGithubRepoUrl,
    resolveModelProvider,
    hasCodexOauthProfile: () => true,
    authProfiles: {
      getEnvVarForApiKeyProvider: () => "",
      upsertApiKeyProfileForEnvVar: vi.fn(),
      syncConfigAuthReferencesForAgent: vi.fn(),
    },
    ensureGatewayProxyConfig,
    getBaseUrl: () => "http://localhost:3000",
    runOnboardedBootSequence,
    resolveExecApprovalsBackend: () => ({ backend: "sqlite", signal: "test" }),
    ensureOwnedProviders,
  });

  return {
    app,
    constants,
    envMod,
    envFilePath: constants.ENV_FILE_PATH,
    reloadEnv,
    fetchMock,
    execFileCmd,
    runOnboardedBootSequence,
  };
};

describe("onboarding strict .env fail-closed behavior", () => {
  let tmpDir;
  let prevRootDir;
  let prevSkipCron;
  let prevFetch;
  let consoleErrorSpy;
  let consoleWarnSpy;
  let consoleLogSpy;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "alphaclaw-onboard-strict-env-"));
    prevRootDir = process.env.ALPHACLAW_ROOT_DIR;
    prevSkipCron = process.env.ALPHACLAW_SKIP_SYSTEM_CRON_INSTALL;
    prevFetch = global.fetch;
    resetConfigUnreadableNotesForTests();
    consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    consoleWarnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    consoleLogSpy = vi.spyOn(console, "log").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    consoleErrorSpy?.mockRestore();
    consoleWarnSpy?.mockRestore();
    consoleLogSpy?.mockRestore();
    global.fetch = prevFetch;
    if (prevRootDir === undefined) delete process.env.ALPHACLAW_ROOT_DIR;
    else process.env.ALPHACLAW_ROOT_DIR = prevRootDir;
    if (prevSkipCron === undefined) delete process.env.ALPHACLAW_SKIP_SYSTEM_CRON_INSTALL;
    else process.env.ALPHACLAW_SKIP_SYSTEM_CRON_INSTALL = prevSkipCron;
    clearOnboardingModuleCache();
    try {
      const envPath = path.join(tmpDir, ".env");
      if (fs.existsSync(envPath)) fs.chmodSync(envPath, 0o600);
    } catch {}
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("refuses safely on EIO reading existing .env, leaving bytes identical and skipping reload/downstream steps", async () => {
    const harness = createRealEnvHarness(tmpDir);
    fs.writeFileSync(harness.envFilePath, "UNRELATED_PREFERENCE=fixture-keep\n", { mode: 0o600 });
    const beforeBytes = fs.readFileSync(harness.envFilePath);

    const realReadFileSync = fs.readFileSync.bind(fs);
    let faults = 0;
    const readSpy = vi.spyOn(fs, "readFileSync").mockImplementation((target, ...rest) => {
      if (path.resolve(String(target)) === path.resolve(harness.envFilePath)) {
        faults += 1;
        throw Object.assign(new Error("EIO: i/o error, read"), { code: "EIO" });
      }
      return realReadFileSync(target, ...rest);
    });

    const res = await request(harness.app).post("/api/onboard").send(makePayload());
    readSpy.mockRestore();

    expect(faults).toBe(1);
    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({
      ok: false,
      code: "config_unreadable",
      sourceCode: "ENV_FILE_UNREADABLE",
      file: ".env",
    });
    expect(res.body.error).not.toMatch(/GitHub/i);

    const afterBytes = fs.readFileSync(harness.envFilePath);
    expect(afterBytes.equals(beforeBytes)).toBe(true);
    expect(fs.existsSync(harness.envFilePath + ".lock")).toBe(false);
    expect(harness.reloadEnv).not.toHaveBeenCalled();
    expect(harness.fetchMock).not.toHaveBeenCalled();
    expect(harness.execFileCmd).not.toHaveBeenCalled();
    expect(harness.runOnboardedBootSequence).not.toHaveBeenCalled();

    const progress = await request(harness.app).get("/api/onboard/progress");
    expect(progress.body).toMatchObject({ active: false, stage: "failed" });
  });

  it("refuses safely on EACCES reading existing .env with a writable parent dir, preserving bytes verbatim", async () => {
    const harness = createRealEnvHarness(tmpDir);
    fs.writeFileSync(harness.envFilePath, "UNRELATED_PREFERENCE=fixture-keep\n", { mode: 0o600 });
    const beforeBytes = fs.readFileSync(harness.envFilePath);

    const realReadFileSync = fs.readFileSync.bind(fs);
    let faults = 0;
    const readSpy = vi.spyOn(fs, "readFileSync").mockImplementation((target, ...rest) => {
      if (path.resolve(String(target)) === path.resolve(harness.envFilePath)) {
        faults += 1;
        throw Object.assign(new Error("EACCES: permission denied, open"), { code: "EACCES" });
      }
      return realReadFileSync(target, ...rest);
    });

    const res = await request(harness.app).post("/api/onboard").send(makePayload());
    readSpy.mockRestore();

    expect(faults).toBe(1);
    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({
      ok: false,
      code: "config_unreadable",
      sourceCode: "ENV_FILE_UNREADABLE",
      file: ".env",
    });
    expect(res.body.error).not.toMatch(/GitHub/i);
    expect(fs.readFileSync(harness.envFilePath).equals(beforeBytes)).toBe(true);
    expect(harness.reloadEnv).not.toHaveBeenCalled();
    expect(harness.fetchMock).not.toHaveBeenCalled();
    expect(harness.execFileCmd).not.toHaveBeenCalled();

    if (typeof process.geteuid === "function" && process.geteuid() !== 0) {
      fs.chmodSync(harness.envFilePath, 0o000);
      try {
        const osRes = await request(harness.app).post("/api/onboard").send(makePayload());
        expect(osRes.status).toBe(503);
        expect(osRes.body).toMatchObject({
          ok: false,
          code: "config_unreadable",
          sourceCode: "ENV_FILE_UNREADABLE",
          file: ".env",
        });
      } finally {
        fs.chmodSync(harness.envFilePath, 0o600);
      }
      expect(fs.readFileSync(harness.envFilePath).equals(beforeBytes)).toBe(true);
      expect(harness.reloadEnv).not.toHaveBeenCalled();
      expect(harness.fetchMock).not.toHaveBeenCalled();
    }
  });

  it("auto-upgrades real readEnvFile/writeEnvFile wiring to strict locked updateEnvFile", async () => {
    const harness = createRealEnvHarness(tmpDir, { wireStrictExplicitly: false });
    fs.writeFileSync(harness.envFilePath, "UNRELATED_PREFERENCE=fixture-keep\n", { mode: 0o600 });
    const beforeBytes = fs.readFileSync(harness.envFilePath);

    const realReadFileSync = fs.readFileSync.bind(fs);
    const readSpy = vi.spyOn(fs, "readFileSync").mockImplementation((target, ...rest) => {
      if (path.resolve(String(target)) === path.resolve(harness.envFilePath)) {
        throw Object.assign(new Error("EIO: read error"), { code: "EIO" });
      }
      return realReadFileSync(target, ...rest);
    });

    const res = await request(harness.app).post("/api/onboard").send(makePayload());
    readSpy.mockRestore();

    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({
      ok: false,
      code: "config_unreadable",
      sourceCode: "ENV_FILE_UNREADABLE",
      file: ".env",
    });
    expect(fs.readFileSync(harness.envFilePath).equals(beforeBytes)).toBe(true);
    expect(harness.reloadEnv).not.toHaveBeenCalled();
    expect(harness.fetchMock).not.toHaveBeenCalled();
  });

  it("refuses safely on EIO/EACCES during POST /api/onboard/import/apply without overwriting .env or promoting files", async () => {
    for (const errCode of ["EIO", "EACCES"]) {
      const subDir = fs.mkdtempSync(path.join(tmpDir, "import-" + errCode + "-"));
      const harness = createRealEnvHarness(subDir);
      fs.writeFileSync(harness.envFilePath, "UNRELATED_PREFERENCE=fixture-keep\n", { mode: 0o600 });
      const beforeBytes = fs.readFileSync(harness.envFilePath);

      const tempImportDir = fs.mkdtempSync(path.join(os.tmpdir(), "alphaclaw-import-strict-"));
      try {
        fs.writeFileSync(path.join(tempImportDir, "openclaw.json"), JSON.stringify({ channels: {} }));
        const realReadFileSync = fs.readFileSync.bind(fs);
        const readSpy = vi.spyOn(fs, "readFileSync").mockImplementation((target, ...rest) => {
          if (path.resolve(String(target)) === path.resolve(harness.envFilePath)) {
            throw Object.assign(new Error(errCode + ": simulated read failure"), { code: errCode });
          }
          return realReadFileSync(target, ...rest);
        });

        const res = await request(harness.app).post("/api/onboard/import/apply").send({
          tempDir: tempImportDir,
          githubToken: "fixture-val",
          githubRepo: "fixture/work",
          approvedSecrets: [],
          skipSecretExtraction: true,
        });
        readSpy.mockRestore();

        expect(res.status).toBe(503);
        expect(res.body).toMatchObject({
          ok: false,
          code: "config_unreadable",
          sourceCode: "ENV_FILE_UNREADABLE",
          file: ".env",
        });
        expect(fs.readFileSync(harness.envFilePath).equals(beforeBytes)).toBe(true);
        expect(harness.reloadEnv).not.toHaveBeenCalled();
        expect(fs.existsSync(path.join(harness.constants.OPENCLAW_DIR, "openclaw.json"))).toBe(false);
        expect(fs.existsSync(path.join(tempImportDir, "openclaw.json"))).toBe(true);

        // Once .env is readable again, retrying the exact same import/apply request succeeds.
        const retryRes = await request(harness.app).post("/api/onboard/import/apply").send({
          tempDir: tempImportDir,
          githubToken: "fixture-val",
          githubRepo: "fixture/work",
          approvedSecrets: [],
          skipSecretExtraction: true,
        });
        expect(retryRes.status).toBe(200);
        expect(retryRes.body.ok).toBe(true);
        expect(harness.envMod.readEnvFileStrict()).toEqual([
          { key: "UNRELATED_PREFERENCE", value: "fixture-keep" },
          { key: "GITHUB_TOKEN", value: "fixture-val" },
          { key: "GITHUB_WORKSPACE_REPO", value: "fixture/work" },
        ]);
        expect(harness.reloadEnv).toHaveBeenCalledTimes(1);
      } finally {
        fs.rmSync(tempImportDir, { recursive: true, force: true });
      }
    }
  });

  it("refuses import/apply without env updates, importMode onboard, and throwing/non-array custom strict readers", async () => {
    // 1. import/apply with no env updates still fails closed on unreadable .env without promoting or deleting tempDir.
    const noEnvDir = fs.mkdtempSync(path.join(tmpDir, "import-noenv-"));
    const noEnvHarness = createRealEnvHarness(noEnvDir);
    fs.writeFileSync(noEnvHarness.envFilePath, "UNRELATED_PREFERENCE=fixture-keep\n", { mode: 0o600 });
    const tempImportDir = fs.mkdtempSync(path.join(os.tmpdir(), "alphaclaw-import-noenv-"));
    try {
      fs.writeFileSync(path.join(tempImportDir, "openclaw.json"), JSON.stringify({ channels: {} }));
      const realRead = fs.readFileSync.bind(fs);
      const spy = vi.spyOn(fs, "readFileSync").mockImplementation((target, ...rest) => {
        if (path.resolve(String(target)) === path.resolve(noEnvHarness.envFilePath)) {
          throw Object.assign(new Error("EIO: read failed"), { code: "EIO" });
        }
        return realRead(target, ...rest);
      });
      const res = await request(noEnvHarness.app).post("/api/onboard/import/apply").send({
        tempDir: tempImportDir,
        approvedSecrets: [],
        skipSecretExtraction: true,
      });
      spy.mockRestore();
      expect(res.status).toBe(503);
      expect(res.body).toMatchObject({ ok: false, code: "config_unreadable", sourceCode: "ENV_FILE_UNREADABLE" });
      expect(fs.existsSync(path.join(noEnvHarness.constants.OPENCLAW_DIR, "openclaw.json"))).toBe(false);
      expect(fs.existsSync(path.join(tempImportDir, "openclaw.json"))).toBe(true);
    } finally {
      fs.rmSync(tempImportDir, { recursive: true, force: true });
    }

    // 2. importMode onboard with existing openclaw.json fails closed before normalizeImportedConfig runs.
    const importOnboardDir = fs.mkdtempSync(path.join(tmpDir, "import-onboard-"));
    const importHarness = createRealEnvHarness(importOnboardDir);
    fs.writeFileSync(importHarness.envFilePath, "UNRELATED_PREFERENCE=fixture-keep\n", { mode: 0o600 });
    fs.mkdirSync(importHarness.constants.OPENCLAW_DIR, { recursive: true });
    const openclawJsonPath = path.join(importHarness.constants.OPENCLAW_DIR, "openclaw.json");
    const rawOpenclaw = JSON.stringify({ gateway: { auth: { token: "fixture-raw-token" } } });
    fs.writeFileSync(openclawJsonPath, rawOpenclaw);
    const realRead2 = fs.readFileSync.bind(fs);
    const spy2 = vi.spyOn(fs, "readFileSync").mockImplementation((target, ...rest) => {
      if (path.resolve(String(target)) === path.resolve(importHarness.envFilePath)) {
        throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
      }
      return realRead2(target, ...rest);
    });
    const importRes = await request(importHarness.app)
      .post("/api/onboard")
      .send({ ...makePayload(), importMode: true });
    spy2.mockRestore();
    expect(importRes.status).toBe(503);
    expect(importRes.body).toMatchObject({ ok: false, code: "config_unreadable", sourceCode: "ENV_FILE_UNREADABLE" });
    expect(fs.readFileSync(openclawJsonPath, "utf8")).toBe(rawOpenclaw);

    // 3. Custom throwing or non-array readEnvFileStrict fails closed as ENV_FILE_UNREADABLE without writing.
    const { registerOnboardingRoutes } = require("../../lib/server/routes/onboarding");
    for (const reader of [
      () => {
        throw Object.assign(new Error("EIO: injected"), { code: "EIO" });
      },
      () => null,
    ]) {
      const writeSpy = vi.fn();
      const reloadSpy = vi.fn();
      const customApp = express();
      customApp.use(express.json());
      registerOnboardingRoutes({
        app: customApp,
        fs,
        constants: importHarness.constants,
        shellCmd: vi.fn(async () => ""),
        execFileCmd: vi.fn(async () => ""),
        gatewayEnv: () => ({}),
        readEnvFile: () => [],
        readEnvFileStrict: reader,
        writeEnvFile: writeSpy,
        reloadEnv: reloadSpy,
        resolveGithubRepoUrl,
        resolveModelProvider,
        hasCodexOauthProfile: () => true,
        authProfiles: {},
        ensureGatewayProxyConfig: vi.fn(),
        getBaseUrl: () => "http://localhost:3000",
        runOnboardedBootSequence: vi.fn(),
      });
      const customRes = await request(customApp).post("/api/onboard").send(makePayload());
      expect(customRes.status).toBe(503);
      expect(customRes.body).toMatchObject({ ok: false, code: "config_unreadable", sourceCode: "ENV_FILE_UNREADABLE" });
      expect(writeSpy).not.toHaveBeenCalled();
      expect(reloadSpy).not.toHaveBeenCalled();
    }
  });

  it("control 1 (ENOENT): succeeds cleanly on first-time setup when .env does not exist yet", async () => {
    const harness = createRealEnvHarness(tmpDir, { githubMode: "ok" });
    expect(fs.existsSync(harness.envFilePath)).toBe(false);

    const res = await request(harness.app).post("/api/onboard").send(makePayload());

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true });
    expect(fs.existsSync(harness.envFilePath)).toBe(true);
    expect(fs.statSync(harness.envFilePath).mode & 0o777).toBe(0o600);
    expect(harness.envMod.readEnvFileStrict()).toEqual([
      { key: "GITHUB_TOKEN", value: "fixture-val" },
      { key: "GITHUB_WORKSPACE_REPO", value: "fixture/work" },
    ]);
    expect(harness.reloadEnv).toHaveBeenCalledTimes(1);
    expect(harness.runOnboardedBootSequence).toHaveBeenCalledTimes(1);
  });

  it("control 2 (healthy .env): preserves unrelated existing preferences through both rejected and successful setup", async () => {
    const rejectDir = fs.mkdtempSync(path.join(tmpDir, "healthy-reject-"));
    const rejectHarness = createRealEnvHarness(rejectDir, { githubMode: "reject" });
    fs.writeFileSync(rejectHarness.envFilePath, "UNRELATED_PREFERENCE=fixture-keep\n", { mode: 0o600 });

    const rejectRes = await request(rejectHarness.app).post("/api/onboard").send(makePayload());

    expect(rejectRes.status).toBe(400);
    expect(rejectRes.body.ok).toBe(false);
    expect(rejectHarness.envMod.readEnvFileStrict()).toEqual([
      { key: "UNRELATED_PREFERENCE", value: "fixture-keep" },
      { key: "GITHUB_TOKEN", value: "fixture-val" },
      { key: "GITHUB_WORKSPACE_REPO", value: "fixture/work" },
    ]);
    expect(rejectHarness.reloadEnv).toHaveBeenCalledTimes(1);

    const okDir = fs.mkdtempSync(path.join(tmpDir, "healthy-ok-"));
    const okHarness = createRealEnvHarness(okDir, { githubMode: "ok" });
    fs.writeFileSync(okHarness.envFilePath, "UNRELATED_PREFERENCE=fixture-keep\n", { mode: 0o600 });

    const okRes = await request(okHarness.app).post("/api/onboard").send(makePayload());

    expect(okRes.status).toBe(200);
    expect(okRes.body).toEqual({ ok: true });
    expect(okHarness.envMod.readEnvFileStrict()).toEqual([
      { key: "UNRELATED_PREFERENCE", value: "fixture-keep" },
      { key: "GITHUB_TOKEN", value: "fixture-val" },
      { key: "GITHUB_WORKSPACE_REPO", value: "fixture/work" },
    ]);
    expect(okHarness.reloadEnv).toHaveBeenCalledTimes(1);
    expect(okHarness.runOnboardedBootSequence).toHaveBeenCalledTimes(1);
  });

  it("serializes onboarding .env updates on mutationLock and releases the lock before GitHub verification", async () => {
    const baseLock = createAsyncMutex();
    let markWaiting;
    const waitingForLock = new Promise((resolve) => {
      markWaiting = resolve;
    });
    const mutationLock = {
      ...baseLock,
      runExclusive: (fn) => {
        markWaiting();
        return baseLock.runExclusive(fn);
      },
    };
    const harness = createRealEnvHarness(tmpDir, { mutationLock, githubMode: "reject" });
    fs.writeFileSync(harness.envFilePath, "UNRELATED_PREFERENCE=fixture-keep\n", { mode: 0o600 });

    let lockFreeDuringFetch = false;
    harness.fetchMock.mockImplementationOnce(async () => {
      const immediate = baseLock.tryAcquire();
      lockFreeDuringFetch = Boolean(immediate);
      immediate?.();
      return {
        ok: false,
        status: 503,
        statusText: "Service Unavailable",
        headers: { get: () => "" },
        json: async () => ({ message: "upstream unavailable" }),
      };
    });

    const releaseHolder = await baseLock.acquire();
    const onboardPromise = request(harness.app)
      .post("/api/onboard")
      .send(makePayload())
      .then((res) => res);

    await waitingForLock;
    expect(harness.reloadEnv).not.toHaveBeenCalled();

    harness.envMod.updateEnvFile((vars) => [
      ...vars,
      { key: "CONCURRENT_SETTING", value: "from-sibling-writer" },
    ]);
    releaseHolder();

    const res = await onboardPromise;
    expect(res.status).toBe(400);
    expect(lockFreeDuringFetch).toBe(true);
    expect(harness.envMod.readEnvFileStrict()).toEqual([
      { key: "UNRELATED_PREFERENCE", value: "fixture-keep" },
      { key: "CONCURRENT_SETTING", value: "from-sibling-writer" },
      { key: "GITHUB_TOKEN", value: "fixture-val" },
      { key: "GITHUB_WORKSPACE_REPO", value: "fixture/work" },
    ]);
  });
});
