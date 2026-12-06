const { getSystemResources, startLoopLagMonitor } = require("../system-resources");
const { resolveGatewayMemoryTarget, withGatewayMemoryDetails } = require("../gateway-memory/resources");
const { kAutoRepairPauseCopy } = require("../gateway-state");
const { kTailAbsoluteMaxBytes } = require("../utils/tail-bytes");
const logWriter = require("../log-writer");

const kTestNotificationMessage =
  "*AlphaClaw test notification* — your watchdog alerts are working.";
const kTestNotificationNoChannels =
  "No notification channel delivered the test message — nothing is configured or paired.";

// Human-readable failure line for the 502 body (the UI toasts `error`);
// per-target evidence stays in `result.failures`.
const describeTestNotificationFailure = (result) => {
  const failures = Array.isArray(result?.failures) ? result.failures : [];
  if (failures.length === 0) return kTestNotificationNoChannels;
  const parts = failures.map(
    (failure) =>
      `${failure.channel}: ${failure.reason}${
        failure.errorCode != null ? ` (${failure.errorCode})` : ""
      }`,
  );
  return `Test notification failed on every channel — ${parts.join("; ")}`;
};

const {
  kWatchdogMemoryBounds,
  kDefaultAlphaclawConfig,
  normalizeMemoryBudgetMb,
  normalizeMemoryMaxRestartsPerDay,
} = require("../alphaclaw-config");
const { wrapAsync } = require("../utils/wrap-async");
const { getBoxLock, requestBoxLockWaitMs } = require("../box-lock");
const { runWithRequestAbortSignal } = require("../utils/request-abort");

// PUT /api/watchdog/memory numeric fields (fast-leak profile, issue #56).
// Loud rejection here, on the SAME rule the storage layer normalizes with
// (whole numbers inside kWatchdogMemoryBounds); JSON bodies only carry
// numbers or null, so strings are rejected outright rather than coerced.
// budgetMb accepts null to clear (derived cap).
const parseMemoryBudgetMb = (value) => {
  if (value === null) return { ok: true, value: null };
  if (typeof value !== "number") return { ok: false };
  const normalized = normalizeMemoryBudgetMb(value);
  return normalized === null ? { ok: false } : { ok: true, value: normalized };
};
const parseMemoryMaxRestartsPerDay = (value) => {
  if (typeof value !== "number") return { ok: false };
  const normalized = normalizeMemoryMaxRestartsPerDay(value);
  return normalized !== value ? { ok: false } : { ok: true, value };
};

// What the memory settings mean right now (the GET and the PUT carry it):
// the cap the next evaluation uses with the stored budget, its source
// (`budget` = the operator's watchdog.memory.budgetMb, `container_share`,
// `host_share`, `none`), the cap last evaluated, and why the stored budget
// is not what the watchdog enforces when it is not. Never clamped: an
// operator budget above the derived share is the cap.
const describeEffectiveMemoryCap = (watchdog, settings) => {
  const preview = watchdog?.getMemoryCapPreview?.(settings?.budgetMb ?? null);
  if (!preview) return null;
  const reason = settings.configUnreadable === true ? "config_unreadable"
    : settings.enabled !== true ? "detection_disabled"
      : preview.capSource === "none" ? "memory_limit_unknown"
        : null;
  return { ...preview, appliesFrom: "next_evaluation", reason };
};

// GET /api/watchdog/events query contract. since/until need an explicit zone
// (Z or ±hh:mm; a bare date is UTC midnight) so an agent's local clock can't
// silently shift the window. The cursor is opaque base64url over the page's
// last (createdAt, id) keyset; only the shape getRecentEvents hands out
// decodes. eventType/source take comma-separated exact values.
const kIsoTimestampPattern =
  /^(\d{4})-(\d{2})-(\d{2})(?:T([01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d))?$/;
const kCursorCreatedAtPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const kEventFilterValuePattern = /^[A-Za-z0-9_.:-]{1,64}$/;
const kEventFilterMaxValues = 20;

const encodeEventsCursor = ({ createdAt, id }) =>
  Buffer.from(JSON.stringify([createdAt, id]), "utf8").toString("base64url");

const decodeEventsCursor = (raw) => {
  try {
    const decoded = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
    if (!Array.isArray(decoded) || decoded.length !== 2) return null;
    const [createdAt, id] = decoded;
    if (typeof createdAt !== "string" || !kCursorCreatedAtPattern.test(createdAt)) return null;
    if (new Date(Date.parse(createdAt)).toISOString() !== createdAt) return null;
    if (!Number.isSafeInteger(id) || id <= 0) return null;
    if (encodeEventsCursor({ createdAt, id }) !== raw) return null;
    return { createdAt, id };
  } catch {
    return null;
  }
};

const parseEventsTimestamp = (raw) => {
  const match = kIsoTimestampPattern.exec(raw);
  if (!match) return null;
  const [year, month, day] = match.slice(1, 4).map(Number);
  const calendar = new Date(Date.UTC(year, month - 1, day));
  if (calendar.getUTCMonth() !== month - 1 || calendar.getUTCDate() !== day) return null;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
};

const parseEventsQuery = (query = {}) => {
  const readString = (name) => {
    const value = query[name];
    return typeof value === "string" ? value.trim() : "";
  };
  for (const name of ["since", "until", "cursor", "eventType", "source"]) {
    if (query[name] != null && typeof query[name] !== "string") {
      return { error: `${name} must be given once`, code: `invalid_${name}` };
    }
  }
  const includeRoutineRaw = readString("includeRoutine").toLowerCase();
  const options = {
    limit: Number.parseInt(readString("limit") || "20", 10) || 20,
    includeRoutine: includeRoutineRaw === "1" || includeRoutineRaw === "true",
  };
  for (const name of ["since", "until"]) {
    const raw = readString(name);
    if (!raw) continue;
    options[name] = parseEventsTimestamp(raw);
    if (!options[name]) {
      return {
        error: `${name} must be an ISO-8601 timestamp with a timezone, e.g. 2026-10-24T00:00:00Z`,
        code: `invalid_${name}`,
      };
    }
  }
  if (options.since && options.until && options.since >= options.until) {
    return { error: "since must be earlier than until", code: "invalid_range" };
  }
  const rawCursor = readString("cursor");
  if (rawCursor) {
    options.cursor = decodeEventsCursor(rawCursor);
    if (!options.cursor) {
      return {
        error: "cursor is not one this server issued; pass nextCursor back verbatim",
        code: "invalid_cursor",
      };
    }
  }
  for (const [name, key] of [["eventType", "eventTypes"], ["source", "sources"]]) {
    const raw = readString(name);
    if (!raw) continue;
    const values = [...new Set(raw.split(",").map((value) => value.trim()).filter(Boolean))];
    if (
      values.length === 0 ||
      values.length > kEventFilterMaxValues ||
      !values.every((value) => kEventFilterValuePattern.test(value))
    ) {
      return {
        error: `${name} takes up to ${kEventFilterMaxValues} comma-separated values of letters, digits, _ . : -`,
        code: `invalid_${name}`,
      };
    }
    options[key] = values;
  }
  return { options };
};

const registerWatchdogRoutes = ({
  app,
  requireAuth,
  watchdog,
  requiredPluginsGuard = null,
  watchdogNotifier,
  getRecentEvents,
  readLogTail,
  readLogDelta = logWriter.readLogDelta,
  watchdogTerminal,
  getRejectionStats = () => ({ total: 0, inWindow: 0 }),
  // Persisted incident queries (lib/server/db/watchdog). Optional so legacy
  // callers/tests that don't care about incidents keep working unchanged.
  incidentsDb = null,
  // Watchdog incident overseer (advisory LLM reviewer) + its config toggle.
  watchdogOverseer = null,
  readWatchdogOverseerEnabled = null,
  updateWatchdogOverseerEnabled = null,
  // Gateway memory monitor settings (alphaclaw.json watchdog.memory).
  readWatchdogMemorySettings = null,
  updateWatchdogMemorySettings = null,
}) => {
  // Start sampling event-loop lag when the server wires its routes (not at
  // require time — an import-time side effect would leave every test that
  // touches this module with an untearable histogram interval), so the
  // sustained-lag warning works even before anyone opens the Watchdog tab.
  startLoopLagMonitor();

  app.get("/api/watchdog/status", requireAuth, (req, res) => {
    try {
      const status = watchdog.getStatus();
      // Supervision detail: alerts are the operator's Discover surface, so
      // their liveness (last successful delivery) rides along with status.
      status.lastNotificationDeliveredAt =
        typeof watchdogNotifier?.getLastDeliveredAt === "function"
          ? watchdogNotifier.getLastDeliveredAt()
          : null;
      res.json({ ok: true, status });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  // The operator box lock (box-lock.js): enabled, held or free (AlphaClaw's
  // own holds and waits, else a non-blocking flock probe), the holder's
  // label from the owner record, AlphaClaw's waits and the log's last lines.
  // Its own route, not a getStatus field: the probe spawns flock, which the
  // 2 s status stream must never do.
  app.get("/api/watchdog/box-lock", requireAuth, wrapAsync(async (req, res) => {
    try {
      res.json({ ok: true, boxLock: await getBoxLock().readStatus() });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  }));

  app.get("/api/watchdog/events", requireAuth, (req, res) => {
    try {
      const query = parseEventsQuery(req.query);
      if (query.error) {
        res.status(400).json({ ok: false, error: query.error, code: query.code });
        return;
      }
      const page = getRecentEvents(query.options);
      res.json({
        ok: true,
        events: page.events,
        hasMore: page.hasMore,
        nextCursor: page.nextCursor ? encodeEventsCursor(page.nextCursor) : null,
        limit: page.limit,
      });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  // Persisted incident history (grouped view; the flat /events feed above
  // stays byte-compatible for the "All events" tab).
  app.get("/api/watchdog/incidents", requireAuth, (req, res) => {
    try {
      if (!incidentsDb?.listIncidents) {
        res.status(503).json({ ok: false, error: "incidents_unavailable" });
        return;
      }
      const rawBefore = String(req.query.before ?? "").trim();
      let before = null;
      if (rawBefore) {
        before = Number.parseInt(rawBefore, 10);
        if (!Number.isSafeInteger(before) || before <= 0 || String(before) !== rawBefore) {
          res.status(400).json({ ok: false, error: "invalid_before" });
          return;
        }
      }
      // limit is clamped to [1, 50] (default 10) inside listIncidents.
      const incidents = incidentsDb.listIncidents({
        limit: req.query.limit,
        before,
      });
      // Honest next-page indicator: probe for one row older than this page so
      // clients don't have to mirror the server's clamp heuristically.
      let hasMore = false;
      if (incidents.length > 0) {
        hasMore =
          incidentsDb.listIncidents({
            limit: 1,
            before: incidents[incidents.length - 1].id,
          }).length > 0;
      }
      res.json({ ok: true, incidents, hasMore });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  app.get("/api/watchdog/incidents/:id", requireAuth, (req, res) => {
    try {
      if (!incidentsDb?.getIncidentById) {
        res.status(503).json({ ok: false, error: "incidents_unavailable" });
        return;
      }
      const rawId = String(req.params.id || "").trim();
      const incidentId = Number.parseInt(rawId, 10);
      if (!Number.isSafeInteger(incidentId) || incidentId <= 0 || String(incidentId) !== rawId) {
        res.status(400).json({ ok: false, error: "invalid_id" });
        return;
      }
      const incident = incidentsDb.getIncidentById(incidentId);
      if (!incident) {
        res.status(404).json({ ok: false, error: "incident_not_found" });
        return;
      }
      // First 200 chronologically (the trigger story) + an honest marker for
      // anything omitted; the rollup carries the outcome.
      const { events, totalCount } = incidentsDb.getIncidentEvents(incidentId);
      res.json({
        ok: true,
        incident,
        events,
        totalCount,
        truncated: totalCount > events.length,
        omittedCount: Math.max(0, totalCount - events.length),
      });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  // Human-readable companions to the machine codes: the UI toasts message
  // (codes alone read as jargon to operators).
  const kReviewRefusalMessages = {
    busy: "A review is already running — try again when it finishes.",
    rate_limited: "Manual reviews are limited to one every 2 minutes.",
    disabled: "Enable the incident overseer first.",
    incident_open:
      "That incident is still ongoing — use Review current situation for the live picture.",
    no_incident: "No incident with that id.",
    query_failed: "Could not read the incident records.",
    review_failed: "The review failed to run.",
    spawn_failed: "The claude call failed to run.",
    timed_out: "The review timed out waiting for claude.",
    persist_failed: "Report displayed but not saved (database write failed).",
    probe_failed: "Could not probe the claude CLI on this host.",
    redaction_sources_unreadable:
      "Could not read the secret-redaction sources; reviews are refused until they are readable.",
    cli_flags_unverifiable:
      "The installed claude CLI cannot verify tool restrictions; reviews are disabled.",
    no_anthropic_credential: "ANTHROPIC_API_KEY is not set.",
    claude_not_found: "The claude CLI is not installed on this host.",
    home_isolation_failed: "Could not create the isolated spawn environment.",
    incident_missing: "That incident no longer exists.",
    unchanged: "Nothing changed since the last review.",
  };
  // Partial-failure envelope for a review that ran but could not be saved.
  const kPersistFailedWarning = {
    code: "persist_failed",
    message: kReviewRefusalMessages.persist_failed,
  };

  // Advisory incident overseer: settings + availability, shaped like
  // GET/PUT /api/openclaw/overseer.
  app.get("/api/watchdog/overseer", requireAuth, wrapAsync(async (req, res) => {
    try {
      if (!watchdogOverseer || typeof readWatchdogOverseerEnabled !== "function") {
        res.json({
          ok: true,
          enabled: false,
          availability: { available: false, reason: "not_wired" },
        });
        return;
      }
      // Non-blocking: a cold cache answers "probing" instead of holding the
      // response for the 10s claude --version spawn.
      const availability = await watchdogOverseer.getAvailability({
        nonBlocking: true,
      });
      res.json({ ok: true, enabled: readWatchdogOverseerEnabled(), availability });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  }));

  app.put("/api/watchdog/overseer", requireAuth, (req, res) => {
    try {
      if (typeof updateWatchdogOverseerEnabled !== "function") {
        res.status(503).json({ ok: false, error: "not_wired" });
        return;
      }
      const enabled = req.body?.enabled;
      if (typeof enabled !== "boolean") {
        res.status(400).json({ ok: false, error: "invalid_setting" });
        return;
      }
      updateWatchdogOverseerEnabled({ enabled });
      res.json({ ok: true, enabled });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  // Rate-limit refusals carry the moment the next manual review is allowed;
  // the message names the remaining wait instead of the abstract rule, and the
  // limit itself comes from the refusal (one source of truth in the overseer).
  const describeRateLimitRule = (rateLimitMs) =>
    `Manual reviews are limited to one every ${Math.round((Number(rateLimitMs) || 120_000) / 60_000)} minutes`;
  const describeRateLimit = ({ nextManualAt, rateLimitMs } = {}, nowMs = Date.now()) => {
    const remainingMs = Number.isFinite(nextManualAt) ? nextManualAt - nowMs : NaN;
    if (!Number.isFinite(remainingMs) || remainingMs <= 0) {
      return `${describeRateLimitRule(rateLimitMs)}.`;
    }
    const seconds = Math.ceil(remainingMs / 1000);
    const remaining =
      seconds >= 60 ? `${Math.max(1, Math.round(seconds / 60))}m` : `${seconds}s`;
    return `${describeRateLimitRule(rateLimitMs)} — try again in about ${remaining}.`;
  };

  // Latest situation report for the card's 15s poll. Reads through the
  // overseer's self-healing slot (a stale pending is rewritten on the way
  // out) and its ALLOWLISTED projection — never the raw db row.
  app.get("/api/watchdog/overseer/situation", requireAuth, (req, res) => {
    try {
      if (!watchdogOverseer || typeof watchdogOverseer.getSituation !== "function") {
        res.status(503).json({ ok: false, error: "not_wired" });
        return;
      }
      res.json({ ok: true, ...watchdogOverseer.getSituation() });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  // Operator-initiated review in ANY watchdog state. No incidentId → a
  // situation report; an incidentId → the post-incident re-review of that
  // settled incident. Never bypasses availability, the enabled flag, or the
  // in-flight mutex; rate-limited server-side (1 per 2 minutes).
  app.post("/api/watchdog/overseer/review", requireAuth, wrapAsync(async (req, res) => {
    try {
      if (!watchdogOverseer?.requestReview) {
        res.status(503).json({ ok: false, error: "not_wired" });
        return;
      }
      const rawId = req.body?.incidentId;
      let incidentId = null;
      if (rawId != null) {
        const rawText = String(rawId).trim();
        incidentId = Number.parseInt(rawText, 10);
        // Same strict round-trip as GET /incidents/:id — "12abc"/"3.7" must
        // not silently review a different incident than the client named.
        if (
          !Number.isSafeInteger(incidentId) ||
          incidentId <= 0 ||
          String(incidentId) !== rawText
        ) {
          res.status(400).json({ ok: false, error: "invalid_id" });
          return;
        }
      }
      const result = await watchdogOverseer.requestReview({ incidentId });
      if (!result.ok) {
        // Status codes match the error class: retry-later vs missing vs
        // missing-infrastructure vs bug.
        const kUnavailableCodes = new Set([
          "no_anthropic_credential",
          "claude_not_found",
          "home_isolation_failed",
          "probe_failed",
          "cli_flags_unverifiable",
          "redaction_sources_unreadable",
        ]);
        const status =
          result.code === "no_incident" || result.code === "incident_missing"
            ? 404
            : result.code === "rate_limited"
              ? 429
              : result.code === "query_failed" || result.code === "review_failed"
                ? 500
                // Upstream (claude) failures are not server bugs: 5xx alerting
                // and the admin CLI should tell them apart.
                : result.code === "timed_out"
                  ? 504
                  : result.code === "spawn_failed"
                    ? 502
                    : kUnavailableCodes.has(result.code)
                      ? 503
                      : 409;
        if (result.code === "rate_limited") {
          const retryAfterSec = Math.max(
            1,
            Math.ceil(((Number(result.nextManualAt) || Date.now()) - Date.now()) / 1000),
          );
          res.set("Retry-After", String(retryAfterSec));
        }
        res.status(status).json({
          ok: false,
          error: result.code,
          message:
            result.code === "rate_limited"
              ? describeRateLimit(result)
              : kReviewRefusalMessages[result.code] || "Review refused.",
          result,
          // A run that failed AND could not record its failure is worth saying.
          ...(result.persisted === false ? { warning: kPersistFailedWarning } : {}),
        });
        return;
      }
      // A report that ran but could not be saved is still a report: 200 with
      // the record plus a `warning` envelope (never `error` — the admin CLI
      // treats `error` as failure) that the card renders as a warning line.
      res.json({
        ok: true,
        result,
        ...(result.persisted === false ? { warning: kPersistFailedWarning } : {}),
      });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  }));

  app.get("/api/watchdog/logs", requireAuth, (req, res) => {
    try {
      const since = String(req.query.since || "").trim();
      if (since) {
        // Delta cursor "<gen>:<offset>"; anything malformed lands on the
        // invalid-cursor path inside readLogDelta and gets reset + fresh tail.
        const match = /^(\d+):(\d+)$/.exec(since);
        const delta = readLogDelta({
          gen: match ? Number.parseInt(match[1], 10) : -1,
          offset: match ? Number.parseInt(match[2], 10) : 0,
        });
        res.json({ ok: true, ...delta });
        return;
      }
      // Clamp: an arbitrary ?tail can no longer force an unbounded read.
      // Same ceiling tailBytes enforces internally — shared constant so the
      // two clamps can't drift.
      const parsedTail = Number.parseInt(String(req.query.tail || "65536"), 10) || 65536;
      const tail = Math.min(kTailAbsoluteMaxBytes, Math.max(1024, parsedTail));
      const logs = readLogTail(tail);
      res.setHeader("Content-Type", "text/plain; charset=utf-8");
      res.status(200).send(logs);
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  // Operator copy for the repair toast (v0.9.75 contract): the route returns
  // 200 for an honest failed relaunch — doctor ran, nothing replaced the
  // gateway — and the toast needs words, not a verdict enum.
  const kRepairOutcomeCopy = {
    pending:
      "Doctor finished; the relaunched gateway is not yet confirmed as the one answering the port.",
    launch_failed: "Doctor finished, but the gateway relaunch failed. Check the watchdog events.",
    launch_aborted:
      "Doctor finished, but the relaunch was aborted (prelaunch hook, a required plugin that is not loaded, shutdown or an expired lease).",
    replacement_failed:
      "Doctor finished, but the running gateway could not be replaced. Check the watchdog events.",
    incumbent_unhealthy:
      "Doctor finished, but the gateway holding the port is not healthy and was not relaunched.",
    lease_expired: "Repair skipped: another gateway operation took over the lifecycle lock.",
  };
  // ok:false shapes: `skipped` (a gate refused), a `verdict` (Doctor ran, the
  // relaunch failed), or neither (Doctor itself failed — `result.result` is
  // Doctor's output, nothing was relaunched).
  const repairFailureCode = (result) => {
    if (result?.skipped) return String(result?.reason ?? "skipped");
    if (result?.verdict != null) return String(result.verdict);
    return "doctor_failed";
  };
  const describeRepairFailure = (result) => {
    if (result?.skipped) return `Repair skipped (${String(result?.reason ?? "unknown")}).`;
    if (result?.verdict == null) {
      return "doctor --fix did not fix the configuration; the gateway was not relaunched. Check the watchdog events.";
    }
    return (
      kRepairOutcomeCopy[result.verdict] ||
      "Repair did not restore the gateway. Check the watchdog events."
    );
  };
  app.post("/api/watchdog/repair", requireAuth, wrapAsync(async (req, res) => {
    try {
      // `force: true` (Stage 3, Codex 10 c) is the explicit one-shot resume of
      // a latched auto-repair pause; anything else in the body is ignored, a
      // non-boolean `force` is rejected loudly.
      const body =
        req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {};
      if (body.force !== undefined && typeof body.force !== "boolean") {
        res.status(400).json({ ok: false, error: "Expected force to be a boolean" });
        return;
      }
      const requiredHold = requiredPluginsGuard?.describeHoldRefusal?.();
      if (requiredHold) {
        res.status(409).json(requiredHold);
        return;
      }
      const result = await runWithRequestAbortSignal(req, res, (signal) => {
        if (signal.aborted) return { ok: false, skipped: true, reason: "box_lock_aborted" };
        return watchdog.triggerRepair({ force: body.force === true, boxLockWaitMs: requestBoxLockWaitMs(req) });
      });
      if (result?.skipped && result.reason === "box_lock_aborted") {
        return;
      }
      // Another operator holds the box lock (box-lock.js): nothing ran.
      if (result?.skipped && (result.reason === "box_locked" || result.reason === "box_lock_unavailable")) {
        res.status(result.statusCode || 409).json({
          ok: false,
          code: result.reason,
          error: result.message,
          ...(result.hint ? { hint: result.hint } : {}),
          boxLock: result.boxLock ?? null,
        });
        return;
      }
      // The auto-repair pause is a 409: the repair was refused for a reason
      // the operator must act on. Other skips keep their legacy 200 shape —
      // see TODOS.md "Manual repair should queue on the lifecycle lock, not
      // skip" before widening this.
      if (result?.skipped && result.reason === "auto_repair_paused") {
        res.status(409).json({
          ok: false,
          code: "auto_repair_paused",
          error: kAutoRepairPauseCopy.repairRefusal,
          hint: kAutoRepairPauseCopy.hint,
          pause: result.pause ?? null,
          result,
        });
        return;
      }
      // v0.9.75 repair contract: `ok` = doctor succeeded AND the relaunch did
      // not fail; `pending` = a replacement was requested but not yet verified
      // (the verifier books `restart ok {verified: true}` later); `verdict` is
      // the relaunch verdict read after the verify probe; replacementPending
      // mirrors getStatus(). An honest failure is still HTTP 200 (doctor ran),
      // so the body carries operator copy: api.js surfaces `message`/`error`
      // on ok:false — a bare JSON body would render as a blob in the toast.
      const ok = !!result?.ok;
      const verdict = result?.verdict ?? null;
      const pending = result?.pending === true;
      res.json({
        ok,
        verdict,
        pending,
        replacementPending: watchdog.getStatus?.()?.replacementPending ?? null,
        ...(ok
          ? pending
            ? { message: kRepairOutcomeCopy.pending }
            : {}
          : {
              error: repairFailureCode(result),
              message: describeRepairFailure(result),
            }),
        result,
      });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  }));

  app.post("/api/watchdog/resume-channels", requireAuth, wrapAsync(async (req, res) => {
    try {
      const result = await watchdog.resumeChannels();
      if (result?.skipped) {
        res.status(409).json({ ok: false, error: result.reason, result });
        return;
      }
      res.json({ ok: !!result?.ok, result });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  }));

  app.get("/api/watchdog/settings", requireAuth, (req, res) => {
    try {
      res.json({ ok: true, settings: watchdog.getSettings() });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  // Memory monitor settings (alphaclaw.json watchdog.memory) — shaped like
  // the overseer toggle pair. Strict booleans, per-field narrow: a stale
  // local copy of one toggle must never write the other back.
  app.get("/api/watchdog/memory", requireAuth, (req, res) => {
    try {
      if (typeof readWatchdogMemorySettings !== "function") {
        res.json({
          ok: true,
          settings: {
            enabled: false,
            autoRestart: false,
            effectiveAutoRestart: false,
            budgetMb: kDefaultAlphaclawConfig.watchdog.memory.budgetMb,
            maxRestartsPerDay:
              kDefaultAlphaclawConfig.watchdog.memory.maxRestartsPerDay,
          },
          bounds: kWatchdogMemoryBounds,
          wired: false,
        });
        return;
      }
      const settings = readWatchdogMemorySettings();
      res.json({
        ok: true,
        settings,
        effectiveCap: describeEffectiveMemoryCap(watchdog, settings),
        bounds: kWatchdogMemoryBounds,
      });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  app.put("/api/watchdog/memory", requireAuth, (req, res) => {
    try {
      if (typeof updateWatchdogMemorySettings !== "function") {
        res.status(503).json({ ok: false, error: "not_wired" });
        return;
      }
      const body = req.body || {};
      const patch = {};
      if (Object.prototype.hasOwnProperty.call(body, "enabled")) {
        if (typeof body.enabled !== "boolean") {
          res.status(400).json({ ok: false, error: "invalid_setting" });
          return;
        }
        patch.enabled = body.enabled;
      }
      if (Object.prototype.hasOwnProperty.call(body, "autoRestart")) {
        if (typeof body.autoRestart !== "boolean") {
          res.status(400).json({ ok: false, error: "invalid_setting" });
          return;
        }
        patch.autoRestart = body.autoRestart;
      }
      if (Object.prototype.hasOwnProperty.call(body, "budgetMb")) {
        const parsed = parseMemoryBudgetMb(body.budgetMb);
        if (!parsed.ok) {
          res.status(400).json({
            ok: false,
            error: "invalid_setting",
            field: "budgetMb",
            bounds: kWatchdogMemoryBounds.budgetMb,
          });
          return;
        }
        // A budget at or below the gateway's CURRENT footprint is a restart
        // loop, not a leak guard: pressure reads 1.0 on the first eval of
        // every fresh process and the brake only paces the restarts. Reject
        // with the live number so the operator can pick a real ceiling.
        const currentRssMb = (() => {
          try {
            const trend = watchdog?.getMemoryTrend?.();
            return Number.isFinite(trend?.rssMb) ? trend.rssMb : null;
          } catch {
            return null;
          }
        })();
        if (
          parsed.value !== null &&
          currentRssMb !== null &&
          parsed.value <= currentRssMb
        ) {
          res.status(400).json({
            ok: false,
            error: "budget_below_current_rss",
            field: "budgetMb",
            currentRssMb,
          });
          return;
        }
        patch.budgetMb = parsed.value;
      }
      if (Object.prototype.hasOwnProperty.call(body, "maxRestartsPerDay")) {
        const parsed = parseMemoryMaxRestartsPerDay(body.maxRestartsPerDay);
        if (!parsed.ok) {
          res.status(400).json({
            ok: false,
            error: "invalid_setting",
            field: "maxRestartsPerDay",
            bounds: kWatchdogMemoryBounds.maxRestartsPerDay,
          });
          return;
        }
        patch.maxRestartsPerDay = parsed.value;
      }
      if (Object.keys(patch).length === 0) {
        res.status(400).json({ ok: false, error: "invalid_setting" });
        return;
      }
      const { settings } = updateWatchdogMemorySettings(patch);
      // A write that reports success must have stored what was asked: a
      // wiring that drops a field would otherwise answer ok:true with the
      // old value still in force.
      const notStored = Object.keys(patch).find((key) => settings?.[key] !== patch[key]);
      if (notStored) {
        res.status(500).json({ ok: false, error: "setting_not_stored", field: notStored, settings });
        return;
      }
      res.json({ ok: true, settings, effectiveCap: describeEffectiveMemoryCap(watchdog, settings) });
    } catch (err) {
      // Corrupt-but-existing config: the updater refuses rather than
      // rebuilding the whole file from defaults. Surface it as a conflict
      // the operator must resolve (fix or delete alphaclaw.json), not a 500.
      if (err?.code === "config_unreadable") {
        res.status(409).json({ ok: false, error: "config_unreadable" });
        return;
      }
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  app.get("/api/watchdog/resources", requireAuth, (req, res) => {
    try {
      const status = watchdog.getStatus();
      const profile = (() => {
        try {
          return require("../machine-profile").getMachineProfile();
        } catch {
          return null;
        }
      })();
      res.json({
        ok: true,
        // Boot-memoized capacity profile (tier, limits, GPU, environment) —
        // the UI's capacity header and the autotune card's freshness signal.
        profile,
        resources: {
          // The process answering the port (an adopted incumbent has no
          // gatewayPid — AlphaClaw did not spawn it — but a serving identity).
          ...withGatewayMemoryDetails(
            getSystemResources(resolveGatewayMemoryTarget(status)),
            typeof watchdog.getMemoryTrend === "function" ? watchdog.getMemoryTrend() : null,
          ),
          // Crash-guard telemetry: unhandled-rejection pressure toward the
          // storm brake (>=50 in 5min triggers a bounded graceful restart).
          unhandledRejections: getRejectionStats(),
          diskSpace: typeof watchdog.getDiskSpace === "function" ? watchdog.getDiskSpace() : null,

        },
      });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  app.put("/api/watchdog/settings", requireAuth, (req, res) => {
    try {
      const settings = watchdog.updateSettings(req.body || {});
      res.json({ ok: true, settings });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  // Deliberately the RAW fan-out notifier (no outbox, no policy gate): the
  // operator is asking "do my channels work right now?", so the answer is the
  // notifier's own verdict — never an unconditional ok:true over a result
  // that delivered nowhere (#54: every Telegram send failed for weeks).
  app.post("/api/watchdog/test-notification", requireAuth, wrapAsync(async (req, res) => {
    try {
      if (!watchdogNotifier?.notify) {
        return res.status(503).json({ ok: false, error: "Notifier not available" });
      }
      const result = await watchdogNotifier.notify(kTestNotificationMessage);
      if (result?.ok !== true) {
        return res.status(502).json({
          ok: false,
          error: describeTestNotificationFailure(result),
          result,
        });
      }
      res.json({ ok: true, result });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  }));

  app.post("/api/watchdog/terminal/session", requireAuth, (req, res) => {
    try {
      const terminalSession = watchdogTerminal.createOrReuseSession();
      res.json({ ok: true, session: terminalSession });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  app.get("/api/watchdog/terminal/output", requireAuth, (req, res) => {
    try {
      const sessionId = String(req.query.sessionId || "");
      if (!sessionId) {
        res.status(400).json({ ok: false, error: "Missing sessionId" });
        return;
      }
      const cursor = Number.parseInt(String(req.query.cursor || "0"), 10) || 0;
      const output = watchdogTerminal.readOutput({ sessionId, cursor });
      if (!output.found) {
        res.status(404).json({ ok: false, error: "Terminal session not found" });
        return;
      }
      res.json({ ok: true, ...output });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  app.post("/api/watchdog/terminal/input", requireAuth, (req, res) => {
    try {
      const sessionId = String(req.body?.sessionId || "");
      const input = String(req.body?.input || "");
      if (!sessionId) {
        res.status(400).json({ ok: false, error: "Missing sessionId" });
        return;
      }
      const result = watchdogTerminal.writeInput({ sessionId, input });
      if (!result.ok) {
        res.status(400).json({ ok: false, error: result.error || "Write failed" });
        return;
      }
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  app.post("/api/watchdog/terminal/close", requireAuth, (req, res) => {
    try {
      const sessionId = String(req.body?.sessionId || "");
      if (!sessionId) {
        res.status(400).json({ ok: false, error: "Missing sessionId" });
        return;
      }
      watchdogTerminal.closeSession({ sessionId });
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });
};

module.exports = { registerWatchdogRoutes };
