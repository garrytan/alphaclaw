// Post-relaunch lost-turn check (ALPH-17 PR 6, rewritten for OpenClaw
// 2026.11.5+ in ALPH-131): a safety net after every gateway launch (an
// AlphaClaw restart, a crash or OOM relaunch, a boot).
//
// OpenClaw 2026.11.5 (openclaw/openclaw#185730) resumes running sessions by
// itself after a graceful stop: shutdown marks every root session with live
// work, and the next gateway gives each one an ordinary "The Gateway
// restarted while you were working" input. It retired sessions.recover, the
// restart tombstones and the recovery log lines this check used to wait on,
// so after a graceful restart there is nothing for AlphaClaw to clear.
//
// A crash, a SIGKILL (the watchdog's or the kernel's out-of-memory kill) or a
// container that dies writes no marker. 2026.11.5 and 2026.11.6 accept that
// as lossy; 2026.11.10 resumes a run the dead process left open when its boot
// record names that process's lifetime, and 2026.12.21 refuses to resume one
// because it did not save who asked. A turn nothing resumed still shows in
// its session row, with no active run now: on an older pin a run that
// started before this launch, never ended (no endedAt) and has no status; on
// 2026.11.10 a run that started before this launch and that its start-up
// resume pass ended as killed (status "killed", endedAt after the launch),
// which it writes for every run the dead process left open, resumed or not.
// A resumed turn has a run that started after the launch. One owner notice per
// launch names those turns, so someone can send a message there to pick the
// work up again. It only reads sessions.list (and chat.history for a row
// that never recorded its run); it never resets a session, never reads
// SQLite and never retries anything.
//
// OpenClaw resumes an agent only once that agent's database is ready, which
// after an unclean stop can be minutes after /readyz answers. A turn it is
// about to resume looks exactly like a lost one until then, so the check reads
// OpenClaw's own log lines and waits for that agent's resume pass to finish
// before it calls anything lost.
const crypto = require("crypto");
const { probeGatewayReadiness } = require("./gateway-readiness");
const { kGatewayRestartReadyTimeoutMs } = require("./constants");
const { sanitizeLabel } = require("./utils/sanitize-label");
const { callGateway } = require("./gateway-call");

const kSettleAfterReadyMs = 90_000;
const kSweepReadyTimeoutMs = Math.max(kGatewayRestartReadyTimeoutMs, 30 * 60 * 1000);
const kReadyPollMs = 5_000;
// A boot has no earlier check in this process to bound the look-back, so it
// reaches back this far; a relaunch reaches back to the launch of the last
// check that read the sessions (a superseded or failed check moves nothing).
const kBootLookbackMs = 6 * 60 * 60 * 1000;
const kListLimit = 200;

const kResumeSummaryPattern = /\bstartup restart resume: (\[.*\])/;
const kResumePendingPatterns = [
  /\bAgent (\S+) resume deferred: agent database unavailable/,
  /\bAgent (\S+) has not completed startup inspection and preparation/,
  /\bagent database startup preparation still running\b.*?\bagentId=(\S+)/,
];
// OpenClaw repeats "still running" every 60 s while an agent is not ready, so
// two missed repeats mean it no longer is.
const kResumePendingStaleMs = 150_000;
// A resumed turn can queue behind others before its session row shows a run.
const kResumedSettleMs = 5 * 60 * 1000;
const kNoSummaryWaitMs = 5 * 60 * 1000;
const kResumeWaitMaxMs = 60 * 60 * 1000;
const kMaxOutputCarry = 4096;

const kWedgeReasons = Object.freeze({
  LOST: "lost",
});

// The turns the last gateway was running when it stopped without marking
// them: started before this launch and after sinceMs, no active run, and
// either never ended with no status, or ended as killed by a launch it
// started before (2026.11.10's start-up resume pass; a turn killed before
// that launch, a user's own stop, stays quiet). The resume pass writes killed
// once, so in a relaunch loop the launch that killed the turn can be an
// earlier one whose check a newer launch superseded: earlierLaunchesMs holds
// those. The killed case needs a gateway AlphaClaw spawned (spawned): when it
// adopted one already running, the launch time is only when it noticed it,
// and a user's stop after that is no restart. A session skip() names (a Doctor session whose
// restarted turn AlphaClaw stopped itself, doctor/resumed-turns.js) is left
// alone.
//
// 2026.11.10 can lose a turn killed moments after it started before the row
// records it: the row then has no startedAt, endedAt or status, and its
// lastInteractionAt is the message's. Those rows are only candidates
// (unstarted); the sweep counts one as lost when chat.history ends on that
// message, with nothing after it.
const classifySessions = ({ rows = [], launchAtMs, sinceMs, skip = () => false, spawned = true, earlierLaunchesMs = [] }) => {
  const lost = [];
  const unstarted = [];
  const killingLaunchesMs = spawned ? [...earlierLaunchesMs, launchAtMs] : earlierLaunchesMs;
  for (const row of rows) {
    if (!row || typeof row.key !== "string" || row.hasActiveRun === true) continue;
    const startedAt = Number(row.startedAt);
    const interactedAt = Number(row.lastInteractionAt);
    const started = row.startedAt != null && Number.isFinite(startedAt);
    const at = started ? startedAt : interactedAt;
    if (!Number.isFinite(at) || at >= launchAtMs || at < sinceMs) continue;
    if (row.status === "killed") {
      if (!killingLaunchesMs.some((launch) => at < launch && launch <= Number(row.endedAt))) continue;
    } else if (row.endedAt != null || row.status != null) continue;
    if (skip(row.key, Number(row.updatedAt))) continue;
    (started ? lost : unstarted).push({ row, reason: kWedgeReasons.LOST });
  }
  return { lost, unstarted };
};

const kUnstartedCheckLimit = 20;

const agentIdOf = (row) => row.agentId || /^agent:([^:]+):/.exec(row.key)?.[1] || "";

// What the running gateway's output says about OpenClaw's own resume pass, per
// agent: last seen waiting for its database, or finished with a summary.
const createResumePassWatch = ({ now }) => {
  let carry = "";
  let lastOutputAtMs = null;
  let lastSummaryAtMs = null;
  const agents = new Map();

  const note = (agentId, fields) => agents.set(agentId, { ...agents.get(agentId), ...fields });

  const observeLine = (line) => {
    const summary = kResumeSummaryPattern.exec(line);
    if (summary) {
      let entries = null;
      try {
        entries = JSON.parse(summary[1]);
      } catch {}
      if (!Array.isArray(entries)) return;
      lastSummaryAtMs = now();
      for (const entry of entries) {
        if (typeof entry?.agentId !== "string") continue;
        note(entry.agentId, { pendingAtMs: null, finishedAtMs: now(), resumed: Number(entry.resumed) || 0 });
      }
      return;
    }
    for (const pattern of kResumePendingPatterns) {
      const match = pattern.exec(line);
      if (match) return note(match[1], { pendingAtMs: now() });
    }
  };

  const observe = (text) => {
    lastOutputAtMs = now();
    const lines = (carry + String(text ?? "")).split("\n");
    carry = lines.pop().slice(-kMaxOutputCarry);
    for (const line of lines) observeLine(line);
  };

  // Lines from the gateway before this launch say nothing about this one.
  const forgetBefore = (launchAtMs) => {
    if (lastOutputAtMs < launchAtMs) lastOutputAtMs = null;
    if (lastSummaryAtMs < launchAtMs) lastSummaryAtMs = null;
    for (const [agentId, state] of agents) {
      if (Math.max(state.pendingAtMs ?? 0, state.finishedAtMs ?? 0) < launchAtMs) agents.delete(agentId);
    }
  };

  // When this agent's turns can be judged: null while OpenClaw is still
  // working on the agent. A gateway whose output AlphaClaw does not see (one
  // it adopted) is judged at once.
  const settledAtMs = (agentId, readyAtMs) => {
    const state = agents.get(agentId);
    if (state?.pendingAtMs != null && now() - state.pendingAtMs <= kResumePendingStaleMs) return null;
    if (state?.finishedAtMs != null) return state.finishedAtMs + (state.resumed > 0 ? kResumedSettleMs : 0);
    if (lastOutputAtMs == null || lastSummaryAtMs != null) return 0;
    return readyAtMs + kNoSummaryWaitMs;
  };

  return { observe, forgetBefore, settledAtMs };
};

const createSessionWedgeSweep = ({
  clawCmd,
  notify = null,
  insertEvent = null,
  resolveReadyzUrl = () => "",
  probeReadiness = probeGatewayReadiness,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms).unref?.()),
  now = () => Date.now(),
  settleAfterReadyMs = kSettleAfterReadyMs,
  readyTimeoutMs = kSweepReadyTimeoutMs,
  skipSession = () => false,
} = {}) => {
  let jobSeq = 0;
  let pendingJob = null;
  let checkedThroughMs = null;
  let uncheckedLaunchesMs = [];
  const alerted = new Set();
  const resumePass = createResumePassWatch({ now });

  const log = (line) => console.log(`[alphaclaw] wedge-sweep ${line}`);
  const record = (status, details) => {
    try {
      insertEvent?.({ eventType: "session_wedge", source: "wedge_sweep", status, details });
    } catch {}
  };

  const readLost = async ({ generation, launchAtMs, sinceMs, spawned, earlierLaunchesMs, isCurrent }) => {
    const { ok, body } = await callGateway(clawCmd, "sessions.list", {
      activeMinutes: Math.ceil(Math.max(0, now() - sinceMs) / 60_000) + 1,
      limit: kListLimit,
      rowMode: "compact",
    });
    if (!isCurrent()) return { skipped: "superseded" };
    if (!ok || !Array.isArray(body?.sessions)) {
      log(`skipped generation=${generation ?? "-"} reason=read_failed`);
      return { skipped: "read_failed" };
    }
    const { lost, unstarted } = classifySessions({ rows: body.sessions, launchAtMs, sinceMs, skip: skipSession, spawned, earlierLaunchesMs });
    for (const candidate of unstarted.slice(0, kUnstartedCheckLimit)) {
      const history = await callGateway(clawCmd, "chat.history", { sessionKey: candidate.row.key, limit: 3 });
      if (!isCurrent()) return { skipped: "superseded" };
      const last = Array.isArray(history.body?.messages) ? history.body.messages.at(-1) : null;
      if (last?.role === "user" && Number(last.timestamp) < launchAtMs) lost.push(candidate);
    }
    return { lost, checked: body.sessions.length };
  };

  const waitForResumePass = async ({ generation, lost, readyAtMs, isCurrent }) => {
    const waiting = () => [...new Set(lost.map(({ row }) => agentIdOf(row)))].filter((agentId) => {
      const settledAtMs = resumePass.settledAtMs(agentId, readyAtMs);
      return settledAtMs == null || now() < settledAtMs;
    });
    if (!waiting().length) return false;
    log(`waiting generation=${generation ?? "-"} candidates=${lost.length} agents=${sanitizeLabel(waiting().join(","), { maxLength: 120 })}`);
    while (isCurrent() && waiting().length && now() - readyAtMs < kResumeWaitMaxMs) await sleep(kReadyPollMs);
    return true;
  };

  const sweep = async ({ generation = null, launchAtMs, sinceMs, spawned = true, earlierLaunchesMs = [], readyAtMs = now(), isCurrent = () => true }) => {
    const read = () => readLost({ generation, launchAtMs, sinceMs, spawned, earlierLaunchesMs, isCurrent });
    let result = await read();
    while (result.lost?.length && (await waitForResumePass({ generation, lost: result.lost, readyAtMs, isCurrent }))) {
      if (!isCurrent()) return { skipped: "superseded" };
      result = await read();
      if (now() - readyAtMs >= kResumeWaitMaxMs) break;
    }
    if (result.skipped) return result;
    const { lost, checked } = result;
    checkedThroughMs = Math.max(checkedThroughMs ?? 0, launchAtMs);
    uncheckedLaunchesMs = uncheckedLaunchesMs.filter((launch) => launch > launchAtMs);
    const turnOf = (row) => `${row.key}|${row.sessionId || ""}|${row.startedAt ?? `i${row.lastInteractionAt}`}`;
    const fresh = lost.filter(({ row }) => !alerted.has(turnOf(row)));
    for (const { row, reason } of fresh) {
      alerted.add(turnOf(row));
      log(`alerted session=${sanitizeLabel(row.key, { maxLength: 120 })} reason=${reason} generation=${generation ?? "-"}`);
      record("alerted", { sessionKey: row.key, agentId: row.agentId || null, reason, generation });
    }
    if (fresh.length && typeof notify === "function") {
      const lines = fresh.map(({ row }) => `• ${sanitizeLabel(row.displayName || row.label || row.key, { maxLength: 80 })}`);
      try {
        await notify(
          [
            "🐺 *AlphaClaw Watchdog*",
            `⚠️ The last restart cut off work in ${fresh.length === 1 ? "this conversation" : `these ${fresh.length} conversations`}, and OpenClaw has not picked it up again:`,
            ...lines,
            "AlphaClaw did not run it again, because part of it may already be done. Check that first, then send your last message there again, or reply “continue”.",
          ].join("\n"),
          // The id names the lost turns themselves: the launch generation
          // restarts at 0 in every AlphaClaw process, and the outbox drops a
          // delivered id, so a later boot's notice must not reuse one. The
          // same turns found again after an AlphaClaw restart keep their id
          // and are told once.
          { eventType: "session_wedge", id: `session-lost-${crypto.createHash("sha256").update(fresh.map(({ row }) => turnOf(row)).sort().join("\n")).digest("hex").slice(0, 16)}` },
        );
      } catch {}
    }
    log(`done generation=${generation ?? "-"} checked=${checked} lost=${fresh.length}`);
    return { alerted: fresh.map(({ row }) => row.key) };
  };

  // Every launch (restart, crash relaunch, boot) schedules one check once the
  // new gateway is ready and has had time to resume marked work. A newer
  // launch supersedes a pending one. A managed cold restart notifies its
  // launch twice (the "listening" line, then /readyz ready): the second
  // notice for a generation already pending joins that check. The spawned
  // launches whose check has not read the sessions yet stay listed, so a
  // turn an earlier launch killed is still found by a later check.
  // A spawned gateway's launch is its spawn (launchedAt): 2026.11.10's resume
  // pass can write killed before the "listening" line that stamps startedAt.
  const onGatewayLaunch = ({ generation = null, startedAt = null, launchedAt = null, supervision = "managed" } = {}) => {
    const spawned = supervision === "managed";
    if (generation != null && pendingJob?.seq === jobSeq && pendingJob.generation === generation) {
      return pendingJob.promise;
    }
    const seq = ++jobSeq;
    const isCurrent = () => seq === jobSeq;
    const launchAtMs = [spawned ? launchedAt : null, startedAt].filter((value) => value != null).map(Number).find(Number.isFinite) ?? now();
    const sinceMs = checkedThroughMs ?? launchAtMs - kBootLookbackMs;
    const earlierLaunchesMs = uncheckedLaunchesMs.filter((launch) => launch < launchAtMs);
    if (spawned) uncheckedLaunchesMs = [...earlierLaunchesMs, launchAtMs].slice(-32);
    resumePass.forgetBefore(launchAtMs);
    const promise = (async () => {
      const deadline = now() + readyTimeoutMs;
      for (;;) {
        if (!isCurrent()) return { skipped: "superseded" };
        const observation = await probeReadiness({ url: resolveReadyzUrl() }).catch(() => null);
        if (observation?.ok && observation.kind === "ready") break;
        if (now() >= deadline) {
          log(`skipped generation=${generation ?? "-"} reason=not_ready`);
          return { skipped: "not_ready" };
        }
        await sleep(kReadyPollMs);
      }
      const readyAtMs = now();
      await sleep(settleAfterReadyMs);
      if (!isCurrent()) return { skipped: "superseded" };
      return sweep({ generation, launchAtMs, sinceMs, spawned, earlierLaunchesMs, readyAtMs, isCurrent });
    })().catch((error) => {
      log(`failed generation=${generation ?? "-"} error=${sanitizeLabel(error?.message || error, { maxLength: 160 })}`);
      return { skipped: "error" };
    });
    pendingJob = { seq, generation, promise };
    return promise;
  };

  return { onGatewayLaunch, observeGatewayOutput: resumePass.observe, sweep };
};

module.exports = { createSessionWedgeSweep, classifySessions, kWedgeReasons };
