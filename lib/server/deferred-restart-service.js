const {
  kDeferredRestartQuietMinutesMin,
  kDeferredRestartQuietMinutesMax,
  parseDeferredRestartEnv,
} = require("./constants");
const { logRejectedRestartInput } = require("./utils/input-audit");
const {
  kSourceTagPattern,
  normalizeSourceTag,
  sanitizeReason,
  projectAttribution,
  sendRestartProblem,
} = require("./restart-attribution");
const {
  hashIdempotencyKey,
  computeRequestDigest,
} = require("./restart-intent-store");

const kIdempotencyKeyPattern = /^[A-Za-z0-9._:-]{1,128}$/;
const kValidWhenValues = new Set(["idle", "now"]);

const buildRequestUrl = (queueId) =>
  queueId ? `/api/gateway/restart/requests/${encodeURIComponent(queueId)}` : null;

const buildStreamUrl = (operationId) =>
  operationId ? `/api/operations/${encodeURIComponent(operationId)}/events` : null;

const parseIdempotencyKeyHeaderOnly = (req) => {
  const raw = req.get?.("Idempotency-Key") ?? req.headers?.["idempotency-key"];
  if (raw === undefined || raw === null || String(raw).trim() === "") {
    return { ok: true, key: null };
  }
  const key = String(raw).trim();
  if (!kIdempotencyKeyPattern.test(key)) {
    logRejectedRestartInput({ req, field: "Idempotency-Key", reason: "invalid_format" });
    return {
      ok: false,
      problem: {
        status: 400,
        code: "invalid_idempotency_key",
        title: "Invalid Idempotency-Key",
        detail: "Idempotency-Key must match /^[A-Za-z0-9._:-]{1,128}$/ and must not be sent in the query string.",
        hint: "Pass a 1-128 character alphanumeric/._:- key in the Idempotency-Key header.",
        recovery: "retry_with_valid_input",
        sideEffects: "none",
      },
    };
  }
  return { ok: true, key };
};

const parseRestartRequestInput = (req, { isAgent = false, envConfig = parseDeferredRestartEnv() } = {}) => {
  const body = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {};
  const query = req.query && typeof req.query === "object" ? req.query : {};

  // Never allow idempotencyKey in URL query string (could leak to logs/referrers).
  if (query.idempotencyKey !== undefined || query.idempotency_key !== undefined) {
    logRejectedRestartInput({ req, field: "query.idempotencyKey", reason: "query_not_allowed" });
    return {
      ok: false,
      problem: {
        status: 400,
        code: "invalid_idempotency_key",
        title: "Idempotency key not allowed in query string",
        detail: "Pass the idempotency key in the Idempotency-Key header or JSON body, never in URL query parameters.",
        hint: "Move idempotencyKey to the Idempotency-Key header or request JSON body.",
        recovery: "retry_with_valid_input",
        sideEffects: "none",
      },
    };
  }

  // Validate force
  let force = false;
  if (body.force !== undefined) {
    if (typeof body.force !== "boolean") {
      logRejectedRestartInput({ req, field: "force", reason: "not_boolean" });
      return {
        ok: false,
        problem: {
          status: 400,
          code: "invalid_restart_force",
          title: "Invalid force option",
          detail: "Field `force` must be a boolean (true or false).",
          hint: "Pass `force: true` (human admin only) or omit `force`.",
          recovery: "retry_with_valid_input",
          sideEffects: "none",
        },
      };
    }
    force = body.force;
  }

  // Validate when
  let explicitWhen = null;
  if (body.when !== undefined && body.when !== null) {
    if (typeof body.when !== "string" || !kValidWhenValues.has(body.when.trim().toLowerCase())) {
      logRejectedRestartInput({ req, field: "when", reason: "invalid_value" });
      return {
        ok: false,
        problem: {
          status: 400,
          code: "invalid_restart_when",
          title: "Invalid restart mode",
          detail: 'Field when must be "idle" or "now".',
          hint: 'Omit when (defaults to "idle") or pass when: "idle" or when: "now" (admin only).',
          recovery: "retry_with_valid_input",
          sideEffects: "none",
        },
      };
    }
    explicitWhen = body.when.trim().toLowerCase();
  }

  if (force && explicitWhen === "idle") {
    logRejectedRestartInput({ req, field: "force+when", reason: "conflicting_combination" });
    return {
      ok: false,
      problem: {
        status: 400,
        code: "invalid_option_combination",
        title: "Conflicting restart options",
        detail: 'force: true cannot be combined with when: "idle".',
        hint: 'Use when: "idle" without force, or use when: "now" with force: true (human admin only).',
        recovery: "retry_with_valid_input",
        sideEffects: "none",
      },
    };
  }

  const when = explicitWhen || (force ? "now" : "idle");

  // Validate quietMinutes
  let quietMinutes = null;
  if (body.quietMinutes !== undefined && body.quietMinutes !== null) {
    if (when === "now") {
      logRejectedRestartInput({ req, field: "quietMinutes", reason: "not_allowed_with_now" });
      return {
        ok: false,
        problem: {
          status: 400,
          code: "invalid_option_combination",
          title: "Conflicting restart options",
          detail: 'quietMinutes applies only when when is "idle".',
          hint: 'Remove quietMinutes when requesting when: "now".',
          recovery: "retry_with_valid_input",
          sideEffects: "none",
        },
      };
    }
    const parsed = typeof body.quietMinutes === "number" ? body.quietMinutes : Number(body.quietMinutes);
    if (
      typeof body.quietMinutes === "boolean" ||
      !Number.isFinite(parsed) ||
      parsed < kDeferredRestartQuietMinutesMin ||
      parsed > kDeferredRestartQuietMinutesMax
    ) {
      logRejectedRestartInput({ req, field: "quietMinutes", reason: "out_of_range" });
      return {
        ok: false,
        problem: {
          status: 400,
          code: "invalid_quiet_minutes",
          title: "Invalid quietMinutes",
          detail: `Field \`quietMinutes\` must be a finite number between ${kDeferredRestartQuietMinutesMin} and ${kDeferredRestartQuietMinutesMax}.`,
          hint: `Pass a number in [${kDeferredRestartQuietMinutesMin}, ${kDeferredRestartQuietMinutesMax}] or omit to use the default (${envConfig.quietMinutes}m).`,
          recovery: "retry_with_valid_input",
          sideEffects: "none",
        },
      };
    }
    quietMinutes = parsed;
  }

  // Validate Idempotency-Key header and/or body.idempotencyKey
  const headerKeyRaw = req.get?.("Idempotency-Key") ?? req.headers?.["idempotency-key"];
  const bodyKeyRaw = body.idempotencyKey;
  const headerKey = headerKeyRaw !== undefined && headerKeyRaw !== null && String(headerKeyRaw).trim() !== ""
    ? String(headerKeyRaw).trim()
    : null;
  if (bodyKeyRaw !== undefined && bodyKeyRaw !== null && typeof bodyKeyRaw !== "string") {
    logRejectedRestartInput({ req, field: "idempotencyKey", reason: "not_string" });
    return {
      ok: false,
      problem: {
        status: 400,
        code: "invalid_idempotency_key",
        title: "Invalid idempotencyKey",
        detail: "Field `idempotencyKey` must be a string matching /^[A-Za-z0-9._:-]{1,128}$/.",
        hint: "Use 1-128 alphanumeric or . _ : - characters.",
        recovery: "retry_with_valid_input",
        sideEffects: "none",
      },
    };
  }
  const bodyKey = typeof bodyKeyRaw === "string" && bodyKeyRaw.trim() !== "" ? bodyKeyRaw.trim() : null;
  if (headerKey && bodyKey && headerKey !== bodyKey) {
    logRejectedRestartInput({ req, field: "idempotencyKey", reason: "header_body_mismatch" });
    return {
      ok: false,
      problem: {
        status: 400,
        code: "conflicting_idempotency_key",
        title: "Conflicting idempotency keys",
        detail: "The Idempotency-Key header and body.idempotencyKey disagree.",
        hint: "Send the same key in one place (preferably the Idempotency-Key header).",
        recovery: "retry_with_valid_input",
        sideEffects: "none",
      },
    };
  }
  const idempotencyKey = headerKey || bodyKey || null;
  if (idempotencyKey && !kIdempotencyKeyPattern.test(idempotencyKey)) {
    logRejectedRestartInput({ req, field: "idempotencyKey", reason: "invalid_format" });
    return {
      ok: false,
      problem: {
        status: 400,
        code: "invalid_idempotency_key",
        title: "Invalid idempotencyKey",
        detail: "Idempotency key must match /^[A-Za-z0-9._:-]{1,128}$/.",
        hint: "Use 1-128 alphanumeric or . _ : - characters.",
        recovery: "retry_with_valid_input",
        sideEffects: "none",
      },
    };
  }

  // Validate source tag
  let sourceTag = null;
  if (body.source !== undefined && body.source !== null) {
    if (typeof body.source !== "string" || !kSourceTagPattern.test(body.source.trim())) {
      logRejectedRestartInput({ req, field: "source", reason: "invalid_format" });
      return {
        ok: false,
        problem: {
          status: 400,
          code: "invalid_restart_source",
          title: "Invalid restart source tag",
          detail: "Field `source` must match /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.",
          hint: 'Pass a short identifier tag (e.g. "deploy-script") or omit source.',
          recovery: "retry_with_valid_input",
          sideEffects: "none",
        },
      };
    }
    sourceTag = normalizeSourceTag(body.source);
  }

  // Validate reason
  let reason = null;
  if (body.reason !== undefined && body.reason !== null) {
    if (typeof body.reason !== "string") {
      logRejectedRestartInput({ req, field: "reason", reason: "not_string" });
      return {
        ok: false,
        problem: {
          status: 400,
          code: "invalid_restart_reason",
          title: "Invalid restart reason",
          detail: "Field `reason` must be a string.",
          hint: "Pass a concise plain-text reason string or omit `reason`.",
          recovery: "retry_with_valid_input",
          sideEffects: "none",
        },
      };
    }
    reason = sanitizeReason(body.reason);
  }

  // Human-only policy defense-in-depth for agent actor
  const configuredFloorMin = envConfig.quietMinutes;
  if (isAgent) {
    if (force || when === "now" || (quietMinutes !== null && quietMinutes < configuredFloorMin)) {
      logRejectedRestartInput({ req, field: "agent_policy", reason: "human_required" });
      return {
        ok: false,
        problem: {
          status: 403,
          code: "human_required",
          title: "Human admin required",
          detail: "Agent callers cannot request immediate restarts, force overrides, or quiet windows shorter than the configured floor.",
          hint: `Omit \`when\` (or pass \`when: "idle"\`) without \`force\` and with \`quietMinutes >= ${configuredFloorMin}\`, or ask a human admin to run the override in the Setup UI.`,
          recovery: "ask_human_admin",
          sideEffects: "none",
        },
      };
    }
  }

  const effectiveQuietMinutes = when === "idle" ? (quietMinutes ?? configuredFloorMin) : 0;
  const effectiveQuietMs = Math.round(effectiveQuietMinutes * 60 * 1000);
  const keyHash = idempotencyKey ? hashIdempotencyKey(idempotencyKey) : null;
  const requestDigest = computeRequestDigest({
    when,
    force,
    quietMinutes: when === "idle" ? effectiveQuietMinutes : null,
    at: null,
  });

  return {
    ok: true,
    value: {
      when,
      explicitWhen,
      force,
      quietMinutes: when === "idle" ? effectiveQuietMinutes : null,
      quietMs: effectiveQuietMs,
      idempotencyKey,
      keyHash,
      requestDigest,
      sourceTag,
      reason,
    },
  };
};

// Strict 5-check spawn-verified cooldown (F8 / F13):
// Returns { hit: true, operationId, completedAt, cooldownRemainingMs } ONLY
// when every check proves the running gateway already loaded all current inputs
// and reason revisions cleanly.
const checkRestartCooldown = async ({
  intentStore,
  restartRequiredState,
  inspectGatewayPresence = null,
  isGatewayRunning = null,
  watchdog = null,
  getManagedGatewayGeneration = null,
  computeCurrentLaunchInputsHash = null,
  getBootId = null,
  cooldownMs = 0,
  now = () => Date.now(),
} = {}) => {
  if (!intentStore || !Number.isFinite(cooldownMs) || cooldownMs <= 0) {
    return { hit: false };
  }
  const lastLaunch = intentStore.getLastVerifiedLaunch?.();
  if (!lastLaunch || !Number.isFinite(lastLaunch.completedAt)) {
    return { hit: false };
  }
  const nowMs = now();
  const elapsedMs = nowMs - lastLaunch.completedAt;
  if (elapsedMs < 0 || elapsedMs >= cooldownMs) {
    return { hit: false };
  }

  // Check 1: Gateway presence verified running & watchdog healthy (no crash/recovery since completedAt).
  let running = false;
  if (typeof inspectGatewayPresence === "function") {
    try {
      const presence = await inspectGatewayPresence();
      running = presence?.state === "running";
    } catch {
      running = false;
    }
  } else if (typeof isGatewayRunning === "function") {
    try {
      running = Boolean(await isGatewayRunning());
    } catch {
      running = false;
    }
  }
  if (!running) return { hit: false };

  const wdStatus = watchdog?.getStatus?.();
  if (wdStatus) {
    if (
      wdStatus.degraded ||
      wdStatus.crashLoopActive ||
      wdStatus.recoveryPending ||
      wdStatus.replacementPending ||
      wdStatus.operationInProgress ||
      wdStatus.safeMode ||
      wdStatus.eventLoopDegraded ||
      wdStatus.degradedSince ||
      wdStatus.incumbentConflict ||
      wdStatus.versionMismatch ||
      wdStatus.diskFull != null ||
      (Array.isArray(wdStatus.readyzFailing) && wdStatus.readyzFailing.length > 0) ||
      (typeof wdStatus.health === "string" && wdStatus.health !== "healthy" && wdStatus.health !== "unknown") ||
      (typeof wdStatus.lifecycle === "string" && wdStatus.lifecycle !== "running") ||
      (typeof wdStatus.readiness === "string" &&
        wdStatus.readiness !== "ready" &&
        wdStatus.readiness !== "unknown")
    ) {
      return { hit: false };
    }
    const rawExitAt = wdStatus.lastExit?.at;
    const lastExitAt =
      typeof rawExitAt === "number"
        ? rawExitAt
        : typeof rawExitAt === "string" && rawExitAt.trim()
          ? Date.parse(rawExitAt)
          : NaN;
    if (Number.isFinite(lastExitAt) && lastExitAt > lastLaunch.completedAt) {
      return { hit: false };
    }
  }

  // Check 2: Active managed gateway matches the verified launch's bootId & generation.
  if (typeof getBootId === "function" && lastLaunch.spawnBootId && lastLaunch.spawnBootId !== getBootId()) {
    return { hit: false };
  }
  if (typeof getManagedGatewayGeneration === "function") {
    const currentGen = getManagedGatewayGeneration();
    if (!Number.isInteger(lastLaunch.spawnGeneration) || currentGen !== lastLaunch.spawnGeneration) {
      return { hit: false };
    }
  }

  // Check 3: Zero pending reasons above coveredReasonRevision (adopting cross-process flag first).
  restartRequiredState?.adoptPersistedFlag?.();
  const currentRev = restartRequiredState?.getReasonRevision?.() ?? 0;
  if (currentRev > Number(lastLaunch.coveredReasonRevision ?? -1)) {
    return { hit: false };
  }
  if (restartRequiredState?.hasPendingReasons?.()) {
    return { hit: false };
  }

  // Check 4: Current effective launch inputs hash readable AND strictly equal.
  if (typeof computeCurrentLaunchInputsHash !== "function" || !lastLaunch.effectiveInputsHash) {
    return { hit: false };
  }
  const currentHash = computeCurrentLaunchInputsHash();
  if (!currentHash || currentHash !== lastLaunch.effectiveInputsHash) {
    return { hit: false };
  }

  return {
    hit: true,
    operationId: lastLaunch.operationId || null,
    completedAt: lastLaunch.completedAt,
    cooldownRemainingMs: Math.max(0, cooldownMs - elapsedMs),
  };
};

const projectLastCheck = (lastCheck, audience = "admin") => {
  if (!lastCheck || typeof lastCheck !== "object") return null;
  const base = {
    checkedAt: lastCheck.checkedAt ?? null,
    quiet: Boolean(lastCheck.quiet),
    available: lastCheck.available !== false,
    blockedBy: Array.isArray(lastCheck.blockedBy) ? [...lastCheck.blockedBy] : [],
    preflightActiveWorkCount: lastCheck.preflightActiveWorkCount ?? null,
    sessionActiveRunCount: lastCheck.sessionActiveRunCount ?? null,
    chatBridgeLiveCount: lastCheck.chatBridgeLiveCount ?? null,
    humanQuietAgeMs: lastCheck.humanQuietAgeMs ?? null,
    quietRemainingMs: lastCheck.quietRemainingMs ?? null,
    truncated: Boolean(lastCheck.truncated),
  };
  if (audience === "admin") {
    return {
      ...base,
      lastHumanInteractionAt: lastCheck.lastHumanInteractionAt ?? null,
      probeTransport: lastCheck.probeTransport || "none",
      ...(lastCheck.askSkipReason ? { askSkipReason: lastCheck.askSkipReason } : {}),
      ...(lastCheck.preflightCounts ? { preflightCounts: lastCheck.preflightCounts } : {}),
    };
  }
  return base;
};

const projectDeferredRestartStatus = ({
  intentStore,
  schedulerStatus = null,
  audience = "admin",
  viewerPrincipal = null,
} = {}) => {
  if (!intentStore) return null;
  let activeIntent = null;
  let revision = 0;
  try {
    activeIntent = intentStore.getActiveIntent();
    revision = intentStore.getGeneration();
  } catch {
    return null;
  }
  if (!activeIntent || activeIntent.mode !== "idle") return null;
  const checking = Boolean(schedulerStatus?.checking && schedulerStatus.checkingQueueId === activeIntent.queueId);
  const state = checking ? "checking" : activeIntent.state;
  const owns =
    audience === "admin" ||
    (viewerPrincipal &&
      (activeIntent.requestedBy?.principal === viewerPrincipal ||
        activeIntent.activeAliases?.some((alias) => alias.principal === viewerPrincipal)));
  const lastCheck = projectLastCheck(schedulerStatus?.lastCheck, audience);

  const payload = {
    active: true,
    mode: "idle",
    state,
    queueId: activeIntent.queueId,
    queuedAt: activeIntent.queuedAt,
    updatedAt: activeIntent.updatedAt,
    quietMs: activeIntent.quietMs,
    longWaitWarning: Boolean(schedulerStatus?.longWaitWarning),
    blockedBy: lastCheck?.blockedBy || [],
    lastCheck,
    revision,
    ...(activeIntent.operationId ? { operationId: activeIntent.operationId } : {}),
    ...(owns ? { requestUrl: buildRequestUrl(activeIntent.queueId) } : {}),
    ...(activeIntent.failure
      ? {
          failure: {
            code: activeIntent.failure.code,
            message: activeIntent.failure.message,
            hint: activeIntent.failure.hint || null,
            lastConfirmedPhase: activeIntent.failure.lastConfirmedPhase || null,
            failedAt: activeIntent.failure.failedAt || null,
            ...(activeIntent.failure.operationId ? { operationId: activeIntent.failure.operationId } : {}),
          },
        }
      : {}),
  };

  if (audience === "admin") {
    return {
      ...payload,
      requestedBy: projectAttribution(activeIntent.requestedBy, "admin"),
      executedBy: projectAttribution(activeIntent.executedBy, "admin"),
      reason: activeIntent.reason || null,
      syntheticReasonAdded: Boolean(activeIntent.syntheticReasonAdded),
    };
  }
  if (audience === "agent") {
    return {
      ...payload,
      requestedBy: projectAttribution(activeIntent.requestedBy, "agent"),
      executedBy: projectAttribution(activeIntent.executedBy, "agent"),
    };
  }
  // member: coarse operational status only
  return {
    active: true,
    mode: "idle",
    state,
    queuedAt: activeIntent.queuedAt,
    quietMs: activeIntent.quietMs,
    longWaitWarning: Boolean(schedulerStatus?.longWaitWarning),
    blockedBy: lastCheck?.blockedBy || [],
    revision,
  };
};

// Build HTTP response (status + json or RFC 9457 problem) for a looked-up or
// idempotency-replayed restart intent/receipt (F12: numeric RFC 9457 status
// kept separate from restartStatus).
const sendRestartReceiptResponse = (
  res,
  {
    active,
    intent = null,
    receipt = null,
    schedulerStatus = null,
    deduplicated = false,
    coalesced = false,
    attached = false,
    audience = "admin",
    revision = 0,
  },
) => {
  if (active && intent) {
    const checking = Boolean(schedulerStatus?.checking && schedulerStatus.checkingQueueId === intent.queueId);
    const requestUrl = buildRequestUrl(intent.queueId);
    if (intent.state === "waiting") {
      const restartStatus = checking ? "checking" : "queued";
      const lastCheck = projectLastCheck(schedulerStatus?.lastCheck, audience);
      return res.status(202).json({
        ok: true,
        status: restartStatus,
        restartStatus,
        queueId: intent.queueId,
        mode: intent.mode,
        requestUrl,
        pollUrl: "/api/restart-status",
        coalesced,
        deduplicated,
        quietMs: intent.quietMs,
        queuedAt: intent.queuedAt,
        blockedBy: lastCheck?.blockedBy || [],
        lastCheck,
        revision,
        requestedBy: projectAttribution(intent.requestedBy, audience),
      });
    }
    if (intent.state === "committed") {
      return res.status(202).json({
        ok: true,
        status: "running",
        restartStatus: "running",
        queueId: intent.queueId,
        operationId: intent.operationId,
        attached: attached || deduplicated,
        coalesced,
        deduplicated,
        requestUrl,
        pollUrl: "/api/restart-status",
        streamUrl: buildStreamUrl(intent.operationId),
        revision,
        requestedBy: projectAttribution(intent.requestedBy, audience),
        executedBy: projectAttribution(intent.executedBy, audience),
      });
    }
    if (intent.state === "suspended_failed" || intent.state === "prelaunch_refused") {
      const failure = intent.failure || {};
      const restartStatus =
        intent.state === "prelaunch_refused"
          ? "prelaunch_refused"
          : failure.code === "interrupted"
            ? "interrupted"
            : "failed";
      return sendRestartProblem(res, {
        status: 409,
        code: failure.code || (intent.state === "prelaunch_refused" ? "restart_prelaunch_refused" : "restart_suspended_failed"),
        title: intent.state === "prelaunch_refused" ? "Queued restart paused by prelaunch check" : "Queued restart failed after starting",
        detail: failure.message || "The queued gateway restart could not complete; inspect gateway health before retrying.",
        hint:
          failure.hint ||
          "Inspect GET /api/restart-status and GET /api/box/restart before asking a human admin to cancel or retry.",
        recovery: "inspect_status_before_retry",
        sideEffects: intent.state === "prelaunch_refused" ? "none" : "unknown",
        restartStatus,
        context: {
          queueId: intent.queueId,
          operationId: failure.operationId || intent.operationId || null,
          lastConfirmedPhase: failure.lastConfirmedPhase || null,
          requestUrl,
          pollUrl: "/api/restart-status",
        },
      });
    }
  }

  if (!active && receipt) {
    const requestUrl = buildRequestUrl(receipt.queueId);
    if (receipt.status === "succeeded") {
      return res.status(200).json({
        ok: true,
        status: "succeeded",
        restartStatus: "succeeded",
        deduplicated,
        queueId: receipt.queueId,
        operationId: receipt.operationId,
        completedAt: receipt.completedAt,
        durationMs: receipt.durationMs,
        downtimeMs: receipt.downtimeMs,
        how: receipt.how,
        requestUrl,
        pollUrl: "/api/restart-status",
        requestedBy: projectAttribution(receipt.requestedBy, audience),
        executedBy: projectAttribution(receipt.executedBy, audience),
      });
    }
    if (receipt.status === "applied_by_other" || receipt.status === "cancelled" || receipt.status === "superseded") {
      return res.status(200).json({
        ok: true,
        status: receipt.status,
        restartStatus: receipt.status,
        deduplicated,
        queueId: receipt.queueId,
        operationId: receipt.operationId || null,
        ...(receipt.supersededByOperationId ? { supersededByOperationId: receipt.supersededByOperationId } : {}),
        completedAt: receipt.completedAt,
        summary: receipt.safeSummary || null,
        requestUrl,
        pollUrl: "/api/restart-status",
      });
    }
    // Terminal failed or interrupted -> 409 RFC 9457 with safe reconciliation guidance
    // (NEVER recommending force: true or blind re-POST!)
    return sendRestartProblem(res, {
      status: 409,
      code: receipt.code || receipt.status,
      title: receipt.status === "interrupted" ? "Gateway restart outcome uncertain" : "Gateway restart failed",
      detail:
        receipt.safeSummary ||
        "This gateway restart did not verify ready. Check gateway status before requesting a new restart.",
      hint: "Call GET /api/restart-status and GET /api/box/restart to verify whether the gateway is healthy before submitting a fresh restart request.",
      recovery: "inspect_status_before_retry",
      sideEffects: "unknown",
      restartStatus: receipt.status,
      context: {
        queueId: receipt.queueId,
        operationId: receipt.operationId || null,
        completedAt: receipt.completedAt,
        lastConfirmedPhase: receipt.lastConfirmedPhase || null,
        requestUrl,
        pollUrl: "/api/restart-status",
      },
    });
  }

  return sendRestartProblem(res, {
    status: 404,
    code: "restart_request_not_found",
    title: "Restart request not found",
    detail: "No matching active or recently completed restart request was found for this caller.",
    hint: "Call GET /api/restart-status to inspect the current gateway restart state.",
    recovery: "inspect_status",
    sideEffects: "none",
  });
};

module.exports = {
  kIdempotencyKeyPattern,
  buildRequestUrl,
  buildStreamUrl,
  parseIdempotencyKeyHeaderOnly,
  parseRestartRequestInput,
  checkRestartCooldown,
  projectLastCheck,
  projectDeferredRestartStatus,
  sendRestartReceiptResponse,
};
