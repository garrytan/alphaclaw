const { callGateway } = require("./gateway-call");
const {
  classifySessionKey,
  parseRelaySessionKey,
  parseSessionDeliveryRoute,
} = require("./utils/session-keys");

const kActivitySessionLimit = 200;
const kActivityTimeoutMs = 10_000;
const kDeferredProbeTimeoutMs = 10_000;
const kMaxRecencyPages = 25;
const kClockSkewNoticeMs = 60_000;
const kTranscriptTailLimit = 20;
const kMaxTranscriptInspections = 10;
const kTranscriptInspectTimeoutMs = 2_500;
const kTranscriptInspectTotalBudgetMs = 3_500;
const kMinTranscriptInspectBudgetMs = 250;
const kMinValidEpochMs = 1_000_000_000_000;
const kBackgroundDeliveryMirrorKinds = new Set([
  "cron-direct-delivery-context",
  "subagent-completion-direct",
]);

const kKnownChannels = new Set([
  "telegram",
  "discord",
  "slack",
  "whatsapp",
  "signal",
  "imessage",
  "webchat",
  "relay",
  "cron",
  "subagent",
  "hook",
  "internal",
]);

const classifyActivityKind = (key, route) => {
  if (!key || key === "unknown") return "other";
  if (key === "global") return "global";
  if (parseRelaySessionKey(key)) return "relay";
  if (/^agent:[^:]+:subagent(?::|$)/.test(key)) return "subagent";
  if (/:cron(?::|$)/.test(key)) return "cron";
  if (/^agent:[^:]+:hook(?::|$)/.test(key)) return "hook";
  const keyKind = classifySessionKey(key);
  if (
    keyKind === "telegram-topic" ||
    keyKind === "telegram-group" ||
    keyKind === "telegram-dm" ||
    keyKind === "direct"
  ) {
    return keyKind;
  }
  if (route) {
    if (route.scope === "direct") return "dm";
    if (route.scope === "group") return route.threadId ? "topic" : "group";
    if (route.scope === "channel") return "channel";
  }
  return "other";
};

const classifyActivityChannel = (row, kind, route) => {
  if (kind === "relay" || kind === "subagent" || kind === "cron" || kind === "hook") {
    return kind;
  }
  const raw = String(
    route?.channel ||
      row?.deliveryContext?.channel ||
      row?.origin?.provider ||
      row?.origin?.surface ||
      row?.channel ||
      "",
  )
    .trim()
    .toLowerCase();
  if (!raw) return "internal";
  return kKnownChannels.has(raw) ? raw : "other";
};

const inspectActiveRunsForRow = (row) => {
  const runIds = Array.isArray(row?.activeRunIds)
    ? row.activeRunIds.filter((id) => typeof id === "string" && id.trim())
    : [];
  if (runIds.length > 0) {
    return { count: runIds.length, exact: true };
  }
  return { count: 1, exact: false };
};

const sortCountMap = (counts) =>
  Object.fromEntries(
    Object.keys(counts)
      .sort()
      .map((key) => [key, counts[key]]),
  );

const summarizeActiveSessions = (body, { observedAtMs = Date.now() } = {}) => {
  const rows = Array.isArray(body?.sessions) ? body.sessions : [];
  let activeRunCount = 0;
  let activeSessionCount = 0;
  let oldestRunAgeMs = null;
  let allRunIdsPresent = true;
  const byKind = Object.create(null);
  const byChannel = Object.create(null);

  for (const row of rows) {
    if (!row || row.hasActiveRun !== true) continue;
    const key = String(row.key || row.sessionKey || "").trim();
    const route = parseSessionDeliveryRoute(key);
    const kind = classifyActivityKind(key, route);
    const channel = classifyActivityChannel(row, kind, route);
    const { count: runCount, exact } = inspectActiveRunsForRow(row);
    if (!exact) allRunIdsPresent = false;

    activeSessionCount += 1;
    activeRunCount += runCount;
    byKind[kind] = (byKind[kind] || 0) + runCount;
    byChannel[channel] = (byChannel[channel] || 0) + runCount;

    if (Number.isFinite(row.startedAt) && row.startedAt > 0) {
      const ageMs = Math.max(0, Math.floor(observedAtMs - row.startedAt));
      oldestRunAgeMs = oldestRunAgeMs === null ? ageMs : Math.max(oldestRunAgeMs, ageMs);
    }
  }

  const truncated = Boolean(body?.hasMore || body?.truncated);
  return {
    activeRunCount,
    activeSessionCount,
    runCountExact: !truncated && allRunIdsPresent,
    oldestRunAgeMs,
    byKind: sortCountMap(byKind),
    byChannel: sortCountMap(byChannel),
    truncated,
  };
};

const readGatewayActivity = async ({
  clawCmd,
  isGatewayRunning,
  isOnboarded,
  nowMs = Date.now,
  timeoutMs = kActivityTimeoutMs,
} = {}) => {
  const observedAtMs = nowMs();
  if (typeof isOnboarded === "function" && !isOnboarded()) {
    return {
      ok: true,
      available: false,
      reason: "not_onboarded",
      gatewayRunning: false,
      activeRunCount: 0,
      activeSessionCount: 0,
      runCountExact: true,
      oldestRunAgeMs: null,
      byKind: {},
      byChannel: {},
      truncated: false,
      observedAtMs,
    };
  }
  const running = typeof isGatewayRunning === "function" ? !!(await isGatewayRunning()) : true;
  if (!running) {
    return {
      ok: true,
      available: false,
      reason: "gateway_stopped",
      gatewayRunning: false,
      activeRunCount: null,
      activeSessionCount: null,
      runCountExact: false,
      oldestRunAgeMs: null,
      byKind: {},
      byChannel: {},
      truncated: false,
      observedAtMs,
    };
  }
  if (typeof clawCmd !== "function") {
    return {
      ok: true,
      available: false,
      reason: "rpc_unavailable",
      gatewayRunning: true,
      activeRunCount: null,
      activeSessionCount: null,
      runCountExact: false,
      oldestRunAgeMs: null,
      byKind: {},
      byChannel: {},
      truncated: false,
      observedAtMs,
    };
  }
  let rpc;
  try {
    rpc = await callGateway(
      clawCmd,
      "sessions.list",
      {
        activeOnly: true,
        includeGlobal: true,
        includeUnknown: true,
        limit: kActivitySessionLimit,
        rowMode: "compact",
      },
      { timeoutMs },
    );
  } catch {
    rpc = { ok: false, body: null };
  }
  if (!rpc?.ok || !rpc.body || !Array.isArray(rpc.body.sessions)) {
    return {
      ok: true,
      available: false,
      reason: "rpc_unavailable",
      gatewayRunning: true,
      activeRunCount: null,
      activeSessionCount: null,
      runCountExact: false,
      oldestRunAgeMs: null,
      byKind: {},
      byChannel: {},
      truncated: false,
      observedAtMs,
    };
  }
  const completedAtMs = nowMs();
  return {
    ok: true,
    available: true,
    reason: null,
    gatewayRunning: true,
    ...summarizeActiveSessions(rpc.body, { observedAtMs: completedAtMs }),
    observedAtMs: completedAtMs,
  };
};

// Mirrors OpenClaw 2026.12+ sessionActivityTimestamp (src/shared/session-activity-timestamp.ts):
// max(lastActivityAt, lastInteractionAt) when either is a positive finite number,
// otherwise updatedAt, otherwise createdAt.
const computeSessionActivityTimestamp = (row) => {
  const lastActivity = Number(row?.lastActivityAt);
  const lastInteraction = Number(row?.lastInteractionAt);
  const hasActivity = Number.isFinite(lastActivity) && lastActivity > 0;
  const hasInteraction = Number.isFinite(lastInteraction) && lastInteraction > 0;
  if (hasActivity || hasInteraction) {
    return Math.max(hasActivity ? lastActivity : 0, hasInteraction ? lastInteraction : 0);
  }
  const updated = Number(row?.updatedAt);
  if (Number.isFinite(updated) && updated > 0) return updated;
  const created = Number(row?.createdAt);
  if (Number.isFinite(created) && created > 0) return created;
  return null;
};

const isVerifiedNonHumanSessionRow = (row, key, route) => {
  const kind = classifyActivityKind(key, route);
  if (kind === "cron" || kind === "subagent" || kind === "relay" || kind === "hook") {
    return true;
  }
  if (/:heartbeat(?::|$)/.test(key)) return true;
  if (typeof row?.heartbeatIsolatedBaseSessionKey === "string" && row.heartbeatIsolatedBaseSessionKey.trim()) {
    return true;
  }
  if (String(row?.kind || "").trim().toLowerCase() === "system") return true;
  if (key === "global") {
    const channel = classifyActivityChannel(row, kind, route);
    const hasInteraction = Number.isFinite(Number(row?.lastInteractionAt)) && Number(row.lastInteractionAt) > 0;
    if (channel === "internal" && !hasInteraction) return true;
  }
  return false;
};

const isOpenClawBackgroundArtifactMessage = (message) => {
  if (!message || typeof message !== "object" || Array.isArray(message)) return false;
  if (message.role !== "assistant" || message.provider !== "openclaw") return false;
  if (message.model === "automation-result") return true;
  if (message.model === "delivery-mirror") {
    const mirror = message.openclawDeliveryMirror;
    const mirrorKind =
      mirror && typeof mirror === "object" && !Array.isArray(mirror) ? mirror.kind : null;
    return typeof mirrorKind === "string" && kBackgroundDeliveryMirrorKinds.has(mirrorKind);
  }
  return false;
};

const parseEpochMs = (raw) => {
  if (typeof raw === "number") {
    return Number.isFinite(raw) && raw >= kMinValidEpochMs ? raw : null;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    const numeric = /^\d+(?:\.\d+)?$/.test(trimmed) ? Number(trimmed) : Date.parse(trimmed);
    return Number.isFinite(numeric) && numeric >= kMinValidEpochMs ? numeric : null;
  }
  return null;
};

const extractTranscriptMessageTimestamps = (message) => {
  if (!message || typeof message !== "object" || Array.isArray(message)) return null;
  const hasMessageTs =
    message.timestamp !== undefined && message.timestamp !== null && message.timestamp !== "";
  const messageTs = hasMessageTs ? parseEpochMs(message.timestamp) : null;
  if (hasMessageTs && messageTs === null) return null;

  const meta =
    message.__openclaw && typeof message.__openclaw === "object" && !Array.isArray(message.__openclaw)
      ? message.__openclaw
      : null;
  const hasRecordTs =
    meta !== null &&
    meta.recordTimestampMs !== undefined &&
    meta.recordTimestampMs !== null &&
    meta.recordTimestampMs !== "";
  const recordTs = hasRecordTs ? parseEpochMs(meta.recordTimestampMs) : null;
  if (hasRecordTs && recordTs === null) return null;

  if (messageTs === null && recordTs === null) return null;
  const maxTs =
    messageTs !== null && recordTs !== null
      ? Math.max(messageTs, recordTs)
      : (messageTs ?? recordTs);
  return { messageTs, recordTs, maxTs };
};

const extractTranscriptMessageTimestampMs = (message) => {
  const parsed = extractTranscriptMessageTimestamps(message);
  return parsed ? parsed.maxTs : null;
};

const evaluateTranscriptTailForQuietWindow = (
  messages,
  { quietCutoffMs, candidateTs = null, sampleNow = null } = {},
) => {
  if (!Array.isArray(messages) || messages.length === 0) {
    return {
      discounted: false,
      effectiveHumanTs: null,
      observedHumanTs: null,
      clockSkewDetected: false,
      reason: "empty_transcript",
    };
  }
  if (!Number.isFinite(quietCutoffMs) || quietCutoffMs <= 0) {
    return {
      discounted: false,
      effectiveHumanTs: null,
      observedHumanTs: null,
      clockSkewDetected: false,
      reason: "invalid_cutoff",
    };
  }

  let hasMissingTimestamp = false;
  let clockSkewDetected = false;
  let hasFutureTimestamp = false;
  let firstMessagePredatesCutoff = false;
  let sawInWindowMessage = false;
  let hasOutOfOrderPreCutoff = false;
  let hasRecentNonArtifact = false;
  let observedHumanTs = null;
  let latestPreCutoffHumanTs = null;
  let hasRecentArtifact = false;
  let hasMatchingArtifact = false;
  const requireCandidateMatch = Number.isFinite(candidateTs) && candidateTs > 0;
  if (Number.isFinite(sampleNow) && requireCandidateMatch && candidateTs > sampleNow) {
    hasFutureTimestamp = true;
    if (candidateTs > sampleNow + kClockSkewNoticeMs) {
      clockSkewDetected = true;
    }
  }

  for (let i = 0; i < messages.length; i += 1) {
    const msg = messages[i];
    const isArtifact = isOpenClawBackgroundArtifactMessage(msg);
    const parsed = extractTranscriptMessageTimestamps(msg);
    if (parsed === null) {
      hasMissingTimestamp = true;
      continue;
    }
    const { messageTs, recordTs, maxTs } = parsed;
    if (Number.isFinite(sampleNow) && maxTs > sampleNow) {
      hasFutureTimestamp = true;
      if (maxTs > sampleNow + kClockSkewNoticeMs) {
        clockSkewDetected = true;
      }
    }
    if (!isArtifact) {
      if (observedHumanTs === null || maxTs > observedHumanTs) {
        observedHumanTs = maxTs;
      }
    }
    if (maxTs < quietCutoffMs) {
      if (i === 0) {
        firstMessagePredatesCutoff = true;
      } else if (sawInWindowMessage) {
        hasOutOfOrderPreCutoff = true;
      }
      if (!isArtifact && (latestPreCutoffHumanTs === null || maxTs > latestPreCutoffHumanTs)) {
        latestPreCutoffHumanTs = maxTs;
      }
      continue;
    }
    sawInWindowMessage = true;
    if (!isArtifact) {
      hasRecentNonArtifact = true;
      continue;
    }
    hasRecentArtifact = true;
    if (requireCandidateMatch && (messageTs === candidateTs || recordTs === candidateTs)) {
      hasMatchingArtifact = true;
    }
  }

  if (clockSkewDetected || hasFutureTimestamp) {
    return {
      discounted: false,
      effectiveHumanTs: null,
      observedHumanTs,
      clockSkewDetected,
      reason: "future_timestamp",
    };
  }
  if (hasMissingTimestamp) {
    return {
      discounted: false,
      effectiveHumanTs: null,
      observedHumanTs,
      clockSkewDetected: false,
      reason: "missing_timestamp",
    };
  }
  if (hasRecentNonArtifact) {
    return {
      discounted: false,
      effectiveHumanTs: null,
      observedHumanTs,
      clockSkewDetected: false,
      reason: "recent_non_artifact",
    };
  }
  if (!firstMessagePredatesCutoff || hasOutOfOrderPreCutoff) {
    return {
      discounted: false,
      effectiveHumanTs: null,
      observedHumanTs,
      clockSkewDetected: false,
      reason: "tail_does_not_predate_cutoff",
    };
  }
  if (!hasRecentArtifact) {
    return {
      discounted: false,
      effectiveHumanTs: null,
      observedHumanTs,
      clockSkewDetected: false,
      reason: "no_recent_artifact",
    };
  }
  if (requireCandidateMatch && !hasMatchingArtifact) {
    return {
      discounted: false,
      effectiveHumanTs: null,
      observedHumanTs,
      clockSkewDetected: false,
      reason: "candidate_timestamp_mismatch",
    };
  }

  return {
    discounted: true,
    effectiveHumanTs: latestPreCutoffHumanTs,
    observedHumanTs,
    clockSkewDetected: false,
    reason: "background_artifacts_only",
  };
};

const parsePreflightBody = (body) => {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  if (typeof body.safe !== "boolean") return null;
  const counts = body.counts && typeof body.counts === "object" && !Array.isArray(body.counts) ? body.counts : null;
  if (!counts) return null;
  const numericFields = [
    "queueSize",
    "pendingReplies",
    "embeddedRuns",
    "cronRuns",
    "backgroundExecSessions",
    "rootRequests",
    "agentRuns",
    "acpRuns",
    "mediaRuns",
    "sessionAdmissions",
    "sessionMutations",
    "chatRuns",
    "queuedTurns",
    "terminalPersistence",
    "terminalSessions",
  ];
  let sum = 0;
  const normalizedCounts = {};
  for (const field of numericFields) {
    if (counts[field] === undefined) continue;
    const val = Number(counts[field]);
    if (!Number.isFinite(val) || val < 0) return null;
    normalizedCounts[field] = val;
    sum += val;
  }
  const totalRaw = counts.totalActive !== undefined ? Number(counts.totalActive) : sum;
  if (!Number.isFinite(totalRaw) || totalRaw < 0) return null;
  const totalActive = Math.max(totalRaw, sum);
  const blockers = Array.isArray(body.blockers)
    ? body.blockers.map((item) => (typeof item === "string" ? item : String(item?.message || item?.kind || ""))).filter(Boolean).slice(0, 12)
    : [];
  return {
    safe: body.safe === true && totalActive === 0,
    totalActive,
    counts: { ...normalizedCounts, totalActive },
    blockers,
  };
};

const callProbeRpc = async ({
  readGatewayRpc,
  clawCmd,
  method,
  params,
  remainingMs,
  skipWs = false,
}) => {
  if (remainingMs() <= 0) return { ok: false, reason: "probe_timeout", transport: "none", wsFailed: false };
  let wsFailed = false;
  if (!skipWs && typeof readGatewayRpc === "function") {
    const wsBudget = Math.min(remainingMs(), 4000);
    if (wsBudget > 0) {
      try {
        const body = await readGatewayRpc(method, params, { timeoutMs: wsBudget });
        if (body && typeof body === "object") {
          return { ok: true, body, transport: "ws", wsFailed: false };
        }
        wsFailed = true;
      } catch (err) {
        if (err?.gatewayResponded === true) {
          return { ok: false, reason: "rpc_unavailable", transport: "ws", wsFailed: false };
        }
        wsFailed = true;
      }
    }
  }
  const cliBudget = remainingMs();
  if (cliBudget <= 0) return { ok: false, reason: "probe_timeout", transport: "none", wsFailed };
  if (typeof clawCmd !== "function") {
    return { ok: false, reason: "rpc_unavailable", transport: "none", wsFailed };
  }
  try {
    const rpc = await callGateway(clawCmd, method, params, { timeoutMs: cliBudget });
    if (rpc?.ok && rpc.body && typeof rpc.body === "object") {
      return { ok: true, body: rpc.body, transport: "cli", wsFailed };
    }
    return { ok: false, reason: "rpc_unavailable", transport: "cli", wsFailed };
  } catch {
    return {
      ok: false,
      reason: remainingMs() <= 0 ? "probe_timeout" : "rpc_unavailable",
      transport: "cli",
      wsFailed,
    };
  }
};

// Complete fail-closed probe for deferred idle restarts (F6):
//   1. Single monotonic deadline across presence, paginated sessions.list,
//      CLI fallback, and gateway.restart.preflight.
//   2. Tracks earliestObservedAtMs so provisional checking can verify <=5s freshness.
//   3. Runs gateway.restart.preflight LAST so work started during recency
//      pagination is never missed.
//   4. Keeps preflight active work, session active runs, and local chat-ws
//      live counts cleanly separated (never double-counted).
const readDeferredRestartProbe = async (
  {
    clawCmd = null,
    readGatewayRpc = null,
    inspectGatewayPresence = null,
    isGatewayRunning = null,
    isOnboarded = null,
    getChatActivityCounts = null,
    nowMs = Date.now,
    maxPages = kMaxRecencyPages,
    pageLimit = kActivitySessionLimit,
    maxTranscriptInspections = kMaxTranscriptInspections,
    transcriptTailLimit = kTranscriptTailLimit,
  } = {},
  { quietMs = 0, timeoutMs = kDeferredProbeTimeoutMs } = {},
) => {
  const startedAt = nowMs();
  const deadlineAt = startedAt + Math.max(250, Number(timeoutMs) || kDeferredProbeTimeoutMs);
  const remainingMs = () => Math.max(0, deadlineAt - nowMs());

  const failClosed = (blockedBy, extra = {}) => ({
    ok: true,
    available: false,
    quiet: false,
    gatewayRunning: true,
    blockedBy: Array.isArray(blockedBy) ? blockedBy : [blockedBy],
    preflightActiveWorkCount: null,
    preflightCounts: null,
    sessionActiveRunCount: null,
    chatBridgeLiveCount: null,
    lastHumanInteractionAt: null,
    humanQuietAgeMs: null,
    quietRemainingMs: null,
    truncated: false,
    clockSkewDetected: false,
    earliestObservedAtMs: startedAt,
    observedAtMs: nowMs(),
    probeTransport: "none",
    ...extra,
  });

  if (typeof isOnboarded === "function" && !isOnboarded()) {
    return failClosed(["not_onboarded"], { gatewayRunning: false });
  }

  // Tri-state gateway presence check
  let presenceState = "running";
  if (typeof inspectGatewayPresence === "function") {
    try {
      const presence = await inspectGatewayPresence();
      presenceState = presence?.state || "unverified";
    } catch {
      presenceState = "unverified";
    }
  } else if (typeof isGatewayRunning === "function") {
    try {
      presenceState = (await isGatewayRunning()) ? "running" : "absent";
    } catch {
      presenceState = "unverified";
    }
  }
  if (presenceState === "unverified") {
    return failClosed(["gateway_presence_unverified"], { gatewayRunning: false });
  }
  if (presenceState === "absent") {
    return {
      ok: true,
      available: true,
      quiet: true,
      gatewayRunning: false,
      blockedBy: [],
      preflightActiveWorkCount: 0,
      preflightCounts: null,
      sessionActiveRunCount: 0,
      chatBridgeLiveCount: 0,
      lastHumanInteractionAt: null,
      humanQuietAgeMs: null,
      quietRemainingMs: 0,
      truncated: false,
      clockSkewDetected: false,
      earliestObservedAtMs: startedAt,
      observedAtMs: nowMs(),
      probeTransport: "presence_absent",
    };
  }

  let chatBridgeLiveCount = 0;
  if (typeof getChatActivityCounts === "function") {
    try {
      const counts = getChatActivityCounts();
      chatBridgeLiveCount = Math.max(0, Number(counts?.live) || 0);
    } catch {
      return failClosed(["chat_bridge_unverified"]);
    }
  }

  // Step 1: Paginated admin sessions.list scan across all agents & archived rows.
  // On OpenClaw 2026.12+, sortBy:"activity" with archived:"all" (and no ownerFirst)
  // k-way merges active and archived partitions strictly descending by
  // sessionActivityTimestamp (max(lastActivityAt, lastInteractionAt), falling back
  // to updatedAt then createdAt), without pin-first reordering (unlike "updatedAt")
  // and without pushing rows missing lastInteractionAt to 0 (unlike "lastInteractionAt").
  // Because every human candidateTs is <= computeSessionActivityTimestamp(row),
  // once a monotonically non-increasing page crosses strictly below quietCutoffMs
  // (or proves recent human activity), no later active or archived page can affect
  // quietness (global active work is still checked by gateway.restart.preflight in Step 2).
  const requestedQuietMs = Math.max(0, Number(quietMs) || 0);
  const quietCutoffMs = requestedQuietMs > 0 ? startedAt - requestedQuietMs : null;
  const effectiveMaxInspections = Math.max(0, Number(maxTranscriptInspections) || 0);
  const effectiveTailLimit = Math.max(1, Number(transcriptTailLimit) || kTranscriptTailLimit);
  const transcriptInspectDeadlineAt = Math.min(
    deadlineAt,
    startedAt + kTranscriptInspectTotalBudgetMs,
  );
  const inspectedCache = new Map();
  let offset = 0;
  let pages = 0;
  let truncated = false;
  let sessionActiveRunCount = 0;
  let lastHumanInteractionAt = null;
  let clockSkewDetected = false;
  let sessionsTransport = "none";
  let skipWsForRest = false;
  let transcriptInspections = 0;

  while (pages < maxPages) {
    if (remainingMs() <= 0) {
      return failClosed(["probe_timeout"], { chatBridgeLiveCount });
    }
    const pageRpc = await callProbeRpc({
      readGatewayRpc,
      clawCmd,
      method: "sessions.list",
      params: {
        includeGlobal: true,
        includeUnknown: true,
        archived: "all",
        sortBy: "activity",
        limit: pageLimit,
        offset,
        rowMode: "compact",
      },
      remainingMs,
      skipWs: skipWsForRest,
    });
    if (!pageRpc.ok || !Array.isArray(pageRpc.body?.sessions)) {
      const reason = pageRpc.reason === "probe_timeout" ? "probe_timeout" : "sessions_unavailable";
      return failClosed([reason], { chatBridgeLiveCount, probeTransport: pageRpc.transport });
    }
    sessionsTransport = pageRpc.transport;
    if (sessionsTransport === "cli" || (pageRpc.wsFailed && typeof clawCmd === "function")) {
      skipWsForRest = true;
    }
    pages += 1;
    const rows = pageRpc.body.sessions;
    const sampleNow = nowMs();

    let prevSortTs = Infinity;
    let isMonotonicDesc = rows.length > 0;
    let lastValidSortTs = null;

    for (const row of rows) {
      if (!row || typeof row !== "object") continue;
      const key = String(row.key || row.sessionKey || "").trim();
      const route = parseSessionDeliveryRoute(key);

      const sortTsRaw = computeSessionActivityTimestamp(row);
      if (sortTsRaw !== null) {
        if (sortTsRaw > prevSortTs) isMonotonicDesc = false;
        prevSortTs = sortTsRaw;
        lastValidSortTs = sortTsRaw;
      } else {
        // Missing sort timestamp on a row means we cannot prove later rows are older.
        isMonotonicDesc = false;
      }

      if (row.hasActiveRun === true) {
        const { count } = inspectActiveRunsForRow(row);
        sessionActiveRunCount += count;
      } else if (
        Number(row.backgroundProcessCount) > 0 ||
        row.hasActiveSubagentRun === true
      ) {
        sessionActiveRunCount += Math.max(1, Number(row.backgroundProcessCount) || 0);
      }

      if (isVerifiedNonHumanSessionRow(row, key, route)) continue;

      const rawInteraction = Number(row.lastInteractionAt);
      let candidateTs = null;
      if (Number.isFinite(rawInteraction) && rawInteraction > 0) {
        candidateTs = rawInteraction;
      } else if (row.lastInteractionAt === undefined && !row.archivedAt) {
        const rawActivity = Number(row.lastActivityAt);
        if (Number.isFinite(rawActivity) && rawActivity > 0) {
          candidateTs = rawActivity;
        } else {
          const rawUpdated = Number(row.updatedAt);
          if (Number.isFinite(rawUpdated) && rawUpdated > 0) candidateTs = rawUpdated;
        }
      }
      if (candidateTs !== null) {
        let effectiveTs = candidateTs;
        const applyVerdict = (verdict) => {
          if (verdict.clockSkewDetected) {
            clockSkewDetected = true;
          }
          if (verdict.discounted) {
            effectiveTs = verdict.effectiveHumanTs;
          } else if (verdict.observedHumanTs !== null && verdict.observedHumanTs > effectiveTs) {
            effectiveTs = verdict.observedHumanTs;
          }
        };
        if (candidateTs > sampleNow + kClockSkewNoticeMs) {
          clockSkewDetected = true;
        } else if (candidateTs > sampleNow) {
          // Never discount a future candidate timestamp (1..60s ahead of sampleNow);
          // keep candidateTs so humanQuietAgeMs clamps to 0ms and stays blocking.
        } else if (
          quietCutoffMs !== null &&
          candidateTs >= quietCutoffMs &&
          !(lastHumanInteractionAt !== null && lastHumanInteractionAt > quietCutoffMs && candidateTs <= lastHumanInteractionAt) &&
          key
        ) {
          const rowAgentId =
            typeof row.agentId === "string" && row.agentId.trim() ? row.agentId.trim() : null;
          const inspectCacheKey = `${rowAgentId || ""}\0${key}\0${candidateTs}`;
          if (inspectedCache.has(inspectCacheKey)) {
            applyVerdict(inspectedCache.get(inspectCacheKey));
          } else if (
            transcriptInspections < effectiveMaxInspections &&
            transcriptInspectDeadlineAt - nowMs() >= kMinTranscriptInspectBudgetMs
          ) {
            transcriptInspections += 1;
            const inspectDeadlineAt = Math.min(
              transcriptInspectDeadlineAt,
              nowMs() + kTranscriptInspectTimeoutMs,
            );
            const tailParams =
              rowAgentId && !key.startsWith("agent:")
                ? { key, agentId: rowAgentId, limit: effectiveTailLimit }
                : { key, limit: effectiveTailLimit };
            const tailRpc = await callProbeRpc({
              readGatewayRpc,
              clawCmd,
              method: "sessions.get",
              params: tailParams,
              remainingMs: () => Math.max(0, inspectDeadlineAt - nowMs()),
              skipWs: skipWsForRest,
            });
            if (tailRpc.transport === "cli") {
              skipWsForRest = true;
            }
            if (tailRpc.ok && Array.isArray(tailRpc.body?.messages)) {
              const verdict = evaluateTranscriptTailForQuietWindow(tailRpc.body.messages, {
                quietCutoffMs,
                candidateTs,
                sampleNow: nowMs(),
              });
              inspectedCache.set(inspectCacheKey, verdict);
              applyVerdict(verdict);
            } else {
              inspectedCache.set(inspectCacheKey, {
                discounted: false,
                effectiveHumanTs: null,
                observedHumanTs: null,
                clockSkewDetected: false,
              });
            }
          }
        }
        if (effectiveTs !== null && (lastHumanInteractionAt === null || effectiveTs > lastHumanInteractionAt)) {
          lastHumanInteractionAt = effectiveTs;
        }
      }
    }

    // Early exit when no human quiet window is configured (preflight checks all active work),
    // when clock skew or a human interaction strictly inside the startedAt-anchored quiet window
    // was already proven, or when the monotonically descending page crossed strictly below quietCutoffMs.
    if (requestedQuietMs <= 0) break;
    if (clockSkewDetected) break;
    if (lastHumanInteractionAt !== null && lastHumanInteractionAt > quietCutoffMs) break;
    if (isMonotonicDesc && lastValidSortTs !== null && lastValidSortTs < quietCutoffMs) break;

    const hasMore = Boolean(pageRpc.body.hasMore || pageRpc.body.truncated);
    if (!hasMore) break;
    const nextOffset = Number(pageRpc.body.nextOffset);
    if (!Number.isInteger(nextOffset) || nextOffset <= offset) {
      truncated = true;
      break;
    }
    offset = nextOffset;
    if (pages >= maxPages) {
      truncated = true;
      break;
    }
  }

  // Step 2: Run gateway.restart.preflight LAST (F6) inside the remaining deadline
  // so active work starting during recency pagination is never missed.
  if (remainingMs() <= 0) {
    return failClosed(["probe_timeout"], {
      chatBridgeLiveCount,
      sessionActiveRunCount,
      lastHumanInteractionAt,
      truncated,
      clockSkewDetected,
      probeTransport: sessionsTransport,
    });
  }
  const preflightRpc = await callProbeRpc({
    readGatewayRpc,
    clawCmd,
    method: "gateway.restart.preflight",
    params: {},
    remainingMs,
    skipWs: skipWsForRest,
  });
  if (!preflightRpc.ok) {
    const reason = preflightRpc.reason === "probe_timeout" ? "probe_timeout" : "preflight_unavailable";
    return failClosed([reason], {
      chatBridgeLiveCount,
      sessionActiveRunCount,
      lastHumanInteractionAt,
      truncated,
      clockSkewDetected,
      probeTransport: preflightRpc.transport,
    });
  }
  const parsedPreflight = parsePreflightBody(preflightRpc.body);
  if (!parsedPreflight) {
    return failClosed(["preflight_unavailable"], {
      chatBridgeLiveCount,
      sessionActiveRunCount,
      lastHumanInteractionAt,
      truncated,
      clockSkewDetected,
      probeTransport: preflightRpc.transport,
    });
  }

  // Re-read local chat-ws live count right alongside final preflight verdict.
  if (typeof getChatActivityCounts === "function") {
    try {
      const counts = getChatActivityCounts();
      chatBridgeLiveCount = Math.max(chatBridgeLiveCount, Number(counts?.live) || 0);
    } catch {
      return failClosed(["chat_bridge_unverified"]);
    }
  }

  const completedAtMs = nowMs();
  const effectiveQuietMs = Math.max(0, Number(quietMs) || 0);
  // Anchor quiet age to startedAt (matching quietCutoffMs and pagination early-exit)
  // so slow RPCs cannot age a boundary interaction past the quiet window into a false
  // quiet: true; future timestamps clamp age to 0ms.
  const humanQuietAgeMs =
    lastHumanInteractionAt === null
      ? null
      : Math.max(0, startedAt - lastHumanInteractionAt);
  const quietRemainingMs =
    effectiveQuietMs <= 0 || humanQuietAgeMs === null
      ? 0
      : Math.max(0, effectiveQuietMs - humanQuietAgeMs);

  const blockedBy = [];
  if (!parsedPreflight.safe || parsedPreflight.totalActive > 0 || sessionActiveRunCount > 0) {
    blockedBy.push("active_work");
  }
  if (chatBridgeLiveCount > 0) {
    blockedBy.push("active_chat_bridge");
  }
  if (truncated) {
    blockedBy.push("activity_truncated");
  }
  if (effectiveQuietMs > 0 && quietRemainingMs > 0) {
    blockedBy.push("recent_human_activity");
  }
  if (clockSkewDetected && effectiveQuietMs > 0 && !blockedBy.includes("recent_human_activity")) {
    blockedBy.push("recent_human_activity");
  }

  return {
    ok: true,
    available: true,
    quiet: blockedBy.length === 0,
    gatewayRunning: true,
    blockedBy,
    preflightActiveWorkCount: parsedPreflight.totalActive,
    preflightCounts: parsedPreflight.counts,
    preflightBlockers: parsedPreflight.blockers,
    sessionActiveRunCount,
    chatBridgeLiveCount,
    lastHumanInteractionAt,
    humanQuietAgeMs,
    quietRemainingMs,
    truncated,
    clockSkewDetected,
    earliestObservedAtMs: startedAt,
    observedAtMs: completedAtMs,
    probeTransport: preflightRpc.transport || sessionsTransport,
  };
};

const createGatewayActivityReader = (deps = {}) => {
  let inFlight = null;
  return ({ fresh = false } = {}) => {
    if (fresh) {
      return Promise.resolve().then(() => readGatewayActivity(deps));
    }
    if (!inFlight) {
      inFlight = Promise.resolve()
        .then(() => readGatewayActivity(deps))
        .finally(() => {
          inFlight = null;
        });
    }
    return inFlight;
  };
};

module.exports = {
  kActivitySessionLimit,
  kActivityTimeoutMs,
  kDeferredProbeTimeoutMs,
  kMaxRecencyPages,
  kTranscriptTailLimit,
  kMaxTranscriptInspections,
  summarizeActiveSessions,
  readGatewayActivity,
  createGatewayActivityReader,
  computeSessionActivityTimestamp,
  isVerifiedNonHumanSessionRow,
  isOpenClawBackgroundArtifactMessage,
  extractTranscriptMessageTimestampMs,
  evaluateTranscriptTailForQuietWindow,
  parsePreflightBody,
  readDeferredRestartProbe,
};
