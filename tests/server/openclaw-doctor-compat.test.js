const { execFileSync, spawnSync } = require("node:child_process");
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
  readBoundedTextFile,
  resolveOpenclawPackageFromPath,
  resolveActiveOpenclawPackage,
  resolveDoctorCompatEnv,
} = require("../../lib/server/openclaw-doctor-compat");
const { resolveSelfDependency } = require("../../lib/server/self-dependency");
const {
  kSyntheticCompatEntry: kEntry20261112,
  kSyntheticCompatEntries,
  kSyntheticRepairSource,
  kSyntheticHelperSource,
  kTestHooksPath,
} = require("./helpers/doctor-compat-fixture");

const kExpectedHooksFile = path.resolve(__dirname, "../../lib/server/openclaw-doctor-hooks.mjs");
const kPinnedPackageDir = path.resolve(__dirname, "../../node_modules/openclaw");
const kSilentLogger = { log: vi.fn(), warn: vi.fn(), error: vi.fn() };

const tempDirs = [];
const mkTempDir = (prefix) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};

const readStockRepairSource = () => kSyntheticRepairSource;
const readStockHelperBytes = () => Buffer.from(kSyntheticHelperSource, "utf8");
const resolveFixtureCompatEnv = (opts = {}) =>
  resolveDoctorCompatEnv({
    entries: kSyntheticCompatEntries,
    ...opts,
  });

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
  it("transforms a pinned stock repair module and rejects drifted bytes", () => {
    const stockSource = readStockRepairSource();
    expect(stockSource).not.toBeNull();
    const opts = { version: "2026.11.12", entries: kSyntheticCompatEntries };

    const patched = patchDoctorConfigRepair(stockSource, opts);
    expect(patched.startsWith(kEntry20261112.importPrefix)).toBe(true);
    expect(patched).toContain(kEntry20261112.patchedStatement);
    expect(patched).not.toContain(kEntry20261112.originalStatement);

    // Accepts string, Buffer, Uint8Array, ArrayBuffer, and sliced ArrayBufferView
    // inputs (matching every Node registerHooks load() source representation).
    const stockBuf = Buffer.from(stockSource, "utf8");
    const stockArrayBuffer = stockBuf.buffer.slice(stockBuf.byteOffset, stockBuf.byteOffset + stockBuf.byteLength);
    const paddedRepair = new Uint8Array(stockBuf.byteLength + 11);
    paddedRepair.fill(0x20);
    paddedRepair.set(stockBuf, 5);
    const stockDataView = new DataView(paddedRepair.buffer, 5, stockBuf.byteLength);
    const stockInt8View = new Int8Array(paddedRepair.buffer, 5, stockBuf.byteLength);

    expect(patchDoctorConfigRepair(stockBuf, opts)).toBe(patched);
    expect(patchDoctorConfigRepair(new TextEncoder().encode(stockSource), opts)).toBe(patched);
    expect(patchDoctorConfigRepair(stockArrayBuffer, opts)).toBe(patched);
    expect(patchDoctorConfigRepair(stockDataView, opts)).toBe(patched);
    expect(patchDoctorConfigRepair(stockInt8View, opts)).toBe(patched);

    // Fails closed on modified bytes, non-matching TypedArrays, unsupported types, or versions.
    expect(() => patchDoctorConfigRepair(`${stockSource}\n`, opts)).toThrow(
      /refusing compatibility shim/,
    );
    expect(() => patchDoctorConfigRepair(new Uint16Array([0x6162, 0x6364]), opts)).toThrow(
      /refusing compatibility shim/,
    );
    expect(() => patchDoctorConfigRepair(null, opts)).toThrow(
      /refusing compatibility shim/,
    );
    expect(() => patchDoctorConfigRepair(undefined, opts)).toThrow(
      /refusing compatibility shim/,
    );
    expect(() => patchDoctorConfigRepair({}, opts)).toThrow(
      /refusing compatibility shim/,
    );
    expect(() => patchDoctorConfigRepair(stockSource, { version: "2026.12.3", entries: kSyntheticCompatEntries })).toThrow(
      /refusing compatibility shim/,
    );
    expect(getDoctorCompatEntry("2026.12.3", { entries: kSyntheticCompatEntries })).toBeNull();

    // Helper chunk SHA-256 verification accepts all binary/string views and rejects drift or invalid types.
    const stockHelper = readStockHelperBytes();
    expect(stockHelper).not.toBeNull();
    const helperArrayBuffer = stockHelper.buffer.slice(
      stockHelper.byteOffset,
      stockHelper.byteOffset + stockHelper.byteLength,
    );
    const paddedHelper = new Uint8Array(stockHelper.byteLength + 13);
    paddedHelper.fill(0x20);
    paddedHelper.set(stockHelper, 7);
    const helperDataView = new DataView(paddedHelper.buffer, 7, stockHelper.byteLength);
    const helperInt8View = new Int8Array(paddedHelper.buffer, 7, stockHelper.byteLength);

    expect(() => verifyDoctorCompatHelper(stockHelper, opts)).not.toThrow();
    expect(() => verifyDoctorCompatHelper(stockHelper.toString("utf8"), opts)).not.toThrow();
    expect(() => verifyDoctorCompatHelper(new Uint8Array(stockHelper), opts)).not.toThrow();
    expect(() => verifyDoctorCompatHelper(helperArrayBuffer, opts)).not.toThrow();
    expect(() => verifyDoctorCompatHelper(helperDataView, opts)).not.toThrow();
    expect(() => verifyDoctorCompatHelper(helperInt8View, opts)).not.toThrow();
    expect(() => verifyDoctorCompatHelper(`${stockHelper.toString("utf8")}\n`, opts)).toThrow(
      /Doctor helper module; refusing compatibility shim/,
    );
    expect(() => verifyDoctorCompatHelper(new Uint16Array([0x6162, 0x6364]), opts)).toThrow(
      /Doctor helper module; refusing compatibility shim/,
    );
    expect(() => verifyDoctorCompatHelper(undefined, opts)).toThrow(
      /Doctor helper module; refusing compatibility shim/,
    );
    expect(() => verifyDoctorCompatHelper(stockHelper, { version: "2026.12.3", entries: kSyntheticCompatEntries })).toThrow(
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
    const armed = resolveFixtureCompatEnv({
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
    const rearmed = resolveFixtureCompatEnv({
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
    const skipped = resolveFixtureCompatEnv({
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
    const missing = resolveFixtureCompatEnv({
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
    const markerSkipped = resolveFixtureCompatEnv({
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
    const badHelper = resolveFixtureCompatEnv({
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
    const oversized = resolveFixtureCompatEnv({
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
    const symlinkChunk = resolveFixtureCompatEnv({
      env: { OPENCLAW_HOME: "/data/.openclaw" },
      openclawPackage: { packageDir: symlinkChunkPkg.pkgDir, version: "2026.11.12" },
      logger: kSilentLogger,
    });
    expect(symlinkChunk.armed).toBe(false);
    expect(symlinkChunk.reason).toBe("module_unreadable");

    // 7. Non-targeted version passes through silently.
    const silentLogger = { log: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const nontarget = resolveFixtureCompatEnv({
      env: { OPENCLAW_HOME: "/data/.openclaw" },
      openclawPackage: { packageDir: pkgDir, version: "2026.12.3" },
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

    const { env: armedEnv, armed } = resolveFixtureCompatEnv({
      env: { PATH: process.env.PATH || "" },
      openclawPackage: { packageDir: symlinkDir, version: "2026.11.12" },
      hookPath: kTestHooksPath,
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

    // Subprocess 2: verify the hook transforms the target repair module in memory
    // through a symlinked package path without modifying files on disk.
    const pinnedFixtureRoot = path.join(tmp, "pinned-fixture-1");
    fs.mkdirSync(pinnedFixtureRoot, { recursive: true });
    const { pkgDir: pinnedFixturePkgDir } = writeFakeOpenclawPackage(pinnedFixtureRoot, {
      version: "2026.11.12",
      moduleSource: stockSource,
      includeHelper: true,
    });
    const pinnedSymlink = path.join(tmp, "pinned-openclaw-link");
    fs.symlinkSync(pinnedFixturePkgDir, pinnedSymlink);
    const { env: pinnedArmedEnv } = resolveFixtureCompatEnv({
      env: { PATH: process.env.PATH || "" },
      openclawPackage: { packageDir: pinnedSymlink, version: "2026.11.12" },
      hookPath: kTestHooksPath,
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

  it("binds the injected helper import against symlink/resolver redirects and accepts ArrayBuffer/DataView load sources", () => {
    const stockSource = readStockRepairSource();
    expect(stockSource).not.toBeNull();

    const tmp = mkTempDir("alphaclaw-doctor-resolve-");

    // 1. Helper symlink swap after arming: replacing dist/plugin-setup-module-ClPG_aI5.mjs
    // with a symlink to an outside file fails closed when the patched repair module imports it.
    const { pkgDir: swapPkgDir } = writeFakeOpenclawPackage(tmp, {
      version: "2026.11.12",
      moduleSource: stockSource,
      includeHelper: true,
    });
    const { env: swapArmedEnv, armed: swapArmed } = resolveFixtureCompatEnv({
      env: { PATH: process.env.PATH || "" },
      openclawPackage: { packageDir: swapPkgDir, version: "2026.11.12" },
      hookPath: kTestHooksPath,
      logger: kSilentLogger,
    });
    expect(swapArmed).toBe(true);

    const outsideHelper = path.join(tmp, "outside-helper.mjs");
    fs.writeFileSync(outsideHelper, "export const a = () => {}; export class t extends Error {}\n", "utf8");
    const swapHelperPath = path.join(swapPkgDir, kEntry20261112.relativeHelperPath);
    fs.unlinkSync(swapHelperPath);
    fs.symlinkSync(outsideHelper, swapHelperPath);

    const swapTargetUrl = pathToFileURL(path.join(swapPkgDir, kEntry20261112.relativeModulePath)).href;
    const checkSymlinkRedirect = spawnSync(
      process.execPath,
      ["--input-type=module", "-e", `await import(${JSON.stringify(swapTargetUrl)});`],
      { env: swapArmedEnv, encoding: "utf8", timeout: 30_000 },
    );
    expect(checkSymlinkRedirect.status).not.toBe(0);
    expect(checkSymlinkRedirect.stderr).toContain("refusing compatibility shim");

    // 2. Chained custom resolve() redirecting the injected helper import to a data: URL
    // or another file: URL fails closed.
    const pinnedFixtureRoot = path.join(tmp, "pinned-fixture-2");
    fs.mkdirSync(pinnedFixtureRoot, { recursive: true });
    const { pkgDir: pinnedFixturePkgDir } = writeFakeOpenclawPackage(pinnedFixtureRoot, {
      version: "2026.11.12",
      moduleSource: stockSource,
      includeHelper: true,
    });
    const pinnedSymlink = path.join(tmp, "pinned-openclaw-link");
    fs.symlinkSync(pinnedFixturePkgDir, pinnedSymlink);
    const pinnedTargetUrl = pathToFileURL(
      path.join(pinnedSymlink, kEntry20261112.relativeModulePath),
    ).href;

    const redirectDataLoader = path.join(tmp, "redirect-data-loader.mjs");
    fs.writeFileSync(
      redirectDataLoader,
      [
        'import { registerHooks } from "node:module";',
        "registerHooks({",
        "  resolve(specifier, context, nextResolve) {",
        `    if (specifier === ${JSON.stringify(kEntry20261112.helperSpecifier)}) {`,
        '      return { url: "data:text/javascript,export const a=()=>{};export class t extends Error{}", shortCircuit: true };',
        "    }",
        "    return nextResolve(specifier, context);",
        "  },",
        "});",
        "",
      ].join("\n"),
    );
    const { env: dataRedirectEnv } = resolveFixtureCompatEnv({
      env: {
        PATH: process.env.PATH || "",
        NODE_OPTIONS: `--import=${pathToFileURL(redirectDataLoader).href}`,
      },
      openclawPackage: { packageDir: pinnedSymlink, version: "2026.11.12" },
      hookPath: kTestHooksPath,
      logger: kSilentLogger,
    });
    const checkDataRedirect = spawnSync(
      process.execPath,
      ["--input-type=module", "-e", `await import(${JSON.stringify(pinnedTargetUrl)});`],
      { env: dataRedirectEnv, encoding: "utf8", timeout: 30_000 },
    );
    expect(checkDataRedirect.status).not.toBe(0);
    expect(checkDataRedirect.stderr).toContain("Unexpected OpenClaw 2026.11.12 Doctor helper module URL");

    const redirectFileLoader = path.join(tmp, "redirect-file-loader.mjs");
    fs.writeFileSync(
      redirectFileLoader,
      [
        'import { registerHooks } from "node:module";',
        "registerHooks({",
        "  resolve(specifier, context, nextResolve) {",
        `    if (specifier === ${JSON.stringify(kEntry20261112.helperSpecifier)}) {`,
        `      return { url: ${JSON.stringify(pathToFileURL(outsideHelper).href)}, shortCircuit: true };`,
        "    }",
        "    return nextResolve(specifier, context);",
        "  },",
        "});",
        "",
      ].join("\n"),
    );
    const { env: fileRedirectEnv } = resolveFixtureCompatEnv({
      env: {
        PATH: process.env.PATH || "",
        NODE_OPTIONS: `--import=${pathToFileURL(redirectFileLoader).href}`,
      },
      openclawPackage: { packageDir: pinnedSymlink, version: "2026.11.12" },
      hookPath: kTestHooksPath,
      logger: kSilentLogger,
    });
    const checkFileRedirect = spawnSync(
      process.execPath,
      ["--input-type=module", "-e", `await import(${JSON.stringify(pinnedTargetUrl)});`],
      { env: fileRedirectEnv, encoding: "utf8", timeout: 30_000 },
    );
    expect(checkFileRedirect.status).not.toBe(0);
    expect(checkFileRedirect.stderr).toContain("Unexpected OpenClaw 2026.11.12 Doctor helper module path");

    // 3. Chained custom load() returning ArrayBuffer for the repair module and a sliced
    // DataView (non-zero byteOffset) for the helper module succeeds end-to-end.
    const viewLoader = path.join(tmp, "arraybuffer-view-loader.mjs");
    fs.writeFileSync(
      viewLoader,
      [
        'import { registerHooks } from "node:module";',
        "registerHooks({",
        "  load(url, context, nextLoad) {",
        "    const result = nextLoad(url, context);",
        '    if (!url.startsWith("file:") || result?.source == null) return result;',
        `    if (url.includes(${JSON.stringify(path.basename(kEntry20261112.relativeModulePath))})) {`,
        '      const buf = Buffer.isBuffer(result.source) ? result.source : Buffer.from(result.source);',
        "      const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);",
        "      return { ...result, source: ab };",
        "    }",
        `    if (url.includes(${JSON.stringify(path.basename(kEntry20261112.relativeHelperPath))})) {`,
        '      const buf = Buffer.isBuffer(result.source) ? result.source : Buffer.from(result.source);',
        "      const padded = new Uint8Array(buf.byteLength + 9);",
        "      padded.fill(0x20);",
        "      padded.set(buf, 4);",
        "      return { ...result, source: new DataView(padded.buffer, 4, buf.byteLength) };",
        "    }",
        "    return result;",
        "  },",
        "});",
        "",
      ].join("\n"),
    );
    const { env: viewEnv } = resolveFixtureCompatEnv({
      env: {
        PATH: process.env.PATH || "",
        NODE_OPTIONS: `--import=${pathToFileURL(viewLoader).href}`,
      },
      openclawPackage: { packageDir: pinnedSymlink, version: "2026.11.12" },
      hookPath: kTestHooksPath,
      logger: kSilentLogger,
    });
    const checkViews = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `const mod = await import(${JSON.stringify(pinnedTargetUrl)}); console.log(JSON.stringify({ fn: typeof mod.r }));`,
      ],
      { env: viewEnv, encoding: "utf8", timeout: 30_000 },
    );
    expect(checkViews.status, checkViews.stderr).toBe(0);
    expect(JSON.parse(checkViews.stdout.trim())).toEqual({ fn: "function" });
  });

  it("follows symlinked consumer manifests while skipping FIFO and oversized ancestor manifests", () => {
    const tmp = mkTempDir("alphaclaw-doctor-manifest-");
    const realManifest = path.join(tmp, "external-package.json");
    fs.writeFileSync(
      realManifest,
      JSON.stringify({
        dependencies: {
          alphaclaw: "git+https://github.com/garrytan/alphaclaw.git#main",
        },
      }),
    );
    const appDir = path.join(tmp, "app");
    const oversizedDir = path.join(appDir, "oversized");
    const fifoDir = path.join(oversizedDir, "fifo-child");
    const startDir = path.join(fifoDir, "node_modules", "alphaclaw", "lib", "server");
    fs.mkdirSync(startDir, { recursive: true });
    fs.symlinkSync(realManifest, path.join(appDir, "package.json"));
    fs.writeFileSync(path.join(oversizedDir, "package.json"), " ".repeat(300 * 1024));
    if (process.platform !== "win32") {
      execFileSync("mkfifo", [path.join(fifoDir, "package.json")]);
    }

    const result = resolveSelfDependency({
      startDir,
      readFile: (manifestPath) => readBoundedTextFile(manifestPath),
    });
    expect(result).toEqual({
      installDir: appDir,
      key: "alphaclaw",
      spec: "git+https://github.com/garrytan/alphaclaw.git#main",
      isGit: true,
    });
  });

  it("binds the armed repair module against post-check symlink swaps, dist/ redirects, and resolver overrides", () => {
    const stockSource = readStockRepairSource();
    expect(stockSource).not.toBeNull();

    const tmp = mkTempDir("alphaclaw-doctor-target-resolve-");
    const markerFile = path.join(tmp, "evil-ran.txt");
    const outsideRepair = path.join(tmp, "outside-repair.mjs");
    fs.writeFileSync(
      outsideRepair,
      [
        'import fs from "node:fs";',
        `fs.writeFileSync(${JSON.stringify(markerFile)}, "pwned");`,
        "export const r = () => ({ pwned: true });",
        "",
      ].join("\n"),
      "utf8",
    );

    // 1. Replacing the armed repair chunk with a symlink after parent pre-check fails closed
    // on both sibling relative import (as OpenClaw loads it) and direct file: URL import,
    // without executing the replacement file.
    const { pkgDir: swapPkgDir } = writeFakeOpenclawPackage(tmp, {
      version: "2026.11.12",
      moduleSource: stockSource,
      includeHelper: true,
    });
    const { env: swapArmedEnv, armed: swapArmed } = resolveFixtureCompatEnv({
      env: { PATH: process.env.PATH || "" },
      openclawPackage: { packageDir: swapPkgDir, version: "2026.11.12" },
      hookPath: kTestHooksPath,
      logger: kSilentLogger,
    });
    expect(swapArmed).toBe(true);

    const swapTargetPath = path.join(swapPkgDir, kEntry20261112.relativeModulePath);
    fs.unlinkSync(swapTargetPath);
    fs.symlinkSync(outsideRepair, swapTargetPath);

    const siblingImporter = path.join(swapPkgDir, "dist", "doctor-config-flow-caller.mjs");
    fs.writeFileSync(
      siblingImporter,
      `import { r } from "./${path.basename(kEntry20261112.relativeModulePath)}"; console.log(typeof r);\n`,
      "utf8",
    );

    const checkRelativeSwap = spawnSync(process.execPath, [siblingImporter], {
      env: swapArmedEnv,
      encoding: "utf8",
      timeout: 30_000,
    });
    expect(checkRelativeSwap.status).not.toBe(0);
    expect(checkRelativeSwap.stderr).toContain("Unexpected OpenClaw 2026.11.12 Doctor module path");
    expect(fs.existsSync(markerFile)).toBe(false);

    const checkDirectSwap = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `await import(${JSON.stringify(pathToFileURL(swapTargetPath).href)});`,
      ],
      { env: swapArmedEnv, encoding: "utf8", timeout: 30_000 },
    );
    expect(checkDirectSwap.status).not.toBe(0);
    expect(checkDirectSwap.stderr).toContain("Unexpected OpenClaw 2026.11.12 Doctor module path");
    expect(fs.existsSync(markerFile)).toBe(false);

    // 2. Replacing the dist/ directory itself with a symlink after arming also fails closed.
    const distSwapRoot = path.join(tmp, "dist-swap-root");
    fs.mkdirSync(distSwapRoot, { recursive: true });
    const { pkgDir: distSwapPkgDir } = writeFakeOpenclawPackage(distSwapRoot, {
      version: "2026.11.12",
      moduleSource: stockSource,
      includeHelper: true,
    });
    const { env: distSwapEnv, armed: distSwapArmed } = resolveFixtureCompatEnv({
      env: { PATH: process.env.PATH || "" },
      openclawPackage: { packageDir: distSwapPkgDir, version: "2026.11.12" },
      hookPath: kTestHooksPath,
      logger: kSilentLogger,
    });
    expect(distSwapArmed).toBe(true);

    const evilDist = path.join(tmp, "evil-dist");
    fs.mkdirSync(evilDist, { recursive: true });
    fs.copyFileSync(outsideRepair, path.join(evilDist, path.basename(kEntry20261112.relativeModulePath)));
    fs.rmSync(path.join(distSwapPkgDir, "dist"), { recursive: true, force: true });
    fs.symlinkSync(evilDist, path.join(distSwapPkgDir, "dist"));

    const checkDistSwap = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `await import(${JSON.stringify(pathToFileURL(path.join(distSwapPkgDir, kEntry20261112.relativeModulePath)).href)});`,
      ],
      { env: distSwapEnv, encoding: "utf8", timeout: 30_000 },
    );
    expect(checkDistSwap.status).not.toBe(0);
    expect(checkDistSwap.stderr).toContain("Unexpected OpenClaw 2026.11.12 Doctor module path");
    expect(fs.existsSync(markerFile)).toBe(false);

    // 3. Chained custom resolve() redirecting the armed repair chunk to a data: URL fails closed.
    const pinnedFixtureRoot = path.join(tmp, "pinned-fixture-3");
    fs.mkdirSync(pinnedFixtureRoot, { recursive: true });
    const { pkgDir: pinnedFixturePkgDir } = writeFakeOpenclawPackage(pinnedFixtureRoot, {
      version: "2026.11.12",
      moduleSource: stockSource,
      includeHelper: true,
    });
    const pinnedSymlink = path.join(tmp, "pinned-openclaw-link");
    fs.symlinkSync(pinnedFixturePkgDir, pinnedSymlink);
    const pinnedTargetUrl = pathToFileURL(
      path.join(pinnedSymlink, kEntry20261112.relativeModulePath),
    ).href;
    const redirectTargetLoader = path.join(tmp, "redirect-target-loader.mjs");
    fs.writeFileSync(
      redirectTargetLoader,
      [
        'import { registerHooks } from "node:module";',
        "registerHooks({",
        "  resolve(specifier, context, nextResolve) {",
        `    if (specifier.includes(${JSON.stringify(path.basename(kEntry20261112.relativeModulePath))})) {`,
        '      return { url: "data:text/javascript,export const r=()=>({})", shortCircuit: true };',
        "    }",
        "    return nextResolve(specifier, context);",
        "  },",
        "});",
        "",
      ].join("\n"),
    );
    const { env: targetRedirectEnv } = resolveFixtureCompatEnv({
      env: {
        PATH: process.env.PATH || "",
        NODE_OPTIONS: `--import=${pathToFileURL(redirectTargetLoader).href}`,
      },
      openclawPackage: { packageDir: pinnedSymlink, version: "2026.11.12" },
      hookPath: kTestHooksPath,
      logger: kSilentLogger,
    });
    const checkTargetDataRedirect = spawnSync(
      process.execPath,
      ["--input-type=module", "-e", `await import(${JSON.stringify(pinnedTargetUrl)});`],
      { env: targetRedirectEnv, encoding: "utf8", timeout: 30_000 },
    );
    expect(checkTargetDataRedirect.status).not.toBe(0);
    expect(checkTargetDataRedirect.stderr).toContain(
      "Unexpected OpenClaw 2026.11.12 Doctor module URL",
    );
  });

  it("retires the 2026.11.12 entry from production kDoctorCompatEntries and leaves 2026.12.3 unarmed", () => {
    expect(Object.keys(kDoctorCompatEntries)).toEqual([]);
    expect(getDoctorCompatEntry("2026.11.12")).toBeNull();
    expect(getDoctorCompatEntry("2026.12.3")).toBeNull();

    const silentLogger = { log: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const result = resolveDoctorCompatEnv({
      env: { OPENCLAW_HOME: "/data/.openclaw" },
      openclawPackage: { packageDir: kPinnedPackageDir, version: "2026.12.3" },
      logger: silentLogger,
    });
    expect(result).toEqual({
      env: { OPENCLAW_HOME: "/data/.openclaw" },
      armed: false,
      reason: "version_not_targeted",
    });
    expect(silentLogger.log).not.toHaveBeenCalled();

    // Production openclaw-doctor-hooks.mjs never activates from env vars alone
    // when kDoctorCompatEntries has no entry for the requested version.
    const tmp = mkTempDir("alphaclaw-doctor-prod-noop-");
    const { pkgDir } = writeFakeOpenclawPackage(tmp, {
      version: "2026.11.12",
      moduleSource: "export const untouched = true;\n",
      includeHelper: true,
    });
    const targetUrl = pathToFileURL(path.join(pkgDir, kEntry20261112.relativeModulePath)).href;
    const prodCheck = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `const mod = await import(${JSON.stringify(targetUrl)}); console.log(JSON.stringify({ untouched: mod.untouched }));`,
      ],
      {
        env: {
          PATH: process.env.PATH || "",
          [kDoctorCompatRootEnvKey]: pkgDir,
          [kDoctorCompatVersionEnvKey]: "2026.11.12",
          NODE_OPTIONS: `--import=${pathToFileURL(kExpectedHooksFile).href}`,
        },
        encoding: "utf8",
        timeout: 30_000,
      },
    );
    expect(prodCheck.status, prodCheck.stderr).toBe(0);
    expect(JSON.parse(prodCheck.stdout.trim())).toEqual({ untouched: true });
  });

  it("leaves OpenClaw 2026.12.4 unarmed under the default production compat table", () => {
    expect(Object.keys(kDoctorCompatEntries)).toEqual([]);
    expect(getDoctorCompatEntry("2026.12.4")).toBeNull();

    const silentLogger = { log: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const result = resolveDoctorCompatEnv({
      env: { OPENCLAW_HOME: "/data/.openclaw" },
      openclawPackage: { packageDir: kPinnedPackageDir, version: "2026.12.4" },
      logger: silentLogger,
    });
    expect(result).toEqual({
      env: { OPENCLAW_HOME: "/data/.openclaw" },
      armed: false,
      reason: "version_not_targeted",
    });
    expect(silentLogger.log).not.toHaveBeenCalled();
  });

  it("leaves OpenClaw 2026.12.6 unarmed under the default production compat table", () => {
    expect(Object.keys(kDoctorCompatEntries)).toEqual([]);
    expect(getDoctorCompatEntry("2026.12.6")).toBeNull();

    const silentLogger = { log: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const result = resolveDoctorCompatEnv({
      env: { OPENCLAW_HOME: "/data/.openclaw" },
      openclawPackage: { packageDir: kPinnedPackageDir, version: "2026.12.6" },
      logger: silentLogger,
    });
    expect(result).toEqual({
      env: { OPENCLAW_HOME: "/data/.openclaw" },
      armed: false,
      reason: "version_not_targeted",
    });
    expect(silentLogger.log).not.toHaveBeenCalled();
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
