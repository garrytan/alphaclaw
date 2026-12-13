const crypto = require("crypto");
const { redactLine } = require("./utils/redact");

const kSourceTagPattern = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const kCallerTagPattern = kSourceTagPattern;
const kIdempotencyKeyPattern = /^[A-Za-z0-9._:-]{1,128}$/;
const kQueueIdPattern = /^[A-Za-z0-9_-]{4,80}$/;
const kRestartProtocolHeader = "x-alphaclaw-restart-protocol";
const kRestartProtocolVersion = "2";
const kClientHeader = "x-alphaclaw-client";
const kLongWaitThresholdMs = 6 * 60 * 60 * 1000;

const kAllowedBlockerKinds = Object.freeze(
  new Set([
    "active_work",
    "recent_human_activity",
    "probe_unavailable",
    "recency_scan_inconclusive",
    "box_lock_held",
    "gateway_state_unknown",
    "not_onboarded",
    "graceful_ask_unavailable",
    "prelaunch_refused",
    "recovery_pending",
  ]),
);

const sanitizeBlockerKinds = (list) => {
  if (!Array.isArray(list)) return [];
  const out = [];
  const seen = new Set();
  for (const item of list) {
    const value = String(item || "").trim();
    if (!kAllowedBlockerKinds.has(value) || seen.has(value)) continue;
    seen.add(value);
    out.push(value);
  }
  return out;
};

const hasSameOriginBrowserMetadata = (req) => {
  const headers = req?.headers || {};
  const fetchSite = String(headers["sec-fetch-site"] || "").trim().toLowerCase();
  if (fetchSite === "same-origin") return true;
  const origin = String(headers.origin || "").trim();
  const host = String(headers.host || "").trim();
  if (!origin || !host) return false;
  try {
    const parsed = new URL(origin);
    return parsed.host.toLowerCase() === host.toLowerCase();
  } catch {
    return false;
  }
};

const redactCallerText = (value, { collectSecrets = null, maxLength = 200 } = {}) => {
  if (value === undefined || value === null) return null;
  const secrets = typeof collectSecrets === "function" ? collectSecrets() : null;
  const cleaned = redactLine(String(value), { secrets, maxLength });
  return cleaned || null;
};

const normalizeSourceTag = (value) => {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || !kCallerTagPattern.test(trimmed)) return null;
  return trimmed;
};

const sanitizeReason = (value, opts = {}) =>
  redactCallerText(value, { ...opts, maxLength: 200 });

const resolveRestartAttribution = (
  req,
  body = {},
  { collectSecrets = null, defaultTag = "restart" } = {},
) => {
  const rawSource = body?.source;
  let callerTag = defaultTag;
  if (rawSource !== undefined && rawSource !== null && rawSource !== "") {
    if (typeof rawSource !== "string" || !kCallerTagPattern.test(rawSource.trim())) {
      return {
        ok: false,
        field: "source",
        code: "invalid_restart_source",
        error: "source must be 1–40 characters matching [A-Za-z0-9._-] with no colons.",
        hint: 'Pass a plain tag like "config_apply" or omit source; AlphaClaw adds the server namespace prefix.',
      };
    }
    callerTag = rawSource.trim();
  }

  const rawReason = body?.reason;
  if (rawReason !== undefined && rawReason !== null && typeof rawReason !== "string") {
    return {
      ok: false,
      field: "reason",
      code: "invalid_restart_reason",
      error: "reason must be a string.",
      hint: "Pass a short plain-text reason string (up to 200 characters) or omit reason.",
    };
  }

  const contextHeader = req?.headers?.["x-alphaclaw-request-context"];
  const redactedReason = redactCallerText(rawReason, { collectSecrets, maxLength: 200 });
  const redactedContext = redactCallerText(contextHeader, { collectSecrets, maxLength: 200 });
  const effectiveReason = redactedReason || redactedContext || null;

  const isAgent = req?.alphaclawActor?.type === "agent";
  const identity = req?.alphaclawIdentity || null;

  let principal;
  let reportedClient;
  let sourcePrefix;
  let isHumanAdmin;

  if (isAgent) {
    principal = "agent";
    reportedClient = "agent-cli";
    sourcePrefix = "agent";
    isHumanAdmin = false;
  } else if (identity) {
    const clientHeader = String(req?.headers?.[kClientHeader] || "").trim().toLowerCase();
    const isSetupUi = clientHeader === "setup-ui" && hasSameOriginBrowserMetadata(req);
    if (isSetupUi) {
      principal =
        identity.kind === "member" && identity.memberId
          ? `session_member:${String(identity.memberId).slice(0, 64)}`
          : "session_owner";
      reportedClient = "setup-ui";
    } else {
      principal = "api_cookie";
      reportedClient = "api";
    }
    sourcePrefix = "api";
    isHumanAdmin = identity.role === "admin";
  } else {
    const clientHeader = String(req?.headers?.[kClientHeader] || "").trim().toLowerCase();
    const isSetupUi = clientHeader === "setup-ui" && hasSameOriginBrowserMetadata(req);
    principal = isSetupUi ? "session_owner" : "api_cookie";
    reportedClient = isSetupUi ? "setup-ui" : "api";
    sourcePrefix = "api";
    isHumanAdmin = true;
  }

  const source = `${sourcePrefix}:${callerTag}`;
  const requestedBy = {
    principal,
    reportedClient,
    source,
  };

  return {
    ok: true,
    principal,
    reportedClient,
    callerTag,
    source,
    reason: effectiveReason,
    requestedBy,
    isAgent,
    isHumanAdmin,
  };
};

const sanitizeRequestedBy = (value) => {
  if (!value || typeof value !== "object") return null;
  const principal = typeof value.principal === "string" && value.principal ? value.principal.slice(0, 80) : null;
  const reportedClient = typeof value.reportedClient === "string" && value.reportedClient ? value.reportedClient.slice(0, 32) : null;
  const source = typeof value.source === "string" && value.source ? value.source.slice(0, 80) : null;
  if (!principal && !reportedClient && !source) return null;
  return { principal, reportedClient, source };
};

const sanitizeExecutedBy = (value) => {
  if (!value || typeof value !== "object") return null;
  const principal = typeof value.principal === "string" && value.principal ? value.principal.slice(0, 80) : null;
  const source = typeof value.source === "string" && value.source ? value.source.slice(0, 80) : null;
  const trigger = typeof value.trigger === "string" && value.trigger ? value.trigger.slice(0, 32) : null;
  if (!principal && !source && !trigger) return null;
  return { principal, source, trigger };
};

const buildExecutedBy = ({ principal = null, source = null, trigger = null } = {}) =>
  sanitizeExecutedBy({ principal, source, trigger });

const projectAttribution = (entry, audience = "admin") => {
  if (!entry || typeof entry !== "object") return null;
  const isExecuted = entry.trigger !== undefined && entry.reportedClient === undefined;
  const base = isExecuted ? sanitizeExecutedBy(entry) : sanitizeRequestedBy(entry);
  if (!base) return null;
  if (audience === "admin") return base;
  const principal =
    typeof base.principal === "string" && base.principal.startsWith("session_member:")
      ? "session_member"
      : base.principal;
  return {
    ...base,
    principal,
  };
};

const deriveRestartAttribution = (
  req,
  { sourceTag = null, reason = null, trigger = null, collectSecrets = null, defaultTag = "restart" } = {},
) => {
  const safeTag = sourceTag && kCallerTagPattern.test(String(sourceTag).trim())
    ? String(sourceTag).trim()
    : defaultTag;
  const resolved = resolveRestartAttribution(
    req,
    { source: safeTag, ...(reason !== undefined && reason !== null ? { reason } : {}) },
    { collectSecrets, defaultTag },
  );
  const principal = resolved.ok ? resolved.principal : (req?.alphaclawActor?.type === "agent" ? "agent" : "api_cookie");
  const reportedClient = resolved.ok ? resolved.reportedClient : "api";
  const source = resolved.ok ? resolved.source : `api:${defaultTag}`;
  const requestedBy = resolved.ok ? resolved.requestedBy : { principal, reportedClient, source };
  const resolvedTrigger = trigger || "immediate";
  return {
    principal,
    reportedClient,
    source,
    reason: resolved.ok ? resolved.reason : null,
    trigger: resolvedTrigger,
    requestedBy,
    executedBy: buildExecutedBy({ principal, source, trigger: resolvedTrigger }),
    isAgent: resolved.ok ? resolved.isAgent : req?.alphaclawActor?.type === "agent",
    isHumanAdmin: resolved.ok ? resolved.isHumanAdmin : req?.alphaclawActor?.type !== "agent",
  };
};

const projectLastCheckForAdmin = (lastCheck) => {
  if (!lastCheck || typeof lastCheck !== "object") return null;
  return {
    checkedAt: Number.isFinite(lastCheck.checkedAt) ? lastCheck.checkedAt : null,
    quiet: lastCheck.quiet === true,
    presence: typeof lastCheck.presence === "string" ? lastCheck.presence : "unknown",
    blockedBy: sanitizeBlockerKinds(lastCheck.blockedBy),
    counts: lastCheck.counts && typeof lastCheck.counts === "object"
      ? {
          preflightTotalActive: Number.isInteger(lastCheck.counts.preflightTotalActive)
            ? lastCheck.counts.preflightTotalActive
            : null,
          activeSessionRuns: Number.isInteger(lastCheck.counts.activeSessionRuns)
            ? lastCheck.counts.activeSessionRuns
            : null,
          activeChatLive: Number.isInteger(lastCheck.counts.activeChatLive)
            ? lastCheck.counts.activeChatLive
            : 0,
        }
      : null,
    lastHumanInteractionAtMs: Number.isFinite(lastCheck.lastHumanInteractionAtMs)
      ? lastCheck.lastHumanInteractionAtMs
      : null,
    quietRemainingMs: Number.isFinite(lastCheck.quietRemainingMs)
      ? Math.max(0, Math.round(lastCheck.quietRemainingMs))
      : null,
  };
};

const projectDeferredRestartCoarse = (intent, lastCheck = null, { revision = 0 } = {}) => {
  if (!intent || intent.mode === "now") return null;
  const blockerKinds = sanitizeBlockerKinds(
    intent.state === "prelaunch_refused"
      ? ["prelaunch_refused"]
      : lastCheck?.blockedBy,
  );
  return {
    mode: intent.mode,
    state: intent.state,
    queueId: intent.queueId,
    queuedAt: intent.queuedAt ?? null,
    at: intent.at ?? null,
    blockerKinds,
    revision: Number.isInteger(revision) ? revision : 0,
  };
};

const projectDeferredRestartForAdmin = (intent, lastCheck = null, { revision = 0, nowMs = Date.now() } = {}) => {
  if (!intent || intent.mode === "now") return null;
  const check = projectLastCheckForAdmin(lastCheck);
  const ageMs = Number.isFinite(intent.queuedAt) ? Math.max(0, nowMs - intent.queuedAt) : 0;
  return {
    mode: intent.mode,
    state: intent.state,
    queueId: intent.queueId,
    queuedAt: intent.queuedAt ?? null,
    updatedAt: intent.updatedAt ?? null,
    at: intent.at ?? null,
    quietMs: Number.isFinite(intent.quietMs) ? intent.quietMs : null,
    longWait: intent.mode === "idle" && intent.state === "waiting" && ageMs >= kLongWaitThresholdMs,
    requestedBy: sanitizeRequestedBy(intent.requestedBy),
    executedBy: sanitizeExecutedBy(intent.executedBy),
    reason: typeof intent.reason === "string" && intent.reason ? intent.reason.slice(0, 200) : null,
    trigger: intent.trigger || null,
    operationId: intent.operationId || null,
    blockerKinds: sanitizeBlockerKinds(
      intent.state === "prelaunch_refused" ? ["prelaunch_refused"] : check?.blockedBy,
    ),
    lastCheck: check,
    failure: intent.failure
      ? {
          operationId: intent.failure.operationId || null,
          code: intent.failure.code || null,
          message: intent.failure.message ? String(intent.failure.message).slice(0, 300) : null,
          hint: intent.failure.hint ? String(intent.failure.hint).slice(0, 300) : null,
          lastConfirmedPhase: intent.failure.lastConfirmedPhase || null,
          failedAt: Number.isFinite(intent.failure.failedAt) ? intent.failure.failedAt : null,
        }
      : null,
    revision: Number.isInteger(revision) ? revision : 0,
  };
};

const projectDeferredRestartForAgent = (
  intent,
  lastCheck = null,
  { revision = 0, principal = "agent" } = {},
) => {
  if (!intent || intent.mode === "now") return null;
  const coarse = projectDeferredRestartCoarse(intent, lastCheck, { revision });
  const owns =
    intent.requestedBy?.principal === principal ||
    (Array.isArray(intent.activeAliases) &&
      intent.activeAliases.some((alias) => alias?.principal === principal));
  return {
    ...coarse,
    quietMs: Number.isFinite(intent.quietMs) ? intent.quietMs : null,
    ...(owns ? { requestUrl: `/api/gateway/restart/requests/${encodeURIComponent(intent.queueId)}` } : {}),
  };
};

const buildRestartProblem = ({
  httpStatus,
  status,
  code,
  title,
  detail,
  hint = null,
  recovery = "reconcile_first",
  sideEffects = "none",
  restartStatus = null,
  retryBound = null,
  context = null,
  extra = null,
}) => {
  const correlationId = crypto.randomUUID().slice(0, 12);
  const anchor = String(code || "restart_error").replace(/[^a-z0-9_-]/gi, "_");
  const rawStatus = Number(httpStatus ?? status);
  const finalStatus =
    Number.isInteger(rawStatus) && rawStatus >= 400 && rawStatus <= 599 ? rawStatus : 500;
  return {
    type: `urn:alphaclaw:error:restart:${anchor}`,
    title: String(title || "Gateway restart request error"),
    status: finalStatus,
    detail: String(detail || title || "Gateway restart request could not be completed."),
    instance: `urn:alphaclaw:req:${correlationId}`,
    ok: false,
    code: String(code || "restart_error"),
    error: String(detail || title || "Gateway restart request could not be completed."),
    ...(hint ? { hint: String(hint) } : {}),
    recovery: String(recovery),
    sideEffects: String(sideEffects),
    ...(restartStatus ? { restartStatus: String(restartStatus) } : {}),
    ...(Number.isInteger(retryBound) ? { retryBound } : {}),
    ...(context && typeof context === "object" ? { context } : {}),
    ...(extra && typeof extra === "object" ? extra : {}),
  };
};

const sendRestartProblem = (res, problem) => {
  const payload = buildRestartProblem(problem);
  res.setHeader?.("Content-Type", "application/problem+json; charset=utf-8");
  return res.status(payload.status).json(payload);
};

module.exports = {
  kSourceTagPattern,
  kCallerTagPattern,
  kIdempotencyKeyPattern,
  kQueueIdPattern,
  kRestartProtocolHeader,
  kRestartProtocolVersion,
  kClientHeader,
  kLongWaitThresholdMs,
  kAllowedBlockerKinds,
  sanitizeBlockerKinds,
  redactCallerText,
  normalizeSourceTag,
  sanitizeReason,
  resolveRestartAttribution,
  deriveRestartAttribution,
  sanitizeRequestedBy,
  sanitizeExecutedBy,
  buildExecutedBy,
  projectAttribution,
  projectDeferredRestartCoarse,
  projectDeferredRestartForAdmin,
  projectDeferredRestartForAgent,
  buildRestartProblem,
  sendRestartProblem,
};
