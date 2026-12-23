const fs = require("fs");
const os = require("os");
const path = require("path");
const { createResumedDoctorTurnStop, createCutOffRunCheck, createEventStopReader, findResumedDoctorTurn } = require("../../lib/server/doctor/resumed-turns");

// Message shapes as sessions.get returns them on the pinned OpenClaw 2026.10.9
// (recorded against the real gateway: a SIGKILLed Doctor turn, its restart
// recovery, then a person's own turn in the same session).
const doctorMessage = (runId) => ({ role: "user", idempotencyKey: `doctor-run-${runId}:user`, __openclaw: { idempotencyKey: `doctor-run-${runId}:user`, seq: 1 } });
const recoveryMessage = (key, recoveryRunId) => ({
  role: "user",
  idempotencyKey: `${recoveryRunId}:user`,
  provenance: { kind: "internal_system", sourceSessionKey: key, sourceTool: "main_session_restart_recovery" },
  __openclaw: { idempotencyKey: `${recoveryRunId}:user`, seq: 2 },
});
// OpenClaw 2026.11.6's restart resume message, as sessions.get returned it
// after a graceful restart cut a turn short: its idempotency key is its own
// id, not the resumed run's, and it names no session.
const restartResumeMessage = (id) => ({
  role: "user",
  timestamp: 1795138897623,
  idempotencyKey: id,
  provenance: { kind: "internal_system", sourceTool: "restart" },
  __openclaw: { senderIsOwner: false, transport: { channel: "webchat", messageId: id }, id: "4b43d962-a4aa-4cf0-9403-78b0ad6cce88", idempotencyKey: id, seq: 3 },
});
const personMessage = (idem) => ({ role: "user", idempotencyKey: `${idem}:user`, __openclaw: { idempotencyKey: `${idem}:user`, seq: 3 } });
const assistant = { role: "assistant", content: [{ type: "text", text: "working" }] };

const harness = ({ lists, transcripts = {}, abortBody = (params) => ({ ok: true, aborted: true, runIds: [params.runId] }), activeRunId = 0, ready = [true] } = {}) => {
  const calls = [];
  let listIndex = 0;
  const clawCmd = vi.fn(async (command) => {
    const method = /gateway call '?([a-z.]+)'?/.exec(command)?.[1];
    const params = JSON.parse(/--params '(.*)' --json/.exec(command)[1]);
    calls.push({ method, params });
    if (method === "sessions.list") return { ok: true, stdout: JSON.stringify({ sessions: lists[Math.min(listIndex++, lists.length - 1)] }) };
    if (method === "sessions.get") return { ok: true, stdout: JSON.stringify({ messages: transcripts[params.key] || [] }) };
    const body = abortBody(params, calls.filter((call) => call.method === "chat.abort").length);
    return { ok: true, stdout: typeof body === "string" ? body : JSON.stringify(body) };
  });
  let readyIndex = 0;
  const probeReadiness = vi.fn(async () => ({ ok: true, kind: ready[Math.min(readyIndex++, ready.length - 1)] ? "ready" : "starting" }));
  const insertEvent = vi.fn();
  const logger = { log: vi.fn() };
  const stop = createResumedDoctorTurnStop({
    clawCmd,
    getActiveRunId: () => activeRunId,
    probeReadiness,
    resolveReadyzUrl: () => "http://127.0.0.1:1/readyz",
    insertEvent,
    sleep: async () => {},
    logger,
  });
  const aborts = () => calls.filter((call) => call.method === "chat.abort").map((call) => call.params);
  return { stop, calls, aborts, insertEvent, logger, probeReadiness };
};

const active = (key) => ({ key, hasActiveRun: true });

describe("resumed Doctor turns after a gateway restart", () => {
  it("starts no OpenClaw CLI when no Doctor run was cut off lately", async () => {
    const clawCmd = vi.fn();
    const probeReadiness = vi.fn();
    const stop = createResumedDoctorTurnStop({ clawCmd, probeReadiness, mayHaveCutOffRun: () => false, resolveReadyzUrl: () => "http://127.0.0.1:1/readyz" });
    await expect(stop.onGatewayLaunch({ generation: 1 })).resolves.toEqual({ skipped: "no_cut_off_run" });
    expect(clawCmd).not.toHaveBeenCalled();
    expect(probeReadiness).not.toHaveBeenCalled();
  });

  it.each([
    ["a run a restart cut off ten minutes ago", [{ status: "failed", startedAt: "2026-12-22T09:00:00.000Z", completedAt: "2026-12-22T11:50:00.000Z" }], true],
    ["a run still open", [{ status: "running", startedAt: "2026-12-22T11:55:00.000Z", completedAt: null }], true],
    ["a run that failed yesterday", [{ status: "failed", startedAt: "2026-12-21T11:00:00.000Z", completedAt: "2026-12-21T11:10:00.000Z" }], false],
    ["only completed runs", [{ status: "completed", startedAt: "2026-12-22T11:55:00.000Z", completedAt: "2026-12-22T11:58:00.000Z" }], false],
    ["no runs", [], false],
  ])("%s: looks for a resumed turn = %s", (_label, runs, expected) => {
    expect(createCutOffRunCheck({ listRuns: () => runs, now: () => Date.parse("2026-12-22T12:00:00.000Z") })()).toBe(expected);
  });

  it("looks when the run list cannot be read", () => {
    expect(createCutOffRunCheck({ listRuns: () => { throw new Error("locked"); } })()).toBe(true);
  });

  it("stops the exact run the gateway restarted for a Doctor run, whenever over five minutes it shows up", async () => {
    const h = harness({
      lists: [[active("agent:main:main")], [active("agent:main:doctor:12")], [], [], [], [], [], [active("agent:main:doctor:13")]],
      transcripts: {
        "agent:main:doctor:12": [doctorMessage(12), assistant, recoveryMessage("agent:main:doctor:12", "rec-12")],
        "agent:main:doctor:13": [doctorMessage(13), recoveryMessage("agent:main:doctor:13", "rec-13")],
      },
    });
    const result = await h.stop.onGatewayLaunch({ generation: 1 });
    expect(result).toEqual({ stopped: ["rec-12", "rec-13"], missed: [] });
    expect(h.aborts()).toEqual([
      { sessionKey: "agent:main:doctor:12", runId: "rec-12" },
      { sessionKey: "agent:main:doctor:13", runId: "rec-13" },
    ]);
    expect(h.calls.filter((call) => call.method === "sessions.list")).toHaveLength(8);
    expect(h.calls[0].params).toEqual({ activeOnly: true, limit: 200, rowMode: "compact" });
    expect(h.calls.find((call) => call.method === "sessions.get").params).toEqual({ key: "agent:main:doctor:12", limit: 500 });
    expect(h.logger.log).toHaveBeenCalledWith("[alphaclaw] doctor: stopped Doctor run 12's turn, which the gateway restarted after a restart cut it off (agent:main:doctor:12, run rec-12)");
    expect(h.insertEvent).toHaveBeenCalledWith(expect.objectContaining({ details: { kind: "resumed_turn_stopped", sessionKey: "agent:main:doctor:12", doctorRunId: 12, runId: "rec-12" } }));
  });

  it("never stops a person's own turn in a Doctor session, even one sent while the restarted turn is running", async () => {
    const key = "agent:main:doctor:7";
    const h = harness({
      lists: [[active(key)]],
      transcripts: { [key]: [doctorMessage(7), assistant, recoveryMessage(key, "rec-7"), personMessage("user-turn-1")] },
    });
    expect(await h.stop.onGatewayLaunch()).toEqual({ stopped: [], missed: [] });
    expect(h.aborts()).toEqual([]);
  });

  it("never stops a turn outside a Doctor run: other sessions, other agents, sub sessions, and transcripts that do not hold that Doctor run's message", async () => {
    const recovered = (key) => [doctorMessage(5), recoveryMessage(key, "rec-x")];
    const h = harness({
      lists: [[
        active("agent:main:main"),
        active("agent:ops:doctor:5"),
        active("agent:main:doctor:5:sub"),
        active("agent:main:doctorx:5"),
        active("agent:main:doctor:6"),
        active("agent:main:doctor:8"),
        active("agent:main:doctor:9"),
        { key: "agent:main:doctor:10", hasActiveRun: false },
      ]],
      transcripts: {
        "agent:main:main": recovered("agent:main:main"),
        "agent:ops:doctor:5": recovered("agent:ops:doctor:5"),
        "agent:main:doctor:6": [doctorMessage(5), recoveryMessage("agent:main:doctor:6", "rec-6")],
        "agent:main:doctor:8": [doctorMessage(8), { ...recoveryMessage("agent:main:doctor:8", "rec-8"), provenance: { kind: "internal_system", sourceSessionKey: "agent:main:main", sourceTool: "main_session_restart_recovery" } }],
        "agent:main:doctor:9": [doctorMessage(9), { ...recoveryMessage("agent:main:doctor:9", "rec-9"), provenance: { kind: "inter_session", sourceSessionKey: "agent:main:doctor:9", sourceTool: "sessions_send" } }],
        "agent:main:doctor:10": recovered("agent:main:doctor:10"),
      },
    });
    await h.stop.onGatewayLaunch();
    expect(h.aborts()).toEqual([]);
    expect([...new Set(h.calls.filter((call) => call.method === "sessions.get").map((call) => call.params.key))]).toEqual(["agent:main:doctor:6", "agent:main:doctor:8", "agent:main:doctor:9"]);
  });

  it("never stops a person's turn that recovery resumed in a Doctor session after the Doctor run ended", async () => {
    const key = "agent:main:doctor:7";
    const h = harness({
      lists: [[active(key)]],
      transcripts: { [key]: [doctorMessage(7), assistant, personMessage("person-123"), assistant, recoveryMessage(key, "recov-1")] },
    });
    expect(await h.stop.onGatewayLaunch()).toEqual({ stopped: [], missed: [] });
    expect(h.aborts()).toEqual([]);
    expect(h.stop.hasStopped(key)).toBe(false);
  });

  it("looks past earlier recovery messages to the turn they resume, and remembers the sessions it stopped past the next launch", async () => {
    const key = "agent:main:doctor:6";
    const h = harness({
      lists: [[active(key)]],
      transcripts: { [key]: [doctorMessage(6), recoveryMessage(key, "recov-a"), recoveryMessage(key, "recov-b")] },
    });
    expect(await h.stop.onGatewayLaunch({ generation: 1 })).toEqual({ stopped: ["recov-b"], missed: [] });
    expect(h.stop.hasStopped(key)).toBe(true);
    expect(h.stop.hasStopped("agent:main:doctor:5")).toBe(false);
    await h.stop.onGatewayLaunch({ generation: 2 });
    expect(h.stop.hasStopped(key)).toBe(true);
  });

  it("a new AlphaClaw reads an earlier one's stops back from the real watchdog database", async () => {
    const modulePath = require.resolve("../../lib/server/db/watchdog");
    delete require.cache[modulePath];
    const watchdogDb = require(modulePath);
    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "resumed-turns-events-"));
    try {
      watchdogDb.initWatchdogDb({ rootDir });
      const key = "agent:main:doctor:1";
      const first = createResumedDoctorTurnStop({
        clawCmd: vi.fn(async (command) => {
          const method = /gateway call '?([a-z.]+)'?/.exec(command)?.[1];
          const params = JSON.parse(/--params '(.*)' --json/.exec(command)[1]);
          if (method === "sessions.list") return { ok: true, stdout: JSON.stringify({ sessions: [active(key)] }) };
          if (method === "sessions.get") return { ok: true, stdout: JSON.stringify({ messages: [doctorMessage(1), recoveryMessage(key, "recov-1")] }) };
          return { ok: true, stdout: JSON.stringify({ ok: true, aborted: true, runIds: [params.runId] }) };
        }),
        probeReadiness: async () => ({ ok: true, kind: "ready" }),
        resolveReadyzUrl: () => "http://127.0.0.1:1/readyz",
        insertEvent: watchdogDb.insertWatchdogEvent,
        sleep: async () => {},
        checkOffsetsMs: [0],
        logger: { log: vi.fn() },
      });
      const beforeStop = Date.now() - 1_000;
      await first.onGatewayLaunch();
      const reader = createEventStopReader(watchdogDb.getRecentEvents);
      const stops = reader({ sinceMs: beforeStop });
      expect(stops).toEqual([{ sessionKey: key, stoppedAtMs: expect.any(Number) }]);
      expect(stops[0].stoppedAtMs).toBeGreaterThanOrEqual(beforeStop);
      expect(reader({ sinceMs: Date.now() + 5_000 })).toEqual([]);

      const second = createResumedDoctorTurnStop({ clawCmd: vi.fn(), listStoppedSince: reader });
      const stoppedAt = stops[0].stoppedAtMs;
      expect(second.hasStopped(key, stoppedAt)).toBe(true);
      expect(second.hasStopped(key, stoppedAt + 59_000)).toBe(true);
      expect(second.hasStopped(key, stoppedAt + 120_000)).toBe(false);
      expect(second.hasStopped("agent:main:doctor:2", stoppedAt)).toBe(false);
    } finally {
      watchdogDb.closeWatchdogDb?.();
      fs.rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it("a redeploy minutes after a stop: the next AlphaClaw's wedge sweep neither resumes nor reports the stopped Doctor session, and still reports a later stuck turn there", async () => {
    const { createSessionWedgeSweep } = require("../../lib/server/session-wedge-sweep");
    const key = "agent:main:doctor:1";
    let clock = 1_800_000_000_000;
    const events = [];
    const insertEvent = (event) => events.push({ ...event, createdAt: new Date(clock).toISOString() });
    const listStoppedSince = ({ sinceMs }) => events
      .filter((event) => event.details?.kind === "resumed_turn_stopped" && Date.parse(event.createdAt) >= sinceMs)
      .map((event) => ({ sessionKey: event.details.sessionKey, stoppedAtMs: Date.parse(event.createdAt) }));
    const gatewayFor = (handlers) => vi.fn(async (command) => {
      const method = /gateway call '?([a-z.]+)'?/.exec(command)?.[1];
      const params = JSON.parse(/--params '(.*)' --json/.exec(command)[1]);
      const body = await handlers[method]?.(params);
      return body ? { ok: true, stdout: JSON.stringify(body) } : { ok: false, stdout: "" };
    });
    const ready = async () => ({ ok: true, kind: "ready" });

    // Post-kill boot: the first AlphaClaw stops the Doctor run's restarted turn.
    const first = createResumedDoctorTurnStop({
      clawCmd: gatewayFor({
        "sessions.list": () => ({ sessions: [active(key)] }),
        "sessions.get": () => ({ messages: [doctorMessage(1), recoveryMessage(key, "recov-1")] }),
        "chat.abort": (params) => ({ ok: true, aborted: true, runIds: [params.runId] }),
      }),
      probeReadiness: ready,
      resolveReadyzUrl: () => "http://127.0.0.1:1/readyz",
      insertEvent,
      listStoppedSince,
      sleep: async () => {},
      now: () => clock,
      checkOffsetsMs: [0],
      logger: { log: vi.fn() },
    });
    expect((await first.onGatewayLaunch({ generation: 1 })).stopped).toEqual(["recov-1"]);
    const stoppedAt = clock;

    // Six minutes later a graceful redeploy starts a new AlphaClaw with no memory of that stop.
    clock += 6 * 60_000;
    const second = createResumedDoctorTurnStop({
      clawCmd: gatewayFor({ "sessions.list": () => ({ sessions: [] }) }),
      probeReadiness: ready,
      resolveReadyzUrl: () => "http://127.0.0.1:1/readyz",
      insertEvent,
      listStoppedSince,
      sleep: async () => {},
      now: () => clock,
      checkOffsetsMs: [0],
      logger: { log: vi.fn() },
    });
    await second.onGatewayLaunch({ generation: 1 });
    const sweepRows = (updatedAt) => [{ key, agentId: "main", hasActiveRun: false, startedAt: updatedAt - 1_000, updatedAt }];
    const runSweep = async (rows) => {
      const notify = vi.fn(async () => ({ ok: true }));
      const gateway = gatewayFor({
        "sessions.list": () => ({ sessions: rows }),
      });
      const sweep = createSessionWedgeSweep({
        clawCmd: gateway,
        notify,
        resolveReadyzUrl: () => "http://127.0.0.1:1/readyz",
        probeReadiness: ready,
        sleep: async (ms) => { clock += ms; },
        now: () => clock,
        skipSession: (sessionKey, updatedAtMs) => second.hasStopped(sessionKey, updatedAtMs),
      });
      return { result: await sweep.onGatewayLaunch({ generation: 2, startedAt: clock }), notify };
    };

    const quiet = await runSweep(sweepRows(stoppedAt + 1_000));
    expect(quiet.result).toEqual({ alerted: [] });
    expect(quiet.notify).not.toHaveBeenCalled();

    const later = await runSweep(sweepRows(stoppedAt + 4 * 60_000));
    expect(later.result.alerted).toEqual([key]);
  });

  it("says so when the gateway never got ready", async () => {
    let clock = 0;
    const logger = { log: vi.fn() };
    const stop = createResumedDoctorTurnStop({
      clawCmd: vi.fn(),
      probeReadiness: async () => ({ ok: true, kind: "starting" }),
      resolveReadyzUrl: () => "http://127.0.0.1:1/readyz",
      sleep: async (ms) => { clock += ms; },
      now: () => clock,
      readyTimeoutMs: 10_000,
      logger,
    });
    expect(await stop.onGatewayLaunch()).toEqual({ skipped: "not_ready" });
    expect(logger.log).toHaveBeenCalledWith("[alphaclaw] doctor: the gateway was not ready within 10 s, so no restarted Doctor turn was looked for");
  });

  it("never stops the run AlphaClaw is driving now", async () => {
    const key = "agent:main:doctor:4";
    const h = harness({ activeRunId: 4, lists: [[active(key)]], transcripts: { [key]: [doctorMessage(4), recoveryMessage(key, "rec-4")] } });
    await h.stop.onGatewayLaunch();
    expect(h.aborts()).toEqual([]);
  });

  it("counts a stop only when chat.abort confirms that run, tries again at the next look, and names a turn it never stopped once", async () => {
    const key = "agent:main:doctor:3";
    const replies = [
      "not json",
      { ok: true, aborted: false, runIds: [] },
      { ok: true, aborted: true, runIds: ["someone-else"] },
    ];
    const h = harness({
      lists: [[active(key)]],
      transcripts: { [key]: [doctorMessage(3), recoveryMessage(key, "rec-3")] },
      abortBody: (params, count) => (count <= replies.length ? replies[count - 1] : { ok: true, aborted: false }),
    });
    expect(await h.stop.onGatewayLaunch()).toEqual({ stopped: [], missed: ["rec-3"] });
    expect(h.aborts()).toHaveLength(8);
    expect(h.logger.log.mock.calls.map((call) => call[0])).toEqual(["[alphaclaw] doctor: could not stop the restarted Doctor turn in agent:main:doctor:3 (run rec-3); it may have ended on its own"]);

    const later = harness({
      lists: [[active(key)]],
      transcripts: { [key]: [doctorMessage(3), recoveryMessage(key, "rec-3")] },
      abortBody: (params, count) => (count === 1 ? { ok: true, aborted: false } : { ok: true, aborted: true, runIds: [params.runId] }),
    });
    expect(await later.stop.onGatewayLaunch()).toEqual({ stopped: ["rec-3"], missed: [] });
    expect(later.aborts()).toHaveLength(2);
  });

  it("waits for the gateway to be ready, and a newer launch supersedes the checks of an older one", async () => {
    const h = harness({ ready: [false, false, true], lists: [[]] });
    await h.stop.onGatewayLaunch({ generation: 1 });
    expect(h.probeReadiness).toHaveBeenCalledTimes(3);

    const superseded = harness({ lists: [[]] });
    const first = superseded.stop.onGatewayLaunch({ generation: 1 });
    expect(superseded.stop.onGatewayLaunch({ generation: 1 })).toBe(first);
    const second = superseded.stop.onGatewayLaunch({ generation: 2 });
    expect((await first).skipped).toBe("superseded");
    expect(await second).toEqual({ stopped: [], missed: [] });
  });

  it("stops a Doctor turn OpenClaw 2026.11.5+ resumed after a graceful restart, by its session, since no gateway call names the resumed run", async () => {
    const key = "agent:main:doctor:5";
    const resumeId = "c422b941-9742-47cd-986f-a0b9f7606093";
    const h = harness({
      lists: [[active(key)]],
      transcripts: { [key]: [doctorMessage(5), assistant, restartResumeMessage(resumeId)] },
      abortBody: (params) => (params.runId ? { ok: true, aborted: false, runIds: [] } : { ok: true, aborted: true, runIds: ["094f33b3-c4f9-47b9-bc5c-1fbc502ab121"] }),
    });
    expect(await h.stop.onGatewayLaunch()).toEqual({ stopped: [resumeId], missed: [] });
    expect(h.aborts()).toEqual([{ sessionKey: key }]);
    expect(h.logger.log).toHaveBeenCalledWith("[alphaclaw] doctor: stopped Doctor run 5's turn, which the gateway restarted after a restart cut it off (agent:main:doctor:5, run 094f33b3-c4f9-47b9-bc5c-1fbc502ab121)");
    expect(h.insertEvent).toHaveBeenCalledWith(expect.objectContaining({ details: { kind: "resumed_turn_stopped", sessionKey: key, doctorRunId: 5, runId: "094f33b3-c4f9-47b9-bc5c-1fbc502ab121" } }));
    expect(h.stop.hasStopped(key, Date.now())).toBe(true);

    const person = harness({
      lists: [[active(key)]],
      transcripts: { [key]: [doctorMessage(5), assistant, restartResumeMessage(resumeId), personMessage("user-turn-1")] },
    });
    expect(await person.stop.onGatewayLaunch()).toEqual({ stopped: [], missed: [] });
    expect(person.aborts()).toEqual([]);
    const theirs = harness({
      lists: [[active(key)]],
      transcripts: { [key]: [doctorMessage(5), assistant, personMessage("user-turn-1"), restartResumeMessage(resumeId)] },
    });
    expect(await theirs.stop.onGatewayLaunch()).toEqual({ stopped: [], missed: [] });
    expect(theirs.aborts()).toEqual([]);
    expect(findResumedDoctorTurn([doctorMessage(5), restartResumeMessage(resumeId)], key, 5)).toEqual({ resumeId, runId: "" });
    expect(findResumedDoctorTurn([doctorMessage(5), restartResumeMessage("r0"), restartResumeMessage(resumeId)], key, 5)).toEqual({ resumeId, runId: "" });
    expect(findResumedDoctorTurn([doctorMessage(5), restartResumeMessage("")], key, 5)).toBeNull();
    expect(findResumedDoctorTurn([doctorMessage(4), restartResumeMessage(resumeId)], key, 5)).toBeNull();
  });

  it("finds the restarted run only from the latest user message, after that Doctor run's own message", () => {
    const key = "agent:main:doctor:2";
    expect(findResumedDoctorTurn([doctorMessage(2), recoveryMessage(key, "r")], key, 2)).toEqual({ resumeId: "r", runId: "r" });
    expect(findResumedDoctorTurn([recoveryMessage(key, "r")], key, 2)).toBeNull();
    expect(findResumedDoctorTurn([recoveryMessage(key, "r"), doctorMessage(2)], key, 2)).toBeNull();
    expect(findResumedDoctorTurn([doctorMessage(2), recoveryMessage(key, "doctor-run-2")], key, 2)).toBeNull();
    expect(findResumedDoctorTurn([doctorMessage(2), { ...recoveryMessage(key, "r"), idempotencyKey: "r", __openclaw: { idempotencyKey: "r" } }], key, 2)).toBeNull();
    expect(findResumedDoctorTurn(null, key, 2)).toBeNull();
    expect(findResumedDoctorTurn([doctorMessage(2), personMessage("p"), recoveryMessage(key, "r")], key, 2)).toBeNull();
    expect(findResumedDoctorTurn([doctorMessage(2), recoveryMessage(key, "r0"), recoveryMessage(key, "r")], key, 2)).toEqual({ resumeId: "r", runId: "r" });
    expect(findResumedDoctorTurn([doctorMessage(2), recoveryMessage("agent:main:main", "r0"), recoveryMessage(key, "r")], key, 2)).toBeNull();
  });
});
