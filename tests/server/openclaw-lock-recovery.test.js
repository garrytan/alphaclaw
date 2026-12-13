const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { EventEmitter } = require("node:events");
const {
  recoverStaleForeignGatewayLock,
  resolveGatewayLockDir,
  runOpenclawCli,
  sleepUnlessAborted,
} = require("../../lib/server/openclaw-lock-recovery");

const current = { host: "box-b", pidNsInode: "4026532999" };
const now = 1_800_000_000_000;
let root;
let lockDir;
const writeLock = (name, namespace, ageMs) => {
  const file = path.join(lockDir, name);
  fs.writeFileSync(file, JSON.stringify({ pid: 132, role: "gateway", processNamespace: { platform: "linux", ...namespace } }, null, 2) + "\n\t \t\n");
  const at = new Date(now - ageMs);
  fs.utimesSync(file, at, at);
};
const holderLine = (host, ns, ageS) =>
  ns
    ? `${lockDir}/gateway.state.lock: holder 132 at ${host}/pid-ns ${ns}, last renewed ${ageS} s ago. Stop the holder before retrying.`
    : `SQLite Gateway owner lease: holder 191 at unknown host, last renewed ${ageS} s ago. Stop the holder before retrying.`;
const cli = (inspection, recovered = { recovered: true, removed: inspection.holders.length }) => {
  const calls = [];
  const runCli = vi.fn(async (args) => {
    calls.push(args);
    if (args.includes("--confirm")) return { ok: true, stdout: JSON.stringify(recovered), stderr: "" };
    return { ok: true, stdout: JSON.stringify({ present: inspection.holders.length > 0, confirmation: "f".repeat(64), ...inspection }), stderr: "" };
  });
  return { runCli, calls };
};
const run = (options) =>
  recoverStaleForeignGatewayLock({
    openclawDir: root,
    current,
    nowMs: () => now,
    readLease: () => ({ status: "missing" }),
    logger: { log: () => {}, warn: () => {} },
    sleep: async () => {},
    ...options,
  });

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "alphaclaw-lock-recovery-"));
  lockDir = resolveGatewayLockDir({ openclawDir: root });
  fs.mkdirSync(lockDir, { recursive: true });
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

describe("recovering the state locks of a gateway that died in another container (OpenClaw 2026.11.5)", () => {
  it("keeps the lock dir under the state dir, as OpenClaw 2026.11.5 does", () => {
    expect(resolveGatewayLockDir({ openclawDir: "/data/.openclaw", uid: 1000 })).toBe("/data/.openclaw/tmp/openclaw-1000");
  });

  it("does nothing, and runs no OpenClaw command, when no lock or owner lease exists", async () => {
    const { runCli } = cli({ holders: [] });
    await expect(run({ runCli })).resolves.toEqual({ status: "skipped", reason: "absent" });
    expect(runCli).not.toHaveBeenCalled();
  });

  it("leaves a holder in this container's own PID namespace to OpenClaw", async () => {
    writeLock("gateway.state.lock", { host: "box-b", pidNsInode: "4026532999" }, 600_000);
    const { runCli } = cli({ holders: [holderLine("box-b", "4026532999", 600)] });
    await expect(run({ runCli })).resolves.toEqual({ status: "skipped", reason: "same_namespace" });
    expect(runCli).not.toHaveBeenCalled();
  });

  it("treats the same host in another PID namespace (a restarted container) as foreign", async () => {
    writeLock("gateway.state.lock", { host: "box-b", pidNsInode: "4026531836" }, 120_000);
    const { runCli, calls } = cli({ holders: [holderLine("box-b", "4026531836", 120)] });
    await expect(run({ runCli })).resolves.toMatchObject({ status: "recovered", removed: 1 });
    expect(calls).toEqual([["gateway", "recover-lock", "--json"], ["gateway", "recover-lock", "--confirm", "f".repeat(64), "--json"]]);
  });

  it("refuses a foreign holder whose heartbeat is under 90 s when told not to wait", async () => {
    writeLock("gateway.state.lock", { host: "box-a", pidNsInode: "4026531836" }, 6_000);
    const { runCli } = cli({ holders: [holderLine("box-a", "4026531836", 6)] });
    await expect(run({ runCli, waitForHeartbeat: false })).resolves.toEqual({ status: "skipped", reason: "fresh_heartbeat" });
    expect(runCli).not.toHaveBeenCalled();
  });

  it("waits out a fresh foreign heartbeat once, then recovers the exact records OpenClaw fingerprinted", async () => {
    writeLock("gateway.state.lock", { host: "box-a", pidNsInode: "4026531836" }, 6_000);
    writeLock("state.5b2781465ed8acd9.lock", { host: "box-a", pidNsInode: "4026531836" }, 20_000);
    let clock = now;
    const sleep = vi.fn(async (ms) => { clock += ms; });
    const { runCli, calls } = cli({ holders: [holderLine("box-a", "4026531836", 91), holderLine("box-a", "4026531836", 91)] });
    await expect(run({ runCli, sleep, nowMs: () => clock })).resolves.toMatchObject({
      status: "recovered",
      removed: 2,
      holders: ["holder 132 at box-a/pid-ns 4026531836, last renewed 91 s ago", "holder 132 at box-a/pid-ns 4026531836, last renewed 91 s ago"],
    });
    expect(sleep).toHaveBeenCalledWith(85_000);
    expect(calls.at(-1)).toEqual(["gateway", "recover-lock", "--confirm", "f".repeat(64), "--json"]);
  });

  it("stops when a holder kept beating while it waited", async () => {
    writeLock("gateway.state.lock", { host: "box-a", pidNsInode: "4026531836" }, 6_000);
    const sleep = vi.fn(async () => {
      const at = new Date(now - 1_000);
      fs.utimesSync(path.join(lockDir, "gateway.state.lock"), at, at);
    });
    const { runCli } = cli({ holders: [] });
    await expect(run({ runCli, sleep })).resolves.toEqual({ status: "skipped", reason: "fresh_heartbeat" });
    expect(runCli).not.toHaveBeenCalled();
  });

  it("never confirms when OpenClaw's own inspection shows a fresh beat", async () => {
    writeLock("gateway.state.lock", { host: "box-a", pidNsInode: "4026531836" }, 120_000);
    const { runCli, calls } = cli({ holders: [holderLine("box-a", "4026531836", 3)] });
    await expect(run({ runCli })).resolves.toEqual({ status: "skipped", reason: "fresh_heartbeat" });
    expect(calls).toEqual([["gateway", "recover-lock", "--json"]]);
  });

  it("recovers an owner lease an older OpenClaw left with no lock files and no host", async () => {
    const { runCli, calls } = cli({ holders: [holderLine(null, null, 215)] });
    await expect(run({ runCli, readLease: () => ({ status: "held" }) })).resolves.toMatchObject({ status: "recovered" });
    expect(calls).toHaveLength(2);
  });

  it("reports a refused recovery and never throws", async () => {
    writeLock("gateway.state.lock", { host: "box-a", pidNsInode: "4026531836" }, 120_000);
    const { runCli } = cli({ holders: [holderLine("box-a", "4026531836", 120)] }, { recovered: false });
    await expect(run({ runCli })).resolves.toMatchObject({ status: "failed", reason: "recover_refused" });
    const broken = vi.fn(async () => { throw new Error("spawn openclaw ENOENT"); });
    await expect(run({ runCli: broken })).resolves.toEqual({ status: "failed", reason: "error" });
  });

  it("leaves an unreadable lock file to OpenClaw", async () => {
    fs.writeFileSync(path.join(lockDir, "gateway.state.lock"), "{not json");
    const { runCli } = cli({ holders: [] });
    await expect(run({ runCli })).resolves.toEqual({ status: "skipped", reason: "unreadable" });
  });

  it("never blocks on a FIFO named like a lock file, and leaves it to OpenClaw", async () => {
    execFileSync("mkfifo", [path.join(lockDir, "gateway.state.lock")]);
    const { runCli } = cli({ holders: [] });
    await expect(run({ runCli })).resolves.toEqual({ status: "skipped", reason: "unreadable" });
    expect(runCli).not.toHaveBeenCalled();
  });

  it("does not read a lock file larger than 64 KiB, and leaves it to OpenClaw", async () => {
    writeLock("gateway.state.lock", { host: "box-a", pidNsInode: "4026531836" }, 120_000);
    fs.appendFileSync(path.join(lockDir, "gateway.state.lock"), " ".repeat(64 * 1024));
    const { runCli } = cli({ holders: [] });
    await expect(run({ runCli })).resolves.toEqual({ status: "skipped", reason: "unreadable" });
    expect(runCli).not.toHaveBeenCalled();
  });

  it("ends the heartbeat wait on an abort, including one that landed before the wait, and leaves no listener", async () => {
    const aborted = new AbortController();
    aborted.abort();
    const started = Date.now();
    await sleepUnlessAborted(aborted.signal)(60_000);
    const live = new AbortController();
    const waiting = sleepUnlessAborted(live.signal)(60_000);
    live.abort();
    await waiting;
    expect(Date.now() - started).toBeLessThan(5_000);
    const signal = new AbortController().signal;
    const remove = vi.spyOn(signal, "removeEventListener");
    await sleepUnlessAborted(signal)(5);
    expect(remove).toHaveBeenCalledWith("abort", expect.any(Function));
  });

  it("skips CLI inspection and confirm when aborted during heartbeat sleep or inspection", async () => {
    const foreignNs = "900001";
    writeLock("gateway.state.lock", { host: "box-a", pidNsInode: foreignNs }, 10_000);
    const controller = new AbortController();
    const { runCli } = cli({ holders: [holderLine("box-a", foreignNs, 90)] });

    const duringSleep = await run({
      runCli,
      signal: controller.signal,
      sleep: async () => {
        controller.abort("lease_expired");
      },
    });
    expect(duringSleep).toEqual({ status: "skipped", reason: "aborted" });
    expect(runCli).not.toHaveBeenCalled();

    writeLock("gateway.state.lock", { host: "box-a", pidNsInode: foreignNs }, 90_000);
    const inspectController = new AbortController();
    const warn = vi.fn();
    const inspectCalls = [];
    const duringInspect = await run({
      signal: inspectController.signal,
      logger: { log: () => {}, warn },
      runCli: vi.fn(async (args) => {
        inspectCalls.push(args);
        inspectController.abort("lease_expired");
        return { ok: false, code: "ABORT_ERR", aborted: true, stdout: "", stderr: "" };
      }),
    });
    expect(duringInspect).toEqual({ status: "skipped", reason: "aborted" });
    expect(inspectCalls).toHaveLength(1);
    expect(warn).not.toHaveBeenCalled();
  });

  it("runOpenclawCli spawns detached, escalates SIGTERM to SIGKILL on abort, and waits for process-group drain before resolving", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const preAborted = new AbortController();
      preAborted.abort("lease_expired");
      const spawnUnused = vi.fn();
      await expect(
        runOpenclawCli({ env: {}, signal: preAborted.signal, spawnImpl: spawnUnused })(["gateway", "recover-lock", "--json"]),
      ).resolves.toMatchObject({ ok: false, code: "ABORT_ERR", aborted: true });
      expect(spawnUnused).not.toHaveBeenCalled();

      const child = Object.assign(new EventEmitter(), {
        pid: 6123,
        stdout: new EventEmitter(),
        stderr: new EventEmitter(),
      });
      const spawnImpl = vi.fn(() => child);
      const killCalls = [];
      const killProcess = vi.fn((pid, sig) => killCalls.push([pid, sig]));
      let groupAlive = true;
      const processGroupAlive = vi.fn(() => groupAlive);
      const controller = new AbortController();

      let resolved = false;
      const pending = runOpenclawCli({
        env: {},
        signal: controller.signal,
        spawnImpl,
        killProcess,
        processGroupAlive,
        killGraceMs: 10,
        groupPollMs: 5,
      })(["gateway", "recover-lock", "--confirm", "abc", "--json"]).then((res) => {
        resolved = true;
        return res;
      });

      expect(spawnImpl).toHaveBeenCalledWith(
        "openclaw",
        ["gateway", "recover-lock", "--confirm", "abc", "--json"],
        expect.objectContaining({ detached: process.platform !== "win32" }),
      );

      controller.abort("lease_expired");
      await vi.advanceTimersByTimeAsync(25);
      // Child has not exited yet: MUST NOT resolve early while writer is alive.
      expect(resolved).toBe(false);
      expect(killCalls).toContainEqual([-6123, "SIGTERM"]);
      expect(killCalls).toContainEqual([-6123, "SIGKILL"]);

      // Leader exits, but grandchild is still alive in the process group.
      child.emit("exit", null, "SIGKILL");
      await vi.advanceTimersByTimeAsync(15);
      expect(resolved).toBe(false);

      // Once the process group drains, runOpenclawCli resolves aborted.
      groupAlive = false;
      await vi.advanceTimersByTimeAsync(10);
      await expect(pending).resolves.toMatchObject({ ok: false, code: "ABORT_ERR", aborted: true });
    } finally {
      vi.useRealTimers();
    }
  });

  it("runOpenclawCli preserves killGraceMs after leader exit and drains when abort arrives after leader exit with lingering stdio pipes", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      // Case 1: leader exits immediately on SIGTERM while a child holds the group:
      // SIGKILL must NOT be sent before killGraceMs elapses.
      const child1 = Object.assign(new EventEmitter(), {
        pid: 6201,
        stdout: Object.assign(new EventEmitter(), { destroy: vi.fn() }),
        stderr: Object.assign(new EventEmitter(), { destroy: vi.fn() }),
      });
      const kills1 = [];
      let alive1 = true;
      const ctrl1 = new AbortController();
      const pending1 = runOpenclawCli({
        env: {},
        signal: ctrl1.signal,
        spawnImpl: vi.fn(() => child1),
        killProcess: vi.fn((pid, sig) => kills1.push([pid, sig])),
        processGroupAlive: () => alive1,
        killGraceMs: 200,
        groupPollMs: 20,
      })(["gateway", "recover-lock", "--json"]);

      ctrl1.abort("lease_expired");
      child1.emit("exit", null, "SIGTERM");
      await vi.advanceTimersByTimeAsync(100);
      // 100ms < 200ms killGraceMs: only SIGTERM so far, no premature SIGKILL.
      expect(kills1.filter(([, sig]) => sig === "SIGKILL")).toEqual([]);
      await vi.advanceTimersByTimeAsync(120);
      expect(kills1).toContainEqual([-6201, "SIGKILL"]);
      alive1 = false;
      await vi.advanceTimersByTimeAsync(25);
      await expect(pending1).resolves.toMatchObject({ ok: false, code: "ABORT_ERR", aborted: true });
      expect(child1.stdout.destroy).toHaveBeenCalled();

      // Case 2: leader exits BEFORE abort while a detached descendant holds stdout/stderr
      // open (so "close" never fires). Abort must start drain immediately and destroy pipes.
      const child2 = Object.assign(new EventEmitter(), {
        pid: 6202,
        stdout: Object.assign(new EventEmitter(), { destroy: vi.fn() }),
        stderr: Object.assign(new EventEmitter(), { destroy: vi.fn() }),
      });
      const ctrl2 = new AbortController();
      const pending2 = runOpenclawCli({
        env: {},
        signal: ctrl2.signal,
        spawnImpl: vi.fn(() => child2),
        killProcess: vi.fn(),
        processGroupAlive: () => false,
        killGraceMs: 100,
        groupPollMs: 10,
      })(["gateway", "recover-lock", "--json"]);

      child2.emit("exit", 0, null);
      ctrl2.abort("lease_expired");
      await expect(pending2).resolves.toMatchObject({ ok: false, code: "ABORT_ERR", aborted: true });
      expect(child2.stdout.destroy).toHaveBeenCalled();
      expect(child2.stderr.destroy).toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("runOpenclawCli reports running, terminating, and cleaned phases via onProcess only after process-group drain", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const child = Object.assign(new EventEmitter(), {
        pid: 6301,
        stdout: Object.assign(new EventEmitter(), { destroy: vi.fn() }),
        stderr: Object.assign(new EventEmitter(), { destroy: vi.fn() }),
      });
      let alive = true;
      const phases = [];
      const ctrl = new AbortController();
      const pending = runOpenclawCli({
        env: {},
        signal: ctrl.signal,
        spawnImpl: vi.fn(() => child),
        killProcess: vi.fn(),
        processGroupAlive: () => alive,
        killGraceMs: 50,
        groupPollMs: 10,
        onProcess: (info) => phases.push(info),
      })(["gateway", "recover-lock", "--json"]);

      expect(phases).toEqual([{ pid: 6301, phase: "running" }]);
      ctrl.abort("shutdown");
      expect(phases).toEqual([
        { pid: 6301, phase: "running" },
        { pid: 6301, phase: "terminating" },
      ]);
      child.emit("exit", null, "SIGTERM");
      await vi.advanceTimersByTimeAsync(25);
      // Still draining grandchild: must not mark cleaned yet.
      expect(phases).toHaveLength(2);
      alive = false;
      await vi.advanceTimersByTimeAsync(15);
      await expect(pending).resolves.toMatchObject({ ok: false, code: "ABORT_ERR", aborted: true });
      expect(phases).toEqual([
        { pid: 6301, phase: "running" },
        { pid: 6301, phase: "terminating" },
        { pid: 6301, phase: "cleaned" },
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("runOpenclawCli waits for process-group drain on ordinary leader close and keeps abort/timeout active without signalling reaped leader pid", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      // Case 1: leader closes normally while a grandchild with independent stdio is still alive,
      // then shutdown aborts before the grandchild exits.
      const child1 = Object.assign(new EventEmitter(), {
        pid: 6401,
        stdout: Object.assign(new EventEmitter(), { destroy: vi.fn() }),
        stderr: Object.assign(new EventEmitter(), { destroy: vi.fn() }),
      });
      let alive1 = true;
      const phases1 = [];
      const kills1 = [];
      const ctrl1 = new AbortController();
      let settled1 = false;
      const pending1 = runOpenclawCli({
        env: {},
        signal: ctrl1.signal,
        spawnImpl: vi.fn(() => child1),
        killProcess: vi.fn((pid, sig) => kills1.push([pid, sig])),
        processGroupAlive: () => alive1,
        killGraceMs: 50,
        groupPollMs: 10,
        onProcess: (info) => phases1.push(info),
      })(["gateway", "recover-lock", "--json"]).then((res) => {
        settled1 = true;
        return res;
      });

      child1.emit("exit", 0, null);
      child1.emit("close", 0, null);
      await vi.advanceTimersByTimeAsync(25);
      // Grandchild is still writing: must NOT settle or report cleaned yet.
      expect(settled1).toBe(false);
      expect(phases1).toEqual([{ pid: 6401, phase: "running" }]);

      ctrl1.abort("shutdown");
      await vi.advanceTimersByTimeAsync(60);
      expect(settled1).toBe(false);
      expect(phases1).toEqual([
        { pid: 6401, phase: "running" },
        { pid: 6401, phase: "terminating" },
      ]);
      // Signals go only to -pid (never the reaped positive leader pid on POSIX).
      if (process.platform !== "win32") {
        expect(kills1).toContainEqual([-6401, "SIGTERM"]);
        expect(kills1).toContainEqual([-6401, "SIGKILL"]);
        expect(kills1.filter(([pid]) => pid === 6401)).toEqual([]);
      }

      alive1 = false;
      await vi.advanceTimersByTimeAsync(15);
      await expect(pending1).resolves.toMatchObject({ ok: false, code: "ABORT_ERR", aborted: true });
      expect(phases1).toEqual([
        { pid: 6401, phase: "running" },
        { pid: 6401, phase: "terminating" },
        { pid: 6401, phase: "cleaned" },
      ]);

      // Case 2: leader closes normally while a grandchild drains cleanly on its own before abort/timeout.
      const child2 = Object.assign(new EventEmitter(), {
        pid: 6402,
        stdout: Object.assign(new EventEmitter(), { destroy: vi.fn() }),
        stderr: Object.assign(new EventEmitter(), { destroy: vi.fn() }),
      });
      let alive2 = true;
      const phases2 = [];
      let settled2 = false;
      const pending2 = runOpenclawCli({
        env: {},
        spawnImpl: vi.fn(() => child2),
        killProcess: vi.fn(),
        processGroupAlive: () => alive2,
        groupPollMs: 10,
        onProcess: (info) => phases2.push(info),
      })(["gateway", "recover-lock", "--json"]).then((res) => {
        settled2 = true;
        return res;
      });

      child2.emit("close", 0, null);
      await vi.advanceTimersByTimeAsync(20);
      expect(settled2).toBe(false);
      expect(phases2).toEqual([{ pid: 6402, phase: "running" }]);

      alive2 = false;
      await vi.advanceTimersByTimeAsync(15);
      await expect(pending2).resolves.toMatchObject({ ok: true, code: 0 });
      expect(phases2).toEqual([
        { pid: 6402, phase: "running" },
        { pid: 6402, phase: "cleaned" },
      ]);
    } finally {
      vi.useRealTimers();
    }
  });
});
