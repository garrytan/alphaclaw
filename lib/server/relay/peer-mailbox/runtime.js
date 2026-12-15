const { performance } = require("perf_hooks");
const { kDefaultLeaseMs } = require("./constants");
const { PeerMailboxError, isRevocationError } = require("./errors");

const kDefaultReconnectBaseMs = 250;
const kDefaultReconnectMaxMs = 5_000;
const kDefaultSafetyPollMs = 5_000;

const createPeerMailboxRuntime = ({
  client,
  stateStore,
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
  defaultContentMode = null,
  fromPrincipalId = null,
  threadId = null,
  ackRejectedE2ee = false,
} = {}) => {
  if (!client) throw new PeerMailboxError("invalid_request", "client is required");
  if (!stateStore) throw new PeerMailboxError("invalid_request", "stateStore is required");
  if (typeof onMessage !== "function") {
    throw new PeerMailboxError("invalid_request", "onMessage handler function is required");
  }

  let running = false;
  let revoked = false;
  let revocationInfo = null;
  let activeSse = null;
  let reconnectTimer = null;
  let safetyTimer = null;
  let reconnectAttempt = 0;
  let drainPromise = null;
  let drainQueued = false;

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

  const handleRevocation = (info, meta = {}) => {
    if (revoked) return;
    revoked = true;
    running = false;
    revocationInfo = {
      ...info,
      receivedAtUtc: meta.receivedAtUtc || new Date().toISOString(),
      receivedAtMs: meta.receivedAtMs || Date.now(),
      receivedAtMono: meta.receivedAtMono ?? performance.now(),
    };
    metrics.revokedAtUtc = revocationInfo.receivedAtUtc;
    metrics.revokedAtMono = revocationInfo.receivedAtMono;
    clearTimers();
    if (activeSse) {
      const s = activeSse;
      activeSse = null;
      s.close();
    }
    if (onRevoked) onRevoked(revocationInfo);
  };

  const processSingleLeasedMessage = async (msg, pollTiming) => {
    const receivedAtUtc = new Date().toISOString();
    const replyLogicalKey = `auto-reply:${msg.message_id}`;

    if (msg.decryptError) {
      metrics.e2eeRejections += 1;
      stateStore.beginInboundProcessing({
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
      stateStore.markInboundRejected({
        messageId: msg.message_id,
        errorCode: msg.decryptError.code,
      });
      if (ackRejectedE2ee && msg.lease_id) {
        try {
          await client.ack({ messageId: msg.message_id, leaseId: msg.lease_id });
          metrics.acksCompleted += 1;
        } catch {
          // Best-effort ack on rejected envelope when configured.
        }
      }
      if (onError) onError(msg.decryptError, { stage: "decrypt", message: msg });
      return { status: "rejected", messageId: msg.message_id, errorCode: msg.decryptError.code };
    }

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
      return { status: "skipped_rejected", messageId: msg.message_id };
    }

    if (decision.action === "skip_acked") {
      metrics.duplicatesSuppressed += 1;
      if (msg.lease_id) {
        try {
          await client.ack({ messageId: msg.message_id, leaseId: msg.lease_id });
          metrics.acksCompleted += 1;
        } catch {
          // Ignore 409/already_acked if server already finalized it.
        }
      }
      return { status: "duplicate_suppressed", messageId: msg.message_id };
    }

    if (decision.action === "finish_reply_and_ack") {
      metrics.duplicatesSuppressed += 1;
      let replyRes = null;
      const priorReply =
        decision.priorReply || stateStore.getOutboundByLogicalKey(replyLogicalKey);
      if (priorReply && priorReply.status !== "sent") {
        // Re-dispatch the exact previously reserved wire payload (works identically for plaintext & e2ee_v1 without re-running handler).
        try {
          replyRes = await client.resendReservedOutbound(replyLogicalKey);
          metrics.repliesSent += 1;
        } catch (replyErr) {
          if (replyErr?.status === 401) throw replyErr;
          if (onError) onError(replyErr, { stage: "reply_recovery", message: msg });
          return { status: "reply_failed", messageId: msg.message_id, errorCode: replyErr?.code || "reply_failed" };
        }
      }
      stateStore.markInboundProcessed({
        messageId: msg.message_id,
        replyMessageId: priorReply?.server_message_id || priorReply?.message_id || replyRes?.message?.message_id || null,
        replyIdempotencyKey: priorReply?.idempotency_key || null,
        replyLogicalKey,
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

    // Record durable thread & decrypted message history before running handler.
    stateStore.upsertThread({
      threadId: msg.thread_id,
      peerPrincipalId: msg.from_principal_id,
      direction: "inbound",
      lastMessageId: msg.message_id,
      lastSeq: msg.seq,
    });
    stateStore.recordMessageHistory({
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

    const threadHistory = stateStore.getThreadHistory(msg.thread_id);
    const ctx = {
      client,
      stateStore,
      threadId: msg.thread_id,
      fromPrincipalId: msg.from_principal_id,
      threadHistory,
      redelivered: Boolean(decision.redelivered),
    };

    const inferenceStartUtc = new Date().toISOString();
    const inferenceStartMono = performance.now();
    const handlerResult = await onMessage(msg, ctx);
    const inferenceMs = Math.max(0, performance.now() - inferenceStartMono);
    const inferenceEndUtc = new Date().toISOString();

    let replyResult = null;
    let replyDeliveryMs = 0;

    if (handlerResult && handlerResult.reply) {
      const replyMode = handlerResult.contentMode || defaultContentMode || (client.requireE2ee ? "e2ee_v1" : msg.content_mode);
      // Pre-reserve outbound reply atomically before committing processed state so any crash recovers idempotently.
      const prepared = client.prepareOutboundEnvelope({
        op: "reply",
        threadId: msg.thread_id,
        inReplyTo: msg.message_id,
        toPrincipalId: msg.from_principal_id,
        contentMode: replyMode,
        body: handlerResult.reply,
        logicalKey: replyLogicalKey,
        metadata: handlerResult.metadata ?? null,
      });

      stateStore.markInboundProcessed({
        messageId: msg.message_id,
        effectId: handlerResult.effectId ?? null,
        replyMessageId: prepared.messageId,
        replyIdempotencyKey: prepared.idempotencyKey,
        replyLogicalKey,
      });

      if (handlerResult.simulateCrashBeforeReplySend) {
        throw new PeerMailboxError("simulated_crash", "Simulated crash after handler commit before reply send");
      }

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
        if (replyErr?.status === 401) throw replyErr;
        if (onError) onError(replyErr, { stage: "reply", message: msg });
        return { status: "reply_failed", messageId: msg.message_id, errorCode: replyErr?.code || "reply_failed" };
      }
    } else {
      stateStore.markInboundProcessed({
        messageId: msg.message_id,
        effectId: handlerResult?.effectId ?? null,
      });
    }

    if (handlerResult?.simulateCrashBeforeAck) {
      throw new PeerMailboxError("simulated_crash", "Simulated crash after reply send before ack");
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
    metrics.records.push(record);
    return { status: "processed", record, reply: replyResult };
  };

  const drainOnce = async ({ waitMs = 0 } = {}) => {
    if (revoked) return { drained: 0, revoked: true };
    if (drainPromise) {
      drainQueued = true;
      return drainPromise;
    }

    const run = async () => {
      let totalDrained = 0;
      let firstIteration = true;
      try {
        do {
          drainQueued = false;
          if (revoked) break;
          const afterSeq = stateStore.getHighestAckedSeq();
          const pollRes = await client.poll({
            afterSeq,
            limit: pollLimit,
            leaseMs,
            waitMs: firstIteration ? waitMs : 0,
            fromPrincipalId,
            threadId,
            autoDecrypt: true,
          });
          firstIteration = false;
          metrics.pollsCompleted += 1;

          if (typeof pollRes.highest_acked_seq === "number") {
            stateStore.advanceHighestAckedSeq(pollRes.highest_acked_seq);
          }

          for (const msg of pollRes.messages || []) {
            if (revoked) break;
            await processSingleLeasedMessage(msg, pollRes._timing);
            totalDrained += 1;
          }

          if (pollRes.has_more && !revoked) {
            drainQueued = true;
          }
        } while (drainQueued && !revoked);
      } catch (err) {
        if (isRevocationError(err)) {
          handleRevocation({ reason: err.code || "revoked", status: err.status });
        } else if (onError) {
          onError(err, { stage: "drain" });
        } else {
          throw err;
        }
      }
      return { drained: totalDrained, revoked };
    };

    drainPromise = run().finally(() => {
      drainPromise = null;
    });
    return drainPromise;
  };

  const scheduleReconnect = () => {
    if (!running || revoked || !useSse) return;
    if (reconnectTimer) return;
    const delay = Math.min(reconnectMaxMs, reconnectBaseMs * Math.pow(2, reconnectAttempt));
    reconnectAttempt += 1;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      if (running && !revoked) connectSse();
    }, delay);
  };

  const connectSse = () => {
    if (!running || revoked || !useSse) return;
    const lastEventId = stateStore.getLastEventId();
    const afterSeq = stateStore.getHighestAckedSeq();

    const stream = client.openEventsStream({
      afterSeq: lastEventId ? null : afterSeq,
      lastEventId,
      fromPrincipalId,
      threadId,
      onOpen: () => {
        reconnectAttempt = 0;
        metrics.sseConnects += 1;
        // Catch up any messages queued or expired during disconnect.
        void drainOnce({ waitMs: 0 });
      },
      onHeartbeat: (hb) => {
        metrics.heartbeatsReceived += 1;
        metrics.lastHeartbeatAtUtc = hb.receivedAtUtc;
        if (onHeartbeat) onHeartbeat(hb);
      },
      onMessage: (evt, meta) => {
        metrics.sseEventsReceived += 1;
        if (meta.id !== null && meta.id !== undefined) {
          stateStore.setLastEventId(meta.id);
        } else if (evt?.seq !== undefined && evt?.seq !== null) {
          stateStore.setLastEventId(String(evt.seq));
        }
        void drainOnce({ waitMs: 0 });
      },
      onRevoked: (payload, meta) => {
        handleRevocation(payload, meta);
      },
      onError: (err) => {
        if (isRevocationError(err)) {
          handleRevocation({ reason: err.code || "revoked", status: err.status });
        } else if (onError) {
          onError(err, { stage: "sse" });
        }
      },
      onClose: ({ reason }) => {
        if (activeSse === stream) activeSse = null;
        metrics.sseDisconnects += 1;
        if (running && !revoked && reason !== "client_closed" && reason !== "revoked") {
          scheduleReconnect();
        }
      },
    });

    activeSse = stream;
    stream.ready.catch((err) => {
      if (isRevocationError(err)) {
        handleRevocation({ reason: err.code || "revoked", status: err.status });
      } else if (running && !revoked) {
        if (onError) onError(err, { stage: "sse_connect" });
        scheduleReconnect();
      }
    });
    return stream;
  };

  const scheduleSafetyPoll = () => {
    if (!running || revoked || safetyPollMs <= 0) return;
    safetyTimer = setTimeout(async () => {
      safetyTimer = null;
      if (!running || revoked) return;
      await drainOnce({ waitMs: useSse ? 0 : longPollWaitMs });
      if (running && !revoked) scheduleSafetyPoll();
    }, safetyPollMs);
  };

  const start = async ({ waitForSseOpen = true } = {}) => {
    if (running) return;
    if (revoked) {
      throw new PeerMailboxError("revoked", "Cannot start a revoked peer mailbox runtime");
    }
    running = true;
    metrics.startedAtUtc = new Date().toISOString();

    if (useSse) {
      const stream = connectSse();
      if (waitForSseOpen && stream) {
        await stream.ready;
      }
    } else {
      await drainOnce({ waitMs: 0 });
    }
    scheduleSafetyPoll();
  };

  const stop = async () => {
    running = false;
    metrics.stoppedAtUtc = new Date().toISOString();
    clearTimers();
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
