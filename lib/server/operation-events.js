const crypto = require("crypto");

const kDefaultTtlMs = 5 * 60 * 1000;
const kMaxEventsPerOperation = 200;
const kPendingGraceMs = 2 * 60 * 60 * 1000;
// A quiet phase (a gateway boot, a plugin download) can publish nothing for
// minutes, and proxies in front of AlphaClaw drop an idle stream: every
// subscriber gets a comment line on this cadence so the stream stays open.
const kHeartbeatMs = 15 * 1000;

const formatSseEvent = ({ id, event, data }) => {
  const lines = [];
  if (id) lines.push(`id: ${id}`);
  if (event) lines.push(`event: ${event}`);
  const payload = JSON.stringify(data === undefined ? {} : data);
  for (const line of payload.split("\n")) {
    lines.push(`data: ${line}`);
  }
  return `${lines.join("\n")}\n\n`;
};

const createOperationEventsService = ({ ttlMs = kDefaultTtlMs, heartbeatMs = kHeartbeatMs } = {}) => {
  const operations = new Map();
  let sweepTimer = null;

  // One expiry rule for the sweep and for a subscriber that disconnects. A
  // pending operation gets a long grace period past its TTL: a quiet build
  // phase (no output for >5min) must not lose its terminal done/error event,
  // and a browser that reconnects must still find it. Truly abandoned
  // pending ops still get reaped.
  const isReapable = (state, now) => {
    if (state.expiresAt > now || state.subscribers.size > 0) return false;
    return !(state.status === "pending" && state.expiresAt + kPendingGraceMs > now);
  };

  const ensureSweeper = () => {
    if (sweepTimer) return;
    sweepTimer = setInterval(() => {
      const now = Date.now();
      for (const [operationId, state] of operations.entries()) {
        if (isReapable(state, now)) operations.delete(operationId);
      }
    }, 30_000);
    sweepTimer.unref();
  };

  const getOperation = (operationId) => {
    const normalized = String(operationId || "").trim();
    if (!normalized) return null;
    return operations.get(normalized) || null;
  };

  // Callers that already own a persisted operation record (gateway restarts)
  // pass their id so the stream, the record, and the lifecycle lock all refer
  // to one operation.
  const createOperation = ({ type = "operation", operationId: presetId } = {}) => {
    const operationId =
      (typeof presetId === "string" && presetId.trim()) || crypto.randomUUID();
    operations.set(operationId, {
      id: operationId,
      type: String(type || "operation").trim() || "operation",
      createdAt: Date.now(),
      expiresAt: Date.now() + ttlMs,
      status: "pending",
      nextEventId: 1,
      events: [],
      subscribers: new Set(),
    });
    ensureSweeper();
    return { operationId };
  };

  const publish = (operationId, { event = "message", data = {} } = {}) => {
    const state = getOperation(operationId);
    if (!state) return false;
    // Long-running operations (e.g. a 30-minute dev-channel build) must not be
    // swept mid-run just because the page closed: every publish keeps the
    // operation alive for another TTL window.
    state.expiresAt = Date.now() + ttlMs;
    const entry = {
      id: String(state.nextEventId++),
      event: String(event || "message").trim() || "message",
      data: data === undefined ? {} : data,
      ts: Date.now(),
    };
    state.events.push(entry);
    if (state.events.length > kMaxEventsPerOperation) {
      state.events = state.events.slice(-kMaxEventsPerOperation);
    }
    for (const res of state.subscribers) {
      try {
        res.write(formatSseEvent(entry));
      } catch {}
    }
    return true;
  };

  const complete = (operationId, payload = {}) => {
    const state = getOperation(operationId);
    if (!state) return false;
    state.status = "completed";
    state.expiresAt = Date.now() + ttlMs;
    publish(operationId, {
      event: "done",
      data: payload,
    });
    return true;
  };

  const isReusableBackupOffer = (value) =>
    Boolean(value) &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    /^[0-9a-f]{64}$/i.test(String(value.sha256 || ""));

  const fail = (operationId, error) => {
    const state = getOperation(operationId);
    if (!state) return false;
    state.status = "failed";
    state.expiresAt = Date.now() + ttlMs;
    // Errors born from the channel-apply envelope carry code/hint/docsUrl;
    // dropping them here would degrade every post-quick-window failure to a
    // bare message while the sub-400ms path returns the full envelope.
    const data = {
      error: String(error?.message || error || "Operation failed"),
    };
    for (const key of ["code", "hint", "docsUrl", "how", "phase", "rollback"]) {
      if (typeof error?.[key] === "string" && error[key]) data[key] = error[key];
    }
    // Restart failures carry the ready budget the card renders ("wasn't
    // ready within 5 min") — never a hard-coded duration in copy.
    if (Number.isFinite(error?.budgetMs) && error.budgetMs > 0) data.budgetMs = error.budgetMs;
    // Typed envelope fields: repairApplicable gates the UI's repair advice,
    // finishedAt (server clock) freezes the UI's elapsed counter at failure.
    if (error?.repairApplicable === true) data.repairApplicable = true;
    // Only an eligibility bit and this operation's own identity cross the
    // stream. Consent credentials and session bindings never do.
    if (error?.backupRiskEligible === true) {
      data.backupRiskEligible = true;
      data.operationId = state.id;
    }
    if (error?.code === "recovery_choice_required") {
      data.operationId = state.id;
      data.gatewayHeld = error.gatewayHeld === true;
      data.backupRiskEligible = error.backupRiskEligible === true;
      if (Array.isArray(error.choices)) data.choices = error.choices.filter((choice) => ["database_set", "forward_only", "cancel"].includes(choice));
      for (const key of ["target", "preflight", "coverage"]) {
        if (error[key] && typeof error[key] === "object" && !Array.isArray(error[key])) data[key] = structuredClone(error[key]);
      }
      if (["update", "downgrade", "switch"].includes(error.intent)) data.intent = error.intent;
      if (typeof error.expectLatest === "boolean") data.expectLatest = error.expectLatest;
      if (["config_only", "database_set"].includes(error.recoveryMode)) data.recoveryMode = error.recoveryMode;
    }
    if (error?.restartDeferred === true) data.restartDeferred = true;
    if (error?.restartRequired === true) data.restartRequired = true;
    if (Number.isFinite(error?.finishedAt)) data.finishedAt = error.finishedAt;
    // A backup_failed 409 that found a reusable earlier archive carries the
    // offer the UI's "Retry using that backup" needs; a real backup always
    // outlives the quick window, so without this the offer only ever reached
    // the sub-400ms path. Only the digest-bearing object shape passes.
    if (isReusableBackupOffer(error?.reusableBackup)) {
      data.reusableBackup = error.reusableBackup;
    }
    publish(operationId, { event: "error", data });
    return true;
  };

  const subscribe = ({ operationId, req, res }) => {
    const state = getOperation(operationId);
    if (!state) {
      return false;
    }
    res.status(200);
    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("X-Accel-Buffering", "no");
    res.flushHeaders?.();
    res.write(": connected\n\n");
    // A browser that reconnects sends the id of the last event it saw; the
    // replay resumes after it instead of repeating the whole operation.
    const lastEventId = Number.parseInt(String(req?.headers?.["last-event-id"] ?? ""), 10);
    for (const event of state.events) {
      if (Number.isFinite(lastEventId) && Number(event.id) <= lastEventId) continue;
      res.write(formatSseEvent(event));
    }
    state.subscribers.add(res);
    const heartbeat = setInterval(() => {
      try {
        res.write(": ping\n\n");
      } catch {}
    }, heartbeatMs);
    heartbeat.unref?.();
    const close = () => {
      clearInterval(heartbeat);
      state.subscribers.delete(res);
      if (isReapable(state, Date.now())) operations.delete(state.id);
    };
    req.on("close", close);
    return true;
  };

  return {
    createOperation,
    publish,
    complete,
    fail,
    subscribe,
    getOperation,
  };
};

module.exports = {
  createOperationEventsService,
};
