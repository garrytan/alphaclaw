const topicRegistry = require("../topic-registry");
const { parsePositiveInt } = require("../utils/number");
const { parseTelegramSessionKey } = require("../utils/session-keys");
const { normalizeTimeZone, readClientTimeZone } = require("../utils/time-zone");
const { wrapAsync } = require("../utils/wrap-async");
const {
  createGbrainUsageClient,
  isUsageLedgerDegradedError,
  UsageLedgerDegradedError,
} = require("../usage/gbrain-usage-client");

// Label-path bonus discovery hook, injected by registerUsageRoutes.
let noteSessionSeenHook = () => {};

const kSummaryCacheTtlMs = 60 * 1000;

const createSummaryCache = () => new Map();
const toTitleLabel = (value) => {
  const raw = String(value || "").trim();
  if (!raw) return "";
  return raw.charAt(0).toUpperCase() + raw.slice(1);
};
const isUuidLike = (value) =>
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
    String(value || "").trim(),
  );

// Parse "agent:main:telegram:group:-123:topic:42" into structured labels.
const parseSessionLabels = (sessionKey, { allowDiscovery = true } = {}) => {
  const raw = String(sessionKey || "").trim();
  if (!raw) return null;
  const parts = raw.split(":");
  const labels = [];

  if (parts[0] === "agent" && parts[1]) {
    labels.push({
      label: parts[1].charAt(0).toUpperCase() + parts[1].slice(1),
      tone: "cyan",
    });
  }

  const channelIndex = parts.indexOf("telegram");
  if (channelIndex !== -1 && parts[channelIndex + 1]) {
    const channelType = parts[channelIndex + 1];
    const parsedTelegram = parseTelegramSessionKey(raw);
    if (channelType === "direct") {
      labels.push({ label: "Telegram Direct", tone: "blue" });
    } else if (channelType === "group") {
      // Shared suffix-tolerant parser; fall back to the legacy split walk for
      // malformed keys so existing label output stays byte-identical.
      const groupId = parsedTelegram?.scope === "group"
        ? parsedTelegram.groupId
        : parts[channelIndex + 2] || "";
      let groupName = null;
      let groupEntry = null;
      try {
        groupEntry = topicRegistry.getGroup(groupId);
        groupName = groupEntry?.name || null;
      } catch {}
      labels.push({
        label: groupName || `Group ${groupId}`,
        tone: "purple",
      });
      const topicId = parsedTelegram?.scope === "group" && parsedTelegram.threadId
        ? parsedTelegram.threadId
        : (() => {
          const topicIndex = parts.indexOf("topic", channelIndex);
          return topicIndex !== -1 ? parts[topicIndex + 1] || "" : "";
        })();
      if (topicId) {
        const topicName = groupEntry?.topics?.[topicId]?.name || null;
        labels.push({
          label: topicName || `Topic ${topicId}`,
          tone: "gray",
        });
        if (allowDiscovery) {
          try {
            noteSessionSeenHook(raw);
          } catch {}
        }
      }
    } else {
      labels.push({
        label: `Telegram ${channelType.charAt(0).toUpperCase() + channelType.slice(1)}`,
        tone: "blue",
      });
    }
  }
  const hookIndex = parts.indexOf("hook");
  if (hookIndex !== -1) {
    labels.push({ label: "Hook", tone: "purple" });
    const hookName = String(parts[hookIndex + 1] || "").trim();
    if (hookName && !isUuidLike(hookName)) {
      labels.push({
        label: toTitleLabel(hookName),
        tone: "gray",
      });
    }
  }
  if (parts.includes("cron")) {
    labels.push({ label: "Cron", tone: "blue" });
  }

  return labels.length > 0 ? labels : null;
};

const enrichSessionLabels = (session) => {
  const harness = String(session?.harness || "").trim().toLowerCase();
  const allowDiscovery = !harness || harness === "openclaw";
  return {
    ...session,
    labels: parseSessionLabels(session.sessionKey || session.sessionId, { allowDiscovery }),
  };
};

const sendUsageError = (res, err, { useGbrain = false } = {}) => {
  if (isUsageLedgerDegradedError(err)) {
    res.status(err.httpStatus || 503).json(err.toResponseBody());
    return;
  }
  if (useGbrain) {
    const degraded = new UsageLedgerDegradedError({
      message: "GBrain usage ledger is temporarily unavailable",
      retryable: true,
    });
    res.status(503).json(degraded.toResponseBody());
    return;
  }
  res.status(500).json({ ok: false, error: err?.message || "Failed to read usage" });
};

const registerUsageRoutes = ({
  app,
  requireAuth,
  getDailySummary,
  getSessionsList,
  getSessionDetail,
  getSessionTimeSeries,
  topicDiscovery = null,
  usageBackendConfig = null,
  gbrainUsageClient = null,
}) => {
  if (topicDiscovery?.noteSessionSeen) {
    noteSessionSeenHook = (sessionKey) => topicDiscovery.noteSessionSeen(sessionKey);
  }
  const summaryCache = createSummaryCache();
  const resolveBackend = () =>
    typeof usageBackendConfig === "function"
      ? usageBackendConfig()
      : usageBackendConfig;
  let defaultGbrainClient = null;
  const getActiveGbrainClient = (cfg) => {
    if (gbrainUsageClient) return gbrainUsageClient;
    if (!defaultGbrainClient) {
      defaultGbrainClient = createGbrainUsageClient({
        gbrainBin: cfg?.gbrainBin,
        gbrainHome: cfg?.gbrainHome,
      });
    }
    return defaultGbrainClient;
  };

  app.get("/api/usage/summary", requireAuth, wrapAsync(async (req, res) => {
    const cfg = resolveBackend();
    const useGbrain = cfg?.backend === "gbrain";
    try {
      // Clamp to the same ceiling getPeriodRange enforces (3650): unclamped
      // values above it compute identical summaries under distinct cache
      // keys, letting a client cycle ?days= to bust the cache.
      const days = Math.min(parsePositiveInt(req.query.days, 30), 3650);
      // Normalize once so both the cache key and the gbrain CLI --tz flag
      // receive a canonical IANA zone and never forward raw/flag-like input.
      const timeZone = normalizeTimeZone(readClientTimeZone(req));
      const cacheKey = `${useGbrain ? "gbrain" : "local"}:${days}:${timeZone}`;
      if (summaryCache.size >= 1000) summaryCache.clear();
      const cached = summaryCache.get(cacheKey);
      const now = Date.now();
      if (cached && now - cached.cachedAt <= kSummaryCacheTtlMs) {
        res.json({ ok: true, ...cached.payload, cached: true });
        return;
      }
      const summary = useGbrain
        ? await getActiveGbrainClient(cfg).getDailySummary({ days, timeZone })
        : await getDailySummary({ days, timeZone });
      const payload = { summary };
      summaryCache.set(cacheKey, { payload, cachedAt: now });
      res.json({ ok: true, ...payload, cached: false });
    } catch (err) {
      sendUsageError(res, err, { useGbrain });
    }
  }));

  app.get("/api/usage/sessions", requireAuth, wrapAsync(async (req, res) => {
    const cfg = resolveBackend();
    const useGbrain = cfg?.backend === "gbrain";
    try {
      const limit = parsePositiveInt(req.query.limit, 50);
      const rawSessions = useGbrain
        ? await getActiveGbrainClient(cfg).getSessionsList({ limit })
        : getSessionsList({ limit });
      const sessions = rawSessions.map(enrichSessionLabels);
      res.json({ ok: true, sessions });
    } catch (err) {
      sendUsageError(res, err, { useGbrain });
    }
  }));

  app.get("/api/usage/sessions/:id", requireAuth, wrapAsync(async (req, res) => {
    const cfg = resolveBackend();
    const useGbrain = cfg?.backend === "gbrain";
    try {
      const sessionId = String(req.params.id || "").trim();
      const detail = useGbrain
        ? await getActiveGbrainClient(cfg).getSessionDetail({ sessionId })
        : getSessionDetail({ sessionId });
      if (!detail) {
        res.status(404).json({ ok: false, error: "Session not found" });
        return;
      }
      res.json({ ok: true, detail: enrichSessionLabels(detail) });
    } catch (err) {
      sendUsageError(res, err, { useGbrain });
    }
  }));

  app.get("/api/usage/sessions/:id/timeseries", requireAuth, wrapAsync(async (req, res) => {
    const cfg = resolveBackend();
    const useGbrain = cfg?.backend === "gbrain";
    try {
      const sessionId = String(req.params.id || "").trim();
      const maxPoints = parsePositiveInt(req.query.maxPoints, 100);
      const series = useGbrain
        ? await getActiveGbrainClient(cfg).getSessionTimeSeries({ sessionId, maxPoints })
        : getSessionTimeSeries({ sessionId, maxPoints });
      res.json({ ok: true, series });
    } catch (err) {
      sendUsageError(res, err, { useGbrain });
    }
  }));
};

module.exports = { registerUsageRoutes };
