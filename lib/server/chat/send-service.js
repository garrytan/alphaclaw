// Browser-frame handlers + gateway-event routing for the chat bridge.
//
// Lifecycle contract (D7/D8/D9):
//   - ONE active browser run per session; a second send gets `session_busy`
//     (retryable) and queues client-side.
//   - Every terminal path funnels through finalizeAndEmit — the atomic
//     registry.finalize decides the single winner, which emits the ONE
//     terminal frame and writes the durable store row. A run that STARTED
//     terminates with a `done`; a record that never started settles with a
//     `send-failed` (v2) or plain error frame (legacy bundle).
//   - Ambiguous outcomes are UNKNOWN: an RPC failure after the chat.send
//     frame reached the gateway socket (rpcWritten) finalizes as `unknown`,
//     never as a retryable failure — the gateway may have accepted it.
const crypto = require("node:crypto");
const {
  validateMessageFrame,
  isValidId,
  isValidOptionalId,
  kMaxLiveRecordsPerBrowser,
  kStopConfirmTimeoutMs,
  kRunStallMs,
  kMaxLiveRecordsGlobal,
  kTerminalStatuses,
} = require("./protocol");
const { classifyError, toStoredErrorText } = require("./errors");
const {
  collectTextFromUnknownShape,
  extractToolCallFromUnknownShape,
  extractToolResultFromUnknownShape,
} = require("./history");
const { kGatewayReqTimeoutMs } = require("./gateway-client");

const resolveRunIdFromPayload = (payload = {}) =>
  String(
    payload?.runId ||
      payload?.run?.id ||
      payload?.data?.runId ||
      payload?.data?.run?.id ||
      payload?.meta?.runId ||
      "",
  ).trim();

const resolveSessionKeyFromPayload = (payload = {}) =>
  String(
    payload?.sessionKey ||
      payload?.session?.key ||
      payload?.data?.sessionKey ||
      payload?.data?.session?.key ||
      payload?.meta?.sessionKey ||
      "",
  ).trim();

const kInterruptedDisconnectDetail =
  "Connection to the agent was lost — the agent may have kept working.";
// Copy derives from the ACTUAL stall threshold so a timing override can
// never desynchronize the user-facing wording from the behavior.
const stallDetailFor = (stallMs) =>
  `No output for ${Math.max(1, Math.round(stallMs / 60000))}+ minutes — the run may still be executing.`;
const kUnknownOutcomeMessage =
  "This message may have been sent — check the transcript before retrying.";

const createSendService = ({
  registry,
  requestGateway,
  store,
  sendJson,
  sendStream,
  sendControl,
  insertWatchdogEvent = null,
  now = () => Date.now(),
  log = (line) => console.log(line),
  // Events no browser run claims (foreign runs) go to session watching.
  onUnroutedEvent = () => {},
  // async (sessionKey) → { readOnly, message } from the session list (d6). A
  // read-only session (Telegram, relay) is refused before chat.send.
  getSessionPolicy = () => null,
  // Timing overrides exist for tests only (short real-time waits instead of
  // fake-timer gymnastics against live sockets); production uses the
  // protocol.js constants.
  stopConfirmMs = kStopConfirmTimeoutMs,
  stallMs = kRunStallMs,
}) => {
  const logTransition = (record, transition, extra = "") => {
    log(
      `[alphaclaw] chat-run ${record.clientMsgId} ${record.runId || "-"} ${record.sessionKey} ${transition}${extra ? ` ${extra}` : ""}`,
    );
  };

  const sendSendFailure = (
    ws,
    { legacy, clientMsgId, sessionKey, messageId },
    classified,
  ) => {
    if (legacy) {
      // Old bundles only understand plain error frames.
      sendJson(ws, {
        type: "error",
        message: classified.message,
        messageId,
        ...(sessionKey ? { sessionKey } : {}),
      });
      return;
    }
    sendJson(ws, {
      type: "send-failed",
      clientMsgId,
      sessionKey,
      code: classified.code,
      retryable: classified.retryable === true,
      notSubmitted: classified.notSubmitted === true,
      message: classified.message,
    });
  };

  /**
   * The single terminal path (D8). Returns true when this caller won the
   * finalize race — the winner writes the store row and emits exactly one
   * terminal frame: `done` for started runs (and stop terminals), a
   * send-failed / legacy error frame for records that never started.
   */
  const finalizeAndEmit = (
    record,
    reason,
    confidence,
    {
      detail = "",
      errorCode = "",
      stopConfirmed = null,
      legacyErrorMessage = "",
      retryable = false,
      storeStatus = "",
      notSubmitted = false,
    } = {},
  ) => {
    if (!registry.finalize(record)) return false;
    const status = storeStatus || (reason === "complete" ? "done" : reason);
    logTransition(record, `terminal:${status}`, `(${confidence})`);
    try {
      store.markTerminal({
      sessionKey: record.sessionKey,
      clientMsgId: record.clientMsgId,
      status,
      confidence,
      stopConfirmed,
      errorCode,
      error: detail,
      lastSeq: record.lastSeq,
      messageId: record.messageId,
      runId: record.runId,
      notSubmitted,
      });
    } catch {
      // The durable claim remains ambiguous. Never tell the browser that it
      // is safe to retry if the non-submission proof failed to reach disk.
      if (!record.runId) {
        errorCode = "unknown_outcome";
        detail = kUnknownOutcomeMessage;
        retryable = false;
      }
      notSubmitted = false;
      logTransition(record, "terminal:persistence-failed");
    }
    if (legacyErrorMessage) {
      // Old-bundle compat: chat-error events used to surface as a plain error
      // frame; keep that alongside the structured terminal.
      sendControl(record, {
        type: "error",
        message: legacyErrorMessage,
        messageId: record.messageId,
        sessionKey: record.sessionKey,
      });
    }
    const emitDone = Boolean(record.runId) || reason === "stopped";
    if (emitDone) {
      sendStream(record, {
        type: "done",
        sessionKey: record.sessionKey,
        ...(record.runId ? { runId: record.runId } : {}),
        messageId: record.messageId,
        reason,
        confidence,
        ...(reason === "stopped" ? { stopped: true } : {}),
        ...(detail ? { detail } : {}),
      });
    } else {
      // Never-started record: the outbox item settles via a failure frame,
      // fanned to every attached socket (unknown ids no-op in other tabs).
      for (const ws of record.sockets) {
        sendSendFailure(
          ws,
          {
            legacy: record.legacy === true && !legacyErrorMessage,
            clientMsgId: record.clientMsgId,
            sessionKey: record.sessionKey,
            messageId: record.messageId,
          },
          {
            code: errorCode || "run_failed",
            retryable,
            notSubmitted,
            message: detail || "Something went wrong. Please try again.",
          },
        );
      }
    }
    return true;
  };

  const replayTerminalFromRow = (ws, row) => {
    const status = String(row?.status || "");
    if (!row.runId && (status === "error" || status === "unknown")) {
      sendJson(ws, {
        type: "send-failed",
        clientMsgId: row.clientMsgId,
        sessionKey: row.sessionKey,
        code:
          status === "unknown" ? "unknown_outcome" : row.errorCode || "run_failed",
        retryable: false,
        notSubmitted: false,
        message:
          status === "unknown"
            ? kUnknownOutcomeMessage
            : row.error || "The previous attempt for this message failed.",
      });
      return;
    }
    sendJson(ws, {
      type: "done",
      sessionKey: row.sessionKey,
      ...(row.runId ? { runId: row.runId } : {}),
      messageId: row.messageId || "",
      reason: status === "done" ? "complete" : status,
      confidence: row.confidence || "confirmed",
      ...(row.error ? { detail: row.error } : {}),
      ...(status === "stopped" ? { stopped: true } : {}),
      seq: Number(row.lastSeq) || 0,
    });
  };

  const abortSession = (sessionKey, runId = "") =>
    requestGateway(
      "chat.abort",
      runId ? { sessionKey, runId } : { sessionKey },
      kGatewayReqTimeoutMs,
    );

  const isSocketClosed = (socket) =>
    Boolean(socket && typeof socket.readyState === "number" && socket.readyState !== 1);

  // Pre-admission sends currently awaiting cold sessions.list policy lookup.
  // Tracking them per session lets handleStop cancel them before store.claimSend
  // or chat.send can run, and lets reconnect retries join an in-flight admission.
  const pendingAdmissionsBySession = new Map();

  const registerPendingAdmission = (admission) => {
    let set = pendingAdmissionsBySession.get(admission.sessionKey);
    if (!set) {
      set = new Set();
      pendingAdmissionsBySession.set(admission.sessionKey, set);
    }
    set.add(admission);
    return admission;
  };

  const removePendingAdmission = (admission) => {
    const set = pendingAdmissionsBySession.get(admission.sessionKey);
    if (!set) return;
    set.delete(admission);
    if (set.size === 0) pendingAdmissionsBySession.delete(admission.sessionKey);
  };

  const findPendingAdmission = (sessionKey, clientMsgId) => {
    const set = pendingAdmissionsBySession.get(sessionKey);
    if (!set) return null;
    for (const admission of set) {
      if (!admission.legacy && !admission.stopped && admission.clientMsgId === clientMsgId) {
        return admission;
      }
    }
    return null;
  };

  const resolvePendingStopOutcome = (admission) => {
    const { sessionKey, clientMsgId } = admission;
    const unknownOutcome = {
      code: "unknown_outcome",
      retryable: false,
      notSubmitted: false,
      message: kUnknownOutcomeMessage,
    };
    if (registry.getByKey(sessionKey, clientMsgId)) return unknownOutcome;
    let row = null;
    try {
      row = store.findRun({ sessionKey, clientMsgId });
    } catch {
      return unknownOutcome;
    }
    if (row) {
      if (row.status === "error" && row.submissionState === "not_submitted") {
        let revoked = false;
        try {
          revoked =
            typeof store.revokeNotSubmittedRetry === "function" &&
            store.revokeNotSubmittedRetry({ sessionKey, clientMsgId }) === true;
        } catch {
          revoked = false;
        }
        if (!revoked) return unknownOutcome;
        return {
          code: "stopped",
          retryable: false,
          notSubmitted: true,
          message: "Stopped before the message was sent.",
        };
      }
      if (!admission.legacy && kTerminalStatuses.includes(row.status)) {
        return { replayRow: row };
      }
      return unknownOutcome;
    }
    if (admission.retry !== true) {
      return {
        code: "stopped",
        retryable: false,
        notSubmitted: true,
        message: "Stopped before the message was sent.",
      };
    }
    return unknownOutcome;
  };

  const cancelPendingAdmissions = (sessionKey) => {
    const set = pendingAdmissionsBySession.get(sessionKey);
    if (!set || set.size === 0) return null;
    pendingAdmissionsBySession.delete(sessionKey);
    const notifiedSockets = new Set();
    const notifiedBySocket = new Map();
    for (const admission of set) {
      admission.stopped = true;
      admission.settled = true;
      const outcome = resolvePendingStopOutcome(admission);
      for (const targetWs of admission.sockets) {
        notifiedSockets.add(targetWs);
        let seen = notifiedBySocket.get(targetWs);
        if (!seen) {
          seen = new Set();
          notifiedBySocket.set(targetWs, seen);
        }
        const dedupeKey = admission.legacy ? admission.messageId : admission.clientMsgId;
        if (seen.has(dedupeKey)) continue;
        seen.add(dedupeKey);
        if (outcome.replayRow) {
          const { clientMsgId } = admission;
          sendJson(targetWs, {
            type: "ack",
            clientMsgId,
            sessionKey,
          });
          replayTerminalFromRow(targetWs, outcome.replayRow);
        } else {
          sendSendFailure(targetWs, admission, outcome);
        }
      }
      admission.resolveDone();
    }
    return notifiedSockets;
  };

  const armStopConfirmTimer = (record) => {
    if (record.stopConfirmTimer || record.finalized) return;
    record.stopConfirmTimer = setTimeout(() => {
      record.stopConfirmTimer = null;
      // Abort RPC succeeded but no lifecycle:end arrived — terminal, honestly
      // unconfirmed (stop_confirmed=0).
      finalizeAndEmit(record, "stopped", "unconfirmed", { stopConfirmed: 0 });
    }, stopConfirmMs);
    if (typeof record.stopConfirmTimer?.unref === "function") {
      record.stopConfirmTimer.unref();
    }
  };

  const performAbort = async (record) => {
    try {
      await abortSession(record.sessionKey);
    } catch (err) {
      const classified = classifyError(err);
      // A lifecycle end that won the race already emitted the terminal — the
      // late abort failure is swallowed (never mutate a finalized record).
      if (record.finalized) return;
      record.state = record.runId ? "running" : "pending";
      record.stopRequested = false;
      sendControl(record, {
        type: "stop-failed",
        sessionKey: record.sessionKey,
        ...(record.runId ? { runId: record.runId } : {}),
        code: classified.code,
        message: "Couldn't stop the run — try again.",
      });
      return;
    }
    if (record.finalized) return;
    armStopConfirmTimer(record);
  };

  const handleMessage = async ({ ws, payload }) => {
    const legacy = !payload?.clientMsgId;
    const messageId = crypto.randomUUID();
    const sessionKey = String(payload?.sessionKey || "").trim();
    const validation = validateMessageFrame(payload);
    if (!validation.ok) {
      sendSendFailure(
        ws,
        {
          legacy,
          clientMsgId: String(payload?.clientMsgId || ""),
          sessionKey,
          messageId,
        },
        {
          code: validation.code || "protocol_invalid",
          retryable: false,
          notSubmitted: true,
          message: validation.message,
        },
      );
      return;
    }
    const content = String(payload?.content || "").trim();
    const clientMsgId = String(payload?.clientMsgId || "") || crypto.randomUUID();
    let joinedPending = false;
    if (!legacy) {
      const inflightPending = findPendingAdmission(sessionKey, clientMsgId);
      if (inflightPending) {
        joinedPending = true;
        inflightPending.sockets.add(ws);
        await inflightPending.done;
        if (inflightPending.stopped) return;
        if (inflightPending.claimed) {
          sendJson(ws, { type: "ack", clientMsgId, sessionKey });
          return;
        }
        if (inflightPending.policyError) throw inflightPending.policyError;
        if (inflightPending.earlyFailure) {
          if (inflightPending.busyRecord) {
            registry.attachSocket(inflightPending.busyRecord, ws);
          }
          sendSendFailure(
            ws,
            { legacy, clientMsgId, sessionKey, messageId },
            inflightPending.earlyFailure,
          );
          return;
        }
      }
    }

    // A retry of a message already submitted (or a retry with no durable
    // non-submission proof) settles through dedupe/unknown_outcome below,
    // never as a fresh read-only refusal claiming it was not sent.
    const previouslySubmitted = () => {
      try {
        if (registry.getByKey(sessionKey, clientMsgId)) return true;
        const row = store.findRun({ sessionKey, clientMsgId });
        if (!row) return payload.retry === true;
        return !(row.status === "error" && row.submissionState === "not_submitted");
      } catch {
        return true;
      }
    };
    let activePendingAdmission = null;
    const settlePendingAdmission = (outcome = {}) => {
      if (!activePendingAdmission || activePendingAdmission.settled) return;
      activePendingAdmission.settled = true;
      if (outcome.claimed) activePendingAdmission.claimed = true;
      if (outcome.policyError) activePendingAdmission.policyError = outcome.policyError;
      if (outcome.earlyFailure) activePendingAdmission.earlyFailure = outcome.earlyFailure;
      if (outcome.busyRecord) activePendingAdmission.busyRecord = outcome.busyRecord;
      removePendingAdmission(activePendingAdmission);
      activePendingAdmission.resolveDone();
    };
    let record = null;
    try {
      let policy = null;
      if (!joinedPending && !previouslySubmitted()) {
        let resolveDone = () => {};
        const done = new Promise((resolve) => {
          resolveDone = resolve;
        });
        activePendingAdmission = registerPendingAdmission({
          ws,
          sockets: new Set([ws]),
          legacy,
          clientMsgId,
          sessionKey,
          messageId,
          retry: payload.retry === true,
          stopped: false,
          settled: false,
          claimed: false,
          done,
          resolveDone,
        });
        try {
          policy = await getSessionPolicy(sessionKey);
        } catch (err) {
          if (activePendingAdmission.stopped) return;
          settlePendingAdmission({ policyError: err });
          throw err;
        } finally {
          removePendingAdmission(activePendingAdmission);
        }
        if (activePendingAdmission.stopped) return;
      }
      if (policy?.readOnly) {
        const failure = {
          code: "read_only_session",
          retryable: false,
          notSubmitted: true,
          message: policy.message || "This conversation is read-only here.",
        };
        sendSendFailure(ws, { legacy, clientMsgId, sessionKey, messageId }, failure);
        settlePendingAdmission({ earlyFailure: failure });
        return;
      }

      // Dedupe (D4): a live record re-acks (and re-announces the run); a retained
      // TERMINAL row re-acks AND replays the stored terminal so a retried
      // outbox item always settles — never a second chat.send.
      const existing = registry.getByKey(sessionKey, clientMsgId);
      if (existing) {
        // A retry from a fresh socket (another tab / post-reconnect) wants the
        // live stream too. A socket that is NEW to this record has seen none of
        // the run's output — replay the buffer (resume semantics), or it renders
        // an empty bubble until the run ends and history refreshes. An
        // already-attached socket just gets a re-announce; its cursor must not
        // regress, so the synthetic started carries the run's current seq.
        const isNewSocket = !existing.sockets.has(ws);
        registry.attachSocket(existing, ws);
        sendJson(ws, { type: "ack", clientMsgId, sessionKey });
        if (existing.runId) {
          if (isNewSocket && existing.replay.length) {
            for (const entry of existing.replay) sendJson(ws, entry.framed);
            if (existing.replayGap) sendJson(ws, { type: "desync", sessionKey });
          } else {
            sendJson(ws, {
              type: "started",
              clientMsgId,
              sessionKey,
              runId: existing.runId,
              messageId: existing.messageId,
              seq: existing.lastSeq || 1,
            });
          }
        }
        return;
      }
      const makeAdmissionFailure = (code, notSubmitted = false) => ({
        code,
        notSubmitted,
        retryable: notSubmitted,
        message: code === "unknown_outcome" ? kUnknownOutcomeMessage :
          code === "too_many_pending" ? "Too many chat runs are pending. Try again after a run finishes." :
          "Chat storage is unavailable. This message was not sent. Try again shortly.",
      });
      const failAdmission = (code, notSubmitted = false, propagate = false) => {
        const failure = makeAdmissionFailure(code, notSubmitted);
        sendSendFailure(ws, { legacy, clientMsgId, sessionKey, messageId }, failure);
        if (propagate) settlePendingAdmission({ earlyFailure: failure });
      };
      const replayOrUnknown = (row) => {
        if (row && kTerminalStatuses.includes(row.status)) {
          sendJson(ws, { type: "ack", clientMsgId, sessionKey });
          replayTerminalFromRow(ws, row);
        } else failAdmission("unknown_outcome");
      };
      let previous;
      try {
        previous = store.findRun({ sessionKey, clientMsgId });
      } catch {
        failAdmission("unknown_outcome");
        return;
      }
      const safelyRejected = previous?.status === "error" && previous.submissionState === "not_submitted";
      if (previous && !safelyRejected) {
        replayOrUnknown(previous);
        return;
      }
      if (!previous && payload.retry === true) {
        failAdmission("unknown_outcome");
        return;
      }

      // One active run per session (D7): attribution stays unambiguous and a
      // session-scoped chat.abort is effectively run-scoped for browser traffic.
      const activeRecord = registry.getActiveForSession(sessionKey);
      if (activeRecord) {
        // Attach the waiting sender to the active run: it sees the live stream
        // AND the run's terminal — so an interrupted ending reaches this tab
        // and holds its queued turn instead of auto-flushing into a possibly
        // still-live run.
        registry.attachSocket(activeRecord, ws);
        const failure = {
          code: "session_busy",
          retryable: true,
          notSubmitted: true,
          message: "Another message is still running in this session.",
        };
        sendSendFailure(ws, { legacy, clientMsgId, sessionKey, messageId }, failure);
        settlePendingAdmission({ earlyFailure: failure, busyRecord: activeRecord });
        return;
      }
      if (registry.countForBrowser(ws) >= kMaxLiveRecordsPerBrowser ||
          registry.stats().live >= kMaxLiveRecordsGlobal) {
        const failure = {
          code: "too_many_pending",
          retryable: true,
          notSubmitted: true,
          message: "Too many messages are in flight from this window.",
        };
        sendSendFailure(ws, { legacy, clientMsgId, sessionKey, messageId }, failure);
        settlePendingAdmission({ earlyFailure: failure });
        return;
      }

      // Claim before registry creation or any await. This must durably replace
      // safe-error evidence before another chat.send can leave this process.
      try {
        const admission = store.claimSend({ sessionKey, clientMsgId, messageId, retry: payload.retry === true });
        if (admission?.claimed !== true) {
          if (admission?.reason === "too_many_pending") failAdmission("too_many_pending", true, true);
          else replayOrUnknown(admission?.row);
          return;
        }
      } catch {
        failAdmission(payload.retry === true ? "unknown_outcome" : "storage_unavailable", payload.retry !== true);
        return;
      }

      // Register BEFORE the RPC: a stop arriving during the send window finds
      // the record instead of missing the run entirely. If the originating socket
      // closed during policy lookup and a reconnected socket joined, hand live
      // ownership to an open joined socket so replay/grace cleanup stays accurate.
      const pendingSockets = activePendingAdmission
        ? [...activePendingAdmission.sockets]
        : [ws];
      const openSockets = pendingSockets.filter((s) => !isSocketClosed(s));
      const originWs = !isSocketClosed(ws) ? ws : openSockets[0] || ws;
      record = registry.createRecord({
        clientMsgId,
        sessionKey,
        ws: originWs,
        messageId,
        now: now(),
      });
      record.legacy = legacy;
      logTransition(record, "accepted->pending");
      for (const joinedWs of openSockets) {
        if (joinedWs === originWs) continue;
        registry.attachSocket(record, joinedWs);
      }
      sendJson(ws, { type: "ack", clientMsgId, sessionKey });
      settlePendingAdmission({ claimed: true });
    } finally {
      settlePendingAdmission();
    }

    let result;
    try {
      result = await requestGateway(
        "chat.send",
        {
          sessionKey,
          message: content,
          idempotencyKey: clientMsgId,
        },
        kGatewayReqTimeoutMs,
        {
          onFrameWritten: () => {
            record.rpcWritten = true;
          },
        },
      );
    } catch (err) {
      const classified = classifyError(err);
      if (record.finalized) return;
      if (record.rpcWritten && err?.gatewayResponded !== true) {
        // Post-write ambiguity (timeout / disconnect mid-RPC — NOT an explicit
        // gateway rejection): the gateway may have accepted the send. Never
        // auto-retry (D9b) — surface as unknown with manual Retry/Discard.
        finalizeAndEmit(record, "error", "unconfirmed", {
          storeStatus: "unknown",
          errorCode: "unknown_outcome",
          detail: kUnknownOutcomeMessage,
          retryable: false,
        });
        return;
      }
      finalizeAndEmit(record, "error", "confirmed", {
        errorCode: classified.code,
        detail: toStoredErrorText(classified),
        retryable: classified.retryable === true,
        notSubmitted: true,
      });
      return;
    }

    const runId = String(result?.runId || "").trim();
    if (record.finalized) {
      // A stop (or timer) won while chat.send was in flight — the run must
      // not survive as an orphan: abort only the late runId (never
      // session-wide, or a successor run owning the session would be killed)
      // and never announce it.
      if (runId) abortSession(sessionKey, runId).catch(() => {});
      return;
    }
    if (!runId) {
      finalizeAndEmit(record, "error", "confirmed", {
        errorCode: "run_failed",
        detail: "Something went wrong connecting to the agent.",
      });
      return;
    }
    registry.promote(record, runId);
    try {
      store.markRunning({ sessionKey, clientMsgId, runId });
    } catch {
      // The pending claim is already durable and forbids redispatch. Keep
      // routing the known live run; terminal persistence may recover.
      logTransition(record, "running:persistence-failed");
    }
    logTransition(record, "pending->running");
    sendStream(record, {
      type: "started",
      clientMsgId,
      sessionKey,
      runId,
      messageId,
    });
    for (const buffered of registry.drainBufferedEvents(runId)) {
      handleGatewayEvent(buffered);
    }
    if (record.stopRequested && !record.finalized) {
      await performAbort(record).catch(() => {});
    }
  };

  const handleStop = async ({ ws, payload }) => {
    const sessionKey = String(payload?.sessionKey || "").trim();
    if (!sessionKey) {
      sendJson(ws, {
        type: "error",
        message: "sessionKey is required",
      });
      return;
    }
    // Same trust boundary as message frames: client-supplied ids never reach
    // gateway RPCs unvalidated.
    if (!isValidId(sessionKey) || !isValidOptionalId(payload?.runId)) {
      sendJson(ws, { type: "error", message: "sessionKey is invalid" });
      return;
    }
    const requestedRunId = String(payload?.runId || "").trim();
    let record = requestedRunId ? registry.getByRunId(requestedRunId) : null;
    if (requestedRunId && (!record || record.sessionKey !== sessionKey)) {
      // The targeted run is already gone (finalized before this stop landed).
      // It IS stopped — settle the client without touching the session's
      // CURRENT run: a late stop for run A must never abort run B.
      sendJson(ws, {
        type: "done",
        sessionKey,
        runId: requestedRunId,
        reason: "stopped",
        stopped: true,
        confidence: "confirmed",
      });
      return;
    }
    if (!record) record = registry.getActiveForSession(sessionKey);
    if (record && record.sessionKey !== sessionKey) record = null;

    const canceledSockets = requestedRunId ? null : cancelPendingAdmissions(sessionKey);

    if (!record) {
      // No tracked browser run — still honor the stop session-wide (a foreign
      // or already-forgotten run may be live gateway-side).
      await abortSession(sessionKey);
      if (!canceledSockets?.has(ws)) {
        sendJson(ws, { type: "done", sessionKey, reason: "stopped", stopped: true });
      }
      return;
    }

    if (record.state === "stopping") {
      // A stop is already in flight for this record — re-acknowledge instead
      // of firing a second abort: overlapping aborts can interleave with the
      // first one's failure rollback (state flips back to "running") and a
      // racing lifecycle end would then record the user's stop as a natural
      // completion.
      sendControl(record, {
        type: "stopping",
        sessionKey: record.sessionKey,
        ...(record.runId ? { runId: record.runId } : {}),
      });
      return;
    }
    record.stopRequested = true;
    record.state = "stopping";
    try { store.markStopRequested({
      sessionKey: record.sessionKey,
      clientMsgId: record.clientMsgId,
    }); } catch { logTransition(record, "stop:persistence-failed"); }
    logTransition(record, "->stopping");
    sendControl(record, {
      type: "stopping",
      sessionKey: record.sessionKey,
      ...(record.runId ? { runId: record.runId } : {}),
    });
    await performAbort(record);
  };

  const handleGatewayEvent = (eventPayload = {}) => {
    const eventName = String(eventPayload.event || "");
    const payload = eventPayload.payload || {};
    const resolveTargetRecord = () => {
      const runId = resolveRunIdFromPayload(payload);
      if (runId) {
        const record = registry.getByRunId(runId);
        if (record) return record;
        // Explicit-but-unknown runId: NEVER fall through to session routing —
        // a finalized run's late output would attach to the next run. Buffer
        // for the chat.send race (H13 caps) instead.
        registry.bufferEvent(runId, eventPayload);
        return null;
      }
      const sessionKey = resolveSessionKeyFromPayload(payload);
      if (sessionKey) {
        return registry.getActiveForSession(sessionKey);
      }
      // Solo-browser fallback ONLY for id-less events: an event that carries a
      // runId/sessionKey which matched nothing above belongs to a foreign run
      // (Telegram/Slack/Discord) — routing it to the one browser would bleed
      // another conversation's output into the chat and, on lifecycle:end,
      // truncate the browser's own reply (H16).
      return registry.soloStartedRecord();
    };

    if (eventName === "agent") {
      const record = resolveTargetRecord();
      if (!record) {
        onUnroutedEvent(eventPayload);
        return;
      }
      record.lastEventAt = now();
      const stream = String(payload?.stream || "");
      const data = payload?.data || {};
      if (stream === "run_status") {
        if (String(data?.phase || "") === "retrying") {
          sendControl(record, {
            type: "run-status",
            sessionKey: record.sessionKey,
            ...(record.runId ? { runId: record.runId } : {}),
            phase: "retrying",
            message: String(data?.message || ""),
          });
        }
        return;
      }
      if (stream === "tool") {
        const toolPhase = String(data?.phase || "");
        const toolName = String(data?.name || "unknown");
        const toolCallId = String(data?.toolCallId || "");
        if (toolPhase === "start") {
          sendStream(record, {
            type: "tool",
            phase: "call",
            messageId: record.messageId,
            sessionKey: record.sessionKey,
            ...(record.runId ? { runId: record.runId } : {}),
            timestamp: Number(payload?.ts) || now(),
            toolCall: {
              id: toolCallId,
              name: toolName,
              arguments: data?.args || null,
              partialJson: "",
            },
            toolResult: null,
            rawEvent: eventPayload || null,
          });
        } else if (toolPhase === "result") {
          const resultText = collectTextFromUnknownShape(data?.result);
          sendStream(record, {
            type: "tool",
            phase: "result",
            messageId: record.messageId,
            sessionKey: record.sessionKey,
            ...(record.runId ? { runId: record.runId } : {}),
            timestamp: Number(payload?.ts) || now(),
            toolCall: null,
            toolResult: {
              role: "toolResult",
              toolCallId,
              toolName,
              content: resultText ? [{ type: "text", text: resultText }] : [],
              isError: data?.isError === true,
            },
            rawEvent: eventPayload || null,
          });
        }
        return;
      }
      // Fast path: a plain-text assistant delta is the hottest event (token
      // rate) — skip four recursive unknown-shape scans ONLY when every key
      // is a known scalar (an exotic event embedding a tool shape anywhere
      // must keep the full scanner path).
      const kPlainDeltaKeys = new Set([
        "delta",
        "text",
        "runId",
        "run",
        "ts",
        "sessionKey",
        "session",
      ]);
      const isPlainDelta =
        stream === "assistant" &&
        (typeof data?.delta === "string" || typeof data?.text === "string") &&
        payload?.content === undefined &&
        payload?.part === undefined &&
        payload?.item === undefined &&
        payload?.message === undefined &&
        payload?.value === undefined &&
        data &&
        Object.keys(data).every((key) => kPlainDeltaKeys.has(key));
      if (isPlainDelta) {
        const fastDelta = String(
          (data?.delta == null || data?.delta === "" ? data?.text : data?.delta) ||
            "",
        );
        if (fastDelta) {
          sendStream(record, {
            type: "chunk",
            messageId: record.messageId,
            content: fastDelta,
            sessionKey: record.sessionKey,
            ...(record.runId ? { runId: record.runId } : {}),
          });
        }
        return;
      }
      const toolCall =
        extractToolCallFromUnknownShape(payload) ||
        extractToolCallFromUnknownShape(data);
      if (toolCall) {
        sendStream(record, {
          type: "tool",
          phase: "call",
          messageId: record.messageId,
          sessionKey: record.sessionKey,
          ...(record.runId ? { runId: record.runId } : {}),
          timestamp: now(),
          toolCall,
          toolResult: null,
          rawEvent: eventPayload || null,
        });
      }
      const toolResult =
        extractToolResultFromUnknownShape(payload) ||
        extractToolResultFromUnknownShape(data);
      if (toolResult) {
        sendStream(record, {
          type: "tool",
          phase: "result",
          messageId: record.messageId,
          sessionKey: record.sessionKey,
          ...(record.runId ? { runId: record.runId } : {}),
          timestamp: Number(toolResult?.timestamp) || now(),
          toolCall: null,
          toolResult,
          rawEvent: eventPayload || null,
        });
      }
      if (stream === "assistant") {
        const rawDelta =
          data?.delta == null || data?.delta === "" ? data?.text : data?.delta;
        const delta = String(rawDelta || "");
        if (!delta) return;
        sendStream(record, {
          type: "chunk",
          messageId: record.messageId,
          content: delta,
          sessionKey: record.sessionKey,
          ...(record.runId ? { runId: record.runId } : {}),
        });
        return;
      }
      if (stream === "lifecycle" && String(data?.phase || "") === "end") {
        // A session-key-routed lifecycle end can belong to a FOREIGN run
        // finishing during our send window — finalizing our still-pending
        // record would fail the send and then orphan-abort our own run when
        // the RPC resolves. Only STARTED records take lifecycle terminals.
        if (!record.runId) return;
        if (record.state === "stopping") {
          finalizeAndEmit(record, "stopped", "confirmed", { stopConfirmed: 1 });
        } else {
          finalizeAndEmit(record, "complete", "confirmed");
        }
      }
      return;
    }
    if (eventName === "chat") {
      const record = resolveTargetRecord();
      if (!record) {
        onUnroutedEvent(eventPayload);
        return;
      }
      record.lastEventAt = now();
      if (String(payload?.state || "") === "error") {
        // Same guard as the lifecycle end (fix wave F119): a session-routed
        // error without a runId during our send window can belong to a
        // FOREIGN run; failing our still-pending record would persist a
        // non-retryable outcome and orphan-abort our own run when the RPC
        // resolves. Only STARTED records take chat error terminals.
        if (!record.runId) return;
        finalizeAndEmit(record, "error", "confirmed", {
          errorCode: "run_failed",
          detail: "Something went wrong connecting to the agent.",
          legacyErrorMessage: "Something went wrong connecting to the agent.",
        });
      }
    }
  };

  // Gateway disconnect (restart/crash): every STARTED record gets an honest
  // interrupted terminal — the fix for "UI streams forever". Pending records
  // settle through their own chat.send rejection (rpcWritten decides
  // retryable vs unknown).
  const onGatewayDisconnect = () => {
    for (const record of registry.startedRecords()) {
      finalizeAndEmit(record, "interrupted", "unconfirmed", {
        detail: kInterruptedDisconnectDetail,
      });
    }
    registry.clearAllBuffers();
  };

  // Run stall sweeper: a run that stops emitting events without a lifecycle
  // end is terminalized honestly instead of leaving the UI streaming forever.
  const sweepStalledRuns = () => {
    const nowMs = now();
    for (const record of registry.startedRecords()) {
      if (nowMs - record.lastEventAt <= stallMs) continue;
      const silentForMs = nowMs - record.lastEventAt;
      const won = finalizeAndEmit(record, "interrupted", "unconfirmed", {
        detail: stallDetailFor(stallMs),
      });
      if (won && typeof insertWatchdogEvent === "function") {
        try {
          // Chat-domain telemetry riding the general ops event stream (the
          // notification_abandoned precedent) — info severity, never creates
          // or escalates a gateway-health incident.
          insertWatchdogEvent({
            eventType: "chat_run_stall_interrupted",
            source: "chat",
            status: "info",
            details: {
              sessionKey: record.sessionKey,
              runId: record.runId,
              clientMsgId: record.clientMsgId,
              silentForMs,
            },
          });
        } catch {}
      }
    }
  };

  // Phase 5 resume: re-attach a (typically hard-refreshed) socket to a live
  // run and replay buffered stream frames past the client's cursor. The
  // client sends `resume` BEFORE `history` on the same socket — FIFO frame
  // processing guarantees replay-before-history with zero server-side gating.
  const handleResume = ({ ws, payload }) => {
    const sessionKey = String(payload?.sessionKey || "").trim();
    const runId = String(payload?.runId || "").trim();
    const afterSeq = Math.max(0, Number(payload?.afterSeq) || 0);
    if (!isValidId(sessionKey) || !isValidId(runId)) {
      sendJson(ws, {
        type: "resume-failed",
        sessionKey,
        runId,
        code: "unknown_run",
      });
      return;
    }
    const record = registry.getByRunId(runId);
    if (
      !record ||
      record.sessionKey !== sessionKey ||
      record.resumable === false
    ) {
      // Finalized between hello and resume (or grace expired): the terminal
      // went to the dead pre-refresh socket — history is the fallback, the
      // client must never hang in a streaming state.
      sendJson(ws, {
        type: "resume-failed",
        sessionKey,
        runId,
        code: "unknown_run",
      });
      return;
    }
    registry.attachSocket(record, ws);
    const buffered = record.replay.filter((entry) => entry.seq > afterSeq);
    for (const entry of buffered) {
      sendJson(ws, entry.framed);
    }
    const firstSeq = buffered.length ? buffered[0].seq : null;
    // gap: the requested range predates what the byte-capped buffer retained
    // — the client refetches history to fill the hole. A cursor ABOVE the
    // run's own lastSeq is stale too (seq is per-run; the client's
    // per-session cursor can carry over from an earlier, longer run): frames
    // may have been missed, so the client must reconcile, never trust an
    // empty replay as complete.
    const gap =
      afterSeq > record.lastSeq
        ? true
        : firstSeq !== null
          ? firstSeq > afterSeq + 1
          : record.lastSeq > afterSeq;
    sendJson(ws, {
      type: "resumed",
      sessionKey,
      runId,
      // The live assistant row's stream id (fix wave F126): without it the
      // client's RESUME_ATTACH cleared activeMessageId and the forced
      // post-reconnect merge could drop the still-streaming row as superseded.
      messageId: record.messageId || "",
      fromSeq: firstSeq === null ? afterSeq + 1 : firstSeq,
      toSeq: record.lastSeq,
      gap: gap === true,
    });
  };

  return {
    handleMessage,
    handleStop,
    handleResume,
    handleGatewayEvent,
    onGatewayDisconnect,
    sweepStalledRuns,
  };
};

module.exports = { createSendService };
