const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");
const express = require("express");
const request = require("supertest");
const { createAgentsService } = require("../../lib/server/agents/service");
const { createAsyncMutex } = require("../../lib/server/utils/async-mutex");
const { createGatewayLifecycleLock } = require("../../lib/server/gateway-lifecycle-lock");
const { registerEnvRoutes } = require("../../lib/server/routes/env");
const { registerAgentRoutes } = require("../../lib/server/routes/agents");
const { createTelegramGroups, readState } = require("../../lib/server/telegram-groups");

const readJson = (filePath) => JSON.parse(fs.readFileSync(filePath, "utf8"));
const toEnvMap = (vars) => Object.fromEntries(vars.map(({ key, value }) => [key, value]));
const waitUntil = async (predicate, { timeoutMs = 2000, intervalMs = 10 } = {}) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  return predicate();
};

describe("channel-create scoped rollback and concurrent mutation safety (GST-6073)", () => {
  let tmpDir;
  let openclawDir;
  let rootDir;
  let configPath;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "alphaclaw-gst6073-"));
    openclawDir = path.join(tmpDir, "openclaw");
    rootDir = path.join(tmpDir, "root");
    fs.mkdirSync(openclawDir, { recursive: true });
    fs.mkdirSync(rootDir, { recursive: true });
    configPath = path.join(openclawDir, "openclaw.json");
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("failing telegram channel create rolls back ONLY its own env key and account while preserving concurrent Envars, Telegram-group, sibling-account, and operator config writes", async () => {
    fs.writeFileSync(
      configPath,
      JSON.stringify(
        {
          agents: { list: [{ id: "main", default: true }] },
          channels: {
            telegram: {
              enabled: true,
              defaultAccount: "default",
              accounts: {
                default: {
                  name: "Main Bot",
                  botToken: "${TELEGRAM_BOT_TOKEN}",
                  dmPolicy: "pairing",
                  groupPolicy: "allowlist",
                  allowFrom: ["1001"],
                  groups: { "-1001111111111": { enabled: false } },
                },
              },
            },
          },
          plugins: { entries: { telegram: { enabled: true } } },
          bindings: [{ agentId: "main", match: { channel: "telegram", accountId: "default" } }],
        },
        null,
        2,
      ),
    );

    let envStore = [
      { key: "OPENAI_API_KEY", value: "sk-old" },
      { key: "TELEGRAM_BOT_TOKEN", value: "111:default" },
    ];
    const readEnvFile = vi.fn(() => envStore.map((e) => ({ ...e })));
    const writeEnvFile = vi.fn((next) => {
      envStore = next.map(({ key, value }) => ({ key, value }));
    });

    const clawCmd = vi.fn(async (cmd) => {
      if (String(cmd).startsWith("agents bind")) {
        // Concurrent Envars edit lands mid-create:
        envStore = [
          ...envStore.filter((e) => e.key !== "OPENAI_API_KEY"),
          { key: "OPENAI_API_KEY", value: "sk-concurrent" },
          { key: "BRAVE_API_KEY", value: "brv-concurrent" },
        ];
        // Concurrent Telegram-group save, sibling account, and operator key land mid-create:
        const live = readJson(configPath);
        live.channels.telegram.accounts.default.groups["-1002222222222"] = {
          enabled: true,
          groupPolicy: "open",
        };
        live.channels.telegram.accounts.ops = {
          name: "Ops Bot",
          botToken: "${TELEGRAM_BOT_TOKEN_OPS}",
          dmPolicy: "pairing",
        };
        live.gateway = { customOperatorFlag: true };
        live.bindings = [
          ...(live.bindings || []),
          { agentId: "main", match: { channel: "telegram", accountId: "ops" } },
        ];
        fs.writeFileSync(configPath, JSON.stringify(live, null, 2));
        return { ok: false, stdout: "", stderr: "bind failed" };
      }
      return { ok: true, stdout: "", stderr: "" };
    });

    const service = createAgentsService({
      fs,
      OPENCLAW_DIR: openclawDir,
      readEnvFile,
      writeEnvFile,
      reloadEnv: vi.fn(),
      restartGateway: vi.fn(async () => {}),
      clawCmd,
    });

    const err = await service
      .createChannelAccount({
        provider: "telegram",
        accountId: "alerts",
        name: "Alerts",
        agentId: "main",
        token: "222:alerts",
      })
      .catch((caught) => caught);

    expect(err.message).toContain("bind failed");
    expect(err.rollback).toBe("restored");

    const envMap = toEnvMap(envStore);
    expect(envMap.TELEGRAM_BOT_TOKEN_ALERTS).toBeUndefined();
    expect(envMap.TELEGRAM_BOT_TOKEN).toBe("111:default");
    expect(envMap.OPENAI_API_KEY).toBe("sk-concurrent");
    expect(envMap.BRAVE_API_KEY).toBe("brv-concurrent");

    const cfg = readJson(configPath);
    expect(cfg.channels.telegram.accounts.alerts).toBeUndefined();
    expect(cfg.channels.telegram.accounts.default.groups["-1002222222222"]).toEqual({
      enabled: true,
      groupPolicy: "open",
    });
    expect(cfg.channels.telegram.accounts.ops).toMatchObject({ name: "Ops Bot" });
    expect(cfg.gateway).toEqual({ customOperatorFlag: true });
    expect(cfg.plugins.entries.telegram.enabled).toBe(true);
    expect(cfg.bindings).toEqual(
      expect.arrayContaining([
        { agentId: "main", match: { channel: "telegram", accountId: "default" } },
        { agentId: "main", match: { channel: "telegram", accountId: "ops" } },
      ]),
    );
  });

  it("failing slack create rolls back both bot and app tokens and restores an overwritten orphan key while preserving concurrent .env edits", async () => {
    fs.writeFileSync(
      configPath,
      JSON.stringify({ agents: { list: [{ id: "main", default: true }] } }, null, 2),
    );
    let envStore = [
      { key: "OPENAI_API_KEY", value: "sk-old" },
      { key: "SLACK_BOT_TOKEN_STALE", value: "xoxb-same" },
    ];
    const service = createAgentsService({
      fs,
      OPENCLAW_DIR: openclawDir,
      readEnvFile: () => envStore.map((e) => ({ ...e })),
      writeEnvFile: (next) => {
        envStore = next.map(({ key, value }) => ({ key, value }));
      },
      reloadEnv: vi.fn(),
      restartGateway: vi.fn(async () => {}),
      clawCmd: vi.fn(async (cmd) => {
        if (String(cmd).startsWith("channels add")) {
          envStore = [
            ...envStore.filter((e) => e.key !== "OPENAI_API_KEY"),
            { key: "OPENAI_API_KEY", value: "sk-new" },
            { key: "CUSTOM_CONCURRENT", value: "keep-me" },
          ];
          return { ok: false, stdout: "", stderr: "slack add failed" };
        }
        return { ok: true, stdout: "", stderr: "" };
      }),
    });

    const err = await service
      .createChannelAccount({
        provider: "slack",
        accountId: "ops",
        name: "Ops Slack",
        agentId: "main",
        token: "xoxb-same",
        appToken: "xapp-ops",
      })
      .catch((caught) => caught);

    expect(err.message).toContain("slack add failed");
    expect(err.rollback).toBe("restored");

    const envMap = toEnvMap(envStore);
    expect(envMap.SLACK_BOT_TOKEN_OPS).toBeUndefined();
    expect(envMap.SLACK_APP_TOKEN_OPS).toBeUndefined();
    expect(envMap.SLACK_BOT_TOKEN_STALE).toBe("xoxb-same");
    expect(envMap.OPENAI_API_KEY).toBe("sk-new");
    expect(envMap.CUSTOM_CONCURRENT).toBe("keep-me");

    const cfg = readJson(configPath);
    expect(cfg.channels).toBeUndefined();
    expect(cfg.plugins).toBeUndefined();
  });

  it("failing whatsapp create rolls back ONLY whatsapp env/config/plugin entries while preserving concurrent .env and telegram edits", async () => {
    fs.writeFileSync(
      configPath,
      JSON.stringify(
        {
          agents: { list: [{ id: "main", default: true }] },
          channels: {
            telegram: {
              enabled: true,
              accounts: {
                default: {
                  botToken: "${TELEGRAM_BOT_TOKEN}",
                  groups: { "-1001": { enabled: false } },
                },
              },
            },
          },
          plugins: {
            allow: ["telegram", "memory-core"],
            entries: { telegram: { enabled: true } },
          },
        },
        null,
        2,
      ),
    );
    let envStore = [
      { key: "TELEGRAM_BOT_TOKEN", value: "111:default" },
      { key: "OPENAI_API_KEY", value: "sk-old" },
    ];
    const service = createAgentsService({
      fs,
      OPENCLAW_DIR: openclawDir,
      readEnvFile: () => envStore.map((e) => ({ ...e })),
      writeEnvFile: (next) => {
        envStore = next.map(({ key, value }) => ({ key, value }));
      },
      reloadEnv: vi.fn(),
      restartGateway: vi.fn(async () => {}),
      clawCmd: vi.fn(async (cmd) => {
        if (String(cmd).startsWith("channels add")) {
          envStore = [...envStore, { key: "CONCURRENT_KEY", value: "preserved" }];
          const live = readJson(configPath);
          live.channels.telegram.accounts.default.groups["-1009"] = { enabled: true };
          live.channels.whatsapp = {
            enabled: true,
            dmPolicy: "allowlist",
            accounts: { default: { name: "WhatsApp" } },
          };
          fs.writeFileSync(configPath, JSON.stringify(live, null, 2));
          return { ok: false, stdout: "", stderr: "whatsapp plugin install failed" };
        }
        return { ok: true, stdout: "", stderr: "" };
      }),
    });

    const err = await service
      .createChannelAccount({
        provider: "whatsapp",
        accountId: "default",
        name: "WhatsApp",
        agentId: "main",
        token: "+15551234567",
      })
      .catch((caught) => caught);

    expect(err.message).toContain("whatsapp plugin install failed");
    expect(err.rollback).toBe("restored");

    const envMap = toEnvMap(envStore);
    expect(envMap.WHATSAPP_OWNER_NUMBER).toBeUndefined();
    expect(envMap.CONCURRENT_KEY).toBe("preserved");
    expect(envMap.TELEGRAM_BOT_TOKEN).toBe("111:default");

    const cfg = readJson(configPath);
    expect(cfg.channels.whatsapp).toBeUndefined();
    expect(cfg.channels.telegram.accounts.default.groups["-1009"]).toEqual({ enabled: true });
    expect(cfg.plugins.allow).toEqual(["telegram", "memory-core"]);
    expect(cfg.plugins.entries).toEqual({ telegram: { enabled: true } });
  });

  it("failing second-account add preserves legacy single-account top-level config both before and after accounts-map migration", async () => {
    const legacyConfig = {
      agents: { list: [{ id: "main", default: true }] },
      channels: {
        telegram: {
          enabled: true,
          botToken: "${TELEGRAM_BOT_TOKEN}",
          dmPolicy: "pairing",
          groups: { "-1001234567": { enabled: true } },
        },
      },
      plugins: { allow: ["telegram", "memory-core"], entries: { telegram: { enabled: true } } },
    };

    // Subcase A: CLI fails after creating a partial accounts.alerts beside legacy top-level fields.
    fs.writeFileSync(configPath, JSON.stringify(legacyConfig, null, 2));
    let envStoreA = [{ key: "TELEGRAM_BOT_TOKEN", value: "111:default" }];
    const serviceA = createAgentsService({
      fs,
      OPENCLAW_DIR: openclawDir,
      readEnvFile: () => envStoreA.map((e) => ({ ...e })),
      writeEnvFile: (next) => {
        envStoreA = next.map(({ key, value }) => ({ key, value }));
      },
      reloadEnv: vi.fn(),
      restartGateway: vi.fn(async () => {}),
      clawCmd: vi.fn(async (cmd) => {
        if (String(cmd).startsWith("channels add")) {
          const live = readJson(configPath);
          live.channels.telegram.accounts = { alerts: { botToken: "${TELEGRAM_BOT_TOKEN_ALERTS}" } };
          fs.writeFileSync(configPath, JSON.stringify(live, null, 2));
          return { ok: false, stdout: "", stderr: "add failed mid-write" };
        }
        return { ok: true, stdout: "", stderr: "" };
      }),
    });
    await expect(
      serviceA.createChannelAccount({
        provider: "telegram",
        accountId: "alerts",
        name: "Alerts",
        agentId: "main",
        token: "222:alerts",
      }),
    ).rejects.toThrow("add failed mid-write");

    const cfgA = readJson(configPath);
    expect(cfgA.channels.telegram.accounts).toBeUndefined();
    expect(cfgA.channels.telegram.botToken).toBe("${TELEGRAM_BOT_TOKEN}");
    expect(cfgA.channels.telegram.groups["-1001234567"]).toEqual({ enabled: true });
    expect(cfgA.channels.telegram.enabled).toBe(true);
    expect(cfgA.plugins.entries.telegram.enabled).toBe(true);

    // Subcase B: add + migration succeed, then bind fails while a concurrent group edit lands on accounts.default.
    fs.writeFileSync(configPath, JSON.stringify(legacyConfig, null, 2));
    let envStoreB = [{ key: "TELEGRAM_BOT_TOKEN", value: "111:default" }];
    const serviceB = createAgentsService({
      fs,
      OPENCLAW_DIR: openclawDir,
      readEnvFile: () => envStoreB.map((e) => ({ ...e })),
      writeEnvFile: (next) => {
        envStoreB = next.map(({ key, value }) => ({ key, value }));
      },
      reloadEnv: vi.fn(),
      restartGateway: vi.fn(async () => {}),
      clawCmd: vi.fn(async (cmd) => {
        if (String(cmd).startsWith("agents bind")) {
          const live = readJson(configPath);
          live.channels.telegram.accounts.default.groups["-1009999999"] = { enabled: false };
          fs.writeFileSync(configPath, JSON.stringify(live, null, 2));
          return { ok: false, stdout: "", stderr: "bind rejected" };
        }
        return { ok: true, stdout: "", stderr: "" };
      }),
    });
    await expect(
      serviceB.createChannelAccount({
        provider: "telegram",
        accountId: "alerts",
        name: "Alerts",
        agentId: "main",
        token: "222:alerts",
      }),
    ).rejects.toThrow("bind rejected");

    const cfgB = readJson(configPath);
    expect(cfgB.channels.telegram.accounts.alerts).toBeUndefined();
    expect(cfgB.channels.telegram.accounts.default.botToken).toBe("${TELEGRAM_BOT_TOKEN}");
    expect(cfgB.channels.telegram.accounts.default.groups["-1001234567"]).toEqual({ enabled: true });
    expect(cfgB.channels.telegram.accounts.default.groups["-1009999999"]).toEqual({ enabled: false });
    expect(cfgB.plugins.entries.telegram.enabled).toBe(true);
  });

  it("failing clickclack guided setup rolls back ONLY clickclack plugin entries on spawn throw, non-ok exit, and bind failure while preserving concurrent edits and marking incomplete rollback on corrupt config", async () => {
    const baseCfg = {
      agents: { list: [{ id: "main", default: true }] },
      plugins: { allow: ["telegram", "memory-core"], entries: { telegram: { enabled: true } } },
    };

    // 1. Spawn throw preserves concurrent config key.
    fs.writeFileSync(configPath, JSON.stringify(baseCfg, null, 2));
    const serviceThrow = createAgentsService({
      fs,
      OPENCLAW_DIR: openclawDir,
      readEnvFile: () => [],
      writeEnvFile: () => {},
      reloadEnv: () => {},
      restartGateway: async () => {},
      clawCmd: vi.fn(async () => ({ ok: true, stdout: "", stderr: "" })),
      runStream: {
        runStreamed: vi.fn(async () => {
          const live = readJson(configPath);
          live.gateway = { keepConcurrent: 1 };
          fs.writeFileSync(configPath, JSON.stringify(live, null, 2));
          throw new Error("spawn ENOENT");
        }),
      },
    });
    await expect(
      serviceThrow.createChannelAccount({
        provider: "clickclack",
        accountId: "default",
        name: "ClickClack",
        agentId: "main",
        setupValue: "cc-secret-code",
      }),
    ).rejects.toThrow("spawn ENOENT");
    expect(readJson(configPath)).toMatchObject({
      plugins: { allow: ["telegram", "memory-core"], entries: { telegram: { enabled: true } } },
      gateway: { keepConcurrent: 1 },
    });

    // 2. Non-ok runStreamed result preserves concurrent config key and marks rollback incomplete if config turned corrupt.
    fs.writeFileSync(configPath, JSON.stringify(baseCfg, null, 2));
    const serviceNotOk = createAgentsService({
      fs,
      OPENCLAW_DIR: openclawDir,
      readEnvFile: () => [],
      writeEnvFile: () => {},
      reloadEnv: () => {},
      restartGateway: async () => {},
      clawCmd: vi.fn(async () => ({ ok: true, stdout: "", stderr: "" })),
      runStream: {
        runStreamed: vi.fn(async () => {
          const live = readJson(configPath);
          live.gateway = { keepConcurrent: 2 };
          fs.writeFileSync(configPath, JSON.stringify(live, null, 2));
          return { ok: false, code: 1, tail: "code expired", timedOut: false };
        }),
      },
    });
    const notOkErr = await serviceNotOk
      .createChannelAccount({
        provider: "clickclack",
        accountId: "default",
        name: "ClickClack",
        agentId: "main",
        setupValue: "cc-secret-code",
      })
      .catch((caught) => caught);
    expect(notOkErr.message).toMatch(/expired|rejected/i);
    expect(notOkErr.rollback).toBeUndefined();
    expect(readJson(configPath)).toMatchObject({
      plugins: { allow: ["telegram", "memory-core"], entries: { telegram: { enabled: true } } },
      gateway: { keepConcurrent: 2 },
    });

    fs.writeFileSync(configPath, JSON.stringify(baseCfg, null, 2));
    const serviceCorruptNotOk = createAgentsService({
      fs,
      OPENCLAW_DIR: openclawDir,
      readEnvFile: () => [],
      writeEnvFile: () => {},
      reloadEnv: () => {},
      restartGateway: async () => {},
      clawCmd: vi.fn(async () => ({ ok: true, stdout: "", stderr: "" })),
      runStream: {
        runStreamed: vi.fn(async () => {
          fs.writeFileSync(configPath, "{ broken");
          return { ok: false, code: 1, tail: "code expired", timedOut: false };
        }),
      },
    });
    const corruptErr = await serviceCorruptNotOk
      .createChannelAccount({
        provider: "clickclack",
        accountId: "default",
        name: "ClickClack",
        agentId: "main",
        setupValue: "cc-secret-code",
      })
      .catch((caught) => caught);
    expect(corruptErr.rollback).toBe("incomplete");

    // 3. Bind failure removes clickclack account & plugin entries while preserving concurrent config edits.
    fs.writeFileSync(configPath, JSON.stringify(baseCfg, null, 2));
    const serviceBindFail = createAgentsService({
      fs,
      OPENCLAW_DIR: openclawDir,
      readEnvFile: () => [],
      writeEnvFile: () => {},
      reloadEnv: () => {},
      restartGateway: async () => {},
      clawCmd: vi.fn(async (cmd) => {
        if (String(cmd).startsWith("agents bind")) {
          const live = readJson(configPath);
          live.gateway = { keepConcurrent: 3 };
          fs.writeFileSync(configPath, JSON.stringify(live, null, 2));
          return { ok: false, stdout: "", stderr: "bind failed" };
        }
        return { ok: true, stdout: "", stderr: "" };
      }),
      runStream: {
        runStreamed: vi.fn(async () => {
          const live = readJson(configPath);
          live.channels = { clickclack: { enabled: true, token: "cc-tok" } };
          fs.writeFileSync(configPath, JSON.stringify(live, null, 2));
          return { ok: true, code: 0, tail: "", timedOut: false };
        }),
      },
    });
    await expect(
      serviceBindFail.createChannelAccount({
        provider: "clickclack",
        accountId: "default",
        name: "ClickClack",
        agentId: "main",
        setupValue: "cc-secret-code",
      }),
    ).rejects.toThrow("bind failed");
    const cfgAfterBind = readJson(configPath);
    expect(cfgAfterBind.channels).toBeUndefined();
    expect(cfgAfterBind.plugins).toEqual({
      allow: ["telegram", "memory-core"],
      entries: { telegram: { enabled: true } },
    });
    expect(cfgAfterBind.gateway).toEqual({ keepConcurrent: 3 });
  });

  it("serializes concurrent channel create, PATCH /api/env, telegramGroups.setPolicy, and PUT /api/channels/accounts with zero lost updates and zero deadlock under shared gatewayLifecycleLock", async () => {
    fs.writeFileSync(
      configPath,
      JSON.stringify(
        {
          agents: { list: [{ id: "main", default: true }] },
          commands: { ownerAllowFrom: ["1001"] },
          channels: {
            telegram: {
              enabled: true,
              defaultAccount: "default",
              groupPolicy: "allowlist",
              accounts: {
                default: {
                  name: "Original Bot",
                  botToken: "${TELEGRAM_BOT_TOKEN}",
                  dmPolicy: "pairing",
                  groupPolicy: "allowlist",
                  allowFrom: ["1001"],
                  groups: { "-1001234567": { enabled: false } },
                },
              },
            },
          },
          plugins: { allow: ["telegram", "memory-core"], entries: { telegram: { enabled: true } } },
          bindings: [{ agentId: "main", match: { channel: "telegram", accountId: "default" } }],
        },
        null,
        2,
      ),
    );

    const mutationLock = createAsyncMutex();
    const gatewayLifecycleLock = createGatewayLifecycleLock({ leaseMs: 30_000 });
    let envStore = [
      { key: "OPENAI_API_KEY", value: "sk-initial" },
      { key: "TELEGRAM_BOT_TOKEN", value: "111:default" },
    ];
    const readEnvFile = vi.fn(() => envStore.map((e) => ({ ...e })));
    const writeEnvFile = vi.fn((next) => {
      envStore = next.map(({ key, value }) => ({ key, value }));
    });

    let notifyInAdd = () => {};
    const enteredAdd = new Promise((resolve) => {
      notifyInAdd = resolve;
    });
    let releaseAdd = () => {};
    const addGate = new Promise((resolve) => {
      releaseAdd = resolve;
    });

    const agentsService = createAgentsService({
      fs,
      OPENCLAW_DIR: openclawDir,
      readEnvFile,
      writeEnvFile,
      reloadEnv: vi.fn(() => true),
      mutationLock,
      // Mirrors lib/server.js: channel create acquires gatewayLifecycleLock ONLY
      // after releasing mutationLock, so it can never deadlock with PATCH /api/env
      // (which acquires gatewayLifecycleLock -> mutationLock).
      restartGateway: async () => {
        const releaseLifecycle = await gatewayLifecycleLock.acquire("restart");
        try {
          await new Promise((resolve) => setTimeout(resolve, 10));
        } finally {
          releaseLifecycle();
        }
      },
      clawCmd: vi.fn(async (cmd) => {
        if (String(cmd).startsWith("channels add")) {
          notifyInAdd();
          await addGate;
        }
        return { ok: true, stdout: "", stderr: "" };
      }),
    });

    const telegramGroups = createTelegramGroups({
      openclawDir,
      rootDir,
      mutationLock,
      validatePatch: async () => ({ ok: true, errors: [] }),
      sleep: async () => {},
      log: () => {},
    });
    const initialGroupRevision = telegramGroups
      .list({ accountId: "default" })
      .groups.find((g) => g.groupId === "-1001234567").revision;

    const app = express();
    app.use(express.json());
    registerEnvRoutes({
      app,
      readEnvFile,
      writeEnvFile,
      reloadEnv: vi.fn(() => true),
      kKnownVars: [{ key: "OPENAI_API_KEY", label: "OpenAI", group: "ai", hint: "" }],
      kKnownKeys: new Set(["OPENAI_API_KEY"]),
      syncChannelConfig: vi.fn(async () => {}),
      isOnboarded: () => true,
      restartRequiredState: { markRequired: vi.fn(), hasReason: () => false },
      gatewayLifecycleLock,
      mutationLock,
    });
    registerAgentRoutes({
      app,
      agentsService,
      mutationLock,
    });

    // 1. Start channel create; supertest sends lazily on .then(), so trigger it now.
    const createPromise = Promise.resolve(
      request(app).post("/api/channels/accounts").send({
        provider: "telegram",
        accountId: "alerts",
        name: "Alerts Bot",
        agentId: "main",
        token: "222:alerts",
      }),
    );
    await enteredAdd;

    // 2. While create holds mutationLock, launch PATCH /api/env (takes gatewayLifecycleLock
    //    and queues on mutationLock), telegramGroups.setPolicy, and PUT /api/channels/accounts.
    const envPatchPromise = Promise.resolve(
      request(app)
        .patch("/api/env")
        .send({ key: "OPENAI_API_KEY", value: "sk-parallel" }),
    );
    const groupPolicyPromise = telegramGroups.setPolicy({
      accountId: "default",
      groupId: "-1001234567",
      body: { mode: "approved", convert: true },
      ifMatch: initialGroupRevision,
    });
    const accountUpdatePromise = Promise.resolve(
      request(app).put("/api/channels/accounts").send({
        provider: "telegram",
        accountId: "default",
        name: "Renamed Primary Bot",
        agentId: "main",
      }),
    );

    // Give the concurrent callers a turn to enqueue behind mutationLock.
    await new Promise((resolve) => setTimeout(resolve, 40));

    // 3. Release create's CLI step: create releases mutationLock before restartGateway
    //    acquires gatewayLifecycleLock, so all 4 operations complete without deadlock!
    releaseAdd();
    const [createRes, envRes, groupRes, updateRes] = await Promise.all([
      createPromise,
      envPatchPromise,
      groupPolicyPromise,
      accountUpdatePromise,
    ]);

    expect(createRes.status).toBe(201);
    expect(envRes.status).toBe(200);
    expect(groupRes.mode).toBe("approved");
    expect(updateRes.status).toBe(200);

    const envMap = toEnvMap(envStore);
    expect(envMap.TELEGRAM_BOT_TOKEN).toBe("111:default");
    expect(envMap.TELEGRAM_BOT_TOKEN_ALERTS).toBe("222:alerts");
    expect(envMap.OPENAI_API_KEY).toBe("sk-parallel");

    const cfg = readJson(configPath);
    expect(cfg.channels.telegram.accounts.alerts).toMatchObject({ name: "Alerts Bot" });
    expect(cfg.channels.telegram.accounts.default.name).toBe("Renamed Primary Bot");
    expect(cfg.channels.telegram.accounts.default.groups["-1001234567"]).toMatchObject({
      enabled: true,
      groupPolicy: "open",
    });
    expect(readState({ rootDir }).groups["-1001234567"].mode).toBe("approved");
    expect(gatewayLifecycleLock.getActiveOperation()).toBeNull();
    expect(mutationLock.isHeld()).toBe(false);
  });

  it("serializes two concurrent telegramGroups.setPolicy saves on different groups without losing either rule or state record", async () => {
    fs.writeFileSync(
      configPath,
      JSON.stringify(
        {
          agents: { list: [{ id: "main", default: true }] },
          commands: { ownerAllowFrom: ["1001"] },
          channels: {
            telegram: {
              enabled: true,
              groupPolicy: "allowlist",
              allowFrom: ["1001"],
              groups: {
                "-1001111111": { enabled: false },
                "-1002222222": { enabled: false },
              },
            },
          },
        },
        null,
        2,
      ),
    );

    const groups = createTelegramGroups({
      openclawDir,
      rootDir,
      validatePatch: async () => {
        await new Promise((resolve) => setTimeout(resolve, 25));
        return { ok: true, errors: [] };
      },
      sleep: async () => {},
      log: () => {},
    });
    const list = groups.list();
    const rev1 = list.groups.find((g) => g.groupId === "-1001111111").revision;
    const rev2 = list.groups.find((g) => g.groupId === "-1002222222").revision;

    const [res1, res2] = await Promise.all([
      groups.setPolicy({ groupId: "-1001111111", body: { mode: "approved", convert: true }, ifMatch: rev1 }),
      groups.setPolicy({ groupId: "-1002222222", body: { mode: "trusted", convert: true }, ifMatch: rev2 }),
    ]);

    expect(res1.mode).toBe("approved");
    expect(res2.mode).toBe("trusted");

    const cfg = readJson(configPath);
    expect(cfg.channels.telegram.groups["-1001111111"]).toMatchObject({ enabled: true, groupPolicy: "open" });
    expect(cfg.channels.telegram.groups["-1002222222"]).toMatchObject({ enabled: true, groupPolicy: "allowlist" });
    const state = readState({ rootDir });
    expect(state.groups["-1001111111"].mode).toBe("approved");
    expect(state.groups["-1002222222"].mode).toBe("trusted");
  });

  it("evicts a client-aborted PATCH /api/env waiter queued behind mutationLock without ghost-writing .env or leaking gatewayLifecycleLock", async () => {
    const mutationLock = createAsyncMutex();
    const gatewayLifecycleLock = createGatewayLifecycleLock({ leaseMs: 30_000 });
    let envStore = [{ key: "OPENAI_API_KEY", value: "sk-original" }];
    const writeEnvFile = vi.fn((next) => {
      envStore = next.map(({ key, value }) => ({ key, value }));
    });

    const app = express();
    app.use(express.json());
    registerEnvRoutes({
      app,
      readEnvFile: () => envStore.map((e) => ({ ...e })),
      writeEnvFile,
      reloadEnv: vi.fn(() => true),
      kKnownVars: [{ key: "OPENAI_API_KEY", label: "OpenAI", group: "ai", hint: "" }],
      kKnownKeys: new Set(["OPENAI_API_KEY"]),
      syncChannelConfig: vi.fn(async () => {}),
      isOnboarded: () => true,
      restartRequiredState: { markRequired: vi.fn(), hasReason: () => false },
      gatewayLifecycleLock,
      mutationLock,
    });

    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address();

    // Hold mutationLock so PATCH /api/env enters gatewayLifecycleLock and blocks on mutationLock.
    const releaseMutation = await mutationLock.acquire();
    try {
      const payload = JSON.stringify({ key: "OPENAI_API_KEY", value: "sk-aborted" });
      const req = http.request({
        host: "127.0.0.1",
        port,
        path: "/api/env",
        method: "PATCH",
        headers: {
          "content-type": "application/json",
          "content-length": Buffer.byteLength(payload),
        },
      });
      req.on("error", () => {});
      req.write(payload);
      req.end();

      // Wait until the handler has actually acquired gatewayLifecycleLock and queued on mutationLock.
      expect(
        await waitUntil(() => gatewayLifecycleLock.getActiveOperation()?.kind === "env_sync"),
      ).toBe(true);
      req.destroy();

      // Disconnect cleanup must evict the waiter and release gatewayLifecycleLock.
      expect(await waitUntil(() => gatewayLifecycleLock.getActiveOperation() === null)).toBe(true);

      releaseMutation();
      expect(await waitUntil(() => !mutationLock.isHeld())).toBe(true);

      expect(writeEnvFile).not.toHaveBeenCalled();
      expect(toEnvMap(envStore).OPENAI_API_KEY).toBe("sk-original");
    } finally {
      releaseMutation();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it("fails closed during rollback on unreadable .env or corrupt openclaw.json and returns 503 config_unreadable on POST /api/channels/accounts", async () => {
    // 1. Unreadable .env during rollback must NOT call writeEnvFile([]) and must mark rollback incomplete.
    fs.writeFileSync(
      configPath,
      JSON.stringify({ agents: { list: [{ id: "main", default: true }] } }, null, 2),
    );
    let envReads = 0;
    const writeEnvFile = vi.fn();
    const serviceBadEnv = createAgentsService({
      fs,
      OPENCLAW_DIR: openclawDir,
      readEnvFile: () => [{ key: "KEEP_ME", value: "1" }],
      readEnvFileStrict: () => {
        envReads += 1;
        if (envReads === 1) return [{ key: "KEEP_ME", value: "1" }];
        throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
      },
      writeEnvFile,
      reloadEnv: vi.fn(),
      restartGateway: vi.fn(async () => {}),
      clawCmd: vi.fn(async () => ({ ok: false, stdout: "", stderr: "add failed" })),
    });
    const envErr = await serviceBadEnv
      .createChannelAccount({
        provider: "telegram",
        accountId: "default",
        name: "Telegram",
        agentId: "main",
        token: "111:abc",
      })
      .catch((caught) => caught);
    expect(envErr.message).toContain("add failed");
    expect(envErr.rollback).toBe("incomplete");
    expect(writeEnvFile).toHaveBeenCalledTimes(1); // Only the initial write; rollback failed closed.

    // 2. Corrupt openclaw.json during rollback must preserve raw bytes and mark rollback incomplete.
    fs.writeFileSync(
      configPath,
      JSON.stringify({ agents: { list: [{ id: "main", default: true }] } }, null, 2),
    );
    const corruptRaw = "{ invalid json // torn write";
    const serviceBadCfg = createAgentsService({
      fs,
      OPENCLAW_DIR: openclawDir,
      readEnvFile: () => [],
      writeEnvFile: vi.fn(),
      reloadEnv: vi.fn(),
      restartGateway: vi.fn(async () => {}),
      clawCmd: vi.fn(async (cmd) => {
        if (String(cmd).startsWith("channels add")) {
          fs.writeFileSync(configPath, corruptRaw);
          return { ok: false, stdout: "", stderr: "add crashed" };
        }
        return { ok: true, stdout: "", stderr: "" };
      }),
    });
    const cfgErr = await serviceBadCfg
      .createChannelAccount({
        provider: "telegram",
        accountId: "default",
        name: "Telegram",
        agentId: "main",
        token: "111:abc",
      })
      .catch((caught) => caught);
    expect(cfgErr.message).toContain("add crashed");
    expect(cfgErr.rollback).toBe("incomplete");
    expect(fs.readFileSync(configPath, "utf8")).toBe(corruptRaw);

    // 3. POST /api/channels/accounts against corrupt openclaw.json returns HTTP 503 config_unreadable.
    const app = express();
    app.use(express.json());
    registerAgentRoutes({ app, agentsService: serviceBadCfg });
    const res = await request(app).post("/api/channels/accounts").send({
      provider: "telegram",
      accountId: "default",
      name: "Telegram",
      agentId: "main",
      token: "111:abc",
    });
    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({ ok: false, code: "config_unreadable" });
    expect(fs.readFileSync(configPath, "utf8")).toBe(corruptRaw);
  });

  it("failing first-account create removes newly added provider and plugin entries while preserving concurrent edits to sibling providers", async () => {
    fs.writeFileSync(
      configPath,
      JSON.stringify(
        {
          agents: { list: [{ id: "main", default: true }] },
          channels: {
            discord: {
              enabled: true,
              accounts: { default: { name: "Original Discord", token: "${DISCORD_BOT_TOKEN}" } },
            },
          },
          plugins: {
            allow: ["discord", "memory-core"],
            entries: { discord: { enabled: true } },
          },
        },
        null,
        2,
      ),
    );
    let envStore = [{ key: "DISCORD_BOT_TOKEN", value: "disc-1" }];
    const service = createAgentsService({
      fs,
      OPENCLAW_DIR: openclawDir,
      readEnvFile: () => envStore.map((e) => ({ ...e })),
      writeEnvFile: (next) => {
        envStore = next.map(({ key, value }) => ({ key, value }));
      },
      reloadEnv: vi.fn(),
      restartGateway: vi.fn(async () => {}),
      clawCmd: vi.fn(async (cmd) => {
        if (String(cmd).startsWith("channels add")) {
          const live = readJson(configPath);
          live.channels.discord.accounts.default.name = "Updated Discord";
          live.channels.telegram = { enabled: true, dmPolicy: "pairing", botToken: "${TELEGRAM_BOT_TOKEN}" };
          fs.writeFileSync(configPath, JSON.stringify(live, null, 2));
          return { ok: false, stdout: "", stderr: "telegram add failed" };
        }
        return { ok: true, stdout: "", stderr: "" };
      }),
    });

    await expect(
      service.createChannelAccount({
        provider: "telegram",
        accountId: "default",
        name: "Telegram",
        agentId: "main",
        token: "111:new",
      }),
    ).rejects.toThrow("telegram add failed");

    const cfg = readJson(configPath);
    expect(cfg.channels.telegram).toBeUndefined();
    expect(cfg.channels.discord.accounts.default.name).toBe("Updated Discord");
    expect(cfg.plugins.allow).toEqual(["discord", "memory-core"]);
    expect(cfg.plugins.entries).toEqual({ discord: { enabled: true } });
    expect(toEnvMap(envStore)).toEqual({ DISCORD_BOT_TOKEN: "disc-1" });
  });

  it("setEnvKey serializes on mutationLock and fails closed when strict .env read fails", async () => {
    const mutationLock = createAsyncMutex();
    const order = [];
    let envStore = [{ key: "EXISTING", value: "1" }];
    const writeEnvFile = vi.fn((next) => {
      order.push("setEnvKey:write");
      envStore = next.map(({ key, value }) => ({ key, value }));
    });
    const app = express();
    app.use(express.json());
    const envRoutes = registerEnvRoutes({
      app,
      readEnvFile: () => envStore.map((e) => ({ ...e })),
      writeEnvFile,
      reloadEnv: vi.fn(() => true),
      kKnownVars: [],
      kKnownKeys: new Set(),
      syncChannelConfig: vi.fn(async () => {}),
      isOnboarded: () => true,
      restartRequiredState: { markRequired: vi.fn(), hasReason: () => false },
      mutationLock,
    });

    const release = await mutationLock.acquire();
    const pendingSet = envRoutes.setEnvKey({ query: {} }, "SECRET_DROP_KEY", "drop-val");
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(writeEnvFile).not.toHaveBeenCalled();
    order.push("holder:release");
    release();
    await pendingSet;

    expect(order).toEqual(["holder:release", "setEnvKey:write"]);
    expect(toEnvMap(envStore)).toEqual({ EXISTING: "1", SECRET_DROP_KEY: "drop-val" });

    // Strict read failure on setEnvKey must fail closed without writing.
    const writeFailClosed = vi.fn();
    const envRoutesStrict = registerEnvRoutes({
      app: express(),
      readEnvFile: () => [{ key: "EXISTING", value: "1" }],
      readEnvFileStrict: () => {
        throw Object.assign(new Error("EACCES: cannot read .env"), { code: "EACCES" });
      },
      writeEnvFile: writeFailClosed,
      reloadEnv: vi.fn(() => true),
      kKnownVars: [],
      kKnownKeys: new Set(),
      syncChannelConfig: vi.fn(async () => {}),
      isOnboarded: () => true,
      restartRequiredState: { markRequired: vi.fn(), hasReason: () => false },
    });
    await expect(envRoutesStrict.setEnvKey({ query: {} }, "K", "v")).rejects.toThrow(/EACCES/);
    expect(writeFailClosed).not.toHaveBeenCalled();
  });

  it("failing channel add does not reactivate previously disabled channel/plugin entries and cleans disabled provider shells", async () => {
    // Case A: Pre-existing accounts.default with plugin & provider disabled — failed add of alerts must restore disabled state.
    fs.writeFileSync(
      configPath,
      JSON.stringify(
        {
          agents: { list: [{ id: "main", default: true }] },
          channels: {
            telegram: {
              enabled: false,
              defaultAccount: "default",
              accounts: {
                default: { botToken: "${TELEGRAM_BOT_TOKEN}", dmPolicy: "pairing" },
              },
            },
          },
          plugins: {
            allow: ["memory-core"],
            entries: { telegram: { enabled: false } },
          },
        },
        null,
        2,
      ),
    );
    let envStore = [{ key: "TELEGRAM_BOT_TOKEN", value: "111:default" }];
    const serviceDisabled = createAgentsService({
      fs,
      OPENCLAW_DIR: openclawDir,
      readEnvFile: () => envStore.map((e) => ({ ...e })),
      writeEnvFile: (next) => {
        envStore = next.map(({ key, value }) => ({ key, value }));
      },
      reloadEnv: vi.fn(),
      restartGateway: vi.fn(async () => {}),
      clawCmd: vi.fn(async (cmd) => {
        if (String(cmd).startsWith("agents bind")) {
          return { ok: false, stdout: "", stderr: "bind failed" };
        }
        return { ok: true, stdout: "", stderr: "" };
      }),
    });
    const errA = await serviceDisabled
      .createChannelAccount({
        provider: "telegram",
        accountId: "alerts",
        name: "Alerts",
        agentId: "main",
        token: "222:alerts",
      })
      .catch((caught) => caught);
    expect(errA.rollback).toBe("restored");
    const cfgA = readJson(configPath);
    expect(cfgA.channels.telegram.enabled).toBe(false);
    expect(cfgA.channels.telegram.accounts.alerts).toBeUndefined();
    expect(cfgA.channels.telegram.accounts.default).toBeDefined();
    expect(cfgA.plugins.entries.telegram.enabled).toBe(false);
    expect(cfgA.plugins.allow).toEqual(["memory-core"]);

    // Case B: Pre-existing disabled provider shell { enabled: false } — failed default add must strip top-level default fields and stay disabled.
    fs.writeFileSync(
      configPath,
      JSON.stringify(
        {
          agents: { list: [{ id: "main", default: true }] },
          channels: { telegram: { enabled: false } },
          plugins: { allow: ["memory-core"], entries: { telegram: { enabled: false } } },
        },
        null,
        2,
      ),
    );
    let envStoreB = [];
    const serviceShell = createAgentsService({
      fs,
      OPENCLAW_DIR: openclawDir,
      readEnvFile: () => envStoreB.map((e) => ({ ...e })),
      writeEnvFile: (next) => {
        envStoreB = next.map(({ key, value }) => ({ key, value }));
      },
      reloadEnv: vi.fn(),
      restartGateway: vi.fn(async () => {}),
      clawCmd: vi.fn(async (cmd) => {
        if (String(cmd).startsWith("channels add")) {
          const live = readJson(configPath);
          live.channels.telegram.enabled = true;
          live.channels.telegram.botToken = "${TELEGRAM_BOT_TOKEN}";
          live.channels.telegram.name = "Telegram";
          fs.writeFileSync(configPath, JSON.stringify(live, null, 2));
          return { ok: false, stdout: "", stderr: "telegram add failed" };
        }
        return { ok: true, stdout: "", stderr: "" };
      }),
    });
    const errB = await serviceShell
      .createChannelAccount({
        provider: "telegram",
        accountId: "default",
        name: "Telegram",
        agentId: "main",
        token: "111:new",
      })
      .catch((caught) => caught);
    expect(errB.rollback).toBe("restored");
    const cfgB = readJson(configPath);
    expect(cfgB.channels.telegram).toEqual({ enabled: false });
    expect(cfgB.plugins.entries.telegram.enabled).toBe(false);
    expect(cfgB.plugins.allow).toEqual(["memory-core"]);
  });

  it("withEnvLock bounds mutationLock wait with 409 operation_in_progress and immediately releases gatewayLifecycleLock", async () => {
    const mutationLock = createAsyncMutex();
    const gatewayLifecycleLock = createGatewayLifecycleLock({ leaseMs: 30_000 });
    const writeEnvFile = vi.fn();
    const app = express();
    app.use(express.json());
    registerEnvRoutes({
      app,
      readEnvFile: () => [{ key: "OPENAI_API_KEY", value: "sk-old" }],
      writeEnvFile,
      reloadEnv: vi.fn(() => true),
      kKnownVars: [{ key: "OPENAI_API_KEY", label: "OpenAI", group: "ai", hint: "" }],
      kKnownKeys: new Set(["OPENAI_API_KEY"]),
      syncChannelConfig: vi.fn(async () => {}),
      isOnboarded: () => true,
      restartRequiredState: { markRequired: vi.fn(), hasReason: () => false },
      gatewayLifecycleLock,
      mutationLock,
      lifecycleLockWaitMs: 60,
    });

    const releaseMutation = await mutationLock.acquire();
    try {
      const res = await request(app)
        .patch("/api/env")
        .send({ key: "OPENAI_API_KEY", value: "sk-blocked" });
      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({
        ok: false,
        code: "operation_in_progress",
        activeOperation: null,
      });
      expect(writeEnvFile).not.toHaveBeenCalled();
      expect(gatewayLifecycleLock.getActiveOperation()).toBeNull();
    } finally {
      releaseMutation();
    }
  });

  it("updateChannelAccount reverts rotated .env token when openclaw.json write fails", () => {
    fs.writeFileSync(
      configPath,
      JSON.stringify(
        {
          agents: { list: [{ id: "main", default: true }] },
          channels: {
            telegram: {
              enabled: true,
              accounts: { default: { name: "Bot", botToken: "${TELEGRAM_BOT_TOKEN}" } },
            },
          },
        },
        null,
        2,
      ),
    );
    let envStore = [
      { key: "OPENAI_API_KEY", value: "sk-keep" },
      { key: "TELEGRAM_BOT_TOKEN", value: "111:old" },
    ];
    const writeEnvFile = vi.fn((next) => {
      envStore = next.map(({ key, value }) => ({ key, value }));
      // Corrupt openclaw.json right after the token rotation write so updateOpenclawConfig throws.
      if (writeEnvFile.mock.calls.length === 1) {
        fs.writeFileSync(configPath, "{ corrupt");
      }
    });
    const service = createAgentsService({
      fs,
      OPENCLAW_DIR: openclawDir,
      readEnvFile: () => envStore.map((e) => ({ ...e })),
      writeEnvFile,
      reloadEnv: vi.fn(),
      restartGateway: vi.fn(async () => {}),
      clawCmd: vi.fn(async () => ({ ok: true, stdout: "", stderr: "" })),
    });

    expect(() =>
      service.updateChannelAccount({
        provider: "telegram",
        accountId: "default",
        name: "Renamed",
        agentId: "main",
        token: "111:rotated",
      }),
    ).toThrow(/Refusing to overwrite/);
    expect(toEnvMap(envStore)).toEqual({
      OPENAI_API_KEY: "sk-keep",
      TELEGRAM_BOT_TOKEN: "111:old",
    });
  });

  it("deleteChannelAccount preflights .env readability before irreversible removal and completes config cleanup on secondary .env error", async () => {
    const baseCfg = {
      agents: { list: [{ id: "main", default: true }] },
      channels: {
        telegram: {
          enabled: true,
          accounts: { default: { name: "Bot", botToken: "${TELEGRAM_BOT_TOKEN}" } },
        },
      },
      plugins: { entries: { telegram: { enabled: true } } },
      bindings: [{ agentId: "main", match: { channel: "telegram", accountId: "default" } }],
    };

    // 1. Unreadable .env BEFORE delete fails closed before calling channels remove CLI.
    fs.writeFileSync(configPath, JSON.stringify(baseCfg, null, 2));
    const clawCmdFailFast = vi.fn(async () => ({ ok: true, stdout: "", stderr: "" }));
    const serviceFailFast = createAgentsService({
      fs,
      OPENCLAW_DIR: openclawDir,
      readEnvFile: () => [],
      readEnvFileStrict: () => {
        throw Object.assign(new Error("EACCES: cannot read .env"), { code: "EACCES" });
      },
      writeEnvFile: vi.fn(),
      reloadEnv: vi.fn(),
      restartGateway: vi.fn(async () => {}),
      clawCmd: clawCmdFailFast,
    });
    await expect(
      serviceFailFast.deleteChannelAccount({ provider: "telegram", accountId: "default" }),
    ).rejects.toThrow(/EACCES/);
    expect(clawCmdFailFast).not.toHaveBeenCalled();
    expect(readJson(configPath).channels.telegram.accounts.default).toBeDefined();

    // 2. If .env becomes unreadable AFTER irreversible channels remove, config/plugin/pairing cleanup still runs and delete returns ok: true with additive envCleanupFailed/envCleanupError flags so the UI refreshes the account list and renders an error toast without dropping restart or pairing flags.
    fs.writeFileSync(configPath, JSON.stringify(baseCfg, null, 2));
    let strictCalls = 0;
    const serviceMidFail = createAgentsService({
      fs,
      OPENCLAW_DIR: openclawDir,
      readEnvFile: () => [],
      readEnvFileStrict: () => {
        strictCalls += 1;
        if (strictCalls === 1) return [{ key: "TELEGRAM_BOT_TOKEN", value: "111:old" }];
        throw Object.assign(new Error("EIO: disk error"), { code: "EIO" });
      },
      writeEnvFile: vi.fn(),
      reloadEnv: vi.fn(),
      restartGateway: vi.fn(async () => {}),
      clawCmd: vi.fn(async () => ({ ok: true, stdout: "", stderr: "" })),
    });
    const midFailResult = await serviceMidFail.deleteChannelAccount({
      provider: "telegram",
      accountId: "default",
    });
    expect(midFailResult).toMatchObject({
      ok: true,
      envCleanupFailed: true,
      envCleanupError: expect.stringContaining("EIO"),
    });
    const afterDelete = readJson(configPath);
    expect(afterDelete.channels.telegram).toBeUndefined();
    expect(afterDelete.bindings).toEqual([]);
    expect(afterDelete.plugins.entries.telegram.enabled).toBe(false);
  });

  it("secret-drop applier aborts before writing OpenClaw secret store when setEnvKey hits mutation_lock_timeout", async () => {
    const { createSecretDropApplier } = require("../../lib/server/secret-drop/apply");
    const mutationLock = createAsyncMutex();
    const envRoutes = registerEnvRoutes({
      app: express(),
      readEnvFile: () => [],
      writeEnvFile: vi.fn(),
      reloadEnv: vi.fn(() => true),
      kKnownVars: [],
      kKnownKeys: new Set(),
      syncChannelConfig: vi.fn(async () => {}),
      isOnboarded: () => true,
      restartRequiredState: { markRequired: vi.fn(), hasReason: () => false },
      mutationLock,
      lifecycleLockWaitMs: 30,
    });

    const openclawCalls = [];
    const applier = createSecretDropApplier({
      setEnvKey: (req, key, value) => envRoutes.setEnvKey(req, key, value),
      readEnvFile: () => [],
      readOpenclawConfig: () => ({}),
      resolveEnvKeyReach: () => "gateway_env",
      gatewayEnv: () => ({}),
      execFileCmd: vi.fn(async (_cmd, args) => {
        openclawCalls.push(args);
        if (args.includes("list")) return "[]";
        return JSON.stringify({ ok: true });
      }),
    });

    const release = await mutationLock.acquire();
    try {
      const result = await applier.apply({
        req: { query: {} },
        name: "TEST_SECRET_KEY",
        rawValue: "secret-val",
      });
      expect(result).toMatchObject({
        status: "failed",
        code: "mutation_lock_timeout",
        stores: { env: false, store: false },
      });
      // Dry-run ran before lock; actual store set (without --dry-run) must NOT run.
      const realStoreWrites = openclawCalls.filter(
        (args) => args.includes("set") && !args.includes("--dry-run"),
      );
      expect(realStoreWrites).toEqual([]);
    } finally {
      release();
    }

    // box_locked (from box-lock.js) and ELOCKTIMEOUT (from .env.lock) must also abort before writing the secret store.
    for (const code of ["box_locked", "ELOCKTIMEOUT"]) {
      const storeCalls = [];
      const lockApplier = createSecretDropApplier({
        setEnvKey: async () => {
          throw Object.assign(new Error(`busy (${code})`), { code });
        },
        readEnvFile: () => [],
        readOpenclawConfig: () => ({}),
        resolveEnvKeyReach: () => "gateway_env",
        gatewayEnv: () => ({}),
        execFileCmd: vi.fn(async (_cmd, args) => {
          storeCalls.push(args);
          if (args.includes("list")) return "[]";
          return JSON.stringify({ ok: true });
        }),
      });
      const lockResult = await lockApplier.apply({
        req: { query: {} },
        name: "TEST_SECRET_KEY",
        rawValue: "secret-val",
      });
      expect(lockResult).toMatchObject({
        status: "failed",
        code,
        stores: { env: false, store: false },
      });
      const writes = storeCalls.filter(
        (args) => args.includes("set") && !args.includes("--dry-run"),
      );
      expect(writes).toEqual([]);
    }
  });

  it("PUT /api/env fails closed on unreadable .env and preserves concurrently added managed channel tokens", async () => {
    const failApp = express();
    failApp.use(express.json());
    const failWriteEnv = vi.fn();
    registerEnvRoutes({
      app: failApp,
      readEnvFile: () => [],
      readEnvFileStrict: () => {
        throw Object.assign(new Error("EACCES: cannot read .env"), { code: "EACCES" });
      },
      writeEnvFile: failWriteEnv,
      reloadEnv: vi.fn(() => true),
      kKnownVars: [],
      kKnownKeys: new Set(),
      syncChannelConfig: vi.fn(async () => {}),
      isOnboarded: () => true,
      restartRequiredState: { markRequired: vi.fn(), hasReason: () => false },
    });
    const failRes = await request(failApp)
      .put("/api/env")
      .send({ vars: [{ key: "OPENAI_API_KEY", value: "sk-new" }] });
    expect(failRes.status).toBe(500);
    expect(failRes.body.ok).toBe(false);
    expect(failWriteEnv).not.toHaveBeenCalled();

    let liveEnv = [{ key: "OPENAI_API_KEY", value: "sk-old" }];
    let firstStrictRead = true;
    const okApp = express();
    okApp.use(express.json());
    registerEnvRoutes({
      app: okApp,
      readEnvFile: () => liveEnv.map((e) => ({ ...e })),
      readEnvFileStrict: () => {
        const snapshot = liveEnv.map((e) => ({ ...e }));
        if (firstStrictRead) {
          firstStrictRead = false;
          // Simulate a concurrent channel creation adding TELEGRAM_BOT_TOKEN between pre-check and write.
          liveEnv = [...liveEnv, { key: "TELEGRAM_BOT_TOKEN", value: "999:concurrent" }];
        }
        return snapshot;
      },
      writeEnvFile: (next) => {
        liveEnv = next.map(({ key, value }) => ({ key, value }));
      },
      reloadEnv: vi.fn(() => true),
      kKnownVars: [],
      kKnownKeys: new Set(),
      syncChannelConfig: vi.fn(async () => {}),
      isOnboarded: () => true,
      restartRequiredState: { markRequired: vi.fn(), hasReason: () => false },
    });
    const okRes = await request(okApp)
      .put("/api/env")
      .send({ vars: [{ key: "OPENAI_API_KEY", value: "sk-updated" }] });
    expect(okRes.status).toBe(200);
    expect(Object.fromEntries(liveEnv.map((e) => [e.key, e.value]))).toEqual({
      OPENAI_API_KEY: "sk-updated",
      TELEGRAM_BOT_TOKEN: "999:concurrent",
    });
  });

  it("rollbackChannelCreate preserves concurrent non-account provider settings while still reverting plugin allowlist and stripping orphaned default credentials", async () => {
    fs.writeFileSync(
      configPath,
      JSON.stringify(
        {
          agents: { list: [{ id: "main", default: true }] },
          plugins: { allow: ["memory-core"] },
        },
        null,
        2,
      ),
    );
    let envStore = [];
    const service = createAgentsService({
      fs,
      OPENCLAW_DIR: openclawDir,
      readEnvFile: () => envStore.map((e) => ({ ...e })),
      writeEnvFile: (next) => {
        envStore = next.map(({ key, value }) => ({ key, value }));
      },
      reloadEnv: vi.fn(),
      restartGateway: vi.fn(async () => {}),
      clawCmd: vi.fn(async (cmd) => {
        if (String(cmd).startsWith("channels add")) {
          const live = readJson(configPath);
          // Concurrent non-account setting (groups) + failed default botToken:
          live.channels = {
            telegram: {
              enabled: true,
              botToken: "${TELEGRAM_BOT_TOKEN}",
              groups: { "-100999": { enabled: false } },
            },
          };
          fs.writeFileSync(configPath, JSON.stringify(live, null, 2));
          return { ok: false, stdout: "", stderr: "add failed" };
        }
        return { ok: true, stdout: "", stderr: "" };
      }),
    });

    await expect(
      service.createChannelAccount({
        provider: "telegram",
        accountId: "default",
        name: "Telegram",
        agentId: "main",
        token: "111:abc",
      }),
    ).rejects.toThrow("add failed");

    const cfg = readJson(configPath);
    expect(cfg.channels.telegram).toEqual({ groups: { "-100999": { enabled: false } } });
    expect(cfg.plugins).toEqual({ allow: ["memory-core"] });
  });

  it("updateEnvFile fails closed when .env is unreadable and never truncates the file", async () => {
    const envDir = path.join(tmpDir, "env-fail-closed");
    fs.mkdirSync(envDir, { recursive: true });
    const envPath = path.join(envDir, ".env");
    fs.writeFileSync(envPath, "KEEP_KEY=keep_val\n", { mode: 0o600 });

    const prevRoot = process.env.ALPHACLAW_ROOT_DIR;
    const clearEnvCache = () => {
      delete require.cache[require.resolve("../../lib/server/constants")];
      delete require.cache[require.resolve("../../lib/server/env")];
    };
    process.env.ALPHACLAW_ROOT_DIR = envDir;
    clearEnvCache();
    const envMod = require("../../lib/server/env");
    const realReadFileSync = fs.readFileSync.bind(fs);
    const readSpy = vi.spyOn(fs, "readFileSync").mockImplementation((target, ...rest) => {
      if (path.resolve(String(target)) === path.resolve(envPath)) {
        throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
      }
      return realReadFileSync(target, ...rest);
    });

    try {
      expect(() =>
        envMod.updateEnvFile((vars) => [...vars, { key: "NEW_KEY", value: "new" }]),
      ).toThrow(/EACCES/);
      readSpy.mockRestore();
      expect(fs.readFileSync(envPath, "utf8")).toBe("KEEP_KEY=keep_val\n");
    } finally {
      readSpy.mockRestore();
      if (prevRoot === undefined) delete process.env.ALPHACLAW_ROOT_DIR;
      else process.env.ALPHACLAW_ROOT_DIR = prevRoot;
      clearEnvCache();
    }
  });
});
