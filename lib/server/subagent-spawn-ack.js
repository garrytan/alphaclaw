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
  targetKeyHash,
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
const kMaxBatchAgeMs = 60_000;
const kSeenRunTtlMs = 10 * 60_000;
const kMaxSeenRuns = 1000;
const kMaxPendingChats = 200;
const kMaxCooldownChats = 500;
const kMaxOutputCarry = 4096;
const kListLimit = 200;
const kGeneralTopicId = "1";

const kAnsi = /\u001b\[[0-9;]*m/g;
const kSpawnMarker = new RegExp(
  "\\[subagent-ack\\] " + kSubagentSpawnedLine + "chat=([0-9a-f]{16})\\s+run=([0-9a-f]{16})(?:\\s+dst=([0-9a-f]{16}))?\\b",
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
      const rawThread =
        route.threadId && /^\d{1,12}$/.test(route.threadId)
          ? route.threadId
          : delivery.threadId != null && /^\d{1,12}$/.test(String(delivery.threadId))
            ? String(delivery.threadId)
            : "";
      const threadId = rawThread && rawThread !== kGeneralTopicId ? rawThread : "";
      return { chatId: route.peerId, threadId, accountId: accountId || route.accountId || "" };
    }
  }
  return resolveTelegramTarget(row);
};

const createSubagentSpawnAck = ({
  listSessions = async () => null,
  sendTelegram = async () => {},
  readOwnerIds = () => [],
  readAccountIds = () => ["default"],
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
  let inFlightFlushes = 0;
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

  const readSafeOwnerIds = () => {
    try {
      return (readOwnerIds() || []).map((id) => String(id || "").trim()).filter(Boolean);
    } catch {
      return [];
    }
  };

  const readSafeAccountIds = (preferredAccountId) => {
    const ids = [];
    const push = (value) => {
      const normalized = normalizeAccountId(value);
      if (!ids.includes(normalized)) ids.push(normalized);
    };
    if (preferredAccountId) push(preferredAccountId);
    try {
      for (const id of readAccountIds() || []) push(id);
    } catch {}
    push("default");
    return ids;
  };

  const matchOwnerByTargetHash = (dstHash, preferredAccountId, owners, candidateThreadId = "") => {
    const accountIds = readSafeAccountIds(preferredAccountId);
    const threadIds = candidateThreadId && candidateThreadId !== kGeneralTopicId ? ["", candidateThreadId] : [""];
    for (const accountId of accountIds) {
      for (const ownerId of owners) {
        if (!/^\d{1,20}$/.test(ownerId)) continue;
        for (const threadId of threadIds) {
          if (targetKeyHash({ chatId: ownerId, threadId, accountId }) === dstHash) {
            return { chatId: ownerId, threadId, accountId };
          }
        }
      }
    }
    return null;
  };

  const flushBatch = async ({ batchKey, chatHash, dstHash, firstAtMs, count }) => {
    const skip = (status) => {
      log("skipped status=" + status + " count=" + count);
      return status;
    };
    if (stopped || !isEnabled()) return skip("disabled");
    const atMs = now();
    if (atMs - firstAtMs > kMaxBatchAgeMs) return skip("stale_batch");
    pruneMaps(atMs);
    const lastSent = lastSentByChat.get(batchKey);
    if (lastSent !== undefined && atMs - lastSent < cooldownMs) return skip("cooldown");
    const row = await findRowByChatHash(chatHash);
    if (!row || typeof row.key !== "string") return skip("session_not_found");
    if (isBackgroundRequesterSession(row.key)) return skip("background_session");
    const scopedRoute = parseSessionDeliveryRoute(row.key);
    if (!dstHash && scopedRoute?.channel !== "telegram") return skip("no_target");
    let target = resolveSubagentTelegramTarget(row);
    const owners = readSafeOwnerIds();
    if (dstHash) {
      const matchesTarget = (candidate) => Boolean(candidate) && targetKeyHash(candidate) === dstHash;
      if (!matchesTarget(target)) {
        if (scopedRoute?.channel === "telegram") return skip("target_mismatch");
        const preferredAccountId = target?.accountId || row?.deliveryContext?.accountId || row?.lastAccountId || row?.accountId || "";
        const rawThread = row?.deliveryContext?.threadId;
        const candidateThreadId = rawThread != null && /^\d{1,12}$/.test(String(rawThread)) ? String(rawThread) : "";
        const recovered = matchOwnerByTargetHash(dstHash, preferredAccountId, owners, candidateThreadId);
        if (!recovered) return skip("target_mismatch");
        target = recovered;
      }
    }
    if (!target) return skip("no_target");
    const resolvedDestKey = chatHash + ":" + targetKeyHash(target);
    const resolvedLastSent = lastSentByChat.get(resolvedDestKey);
    if (resolvedLastSent !== undefined && atMs - resolvedLastSent < cooldownMs) return skip("cooldown");
    const kind = target.chatId.startsWith("-") ? (target.threadId ? "topic" : "group") : "dm";
    if (kind === "dm") {
      if (!owners.includes(target.chatId)) return skip("not_owner_dm");
    } else {
      let blocked = true;
      try {
        blocked = Boolean(isBlockedGroup(target.chatId));
      } catch {
        blocked = true;
      }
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
    const sentAtMs = now();
    lastSentByChat.set(batchKey, sentAtMs);
    if (resolvedDestKey !== batchKey) lastSentByChat.set(resolvedDestKey, sentAtMs);
    log("sent chat=" + kind + " count=" + count);
    recordEvent("sent", { channel: "telegram", chat: kind, count });
    return "sent";
  };

  const scheduleFlush = (batchKey, batch) => {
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
      const current = batches.get(batchKey);
      if (current !== batch) return;
      batches.delete(batchKey);
      const count = batch.runHashes.size;
      if (count <= 0) return;
      if (inFlightFlushes >= kMaxPendingChats) {
        log("skipped status=queue_full count=" + count);
        return;
      }
      inFlightFlushes += 1;
      pending = pending
        .then(() =>
          flushBatch({
            batchKey,
            chatHash: batch.chatHash,
            dstHash: batch.dstHash,
            firstAtMs: batch.firstAtMs,
            count,
          }),
        )
        .catch((error) => {
          logger.warn?.("[alphaclaw] subagent-ack: check failed: " + String(error?.message || error).slice(0, 200));
        })
        .finally(() => {
          inFlightFlushes = Math.max(0, inFlightFlushes - 1);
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
    const dstHash = match[3] || "";
    const atMs = now();
    pruneMaps(atMs);
    if (seenRuns.has(runHash)) return;
    seenRuns.set(runHash, atMs);

    let batchKey = dstHash ? chatHash + ":" + dstHash : chatHash;
    let batch = batches.get(batchKey);
    if (!batch && !dstHash) {
      const sameChatKeys = [];
      for (const [key, candidate] of batches) {
        if (candidate.chatHash === chatHash) sameChatKeys.push(key);
      }
      if (sameChatKeys.length === 1) {
        batchKey = sameChatKeys[0];
        batch = batches.get(batchKey);
      }
    } else if (dstHash) {
      const bare = batches.get(chatHash);
      if (bare) {
        if (bare.timer !== null) {
          try {
            clearTimer(bare.timer);
          } catch {}
          bare.timer = null;
        }
        batches.delete(chatHash);
        if (!batch) {
          batch = { chatHash, dstHash, firstAtMs: bare.firstAtMs, runHashes: new Set(bare.runHashes), timer: null };
          batches.set(batchKey, batch);
        } else {
          batch.firstAtMs = Math.min(batch.firstAtMs, bare.firstAtMs);
          for (const h of bare.runHashes) batch.runHashes.add(h);
        }
      }
    }
    if (!batch) {
      if (batches.size + inFlightFlushes >= kMaxPendingChats) return;
      batch = { chatHash, dstHash, firstAtMs: atMs, runHashes: new Set(), timer: null };
      batches.set(batchKey, batch);
    }
    batch.runHashes.add(runHash);
    scheduleFlush(batchKey, batch);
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
