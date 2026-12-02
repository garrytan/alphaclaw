const { spawnSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const {
  kDoctorCompatEntries,
  kDoctorCompatRootEnvKey,
  kDoctorCompatVersionEnvKey,
  kDoctorHooksPath,
  kPackageOverrideMarkerName,
  getDoctorCompatEntry,
  patchDoctorConfigRepair,
  verifyDoctorCompatHelper,
  resolveOpenclawPackageFromPath,
  resolveActiveOpenclawPackage,
  resolveDoctorCompatEnv,
} = require("../../lib/server/openclaw-doctor-compat");

const kEntry20261112 = kDoctorCompatEntries["2026.11.12"];
const kExpectedHooksFile = path.resolve(__dirname, "../../lib/server/openclaw-doctor-hooks.mjs");
const kPinnedPackageDir = path.resolve(__dirname, "../../node_modules/openclaw");
const kSilentLogger = { log: vi.fn(), warn: vi.fn(), error: vi.fn() };

const tempDirs = [];
const mkTempDir = (prefix) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};

const readStockRepairSource = () => {
  const pkgPath = path.join(kPinnedPackageDir, "package.json");
  if (!fs.existsSync(pkgPath)) return null;
  const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
  if (pkg?.version !== "2026.11.12") return null;
  const modulePath = path.join(kPinnedPackageDir, kEntry20261112.relativeModulePath);
  if (!fs.existsSync(modulePath)) return null;
  const source = fs.readFileSync(modulePath, "utf8");
  const digest = createHash("sha256").update(source).digest("hex");
  return digest === kEntry20261112.sourceSha256 ? source : null;
};

const readStockHelperBytes = () => {
  const helperPath = path.join(kPinnedPackageDir, kEntry20261112.relativeHelperPath);
  if (!fs.existsSync(helperPath)) return null;
  const bytes = fs.readFileSync(helperPath);
  const digest = createHash("sha256").update(bytes).digest("hex");
  return digest === kEntry20261112.helperSha256 ? bytes : null;
};

const writeFakeOpenclawPackage = (
  rootDir,
  {
    version = "2026.11.12",
    moduleSource = null,
    includeHelper = true,
    helperSource = undefined,
    customMarker = null,
  } = {},
) => {
  const pkgDir = path.join(rootDir, "node_modules", "openclaw");
  fs.mkdirSync(path.join(pkgDir, "dist"), { recursive: true });
  fs.writeFileSync(
    path.join(pkgDir, "package.json"),
    JSON.stringify({ name: "openclaw", version, bin: { openclaw: "openclaw.mjs" } }, null, 2),
  );
  fs.writeFileSync(path.join(pkgDir, "openclaw.mjs"), "#!/usr/bin/env node\n", { mode: 0o755 });
  const binDir = path.join(rootDir, "node_modules", ".bin");
  fs.mkdirSync(binDir, { recursive: true });
  fs.symlinkSync(path.join("..", "openclaw", "openclaw.mjs"), path.join(binDir, "openclaw"));

  if (moduleSource !== null) {
    fs.writeFileSync(path.join(pkgDir, kEntry20261112.relativeModulePath), moduleSource, "utf8");
  }
  if (includeHelper) {
    const resolvedHelper = helperSource !== undefined ? helperSource : readStockHelperBytes();
    if (resolvedHelper == null) {
      throw new Error("Stock OpenClaw helper chunk not available in node_modules/openclaw");
    }
    fs.writeFileSync(path.join(pkgDir, kEntry20261112.relativeHelperPath), resolvedHelper);
  }
  if (customMarker !== null) {
    fs.writeFileSync(
      path.join(pkgDir, kPackageOverrideMarkerName),
      typeof customMarker === "string" ? customMarker : JSON.stringify(customMarker),
      "utf8",
    );
  }
  return { pkgDir, binDir };
};

afterEach(() => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
});

describe("server/openclaw-doctor-compat", () => {
  it("transforms the pinned stock OpenClaw 2026.11.12 repair module and rejects drifted bytes", () => {
    const stockSource = readStockRepairSource();
    expect(stockSource).not.toBeNull();

    const patched = patchDoctorConfigRepair(stockSource, { version: "2026.11.12" });
    expect(patched.startsWith(kEntry20261112.importPrefix)).toBe(true);
    expect(patched).toContain(kEntry20261112.patchedStatement);
    expect(patched).not.toContain(kEntry20261112.originalStatement);

    // Accepts Buffer and Uint8Array inputs (matching Node registerHooks load() results).
    expect(patchDoctorConfigRepair(Buffer.from(stockSource, "utf8"))).toBe(patched);
    expect(patchDoctorConfigRepair(new TextEncoder().encode(stockSource))).toBe(patched);

    // Fails closed on modified bytes or unsupported versions.
    expect(() => patchDoctorConfigRepair(`${stockSource}\n`, { version: "2026.11.12" })).toThrow(
      /refusing compatibility shim/,
    );
    expect(() => patchDoctorConfigRepair(stockSource, { version: "2026.12.2" })).toThrow(
      /refusing compatibility shim/,
    );
    expect(getDoctorCompatEntry("2026.12.2")).toBeNull();

    // Helper chunk SHA-256 verification accepts stock bytes and rejects drifted bytes.
    const stockHelper = readStockHelperBytes();
    expect(stockHelper).not.toBeNull();
    expect(() => verifyDoctorCompatHelper(stockHelper, { version: "2026.11.12" })).not.toThrow();
    expect(() => verifyDoctorCompatHelper(stockHelper.toString("utf8"), { version: "2026.11.12" })).not.toThrow();
    expect(() => verifyDoctorCompatHelper(new Uint8Array(stockHelper), { version: "2026.11.12" })).not.toThrow();
    expect(() => verifyDoctorCompatHelper(`${stockHelper.toString("utf8")}\n`, { version: "2026.11.12" })).toThrow(
      /Doctor helper module; refusing compatibility shim/,
    );
    expect(() => verifyDoctorCompatHelper(stockHelper, { version: "2026.12.2" })).toThrow(
      /Doctor helper module; refusing compatibility shim/,
    );
  });

  it("retries unprepared plugin contracts without losing config keys and fails fast on broken contracts", async () => {
    class PluginSetupPreparationRequiredError extends Error {
      constructor(record, source, rootDir, stateOperations) {
        super(`Plugin ${record.id} Doctor source must be prepared before loading`);
        this.record = record;
        this.source = source;
        this.rootDir = rootDir;
        this.stateOperations = stateOperations;
      }
    }

    const runPatchedStatement = async ({
      t = true,
      u,
      e,
      withPluginContracts,
      withPreparedPluginSetupRead,
      restoreDoctorConfigEnvRefs,
      prepareDoctorConfigReferenceSource,
    }) => {
      const fn = new Function(
        "t",
        "u",
        "e",
        "withPluginContracts",
        "__alphaclawPreparedRead",
        "__alphaclawPrepErr",
        "restoreDoctorConfigEnvRefs",
        "prepareDoctorConfigReferenceSource",
        `return (async () => { ${kEntry20261112.patchedStatement} return d; })();`,
      );
      return fn(
        t,
        u,
        e,
        withPluginContracts,
        withPreparedPluginSetupRead,
        PluginSetupPreparationRequiredError,
        restoreDoctorConfigEnvRefs,
        prepareDoctorConfigReferenceSource,
      );
    };

    // Case 1: Two unprepared npm plugins require preparation on successive passes;
    // both get prepared and every migrated config key + env ref is preserved (d58bcf8de6).
    const prepared = new Set();
    let inPluginContracts = false;
    let contractScopeCalls = 0;
    let restoreCalls = 0;

    const withPreparedPluginSetupRead = async (read) => {
      for (;;) {
        try {
          return await read();
        } catch (err) {
          if (!(err instanceof PluginSetupPreparationRequiredError)) throw err;
          if (!err.record?.broken) {
            prepared.add(err.record.id);
          }
        }
      }
    };

    const withPluginContracts = async (fn) => {
      contractScopeCalls += 1;
      inPluginContracts = true;
      try {
        return await fn();
      } finally {
        inPluginContracts = false;
      }
    };

    const migratedConfig = {
      agents: { entries: { main: { model: "openai/gpt-5" } } },
      plugins: {
        entries: {
          "plugin-a": { enabled: true, config: { apiKey: "literal-resolved" } },
          "plugin-b": { enabled: true, config: { endpoint: "https://example.invalid" } },
        },
      },
    };
    const snapshot = {
      authoredConfig: {
        plugins: { entries: { "plugin-a": { enabled: true, config: { apiKey: "${PLUGIN_A_KEY}" } } } },
      },
    };

    const restored = await runPatchedStatement({
      t: true,
      u: migratedConfig,
      e: snapshot,
      withPluginContracts,
      withPreparedPluginSetupRead,
      prepareDoctorConfigReferenceSource: (snap) => snap.authoredConfig,
      restoreDoctorConfigEnvRefs: (cfg, refSource) => {
        expect(inPluginContracts).toBe(true);
        restoreCalls += 1;
        if (!prepared.has("plugin-a")) {
          throw new PluginSetupPreparationRequiredError(
            { id: "plugin-a" },
            "/ext/plugin-a/doctor-contract-api.mjs",
            "/ext/plugin-a",
            false,
          );
        }
        if (!prepared.has("plugin-b")) {
          throw new PluginSetupPreparationRequiredError(
            { id: "plugin-b" },
            "/ext/plugin-b/doctor-contract-api.mjs",
            "/ext/plugin-b",
            false,
          );
        }
        return {
          ...cfg,
          plugins: {
            entries: {
              "plugin-a": {
                ...cfg.plugins.entries["plugin-a"],
                config: { apiKey: refSource.plugins.entries["plugin-a"].config.apiKey },
              },
              "plugin-b": cfg.plugins.entries["plugin-b"],
            },
          },
        };
      },
    });

    expect(contractScopeCalls).toBe(1);
    expect(restoreCalls).toBe(3);
    expect(restored).toEqual({
      agents: { entries: { main: { model: "openai/gpt-5" } } },
      plugins: {
        entries: {
          "plugin-a": { enabled: true, config: { apiKey: "${PLUGIN_A_KEY}" } },
          "plugin-b": { enabled: true, config: { endpoint: "https://example.invalid" } },
        },
      },
    });

    // Case 2: Broken plugin contract whose loader is discarded on init throws the same
    // PluginSetupPreparationRequiredError twice; cycle guard breaks out instead of hanging.
    let brokenAttempts = 0;
    await expect(
      runPatchedStatement({
        t: true,
        u: migratedConfig,
        e: snapshot,
        withPluginContracts,
        withPreparedPluginSetupRead,
        prepareDoctorConfigReferenceSource: (snap) => snap.authoredConfig,
        restoreDoctorConfigEnvRefs: () => {
          brokenAttempts += 1;
          throw new PluginSetupPreparationRequiredError(
            { id: "broken-plugin", broken: true },
            "/ext/broken-plugin/doctor-contract-api.mjs",
            "/ext/broken-plugin",
            false,
          );
        },
      }),
    ).rejects.toThrow(
      "Plugin broken-plugin Doctor source must be prepared before loading (repeated preparation request)",
    );
    expect(brokenAttempts).toBe(2);

    // Case 3: Non-preparation errors propagate immediately without retry.
    let fatalAttempts = 0;
    await expect(
      runPatchedStatement({
        t: true,
        u: migratedConfig,
        e: snapshot,
        withPluginContracts,
        withPreparedPluginSetupRead,
        prepareDoctorConfigReferenceSource: (snap) => snap.authoredConfig,
        restoreDoctorConfigEnvRefs: () => {
          fatalAttempts += 1;
          throw new Error("boom");
        },
      }),
    ).rejects.toThrow("boom");
    expect(fatalAttempts).toBe(1);

    // Case 4: When t is falsy, bypasses scopes completely and returns u unchanged.
    const untouched = await runPatchedStatement({
      t: false,
      u: migratedConfig,
      e: snapshot,
      withPluginContracts: () => {
        throw new Error("must not be called");
      },
      withPreparedPluginSetupRead: () => {
        throw new Error("must not be called");
      },
      prepareDoctorConfigReferenceSource: () => {
        throw new Error("must not be called");
      },
      restoreDoctorConfigEnvRefs: () => {
        throw new Error("must not be called");
      },
    });
    expect(untouched).toBe(migratedConfig);
  });

  it("resolves active OpenClaw package from PATH symlinks and falls back cleanly for wrapper scripts", () => {
    const tmp = mkTempDir("alphaclaw-doctor-path-");
    const { pkgDir, binDir } = writeFakeOpenclawPackage(tmp, { version: "2026.11.12" });

    // Symlinked node_modules/.bin/openclaw resolves straight to the package root.
    const resolved = resolveOpenclawPackageFromPath(binDir);
    expect(resolved).toEqual({
      packageDir: fs.realpathSync(pkgDir),
      version: "2026.11.12",
    });

    // A wrapper script outside any openclaw package stops PATH walking and returns null,
    // letting resolveActiveOpenclawPackage fall back to the executing installDir build.
    const wrapperDir = path.join(tmp, "wrapper-bin");
    fs.mkdirSync(wrapperDir, { recursive: true });
    fs.writeFileSync(path.join(wrapperDir, "openclaw"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    expect(resolveOpenclawPackageFromPath(`${wrapperDir}${path.delimiter}${binDir}`)).toBeNull();

    const fallback = resolveActiveOpenclawPackage({
      env: { PATH: `${wrapperDir}${path.delimiter}${binDir}` },
      resolveInstallDir: () => tmp,
    });
    expect(fallback).toEqual({
      packageDir: fs.realpathSync(pkgDir),
      version: "2026.11.12",
    });
  });

  it("arms NODE_OPTIONS only when stock hash matches, preserves existing NODE_OPTIONS, and skips custom builds cleanly", () => {
    const stockSource = readStockRepairSource();
    expect(stockSource).not.toBeNull();

    const tmp = mkTempDir("alphaclaw-doctor-env-");
    const { pkgDir } = writeFakeOpenclawPackage(tmp, {
      version: "2026.11.12",
      moduleSource: stockSource,
      includeHelper: true,
    });

    // 1. Matching stock build arms the hook and preserves existing NODE_OPTIONS without mutating input env.
    const inputEnv = {
      OPENCLAW_HOME: "/data/.openclaw",
      NODE_OPTIONS: "--max-old-space-size=2048",
    };
    const armLogger = { log: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const armed = resolveDoctorCompatEnv({
      env: inputEnv,
      openclawPackage: { packageDir: pkgDir, version: "2026.11.12" },
      logger: armLogger,
    });
    const expectedImport = `--import=${pathToFileURL(fs.realpathSync(kDoctorHooksPath)).href}`;
    expect(armed.armed).toBe(true);
    expect(armed.reason).toBe("armed");
    expect(armed.env[kDoctorCompatRootEnvKey]).toBe(fs.realpathSync(pkgDir));
    expect(armed.env[kDoctorCompatVersionEnvKey]).toBe("2026.11.12");
    expect(armed.env.NODE_OPTIONS).toBe(`--max-old-space-size=2048 ${expectedImport}`);
    expect(armLogger.log).toHaveBeenCalledWith(expect.stringContaining("arming openclaw/openclaw#203442 shim for OpenClaw 2026.11.12"));
    expect(inputEnv).toEqual({
      OPENCLAW_HOME: "/data/.openclaw",
      NODE_OPTIONS: "--max-old-space-size=2048",
    });

    // Idempotent when NODE_OPTIONS already contains our --import flag.
    const rearmed = resolveDoctorCompatEnv({
      env: armed.env,
      openclawPackage: { packageDir: pkgDir, version: "2026.11.12" },
      logger: kSilentLogger,
    });
    expect(rearmed.env.NODE_OPTIONS).toBe(armed.env.NODE_OPTIONS);

    // 2. Custom/rebuilt/patched package (mismatched chunk SHA-256) passes through unmodified with a log note.
    const customTmp = mkTempDir("alphaclaw-doctor-custom-");
    const customPkg = writeFakeOpenclawPackage(customTmp, {
      version: "2026.11.12",
      moduleSource: "// rebuilt or already-patched OpenClaw build\n",
      includeHelper: true,
    });
    const skipLogger = { log: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const skipped = resolveDoctorCompatEnv({
      env: {
        OPENCLAW_HOME: "/data/.openclaw",
        [kDoctorCompatRootEnvKey]: "/stale/root",
        [kDoctorCompatVersionEnvKey]: "2026.11.12",
      },
      openclawPackage: { packageDir: customPkg.pkgDir, version: "2026.11.12" },
      logger: skipLogger,
    });
    expect(skipped.armed).toBe(false);
    expect(skipped.reason).toBe("hash_mismatch");
    expect(skipped.env).toEqual({ OPENCLAW_HOME: "/data/.openclaw" });
    expect(skipLogger.log).toHaveBeenCalledWith(expect.stringContaining("hash mismatch"));

    // 3. Missing helper or target module skips cleanly with a log note.
    const missingTmp = mkTempDir("alphaclaw-doctor-missing-");
    const missingPkg = writeFakeOpenclawPackage(missingTmp, {
      version: "2026.11.12",
      moduleSource: stockSource,
      includeHelper: false,
    });
    const missingLogger = { log: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const missing = resolveDoctorCompatEnv({
      env: { OPENCLAW_HOME: "/data/.openclaw" },
      openclawPackage: { packageDir: missingPkg.pkgDir, version: "2026.11.12" },
      logger: missingLogger,
    });
    expect(missing.armed).toBe(false);
    expect(missing.reason).toBe("module_missing");
    expect(missing.env).toEqual({ OPENCLAW_HOME: "/data/.openclaw" });
    expect(missingLogger.log).toHaveBeenCalledWith(expect.stringContaining("not present"));

    // 4. Custom package marker (.alphaclaw-package.json) skips even if stock chunks match.
    const markerTmp = mkTempDir("alphaclaw-doctor-marker-");
    const markerPkg = writeFakeOpenclawPackage(markerTmp, {
      version: "2026.11.12",
      moduleSource: stockSource,
      includeHelper: true,
      customMarker: { sha256: "a".repeat(64), file: "openclaw-custom.tgz" },
    });
    const markerLogger = { log: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const markerSkipped = resolveDoctorCompatEnv({
      env: { OPENCLAW_HOME: "/data/.openclaw" },
      openclawPackage: { packageDir: markerPkg.pkgDir, version: "2026.11.12" },
      logger: markerLogger,
    });
    expect(markerSkipped.armed).toBe(false);
    expect(markerSkipped.reason).toBe("custom_package");
    expect(markerSkipped.env).toEqual({ OPENCLAW_HOME: "/data/.openclaw" });
    expect(markerLogger.log).toHaveBeenCalledWith(expect.stringContaining(kPackageOverrideMarkerName));

    // 5. Modified helper chunk hash skips even when repair chunk matches stock.
    const badHelperTmp = mkTempDir("alphaclaw-doctor-bad-helper-");
    const badHelperPkg = writeFakeOpenclawPackage(badHelperTmp, {
      version: "2026.11.12",
      moduleSource: stockSource,
      includeHelper: true,
      helperSource: "export const a = () => {}; export class t extends Error {}\n",
    });
    const badHelperLogger = { log: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const badHelper = resolveDoctorCompatEnv({
      env: { OPENCLAW_HOME: "/data/.openclaw" },
      openclawPackage: { packageDir: badHelperPkg.pkgDir, version: "2026.11.12" },
      logger: badHelperLogger,
    });
    expect(badHelper.armed).toBe(false);
    expect(badHelper.reason).toBe("helper_hash_mismatch");
    expect(badHelper.env).toEqual({ OPENCLAW_HOME: "/data/.openclaw" });
    expect(badHelperLogger.log).toHaveBeenCalledWith(expect.stringContaining("helper module hash mismatch"));

    // 6. Oversized repair chunk or symlinked repair chunk is rejected via bounded regular-file read.
    const oversizedTmp = mkTempDir("alphaclaw-doctor-oversized-");
    const oversizedPkg = writeFakeOpenclawPackage(oversizedTmp, {
      version: "2026.11.12",
      moduleSource: "x".repeat(kEntry20261112.sourceBytes + 128),
      includeHelper: true,
    });
    const oversized = resolveDoctorCompatEnv({
      env: { OPENCLAW_HOME: "/data/.openclaw" },
      openclawPackage: { packageDir: oversizedPkg.pkgDir, version: "2026.11.12" },
      logger: kSilentLogger,
    });
    expect(oversized.armed).toBe(false);
    expect(oversized.reason).toBe("hash_mismatch");

    const symlinkChunkTmp = mkTempDir("alphaclaw-doctor-symlink-chunk-");
    const symlinkChunkPkg = writeFakeOpenclawPackage(symlinkChunkTmp, {
      version: "2026.11.12",
      moduleSource: null,
      includeHelper: true,
    });
    const externalFile = path.join(symlinkChunkTmp, "external.mjs");
    fs.writeFileSync(externalFile, stockSource, "utf8");
    fs.symlinkSync(externalFile, path.join(symlinkChunkPkg.pkgDir, kEntry20261112.relativeModulePath));
    const symlinkChunk = resolveDoctorCompatEnv({
      env: { OPENCLAW_HOME: "/data/.openclaw" },
      openclawPackage: { packageDir: symlinkChunkPkg.pkgDir, version: "2026.11.12" },
      logger: kSilentLogger,
    });
    expect(symlinkChunk.armed).toBe(false);
    expect(symlinkChunk.reason).toBe("module_unreadable");

    // 7. Non-targeted version passes through silently.
    const silentLogger = { log: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const nontarget = resolveDoctorCompatEnv({
      env: { OPENCLAW_HOME: "/data/.openclaw" },
      openclawPackage: { packageDir: pkgDir, version: "2026.12.2" },
      logger: silentLogger,
    });
    expect(nontarget.armed).toBe(false);
    expect(nontarget.reason).toBe("version_not_targeted");
    expect(silentLogger.log).not.toHaveBeenCalled();
  });

  it("applies the ESM load hook via NODE_OPTIONS across symlinks and worker_threads and fails closed on tampered bytes", () => {
    const stockSource = readStockRepairSource();
    expect(stockSource).not.toBeNull();

    const tmp = mkTempDir("alphaclaw-doctor-hook-");
    const { pkgDir } = writeFakeOpenclawPackage(tmp, {
      version: "2026.11.12",
      moduleSource: stockSource,
      includeHelper: true,
    });
    const symlinkDir = path.join(tmp, "pkg-link");
    fs.symlinkSync(pkgDir, symlinkDir);

    const { env: armedEnv, armed } = resolveDoctorCompatEnv({
      env: { PATH: process.env.PATH || "" },
      openclawPackage: { packageDir: symlinkDir, version: "2026.11.12" },
      logger: kSilentLogger,
    });
    expect(armed).toBe(true);

    // Subprocess 1: verify worker_threads startup works with NODE_OPTIONS=--import=...
    // (Node Worker inherits NODE_OPTIONS, and our hook must stay worker-safe with zero server side effects).
    const workerEntry = path.join(tmp, "worker-entry.mjs");
    fs.writeFileSync(
      workerEntry,
      'import { parentPort } from "node:worker_threads"; parentPort.postMessage("worker-ok");\n',
    );
    const parentEntry = path.join(tmp, "parent-entry.mjs");
    fs.writeFileSync(
      parentEntry,
      [
        'import { Worker } from "node:worker_threads";',
        `const value = await new Promise((resolve, reject) => { const w = new Worker(${JSON.stringify(workerEntry)}); w.on("message", resolve); w.on("error", reject); });`,
        'console.log(JSON.stringify({ worker: value }));',
        "",
      ].join("\n"),
    );
    const checkWorker = spawnSync(process.execPath, [parentEntry], {
      env: armedEnv,
      encoding: "utf8",
      timeout: 30_000,
    });
    expect(checkWorker.status, checkWorker.stderr).toBe(0);
    expect(JSON.parse(checkWorker.stdout.trim())).toEqual({ worker: "worker-ok" });

    // Subprocess 2: verify the hook transforms the real pinned OpenClaw module in memory
    // through a symlinked package path without modifying files on disk.
    const pinnedSymlink = path.join(tmp, "pinned-openclaw-link");
    fs.symlinkSync(kPinnedPackageDir, pinnedSymlink);
    const { env: pinnedArmedEnv } = resolveDoctorCompatEnv({
      env: { PATH: process.env.PATH || "" },
      openclawPackage: { packageDir: pinnedSymlink, version: "2026.11.12" },
      logger: kSilentLogger,
    });
    const pinnedTargetUrl = pathToFileURL(
      path.join(pinnedSymlink, kEntry20261112.relativeModulePath),
    ).href;
    const checkPinnedLoad = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `const mod = await import(${JSON.stringify(pinnedTargetUrl)}); console.log(JSON.stringify({ fn: typeof mod.r }));`,
      ],
      { env: pinnedArmedEnv, encoding: "utf8", timeout: 30_000 },
    );
    expect(checkPinnedLoad.status, checkPinnedLoad.stderr).toBe(0);
    expect(JSON.parse(checkPinnedLoad.stdout.trim())).toEqual({ fn: "function" });

    // Subprocess 3 (TOCTOU fail-closed): if target module bytes change after arming,
    // importing the target module through the hook fails closed instead of running unpatched.
    fs.writeFileSync(
      path.join(pkgDir, kEntry20261112.relativeModulePath),
      "export const tampered = true;\n",
      "utf8",
    );
    const tamperedUrl = pathToFileURL(path.join(symlinkDir, kEntry20261112.relativeModulePath)).href;
    const checkTampered = spawnSync(
      process.execPath,
      ["--input-type=module", "-e", `await import(${JSON.stringify(tamperedUrl)});`],
      { env: armedEnv, encoding: "utf8", timeout: 30_000 },
    );
    expect(checkTampered.status).not.toBe(0);
    expect(checkTampered.stderr).toContain("refusing compatibility shim");

    // Subprocess 4 (helper TOCTOU fail-closed): if helper module bytes change after arming,
    // importing the helper module through the hook fails closed instead of running mismatched exports.
    fs.writeFileSync(
      path.join(pkgDir, kEntry20261112.relativeHelperPath),
      "export const a = () => {}; export class t extends Error {}\n",
      "utf8",
    );
    const tamperedHelperUrl = pathToFileURL(path.join(symlinkDir, kEntry20261112.relativeHelperPath)).href;
    const checkTamperedHelper = spawnSync(
      process.execPath,
      ["--input-type=module", "-e", `await import(${JSON.stringify(tamperedHelperUrl)});`],
      { env: armedEnv, encoding: "utf8", timeout: 30_000 },
    );
    expect(checkTamperedHelper.status).not.toBe(0);
    expect(checkTamperedHelper.stderr).toContain("Doctor helper module; refusing compatibility shim");
  });

  it("points kDoctorHooksPath at lib/server/openclaw-doctor-hooks.mjs on disk", () => {
    expect(path.resolve(kDoctorHooksPath)).toBe(kExpectedHooksFile);
    expect(fs.existsSync(kExpectedHooksFile)).toBe(true);
  });

  it("never wires the Doctor compat hook into gatewayEnv or gateway launch modules", () => {
    for (const relPath of ["lib/server/gateway-env.js", "lib/server/gateway.js"]) {
      const fullPath = path.resolve(__dirname, "../..", relPath);
      if (!fs.existsSync(fullPath)) continue;
      const text = fs.readFileSync(fullPath, "utf8");
      expect(text).not.toContain("openclaw-doctor-compat");
      expect(text).not.toContain("openclaw-doctor-hooks");
      expect(text).not.toContain(kDoctorCompatRootEnvKey);
      expect(text).not.toContain(kDoctorCompatVersionEnvKey);
    }
  });
});
