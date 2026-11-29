// LIVE TIER — ALPHACLAW_REQUIRED_PLUGINS against the REAL pinned OpenClaw,
// driven through the REAL lib/server/gateway.js and the required-plugins
// guard (no process, listening-line or plugins.list fakes):
//   1. a healthy required plugin across 10 cold boots is never read as
//      missing, from the listening line or from plugins.list;
//   2. a plugin whose entry file is gone refuses the launch before anything
//      starts, and a person's Retry boots a probe gateway (channels off, its
//      own port) that proves the fix before the real gateway starts;
//   3. a plugin whose register() throws boots (OpenClaw only warns), is read
//      as not loaded from the listening line, and the gateway is held and
//      stopped; restarts are refused and a probe keeps the hold until fixed.
// Requires: Node 24.16+/26.1+ first on PATH, the pinned OpenClaw installed in
// node_modules (no registry access). A few minutes.

const fs = require("fs");
const path = require("path");

const liveHelpers = require("./live-helpers");
const kRootDir = liveHelpers.mkTemp("alphaclaw-live-required-plugins-");
process.env.ALPHACLAW_ROOT_DIR = kRootDir;
delete process.env.OPENCLAW_GIT_DIR;
delete process.env.OPENCLAW_NO_RESPAWN;
// A host NODE_OPTIONS (a CI or dev machine's --report-directory) reaches
// OpenClaw's worker threads, which refuse process-only flags.
delete process.env.NODE_OPTIONS;
for (const key of ["VITEST", "VITEST_MODE", "VITEST_POOL_ID", "VITEST_WORKER_ID", "NODE_ENV", "TEST"]) {
  delete process.env[key];
}
process.env.NODE_COMPILE_CACHE = path.join(kRootDir, "cache", "openclaw-compile-cache");
process.env.PATH = `${liveHelpers.repoBinDir()}${path.delimiter}${process.env.PATH}`;

const { kLiveEnabled, waitFor, readDeclaredPin } = liveHelpers;
const describeLive = kLiveEnabled ? describe : describe.skip;
const kTestTimeoutMs = 15 * 60 * 1000;
const kToken = "live-required-plugins-token-000000000000";
const kPluginId = "guard-live";

const kManifest = { id: kPluginId, activation: { onStartup: true }, configSchema: { type: "object", additionalProperties: false, properties: {} } };
const pluginSource = ({ throws = false } = {}) => `
const plugin = {
  id: "${kPluginId}",
  name: "Required plugin probe (live e2e)",
  description: "A plugin the box must not run without.",
  register(api) {
    ${throws ? 'throw new Error("live e2e: register failed on purpose");' : "api.on?.(\"before_tool_call\", () => undefined);"}
  },
};
module.exports = plugin;
module.exports.default = plugin;
`;

describeLive(`LIVE required plugins against the ${readDeclaredPin()} pin`, () => {
  let gateway;
  let gatewayIdentity;
  let guard;
  let OPENCLAW_DIR;
  let pluginDir;
  let port;
  let heard;
  const timings = { boots: [], probes: [] };

  const writePlugin = (options) => fs.writeFileSync(path.join(pluginDir, "index.js"), pluginSource(options));
  const readConfig = () => JSON.parse(fs.readFileSync(path.join(OPENCLAW_DIR, "openclaw.json"), "utf8"));
  const listening = async () => !!(await gateway.isGatewayRunning());
  const stopGateway = async () => {
    await gateway.stopGatewayLadder({ allowGracefulRestart: false, askGraceMs: 0 });
    await waitFor(async () => !(await listening()), 60_000, "gateway stopped");
  };

  beforeAll(() => {
    let kOnboardingMarkerPath;
    ({ OPENCLAW_DIR, kOnboardingMarkerPath } = require("../../lib/server/constants"));
    expect(OPENCLAW_DIR.startsWith(kRootDir)).toBe(true);
    port = 19500 + Math.floor(Math.random() * 400);
    fs.mkdirSync(path.join(OPENCLAW_DIR, "state"), { recursive: true });
    fs.mkdirSync(path.join(kRootDir, "cache", "openclaw-compile-cache"), { recursive: true });
    pluginDir = path.join(kRootDir, "plugins", kPluginId);
    fs.mkdirSync(pluginDir, { recursive: true });
    fs.writeFileSync(path.join(pluginDir, "openclaw.plugin.json"), JSON.stringify(kManifest, null, 2));
    writePlugin();
    const { ensurePluginsShell, ensurePluginAllowed } = require("../../lib/server/plugin-config");
    const cfg = { gateway: { mode: "local", bind: "loopback", port, auth: { token: kToken } }, channels: {} };
    ensurePluginsShell(cfg);
    ensurePluginAllowed({ cfg, pluginKey: kPluginId });
    cfg.plugins.load.paths.push(pluginDir);
    cfg.plugins.entries[kPluginId] = { enabled: true };
    fs.writeFileSync(path.join(OPENCLAW_DIR, "openclaw.json"), JSON.stringify(cfg, null, 2));
    fs.writeFileSync(kOnboardingMarkerPath, JSON.stringify({ live: true }));
    process.env.OPENCLAW_GATEWAY_TOKEN = kToken;
    gateway = require("../../lib/server/gateway");
    gatewayIdentity = require("../../lib/server/gateway-identity");

    const { parseRequiredPlugins } = require("../../lib/server/required-plugins");
    const { createRequiredPluginsGuard } = require("../../lib/server/required-plugins-guard");
    let client = null;
    heard = [];
    guard = createRequiredPluginsGuard({
      list: parseRequiredPlugins(kPluginId),
      readConfig,
      baseDir: OPENCLAW_DIR,
      holdFilePath: path.join(kRootDir, ".alphaclaw", "required-plugins-hold.json"),
      readOpenclawVersion: () => readDeclaredPin(),
      requestGateway: (method, params, timeoutMs) => {
        client = client || require("../../lib/server/chat/gateway-client").createGatewayClient({
          fs,
          openclawDir: OPENCLAW_DIR,
          getGatewayPort: () => port,
          WebSocketImpl: require("ws").WebSocket,
        });
        return client.requestGateway(method, params, timeoutMs);
      },
      isGatewayServing: listening,
      getGatewayGeneration: () => gateway.getLaunchGeneration(),
      stopGatewayForHold: () => stopGateway(),
      runProbe: async () => {
        const probe = await gateway.runGatewayPluginProbe();
        timings.probes.push({ ok: probe.ok, reason: probe.reason || null, ms: probe.durationMs });
        return probe;
      },
      relaunch: () => gateway.startGateway(),
      logger: { log: () => {}, warn: () => {} },
    });
    gateway.setGatewayRequiredPluginsGate(guard.launchGate);
    gateway.setGatewayListeningObserver((payload) => {
      heard.push({ ...payload, at: Date.now() });
      guard.onListening(payload);
    });
  });

  afterAll(async () => {
    console.log("[required-plugins live] timings " + JSON.stringify(timings));
    try {
      await gateway?.stopGatewayForShutdown?.({ budgetMs: 8000 });
    } catch {}
    for (const pid of gatewayIdentity?.findPortListenerPids?.(port) || []) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {}
    }
  });

  it("a healthy required plugin is never read as missing across 10 cold boots", { timeout: kTestTimeoutMs }, async () => {
    for (let boot = 1; boot <= 10; boot += 1) {
      const before = heard.length;
      const startedAt = Date.now();
      await gateway.startGateway();
      await waitFor(() => heard.length > before, 180_000, `listening line, boot ${boot}`);
      const line = heard.at(-1).line;
      const listenMs = heard.at(-1).at - startedAt;
      expect(line, `boot ${boot}`).toContain(kPluginId);
      expect(guard.getStatus().state, `boot ${boot} after the listening line`).toBe("verified");
      await waitFor(listening, 60_000, `port, boot ${boot}`);
      await guard.checkRunning();
      const status = guard.getStatus();
      expect(status.state, `boot ${boot} after plugins.list`).toBe("verified");
      expect(status.unverifiedSince, `boot ${boot}: plugins.list answered`).toBeNull();
      expect(guard.isHeld()).toBe(false);
      timings.boots.push({ boot, listenMs, totalMs: Date.now() - startedAt });
      await stopGateway();
    }
  });

  it("a missing entry file refuses the launch before anything starts; Retry proves the fix with a probe, then the gateway serves", { timeout: kTestTimeoutMs }, async () => {
    fs.renameSync(path.join(pluginDir, "index.js"), path.join(pluginDir, "index.js.off"));
    const before = heard.length;
    await gateway.startGateway();
    expect(guard.isHeld()).toBe(true);
    expect(guard.getStatus().hold.missing).toEqual([{ id: kPluginId, state: "missing", reason: "entry_file_missing" }]);
    expect(await listening()).toBe(false);
    expect(heard.length).toBe(before);
    await expect(gateway.restartGateway(() => {})).rejects.toMatchObject({ name: "GatewayRequiredPluginsError" });
    expect(await listening()).toBe(false);

    const stillBroken = await guard.retry();
    expect(stillBroken).toMatchObject({ ok: false, reason: "before_launch" });

    fs.renameSync(path.join(pluginDir, "index.js.off"), path.join(pluginDir, "index.js"));
    const fixed = await guard.retry();
    expect(fixed, JSON.stringify(timings.probes)).toMatchObject({ ok: true });
    expect(timings.probes.at(-1).ok).toBe(true);
    expect(guard.isHeld()).toBe(false);
    await waitFor(() => heard.length > before, 180_000, "listening line after the probe");
    expect(guard.getStatus().state).toBe("verified");
    await waitFor(listening, 60_000, "the real gateway after the probe");
    await stopGateway();
  });

  it("a register() that throws boots with only a warning; the listening line holds and stops it, and only a fixed probe lets it back", { timeout: kTestTimeoutMs }, async () => {
    writePlugin({ throws: true });
    const before = heard.length;
    await gateway.startGateway();
    await waitFor(() => heard.length > before, 180_000, "listening line of the broken boot");
    expect(heard.at(-1).line).not.toContain(kPluginId);
    await waitFor(() => guard.isHeld(), 30_000, "hold");
    expect(guard.getStatus().hold).toMatchObject({ source: "after_start", missing: [{ id: kPluginId, state: "not_loaded" }] });
    await waitFor(async () => !(await listening()), 60_000, "held gateway stopped");
    await expect(gateway.restartGateway(() => {})).rejects.toMatchObject({ name: "GatewayRequiredPluginsError" });

    const probeMissing = await guard.retry();
    expect(probeMissing).toMatchObject({ ok: false, reason: "probe_missing" });
    expect(await listening()).toBe(false);

    writePlugin();
    const fixed = await guard.retry();
    expect(fixed, JSON.stringify(timings.probes)).toMatchObject({ ok: true });
    await waitFor(listening, 180_000, "the real gateway after the fixed probe");
    await waitFor(() => guard.getStatus().state === "verified", 60_000, "verified after the fix");
    await stopGateway();
  });
});
