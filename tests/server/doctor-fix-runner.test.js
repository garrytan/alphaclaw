// Guard-wrapped `doctor --fix` runner (issue #20 bug 3) — the wiring
// lib/server.js hands to the watchdog's auto-repair and the startup medic:
// pre-doctor backup, restore-guard around the run, and the
// doctor_restored_stale_config short-circuit with the shared notification.
const fs = require("fs");
const os = require("os");
const path = require("path");

const {
  createDoctorFixRunner,
  createOutputLineTracker,
  kDoctorHeartbeatMs,
  kDoctorPartialLineCapBytes,
} = require("../../lib/server/doctor-fix-runner");
const {
  createDoctorGuard,
  buildDoctorRestoreBlockedNotification,
} = require("../../lib/server/doctor-guard");
const { createRepairOperation } = require("../../lib/server/repair-operation");
const { createGatewayLifecycleLock } = require("../../lib/server/gateway-lifecycle-lock");
const { resolveGatewayLockDir } = require("../../lib/server/openclaw-lock-recovery");
const { processGroupHasWriters } = require("../../lib/server/process-group");
const {
  kDoctorCompatRootEnvKey,
  kDoctorCompatVersionEnvKey,
  kDoctorHooksPath,
  resolveDoctorCompatEnv,
} = require("../../lib/server/openclaw-doctor-compat");
const {
  kSyntheticVersion,
  kSyntheticCompatEntry,
  kSyntheticCompatEntries,
  kSyntheticRepairSource,
  kSyntheticHelperSource,
} = require("./helpers/doctor-compat-fixture");

const kSilentLogger = { log() {}, warn() {}, error() {} };
const kGatewayEnv = { OPENCLAW_HOME: "/data/.openclaw" };

const mkOpenclawDir = () =>
  fs.mkdtempSync(path.join(os.tmpdir(), "alphaclaw-doctor-fix-"));

const writeJson = (dir, name, obj) =>
  fs.writeFileSync(path.join(dir, name), `${JSON.stringify(obj, null, 2)}\n`);
const readJson = (dir, name) =>
  JSON.parse(fs.readFileSync(path.join(dir, name), "utf8"));

// Pass-through guard: exercises the runner's own wiring without the real
// quarantine machinery (the real guard gets its own integration case below).
const passthroughGuard = () => ({
  withDoctorRestoreGuard: vi.fn(async ({ run }) => ({
    ...(await run()),
    guard: { quarantined: false },
  })),
});

const createRunner = (openclawDir, overrides = {}) => {
  const runStream = overrides.runStream ?? {
    runStreamed: vi.fn(async () => ({ ok: true, tail: "Doctor complete\n" })),
  };
  const notifier = overrides.notifier ?? { notify: vi.fn() };
  const doctorGuard = overrides.doctorGuard ?? passthroughGuard();
  const logger = overrides.logger ?? { log: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const run = createDoctorFixRunner({
    openclawDir,
    doctorGuard,
    runStream,
    gatewayEnv: () => kGatewayEnv,
    notifier,
    logger,
    ...(overrides.nowFn ? { nowFn: overrides.nowFn } : {}),
    ...(overrides.readProgress ? { readProgress: overrides.readProgress } : {}),
    ...(overrides.fsModule ? { fsModule: overrides.fsModule } : {}),
  });
  return { run, runStream, notifier, doctorGuard, logger };
};

const heartbeatLines = (logger) =>
  logger.log.mock.calls
    .map(([line]) => String(line))
    .filter((line) => line.startsWith("[alphaclaw] doctor heartbeat "));

describe("server/doctor-fix-runner", () => {
  it("clears only the setgid bit on the state dir before doctor runs (OpenClaw 2026.11.5 on a 2775 /data)", async () => {
    const openclawDir = mkOpenclawDir();
    writeJson(openclawDir, "openclaw.json", { keep: 1 });
    fs.chmodSync(openclawDir, 0o2755);
    let modeAtRunTime = null;
    const runStream = {
      runStreamed: vi.fn(async () => {
        modeAtRunTime = fs.statSync(openclawDir).mode & 0o7777;
        return { ok: true, tail: "Doctor complete\n" };
      }),
    };
    const { run, logger } = createRunner(openclawDir, { runStream });
    await run();
    expect(modeAtRunTime).toBe(0o755);
    expect(logger.log.mock.calls.map(([line]) => String(line))).toContainEqual(expect.stringContaining("cleared the setgid bit on the OpenClaw state dir"));
    fs.chmodSync(openclawDir, 0o700);
    await run();
    expect(fs.statSync(openclawDir).mode & 0o7777).toBe(0o700);
  });

  it("sets the sticky bit on a group-writable parent of the state dir before doctor runs (OpenClaw 2026.11.10 on a 2775 /data)", async () => {
    const parent = mkOpenclawDir();
    const openclawDir = path.join(parent, ".openclaw");
    fs.mkdirSync(openclawDir, { mode: 0o700 });
    writeJson(openclawDir, "openclaw.json", { keep: 1 });
    fs.chmodSync(parent, 0o2775);
    let modesAtRunTime = null;
    const runStream = {
      runStreamed: vi.fn(async () => {
        modesAtRunTime = [fs.statSync(parent).mode & 0o7777, fs.statSync(openclawDir).mode & 0o7777];
        return { ok: true, tail: "Doctor complete\n" };
      }),
    };
    const { run, logger } = createRunner(openclawDir, { runStream });
    await run();
    expect(modesAtRunTime).toEqual([0o3775, 0o700]);
    const stickyLines = () => logger.log.mock.calls.map(([line]) => String(line)).filter((line) => line.includes("set the sticky bit on"));
    expect(stickyLines()).toEqual([expect.stringContaining(`set the sticky bit on ${fs.realpathSync(parent)}`)]);
    await run();
    expect(stickyLines()).toHaveLength(1);
    fs.chmodSync(parent, 0o755);
    await run();
    expect(fs.statSync(parent).mode & 0o7777).toBe(0o755);
  });

  // A test fs that runs swap() once, right after the first stat of target
  // (lstat or stat, whichever the runner uses to check it).
  const fsSwappingAfterStat = (target, swap) => {
    let done = false;
    const after = (result, dir) => {
      if (!done && dir === target) {
        done = true;
        swap();
      }
      return result;
    };
    return {
      ...fs,
      lstatSync: (dir, ...rest) => after(fs.lstatSync(dir, ...rest), dir),
      statSync: (dir, ...rest) => after(fs.statSync(dir, ...rest), dir),
    };
  };

  it("never changes the folder a symlink points at when a parent is swapped for one between the check and the change", async () => {
    const root = fs.realpathSync(mkOpenclawDir());
    const parent = path.join(root, "data");
    const openclawDir = path.join(parent, ".openclaw");
    fs.mkdirSync(openclawDir, { recursive: true, mode: 0o700 });
    fs.chmodSync(openclawDir, 0o700);
    writeJson(openclawDir, "openclaw.json", { keep: 1 });
    fs.chmodSync(parent, 0o2775);
    const target = path.join(root, "elsewhere");
    fs.mkdirSync(target);
    fs.chmodSync(target, 0o755);
    const fsModule = fsSwappingAfterStat(parent, () => {
      fs.renameSync(parent, path.join(root, "data-moved"));
      fs.symlinkSync(target, parent);
    });
    const { run } = createRunner(openclawDir, { fsModule });
    await run();
    expect(fs.statSync(target).mode & 0o7777).toBe(0o755);
    expect(fs.statSync(path.join(root, "data-moved")).mode & 0o7777).toBe(0o2775);
  });

  it("leaves a folder alone and says so when the opened handle is not the folder that was checked", async () => {
    const parent = fs.realpathSync(mkOpenclawDir());
    const openclawDir = path.join(parent, ".openclaw");
    fs.mkdirSync(openclawDir, { mode: 0o700 });
    writeJson(openclawDir, "openclaw.json", { keep: 1 });
    fs.chmodSync(parent, 0o2775);
    const parentIno = fs.statSync(parent).ino;
    const fsModule = {
      ...fs,
      fstatSync: (fd, ...rest) => {
        const stat = fs.fstatSync(fd, ...rest);
        return stat.ino === parentIno ? Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { ino: stat.ino + 1 }) : stat;
      },
    };
    const { run, logger } = createRunner(openclawDir, { fsModule });
    await run();
    expect(fs.statSync(parent).mode & 0o7777).toBe(0o2775);
    expect(logger.warn.mock.calls.map(([line]) => String(line))).toContainEqual(
      expect.stringContaining(`left ${parent} alone: it changed between the check and the change`),
    );
  });

  it("never follows a <state>/tmp symlink: its target keeps its mode, and the walk starts at the state dir", async () => {
    const root = fs.realpathSync(mkOpenclawDir());
    const openclawDir = path.join(root, ".openclaw");
    fs.mkdirSync(openclawDir, { mode: 0o700 });
    writeJson(openclawDir, "openclaw.json", { keep: 1 });
    const shared = path.join(root, "shared-tmp");
    fs.mkdirSync(shared);
    fs.chmodSync(shared, 0o775);
    fs.symlinkSync(shared, path.join(openclawDir, "tmp"));
    fs.chmodSync(openclawDir, 0o775);
    const { run } = createRunner(openclawDir);
    await run();
    expect(fs.statSync(shared).mode & 0o7777).toBe(0o775);
    expect(fs.statSync(openclawDir).mode & 0o7777).toBe(0o755);
  });

  it("covers the state dir and its tmp folder: a 0775 state dir under a 2775 parent leaves no group-writable, non-sticky folder above OpenClaw's private temp root", async () => {
    const parent = fs.realpathSync(mkOpenclawDir());
    const openclawDir = path.join(parent, ".openclaw");
    fs.mkdirSync(path.join(openclawDir, "tmp"), { recursive: true });
    writeJson(openclawDir, "openclaw.json", { keep: 1 });
    fs.chmodSync(path.join(openclawDir, "tmp"), 0o775);
    fs.chmodSync(openclawDir, 0o775);
    fs.chmodSync(parent, 0o2775);
    const { run, logger } = createRunner(openclawDir);
    await run();
    expect(fs.statSync(path.join(openclawDir, "tmp")).mode & 0o7777).toBe(0o755);
    expect(fs.statSync(openclawDir).mode & 0o7777).toBe(0o755);
    expect(fs.statSync(parent).mode & 0o7777).toBe(0o3775);
    const tempRoot = path.join(openclawDir, "tmp", `openclaw-${process.getuid()}`);
    for (let dir = path.dirname(tempRoot); ; dir = path.dirname(dir)) {
      const mode = fs.statSync(dir).mode;
      expect({ dir, unsafe: (mode & 0o022) !== 0 && (mode & 0o1000) === 0 }).toEqual({ dir, unsafe: false });
      if (path.dirname(dir) === dir) break;
    }
    expect(logger.log.mock.calls.map(([line]) => String(line))).toContainEqual(
      expect.stringContaining(`removed group and world write from ${openclawDir} (0775 → 0755)`),
    );
  });

  it("writes the rolling pre-doctor backup, then runs doctor inside the guard", async () => {
    const openclawDir = mkOpenclawDir();
    writeJson(openclawDir, "openclaw.json", { keep: 1 });
    let backupAtRunTime = null;
    const runStream = {
      runStreamed: vi.fn(async () => {
        // The backup must already exist when doctor starts mutating.
        backupAtRunTime = readJson(openclawDir, "openclaw.json.pre-doctor.bak");
        return { ok: true, tail: "Doctor complete\n" };
      }),
    };
    const { run, doctorGuard } = createRunner(openclawDir, { runStream });

    const result = await run();

    expect(result).toMatchObject({ ok: true, stdout: "Doctor complete\n", stderr: "" });
    expect(backupAtRunTime).toEqual({ keep: 1 });
    expect(doctorGuard.withDoctorRestoreGuard).toHaveBeenCalledTimes(1);
    const expectedDoctorEnv = resolveDoctorCompatEnv({
      env: { ...kGatewayEnv, OPENCLAW_GATEWAY_STARTUP_TRACE: "1" },
      logger: kSilentLogger,
    }).env;
    expect(runStream.runStreamed).toHaveBeenCalledWith({
      command: "openclaw",
      args: ["doctor", "--fix", "--yes"],
      env: expectedDoctorEnv,
      timeoutMs: 10 * 60 * 1000,
      killGraceMs: 1000,
      onOutput: expect.any(Function),
    });
    // Trace and Doctor compat hook stay strictly on the Doctor child: gateway env is untouched.
    expect(kGatewayEnv).not.toHaveProperty("OPENCLAW_GATEWAY_STARTUP_TRACE");
    expect(kGatewayEnv).not.toHaveProperty("NODE_OPTIONS");
    expect(kGatewayEnv).not.toHaveProperty(kDoctorCompatRootEnvKey);
    expect(kGatewayEnv).not.toHaveProperty(kDoctorCompatVersionEnvKey);
    // A succeeded run carries no hang diagnostics.
    expect(result).not.toHaveProperty("lastOutputAgeMs");
    expect(result).not.toHaveProperty("lastOutputLine");
  });

  it("forwards a caller timeout and never aborts on a missing config (backup is best-effort)", async () => {
    const openclawDir = mkOpenclawDir(); // no openclaw.json written
    const { run, runStream } = createRunner(openclawDir);

    const result = await run({ timeoutMs: 120_000 });

    expect(result.ok).toBe(true);
    expect(runStream.runStreamed.mock.calls[0][0].timeoutMs).toBe(120_000);
    expect(
      fs.existsSync(path.join(openclawDir, "openclaw.json.pre-doctor.bak")),
    ).toBe(false);
  });

  it("short-circuits a blocked stale restore with the shared notification (counts only)", async () => {
    const openclawDir = mkOpenclawDir();
    writeJson(openclawDir, "openclaw.json", { keep: 1 });
    const doctorGuard = {
      withDoctorRestoreGuard: vi.fn(async () => ({
        ok: false,
        code: "doctor_restored_stale_config",
        signals: ["mcpServers_shrank", "env_ref_became_literal"],
        droppedKeyPaths: ["mcp.servers.nessie", "models.providers.together"],
        reverted: true,
        guard: { quarantined: true },
      })),
    };
    const { run, notifier } = createRunner(openclawDir, {
      doctorGuard,
      nowFn: () => 1_756_400_000_000,
    });

    const result = await run();

    // Never reports success; the restore verdict rides the code field.
    expect(result).toEqual({
      ok: false,
      stdout: "",
      stderr:
        "doctor --fix attempted a stale last-known-good restore (mcpServers_shrank, env_ref_became_literal); AlphaClaw reverted it",
      code: "doctor_restored_stale_config",
    });
    // Exactly the shared copy (non-held variant), key-path COUNT only.
    expect(notifier.notify).toHaveBeenCalledTimes(1);
    const [message, opts] = notifier.notify.mock.calls[0];
    expect(message).toBe(buildDoctorRestoreBlockedNotification(2));
    expect(message).not.toContain("nessie");
    expect(opts).toEqual({
      eventType: "health",
      id: "doctor-restore-blocked-1756400000000",
    });
  });

  it("maps a timed-out doctor to the 10m stderr message without notifying", async () => {
    const openclawDir = mkOpenclawDir();
    writeJson(openclawDir, "openclaw.json", { keep: 1 });
    const runStream = {
      runStreamed: vi.fn(async () => ({
        ok: false,
        code: null,
        tail: "partial output",
        timedOut: true,
      })),
    };
    const { run, notifier } = createRunner(openclawDir, { runStream });

    const result = await run();

    expect(result).toMatchObject({
      ok: false,
      stdout: "partial output",
      stderr: "doctor --fix timed out after 10m",
    });
    expect(notifier.notify).not.toHaveBeenCalled();
  });

  it("integration: the REAL guard quarantines last-good for the run and blocks a swap", async () => {
    const openclawDir = mkOpenclawDir();
    const liveConfig = {
      meta: { lastTouchedAt: "2026-08-29T05:12:17Z" },
      mcp: { servers: { nessie: { url: "https://example.com/mcp" } } },
    };
    const staleConfig = {
      meta: { lastTouchedAt: "2026-06-11T00:00:00Z" },
      mcp: { servers: {} },
    };
    writeJson(openclawDir, "openclaw.json", liveConfig);
    writeJson(openclawDir, "openclaw.json.last-good", staleConfig);
    let lastGoodDuringRun = "present";
    const runStream = {
      runStreamed: vi.fn(async () => {
        lastGoodDuringRun = fs.existsSync(
          path.join(openclawDir, "openclaw.json.last-good"),
        )
          ? "present"
          : "absent";
        // A restore path the quarantine did not reach swaps the config.
        writeJson(openclawDir, "openclaw.json", staleConfig);
        return { ok: true, tail: "Doctor complete\n" };
      }),
    };
    const notifier = { notify: vi.fn() };
    const { run } = createRunner(openclawDir, {
      doctorGuard: createDoctorGuard({ openclawDir, logger: kSilentLogger }),
      runStream,
      notifier,
    });

    const result = await run();

    // Doctor could not have restored what was not there.
    expect(lastGoodDuringRun).toBe("absent");
    expect(result.ok).toBe(false);
    expect(result.code).toBe("doctor_restored_stale_config");
    // Tripwires put the live config back and the operator was told.
    expect(readJson(openclawDir, "openclaw.json")).toEqual(liveConfig);
    expect(notifier.notify).toHaveBeenCalledTimes(1);
    // The pre-doctor backup survives as the manual-recovery artifact.
    expect(readJson(openclawDir, "openclaw.json.pre-doctor.bak")).toEqual(
      liveConfig,
    );
  });
});

// Bug #137 PR 2: the 30 s heartbeat that tells a hung doctor from a slow one.
describe("server/doctor-fix-runner heartbeat", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  // runStreamed stand-in driven by the fake clock: emits output at the given
  // offsets, settles (or rejects) at `settleAt`.
  const scriptedRunStream = ({ outputs = [], settleAt, result, error = null }) => ({
    runStreamed: vi.fn(({ onOutput }) => new Promise((resolve, reject) => {
      for (const { at, text, stream = "stdout" } of outputs) {
        if (at === 0) onOutput(text, stream);
        else setTimeout(() => onOutput(text, stream), at);
      }
      setTimeout(() => (error ? reject(error) : resolve(result)), settleAt);
    })),
  });

  it("logs one heartbeat every 30 s with elapsed, sinceOutput and the last line, none after settle", async () => {
    const openclawDir = mkOpenclawDir();
    const runStream = scriptedRunStream({
      outputs: [
        { at: 0, text: "Checking config\n" },
        { at: 45_000, text: "Repairing agents\n" },
      ],
      settleAt: 70_000,
      result: { ok: true, tail: "Doctor complete\n" },
    });
    const { run, logger } = createRunner(openclawDir, { runStream });
    const baseline = vi.getTimerCount();

    const pending = run();
    await vi.advanceTimersByTimeAsync(29_999);
    expect(heartbeatLines(logger)).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(heartbeatLines(logger)).toEqual([
      '[alphaclaw] doctor heartbeat elapsed=30s sinceOutput=30s last="Checking config"',
    ]);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(heartbeatLines(logger)).toEqual([
      '[alphaclaw] doctor heartbeat elapsed=30s sinceOutput=30s last="Checking config"',
      '[alphaclaw] doctor heartbeat elapsed=60s sinceOutput=15s last="Repairing agents"',
    ]);
    await vi.advanceTimersByTimeAsync(10_000);
    const result = await pending;

    expect(result.ok).toBe(true);
    expect(vi.getTimerCount()).toBe(baseline);
    // Long after settle: still exactly two.
    await vi.advanceTimersByTimeAsync(kDoctorHeartbeatMs * 10);
    expect(heartbeatLines(logger)).toHaveLength(2);
  });

  it("reads Doctor's phase on every heartbeat, logs it and hands it to onProgress (ALPH-23)", async () => {
    const openclawDir = mkOpenclawDir();
    const runStream = scriptedRunStream({
      outputs: [
        { at: 0, text: "┌  OpenClaw doctor\n" },
        { at: 40_000, text: "[gateway] startup trace: doctor.database-preflight 822.3ms total=412490.8ms\n" },
      ],
      settleAt: 70_000,
      result: { ok: true, tail: "" },
    });
    const readProgress = vi.fn(({ phase }) => ({ phase, words: phase === "capture" ? "Making a recovery copy: 4.1 of 16.0 GB" : "Backing up each database" }));
    const { run, logger } = createRunner(openclawDir, { runStream, readProgress });
    const onProgress = vi.fn();

    const pending = run({ onProgress });
    await vi.advanceTimersByTimeAsync(70_000);
    await pending;

    expect(readProgress).toHaveBeenNthCalledWith(1, expect.objectContaining({ phase: "capture", migrated: 0, startedAtMs: expect.any(Number) }));
    expect(heartbeatLines(logger)).toEqual([
      '[alphaclaw] doctor heartbeat elapsed=30s sinceOutput=30s last="┌  OpenClaw doctor" progress="Making a recovery copy: 4.1 of 16.0 GB"',
      '[alphaclaw] doctor heartbeat elapsed=60s sinceOutput=20s last="[gateway] startup trace: doctor.database-preflight 822.3ms total=412490.8ms" progress="Backing up each database"',
    ]);
    expect(onProgress).toHaveBeenLastCalledWith({
      elapsedMs: 60_000,
      sinceOutputMs: 20_000,
      progress: { phase: "backup", words: "Backing up each database" },
    });
  });

  it("keeps the heartbeat when the progress reader throws", async () => {
    const openclawDir = mkOpenclawDir();
    const runStream = scriptedRunStream({ settleAt: 40_000, result: { ok: true, tail: "" } });
    const { run, logger } = createRunner(openclawDir, {
      runStream,
      readProgress: () => {
        throw new Error("EACCES");
      },
    });
    const pending = run();
    await vi.advanceTimersByTimeAsync(40_000);
    await pending;
    expect(heartbeatLines(logger)).toEqual(['[alphaclaw] doctor heartbeat elapsed=30s sinceOutput=30s last="-"']);
  });

  it('reports last="-" and sinceOutput=elapsed before doctor has printed anything', async () => {
    const openclawDir = mkOpenclawDir();
    const runStream = scriptedRunStream({
      settleAt: 40_000,
      result: { ok: true, tail: "" },
    });
    const { run, logger } = createRunner(openclawDir, { runStream });

    const pending = run();
    await vi.advanceTimersByTimeAsync(40_000);
    await pending;

    expect(heartbeatLines(logger)).toEqual([
      '[alphaclaw] doctor heartbeat elapsed=30s sinceOutput=30s last="-"',
    ]);
  });

  it("re-splits chunks on newlines and carries a trailing partial line into the next chunk", () => {
    let now = 1_000;
    const tracker = createOutputLineTracker({ nowFn: () => now, startedAt: 0 });

    tracker.onOutput("abc", "stdout");
    expect(tracker.lastLine()).toBeNull();
    expect(tracker.lastOutputAgeMs()).toBe(0);

    now = 6_000;
    tracker.onOutput("def\nghi", "stdout");
    expect(tracker.lastLine()).toBe("abcdef");

    now = 7_000;
    tracker.onOutput("\n", "stderr");
    expect(tracker.lastLine()).toBe("abcdef");
    expect(tracker.lastOutputAgeMs()).toBe(0);
    tracker.onOutput("\n", "stdout");
    expect(tracker.lastLine()).toBe("ghi");
    expect(tracker.lastOutputAgeMs()).toBe(0);
    now = 9_500;
    expect(tracker.lastOutputAgeMs()).toBe(2_500);

    // Blank lines never replace the last meaningful one.
    tracker.onOutput("\n   \n", "stdout");
    expect(tracker.lastLine()).toBe("ghi");
  });

  it("frames stdout and stderr separately, so interleaved chunks never splice two lines", () => {
    const tracker = createOutputLineTracker({ nowFn: () => 0, startedAt: 0 });

    tracker.onOutput("Doctor could not ", "stdout");
    tracker.onOutput("[gateway] startup trace: doctor.contributions 12.", "stderr");
    tracker.onOutput("enter maintenance.\n", "stdout");
    tracker.onOutput("5ms total=900.1ms\n", "stderr");

    expect(tracker.lastDetailLine()).toBe("Doctor could not enter maintenance.");
    expect(tracker.lastLine()).toBe("[gateway] startup trace: doctor.contributions 12.5ms total=900.1ms");
  });

  it("caps the partial-line buffer at 4 KB by dropping the head", () => {
    const tracker = createOutputLineTracker({ nowFn: () => 0, startedAt: 0 });

    // One unterminated 8 KB line: the head ("a"s) is dropped, the most recent
    // 4 KB ("b"s) survives into the next chunk.
    tracker.onOutput(`${"a".repeat(kDoctorPartialLineCapBytes)}${"b".repeat(kDoctorPartialLineCapBytes)}`, "stdout");
    expect(tracker.lastLine()).toBeNull();
    tracker.onOutput("\n", "stdout");

    expect(tracker.lastLine()).toBe("b".repeat(240));
  });

  it("redacts token-shaped secrets in the heartbeat line and in lastOutputLine", async () => {
    const openclawDir = mkOpenclawDir();
    const secretLine = "auth failed for Bearer abcdefghijklmnop0123 at https://hooks.slack.com/services/T000/B000/XXXX\n";
    const runStream = scriptedRunStream({
      outputs: [{ at: 0, text: secretLine, stream: "stderr" }],
      settleAt: 35_000,
      result: { ok: false, code: 1, tail: secretLine },
    });
    const { run, logger } = createRunner(openclawDir, { runStream });

    const pending = run();
    await vi.advanceTimersByTimeAsync(35_000);
    const result = await pending;

    const [heartbeat] = heartbeatLines(logger);
    expect(heartbeat).toBe(
      '[alphaclaw] doctor heartbeat elapsed=30s sinceOutput=30s last="auth failed for *** at https://hooks.slack.com/services/***"',
    );
    expect(result).toMatchObject({
      ok: false,
      lastOutputAgeMs: 35_000,
      lastOutputLine: "auth failed for *** at https://hooks.slack.com/services/***",
    });
    expect(result.lastOutputLine).not.toContain("abcdefghijklmnop0123");
    expect(JSON.stringify(logger.log.mock.calls)).not.toContain("abcdefghijklmnop0123");
  });

  it("clears the heartbeat when runStreamed throws (no late beats, timer count back to baseline)", async () => {
    const openclawDir = mkOpenclawDir();
    const runStream = scriptedRunStream({
      outputs: [{ at: 0, text: "spawning\n" }],
      settleAt: 1_000,
      error: new Error("spawn ENOENT"),
    });
    const { run, logger } = createRunner(openclawDir, { runStream });
    const baseline = vi.getTimerCount();

    const pending = run();
    const settled = pending.catch((error) => error);
    await vi.advanceTimersByTimeAsync(1_000);
    const error = await settled;

    expect(error).toBeInstanceOf(Error);
    expect(error.message).toBe("spawn ENOENT");
    expect(vi.getTimerCount()).toBe(baseline);
    await vi.advanceTimersByTimeAsync(kDoctorHeartbeatMs * 3);
    expect(heartbeatLines(logger)).toEqual([]);
  });

  it("a timed-out run carries lastOutputAgeMs/lastOutputLine; a succeeded one does not", async () => {
    const openclawDir = mkOpenclawDir();
    const timedOut = scriptedRunStream({
      outputs: [{ at: 0, text: "Step 1\n" }, { at: 20_000, text: "Step 2 (slow)\n" }],
      settleAt: 50_000,
      result: { ok: false, code: null, tail: "Step 2 (slow)\n", timedOut: true },
    });
    const first = createRunner(openclawDir, { runStream: timedOut });
    const pendingTimeout = first.run({ timeoutMs: 50_000 });
    await vi.advanceTimersByTimeAsync(50_000);
    const timedOutResult = await pendingTimeout;
    expect(timedOutResult).toMatchObject({
      ok: false,
      timedOut: true,
      stderr: "doctor --fix timed out after 50s",
      lastOutputAgeMs: 30_000,
      lastOutputLine: "Step 2 (slow)",
    });

    const traced = scriptedRunStream({
      outputs: [
        { at: 0, text: "Failing check doctor:state-integrity: agent database is malformed\n" },
        { at: 1_000, text: "[gateway] startup trace: doctor.contributions 812.4ms total=9000.1ms start=8187.7ms\n" },
      ],
      settleAt: 2_000,
      result: { ok: false, code: 1, tail: "" },
    });
    const third = createRunner(openclawDir, { runStream: traced });
    const pendingTraced = third.run();
    await vi.advanceTimersByTimeAsync(2_000);
    expect((await pendingTraced).lastOutputLine).toBe("Failing check doctor:state-integrity: agent database is malformed");

    const succeeded = scriptedRunStream({
      outputs: [{ at: 0, text: "Doctor complete\n" }],
      settleAt: 1_000,
      result: { ok: true, tail: "Doctor complete\n" },
    });
    const second = createRunner(openclawDir, { runStream: succeeded });
    const pendingOk = second.run();
    await vi.advanceTimersByTimeAsync(1_000);
    const okResult = await pendingOk;
    expect(okResult.ok).toBe(true);
    expect(okResult).not.toHaveProperty("lastOutputAgeMs");
    expect(okResult).not.toHaveProperty("lastOutputLine");
  });

  describe("Doctor outcome recorded for every caller", () => {
    const kCaptureLine =
      "Original state capture was unavailable: SQLite staging ancestor must not allow another user to replace its child: /data. Doctor will continue; inspect retained evidence manually before restoring state.\n";
    const makeRunner = ({ chunks, exit, managedDir, version = "2026.10.4", now = () => 5_000 }) => {
      const runStream = {
        runStreamed: vi.fn(async ({ onOutput }) => {
          let tail = "";
          for (const [text, stream] of chunks) {
            onOutput(text, stream);
            tail = `${tail}${text}`.slice(-64 * 1024);
          }
          return { ok: exit === 0, code: exit, tail };
        }),
      };
      return createDoctorFixRunner({
        openclawDir: mkOpenclawDir(),
        doctorGuard: passthroughGuard(),
        runStream,
        gatewayEnv: () => kGatewayEnv,
        notifier: { notify: vi.fn() },
        logger: kSilentLogger,
        managedDir,
        getOpenclawVersion: () => version,
        nowFn: now,
      });
    };
    const readRecord = (managedDir) => JSON.parse(fs.readFileSync(path.join(managedDir, "openclaw-boot-migration.json"), "utf8"));

    it("records OpenClaw's workspace-alias stop with both paths expanded from the gateway's OPENCLAW_HOME, and --force only when asked", async () => {
      const managedDir = mkOpenclawDir();
      const line =
        "Failing check workspace-state (step-threw): Workspace path $OPENCLAW_HOME/.openclaw/workspace now resolves to $OPENCLAW_HOME/repo/sub/workspace, but its saved setup records belong to $OPENCLAW_HOME/.openclaw/workspace. Incoming messages cann\n";
      const run = makeRunner({ managedDir, exit: 1, chunks: [[line, "stderr"]] });
      await run({ source: "boot" });
      expect(readRecord(managedDir).lastOutcome).toMatchObject({
        status: "failed",
        class: "deterministic",
        reason: "workspace_moved",
        workspaceMove: {
          aliasPath: "/data/.openclaw/.openclaw/workspace",
          from: "/data/.openclaw/.openclaw/workspace",
          to: "/data/.openclaw/repo/sub/workspace",
        },
      });
      const { run: plain, runStream } = createRunner(mkOpenclawDir());
      await plain();
      await plain({ force: true });
      expect(runStream.runStreamed.mock.calls.map(([options]) => options.args)).toEqual([
        ["doctor", "--fix", "--yes"],
        ["doctor", "--fix", "--force", "--yes"],
      ]);
    });

    it("reads OpenClaw 2026.11.5's renamed recovery-copy line as an unavailable capture", async () => {
      const managedDir = mkOpenclawDir();
      const line =
        "- Pre-repair recovery copy was unavailable: SQLite staging ancestor must not allow another user to replace its child: /data.\n";
      const run = makeRunner({ managedDir, exit: 0, version: "2026.11.5", chunks: [[line, "stdout"]] });
      await run({ source: "boot" });
      expect(readRecord(managedDir).lastOutcome).toMatchObject({ status: "ok", captureState: "unavailable" });
      expect(readRecord(managedDir).lastOutcome.captureCause).toContain("/data");
    });

    it("latches capture and failure lines split across chunks on stderr, even after more than 64 KiB of later output", async () => {
      const managedDir = mkOpenclawDir();
      const later = `${"│  migrated row\n".repeat(6000)}`;
      expect(later.length).toBeGreaterThan(64 * 1024);
      const run = makeRunner({
        managedDir,
        exit: 1,
        chunks: [
          ["┌  OpenClaw doctor\n", "stdout"],
          [kCaptureLine.slice(0, 40), "stderr"],
          ["progress on the other stream\n", "stdout"],
          [kCaptureLine.slice(40), "stderr"],
          ["Atomic replace parent must be ", "stderr"],
          ["a real directory: /data/.openclaw\n", "stderr"],
          [later, "stdout"],
        ],
      });
      const result = await run({ source: "medic" });
      expect(result.stdout).not.toContain("Original state capture");
      expect(result.facts).toMatchObject({
        captureState: "unavailable",
        captureCause: "SQLite staging ancestor must not allow another user to replace its child: /data",
        atomicReplaceLine: "Atomic replace parent must be a real directory: /data/.openclaw",
      });
      expect(readRecord(managedDir).lastOutcome).toEqual({
        status: "failed",
        class: "deterministic",
        reason: "atomic_replace_refused",
        detail: "Atomic replace parent must be a real directory: /data/.openclaw",
        captureState: "unavailable",
        captureCause: "SQLite staging ancestor must not allow another user to replace its child: /data",
        report: expect.objectContaining({ traced: false, configFileRewritten: null, captureBytes: null }),
        openclawVersion: "2026.10.4",
        source: "medic",
        durationMs: 0,
        at: 5_000,
      });
    });

    it("a success from any caller records the pin as completed and clears the boot's remembered failure", async () => {
      const managedDir = mkOpenclawDir();
      writeJson(managedDir, "openclaw-boot-migration.json", {
        completedForVersion: "2026.10.2",
        at: 1,
        failed: { key: { openclawVersion: "2026.10.4" }, reason: "atomic_replace_refused", attempts: 1, at: 1 },
      });
      const run = makeRunner({
        managedDir,
        exit: 0,
        chunks: [["Pre-repair state retained for manual recovery at /data/x.update-captures/doctor-1/manifest.json.\nDoctor complete\n", "stdout"]],
      });
      await run();
      const record = readRecord(managedDir);
      expect(record.completedForVersion).toBe("2026.10.4");
      expect(record.failed).toBeUndefined();
      expect(record.lastOutcome).toMatchObject({ status: "ok", class: null, captureState: "available", source: "repair" });
    });

    it("reads the recovery copy's manifest from 2026.11.5's debug wording when it is printed", async () => {
      const managedDir = mkOpenclawDir();
      const run = makeRunner({
        managedDir,
        exit: 0,
        chunks: [["Recovery copy saved before repair. No action needed. For manual recovery: /data/x.update-captures/doctor-2/manifest.json.\nDoctor complete\n", "stdout"]],
      });
      await run();
      expect(readRecord(managedDir).lastOutcome).toMatchObject({ status: "ok", captureState: "available" });
    });

    it("an unknown capture stays unknown, and a failed run never marks the pin completed", async () => {
      const managedDir = mkOpenclawDir();
      const run = makeRunner({ managedDir, exit: 1, chunks: [["Something odd happened\n", "stdout"]] });
      await run({ source: "boot" });
      const record = readRecord(managedDir);
      expect(record.completedForVersion).toBeUndefined();
      expect(record.lastOutcome).toMatchObject({ status: "failed", class: "transient", reason: "exit_1", captureState: "unknown", detail: "Something odd happened" });
    });
  });
});

describe("server/doctor-fix-runner disk refusal (ALPH-23)", () => {
  const refusal = {
    verdict: "refuse",
    sentences: ["this volume has 32.0 GB free for 30.0 GB of OpenClaw state. Make at least 60.0 GB free, then use Retry upgrade."],
  };
  const build = ({ completedForVersion = null, check = () => refusal } = {}) => {
    const openclawDir = mkOpenclawDir();
    const managedDir = path.join(openclawDir, ".alphaclaw");
    fs.mkdirSync(managedDir, { recursive: true });
    if (completedForVersion) writeJson(managedDir, "openclaw-boot-migration.json", { completedForVersion });
    const runStream = { runStreamed: vi.fn(async () => ({ ok: true, tail: "Doctor complete\n" })) };
    const logger = { log: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const run = createDoctorFixRunner({
      openclawDir,
      doctorGuard: passthroughGuard(),
      runStream,
      gatewayEnv: () => kGatewayEnv,
      notifier: { notify: vi.fn() },
      managedDir,
      getOpenclawVersion: () => "2026.10.6",
      checkUpgradeDisk: vi.fn(check),
      logger,
    });
    return { run, runStream, logger, managedDir };
  };

  it("does not start Doctor while the pin's upgrade is pending and the backups cannot fit, and records why", async () => {
    const { run, runStream, logger, managedDir } = build();
    const result = await run({ source: "repair" });
    expect(runStream.runStreamed).not.toHaveBeenCalled();
    expect(result).toMatchObject({ ok: false, code: "insufficient_disk", stderr: refusal.sentences[0] });
    expect(logger.warn).toHaveBeenCalledWith(`[alphaclaw] doctor --fix (repair): ${refusal.sentences[0]}`);
    expect(readJson(managedDir, "openclaw-boot-migration.json").lastOutcome).toMatchObject({
      status: "failed",
      class: "transient",
      reason: "insufficient_disk",
      detail: refusal.sentences[0],
      openclawVersion: "2026.10.6",
      source: "repair",
    });
  });

  it("runs Doctor as before once the pin's upgrade completed (no backups are taken then)", async () => {
    const { run, runStream } = build({ completedForVersion: "2026.10.6" });
    await expect(run()).resolves.toMatchObject({ ok: true });
    expect(runStream.runStreamed).toHaveBeenCalledTimes(1);
  });

  it("runs Doctor and logs the warning when the disk is only short of the recovery copy", async () => {
    const warning = "Only 45.0 GB is free for 30.0 GB of OpenClaw state.";
    const { run, runStream, logger } = build({ check: () => ({ verdict: "warn", sentences: [warning] }) });
    await expect(run({ source: "boot" })).resolves.toMatchObject({ ok: true });
    expect(runStream.runStreamed).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(`[alphaclaw] doctor --fix (boot): ${warning}`);
  });
});

describe("server/doctor-fix-runner — OpenClaw Doctor compat hook scoping", () => {
  it("preserves existing NODE_OPTIONS when arming the Doctor compat hook without mutating gatewayEnv", async () => {
    const openclawDir = mkOpenclawDir();
    const stockPkgDir = mkOpenclawDir();
    fs.mkdirSync(path.join(stockPkgDir, "dist"), { recursive: true });
    fs.writeFileSync(path.join(stockPkgDir, kSyntheticCompatEntry.relativeModulePath), kSyntheticRepairSource);
    fs.writeFileSync(path.join(stockPkgDir, kSyntheticCompatEntry.relativeHelperPath), kSyntheticHelperSource);
    const runStream = { runStreamed: vi.fn(async () => ({ ok: true, tail: "Doctor complete\n" })) };
    const gwEnv = {
      OPENCLAW_HOME: openclawDir,
      NODE_OPTIONS: "--max-old-space-size=2048",
    };
    const run = createDoctorFixRunner({
      openclawDir,
      doctorGuard: passthroughGuard(),
      runStream,
      gatewayEnv: () => gwEnv,
      notifier: { notify: vi.fn() },
      resolveOpenclawPackage: () => ({ packageDir: stockPkgDir, version: kSyntheticVersion }),
      resolveCompatEnv: (opts) => resolveDoctorCompatEnv({ ...opts, entries: kSyntheticCompatEntries }),
      logger: kSilentLogger,
    });

    await expect(run()).resolves.toMatchObject({ ok: true });
    const passedEnv = runStream.runStreamed.mock.calls[0][0].env;
    expect(passedEnv.NODE_OPTIONS).toContain("--max-old-space-size=2048");
    expect(passedEnv.NODE_OPTIONS).toContain(`--import=file://`);
    expect(passedEnv.NODE_OPTIONS).toContain(path.basename(kDoctorHooksPath));
    expect(passedEnv[kDoctorCompatVersionEnvKey]).toBe(kSyntheticVersion);
    expect(gwEnv).toEqual({
      OPENCLAW_HOME: openclawDir,
      NODE_OPTIONS: "--max-old-space-size=2048",
    });
  });

  it("leaves pinned OpenClaw 2026.12.3 unarmed under the default production compat table", async () => {
    const openclawDir = mkOpenclawDir();
    const runStream = { runStreamed: vi.fn(async () => ({ ok: true, tail: "Doctor complete\n" })) };
    const gwEnv = {
      OPENCLAW_HOME: openclawDir,
      NODE_OPTIONS: "--max-old-space-size=2048",
    };
    const run = createDoctorFixRunner({
      openclawDir,
      doctorGuard: passthroughGuard(),
      runStream,
      gatewayEnv: () => gwEnv,
      notifier: { notify: vi.fn() },
      logger: kSilentLogger,
    });

    await expect(run()).resolves.toMatchObject({ ok: true });
    const passedEnv = runStream.runStreamed.mock.calls[0][0].env;
    expect(passedEnv.NODE_OPTIONS).toBe("--max-old-space-size=2048");
    expect(passedEnv).not.toHaveProperty(kDoctorCompatRootEnvKey);
    expect(passedEnv).not.toHaveProperty(kDoctorCompatVersionEnvKey);
  });

  it("leaves pinned OpenClaw 2026.12.4 unarmed under the default production compat table", async () => {
    const openclawDir = mkOpenclawDir();
    const runStream = { runStreamed: vi.fn(async () => ({ ok: true, tail: "Doctor complete\n" })) };
    const gwEnv = {
      OPENCLAW_HOME: openclawDir,
      NODE_OPTIONS: "--max-old-space-size=2048",
    };
    const run = createDoctorFixRunner({
      openclawDir,
      doctorGuard: passthroughGuard(),
      runStream,
      gatewayEnv: () => gwEnv,
      notifier: { notify: vi.fn() },
      resolveOpenclawPackage: () => ({
        packageDir: path.resolve(__dirname, "../../node_modules/openclaw"),
        version: "2026.12.4",
      }),
      logger: kSilentLogger,
    });

    await expect(run()).resolves.toMatchObject({ ok: true });
    const passedEnv = runStream.runStreamed.mock.calls[0][0].env;
    expect(passedEnv.NODE_OPTIONS).toBe("--max-old-space-size=2048");
    expect(passedEnv).not.toHaveProperty(kDoctorCompatRootEnvKey);
    expect(passedEnv).not.toHaveProperty(kDoctorCompatVersionEnvKey);
  });

  it("passes through cleanly with a log note when the active OpenClaw package has a mismatched chunk hash", async () => {
    const openclawDir = mkOpenclawDir();
    const customPkgDir = mkOpenclawDir();
    fs.mkdirSync(path.join(customPkgDir, "dist"), { recursive: true });
    fs.writeFileSync(
      path.join(customPkgDir, kSyntheticCompatEntry.relativeModulePath),
      "// custom rebuilt openclaw bundle\n",
    );
    fs.writeFileSync(
      path.join(customPkgDir, kSyntheticCompatEntry.relativeHelperPath),
      "export const a = () => {}; export class t extends Error {}\n",
    );
    const runStream = { runStreamed: vi.fn(async () => ({ ok: true, tail: "Doctor complete\n" })) };
    const logger = { log: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const run = createDoctorFixRunner({
      openclawDir,
      doctorGuard: passthroughGuard(),
      runStream,
      gatewayEnv: () => ({ OPENCLAW_HOME: openclawDir }),
      notifier: { notify: vi.fn() },
      resolveOpenclawPackage: () => ({ packageDir: customPkgDir, version: kSyntheticVersion }),
      resolveCompatEnv: (opts) => resolveDoctorCompatEnv({ ...opts, entries: kSyntheticCompatEntries }),
      logger,
    });

    await expect(run()).resolves.toMatchObject({ ok: true });
    const passedEnv = runStream.runStreamed.mock.calls[0][0].env;
    expect(passedEnv).toEqual({
      OPENCLAW_HOME: openclawDir,
      OPENCLAW_GATEWAY_STARTUP_TRACE: "1",
    });
    expect(logger.log).toHaveBeenCalledWith(expect.stringContaining("hash mismatch"));
  });

  it("falls back to the unmodified child env if compat package resolution throws unexpectedly", async () => {
    const openclawDir = mkOpenclawDir();
    const runStream = { runStreamed: vi.fn(async () => ({ ok: true, tail: "Doctor complete\n" })) };
    const logger = { log: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const run = createDoctorFixRunner({
      openclawDir,
      doctorGuard: passthroughGuard(),
      runStream,
      gatewayEnv: () => ({ OPENCLAW_HOME: openclawDir }),
      notifier: { notify: vi.fn() },
      resolveOpenclawPackage: () => {
        throw new Error("simulated probe failure");
      },
      logger,
    });

    await expect(run()).resolves.toMatchObject({ ok: true });
    const passedEnv = runStream.runStreamed.mock.calls[0][0].env;
    expect(passedEnv).toEqual({
      OPENCLAW_HOME: openclawDir,
      OPENCLAW_GATEWAY_STARTUP_TRACE: "1",
    });
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("simulated probe failure"));
  });
});

describe("server/doctor-fix-runner lock recovery cancellation (GST-6815)", () => {
  const writeStaleForeignLock = (openclawDir, ageMs = 120_000) => {
    const lockDir = resolveGatewayLockDir({ openclawDir });
    fs.mkdirSync(lockDir, { recursive: true });
    const lockPath = path.join(lockDir, "gateway.state.lock");
    const foreignHost = `${os.hostname()}-foreign`;
    fs.writeFileSync(
      lockPath,
      JSON.stringify({
        pid: 132,
        role: "gateway",
        processNamespace: { platform: "linux", host: foreignHost, pidNsInode: "1" },
      }),
    );
    const staleAt = new Date(Date.now() - ageMs);
    fs.utimesSync(lockPath, staleAt, staleAt);
    return { lockDir, lockPath, foreignHost };
  };

  it.each(["shutdown", "lease_expired"])(
    "skips recover-lock --confirm when %s cancels the operation during lock inspection",
    async (cancelReason) => {
      const openclawDir = mkOpenclawDir();
      const { lockPath, foreignHost } = writeStaleForeignLock(openclawDir);
      const operation = createRepairOperation();
      operation.start(60_000);
      const runStream = { runStreamed: vi.fn(async () => ({ ok: true, tail: "Doctor complete\n" })) };
      const doctorGuard = passthroughGuard();
      const logger = { log: vi.fn(), warn: vi.fn(), error: vi.fn() };
      const cliOptions = [];
      const cliCalls = [];
      const runLockCli = vi.fn((opts) => {
        cliOptions.push(opts);
        return async (args) => {
          cliCalls.push(args);
          if (!args.includes("--confirm")) {
            operation.cancel(cancelReason);
            return {
              ok: true,
              code: 0,
              stdout: JSON.stringify({
                present: true,
                confirmation: "f".repeat(64),
                holders: [
                  `${lockPath}: holder 132 at ${foreignHost}/pid-ns 1, last renewed 120 s ago. Stop the holder before retrying.`,
                ],
              }),
              stderr: "",
            };
          }
          return { ok: true, code: 0, stdout: JSON.stringify({ recovered: true, removed: 1 }), stderr: "" };
        };
      });

      const run = createDoctorFixRunner({
        openclawDir,
        doctorGuard,
        runStream,
        gatewayEnv: () => kGatewayEnv,
        notifier: { notify: vi.fn() },
        runLockCli,
        logger,
      });

      try {
        await expect(run({ operation, source: "boot" })).rejects.toMatchObject({
          name: "AbortError",
          code: "operation_cancelled",
        });
        expect(cliCalls).toEqual([["gateway", "recover-lock", "--json"]]);
        expect(cliOptions[0]).toMatchObject({
          env: kGatewayEnv,
          signal: operation.signal,
          killGraceMs: 1000,
          onProcess: operation.noteProcess,
        });
        expect(doctorGuard.withDoctorRestoreGuard).not.toHaveBeenCalled();
        expect(runStream.runStreamed).not.toHaveBeenCalled();
        expect(logger.warn).not.toHaveBeenCalled();
      } finally {
        fs.rmSync(openclawDir, { recursive: true, force: true });
      }
    },
  );

  it("drains an active detached recover-lock helper process group on shutdown before cleanup settles", async () => {
    const openclawDir = mkOpenclawDir();
    const binDir = mkOpenclawDir();
    writeStaleForeignLock(openclawDir);
    const readyFile = path.join(openclawDir, "helper-ready.json");
    const readyTmpFile = path.join(openclawDir, "helper-ready.json.tmp");
    const writesFile = path.join(openclawDir, "helper-writes.log");
    const callsFile = path.join(openclawDir, "cli-calls.jsonl");
    const grandchildScript = [
      'const fs = require("fs");',
      'process.on("SIGTERM", () => {});',
      `fs.writeFileSync(${JSON.stringify(readyTmpFile)}, JSON.stringify({ leaderPid: Number(process.env.TEST_LEADER_PID), grandchildPid: process.pid }));`,
      `fs.renameSync(${JSON.stringify(readyTmpFile)}, ${JSON.stringify(readyFile)});`,
      `setInterval(() => fs.appendFileSync(${JSON.stringify(writesFile)}, "x"), 5);`,
    ].join("\n");
    const helperScript = path.join(binDir, "openclaw-helper.js");
    fs.writeFileSync(
      helperScript,
      [
        'const fs = require("fs");',
        'const { spawn } = require("child_process");',
        `fs.appendFileSync(${JSON.stringify(callsFile)}, JSON.stringify(process.argv.slice(2)) + "\\n");`,
        `spawn(process.execPath, ["-e", ${JSON.stringify(grandchildScript)}], { stdio: "ignore", env: { ...process.env, TEST_LEADER_PID: String(process.pid) } });`,
        "setInterval(() => {}, 1000);",
      ].join("\n"),
    );
    const shimPath = path.join(binDir, "openclaw");
    fs.writeFileSync(
      shimPath,
      `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(helperScript)} "$@"\n`,
      { mode: 0o755 },
    );

    const logger = { log: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const lock = createGatewayLifecycleLock({ logger });
    let hold;
    const operation = createRepairOperation({ isCurrent: () => hold?.isValid?.() !== false });
    hold = await lock.acquire("boot", { leaseMs: 30_000, cleanup: operation.cleanup });
    operation.start(30_000, hold.expiresAt);

    const runStream = { runStreamed: vi.fn(async () => ({ ok: true, tail: "Doctor complete\n" })) };
    const doctorGuard = passthroughGuard();
    const run = createDoctorFixRunner({
      openclawDir,
      doctorGuard,
      runStream,
      gatewayEnv: () => ({ ...process.env, PATH: `${binDir}:${process.env.PATH || ""}` }),
      notifier: { notify: vi.fn() },
      logger,
    });

    let leaderPid = null;
    const running = run({ operation, source: "boot" });
    const runningSettled = running.then(
      () => ({ ok: true }),
      (error) => ({ ok: false, error }),
    );
    try {
      await vi.waitFor(() => expect(fs.existsSync(readyFile)).toBe(true), { timeout: 3_000 });
      const started = JSON.parse(fs.readFileSync(readyFile, "utf8"));
      leaderPid = started.leaderPid;
      expect(processGroupHasWriters(leaderPid)).toBe(true);
      expect(operation.cleanup.describe().processes).toEqual([{ pid: leaderPid, phase: "running" }]);

      const cancelledAt = Date.now();
      const drained = lock.cancelActiveCleanup("shutdown");
      const outcome = await runningSettled;
      await drained;
      const drainMs = Date.now() - cancelledAt;

      expect(outcome.ok).toBe(false);
      expect(outcome.error).toMatchObject({ name: "AbortError", code: "operation_cancelled" });
      expect(drainMs).toBeLessThan(4_000);
      expect(processGroupHasWriters(leaderPid)).toBe(false);
      expect(operation.cleanup.describe().processes).toEqual([]);
      expect(lock.getActiveOperation()).toBeNull();

      const sizeAfterDrain = fs.existsSync(writesFile) ? fs.statSync(writesFile).size : 0;
      await new Promise((resolve) => setTimeout(resolve, 70));
      expect(fs.existsSync(writesFile) ? fs.statSync(writesFile).size : 0).toBe(sizeAfterDrain);

      const calls = fs.readFileSync(callsFile, "utf8").trim().split("\n").map((line) => JSON.parse(line));
      expect(calls).toEqual([["gateway", "recover-lock", "--json"]]);
      expect(doctorGuard.withDoctorRestoreGuard).not.toHaveBeenCalled();
      expect(runStream.runStreamed).not.toHaveBeenCalled();
    } finally {
      operation.cancel("shutdown");
      if (leaderPid && processGroupHasWriters(leaderPid)) {
        try { process.kill(-leaderPid, "SIGKILL"); } catch {}
      }
      await runningSettled;
      await hold();
      fs.rmSync(openclawDir, { recursive: true, force: true });
      fs.rmSync(binDir, { recursive: true, force: true });
    }
  });

  it("skips recover-lock --confirm when operation loses ownership or a distinct caller signal aborts during inspection", async () => {
    const openclawDir = mkOpenclawDir();
    const { lockPath, foreignHost } = writeStaleForeignLock(openclawDir);
    const inspectionResult = {
      ok: true,
      code: 0,
      stdout: JSON.stringify({
        present: true,
        confirmation: "e".repeat(64),
        holders: [
          `${lockPath}: holder 132 at ${foreignHost}/pid-ns 1, last renewed 120 s ago. Stop the holder before retrying.`,
        ],
      }),
      stderr: "",
    };

    try {
      // Case 1: operation.isCurrent() flips false during inspection before signal aborts.
      let current = true;
      const op1 = createRepairOperation({ isCurrent: () => current });
      op1.start(60_000);
      const calls1 = [];
      const run1 = createDoctorFixRunner({
        openclawDir,
        doctorGuard: passthroughGuard(),
        runStream: { runStreamed: vi.fn() },
        gatewayEnv: () => kGatewayEnv,
        notifier: { notify: vi.fn() },
        runLockCli: () => async (args) => {
          calls1.push(args);
          current = false;
          return inspectionResult;
        },
        logger: kSilentLogger,
      });
      await expect(run1({ operation: op1, source: "boot" })).rejects.toMatchObject({
        name: "AbortError",
        code: "operation_cancelled",
      });
      expect(calls1).toEqual([["gateway", "recover-lock", "--json"]]);

      // Case 2: a distinct caller signal aborts while operation.signal stays live.
      const op2 = createRepairOperation();
      op2.start(60_000);
      const externalAbort = new AbortController();
      const calls2 = [];
      let seenSignal = null;
      const run2 = createDoctorFixRunner({
        openclawDir,
        doctorGuard: passthroughGuard(),
        runStream: { runStreamed: vi.fn() },
        gatewayEnv: () => kGatewayEnv,
        notifier: { notify: vi.fn() },
        runLockCli: (opts) => {
          seenSignal = opts.signal;
          return async (args) => {
            calls2.push(args);
            externalAbort.abort("shutdown");
            return inspectionResult;
          };
        },
        logger: kSilentLogger,
      });
      await expect(run2({ operation: op2, signal: externalAbort.signal, source: "boot" })).rejects.toMatchObject({
        name: "AbortError",
        code: "operation_cancelled",
      });
      expect(seenSignal?.aborted).toBe(true);
      expect(calls2).toEqual([["gateway", "recover-lock", "--json"]]);
    } finally {
      fs.rmSync(openclawDir, { recursive: true, force: true });
    }
  });

  it("rechecks deadline after preparing gatewayEnv, clamps timeoutMs and heartbeat sleep, and rejects with operation_timed_out", async () => {
    const openclawDir = mkOpenclawDir();
    const baseNow = Date.now();
    const { lockPath, foreignHost } = writeStaleForeignLock(openclawDir, 120_000);
    const inspectionResult = {
      ok: true,
      code: 0,
      stdout: JSON.stringify({
        present: true,
        confirmation: "d".repeat(64),
        holders: [
          `${lockPath}: holder 132 at ${foreignHost}/pid-ns 1, last renewed 120 s ago. Stop the holder before retrying.`,
        ],
      }),
      stderr: "",
    };

    try {
      // Case 1: unstarted operation (deadlineAt = Infinity) + tighter caller deadlineAt.
      // Inspection finishes at 999ms, gatewayEnv() advances the clock by 10ms past the 1000ms
      // deadline before --confirm: --confirm must never spawn and run rejects operation_timed_out.
      let clock = baseNow;
      let envCalls = 0;
      const seenTimeoutMs = [];
      const calls = [];
      const unstartedOp = createRepairOperation();
      const run1 = createDoctorFixRunner({
        openclawDir,
        doctorGuard: passthroughGuard(),
        runStream: { runStreamed: vi.fn() },
        gatewayEnv: () => {
          envCalls += 1;
          // 1st call is inside runCli for inspection; 2nd call is inside runCli for --confirm.
          if (envCalls === 2) clock += 10;
          return kGatewayEnv;
        },
        notifier: { notify: vi.fn() },
        nowFn: () => clock,
        runLockCli: (opts) => {
          seenTimeoutMs.push(opts.timeoutMs);
          return async (args) => {
            calls.push(args);
            clock = baseNow + 999;
            return inspectionResult;
          };
        },
        logger: kSilentLogger,
      });

      await expect(run1({ operation: unstartedOp, deadlineAt: baseNow + 1_000, source: "boot" })).rejects.toMatchObject({
        name: "AbortError",
        code: "operation_timed_out",
      });
      expect(seenTimeoutMs).toEqual([1_000]);
      expect(calls).toEqual([["gateway", "recover-lock", "--json"]]);

      // Case 2: fresh foreign lock (needs ~80s heartbeat wait) with a 25ms finite deadlineAt
      // clamps the sleep to 25ms and rejects operation_timed_out without spawning runLockCli.
      writeStaleForeignLock(openclawDir, 10_000);
      const freshLockCli = vi.fn();
      const run2 = createDoctorFixRunner({
        openclawDir,
        doctorGuard: passthroughGuard(),
        runStream: { runStreamed: vi.fn() },
        gatewayEnv: () => kGatewayEnv,
        notifier: { notify: vi.fn() },
        runLockCli: freshLockCli,
        logger: kSilentLogger,
      });
      const started = Date.now();
      await expect(run2({ deadlineAt: started + 25, source: "boot" })).rejects.toMatchObject({
        name: "AbortError",
        code: "operation_timed_out",
      });
      expect(Date.now() - started).toBeLessThan(2_000);
      expect(freshLockCli).not.toHaveBeenCalled();

      // Case 3: deadline-clamped runLockCli times out while nowFn() is still < deadlineAt.
      // When deadlineAt belongs to operation, assertActive cancels operation so callers
      // checking operation.signal.aborted / operation.isCurrent() immediately see the timeout;
      // when a tighter caller deadlineAt expires, the broader operation stays uncancelled.
      writeStaleForeignLock(openclawDir, 120_000);
      const opOwned = createRepairOperation({ now: () => baseNow });
      opOwned.start(5_000);
      const callsOwned = [];
      const runOwned = createDoctorFixRunner({
        openclawDir,
        doctorGuard: passthroughGuard(),
        runStream: { runStreamed: vi.fn() },
        gatewayEnv: () => kGatewayEnv,
        notifier: { notify: vi.fn() },
        nowFn: () => baseNow + 4_999,
        runLockCli: () => async (args) => {
          callsOwned.push(args);
          return { ok: false, code: "SIGTERM", timedOut: true, stdout: "", stderr: "" };
        },
        logger: kSilentLogger,
      });
      await expect(runOwned({ operation: opOwned, source: "boot" })).rejects.toMatchObject({
        name: "AbortError",
        code: "operation_timed_out",
      });
      expect(callsOwned).toEqual([["gateway", "recover-lock", "--json"]]);
      expect(opOwned.signal.aborted).toBe(true);
      expect(opOwned.isCurrent()).toBe(false);

      const opBroader = createRepairOperation({ now: () => baseNow });
      opBroader.start(30_000);
      const runTighter = createDoctorFixRunner({
        openclawDir,
        doctorGuard: passthroughGuard(),
        runStream: { runStreamed: vi.fn() },
        gatewayEnv: () => kGatewayEnv,
        notifier: { notify: vi.fn() },
        nowFn: () => baseNow + 4_999,
        runLockCli: () => async () => ({
          ok: false,
          code: "SIGTERM",
          timedOut: true,
          stdout: "",
          stderr: "",
        }),
        logger: kSilentLogger,
      });
      await expect(
        runTighter({ operation: opBroader, deadlineAt: baseNow + 5_000, source: "boot" }),
      ).rejects.toMatchObject({
        name: "AbortError",
        code: "operation_timed_out",
      });
      expect(opBroader.signal.aborted).toBe(false);
      expect(opBroader.isCurrent()).toBe(true);
      opBroader.cancel("test_cleanup");
    } finally {
      fs.rmSync(openclawDir, { recursive: true, force: true });
    }
  });
});
