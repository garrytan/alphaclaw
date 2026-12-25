// openclaw-boot-migration.js: `openclaw doctor --fix` runs once per pinned
// OpenClaw version, before the gateway starts. Hermetic: real temp dirs, an
// injected runDoctorFix, a fixed clock.
const fs = require("fs");
const os = require("os");
const path = require("path");

const {
  kBootMigrationFileName,
  kRememberedFailureRetryMs,
  ensureVerifiedPreUpgradeConfig,
  keepPreUpgradeConfig,
  readCompletedForVersion,
  readMigrationRecord,
  recordDoctorCompletedForPin,
  recordDoctorOutcome,
  runBootMigration,
} = require("../../lib/server/openclaw-boot-migration");
const { createDoctorOutputFacts, summarizeDoctorResult } = require("../../lib/server/doctor-outcome");

const kNow = 1_788_681_600_000;
const silentLogger = () => ({ log: vi.fn(), warn: vi.fn() });

const createBox = ({ withConfig = true } = {}) => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "alphaclaw-boot-migration-"));
  const openclawDir = path.join(rootDir, ".openclaw");
  const managedDir = path.join(openclawDir, ".alphaclaw");
  fs.mkdirSync(managedDir, { recursive: true });
  if (withConfig) fs.writeFileSync(path.join(openclawDir, "openclaw.json"), "{}\n");
  return { rootDir, openclawDir, managedDir, recordPath: path.join(managedDir, kBootMigrationFileName) };
};

describe("server/openclaw-boot-migration", () => {
  const boxes = [];
  const newBox = (options) => {
    const box = createBox(options);
    boxes.push(box.rootDir);
    return box;
  };
  afterEach(() => {
    for (const dir of boxes.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  it("runs doctor --fix for a version it never completed, records it, and never runs it again for that version", async () => {
    const box = newBox();
    const runDoctorFix = vi.fn(async () => ({ ok: true }));
    const operation = { signal: new AbortController().signal };
    const logger = silentLogger();
    const run = () =>
      runBootMigration({ ...box, installedVersion: "2026.9.8", runDoctorFix, operation, timeoutMs: 1234, nowFn: () => kNow, logger });

    await expect(run()).resolves.toMatchObject({ status: "ok", ran: true, captureUnavailable: null });
    expect(runDoctorFix).toHaveBeenCalledTimes(1);
    expect(runDoctorFix).toHaveBeenCalledWith({ timeoutMs: 1234, operation, source: "boot" });
    expect(JSON.parse(fs.readFileSync(box.recordPath, "utf8"))).toEqual({ completedForVersion: "2026.9.8", at: kNow });
    expect(logger.log).toHaveBeenCalledWith("[alphaclaw] OpenClaw 2026.9.8: running doctor --fix before the gateway starts");

    await expect(run()).resolves.toEqual({ status: "ok", ran: false });
    expect(runDoctorFix).toHaveBeenCalledTimes(1);
  });

  it("a new pin runs doctor again and names the version it moves from", async () => {
    const box = newBox();
    recordDoctorCompletedForPin({ managedDir: box.managedDir, version: "2026.9.3", nowFn: () => kNow - 1 });
    const runDoctorFix = vi.fn(async () => ({ ok: true }));
    const logger = silentLogger();

    await expect(
      runBootMigration({ ...box, installedVersion: "2026.9.8", runDoctorFix, nowFn: () => kNow, logger }),
    ).resolves.toMatchObject({ status: "ok", ran: true });
    expect(runDoctorFix).toHaveBeenCalledTimes(1);
    expect(logger.log).toHaveBeenCalledWith("[alphaclaw] OpenClaw 2026.9.3 → 2026.9.8: running doctor --fix before the gateway starts");
    expect(readCompletedForVersion({ managedDir: box.managedDir })).toBe("2026.9.8");
  });

  it("records the pin upgrade's duration only for a real version change, and other Doctor runs leave it alone", async () => {
    const box = newBox();
    let now = kNow;
    const runDoctorFix = vi.fn(async () => {
      now += 632_000;
      return { ok: true };
    });
    await runBootMigration({ ...box, installedVersion: "2026.10.7", runDoctorFix, nowFn: () => now, logger: silentLogger() });
    expect(readMigrationRecord({ managedDir: box.managedDir }).lastPinUpgrade).toBeUndefined();

    await runBootMigration({ ...box, installedVersion: "2026.10.8", runDoctorFix, nowFn: () => now, logger: silentLogger() });
    const pinUpgrade = { durationMs: 632_000, fromVersion: "2026.10.7", toVersion: "2026.10.8", at: now };
    expect(readMigrationRecord({ managedDir: box.managedDir }).lastPinUpgrade).toEqual(pinUpgrade);

    recordDoctorOutcome({ managedDir: box.managedDir, outcome: { status: "ok", source: "repair", durationMs: 4_000, openclawVersion: "2026.10.8", at: now } });
    expect(readMigrationRecord({ managedDir: box.managedDir }).lastPinUpgrade).toEqual(pinUpgrade);
  });

  it("keeps openclaw.json from before a pin change's Doctor, once per target version, and a first install keeps none", async () => {
    const box = newBox();
    fs.writeFileSync(path.join(box.openclawDir, "openclaw.json"), '{"meta":{"lastTouchedVersion":"2026.10.9"}}\n');
    const copyPath = path.join(box.managedDir, "openclaw.json.pre-2026.11.2");
    const runDoctorFix = vi.fn(async () => {
      fs.writeFileSync(path.join(box.openclawDir, "openclaw.json"), '{"meta":{"lastTouchedVersion":"2026.11.2"}}\n');
      return { ok: false, code: 1, stdout: "Failing check sessions: refused\n" };
    });
    const onDoctorStart = vi.fn();
    await runBootMigration({ ...box, installedVersion: "2026.10.9", runDoctorFix: async () => ({ ok: true }), nowFn: () => kNow - 5, logger: silentLogger() });
    expect(fs.readdirSync(box.managedDir).filter((name) => name.startsWith("openclaw.json.pre-"))).toEqual([]);

    const logger = silentLogger();
    await runBootMigration({ ...box, installedVersion: "2026.11.2", runDoctorFix, onDoctorStart, nowFn: () => kNow, logger });
    expect(fs.readFileSync(copyPath, "utf8")).toBe('{"meta":{"lastTouchedVersion":"2026.10.9"}}\n');
    expect(fs.statSync(copyPath).mode & 0o777).toBe(0o600);
    expect(onDoctorStart).toHaveBeenCalledWith({ fromVersion: "2026.10.9", toVersion: "2026.11.2", preUpgradeConfigPath: copyPath });
    expect(readMigrationRecord({ managedDir: box.managedDir }).preUpgradeConfig).toEqual({
      path: copyPath,
      fromVersion: "2026.10.9",
      toVersion: "2026.11.2",
      bytes: 44,
      sha256: require("crypto").createHash("sha256").update('{"meta":{"lastTouchedVersion":"2026.10.9"}}\n').digest("hex"),
      at: kNow,
    });
    expect(logger.log).toHaveBeenCalledWith(`[alphaclaw] openclaw.json from before the upgrade to OpenClaw 2026.11.2 is kept at ${copyPath}`);

    await runBootMigration({ ...box, installedVersion: "2026.11.2", runDoctorFix, nowFn: () => kNow + kRememberedFailureRetryMs + 1, logger: silentLogger() });
    expect(runDoctorFix).toHaveBeenCalledTimes(2);
    expect(fs.readFileSync(copyPath, "utf8")).toBe('{"meta":{"lastTouchedVersion":"2026.10.9"}}\n');
  });

  it("a torn or unrecorded copy is rewritten while openclaw.json is still the old version's, and never from a file the new version stamped", async () => {
    const box = newBox();
    recordDoctorCompletedForPin({ managedDir: box.managedDir, version: "2026.10.9", nowFn: () => kNow - 1 });
    const config = path.join(box.openclawDir, "openclaw.json");
    const copyPath = path.join(box.managedDir, "openclaw.json.pre-2026.11.2");
    const old = '{"meta":{"lastTouchedVersion":"2026.10.9"}}\n';
    fs.writeFileSync(config, old);
    fs.writeFileSync(copyPath, "");
    const onDoctorStart = vi.fn();
    const runDoctorFix = vi.fn(async () => {
      fs.writeFileSync(config, '{"meta":{"lastTouchedVersion":"2026.11.2"}}\n');
      return { ok: false, code: 1, stdout: "Failing check sessions: refused\n" };
    });
    await runBootMigration({ ...box, installedVersion: "2026.11.2", runDoctorFix, onDoctorStart, nowFn: () => kNow, logger: silentLogger() });
    expect(fs.readFileSync(copyPath, "utf8")).toBe(old);
    expect(onDoctorStart).toHaveBeenLastCalledWith(expect.objectContaining({ preUpgradeConfigPath: copyPath }));

    fs.writeFileSync(copyPath, '{"meta":');
    const logger = silentLogger();
    await runBootMigration({ ...box, installedVersion: "2026.11.2", runDoctorFix, onDoctorStart, nowFn: () => kNow + kRememberedFailureRetryMs + 1, logger });
    expect(fs.readFileSync(copyPath, "utf8")).toBe('{"meta":');
    expect(onDoctorStart).toHaveBeenLastCalledWith(expect.objectContaining({ preUpgradeConfigPath: null }));
    expect(logger.warn).toHaveBeenCalledWith(`[alphaclaw] no verified copy of openclaw.json from before the upgrade to OpenClaw 2026.11.2: the current file was already written by 2026.11.2, and ${copyPath} is left as it is`);
  });

  it("going back to an older pin keeps no copy and never overwrites the earlier upgrade's copy or its record", async () => {
    const box = newBox();
    const older = path.join(box.managedDir, "openclaw.json.pre-2026.11.2");
    const newer = path.join(box.managedDir, "openclaw.json.pre-2026.11.3");
    const olderContent = '{"meta":{"lastTouchedVersion":"2026.10.9"}}\n';
    const newerContent = '{"meta":{"lastTouchedVersion":"2026.11.2"}}\n';
    fs.writeFileSync(older, olderContent);
    fs.writeFileSync(newer, newerContent);
    const kept = { path: newer, fromVersion: "2026.11.2", toVersion: "2026.11.3", bytes: newerContent.length, sha256: require("crypto").createHash("sha256").update(newerContent).digest("hex"), at: kNow - 10 };
    recordDoctorCompletedForPin({ managedDir: box.managedDir, version: "2026.11.3", nowFn: () => kNow - 1 });
    const recordPath = path.join(box.managedDir, kBootMigrationFileName);
    fs.writeFileSync(recordPath, JSON.stringify({ ...JSON.parse(fs.readFileSync(recordPath, "utf8")), preUpgradeConfig: kept }));
    fs.writeFileSync(path.join(box.openclawDir, "openclaw.json"), '{"meta":{"lastTouchedVersion":"2026.11.3"}}\n');
    const onDoctorStart = vi.fn();
    const runDoctorFix = vi.fn(async () => ({ ok: false, code: 1, stdout: "older than the config last written by OpenClaw 2026.11.3\n" }));
    await runBootMigration({ ...box, installedVersion: "2026.11.2", runDoctorFix, onDoctorStart, nowFn: () => kNow, logger: silentLogger() });
    expect(fs.readFileSync(older, "utf8")).toBe(olderContent);
    expect(fs.readFileSync(newer, "utf8")).toBe(newerContent);
    expect(readMigrationRecord({ managedDir: box.managedDir }).preUpgradeConfig).toEqual(kept);
    expect(onDoctorStart).toHaveBeenLastCalledWith(expect.objectContaining({ preUpgradeConfigPath: null }));
  });

  it("a copy that cannot be kept is logged and the upgrade goes ahead", async () => {
    const box = newBox();
    recordDoctorCompletedForPin({ managedDir: box.managedDir, version: "2026.10.9", nowFn: () => kNow - 1 });
    const fsModule = {
      ...fs,
      renameSync: (from, to) => {
        if (String(to).includes("openclaw.json.pre-")) throw new Error("EROFS: read-only file system");
        return fs.renameSync(from, to);
      },
    };
    const logger = silentLogger();
    const runDoctorFix = vi.fn(async () => ({ ok: true }));
    await expect(runBootMigration({ ...box, installedVersion: "2026.11.2", runDoctorFix, fsModule, nowFn: () => kNow, logger })).resolves.toMatchObject({ ran: true });
    expect(readMigrationRecord({ managedDir: box.managedDir }).preUpgradeConfig).toBeUndefined();
    expect(runDoctorFix).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("[alphaclaw] could not keep a copy of openclaw.json before the upgrade to OpenClaw 2026.11.2"));
  });

  it("ensureVerifiedPreUpgradeConfig reuses keepPreUpgradeConfig and fails closed on copy, receipt-write, or corrupt-record errors", () => {
    expect(typeof keepPreUpgradeConfig).toBe("function");

    // Corrupt openclaw-boot-migration.json fails closed instead of looking like a first install.
    const corrupt = newBox();
    fs.writeFileSync(path.join(corrupt.openclawDir, "openclaw.json"), '{"meta":{"lastTouchedVersion":"2026.10.9"}}\n');
    fs.writeFileSync(corrupt.recordPath, "{not-json");
    expect(
      ensureVerifiedPreUpgradeConfig({ ...corrupt, installedVersion: "2026.11.2", nowFn: () => kNow, logger: silentLogger() }),
    ).toMatchObject({ ok: false, status: "failed", reason: "migration_record_unreadable" });

    // Receipt-write failure after writing copy leaves recoverable bytes on disk without claiming verification.
    const receiptFail = newBox();
    const oldConfig = '{"meta":{"lastTouchedVersion":"2026.10.9"}}\n';
    fs.writeFileSync(path.join(receiptFail.openclawDir, "openclaw.json"), oldConfig);
    recordDoctorCompletedForPin({ managedDir: receiptFail.managedDir, version: "2026.10.9", nowFn: () => kNow - 1 });
    const failRecordFs = {
      ...fs,
      renameSync: (from, to) => {
        if (String(to).endsWith(kBootMigrationFileName)) throw new Error("EROFS: record write blocked");
        return fs.renameSync(from, to);
      },
    };
    expect(
      ensureVerifiedPreUpgradeConfig({
        ...receiptFail,
        installedVersion: "2026.11.2",
        fsModule: failRecordFs,
        nowFn: () => kNow,
        logger: silentLogger(),
      }),
    ).toMatchObject({ ok: false, status: "failed", reason: "snapshot_unverified" });
    const copyPath = path.join(receiptFail.managedDir, "openclaw.json.pre-2026.11.2");
    expect(fs.readFileSync(copyPath, "utf8")).toBe(oldConfig);
    expect(fs.statSync(copyPath).mode & 0o777).toBe(0o600);
    expect(readMigrationRecord({ managedDir: receiptFail.managedDir }).preUpgradeConfig).toBeUndefined();

    // Retry with writable fs completes verification cleanly.
    expect(
      ensureVerifiedPreUpgradeConfig({
        ...receiptFail,
        installedVersion: "2026.11.2",
        nowFn: () => kNow + 1,
        logger: silentLogger(),
      }),
    ).toEqual({ ok: true, status: "kept", reason: null, path: copyPath });
    expect(readMigrationRecord({ managedDir: receiptFail.managedDir }).preUpgradeConfig).toMatchObject({
      path: copyPath,
      fromVersion: "2026.10.9",
      toVersion: "2026.11.2",
    });
  });

  it("refreshes openclaw.json.pre-<pin> on a second upgrade after rollback and config edits while still reusing retries of the same upgrade", async () => {
    const box = newBox();
    const configPath = path.join(box.openclawDir, "openclaw.json");
    const copyPath = path.join(box.managedDir, "openclaw.json.pre-2026.11.2");
    const initialConfig = '{"meta":{"lastTouchedVersion":"2026.10.9"},"edited":false}\n';
    const editedConfig = '{"meta":{"lastTouchedVersion":"2026.10.9"},"edited":true}\n';
    const stampedConfig = '{"meta":{"lastTouchedVersion":"2026.11.2"},"edited":true}\n';

    // Upgrade 1: 2026.10.9 -> 2026.11.2
    fs.writeFileSync(configPath, initialConfig);
    recordDoctorCompletedForPin({ managedDir: box.managedDir, version: "2026.10.9", nowFn: () => kNow - 10 });
    expect(
      ensureVerifiedPreUpgradeConfig({ ...box, installedVersion: "2026.11.2", nowFn: () => kNow, logger: silentLogger() }),
    ).toEqual({ ok: true, status: "kept", reason: null, path: copyPath });
    expect(fs.readFileSync(copyPath, "utf8")).toBe(initialConfig);

    // Same-boot config normalization before Doctor mutates unstamped openclaw.json:
    // Doctor's keepPreUpgradeConfig MUST preserve the original bin-phase snapshot, not overwrite it with normalized bytes.
    const normalizedConfig = '{"meta":{"lastTouchedVersion":"2026.10.9"},"normalized":true}\n';
    fs.writeFileSync(configPath, normalizedConfig);
    expect(
      keepPreUpgradeConfig({ ...box, installedVersion: "2026.11.2", completedForVersion: "2026.10.9", nowFn: () => kNow + 20, logger: silentLogger() }),
    ).toBe(copyPath);
    expect(fs.readFileSync(copyPath, "utf8")).toBe(initialConfig);

    // Roll back to 2026.10.9 (B's Doctor never completed, so A's Doctor skips without running,
    // but runBootMigration records the return to A by advancing record.at past preUpgradeConfig.at).
    fs.writeFileSync(configPath, initialConfig);
    const doctorOnRollback = vi.fn(async () => ({ ok: true }));
    await expect(
      runBootMigration({
        ...box,
        installedVersion: "2026.10.9",
        runDoctorFix: doctorOnRollback,
        nowFn: () => kNow + 100,
        logger: silentLogger(),
      }),
    ).resolves.toMatchObject({ status: "ok", ran: false });
    expect(doctorOnRollback).not.toHaveBeenCalled();

    // Operator edits openclaw.json while back on A.
    fs.writeFileSync(configPath, editedConfig);

    // If .alphaclaw is unwritable on retry after rollback, fail closed instead of certifying the stale T1 snapshot.
    const blockedRefreshFs = {
      ...fs,
      renameSync: (from, to) => {
        if (String(to).includes("openclaw.json.pre-")) throw new Error("EROFS: read-only file system");
        return fs.renameSync(from, to);
      },
    };
    expect(
      ensureVerifiedPreUpgradeConfig({
        ...box,
        installedVersion: "2026.11.2",
        fsModule: blockedRefreshFs,
        nowFn: () => kNow + 150,
        logger: silentLogger(),
      }),
    ).toMatchObject({ ok: false, status: "failed", reason: "snapshot_unverified" });

    // Upgrade 2 to the same 2026.11.2 target with writable fs captures the edited config, not the stale first-upgrade copy.
    expect(
      ensureVerifiedPreUpgradeConfig({ ...box, installedVersion: "2026.11.2", nowFn: () => kNow + 200, logger: silentLogger() }),
    ).toEqual({ ok: true, status: "kept", reason: null, path: copyPath });
    expect(fs.readFileSync(copyPath, "utf8")).toBe(editedConfig);

    // A retry or Doctor phase for Upgrade 2 (even after openclaw.json is stamped) reuses Upgrade 2's refreshed copy.
    fs.writeFileSync(configPath, stampedConfig);
    const onDoctorStart = vi.fn();
    await runBootMigration({
      ...box,
      installedVersion: "2026.11.2",
      runDoctorFix: async () => ({ ok: true }),
      onDoctorStart,
      nowFn: () => kNow + 300,
      logger: silentLogger(),
    });
    expect(onDoctorStart).toHaveBeenCalledWith({
      fromVersion: "2026.10.9",
      toVersion: "2026.11.2",
      preUpgradeConfigPath: copyPath,
    });
    expect(fs.readFileSync(copyPath, "utf8")).toBe(editedConfig);
  });

  it("resolves legacy openclaw-channel-state.json completion before classifying a boot as a first install and fails closed if corrupt", async () => {
    const { retireReleaseChannelAtBoot } = require("../../lib/server/openclaw-channel-retirement");
    const box = newBox();
    const configPath = path.join(box.openclawDir, "openclaw.json");
    const copyPath = path.join(box.managedDir, "openclaw.json.pre-2026.11.2");
    const oldConfig = '{"meta":{"lastTouchedVersion":"2026.10.9"}}\n';
    fs.writeFileSync(configPath, oldConfig);
    fs.writeFileSync(
      path.join(box.managedDir, "openclaw-channel-state.json"),
      JSON.stringify({ applied: { channel: "stable", version: "2026.10.9" }, configMigration: { completedForVersion: "2026.10.9" } }),
    );

    // Bin-phase package apply runs before retireReleaseChannelAtBoot: must recognize 2026.10.9 and snapshot.
    expect(
      ensureVerifiedPreUpgradeConfig({ ...box, installedVersion: "2026.11.2", nowFn: () => kNow, logger: silentLogger() }),
    ).toEqual({ ok: true, status: "kept", reason: null, path: copyPath });
    expect(fs.readFileSync(copyPath, "utf8")).toBe(oldConfig);

    // Subsequent Codex stamp + retireReleaseChannelAtBoot + Doctor still reuse the verified bin-phase copy.
    fs.writeFileSync(configPath, '{"meta":{"lastTouchedVersion":"2026.11.2"}}\n');
    retireReleaseChannelAtBoot({ managedDir: box.managedDir, rootDir: box.rootDir, pinVersion: "2026.11.2", nowFn: () => kNow + 50, logger: silentLogger() });
    const onDoctorStart = vi.fn();
    await runBootMigration({
      ...box,
      installedVersion: "2026.11.2",
      runDoctorFix: async () => ({ ok: true }),
      onDoctorStart,
      nowFn: () => kNow + 100,
      logger: silentLogger(),
    });
    expect(onDoctorStart).toHaveBeenCalledWith({
      fromVersion: "2026.10.9",
      toVersion: "2026.11.2",
      preUpgradeConfigPath: copyPath,
    });
    expect(fs.readFileSync(copyPath, "utf8")).toBe(oldConfig);

    // Corrupt legacy openclaw-channel-state.json fails closed instead of looking like a first install.
    const corrupt = newBox();
    fs.writeFileSync(path.join(corrupt.openclawDir, "openclaw.json"), oldConfig);
    fs.writeFileSync(path.join(corrupt.managedDir, "openclaw-channel-state.json"), "{broken");
    expect(
      ensureVerifiedPreUpgradeConfig({ ...corrupt, installedVersion: "2026.11.2", nowFn: () => kNow, logger: silentLogger() }),
    ).toMatchObject({ ok: false, status: "failed", reason: "migration_record_unreadable" });
  });

  it("does not misclassify a JSON5 config whose comment mentions the target version as already stamped", () => {
    const box = newBox();
    const configPath = path.join(box.openclawDir, "openclaw.json");
    const copyPath = path.join(box.managedDir, "openclaw.json.pre-2026.11.4");
    const json5Old = [
      "{",
      "  // upgrade note: lastTouchedVersion: '2026.11.4'",
      '  /* meta: { "lastTouchedVersion": "2026.11.4" } */',
      "  meta: {",
      "    lastTouchedVersion: '2026.11.3',",
      "  },",
      "  gateway: { url: 'https://example.com//not-a-comment', },",
      "}",
      "",
    ].join("\n");
    fs.writeFileSync(configPath, json5Old);
    recordDoctorCompletedForPin({ managedDir: box.managedDir, version: "2026.11.3", nowFn: () => kNow - 10 });

    // If snapshot write fails, must fail closed instead of returning already_stamped.
    const failCopyFs = {
      ...fs,
      renameSync: (from, to) => {
        if (String(to).includes("openclaw.json.pre-")) throw new Error("EROFS: read-only");
        return fs.renameSync(from, to);
      },
    };
    expect(
      ensureVerifiedPreUpgradeConfig({
        ...box,
        installedVersion: "2026.11.4",
        fsModule: failCopyFs,
        nowFn: () => kNow,
        logger: silentLogger(),
      }),
    ).toMatchObject({ ok: false, status: "failed", reason: "snapshot_unverified" });

    // With writable fs, snapshots the exact JSON5 bytes verbatim.
    expect(
      ensureVerifiedPreUpgradeConfig({ ...box, installedVersion: "2026.11.4", nowFn: () => kNow + 1, logger: silentLogger() }),
    ).toEqual({ ok: true, status: "kept", reason: null, path: copyPath });
    expect(fs.readFileSync(copyPath, "utf8")).toBe(json5Old);

    // When the real JSON5 meta.lastTouchedVersion IS 2026.11.4, recognizes it as stamped and keeps the earlier snapshot.
    const json5Stamped = "{\n  // old note\n  meta: { lastTouchedVersion: '2026.11.4', },\n}\n";
    fs.writeFileSync(configPath, json5Stamped);
    expect(
      ensureVerifiedPreUpgradeConfig({ ...box, installedVersion: "2026.11.4", nowFn: () => kNow + 2, logger: silentLogger() }),
    ).toEqual({ ok: true, status: "kept", reason: null, path: copyPath });
    expect(fs.readFileSync(copyPath, "utf8")).toBe(json5Old);

    // Unparseable JSON5 without a verified copy fails closed rather than claiming already_stamped.
    const unparseable = newBox();
    fs.writeFileSync(path.join(unparseable.openclawDir, "openclaw.json"), "{ meta: { lastTouchedVersion: '2026.11.4' } /* unclosed");
    recordDoctorCompletedForPin({ managedDir: unparseable.managedDir, version: "2026.11.3", nowFn: () => kNow - 10 });
    expect(
      ensureVerifiedPreUpgradeConfig({
        ...unparseable,
        installedVersion: "2026.11.4",
        fsModule: failCopyFs,
        nowFn: () => kNow + 3,
        logger: silentLogger(),
      }),
    ).toMatchObject({ ok: false, status: "failed", reason: "snapshot_unverified" });
  });

  it("rejects symlinked or world-readable pre-upgrade copies and rewrites them as private regular 0600 files", () => {
    const box = newBox();
    const configPath = path.join(box.openclawDir, "openclaw.json");
    const copyPath = path.join(box.managedDir, "openclaw.json.pre-2026.11.4");
    const oldConfig = '{"meta":{"lastTouchedVersion":"2026.11.3"}}\n';
    fs.writeFileSync(configPath, oldConfig);
    recordDoctorCompletedForPin({ managedDir: box.managedDir, version: "2026.11.3", nowFn: () => kNow - 10 });
    expect(
      ensureVerifiedPreUpgradeConfig({ ...box, installedVersion: "2026.11.4", nowFn: () => kNow, logger: silentLogger() }),
    ).toEqual({ ok: true, status: "kept", reason: null, path: copyPath });

    // Relax permissions to 0644 -> must not trust as verified; rewrites with 0600.
    fs.chmodSync(copyPath, 0o644);
    expect(
      ensureVerifiedPreUpgradeConfig({ ...box, installedVersion: "2026.11.4", nowFn: () => kNow + 1, logger: silentLogger() }),
    ).toEqual({ ok: true, status: "kept", reason: null, path: copyPath });
    expect(fs.statSync(copyPath).mode & 0o777).toBe(0o600);

    // Replace copy with a symlink pointing at live openclaw.json -> must not trust as verified; replaces with regular 0600 file.
    fs.unlinkSync(copyPath);
    fs.symlinkSync(configPath, copyPath);
    expect(
      ensureVerifiedPreUpgradeConfig({ ...box, installedVersion: "2026.11.4", nowFn: () => kNow + 2, logger: silentLogger() }),
    ).toEqual({ ok: true, status: "kept", reason: null, path: copyPath });
    expect(fs.lstatSync(copyPath).isSymbolicLink()).toBe(false);
    expect(fs.lstatSync(copyPath).isFile()).toBe(true);
    expect(fs.lstatSync(copyPath).mode & 0o777).toBe(0o600);
  });

  it.each([
    ["an unexplained exit", { ok: false, code: 1 }, "exit_1"],
    ["a timeout", { ok: false, timedOut: true }, "timed_out"],
    ["a cancellation", { ok: false, cancelled: true }, "cancelled"],
    ["no space", { ok: false, code: 1, stdout: "Error: ENOSPC: no space left on device, write\n" }, "disk_full"],
    ["no result", null, "failed"],
  ])("%s: transient — notifies once, remembers nothing and still returns (the gateway starts anyway)", async (_label, result, reason) => {
    const box = newBox();
    recordDoctorCompletedForPin({ managedDir: box.managedDir, version: "2026.9.3", nowFn: () => kNow - 1 });
    const notify = vi.fn(async () => {});
    const logger = silentLogger();

    await expect(
      runBootMigration({ ...box, installedVersion: "2026.9.8", runDoctorFix: async () => result, notify, nowFn: () => kNow, logger }),
    ).resolves.toMatchObject({ status: "failed", ran: true, reason, class: "transient" });
    expect(readCompletedForVersion({ managedDir: box.managedDir })).toBe("2026.9.3");
    expect(readMigrationRecord({ managedDir: box.managedDir }).failed).toBeUndefined();
    expect(notify).toHaveBeenCalledTimes(1);
    const [message, options] = notify.mock.calls[0];
    expect(message).toContain("OpenClaw 2026.9.8");
    expect(message).toContain(`did not complete (${reason})`);
    expect(message).toContain("The gateway is starting anyway");
    expect(options).toEqual({ eventType: "health", id: "boot-migration-failed-2026.9.8" });
    expect(logger.warn).toHaveBeenCalledWith(
      `[alphaclaw] doctor --fix for OpenClaw 2026.9.8 did not complete (${reason}); starting the gateway anyway`,
    );
  });

  // Real `openclaw doctor --fix --yes` output on OpenClaw 2026.10.2 for a
  // state dir carrying a legacy plugins/installs.json (exit 1), trimmed.
  const kUpgradeWindowRefusalOutput = [
    "┌  OpenClaw doctor",
    "◇  Doctor warnings ─────────────────────────────────────────────────────────╮",
    "│                                                                           │",
    "│  - Plugin install index /data/.openclaw/plugins/installs.json             │",
    "│    predates the July 2026 upgrade support window and was left             │",
    "│    unchanged. Run openclaw doctor --fix on 2026.9.5 with a pre-update     │",
    "│    backup before upgrading again:                                         │",
    "│    https://docs.openclaw.ai/install/updating#upgrading-very-old-versions  │",
    "│                                                                           │",
    "├───────────────────────────────────────────────────────────────────────────╯",
    "Doctor stopped because a state migration refused to continue. Resolve the reported migration failure before retrying. Later repairs were not run.",
    "Failing check plugin-install-index (unsupported-plugin-install-index): Plugin install index [redacted-path]",
    'Failing check session-entry-state (blocked-by-prior-refusal): Migration step "session-entry-state" was not run because prior step "plugin-install-index" refused execution.',
    "",
  ].join("\n");

  const runFailed = async (result, expected) => {
    const box = newBox();
    const notify = vi.fn(async () => {});
    await expect(
      runBootMigration({ ...box, installedVersion: "2026.10.2", runDoctorFix: async () => result, notify, logger: silentLogger() }),
    ).resolves.toMatchObject({ status: "failed", ran: true, ...expected });
    expect(notify).toHaveBeenCalledTimes(1);
    return notify.mock.calls[0][0];
  };

  it("names the 2026.9.5 bridge release when doctor refuses pre-July-2026 state, and never points it at the live state", async () => {
    const message = await runFailed({
      ok: false,
      code: 1,
      stdout: kUpgradeWindowRefusalOutput,
      lastOutputLine: 'Failing check session-entry-state (blocked-by-prior-refusal): Migration step "session-entry-state" was not run',
    }, { reason: "upgrade_window_refused", class: "deterministic" });
    expect(message).toContain("refused to migrate state that predates OpenClaw's July 2026 upgrade support window");
    expect(message).toContain("Leave the current state directory untouched");
    expect(message).toContain("restore it into a separate directory, run `openclaw doctor --fix` with OpenClaw 2026.9.5 there");
    expect(message).toContain("Without such a backup OpenClaw cannot migrate this state automatically");
    expect(message).not.toContain("redeploy");
    expect(message).toContain(
      'OpenClaw said: "Failing check plugin-install-index (unsupported-plugin-install-index): Plugin install index [redacted-path]"',
    );
    expect(message).not.toContain("the watchdog repairs and reports it");
  });

  it("a workspace-alias stop is remembered with both paths and the notice points to Confirm the workspace moved", async () => {
    const box = newBox();
    const notify = vi.fn(async () => {});
    const stderr =
      "Failing check workspace-state (step-threw): Workspace path /data/.openclaw/workspace now resolves to /data/repo/sub/workspace, but its saved setup records belong to /data/.openclaw/workspace. Incoming messages cann\n";
    await expect(
      runBootMigration({ ...box, installedVersion: "2026.10.7", runDoctorFix: async () => ({ ok: false, code: 1, stdout: "", stderr }), notify, nowFn: () => kNow, logger: silentLogger() }),
    ).resolves.toMatchObject({ status: "failed", reason: "workspace_moved", class: "deterministic" });
    expect(readMigrationRecord({ managedDir: box.managedDir }).failed).toMatchObject({
      reason: "workspace_moved",
      workspaceMove: { aliasPath: "/data/.openclaw/workspace", from: "/data/.openclaw/workspace", to: "/data/repo/sub/workspace" },
      attempts: 1,
    });
    expect(notify.mock.calls[0][0]).toBe(
      "⚠️ OpenClaw 2026.10.7: the data upgrade stopped because the workspace folder's real location changed from /data/.openclaw/workspace to /data/repo/sub/workspace, and OpenClaw needs a confirmation before it rebinds its saved records. Open the dashboard and use Confirm the workspace moved, only if the folder really moved. The gateway is starting anyway.",
    );
  });

  it("a leftover session .jsonl stop is its own reason, never remembered, and the notice gives OpenClaw's recover steps", async () => {
    const box = newBox();
    const notify = vi.fn(async () => {});
    const line = "[active_sqlite_transcript_jsonl] agent:main:small-10: SQLite-backed session has a legacy JSONL transcript awaiting verification: /data/.openclaw/agents/main/sessions/small-10.jsonl. Run openclaw doctor --fix or openclaw doctor --session-sqlite recover with the Gateway stopped to verify, import any missing events, and archive the original.";
    const stdout = `${line}\n${line.replace(/small-10/g, "small-11")}\n`;
    await expect(
      runBootMigration({ ...box, installedVersion: "2026.11.2", runDoctorFix: async () => ({ ok: false, code: 1, stdout, stderr: "" }), notify, nowFn: () => kNow, logger: silentLogger() }),
    ).resolves.toMatchObject({ status: "failed", reason: "session_jsonl_pending", class: "transient", detail: expect.stringContaining("/data/.openclaw/agents/main/sessions/small-10.jsonl") });
    expect(readMigrationRecord({ managedDir: box.managedDir }).failed).toBeUndefined();
    const message = notify.mock.calls[0][0];
    expect(message).toContain("because 2 sessions already in OpenClaw's database still have their old .jsonl transcript");
    expect(message).toContain("AlphaClaw runs the upgrade again each time the server starts, and it stops the same way until OpenClaw's recover has run.");
    expect(message).toContain("openclaw doctor --session-sqlite recover");
    expect(message).toContain("press Retry upgrade");
  });

  it("a leftover .jsonl warning names the failure only when nothing more specific does, and counts each transcript once", () => {
    const line = (n) => `[active_sqlite_transcript_jsonl] agent:main:s-${n}: SQLite-backed session has a legacy JSONL transcript awaiting verification: /data/agents/main/sessions/s-${n}.jsonl. Run openclaw doctor --fix or openclaw doctor --session-sqlite recover with the Gateway stopped.`;
    const warnings = `${line(1)}\n${line(2)}\n${line(1)}\n`;
    expect(summarizeDoctorResult({ ok: false, code: 1, stdout: warnings })).toMatchObject({ reason: "session_jsonl_pending", sessionJsonlCount: 2, detail: expect.stringContaining("s-1.jsonl") });
    expect(summarizeDoctorResult({ ok: false, code: 1, stdout: `${warnings}Failing check plugins: broken\n` })).toMatchObject({ reason: "failing_check", detail: "Failing check plugins: broken" });
    const timedOut = summarizeDoctorResult({ ok: false, timedOut: true, stdout: `${warnings}still migrating agent main\n` });
    expect(timedOut).toMatchObject({ reason: "timed_out", detail: "still migrating agent main" });
    expect(timedOut.sessionJsonlCount).toBeUndefined();
    expect(summarizeDoctorResult({ ok: false, code: 1, stdout: `${warnings}Doctor blocked: external config is read-only\n` })).toMatchObject({ reason: "session_jsonl_pending", detail: "Doctor blocked: external config is read-only" });
  });

  it("reads a leftover .jsonl warning that OpenClaw's note() wrapped over several lines as one warning", () => {
    const wrapped = (n, agent) => [
      `│  - [active_sqlite_transcript_jsonl] agent:${agent}:s-${n}: SQLite-backed`,
      "│    session has a legacy JSONL transcript awaiting verification:",
      `│    /data/.openclaw/agents/${agent}/sessions/s-${n}.jsonl. Run openclaw doctor --fix or`,
      "│    openclaw doctor --session-sqlite recover with the Gateway stopped to",
      "│    verify, import any missing events, and archive the original.",
    ].join("\n");
    const stdout = [wrapped(1, "main"), wrapped(2, "ops"), wrapped(1, "main")].join("\n") + "\n";
    const lone = summarizeDoctorResult({ ok: false, code: 1, stdout });
    expect(lone).toMatchObject({ reason: "session_jsonl_pending", sessionJsonlCount: 2 });
    expect(lone.detail).toContain("awaiting verification: /data/.openclaw/agents/main/sessions/s-1.jsonl. Run openclaw doctor");
    expect(lone.detail).toMatch(/import any missing events, and archive the original\.$/);
    expect(summarizeDoctorResult({ ok: false, code: 1, stdout: stdout + "Doctor blocked: external config is read-only\n" })).toMatchObject({
      reason: "session_jsonl_pending",
      sessionJsonlCount: 2,
      detail: "Doctor blocked: external config is read-only",
    });
  });

  it("reads 2026.11.2's real store-path warning shape across note() wraps, a split closing phrase and a stderr line between stdout chunks", () => {
    const warning = (agent, n) => [
      `│  - /data/.openclaw/agents/${agent}/sessions/sessions.json:`,
      "│    [active_sqlite_transcript_jsonl] SQLite-backed session has a legacy",
      "│    JSONL transcript awaiting verification:",
      `│    /data/.openclaw/agents/${agent}/sessions/s-${n}.jsonl. Run openclaw doctor`,
      "│    --fix or openclaw doctor --session-sqlite recover with the Gateway",
      "│    stopped to verify, import any missing events, and archive the",
      "│    original.",
    ];
    const short = ["│  - /s/sessions.json: [active_sqlite_transcript_jsonl] SQLite-backed", "│    session has a legacy JSONL transcript awaiting verification:", "│    /s/x.jsonl."];
    const facts = createDoctorOutputFacts({ env: {} });
    const main = warning("main", 1);
    facts.onOutput(main.slice(0, 3).join("\n") + "\n", "stdout");
    facts.onOutput("[plugins] loaded 4 plugins\n", "stderr");
    facts.onOutput([...main.slice(3), ...warning("ops", 2), ...short].join("\n") + "\n", "stdout");
    const out = facts.snapshot();
    expect(out.sessionJsonlPending).toBe(3);
    expect(out.sessionJsonlLine).toBe(
      "[active_sqlite_transcript_jsonl] SQLite-backed session has a legacy JSONL transcript awaiting verification: /data/.openclaw/agents/main/sessions/s-1.jsonl. Run openclaw doctor --fix or openclaw doctor --session-sqlite recover with the Gateway stopped to verify, import any missing events, and archive the original.",
    );
  });

  it("counts leftover session .jsonl files read-only before a pin change's Doctor", async () => {
    const box = newBox();
    recordDoctorCompletedForPin({ managedDir: box.managedDir, version: "2026.10.9", nowFn: () => kNow });
    for (const [agent, names] of [["main", ["a.jsonl", "b.jsonl", "c.jsonl.reset.2026"]], ["ops", ["d.jsonl"]], ["idle", []]]) {
      fs.mkdirSync(path.join(box.openclawDir, "agents", agent, "sessions"), { recursive: true });
      for (const name of names) fs.writeFileSync(path.join(box.openclawDir, "agents", agent, "sessions", name), "{}\n");
    }
    const before = fs.readdirSync(path.join(box.openclawDir, "agents", "main", "sessions")).sort();
    const logger = silentLogger();
    await runBootMigration({ ...box, installedVersion: "2026.11.2", runDoctorFix: async () => ({ ok: true, code: 0 }), nowFn: () => kNow, logger });
    expect(logger.log).toHaveBeenCalledWith("[alphaclaw] before doctor --fix: 3 legacy session transcript file(s) (*.jsonl) under agents/*/sessions in 2 agent(s)");
    expect(fs.readdirSync(path.join(box.openclawDir, "agents", "main", "sessions")).sort()).toEqual(before);
  });

  it("names the bridge version OpenClaw asks for when it is not 2026.9.5", async () => {
    const message = await runFailed({
      ok: false,
      code: 1,
      stdout:
        "Config contains retired pre-July-2026 settings: channels.discord.guilds.g1.channels.c1.allow. Doctor cannot remove these settings safely.\n" +
        'Install OpenClaw 2026.9.7, run "openclaw doctor --fix", then upgrade to latest. See https://docs.openclaw.ai/install/updating#upgrading-very-old-versions.\n',
    }, { reason: "upgrade_window_refused" });
    expect(message).toContain("with OpenClaw 2026.9.7 there");
    expect(message).not.toContain("2026.9.5");
  });

  it("recognizes the session room refusal from its message alone", async () => {
    const message = await runFailed({
      ok: false,
      code: 1,
      lastOutputLine:
        'Session field "room" predates July 2026 and is no longer supported. Preserve the original state, install OpenClaw 2026.9.5 and run "openclaw doctor --fix", then upgrade again.',
    }, { reason: "upgrade_window_refused" });
    expect(message).toContain("upgrade support window");
    expect(message).toContain("with OpenClaw 2026.9.5 there");
  });

  it("quotes doctor's last output line in the generic failure notice", async () => {
    const message = await runFailed(
      { ok: false, code: 1, stdout: "", lastOutputLine: "Config invalid: gateway.port" },
      { reason: "exit_1", class: "transient", detail: "Config invalid: gateway.port" },
    );
    expect(message).toContain("did not complete (exit_1)");
    expect(message).toContain('OpenClaw said: "Config invalid: gateway.port"');
    expect(message).toContain("the watchdog repairs and reports it");
  });

  it("a throwing notifier never turns a failed migration into a throw", async () => {
    const box = newBox();
    await expect(
      runBootMigration({
        ...box,
        installedVersion: "2026.9.8",
        runDoctorFix: async () => ({ ok: false, code: 1 }),
        notify: async () => {
          throw new Error("notifier down");
        },
        logger: silentLogger(),
      }),
    ).resolves.toMatchObject({ status: "failed", ran: true, reason: "exit_1" });
  });

  it("skips without running doctor when the installed version is unknown or there is no openclaw.json yet", async () => {
    const runDoctorFix = vi.fn(async () => ({ ok: true }));
    const configured = newBox();
    await expect(
      runBootMigration({ ...configured, installedVersion: null, runDoctorFix, logger: silentLogger() }),
    ).resolves.toEqual({ status: "skipped", reason: "version_unknown" });
    const fresh = newBox({ withConfig: false });
    await expect(
      runBootMigration({ ...fresh, installedVersion: "2026.9.8", runDoctorFix, logger: silentLogger() }),
    ).resolves.toEqual({ status: "skipped", reason: "no_config" });
    expect(runDoctorFix).not.toHaveBeenCalled();
    expect(fs.existsSync(fresh.recordPath)).toBe(false);
  });

  it("readCompletedForVersion is lenient: a missing, corrupt or non-string record reads as null", () => {
    const box = newBox();
    expect(readCompletedForVersion({ managedDir: box.managedDir })).toBeNull();
    fs.writeFileSync(box.recordPath, "{not json");
    expect(readCompletedForVersion({ managedDir: box.managedDir })).toBeNull();
    fs.writeFileSync(box.recordPath, JSON.stringify({ completedForVersion: 42 }));
    expect(readCompletedForVersion({ managedDir: box.managedDir })).toBeNull();
  });

  it("a corrupt record re-runs doctor and overwrites it", async () => {
    const box = newBox();
    fs.writeFileSync(box.recordPath, "{not json");
    const runDoctorFix = vi.fn(async () => ({ ok: true }));
    await expect(
      runBootMigration({ ...box, installedVersion: "2026.9.8", runDoctorFix, nowFn: () => kNow, logger: silentLogger() }),
    ).resolves.toMatchObject({ status: "ok", ran: true });
    expect(runDoctorFix).toHaveBeenCalledTimes(1);
    expect(readCompletedForVersion({ managedDir: box.managedDir })).toBe("2026.9.8");
  });

  // Real 2026.10.2 output on the #144 layout (/data/.openclaw a symlink,
  // /data 2775 root:node), trimmed.
  const kSymlinkedLayoutFailure = {
    ok: false,
    code: 1,
    stdout: [
      "┌  OpenClaw doctor",
      "Original state capture was unavailable: SQLite staging ancestor must not allow another user to replace its child: /data. Doctor will continue; inspect retained evidence manually before restoring state.",
      "◇  Doctor warnings ────────────────────────────────────────╮",
      "Doctor could not complete maintenance. Check the reported service state and resolve the failure.",
      "Atomic replace parent must be a real directory: /data/.openclaw",
      "",
    ].join("\n"),
  };

  it("reports the atomic-replace refusal as deterministic, with the capture cause, and remembers it", async () => {
    const box = newBox();
    const notify = vi.fn(async () => {});
    const result = await runBootMigration({
      ...box,
      installedVersion: "2026.10.4",
      alphaclawVersion: "0.10.6",
      runDoctorFix: async () => kSymlinkedLayoutFailure,
      notify,
      nowFn: () => kNow,
      logger: silentLogger(),
    });
    expect(result).toEqual({
      status: "failed",
      ran: true,
      reason: "atomic_replace_refused",
      class: "deterministic",
      detail: "Atomic replace parent must be a real directory: /data/.openclaw",
      captureUnavailable: { cause: "SQLite staging ancestor must not allow another user to replace its child: /data" },
      doctorSummary: null,
    });
    const failed = readMigrationRecord({ managedDir: box.managedDir }).failed;
    expect(failed).toMatchObject({ reason: "atomic_replace_refused", attempts: 1, at: kNow });
    expect(failed.key).toMatchObject({ openclawVersion: "2026.10.4", alphaclawVersion: "0.10.6" });
    expect(failed.key.configSha).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(failed.key)).not.toMatch(/free|bytes/i);
  });

  describe("legacy state on a pin whose Doctor already completed (upstream 3349d7b8)", () => {
    const kPin = "2026.10.4";
    const completedBox = () => {
      const box = newBox();
      recordDoctorCompletedForPin({ managedDir: box.managedDir, version: kPin, nowFn: () => kNow - 1 });
      return box;
    };
    const writeFile = (box, relativePath, content = "{}\n") => {
      const filePath = path.join(box.openclawDir, relativePath);
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(filePath, content);
      return filePath;
    };
    const boot = (box, overrides = {}) =>
      runBootMigration({
        ...box,
        installedVersion: kPin,
        runDoctorFix: vi.fn(async () => ({ ok: true })),
        nowFn: () => kNow,
        logger: silentLogger(),
        hasExecApprovalsRow: () => false,
        ...overrides,
      });

    it.each([
      ["a legacy exec-approvals.json with no SQLite row", "exec-approvals.json"],
      ["an interrupted exec-approvals import", "exec-approvals.json.doctor-importing"],
      ["an agent's legacy auth-profiles.json", "agents/main/agent/auth-profiles.json"],
      ["an interrupted auth-profiles import", "agents/ops/agent/auth-profiles.json.doctor-importing"],
    ])("runs doctor --fix for %s and records it", async (_label, relativePath) => {
      const box = completedBox();
      writeFile(box, relativePath);
      const runDoctorFix = vi.fn(async () => ({ ok: true }));
      const onDoctorStart = vi.fn();
      const logger = silentLogger();

      await expect(boot(box, { runDoctorFix, onDoctorStart, logger })).resolves.toMatchObject({
        status: "ok",
        ran: true,
        trigger: "legacy_state",
      });
      expect(runDoctorFix).toHaveBeenCalledTimes(1);
      expect(runDoctorFix).toHaveBeenCalledWith(expect.objectContaining({ source: "boot" }));
      expect(onDoctorStart).toHaveBeenCalledWith({ fromVersion: kPin, toVersion: kPin });
      expect(logger.log).toHaveBeenCalledWith(
        `[alphaclaw] OpenClaw ${kPin}: legacy state awaits import (${relativePath}); running doctor --fix before the gateway starts`,
      );
      const record = readMigrationRecord({ managedDir: box.managedDir });
      expect(record.completedForVersion).toBe(kPin);
      expect(record.legacyState).toEqual({
        files: [expect.objectContaining({ path: relativePath })],
        status: "ok",
        reason: null,
        at: kNow,
      });
    });

    it("leaves exec-approvals.json alone when a SQLite row exists (the reaper renames that stray)", async () => {
      const box = completedBox();
      writeFile(box, "exec-approvals.json");
      const runDoctorFix = vi.fn(async () => ({ ok: true }));

      await expect(boot(box, { runDoctorFix, hasExecApprovalsRow: () => true })).resolves.toEqual({ status: "ok", ran: false });
      expect(runDoctorFix).not.toHaveBeenCalled();
    });

    it.each(["2026.7.1-2", "2026.8.2", "a1b2c3d"])("never treats the files as legacy on a file-era or unknown version (%s)", async (version) => {
      const box = newBox();
      recordDoctorCompletedForPin({ managedDir: box.managedDir, version, nowFn: () => kNow - 1 });
      writeFile(box, "exec-approvals.json");
      writeFile(box, "agents/main/agent/auth-profiles.json");
      const runDoctorFix = vi.fn(async () => ({ ok: true }));

      await expect(boot(box, { installedVersion: version, runDoctorFix })).resolves.toEqual({ status: "ok", ran: false });
      expect(runDoctorFix).not.toHaveBeenCalled();
    });

    it("does not rerun for the same unchanged files within 24h, and retries when they change or the window passes", async () => {
      const box = completedBox();
      const filePath = writeFile(box, "exec-approvals.json");
      const runDoctorFix = vi.fn(async () => ({ ok: true }));
      await boot(box, { runDoctorFix });
      expect(runDoctorFix).toHaveBeenCalledTimes(1);

      const logger = silentLogger();
      await expect(boot(box, { runDoctorFix, logger, nowFn: () => kNow + 1000 })).resolves.toEqual({
        status: "skipped",
        reason: "legacy_state_unchanged",
        ran: false,
      });
      expect(runDoctorFix).toHaveBeenCalledTimes(1);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("legacy OpenClaw state (exec-approvals.json) is unchanged"));

      await boot(box, { runDoctorFix, nowFn: () => kNow + kRememberedFailureRetryMs });
      expect(runDoctorFix).toHaveBeenCalledTimes(2);

      fs.writeFileSync(filePath, '{"version":1,"agents":{}}\n');
      await boot(box, { runDoctorFix, nowFn: () => kNow + kRememberedFailureRetryMs + 1000 });
      expect(runDoctorFix).toHaveBeenCalledTimes(3);
    });

    it("a failed import notifies once, keeps the pin completed and still returns (the gateway starts anyway)", async () => {
      const box = completedBox();
      writeFile(box, "agents/main/agent/auth-profiles.json");
      const notify = vi.fn(async () => {});
      const runDoctorFix = vi.fn(async () => ({ ok: false, code: 1, stdout: "Error: something broke\n" }));

      const result = await boot(box, { runDoctorFix, notify });

      expect(result).toMatchObject({ status: "failed", ran: true, trigger: "legacy_state" });
      expect(notify).toHaveBeenCalledTimes(1);
      expect(notify.mock.calls[0][0]).toContain("could not import legacy state (agents/main/agent/auth-profiles.json)");
      expect(notify.mock.calls[0][1]).toEqual({ eventType: "health", id: `boot-migration-legacy-state-${kPin}` });
      const record = readMigrationRecord({ managedDir: box.managedDir });
      expect(record.completedForVersion).toBe(kPin);
      expect(record.failed).toBeUndefined();
      expect(record.legacyState).toMatchObject({ status: "failed" });
    });
  });

  describe("failure memory across boots", () => {
    const boot = (box, overrides = {}) => {
      const runDoctorFix = vi.fn(async () => kSymlinkedLayoutFailure);
      const run = runBootMigration({
        ...box,
        installedVersion: "2026.10.4",
        alphaclawVersion: "0.10.6",
        runDoctorFix,
        notify: async () => {},
        nowFn: () => kNow,
        logger: silentLogger(),
        ...overrides,
      });
      return { run, runDoctorFix: overrides.runDoctorFix || runDoctorFix };
    };

    it("an unchanged deterministic failure is skipped on the next boot", async () => {
      const box = newBox();
      await boot(box).run;
      const second = boot(box);
      await expect(second.run).resolves.toEqual({
        status: "skipped",
        reason: "remembered_failure",
        class: "deterministic",
        detail: "Atomic replace parent must be a real directory: /data/.openclaw",
        ran: false,
      });
      expect(second.runDoctorFix).not.toHaveBeenCalled();
    });

    it.each([
      ["a config edit", (box) => fs.writeFileSync(path.join(box.openclawDir, "openclaw.json"), '{"edited":true}\n'), {}],
      ["a permission change", (box) => fs.chmodSync(box.openclawDir, 0o1777), {}],
      ["a new AlphaClaw version", () => {}, { alphaclawVersion: "0.10.7" }],
      ["a new OpenClaw version", () => {}, { installedVersion: "2026.10.5" }],
      ["24 hours passing", () => {}, { nowFn: () => kNow + kRememberedFailureRetryMs }],
    ])("%s retries the Doctor", async (_label, change, overrides) => {
      const box = newBox();
      await boot(box).run;
      change(box);
      const second = boot(box, overrides);
      await expect(second.run).resolves.toMatchObject({ status: "failed", ran: true });
      expect(second.runDoctorFix).toHaveBeenCalledTimes(1);
    });

    it("OpenClaw's meta and wizard stamps and autotune's concurrency between boots do not defeat the memory", async () => {
      const box = newBox();
      const configPath = path.join(box.openclawDir, "openclaw.json");
      fs.writeFileSync(configPath, JSON.stringify({ gateway: { port: 18789 }, meta: { lastTouchedAt: "2026-10-16T10:00:00Z" } }));
      await boot(box).run;
      fs.writeFileSync(
        configPath,
        JSON.stringify({ meta: { lastTouchedAt: "2026-10-16T10:05:00Z", lastTouchedVersion: "2026.10.4" }, wizard: { lastRunAt: "2026-10-16T10:05:00Z", lastRunVersion: "2026.10.4" }, agents: { defaults: { maxConcurrent: 3 } }, gateway: { port: 18789 } }, null, 2),
      );
      const second = boot(box);
      await expect(second.run).resolves.toMatchObject({ status: "skipped", reason: "remembered_failure" });
      expect(second.runDoctorFix).not.toHaveBeenCalled();
    });

    it("a repeat failure on the same key counts attempts; a success clears the memory", async () => {
      const box = newBox();
      await boot(box).run;
      await boot(box, { nowFn: () => kNow + kRememberedFailureRetryMs }).run;
      expect(readMigrationRecord({ managedDir: box.managedDir }).failed.attempts).toBe(2);
      recordDoctorCompletedForPin({ managedDir: box.managedDir, version: "2026.10.4", nowFn: () => kNow + 1 });
      const record = readMigrationRecord({ managedDir: box.managedDir });
      expect(record.failed).toBeUndefined();
      expect(record.completedForVersion).toBe("2026.10.4");
    });

    it("a remembered failure survives a recorded outcome from another Doctor run", async () => {
      const box = newBox();
      await boot(box).run;
      recordDoctorOutcome({ managedDir: box.managedDir, outcome: { status: "failed", source: "repair" } });
      const record = readMigrationRecord({ managedDir: box.managedDir });
      expect(record.failed.reason).toBe("atomic_replace_refused");
      expect(record.lastOutcome).toEqual({ status: "failed", source: "repair" });
    });
  });

  it("a success without a safety snapshot sends one plain notice naming the cause", async () => {
    const box = newBox();
    const notify = vi.fn(async () => {});
    const result = await runBootMigration({
      ...box,
      installedVersion: "2026.10.4",
      runDoctorFix: async () => ({
        ok: true,
        code: 0,
        stdout: "Original state capture was unavailable: SQLite staging ancestor must not allow another user to replace its child: /data. Doctor will continue.\nDoctor complete\n",
      }),
      notify,
      nowFn: () => kNow,
      logger: silentLogger(),
    });
    expect(result).toMatchObject({ status: "ok", captureUnavailable: { cause: "SQLite staging ancestor must not allow another user to replace its child: /data" } });
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith(
      expect.stringContaining("OpenClaw's data upgrade to 2026.10.4 finished, but without a safety snapshot. OpenClaw said: SQLite staging ancestor must not allow another user to replace its child: /data. Nothing is broken."),
      { eventType: "health", id: expect.stringMatching(/^boot-migration-no-snapshot-2026\.10\.4-[0-9a-f]{12}$/) },
    );
  });

  it("a disk refusal says AlphaClaw did not start the upgrade, not that OpenClaw failed (ALPH-23)", async () => {
    const box = newBox();
    const sentence = "this volume has 32.0 GB free for 30.0 GB of OpenClaw state. Make at least 60.0 GB free, then use Retry upgrade.";
    const notify = vi.fn(async () => {});
    const runDoctorFix = vi.fn(async () => ({ ok: false, stdout: "", stderr: sentence, code: "insufficient_disk" }));
    const result = await runBootMigration({ ...box, installedVersion: "2026.10.6", runDoctorFix, notify, nowFn: () => kNow, logger: silentLogger() });
    expect(result).toMatchObject({ status: "failed", reason: "insufficient_disk", class: "transient", detail: sentence });
    expect(notify.mock.calls[0][0]).toBe(
      "⚠️ OpenClaw 2026.10.6: AlphaClaw did not start OpenClaw's data upgrade. " + sentence + " " +
        "The gateway is starting anyway, and OpenClaw can then upgrade its databases itself without backing up every one. Going back to the older version needs a backup from before this update. Agents whose databases aren't upgraded stay unavailable.",
    );
    expect(readMigrationRecord(box).failed).toBeUndefined();
  });
});
