const crypto = require("crypto");

// AlphaClaw's subagent-spawn acknowledgment hook: observes OpenClaw's
// subagent_spawned, subagent_progress ("started"), before_tool_call,
// after_tool_call, message_sending, and message_sent lifecycle hooks and logs
// redacted markers for top-level Telegram child runs and outbound deliveries.
// Collector / in-turn non-announcing spawns (collect=true, Code Mode
// agents.run swarm children, expectsCompletionMessage=false) and spawns where
// the requester already delivered a Telegram message to the same chat or topic
// within the recent-delivery window (default 60s) are suppressed. AlphaClaw's
// server reads the markers from gateway output, coalesces parallel detached
// spawns in the same chat or forum topic, resolves the target via
// sessions.list, and posts one fixed human acknowledgment through the Telegram
// Bot API. Never touches the network or filesystem, never throws into
// OpenClaw, and never logs prompt text, message content, task labels, user
// ids, or chat/topic ids (only 16-hex sha256 hashes).
const kPluginId = "subagent-ack";
const kMarker = "[subagent-ack]";
const kSpawnedLine = "spawned ";
const kDeliveredLine = "delivered ";
const kSuppressLine = "suppress ";
const kGeneralTopicId = "1";
const kRecentDeliveryWindowMs = 60_000;
const kInFlightSpawnTtlMs = 30_000;
const kSuppressedRunTtlMs = 30 * 60_000;
const kPendingSendingTtlMs = 60_000;
const kSeenRunTtlMs = 10 * 60_000;
const kMaxSeenRuns = 500;
const kMaxTrackedEntries = 1000;
const kMaxPendingSendingKeys = 500;
const kMaxPendingSendingPerKey = 20;
const kMaxInFlightSessions = 500;
const kMaxInFlightPerSession = 100;
const kMaxDeliveryDestinations = 500;
const kLeadingBackgroundPrefix = /^(?:hook|node|acp-bridge):/i;
const kBackgroundRestPattern =
  /^(?:subagent|cron|hook|doctor|slash|heartbeat|node|acp-bridge)(?::|$)|:(?:subagent|cron|hook|doctor|slash|heartbeat)(?::|$)|:lane-[^:]+(?::|$)/i;
const kTelegramForegroundHeadPattern = /^telegram:(?:[^:]+:)?(?:direct:[^:]+|group:[^:]+(?::topic:[^:]+)?)/i;
const kTelegramForegroundTailPattern = /:(?:heartbeat|subagent|cron|slash)(?::|$)|:lane-[^:]+(?::|$)/i;
const kTelegramSessionPattern = /:telegram:(?:(?:[^:]+:)?direct|group):/i;

const shortSha256 = (value) =>
  crypto.createHash("sha256").update(String(value ?? "")).digest("hex").slice(0, 16);

const sessionKeyHash = (sessionKey) => shortSha256(String(sessionKey ?? "").trim().toLowerCase());

const runKeyHash = (runKey) => shortSha256(String(runKey ?? "").trim());

const normalizeSessionKey = (sessionKey) => String(sessionKey ?? "").trim().toLowerCase();

const normalizeTargetAccount = (accountId) => {
  const trimmed = String(accountId ?? "").trim().toLowerCase();
  return trimmed || "default";
};

const normalizeToolName = (toolName) => {
  const raw = String(toolName ?? "").trim().toLowerCase();
  if (!raw) return "";
  const idx = raw.lastIndexOf(":");
  return idx >= 0 ? raw.slice(idx + 1) : raw;
};

const parseTelegramToTarget = (to, threadId = undefined, accountId = "") => {
  const rawTo = String(to ?? "")
    .trim()
    .replace(/^(?:telegram|tg):/i, "")
    .replace(/^(?:[a-z0-9._-]+:)?(?:group|direct|dm|chat|user):/i, "");
  const match = /^(-?\d{1,20})(?::(?:(?:direct-topic|topic):)?(\d{1,12}))?$/i.exec(rawTo);
  if (!match) return null;
  const rawThreadArg = threadId != null ? String(threadId).trim() : "";
  const validThreadArg = /^\d{1,12}$/.test(rawThreadArg) ? rawThreadArg : "";
  const rawThread = validThreadArg || match[2] || "";
  const normalizedThread = rawThread && rawThread !== kGeneralTopicId ? rawThread : "";
  return {
    chatId: match[1],
    threadId: normalizedThread,
    hasExplicitThread: Boolean(validThreadArg || match[2]),
    accountId: normalizeTargetAccount(accountId),
  };
};

const parseRequesterTelegramTarget = (requester) => {
  if (!requester || typeof requester !== "object") return null;
  const channel = String(requester.channel ?? "").trim().toLowerCase();
  if (channel && channel !== "telegram") return null;
  const parsed = parseTelegramToTarget(requester.to, requester.threadId, requester.accountId);
  if (!parsed) return null;
  return {
    chatId: parsed.chatId,
    threadId: parsed.threadId,
    accountId: parsed.accountId,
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
  const direct = /:telegram:(?:([^:]+):)?direct:(\d{1,20})(?::(?:thread:\2:|topic:)(\d{1,12}))?(?::|$)/i.exec(raw);
  if (direct) {
    const rawThread = direct[3] || "";
    return {
      chatId: direct[2],
      threadId: rawThread && rawThread !== kGeneralTopicId ? rawThread : "",
      accountId: normalizeTargetAccount(fallbackAccountId || direct[1]),
    };
  }
  const mainThread = /^agent:[^:]+:main:thread:(\d{1,20}):(\d{1,12})(?::|$)/i.exec(raw);
  if (mainThread) {
    const rawThread = mainThread[2] || "";
    return {
      chatId: mainThread[1],
      threadId: rawThread && rawThread !== kGeneralTopicId ? rawThread : "",
      accountId: normalizeTargetAccount(fallbackAccountId),
    };
  }
  return null;
};

const targetKeyHash = ({ chatId, threadId = "", accountId = "" } = {}) => {
  const cleanChat = String(chatId ?? "").trim();
  if (!cleanChat) return "";
  const rawThread = String(threadId ?? "").trim();
  const cleanThread = rawThread && rawThread !== kGeneralTopicId ? rawThread : "";
  return shortSha256(normalizeTargetAccount(accountId) + ":" + cleanChat + ":" + cleanThread);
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

const kWrapperMetaKeys = new Set(["id", "toolId", "name", "args", "input"]);

const extractSpawnToolParams = (event, ctx) => {
  const toolName = normalizeToolName(event?.toolName || ctx?.toolName);
  if (toolName === "sessions_spawn") {
    return event?.params && typeof event.params === "object" ? event.params : {};
  }
  if (toolName === "dispatch_action" || toolName === "tool_call") {
    const params = event?.params && typeof event.params === "object" ? event.params : null;
    if (!params) return null;
    const selector = params.id ?? params.toolId ?? params.name;
    if (normalizeToolName(selector) !== "sessions_spawn") return null;
    const merged = {};
    for (const [k, v] of Object.entries(params)) {
      if (kWrapperMetaKeys.has(k)) continue;
      if (k.startsWith("args.") && k.length > 5) {
        merged[k.slice(5)] = v;
      } else {
        merged[k] = v;
      }
    }
    const nested =
      params.args && typeof params.args === "object" && !Array.isArray(params.args) && Object.keys(params.args).length > 0
        ? params.args
        : params.input && typeof params.input === "object" && !Array.isArray(params.input) && Object.keys(params.input).length > 0
          ? params.input
          : null;
    if (nested) Object.assign(merged, nested);
    return merged;
  }
  return null;
};

const isNonAnnouncingSpawnParams = (params) => {
  if (!params || typeof params !== "object") return false;
  if (params.collect === true) return true;
  if (params.expectsCompletionMessage === false) return true;
  if (params.outputSchema !== undefined && params.outputSchema !== null) return true;
  if (typeof params.groupId === "string" && params.groupId.trim() !== "") return true;
  const completionMode = String(params.completionMode || params.runMode || "").trim().toLowerCase();
  if (completionMode === "collector" || completionMode === "quiet") return true;
  return false;
};

const isNonAnnouncingSpawnResult = (details) => {
  if (!details || typeof details !== "object") return false;
  if (details.expectsCompletionMessage === false) return true;
  if (details.collect === true) return true;
  if (details.swarmCollector === true) return true;
  if (typeof details.groupId === "string" && details.groupId.trim() !== "") return true;
  return false;
};

const isNonAnnouncingSpawnEvent = (event) => {
  if (!event || typeof event !== "object") return false;
  if (event.collect === true) return true;
  if (event.swarmCollector === true) return true;
  if (event.expectsCompletionMessage === false) return true;
  if (event.announce === false) return true;
  const completionMode = String(event.completionMode || event.runMode || "").trim().toLowerCase();
  if (completionMode === "collector" || completionMode === "quiet") return true;
  if (typeof event.groupId === "string" && event.groupId.trim() !== "") return true;
  if (typeof event.swarmGroupId === "string" && event.swarmGroupId.trim() !== "") return true;
  return false;
};

const isSpawnResultLeaf = (obj) =>
  Boolean(obj) &&
  typeof obj === "object" &&
  (typeof obj.childSessionKey === "string" ||
    typeof obj.sessionKey === "string" ||
    typeof obj.runId === "string" ||
    typeof obj.expectsCompletionMessage === "boolean" ||
    typeof obj.collect === "boolean" ||
    typeof obj.swarmCollector === "boolean" ||
    typeof obj.groupId === "string" ||
    typeof obj.status === "string");

const extractToolResultDetails = (result, depth = 0) => {
  if (!result || typeof result !== "object" || depth > 4) return null;
  if (result.details && typeof result.details === "object") {
    const inner = extractToolResultDetails(result.details, depth + 1);
    if (inner) return inner;
  }
  if (result.result && typeof result.result === "object") {
    const inner = extractToolResultDetails(result.result, depth + 1);
    if (inner) return inner;
  }
  if (isSpawnResultLeaf(result)) return result;
  if (Array.isArray(result.content)) {
    for (const part of result.content) {
      if (part?.type === "text" && typeof part.text === "string" && part.text.trim().startsWith("{")) {
        try {
          const parsed = JSON.parse(part.text);
          const inner = extractToolResultDetails(parsed, depth + 1);
          if (inner) return inner;
        } catch {}
      }
    }
  }
  return null;
};

const setBoundedMap = (map, key, value, maxSize) => {
  map.delete(key);
  map.set(key, value);
  while (map.size > maxSize) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
};

const pruneTimestampMap = (map, atMs, ttlMs, maxSize) => {
  for (const [key, entry] of map) {
    const ts = typeof entry === "number" ? entry : entry?.atMs;
    if (typeof ts !== "number" || atMs - ts > ttlMs || map.size > maxSize) {
      map.delete(key);
    }
  }
};

const hasFreshTimestamp = (map, key, atMs, ttlMs) => {
  const ts = map.get(key);
  if (ts === undefined) return false;
  if (atMs - ts > ttlMs) {
    map.delete(key);
    return false;
  }
  return true;
};

const createSubagentAckPlugin = ({
  now = () => Date.now(),
  recentDeliveryWindowMs = kRecentDeliveryWindowMs,
} = {}) => ({
  id: kPluginId,
  name: "AlphaClaw Subagent Spawn Ack",
  description: "Emits redacted spawn and delivery markers for top-level Telegram subagent launches so AlphaClaw can acknowledge detached background work",
  register: (api) => {
    const logger = api?.logger;
    const seenRuns = new Map();
    const inFlightBySession = new Map();
    const suppressedChildren = new Map();
    const suppressedRuns = new Map();
    const emittedByChild = new Map();
    const emittedByRun = new Map();
    const pendingSending = new Map();
    const lastDeliveredByDest = new Map();
    const deliveryMapTtlMs = Math.max(recentDeliveryWindowMs * 2, 120_000);
    let anonCallSeq = 0;

    const pruneInFlight = (atMs) => {
      for (const [sessionKey, calls] of inFlightBySession) {
        for (const [callKey, entry] of calls) {
          if (atMs - entry.atMs > kInFlightSpawnTtlMs || calls.size > kMaxInFlightPerSession) {
            calls.delete(callKey);
          }
        }
        if (calls.size === 0 || inFlightBySession.size > kMaxInFlightSessions) {
          inFlightBySession.delete(sessionKey);
        }
      }
    };

    const prunePendingSending = (atMs) => {
      for (const [key, list] of pendingSending) {
        const fresh = list.filter((entry) => atMs - entry.atMs <= kPendingSendingTtlMs);
        if (fresh.length === 0) {
          pendingSending.delete(key);
        } else if (fresh.length !== list.length) {
          pendingSending.set(key, fresh);
        }
        if (pendingSending.size > kMaxPendingSendingKeys) {
          const oldest = pendingSending.keys().next().value;
          if (oldest !== undefined) pendingSending.delete(oldest);
        }
      }
    };

    const pruneAll = (atMs) => {
      pruneTimestampMap(seenRuns, atMs, kSeenRunTtlMs, kMaxSeenRuns);
      pruneTimestampMap(suppressedChildren, atMs, kSuppressedRunTtlMs, kMaxTrackedEntries);
      pruneTimestampMap(suppressedRuns, atMs, kSuppressedRunTtlMs, kMaxTrackedEntries);
      pruneTimestampMap(emittedByChild, atMs, kInFlightSpawnTtlMs, kMaxSeenRuns);
      pruneTimestampMap(emittedByRun, atMs, kInFlightSpawnTtlMs, kMaxSeenRuns);
      pruneTimestampMap(lastDeliveredByDest, atMs, deliveryMapTtlMs, kMaxDeliveryDestinations);
      pruneInFlight(atMs);
      prunePendingSending(atMs);
    };

    const recordRun = (runKey, atMs) => {
      if (hasFreshTimestamp(seenRuns, runKey, atMs, kSeenRunTtlMs)) return false;
      setBoundedMap(seenRuns, runKey, atMs, kMaxSeenRuns);
      return true;
    };

    const isInFlightNonAnnouncingOnly = (normSessionKey, atMs) => {
      const calls = inFlightBySession.get(normSessionKey);
      if (!calls || calls.size === 0) return false;
      let nonAnnouncing = 0;
      let announcing = 0;
      for (const [callKey, entry] of calls) {
        if (atMs - entry.atMs > kInFlightSpawnTtlMs) {
          calls.delete(callKey);
          continue;
        }
        if (entry.nonAnnouncing) nonAnnouncing += 1;
        else announcing += 1;
      }
      if (calls.size === 0) inFlightBySession.delete(normSessionKey);
      return nonAnnouncing > 0 && announcing === 0;
    };

    const hasRecentDelivery = (chatHash, dstHash, atMs) => {
      if (recentDeliveryWindowMs <= 0) return false;
      const scopedAt = lastDeliveredByDest.get(chatHash + ":" + dstHash);
      if (scopedAt !== undefined && atMs - scopedAt >= 0 && atMs - scopedAt < recentDeliveryWindowMs) {
        return true;
      }
      const dstOnlyAt = lastDeliveredByDest.get("dst:" + dstHash);
      if (dstOnlyAt !== undefined && atMs - dstOnlyAt >= 0 && atMs - dstOnlyAt < recentDeliveryWindowMs) {
        return true;
      }
      return false;
    };

    const handleBeforeToolCall = (event, ctx) => {
      try {
        const spawnParams = extractSpawnToolParams(event, ctx);
        if (!spawnParams) return undefined;
        const normSessionKey = normalizeSessionKey(ctx?.sessionKey);
        if (!normSessionKey) return undefined;
        const atMs = now();
        pruneInFlight(atMs);
        const callKey = String(event?.toolCallId || ctx?.toolCallId || "").trim() || ("anon:" + (++anonCallSeq));
        let calls = inFlightBySession.get(normSessionKey);
        if (!calls) {
          calls = new Map();
          setBoundedMap(inFlightBySession, normSessionKey, calls, kMaxInFlightSessions);
        }
        setBoundedMap(calls, callKey, { nonAnnouncing: isNonAnnouncingSpawnParams(spawnParams), atMs }, kMaxInFlightPerSession);
      } catch {}
      return undefined;
    };

    const handleAfterToolCall = (event, ctx) => {
      try {
        const spawnParams = extractSpawnToolParams(event, ctx);
        if (!spawnParams) return undefined;
        const atMs = now();
        const normSessionKey = normalizeSessionKey(ctx?.sessionKey);
        const callKey = String(event?.toolCallId || ctx?.toolCallId || "").trim();
        const details = extractToolResultDetails(event?.result);
        const nonAnnouncing = isNonAnnouncingSpawnParams(spawnParams) || isNonAnnouncingSpawnResult(details);
        if (normSessionKey) {
          const calls = inFlightBySession.get(normSessionKey);
          if (calls) {
            if (callKey && calls.has(callKey)) {
              calls.delete(callKey);
            } else {
              for (const [k, entry] of calls) {
                if (entry.nonAnnouncing === nonAnnouncing) {
                  calls.delete(k);
                  break;
                }
              }
            }
            if (calls.size === 0) inFlightBySession.delete(normSessionKey);
          }
        }
        if (!nonAnnouncing) return undefined;
        pruneTimestampMap(suppressedChildren, atMs, kSuppressedRunTtlMs, kMaxTrackedEntries);
        pruneTimestampMap(suppressedRuns, atMs, kSuppressedRunTtlMs, kMaxTrackedEntries);
        const childSessionKey = normalizeSessionKey(details?.childSessionKey || details?.sessionKey);
        const childRunId = String(details?.runId || "").trim();
        if (childSessionKey) setBoundedMap(suppressedChildren, childSessionKey, atMs, kMaxTrackedEntries);
        if (childRunId) setBoundedMap(suppressedRuns, childRunId, atMs, kMaxTrackedEntries);

        const emitted =
          (childSessionKey && emittedByChild.get(childSessionKey)) ||
          (childRunId && emittedByRun.get(childRunId)) ||
          null;
        if (emitted) {
          if (childSessionKey) emittedByChild.delete(childSessionKey);
          if (childRunId) emittedByRun.delete(childRunId);
          if (emitted.runKey) emittedByRun.delete(emitted.runKey);
          logger?.info?.(kMarker + " " + kSuppressLine + "chat=" + emitted.chatHash + " run=" + emitted.runHash);
        }
      } catch {}
      return undefined;
    };

    const handleMessageSending = (event, ctx) => {
      try {
        const channel = String(ctx?.channelId || event?.metadata?.channel || "").trim().toLowerCase();
        if (channel !== "telegram") return undefined;
        const sessionKey = String(ctx?.sessionKey || event?.sessionKey || "").trim();
        if (sessionKey && isBackgroundRequesterSession(sessionKey)) return undefined;
        const rawAccountId = String(ctx?.accountId ?? event?.metadata?.accountId ?? "").trim();
        const sessionTarget = sessionKey ? parseSessionTelegramTarget(sessionKey, rawAccountId) : null;
        const accountId = normalizeTargetAccount(rawAccountId || sessionTarget?.accountId);
        const threadArg = event?.threadId ?? event?.metadata?.threadId;
        const parsed =
          parseTelegramToTarget(event?.to, threadArg, accountId) ||
          parseTelegramToTarget(ctx?.conversationId, threadArg, accountId);
        if (!parsed || !parsed.hasExplicitThread) return undefined;
        const normSessionKey = normalizeSessionKey(sessionKey);
        const key = accountId + ":" + parsed.chatId + ":" + normSessionKey;
        const atMs = now();
        prunePendingSending(atMs);
        const existing = pendingSending.get(key) || [];
        existing.push({
          threadId: parsed.threadId,
          contentHash: shortSha256(event?.content ?? ""),
          atMs,
        });
        while (existing.length > kMaxPendingSendingPerKey) existing.shift();
        setBoundedMap(pendingSending, key, existing, kMaxPendingSendingKeys);
      } catch {}
      return undefined;
    };

    const takePendingSending = (key, content, atMs, { requireExact = false } = {}) => {
      const list = pendingSending.get(key);
      if (!list || list.length === 0) return null;
      const fresh = list.filter((entry) => atMs - entry.atMs <= kPendingSendingTtlMs);
      if (fresh.length === 0) {
        pendingSending.delete(key);
        return null;
      }
      const wantedHash = shortSha256(content ?? "");
      let matchIdx = -1;
      for (let i = fresh.length - 1; i >= 0; i -= 1) {
        if (fresh[i].contentHash === wantedHash) {
          matchIdx = i;
          break;
        }
      }
      if (matchIdx < 0) {
        if (requireExact) {
          if (fresh.length !== list.length) pendingSending.set(key, fresh);
          return null;
        }
        matchIdx = fresh.length - 1;
      }
      const chosen = fresh[matchIdx];
      const remaining = [...fresh.slice(0, matchIdx), ...fresh.slice(matchIdx + 1)];
      if (remaining.length > 0) pendingSending.set(key, remaining);
      else pendingSending.delete(key);
      return chosen;
    };

    const handleMessageSent = (event, ctx) => {
      try {
        const channel = String(ctx?.channelId || event?.channel || event?.metadata?.channel || "").trim().toLowerCase();
        if (channel !== "telegram") return undefined;
        const sessionKey = String(ctx?.sessionKey || event?.sessionKey || "").trim();
        if (sessionKey && isBackgroundRequesterSession(sessionKey)) return undefined;
        const normSessionKey = normalizeSessionKey(sessionKey);
        const rawAccountId = String(ctx?.accountId ?? event?.metadata?.accountId ?? "").trim();
        const sessionTarget = sessionKey ? parseSessionTelegramTarget(sessionKey, rawAccountId) : null;
        const accountId = normalizeTargetAccount(rawAccountId || sessionTarget?.accountId);
        const threadArg = event?.threadId ?? event?.metadata?.threadId;
        const toTarget =
          parseTelegramToTarget(event?.to, threadArg, accountId) ||
          parseTelegramToTarget(ctx?.conversationId, threadArg, accountId);
        const atMs = now();
        const pendingKey = toTarget ? accountId + ":" + toTarget.chatId + ":" + normSessionKey : "";

        if (event?.success !== true) {
          if (pendingKey && !toTarget?.hasExplicitThread) {
            takePendingSending(pendingKey, event?.content, atMs, { requireExact: true });
          }
          return undefined;
        }
        if (!String(event?.content ?? "").trim() && !String(event?.messageId ?? "").trim()) {
          return undefined;
        }

        let target = null;
        if (toTarget) {
          if (toTarget.hasExplicitThread) {
            target = { chatId: toTarget.chatId, threadId: toTarget.threadId, accountId };
          } else {
            const exactSessionPending =
              normSessionKey && pendingKey
                ? takePendingSending(pendingKey, event?.content, atMs, { requireExact: true })
                : null;
            if (exactSessionPending) {
              target = { chatId: toTarget.chatId, threadId: exactSessionPending.threadId, accountId };
            } else if (sessionTarget && sessionTarget.chatId === toTarget.chatId) {
              target = sessionTarget;
            } else {
              const fallbackPending =
                (normSessionKey && pendingKey
                  ? takePendingSending(pendingKey, event?.content, atMs, { requireExact: false })
                  : null) ||
                takePendingSending(accountId + ":" + toTarget.chatId + ":", event?.content, atMs, { requireExact: true });
              target = fallbackPending
                ? { chatId: toTarget.chatId, threadId: fallbackPending.threadId, accountId }
                : { chatId: toTarget.chatId, threadId: "", accountId };
            }
          }
        } else if (sessionTarget) {
          target = sessionTarget;
        }
        if (!target) return undefined;

        const dstHash = targetKeyHash(target);
        if (!dstHash) return undefined;
        pruneTimestampMap(lastDeliveredByDest, atMs, deliveryMapTtlMs, kMaxDeliveryDestinations);
        if (sessionKey) {
          const chatHash = sessionKeyHash(sessionKey);
          setBoundedMap(lastDeliveredByDest, chatHash + ":" + dstHash, atMs, kMaxDeliveryDestinations);
          logger?.info?.(kMarker + " " + kDeliveredLine + "chat=" + chatHash + " dst=" + dstHash);
        } else {
          setBoundedMap(lastDeliveredByDest, "dst:" + dstHash, atMs, kMaxDeliveryDestinations);
          logger?.info?.(kMarker + " " + kDeliveredLine + "dst=" + dstHash);
        }
      } catch {}
      return undefined;
    };

    const handleSpawn = (event, ctx, { deferMissingTarget = false } = {}) => {
      try {
        const requesterSessionKey = String(ctx?.requesterSessionKey || "").trim();
        if (!requesterSessionKey || isBackgroundRequesterSession(requesterSessionKey)) return undefined;
        if (!isTelegramRequester(event, requesterSessionKey)) return undefined;
        const runKey = String(event?.runId || ctx?.runId || event?.childSessionKey || ctx?.childSessionKey || "").trim();
        if (!runKey) return undefined;
        const atMs = now();
        pruneAll(atMs);

        const normRequester = normalizeSessionKey(requesterSessionKey);
        const childSessionKey = normalizeSessionKey(event?.childSessionKey || ctx?.childSessionKey);
        if (
          isNonAnnouncingSpawnEvent(event) ||
          (childSessionKey && hasFreshTimestamp(suppressedChildren, childSessionKey, atMs, kSuppressedRunTtlMs)) ||
          hasFreshTimestamp(suppressedRuns, runKey, atMs, kSuppressedRunTtlMs) ||
          isInFlightNonAnnouncingOnly(normRequester, atMs)
        ) {
          if (childSessionKey) setBoundedMap(suppressedChildren, childSessionKey, atMs, kMaxTrackedEntries);
          setBoundedMap(suppressedRuns, runKey, atMs, kMaxTrackedEntries);
          return undefined;
        }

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

        const chatHash = sessionKeyHash(requesterSessionKey);
        const dstHash = targetKeyHash(target);
        if (hasRecentDelivery(chatHash, dstHash, atMs)) {
          recordRun(runKey, atMs);
          return undefined;
        }

        if (!recordRun(runKey, atMs)) return undefined;
        const runHash = runKeyHash(runKey);
        const emitted = { chatHash, runHash, runKey, atMs };
        if (childSessionKey) setBoundedMap(emittedByChild, childSessionKey, emitted, kMaxSeenRuns);
        setBoundedMap(emittedByRun, runKey, emitted, kMaxSeenRuns);
        const dstSuffix = dstHash ? " dst=" + dstHash : "";
        logger?.info?.(kMarker + " " + kSpawnedLine + "chat=" + chatHash + " run=" + runHash + dstSuffix);
      } catch {}
      return undefined;
    };

    api.on("before_tool_call", (event, ctx) => handleBeforeToolCall(event, ctx));
    api.on("after_tool_call", (event, ctx) => handleAfterToolCall(event, ctx));
    api.on("message_sending", (event, ctx) => handleMessageSending(event, ctx));
    api.on("message_sent", (event, ctx) => handleMessageSent(event, ctx));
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
module.exports.kSubagentDeliveredLine = kDeliveredLine;
module.exports.kSubagentSuppressLine = kSuppressLine;
module.exports.kRecentDeliveryWindowMs = kRecentDeliveryWindowMs;
module.exports.sessionKeyHash = sessionKeyHash;
module.exports.runKeyHash = runKeyHash;
module.exports.targetKeyHash = targetKeyHash;
module.exports.parseRequesterTelegramTarget = parseRequesterTelegramTarget;
module.exports.isBackgroundRequesterSession = isBackgroundRequesterSession;
