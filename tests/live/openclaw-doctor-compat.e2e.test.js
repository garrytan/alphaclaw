// LIVE TIER — verifies the OpenClaw #203442 Doctor plugin preparation compat
// shim against the REAL pinned OpenClaw package installed in node_modules:
//   1. Reproduces #203442 directly against stock OpenClaw 2026.11.12's
//      planAutomaticConfigRepair when an installed npm plugin supplies Doctor
//      contracts and is deferred during migration: unpatched throws
//      PluginSetupPreparationRequiredError; armed with resolveDoctorCompatEnv
//      prepares the plugin contract and preserves all migrated config keys.
//   2. Runs real `openclaw doctor --fix --yes` with the armed compat hook and
//      a valid installed Doctor-contract plugin (proving --import works cleanly
//      across OpenClaw's worker_threads and full CLI lifecycle).
//   3. Runs real `openclaw doctor --fix --yes` with a broken Doctor-contract
//      plugin and verifies the cycle guard fails fast instead of hanging.

const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const liveHelpers = require("./live-helpers");
const { resolveDoctorCompatEnv, getDoctorCompatEntry } = require("../../lib/server/openclaw-doctor-compat");

const { kLiveEnabled, mkTemp, repoBinDir, scrubTestRunnerEnv } = liveHelpers;
const describeLive = kLiveEnabled ? describe : describe.skip;

const kTestTimeoutMs = 120_000;

const writeDoctorPlugin = (stateDir, { id, validContract = true }) => {
  const pluginDir = path.join(stateDir, "extensions", id);
  fs.mkdirSync(pluginDir, { recursive: true });
  fs.writeFileSync(
    path.join(pluginDir, "package.json"),
    JSON.stringify(
      {
        name: id,
        version: "1.0.0",
        type: "module",
        openclaw: { extensions: ["./index.mjs"] },
      },
      null,
      2,
    ),
  );
  fs.writeFileSync(
    path.join(pluginDir, "openclaw.plugin.json"),
    JSON.stringify(
      {
        id,
        name: `Test ${id}`,
        configSchema: { type: "object", properties: {} },
        providers: ["demo-old", "demo-new"],
        doctorContract: { configRepair: true },
      },
      null,
      2,
    ),
  );
  fs.writeFileSync(
    path.join(pluginDir, "index.mjs"),
    `export default { id: ${JSON.stringify(id)}, register() {} };\n`,
  );
  const contractSource = validContract
    ? 'export const providerRenames = [{ from: "demo-old", to: "demo-new", baseUrl: "https://example.invalid/v1" }];\nexport const legacyConfigRules = [];\n'
    : 'export const broken = (() => { throw new Error("intentional broken doctor contract"); })();\n';
  fs.writeFileSync(path.join(pluginDir, "doctor-contract-api.mjs"), contractSource);
  return pluginDir;
};

const baseLiveEnv = (root, stateDir, configPath) => ({
  ...scrubTestRunnerEnv(),
  PATH: `${repoBinDir()}${path.delimiter}${process.env.PATH || ""}`,
  HOME: root,
  OPENCLAW_HOME: root,
  OPENCLAW_STATE_DIR: stateDir,
  OPENCLAW_CONFIG_PATH: configPath,
  XDG_CONFIG_HOME: stateDir,
  OPENCLAW_NO_AUTO_UPDATE: "1",
  OPENCLAW_SUPERVISOR_MODE: "external",
  OPENCLAW_SERVICE_REPAIR_POLICY: "external",
});

describeLive("LIVE openclaw #203442 Doctor plugin preparation compatibility", () => {
  it(
    "reproduces #203442 unpatched on pinned OpenClaw 2026.11.12 and fixes it with the armed compat hook",
    { timeout: kTestTimeoutMs },
    () => {
      const pin = require("../../package.json").dependencies.openclaw;
      const entry = getDoctorCompatEntry(pin);
      if (!entry) return;

      const root = mkTemp("alphaclaw-live-doctor-compat-repro-");
      const stateDir = path.join(root, ".openclaw");
      fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
      const configPath = path.join(stateDir, "openclaw.json");
      writeDoctorPlugin(stateDir, { id: "demo-provider-plugin", validContract: true });

      const distDir = path.resolve(__dirname, "../../node_modules/openclaw/dist");
      const findDistChunk = (prefix) => {
        const match = fs.readdirSync(distDir).find((name) => name.startsWith(prefix) && name.endsWith(".mjs"));
        if (!match) throw new Error(`Missing expected OpenClaw dist chunk starting with ${prefix}`);
        return path.join(distDir, match);
      };
      const repairPath = path.resolve(__dirname, "../../node_modules/openclaw", entry.relativeModulePath);
      const custodyPath = findDistChunk("plugin-generation-source-lookup-");
      const deferredPath = findDistChunk("deferred-plugin-migration-config-");

      const runnerScript = path.join(root, "run-plan.mjs");
      fs.writeFileSync(
        runnerScript,
        [
          'import { pathToFileURL } from "node:url";',
          `const { r: planAutomaticConfigRepair } = await import(pathToFileURL(${JSON.stringify(repairPath)}).href);`,
          `const { withPluginGenerationSourceCustody } = await import(pathToFileURL(${JSON.stringify(custodyPath)}).href);`,
          `const { c: setDeferredPluginMigrationConfigFacts } = await import(pathToFileURL(${JSON.stringify(deferredPath)}).href);`,
          "const sourceConfig = {",
          '  agents: { list: [{ id: "main", default: true }] },',
          '  plugins: { entries: { "demo-provider-plugin": { enabled: true } } },',
          "};",
          'setDeferredPluginMigrationConfigFacts(sourceConfig, [{ pluginId: "demo-provider-plugin", reason: "update pending" }]);',
          "const snapshot = {",
          "  path: process.env.OPENCLAW_CONFIG_PATH,",
          "  exists: true,",
          "  raw: JSON.stringify(sourceConfig),",
          "  parsed: structuredClone(sourceConfig),",
          "  authoredConfig: structuredClone(sourceConfig),",
          "  sourceConfig,",
          "  sourceConfigBeforeMigrations: structuredClone(sourceConfig),",
          "  resolved: structuredClone(sourceConfig),",
          "  runtimeConfig: structuredClone(sourceConfig),",
          "  config: structuredClone(sourceConfig),",
          "  valid: false,",
          '  issues: [{ path: "agents.list", message: "agents.list moved to keyed agents.entries" }],',
          "  warnings: [],",
          "  legacyIssues: [],",
          "  includedPaths: [],",
          "};",
          "const result = await withPluginGenerationSourceCustody(() => planAutomaticConfigRepair(snapshot));",
          "console.log(JSON.stringify({",
          "  ok: Boolean(result),",
          "  hasEntries: Boolean(result?.writeConfig?.agents?.entries?.main),",
          '  preservedPlugin: result?.writeConfig?.plugins?.entries?.["demo-provider-plugin"]?.enabled === true,',
          "}));",
        ].join("\n"),
      );

      const env = baseLiveEnv(root, stateDir, configPath);

      const unpatched = spawnSync(process.execPath, [runnerScript], {
        env,
        encoding: "utf8",
        timeout: 45_000,
      });
      expect(unpatched.error).toBeUndefined();
      expect(unpatched.status).not.toBe(0);
      expect(unpatched.stderr).toContain("Doctor source must be prepared before loading");

      const { env: armedEnv, armed } = resolveDoctorCompatEnv({ env });
      expect(armed).toBe(true);
      const patched = spawnSync(process.execPath, [runnerScript], {
        env: armedEnv,
        encoding: "utf8",
        timeout: 45_000,
      });
      expect(patched.error).toBeUndefined();
      expect(patched.status, patched.stderr).toBe(0);
      expect(JSON.parse(patched.stdout.trim())).toEqual({
        ok: true,
        hasEntries: true,
        preservedPlugin: true,
      });
    },
  );

  it(
    "runs real openclaw doctor --fix --yes cleanly with the armed hook and fails fast on broken contracts",
    { timeout: kTestTimeoutMs },
    () => {
      // 1. Valid plugin contract + legacy agents.list migrates cleanly under armed hook.
      const validRoot = mkTemp("alphaclaw-live-doctor-compat-valid-");
      const validState = path.join(validRoot, ".openclaw");
      fs.mkdirSync(validState, { recursive: true, mode: 0o700 });
      const validConfig = path.join(validState, "openclaw.json");
      writeDoctorPlugin(validState, { id: "demo-valid-plugin", validContract: true });
      fs.writeFileSync(
        validConfig,
        JSON.stringify(
          {
            meta: { lastTouchedVersion: "2026.10.2" },
            agents: { list: [{ id: "main", default: true }] },
            plugins: { entries: { "demo-valid-plugin": { enabled: true } } },
          },
          null,
          2,
        ),
      );

      const validEnv = baseLiveEnv(validRoot, validState, validConfig);
      const { env: armedValidEnv, armed } = resolveDoctorCompatEnv({ env: validEnv });
      expect(armed).toBe(true);

      const validRun = spawnSync("openclaw", ["doctor", "--fix", "--yes"], {
        env: armedValidEnv,
        encoding: "utf8",
        timeout: 60_000,
      });
      expect(validRun.error).toBeUndefined();
      expect(validRun.status, validRun.stderr).toBe(0);
      const repaired = JSON.parse(fs.readFileSync(validConfig, "utf8"));
      expect(repaired.agents?.entries?.main).toBeTruthy();
      expect(repaired.plugins?.entries?.["demo-valid-plugin"]?.enabled).toBe(true);

      // 2. Broken plugin contract fails fast instead of hanging in withPreparedPluginSetupRead.
      const brokenRoot = mkTemp("alphaclaw-live-doctor-compat-broken-");
      const brokenState = path.join(brokenRoot, ".openclaw");
      fs.mkdirSync(brokenState, { recursive: true, mode: 0o700 });
      const brokenConfig = path.join(brokenState, "openclaw.json");
      writeDoctorPlugin(brokenState, { id: "broken-doctor-plugin", validContract: false });
      fs.writeFileSync(
        brokenConfig,
        JSON.stringify(
          {
            meta: { lastTouchedVersion: "2026.10.2" },
            agents: { list: [{ id: "main", default: true }] },
            plugins: { entries: { "broken-doctor-plugin": { enabled: true } } },
          },
          null,
          2,
        ),
      );

      const brokenEnv = baseLiveEnv(brokenRoot, brokenState, brokenConfig);
      const { env: armedBrokenEnv } = resolveDoctorCompatEnv({ env: brokenEnv });
      const brokenRun = spawnSync("openclaw", ["doctor", "--fix", "--yes"], {
        env: armedBrokenEnv,
        encoding: "utf8",
        timeout: 30_000,
      });
      expect(brokenRun.error).toBeUndefined();
      expect(brokenRun.signal).toBeNull();
      expect(brokenRun.status).not.toBe(0);
      expect(brokenRun.stderr).toContain("broken-doctor-plugin");
      expect(brokenRun.stderr).toContain("repeated preparation request");
    },
  );
});
