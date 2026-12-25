const { createSessionWedgeSweep, classifySessions, kWedgeReasons } = require("../../lib/server/session-wedge-sweep");

const kLaunchAt = 1_800_000_000_000;
// sessions.list compact rows as OpenClaw 2026.11.6 answers them after a
// relaunch: a turn a SIGKILL cut off keeps its startedAt and has no endedAt
// or status; a resumed or finished one has status "done" and an endedAt.
const lostRow = (key, extra = {}) => ({ key, agentId: "main", sessionId: `id-${key}`, hasActiveRun: false, abortedLastRun: false, startedAt: kLaunchAt - 120_000, updatedAt: kLaunchAt - 119_000, ...extra });
const doneRow = (key, extra = {}) => ({ ...lostRow(key), status: "done", endedAt: kLaunchAt - 60_000, ...extra });

// A fake `openclaw gateway call <method> --params <json> --json` behind clawCmd.
const createGateway = (handlers) => {
  const calls = [];
  const clawCmd = vi.fn(async (cmd) => {
    const match = /^gateway call '([^']+)' --params '(.*)' --json$/.exec(cmd);
    if (!match) throw new Error(`unexpected command: ${cmd}`);
    const [, method, params] = match;
    calls.push({ method, params: JSON.parse(params) });
    const answer = await handlers[method]?.(JSON.parse(params));
    if (!answer) return { ok: false, stdout: "", stderr: "no handler" };
    return { ok: answer.ok !== false, stdout: JSON.stringify(answer.body), stderr: "" };
  });
  return { clawCmd, calls };
};

const createSweep = (gateway, overrides = {}) => {
  const notify = vi.fn(async () => ({ ok: true }));
  const insertEvent = vi.fn();
  let clock = kLaunchAt;
  const sweep = createSessionWedgeSweep({
    clawCmd: gateway.clawCmd,
    notify,
    insertEvent,
    resolveReadyzUrl: () => "http://127.0.0.1:18789/readyz",
    probeReadiness: vi.fn(async () => ({ ok: true, kind: "ready" })),
    sleep: vi.fn(async (ms) => { clock += ms; }),
    now: () => clock,
    ...overrides,
  });
  return { sweep, notify, insertEvent, advance: (ms) => { clock += ms; }, at: () => clock };
};

describe("post-relaunch lost-turn check (OpenClaw 2026.11.5+)", () => {
  let log;
  beforeEach(() => {
    log = vi.spyOn(console, "log").mockImplementation(() => {});
  });
  afterEach(() => vi.restoreAllMocks());
  const lines = () => log.mock.calls.map(([line]) => String(line)).filter((line) => line.startsWith("[alphaclaw] wedge-sweep "));

  it("counts as lost only a turn that started before the launch, never ended, has no status and no active run", () => {
    const rows = [
      lostRow("lost"),
      doneRow("finished"),
      lostRow("ended-without-status", { endedAt: kLaunchAt - 1_000 }),
      lostRow("running-status", { status: "running" }),
      lostRow("active", { hasActiveRun: true }),
      lostRow("resumed-after-launch", { startedAt: kLaunchAt + 3_000 }),
      lostRow("before-the-window", { startedAt: kLaunchAt - 10 * 60 * 60 * 1000 }),
      lostRow("doctor"),
      { key: "agent:main:never-ran", agentId: "main", hasActiveRun: false, updatedAt: kLaunchAt - 1_000 },
      null,
    ];
    const { lost } = classifySessions({ rows, launchAtMs: kLaunchAt, sinceMs: kLaunchAt - 6 * 60 * 60 * 1000, skip: (key) => key === "doctor" });
    expect(lost.map(({ row, reason }) => [row.key, reason])).toEqual([["lost", kWedgeReasons.LOST]]);
  });

  it("on OpenClaw 2026.11.10 counts a turn its start-up resume pass ended as killed after the launch, and leaves a turn killed before the launch alone", () => {
    // 2026.11.10 (session-restart-resume) writes a lifecycle end event with
    // aborted: true for every run the dead process left open, resumed or not:
    // the row gets status "killed", an endedAt after the launch and no
    // lifecycleRunId. A resumed turn has a new run started after the launch.
    const killedRow = (key, extra = {}) => lostRow(key, { status: "killed", endedAt: kLaunchAt + 4_000, updatedAt: kLaunchAt + 4_000, lastRunId: `run-${key}`, ...extra });
    const rows = [
      killedRow("killed-by-launch"),
      killedRow("killed-before-launch", { endedAt: kLaunchAt - 30_000, updatedAt: kLaunchAt - 30_000 }),
      killedRow("resumed", { status: "running", startedAt: kLaunchAt + 5_000, endedAt: null, hasActiveRun: true }),
      killedRow("resumed-and-done", { status: "done", startedAt: kLaunchAt + 5_000, endedAt: kLaunchAt + 50_000 }),
      killedRow("killed-and-active", { hasActiveRun: true }),
      killedRow("failed-after-launch", { status: "failed" }),
      killedRow("killed-started-before-window", { startedAt: kLaunchAt - 10 * 60 * 60 * 1000 }),
    ];
    const { lost, unstarted } = classifySessions({ rows, launchAtMs: kLaunchAt, sinceMs: kLaunchAt - 6 * 60 * 60 * 1000 });
    expect(lost.map(({ row }) => row.key)).toEqual(["killed-by-launch"]);
    expect(unstarted).toEqual([]);
    // A gateway AlphaClaw adopted, not spawned: the launch time is only when
    // it noticed it, so a turn a user stopped after that is no restart loss.
    expect(classifySessions({ rows, launchAtMs: kLaunchAt, sinceMs: kLaunchAt - 6 * 60 * 60 * 1000, spawned: false }).lost).toEqual([]);
  });

  it("an adopted gateway's check does not name a turn ended as killed after it was noticed", async () => {
    const killed = lostRow("agent:main:stopped-by-user", { status: "killed", endedAt: kLaunchAt + 4_000 });
    const gateway = createGateway({ "sessions.list": () => ({ body: { sessions: [killed] } }) });
    const { sweep, notify } = createSweep(gateway);
    expect(await sweep.onGatewayLaunch({ generation: null, startedAt: kLaunchAt, supervision: "adopted" })).toEqual({ alerted: [] });
    expect(notify).not.toHaveBeenCalled();
    const managed = createSweep(createGateway({ "sessions.list": () => ({ body: { sessions: [killed] } }) }));
    expect(await managed.sweep.onGatewayLaunch({ generation: 3, startedAt: kLaunchAt, supervision: "managed" })).toEqual({ alerted: ["agent:main:stopped-by-user"] });
  });

  it("a spawned gateway's launch is its spawn: a turn killed between the spawn and the listening line is named", async () => {
    const killed = lostRow("agent:main:killed-before-listening", { status: "killed", endedAt: kLaunchAt + 2_000 });
    const gateway = createGateway({ "sessions.list": () => ({ body: { sessions: [killed] } }) });
    const { sweep } = createSweep(gateway);
    expect(await sweep.onGatewayLaunch({ generation: 40, launchedAt: kLaunchAt, startedAt: kLaunchAt + 5_000 })).toEqual({ alerted: ["agent:main:killed-before-listening"] });
  });

  it("in a relaunch loop, a turn the first launch killed is still named by the next launch's check after the first check was superseded", async () => {
    // 2026.11.10 writes killed once, at the launch whose resume pass found the
    // run; the next launch leaves the row alone.
    const killed = lostRow("agent:main:killed-at-first", { status: "killed", endedAt: kLaunchAt + 4_000 });
    const stoppedBetween = lostRow("agent:main:stopped-between", { status: "killed", startedAt: kLaunchAt + 10_000, endedAt: kLaunchAt + 20_000 });
    const gateway = createGateway({ "sessions.list": () => ({ body: { sessions: [killed, stoppedBetween] } }) });
    const { sweep, notify } = createSweep(gateway);
    const first = sweep.onGatewayLaunch({ generation: 30, startedAt: kLaunchAt });
    const second = sweep.onGatewayLaunch({ generation: 31, startedAt: kLaunchAt + 60_000 });
    expect(await first).toEqual({ skipped: "superseded" });
    expect(await second).toEqual({ alerted: ["agent:main:killed-at-first"] });
    expect(notify).toHaveBeenCalledTimes(1);
    expect(classifySessions({ rows: [killed], launchAtMs: kLaunchAt + 60_000, sinceMs: kLaunchAt - 6 * 60 * 60 * 1000 }).lost).toEqual([]);
  });

  it("after a crash relaunch: waits for ready + 90 s, then tells the owner once which turn was lost, through sessions.list alone", async () => {
    const gateway = createGateway({ "sessions.list": () => ({ body: { sessions: [lostRow("agent:main:telegram:direct:1", { displayName: "Garry DM" }), doneRow("agent:main:other")] } }) });
    const { sweep, notify, insertEvent, at } = createSweep(gateway);
    const result = await sweep.onGatewayLaunch({ generation: 2, startedAt: kLaunchAt });
    expect(result).toEqual({ alerted: ["agent:main:telegram:direct:1"] });
    expect(at()).toBe(kLaunchAt + 90_000);
    expect(gateway.calls.map(({ method }) => method)).toEqual(["sessions.list"]);
    expect(gateway.calls[0].params).toMatchObject({ limit: 200, rowMode: "compact" });
    expect(notify).toHaveBeenCalledTimes(1);
    const [message, opts] = notify.mock.calls[0];
    expect(message).toContain("🐺 *AlphaClaw Watchdog*");
    expect(message).toContain("The last restart cut off work in this conversation, and OpenClaw has not picked it up again:");
    expect(message).toContain("• Garry DM");
    expect(message).toContain("Check that first, then send your last message there again, or reply “continue”.");
    expect(opts).toEqual({ eventType: "session_wedge", id: expect.stringMatching(/^session-lost-[0-9a-f]{16}$/) });
    expect(insertEvent.mock.calls.map(([event]) => [event.status, event.details.sessionKey, event.details.reason])).toEqual([["alerted", "agent:main:telegram:direct:1", "lost"]]);
    expect(lines()).toEqual([
      "[alphaclaw] wedge-sweep alerted session=agent:main:telegram:direct:1 reason=lost generation=2",
      "[alphaclaw] wedge-sweep done generation=2 checked=2 lost=1",
    ]);
  });

  it("names the notice after its lost turns, so a later AlphaClaw process (generation 0 again) never reuses a delivered id, and the same turns keep theirs", async () => {
    const idOf = async (sessions) => {
      const { sweep, notify } = createSweep(createGateway({ "sessions.list": () => ({ body: { sessions } }) }));
      await sweep.onGatewayLaunch({ generation: 0, startedAt: kLaunchAt });
      return notify.mock.calls[0][1].id;
    };
    const first = await idOf([lostRow("agent:main:a")]);
    expect(first).toMatch(/^session-lost-[0-9a-f]{16}$/);
    expect(await idOf([lostRow("agent:main:b")])).not.toBe(first);
    expect(await idOf([lostRow("agent:main:a", { startedAt: kLaunchAt - 180_000 })])).not.toBe(first);
    expect(await idOf([lostRow("agent:main:a")])).toBe(first);
    expect(await idOf([lostRow("agent:ops:c"), lostRow("agent:main:d")])).toBe(await idOf([lostRow("agent:main:d"), lostRow("agent:ops:c")]));
  });

  it("on 2026.11.10 also names a turn killed before its row recorded it: no startedAt, and chat.history ends on the message sent before the launch", async () => {
    const unstartedRow = (key, extra = {}) => ({ key, agentId: "main", sessionId: `id-${key}`, hasActiveRun: false, abortedLastRun: false, lastInteractionAt: kLaunchAt - 90_000, updatedAt: kLaunchAt - 89_000, ...extra });
    const histories = {
      "agent:main:lost": { messages: [{ role: "user", content: "count slowly", timestamp: kLaunchAt - 90_500 }] },
      "agent:main:answered": { messages: [{ role: "user", timestamp: kLaunchAt - 90_500 }, { role: "assistant", timestamp: kLaunchAt - 80_000 }] },
      "agent:main:empty": { messages: [] },
    };
    const gateway = createGateway({
      "sessions.list": () => ({ body: { sessions: [
        unstartedRow("agent:main:lost"),
        unstartedRow("agent:main:answered"),
        unstartedRow("agent:main:empty"),
        unstartedRow("agent:main:unreadable"),
        unstartedRow("agent:main:after-launch", { lastInteractionAt: kLaunchAt + 5_000 }),
        unstartedRow("agent:main:never-interacted", { lastInteractionAt: undefined }),
      ] } }),
      "chat.history": ({ sessionKey }) => (histories[sessionKey] ? { body: histories[sessionKey] } : { ok: false, body: null }),
    });
    const { sweep, notify, insertEvent } = createSweep(gateway);
    expect(await sweep.onGatewayLaunch({ generation: 5, startedAt: kLaunchAt })).toEqual({ alerted: ["agent:main:lost"] });
    expect(gateway.calls.filter(({ method }) => method === "chat.history").map(({ params }) => params)).toEqual([
      { sessionKey: "agent:main:lost", limit: 3 },
      { sessionKey: "agent:main:answered", limit: 3 },
      { sessionKey: "agent:main:empty", limit: 3 },
      { sessionKey: "agent:main:unreadable", limit: 3 },
    ]);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls[0][0]).toContain("The last restart cut off work in this conversation");
    expect(insertEvent.mock.calls.map(([event]) => [event.status, event.details.sessionKey, event.details.reason])).toEqual([["alerted", "agent:main:lost", "lost"]]);
  });

  it("names every lost turn of one relaunch in a single notice", async () => {
    const gateway = createGateway({ "sessions.list": () => ({ body: { sessions: [lostRow("agent:main:a"), lostRow("agent:ops:b")] } }) });
    const { sweep, notify } = createSweep(gateway);
    expect(await sweep.onGatewayLaunch({ generation: 3, startedAt: kLaunchAt })).toEqual({ alerted: ["agent:main:a", "agent:ops:b"] });
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls[0][0]).toContain("The last restart cut off work in these 2 conversations");
  });

  it("after a graceful restart OpenClaw resumed the turn itself, so the check stays silent", async () => {
    const gateway = createGateway({ "sessions.list": () => ({ body: { sessions: [doneRow("agent:main:x", { startedAt: kLaunchAt + 3_000, endedAt: kLaunchAt + 6_000 })] } }) });
    const { sweep, notify, insertEvent } = createSweep(gateway);
    expect(await sweep.onGatewayLaunch({ generation: 4, startedAt: kLaunchAt })).toEqual({ alerted: [] });
    expect(notify).not.toHaveBeenCalled();
    expect(insertEvent).not.toHaveBeenCalled();
  });

  it("reports a lost turn once: the next relaunch looks back only to the previous launch", async () => {
    const rows = [lostRow("agent:main:a")];
    const gateway = createGateway({ "sessions.list": () => ({ body: { sessions: rows } }) });
    const { sweep, notify, advance, at } = createSweep(gateway);
    expect((await sweep.onGatewayLaunch({ generation: 5, startedAt: kLaunchAt })).alerted).toEqual(["agent:main:a"]);
    advance(10 * 60_000);
    const second = at();
    expect((await sweep.onGatewayLaunch({ generation: 6, startedAt: second })).alerted).toEqual([]);
    rows.push(lostRow("agent:main:b", { startedAt: second + 60_000 }));
    advance(5 * 60_000);
    expect((await sweep.onGatewayLaunch({ generation: 7, startedAt: at() })).alerted).toEqual(["agent:main:b"]);
    expect(notify).toHaveBeenCalledTimes(2);
  });

  it("never reports a session skipSession names", async () => {
    const gateway = createGateway({ "sessions.list": () => ({ body: { sessions: [lostRow("agent:main:doctor:7")] } }) });
    const skipSession = vi.fn(() => true);
    const { sweep, notify } = createSweep(gateway, { skipSession });
    expect(await sweep.onGatewayLaunch({ generation: 8, startedAt: kLaunchAt })).toEqual({ alerted: [] });
    expect(skipSession).toHaveBeenCalledWith("agent:main:doctor:7", kLaunchAt - 119_000);
    expect(notify).not.toHaveBeenCalled();
  });

  it("a cold restart's two launch notices for one generation share one check", async () => {
    const gateway = createGateway({ "sessions.list": () => ({ body: { sessions: [lostRow("agent:main:a")] } }) });
    const { sweep, notify } = createSweep(gateway);
    const first = sweep.onGatewayLaunch({ generation: 9, startedAt: kLaunchAt });
    const second = sweep.onGatewayLaunch({ generation: 9, startedAt: kLaunchAt + 500 });
    expect(second).toBe(first);
    expect(await first).toEqual({ alerted: ["agent:main:a"] });
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it("a newer launch supersedes a pending check; a gateway that never becomes ready is skipped; a failed read is logged", async () => {
    const gateway = createGateway({ "sessions.list": () => ({ body: { sessions: [lostRow("agent:main:a")] } }) });
    const { sweep, notify } = createSweep(gateway);
    const stale = sweep.onGatewayLaunch({ generation: 10, startedAt: kLaunchAt });
    const fresh = sweep.onGatewayLaunch({ generation: 11, startedAt: kLaunchAt + 1_000 });
    expect(await stale).toEqual({ skipped: "superseded" });
    expect(await fresh).toEqual({ alerted: ["agent:main:a"] });
    expect(notify).toHaveBeenCalledTimes(1);

    const never = createSweep(createGateway({}), { probeReadiness: vi.fn(async () => ({ ok: true, kind: "starting" })) });
    expect(await never.sweep.onGatewayLaunch({ generation: 12, startedAt: kLaunchAt })).toEqual({ skipped: "not_ready" });

    const unreadable = createSweep(createGateway({}));
    expect(await unreadable.sweep.onGatewayLaunch({ generation: 13, startedAt: kLaunchAt })).toEqual({ skipped: "read_failed" });
    expect(lines()).toContain("[alphaclaw] wedge-sweep skipped generation=13 reason=read_failed");
  });

  it("a check superseded during its chat.history reads moves no look-back, so the next relaunch still names the turn", async () => {
    const rows = [];
    let third = null;
    const gateway = createGateway({
      "sessions.list": () => ({ body: { sessions: rows } }),
      "chat.history": () => {
        if (!third) third = sweep.onGatewayLaunch({ generation: 23, startedAt: at() });
        return { body: { messages: [{ role: "assistant", timestamp: kLaunchAt }] } };
      },
    });
    const { sweep, notify, advance, at } = createSweep(gateway);
    expect(await sweep.onGatewayLaunch({ generation: 21, startedAt: kLaunchAt })).toEqual({ alerted: [] });
    advance(10 * 60_000);
    const second = at();
    rows.push(lostRow("agent:main:a", { startedAt: second - 60_000 }));
    rows.push({ key: "agent:main:u", agentId: "main", sessionId: "id-u", hasActiveRun: false, lastInteractionAt: second - 30_000 });
    expect(await sweep.onGatewayLaunch({ generation: 22, startedAt: second })).toEqual({ skipped: "superseded" });
    expect((await third).alerted).toEqual(["agent:main:a"]);
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it("checks a boot that took about 8 minutes to become ready (GST-2884)", async () => {
    let probes = 0;
    const gateway = createGateway({ "sessions.list": () => ({ body: { sessions: [lostRow("agent:main:a")] } }) });
    const { sweep } = createSweep(gateway, { probeReadiness: vi.fn(async () => (++probes > 96 ? { ok: true, kind: "ready" } : { ok: true, kind: "starting" })) });
    expect(await sweep.onGatewayLaunch({ generation: 14, startedAt: kLaunchAt })).toEqual({ alerted: ["agent:main:a"] });
  });

  describe("while OpenClaw's own resume pass is still running", () => {
    const kPending = (agentId) => `[gateway] 2026-12-22T19:06:54.391+00:00 [gateway] Agent ${agentId} resume deferred: agent database unavailable (agent-database-inspection-pending)\n`;
    const kStillRunning = (agentId) => `[gateway] 2026-12-22T19:09:10.669+00:00 [state/agent-admission] agent database startup preparation still running agentId=${agentId} phase=input-recovery elapsedMs=239999 phaseElapsedMs=123425\n`;
    const kSummary = (entries) => `[gateway] 2026-12-22T19:11:39.000+00:00 [restart-resume] startup restart resume: ${JSON.stringify(entries)}\n`;
    const kResumed = [{ agentId: "main", resumed: 1, skipped: 22, reasons: { "marker-not-current-or-legacy-ineligible": 22 } }];

    // Plays gateway output at offsets from the launch while the check sleeps.
    const playBack = ({ rowsAt, events }) => {
      let clock = kLaunchAt;
      const pending = [...events].sort(([a], [b]) => a - b);
      const gateway = createGateway({ "sessions.list": () => ({ body: { sessions: rowsAt(clock - kLaunchAt) } }) });
      const built = createSweep(gateway, {
        now: () => clock,
        sleep: async (ms) => {
          const until = clock + ms;
          while (pending.length && kLaunchAt + pending[0][0] <= until) {
            const [at, text] = pending.shift();
            clock = Math.max(clock, kLaunchAt + at);
            built.sweep.observeGatewayOutput(text);
          }
          clock = until;
        },
      });
      return { ...built, gateway, at: () => clock - kLaunchAt };
    };
    const resumedRow = (key) => lostRow(key, { startedAt: kLaunchAt + 260_000, hasActiveRun: true });

    it("does not call a turn lost that OpenClaw resumes after the first read (deferred agent database, resume pass finishing minutes after ready)", async () => {
      const { sweep, notify, insertEvent, gateway, at } = playBack({
        rowsAt: (ms) => [ms < 260_000 ? lostRow("agent:main:a") : resumedRow("agent:main:a")],
        events: [
          [1_000, kPending("main") + kPending("ops")],
          [2_000, kSummary([])],
          [60_000, kStillRunning("main")],
          [120_000, kStillRunning("main")],
          [180_000, kStillRunning("main")],
          [240_000, kStillRunning("main")],
          [285_000, kSummary(kResumed)],
        ],
      });
      expect(await sweep.onGatewayLaunch({ generation: 50, startedAt: kLaunchAt })).toEqual({ alerted: [] });
      expect(notify).not.toHaveBeenCalled();
      expect(insertEvent).not.toHaveBeenCalled();
      expect(gateway.calls).toHaveLength(2);
      expect(at()).toBeGreaterThanOrEqual(285_000 + 5 * 60_000);
      expect(lines()).toContain("[alphaclaw] wedge-sweep waiting generation=50 candidates=1 agents=main");
    });

    it("names, once, only the turn still not resumed after that agent's pass finished", async () => {
      const { sweep, notify } = playBack({
        rowsAt: (ms) => [ms < 260_000 ? lostRow("agent:main:a") : resumedRow("agent:main:a"), lostRow("agent:main:b")],
        events: [[1_000, kPending("main")], [120_000, kStillRunning("main")], [240_000, kStillRunning("main")], [285_000, kSummary(kResumed)]],
      });
      expect(await sweep.onGatewayLaunch({ generation: 51, startedAt: kLaunchAt })).toEqual({ alerted: ["agent:main:b"] });
      expect(notify).toHaveBeenCalledTimes(1);
      expect(notify.mock.calls[0][0]).toContain("• agent:main:b");
      expect(notify.mock.calls[0][0]).not.toContain("• agent:main:a");
    });

    it("a finished pass that resumed nothing, or another agent still waiting, does not hold the notice back", async () => {
      const { sweep, at } = playBack({
        rowsAt: () => [lostRow("agent:main:a")],
        events: [[1_000, kPending("ops")], [2_000, kSummary([{ agentId: "main", resumed: 0, skipped: 3, reasons: {} }])], [61_000, kStillRunning("ops")]],
      });
      expect(await sweep.onGatewayLaunch({ generation: 52, startedAt: kLaunchAt })).toEqual({ alerted: ["agent:main:a"] });
      expect(at()).toBe(90_000);
    });

    it("still reports the loss when no summary ever comes: 5 minutes after ready, or an hour while the agent never becomes ready", async () => {
      const silent = playBack({ rowsAt: () => [lostRow("agent:main:a")], events: [[1_000, "[gateway] listening\n"]] });
      expect((await silent.sweep.onGatewayLaunch({ generation: 53, startedAt: kLaunchAt })).alerted).toEqual(["agent:main:a"]);
      expect(silent.at()).toBe(5 * 60_000);

      const stuck = playBack({
        rowsAt: () => [lostRow("agent:main:a")],
        events: Array.from({ length: 90 }, (_, minute) => [minute * 60_000 + 1_000, kStillRunning("main")]),
      });
      expect((await stuck.sweep.onGatewayLaunch({ generation: 54, startedAt: kLaunchAt })).alerted).toEqual(["agent:main:a"]);
      expect(stuck.at()).toBe(60 * 60_000);
      expect(stuck.notify).toHaveBeenCalledTimes(1);
    });

    it("reads a line split across output chunks, and a new launch ignores what the previous gateway logged", async () => {
      const line = kPending("main");
      const { sweep, advance } = createSweep(createGateway({ "sessions.list": () => ({ body: { sessions: [lostRow("agent:main:a")] } }) }));
      sweep.observeGatewayOutput(line.slice(0, 70));
      sweep.observeGatewayOutput(line.slice(70));
      expect((await sweep.onGatewayLaunch({ generation: 55, startedAt: kLaunchAt })).alerted).toEqual(["agent:main:a"]);
      expect(lines()).toContain("[alphaclaw] wedge-sweep waiting generation=55 candidates=1 agents=main");
      log.mockClear();
      advance(60_000);
      sweep.observeGatewayOutput(line);
      advance(1_000);
      await sweep.onGatewayLaunch({ generation: 56 });
      expect(lines().filter((entry) => entry.includes(" waiting "))).toEqual([]);
    });
  });
});
