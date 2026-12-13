// MCP servers that fail to start in the gateway (ALPH-40). OpenClaw starts
// an MCP server lazily, the first time a session needs it, and reports a
// failure only as a bundle-mcp warning in the gateway output; the
// agent just runs without that server's tools. This reads those lines, keeps
// each server's last event and last error for GET /api/box/mcp, records
// rate-limited failed-start watchdog events (immediate on first failure,
// error transitions, alert escalation, and after cooldown/recovery/launch),
// and notifies the owner once per server per launch:
//   - immediately for actionable auth/permission errors (HTTP 401/403,
//     invalid credentials, permission denied) and static config/binary errors;
//   - suppressed during the gateway startup grace window (±120s around launch/
//     readiness) and on single transient blips, alerting once only if the
//     connector failure persists past grace or recurs on retry.
// It never restarts or reconfigures anything.
const { redactLine } = require("./utils/redact");
const { sanitizeLabel } = require("./utils/sanitize-label");

const kMaxOutputCarry = 4096;
const kMaxServers = 64;
const kMaxMessageChars = 300;
const kSignatureNormalizeHeadroomChars = 64;
const kDefaultStartupGraceMs = 120_000;
const kDefaultEventCooldownMs = 5 * 60_000;
const kDefaultMaxEventsPerWindow = 10;
const kMaxSignaturesPerServer = 16;

// kind, whether it is a start failure the owner may hear about, and how to read
// the server name and message from the match. OpenClaw writes these as
// "bundle-mcp: ..." and its gateway log renders them as "[bundle-mcp] ...".
const kPrefix = /(?:bundle-mcp:|\[bundle-mcp\]) /.source;
const line = (rest) => new RegExp(kPrefix + rest.source);
const kLinePatterns = [
  { kind: "start_failed", alert: true, pattern: line(/failed to start server "([^"]{1,200})"(.*)$/) },
  { kind: "refresh_failed", alert: false, pattern: line(/failed to refresh server "([^"]{1,200})"(.*)$/) },
  { kind: "skipped", alert: true, pattern: line(/skipped server "([^"]{1,200})" because (.*)$/) },
  { kind: "resolver_failed", alert: true, pattern: line(/connection resolver for server "([^"]{1,200})" (.*)$/) },
  { kind: "tool_list_failed", alert: false, pattern: line(/failed to refresh changed tool list for server "([^"]{1,200})": (.*)$/) },
  { kind: "recycled", alert: false, pattern: line(/recycling server "([^"]{1,200})" after (.*)$/) },
  { kind: "closed", alert: false, pattern: line(/server "([^"]{1,200})" closed; next request reconnects/) },
];
const kErrorKinds = new Set(["start_failed", "refresh_failed", "skipped", "resolver_failed", "tool_list_failed"]);

// Actionable auth/permission failures that need operator intervention right
// away (even during gateway startup). Avoids false-matching ports (:4030),
// ISO timestamps (:04:03), or durations (403ms).
const kAuthPermissionErrorPattern = new RegExp(
  [
    String.raw`\bhttp(?:\/\d(?:\.\d)?)?\s+(?:(?:error|status(?:\s+code)?)\s*[:=(]?\s*)?(?:401|403)\b`,
    String.raw`\bstatus(?:\s+code)?\s*[:=(]?\s*(?:401|403)\b`,
    String.raw`\b(?:error|code|returned)\s*[:=(]?\s*(?:401|403)\b`,
    String.raw`(?<![:\d-])(?:401|403)(?=\s*[:.,;)\]]?\s+(?:unauthorized|forbidden|permission|access|auth|denied|error))`,
    String.raw`\b(?:unauthorized|forbidden|permission[\s_-]+denied|access[\s_-]+denied|not\s+authorized)\b`,
    String.raw`\b(?:invalid|expired|revoked|missing)[\s_-]+(?:credentials?|tokens?|api[\s_-]?keys?|auth(?:entication)?|client|grant|scopes?|permissions?)\b`,
    String.raw`\bauth(?:entication|orization)?\s+(?:failed|error|required|rejected|refused)\b`,
    String.raw`\brequires\s+(?:additional\s+)?oauth\s+authorization\b`,
    String.raw`\bfailed\s+to\s+(?:re-)?auth(?:orize|enticate)\b`,
    String.raw`\bre-authenticate\b`,
    String.raw`\b(?:auth\s+profile\b[^\r\n]{0,160}(?:not\s+found|not\s+refreshable|could\s+not\s+resolve)|no\s+raw\s+access\s+token\s+was\s+available)\b`,
    String.raw`\b(?:token|credentials?|api[\s_-]?key)\b(?:\s+\S+){0,2}\s+(?:rejected|expired|revoked|invalid|denied)\b`,
    String.raw`\binsufficient[\s_-]+(?:permissions?|scopes?)\b`,
    String.raw`\b(?:eacces|eperm)\b`,
  ].join("|"),
  "i",
);

// Missing executables and unsupported transports never recover transiently.
const kStaticConfigErrorPattern = /\b(?:enoent|command not found|no such file or directory)\b/i;

const kMaxClassifyChars = 4096;
const kIsoTimestampPattern = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:?\d{2})/gi;
const kUuidPattern = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;

const normalizeFailureMessage = (message) =>
  String(message || "")
    .slice(0, kMaxMessageChars + kSignatureNormalizeHeadroomChars)
    .replace(kIsoTimestampPattern, "<ts>")
    .replace(kUuidPattern, "<uuid>")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase()
    .slice(0, kMaxMessageChars);

const buildEventSignature = (kind, category, message) =>
  `${String(kind || "")}\0${String(category || "")}\0${normalizeFailureMessage(message)}`;

const classifyMcpFailure = (kind, message) => {
  if (kind === "skipped") return "config";
  const text = String(message || "").slice(0, kMaxClassifyChars);
  if (kAuthPermissionErrorPattern.test(text)) return "auth";
  if (kStaticConfigErrorPattern.test(text)) return "config";
  return "transient";
};

const isDelivered = (result) =>
  result?.ok === true &&
  result?.delivered !== false &&
  result?.skipped !== true &&
  result?.suppressed !== true &&
  result?.expired !== true &&
  result?.held !== true;

// "failed to start server "x" (stdio uvx thing): boom" -> "boom"
// Uses the first "): " closing the leading " (<target>): " wrapper so error
// messages containing "(HTTP 403): Forbidden" keep their status code intact.
const messageOf = (kind, rest) => {
  const text = String(rest || "");
  if (kind === "start_failed" || kind === "refresh_failed") {
    if (text.startsWith(":")) return text.replace(/^:\s*/, "");
    if (text.startsWith(" (")) {
      const index = text.indexOf("): ");
      if (index >= 0) return text.slice(index + 3);
    }
    const fallbackIndex = text.lastIndexOf("): ");
    if (fallbackIndex >= 0) return text.slice(fallbackIndex + 3);
    return text.replace(/^:\s*/, "");
  }
  return text;
};

const createMcpWatch = ({
  notify = null,
  onNotifierSettled = null,
  insertEvent = null,
  getSecrets = () => [],
  now = () => Date.now(),
  bootId = null,
  startupGraceMs = kDefaultStartupGraceMs,
  eventCooldownMs = kDefaultEventCooldownMs,
  maxEventsPerWindow = kDefaultMaxEventsPerWindow,
} = {}) => {
  const servers = new Map();
  const alerted = new Set();
  const pendingAlertServers = new Set();
  const pendingOutboxById = new Map(); // outboxId -> { name, seq }
  const eventRateLimit = new Map(); // serverName -> { signatures, windowStartMs, windowCount, windowSuppressedCount, alertRecordedInWindow }
  const createdAtMs = now();
  let launchSeq = 0;
  let launchKey = null;
  let latestGeneration = null;
  let launchRootPid = null;
  let launchAtMs = null;
  let readyAtMs = null;
  let restartingAtMs = null;
  let outputCarry = "";
  let unsubscribeSettled = null;

  if (typeof onNotifierSettled === "function") {
    try {
      unsubscribeSettled = onNotifierSettled((outboxId, outcome) => {
        const tracked = pendingOutboxById.get(outboxId);
        if (!tracked) return;
        pendingOutboxById.delete(outboxId);
        if (tracked.seq !== launchSeq) return;
        pendingAlertServers.delete(tracked.name);
        if (outcome === "delivered" || outcome === "abandoned") {
          // Delivered stays launch-scoped past outbox ring-buffer eviction.
          // Abandoned stays terminal per launch so deterministic channel
          // failures never trigger an unbounded re-enqueue storm.
          alerted.add(tracked.name);
        }
      });
    } catch {}
  }

  const isInStartupGrace = (atMs) => {
    if (!Number.isFinite(startupGraceMs) || startupGraceMs <= 0) return false;
    if (restartingAtMs !== null && atMs >= restartingAtMs && atMs - restartingAtMs < startupGraceMs) {
      return true;
    }
    const anchorMs = readyAtMs ?? launchAtMs ?? createdAtMs;
    return atMs >= anchorMs - startupGraceMs && atMs < anchorMs + startupGraceMs;
  };

  const getOrCreateRateLimitBucket = (name, atMs) => {
    let bucket = eventRateLimit.get(name);
    if (bucket) {
      eventRateLimit.delete(name);
      eventRateLimit.set(name, bucket);
      return bucket;
    }
    while (eventRateLimit.size >= kMaxServers) {
      const oldestKey = eventRateLimit.keys().next().value;
      eventRateLimit.delete(oldestKey);
    }
    bucket = {
      signatures: new Map(),
      windowStartMs: atMs,
      windowCount: 0,
      windowSuppressedCount: 0,
      alertRecordedInWindow: false,
    };
    eventRateLimit.set(name, bucket);
    return bucket;
  };

  const recordFailureEvent = (name, label, entry, category, extraDetails = null, signatureMessage = null) => {
    const atMs = entry.lastError.atMs;
    const suppressedReason = extraDetails?.suppressed ?? null;
    const isAlert = suppressedReason === null;
    const cooldownActive = Number.isFinite(eventCooldownMs) && eventCooldownMs > 0;
    let suppressedRepeats = 0;
    let rateLimitedEvents = 0;

    if (cooldownActive) {
      const bucket = getOrCreateRateLimitBucket(name, atMs);
      const sig = buildEventSignature(
        entry.lastError.kind,
        category,
        signatureMessage ?? entry.lastError.message,
      );
      const sigState = bucket.signatures.get(sig);

      if (sigState) {
        const inCooldown = atMs >= sigState.atMs && atMs - sigState.atMs < eventCooldownMs;
        const samePhase = isAlert
          ? sigState.alerted === true
          : suppressedReason === "already_alerted"
            ? sigState.alerted === true || sigState.suppressedReason === "already_alerted"
            : sigState.suppressedReason === suppressedReason;
        if (inCooldown && samePhase) {
          sigState.suppressedCount += 1;
          bucket.signatures.delete(sig);
          bucket.signatures.set(sig, sigState);
          return;
        }
      }

      if (atMs < bucket.windowStartMs || atMs - bucket.windowStartMs >= eventCooldownMs) {
        bucket.windowStartMs = atMs;
        bucket.windowCount = 0;
        bucket.alertRecordedInWindow = false;
      }

      const capActive = Number.isFinite(maxEventsPerWindow) && maxEventsPerWindow > 0;
      const allowAlertEscalation = isAlert && !bucket.alertRecordedInWindow;
      if (capActive && bucket.windowCount >= maxEventsPerWindow && !allowAlertEscalation) {
        bucket.windowSuppressedCount += 1;
        return;
      }

      if (sigState && sigState.suppressedCount > 0) {
        suppressedRepeats = sigState.suppressedCount;
      }
      if (bucket.windowSuppressedCount > 0) {
        rateLimitedEvents = bucket.windowSuppressedCount;
        bucket.windowSuppressedCount = 0;
      }

      bucket.windowCount += 1;
      if (isAlert) bucket.alertRecordedInWindow = true;
      bucket.signatures.delete(sig);
      while (bucket.signatures.size >= kMaxSignaturesPerServer) {
        const oldestSig = bucket.signatures.keys().next().value;
        bucket.signatures.delete(oldestSig);
      }
      bucket.signatures.set(sig, {
        atMs,
        alerted: isAlert,
        suppressedReason,
        suppressedCount: 0,
      });
    }

    const what = entry.lastError.kind === "skipped" ? "was skipped" : "failed to start";
    const notes = [];
    if (suppressedReason) notes.push(`notification suppressed: ${suppressedReason}`);
    if (suppressedRepeats > 0) {
      notes.push(`${suppressedRepeats} suppressed repeat${suppressedRepeats === 1 ? "" : "s"}`);
    }
    if (rateLimitedEvents > 0) notes.push(`${rateLimitedEvents} rate-limited`);
    const suffix = notes.length > 0 ? ` (${notes.join("; ")})` : "";
    console.warn(`[alphaclaw] mcp-watch: MCP server "${label}" ${what}${suffix}: ${entry.lastError.message}`);
    try {
      insertEvent?.({
        eventType: "mcp_server_failed",
        source: "mcp_watch",
        status: entry.lastError.kind,
        details: {
          server: label,
          message: entry.lastError.message,
          ...(extraDetails || {}),
          ...(suppressedRepeats > 0 ? { suppressedRepeats } : {}),
          ...(rateLimitedEvents > 0 ? { rateLimitedEvents } : {}),
        },
      });
    } catch {}
  };

  const hasActiveOrDeliveredAlert = (name) =>
    alerted.has(name) || pendingAlertServers.has(name);

  const alert = (name, entry, category, signatureMessage = null) => {
    const label = sanitizeLabel(name, { maxLength: 80 });
    const what = entry.lastError.kind === "skipped" ? "was skipped" : "failed to start";
    recordFailureEvent(name, label, entry, category, null, signatureMessage);
    if (typeof notify !== "function") return;
    const headline = category === "auth"
      ? `⚠️ MCP server "${label}" ${what} (auth/permission error)`
      : `⚠️ MCP server "${label}" ${what}`;
    const actionLine = category === "auth"
      ? "Agents cannot use this server's tools until its credentials or permissions are fixed. Check the server's token/permissions (details in gateway logs and GET /api/box/mcp)."
      : "Agents keep running without this server's tools. Check its entry under mcp.servers (or run openclaw mcp doctor); GET /api/box/mcp shows every server's last error.";
    const message = [
      "🐺 *AlphaClaw Watchdog*",
      headline,
      `OpenClaw reported: ${entry.lastError.message || "no detail"}`,
      actionLine,
    ].join("\n");
    const seq = launchSeq;
    const genKey = launchKey;
    const outboxId = bootId
      ? `mcp-${label}-${bootId}-${genKey ?? "unknown"}`
      : `mcp-${label}-${genKey ?? "unknown"}`;
    pendingAlertServers.add(name);
    void Promise.resolve()
      .then(() => notify(message, { eventType: "mcp_server_failed", id: outboxId }))
      .then((result) => {
        if (launchSeq !== seq) return;
        if (!isDelivered(result)) {
          pendingAlertServers.delete(name);
          return;
        }
        if (
          result?.queued === true &&
          typeof result?.id === "string" &&
          typeof unsubscribeSettled === "function"
        ) {
          pendingOutboxById.set(result.id, { name, seq });
        } else {
          pendingAlertServers.delete(name);
          alerted.add(name);
        }
      })
      .catch(() => {
        if (launchSeq !== seq) return;
        pendingAlertServers.delete(name);
      });
  };

  const observeLine = (lineText) => {
    if (!lineText.includes("bundle-mcp")) return;
    for (const { kind, alert: shouldAlert, pattern } of kLinePatterns) {
      const match = pattern.exec(lineText);
      if (!match) continue;
      const name = match[1];
      if (!servers.has(name) && servers.size >= kMaxServers) return;
      const atMs = now();
      const entry = servers.get(name) || {
        name,
        counts: {},
        lastEvent: null,
        lastError: null,
        lastTransientAtMs: null,
      };
      entry.counts[kind] = (entry.counts[kind] || 0) + 1;
      entry.lastEvent = { kind, atMs, launchKey };
      let fullErrorMessage = "";
      let signatureMessage = "";
      if (kErrorKinds.has(kind)) {
        let secrets = [];
        try { secrets = getSecrets() || []; } catch {}
        fullErrorMessage = messageOf(kind, match[2]);
        const redacted = redactLine(fullErrorMessage, {
          secrets,
          maxLength: shouldAlert ? kMaxMessageChars + kSignatureNormalizeHeadroomChars : kMaxMessageChars,
        });
        signatureMessage = redacted;
        entry.lastError = {
          kind,
          atMs,
          launchKey,
          message: redacted.slice(0, kMaxMessageChars),
        };
      } else if (kind === "closed" || kind === "recycled") {
        entry.lastTransientAtMs = null;
        // Clear per-signature cooldowns so a genuine recovery records a fresh
        // failure immediately, while keeping the per-server window counter so
        // rapid closed/recycled -> start_failed flap loops stay bounded.
        const bucket = eventRateLimit.get(name);
        if (bucket) bucket.signatures.clear();
      }
      servers.set(name, entry);
      if (!shouldAlert) return;
      const label = sanitizeLabel(name, { maxLength: 80 });
      const category = classifyMcpFailure(kind, fullErrorMessage || entry.lastError?.message);
      if (hasActiveOrDeliveredAlert(name)) {
        recordFailureEvent(name, label, entry, category, { suppressed: "already_alerted" }, signatureMessage);
        return;
      }
      if (category === "auth" || category === "config") {
        alert(name, entry, category, signatureMessage);
        return;
      }
      if (isInStartupGrace(atMs)) {
        entry.lastTransientAtMs = atMs;
        recordFailureEvent(name, label, entry, category, { suppressed: "startup_grace" }, signatureMessage);
        return;
      }
      const persisted = entry.lastTransientAtMs !== null;
      entry.lastTransientAtMs = atMs;
      if (persisted) {
        alert(name, entry, "transient", signatureMessage);
        return;
      }
      recordFailureEvent(name, label, entry, category, { suppressed: "transient_retry_pending" }, signatureMessage);
      return;
    }
  };

  const observeGatewayOutput = (text) => {
    const lines = (outputCarry + String(text ?? "")).split("\n");
    outputCarry = lines.pop().slice(-kMaxOutputCarry);
    for (const lineText of lines) observeLine(lineText);
  };

  const onRestartRequested = () => {
    restartingAtMs = now();
  };

  const onGatewayExit = (payload = {}) => {
    const generation = typeof payload?.generation === "number" && Number.isFinite(payload.generation)
      ? payload.generation
      : null;
    if (generation !== null && latestGeneration !== null && generation < latestGeneration) {
      return;
    }
    const exitPid = typeof payload?.pid === "number" && Number.isFinite(payload.pid)
      ? payload.pid
      : null;
    if (generation === null && exitPid !== null && launchRootPid !== null && exitPid !== launchRootPid) {
      return;
    }
    restartingAtMs = now();
    for (const entry of servers.values()) {
      entry.lastTransientAtMs = null;
    }
    eventRateLimit.clear();
  };

  // OpenClaw announces each launch twice (listening, then ready); only a new
  // generation resets the once-per-launch alerts, while the second call
  // anchors the post-readiness startup grace window.
  const onGatewayLaunch = (payload = {}) => {
    const generation = typeof payload?.generation === "number" && Number.isFinite(payload.generation)
      ? payload.generation
      : null;
    if (generation !== null && latestGeneration !== null && generation < latestGeneration) {
      return;
    }
    const key = payload.generation ?? payload.rootPid ?? null;
    if (key !== null && key === launchKey) {
      readyAtMs = now();
      restartingAtMs = null;
      return;
    }
    const priorLaunchKey = launchKey;
    const priorRestartAtMs = restartingAtMs;
    const childFloorMs =
      typeof payload?.launchedAt === "number" && Number.isFinite(payload.launchedAt)
        ? payload.launchedAt
        : typeof payload?.launchedAt === "string" && Number.isFinite(Date.parse(payload.launchedAt))
          ? Date.parse(payload.launchedAt)
          : null;
    launchSeq += 1;
    launchKey = key;
    if (generation !== null) latestGeneration = generation;
    const rootPid = payload?.rootPid ?? payload?.pid ?? null;
    launchRootPid = typeof rootPid === "number" && Number.isFinite(rootPid) ? rootPid : null;
    launchAtMs = now();
    readyAtMs = null;
    restartingAtMs = null;
    alerted.clear();
    pendingAlertServers.clear();
    pendingOutboxById.clear();
    eventRateLimit.clear();
    for (const entry of servers.values()) {
      const recentEnough =
        entry.lastTransientAtMs !== null &&
        entry.lastTransientAtMs <= launchAtMs &&
        launchAtMs - entry.lastTransientAtMs < startupGraceMs;
      const fromNewChild =
        childFloorMs !== null
          ? entry.lastTransientAtMs >= childFloorMs
          : priorLaunchKey === null ||
            (priorRestartAtMs !== null && entry.lastTransientAtMs >= priorRestartAtMs);
      if (!(recentEnough && fromNewChild)) {
        entry.lastTransientAtMs = null;
      }
    }
    outputCarry = "";
  };

  const onGatewayReady = (payload = {}) => {
    const generation = typeof payload?.generation === "number" && Number.isFinite(payload.generation)
      ? payload.generation
      : null;
    if (generation !== null && latestGeneration !== null && generation < latestGeneration) {
      return;
    }
    const rawReadyAt = payload?.readyAt;
    const parsedReadyAt =
      typeof rawReadyAt === "number" && Number.isFinite(rawReadyAt)
        ? rawReadyAt
        : typeof rawReadyAt === "string"
          ? Date.parse(rawReadyAt)
          : NaN;
    readyAtMs = Number.isFinite(parsedReadyAt) ? parsedReadyAt : now();
    restartingAtMs = null;
  };

  const toIso = (ms) => (Number.isFinite(ms) ? new Date(ms).toISOString() : null);
  const getState = () => ({
    launchAt: toIso(launchAtMs),
    servers: [...servers.values()].map((entry) => ({
      name: entry.name,
      counts: { ...entry.counts },
      lastEvent: entry.lastEvent ? { kind: entry.lastEvent.kind, at: toIso(entry.lastEvent.atMs), thisLaunch: entry.lastEvent.launchKey === launchKey } : null,
      lastError: entry.lastError ? { kind: entry.lastError.kind, at: toIso(entry.lastError.atMs), thisLaunch: entry.lastError.launchKey === launchKey, message: entry.lastError.message } : null,
    })),
  });

  const stop = () => {
    try { unsubscribeSettled?.(); } catch {}
    unsubscribeSettled = null;
    pendingOutboxById.clear();
    pendingAlertServers.clear();
    eventRateLimit.clear();
  };

  return { observeGatewayOutput, onGatewayLaunch, onGatewayReady, onRestartRequested, onGatewayExit, stop, getState };
};

module.exports = {
  createMcpWatch,
  classifyMcpFailure,
  kDefaultStartupGraceMs,
  kDefaultEventCooldownMs,
  kDefaultMaxEventsPerWindow,
};
