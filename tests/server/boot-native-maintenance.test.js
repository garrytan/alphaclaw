const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const { runBootNativeMaintenance } = require("../../lib/server/boot-native-maintenance");
const { createCommands } = require("../../lib/server/commands");
const { processGroupHasWriters } = require("../../lib/server/process-group");
const { runOnboardedBootSequence } = require("../../lib/server/startup");
const { createGatewayLifecycleLock } = require("../../lib/server/gateway-lifecycle-lock");
const { setBootPhase, getBootPhase } = require("../../lib/server/boot-phase");
const { normalizeBootConfig } = require("../../lib/server/boot-config-normalization");
const { kUsageTrackerPluginPath } = require("../../lib/server/usage-tracker-config");

describe("boot native maintenance runs once per OpenClaw build", () => {
  let root;
  let stateDir;
  let managedDir;
  let packageDir;
  let env;
  let deps;
  let profiles;
  const writeBuild = (buildId) => fs.writeFileSync(path.join(packageDir, "dist", "build-info.json"), JSON.stringify({ version: "2026.10.7", buildId }));
  const stampFile = () => path.join(managedDir, "codex-maintenance.json");
  const boot = () => runBootNativeMaintenance(deps);
  const ranHelpers = () => deps.execFileCmd.mock.calls.length;
  const logged = () => deps.logger.log.mock.calls.map(([text]) => text);
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "alphaclaw-boot-native-stamp-"));
    stateDir = path.join(root, ".openclaw");
    managedDir = path.join(stateDir, ".alphaclaw");
    packageDir = path.join(root, "node_modules", "openclaw");
    fs.mkdirSync(path.join(stateDir, "agents", "main", "agent"), { recursive: true });
    fs.mkdirSync(path.join(packageDir, "dist"), { recursive: true });
    writeBuild("2026.10.7-release-aaaa");
    env = { ...process.env, OPENCLAW_STATE_DIR: stateDir, OPENCLAW_CONFIG_PATH: path.join(stateDir, "openclaw.json") };
    fs.writeFileSync(env.OPENCLAW_CONFIG_PATH, JSON.stringify({ agents: { defaults: { model: { primary: "openai/gpt-6-astra" } } } }));
    profiles = { "openai:default": { provider: "openai", type: "oauth", access: "synthetic-access-one", refresh: "synthetic-refresh-one" } };
    deps = {
      execFileCmd: vi.fn(async () => ""),
      gatewayEnv: () => env,
      hold: { isValid: () => true },
      logger: { log: vi.fn(), warn: vi.fn() },
      managedDir,
      resolvePackageDir: () => packageDir,
      loadAuthStore: vi.fn(() => ({ profiles })),
    };
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it("runs on the first boot, records it, and skips a same-build boot with an unchanged state", async () => {
    await expect(boot()).resolves.toEqual({ status: "ok" });
    expect(ranHelpers()).toBe(2);
    expect(logged()).toContain("[alphaclaw] Codex migration and plugin reconciliation running: no record of a completed run");
    const stamp = JSON.parse(fs.readFileSync(stampFile(), "utf8"));
    expect(stamp).toMatchObject({ schema: "alphaclaw.codex-maintenance.v1", inputs: { openclawBuild: "2026.10.7-release-aaaa" } });
    expect(fs.readFileSync(stampFile(), "utf8")).not.toMatch(/synthetic-/);

    await expect(boot()).resolves.toEqual({ status: "skipped", reason: "current" });
    expect(ranHelpers()).toBe(2);
    expect(logged().at(-1)).toMatch(/^\[alphaclaw\] Codex migration and plugin reconciliation skipped: already done for OpenClaw 2026\.10\.7-release-aaaa with this config \(/);
  });

  it("a token refresh alone does not run it again", async () => {
    await boot();
    profiles["openai:default"] = { ...profiles["openai:default"], access: "synthetic-access-two", refresh: "synthetic-refresh-two" };
    await expect(boot()).resolves.toEqual({ status: "skipped", reason: "current" });
  });

  it.each([
    ["OpenClaw build changed", () => writeBuild("2026.10.8-release-bbbb")],
    ["openclaw.json changed", () => fs.writeFileSync(env.OPENCLAW_CONFIG_PATH, JSON.stringify({ auth: { profiles: { "openai:codex-cli": { provider: "openai", mode: "oauth" } } } }))],
    ["auth profiles changed", () => { profiles["openai:codex-cli"] = { provider: "openai", type: "oauth" }; }],
    ["legacy auth store changed", () => fs.writeFileSync(path.join(stateDir, "agents", "main", "agent", "auth-profiles.json"), "{}")],
    ["Codex plugin install changed", () => {
      const pkg = path.join(stateDir, "npm", "projects", "openclaw-codex-1234", "node_modules", "@openclaw", "codex");
      fs.mkdirSync(pkg, { recursive: true });
      fs.writeFileSync(path.join(pkg, "package.json"), JSON.stringify({ version: "2026.10.1" }));
    }],
  ])("runs again when the %s", async (reason, change) => {
    await boot();
    change();
    await expect(boot()).resolves.toEqual({ status: "ok" });
    expect(ranHelpers()).toBe(4);
    expect(logged()).toContain(`[alphaclaw] Codex migration and plugin reconciliation running: ${reason}`);
    await expect(boot()).resolves.toEqual({ status: "skipped", reason: "current" });
  });

  it("a config write outside the settings the helpers read does not run it again", async () => {
    const config = {
      agents: { defaults: { model: { primary: "openai/gpt-6-astra" } } },
      channels: { telegram: { enabled: true, groups: {} } },
      hooks: { mappings: [{ id: "a", model: "openai/gpt-6-astra" }] },
    };
    const write = (next) => fs.writeFileSync(env.OPENCLAW_CONFIG_PATH, JSON.stringify(next));
    write(config);
    await boot();
    write({ ...config, meta: { lastTouchedAt: "later" }, gateway: { port: 1 }, channels: { telegram: { enabled: false, groups: { "-1": {} } } } });
    await expect(boot()).resolves.toEqual({ status: "skipped", reason: "current" });
    expect(ranHelpers()).toBe(2);
  });

  it.each([
    ["agents", (config) => { config.agents.defaults.model.primary = "openai/gpt-6"; }],
    ["models", (config) => { config.models = { providers: { openai: {} } }; }],
    ["plugins", (config) => { config.plugins = { allow: ["codex"] }; }],
    ["the session store", (config) => { config.session = { store: "/data/other/{agentId}/sessions.json" }; }],
    ["a hook's model", (config) => { config.hooks.mappings[0].model = "codex-cli/gpt-6"; }],
    ["a channel's model", (config) => { config.channels = { modelByChannel: { telegram: { "-1": "codex-cli/gpt-6" } } }; }],
    ["the speech summary model", (config) => { config.tts = { summaryModel: "codex-cli/gpt-6" }; }],
  ])("a change to %s runs it again", async (_label, change) => {
    const config = { agents: { defaults: { model: { primary: "openai/gpt-6-astra" } } }, hooks: { mappings: [{ id: "a", model: "openai/gpt-6-astra" }] } };
    fs.writeFileSync(env.OPENCLAW_CONFIG_PATH, JSON.stringify(config));
    await boot();
    change(config);
    fs.writeFileSync(env.OPENCLAW_CONFIG_PATH, JSON.stringify(config));
    await expect(boot()).resolves.toEqual({ status: "ok" });
    expect(ranHelpers()).toBe(4);
  });

  it("records the config the migration left, so its own write does not run it again", async () => {
    deps.execFileCmd.mockImplementationOnce(async () => {
      fs.writeFileSync(env.OPENCLAW_CONFIG_PATH, JSON.stringify({ migrated: true }));
    });
    await boot();
    await expect(boot()).resolves.toEqual({ status: "skipped", reason: "current" });
  });

  it("never records a run in which a helper failed, so the next boot retries", async () => {
    deps.execFileCmd.mockRejectedValueOnce(Object.assign(new Error("exit"), { code: 1 }));
    await expect(boot()).resolves.toEqual({ status: "ok" });
    expect(fs.existsSync(stampFile())).toBe(false);
    await expect(boot()).resolves.toEqual({ status: "ok" });
    expect(ranHelpers()).toBe(4);
    expect(fs.existsSync(stampFile())).toBe(true);
  });

  const kConfigDone = "[alphaclaw] Codex config and sign-ins are migrated";
  const kIfRepaired = ["--sessions-if-repaired"];
  const readStamp = () => JSON.parse(fs.readFileSync(stampFile(), "utf8"));
  const runFile = () => path.join(managedDir, "codex-maintenance-run.json");
  const migrationArgs = () => deps.execFileCmd.mock.calls.filter(([, args]) => args[0].endsWith("migrate-openclaw-codex.js")).map(([, args]) => args.slice(1));
  const stopped = (stdout = "") => Object.assign(new Error("timed out"), { timedOut: true, killed: true, stdout });
  const doctorAt = (at, openclawVersion = "2026.10.7") => {
    fs.writeFileSync(path.join(packageDir, "package.json"), JSON.stringify({ version: "2026.10.7" }));
    fs.writeFileSync(path.join(managedDir, "openclaw-boot-migration.json"), JSON.stringify({ lastSuccess: { openclawVersion, at } }));
  };
  const changeModel = (primary) => fs.writeFileSync(env.OPENCLAW_CONFIG_PATH, JSON.stringify({ agents: { defaults: { model: { primary } } } }));

  it("starts the gateway when only the saved sessions ran out of time, and reads them on the next boot", async () => {
    deps.execFileCmd.mockRejectedValueOnce(stopped(kConfigDone));
    await expect(boot()).resolves.toEqual({ status: "ok" });
    expect(ranHelpers()).toBe(2);
    expect(deps.logger.warn).toHaveBeenCalledWith("[alphaclaw] Codex migration stopped at its 120 s limit");
    await expect(boot()).resolves.toEqual({ status: "ok" });
    expect(logged()).toContain("[alphaclaw] Codex migration and plugin reconciliation running: the last run did not finish");
    expect(migrationArgs()).toEqual([[], []]);
    await expect(boot()).resolves.toEqual({ status: "skipped", reason: "current" });
  });

  it("holds when it was stopped before the config and sign-ins were done", async () => {
    await boot();
    changeModel("openai/gpt-6");
    deps.execFileCmd.mockRejectedValueOnce(stopped());
    await expect(boot()).rejects.toMatchObject({ code: "boot_native_config_unfinished" });
    expect(ranHelpers()).toBe(3);
  });

  it.each([
    ["stopped while reading sessions", () => stopped(kConfigDone), false],
    ["stopped in the config part", () => stopped(), true],
    ["killed with the container", () => Object.assign(new Error("gone"), { name: "AbortError" }), true],
  ])("a run %s leaves the last completed record as it was until it is replaced", async (_label, failure, holds) => {
    await boot();
    const before = fs.readFileSync(stampFile(), "utf8");
    writeBuild("2026.10.8-release-bbbb");
    deps.execFileCmd.mockImplementationOnce(async () => {
      expect(fs.readFileSync(stampFile(), "utf8")).toBe(before);
      throw failure();
    });
    await boot().catch(() => {});
    if (holds) expect(fs.readFileSync(stampFile(), "utf8")).toBe(before);
    else expect(readStamp().inputs.openclawBuild).toBe("2026.10.8-release-bbbb");
    expect(fs.existsSync(runFile())).toBe(true);
  });

  it.each([
    ["is recorded before the saved sessions are read", () => {}, true],
    ["is not recorded early on a new OpenClaw build, whose plugin is unchecked", () => writeBuild("2026.10.8-release-bbbb"), false],
  ])("a finished config part %s", async (_label, change, recorded) => {
    await boot();
    const before = fs.readFileSync(stampFile(), "utf8");
    changeModel("openai/gpt-6");
    change();
    deps.execFileCmd.mockImplementationOnce(async (_file, _args, { onOutput }) => {
      onOutput(kConfigDone.slice(0, 20), "stdout");
      expect(fs.readFileSync(stampFile(), "utf8")).toBe(before);
      onOutput(`${kConfigDone.slice(20)}\n`, "stdout");
      expect(fs.readFileSync(stampFile(), "utf8") !== before).toBe(recorded);
      throw Object.assign(new Error("gone"), { name: "AbortError" });
    });
    await expect(boot()).rejects.toMatchObject({ code: "boot_native_cancelled" });
    expect(fs.existsSync(runFile())).toBe(true);
    await expect(boot()).resolves.toEqual({ status: "ok" });
    expect(migrationArgs().at(-1)).toEqual([]);
  });

  const configDoneEarly = (then) => async (_file, _args, { onOutput }) => {
    onOutput(`${kConfigDone}\n`, "stdout");
    return then();
  };

  it("a plugin reconciliation that was stopped is tried again, without reading the sessions again", async () => {
    await boot();
    changeModel("openai/gpt-6");
    deps.execFileCmd.mockImplementationOnce(configDoneEarly(() => kConfigDone)).mockRejectedValueOnce(stopped());
    await expect(boot()).rejects.toMatchObject({ code: "boot_native_plugin_unfinished" });
    await expect(boot()).resolves.toEqual({ status: "ok" });
    expect(migrationArgs()).toEqual([[], kIfRepaired, kIfRepaired]);
    await expect(boot()).resolves.toEqual({ status: "skipped", reason: "current" });
  });

  it("drops the record when a run cannot be noted, so a stopped one is still tried again", async () => {
    await boot();
    changeModel("openai/gpt-6");
    fs.mkdirSync(path.join(runFile(), "in-the-way"), { recursive: true });
    deps.execFileCmd.mockImplementationOnce(configDoneEarly(() => { throw stopped(kConfigDone); }));
    await expect(boot()).resolves.toEqual({ status: "ok" });
    expect(fs.existsSync(stampFile())).toBe(false);
    fs.rmSync(runFile(), { recursive: true });
    await boot();
    expect(migrationArgs().at(-1)).toEqual([]);
    await expect(boot()).resolves.toEqual({ status: "skipped", reason: "current" });
  });

  describe("when a run can be neither noted nor its last record dropped", () => {
    const denied = () => { throw Object.assign(new Error("denied"), { code: "EACCES" }); };
    const deny = (names) => {
      const real = { openSync: fs.openSync, writeFileSync: fs.writeFileSync, renameSync: fs.renameSync, rmSync: fs.rmSync, readFileSync: fs.readFileSync };
      for (const name of names) {
        vi.spyOn(fs, name).mockImplementation((file, ...rest) => (String(file).startsWith(managedDir) ? denied() : real[name](file, ...rest)));
      }
    };
    beforeEach(async () => {
      await boot();
      changeModel("openai/gpt-6");
    });
    afterEach(() => vi.restoreAllMocks());

    it("changes nothing and starts the gateway", async () => {
      deny(["openSync", "writeFileSync", "renameSync", "rmSync"]);
      await expect(boot()).resolves.toEqual({ status: "skipped", reason: "unrecordable" });
      vi.restoreAllMocks();
      expect(ranHelpers()).toBe(2);
      await expect(boot()).resolves.toEqual({ status: "ok" });
    });

    it.each([
      ["the run before it did not finish", () => fs.writeFileSync(runFile(), JSON.stringify({ startedAt: 1 })), []],
      ["it cannot tell whether the run before it finished", () => {}, ["readFileSync"]],
    ])("holds when %s", async (_label, setup, alsoDenied) => {
      setup();
      deny(["openSync", "writeFileSync", "renameSync", "rmSync", ...alsoDenied]);
      await expect(boot()).rejects.toMatchObject({ code: "boot_native_config_unfinished" });
      vi.restoreAllMocks();
      expect(ranHelpers()).toBe(2);
    });
  });

  it("records nothing early once another owner holds the lease", async () => {
    await boot();
    const before = fs.readFileSync(stampFile(), "utf8");
    changeModel("openai/gpt-6");
    deps.execFileCmd.mockImplementationOnce(async (...args) => {
      deps.hold.isValid = () => false;
      return configDoneEarly(() => kConfigDone)(...args);
    });
    await expect(boot()).rejects.toMatchObject({ code: "boot_lease_expired" });
    expect(fs.readFileSync(stampFile(), "utf8")).toBe(before);
  });

  it("holds when the plugin reconciliation was stopped, and does not record it as done", async () => {
    deps.execFileCmd.mockResolvedValueOnce(kConfigDone).mockRejectedValueOnce(stopped());
    await expect(boot()).rejects.toMatchObject({ code: "boot_native_plugin_unfinished" });
    expect(fs.existsSync(stampFile())).toBe(false);
  });

  describe("reading the saved sessions", () => {
    beforeEach(boot);

    it("is left out after a config change, once a completed run covered them", async () => {
      changeModel("openai/gpt-6");
      await boot();
      expect(migrationArgs()).toEqual([[], kIfRepaired]);
    });

    const kElsewhere = { agents: { defaults: { model: { primary: "openai/gpt-6-astra" } } }, session: { store: "/data/other/{agentId}/sessions.json" } };

    it.each([
      ["the config points at another session store", kElsewhere],
      ["an agent moved to another folder", { agents: { ...kElsewhere.agents, entries: { main: { agentDir: "/data/other/main" } } } }],
      ["an agent in the older roster list moved", { agents: { ...kElsewhere.agents, list: [{ id: "main", agentDir: "/data/other/main" }] } }],
    ])("is done when %s", async (_label, config) => {
      fs.writeFileSync(env.OPENCLAW_CONFIG_PATH, JSON.stringify(config));
      await boot();
      expect(migrationArgs()).toEqual([[], []]);
    });

    it.each([
      ["left out after a model change", {}, () => changeModel("openai/gpt-6"), kIfRepaired],
      ["left out after an agent was added in the Setup UI", {}, () => fs.writeFileSync(env.OPENCLAW_CONFIG_PATH, JSON.stringify({ agents: { ...kElsewhere.agents, entries: { ops: { agentDir: path.join(stateDir, "agents", "ops", "agent") } } } })), kIfRepaired],
      ["done when the session store moved", {}, () => fs.writeFileSync(env.OPENCLAW_CONFIG_PATH, JSON.stringify(kElsewhere)), []],
      ["done for a new revision", { scripts: "earlier" }, () => {}, []],
    ])("with a record from v0.10.431, is %s", async (_label, recorded, change, args) => {
      const { sessions, ...inputs } = readStamp().inputs;
      fs.writeFileSync(stampFile(), JSON.stringify({ ...readStamp(), inputs: { ...inputs, ...recorded } }));
      change();
      await boot();
      expect(migrationArgs()).toEqual([[], args]);
    });

    it.each([
      ["left out when openclaw doctor --fix succeeded on its version", "2026.10.7", kIfRepaired],
      ["done when the last successful Doctor was for another version", "2026.10.6", []],
      ["done when no Doctor succeeded", null, []],
    ])("on a new build, is %s", async (_label, version, args) => {
      writeBuild("2026.10.7-release-bbbb");
      if (version) doctorAt(1_000, version);
      await boot();
      expect(migrationArgs()).toEqual([[], args]);
    });

    it("is done again when a completed run had another revision", async () => {
      const stamp = readStamp();
      fs.writeFileSync(stampFile(), JSON.stringify({ ...stamp, inputs: { ...stamp.inputs, scripts: "earlier", sessions: "earlier" } }));
      await boot();
      expect(migrationArgs()).toEqual([[], []]);
    });

    it("is done without a record, even when a Doctor succeeded before", async () => {
      fs.rmSync(stampFile());
      doctorAt(1_000);
      await boot();
      expect(migrationArgs()).toEqual([[], []]);
    });

    it.each([
      ["the plugin reconciliation failed too", true],
      ["the plugin reconciliation completed", false],
    ])("after a run that converted the config and was stopped, only a later Doctor stands in for it (%s)", async (_label, pluginFails) => {
      doctorAt(1_000);
      for (const attempt of [1, 2]) {
        changeModel(`openai/gpt-6-${attempt}`);
        deps.execFileCmd.mockRejectedValueOnce(stopped(kConfigDone));
        if (pluginFails) deps.execFileCmd.mockRejectedValueOnce(Object.assign(new Error("exit"), { code: 1 }));
        await boot();
        doctorAt(attempt === 1 ? Date.now() + 1 : 1_000);
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      await boot();
      expect(migrationArgs()).toEqual([[], kIfRepaired, kIfRepaired, []]);
      expect(fs.existsSync(runFile())).toBe(false);
      await expect(boot()).resolves.toEqual({ status: "skipped", reason: "current" });
    });

    it("is left out after the Doctor that followed a stopped run", async () => {
      changeModel("openai/gpt-6");
      deps.execFileCmd.mockRejectedValueOnce(stopped(kConfigDone));
      await boot();
      doctorAt(Date.now() + 1_000);
      await boot();
      expect(migrationArgs()).toEqual([[], kIfRepaired, kIfRepaired]);
      await expect(boot()).resolves.toEqual({ status: "skipped", reason: "current" });
    });

    it("counts a run note it cannot read as a stopped run", async () => {
      doctorAt(Date.now());
      fs.writeFileSync(runFile(), "{");
      await boot();
      expect(migrationArgs()).toEqual([[], []]);
    });
  });

  it.each([
    ["no build metadata", () => { fs.rmSync(packageDir, { recursive: true }); }],
    ["an unreadable auth store", () => { deps.loadAuthStore.mockReturnValue({ profiles: {}, unavailable: true }); }],
    ["a throwing auth store", () => { deps.loadAuthStore.mockImplementation(() => { throw new Error("locked"); }); }],
  ])("runs every time with %s, and records nothing", async (_label, setup) => {
    setup();
    await boot();
    await boot();
    expect(ranHelpers()).toBe(4);
    expect(fs.existsSync(stampFile())).toBe(false);
    expect(logged()).toContain("[alphaclaw] Codex migration and plugin reconciliation running: inputs unreadable");
  });

  it("runs when the maintenance revision changed since the record", () => {
    const { decideCodexMaintenance } = require("../../lib/server/boot-native-maintenance-stamp");
    const inputs = { openclawBuild: "b", scripts: "s2", config: "c", authProfiles: "a", legacyAuthFiles: "l", codexPlugin: "p" };
    expect(decideCodexMaintenance({ stamp: { inputs: { ...inputs, scripts: "s1" } }, inputs })).toBe("new Codex migration");
    expect(decideCodexMaintenance({ stamp: { inputs }, inputs })).toBe(null);
  });

  // An upgrade must not run the helpers again unless there is a new migration,
  // so the record holds a revision set by hand. A change to a helper's source
  // fails here. If boxes that already ran it must run it again, change
  // kMaintenanceRevision in boot-native-maintenance-stamp.js to a new value;
  // either way, put the new source hash below.
  it("a change to a helper's source asks whether it is a new migration", () => {
    const { kMaintenanceRevision } = require("../../lib/server/boot-native-maintenance-stamp");
    const sources = ["scripts/migrate-openclaw-codex.js", "scripts/reconcile-codex-plugin.js", "server/openclaw-codex-migration.js", "server/openclaw-codex-migration-runtime.js"]
      .map((file) => fs.readFileSync(path.resolve(__dirname, "../../lib", file)));
    expect({
      revision: kMaintenanceRevision,
      sources: require("node:crypto").createHash("sha256").update(sources.join("\0")).digest("hex"),
    }).toEqual({
      revision: "00d98c21698eddd85f1aa03a7feefc2d03f8c7dee3ddaa5eb6e7f2fc130dcd87",
      sources: "2f736b6072b6c68ee577a9769ff9512229b72690c97480b4bf830f983aca2eb5",
    });
  });

  it("a record written by v0.10.431 is still current", async () => {
    await boot();
    const { inputs } = readStamp();
    fs.writeFileSync(stampFile(), JSON.stringify({ schema: "alphaclaw.codex-maintenance.v1", completedAt: "2026-12-23T00:00:00.000Z", inputs: { ...inputs, sessions: undefined, scripts: "00d98c21698eddd85f1aa03a7feefc2d03f8c7dee3ddaa5eb6e7f2fc130dcd87" } }));
    await expect(boot()).resolves.toEqual({ status: "skipped", reason: "current" });
  });

  it("ignores a stamp with another schema", async () => {
    await boot();
    const stamp = JSON.parse(fs.readFileSync(stampFile(), "utf8"));
    fs.writeFileSync(stampFile(), JSON.stringify({ ...stamp, schema: "alphaclaw.codex-maintenance.v0" }));
    await expect(boot()).resolves.toEqual({ status: "ok" });
  });

  it("reads every agent's auth store by a valid agent id only", async () => {
    fs.mkdirSync(path.join(stateDir, "agents", "ops", "agent"), { recursive: true });
    fs.mkdirSync(path.join(stateDir, "agents", ".hidden"), { recursive: true });
    await boot();
    expect(deps.loadAuthStore.mock.calls.map(([id]) => id).sort()).toEqual(["main", "main", "ops", "ops"]);
  });
});

describe("admitted boot native maintenance", () => {
  let root;
  let env;
  let deps;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "alphaclaw-boot-native-"));
    const realState = path.join(root, "physical-state");
    const logicalState = path.join(root, "state-alias");
    fs.mkdirSync(realState);
    fs.symlinkSync(realState, logicalState);
    env = { ...process.env, OPENCLAW_STATE_DIR: logicalState, OPENCLAW_CONFIG_PATH: path.join(logicalState, "openclaw.json") };
    fs.writeFileSync(env.OPENCLAW_CONFIG_PATH, "{}");
    deps = {
      execFileCmd: vi.fn(async () => ""),
      gatewayEnv: vi.fn(() => env),
      hold: { isValid: vi.fn(() => true) },
      logger: { log: vi.fn(), warn: vi.fn() },
    };
  });
  afterEach(() => {
    vi.useRealTimers();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("runs each original script once in order, retaining bounded timeouts and the logical state identity", async () => {
    await expect(runBootNativeMaintenance(deps)).resolves.toEqual({ status: "ok" });
    expect(deps.execFileCmd).toHaveBeenCalledTimes(2);
    for (const [index, script, timeoutMs] of [[0, "migrate-openclaw-codex.js", 120_000], [1, "reconcile-codex-plugin.js", 180_000]]) {
      const [file, args, options] = deps.execFileCmd.mock.calls[index];
      expect(file).toBe(process.execPath);
      expect(args).toEqual([path.resolve(__dirname, "../../lib/scripts", script)]);
      expect(options).toMatchObject({ env, timeoutMs, processGroup: true });
      expect(options.env).toBe(env);
      expect(options.env.OPENCLAW_STATE_DIR).not.toBe(fs.realpathSync(env.OPENCLAW_STATE_DIR));
      expect(options.signal).toBe(null);
    }
  });

  it("does not spawn without an existing config", async () => {
    fs.unlinkSync(env.OPENCLAW_CONFIG_PATH);
    await expect(runBootNativeMaintenance(deps)).resolves.toEqual({ status: "skipped", reason: "no-config" });
    expect(deps.execFileCmd).not.toHaveBeenCalled();
  });

  it.each([null, {}, { isValid: () => false }])("refuses absent, unverifiable, or expired ownership before spawning: %j", async (hold) => {
    await expect(runBootNativeMaintenance({ ...deps, hold })).rejects.toMatchObject({ code: "boot_lease_expired" });
    expect(deps.execFileCmd).not.toHaveBeenCalled();
  });

  it("does not spawn when already cancelled", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(runBootNativeMaintenance({ ...deps, signal: controller.signal })).rejects.toMatchObject({ code: "boot_native_cancelled" });
    expect(deps.execFileCmd).not.toHaveBeenCalled();
  });

  it("does not run the second helper when the first returns after lease loss", async () => {
    deps.execFileCmd.mockImplementationOnce(async () => { deps.hold.isValid.mockReturnValue(false); });
    await expect(runBootNativeMaintenance(deps)).rejects.toMatchObject({ code: "boot_lease_expired" });
    expect(deps.execFileCmd).toHaveBeenCalledTimes(1);
  });

  it("logs ordinary helper failures without secrets and continues the admitted idempotent work", async () => {
    deps.execFileCmd.mockRejectedValueOnce(Object.assign(new Error("credential=do-not-log"), { code: 1, stdout: "do-not-log", stderr: "do-not-log" }));
    await expect(runBootNativeMaintenance(deps)).resolves.toEqual({ status: "ok" });
    expect(deps.execFileCmd).toHaveBeenCalledTimes(2);
    expect(deps.logger.warn).toHaveBeenCalledWith("[alphaclaw] Codex migration process failed (exit 1); continuing admitted boot");
    expect(JSON.stringify(deps.logger.warn.mock.calls)).not.toContain("do-not-log");
  });

  it("logs a short redacted summary of child diagnostics", async () => {
    env.OPENCLAW_GATEWAY_TOKEN = "gateway-token-do-not-log";
    deps.execFileCmd.mockImplementationOnce(async (_file, _args, options) => {
      options.onOutput("[alphaclaw] Codex migration warning: access_token=do-not-log\n", "stderr");
      options.onOutput("Authorization: Bearer do-not-log-bearer-1234\nechoed gateway-token-do-not-log\nline four\nline four\nline five\n", "stderr");
    });
    await runBootNativeMaintenance(deps);
    const line = deps.logger.warn.mock.calls.map(([text]) => text).find((text) => text.startsWith("[alphaclaw] Codex migration completed with diagnostics"));
    expect(line).toBe("[alphaclaw] Codex migration completed with diagnostics, 5 lines: [alphaclaw] Codex migration warning: access_token=*** | Authorization: *** | echoed *** (+2 more)");
    expect(JSON.stringify(deps.logger.warn.mock.calls)).not.toContain("do-not-log");
  });

  it("adds the diagnostics summary to a failed helper's line", async () => {
    deps.execFileCmd.mockImplementationOnce(async (_file, _args, options) => {
      options.onOutput("[alphaclaw] Codex migration failed: refresh=do-not-log\n", "stderr");
      throw Object.assign(new Error("exit"), { code: 1 });
    });
    await runBootNativeMaintenance(deps);
    expect(deps.logger.warn).toHaveBeenCalledWith("[alphaclaw] Codex migration process failed (exit 1); continuing admitted boot; diagnostics, 1 line: [alphaclaw] Codex migration failed: refresh=***");
  });

  it("goes on to the next helper after the saved sessions ran out of time", async () => {
    deps.execFileCmd.mockRejectedValueOnce(Object.assign(new Error("timed out"), { timedOut: true, stdout: "[alphaclaw] Codex config and sign-ins are migrated" }));
    await expect(runBootNativeMaintenance(deps)).resolves.toEqual({ status: "ok" });
    expect(deps.execFileCmd).toHaveBeenCalledTimes(2);
  });

  it("cancels a timed-out helper and never starts the next helper", async () => {
    deps.execFileCmd.mockRejectedValueOnce(Object.assign(new Error("timed out"), { timedOut: true }));
    await expect(runBootNativeMaintenance(deps)).rejects.toMatchObject({ code: "boot_native_config_unfinished" });
    expect(deps.execFileCmd).toHaveBeenCalledTimes(1);
  });

  it("holds when a helper was cancelled, and never starts the next one", async () => {
    deps.execFileCmd.mockRejectedValueOnce(Object.assign(new Error("cancelled"), { cancelled: true, killed: true }));
    await expect(runBootNativeMaintenance(deps)).rejects.toMatchObject({ code: "boot_native_cancelled" });
    expect(deps.execFileCmd).toHaveBeenCalledTimes(1);
  });

  it("keeps HTTP responsive and drains a real helper plus its synchronous child on cancellation", async () => {
    const controller = new AbortController();
    const pidFile = path.join(root, "child-ready");
    const grandchild = `require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000)`;
    const fixture = `require('node:child_process').execFileSync(process.execPath, ['-e', ${JSON.stringify(grandchild)}], {stdio:'inherit'})`;
    const { execFileCmd } = createCommands({ gatewayEnv: deps.gatewayEnv });
    let pid;
    deps.execFileCmd = vi.fn((file, _args, options) => execFileCmd(file, ["-e", fixture], {
      ...options,
      onProcess: (child) => { if (child.pid) pid = child.pid; },
    }));
    const server = http.createServer((_req, res) => res.end("setup available"));
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const run = expect(runBootNativeMaintenance({ ...deps, signal: controller.signal })).rejects.toMatchObject({ code: "boot_native_cancelled" });
    try {
      const deadline = Date.now() + 5_000;
      while (!fs.existsSync(pidFile) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
      expect(fs.existsSync(pidFile)).toBe(true);
      expect(processGroupHasWriters(pid)).toBe(true);
      const response = await fetch(`http://127.0.0.1:${server.address().port}`);
      expect(await response.text()).toBe("setup available");
      controller.abort();
      await run;
      expect(processGroupHasWriters(pid)).toBe(false);
      expect(deps.execFileCmd).toHaveBeenCalledTimes(1);
    } finally {
      controller.abort();
      await run;
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

describe("native boot maintenance composition", () => {
  it("never runs either native helper in bin before server admission", () => {
    const source = fs.readFileSync(path.resolve(__dirname, "../../bin/alphaclaw.js"), "utf8");
    expect(source).not.toContain("migrate-openclaw-codex");
    expect(source).not.toContain("reconcile-codex-plugin");
  });

  it("wires server startup to the shared argv primitive and gateway logical environment", () => {
    const source = fs.readFileSync(path.resolve(__dirname, "../../lib/server/init/register-server-routes.js"), "utf8");
    expect(source).toContain('require("../boot-native-maintenance")');
    expect(source).toMatch(/runBootNativeMaintenance: \(options\) => runBootNativeMaintenance\(\{\s*\.\.\.options,\s*execFileCmd,\s*gatewayEnv,\s*managedDir: constants\.kOpenclawManagedDir,\s*\}\)/);
    expect(source).toContain("signal: bootSignal,");
    const server = fs.readFileSync(path.resolve(__dirname, "../../lib/server.js"), "utf8");
    expect(server.slice(server.indexOf("} = registerServerRoutes({"))).toContain("bootSignal: shutdownAbort.signal,");
  });
});

describe("group-owned argv command mode", () => {
  const { execFileCmd } = createCommands({ gatewayEnv: () => ({}) });

  it("retains the trimmed stdout/stderr contract and only enables groups for the explicit caller", async () => {
    await expect(execFileCmd(process.execPath, ["-e", "process.stdout.write('  ready\\n')"], { processGroup: true })).resolves.toBe("ready");
    await expect(execFileCmd(process.execPath, ["-e", "process.stdout.write('  partial\\n'); process.stderr.write(' failed\\n'); process.exitCode=3"], { processGroup: true })).rejects.toMatchObject({ code: 3, stdout: "partial", stderr: "failed" });
  });

  it("bounds a real hung command and reports timeout only after the owned process group is drained", async () => {
    let pid;
    await expect(execFileCmd(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      processGroup: true,
      timeoutMs: 100,
      onProcess: (child) => { if (child.pid) pid = child.pid; },
    })).rejects.toMatchObject({ timedOut: true, killed: true });
    expect(processGroupHasWriters(pid)).toBe(false);
  });
});

describe("startup native maintenance admission", () => {
  let deps;
  let execFileCmd;
  let hold;
  beforeEach(() => {
    execFileCmd = vi.fn(async () => "");
    hold = Object.assign(vi.fn(), { isValid: vi.fn(() => true) });
    deps = {
      acquireLifecycleLock: vi.fn(async () => hold),
      reportLockContentionAtBoot: vi.fn(),
      runBootMigration: vi.fn(async () => ({ status: "ok", ran: false })),
      normalizeBootConfig: vi.fn(),
      runBootNativeMaintenance: vi.fn((options) => runBootNativeMaintenance({
        ...options,
        execFileCmd,
        gatewayEnv: () => ({ OPENCLAW_CONFIG_PATH: path.resolve(__dirname, "../../package.json") }),
      })),
      ensureManagedExecDefaults: vi.fn(),
      ensureUsageTrackerPluginConfig: vi.fn(),
      ensureWebhookMappingIds: vi.fn(),
      doSyncPromptFiles: vi.fn(),
      reloadEnv: vi.fn(),
      syncChannelConfig: vi.fn(),
      readEnvFile: vi.fn(() => []),
      ensureGatewayProxyConfig: vi.fn(),
      resolveSetupUrl: vi.fn(),
      finalizeBootReport: vi.fn(),
      startGateway: vi.fn(),
      watchdog: { start: vi.fn() },
      gmailWatchService: { start: vi.fn() },
    };
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    setBootPhase("initializing");
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("runs helpers only after the doctor migration, before gateway launch under the same lease", async () => {
    let admit;
    deps.runBootMigration.mockImplementation(() => new Promise((resolve) => { admit = resolve; }));
    const boot = runOnboardedBootSequence(deps);
    await new Promise((resolve) => setImmediate(resolve));
    expect(execFileCmd).not.toHaveBeenCalled();
    expect(deps.startGateway).not.toHaveBeenCalled();
    admit({ status: "ok", ran: true });
    await boot;
    expect(execFileCmd).toHaveBeenCalledTimes(2);
    expect(deps.runBootNativeMaintenance).toHaveBeenCalledWith({ hold, signal: expect.any(AbortSignal) });
    expect(deps.runBootMigration.mock.invocationCallOrder[0]).toBeLessThan(execFileCmd.mock.invocationCallOrder[0]);
    expect(execFileCmd.mock.invocationCallOrder[1]).toBeLessThan(deps.startGateway.mock.invocationCallOrder[0]);
    expect(deps.startGateway.mock.invocationCallOrder[0]).toBeLessThan(hold.mock.invocationCallOrder[0]);
  });

  it("normalizes the config under the boot lease before the doctor migration and any native helper", async () => {
    await runOnboardedBootSequence(deps);
    expect(deps.normalizeBootConfig).toHaveBeenCalledWith({ hold, assertLease: expect.any(Function) });
    expect(deps.normalizeBootConfig.mock.invocationCallOrder[0]).toBeLessThan(deps.runBootMigration.mock.invocationCallOrder[0]);
    expect(deps.normalizeBootConfig.mock.invocationCallOrder[0]).toBeLessThan(execFileCmd.mock.invocationCallOrder[0]);
  });

  it("normalizes an existing pre-onboarding config under the lease without starting onboarded services", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "alphaclaw-pre-onboarding-"));
    const configPath = path.join(root, "openclaw.json");
    const stalePath = "/app/node_modules/@chrysb/alphaclaw/lib/plugin/usage-tracker";
    fs.writeFileSync(configPath, JSON.stringify({ plugins: { load: { paths: [stalePath, "/custom/plugin"] } } }));
    const env = { OPENCLAW_CONFIG_PATH: configPath, OPENCLAW_STATE_DIR: root };
    deps.onboarded = false;
    deps.normalizeBootConfig.mockImplementation((options) => normalizeBootConfig({ ...options, env }));
    try {
      await runOnboardedBootSequence(deps);
      expect(JSON.parse(fs.readFileSync(configPath, "utf8")).plugins.load.paths).toEqual(["/custom/plugin", kUsageTrackerPluginPath]);
      expect(deps.normalizeBootConfig).toHaveBeenCalledWith({ hold, assertLease: expect.any(Function) });
      expect(deps.normalizeBootConfig.mock.invocationCallOrder[0]).toBeLessThan(hold.mock.invocationCallOrder[0]);
      for (const step of [deps.runBootMigration, deps.runBootNativeMaintenance, deps.ensureManagedExecDefaults, deps.ensureUsageTrackerPluginConfig,
        deps.ensureWebhookMappingIds, deps.doSyncPromptFiles, deps.reloadEnv, deps.syncChannelConfig,
        deps.ensureGatewayProxyConfig, deps.startGateway, deps.watchdog.start, deps.gmailWatchService.start]) {
        expect(step).not.toHaveBeenCalled();
      }
      expect(deps.finalizeBootReport).toHaveBeenCalledWith({ migration: null, gatewayHeld: false });
      expect(hold).toHaveBeenCalledOnce();
      expect(getBootPhase().phase).toBe("ready");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it.each(["expired lease", "shutdown"])("keeps pre-onboarding normalization fenced by %s", async (blocker) => {
    deps.onboarded = false;
    const controller = new AbortController();
    deps.signal = controller.signal;
    if (blocker === "expired lease") hold.isValid.mockReturnValue(false);
    if (blocker === "shutdown") controller.abort("shutdown");
    await runOnboardedBootSequence(deps);
    expect(deps.normalizeBootConfig).not.toHaveBeenCalled();
    expect(deps.runBootMigration).not.toHaveBeenCalled();
    expect(deps.runBootNativeMaintenance).not.toHaveBeenCalled();
    expect(deps.startGateway).not.toHaveBeenCalled();
    expect(deps.watchdog.start).not.toHaveBeenCalled();
    expect(deps.gmailWatchService.start).not.toHaveBeenCalled();
    expect(hold).toHaveBeenCalledOnce();
  });

  it.each([
    ["failed doctor migration", { status: "failed", ran: true, reason: "timed out" }],
    ["skipped doctor migration", { status: "skipped", reason: "no_config" }],
    ["empty doctor migration", null],
    ["throwing doctor migration", "throw"],
  ])("still runs the native helpers and launches the gateway after a %s", async (_label, outcome) => {
    deps.runBootMigration.mockImplementation(async () => {
      if (outcome === "throw") throw new Error("doctor exploded");
      return outcome;
    });
    await runOnboardedBootSequence(deps);
    expect(execFileCmd).toHaveBeenCalledTimes(2);
    expect(deps.startGateway).toHaveBeenCalledTimes(1);
    expect(deps.finalizeBootReport).toHaveBeenCalledWith(expect.objectContaining({ gatewayHeld: false }));
  });

  it("spawns zero helpers when the doctor migration outlives the boot lease", async () => {
    deps.runBootMigration.mockImplementation(async () => {
      hold.isValid.mockReturnValue(false);
      return { status: "ok", ran: true };
    });
    await runOnboardedBootSequence(deps);
    expect(execFileCmd).not.toHaveBeenCalled();
    expect(deps.ensureManagedExecDefaults).not.toHaveBeenCalled();
    expect(deps.startGateway).not.toHaveBeenCalled();
    expect(deps.finalizeBootReport).toHaveBeenCalledWith(expect.objectContaining({ gatewayHeld: true }));
  });

  it("the real lifecycle expiry cancels the active helper and forbids the second helper and gateway launch", async () => {
    vi.useFakeTimers();
    const lock = createGatewayLifecycleLock({ logger: { warn: vi.fn() } });
    deps.acquireLifecycleLock = (kind, options) => lock.acquire(kind, { ...options, leaseMs: 10 });
    execFileCmd.mockImplementation((_file, _args, options) => new Promise((_resolve, reject) => {
      options.signal.addEventListener("abort", () => reject(Object.assign(new Error("cancelled"), { name: "AbortError" })), { once: true });
    }));
    const boot = runOnboardedBootSequence(deps);
    await vi.advanceTimersByTimeAsync(10);
    await boot;
    expect(execFileCmd).toHaveBeenCalledTimes(1);
    expect(deps.startGateway).not.toHaveBeenCalled();
    expect(lock.getActiveOperation()).toBe(null);
  });

  it("saved sessions that run out of time do not keep the gateway down", async () => {
    execFileCmd.mockRejectedValueOnce(Object.assign(new Error("timed out"), { killed: true, timedOut: true, signal: "SIGKILL", stdout: "[alphaclaw] Codex config and sign-ins are migrated" }));
    await runOnboardedBootSequence(deps);
    expect(execFileCmd).toHaveBeenCalledTimes(2);
    expect(deps.startGateway).toHaveBeenCalledTimes(1);
    expect(deps.finalizeBootReport).toHaveBeenCalledWith(expect.objectContaining({ gatewayHeld: false }));
  });

  it("a helper timeout holds the gateway rather than falling through to launch", async () => {
    execFileCmd.mockRejectedValueOnce(Object.assign(new Error("timed out"), { killed: true, signal: "SIGKILL" }));
    await runOnboardedBootSequence(deps);
    expect(execFileCmd).toHaveBeenCalledTimes(1);
    expect(deps.startGateway).not.toHaveBeenCalled();
    expect(deps.finalizeBootReport).toHaveBeenCalledWith(expect.objectContaining({ gatewayHeld: true }));
  });

  it("production-style shutdown cancellation drains the active helper and forbids the next helper and launch", async () => {
    const controller = new AbortController();
    deps.signal = controller.signal;
    let spawned;
    const started = new Promise((resolve) => { spawned = resolve; });
    execFileCmd.mockImplementation((_file, _args, options) => new Promise((_resolve, reject) => {
      options.signal.addEventListener("abort", () => reject(Object.assign(new Error("cancelled"), { cancelled: true })), { once: true });
      spawned();
    }));
    const boot = runOnboardedBootSequence(deps);
    await started;
    controller.abort("shutdown");
    await boot;
    expect(execFileCmd).toHaveBeenCalledTimes(1);
    expect(deps.startGateway).not.toHaveBeenCalled();
    expect(deps.watchdog.start).not.toHaveBeenCalled();
    expect(deps.gmailWatchService.start).not.toHaveBeenCalled();
    expect(hold).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["applyResourceAutotuneOnBoot", "shutdown"],
    ["applyResourceAutotuneOnBoot", "lease loss"],
    ["ensureManagedExecDefaults", "shutdown"],
    ["ensureManagedExecDefaults", "lease loss"],
    ["syncChannelConfig", "shutdown"],
    ["syncChannelConfig", "lease loss"],
  ])("stops subsequent writers when %s finishes after %s", async (step, loss) => {
    const controller = new AbortController();
    deps.signal = controller.signal;
    deps.applyResourceAutotuneOnBoot = vi.fn();
    let finish;
    deps[step] = vi.fn(() => new Promise((resolve) => { finish = resolve; }));
    const boot = runOnboardedBootSequence(deps);
    await new Promise((resolve) => setImmediate(resolve));
    expect(finish).toBeTypeOf("function");
    if (loss === "shutdown") controller.abort("shutdown");
    else hold.isValid.mockReturnValue(false);
    finish();
    await boot;
    const steps = ["applyResourceAutotuneOnBoot", "ensureManagedExecDefaults", "ensureUsageTrackerPluginConfig", "ensureWebhookMappingIds", "doSyncPromptFiles", "reloadEnv", "syncChannelConfig", "ensureGatewayProxyConfig"];
    for (const later of steps.slice(steps.indexOf(step) + 1)) expect(deps[later]).not.toHaveBeenCalled();
    expect(deps.startGateway).not.toHaveBeenCalled();
    expect(deps.finalizeBootReport).toHaveBeenCalledWith(expect.objectContaining({ gatewayHeld: true }));
  });

  it.each(["applyResourceAutotuneOnBoot", "ensureManagedExecDefaults", "syncChannelConfig"])("continues after an ordinary %s error while ownership remains valid", async (step) => {
    deps.applyResourceAutotuneOnBoot = vi.fn();
    deps[step] = vi.fn(async () => { throw new Error("ordinary helper failure"); });
    await runOnboardedBootSequence(deps);
    expect(deps.ensureGatewayProxyConfig).toHaveBeenCalledTimes(1);
    expect(deps.startGateway).toHaveBeenCalledTimes(1);
  });

  it("checks authority between synchronous post-admission writers too", async () => {
    deps.ensureWebhookMappingIds.mockImplementation(() => { hold.isValid.mockReturnValue(false); return { changed: false }; });
    await runOnboardedBootSequence(deps);
    expect(deps.doSyncPromptFiles).not.toHaveBeenCalled();
    expect(deps.reloadEnv).not.toHaveBeenCalled();
    expect(deps.syncChannelConfig).not.toHaveBeenCalled();
    expect(deps.ensureGatewayProxyConfig).not.toHaveBeenCalled();
    expect(deps.startGateway).not.toHaveBeenCalled();
  });

  it("checks ownership again after finalizing the report before starting the gateway", async () => {
    deps.finalizeBootReport.mockImplementation(async () => { hold.isValid.mockReturnValue(false); });
    await runOnboardedBootSequence(deps);
    expect(execFileCmd).toHaveBeenCalledTimes(2);
    expect(deps.startGateway).not.toHaveBeenCalled();
  });
});
