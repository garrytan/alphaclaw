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
  tar.createSync({ gzip: true, file: tgzPath, cwd: stageDir }, ["package"]);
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
  targetSchemaVersions = { state: 42, agent: 45 },
  externalWorkspace = false,
  omitManagedDir = false,
} = {}) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "alphaclaw-rehearse-pin-"));
  const realStateDir = path.join(root, "real-openclaw-state");
  const stateDir = symlinkStateDir ? path.join(root, ".openclaw") : realStateDir;
  // AlphaClaw's real default managedDir lives inside stateDir/.alphaclaw
  const managedDir = path.join(stateDir, ".alphaclaw");
  const tarballDir = path.join(root, "tarballs");
  const workspaceDir = externalWorkspace
    ? path.join(root, "external-workspace")
    : path.join(realStateDir, "workspace");

  fs.mkdirSync(realStateDir, { recursive: true });
  if (symlinkStateDir) {
    fs.symlinkSync(realStateDir, stateDir);
  }
  fs.mkdirSync(managedDir, { recursive: true });
  fs.mkdirSync(tarballDir, { recursive: true });
  fs.mkdirSync(workspaceDir, { recursive: true });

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
      fs.readFileSync(path.resolve(__dirname, "../../node_modules/openclaw/package.json"), "utf8"),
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
        openclaw: { ...stockPkg.openclaw, schemaVersions: { state: stateVersion, agent: agentVersion } },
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
        optionalDependencies: stockPkg.optionalDependencies,
        peerDependencies: stockPkg.peerDependencies,
        bundleDependencies: stockPkg.bundleDependencies,
        openclaw: { schemaVersions: targetSchemaVersions },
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

  const tuple = {
    priorPin,
    targetPin,
    priorTarballs,
    targetTarballs,
    stateDir,
    ...(omitManagedDir ? {} : { managedDir }),
    workspaceDir,
    mode,
    expectedSchemas:
      mode === "one-way"
        ? { prior: { state: stateVersion, agent: agentVersion }, target: targetSchemaVersions }
        : { prior: { state: stateVersion, agent: agentVersion }, target: { state: stateVersion, agent: agentVersion } },
  };

  return { root, realStateDir, stateDir, managedDir, tarballDir, workspaceDir, tuple };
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

  it("passes full one-way dry-run rehearsal with default managedDir inside stateDir, real tarballs, node:sqlite, symlink swap guard, and fresh workspace hash", () => {
    const fx = buildFixture({
      mode: "one-way",
      symlinkStateDir: true,
      createSnapshot: true,
      buildRealTarballs: true,
      omitManagedDir: true,
    });
    tempDirs.push(fx.root);

    const receipt = mod.rehearseOpenclawPin(fx.tuple, { dryRun: true });

    expect(receipt.ok).toBe(true);
    expect(receipt.dryRun).toBe(true);
    expect(receipt.mock).toBe(false);
    expect(receipt.mode).toBe("one-way");
    expect(receipt.rollbackBackupVerified).toBe(false);
    expect(receipt.pins).toEqual({ prior: "2026.12.4", target: "2026.12.6" });
    expect(receipt.tupleSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(receipt.failures).toEqual([]);
    expect(receipt.timings.totalMs).toBeGreaterThanOrEqual(0);

    expect(receipt.checks.tarball_sha256.ok).toBe(true);
    expect(receipt.checks.tarball_sha256.verifiedCount).toBe(4);
    expect(receipt.checks.openclaw_package_check.ok).toBe(true);
    expect(receipt.checks.openclaw_package_check.target.declaredSchemaVersions).toEqual({ state: 42, agent: 45 });
    expect(receipt.checks.sqlite_integrity.ok).toBe(true);
    expect(receipt.checks.sqlite_integrity.stateDb.userVersion).toBe(41);
    expect(receipt.checks.sqlite_integrity.agentDbs.map((d) => [d.agentId, d.userVersion, d.quickCheckOk])).toEqual([
      ["main", 43, true],
      ["ops", 43, true],
    ]);
    expect(receipt.checks.pre_upgrade_config_snapshot.ok).toBe(true);
    expect(receipt.checks.pre_upgrade_config_snapshot.status).toBe("verified");
    expect(receipt.checks.pre_upgrade_config_snapshot.snapshotPath).toBe(
      path.join(fx.realStateDir, ".alphaclaw", "openclaw.json.pre-2026.12.6"),
    );
    expect(receipt.checks.rollback_backup.status).toBe("not_provided_preflight_only");
    expect(receipt.checks.swap_guard.ok).toBe(true);
    expect(receipt.checks.swap_guard.isSymlink).toBe(true);
    expect(receipt.checks.swap_guard.lexicalPathSwapRejected).toBe(true);
    expect(receipt.checks.swap_guard.nonMountpointVerified).toBe(true);
    expect(receipt.checks.workspace_hash.ok).toBe(true);
    expect(receipt.checks.workspace_hash.fileCount).toBe(2);
    expect(Object.values(receipt.invariants).every(Boolean)).toBe(true);
  });

  it("supports schema-neutral mode with stock tarballs, external workspace detection, and fails closed when target schema advances or is unknown", () => {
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
    expect(receipt.checks.pre_upgrade_config_snapshot.status).toBe("ready_to_capture");
    expect(receipt.checks.workspace_hash.isExternal).toBe(true);

    // Omitting expectedSchemas on schema-neutral with no declared target schema fails closed
    const noSchemaTuple = structuredClone(fx.tuple);
    delete noSchemaTuple.expectedSchemas;
    const rUnknown = mod.rehearseOpenclawPin(noSchemaTuple, { dryRun: true, mock: true });
    expect(rUnknown.ok).toBe(false);
    expect(rUnknown.checks.sqlite_integrity.schemaErrors).toContain("schema_neutral_target_schema_unknown");

    // Real target tarball declaring 42/45 over live 41/43 fails schema-neutral BOTH when expectedSchemas is omitted AND when tuple claims stale 41/43!
    const fxReal = buildFixture({
      mode: "schema-neutral",
      buildRealTarballs: true,
      targetSchemaVersions: { state: 42, agent: 45 },
    });
    tempDirs.push(fxReal.root);
    const rStaleTupleOverride = mod.rehearseOpenclawPin(fxReal.tuple, { dryRun: true });
    expect(rStaleTupleOverride.ok).toBe(false);
    expect(rStaleTupleOverride.checks.sqlite_integrity.schemaErrors).toEqual(
      expect.arrayContaining([
        "target_state_schema_mismatch:tuple=41,package=42",
        "target_agent_schema_mismatch:tuple=43,package=45",
        "schema_advance_in_schema_neutral_mode",
      ]),
    );
    delete fxReal.tuple.expectedSchemas;
    const rAdvanceFromPkg = mod.rehearseOpenclawPin(fxReal.tuple, { dryRun: true });
    expect(rAdvanceFromPkg.ok).toBe(false);
    expect(rAdvanceFromPkg.checks.sqlite_integrity.schemaErrors).toContain("schema_advance_in_schema_neutral_mode");

    // expectedSchemas.target enforced against live DB even when expectedSchemas.prior is omitted
    const targetOnly = structuredClone(fx.tuple);
    targetOnly.expectedSchemas = { target: { state: 42, agent: 43 } };
    const rTargetOnly = mod.rehearseOpenclawPin(targetOnly, { dryRun: true, mock: true });
    expect(rTargetOnly.ok).toBe(false);
    expect(rTargetOnly.checks.sqlite_integrity.schemaErrors).toContain("schema_advance_in_schema_neutral_mode");
  });

  it("fails closed on invalid tuple inputs, delimiter injection in tarball paths, and binds tupleSha256 deterministically", () => {
    const invalid = mod.rehearseOpenclawPin({
      priorPin: "not-a-pin",
      targetPin: "2026.12.6",
      priorTarballs: [{ role: "core", path: "/tmp/a.tgz,2026.12.6:/b.tgz", sha256: "a".repeat(64) }],
      targetTarballs: [{ role: "codex", path: "relative.tgz", sha256: "short" }],
      stateDir: "relative/state",
      mode: "unknown",
    });
    expect(invalid.ok).toBe(false);
    expect(invalid.invariants.tuple_valid).toBe(false);
    expect(invalid.checks.tuple.errors.some((e) => e.includes("without commas or newlines"))).toBe(true);

    const fx = buildFixture({ mode: "one-way" });
    tempDirs.push(fx.root);
    const r1 = mod.rehearseOpenclawPin(fx.tuple, { dryRun: true, mock: true });
    const r2 = mod.rehearseOpenclawPin({ ...fx.tuple, targetPin: "2026.12.7" }, { dryRun: true, mock: true });
    expect(r1.tupleSha256).not.toBe(r2.tupleSha256);
  });

  it("fails tarball_sha256 on digest mismatch, symlinked tarball, unsafe mode, or tarball placed inside stateDir", () => {
    const fx = buildFixture({ mode: "one-way" });
    tempDirs.push(fx.root);

    const badDigest = structuredClone(fx.tuple);
    badDigest.targetTarballs[0].sha256 = "0".repeat(64);
    expect(mod.rehearseOpenclawPin(badDigest, { dryRun: true, mock: true }).checks.tarball_sha256.entries.find((e) => e.side === "target").reason).toBe("sha256_mismatch");

    const linkPath = path.join(fx.tarballDir, "symlinked.tgz");
    fs.symlinkSync(fx.tuple.targetTarballs[0].path, linkPath);
    const symTuple = structuredClone(fx.tuple);
    symTuple.targetTarballs[0].path = linkPath;
    expect(mod.rehearseOpenclawPin(symTuple, { dryRun: true, mock: true }).checks.tarball_sha256.entries.find((e) => e.side === "target").reason).toBe("not_regular_file");

    const insidePath = path.join(fx.realStateDir, "inside.tgz");
    fs.writeFileSync(insidePath, "inside", { mode: 0o600 });
    const insideTuple = structuredClone(fx.tuple);
    insideTuple.targetTarballs[0] = { role: "core", path: insidePath, sha256: sha256File(insidePath) };
    expect(mod.rehearseOpenclawPin(insideTuple, { dryRun: true, mock: true }).checks.tarball_sha256.entries.find((e) => e.side === "target").reason).toBe("inside_state_dir");

    fs.chmodSync(fx.tuple.targetTarballs[0].path, 0o666);
    expect(mod.rehearseOpenclawPin(fx.tuple, { dryRun: true, mock: true }).checks.tarball_sha256.entries.find((e) => e.side === "target").reason).toBe("unsafe_mode");

    // Direct checkOpenclawPackages in mock mode refuses empty tarballCheck
    const v = mod.validateTuple(fx.tuple).tuple;
    expect(mod.checkOpenclawPackages({ tuple: v, mock: true, tarballCheck: null }).ok).toBe(false);
  });

  it("never leaks raw SQLite error strings on corrupt DBs and detects user_version mismatches and missing configured agent DBs", () => {
    const fx = buildFixture({ mode: "one-way" });
    tempDirs.push(fx.root);
    const corruptSentinel = "SECRET_ROW_FRAGMENT_DO_NOT_ECHO";
    fs.writeFileSync(path.join(fx.realStateDir, "state", "openclaw.sqlite"), `not a valid sqlite file ${corruptSentinel}`);

    const receipt = mod.rehearseOpenclawPin(fx.tuple, { dryRun: true, mock: true });
    expect(receipt.ok).toBe(false);
    expect(receipt.checks.sqlite_integrity.stateDb.quickCheckOk).toBe(false);
    expect(receipt.checks.sqlite_integrity.stateDb.errorCode).toBe("sqlite_read_failed");
    expect(JSON.stringify(receipt)).not.toContain(corruptSentinel);

    // Explicit PRAGMA user_version mismatches on healthy DBs
    const fxMismatch = buildFixture({ mode: "one-way", stateVersion: 40, agentVersion: 43 });
    tempDirs.push(fxMismatch.root);
    fxMismatch.tuple.expectedSchemas = { prior: { state: 41, agent: 44 }, target: { state: 42, agent: 45 } };
    const rMismatch = mod.rehearseOpenclawPin(fxMismatch.tuple, { dryRun: true, mock: true });
    expect(rMismatch.ok).toBe(false);
    expect(rMismatch.invariants.sqlite_user_versions_valid).toBe(false);
    expect(rMismatch.checks.sqlite_integrity.schemaErrors).toEqual(
      expect.arrayContaining([
        "state_user_version_mismatch:expected=41,actual=40",
        "agent_user_version_mismatch:main:expected=44,actual=43",
      ]),
    );

    // Missing configured agent database is caught instead of silently dropped
    const fxMissingAgent = buildFixture({ mode: "one-way" });
    tempDirs.push(fxMissingAgent.root);
    fs.writeFileSync(
      path.join(fxMissingAgent.realStateDir, "openclaw.json"),
      JSON.stringify({ meta: { lastTouchedVersion: "2026.12.4" }, agents: { defaults: { workspace: fxMissingAgent.workspaceDir }, entries: { main: {}, missingAgent: {} } } }),
      { mode: 0o600 },
    );
    const rMissing = mod.rehearseOpenclawPin(fxMissingAgent.tuple, { dryRun: true, mock: true });
    expect(rMissing.ok).toBe(false);
    expect(rMissing.checks.sqlite_integrity.agentDbs.find((d) => d.agentId === "missingAgent").errorCode).toBe("configured_agent_db_missing");

    // 0-byte truncated openclaw.sqlite fails closed even when expectedSchemas is omitted
    const fxTrunc = buildFixture({ mode: "one-way" });
    tempDirs.push(fxTrunc.root);
    fs.truncateSync(path.join(fxTrunc.realStateDir, "state", "openclaw.sqlite"), 0);
    delete fxTrunc.tuple.expectedSchemas;
    const rTrunc = mod.rehearseOpenclawPin(fxTrunc.tuple, { dryRun: true, mock: true });
    expect(rTrunc.ok).toBe(false);
    expect(rTrunc.checks.sqlite_integrity.stateDb.errorCode).toBe("empty_database");
  });

  it("handles JSON5 openclaw.json stamps, dangling/unreadable/stale snapshots, and strict ensureSnapshot", () => {
    // JSON5 config already stamped by targetPin fails unverified_after_stamp
    const fxJson5 = buildFixture({ mode: "one-way", createSnapshot: false, stampTarget: false });
    tempDirs.push(fxJson5.root);
    fs.writeFileSync(
      path.join(fxJson5.realStateDir, "openclaw.json"),
      `// JSON5 comment\n{ meta: { lastTouchedVersion: "2026.12.6", }, agents: { defaults: { workspace: ${JSON.stringify(fxJson5.workspaceDir)}, }, }, }\n`,
      { mode: 0o600 },
    );
    const rJson5 = mod.rehearseOpenclawPin(fxJson5.tuple, { dryRun: true, mock: true });
    expect(rJson5.ok).toBe(false);
    expect(rJson5.checks.pre_upgrade_config_snapshot.status).toBe("unverified_after_stamp");

    // Dangling symlink at snapshot path fails symlink_rejected (not bypassed by existsSync)
    const fxDangling = buildFixture({ mode: "one-way", createSnapshot: false });
    tempDirs.push(fxDangling.root);
    fs.symlinkSync("/nonexistent/target", path.join(fxDangling.managedDir, "openclaw.json.pre-2026.12.6"));
    const rDangling = mod.rehearseOpenclawPin(fxDangling.tuple, { dryRun: true, mock: true });
    expect(rDangling.ok).toBe(false);
    expect(rDangling.checks.pre_upgrade_config_snapshot.reason).toBe("symlink_rejected");

    // Stale snapshot (kept.at < record.at) fails snapshot_stale
    const fxStale = buildFixture({ mode: "one-way", createSnapshot: true });
    tempDirs.push(fxStale.root);
    const migPath = path.join(fxStale.managedDir, "openclaw-boot-migration.json");
    const mig = JSON.parse(fs.readFileSync(migPath, "utf8"));
    mig.at = mig.preUpgradeConfig.at + 5_000;
    fs.writeFileSync(migPath, JSON.stringify(mig, null, 2), { mode: 0o600 });
    expect(mod.rehearseOpenclawPin(fxStale.tuple, { dryRun: true, mock: true }).checks.pre_upgrade_config_snapshot.reason).toBe("snapshot_stale");

    // Unsafe mode (0644) fails closed
    const fxMode = buildFixture({ mode: "one-way", createSnapshot: true });
    tempDirs.push(fxMode.root);
    fs.chmodSync(path.join(fxMode.managedDir, "openclaw.json.pre-2026.12.6"), 0o644);
    expect(mod.rehearseOpenclawPin(fxMode.tuple, { dryRun: true, mock: true }).checks.pre_upgrade_config_snapshot.reason).toBe("mode_unsafe");

    // Unreadable snapshot (0000) returns failed receipt instead of throwing
    const fxUnreadable = buildFixture({ mode: "one-way", createSnapshot: true });
    tempDirs.push(fxUnreadable.root);
    const unreadableSnap = path.join(fxUnreadable.managedDir, "openclaw.json.pre-2026.12.6");
    fs.chmodSync(unreadableSnap, 0o000);
    try {
      const rUnreadable = mod.rehearseOpenclawPin(fxUnreadable.tuple, { dryRun: true, mock: true });
      if (process.getuid?.() !== 0) {
        expect(rUnreadable.ok).toBe(false);
        expect(rUnreadable.checks.pre_upgrade_config_snapshot.reason).toBe("snapshot_read_failed");
      }
    } finally {
      fs.chmodSync(unreadableSnap, 0o600);
    }

    // Non-dry-run ensureSnapshot creates verified 0600 snapshot; fails closed when targetPin <= priorPin (skipped)
    const fxCapture = buildFixture({ mode: "one-way", createSnapshot: false, stampTarget: false });
    tempDirs.push(fxCapture.root);
    const rCapture = mod.rehearseOpenclawPin(fxCapture.tuple, { dryRun: false, mock: true, ensureSnapshot: true });
    expect(rCapture.ok).toBe(true);
    expect(rCapture.checks.pre_upgrade_config_snapshot.status).toBe("verified");

    const fxSkip = buildFixture({ priorPin: "2026.12.6", targetPin: "2026.12.6", mode: "one-way", createSnapshot: false });
    tempDirs.push(fxSkip.root);
    const rSkip = mod.rehearseOpenclawPin(fxSkip.tuple, { dryRun: false, mock: true, ensureSnapshot: true });
    expect(rSkip.ok).toBe(false);
    expect(rSkip.checks.pre_upgrade_config_snapshot.status).toBe("ensure_snapshot_failed");
  });

  it("verifies optional/required pre-upgrade rollback backup archives with 0700/0600 permissions", () => {
    const fx = buildFixture({ mode: "one-way" });
    tempDirs.push(fx.root);
    const backupDir = path.join(fx.root, "backups");
    fs.mkdirSync(backupDir, { mode: 0o700 });
    fs.chmodSync(backupDir, 0o700);
    const backupPath = path.join(backupDir, "pre-2026.12.6.tar.gz");
    fs.writeFileSync(backupPath, "archive-bytes", { mode: 0o600 });
    fs.chmodSync(backupPath, 0o600);

    const rOk = mod.rehearseOpenclawPin(
      { ...fx.tuple, rollbackBackupPath: backupPath, rollbackBackupSha256: sha256File(backupPath), requireRollbackBackup: true },
      { dryRun: true, mock: true },
    );
    expect(rOk.ok).toBe(true);
    expect(rOk.rollbackBackupVerified).toBe(true);

    // Unpinned backup without sha256 does NOT report rollbackBackupVerified: true and fails when requireRollbackBackup is true
    const rUnpinned = mod.rehearseOpenclawPin(
      { ...fx.tuple, rollbackBackupPath: backupPath },
      { dryRun: true, mock: true },
    );
    expect(rUnpinned.ok).toBe(true);
    expect(rUnpinned.rollbackBackupVerified).toBe(false);
    expect(rUnpinned.checks.rollback_backup.status).toBe("unpinned_digest");

    const rReqNoSha = mod.rehearseOpenclawPin(
      { ...fx.tuple, rollbackBackupPath: backupPath, requireRollbackBackup: true },
      { dryRun: true, mock: true },
    );
    expect(rReqNoSha.ok).toBe(false);
    expect(rReqNoSha.checks.rollback_backup.reason).toBe("missing_pinned_sha256");

    // Unsafe mode, wrong digest, and empty backup fail closed
    fs.chmodSync(backupPath, 0o644);
    expect(mod.rehearseOpenclawPin({ ...fx.tuple, rollbackBackupPath: backupPath, rollbackBackupSha256: sha256File(backupPath) }, { dryRun: true, mock: true }).checks.rollback_backup.reason).toBe("mode_unsafe");
    fs.chmodSync(backupPath, 0o600);
    expect(mod.rehearseOpenclawPin({ ...fx.tuple, rollbackBackupPath: backupPath, rollbackBackupSha256: "0".repeat(64) }, { dryRun: true, mock: true }).checks.rollback_backup.reason).toBe("sha256_mismatch");

    const rMissing = mod.rehearseOpenclawPin(
      { ...fx.tuple, requireRollbackBackup: true },
      { dryRun: true, mock: true },
    );
    expect(rMissing.ok).toBe(false);
    expect(rMissing.checks.rollback_backup.status).toBe("missing_required_backup");
  });

  it("enforces resolved realpath, Linux bind-mount detection, non-mountpoint, targetParent writability, non-nested staging, and same-st_dev invariants", () => {
    const fx = buildFixture({ mode: "one-way", symlinkStateDir: true });
    tempDirs.push(fx.root);

    expect(() => mod.assertSwapTargetSafe({ targetPath: fx.stateDir })).toThrow(/lexical symlink/i);

    // Same-filesystem Linux bind mount detected via mountinfo even when st_dev matches parent
    const fakeMountinfo = `100 50 8:1 /src ${fx.realStateDir} rw,relatime - ext4 /dev/sda1 rw\n`;
    const mountPoints = mod.parseLinuxMountPoints(fakeMountinfo);
    const rBind = mod.rehearseOpenclawPin(fx.tuple, { dryRun: true, mock: true, mountPoints });
    expect(rBind.ok).toBe(false);
    expect(rBind.checks.swap_guard.reason).toBe("MOUNTPOINT_SWAP_FORBIDDEN");
    expect(rBind.invariants.swap_non_mountpoint).toBe(false);

    // Staging inside target subtree is rejected
    const nestedStaging = path.join(fx.realStateDir, "nested-stage");
    fs.mkdirSync(nestedStaging, { recursive: true });
    const rNested = mod.rehearseOpenclawPin(
      { ...fx.tuple, stagingParentDir: nestedStaging },
      { dryRun: true, mock: true },
    );
    expect(rNested.ok).toBe(false);
    expect(rNested.checks.swap_guard.reason).toBe("STAGING_INSIDE_TARGET_FORBIDDEN");
    expect(rNested.invariants.swap_same_st_dev).toBe(false);
    expect(rNested.invariants.swap_non_mountpoint).toBe(false);

    // Simulated cross-device staging parent
    const crossDevFs = {
      lstatSync: (p) => fs.lstatSync(p),
      realpathSync: (p) => fs.realpathSync(p),
      accessSync: (p, m) => fs.accessSync(p, m),
      existsSync: () => false,
      statSync: (p) => {
        const real = fs.statSync(p);
        if (path.resolve(p) === path.resolve(fx.tarballDir)) {
          return Object.assign(Object.create(Object.getPrototypeOf(real)), real, { dev: real.dev + 999, isDirectory: () => true });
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

    // Enclosing mount mismatch (staging under a separate bind mount) fails CROSS_MOUNT_SWAP_FORBIDDEN
    const crossMountPoints = new Set(["/", fx.tarballDir]);
    const rCrossMount = mod.rehearseOpenclawPin(
      { ...fx.tuple, stagingParentDir: fx.tarballDir },
      { dryRun: true, mock: true, mountPoints: crossMountPoints },
    );
    expect(rCrossMount.ok).toBe(false);
    expect(rCrossMount.checks.swap_guard.reason).toBe("CROSS_MOUNT_SWAP_FORBIDDEN");

    // Non-Linux / missing mountinfo fails closed instead of claiming nonMountpointVerified: true
    const noMountinfoFs = {
      lstatSync: (p) => fs.lstatSync(p),
      realpathSync: (p) => fs.realpathSync(p),
      statSync: (p) => fs.statSync(p),
      accessSync: (p, m) => fs.accessSync(p, m),
      existsSync: () => false,
    };
    const rNoMountinfo = mod.rehearseOpenclawPin(fx.tuple, { dryRun: true, mock: true, fsModule: noMountinfoFs });
    expect(rNoMountinfo.ok).toBe(false);
    expect(rNoMountinfo.checks.swap_guard.reason).toBe("mountinfo_unavailable");
    expect(rNoMountinfo.invariants.swap_non_mountpoint).toBe(false);
  });

  it("detects blank workspace regressions, hash drift, and ambiguous multi-agent configured workspaces", () => {
    const fx = buildFixture({ mode: "one-way" });
    tempDirs.push(fx.root);

    const otherWorkspace = path.join(fx.root, "restored-workspace");
    fs.mkdirSync(otherWorkspace, { recursive: true });
    fs.writeFileSync(path.join(otherWorkspace, "AGENTS.md"), "# Different content\n");
    const rDrift = mod.rehearseOpenclawPin({ ...fx.tuple, compareWorkspaceDir: otherWorkspace }, { dryRun: true, mock: true });
    expect(rDrift.ok).toBe(false);
    expect(rDrift.checks.workspace_hash.reason).toBe("compare_workspace_hash_mismatch");

    const emptyWs = path.join(fx.root, "blank-workspace");
    fs.mkdirSync(emptyWs, { recursive: true });
    const rEmpty = mod.rehearseOpenclawPin({ ...fx.tuple, workspaceDir: emptyWs }, { dryRun: true, mock: true });
    expect(rEmpty.ok).toBe(false);
    expect(rEmpty.checks.workspace_hash.reason).toBe("workspace_empty");

    // Omitting workspaceDir when two distinct workspaces are configured fails ambiguous_multiple_workspaces
    const fxMulti = buildFixture({ mode: "one-way", createSnapshot: false });
    tempDirs.push(fxMulti.root);
    delete fxMulti.tuple.workspaceDir;
    fs.writeFileSync(
      path.join(fxMulti.realStateDir, "openclaw.json"),
      JSON.stringify({
        meta: { lastTouchedVersion: "2026.12.4" },
        agents: {
          defaults: { workspace: fxMulti.workspaceDir },
          entries: { main: {}, ops: { workspace: otherWorkspace } },
        },
      }),
      { mode: 0o600 },
    );
    const rMulti = mod.rehearseOpenclawPin(fxMulti.tuple, { dryRun: true, mock: true });
    expect(rMulti.ok).toBe(false);
    expect(rMulti.checks.workspace_hash.reason).toBe("ambiguous_multiple_workspaces");
  });

  it("runs as a CLI with --tuple <file>, stdin '-', --dry-run --mock, --out, rejects flag-eating args, and enforces --use-cli root compatibility", () => {
    const fx = buildFixture({ mode: "one-way", buildRealTarballs: true });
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
    expect(JSON.parse(fs.readFileSync(outFile, "utf8")).tupleSha256).toBe(receipt.tupleSha256);

    // Flag-eating --out --dry-run is rejected with exit code 2
    const flagEat = spawnSync(process.execPath, [kScriptPath, "--tuple", tupleFile, "--out", "--dry-run"], { encoding: "utf8" });
    expect(flagEat.status).toBe(2);

    // Stdin failing tuple exits 1
    const failingTuple = structuredClone(fx.tuple);
    failingTuple.targetTarballs[0].sha256 = "f".repeat(64);
    const failRun = spawnSync(process.execPath, [kScriptPath, "--tuple", "-", "--dry-run", "--mock"], {
      input: JSON.stringify(failingTuple),
      encoding: "utf8",
    });
    expect(failRun.status).toBe(1);
    expect(JSON.parse(failRun.stdout).failures).toContain("tarball_sha256");

    // Object-map tarballs + --use-cli + no raw env leakage
    const objectTuple = {
      ...fx.tuple,
      priorTarballs: { core: fx.tuple.priorTarballs[0], codex: fx.tuple.priorTarballs[1] },
      targetTarballs: { core: fx.tuple.targetTarballs[0], codex: fx.tuple.targetTarballs[1] },
    };
    const cliReceipt = mod.rehearseOpenclawPin(objectTuple, { dryRun: true, useCli: true });
    expect(cliReceipt.ok).toBe(true);
    expect(cliReceipt.checks.openclaw_package_check.prior.mode).toBe("cli");
    const serialized = JSON.stringify(cliReceipt);
    expect(serialized).not.toContain(mod.buildPackagesEnvValue(fx.tuple.priorPin, fx.tuple.priorTarballs));

    // --use-cli refuses incompatible custom installDir
    const badCli = mod.rehearseOpenclawPin({ ...fx.tuple, installDir: fx.root }, { dryRun: true, useCli: true });
    expect(badCli.ok).toBe(false);
    expect(badCli.checks.openclaw_package_check.prior.reason).toBe("cli_incompatible_roots");
  });

  it("inspects WAL-mode SQLite DBs in dry-run without creating -shm in live stateDir and checks custom agentDir ahead of stale default dirs", () => {
    const fx = buildFixture({ mode: "one-way" });
    tempDirs.push(fx.root);

    // Put state DB in WAL mode with an uncheckpointed user_version update and remove -shm
    const stateDbPath = path.join(fx.realStateDir, "state", "openclaw.sqlite");
    const db = new DatabaseSync(stateDbPath);
    try {
      db.exec("PRAGMA journal_mode = WAL; PRAGMA user_version = 41; INSERT INTO sentinel (label) VALUES ('wal-row');");
    } finally {
      db.close();
    }
    const shmPath = `${stateDbPath}-shm`;
    if (fs.existsSync(shmPath)) fs.rmSync(shmPath);

    // Configure a custom agentDir for 'ops' with a corrupted DB while leaving a healthy stale DB at agents/ops/agent/
    const customOpsDir = path.join(fx.root, "custom-ops-agent");
    fs.mkdirSync(customOpsDir, { recursive: true });
    fs.writeFileSync(path.join(customOpsDir, "openclaw-agent.sqlite"), "not-a-valid-sqlite-db");
    fs.writeFileSync(
      path.join(fx.realStateDir, "openclaw.json"),
      JSON.stringify({
        meta: { lastTouchedVersion: "2026.12.4" },
        agents: {
          defaults: { workspace: fx.workspaceDir },
          entries: {
            main: {},
            ops: { agentDir: customOpsDir },
          },
        },
      }),
      { mode: 0o600 },
    );

    const r = mod.rehearseOpenclawPin(fx.tuple, { dryRun: true, mock: true });
    expect(fs.existsSync(shmPath)).toBe(false);
    expect(r.checks.sqlite_integrity.stateDb.ok).toBe(true);
    expect(r.checks.sqlite_integrity.stateDb.userVersion).toBe(41);
    const opsEntry = r.checks.sqlite_integrity.agentDbs.find((a) => a.agentId === "ops");
    expect(opsEntry.ok).toBe(false);
    expect(opsEntry.relativePath).toBe(path.join(customOpsDir, "openclaw-agent.sqlite"));
  });

  it("enforces prior package schema compatibility against live DBs, rejects malformed package schemaVersions, and detects implicit per-agent workspace ambiguity", () => {
    // 1. Prior package declaring schema older than live DB fails closed (even when priorPin differs from installed stock pin)
    const fxPrior = buildFixture({
      priorPin: "2026.12.5",
      targetPin: "2026.12.6",
      mode: "one-way",
      stateVersion: 42,
      agentVersion: 45,
      buildRealTarballs: true,
    });
    tempDirs.push(fxPrior.root);
    const stockPkg = JSON.parse(
      fs.readFileSync(path.resolve(__dirname, "../../node_modules/openclaw/package.json"), "utf8"),
    );
    const oldPriorCore = createFakePackageTarball({
      outDir: path.join(fxPrior.root, "tarballs"),
      fileName: "openclaw-old-prior.tgz",
      pkgJson: {
        name: "openclaw",
        version: "2026.12.5",
        engines: stockPkg.engines,
        dependencies: stockPkg.dependencies,
        optionalDependencies: stockPkg.optionalDependencies,
        peerDependencies: stockPkg.peerDependencies,
        bundleDependencies: stockPkg.bundleDependencies,
        openclaw: { schemaVersions: { state: 40, agent: 42 } },
      },
      extraFiles: { "openclaw.mjs": "export default {};\n" },
    });
    const tupleOldPrior = {
      ...fxPrior.tuple,
      expectedSchemas: { target: { state: 42, agent: 45 } },
      priorTarballs: [{ role: "core", path: oldPriorCore.path, sha256: oldPriorCore.sha256 }, fxPrior.tuple.priorTarballs[1]],
    };
    const rOldPrior = mod.rehearseOpenclawPin(tupleOldPrior, { dryRun: true, mock: false });
    expect(rOldPrior.ok).toBe(false);
    expect(rOldPrior.checks.sqlite_integrity.schemaErrors.some((e) => e.startsWith("prior_state_schema_below_live:"))).toBe(true);

    // 2. Partially malformed target openclaw.schemaVersions fails closed instead of falling back to tuple.expectedSchemas
    const badMetaCore = createFakePackageTarball({
      outDir: path.join(fxPrior.root, "tarballs"),
      fileName: "openclaw-bad-meta.tgz",
      pkgJson: {
        name: "openclaw",
        version: "2026.12.6",
        engines: stockPkg.engines,
        dependencies: stockPkg.dependencies,
        optionalDependencies: stockPkg.optionalDependencies,
        peerDependencies: stockPkg.peerDependencies,
        bundleDependencies: stockPkg.bundleDependencies,
        openclaw: { schemaVersions: { state: 42 } },
      },
      extraFiles: { "openclaw.mjs": "export default {};\n" },
    });
    const tupleBadMeta = {
      ...fxPrior.tuple,
      targetTarballs: [{ role: "core", path: badMetaCore.path, sha256: badMetaCore.sha256 }, fxPrior.tuple.targetTarballs[1]],
    };
    const rBadMeta = mod.rehearseOpenclawPin(tupleBadMeta, { dryRun: true, mock: false });
    expect(rBadMeta.ok).toBe(false);
    expect(rBadMeta.checks.openclaw_package_check.target.reason).toBe("invalid_declared_schema_versions");

    // 3. Implicit per-agent workspace without agents.defaults.workspace triggers ambiguous_multiple_workspaces
    const fxImp = buildFixture({ mode: "one-way", createSnapshot: false });
    tempDirs.push(fxImp.root);
    delete fxImp.tuple.workspaceDir;
    fs.writeFileSync(
      path.join(fxImp.realStateDir, "openclaw.json"),
      JSON.stringify({
        meta: { lastTouchedVersion: "2026.12.4" },
        agents: {
          entries: {
            main: { workspace: fxImp.workspaceDir },
            ops: {},
          },
        },
      }),
      { mode: 0o600 },
    );
    const rImp = mod.rehearseOpenclawPin(fxImp.tuple, { dryRun: true, mock: true });
    expect(rImp.ok).toBe(false);
    expect(rImp.checks.workspace_hash.reason).toBe("ambiguous_multiple_workspaces");
  });

  it("rejects tampered snapshot digest, missing required snapshot, missing completedForVersion, empty mountPoints, nested submounts, and invalid backup files", () => {
    const fx = buildFixture({ mode: "one-way", createSnapshot: true });
    tempDirs.push(fx.root);
    fs.writeFileSync(path.join(fx.realStateDir, ".alphaclaw", "openclaw.json.pre-2026.12.6"), '{"tampered":true}', { mode: 0o600 });
    const rTampered = mod.rehearseOpenclawPin(fx.tuple, { dryRun: true, mock: true });
    expect(rTampered.ok).toBe(false);
    expect(rTampered.checks.pre_upgrade_config_snapshot.reason).toBe("sha256_mismatch");

    const fxMissing = buildFixture({ mode: "one-way", createSnapshot: false });
    tempDirs.push(fxMissing.root);
    const rMissing = mod.rehearseOpenclawPin({ ...fxMissing.tuple, requireExistingSnapshot: true }, { dryRun: true, mock: true });
    expect(rMissing.ok).toBe(false);
    expect(rMissing.checks.pre_upgrade_config_snapshot.status).toBe("missing_snapshot");

    // Missing completedForVersion fails closed in dry-run (writer would skip capture as first_install)
    fs.writeFileSync(path.join(fxMissing.realStateDir, ".alphaclaw", "openclaw-boot-migration.json"), "{}", { mode: 0o600 });
    const rNoCompleted = mod.rehearseOpenclawPin(fxMissing.tuple, { dryRun: true, mock: true });
    expect(rNoCompleted.ok).toBe(false);
    expect(rNoCompleted.checks.pre_upgrade_config_snapshot.status).toBe("missing_completed_version");

    // Empty mountPoints Set and nested submounts inside stateDir fail closed
    const rEmptyMounts = mod.rehearseOpenclawPin(fx.tuple, { dryRun: true, mock: true, mountPoints: new Set() });
    expect(rEmptyMounts.ok).toBe(false);
    expect(rEmptyMounts.checks.swap_guard.reason).toBe("MOUNTINFO_UNAVAILABLE");

    const submount = path.join(fx.realStateDir, "workspace");
    const rSub = mod.rehearseOpenclawPin(fx.tuple, { dryRun: true, mock: true, mountPoints: new Set(["/", submount]) });
    expect(rSub.ok).toBe(false);
    expect(rSub.checks.swap_guard.reason).toBe("SUBMOUNT_INSIDE_TARGET_FORBIDDEN");

    // Empty backup file and world-writable backup parent fail closed
    const backupDir = path.join(fx.root, "backups");
    fs.mkdirSync(backupDir, { mode: 0o700 });
    const emptyBackup = path.join(backupDir, "empty.tar.gz");
    fs.writeFileSync(emptyBackup, "", { mode: 0o600 });
    const rEmptyBackup = mod.rehearseOpenclawPin({ ...fx.tuple, rollbackBackupPath: emptyBackup }, { dryRun: true, mock: true });
    expect(rEmptyBackup.ok).toBe(false);
    expect(rEmptyBackup.checks.rollback_backup.reason).toBe("empty_backup");

    const openDir = path.join(fx.root, "open-backups");
    fs.mkdirSync(openDir, { mode: 0o777 });
    fs.chmodSync(openDir, 0o777);
    const openBackup = path.join(openDir, "backup.tar.gz");
    fs.writeFileSync(openBackup, "archive-bytes", { mode: 0o600 });
    const rOpenParent = mod.rehearseOpenclawPin({ ...fx.tuple, rollbackBackupPath: openBackup }, { dryRun: true, mock: true });
    expect(rOpenParent.ok).toBe(false);
    expect(rOpenParent.checks.rollback_backup.reason).toBe("parent_mode_unsafe");
  });

  it("reads uncheckpointed WAL frames without mutating live dir, fails closed on unreadable/symlinked -wal, preserves verified snapshots on --ensure-snapshot, and rejects unknown tuple keys or secret exposure", () => {
    const fx = buildFixture({ mode: "one-way", createSnapshot: true, symlinkStateDir: true });
    tempDirs.push(fx.root);

    // 1. Keep WAL uncheckpointed with bumped user_version = 42 while reading read-only
    const stateDbPath = path.join(fx.realStateDir, "state", "openclaw.sqlite");
    const walDb = new DatabaseSync(stateDbPath);
    try {
      walDb.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; PRAGMA user_version = 42; INSERT INTO sentinel (label) VALUES ('live-wal');");
      const rWal = mod.checkSqliteIntegrity({
        stateDir: fx.stateDir,
        expectedSchemas: { prior: { state: 42, agent: 43 }, target: { state: 42, agent: 45 } },
        mode: "one-way",
      });
      expect(rWal.stateDb.ok).toBe(true);
      expect(rWal.stateDb.userVersion).toBe(42);
    } finally {
      walDb.close();
    }

    // Symlinked -wal sidecar fails closed instead of silently reading stale base file
    const walPath = `${stateDbPath}-wal`;
    const decoyWal = path.join(fx.root, "decoy-wal");
    fs.writeFileSync(decoyWal, "decoy");
    if (fs.existsSync(walPath)) fs.rmSync(walPath);
    fs.symlinkSync(decoyWal, walPath);
    const rSymWal = mod.checkSqliteIntegrity({ stateDir: fx.stateDir, mode: "one-way" });
    expect(rSymWal.stateDb.ok).toBe(false);
    expect(rSymWal.stateDb.errorCode).toBe("sqlite_read_failed");
    fs.rmSync(walPath);

    // 2. --ensure-snapshot preserves an existing verified snapshot on symlinked stateDir even if live openclaw.json changed or was stamped
    const origSnapPath = path.join(fx.realStateDir, ".alphaclaw", "openclaw.json.pre-2026.12.6");
    const origSnapBytes = fs.readFileSync(origSnapPath, "utf8");
    fs.writeFileSync(
      path.join(fx.realStateDir, "openclaw.json"),
      JSON.stringify({
        meta: { lastTouchedVersion: "2026.12.6" },
        channels: { telegram: { botToken: "top-secret-bot-token-never-export" } },
        agents: { defaults: { workspace: fx.workspaceDir } },
      }),
      { mode: 0o600 },
    );
    const snapCheck = mod.checkPreUpgradeConfigSnapshot({
      ...fx.tuple,
      dryRun: false,
      ensureSnapshot: true,
    });
    expect(snapCheck.ok).toBe(true);
    expect(snapCheck.status).toBe("verified");
    expect(fs.readFileSync(origSnapPath, "utf8")).toBe(origSnapBytes);
    expect(JSON.stringify(snapCheck)).not.toContain("top-secret-bot-token-never-export");

    // 3. Unverified snapshot file + live config stamped > targetPin fails closed without overwriting snapshot
    const fxUnver = buildFixture({ mode: "one-way", createSnapshot: false });
    tempDirs.push(fxUnver.root);
    const orphanSnap = path.join(fxUnver.realStateDir, ".alphaclaw", "openclaw.json.pre-2026.12.6");
    fs.writeFileSync(orphanSnap, '{"original":true}', { mode: 0o600 });
    fs.writeFileSync(
      path.join(fxUnver.realStateDir, "openclaw.json"),
      JSON.stringify({ meta: { lastTouchedVersion: "2026.12.9" }, agents: { defaults: { workspace: fxUnver.workspaceDir } } }),
      { mode: 0o600 },
    );
    const rOverwriteGuard = mod.checkPreUpgradeConfigSnapshot({ ...fxUnver.tuple, dryRun: false, ensureSnapshot: true });
    expect(rOverwriteGuard.ok).toBe(false);
    expect(rOverwriteGuard.status).toBe("unverified_after_stamp");
    expect(fs.readFileSync(orphanSnap, "utf8")).toBe('{"original":true}');

    // 4. Dry-run rejects completedForVersion mismatch with priorPin, unknown tuple keys, and multi-agent explicit defaults.workspace ambiguity
    const fxMismatch = buildFixture({ mode: "one-way", createSnapshot: false });
    tempDirs.push(fxMismatch.root);
    fs.writeFileSync(
      path.join(fxMismatch.realStateDir, ".alphaclaw", "openclaw-boot-migration.json"),
      JSON.stringify({ completedForVersion: "2026.12.2", at: Date.now() - 5000 }),
      { mode: 0o600 },
    );
    const rMismatch = mod.rehearseOpenclawPin(fxMismatch.tuple, { dryRun: true, mock: true });
    expect(rMismatch.ok).toBe(false);
    expect(rMismatch.checks.pre_upgrade_config_snapshot.status).toBe("completed_version_mismatch");

    const rTypo = mod.validateTuple({ ...fx.tuple, requireRollBackBackup: true });
    expect(rTypo.ok).toBe(false);
    expect(rTypo.errors.some((e) => e.includes("unknown tuple key: requireRollBackBackup"))).toBe(true);

    const fxExpWs = buildFixture({ mode: "one-way", createSnapshot: false });
    tempDirs.push(fxExpWs.root);
    delete fxExpWs.tuple.workspaceDir;
    fs.writeFileSync(
      path.join(fxExpWs.realStateDir, "openclaw.json"),
      JSON.stringify({
        meta: { lastTouchedVersion: "2026.12.4" },
        agents: {
          ownership: "explicit",
          defaults: { workspace: fxExpWs.workspaceDir },
          entries: { main: {}, ops: {} },
        },
      }),
      { mode: 0o600 },
    );
    const rExpWs = mod.rehearseOpenclawPin(fxExpWs.tuple, { dryRun: true, mock: true });
    expect(rExpWs.ok).toBe(false);
    expect(rExpWs.checks.workspace_hash.reason).toBe("ambiguous_multiple_workspaces");

    // 5. Extra schema family (e.g. workboard) advancing fails schema-neutral mode
    const rExtraFamily = mod.checkSqliteIntegrity({
      stateDir: fx.stateDir,
      priorDeclaredSchemas: { state: 41, agent: 43, workboard: 1 },
      targetDeclaredSchemas: { state: 41, agent: 43, workboard: 2 },
      mode: "schema-neutral",
    });
    expect(rExtraFamily.ok).toBe(false);
    expect(rExtraFamily.schemaAdvances).toBe(true);
    expect(rExtraFamily.schemaErrors).toContain("schema_advance_in_schema_neutral_mode");
  });
});
