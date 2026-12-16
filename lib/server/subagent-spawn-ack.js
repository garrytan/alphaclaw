// Deterministic Telegram subagent-spawn acknowledgment.
// Reads redacted "[subagent-ack] spawned", "delivered", and "suppress" markers
// from gateway output, coalesces parallel detached subagent spawns in the same
// chat or forum topic over a short debounce window, suppresses acks when the
// requester already delivered a Telegram message to that chat/topic within the
// recent-delivery window (default 60 s) or when a spawn is later marked
// non-announcing, resolves the Telegram target through one sessions.list call,
// enforces owner DM and group-block boundaries, and posts one fixed human
// acknowledgment through the Telegram Bot API. Never logs prompt text, message
// content, task labels, user ids, or chat/topic ids, and fails open on
// Telegram or gateway errors without affecting agent runs.
const {
  kSubagentAckMarker,
  kSubagentSpawnedLine,
  kSubagentDeliveredLine,
  kSubagentSuppressLine,
  kRecentDeliveryWindowMs,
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
const kSuppressedRunTtlMs = 10 * 60_000;
const kMaxSeenRuns = 1000;
const kMaxSuppressedRuns = 1000;
const kMaxPendingChats = 200;
const kMaxCooldownChats = 500;
const kMaxDeliveryDestinations = 500;
const kMaxOutputCarry = 4096;
const kListLimit = 200;
const kGeneralTopicId = "1";

const kAnsi = /\u001b\[[0-9;]*m/g;
const kSpawnMarker = new RegExp(
  "\\[subagent-ack\\] " + kSubagentSpawnedLine + "chat=([0-9a-f]{16})\\s+run=([0-9a-f]{16})(?:\\s+dst=([0-9a-f]{16}))?\\b",
);
const kDeliveredMarker = new RegExp(
  "\\[subagent-ack\\] " + kSubagentDeliveredLine + "chat=([0-9a-f]{16})\\s+dst=([0-9a-f]{16})\\b",
);
const kSuppressMarker = new RegExp(
  "\\[subagent-ack\\] " + kSubagentSuppressLine + "chat=([0-9a-f]{16})\\s+run=([0-9a-f]{16})\\b",
);

const setBoundedMap = (map, key, value, maxSize) => {
  map.delete(key);
  map.set(key, value);
  while (map.size > maxSize) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
};

const parseDirectTopicFromKey = (sessionKey, peerId) => {
  const match = /:telegram:(?:[^:]+:)?direct:(\d{1,20}):(?:thread:\1:|topic:)(\d{1,12})(?::|$)/i.exec(
    String(sessionKey || "").trim(),
  );
  return match && match[1] === peerId ? match[2] : "";
};

const parseMainDmTopicFromKey = (sessionKey) => {
  const match = /^agent:[^:]+:main:thread:(\d{1,20}):(\d{1,12})(?::|$)/i.exec(String(sessionKey || "").trim());
  if (!match) return null;
  const rawThread = match[2] || "";
  return {
    chatId: match[1],
    threadId: rawThread && rawThread !== kGeneralTopicId ? rawThread : "",
  };
};

// Authoritative Telegram target for a session row: when the session key itself
// names a Telegram group, topic, or direct peer (including private DM topics),
// keep that exact chat/topic so stale deliveryContext can never cross chats or
// topics; fall back to resolveTelegramTarget for shared main sessions.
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
      const keyTopic = parseDirectTopicFromKey(row?.key, route.peerId);
      const rawThread =
        route.threadId && /^\d{1,12}$/.test(route.threadId)
          ? route.threadId
          : keyTopic
            ? keyTopic
            : delivery.threadId != null && /^\d{1,12}$/.test(String(delivery.threadId))
              ? String(delivery.threadId)
              : row?.lastThreadId != null && /^\d{1,12}$/.test(String(row.lastThreadId))
                ? String(row.lastThreadId)
                : "";
      const threadId = rawThread && rawThread !== kGeneralTopicId ? rawThread : "";
      return { chatId: route.peerId, threadId, accountId: accountId || route.accountId || "" };
    }
  }
  const mainDmTopic = parseMainDmTopicFromKey(row?.key);
  if (mainDmTopic) {
    const rowChannel = String(delivery.channel || row?.lastChannel || row?.channel || "").trim().toLowerCase();
    if (!rowChannel || rowChannel === "telegram") {
      return { chatId: mainDmTopic.chatId, threadId: mainDmTopic.threadId, accountId };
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
  recentDeliveryWindowMs = kRecentDeliveryWindowMs,
  logger = console,
} = {}) => {
  const seenRuns = new Map();
  const suppressedRuns = new Map();
  const batches = new Map();
  const lastSentByChat = new Map();
  const lastDeliveredByDest = new Map();
  const deliveryMapTtlMs = Math.max(recentDeliveryWindowMs * 2, kSeenRunTtlMs);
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
    for (const [runHash, at] of suppressedRuns) {
      if (atMs - at > kSuppressedRunTtlMs || suppressedRuns.size > kMaxSuppressedRuns) suppressedRuns.delete(runHash);
    }
    for (const [chatHash, at] of lastSentByChat) {
      if (atMs - at > Math.max(cooldownMs * 4, kSeenRunTtlMs) || lastSentByChat.size > kMaxCooldownChats) {
        lastSentByChat.delete(chatHash);
      }
    }
    for (const [destKey, at] of lastDeliveredByDest) {
      if (atMs - at > deliveryMapTtlMs || lastDeliveredByDest.size > kMaxDeliveryDestinations) {
        lastDeliveredByDest.delete(destKey);
      }
    }
  };

  const hasRecentDelivery = (chatHash, dstHash, atMs) => {
    if (recentDeliveryWindowMs <= 0 || !chatHash || !dstHash) return false;
    const scopedAt = lastDeliveredByDest.get(chatHash + ":" + dstHash);
    return scopedAt !== undefined && atMs - scopedAt >= 0 && atMs - scopedAt < recentDeliveryWindowMs;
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

  const countActiveRuns = (runHashes) => {
    let active = 0;
    for (const runHash of runHashes) {
      if (!suppressedRuns.has(runHash)) active += 1;
    }
    return active;
  };

  const flushBatch = async ({ batchKey, chatHash, dstHash, firstAtMs, runHashes }) => {
    let count = countActiveRuns(runHashes);
    const skip = (status, skipCount = count) => {
      log("skipped status=" + status + " count=" + skipCount);
      return status;
    };
    if (count <= 0) return skip("suppressed", runHashes.length);
    if (stopped || !isEnabled()) return skip("disabled");
    const atMs = now();
    if (atMs - firstAtMs > kMaxBatchAgeMs) return skip("stale_batch");
    pruneMaps(atMs);
    if (dstHash && hasRecentDelivery(chatHash, dstHash, atMs)) return skip("recent_delivery");
    const lastSent = lastSentByChat.get(batchKey);
    if (lastSent !== undefined && atMs - lastSent < cooldownMs) return skip("cooldown");
    const row = await findRowByChatHash(chatHash);
    if (stopped || !isEnabled()) return skip("disabled");
    const postAtMs = now();
    pruneMaps(postAtMs);
    count = countActiveRuns(runHashes);
    if (count <= 0) return skip("suppressed", runHashes.length);
    if (!row || typeof row.key !== "string") return skip("session_not_found");
    if (isBackgroundRequesterSession(row.key)) return skip("background_session");
    const scopedRoute = parseSessionDeliveryRoute(row.key);
    const mainDmTopic = parseMainDmTopicFromKey(row.key);
    const rowChannel = String(row?.deliveryContext?.channel || row?.lastChannel || row?.channel || "").trim().toLowerCase();
    const isScopedTelegramKey = scopedRoute?.channel === "telegram" || (Boolean(mainDmTopic) && (!rowChannel || rowChannel === "telegram"));
    if (!dstHash && !isScopedTelegramKey) return skip("no_target");
    let target = resolveSubagentTelegramTarget(row);
    const owners = readSafeOwnerIds();
    if (dstHash) {
      const matchesTarget = (candidate) => Boolean(candidate) && targetKeyHash(candidate) === dstHash;
      if (!matchesTarget(target)) {
        if (isScopedTelegramKey) return skip("target_mismatch");
        const preferredAccountId = target?.accountId || row?.deliveryContext?.accountId || row?.lastAccountId || row?.accountId || "";
        const rawThread = row?.deliveryContext?.threadId ?? row?.lastThreadId;
        const candidateThreadId = rawThread != null && /^\d{1,12}$/.test(String(rawThread)) ? String(rawThread) : "";
        const recovered = matchOwnerByTargetHash(dstHash, preferredAccountId, owners, candidateThreadId);
        if (!recovered) return skip("target_mismatch");
        target = recovered;
      }
    }
    if (!target) return skip("no_target");
    const resolvedDstHash = targetKeyHash(target);
    if (hasRecentDelivery(chatHash, resolvedDstHash, postAtMs)) return skip("recent_delivery");
    const resolvedDestKey = chatHash + ":" + resolvedDstHash;
    const resolvedLastSent = lastSentByChat.get(resolvedDestKey);
    if (resolvedLastSent !== undefined && postAtMs - resolvedLastSent < cooldownMs) return skip("cooldown");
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
    setBoundedMap(lastSentByChat, batchKey, sentAtMs, kMaxCooldownChats);
    if (resolvedDestKey !== batchKey) setBoundedMap(lastSentByChat, resolvedDestKey, sentAtMs, kMaxCooldownChats);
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
      const runHashes = Array.from(batch.runHashes);
      if (runHashes.length <= 0) return;
      if (inFlightFlushes >= kMaxPendingChats) {
        log("skipped status=queue_full count=" + runHashes.length);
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
            runHashes,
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

  const observeDelivered = (cleanLine) => {
    const match = kDeliveredMarker.exec(cleanLine);
    if (!match) return;
    const chatHash = match[1];
    const dstHash = match[2];
    const atMs = now();
    pruneMaps(atMs);
    setBoundedMap(lastDeliveredByDest, chatHash + ":" + dstHash, atMs, kMaxDeliveryDestinations);
    if (recentDeliveryWindowMs <= 0) return;
    for (const [key, batch] of batches) {
      if (batch.chatHash !== chatHash || !batch.dstHash || batch.dstHash !== dstHash) continue;
      if (batch.timer !== null) {
        try {
          clearTimer(batch.timer);
        } catch {}
        batch.timer = null;
      }
      batches.delete(key);
      log("skipped status=recent_delivery count=" + batch.runHashes.size);
    }
  };

  const observeSuppress = (cleanLine) => {
    const match = kSuppressMarker.exec(cleanLine);
    if (!match) return;
    const chatHash = match[1];
    const runHash = match[2];
    const atMs = now();
    pruneMaps(atMs);
    setBoundedMap(suppressedRuns, runHash, atMs, kMaxSuppressedRuns);
    for (const [key, batch] of batches) {
      if (batch.chatHash !== chatHash || !batch.runHashes.has(runHash)) continue;
      batch.runHashes.delete(runHash);
      if (batch.runHashes.size === 0) {
        if (batch.timer !== null) {
          try {
            clearTimer(batch.timer);
          } catch {}
          batch.timer = null;
        }
        batches.delete(key);
        log("skipped status=suppressed count=1");
      }
    }
  };

  const observeSpawn = (cleanLine) => {
    const match = kSpawnMarker.exec(cleanLine);
    if (!match) return;
    const chatHash = match[1];
    const runHash = match[2];
    const dstHash = match[3] || "";
    const atMs = now();
    pruneMaps(atMs);
    if (suppressedRuns.has(runHash)) return;
    if (seenRuns.has(runHash)) return;
    setBoundedMap(seenRuns, runHash, atMs, kMaxSeenRuns);
    if (dstHash && hasRecentDelivery(chatHash, dstHash, atMs)) {
      log("skipped status=recent_delivery count=1");
      return;
    }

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

  const observeLine = (rawLine) => {
    if (stopped || !rawLine.includes(kSubagentAckMarker)) return;
    if (!isEnabled()) return;
    const hasSpawn = rawLine.includes(kSubagentSpawnedLine);
    const hasDelivered = rawLine.includes(kSubagentDeliveredLine);
    const hasSuppress = rawLine.includes(kSubagentSuppressLine);
    if (!hasSpawn && !hasDelivered && !hasSuppress) return;
    const cleanLine = rawLine.replace(kAnsi, "");
    if (hasDelivered) observeDelivered(cleanLine);
    if (hasSuppress) observeSuppress(cleanLine);
    if (hasSpawn) observeSpawn(cleanLine);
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
  kRecentDeliveryWindowMs,
};
