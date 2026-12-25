// LIVE TIER — verifies that OpenClaw #203442 stays fixed upstream on the REAL
// pinned OpenClaw 2026.12.3+ package installed in node_modules without arming
// AlphaClaw's retired Doctor compat shim:
//   1. Confirms resolveDoctorCompatEnv leaves pinned 2026.12.3 unarmed and
//      verifies stock planAutomaticConfigRepair prepares deferred plugin
//      Doctor contracts without throwing PluginSetupPreparationRequiredError
//      while preserving all migrated config keys.
//   2. Installs a real archive-packaged third-party Doctor-contract plugin via
//      `openclaw plugins install` and runs unarmed `openclaw doctor --fix --yes`
//      across a retired agents.list migration, then verifies a broken plugin
//      Doctor contract fails fast instead of hanging.

const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const liveHelpers = require("./live-helpers");
const { resolveDoctorCompatEnv, getDoctorCompatEntry } = require("../../lib/server/openclaw-doctor-compat");

const { kLiveEnabled, mkTemp, repoBinDir, scrubTestRunnerEnv } = liveHelpers;
const describeLive = kLiveEnabled ? describe : describe.skip;

const kTestTimeoutMs = 120_000;

const writeDoctorPluginFiles = (pluginDir, { id, validContract = true, providers = [] }) => {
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
        ...(providers.length > 0 ? { providers } : {}),
        configSchema: { type: "object", additionalProperties: false, properties: {} },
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

const writeDoctorPlugin = (stateDir, opts) =>
  writeDoctorPluginFiles(path.join(stateDir, "extensions", opts.id), opts);

// Resolve a named export from OpenClaw's bundled dist/ chunks by inspecting
// export lists: prefers facade chunks exporting the canonical name directly
// and falls back to mangled aliases (e.g. `localName as c`).
const findDistExport = (distDir, prefix, symbol) => {
  const candidates = fs
    .readdirSync(distDir)
    .filter((name) => name.startsWith(prefix) && name.endsWith(".mjs"))
    .sort();
  let aliasFallback = null;
  for (const filename of candidates) {
    const filePath = path.join(distDir, filename);
    const src = fs.readFileSync(filePath, "utf8");
    for (const match of src.matchAll(/export\s*\{([^}]+)\}/g)) {
      for (const rawItem of match[1].split(",")) {
        const item = rawItem.trim();
        if (!item) continue;
        const asMatch = item.match(/^([A-Za-z0-9_$]+)\s+as\s+([A-Za-z0-9_$]+)$/);
        const localName = asMatch ? asMatch[1] : item;
        const exportName = asMatch ? asMatch[2] : item;
        if (exportName === symbol) {
          return { file: filePath, exportName };
        }
        if (localName === symbol && !aliasFallback) {
          aliasFallback = { file: filePath, exportName };
        }
      }
    }
  }
  if (aliasFallback) return aliasFallback;
  throw new Error(`Could not resolve export ${symbol} under ${prefix} in ${distDir}`);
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
    "leaves pinned OpenClaw 2026.12.3 unarmed and repairs deferred plugin contracts natively",
    { timeout: kTestTimeoutMs },
    () => {
      const pin = require("../../package.json").dependencies.openclaw;
      expect(getDoctorCompatEntry(pin)).toBeNull();

      const root = mkTemp("alphaclaw-live-doctor-compat-native-");
      const stateDir = path.join(root, ".openclaw");
      fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
      const configPath = path.join(stateDir, "openclaw.json");
      writeDoctorPlugin(stateDir, {
        id: "demo-provider-plugin",
        validContract: true,
        providers: ["demo-old", "demo-new"],
      });

      const distDir = path.resolve(__dirname, "../../node_modules/openclaw/dist");
      const repair = findDistExport(distDir, "automatic-config-repair-", "planAutomaticConfigRepair");
      const custody = findDistExport(
        distDir,
        "plugin-generation-source-lookup-",
        "withPluginGenerationSourceCustody",
      );
      const deferred = findDistExport(
        distDir,
        "deferred-plugin-migration-config-",
        "setDeferredPluginMigrationConfigFacts",
      );

      const runnerScript = path.join(root, "run-plan.mjs");
      fs.writeFileSync(
        runnerScript,
        [
          'import { pathToFileURL } from "node:url";',
          `const repairMod = await import(pathToFileURL(${JSON.stringify(repair.file)}).href);`,
          `const custodyMod = await import(pathToFileURL(${JSON.stringify(custody.file)}).href);`,
          `const deferredMod = await import(pathToFileURL(${JSON.stringify(deferred.file)}).href);`,
          `const planAutomaticConfigRepair = repairMod[${JSON.stringify(repair.exportName)}];`,
          `const withPluginGenerationSourceCustody = custodyMod[${JSON.stringify(custody.exportName)}];`,
          `const setDeferredPluginMigrationConfigFacts = deferredMod[${JSON.stringify(deferred.exportName)}];`,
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
      const { env: childEnv, armed, reason } = resolveDoctorCompatEnv({ env });
      expect(armed).toBe(false);
      expect(reason).toBe("version_not_targeted");

      const run = spawnSync(process.execPath, [runnerScript], {
        env: childEnv,
        encoding: "utf8",
        timeout: 45_000,
      });
      expect(run.error).toBeUndefined();
      expect(run.status, run.stderr).toBe(0);
      expect(JSON.parse(run.stdout.trim())).toEqual({
        ok: true,
        hasEntries: true,
        preservedPlugin: true,
      });
    },
  );

  it(
    "runs real openclaw doctor --fix --yes unarmed with an installed plugin and names a broken contract without hanging",
    { timeout: kTestTimeoutMs },
    () => {
      // 1. Archive-installed third-party plugin with a valid Doctor contract + legacy agents.list
      // migrates cleanly without arming any compatibility hook.
      const validRoot = mkTemp("alphaclaw-live-doctor-compat-valid-");
      const validState = path.join(validRoot, ".openclaw");
      fs.mkdirSync(validState, { recursive: true, mode: 0o700 });
      const validConfig = path.join(validState, "openclaw.json");
      fs.writeFileSync(
        validConfig,
        JSON.stringify(
          {
            meta: { lastTouchedVersion: "2026.11.12" },
            agents: { entries: { main: { workspace: path.join(validState, "workspace") } } },
          },
          null,
          2,
        ),
      );

      const pkgSrc = path.join(validRoot, "demo-valid-plugin-src");
      writeDoctorPluginFiles(pkgSrc, {
        id: "demo-valid-plugin",
        validContract: true,
        providers: ["demo-old", "demo-new"],
      });
      const packed = spawnSync("npm", ["pack", "--pack-destination", validRoot], {
        cwd: pkgSrc,
        encoding: "utf8",
        timeout: 30_000,
      });
      expect(packed.status, packed.stderr).toBe(0);
      const tgzName = packed.stdout.trim().split("\n").pop();
      const tgzPath = path.join(validRoot, tgzName);

      const validEnv = baseLiveEnv(validRoot, validState, validConfig);
      const installRun = spawnSync(
        "openclaw",
        ["plugins", "install", "--force", "--accept-capabilities", tgzPath],
        {
          env: validEnv,
          encoding: "utf8",
          timeout: 60_000,
        },
      );
      expect(installRun.error).toBeUndefined();
      expect(installRun.status, installRun.stderr).toBe(0);

      const cfgAfterInstall = JSON.parse(fs.readFileSync(validConfig, "utf8"));
      cfgAfterInstall.meta = { lastTouchedVersion: "2026.10.2" };
      cfgAfterInstall.agents = { list: [{ id: "main", default: true }] };
      fs.writeFileSync(validConfig, JSON.stringify(cfgAfterInstall, null, 2));

      const { env: unarmedValidEnv, armed } = resolveDoctorCompatEnv({ env: validEnv });
      expect(armed).toBe(false);

      const validRun = spawnSync("openclaw", ["doctor", "--fix", "--yes"], {
        env: unarmedValidEnv,
        encoding: "utf8",
        timeout: 170_000,
      });
      expect(validRun.error).toBeUndefined();
      expect(validRun.status, validRun.stderr).toBe(0);
      const repaired = JSON.parse(fs.readFileSync(validConfig, "utf8"));
      expect(repaired.agents?.entries?.main).toBeTruthy();
      expect(repaired.plugins?.entries?.["demo-valid-plugin"]?.enabled).toBe(true);

      // 2. A broken plugin contract installed through the same archive path is
      // named with its error instead of hanging when unarmed. OpenClaw 2026.12.21
      // finishes the other repairs and exits 0; 2026.12.4 failed the whole run.
      const brokenRoot = mkTemp("alphaclaw-live-doctor-compat-broken-");
      const brokenState = path.join(brokenRoot, ".openclaw");
      fs.mkdirSync(brokenState, { recursive: true, mode: 0o700 });
      const brokenConfig = path.join(brokenState, "openclaw.json");
      fs.writeFileSync(
        brokenConfig,
        JSON.stringify(
          {
            meta: { lastTouchedVersion: "2026.12.3" },
            agents: { entries: { main: {} } },
          },
          null,
          2,
        ),
      );
      const brokenPkgSrc = path.join(brokenRoot, "broken-doctor-plugin-src");
      writeDoctorPluginFiles(brokenPkgSrc, {
        id: "broken-doctor-plugin",
        validContract: false,
      });
      const brokenPacked = spawnSync("npm", ["pack", "--pack-destination", brokenRoot], {
        cwd: brokenPkgSrc,
        encoding: "utf8",
        timeout: 30_000,
      });
      expect(brokenPacked.status, brokenPacked.stderr).toBe(0);
      const brokenTgzPath = path.join(brokenRoot, brokenPacked.stdout.trim().split("\n").pop());

      const brokenEnv = baseLiveEnv(brokenRoot, brokenState, brokenConfig);
      const brokenInstall = spawnSync(
        "openclaw",
        ["plugins", "install", "--force", "--accept-capabilities", brokenTgzPath],
        {
          env: brokenEnv,
          encoding: "utf8",
          timeout: 60_000,
        },
      );
      expect(brokenInstall.error).toBeUndefined();
      expect(brokenInstall.status, brokenInstall.stderr).toBe(0);

      const brokenCfgAfterInstall = JSON.parse(fs.readFileSync(brokenConfig, "utf8"));
      brokenCfgAfterInstall.meta = { lastTouchedVersion: "2026.10.2" };
      brokenCfgAfterInstall.agents = { list: [{ id: "main", default: true }] };
      fs.writeFileSync(brokenConfig, JSON.stringify(brokenCfgAfterInstall, null, 2));

      const { env: unarmedBrokenEnv, armed: brokenArmed } = resolveDoctorCompatEnv({
        env: brokenEnv,
      });
      expect(brokenArmed).toBe(false);
      const brokenRun = spawnSync("openclaw", ["doctor", "--fix", "--yes"], {
        env: unarmedBrokenEnv,
        encoding: "utf8",
        timeout: 170_000,
      });
      expect(brokenRun.error).toBeUndefined();
      expect(brokenRun.signal).toBeNull();
      expect(brokenRun.status, brokenRun.stderr).toBe(0);
      const brokenRepaired = JSON.parse(fs.readFileSync(brokenConfig, "utf8"));
      expect(brokenRepaired.agents?.entries?.main).toBeTruthy();
      expect(brokenRepaired.agents?.list).toBeUndefined();
      const brokenOutput = `${brokenRun.stderr || ""}\n${brokenRun.stdout || ""}`;
      expect(brokenOutput).toMatch(/failed to load doctor contract for broken-doctor-plugin/);
      expect(brokenOutput).toContain("intentional broken doctor contract");
    },
  );
});
