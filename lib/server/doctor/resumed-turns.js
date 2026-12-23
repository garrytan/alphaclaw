const { callGateway } = require("../gateway-call");
const { kGatewayRestartReadyTimeoutMs } = require("../constants");

// A Doctor run is one agent turn in agent:main:doctor:<runId>, sent with the
// idempotency key doctor-run-<runId> by an `openclaw gateway call agent` that
// AlphaClaw waits on. When AlphaClaw or the gateway restarts mid-run (a
// deploy, a crash, Render replacing the instance), the run is marked failed
// and nobody waits on that turn any more, but OpenClaw's restart recovery
// starts it again a few seconds after the new gateway is ready, after a
// SIGKILL too ("started interrupted main session: agent:main:doctor:N").
//
// So after every gateway launch, once it is ready, this stops the resumed
// turn, and only that turn. On OpenClaw 2026.10.9 the resume is a new run
// whose user message carries provenance { kind: "internal_system",
// sourceTool: "main_session_restart_recovery", sourceSessionKey: <key> } and
// the idempotency key "<recovery run id>:user". On 2026.11.5+ (a graceful
// restart only; a SIGKILL resumes nothing) the message carries provenance
// { kind: "internal_system", sourceTool: "restart" } and a bare idempotency
// key of its own that is not the run's id, and no gateway call names the
// resumed run's id before it ends. A turn counts as a resumed Doctor run only
// when that message is the session's latest user message and the user
// message it resumes (the last one before it that is not itself a recovery
// message) is the Doctor run's own (doctor-run-<runId>:user). A person's turn
// in the session after the Doctor run that a restart cut off and recovery
// resumes is theirs, and is never stopped. On 2026.10.9 chat.abort names that
// exact run id, so a person's own turn in the session is never stopped,
// whenever it starts. On 2026.11.5+ it names only the session, which stops
// every run active there, right after the read that found the resume as the
// session's latest user message.
// The run AlphaClaw is driving now is skipped. The post-restart session
// sweep skips a session this stopped (hasStopped), so it does not resume it
// or report it stuck. A stop is remembered past the launch that made it, and
// past this process through its resumed_turn_stopped watchdog event (a
// redeploy restarts AlphaClaw), and it covers the session only while the
// session has not changed since. Recovery starts about 4-5 s
// after ready, so it looks again over the first five minutes, but only when a
// Doctor run was cut off lately (mayHaveCutOffRun): each look starts an
// OpenClaw CLI while the box is busiest. sessions.list,
// sessions.get and chat.abort are the only calls; it never reads OpenClaw's
// files or databases.

const kDoctorSessionKeyPattern = /^agent:main:doctor:(\d+)$/;
const kRecoverySourceTool = "main_session_restart_recovery";
const kRestartResumeSourceTool = "restart";
const kCheckOffsetsMs = Object.freeze([0, 5_000, 10_000, 20_000, 45_000, 90_000, 180_000, 300_000]);
const kReadyPollMs = 2_000;
const kListLimit = 200;
const kTranscriptLimit = 500;
// OpenClaw stamps the session's updatedAt when the aborted run ends, around
// the moment chat.abort returns.
const kStopMatchSlackMs = 60_000;
const kStopMemoryMs = 60 * 60_000;

// A run that never completed and was still open within the last hour may have
// left a turn behind. An unreadable run list counts as one.
const kCutOffRunWindowMs = 60 * 60_000;
const createCutOffRunCheck = ({ listRuns, now = Date.now }) => () => {
  try {
    return listRuns().some(
      (run) => run.status !== "completed" && now() - Date.parse(run.completedAt || run.startedAt || "") <= kCutOffRunWindowMs,
    );
  } catch {
    return true;
  }
};

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms).unref?.());

const idempotencyKeyOf = (message) => {
  const key = message?.__openclaw?.idempotencyKey ?? message?.idempotencyKey;
  return typeof key === "string" ? key : "";
};

const userIdempotencyKey = (message) => {
  const key = idempotencyKeyOf(message);
  return key.endsWith(":user") ? key.slice(0, -":user".length) : "";
};

const isRestartResumeMessage = (message) =>
  message?.provenance?.kind === "internal_system" && message.provenance.sourceTool === kRestartResumeSourceTool;

const isRecoveryMessage = (message, sessionKey) =>
  isRestartResumeMessage(message) ||
  (message?.provenance?.kind === "internal_system" &&
    message.provenance.sourceTool === kRecoverySourceTool &&
    message.provenance.sourceSessionKey === sessionKey);

// The resumed Doctor turn in this transcript, or null: resumeId names the
// resume (its message's id), runId the run to abort ("" on 2026.11.5+, where
// the session's active run is aborted instead).
const findResumedDoctorTurn = (messages, sessionKey, runId) => {
  const userMessages = (Array.isArray(messages) ? messages : []).filter((message) => message?.role === "user");
  const latest = userMessages[userMessages.length - 1];
  if (!isRecoveryMessage(latest, sessionKey)) return null;
  const restartResume = isRestartResumeMessage(latest);
  const resumeId = restartResume ? idempotencyKeyOf(latest) : userIdempotencyKey(latest);
  const doctorKey = `doctor-run-${runId}`;
  if (!resumeId || resumeId === doctorKey) return null;
  const resumed = userMessages.slice(0, -1).reverse().find((message) => !isRecoveryMessage(message, sessionKey));
  if (userIdempotencyKey(resumed) !== doctorKey) return null;
  return { resumeId, runId: restartResume ? "" : resumeId };
};

const createResumedDoctorTurnStop = ({
  clawCmd,
  getActiveRunId = () => 0,
  mayHaveCutOffRun = () => true,
  probeReadiness,
  resolveReadyzUrl,
  insertEvent = null,
  listStoppedSince = () => [],
  sleep = defaultSleep,
  now = Date.now,
  checkOffsetsMs = kCheckOffsetsMs,
  readyTimeoutMs = kGatewayRestartReadyTimeoutMs,
  logger = console,
} = {}) => {
  let jobSeq = 0;
  let pending = null;
  const stoppedAtByKey = new Map();

  const stopResumedTurns = async (stopped, missed) => {
    const { ok, body } = await callGateway(clawCmd, "sessions.list", { activeOnly: true, limit: kListLimit, rowMode: "compact" });
    if (!ok || !Array.isArray(body?.sessions)) return;
    for (const row of body.sessions) {
      const key = typeof row?.key === "string" ? row.key : "";
      const runId = Number(kDoctorSessionKeyPattern.exec(key)?.[1] || 0);
      if (row?.hasActiveRun !== true || !runId || runId === Number(getActiveRunId() || 0)) continue;
      const transcript = await callGateway(clawCmd, "sessions.get", { key, limit: kTranscriptLimit });
      if (!transcript.ok) continue;
      const turn = findResumedDoctorTurn(transcript.body?.messages, key, runId);
      if (!turn || stopped.has(turn.resumeId)) continue;
      const result = await callGateway(clawCmd, "chat.abort", turn.runId ? { sessionKey: key, runId: turn.runId } : { sessionKey: key });
      const runIds = Array.isArray(result.body?.runIds) ? result.body.runIds : null;
      const aborted = result.ok && result.body?.aborted === true && (!turn.runId || !runIds || runIds.includes(turn.runId));
      if (!aborted) {
        missed.set(turn.resumeId, key);
        continue;
      }
      stopped.add(turn.resumeId);
      const recoveryRunId = turn.runId || runIds?.join(",") || turn.resumeId;
      const stoppedAtMs = now();
      for (const [knownKey, atMs] of stoppedAtByKey) if (stoppedAtMs - atMs > kStopMemoryMs) stoppedAtByKey.delete(knownKey);
      stoppedAtByKey.set(key, stoppedAtMs);
      missed.delete(turn.resumeId);
      logger.log?.(`[alphaclaw] doctor: stopped Doctor run ${runId}'s turn, which the gateway restarted after a restart cut it off (${key}, run ${recoveryRunId})`);
      try {
        insertEvent?.({ eventType: "doctor", source: "doctor", status: "ok", details: { kind: "resumed_turn_stopped", sessionKey: key, doctorRunId: runId, runId: recoveryRunId } });
      } catch {}
    }
  };

  // Called on every launch notice; a second notice for the same generation
  // (listening, then ready) joins the pending job.
  const onGatewayLaunch = ({ generation = null } = {}) => {
    if (generation != null && pending?.generation === generation) return pending.promise;
    if (!mayHaveCutOffRun()) {
      jobSeq += 1;
      pending = { generation, promise: Promise.resolve({ skipped: "no_cut_off_run" }) };
      return pending.promise;
    }
    const seq = ++jobSeq;
    const isCurrent = () => seq === jobSeq;
    const promise = (async () => {
      const deadline = now() + readyTimeoutMs;
      for (;;) {
        if (!isCurrent()) return { skipped: "superseded" };
        const observation = await probeReadiness({ url: resolveReadyzUrl() }).catch(() => null);
        if (observation?.ok && observation.kind === "ready") break;
        if (now() >= deadline) {
          logger.log?.(`[alphaclaw] doctor: the gateway was not ready within ${Math.round(readyTimeoutMs / 1000)} s, so no restarted Doctor turn was looked for`);
          return { skipped: "not_ready" };
        }
        await sleep(kReadyPollMs);
      }
      const stopped = new Set();
      const missed = new Map();
      let waitedMs = 0;
      for (const offsetMs of checkOffsetsMs) {
        await sleep(Math.max(0, offsetMs - waitedMs));
        waitedMs = offsetMs;
        if (!isCurrent()) return { skipped: "superseded", stopped: [...stopped] };
        await stopResumedTurns(stopped, missed).catch(() => {});
      }
      for (const [runId, key] of missed) {
        logger.log?.(`[alphaclaw] doctor: could not stop the restarted Doctor turn in ${key} (run ${runId}); it may have ended on its own`);
      }
      return { stopped: [...stopped], missed: [...missed.keys()] };
    })();
    pending = { generation, promise };
    return promise;
  };

  // True when this stop stopped a turn in the session no earlier than the
  // session's last change (updatedAtMs), here or in an earlier process.
  const hasStopped = (sessionKey, updatedAtMs) => {
    const floorMs = (Number.isFinite(updatedAtMs) ? updatedAtMs : now()) - kStopMatchSlackMs;
    if ((stoppedAtByKey.get(sessionKey) ?? -Infinity) >= floorMs) return true;
    try {
      return listStoppedSince({ sinceMs: floorMs }).some((stop) => stop?.sessionKey === sessionKey && stop.stoppedAtMs >= floorMs);
    } catch {
      return false;
    }
  };

  return { onGatewayLaunch, hasStopped };
};

// The stops earlier AlphaClaw processes recorded, read back from the watchdog
// events their insertEvent wrote (getRecentEvents from db/watchdog).
const createEventStopReader = (getRecentEvents) => ({ sinceMs }) =>
  getRecentEvents({ eventTypes: ["doctor"], sources: ["doctor"], includeRoutine: true, since: new Date(sinceMs).toISOString(), limit: 200 })
    .events.filter((event) => event.details?.kind === "resumed_turn_stopped")
    .map((event) => ({ sessionKey: event.details.sessionKey, stoppedAtMs: Date.parse(event.createdAt) }));

module.exports = { createResumedDoctorTurnStop, createCutOffRunCheck, createEventStopReader, findResumedDoctorTurn };
