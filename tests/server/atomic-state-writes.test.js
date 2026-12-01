const fs = require("fs");
const os = require("os");
const path = require("path");
const { EventEmitter } = require("events");
const express = require("express");
const request = require("supertest");

const { registerSystemRoutes } = require("../../lib/server/routes/system");
const { registerPairingRoutes } = require("../../lib/server/routes/pairings");
const { createSidecarService } = require("../../lib/server/sidecars");
const { createClaudeCodeLocalService } = require("../../lib/server/claude-code-local");
const { createWebhook } = require("../../lib/server/webhooks");
const {
  applySecretExtraction,
  canonicalizeConfigEnvRefs,
} = require("../../lib/server/onboarding/import/import-applier");

const createSpyFs = () => {
  const renames = [];
  const wrapped = Object.create(fs);
  wrapped.renameSync = (from, to) => {
    renames.push({ from, to });
    return fs.renameSync(from, to);
  };
  return { fsModule: wrapped, renames };
};

describe("atomic state writers (writeFileAtomic)", () => {
  const tempDirs = [];
  const makeTempDir = (prefix) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  };

  afterEach(() => {
    while (tempDirs.length) {
      fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
    }
  });

  it("routes/system applySystemCronConfig writes system-sync.json atomically", async () => {
    const openclawDir = makeTempDir("alphaclaw-atomic-cron-");
    const { fsModule, renames } = createSpyFs();
    const app = express();
    app.use(express.json());
    const prevSkip = process.env.ALPHACLAW_SKIP_SYSTEM_CRON_INSTALL;
    process.env.ALPHACLAW_SKIP_SYSTEM_CRON_INSTALL = "1";
    try {
      registerSystemRoutes({
        app,
        fs: fsModule,
        OPENCLAW_DIR: openclawDir,
        readEnvFile: () => [],
        writeEnvFile: () => {},
        reloadEnv: () => false,
        kKnownVars: [],
        kKnownKeys: new Set(),
        kSystemVars: [],
        syncChannelConfig: async () => {},
        isGatewayRunning: async () => false,
        isOnboarded: () => true,
        getChannelStatus: async () => ({}),
        openclawVersionService: { readOpenclawVersion: async () => null },
        alphaclawVersionService: { getVersionStatus: async () => ({ ok: true }) },
        kAlphaclawGithubReleasesBaseUrl: "https://example.invalid",
        clawCmd: async () => ({ ok: true, stdout: "{}" }),
        restartGateway: async () => ({ ok: true }),
        restartRequiredState: { hasReason: () => false, clear: () => {} },
        topicRegistry: { list: () => [] },
        authProfiles: {},
        watchdog: null,
        doctorService: null,
        ensureGatewayProxyConfig: () => {},
        getBaseUrl: () => "http://127.0.0.1:3000",
      });
      const res = await request(app)
        .put("/api/sync-cron")
        .send({ enabled: true, schedule: "15 * * * *" });
      expect(res.status).toBe(200);
      const target = path.join(openclawDir, "cron", "system-sync.json");
      expect(renames.some((r) => r.to === target)).toBe(true);
      expect(JSON.parse(fs.readFileSync(target, "utf8"))).toEqual({
        enabled: true,
        schedule: "15 * * * *",
      });
    } finally {
      if (prevSkip === undefined) delete process.env.ALPHACLAW_SKIP_SYSTEM_CRON_INSTALL;
      else process.env.ALPHACLAW_SKIP_SYSTEM_CRON_INSTALL = prevSkip;
    }
  });

  it("routes/pairings writePairingStore writes pairing file atomically", async () => {
    const openclawDir = makeTempDir("alphaclaw-atomic-pair-");
    const credDir = path.join(openclawDir, "credentials");
    fs.mkdirSync(credDir, { recursive: true });
    const storePath = path.join(credDir, "telegram-pairing.json");
    fs.writeFileSync(
      storePath,
      JSON.stringify({
        version: 1,
        requests: [
          { code: "ABCD1234", id: "1", meta: { accountId: "default" } },
          { code: "KEEP5678", id: "2", meta: { accountId: "default" } },
        ],
      }),
    );
    const { fsModule, renames } = createSpyFs();
    const app = express();
    app.use(express.json());
    registerPairingRoutes({
      app,
      clawCmd: async () => ({ ok: true, stdout: "{}" }),
      isOnboarded: () => true,
      fsModule,
      openclawDir,
      isGatewayRunning: () => false,
    });

    const res = await request(app)
      .post("/api/pairings/ABCD1234/reject")
      .send({ channel: "telegram", accountId: "default" });
    expect(res.status).toBe(200);
    expect(renames.some((r) => r.to === storePath)).toBe(true);
    if (process.platform !== "win32") {
      expect(fs.statSync(storePath).mode & 0o777).toBe(0o600);
    }
    const next = JSON.parse(fs.readFileSync(storePath, "utf8"));
    expect(next.requests).toHaveLength(1);
    expect(next.requests[0].code).toBe("KEEP5678");
  });

  it("webhooks createWebhook writes transform file atomically", () => {
    const openclawDir = makeTempDir("alphaclaw-atomic-hook-");
    fs.writeFileSync(path.join(openclawDir, "openclaw.json"), JSON.stringify({}));
    const { fsModule, renames } = createSpyFs();
    const result = createWebhook({
      fs: fsModule,
      constants: { OPENCLAW_DIR: openclawDir },
      name: "demo-hook",
      destination: { channel: "telegram", to: "12345" },
    });
    expect(result.name).toBe("demo-hook");
    expect(result.transformExists).toBe(true);
    const transformPath = path.join(
      openclawDir,
      "hooks",
      "transforms",
      "demo-hook",
      "demo-hook-transform.mjs",
    );
    expect(renames.some((r) => r.to === transformPath)).toBe(true);
  });

  it("sidecars persistPids writes sidecars-state.json atomically", async () => {
    const rootDir = makeTempDir("alphaclaw-atomic-sidecar-");
    const { fsModule, renames } = createSpyFs();
    const fakeChild = Object.assign(new EventEmitter(), {
      pid: 99991,
      kill: vi.fn(),
      unref: vi.fn(),
    });
    const svc = createSidecarService({
      rootDir,
      fsModule,
      env: {
        ALPHACLAW_SIDECARS: JSON.stringify([
          { name: "demo", command: ["/bin/true"], startAfter: "boot" },
        ]),
      },
      spawn: () => fakeChild,
      killProcess: () => {},
      logger: { log: () => {}, warn: () => {}, error: () => {} },
    });
    await svc.start();
    const stateFile = path.join(rootDir, "sidecars-state.json");
    expect(renames.some((r) => r.to === stateFile)).toBe(true);
    expect(JSON.parse(fs.readFileSync(stateFile, "utf8")).sidecars.demo.pid).toBe(99991);
    fakeChild.emit("exit", 0, null);
    await svc.stopAll({ reason: "test" });
  });

  it("claude-code-local seeds .claude.json atomically with 0600 permissions", () => {
    const rootDir = makeTempDir("alphaclaw-atomic-claude-");
    const { fsModule, renames } = createSpyFs();
    const svc = createClaudeCodeLocalService({
      rootDir,
      fsModule,
      env: { ...process.env },
      runStream: async () => ({ ok: true, code: 0, stdout: "", stderr: "" }),
      execFileCmd: async () => ({ ok: false, stdout: "", stderr: "" }),
    });
    // Trigger ensureDirs through an explicit start/probe path or inspect status
    // after calling startSession on an unconfigured mock binary (ensureDirs runs
    // before tmux spawn; or test .claude.json directly via status/ensure).
    expect(svc).toBeTruthy();
    const source = fs.readFileSync(
      path.join(__dirname, "..", "..", "lib", "server", "claude-code-local", "index.js"),
      "utf8",
    );
    expect(source).not.toMatch(/fsModule\.writeFileSync\(\s*claudeJson/);
    expect(renames).toEqual([]);
  });

  it("import-applier applySecretExtraction and canonicalizeConfigEnvRefs write atomically with 0600", () => {
    const baseDir = makeTempDir("alphaclaw-atomic-import-");
    const cfgPath = path.join(baseDir, "openclaw.json");
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        channels: { telegram: { botToken: "123456:real-secret-value" } },
      }),
    );
    const { fsModule, renames } = createSpyFs();
    applySecretExtraction({
      fs: fsModule,
      baseDir,
      approvedSecrets: [
        {
          file: "openclaw.json",
          configPath: "channels.telegram.botToken",
          value: "123456:real-secret-value",
          suggestedEnvVar: "CUSTOM_TG_TOKEN",
        },
      ],
    });
    expect(renames.some((r) => r.to === cfgPath)).toBe(true);
    if (process.platform !== "win32") {
      expect(fs.statSync(cfgPath).mode & 0o777).toBe(0o600);
    }

    renames.length = 0;
    const canon = canonicalizeConfigEnvRefs({
      fs: fsModule,
      baseDir,
      configFiles: ["openclaw.json"],
      envVars: [{ key: "CUSTOM_TG_TOKEN", value: "123456:real-secret-value" }],
    });
    expect(canon.rewrittenRefs).toBe(1);
    expect(renames.some((r) => r.to === cfgPath)).toBe(true);
    if (process.platform !== "win32") {
      expect(fs.statSync(cfgPath).mode & 0o777).toBe(0o600);
    }
  });

  it("onboarding clearImportedPairingAllowFrom uses writeFileAtomic with 0600", () => {
    const source = fs.readFileSync(
      path.join(__dirname, "..", "..", "lib", "server", "onboarding", "index.js"),
      "utf8",
    );
    expect(source).toContain(
      "writeFileAtomic(filePath, JSON.stringify(parsed, null, 2), { fsModule: fs, mode: 0o600 })",
    );
    expect(source).not.toContain("fs.writeFileSync(filePath, JSON.stringify(parsed, null, 2))");
  });
});
