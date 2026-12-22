const fs = require("fs");
const os = require("os");
const path = require("path");

const { createWatchdog } = require("../../lib/server/watchdog");
const { createMcpWatch } = require("../../lib/server/mcp-watch");
const { createNotifyOutbox } = require("../../lib/server/notify-outbox");
const { createUpgradeNotifier } = require("../../lib/server/upgrade-notifier");
const { createSessionWedgeSweep } = require("../../lib/server/session-wedge-sweep");
const { classifyGatewayCrash } = require("../../lib/server/gateway-crash-cause");
const { renderTelegramHtml } = require("../../lib/server/utils/telegram-html");
const containerCensus = require("../../lib/server/gateway-memory/container-census");

const kMb = 1024 * 1024;
const kMinMs = 60_000;
const kHourMs = 60 * kMinMs;
const kStartMs = Date.parse("2026-11-01T00:00:00Z");
const kSilentLogger = { log() {}, warn() {}, error() {} };

const kOriginalQuiet = process.env.WATCHDOG_NOTIFICATIONS_QUIET;
const kOriginalDisabled = process.env.WATCHDOG_NOTIFICATIONS_DISABLED;
const kOriginalAutoRepair = process.env.WATCHDOG_AUTO_REPAIR;

const restoreEnv = (key, original) => {
  if (original === undefined) delete process.env[key];
  else process.env[key] = original;
};

const flushMicrotasks = () => new Promise((resolve) => setImmediate(resolve));

const createRealNotificationPipeline = ({ nowRef }) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wd-quiet-replay-"));
  const fanout = vi.fn(async () => ({ ok: true, sent: 1 }));
  const outbox = createNotifyOutbox({
    openclawDir: dir,
    nowFn: () => nowRef.now,
    logger: kSilentLogger,
  });
  const upgradeNotifier = createUpgradeNotifier({
    notifier: { notify: fanout, sendToTarget: vi.fn() },
    outbox,
    operatorsStore: {
      read: () => ({ notifications: { preferredChannel: null, adminTargets: [] } }),
    },
    logger: kSilentLogger,
    nowFn: () => nowRef.now,
  });
  return { dir, fanout, outbox, upgradeNotifier };
};

const workerSample = ({
  rssMb,
  nowMs,
  heapUsedMb = 420,
  heapLimitMb = 4096,
  cgroupUsedMb = null,
  containerLimitMb = null,
}) => ({
  atMs: nowMs,
  rssBytes: rssMb * kMb,
  rssBasis: "worker",
  groupRssBytes: (rssMb + 120) * kMb,
  workerPrivateBytes: Math.max(10, rssMb - 40) * kMb,
  ...(cgroupUsedMb != null ? { cgroupUsedBytes: cgroupUsedMb * kMb, cgroupAtMs: nowMs } : {}),
  ...(containerLimitMb != null ? { containerLimitBytes: containerLimitMb * kMb } : {}),
  heap: {
    status: "fresh",
    atMs: nowMs,
    usedBytes: heapUsedMb * kMb,
    limitBytes: heapLimitMb * kMb,
  },
});

const createMemoryReplayHarness = ({
  nowRef,
  notifier,
  settings = {
    enabled: true,
    autoRestart: false,
    effectiveAutoRestart: false,
    budgetMb: 20_000,
    maxRestartsPerDay: 2,
  },
  memoryNoticeHoldMs = 5 * kMinMs,
  memoryMonitorConfig = undefined,
  restartGatewayForMitigation = null,
  diskFullMeasure = null,
} = {}) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wd-quiet-mem-"));
  const events = [];
  const readMemorySample = vi.fn(() => ({}));
  const watchdog = createWatchdog({
    clawCmd: vi.fn(async () => ({ ok: true, stdout: "{}" })),
    launchGatewayProcess: vi.fn(() => ({ pid: 4242 })),
    probeGatewayTcp: async () => ({ running: true }),
    insertWatchdogEvent: (event) => events.push(event),
    notifier,
    readEnvFile: vi.fn(() => []),
    writeEnvFile: vi.fn(),
    reloadEnv: vi.fn(),
    resolveSetupUrl: () => "http://localhost:3000",
    sleepImpl: () => Promise.resolve(),
    readMemorySample,
    readMemorySettings: () => settings,
    memoryMonitorConfig,
    memoryNoticeHoldMs,
    restartGatewayForMitigation,
    ...(diskFullMeasure ? { measureDiskFree: diskFullMeasure, classifyGatewayCrash } : {}),
    memoryMitigationStatePath: path.join(dir, "memory-mitigation-state.json"),
  });
  return { dir, events, readMemorySample, watchdog };
};

// Drives a rising low-pressure RSS episode matching the production trace:
// e.g. ~1,965 MB/h slope into 5,553 MB or 6,189 MB against a 20,000 MB budget
// (27-31% of budget, projecting ~7h out, 0 mitigations).
const driveLowPressureTrendEpisode = async ({
  harness,
  nowRef,
  startOffsetMs,
  peakMb,
  slopeMbPerHour = 1965,
  holdTicks = 12,
  clearAfter = true,
  onBeforeClear = null,
}) => {
  const rampTicks = 65; // 65 min >= 60 min window, >= 24 samples
  const stepMb = slopeMbPerHour / 60; // ~32.75 MB/min
  const startMb = peakMb - stepMb * (rampTicks - 1);
  let tMs = kStartMs + startOffsetMs;
  for (let i = 0; i < rampTicks + holdTicks; i += 1) {
    const rssMb = Math.round(
      i < rampTicks ? startMb + stepMb * i : peakMb + (i - rampTicks) * 5,
    );
    nowRef.now = tMs;
    vi.setSystemTime(tMs);
    harness.readMemorySample.mockReturnValue(workerSample({ rssMb, nowMs: tMs }));
    await harness.watchdog.checkMemoryTrend();
    tMs += kMinMs;
  }
  if (typeof onBeforeClear === "function") await onBeforeClear();
  if (clearAfter) {
    // Drop > 10% below peak so monitor emits a clean "cleared" transition.
    const settledMb = Math.round(peakMb * 0.78);
    for (let i = 0; i < 4; i += 1) {
      nowRef.now = tMs;
      vi.setSystemTime(tMs);
      harness.readMemorySample.mockReturnValue(workerSample({ rssMb: settledMb, nowMs: tMs }));
      await harness.watchdog.checkMemoryTrend();
      tMs += kMinMs;
    }
  }
  return tMs - kStartMs;
};

describe("WD-27944 synthetic replay: quiet-mode memory trends, delivery accounting, and MCP startup noise", () => {
  const tempDirs = [];

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(kStartMs);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(containerCensus, "readLargestContainerProcess").mockReturnValue({
      status: "unavailable",
      largest: null,
    });
    process.env.WATCHDOG_AUTO_REPAIR = "false";
    process.env.WATCHDOG_NOTIFICATIONS_DISABLED = "false";
    delete process.env.WATCHDOG_NOTIFICATIONS_QUIET;
  });

  afterEach(() => {
    vi.useRealTimers();
    restoreEnv("WATCHDOG_NOTIFICATIONS_QUIET", kOriginalQuiet);
    restoreEnv("WATCHDOG_NOTIFICATIONS_DISABLED", kOriginalDisabled);
    restoreEnv("WATCHDOG_AUTO_REPAIR", kOriginalAutoRepair);
    vi.restoreAllMocks();
    for (const dir of tempDirs.splice(0)) {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
    }
  });

  it("1. quiet-mode 72h memory trend trace: 3 low-pressure suspicions + 2 clears + 1 unpaired -> 5 events, 0 DMs", async () => {
    process.env.WATCHDOG_NOTIFICATIONS_QUIET = "true";
    const nowRef = { now: kStartMs };
    const pipeline = createRealNotificationPipeline({ nowRef });
    tempDirs.push(pipeline.dir);
    const harness = createMemoryReplayHarness({
      nowRef,
      notifier: pipeline.upgradeNotifier,
    });
    tempDirs.push(harness.dir);

    harness.watchdog.onGatewayLaunch({ pid: 4242, startedAt: kStartMs });
    // Warm past the 10-minute startup grace at steady low RSS.
    for (let i = 0; i < 15; i += 1) {
      nowRef.now = kStartMs + i * kMinMs;
      vi.setSystemTime(nowRef.now);
      harness.readMemorySample.mockReturnValue(workerSample({ rssMb: 3400, nowMs: nowRef.now }));
      await harness.watchdog.checkMemoryTrend();
    }

    // Episode 1 (~hour 2): peaks around 5,553 MB / 20,000 MB (27.8%), ~1,965 MB/h, clears.
    await driveLowPressureTrendEpisode({
      harness,
      nowRef,
      startOffsetMs: 2 * kHourMs,
      peakMb: 5553,
      clearAfter: true,
    });
    await pipeline.upgradeNotifier.flush();
    // Episode 2 (~hour 28): peaks around 6,189 MB / 20,000 MB (30.9%), ~1,965 MB/h, clears.
    await driveLowPressureTrendEpisode({
      harness,
      nowRef,
      startOffsetMs: 28 * kHourMs,
      peakMb: 6189,
      clearAfter: true,
    });
    await pipeline.upgradeNotifier.flush();
    // Episode 3 (~hour 68): unpaired low-pressure suspicion still open at end of 72h window.
    await driveLowPressureTrendEpisode({
      harness,
      nowRef,
      startOffsetMs: 68 * kHourMs,
      peakMb: 5720,
      clearAfter: false,
    });
    await pipeline.upgradeNotifier.flush();
    const memoryEvents = harness.events.filter((e) => e.eventType === "memory");
    const suspected = memoryEvents.filter((e) => e.details?.kind === "leak_suspected");
    const cleared = memoryEvents.filter((e) => e.details?.kind === "leak_cleared");
    expect(suspected).toHaveLength(3);
    expect(cleared).toHaveLength(2);
    expect(pipeline.fanout).toHaveBeenCalledTimes(0);
    expect(pipeline.outbox.listEvents()).toHaveLength(0);
  });

  it("2. failed or suppressed delivery never marks sent and never sends orphan green clears", async () => {
    const kFastMonitorConfig = {
      windowMs: 10 * kMinMs,
      bucketCount: 5,
      minSamples: 6,
      minCoverageFraction: 0.5,
      minGrowthMb: 10,
      startupGraceMs: 0,
      confirmEvals: 2,
      clearEvals: 3,
      caplessSlopeMbPerHour: 30,
      fastPathConfirmEvals: 2,
      floorSustainMs: 0,
    };

    // 2a: Verbose ON, opening send fails -> subsequent clear (even after notifier recovers) sends 0 orphan green DMs.
    {
      delete process.env.WATCHDOG_NOTIFICATIONS_QUIET;
      const nowRef = { now: kStartMs };
      let failOpens = true;
      const notifier = {
        notify: vi.fn(async (msg) => {
          if (failOpens && msg.includes("rising steadily")) {
            return { ok: false, reason: "transport_down" };
          }
          return { ok: true, sent: 1 };
        }),
      };
      const harness = createMemoryReplayHarness({
        nowRef,
        notifier,
        settings: { enabled: true, autoRestart: false, effectiveAutoRestart: false, budgetMb: null, maxRestartsPerDay: 2 },
        memoryNoticeHoldMs: 5 * kMinMs,
        memoryMonitorConfig: kFastMonitorConfig,
      });
      tempDirs.push(harness.dir);
      harness.watchdog.onGatewayLaunch({ pid: 4242, startedAt: kStartMs });

      let tick = 0;
      while (harness.watchdog.getMemoryTrend().state !== "leak_suspected") {
        if (tick > 40) throw new Error("never latched leak_suspected");
        nowRef.now = kStartMs + tick * kMinMs;
        vi.setSystemTime(nowRef.now);
        harness.readMemorySample.mockReturnValue(
          workerSample({ rssMb: 100 + 5 * tick, nowMs: nowRef.now }),
        );
        await harness.watchdog.checkMemoryTrend();
        tick += 1;
      }
      // Hold past memoryNoticeHoldMs while notifier fails every opening send.
      for (let i = 0; i < 6; i += 1) {
        nowRef.now = kStartMs + tick * kMinMs;
        vi.setSystemTime(nowRef.now);
        harness.readMemorySample.mockReturnValue(
          workerSample({ rssMb: 100 + 5 * tick, nowMs: nowRef.now }),
        );
        await harness.watchdog.checkMemoryTrend();
        tick += 1;
      }
      // Now transport recovers, and the episode clears immediately.
      failOpens = false;
      nowRef.now = kStartMs + tick * kMinMs;
      vi.setSystemTime(nowRef.now);
      harness.readMemorySample.mockReturnValue(workerSample({ rssMb: 60, nowMs: nowRef.now }));
      await harness.watchdog.checkMemoryTrend();

      const greenClears = notifier.notify.mock.calls.filter(([msg]) =>
        msg.includes("Gateway memory back to normal"),
      );
      expect(greenClears).toHaveLength(0);
    }

    // 2b: Opening notice suppressed in quiet mode, then operator turns verbose ON before clear -> 0 orphan green DMs.
    {
      process.env.WATCHDOG_NOTIFICATIONS_QUIET = "true";
      const nowRef = { now: kStartMs };
      const pipeline = createRealNotificationPipeline({ nowRef });
      tempDirs.push(pipeline.dir);
      const harness = createMemoryReplayHarness({
        nowRef,
        notifier: pipeline.upgradeNotifier,
        settings: { enabled: true, autoRestart: false, effectiveAutoRestart: false, budgetMb: null, maxRestartsPerDay: 2 },
        memoryNoticeHoldMs: 5 * kMinMs,
        memoryMonitorConfig: kFastMonitorConfig,
      });
      tempDirs.push(harness.dir);
      harness.watchdog.onGatewayLaunch({ pid: 4242, startedAt: kStartMs });

      let tick = 0;
      while (harness.watchdog.getMemoryTrend().state !== "leak_suspected") {
        if (tick > 40) throw new Error("never latched leak_suspected");
        nowRef.now = kStartMs + tick * kMinMs;
        vi.setSystemTime(nowRef.now);
        harness.readMemorySample.mockReturnValue(
          workerSample({ rssMb: 100 + 5 * tick, nowMs: nowRef.now }),
        );
        await harness.watchdog.checkMemoryTrend();
        tick += 1;
      }
      for (let i = 0; i < 6; i += 1) {
        nowRef.now = kStartMs + tick * kMinMs;
        vi.setSystemTime(nowRef.now);
        harness.readMemorySample.mockReturnValue(
          workerSample({ rssMb: 100 + 5 * tick, nowMs: nowRef.now }),
        );
        await harness.watchdog.checkMemoryTrend();
        tick += 1;
      }
      await pipeline.upgradeNotifier.flush();
      expect(pipeline.fanout).toHaveBeenCalledTimes(0);

      // Flip verbose ON right before clear — must STILL send 0 orphan green DMs.
      process.env.WATCHDOG_NOTIFICATIONS_QUIET = "false";
      nowRef.now = kStartMs + tick * kMinMs;
      vi.setSystemTime(nowRef.now);
      harness.readMemorySample.mockReturnValue(workerSample({ rssMb: 60, nowMs: nowRef.now }));
      await harness.watchdog.checkMemoryTrend();
      await pipeline.upgradeNotifier.flush();

      expect(pipeline.fanout).toHaveBeenCalledTimes(0);
    }

    // 2c: Critical alert send failure -> NOT marked delivered, subsequent clear sends 0 orphan green or spiked-and-recovered DMs.
    {
      delete process.env.WATCHDOG_NOTIFICATIONS_QUIET;
      const nowRef = { now: kStartMs };
      let failCritical = true;
      const notifier = {
        notify: vi.fn(async (msg) => {
          if (failCritical && msg.includes("Gateway memory critical")) {
            return { ok: false, reason: "transport_down" };
          }
          return { ok: true, sent: 1 };
        }),
      };
      const harness = createMemoryReplayHarness({
        nowRef,
        notifier,
        settings: { enabled: true, autoRestart: false, effectiveAutoRestart: false, budgetMb: 400, maxRestartsPerDay: 2 },
        memoryNoticeHoldMs: 5 * kMinMs,
        memoryMonitorConfig: kFastMonitorConfig,
      });
      tempDirs.push(harness.dir);
      harness.watchdog.onGatewayLaunch({ pid: 4242, startedAt: kStartMs });

      let tick = 0;
      while (harness.watchdog.getMemoryTrend().state !== "critical") {
        if (tick > 20) throw new Error("never reached critical");
        nowRef.now = kStartMs + tick * kMinMs;
        vi.setSystemTime(nowRef.now);
        harness.readMemorySample.mockReturnValue(
          workerSample({ rssMb: 370 + tick * 6, nowMs: nowRef.now, heapUsedMb: 900, heapLimitMb: 1000 }),
        );
        await harness.watchdog.checkMemoryTrend();
        tick += 1;
      }
      for (let i = 0; i < 6; i += 1) {
        nowRef.now = kStartMs + tick * kMinMs;
        vi.setSystemTime(nowRef.now);
        harness.readMemorySample.mockReturnValue(
          workerSample({ rssMb: 370 + tick * 6, nowMs: nowRef.now, heapUsedMb: 900, heapLimitMb: 1000 }),
        );
        await harness.watchdog.checkMemoryTrend();
        tick += 1;
      }
      failCritical = false;
      nowRef.now = kStartMs + tick * kMinMs;
      vi.setSystemTime(nowRef.now);
      harness.readMemorySample.mockReturnValue(
        workerSample({ rssMb: 60, nowMs: nowRef.now, heapUsedMb: 50, heapLimitMb: 1000 }),
      );
      await harness.watchdog.checkMemoryTrend();

      const followUps = notifier.notify.mock.calls.filter(([msg]) =>
        msg.includes("Gateway memory back to normal") || msg.includes("spiked and recovered"),
      );
      expect(followUps).toHaveLength(0);
    }

    // 2d: Real upgradeNotifier + notifyOutbox where opening send is queued ({ok:true,queued:true,id})
    //     but deterministically abandoned at fan-out -> recovery MUST NOT send an orphan green clear DM.
    {
      delete process.env.WATCHDOG_NOTIFICATIONS_QUIET;
      const nowRef = { now: kStartMs };
      let abandonOpens = true;
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wd-quiet-outbox-fail-"));
      tempDirs.push(dir);
      const fanout = vi.fn(async (msg) => {
        if (abandonOpens && msg.includes("rising steadily")) {
          return {
            ok: false,
            reason: "blocked by user",
            failures: [{ channel: "telegram", target: "owner", reason: "blocked", errorCode: 403, deterministic: true }],
          };
        }
        return { ok: true, sent: 1 };
      });
      const abandonedEvents = [];
      const outbox = createNotifyOutbox({
        openclawDir: dir,
        nowFn: () => nowRef.now,
        logger: kSilentLogger,
        insertEvent: (ev) => {
          if (ev?.eventType === "notification_abandoned") abandonedEvents.push(ev);
        },
      });
      const upgradeNotifier = createUpgradeNotifier({
        notifier: { notify: fanout, sendToTarget: vi.fn() },
        outbox,
        operatorsStore: { read: () => ({ notifications: { preferredChannel: null, adminTargets: [] } }) },
        logger: kSilentLogger,
        nowFn: () => nowRef.now,
      });
      const harness = createMemoryReplayHarness({
        nowRef,
        notifier: upgradeNotifier,
        settings: { enabled: true, autoRestart: false, effectiveAutoRestart: false, budgetMb: null, maxRestartsPerDay: 2 },
        memoryNoticeHoldMs: 5 * kMinMs,
        memoryMonitorConfig: kFastMonitorConfig,
      });
      tempDirs.push(harness.dir);
      harness.watchdog.onGatewayLaunch({ pid: 4242, startedAt: kStartMs });

      let tick = 0;
      while (harness.watchdog.getMemoryTrend().state !== "leak_suspected") {
        if (tick > 40) throw new Error("never latched leak_suspected");
        nowRef.now = kStartMs + tick * kMinMs;
        vi.setSystemTime(nowRef.now);
        harness.readMemorySample.mockReturnValue(workerSample({ rssMb: 100 + 5 * tick, nowMs: nowRef.now }));
        await harness.watchdog.checkMemoryTrend();
        tick += 1;
      }
      for (let i = 0; i < 6; i += 1) {
        nowRef.now = kStartMs + tick * kMinMs;
        vi.setSystemTime(nowRef.now);
        harness.readMemorySample.mockReturnValue(workerSample({ rssMb: 100 + 5 * tick, nowMs: nowRef.now }));
        await harness.watchdog.checkMemoryTrend();
        tick += 1;
      }
      // Flush abandons the queued opening alert deterministically and emits onSettled("abandoned").
      await upgradeNotifier.flush();
      expect(outbox.listEvents()[0].abandonedAt).toBeTruthy();
      expect(fanout).toHaveBeenCalledTimes(1);
      expect(abandonedEvents).toHaveLength(1);

      // Keeping the episode open across more 60s ticks must NOT re-enqueue or
      // trigger a retry/abandonment storm.
      for (let i = 0; i < 3; i += 1) {
        nowRef.now = kStartMs + tick * kMinMs;
        vi.setSystemTime(nowRef.now);
        harness.readMemorySample.mockReturnValue(workerSample({ rssMb: 100 + 5 * tick, nowMs: nowRef.now }));
        await harness.watchdog.checkMemoryTrend();
        await upgradeNotifier.flush();
        tick += 1;
      }
      expect(fanout).toHaveBeenCalledTimes(1);
      expect(abandonedEvents).toHaveLength(1);

      // Transport recovers and episode clears -> must NOT send an orphan green DM.
      abandonOpens = false;
      nowRef.now = kStartMs + tick * kMinMs;
      vi.setSystemTime(nowRef.now);
      harness.readMemorySample.mockReturnValue(workerSample({ rssMb: 60, nowMs: nowRef.now }));
      await harness.watchdog.checkMemoryTrend();
      await upgradeNotifier.flush();

      const greenClears = fanout.mock.calls.filter(([msg]) =>
        msg.includes("Gateway memory back to normal"),
      );
      expect(greenClears).toHaveLength(0);
    }

    // 2e: Episode clear retires a pending opening warning in backoff (no stale post-recovery DM)
    //     and NEVER blocks checkMemoryTrend() while an unrelated outbox send is stalled in flight.
    {
      delete process.env.WATCHDOG_NOTIFICATIONS_QUIET;
      const nowRef = { now: kStartMs };
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wd-quiet-nonblock-"));
      tempDirs.push(dir);
      let releaseSlowSend = null;
      const fanout = vi.fn(async (msg) => {
        if (msg.includes("unrelated slow notice")) {
          await new Promise((resolve) => { releaseSlowSend = () => resolve({ ok: true, sent: 1 }); });
          return { ok: true, sent: 1 };
        }
        if (msg.includes("rising steadily")) {
          return { ok: false, reason: "transient_503" };
        }
        return { ok: true, sent: 1 };
      });
      const outbox = createNotifyOutbox({ openclawDir: dir, nowFn: () => nowRef.now, logger: kSilentLogger });
      const upgradeNotifier = createUpgradeNotifier({
        notifier: { notify: fanout, sendToTarget: vi.fn() },
        outbox,
        operatorsStore: { read: () => ({ notifications: { preferredChannel: null, adminTargets: [] } }) },
        logger: kSilentLogger,
        nowFn: () => nowRef.now,
      });
      const harness = createMemoryReplayHarness({
        nowRef,
        notifier: upgradeNotifier,
        settings: { enabled: true, autoRestart: false, effectiveAutoRestart: false, budgetMb: null, maxRestartsPerDay: 2 },
        memoryNoticeHoldMs: 5 * kMinMs,
        memoryMonitorConfig: kFastMonitorConfig,
      });
      tempDirs.push(harness.dir);
      harness.watchdog.onGatewayLaunch({ pid: 4242, startedAt: kStartMs });

      let tick = 0;
      while (harness.watchdog.getMemoryTrend().state !== "leak_suspected") {
        if (tick > 40) throw new Error("never latched leak_suspected");
        nowRef.now = kStartMs + tick * kMinMs;
        vi.setSystemTime(nowRef.now);
        harness.readMemorySample.mockReturnValue(workerSample({ rssMb: 100 + 5 * tick, nowMs: nowRef.now }));
        await harness.watchdog.checkMemoryTrend();
        tick += 1;
      }
      for (let i = 0; i < 6; i += 1) {
        nowRef.now = kStartMs + tick * kMinMs;
        vi.setSystemTime(nowRef.now);
        harness.readMemorySample.mockReturnValue(workerSample({ rssMb: 100 + 5 * tick, nowMs: nowRef.now }));
        await harness.watchdog.checkMemoryTrend();
        tick += 1;
      }
      // First flush fails transiently -> opening warning sits in retry backoff.
      await upgradeNotifier.flush();
      // Start an unrelated stalled send in flight on the shared outbox.
      await upgradeNotifier.notify("unrelated slow notice", { eventType: "info", id: "slow-1" });
      const stalledFlush = upgradeNotifier.flush();
      await flushMicrotasks();

      // Clear episode while stalledFlush is still hanging -> checkMemoryTrend MUST NOT stall,
      // and subsequent ticks MUST continue sampling!
      const callsBeforeClear = harness.readMemorySample.mock.calls.length;
      nowRef.now = kStartMs + tick * kMinMs;
      vi.setSystemTime(nowRef.now);
      harness.readMemorySample.mockReturnValue(workerSample({ rssMb: 60, nowMs: nowRef.now }));
      await harness.watchdog.checkMemoryTrend();
      tick += 1;
      nowRef.now = kStartMs + tick * kMinMs;
      vi.setSystemTime(nowRef.now);
      harness.readMemorySample.mockReturnValue(workerSample({ rssMb: 60, nowMs: nowRef.now }));
      await harness.watchdog.checkMemoryTrend();
      expect(harness.readMemorySample.mock.calls.length).toBe(callsBeforeClear + 2);

      // Release slow send and advance past backoff -> retired opening warning must NOT deliver stale,
      // and zero orphan green clears are sent.
      releaseSlowSend?.();
      await stalledFlush;
      nowRef.now += 10 * kMinMs;
      await upgradeNotifier.flush();
      const warningAttemptsAfterClear = fanout.mock.calls.filter(([msg]) => msg.includes("rising steadily"));
      expect(warningAttemptsAfterClear).toHaveLength(1);
      expect(fanout.mock.calls.some(([msg]) => msg.includes("Gateway memory back to normal"))).toBe(false);
    }

    // 2f: Queued low-pressure verbose warning suppressed after switching to quiet mode (or still pending)
    //     does NOT block a later high-pressure (>=75% budget) escalation alert in the same episode.
    {
      delete process.env.WATCHDOG_NOTIFICATIONS_QUIET;
      const nowRef = { now: kStartMs };
      const pipeline = createRealNotificationPipeline({ nowRef });
      tempDirs.push(pipeline.dir);
      const harness = createMemoryReplayHarness({
        nowRef,
        notifier: pipeline.upgradeNotifier,
        settings: { enabled: true, autoRestart: false, effectiveAutoRestart: false, budgetMb: 1000, maxRestartsPerDay: 2 },
        memoryNoticeHoldMs: 0,
        memoryMonitorConfig: kFastMonitorConfig,
      });
      tempDirs.push(harness.dir);
      harness.watchdog.onGatewayLaunch({ pid: 4242, startedAt: kStartMs });

      let tick = 0;
      while (harness.watchdog.getMemoryTrend().state !== "leak_suspected") {
        if (tick > 40) throw new Error("never latched leak_suspected");
        nowRef.now = kStartMs + tick * kMinMs;
        vi.setSystemTime(nowRef.now);
        harness.readMemorySample.mockReturnValue(
          workerSample({ rssMb: 300 + 20 * tick, nowMs: nowRef.now }),
        );
        await harness.watchdog.checkMemoryTrend();
        tick += 1;
      }
      // Switch to quiet mode before the queued verbose low-pressure warning flushes -> outbox suppresses it.
      process.env.WATCHDOG_NOTIFICATIONS_QUIET = "true";
      await pipeline.upgradeNotifier.flush();
      expect(pipeline.fanout).toHaveBeenCalledTimes(0);

      // Same episode climbs to 82% of 1000 MB budget -> MUST escalate and deliver the high-pressure alert!
      nowRef.now = kStartMs + tick * kMinMs;
      vi.setSystemTime(nowRef.now);
      harness.readMemorySample.mockReturnValue(
        workerSample({ rssMb: 820, nowMs: nowRef.now }),
      );
      await harness.watchdog.checkMemoryTrend();
      await pipeline.upgradeNotifier.flush();
      expect(pipeline.fanout).toHaveBeenCalledTimes(1);
      expect(pipeline.fanout.mock.calls[0][0]).toContain("🟡 Gateway memory rising steadily");
    }

    // 2g: Escalating to high pressure while a low-pressure verbose warning is STILL pending
    //     in outbox backoff (before flush) retires the verbose warning and delivers only -latched-high.
    {
      delete process.env.WATCHDOG_NOTIFICATIONS_QUIET;
      const nowRef = { now: kStartMs };
      const pipeline = createRealNotificationPipeline({ nowRef });
      tempDirs.push(pipeline.dir);
      const harness = createMemoryReplayHarness({
        nowRef,
        notifier: pipeline.upgradeNotifier,
        settings: { enabled: true, autoRestart: false, effectiveAutoRestart: false, budgetMb: 1000, maxRestartsPerDay: 2 },
        memoryNoticeHoldMs: 0,
        memoryMonitorConfig: kFastMonitorConfig,
      });
      tempDirs.push(harness.dir);
      harness.watchdog.onGatewayLaunch({ pid: 4242, startedAt: kStartMs });

      let tick = 0;
      while (harness.watchdog.getMemoryTrend().state !== "leak_suspected") {
        if (tick > 40) throw new Error("never latched leak_suspected");
        nowRef.now = kStartMs + tick * kMinMs;
        vi.setSystemTime(nowRef.now);
        harness.readMemorySample.mockReturnValue(
          workerSample({ rssMb: 300 + 20 * tick, nowMs: nowRef.now }),
        );
        await harness.watchdog.checkMemoryTrend();
        tick += 1;
      }
      // Do NOT flush yet: verbose warning is still pending in the outbox.
      // Escalate to 82% of 1000 MB budget -> must retire pending verbose warning and queue -latched-high.
      nowRef.now = kStartMs + tick * kMinMs;
      vi.setSystemTime(nowRef.now);
      harness.readMemorySample.mockReturnValue(workerSample({ rssMb: 820, nowMs: nowRef.now }));
      await harness.watchdog.checkMemoryTrend();
      await pipeline.upgradeNotifier.flush();
      expect(pipeline.fanout).toHaveBeenCalledTimes(1);
      expect(pipeline.outbox.listEvents().some((e) => e.id.endsWith("-latched") && e.suppressedAt != null)).toBe(true);
      expect(pipeline.outbox.listEvents().some((e) => e.id.endsWith("-latched-high") && e.deliveredAt != null)).toBe(true);
    }

    // 2h: Dropping an episode without a cleared transition (rssBasis switch) retires its pending warning.
    {
      delete process.env.WATCHDOG_NOTIFICATIONS_QUIET;
      const nowRef = { now: kStartMs };
      const pipeline = createRealNotificationPipeline({ nowRef });
      tempDirs.push(pipeline.dir);
      const harness = createMemoryReplayHarness({
        nowRef,
        notifier: pipeline.upgradeNotifier,
        settings: { enabled: true, autoRestart: false, effectiveAutoRestart: false, budgetMb: null, maxRestartsPerDay: 2 },
        memoryNoticeHoldMs: 0,
        memoryMonitorConfig: kFastMonitorConfig,
      });
      tempDirs.push(harness.dir);
      harness.watchdog.onGatewayLaunch({ pid: 4242, startedAt: kStartMs });

      let tick = 0;
      while (harness.watchdog.getMemoryTrend().state !== "leak_suspected") {
        if (tick > 40) throw new Error("never latched leak_suspected");
        nowRef.now = kStartMs + tick * kMinMs;
        vi.setSystemTime(nowRef.now);
        harness.readMemorySample.mockReturnValue(workerSample({ rssMb: 100 + 5 * tick, nowMs: nowRef.now }));
        await harness.watchdog.checkMemoryTrend();
        tick += 1;
      }
      // Basis changes (container vs worker) -> episode drops without a cleared transition.
      nowRef.now = kStartMs + tick * kMinMs;
      vi.setSystemTime(nowRef.now);
      harness.readMemorySample.mockReturnValue({
        ...workerSample({ rssMb: 100 + 5 * tick, nowMs: nowRef.now }),
        rssBasis: "container",
        memoryMeasure: "container_cgroup",
        containerLimitBytes: 1000 * kMb,
        cgroupUsedBytes: 250 * kMb,
      });
      await harness.watchdog.checkMemoryTrend();
      await pipeline.upgradeNotifier.flush();
      expect(pipeline.fanout).toHaveBeenCalledTimes(0);
    }

    // 2i: Concurrent outbox retire() during an in-flight failed deliver() preserves suppressedAt
    //     and never resurrects the retired entry as abandoned on the next flush.
    {
      const nowRef = { now: kStartMs };
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wd-outbox-retire-race-"));
      tempDirs.push(dir);
      const abandonedEvents = [];
      const settled = [];
      const outbox = createNotifyOutbox({
        openclawDir: dir,
        nowFn: () => nowRef.now,
        logger: kSilentLogger,
        insertEvent: (ev) => {
          if (ev?.eventType === "notification_abandoned") abandonedEvents.push(ev);
        },
      });
      outbox.onSettled((id, outcome) => settled.push([id, outcome]));
      outbox.enqueue({ id: "memory-ep-race-latched", message: "rising steadily", eventType: "memory" });
      let resolveDeliver = null;
      const inFlightFlush = outbox.flush({
        deliver: () => new Promise((resolve) => { resolveDeliver = resolve; }),
      });
      await flushMicrotasks();
      expect(outbox.retire((id) => id === "memory-ep-race-latched")).toBe(1);
      resolveDeliver({ ok: false, reason: "transient_timeout" });
      await inFlightFlush;
      const stored = outbox.listEvents().find((e) => e.id === "memory-ep-race-latched");
      expect(stored.suppressedAt).toBeTruthy();
      expect(stored.abandonedAt).toBeNull();
      nowRef.now += 60 * kMinMs;
      await outbox.flush({ deliver: async () => ({ ok: true }) });
      expect(abandonedEvents).toHaveLength(0);
      expect(settled).toEqual([["memory-ep-race-latched", "suppressed"]]);
    }

    // 2j: createUpgradeNotifier handles an outbox omitting maxAttempts using kNotifyOutboxMaxAttempts.
    {
      const nowRef = { now: kStartMs };
      const stubOutbox = {
        enqueue: vi.fn((ev) => ({ ...ev, attempts: 0 })),
        flush: vi.fn(async () => ({ delivered: 0, pending: 0 })),
      };
      const notifier = createUpgradeNotifier({
        notifier: { notify: vi.fn(async () => ({ ok: true, sent: 1 })), sendToTarget: vi.fn() },
        outbox: stubOutbox,
        operatorsStore: { read: () => ({ notifications: { preferredChannel: null, adminTargets: [] } }) },
        logger: kSilentLogger,
        nowFn: () => nowRef.now,
      });
      const queued = await notifier.notify("hello", { eventType: "memory", id: "stub-1" });
      expect(queued).toEqual({ ok: true, queued: true, id: "stub-1" });
      stubOutbox.enqueue.mockReturnValueOnce({ id: "stub-2", message: "hello", attempts: 100 });
      const exhausted = await notifier.notify("hello", { eventType: "memory", id: "stub-2" });
      expect(exhausted).toEqual({ ok: false, skipped: true, reason: "abandoned", id: "stub-2" });
    }
  });

  it("3. verbose mode: delivered opening trend warning uses memory_growth_trend and clears cleanly once", async () => {
    process.env.WATCHDOG_NOTIFICATIONS_QUIET = "false";
    const nowRef = { now: kStartMs };
    const pipeline = createRealNotificationPipeline({ nowRef });
    tempDirs.push(pipeline.dir);
    const harness = createMemoryReplayHarness({
      nowRef,
      notifier: pipeline.upgradeNotifier,
      memoryNoticeHoldMs: 5 * kMinMs,
    });
    tempDirs.push(harness.dir);

    harness.watchdog.onGatewayLaunch({ pid: 4242, startedAt: kStartMs });
    for (let i = 0; i < 15; i += 1) {
      nowRef.now = kStartMs + i * kMinMs;
      vi.setSystemTime(nowRef.now);
      harness.readMemorySample.mockReturnValue(workerSample({ rssMb: 3400, nowMs: nowRef.now }));
      await harness.watchdog.checkMemoryTrend();
    }

    await driveLowPressureTrendEpisode({
      harness,
      nowRef,
      startOffsetMs: 2 * kHourMs,
      peakMb: 5553,
      clearAfter: true,
      onBeforeClear: () => pipeline.upgradeNotifier.flush(),
    });

    await pipeline.upgradeNotifier.flush();
    // Re-flushing must never send a second clear.
    await pipeline.upgradeNotifier.flush();

    const sent = pipeline.fanout.mock.calls.map(([msg]) => msg);
    expect(sent).toHaveLength(2);
    expect(sent[0]).toContain("🟡 Gateway memory rising steadily");
    expect(sent[0]).toContain("Trigger: `memory_growth_trend`");
    expect(sent[0]).not.toContain("Trigger: `memory_leak`");
    expect(sent[1]).toContain("✅ Gateway memory back to normal");
    expect(sent[1]).toContain("Trigger: `memory_growth_trend`");
    expect(sent[1]).not.toContain("Trigger: `memory_leak`");
    for (const msg of sent) {
      expect(renderTelegramHtml(msg).html).not.toBeNull();
    }
  });

  it("4. quiet mode preserves all genuine critical, near-exhaustion, restart, brake, outage/crash-loop, lost-work, and disk-full alerts", async () => {
    process.env.WATCHDOG_NOTIFICATIONS_QUIET = "true";
    const kFastMonitorConfig = {
      windowMs: 10 * kMinMs,
      bucketCount: 5,
      minSamples: 6,
      minCoverageFraction: 0.5,
      minGrowthMb: 10,
      startupGraceMs: 0,
      confirmEvals: 2,
      clearEvals: 3,
      caplessSlopeMbPerHour: 30,
      fastPathConfirmEvals: 2,
      floorSustainMs: 0,
    };

    // 4a. High-pressure near-exhaustion (>= 75% of budget) warning fires in quiet mode.
    {
      const nowRef = { now: kStartMs };
      const pipeline = createRealNotificationPipeline({ nowRef });
      tempDirs.push(pipeline.dir);
      const harness = createMemoryReplayHarness({
        nowRef,
        notifier: pipeline.upgradeNotifier,
        settings: { enabled: true, autoRestart: false, effectiveAutoRestart: false, budgetMb: 1000, maxRestartsPerDay: 2 },
        memoryNoticeHoldMs: 0,
        memoryMonitorConfig: kFastMonitorConfig,
      });
      tempDirs.push(harness.dir);
      harness.watchdog.onGatewayLaunch({ pid: 4242, startedAt: kStartMs });
      for (let i = 0; i < 15; i += 1) {
        nowRef.now = kStartMs + i * kMinMs;
        vi.setSystemTime(nowRef.now);
        // Climbs from 760 MB to 872 MB (76-87% of 1000 MB budget, <90% critical).
        harness.readMemorySample.mockReturnValue(
          workerSample({ rssMb: 760 + i * 8, nowMs: nowRef.now, heapUsedMb: 400, heapLimitMb: 4096 }),
        );
        await harness.watchdog.checkMemoryTrend();
      }
      await pipeline.upgradeNotifier.flush();
      const sent = pipeline.fanout.mock.calls.map(([msg]) => msg);
      expect(sent.some((m) => m.includes("🟡 Gateway memory rising steadily"))).toBe(true);
    }

    // 4a-ii. Stale high heap stays suppressed in quiet mode, while mid-episode escalation to fresh heap >=70% or high container pressure >=75% alerts once.
    {
      const nowRef = { now: kStartMs };
      const pipeline = createRealNotificationPipeline({ nowRef });
      tempDirs.push(pipeline.dir);
      const harness = createMemoryReplayHarness({
        nowRef,
        notifier: pipeline.upgradeNotifier,
        settings: { enabled: true, autoRestart: false, effectiveAutoRestart: false, budgetMb: null, maxRestartsPerDay: 2 },
        memoryNoticeHoldMs: 0,
        memoryMonitorConfig: kFastMonitorConfig,
      });
      tempDirs.push(harness.dir);
      harness.watchdog.onGatewayLaunch({ pid: 4242, startedAt: kStartMs });
      // Rising low-pressure RSS with STALE heap at 80% -> suppressed in quiet mode.
      for (let i = 0; i < 12; i += 1) {
        nowRef.now = kStartMs + i * kMinMs;
        vi.setSystemTime(nowRef.now);
        const sample = workerSample({ rssMb: 1000 + i * 25, nowMs: nowRef.now });
        sample.heap = { status: "stale", atMs: nowRef.now - 3600_000, usedBytes: 800 * kMb, limitBytes: 1000 * kMb };
        harness.readMemorySample.mockReturnValue(sample);
        await harness.watchdog.checkMemoryTrend();
      }
      await pipeline.upgradeNotifier.flush();
      expect(pipeline.fanout).toHaveBeenCalledTimes(0);

      // Same episode escalates to fresh V8 heap at 75% -> fires 1 warning DM in quiet mode.
      nowRef.now = kStartMs + 12 * kMinMs;
      vi.setSystemTime(nowRef.now);
      harness.readMemorySample.mockReturnValue(
        workerSample({ rssMb: 1320, nowMs: nowRef.now, heapUsedMb: 750, heapLimitMb: 1000 }),
      );
      await harness.watchdog.checkMemoryTrend();
      await pipeline.upgradeNotifier.flush();
      const sent = pipeline.fanout.mock.calls.map(([msg]) => msg);
      expect(sent).toHaveLength(1);
      expect(sent[0]).toContain("🟡 Gateway memory rising steadily");
    }

    // 4a-iii. High container pressure (>=75%) with low fresh heap and no budget alerts in quiet mode.
    {
      const nowRef = { now: kStartMs };
      const pipeline = createRealNotificationPipeline({ nowRef });
      tempDirs.push(pipeline.dir);
      const harness = createMemoryReplayHarness({
        nowRef,
        notifier: pipeline.upgradeNotifier,
        settings: { enabled: true, autoRestart: false, effectiveAutoRestart: false, budgetMb: null, maxRestartsPerDay: 2 },
        memoryNoticeHoldMs: 0,
        memoryMonitorConfig: kFastMonitorConfig,
      });
      tempDirs.push(harness.dir);
      harness.watchdog.onGatewayLaunch({ pid: 4242, startedAt: kStartMs });
      for (let i = 0; i < 12; i += 1) {
        nowRef.now = kStartMs + i * kMinMs;
        vi.setSystemTime(nowRef.now);
        harness.readMemorySample.mockReturnValue(
          workerSample({
            rssMb: 500 + i * 25,
            nowMs: nowRef.now,
            heapUsedMb: 200,
            heapLimitMb: 4096,
            cgroupUsedMb: 760 + i * 5,
            containerLimitMb: 1000,
          }),
        );
        await harness.watchdog.checkMemoryTrend();
      }
      await pipeline.upgradeNotifier.flush();
      const sent = pipeline.fanout.mock.calls.map(([msg]) => msg);
      expect(sent.some((m) => m.includes("🟡 Gateway memory rising steadily"))).toBe(true);
    }

    // 4a-iv. Brief critical episode clearing inside memoryNoticeHoldMs stays silent in quiet mode (spiked-and-recovered is verbose).
    {
      const nowRef = { now: kStartMs };
      const pipeline = createRealNotificationPipeline({ nowRef });
      tempDirs.push(pipeline.dir);
      const harness = createMemoryReplayHarness({
        nowRef,
        notifier: pipeline.upgradeNotifier,
        settings: { enabled: true, autoRestart: false, effectiveAutoRestart: false, budgetMb: 400, maxRestartsPerDay: 2 },
        memoryNoticeHoldMs: 10 * kMinMs,
        memoryMonitorConfig: kFastMonitorConfig,
      });
      tempDirs.push(harness.dir);
      harness.watchdog.onGatewayLaunch({ pid: 4242, startedAt: kStartMs });
      let tick = 0;
      while (harness.watchdog.getMemoryTrend().state !== "critical") {
        if (tick > 20) throw new Error("never reached critical");
        nowRef.now = kStartMs + tick * kMinMs;
        vi.setSystemTime(nowRef.now);
        harness.readMemorySample.mockReturnValue(
          workerSample({ rssMb: 370 + tick * 6, nowMs: nowRef.now, heapUsedMb: 900, heapLimitMb: 1000 }),
        );
        await harness.watchdog.checkMemoryTrend();
        tick += 1;
      }
      // Drop back to normal well before the 10-minute hold expires.
      nowRef.now = kStartMs + (tick + 1) * kMinMs;
      vi.setSystemTime(nowRef.now);
      harness.readMemorySample.mockReturnValue(
        workerSample({ rssMb: 80, nowMs: nowRef.now, heapUsedMb: 50, heapLimitMb: 1000 }),
      );
      await harness.watchdog.checkMemoryTrend();
      await pipeline.upgradeNotifier.flush();
      expect(pipeline.fanout).toHaveBeenCalledTimes(0);
    }

    // 4b. Critical memory, mitigation restart, and brake all fire in quiet mode (and green clear stays suppressed).
    {
      const nowRef = { now: kStartMs };
      const pipeline = createRealNotificationPipeline({ nowRef });
      tempDirs.push(pipeline.dir);
      const restart = vi.fn(async () => ({ ok: true }));
      const harness = createMemoryReplayHarness({
        nowRef,
        notifier: pipeline.upgradeNotifier,
        settings: { enabled: true, autoRestart: true, effectiveAutoRestart: true, budgetMb: 400, maxRestartsPerDay: 1 },
        memoryNoticeHoldMs: 0,
        memoryMonitorConfig: kFastMonitorConfig,
        restartGatewayForMitigation: restart,
      });
      tempDirs.push(harness.dir);
      harness.watchdog.onGatewayLaunch({ pid: 4242, startedAt: kStartMs });
      for (let i = 0; i < 8; i += 1) {
        nowRef.now = kStartMs + i * kMinMs;
        vi.setSystemTime(nowRef.now);
        harness.readMemorySample.mockReturnValue(
          workerSample({
            rssMb: 365 + i * 6,
            nowMs: nowRef.now,
            heapUsedMb: 900,
            heapLimitMb: 1000,
            cgroupUsedMb: 365 + i * 6,
            containerLimitMb: 420,
          }),
        );
        await harness.watchdog.checkMemoryTrend();
      }
      // Recover after critical/restart/brake — green clear must stay silent in quiet mode.
      nowRef.now = kStartMs + 9 * kMinMs;
      vi.setSystemTime(nowRef.now);
      harness.readMemorySample.mockReturnValue(
        workerSample({ rssMb: 80, nowMs: nowRef.now, heapUsedMb: 50, heapLimitMb: 1000, cgroupUsedMb: 80, containerLimitMb: 420 }),
      );
      await harness.watchdog.checkMemoryTrend();
      await pipeline.upgradeNotifier.flush();

      const sent = pipeline.fanout.mock.calls.map(([msg]) => msg);
      expect(sent.some((m) => m.includes("🔴 Gateway memory critical"))).toBe(true);
      expect(sent.some((m) => m.includes("🟡 Restarting gateway before it runs out of memory"))).toBe(true);
      expect(sent.some((m) => m.includes("🔴 Gateway memory critical — automatic restart is paused"))).toBe(true);
      expect(sent.some((m) => m.includes("🔴 Container memory critical"))).toBe(true);
      expect(sent.some((m) => m.includes("✅ Gateway memory back to normal"))).toBe(false);
    }

    // 4c. Outage, crash-loop, and disk-full (stalled writes) all fire in quiet mode.
    {
      const nowRef = { now: kStartMs };
      const pipeline = createRealNotificationPipeline({ nowRef });
      tempDirs.push(pipeline.dir);
      const harness = createMemoryReplayHarness({
        nowRef,
        notifier: pipeline.upgradeNotifier,
        diskFullMeasure: () => ({ dir: "/data", freeBytes: 5 * kMb }),
      });
      tempDirs.push(harness.dir);
      harness.watchdog.onGatewayExit({ code: 1, expectedExit: false });
      await flushMicrotasks();
      harness.watchdog.onGatewayExit({ code: 1, expectedExit: false });
      await flushMicrotasks();
      harness.watchdog.onGatewayExit({ code: 1, expectedExit: false });
      await flushMicrotasks();
      await pipeline.upgradeNotifier.flush();

      const sent = pipeline.fanout.mock.calls.map(([msg]) => msg);
      expect(sent.some((m) => m.includes("🔴 Gateway went down"))).toBe(true);
      expect(sent.some((m) => m.includes("🔴 Gateway unstable — crash loop detected"))).toBe(true);
      harness.watchdog.stop();
    }

    // 4d. Disk-full (ENOSPC / stalled state writes) fires in quiet mode.
    {
      const nowRef = { now: kStartMs };
      const pipeline = createRealNotificationPipeline({ nowRef });
      tempDirs.push(pipeline.dir);
      const harness = createMemoryReplayHarness({
        nowRef,
        notifier: pipeline.upgradeNotifier,
        diskFullMeasure: () => ({ dir: "/data", freeBytes: 2 * kMb }),
      });
      tempDirs.push(harness.dir);
      harness.watchdog.onGatewayExit({
        code: 1,
        expectedExit: false,
        stderrTail: ["Error: ENOSPC: no space left on device, write"],
      });
      await flushMicrotasks();
      await pipeline.upgradeNotifier.flush();

      const sent = pipeline.fanout.mock.calls.map(([msg]) => msg);
      expect(sent.some((m) => m.includes("🔴") && /disk|space|full/i.test(m))).toBe(true);
      harness.watchdog.stop();
    }

    // 4e. Lost-work alert (session-wedge-sweep) fires in quiet mode.
    {
      const nowRef = { now: kStartMs };
      const pipeline = createRealNotificationPipeline({ nowRef });
      tempDirs.push(pipeline.dir);
      const sweep = createSessionWedgeSweep({
        clawCmd: async (cmd) => {
          if (cmd.includes("sessions.list")) {
            return {
              ok: true,
              stdout: JSON.stringify({
                sessions: [
                  {
                    key: "lost-session-1",
                    agentId: "main",
                    sessionId: "sess-1",
                    displayName: "Synthetic Task",
                    hasActiveRun: false,
                    abortedLastRun: false,
                    startedAt: kStartMs - 120_000,
                    updatedAt: kStartMs - 119_000,
                  },
                ],
              }),
            };
          }
          return { ok: true, stdout: JSON.stringify({ messages: [] }) };
        },
        notify: (msg, opts) => pipeline.upgradeNotifier.notify(msg, opts),
        insertEvent: vi.fn(),
        resolveReadyzUrl: () => "http://example.invalid/readyz",
        probeReadiness: async () => ({ ok: true, kind: "ready" }),
        sleep: async () => {},
        now: () => nowRef.now,
      });
      await sweep.onGatewayLaunch({ generation: 1, startedAt: kStartMs, supervision: "managed" });
      await pipeline.upgradeNotifier.flush();

      const sent = pipeline.fanout.mock.calls.map(([msg]) => msg);
      expect(sent).toHaveLength(1);
      expect(sent[0]).toContain("The last restart cut off work in this conversation");
    }
  });

  it("5. MCP failed-start trace: 24 startup-window transients -> 0 DMs; persistent outage -> 1 deduped DM; 403 auth -> 1 immediate DM", async () => {
    process.env.WATCHDOG_NOTIFICATIONS_QUIET = "true";
    const nowRef = { now: kStartMs };
    const pipeline = createRealNotificationPipeline({ nowRef });
    tempDirs.push(pipeline.dir);
    const events = [];
    const watch = createMcpWatch({
      notify: (msg, opts) => pipeline.upgradeNotifier.notify(msg, opts),
      insertEvent: (event) => events.push(event),
      now: () => nowRef.now,
    });

    // 5a. 24 startup-window (±120s) transient failed-starts across 4 launches (pre-ready & post-ready) that recover.
    const transientServers = ["srv-alpha", "srv-beta", "srv-gamma", "srv-delta", "srv-epsilon", "srv-zeta"];
    for (let launch = 1; launch <= 4; launch += 1) {
      const base = kStartMs + (launch - 1) * 6 * kHourMs;
      // Pre-readiness failure (-20s before ready)
      nowRef.now = base - 20_000;
      watch.onRestartRequested?.();
      watch.observeGatewayOutput(
        `[bundle-mcp] failed to start server "${transientServers[0]}" (http https://mcp.example.invalid/a): fetch failed: connect ECONNREFUSED 127.0.0.1:4100\n`,
      );
      await flushMicrotasks();
      await pipeline.upgradeNotifier.flush();
      // Gateway listening + ready
      nowRef.now = base;
      watch.onGatewayLaunch({ generation: launch });
      nowRef.now = base + 5_000;
      watch.onGatewayReady?.({ readyAt: nowRef.now });
      // 5 more transient failures within +120s of readiness
      for (let j = 1; j < transientServers.length; j += 1) {
        nowRef.now = base + 10_000 + j * 15_000;
        watch.observeGatewayOutput(
          `[bundle-mcp] failed to start server "${transientServers[j]}" (http https://mcp.example.invalid/s${j}): HTTP 503 Service Unavailable; retry after 2026-11-01T00:05:00Z\n`,
        );
      }
      await flushMicrotasks();
      await pipeline.upgradeNotifier.flush();
    }
    expect(events.filter((e) => e.eventType === "mcp_server_failed")).toHaveLength(24);
    expect(pipeline.fanout).toHaveBeenCalledTimes(0);

    // 5b. Single transient blip outside grace that recovers -> 0 DMs (event logged).
    const launch5Base = kStartMs + 30 * kHourMs;
    nowRef.now = launch5Base;
    watch.onGatewayLaunch({ generation: 5 });
    watch.onGatewayReady?.({ readyAt: launch5Base });
    nowRef.now = launch5Base + 300_000; // +5 min (outside 120s grace)
    watch.observeGatewayOutput(
      '[bundle-mcp] failed to start server "srv-blip" (http https://mcp.example.invalid/blip): fetch failed: ECONNRESET\n',
    );
    await flushMicrotasks();
    await pipeline.upgradeNotifier.flush();
    expect(events.filter((e) => e.details?.server === "srv-blip")).toHaveLength(1);
    expect(pipeline.fanout).toHaveBeenCalledTimes(0);

    // 5c. Persistent connector outage past grace -> 1 deduped DM (even across repeats).
    nowRef.now = launch5Base + 25_000; // inside grace
    watch.observeGatewayOutput(
      '[bundle-mcp] failed to start server "srv-down" (http https://mcp.example.invalid/down): connect ECONNREFUSED 127.0.0.1:4200\n',
    );
    nowRef.now = launch5Base + 135_000; // past 120s grace -> still failing!
    watch.observeGatewayOutput(
      '[bundle-mcp] failed to start server "srv-down" (http https://mcp.example.invalid/down): connect ECONNREFUSED 127.0.0.1:4200\n',
    );
    nowRef.now = launch5Base + 165_000; // repeat -> must dedupe
    watch.observeGatewayOutput(
      '[bundle-mcp] failed to start server "srv-down" (http https://mcp.example.invalid/down): connect ECONNREFUSED 127.0.0.1:4200\n',
    );
    await flushMicrotasks();
    await pipeline.upgradeNotifier.flush();
    const downDms = pipeline.fanout.mock.calls.filter(([msg]) => msg.includes('"srv-down"'));
    expect(downDms).toHaveLength(1);
    expect(renderTelegramHtml(downDms[0][0]).html).not.toBeNull();

    // Steady-state persistent outage (two consecutive post-grace failures) -> 1 deduped DM.
    nowRef.now = launch5Base + 600_000;
    watch.observeGatewayOutput(
      '[bundle-mcp] failed to start server "srv-steady-down" (http https://mcp.example.invalid/steady): HTTP 502 Bad Gateway\n',
    );
    nowRef.now = launch5Base + 615_000;
    watch.observeGatewayOutput(
      '[bundle-mcp] failed to start server "srv-steady-down" (http https://mcp.example.invalid/steady): HTTP 502 Bad Gateway\n',
    );
    nowRef.now = launch5Base + 630_000;
    watch.observeGatewayOutput(
      '[bundle-mcp] failed to start server "srv-steady-down" (http https://mcp.example.invalid/steady): HTTP 502 Bad Gateway\n',
    );
    await flushMicrotasks();
    await pipeline.upgradeNotifier.flush();
    const steadyDownDms = pipeline.fanout.mock.calls.filter(([msg]) => msg.includes('"srv-steady-down"'));
    expect(steadyDownDms).toHaveLength(1);

    // 5d. Immediate actionable 403 permission error INSIDE startup window -> 1 immediate actionable DM (deduped across repeats).
    const launch6Base = kStartMs + 40 * kHourMs;
    nowRef.now = launch6Base;
    watch.onGatewayLaunch({ generation: 6 });
    watch.onGatewayReady?.({ readyAt: launch6Base });
    nowRef.now = launch6Base + 3_000; // 3s after ready (well inside 120s grace!)
    for (let r = 0; r < 5; r += 1) {
      nowRef.now = launch6Base + 3_000 + r * 2_000;
      watch.observeGatewayOutput(
        '[bundle-mcp] failed to start server "srv-auth" (http https://mcp.example.invalid/auth): Streamable HTTP error: Error POSTing to endpoint (HTTP 403): Forbidden\n',
      );
    }
    await flushMicrotasks();
    await pipeline.upgradeNotifier.flush();
    const authDms = pipeline.fanout.mock.calls.filter(([msg]) => msg.includes('"srv-auth"'));
    expect(authDms).toHaveLength(1);
    expect(authDms[0][0]).toContain("403");
    expect(authDms[0][0]).toMatch(/credentials|permissions/i);
    expect(renderTelegramHtml(authDms[0][0]).html).not.toBeNull();
  });
});
