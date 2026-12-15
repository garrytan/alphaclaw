const { performance } = require("perf_hooks");
const {
  kDefaultLeaseMs,
  kMinLeaseMs,
  kMaxLeaseMs,
  kDefaultLimit,
  kMinLimit,
  kMaxLimit,
} = require("./constants");
const {
  PeerMailboxError,
  kRecoverableFailedOutboundCodes,
  isGrantRevocationError,
  isRevocationError,
} = require("./errors");

const kDefaultReconnectBaseMs = 250;
const kDefaultReconnectMaxMs = 5_000;
const kDefaultSafetyPollMs = 5_000;
const kDefaultMaxMetricsRecords = 500;
const kDefaultMaxDeliveryAttempts = 5;
const kDefaultMaxDrainIterations = 25;
const kTransientDecryptErrorCodes = new Set([
  "e2ee_sender_unpinned",
  "e2ee_private_key_missing",
]);
const kTransientPrepareErrorCodes = new Set([
  "e2ee_recipient_unpinned",
]);
const kRouteRevokeBurstWindowMs = 1_000;

const clampInt = (value, min, max, fallback) => {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(n)));
};

const createPeerMailboxRuntime = ({
  client,
  stateStore = client?.stateStore || null,
  onMessage,
  onRevoked = null,
  onError = null,
  onHeartbeat = null,
  useSse = true,
  leaseMs = kDefaultLeaseMs,
  pollLimit = 20,
  safetyPollMs = kDefaultSafetyPollMs,
  longPollWaitMs = 0,
  reconnectBaseMs = kDefaultReconnectBaseMs,
  reconnectMaxMs = kDefaultReconnectMaxMs,
  maxMetricsRecords = kDefaultMaxMetricsRecords,
  defaultContentMode = null,
  fromPrincipalId = null,
  threadId = null,
  ackRejectedE2ee = false,
  maxDeliveryAttempts = kDefaultMaxDeliveryAttempts,
  ackPoisonMessages = true,
  maxDrainIterations = kDefaultMaxDrainIterations,
} = {}) => {
  if (!client) throw new PeerMailboxError("invalid_request", "client is required");
  if (!stateStore) throw new PeerMailboxError("invalid_request", "stateStore is required");
  if (client.stateStore !== stateStore) {
    throw new PeerMailboxError(
      "invalid_request",
      "client and runtime must share the same stateStore instance for crash-safe reply recovery",
    );
  }
  if (typeof onMessage !== "function") {
    throw new PeerMailboxError("invalid_request", "onMessage handler function is required");
  }

  let running = false;
  let revoked = false;
  let runGeneration = 0;
  let revocationInfo = null;
  let activeSse = null;
  let runAbortController = null;
  let reconnectTimer = null;
  let safetyTimer = null;
  let reconnectAttempt = 0;
  let lastRouteRevokeAtMono = 0;
  let routeRevokeBurst = 0;
  let drainPromise = null;
  let drainGeneration = null;
  let drainQueued = false;
  const effectiveLeaseMs = clampInt(leaseMs, kMinLeaseMs, kMaxLeaseMs, kDefaultLeaseMs);
  const pollShrinkHoldGraceMs = Math.min(2_000, Math.max(250, Math.floor(effectiveLeaseMs * 0.25)));
  const basePollLimit = clampInt(pollLimit, kMinLimit, kMaxLimit, kDefaultLimit);
  let effectivePollLimit = basePollLimit;
  let pollShrinkHoldUntilMono = 0;
  const effectiveMaxDeliveryAttempts =
    maxDeliveryAttempts === Infinity || maxDeliveryAttempts === 0 || maxDeliveryAttempts === null
      ? Infinity
      : Math.max(1, Math.floor(Number(maxDeliveryAttempts) || kDefaultMaxDeliveryAttempts));
  const effectiveMaxDrainIterations = Math.max(1, Math.floor(Number(maxDrainIterations) || kDefaultMaxDrainIterations));

  const metrics = {
    startedAtUtc: null,
    stoppedAtUtc: null,
    sseConnects: 0,
    sseDisconnects: 0,
    sseEventsReceived: 0,
    heartbeatsReceived: 0,
    lastHeartbeatAtUtc: null,
    pollsCompleted: 0,
    messagesProcessed: 0,
    duplicatesSuppressed: 0,
    e2eeRejections: 0,
    repliesSent: 0,
    acksCompleted: 0,
    revokedAtUtc: null,
    revokedAtMono: null,
    totalDeliveryMs: 0,
    totalInferenceMs: 0,
    records: [],
  };

  const clearTimers = () => {
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (safetyTimer) {
      clearTimeout(safetyTimer);
      safetyTimer = null;
    }
  };

  const pushMetricRecord = (record) => {
    if (maxMetricsRecords <= 0) return;
    if (metrics.records.length >= maxMetricsRecords) {
      metrics.records.shift();
    }
    metrics.records.push(record);
  };

  const shouldTriggerRuntimeRevocationOnReply = (err) => isGrantRevocationError(err);

  const handleRevocation = (info, meta = {}) => {
    if (revoked) return;
    revoked = true;
    running = false;
    runGeneration += 1;
    revocationInfo = {
      ...info,
      receivedAtUtc: meta.receivedAtUtc || new Date().toISOString(),
      receivedAtMs: meta.receivedAtMs || Date.now(),
      receivedAtMono: meta.receivedAtMono ?? performance.now(),
    };
    metrics.revokedAtUtc = revocationInfo.receivedAtUtc;
    metrics.revokedAtMono = revocationInfo.receivedAtMono;
    clearTimers();
    if (runAbortController) {
      runAbortController.abort();
      runAbortController = null;
    }
    if (activeSse) {
      const s = activeSse;
      activeSse = null;
      s.close();
    }
    if (onRevoked) onRevoked(revocationInfo);
  };

  const finalizePermanentReplyFailure = async (msg, errorCode) => {
    if (msg.lease_id) {
      const ackRes = await client.ack({ messageId: msg.message_id, leaseId: msg.lease_id });
      metrics.acksCompleted += 1;
      stateStore.markInboundAcked({
        messageId: msg.message_id,
        seq: msg.seq,
        leaseId: msg.lease_id,
        ackedAt: ackRes.acked_at || new Date().toISOString(),
        errorCode: errorCode || "reply_failed_permanent",
      });
    }
  };

  const processSingleLeasedMessage = async (msg, pollTiming) => {
    const receivedAtUtc = new Date().toISOString();
    const replyLogicalKey = `auto-reply:${msg.message_id}`;

    const decision = stateStore.beginInboundProcessing({
      messageId: msg.message_id,
      seq: msg.seq,
      threadId: msg.thread_id,
      inReplyTo: msg.in_reply_to ?? null,
      fromPrincipalId: msg.from_principal_id,
      toPrincipalId: msg.to_principal_id,
      contentMode: msg.content_mode,
      leaseId: msg.lease_id,
      deliveryCount: msg.delivery_count || 1,
      replyLogicalKey,
    });

    if (decision.action === "skip_rejected") {
      metrics.duplicatesSuppressed += 1;
      const shouldRetryRejectAck =
        decision.record?.error_code === "max_delivery_attempts_exceeded"
          ? ackPoisonMessages
          : ackRejectedE2ee;
      if (shouldRetryRejectAck && msg.lease_id) {
        try {
          await client.ack({ messageId: msg.message_id, leaseId: msg.lease_id });
          metrics.acksCompleted += 1;
        } catch (ackErr) {
          if (isGrantRevocationError(ackErr)) throw ackErr;
          // Best-effort ack retry on rejected message; next lease expiry retries again.
        }
      }
      return { status: "skipped_rejected", messageId: msg.message_id };
    }

    if (decision.action === "skip_acked") {
      metrics.duplicatesSuppressed += 1;
      if (msg.lease_id) {
        try {
          await client.ack({ messageId: msg.message_id, leaseId: msg.lease_id });
          metrics.acksCompleted += 1;
        } catch (ackErr) {
          if (isGrantRevocationError(ackErr)) throw ackErr;
          // Ignore 409/already_acked if server already finalized it.
        }
      }
      return { status: "duplicate_suppressed", messageId: msg.message_id };
    }

    if (decision.action === "finish_reply_and_ack") {
      metrics.duplicatesSuppressed += 1;
      let replyRes = null;
      const lookupKey = decision.record?.reply_logical_key || replyLogicalKey;
      const priorReply =
        decision.priorReply || stateStore.getOutboundByLogicalKey(lookupKey);
      if (decision.record?.reply_logical_key && !priorReply) {
        const missingErr = new PeerMailboxError(
          "missing_reply_reservation",
          `Inbound message ${msg.message_id} expects reserved reply ${lookupKey} which is absent from stateStore`,
        );
        if (onError) onError(missingErr, { stage: "reply_recovery", message: msg });
        return { status: "reply_failed", messageId: msg.message_id, errorCode: missingErr.code };
      }
      if (
        priorReply &&
        priorReply.status === "failed" &&
        !kRecoverableFailedOutboundCodes.has(String(priorReply.error_code || ""))
      ) {
        const permErr = new PeerMailboxError(
          priorReply.error_code || "reply_failed_permanent",
          `Previously reserved reply ${lookupKey} failed permanently (${priorReply.error_code || "error"})`,
        );
        if (onError) onError(permErr, { stage: "reply_permanent_failure", message: msg });
        await finalizePermanentReplyFailure(msg, permErr.code);
        return { status: "reply_failed_permanent", messageId: msg.message_id, errorCode: permErr.code };
      }
      if (priorReply && priorReply.status !== "sent") {
        // Re-dispatch the exact previously reserved wire payload (works identically for plaintext & e2ee_v1 without re-running handler).
        try {
          replyRes = await client.resendReservedOutbound(lookupKey);
          metrics.repliesSent += 1;
        } catch (replyErr) {
          if (shouldTriggerRuntimeRevocationOnReply(replyErr)) throw replyErr;
          if (onError) onError(replyErr, { stage: "reply_recovery", message: msg });
          const updatedReply = stateStore.getOutboundByLogicalKey(lookupKey);
          if (updatedReply?.status === "failed") {
            await finalizePermanentReplyFailure(msg, replyErr?.code || "reply_failed_permanent");
            return { status: "reply_failed_permanent", messageId: msg.message_id, errorCode: replyErr?.code || "reply_failed_permanent" };
          }
          return { status: "reply_failed", messageId: msg.message_id, errorCode: replyErr?.code || "reply_failed" };
        }
      }
      stateStore.markInboundProcessed({
        messageId: msg.message_id,
        replyMessageId: priorReply?.server_message_id || priorReply?.message_id || replyRes?.message?.message_id || null,
        replyIdempotencyKey: priorReply?.idempotency_key || null,
        replyLogicalKey: priorReply ? lookupKey : null,
      });
      const ackRes = await client.ack({ messageId: msg.message_id, leaseId: msg.lease_id });
      metrics.acksCompleted += 1;
      stateStore.markInboundAcked({
        messageId: msg.message_id,
        seq: msg.seq,
        leaseId: msg.lease_id,
        ackedAt: ackRes.acked_at || new Date().toISOString(),
      });
      return { status: "recovered_and_acked", messageId: msg.message_id, reply: replyRes };
    }

    if (msg.decryptError) {
      metrics.e2eeRejections += 1;
      const errCode = msg.decryptError.code || "e2ee_decrypt_failed";
      const isTransientLocalKeyError = kTransientDecryptErrorCodes.has(errCode);
      if (!isTransientLocalKeyError) {
        stateStore.markInboundRejected({
          messageId: msg.message_id,
          errorCode: errCode,
        });
        if (ackRejectedE2ee && msg.lease_id) {
          try {
            await client.ack({ messageId: msg.message_id, leaseId: msg.lease_id });
            metrics.acksCompleted += 1;
          } catch (ackErr) {
            if (isGrantRevocationError(ackErr)) throw ackErr;
            // Best-effort ack on rejected envelope when configured.
          }
        }
      }
      if (onError) onError(msg.decryptError, { stage: "decrypt", message: msg });
      return {
        status: isTransientLocalKeyError ? "deferred_decrypt" : "rejected",
        messageId: msg.message_id,
        errorCode: errCode,
      };
    }

    // Record durable thread & decrypted message history before running handler.
    const hist = stateStore.recordMessageHistory({
      messageId: msg.message_id,
      threadId: msg.thread_id,
      inReplyTo: msg.in_reply_to ?? null,
      direction: "inbound",
      fromPrincipalId: msg.from_principal_id,
      toPrincipalId: msg.to_principal_id,
      seq: msg.seq,
      contentMode: msg.content_mode,
      plaintextBody: msg.decryptedBody,
      metadata: msg.metadata ?? null,
      createdAt: msg.created_at || receivedAtUtc,
    });
    stateStore.upsertThread({
      threadId: msg.thread_id,
      peerPrincipalId: msg.from_principal_id,
      direction: "inbound",
      lastMessageId: msg.message_id,
      lastSeq: msg.seq,
      incrementCount: hist.inserted,
    });

    const threadHistory = stateStore.getThreadHistory(msg.thread_id);
    const ctx = {
      client,
      stateStore,
      threadId: msg.thread_id,
      fromPrincipalId: msg.from_principal_id,
      threadHistory,
      redelivered: Boolean(decision.redelivered),
    };

    const priorHandlerAttempts = Number(decision.record?.handler_attempts || 0);
    if (priorHandlerAttempts >= effectiveMaxDeliveryAttempts) {
      const exhaustedErr = new PeerMailboxError(
        "max_delivery_attempts_exceeded",
        `Inbound message ${msg.message_id} exceeded maxDeliveryAttempts (${effectiveMaxDeliveryAttempts})`,
      );
      stateStore.markInboundRejected({
        messageId: msg.message_id,
        errorCode: exhaustedErr.code,
      });
      if (onError) onError(exhaustedErr, { stage: "dead_letter", message: msg });
      if (ackPoisonMessages && msg.lease_id) {
        try {
          await client.ack({ messageId: msg.message_id, leaseId: msg.lease_id });
          metrics.acksCompleted += 1;
        } catch (ackErr) {
          if (isGrantRevocationError(ackErr)) throw ackErr;
        }
      }
      return { status: "rejected", messageId: msg.message_id, errorCode: exhaustedErr.code };
    }

    stateStore.incrementInboundHandlerAttempts(msg.message_id);
    const inferenceStartUtc = new Date().toISOString();
    const inferenceStartMono = performance.now();
    const handlerResult = await onMessage(msg, ctx);
    const inferenceMs = Math.max(0, performance.now() - inferenceStartMono);
    const inferenceEndUtc = new Date().toISOString();

    let replyResult = null;
    let replyDeliveryMs = 0;

    if (handlerResult && handlerResult.reply !== undefined && handlerResult.reply !== null) {
      const replyMode = handlerResult.contentMode || defaultContentMode || (client.requireE2ee ? "e2ee_v1" : msg.content_mode);
      // Pre-reserve outbound reply atomically before committing processed state so any crash recovers idempotently.
      let prepared;
      try {
        prepared = client.prepareOutboundEnvelope({
          op: "reply",
          threadId: msg.thread_id,
          inReplyTo: msg.message_id,
          toPrincipalId: msg.from_principal_id,
          contentMode: replyMode,
          body: handlerResult.reply,
          logicalKey: replyLogicalKey,
          metadata: handlerResult.metadata ?? null,
        });
      } catch (prepErr) {
        if (onError) onError(prepErr, { stage: "reply_prepare", message: msg });
        if (!kTransientPrepareErrorCodes.has(String(prepErr?.code || ""))) {
          stateStore.markInboundProcessed({
            messageId: msg.message_id,
            effectId: handlerResult.effectId ?? null,
            errorCode: prepErr?.code || "reply_prepare_failed",
          });
          await finalizePermanentReplyFailure(msg, prepErr?.code || "reply_prepare_failed");
          return {
            status: "reply_failed_permanent",
            messageId: msg.message_id,
            errorCode: prepErr?.code || "reply_prepare_failed",
          };
        }
        if (typeof stateStore.decrementInboundHandlerAttempts === "function") {
          stateStore.decrementInboundHandlerAttempts(msg.message_id);
        }
        return { status: "reply_failed", messageId: msg.message_id, errorCode: prepErr?.code || "reply_prepare_failed" };
      }

      stateStore.markInboundProcessed({
        messageId: msg.message_id,
        effectId: handlerResult.effectId ?? null,
        replyMessageId: prepared.messageId,
        replyIdempotencyKey: prepared.idempotencyKey,
        replyLogicalKey,
      });

      try {
        replyResult = await client.reply({
          threadId: msg.thread_id,
          inReplyTo: msg.message_id,
          toPrincipalId: msg.from_principal_id,
          contentMode: replyMode,
          body: handlerResult.reply,
          logicalKey: replyLogicalKey,
          metadata: handlerResult.metadata ?? null,
        });
        replyDeliveryMs = replyResult._timing?.deliveryMs || 0;
        metrics.repliesSent += 1;
      } catch (replyErr) {
        if (shouldTriggerRuntimeRevocationOnReply(replyErr)) throw replyErr;
        if (onError) onError(replyErr, { stage: "reply", message: msg });
        const updatedReply = stateStore.getOutboundByLogicalKey(replyLogicalKey);
        if (updatedReply?.status === "failed") {
          await finalizePermanentReplyFailure(msg, replyErr?.code || "reply_failed_permanent");
          return { status: "reply_failed_permanent", messageId: msg.message_id, errorCode: replyErr?.code || "reply_failed_permanent" };
        }
        return { status: "reply_failed", messageId: msg.message_id, errorCode: replyErr?.code || "reply_failed" };
      }
    } else {
      stateStore.markInboundProcessed({
        messageId: msg.message_id,
        effectId: handlerResult?.effectId ?? null,
      });
    }

    const ackRes = await client.ack({ messageId: msg.message_id, leaseId: msg.lease_id });
    const ackDeliveryMs = ackRes._timing?.deliveryMs || 0;
    metrics.acksCompleted += 1;
    stateStore.markInboundAcked({
      messageId: msg.message_id,
      seq: msg.seq,
      leaseId: msg.lease_id,
      ackedAt: ackRes.acked_at || new Date().toISOString(),
    });

    const deliveryMs = (pollTiming?.deliveryMs || 0) + replyDeliveryMs + ackDeliveryMs;
    metrics.messagesProcessed += 1;
    metrics.totalDeliveryMs += deliveryMs;
    metrics.totalInferenceMs += inferenceMs;

    const record = {
      messageId: msg.message_id,
      seq: msg.seq,
      threadId: msg.thread_id,
      fromPrincipalId: msg.from_principal_id,
      receivedAtUtc,
      inferenceStartUtc,
      inferenceEndUtc,
      ackedAtUtc: ackRes.acked_at || new Date().toISOString(),
      replyMessageId: replyResult?.message?.message_id || null,
      deliveryMs,
      inferenceMs,
      totalMs: deliveryMs + inferenceMs,
    };
    pushMetricRecord(record);
    return { status: "processed", record, reply: replyResult };
  };

  const drainOnce = async ({ waitMs = 0, background = false } = {}) => {
    if (revoked) return { drained: 0, revoked: true };
    const callGen = runGeneration;
    const callAbortController = runAbortController;
    if (drainPromise) {
      if (drainGeneration === callGen) {
        drainQueued = true;
        return drainPromise;
      }
      try {
        await drainPromise;
      } catch {
        // Ignore prior generation's drain failure while handing off to the new run.
      }
      if (revoked || callGen !== runGeneration || callAbortController?.signal.aborted) {
        return { drained: 0, revoked };
      }
      return drainOnce({ waitMs, background });
    }

    const activeSignal = callAbortController?.signal || null;
    const isStoppedDuringRun = () =>
      revoked || callGen !== runGeneration || (activeSignal !== null && activeSignal.aborted);

    const run = async () => {
      let totalDrained = 0;
      let firstIteration = true;
      let iterations = 0;
      let shrankThisPass = false;
      let passAfterSeq = stateStore.getHighestAckedSeq();
      try {
        do {
          drainQueued = false;
          if (isStoppedDuringRun()) break;
          iterations += 1;
          const afterSeq = Math.max(stateStore.getHighestAckedSeq(), passAfterSeq);
          let pollRes;
          try {
            pollRes = await client.poll({
              afterSeq,
              limit: effectivePollLimit,
              leaseMs: effectiveLeaseMs,
              waitMs: firstIteration ? waitMs : 0,
              fromPrincipalId,
              threadId,
              autoDecrypt: true,
              signal: activeSignal,
            });
          } catch (pollErr) {
            if (pollErr?.code === "response_too_large" && effectivePollLimit > 1) {
              effectivePollLimit = Math.max(1, Math.floor(effectivePollLimit / 2));
              shrankThisPass = true;
              pollShrinkHoldUntilMono = performance.now() + effectiveLeaseMs + pollShrinkHoldGraceMs;
              if (onError) onError(pollErr, { stage: "poll_shrink", pollLimit: effectivePollLimit });
              drainQueued = iterations < effectiveMaxDrainIterations && !isStoppedDuringRun();
              firstIteration = false;
              continue;
            }
            throw pollErr;
          }
          firstIteration = false;
          metrics.pollsCompleted += 1;

          if (typeof pollRes.highest_acked_seq === "number") {
            stateStore.advanceHighestAckedSeq(pollRes.highest_acked_seq);
          }

          const batch = pollRes.messages || [];
          if (typeof pollRes.next_after_seq === "number" && Number.isFinite(pollRes.next_after_seq)) {
            passAfterSeq = Math.max(passAfterSeq, Math.floor(pollRes.next_after_seq));
          } else if (batch.length > 0) {
            for (const m of batch) {
              if (typeof m.seq === "number" && m.seq > passAfterSeq) passAfterSeq = m.seq;
            }
          }

          for (const msg of batch) {
            if (isStoppedDuringRun()) break;
            try {
              await processSingleLeasedMessage(msg, pollRes._timing);
              totalDrained += 1;
            } catch (msgErr) {
              if (isGrantRevocationError(msgErr)) {
                throw msgErr;
              }
              if (onError) {
                onError(msgErr, { stage: "message", message: msg });
              }
            }
          }

          if (
            batch.length === 0 &&
            !pollRes.has_more &&
            effectivePollLimit < basePollLimit &&
            !shrankThisPass &&
            performance.now() >= pollShrinkHoldUntilMono
          ) {
            effectivePollLimit = basePollLimit;
            pollShrinkHoldUntilMono = 0;
          }

          if (pollRes.has_more && batch.length > 0 && iterations < effectiveMaxDrainIterations && !isStoppedDuringRun()) {
            drainQueued = true;
          }
        } while (drainQueued && !isStoppedDuringRun() && iterations < effectiveMaxDrainIterations);
      } catch (err) {
        if (err?.code === "aborted" && isStoppedDuringRun()) {
          return { drained: totalDrained, revoked };
        }
        if (isRevocationError(err)) {
          handleRevocation({ reason: err.code || "revoked", status: err.status });
        } else if (onError) {
          onError(err, { stage: "drain" });
        } else if (!background) {
          throw err;
        }
      }
      return { drained: totalDrained, revoked };
    };

    let p;
    p = run().finally(() => {
      if (drainPromise === p) {
        drainPromise = null;
        drainGeneration = null;
      }
    });
    drainPromise = p;
    drainGeneration = callGen;
    return p;
  };

  const triggerBackgroundDrain = (waitMs = 0) => {
    void drainOnce({ waitMs, background: true }).catch((err) => {
      if (onError) onError(err, { stage: "drain" });
    });
  };

  const computeReconnectDelay = () => {
    const base = Math.max(0, Number(reconnectBaseMs) || 0);
    const max = Math.max(0, Number(reconnectMaxMs) || 0);
    if (base === 0) return 0;
    return Math.min(max, base * Math.pow(2, Math.min(reconnectAttempt, 30)));
  };

  const scheduleReconnect = (gen = runGeneration, { immediate = false, pendingRouteRevoke = null } = {}) => {
    if (!running || revoked || !useSse || gen !== runGeneration) return;
    if (reconnectTimer) return;
    const delay = immediate ? 0 : computeReconnectDelay();
    if (!immediate) {
      reconnectAttempt += 1;
    }
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      if (running && !revoked && gen === runGeneration) {
        connectSse(gen, { pendingRouteRevoke });
      }
    }, delay);
  };

  const connectSse = (gen = runGeneration, { pendingRouteRevoke = null } = {}) => {
    if (!running || revoked || !useSse || gen !== runGeneration) return null;
    const lastEventId = stateStore.getLastEventId();
    const afterSeq = stateStore.getHighestAckedSeq();

    let stream = null;
    let streamClosed = false;
    let streamOpenedAtMono = 0;
    stream = client.openEventsStream({
      afterSeq: lastEventId ? null : afterSeq,
      lastEventId,
      fromPrincipalId,
      threadId,
      signal: runAbortController?.signal || null,
      onOpen: () => {
        if (gen !== runGeneration) return;
        reconnectAttempt = 0;
        streamOpenedAtMono = performance.now();
        metrics.sseConnects += 1;
        // Catch up any messages queued or expired during disconnect.
        triggerBackgroundDrain(0);
      },
      onHeartbeat: (hb) => {
        if (gen !== runGeneration) return;
        routeRevokeBurst = 0;
        metrics.heartbeatsReceived += 1;
        metrics.lastHeartbeatAtUtc = hb.receivedAtUtc;
        if (onHeartbeat) onHeartbeat(hb);
      },
      onMessage: (evt, meta) => {
        if (gen !== runGeneration) return;
        routeRevokeBurst = 0;
        metrics.sseEventsReceived += 1;
        if (meta.id !== null && meta.id !== undefined) {
          stateStore.setLastEventId(meta.id);
        } else if (evt?.seq !== undefined && evt?.seq !== null) {
          stateStore.setLastEventId(String(evt.seq));
        }
        triggerBackgroundDrain(0);
      },
      onRevoked: (payload, meta) => {
        if (gen !== runGeneration) return;
        const isRouteRevoked = payload?.reason === "route_revoked";
        const matchesScopedSender =
          Boolean(fromPrincipalId) &&
          (!payload?.from_principal_id || payload.from_principal_id === fromPrincipalId);
        if (isRouteRevoked && !matchesScopedSender) {
          // Per-route revocation on an unscoped (or differently-scoped) runtime:
          // close & reconnect so remaining active inbound routes stay live; if zero inbound
          // routes remain, the reconnect immediately receives 403 relay_mailbox_route_forbidden
          // and transitions to terminal revocation via handleRevocation().
          if (onError) {
            onError(
              new PeerMailboxError(
                "route_revoked",
                `Inbound route revoked (${payload?.from_principal_id || "unknown"})`,
                { details: payload },
              ),
              { stage: "sse_route_revoked", payload, meta },
            );
          }
          if (stream && activeSse === stream) activeSse = null;
          const nowMono = performance.now();
          if (streamOpenedAtMono > 0 && nowMono - streamOpenedAtMono > kRouteRevokeBurstWindowMs) {
            routeRevokeBurst = 0;
          }
          if (nowMono - lastRouteRevokeAtMono > kRouteRevokeBurstWindowMs) {
            routeRevokeBurst = 0;
          }
          lastRouteRevokeAtMono = nowMono;
          routeRevokeBurst += 1;
          scheduleReconnect(gen, {
            immediate: routeRevokeBurst <= 1,
            pendingRouteRevoke: { payload, meta },
          });
          return;
        }
        handleRevocation(payload, meta);
      },
      onError: (err) => {
        if (gen !== runGeneration) return;
        if (isRevocationError(err)) {
          handleRevocation({ reason: err.code || "revoked", status: err.status });
        } else if (onError) {
          onError(err, { stage: "sse" });
        }
      },
      onClose: ({ reason }) => {
        streamClosed = true;
        if (stream && activeSse === stream) activeSse = null;
        if (gen !== runGeneration) return;
        metrics.sseDisconnects += 1;
        if (running && !revoked && reason !== "client_closed" && reason !== "revoked") {
          scheduleReconnect(gen);
        }
      },
    });

    if (!streamClosed && gen === runGeneration) {
      activeSse = stream;
    } else if (!streamClosed && gen !== runGeneration) {
      stream.close();
    }
    stream.ready.catch((err) => {
      if (gen !== runGeneration) return;
      if (isRevocationError(err)) {
        if (pendingRouteRevoke) {
          handleRevocation(
            { ...pendingRouteRevoke.payload, status: err.status },
            pendingRouteRevoke.meta,
          );
        } else {
          handleRevocation({ reason: err.code || "revoked", status: err.status });
        }
      } else if (running && !revoked) {
        if (onError) onError(err, { stage: "sse_connect" });
        scheduleReconnect(gen);
      }
    });
    return stream;
  };

  const scheduleSafetyPoll = (gen = runGeneration) => {
    if (!running || revoked || safetyPollMs <= 0 || gen !== runGeneration) return;
    if (safetyTimer) return;
    safetyTimer = setTimeout(async () => {
      safetyTimer = null;
      if (!running || revoked || gen !== runGeneration) return;
      try {
        await drainOnce({ waitMs: useSse ? 0 : longPollWaitMs, background: true });
      } catch (err) {
        if (gen === runGeneration && onError) onError(err, { stage: "safety_poll" });
      } finally {
        if (running && !revoked && gen === runGeneration) scheduleSafetyPoll(gen);
      }
    }, safetyPollMs);
  };

  const start = async ({ waitForSseOpen = true } = {}) => {
    if (running) return;
    if (revoked) {
      throw new PeerMailboxError("revoked", "Cannot start a revoked peer mailbox runtime");
    }
    const gen = ++runGeneration;
    running = true;
    reconnectAttempt = 0;
    routeRevokeBurst = 0;
    const myAbortController = new AbortController();
    runAbortController = myAbortController;
    metrics.startedAtUtc = new Date().toISOString();

    try {
      if (useSse) {
        const stream = connectSse(gen);
        if (waitForSseOpen && stream) {
          await stream.ready;
        }
      } else {
        await drainOnce({ waitMs: 0 });
      }
    } catch (err) {
      if (gen === runGeneration) {
        running = false;
        clearTimers();
        if (runAbortController === myAbortController) {
          runAbortController.abort();
          runAbortController = null;
        }
        if (activeSse) {
          const s = activeSse;
          activeSse = null;
          s.close();
        }
      }
      throw err;
    }
    if (running && !revoked && gen === runGeneration) {
      scheduleSafetyPoll(gen);
    }
  };

  const stop = async () => {
    running = false;
    runGeneration += 1;
    reconnectAttempt = 0;
    routeRevokeBurst = 0;
    metrics.stoppedAtUtc = new Date().toISOString();
    clearTimers();
    if (runAbortController) {
      runAbortController.abort();
      runAbortController = null;
    }
    if (activeSse) {
      const s = activeSse;
      activeSse = null;
      s.close();
      await s.closed;
    }
    if (drainPromise) {
      try {
        await drainPromise;
      } catch {
        // Ignore in-flight drain error during explicit shutdown.
      }
    }
  };

  return {
    client,
    stateStore,
    start,
    stop,
    drainOnce,
    sendMessage: (params) => client.send(params),
    replyToMessage: (params) => client.reply(params),
    isRunning: () => running,
    isRevoked: () => revoked,
    getRevocationInfo: () => revocationInfo,
    getMetrics: () => ({
      ...metrics,
      storeStats: stateStore.getStats(),
    }),
  };
};

module.exports = {
  createPeerMailboxRuntime,
};
