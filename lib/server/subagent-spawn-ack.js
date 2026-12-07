// Deterministic Telegram subagent-spawn acknowledgment (GST-5668).
// Reads redacted "[subagent-ack] spawned chat=<hash> run=<hash>" markers from
// gateway output, coalesces parallel subagent spawns in the same chat or forum
// topic over a short debounce window, resolves the Telegram target through one
// sessions.list call, enforces owner DM and group-block boundaries, and posts
// one fixed human acknowledgment through the Telegram Bot API. Never logs
// prompt text, task labels, user ids, or chat/topic ids, and fails open on
// Telegram or gateway errors without affecting agent runs.
const {
  kSubagentAckMarker,
  kSubagentSpawnedLine,
  sessionKeyHash,
  isBackgroundRequesterSession,
} = require("../plugin/subagent-ack");
const { resolveTelegramTarget } = require("./queued-message-notice");
const { kSubagentAckEnvKey, resolveSubagentAckEnabled } = require("./subagent-ack-entry");
const { parseSessionDeliveryRoute } = require("./utils/session-keys");
const { normalizeAccountId } = require("./utils/channels");

const kSingleSubagentAckText = "On it — kicked off a background task, I'll follow up when it finishes.";
const formatSubagentAckText = (count) =>
  count > 1
    ? "On it — kicked off " + count + " background tasks in parallel, I'll follow up as they finish."
    : kSingleSubagentAckText;

const kDebounceMs = 1_500;
const kMaxWaitMs = 3_500;
const kCooldownMs = 15_000;
const kSeenRunTtlMs = 10 * 60_000;
const kMaxSeenRuns = 1000;
const kMaxPendingChats = 200;
const kMaxCooldownChats = 500;
const kMaxOutputCarry = 4096;
const kListLimit = 200;
const kGeneralTopicId = "1";

const kAnsi = /\u001b\[[0-9;]*m/g;
const kSpawnMarker = new RegExp(
  "\\[subagent-ack\\] " + kSubagentSpawnedLine + "chat=([0-9a-f]{16})\\s+run=([0-9a-f]{16})\\b",
);

// Authoritative Telegram target for a session row: when the session key itself
// names a Telegram group, topic, or direct peer, keep that exact chat/topic so
// stale deliveryContext can never cross chats or topics; fall back to
// resolveTelegramTarget for shared main sessions (dmScope: "main").
const resolveSubagentTelegramTarget = (row) => {
  const delivery = row?.deliveryContext || {};
  const accountId = delivery.accountId || row?.lastAccountId || row?.accountId || "";
  const route = parseSessionDeliveryRoute(row?.key);
  if (route && route.channel === "telegram") {
    if (route.scope === "group" && /^-\d{1,20}$/.test(route.groupId)) {
      const threadId = route.threadId && /^\d{1,12}$/.test(route.threadId) ? route.threadId : "";
      return { chatId: route.groupId, threadId, accountId: accountId || route.accountId || "" };
    }
    if (route.scope === "direct" && /^\d{1,20}$/.test(route.peerId || "")) {
      return { chatId: route.peerId, threadId: "", accountId: accountId || route.accountId || "" };
    }
  }
  return resolveTelegramTarget(row);
};

const createSubagentSpawnAck = ({
  listSessions = async () => null,
  sendTelegram = async () => {},
  readOwnerIds = () => [],
  isBlockedGroup = () => false,
  isEnabled = () => resolveSubagentAckEnabled(process.env),
  insertEvent = null,
  now = () => Date.now(),
  setTimer = (fn, ms) => {
    const handle = setTimeout(fn, ms);
    handle.unref?.();
    return handle;
  },
  clearTimer = (handle) => clearTimeout(handle),
  debounceMs = kDebounceMs,
  maxWaitMs = kMaxWaitMs,
  cooldownMs = kCooldownMs,
  logger = console,
} = {}) => {
  const seenRuns = new Map();
  const batches = new Map();
  const lastSentByChat = new Map();
  let outputCarry = "";
  let pending = Promise.resolve();
  let stopped = false;

  const log = (message) => logger.log?.("[alphaclaw] subagent-ack: " + message);

  const recordEvent = (status, details) => {
    try {
      insertEvent?.({ eventType: "subagent_spawn_ack", source: "subagent_ack", status, details });
    } catch {}
  };

  const pruneMaps = (atMs) => {
    for (const [runHash, at] of seenRuns) {
      if (atMs - at > kSeenRunTtlMs || seenRuns.size > kMaxSeenRuns) seenRuns.delete(runHash);
    }
    for (const [chatHash, at] of lastSentByChat) {
      if (atMs - at > Math.max(cooldownMs * 4, kSeenRunTtlMs) || lastSentByChat.size > kMaxCooldownChats) {
        lastSentByChat.delete(chatHash);
      }
    }
  };

  const findRowByChatHash = async (chatHash) => {
    const body = await listSessions({ limit: kListLimit, rowMode: "compact" });
    const rows = Array.isArray(body?.sessions) ? body.sessions : [];
    return rows.find((row) => typeof row?.key === "string" && sessionKeyHash(row.key) === chatHash) || null;
  };

  const flushBatch = async ({ chatHash, count }) => {
    const skip = (status) => {
      log("skipped status=" + status + " count=" + count);
      return status;
    };
    if (stopped || !isEnabled()) return skip("disabled");
    const atMs = now();
    pruneMaps(atMs);
    const lastSent = lastSentByChat.get(chatHash);
    if (lastSent !== undefined && atMs - lastSent < cooldownMs) return skip("cooldown");
    const row = await findRowByChatHash(chatHash);
    if (!row || typeof row.key !== "string") return skip("session_not_found");
    if (isBackgroundRequesterSession(row.key)) return skip("background_session");
    const target = resolveSubagentTelegramTarget(row);
    if (!target) return skip("no_target");
    const kind = target.chatId.startsWith("-") ? (target.threadId ? "topic" : "group") : "dm";
    if (kind === "dm") {
      let owners = [];
      try {
        owners = readOwnerIds() || [];
      } catch {}
      if (!owners.includes(target.chatId)) return skip("not_owner_dm");
    } else {
      let blocked = false;
      try {
        blocked = Boolean(isBlockedGroup(target.chatId));
      } catch {}
      if (blocked) return skip("blocked_group");
    }
    const accountId = normalizeAccountId(target.accountId);
    const threadId = target.threadId && target.threadId !== kGeneralTopicId ? target.threadId : "";
    const text = formatSubagentAckText(count);
    try {
      await sendTelegram({ accountId, chatId: target.chatId, threadId, text });
    } catch (error) {
      log("send failed chat=" + kind + " count=" + count + ": " + String(error?.message || error).slice(0, 200));
      recordEvent("failed", { channel: "telegram", chat: kind, count });
      return "send_failed";
    }
    lastSentByChat.set(chatHash, atMs);
    log("sent chat=" + kind + " count=" + count);
    recordEvent("sent", { channel: "telegram", chat: kind, count });
    return "sent";
  };

  const scheduleFlush = (chatHash, batch) => {
    if (batch.timer !== null) {
      try {
        clearTimer(batch.timer);
      } catch {}
      batch.timer = null;
    }
    const remainingCap = Math.max(0, batch.firstAtMs + maxWaitMs - now());
    const delayMs = Math.min(debounceMs, remainingCap);
    batch.timer = setTimer(() => {
      batch.timer = null;
      const current = batches.get(chatHash);
      if (current !== batch) return;
      batches.delete(chatHash);
      const count = batch.runHashes.size;
      if (count <= 0) return;
      pending = pending.then(() => flushBatch({ chatHash, count })).catch((error) => {
        logger.warn?.("[alphaclaw] subagent-ack: check failed: " + String(error?.message || error).slice(0, 200));
      });
    }, delayMs);
  };

  const observeLine = (rawLine) => {
    if (stopped || !rawLine.includes(kSubagentAckMarker) || !rawLine.includes(kSubagentSpawnedLine)) return;
    if (!isEnabled()) return;
    const match = kSpawnMarker.exec(rawLine.replace(kAnsi, ""));
    if (!match) return;
    const chatHash = match[1];
    const runHash = match[2];
    const atMs = now();
    pruneMaps(atMs);
    if (seenRuns.has(runHash)) return;
    seenRuns.set(runHash, atMs);
    let batch = batches.get(chatHash);
    if (!batch) {
      if (batches.size >= kMaxPendingChats) return;
      batch = { firstAtMs: atMs, runHashes: new Set(), timer: null };
      batches.set(chatHash, batch);
    }
    batch.runHashes.add(runHash);
    scheduleFlush(chatHash, batch);
  };

  const observeGatewayOutput = (text) => {
    const lines = (outputCarry + String(text ?? "")).split("\n");
    outputCarry = lines.pop().slice(-kMaxOutputCarry);
    for (const line of lines) observeLine(line);
  };

  const stop = () => {
    stopped = true;
    for (const batch of batches.values()) {
      if (batch.timer !== null) {
        try {
          clearTimer(batch.timer);
        } catch {}
      }
    }
    batches.clear();
  };

  return { observeGatewayOutput, settled: () => pending, stop };
};

module.exports = {
  createSubagentSpawnAck,
  formatSubagentAckText,
  resolveSubagentTelegramTarget,
  resolveSubagentAckEnabled,
  kSingleSubagentAckText,
  kSubagentAckEnvKey,
  kDebounceMs,
  kMaxWaitMs,
  kCooldownMs,
};
