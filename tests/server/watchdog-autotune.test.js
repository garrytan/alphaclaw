const fs = require("fs");
const os = require("os");
const path = require("path");

// OOM classification glue in the watchdog exit handler: a V8 heap abort and a
// kernel/container OOM kill (exit 137/SIGKILL) are DIFFERENT failures with
// opposite remediations. The resize-tick glue's pieces (hasCapacityChanged,
// applyResourceAutotune) have their own suites; the live tier covers the
// end-to-end tick.
const kTempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "watchdog-autotune-"));
process.env.ALPHACLAW_ROOT_DIR = kTempRoot;

const { createWatchdog } = require("../../lib/server/watchdog");
const {
  resetAutotuneForTests,
  stampGatewayEnvApplied,
} = require("../../lib/server/autotune");
const {
  resetMachineProfileForTests,
} = require("../../lib/server/machine-profile");

const kMb = 1024 * 1024;

const createHarness = ({
  gatewayLifecycleLock = null,
  readOomKillCount = null,
  classifyGatewayCrash = null,
  discoverServingIdentity = null,
  readLaunchGeneration = null,
  resolveGatewayHealthUrl = null,
  readMemorySample = null,
} = {}) => {
  process.env.WATCHDOG_AUTO_REPAIR = "false";
  process.env.WATCHDOG_NOTIFICATIONS_DISABLED = "false";
  const insertWatchdogEvent = vi.fn();
  const notifier = { notify: vi.fn(async () => ({ ok: true })) };
  const watchdog = createWatchdog({
    clawCmd: vi.fn(async () => ({ ok: true, stdout: "{}" })),
    launchGatewayProcess: vi.fn(() => ({ pid: 4242 })),
    probeGatewayTcp: async () => ({ running: true }),
    gatewayLifecycleLock,
    insertWatchdogEvent,
    notifier,
    readEnvFile: vi.fn(() => []),
    writeEnvFile: vi.fn(),
    reloadEnv: vi.fn(),
    resolveSetupUrl: () => "http://localhost:3000",
    sleepImpl: () => Promise.resolve(),
    readOomKillCount,
    classifyGatewayCrash,
    ...(discoverServingIdentity ? { discoverServingIdentity } : {}),
    ...(readLaunchGeneration ? { readLaunchGeneration } : {}),
    ...(resolveGatewayHealthUrl ? { resolveGatewayHealthUrl } : {}),
    ...(readMemorySample ? { readMemorySample } : {}),
  });
  return { watchdog, insertWatchdogEvent, notifier };
};

const kMbLocal = 1024 * 1024;

const spyCgroupFiles = (files) => {
  const realReadFileSync = fs.readFileSync;
  vi.spyOn(fs, "readFileSync").mockImplementation((filePath, ...args) => {
    const key = String(filePath);
    if (key.startsWith("/sys/fs/cgroup")) {
      if (Object.prototype.hasOwnProperty.call(files, key)) return files[key];
      throw Object.assign(new Error(`ENOENT: ${key}`), { code: "ENOENT" });
    }
    return realReadFileSync(filePath, ...args);
  });
  return files;
};

// classifyOomExit is setImmediate-scheduled (so its event lands inside the
// incident the exit handler opens) and awaits notify internally — two rounds
// drain both.
const flushOnce = () => new Promise((resolve) => setImmediate(resolve));
const flush = async () => {
  await flushOnce();
  await flushOnce();
  await flushOnce();
};

const autotuneEvents = (insertWatchdogEvent) =>
  insertWatchdogEvent.mock.calls
    .map(([event]) => event)
    .filter((event) => event.eventType === "autotune");

describe("server/watchdog autotune OOM classification", () => {
  afterEach(() => {
    delete process.env.WATCHDOG_AUTO_REPAIR;
    delete process.env.WATCHDOG_NOTIFICATIONS_DISABLED;
    vi.restoreAllMocks();
    resetAutotuneForTests();
    resetMachineProfileForTests();
  });

  it("classifies a V8 heap abort and names the autotune escape hatch", async () => {
    const { watchdog, insertWatchdogEvent, notifier } = createHarness();
    watchdog.onGatewayExit({
      code: 134,
      expectedExit: false,
      stderrTail: [
        "FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory",
      ],
    });
    await flush();

    const events = autotuneEvents(insertWatchdogEvent);
    expect(events).toHaveLength(1);
    expect(events[0].details).toMatchObject({ kind: "heap_oom" });
    const oomNotification = notifier.notify.mock.calls
      .map(([message]) => message)
      .find((message) => message.includes("JavaScript heap"));
    expect(oomNotification).toBeTruthy();
    // Autotune is off in tests (kill-switch): the remedy points at enabling it.
    expect(oomNotification).toContain("resource autotune");
  });

  it("derives a machine-specific override command when headroom exists", async () => {
    // Active heap 1024MB on an 8GB box → suggested min(1280, 6963) = 1280.
    const realReadFileSync = fs.readFileSync;
    vi.spyOn(fs, "readFileSync").mockImplementation((filePath, ...args) => {
      const key = String(filePath);
      if (key === "/sys/fs/cgroup/memory.max") return `${8192 * kMb}\n`;
      if (key === "/sys/fs/cgroup/cpu.max") return "400000 100000";
      if (key.startsWith("/sys/fs/cgroup")) {
        throw Object.assign(new Error(`ENOENT: ${key}`), { code: "ENOENT" });
      }
      return realReadFileSync(filePath, ...args);
    });
    resetMachineProfileForTests({
      fsModule: {
        existsSync: (p) => String(p) === "/.dockerenv",
        readFileSync: () => {
          throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        },
      },
    });
    stampGatewayEnvApplied({ gatewayHeapMb: 1024, uvThreadpoolSize: 8 });

    const { watchdog, notifier } = createHarness();
    watchdog.onGatewayExit({
      code: 134,
      expectedExit: false,
      stderrTail: ["JavaScript heap out of memory"],
    });
    await flush();

    const message = notifier.notify.mock.calls
      .map(([m]) => m)
      .find((m) => m.includes("JavaScript heap"));
    expect(message).toContain('"gatewayHeapMb":1280');
    expect(message).toContain("alphaclaw admin PUT /api/autotune/settings");
  });

  it("classifies exit 137 as a container OOM and never suggests raising the heap", async () => {
    const { watchdog, insertWatchdogEvent, notifier } = createHarness();
    watchdog.onGatewayExit({ code: 137, expectedExit: false, stderrTail: [] });
    await flush();

    const events = autotuneEvents(insertWatchdogEvent);
    expect(events).toHaveLength(1);
    expect(events[0].details).toMatchObject({ kind: "container_oom" });
    const message = notifier.notify.mock.calls
      .map(([m]) => m)
      .find((m) => m.includes("force-killed"));
    // Honest evidence: 137/SIGKILL is commonly-but-not-conclusively OOM.
    expect(message).toContain("commonly the kernel OOM killer");
    expect(message).toContain("raising the gateway heap will not help");
  });

  it.each([
    ["a heap abort", { code: 134, stderrTail: ["JavaScript heap out of memory"] }, "JavaScript heap"],
    ["a container kill", { code: 137, stderrTail: [] }, "raising the gateway heap will not help"],
  ])("one memory crash sends one message: %s's advice is in the went-down notice", async (_label, exit, advice) => {
    const { watchdog, notifier } = createHarness();
    watchdog.onGatewayExit({ expectedExit: false, ...exit });
    await flush();
    watchdog.onGatewayExit({ expectedExit: false, ...exit });
    await flush();
    const messages = notifier.notify.mock.calls.map(([message]) => message);
    expect(messages.filter((message) => message.includes("Gateway went down"))).toHaveLength(1);
    expect(messages.filter((message) => message.includes(advice))).toEqual([expect.stringContaining("🔴 Gateway went down")]);
  });

  it("a memory crash after another crash in the same incident still sends its advice once", async () => {
    const { watchdog, notifier } = createHarness();
    watchdog.onGatewayExit({ code: 1, expectedExit: false, stderrTail: ["some ordinary crash"] });
    await flush();
    watchdog.onGatewayExit({ code: 137, expectedExit: false, stderrTail: [] });
    await flush();
    const messages = notifier.notify.mock.calls.map(([message]) => message);
    expect(messages.filter((message) => message.includes("raising the gateway heap will not help"))).toEqual([
      expect.not.stringContaining("Gateway went down"),
    ]);
  });

  it("memory advice whose down notice could not be delivered is sent again with the next one", async () => {
    const { watchdog, notifier } = createHarness();
    notifier.notify.mockResolvedValueOnce({ ok: false, error: "offline" });
    watchdog.onGatewayExit({ code: 137, expectedExit: false, stderrTail: [] });
    await flush();
    watchdog.onGatewayExit({ code: 137, expectedExit: false, stderrTail: [] });
    await flush();
    expect(notifier.notify.mock.calls.map(([message]) => message).filter((message) => message.includes("raising the gateway heap will not help"))).toHaveLength(2);
  });

  it("a SIGKILL with the cgroup oom_kill counter unchanged is an outside kill: no OOM notice, no heap advice", async () => {
    const { classifyGatewayCrash } = require("../../lib/server/gateway-crash-cause");
    const { watchdog, insertWatchdogEvent, notifier } = createHarness({
      readOomKillCount: () => 3,
      classifyGatewayCrash,
    });
    watchdog.onGatewayLaunch({ pid: 4242, generation: 1 });
    watchdog.onGatewayExit({ code: null, signal: "SIGKILL", expectedExit: false, stderrTail: [], pid: 4242, generation: 1 });
    await flush();

    const events = autotuneEvents(insertWatchdogEvent);
    expect(events).toHaveLength(1);
    expect(events[0].details).toMatchObject({ kind: "outside_signal" });
    const messages = notifier.notify.mock.calls.map(([m]) => m).join("\n");
    expect(messages).not.toMatch(/OOM killer|raising the gateway heap/);
    const causes = insertWatchdogEvent.mock.calls.map(([event]) => event.details?.cause).filter(Boolean);
    expect(causes).toContain("killed_by_signal");
    expect(causes).not.toContain("oom");
  });

  it("a relaunch SIGKILLed while booting is compared with the counter at its predecessor's exit, not the predecessor's launch", async () => {
    const { classifyGatewayCrash } = require("../../lib/server/gateway-crash-cause");
    let oomKills = 3;
    const { watchdog, insertWatchdogEvent } = createHarness({ readOomKillCount: () => oomKills, classifyGatewayCrash });
    watchdog.onGatewayLaunch({ pid: 4242, generation: 1 });
    oomKills = 4;
    watchdog.onGatewayExit({ code: 137, expectedExit: false, stderrTail: [], pid: 4242, generation: 1 });
    await flush();
    insertWatchdogEvent.mockClear();

    watchdog.onGatewayExit({ code: null, signal: "SIGKILL", expectedExit: false, stderrTail: [], pid: 4343, generation: 2 });
    await flush();

    const causes = insertWatchdogEvent.mock.calls.map(([event]) => event.details?.cause).filter(Boolean);
    expect(causes).toContain("killed_by_signal");
    expect(causes).not.toContain("oom");
    expect(autotuneEvents(insertWatchdogEvent).map((event) => event.details.kind)).toEqual(["outside_signal"]);
  });

  it("a relaunch that reached its launch notice is judged from that notice, not from its predecessor's exit", async () => {
    const { classifyGatewayCrash } = require("../../lib/server/gateway-crash-cause");
    let oomKills = 3;
    const { watchdog, insertWatchdogEvent } = createHarness({ readOomKillCount: () => oomKills, classifyGatewayCrash });
    watchdog.onGatewayLaunch({ pid: 4242, generation: 1 });
    watchdog.onGatewayExit({ code: 0, expectedExit: true, stderrTail: [], pid: 4242, generation: 1 });
    await flush();
    oomKills = 4;
    watchdog.onGatewayLaunch({ pid: 4343, generation: 2 });
    insertWatchdogEvent.mockClear();

    watchdog.onGatewayExit({ code: null, signal: "SIGKILL", expectedExit: false, stderrTail: [], pid: 4343, generation: 2 });
    await flush();

    const causes = insertWatchdogEvent.mock.calls.map(([event]) => event.details?.cause).filter(Boolean);
    expect(causes).toContain("killed_by_signal");
    expect(causes).not.toContain("oom");
  });

  it("a SIGKILL with the cgroup oom_kill counter risen is most likely a kernel OOM kill, without the inconclusive hedge", async () => {
    let oomKills = 3;
    const { watchdog, insertWatchdogEvent, notifier } = createHarness({ readOomKillCount: () => oomKills });
    watchdog.onGatewayLaunch({ pid: 4242, generation: 1 });
    oomKills = 4;
    watchdog.onGatewayExit({ code: 137, expectedExit: false, stderrTail: [], pid: 4242, generation: 1 });
    await flush();

    const events = autotuneEvents(insertWatchdogEvent);
    expect(events).toHaveLength(1);
    expect(events[0].details).toMatchObject({ kind: "container_oom", kernelOomKill: true });
    const message = notifier.notify.mock.calls.map(([m]) => m).find((m) => m.includes("OOM killer"));
    expect(message).toContain("oom_kill counter rose while it ran");
    expect(message).toContain("most likely");
    expect(message).not.toContain("commonly");
    expect(message).toContain("raising the gateway heap will not help");
  });

  it("live-resize tick: skips when the lifecycle lock is busy, retunes when it acquires", async () => {
    // REGRESSION RULE: the health tick (existing behavior) now runs this
    // check — the tryAcquire skip must never queue behind or deadlock a
    // running lifecycle operation.
    delete process.env.ALPHACLAW_AUTOTUNE_DISABLED;
    try {
      const files = spyCgroupFiles({
        "/sys/fs/cgroup/memory.max": `${2048 * kMbLocal}\n`,
        "/sys/fs/cgroup/cpu.max": "100000 100000",
      });
      resetMachineProfileForTests({
        fsModule: {
          existsSync: (p) => String(p) === "/.dockerenv",
          readFileSync: () => {
            throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
          },
        },
      });
      const { getMachineProfile } = require("../../lib/server/machine-profile");
      expect(getMachineProfile().memory.limitBytes).toBe(2048 * kMbLocal);

      // Seed the observed capacity at 2GB (resize detection compares against
      // the last apply's observation — a first observation is not a resize).
      const { applyResourceAutotune } = require("../../lib/server/autotune");
      await applyResourceAutotune({
        trigger: "boot",
        deps: {
          env: {},
          updateOpenclawConfigFn: ({ mutate }) => ({ ...(mutate({}) || {}) }),
        },
      });

      // Capacity change: tick #1 only ARMS the two-tick debounce (a transient
      // read failure must not trigger a retune) — no lock attempt yet.
      files["/sys/fs/cgroup/memory.max"] = `${8192 * kMbLocal}\n`;
      const busyLock = { tryAcquire: vi.fn(() => null) };
      const busy = createHarness({ gatewayLifecycleLock: busyLock });
      await busy.watchdog.checkContainerResize(); // arms
      expect(busyLock.tryAcquire).not.toHaveBeenCalled();
      // Tick #2 confirms the change but the lock is BUSY: skip silently.
      await busy.watchdog.checkContainerResize();
      expect(busyLock.tryAcquire).toHaveBeenCalledWith("autotune_resize");
      expect(getMachineProfile().memory.limitBytes).toBe(2048 * kMbLocal); // no refresh

      // Lock free: arm + confirm → the tick refreshes and emits the event.
      const release = vi.fn();
      const freeLock = { tryAcquire: vi.fn(() => release) };
      const free = createHarness({ gatewayLifecycleLock: freeLock });
      await free.watchdog.checkContainerResize(); // arms (fresh watchdog)
      await free.watchdog.checkContainerResize(); // confirms + retunes
      expect(freeLock.tryAcquire).toHaveBeenCalledWith("autotune_resize");
      expect(release).toHaveBeenCalled();
      expect(getMachineProfile().memory.limitBytes).toBe(8192 * kMbLocal);
      // The resize retune's outbox dedupe id must survive the watchdog's
      // notify seam end-to-end (pre-landing review: the seam used to drop
      // every opts field except the verbose flag, so capacity flapping
      // delivered duplicates instead of deduping).
      const retuneCall = free.notifier.notify.mock.calls.find(([message]) =>
        String(message).includes("Container resized"),
      );
      expect(retuneCall).toBeTruthy();
      expect(retuneCall[1].eventType).toBe("autotune");
      expect(retuneCall[1].id).toMatch(/^autotune-retune-.+-\d{8}$/);
      const resizeEvents = free.insertWatchdogEvent.mock.calls
        .map(([event]) => event)
        .filter(
          (event) =>
            event.eventType === "autotune" &&
            String(event.details?.message || "").includes("resized"),
        );
      expect(resizeEvents.length).toBeGreaterThan(0);

      // Unchanged capacity: the tick is a no-op (no lock acquisition).
      freeLock.tryAcquire.mockClear();
      await free.watchdog.checkContainerResize();
      expect(freeLock.tryAcquire).not.toHaveBeenCalled();
    } finally {
      process.env.ALPHACLAW_AUTOTUNE_DISABLED = "1";
    }
  });

  it("live-resize tick: two DIFFERENT transient readings never confirm a resize", async () => {
    delete process.env.ALPHACLAW_AUTOTUNE_DISABLED;
    try {
      const files = spyCgroupFiles({
        "/sys/fs/cgroup/memory.max": `${2048 * kMbLocal}\n`,
        "/sys/fs/cgroup/cpu.max": "100000 100000",
      });
      resetMachineProfileForTests({
        fsModule: {
          existsSync: (p) => String(p) === "/.dockerenv",
          readFileSync: () => {
            throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
          },
        },
      });
      const { getMachineProfile } = require("../../lib/server/machine-profile");
      const { applyResourceAutotune } = require("../../lib/server/autotune");
      await applyResourceAutotune({
        trigger: "boot",
        deps: {
          env: {},
          updateOpenclawConfigFn: ({ mutate }) => ({ ...(mutate({}) || {}) }),
        },
      });

      const lock = { tryAcquire: vi.fn(() => () => {}) };
      const { watchdog } = createHarness({ gatewayLifecycleLock: lock });
      // Tick 1 observes 8GB (arms on that VALUE); tick 2 observes 4GB — a
      // DIFFERENT reading. The debounce must re-arm, never confirm.
      files["/sys/fs/cgroup/memory.max"] = `${8192 * kMbLocal}\n`;
      await watchdog.checkContainerResize();
      files["/sys/fs/cgroup/memory.max"] = `${4096 * kMbLocal}\n`;
      await watchdog.checkContainerResize();
      expect(lock.tryAcquire).not.toHaveBeenCalled();
      expect(getMachineProfile().memory.limitBytes).toBe(2048 * kMbLocal);

      // The 4GB reading repeats: NOW it confirms.
      await watchdog.checkContainerResize();
      expect(lock.tryAcquire).toHaveBeenCalledWith("autotune_resize");
      expect(getMachineProfile().memory.limitBytes).toBe(4096 * kMbLocal);
    } finally {
      process.env.ALPHACLAW_AUTOTUNE_DISABLED = "1";
    }
  });

  it("live-resize tick: a degraded read (cgroup limit vanished) never arms", async () => {
    delete process.env.ALPHACLAW_AUTOTUNE_DISABLED;
    try {
      const files = spyCgroupFiles({
        "/sys/fs/cgroup/memory.max": `${2048 * kMbLocal}\n`,
        "/sys/fs/cgroup/cpu.max": "100000 100000",
      });
      resetMachineProfileForTests({
        fsModule: {
          existsSync: (p) => String(p) === "/.dockerenv",
          readFileSync: () => {
            throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
          },
        },
      });
      const { getMachineProfile } = require("../../lib/server/machine-profile");
      const { applyResourceAutotune } = require("../../lib/server/autotune");
      await applyResourceAutotune({
        trigger: "boot",
        deps: {
          env: {},
          updateOpenclawConfigFn: ({ mutate }) => ({ ...(mutate({}) || {}) }),
        },
      });

      // The cgroup limit becomes unreadable (EMFILE-class failure): the read
      // substitutes host totals — a phantom "resize" that must never arm,
      // no matter how many ticks it persists across.
      delete files["/sys/fs/cgroup/memory.max"];
      const lock = { tryAcquire: vi.fn(() => () => {}) };
      const { watchdog } = createHarness({ gatewayLifecycleLock: lock });
      await watchdog.checkContainerResize();
      await watchdog.checkContainerResize();
      await watchdog.checkContainerResize();
      expect(lock.tryAcquire).not.toHaveBeenCalled();
      expect(getMachineProfile().memory.limitBytes).toBe(2048 * kMbLocal);
      expect(getMachineProfile().memory.source).toBe("cgroup-v2");
    } finally {
      process.env.ALPHACLAW_AUTOTUNE_DISABLED = "1";
    }
  });

  it("notifies once per incident across a crash loop, and stays silent on plain crashes", async () => {
    const { watchdog, insertWatchdogEvent, notifier } = createHarness();
    watchdog.onGatewayExit({ code: 137, expectedExit: false });
    await flush();
    watchdog.onGatewayExit({ code: 137, expectedExit: false });
    await flush();
    const containerOomNotifications = notifier.notify.mock.calls
      .map(([m]) => m)
      .filter((m) => m.includes("force-killed"));
    expect(containerOomNotifications).toHaveLength(1);

    insertWatchdogEvent.mockClear();
    watchdog.onGatewayExit({
      code: 1,
      expectedExit: false,
      stderrTail: ["some ordinary crash"],
    });
    await flush();
    expect(autotuneEvents(insertWatchdogEvent)).toHaveLength(0);
  });

  it("treats cgroup oom_kill=0 at exit as outside_signal even when no prior onGatewayLaunch recorded a baseline", async () => {
    const { classifyGatewayCrash } = require("../../lib/server/gateway-crash-cause");
    const { watchdog, insertWatchdogEvent, notifier } = createHarness({
      readOomKillCount: () => 0,
      classifyGatewayCrash,
    });
    watchdog.onGatewayExit({
      code: null,
      signal: "SIGKILL",
      expectedExit: false,
      stderrTail: [],
      pid: 4242,
      generation: 1,
    });
    await flush();

    expect(autotuneEvents(insertWatchdogEvent).map((event) => event.details.kind)).toEqual(["outside_signal"]);
    const messages = notifier.notify.mock.calls.map(([m]) => m).join("\n");
    expect(messages).not.toMatch(/OOM killer|raising the gateway heap/);
    const causes = insertWatchdogEvent.mock.calls.map(([event]) => event.details?.cause).filter(Boolean);
    expect(causes).toContain("killed_by_signal");
    expect(causes).not.toContain("oom");
  });

  it("seeds the cgroup oom_kill baseline on watchdog.start() so a SIGKILL before onGatewayLaunch with unchanged non-zero oom_kill stays outside_signal", async () => {
    const { classifyGatewayCrash } = require("../../lib/server/gateway-crash-cause");
    const { watchdog, insertWatchdogEvent, notifier } = createHarness({
      readOomKillCount: () => 7,
      classifyGatewayCrash,
    });
    watchdog.start();
    try {
      watchdog.onGatewayExit({
        code: null,
        signal: "SIGKILL",
        expectedExit: false,
        stderrTail: [],
        pid: 4242,
        generation: 1,
      });
      await flush();

      expect(autotuneEvents(insertWatchdogEvent).map((event) => event.details.kind)).toEqual(["outside_signal"]);
      const messages = notifier.notify.mock.calls.map(([m]) => m).join("\n");
      expect(messages).not.toMatch(/OOM killer|raising the gateway heap/);
      const causes = insertWatchdogEvent.mock.calls.map(([event]) => event.details?.cause).filter(Boolean);
      expect(causes).toContain("killed_by_signal");
      expect(causes).not.toContain("oom");
    } finally {
      watchdog.stop();
    }
  });

  it("clears oomKillAtLaunch on an unreadable exit so a pre-launch OOM rise is never attributed to the next generation", async () => {
    const { classifyGatewayCrash } = require("../../lib/server/gateway-crash-cause");
    let reading = 3;
    const { watchdog, insertWatchdogEvent } = createHarness({
      readOomKillCount: () => reading,
      classifyGatewayCrash,
    });
    watchdog.onGatewayLaunch({ pid: 4242, generation: 1 });
    reading = null;
    watchdog.onGatewayExit({ code: 0, expectedExit: true, stderrTail: [], pid: 4242, generation: 1 });
    await flush();
    insertWatchdogEvent.mockClear();

    // Counter rose before gen 2 served, then gen 2 was externally killed before onGatewayLaunch:
    // must NOT falsely assert kernelOomKill === true by comparing against gen 1's stale baseline.
    reading = 4;
    watchdog.onGatewayExit({ code: null, signal: "SIGKILL", expectedExit: false, stderrTail: [], pid: 4343, generation: 2 });
    await flush();

    expect(autotuneEvents(insertWatchdogEvent)).toEqual([
      expect.objectContaining({
        details: expect.objectContaining({ kind: "container_oom", kernelOomKill: null }),
      }),
    ]);
  });

  it("captures oomKillAtLaunch when /health observes serving identity before onGatewayLaunch (boot race)", async () => {
    const { classifyGatewayCrash } = require("../../lib/server/gateway-crash-cause");
    // Simulate startup where the cgroup counter is temporarily null during start()
    // and readable (5) when the first /health probe observes the pending launcher
    // BEFORE stdout logs "http server listening" (onGatewayLaunch).
    let oomCount = null;
    const discoverServingIdentity = vi.fn(() => ({
      rootPid: 4242,
      workerPid: 4243,
      workerVerified: true,
      startTicks: 100,
    }));
    vi.spyOn(globalThis, "fetch").mockResolvedValue({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ ok: true, status: "live", readinessStatus: "starting" }),
    });
    const { watchdog, insertWatchdogEvent, notifier } = createHarness({
      readOomKillCount: () => oomCount,
      classifyGatewayCrash,
      readLaunchGeneration: () => 1,
      resolveGatewayHealthUrl: () => "http://127.0.0.1:18789/health",
      discoverServingIdentity,
    });
    watchdog.start({ child: { pid: 4242 } });
    try {
      oomCount = 5;
      await watchdog.runHealthCheck({ source: "health_poll" });
      expect(discoverServingIdentity).toHaveBeenCalled();
      // Later stdout "listening on" hits onGatewayLaunch's idempotent branch:
      watchdog.onGatewayLaunch({ pid: 4242, workerPid: 4243, workerVerified: true, generation: 1 });

      // External SIGKILL with oom_kill unchanged at 5 -> must classify as outside_signal, NOT container_oom.
      watchdog.onGatewayExit({
        code: null,
        signal: "SIGKILL",
        expectedExit: false,
        stderrTail: [],
        pid: 4242,
        generation: 1,
      });
      await flush();

      expect(autotuneEvents(insertWatchdogEvent).map((event) => event.details.kind)).toEqual(["outside_signal"]);
      const messages = notifier.notify.mock.calls.map(([m]) => m).join("\n");
      expect(messages).not.toMatch(/OOM killer|raising the gateway heap/);
      const causes = insertWatchdogEvent.mock.calls.map(([event]) => event.details?.cause).filter(Boolean);
      expect(causes).toContain("killed_by_signal");
      expect(causes).not.toContain("oom");
    } finally {
      watchdog.stop();
    }
  });

  it("when oom_kill is unreadable on SIGKILL but fresh non-reclaimable container RAM is low, points to external SIGKILL instead of blaming OOM", async () => {
    const kGiB = 1024 * 1024 * 1024;
    const { watchdog, insertWatchdogEvent, notifier } = createHarness({
      readOomKillCount: () => null,
      readMemorySample: () => ({
        atMs: Date.now(),
        cgroupAtMs: Date.now(),
        cgroupUsedBytes: Math.round(2.5 * kGiB),
        containerLimitBytes: 32 * kGiB,
        rssBytes: 600 * kMb,
        sampleStatus: "fresh",
      }),
    });
    watchdog.onGatewayLaunch({ pid: 4242, generation: 1 });
    watchdog.checkMemoryTrend();

    watchdog.onGatewayExit({
      code: null,
      signal: "SIGKILL",
      expectedExit: false,
      stderrTail: [],
      pid: 4242,
      generation: 1,
    });
    await flush();

    const events = autotuneEvents(insertWatchdogEvent);
    expect(events).toHaveLength(1);
    expect(events[0].details).toMatchObject({ kind: "container_oom", kernelOomKill: null });
    expect(events[0].details.containerPressureFraction).toBeLessThan(0.2);
    const message = notifier.notify.mock.calls
      .map(([m]) => m)
      .find((m) => m.includes("force-killed"));
    expect(message).toContain("oom_kill counter could not be compared");
    expect(message).toContain("non-reclaimable container memory was low");
    expect(message).toContain("more likely an external SIGKILL");
    expect(message).not.toContain("commonly the kernel OOM killer");
  });

  it("does not apply the oom_kill=0 shortcut without a baseline when supervisionMode is adopted", async () => {
    let reading = null;
    const { watchdog, insertWatchdogEvent, notifier } = createHarness({
      readOomKillCount: () => reading,
    });
    watchdog.onGatewayLaunch({ pid: 4242, supervision: "adopted" });
    reading = 0;
    watchdog.onGatewayExit({
      code: 137,
      signal: "SIGKILL",
      expectedExit: false,
      stderrTail: [],
      pid: 4242,
    });
    await flush();

    const events = autotuneEvents(insertWatchdogEvent);
    expect(events).toHaveLength(1);
    expect(events[0].details).toMatchObject({ kind: "container_oom", kernelOomKill: null });
    const message = notifier.notify.mock.calls.map(([m]) => m).find((m) => m.includes("force-killed"));
    expect(message).toContain("commonly the kernel OOM killer");
  });

  it("ignores stale cached container memory snapshots when classifying an unreadable-counter SIGKILL", async () => {
    const kGiB = 1024 * 1024 * 1024;
    const staleAt = Date.now() - 10 * 60_000;
    const { watchdog, notifier } = createHarness({
      readOomKillCount: () => null,
      readMemorySample: () => ({
        atMs: staleAt,
        cgroupAtMs: staleAt,
        cgroupUsedBytes: Math.round(2 * kGiB),
        containerLimitBytes: 32 * kGiB,
        rssBytes: 500 * kMb,
        sampleStatus: "fresh",
      }),
    });
    watchdog.onGatewayLaunch({ pid: 4242, generation: 1 });
    watchdog.checkMemoryTrend();

    watchdog.onGatewayExit({
      code: null,
      signal: "SIGKILL",
      expectedExit: false,
      stderrTail: [],
      pid: 4242,
      generation: 1,
    });
    await flush();

    const message = notifier.notify.mock.calls.map(([m]) => m).find((m) => m.includes("force-killed"));
    expect(message).toContain("commonly the kernel OOM killer");
    expect(message).not.toContain("more likely an external SIGKILL");
  });

  it("clears a prior generation's oomKillAtLaunch when /health observes a new gateway identity while the counter is unreadable", async () => {
    const { classifyGatewayCrash } = require("../../lib/server/gateway-crash-cause");
    let oomCount = 3;
    const discoverServingIdentity = vi.fn(() => ({
      rootPid: 5151,
      workerPid: 5152,
      workerVerified: true,
      startTicks: 200,
    }));
    vi.spyOn(globalThis, "fetch").mockResolvedValue({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ ok: true, status: "live", readinessStatus: "starting" }),
    });
    const { watchdog, insertWatchdogEvent } = createHarness({
      readOomKillCount: () => oomCount,
      classifyGatewayCrash,
      readLaunchGeneration: () => 2,
      resolveGatewayHealthUrl: () => "http://127.0.0.1:18789/health",
      discoverServingIdentity,
    });
    // Generation 1 had baseline 3; then start() arms generation 2 while counter is transiently unreadable.
    watchdog.onGatewayLaunch({ pid: 4242, generation: 1 });
    oomCount = null;
    watchdog.start({ child: { pid: 5151 } });
    try {
      await watchdog.runHealthCheck({ source: "health_poll" });
      expect(discoverServingIdentity).toHaveBeenCalled();
      // Counter later reads 4 (a pre-gen-2 OOM) when gen 2 is externally SIGKILLed:
      // baseline must have been cleared to null on gen 2 identity change (so kernelOomKill is null, not true).
      oomCount = 4;
      watchdog.onGatewayExit({
        code: null,
        signal: "SIGKILL",
        expectedExit: false,
        stderrTail: [],
        pid: 5151,
        generation: 2,
      });
      await flush();

      expect(autotuneEvents(insertWatchdogEvent)).toEqual([
        expect.objectContaining({
          details: expect.objectContaining({ kind: "container_oom", kernelOomKill: null }),
        }),
      ]);
    } finally {
      watchdog.stop();
    }
  });
});
