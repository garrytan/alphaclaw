const crypto = require("crypto");

// AlphaClaw's subagent-spawn acknowledgment hook (GST-5668): observes
// OpenClaw's subagent_spawned and subagent_progress ("started") lifecycle
// hooks and logs one redacted marker line per top-level Telegram child run.
// AlphaClaw's server reads the marker from gateway output, coalesces parallel
// spawns in the same chat or forum topic, resolves the target via
// sessions.list, and posts one fixed human acknowledgment through the Telegram
// Bot API. Never touches the network or filesystem, never throws into
// OpenClaw, and never logs prompt text, task labels, user ids, or chat/topic
// ids (only 16-hex sha256 hashes of the lowercased requester session key,
// child run id, and normalized Telegram delivery target).
const kPluginId = "subagent-ack";
const kMarker = "[subagent-ack]";
const kSpawnedLine = "spawned ";
const kGeneralTopicId = "1";
const kMaxSeenRuns = 500;
const kLeadingBackgroundPrefix = /^(?:hook|node|acp-bridge):/i;
const kBackgroundRestPattern =
  /^(?:subagent|cron|hook|doctor|slash|heartbeat|node|acp-bridge)(?::|$)|:(?:subagent|cron|hook|doctor|slash|heartbeat)(?::|$)|:lane-[^:]+(?::|$)/i;
const kTelegramForegroundHeadPattern = /^telegram:(?:[^:]+:)?(?:direct:[^:]+|group:[^:]+(?::topic:[^:]+)?)/i;
const kTelegramForegroundTailPattern = /:(?:heartbeat|subagent|cron|slash)(?::|$)|:lane-[^:]+(?::|$)/i;
const kTelegramSessionPattern = /:telegram:(?:(?:[^:]+:)?direct|group):/i;

const sessionKeyHash = (sessionKey) =>
  crypto.createHash("sha256").update(String(sessionKey ?? "").trim().toLowerCase()).digest("hex").slice(0, 16);

const runKeyHash = (runKey) =>
  crypto.createHash("sha256").update(String(runKey ?? "").trim()).digest("hex").slice(0, 16);

const normalizeTargetAccount = (accountId) => {
  const trimmed = String(accountId ?? "").trim().toLowerCase();
  return trimmed || "default";
};

const parseRequesterTelegramTarget = (requester) => {
  if (!requester || typeof requester !== "object") return null;
  const channel = String(requester.channel ?? "").trim().toLowerCase();
  if (channel && channel !== "telegram") return null;
  const rawTo = String(requester.to ?? "")
    .trim()
    .replace(/^(?:telegram|tg):/i, "")
    .replace(/^(?:group|direct|dm|chat|user):/i, "");
  const match = /^(-?\d{1,20})(?::topic:(\d{1,12}))?$/.exec(rawTo);
  if (!match) return null;
  const rawThread =
    requester.threadId != null && /^\d{1,12}$/.test(String(requester.threadId).trim())
      ? String(requester.threadId).trim()
      : match[2] || "";
  const threadId = rawThread && rawThread !== kGeneralTopicId ? rawThread : "";
  return {
    chatId: match[1],
    threadId,
    accountId: normalizeTargetAccount(requester.accountId),
  };
};

const parseSessionTelegramTarget = (sessionKey, fallbackAccountId = "") => {
  const raw = String(sessionKey ?? "").trim();
  const group = /:telegram:(?:([^:]+):)?group:(-\d{1,20})(?::topic:(\d{1,12}))?(?::|$)/i.exec(raw);
  if (group) {
    const rawThread = group[3] || "";
    return {
      chatId: group[2],
      threadId: rawThread && rawThread !== kGeneralTopicId ? rawThread : "",
      accountId: normalizeTargetAccount(fallbackAccountId || group[1]),
    };
  }
  const direct = /:telegram:(?:([^:]+):)?direct:(\d{1,20})(?::|$)/i.exec(raw);
  if (direct) {
    return {
      chatId: direct[2],
      threadId: "",
      accountId: normalizeTargetAccount(fallbackAccountId || direct[1]),
    };
  }
  return null;
};

const targetKeyHash = ({ chatId, threadId = "", accountId = "" } = {}) => {
  const cleanChat = String(chatId ?? "").trim();
  if (!cleanChat) return "";
  const rawThread = String(threadId ?? "").trim();
  const cleanThread = rawThread && rawThread !== kGeneralTopicId ? rawThread : "";
  return crypto
    .createHash("sha256")
    .update(normalizeTargetAccount(accountId) + ":" + cleanChat + ":" + cleanThread)
    .digest("hex")
    .slice(0, 16);
};

const isBackgroundRequesterSession = (sessionKey) => {
  const trimmed = String(sessionKey ?? "").trim();
  if (!trimmed) return false;
  if (kLeadingBackgroundPrefix.test(trimmed)) return true;
  const rest = trimmed.replace(/^agent:[^:]+:/i, "");
  if (/^telegram:/i.test(rest)) {
    const tail = rest.replace(kTelegramForegroundHeadPattern, "");
    return tail ? kTelegramForegroundTailPattern.test(tail) : false;
  }
  return kBackgroundRestPattern.test(rest);
};

const isTelegramRequester = (event, requesterSessionKey) => {
  const channel = String(event?.requester?.channel || "").trim().toLowerCase();
  if (channel && channel !== "telegram") return false;
  return channel === "telegram" || kTelegramSessionPattern.test(requesterSessionKey);
};

const createSubagentAckPlugin = () => ({
  id: kPluginId,
  name: "AlphaClaw Subagent Spawn Ack",
  description: "Emits redacted spawn markers for top-level Telegram subagent launches so AlphaClaw can acknowledge background work",
  register: (api) => {
    const logger = api?.logger;
    const seenRuns = new Set();

    const recordRun = (runKey) => {
      if (seenRuns.has(runKey)) return false;
      seenRuns.add(runKey);
      if (seenRuns.size > kMaxSeenRuns) {
        const oldest = seenRuns.values().next().value;
        if (oldest !== undefined) seenRuns.delete(oldest);
      }
      return true;
    };

    const handleSpawn = (event, ctx, { deferMissingTarget = false } = {}) => {
      try {
        const requesterSessionKey = String(ctx?.requesterSessionKey || "").trim();
        if (!requesterSessionKey || isBackgroundRequesterSession(requesterSessionKey)) return undefined;
        if (!isTelegramRequester(event, requesterSessionKey)) return undefined;
        const runKey = String(event?.runId || ctx?.runId || event?.childSessionKey || ctx?.childSessionKey || "").trim();
        if (!runKey) return undefined;
        const directTarget = parseRequesterTelegramTarget(event?.requester);
        const target =
          directTarget ||
          (deferMissingTarget ? null : parseSessionTelegramTarget(requesterSessionKey, event?.requester?.accountId));
        // Defer target-less subagent_progress so subagent_spawned can supply
        // requester.to (avoiding mixed dst/dst-less markers on one chat), and
        // never emit a dst-less marker on shared non-Telegram-scoped sessions.
        if (!target) {
          return undefined;
        }
        if (!recordRun(runKey)) return undefined;
        const dstSuffix = target ? " dst=" + targetKeyHash(target) : "";
        logger?.info?.(
          kMarker + " " + kSpawnedLine + "chat=" + sessionKeyHash(requesterSessionKey) + " run=" + runKeyHash(runKey) + dstSuffix,
        );
      } catch {}
      return undefined;
    };

    api.on("subagent_spawned", (event, ctx) => handleSpawn(event, ctx));
    api.on("subagent_progress", (event, ctx) => {
      if (event?.phase !== "started") return undefined;
      return handleSpawn(event, ctx, { deferMissingTarget: true });
    });
    logger?.info?.(kMarker + " active: marks top-level Telegram subagent launches");
  },
});

const plugin = createSubagentAckPlugin();
module.exports = plugin;
module.exports.default = plugin;
module.exports.createSubagentAckPlugin = createSubagentAckPlugin;
module.exports.kSubagentAckPluginId = kPluginId;
module.exports.kSubagentAckMarker = kMarker;
module.exports.kSubagentSpawnedLine = kSpawnedLine;
module.exports.sessionKeyHash = sessionKeyHash;
module.exports.runKeyHash = runKeyHash;
module.exports.targetKeyHash = targetKeyHash;
module.exports.parseRequesterTelegramTarget = parseRequesterTelegramTarget;
module.exports.isBackgroundRequesterSession = isBackgroundRequesterSession;
