const { callGateway } = require("./gateway-call");
const {
  classifySessionKey,
  parseRelaySessionKey,
  parseSessionDeliveryRoute,
} = require("./utils/session-keys");

const kActivitySessionLimit = 200;
const kActivityTimeoutMs = 5_000;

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
  if (!key) return "other";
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

const countActiveRunsForRow = (row) => {
  const runIds = Array.isArray(row?.activeRunIds)
    ? row.activeRunIds.filter((id) => typeof id === "string" && id.trim())
    : [];
  return runIds.length > 0 ? runIds.length : 1;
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
  const byKind = Object.create(null);
  const byChannel = Object.create(null);

  for (const row of rows) {
    if (!row || row.hasActiveRun !== true) continue;
    const key = String(row.key || row.sessionKey || "").trim();
    const route = parseSessionDeliveryRoute(key);
    const kind = classifyActivityKind(key, route);
    const channel = classifyActivityChannel(row, kind, route);
    const runCount = countActiveRunsForRow(row);

    activeSessionCount += 1;
    activeRunCount += runCount;
    byKind[kind] = (byKind[kind] || 0) + runCount;
    byChannel[channel] = (byChannel[channel] || 0) + runCount;

    if (Number.isFinite(row.startedAt) && row.startedAt > 0) {
      const ageMs = Math.max(0, Math.floor(observedAtMs - row.startedAt));
      oldestRunAgeMs = oldestRunAgeMs === null ? ageMs : Math.max(oldestRunAgeMs, ageMs);
    }
  }

  return {
    activeRunCount,
    activeSessionCount,
    oldestRunAgeMs,
    byKind: sortCountMap(byKind),
    byChannel: sortCountMap(byChannel),
    truncated: Boolean(body?.hasMore || body?.truncated),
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
      activeRunCount: 0,
      activeSessionCount: 0,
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
      { activeOnly: true, limit: kActivitySessionLimit, rowMode: "compact" },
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

module.exports = {
  kActivitySessionLimit,
  kActivityTimeoutMs,
  summarizeActiveSessions,
  readGatewayActivity,
};
