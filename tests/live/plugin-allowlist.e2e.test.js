// LIVE TIER — plugin allowlist behavior against the REAL pinned OpenClaw CLI:
//   - Starting from {} (no plugins.allow), reconcileManagedPluginConfig enables
//     usage-tracker without creating a restrictive plugins.allow, so default-on
//     bundled OpenClaw plugins (document-extract, web-readability, browser) stay
//     loaded alongside usage-tracker and memory-core.
//   - openclaw config validate, openclaw memory status, and openclaw doctor
//     --fix --non-interactive succeed and keep plugins.allow absent.
//   - Starting from an existing non-empty operator allowlist (e.g. ["telegram"]),
//     reconcileManagedPluginConfig preserves the operator's allowlist, appends
//     usage-tracker and memory-core, and keeps unlisted bundled plugins disabled.
// Run: OPENCLAW_LIVE_E2E=1 npx vitest run tests/live/plugin-allowlist.e2e.test.js

const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");

const liveHelpers = require("./live-helpers");
const {
  kLiveEnabled,
  mkTemp,
  readDeclaredPin,
  repoOpenclawBin,
  runCliJson,
  scrubTestRunnerEnv,
} = liveHelpers;
const { reconcileManagedPluginConfig } = require("../../lib/server/usage-tracker-config");

const describeLive = kLiveEnabled ? describe : describe.skip;
const kTestTimeoutMs = 3 * 60 * 1000;
const kDefaultOnBundledPlugins = ["document-extract", "web-readability", "browser"];

const runOpenclaw = (bin, args, env) =>
  spawnSync(process.execPath, [bin, ...args], {
    encoding: "utf8",
    timeout: 120_000,
    env: scrubTestRunnerEnv(env),
  });

const makeStateEnv = (stateDir) => ({
  ...scrubTestRunnerEnv(),
  HOME: stateDir,
  OPENCLAW_HOME: stateDir,
  OPENCLAW_STATE_DIR: stateDir,
  OPENCLAW_CONFIG_PATH: path.join(stateDir, "openclaw.json"),
  XDG_CONFIG_HOME: stateDir,
  OPENCLAW_NO_AUTO_UPDATE: "1",
});

describeLive(`LIVE plugin allowlist against the ${readDeclaredPin()} pin`, () => {
  it(
    "keeps default-on bundled OpenClaw plugins loaded alongside usage-tracker and memory-core when plugins.allow was absent",
    { timeout: kTestTimeoutMs },
    () => {
      const stateDir = mkTemp("alphaclaw-live-plugin-allow-open-");
      const configPath = path.join(stateDir, "openclaw.json");
      const cfg = {};
      expect(reconcileManagedPluginConfig(cfg)).toBe(true);
      expect(cfg.plugins?.allow).toBeUndefined();
      fs.writeFileSync(configPath, JSON.stringify(cfg, null, 2), "utf8");

      const bin = repoOpenclawBin();
      const env = makeStateEnv(stateDir);
      const listed = runCliJson(bin, ["plugins", "list", "--json"], {
        env,
        label: "plugins list (open allowlist)",
      });
      const loadedIds = new Set(
        (listed.plugins || [])
          .filter((plugin) => plugin.status === "loaded" && plugin.enabled === true)
          .map((plugin) => plugin.id),
      );

      expect(loadedIds.has("usage-tracker")).toBe(true);
      expect(loadedIds.has("memory-core")).toBe(true);
      for (const pluginId of kDefaultOnBundledPlugins) {
        expect(loadedIds.has(pluginId), `expected bundled default-on plugin ${pluginId} to be loaded`).toBe(true);
      }

      const validateRes = runOpenclaw(bin, ["config", "validate"], env);
      expect(validateRes.status, validateRes.stderr || validateRes.stdout).toBe(0);

      const memoryRes = runOpenclaw(bin, ["memory", "status"], env);
      expect(memoryRes.status, memoryRes.stderr || memoryRes.stdout).toBe(0);

      const doctorRes = runOpenclaw(bin, ["doctor", "--fix", "--non-interactive"], env);
      expect(doctorRes.status, doctorRes.stderr || doctorRes.stdout).toBe(0);
      const afterDoctor = JSON.parse(fs.readFileSync(configPath, "utf8"));
      expect(afterDoctor.plugins?.allow).toBeUndefined();
    },
  );

  it(
    "preserves append-only behavior when an operator already has a non-empty plugins.allow",
    { timeout: kTestTimeoutMs },
    () => {
      const stateDir = mkTemp("alphaclaw-live-plugin-allow-explicit-");
      const configPath = path.join(stateDir, "openclaw.json");
      const cfg = { plugins: { allow: ["telegram"] } };
      expect(reconcileManagedPluginConfig(cfg)).toBe(true);
      expect(cfg.plugins.allow).toEqual(["telegram", "usage-tracker", "memory-core"]);
      fs.writeFileSync(configPath, JSON.stringify(cfg, null, 2), "utf8");

      const bin = repoOpenclawBin();
      const env = makeStateEnv(stateDir);
      const listed = runCliJson(bin, ["plugins", "list", "--json"], {
        env,
        label: "plugins list (explicit allowlist)",
      });
      const loadedIds = new Set(
        (listed.plugins || [])
          .filter((plugin) => plugin.status === "loaded" && plugin.enabled === true)
          .map((plugin) => plugin.id),
      );

      expect(loadedIds.has("usage-tracker")).toBe(true);
      expect(loadedIds.has("memory-core")).toBe(true);
      for (const pluginId of kDefaultOnBundledPlugins) {
        expect(loadedIds.has(pluginId), `expected unlisted plugin ${pluginId} to stay disabled under explicit allowlist`).toBe(false);
      }
    },
  );
});
