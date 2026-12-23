const fs = require("fs");
const os = require("os");
const path = require("path");

const {
  migrateLegacyCodexState,
} = require("../../lib/server/openclaw-codex-migration");
const { isSupportedNodeVersion } = require("../../lib/node-runtime");

// The migration drives OpenClaw's real SQLite layer, which hard-refuses Node
// runtimes whose embedded SQLite carries the WAL-reset corruption bug (e.g.
// Node 24.13's SQLite 3.50.4). On those runtimes the failure is categorical,
// not a regression — skip loudly instead of failing red. CI and production
// images run supported Node versions and execute this test.
const kRuntimeSupported = isSupportedNodeVersion();
if (!kRuntimeSupported) {
  console.warn(
    `[openclaw-codex-migration.test] skipped: Node ${process.versions.node} is below AlphaClaw's supported matrix (OpenClaw refuses its embedded SQLite). Run under Node ${kAlphaclawNodeEngines}.`,
  );
}

describe.runIf(kRuntimeSupported)("server/openclaw-codex-migration", () => {
  it("preserves an existing gateway config across repeated boots without activating implicit Codex defaults", async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "alphaclaw-codex-implicit-"));
    const configPath = path.join(stateDir, "openclaw.json");
    // Real immutable-image failure: startup created an empty agents shell
    // after the first migration. On the next boot upstream Doctor interpreted
    // its implicit model as Codex and enabled an uninstalled external plugin.
    const bytes = `${JSON.stringify({
      gateway: { mode: "local" },
      agents: { entries: {} },
      plugins: {
        allow: ["usage-tracker"],
        entries: { "usage-tracker": { enabled: true } },
      },
      messages: { ackReaction: "🧪" },
    }, null, 2)}\n`;
    fs.writeFileSync(configPath, bytes);
    const env = { ...process.env, OPENCLAW_STATE_DIR: stateDir, OPENCLAW_CONFIG_PATH: configPath };
    for (let boot = 0; boot < 2; boot += 1) {
      const result = await migrateLegacyCodexState({ configPath, env });
      expect(result.changed).toBe(false);
      expect(fs.readFileSync(configPath, "utf8")).toBe(bytes);
    }
  });

  it("migrates legacy Codex routes and OAuth credentials into canonical SQLite state", async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "alphaclaw-codex-migration-"));
    const configPath = path.join(stateDir, "openclaw.json");
    const agentDir = path.join(stateDir, "agents", "main", "agent");
    fs.mkdirSync(agentDir, { recursive: true });
    fs.writeFileSync(
      configPath,
      JSON.stringify({
        agents: {
          defaults: {
            model: { primary: "openai-codex/gpt-5.5" },
            models: { "openai-codex/gpt-5.5": {} },
          },
        },
        auth: {
          profiles: {
            "openai-codex:codex-cli": {
              provider: "openai-codex",
              mode: "oauth",
            },
          },
        },
      }),
      "utf8",
    );
    fs.writeFileSync(
      path.join(agentDir, "auth-profiles.json"),
      JSON.stringify({
        version: 1,
        profiles: {
          "openai-codex:codex-cli": {
            type: "oauth",
            provider: "openai-codex",
            access: "test-access",
            refresh: "test-refresh",
            expires: Date.now() + 3_600_000,
          },
        },
      }),
      "utf8",
    );

    const env = {
      ...process.env,
      OPENCLAW_STATE_DIR: stateDir,
      OPENCLAW_CONFIG_PATH: configPath,
    };
    const result = await migrateLegacyCodexState({ configPath, env });

    expect(result.changed).toBe(true);
    expect(result.warnings).toEqual([]);
    const cfg = JSON.parse(fs.readFileSync(configPath, "utf8"));
    expect(cfg.agents.defaults.model.primary).toBe("openai/gpt-5.5");
    expect(cfg.agents.defaults.models).toEqual({
      "openai/gpt-5.5": { agentRuntime: { id: "codex" } },
    });
    // Canonical target of the legacy `openai-codex:<suffix>` id on the pinned
    // build. 2026.9.3 mapped it to `openai:codex-cli`; 2026.9.4+ (the
    // `auth-profile-repair` chunk) maps it to `openai:chatgpt-codex-cli` and
    // treats `openai:codex-cli` itself as a deprecated id that becomes
    // `openai:default` (`legacyAuthProfileTarget`, verified 2026-09-20).
    expect(cfg.auth.profiles["openai:chatgpt-codex-cli"]).toEqual({
      provider: "openai",
      mode: "oauth",
    });
    expect(cfg.auth.profiles["openai:codex-cli"]).toBeUndefined();
    expect(cfg.auth.profiles["openai-codex:codex-cli"]).toBeUndefined();
    expect(fs.existsSync(path.join(agentDir, "openclaw-agent.sqlite"))).toBe(true);
    expect(fs.existsSync(path.join(agentDir, "auth-profiles.json"))).toBe(false);

    cfg.agents.defaults.models["openai/gpt-5.5"] = {};
    fs.writeFileSync(configPath, JSON.stringify(cfg), "utf8");

    const restored = await migrateLegacyCodexState({ configPath, env });
    expect(restored.changed).toBe(true);
    const restoredCfg = JSON.parse(fs.readFileSync(configPath, "utf8"));
    expect(restoredCfg.agents.defaults.models["openai/gpt-5.5"]).toEqual({
      agentRuntime: { id: "codex" },
    });

    const second = await migrateLegacyCodexState({ configPath, env });
    expect(second.changed).toBe(false);
  });

  it("restores canonical Codex runtime models when main's OAuth profile lives in shared state/openclaw.sqlite", async () => {
    const { DatabaseSync } = require("node:sqlite");
    const {
      resolveCodexMigrationBuild,
      loadOpenclawMigrationApi,
    } = require("../../lib/server/openclaw-codex-migration-runtime");
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "alphaclaw-codex-shared-db-"));
    const configPath = path.join(stateDir, "openclaw.json");
    const env = {
      ...process.env,
      OPENCLAW_STATE_DIR: stateDir,
      OPENCLAW_CONFIG_PATH: configPath,
    };
    const build = resolveCodexMigrationBuild();
    const sqliteApi = await loadOpenclawMigrationApi({
      build,
      prefix: "sqlite",
      functionNames: ["runAuthProfileWriteTransaction"],
    });
    sqliteApi.runAuthProfileWriteTransaction(undefined, () => {}, { env });

    const stateDbPath = path.join(stateDir, "state", "openclaw.sqlite");
    const db = new DatabaseSync(stateDbPath);
    db.prepare("INSERT INTO config_machine_state (state_key, value_json, updated_at_ms) VALUES (?, ?, ?)").run(
      "authProfiles.store",
      JSON.stringify({
        version: 1,
        profiles: {
          "openai:chatgpt-codex-cli": {
            type: "oauth",
            provider: "openai",
            access: "shared-access",
            refresh: "shared-refresh",
            expires: Date.now() + 3_600_000,
          },
        },
      }),
      Date.now(),
    );
    db.prepare("INSERT INTO config_machine_state (state_key, value_json, updated_at_ms) VALUES (?, ?, ?)").run(
      "authProfiles.state",
      JSON.stringify({ version: 1 }),
      Date.now(),
    );
    db.close();

    fs.writeFileSync(
      configPath,
      JSON.stringify({
        agents: {
          defaults: {
            model: { primary: "openai/gpt-5.5" },
            models: { "openai/gpt-5.5": {} },
          },
        },
        auth: {
          profiles: {
            "openai:chatgpt-codex-cli": {
              provider: "openai",
              mode: "oauth",
            },
          },
        },
      }),
      "utf8",
    );

    const result = await migrateLegacyCodexState({ configPath, env });
    expect(result.changed).toBe(true);
    const cfg = JSON.parse(fs.readFileSync(configPath, "utf8"));
    expect(cfg.agents.defaults.models["openai/gpt-5.5"]).toEqual({
      agentRuntime: { id: "codex" },
    });

    const again = await migrateLegacyCodexState({ configPath, env });
    expect(again.changed).toBe(false);
  });

  it("reads the saved sessions only when asked to, or after it converted something", async () => {
    const { DatabaseSync } = require("node:sqlite");
    const { resolveCodexMigrationBuild, loadOpenclawMigrationApi } = require("../../lib/server/openclaw-codex-migration-runtime");
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "alphaclaw-codex-sessions-"));
    const configPath = path.join(stateDir, "openclaw.json");
    const env = { ...process.env, OPENCLAW_STATE_DIR: stateDir, OPENCLAW_CONFIG_PATH: configPath };
    const writeModel = (model) => fs.writeFileSync(configPath, JSON.stringify({ agents: { defaults: { model: { primary: model } }, entries: { main: {} } } }));
    const sqliteApi = await loadOpenclawMigrationApi({ build: resolveCodexMigrationBuild(), prefix: "sqlite", functionNames: ["runAuthProfileWriteTransaction"] });
    const agentDir = path.join(stateDir, "agents", "main", "agent");
    sqliteApi.runAuthProfileWriteTransaction(agentDir, () => {}, { env });
    const db = new DatabaseSync(path.join(agentDir, "openclaw-agent.sqlite"));
    const key = "agent:main:telegram:direct:42";
    const entry = { delivery: { kind: "none" }, sessionId: "0b8e4c1e-3f5b-4f0e-9a53-6f0a7a1b2c3d", updatedAt: 1, sessionStartedAt: 1, providerOverride: "openai-codex", modelOverride: "gpt-5.5", modelOverrideSource: "user" };
    const reset = () => db.prepare("INSERT INTO session_nodes (session_key, current_session_id, entry_json, session_started_at, entry_valid, updated_at, created_at, created_via, last_activity_at) VALUES (?, ?, ?, 1, 1, 1, 1, 'channel', 1) ON CONFLICT(session_key) DO UPDATE SET entry_json = excluded.entry_json, updated_at = excluded.updated_at, current_session_id = excluded.current_session_id")
      .run(key, entry.sessionId, JSON.stringify(entry));
    db.prepare("PRAGMA foreign_keys = OFF").run();
    db.prepare("INSERT INTO session_windows (session_id, session_key, reason, created_at, updated_at, started_at, status) VALUES (?, ?, 'initial', 1, 1, 1, 'done')").run(entry.sessionId, key);
    const provider = () => JSON.parse(db.prepare("SELECT entry_json AS value FROM session_nodes WHERE session_key = ?").get(key).value).providerOverride;
    try {
      reset();
      const done = vi.fn(() => expect(provider()).toBe("openai-codex"));
      writeModel("openai/gpt-5.5");
      await migrateLegacyCodexState({ configPath, env, sessionsOnlyIfRepaired: true, onConfigDone: done });
      expect(done).toHaveBeenCalledOnce();
      expect(provider()).toBe("openai-codex");

      await migrateLegacyCodexState({ configPath, env });
      expect(provider()).not.toBe("openai-codex");

      reset();
      writeModel("openai-codex/gpt-5.5");
      await migrateLegacyCodexState({ configPath, env, sessionsOnlyIfRepaired: true });
      expect(provider()).not.toBe("openai-codex");
    } finally {
      db.close();
    }
  });

  it.each([
    ["the agent's usual folder", "agents/main/agent", "auth-profiles.json", {}, {}],
    ["OPENCLAW_OAUTH_DIR", "elsewhere", "oauth.json", {}, { OPENCLAW_OAUTH_DIR: "elsewhere" }],
    ["OPENCLAW_OAUTH_DIR in openclaw.json", "elsewhere", "oauth.json", {}, {}, { OPENCLAW_OAUTH_DIR: "elsewhere" }],
    ["OPENCLAW_OAUTH_DIR in openclaw.json, blank in the environment", "elsewhere", "oauth.json", {}, { OPENCLAW_OAUTH_DIR: "" }, { OPENCLAW_OAUTH_DIR: "elsewhere" }],
    ["a folder of the agent's own", "elsewhere", "auth-profiles.json", { agentDir: "elsewhere" }, {}],
  ])("does not report the sign-ins as done while OpenClaw could not import an old file from %s", async (_label, dir, name, agent, extraEnv, configEnv = {}) => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "alphaclaw-codex-unfinished-"));
    const configPath = path.join(stateDir, "openclaw.json");
    const at = (relative) => path.join(stateDir, relative);
    const inState = (vars) => Object.fromEntries(Object.entries(vars).map(([key, value]) => [key, value && at(value)]));
    const agentDir = at(agent.agentDir || "agents/main/agent");
    const env = { ...process.env, OPENCLAW_STATE_DIR: stateDir, OPENCLAW_CONFIG_PATH: configPath, ...inState(extraEnv) };
    fs.mkdirSync(agentDir, { recursive: true });
    fs.mkdirSync(at(dir), { recursive: true });
    fs.writeFileSync(configPath, JSON.stringify({ env: { vars: inState(configEnv) }, agents: { entries: { main: agent.agentDir ? { agentDir } : {} } } }));
    const authFile = path.join(at(dir), name);
    const signIn = (key) => fs.writeFileSync(authFile, JSON.stringify(name === "oauth.json"
      ? { [key]: { access: "synthetic-access", refresh: "synthetic-refresh", expires: Date.now() + 3_600_000 } }
      : { version: 1, profiles: { [`${key}:default`]: { type: "api_key", provider: key, key: "synthetic-key" } } }));
    signIn("openai");
    await migrateLegacyCodexState({ configPath, env });
    signIn("anthropic");
    const { DatabaseSync } = require("node:sqlite");
    const db = new DatabaseSync(path.join(agentDir, "openclaw-agent.sqlite"));
    for (const event of ["INSERT", "UPDATE"]) db.exec(`CREATE TRIGGER refuse_${event} BEFORE ${event} ON auth_profile_store BEGIN SELECT RAISE(ABORT, 'refused'); END`);
    const done = vi.fn();
    const broken = await migrateLegacyCodexState({ configPath, env, onConfigDone: done });
    expect(broken.warnings).not.toEqual([]);
    expect(done).not.toHaveBeenCalled();
    expect(fs.existsSync(authFile)).toBe(true);

    db.exec("DROP TRIGGER refuse_INSERT; DROP TRIGGER refuse_UPDATE");
    db.close();
    await migrateLegacyCodexState({ configPath, env, onConfigDone: done });
    expect(done).toHaveBeenCalledOnce();
  });
});
