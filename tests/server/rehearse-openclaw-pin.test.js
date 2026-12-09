const { execFileSync, spawnSync } = require("child_process");
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { DatabaseSync } = require("node:sqlite");
const tar = require("tar");

const kScriptPath = path.resolve(__dirname, "../../scripts/dev/rehearse-openclaw-pin.mjs");

const sha256File = (filePath) =>
  crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");

const createSqliteDb = (dbPath, userVersion) => {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`PRAGMA user_version = ${userVersion}; CREATE TABLE sentinel (id INTEGER PRIMARY KEY, label TEXT); INSERT INTO sentinel (label) VALUES ('ok');`);
  } finally {
    db.close();
  }
};

const createFakePackageTarball = ({ outDir, fileName, pkgJson, extraFiles = {} }) => {
  const stageDir = fs.mkdtempSync(path.join(outDir, "pkg-stage-"));
  const pkgRoot = path.join(stageDir, "package");
  fs.mkdirSync(pkgRoot, { recursive: true });
  fs.writeFileSync(path.join(pkgRoot, "package.json"), JSON.stringify(pkgJson, null, 2));
  for (const [rel, content] of Object.entries(extraFiles)) {
    const full = path.join(pkgRoot, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
  const tgzPath = path.join(outDir, fileName);
  tar.create(
    {
      sync: true,
      gzip: true,
      file: tgzPath,
      cwd: stageDir,
    },
    ["package"],
  );
  fs.chmodSync(tgzPath, 0o600);
  fs.rmSync(stageDir, { recursive: true, force: true });
  return { path: tgzPath, sha256: sha256File(tgzPath) };
};

const buildFixture = ({
  priorPin = "2026.12.4",
  targetPin = "2026.12.6",
  mode = "one-way",
  stateVersion = 41,
  agentVersion = 43,
  symlinkStateDir = true,
  createSnapshot = true,
  stampTarget = false,
  buildRealTarballs = false,
  externalWorkspace = false,
} = {}) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "alphaclaw-rehearse-pin-"));
  const realStateDir = path.join(root, "real-openclaw-state");
  const stateDir = symlinkStateDir ? path.join(root, ".openclaw") : realStateDir;
  const managedDir = path.join(root, ".alphaclaw");
  const tarballDir = path.join(root, "tarballs");
  const workspaceDir = externalWorkspace
    ? path.join(root, "external-workspace")
    : path.join(realStateDir, "workspace");

  fs.mkdirSync(realStateDir, { recursive: true });
  fs.mkdirSync(managedDir, { recursive: true });
  fs.mkdirSync(tarballDir, { recursive: true });
  fs.mkdirSync(workspaceDir, { recursive: true });
  if (symlinkStateDir) {
    fs.symlinkSync(realStateDir, stateDir);
  }

  createSqliteDb(path.join(realStateDir, "state", "openclaw.sqlite"), stateVersion);
  createSqliteDb(path.join(realStateDir, "agents", "main", "agent", "openclaw-agent.sqlite"), agentVersion);
  createSqliteDb(path.join(realStateDir, "agents", "ops", "agent", "openclaw-agent.sqlite"), agentVersion);

  const openclawConfig = {
    meta: { lastTouchedVersion: stampTarget ? targetPin : priorPin },
    agents: { defaults: { workspace: workspaceDir } },
  };
  const configBytes = Buffer.from(JSON.stringify(openclawConfig, null, 2));
  fs.writeFileSync(path.join(realStateDir, "openclaw.json"), configBytes, { mode: 0o600 });

  fs.writeFileSync(path.join(workspaceDir, "AGENTS.md"), "# Workspace instructions\n");
  fs.writeFileSync(path.join(workspaceDir, "notes.txt"), "continuity marker\n");

  const migrationRecord = {
    completedForVersion: priorPin,
    at: Date.now() - 10_000,
  };
  if (createSnapshot) {
    const snapPath = path.join(managedDir, `openclaw.json.pre-${targetPin}`);
    fs.writeFileSync(snapPath, configBytes, { mode: 0o600 });
    fs.chmodSync(snapPath, 0o600);
    migrationRecord.preUpgradeConfig = {
      path: snapPath,
      fromVersion: priorPin,
      toVersion: targetPin,
      bytes: configBytes.length,
      sha256: crypto.createHash("sha256").update(configBytes).digest("hex"),
      at: Date.now(),
    };
  }
  fs.writeFileSync(
    path.join(managedDir, "openclaw-boot-migration.json"),
    JSON.stringify(migrationRecord, null, 2),
    { mode: 0o600 },
  );

  let priorTarballs = [];
  let targetTarballs = [];
  if (buildRealTarballs) {
    const stockPkg = JSON.parse(
      fs.readFileSync(
        path.resolve(__dirname, "../../node_modules/openclaw/package.json"),
        "utf8",
      ),
    );
    const priorCore = createFakePackageTarball({
      outDir: tarballDir,
      fileName: `openclaw-${priorPin}.tgz`,
      pkgJson: {
        name: "openclaw",
        version: priorPin,
        engines: stockPkg.engines,
        dependencies: stockPkg.dependencies,
        optionalDependencies: stockPkg.optionalDependencies,
        peerDependencies: stockPkg.peerDependencies,
        bundleDependencies: stockPkg.bundleDependencies,
        openclaw: stockPkg.openclaw,
      },
      extraFiles: { "openclaw.mjs": "export default {};\n" },
    });
    const priorCodex = createFakePackageTarball({
      outDir: tarballDir,
      fileName: `codex-${priorPin}.tgz`,
      pkgJson: {
        name: "@openclaw/codex",
        version: priorPin,
        main: "dist/index.js",
        openclaw: { extensions: ["./dist/index.js"] },
      },
      extraFiles: {
        "dist/index.js": "module.exports = {};\n",
        "openclaw.plugin.json": JSON.stringify({ id: "codex" }),
      },
    });
    const targetCore = createFakePackageTarball({
      outDir: tarballDir,
      fileName: `openclaw-${targetPin}.tgz`,
      pkgJson: {
        name: "openclaw",
        version: targetPin,
        engines: stockPkg.engines,
        dependencies: stockPkg.dependencies,
        openclaw: {
          schemaVersions: { state: 42, agent: 45 },
        },
      },
      extraFiles: { "openclaw.mjs": "export default {};\n" },
    });
    const targetCodex = createFakePackageTarball({
      outDir: tarballDir,
      fileName: `codex-${targetPin}.tgz`,
      pkgJson: {
        name: "@openclaw/codex",
        version: targetPin,
        main: "dist/index.js",
        openclaw: { extensions: ["./dist/index.js"] },
      },
      extraFiles: {
        "dist/index.js": "module.exports = {};\n",
        "openclaw.plugin.json": JSON.stringify({ id: "codex" }),
      },
    });
    priorTarballs = [
      { role: "core", ...priorCore },
      { role: "codex", ...priorCodex },
    ];
    targetTarballs = [
      { role: "core", ...targetCore },
      { role: "codex", ...targetCodex },
    ];
  } else {
    const writeStub = (name, content) => {
      const p = path.join(tarballDir, name);
      fs.writeFileSync(p, content, { mode: 0o600 });
      return { path: p, sha256: sha256File(p) };
    };
    priorTarballs = [{ role: "core", ...writeStub(`openclaw-${priorPin}.tgz`, "prior-core-stub") }];
    targetTarballs = [{ role: "core", ...writeStub(`openclaw-${targetPin}.tgz`, "target-core-stub") }];
  }

  return {
    root,
    realStateDir,
    stateDir,
    managedDir,
    tarballDir,
    workspaceDir,
    tuple: {
      priorPin,
      targetPin,
      priorTarballs,
      targetTarballs,
      stateDir,
      managedDir,
      workspaceDir,
      mode,
      expectedSchemas:
        mode === "one-way"
          ? { prior: { state: stateVersion, agent: agentVersion }, target: { state: 42, agent: 45 } }
          : { prior: { state: stateVersion, agent: agentVersion }, target: { state: stateVersion, agent: agentVersion } },
    },
  };
};

describe("scripts/dev/rehearse-openclaw-pin.mjs", () => {
  let mod;
  const tempDirs = [];

  beforeAll(async () => {
    mod = await import(kScriptPath);
  });

  afterEach(() => {
    while (tempDirs.length) {
      fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
    }
  });

  it("passes full one-way dry-run rehearsal with real tarballs, real openclaw-package check, node:sqlite, symlink swap guard, and fresh workspace hash", () => {
    const fx = buildFixture({
      mode: "one-way",
      symlinkStateDir: true,
      createSnapshot: true,
      buildRealTarballs: true,
    });
    tempDirs.push(fx.root);

    const receipt = mod.rehearseOpenclawPin(fx.tuple, { dryRun: true });

    expect(receipt.ok).toBe(true);
    expect(receipt.dryRun).toBe(true);
    expect(receipt.mock).toBe(false);
    expect(receipt.mode).toBe("one-way");
    expect(receipt.pins).toEqual({ prior: "2026.12.4", target: "2026.12.6" });
    expect(receipt.tupleSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(receipt.failures).toEqual([]);
    expect(receipt.timings.totalMs).toBeGreaterThanOrEqual(0);

    expect(receipt.checks.tarball_sha256.ok).toBe(true);
    expect(receipt.checks.tarball_sha256.verifiedCount).toBe(4);
    expect(receipt.checks.openclaw_package_check.ok).toBe(true);
    expect(receipt.checks.openclaw_package_check.prior.mode).toBe("in-process");
    expect(receipt.checks.openclaw_package_check.target.mode).toBe("in-process");
    expect(receipt.checks.sqlite_integrity.ok).toBe(true);
    expect(receipt.checks.sqlite_integrity.stateDb.userVersion).toBe(41);
    expect(receipt.checks.sqlite_integrity.stateDb.quickCheckOk).toBe(true);
    expect(receipt.checks.sqlite_integrity.agentDbs.map((d) => [d.agentId, d.userVersion, d.quickCheckOk])).toEqual([
      ["main", 43, true],
      ["ops", 43, true],
    ]);
    expect(receipt.checks.pre_upgrade_config_snapshot.ok).toBe(true);
    expect(receipt.checks.pre_upgrade_config_snapshot.status).toBe("verified");
    expect(receipt.checks.swap_guard.ok).toBe(true);
    expect(receipt.checks.swap_guard.isSymlink).toBe(true);
    expect(receipt.checks.swap_guard.lexicalPathSwapRejected).toBe(true);
    expect(receipt.checks.swap_guard.sameStDev).toBe(true);
    expect(receipt.checks.swap_guard.isMountpoint).toBe(false);
    expect(receipt.checks.workspace_hash.ok).toBe(true);
    expect(receipt.checks.workspace_hash.fileCount).toBe(2);
    expect(receipt.checks.workspace_hash.sha256).toMatch(/^[0-9a-f]{64}$/);

    expect(Object.values(receipt.invariants).every(Boolean)).toBe(true);
  });

  it("supports schema-neutral mode with stock empty tarballs, ready_to_capture snapshot, and external workspace detection", () => {
    const fx = buildFixture({
      priorPin: "2026.12.4",
      targetPin: "2026.12.5",
      mode: "schema-neutral",
      symlinkStateDir: false,
      createSnapshot: false,
      externalWorkspace: true,
    });
    tempDirs.push(fx.root);
    fx.tuple.priorTarballs = [];
    fx.tuple.targetTarballs = [];

    const receipt = mod.rehearseOpenclawPin(fx.tuple, { dryRun: true });
    expect(receipt.ok).toBe(true);
    expect(receipt.checks.tarball_sha256.totalCount).toBe(0);
    expect(receipt.checks.openclaw_package_check.prior.set).toBe(false);
    expect(receipt.checks.openclaw_package_check.target.set).toBe(false);
    expect(receipt.checks.pre_upgrade_config_snapshot.status).toBe("ready_to_capture");
    expect(receipt.checks.workspace_hash.isExternal).toBe(true);
    expect(receipt.invariants.one_way_rollback_guard_ready).toBe(true);
  });

  it("rejects schema advances declared under schema-neutral mode", () => {
    const fx = buildFixture({ mode: "schema-neutral", createSnapshot: true });
    tempDirs.push(fx.root);
    fx.tuple.expectedSchemas = { prior: { state: 41, agent: 43 }, target: { state: 42, agent: 45 } };

    const receipt = mod.rehearseOpenclawPin(fx.tuple, { dryRun: true, mock: true });
    expect(receipt.ok).toBe(false);
    expect(receipt.failures).toContain("sqlite_integrity");
    expect(receipt.checks.sqlite_integrity.schemaErrors).toContain("schema_advance_in_schema_neutral_mode");
  });

  it("fails closed on invalid tuple inputs and binds tupleSha256 deterministically", () => {
    const invalid = mod.rehearseOpenclawPin({
      priorPin: "not-a-pin",
      targetPin: "2026.12.6",
      priorTarballs: [],
      targetTarballs: [{ role: "codex", path: "relative.tgz", sha256: "short" }],
      stateDir: "relative/state",
      mode: "unknown",
    });
    expect(invalid.ok).toBe(false);
    expect(invalid.invariants.tuple_valid).toBe(false);
    expect(invalid.checks.tuple.errors.length).toBeGreaterThanOrEqual(4);

    const fx = buildFixture({ mode: "one-way" });
    tempDirs.push(fx.root);
    const r1 = mod.rehearseOpenclawPin(fx.tuple, { dryRun: true, mock: true });
    const r2 = mod.rehearseOpenclawPin(
      { ...fx.tuple, targetPin: "2026.12.7" },
      { dryRun: true, mock: true },
    );
    expect(r1.tupleSha256).not.toBe(r2.tupleSha256);
  });

  it("fails tarball_sha256 on digest mismatch, symlinked tarball, unsafe mode, or tarball placed inside stateDir", () => {
    const fx = buildFixture({ mode: "one-way" });
    tempDirs.push(fx.root);

    // 1. Digest mismatch
    const badDigest = structuredClone(fx.tuple);
    badDigest.targetTarballs[0].sha256 = "0".repeat(64);
    const r1 = mod.rehearseOpenclawPin(badDigest, { dryRun: true, mock: true });
    expect(r1.ok).toBe(false);
    expect(r1.checks.tarball_sha256.entries.find((e) => e.side === "target").reason).toBe("sha256_mismatch");

    // 2. Symlinked tarball
    const linkPath = path.join(fx.tarballDir, "symlinked.tgz");
    fs.symlinkSync(fx.tuple.targetTarballs[0].path, linkPath);
    const symTuple = structuredClone(fx.tuple);
    symTuple.targetTarballs[0].path = linkPath;
    const r2 = mod.rehearseOpenclawPin(symTuple, { dryRun: true, mock: true });
    expect(r2.ok).toBe(false);
    expect(r2.checks.tarball_sha256.entries.find((e) => e.side === "target").reason).toBe("not_regular_file");

    // 3. Tarball placed inside stateDir
    const insidePath = path.join(fx.realStateDir, "inside.tgz");
    fs.writeFileSync(insidePath, "inside", { mode: 0o600 });
    const insideTuple = structuredClone(fx.tuple);
    insideTuple.targetTarballs[0] = { role: "core", path: insidePath, sha256: sha256File(insidePath) };
    const r3 = mod.rehearseOpenclawPin(insideTuple, { dryRun: true, mock: true });
    expect(r3.ok).toBe(false);
    expect(r3.checks.tarball_sha256.entries.find((e) => e.side === "target").reason).toBe("inside_state_dir");

    // 4. World-writable tarball
    fs.chmodSync(fx.tuple.targetTarballs[0].path, 0o666);
    const r4 = mod.rehearseOpenclawPin(fx.tuple, { dryRun: true, mock: true });
    expect(r4.ok).toBe(false);
    expect(r4.checks.tarball_sha256.entries.find((e) => e.side === "target").reason).toBe("unsafe_mode");
  });

  it("never leaks raw SQLite error strings on corrupt DBs and detects user_version mismatches", () => {
    const fx = buildFixture({ mode: "one-way" });
    tempDirs.push(fx.root);
    const corruptSentinel = "SECRET_ROW_FRAGMENT_DO_NOT_ECHO";
    fs.writeFileSync(
      path.join(fx.realStateDir, "state", "openclaw.sqlite"),
      `not a valid sqlite file ${corruptSentinel}`,
    );

    const receipt = mod.rehearseOpenclawPin(fx.tuple, { dryRun: true, mock: true });
    expect(receipt.ok).toBe(false);
    expect(receipt.checks.sqlite_integrity.stateDb.quickCheckOk).toBe(false);
    expect(receipt.checks.sqlite_integrity.stateDb.errorCode).toBe("sqlite_read_failed");
    expect(receipt.invariants.sqlite_quick_check_passed).toBe(false);
    expect(JSON.stringify(receipt)).not.toContain(corruptSentinel);
  });

  it("fails closed when openclaw.json is already stamped by targetPin without a verified pre-upgrade snapshot, and supports ensureSnapshot when not dryRun", () => {
    const fxStamped = buildFixture({ mode: "one-way", createSnapshot: false, stampTarget: true });
    tempDirs.push(fxStamped.root);
    const rStamped = mod.rehearseOpenclawPin(fxStamped.tuple, { dryRun: true, mock: true });
    expect(rStamped.ok).toBe(false);
    expect(rStamped.checks.pre_upgrade_config_snapshot.status).toBe("unverified_after_stamp");
    expect(rStamped.invariants.pre_upgrade_snapshot_safe).toBe(false);

    // Stale snapshot (preUpgradeConfig.at < migration record.at after rollback) fails closed
    const fxStale = buildFixture({ mode: "one-way", createSnapshot: true });
    tempDirs.push(fxStale.root);
    const migPath = path.join(fxStale.managedDir, "openclaw-boot-migration.json");
    const mig = JSON.parse(fs.readFileSync(migPath, "utf8"));
    mig.at = mig.preUpgradeConfig.at + 5_000;
    fs.writeFileSync(migPath, JSON.stringify(mig, null, 2), { mode: 0o600 });
    const rStale = mod.rehearseOpenclawPin(fxStale.tuple, { dryRun: true, mock: true });
    expect(rStale.ok).toBe(false);
    expect(rStale.checks.pre_upgrade_config_snapshot.reason).toBe("snapshot_stale");

    // Unsafe snapshot permissions (0644) fail closed
    const fxMode = buildFixture({ mode: "one-way", createSnapshot: true });
    tempDirs.push(fxMode.root);
    fs.chmodSync(path.join(fxMode.managedDir, "openclaw.json.pre-2026.12.6"), 0o644);
    const rMode = mod.rehearseOpenclawPin(fxMode.tuple, { dryRun: true, mock: true });
    expect(rMode.ok).toBe(false);
    expect(rMode.checks.pre_upgrade_config_snapshot.reason).toBe("mode_unsafe");

    // Non-dry-run ensureSnapshot captures and verifies 0600 snapshot via AlphaClaw's single writer
    const fxCapture = buildFixture({ mode: "one-way", createSnapshot: false, stampTarget: false });
    tempDirs.push(fxCapture.root);
    const rCapture = mod.rehearseOpenclawPin(fxCapture.tuple, {
      dryRun: false,
      mock: true,
      ensureSnapshot: true,
    });
    expect(rCapture.ok).toBe(true);
    expect(rCapture.checks.pre_upgrade_config_snapshot.status).toBe("verified");
    const snapStat = fs.lstatSync(path.join(fxCapture.managedDir, "openclaw.json.pre-2026.12.6"));
    expect(snapStat.mode & 0o077).toBe(0);
  });

  it("enforces resolved realpath, non-mountpoint, and same-st_dev invariants in the swap guard", () => {
    const fx = buildFixture({ mode: "one-way", symlinkStateDir: true });
    tempDirs.push(fx.root);

    // Direct call with lexical symlink must throw LEXICAL_SYMLINK_SWAP_FORBIDDEN
    expect(() =>
      mod.assertSwapTargetSafe({ targetPath: fx.stateDir }),
    ).toThrow(/lexical symlink/i);

    // Simulated cross-device staging parent
    const crossDevFs = {
      lstatSync: (p) => fs.lstatSync(p),
      realpathSync: (p) => fs.realpathSync(p),
      accessSync: (p, m) => fs.accessSync(p, m),
      statSync: (p) => {
        const real = fs.statSync(p);
        if (path.resolve(p) === path.resolve(fx.tarballDir)) {
          return Object.assign(Object.create(Object.getPrototypeOf(real)), real, {
            dev: real.dev + 999,
            isDirectory: () => true,
          });
        }
        return real;
      },
    };
    const rCrossDev = mod.rehearseOpenclawPin(
      { ...fx.tuple, stagingParentDir: fx.tarballDir },
      { dryRun: true, mock: true, fsModule: crossDevFs },
    );
    expect(rCrossDev.ok).toBe(false);
    expect(rCrossDev.checks.swap_guard.reason).toBe("CROSS_DEVICE_SWAP_FORBIDDEN");
    expect(rCrossDev.invariants.swap_same_st_dev).toBe(false);

    // Simulated mountpoint state dir
    const mountpointFs = {
      lstatSync: (p) => fs.lstatSync(p),
      realpathSync: (p) => fs.realpathSync(p),
      accessSync: (p, m) => fs.accessSync(p, m),
      statSync: (p) => {
        const real = fs.statSync(p);
        if (path.resolve(p) === path.resolve(fx.realStateDir)) {
          return Object.assign(Object.create(Object.getPrototypeOf(real)), real, {
            dev: real.dev + 42,
            isDirectory: () => true,
          });
        }
        return real;
      },
    };
    const rMount = mod.rehearseOpenclawPin(fx.tuple, {
      dryRun: true,
      mock: true,
      fsModule: mountpointFs,
    });
    expect(rMount.ok).toBe(false);
    expect(rMount.checks.swap_guard.reason).toBe("MOUNTPOINT_SWAP_FORBIDDEN");
    expect(rMount.invariants.swap_non_mountpoint).toBe(false);
  });

  it("detects blank workspace regressions and fresh-dir workspace hash drift", () => {
    const fx = buildFixture({ mode: "one-way" });
    tempDirs.push(fx.root);

    // Drift against compareWorkspaceDir
    const otherWorkspace = path.join(fx.root, "restored-workspace");
    fs.mkdirSync(otherWorkspace, { recursive: true });
    fs.writeFileSync(path.join(otherWorkspace, "AGENTS.md"), "# Different content\n");
    const rDrift = mod.rehearseOpenclawPin(
      { ...fx.tuple, compareWorkspaceDir: otherWorkspace },
      { dryRun: true, mock: true },
    );
    expect(rDrift.ok).toBe(false);
    expect(rDrift.checks.workspace_hash.reason).toBe("compare_workspace_hash_mismatch");
    expect(rDrift.invariants.workspace_hash_matched).toBe(false);

    // Empty workspace regression
    const emptyWs = path.join(fx.root, "blank-workspace");
    fs.mkdirSync(emptyWs, { recursive: true });
    const rEmpty = mod.rehearseOpenclawPin(
      { ...fx.tuple, workspaceDir: emptyWs },
      { dryRun: true, mock: true },
    );
    expect(rEmpty.ok).toBe(false);
    expect(rEmpty.checks.workspace_hash.reason).toBe("workspace_empty");
    expect(rEmpty.invariants.workspace_non_empty).toBe(false);
  });

  it("runs as a CLI with --tuple <file>, stdin '-', --dry-run --mock, --out, and returns exact exit codes (0/1/2)", () => {
    const fx = buildFixture({ mode: "one-way" });
    tempDirs.push(fx.root);
    const tupleFile = path.join(fx.root, "tuple.json");
    const outFile = path.join(fx.root, "receipt.json");
    fs.writeFileSync(tupleFile, JSON.stringify(fx.tuple, null, 2));

    const stdout = execFileSync(
      process.execPath,
      [kScriptPath, "--tuple", tupleFile, "--dry-run", "--mock", "--out", outFile],
      { encoding: "utf8" },
    );
    const receipt = JSON.parse(stdout);
    expect(receipt.ok).toBe(true);
    expect(receipt.dryRun).toBe(true);
    expect(receipt.mock).toBe(true);
    expect(JSON.parse(fs.readFileSync(outFile, "utf8")).tupleSha256).toBe(receipt.tupleSha256);

    // Stdin failing tuple exits 1 and still emits valid JSON receipt without leaking raw env strings
    const failingTuple = structuredClone(fx.tuple);
    failingTuple.targetTarballs[0].sha256 = "f".repeat(64);
    const failRun = spawnSync(
      process.execPath,
      [kScriptPath, "--tuple", "-", "--dry-run", "--mock"],
      { input: JSON.stringify(failingTuple), encoding: "utf8" },
    );
    expect(failRun.status).toBe(1);
    const failReceipt = JSON.parse(failRun.stdout);
    expect(failReceipt.ok).toBe(false);
    expect(failReceipt.failures).toContain("tarball_sha256");

    // Missing --tuple exits 2
    const usageRun = spawnSync(process.execPath, [kScriptPath], { encoding: "utf8" });
    expect(usageRun.status).toBe(2);
  });

  it("supports { core, codex } object-map tarballs, invokes real bin/alphaclaw.js under --use-cli, and never leaks raw ALPHACLAW_OPENCLAW_PACKAGES values", () => {
    const fx = buildFixture({
      mode: "one-way",
      symlinkStateDir: true,
      createSnapshot: true,
      buildRealTarballs: true,
    });
    tempDirs.push(fx.root);
    const objectTuple = {
      ...fx.tuple,
      priorTarballs: {
        core: { path: fx.tuple.priorTarballs[0].path, sha256: fx.tuple.priorTarballs[0].sha256 },
        codex: { path: fx.tuple.priorTarballs[1].path, sha256: fx.tuple.priorTarballs[1].sha256 },
      },
      targetTarballs: {
        core: { path: fx.tuple.targetTarballs[0].path, sha256: fx.tuple.targetTarballs[0].sha256 },
        codex: { path: fx.tuple.targetTarballs[1].path, sha256: fx.tuple.targetTarballs[1].sha256 },
      },
    };

    const receipt = mod.rehearseOpenclawPin(objectTuple, { dryRun: true, useCli: true });
    expect(receipt.ok).toBe(true);
    expect(receipt.checks.openclaw_package_check.prior.mode).toBe("cli");
    expect(receipt.checks.openclaw_package_check.target.mode).toBe("cli");
    expect(receipt.checks.openclaw_package_check.prior.envSha256).toMatch(/^[0-9a-f]{64}$/);
    const rawEnvPrior = mod.buildPackagesEnvValue(fx.tuple.priorPin, fx.tuple.priorTarballs);
    const rawEnvTarget = mod.buildPackagesEnvValue(fx.tuple.targetPin, fx.tuple.targetTarballs);
    const serialized = JSON.stringify(receipt);
    expect(serialized).not.toContain(rawEnvPrior);
    expect(serialized).not.toContain(rawEnvTarget);
  });
});
