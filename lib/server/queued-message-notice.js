// Queued-message notice (GST-3049, GST-5668). While an agent run holds a
// chat's session, a new message in that chat waits. OpenClaw normally steers
// it into the running turn, but it falls back to its follow-up queue when it
// cannot (for example, 2026.11.4 reason=unknown-source-with-terminal-history
// or 2026.12.3 reason=tool_authority_mismatch on an announce:requester-settle
// wrap-up turn). Nothing tells the sender, so a long run reads as a dead agent.
//
// This reads OpenClaw's own fallback line from the gateway output
// ("[diagnostic] steering rejected; applying follow-up policy ...
// disposition=followup-queued|followup-policy channel=telegram
// sessionKey=<key> [activeRunId=<id>]" on 2026.12.3+, or legacy
// "sessionId=<id>", in plain console styles and the json style). The line
// never names the sender, so:
// - the sender comes from AlphaClaw's group-guard plugin, which logs
//   "owner inbound chat=<hash of the session key>" for each Telegram turn an
//   owner sends, before OpenClaw queues it. A queued line is an owner's only
//   when an unused owner mark for that session arrived just before it.
// - the chat and the run ahead come from one sessions.list (key, sessionId,
//   deliveryContext, hasActiveRun, activeRunIds, startedAt).
// When the run ahead has run at least minRunAgeMs (60 s by default, or 15 s
// when steering is structurally refused for the rest of that run, such as
// reason=tool_authority_mismatch, requester-mismatch, or
// collaborative_steering_disabled), it posts one short line in that Telegram chat or
// topic through the Bot API: at most once per run per chat, never the
// message's content and never a chat or topic id in logs. It never changes
// config, sessions or the queue.
const { ownerInboundKey, kOwnerInboundLine } = require("../plugin/group-guard");
const { normalizeAccountId } = require("./utils/channels");
const { parseSessionDeliveryRoute } = require("./utils/session-keys");

const kNoticeText = "Got it — I'm finishing another task in this chat, your message is next.";
const kTopicNoticeText = "Got it — I'm finishing another task in this topic, your message is next.";
const kMinRunAgeMs = 60_000;
const kAuthorityMismatchMinRunAgeMs = 15_000;
const kPolicyMismatchReasons = new Set([
  "tool_authority_mismatch",
  "requester-mismatch",
  "collaborative_steering_disabled",
]);
const kOwnerMarkWindowMs = 30_000;
const kMaxOwnerMarks = 200;
const kNotifiedTtlMs = 6 * 60 * 60 * 1000;
const kMaxNotified = 500;
const kMaxOutputCarry = 4096;
const kListLimit = 200;
const kGeneralTopicId = "1";

const kAnsi = /\u001b\[[0-9;]*m/g;
const kQueuedMessage = "steering rejected; applying follow-up policy";
const kQueuedDispositions = new Set(["followup-queued", "followup-policy"]);
const kOwnerMark = new RegExp("\\[group-guard\\] " + kOwnerInboundLine + "([0-9a-f]{16})\\b");
const kDiagnosticFieldNames = new Set([
  "disposition",
  "sessionKey",
  "sessionId",
  "channel",
  "reason",
  "runId",
  "activeRunId",
]);
const kDiagnosticToken = /(?:^|[\s,{])(?:([A-Za-z][A-Za-z0-9_]*)=|"([A-Za-z][A-Za-z0-9_]*)":)("(?:[^"\\]|\\.)*"|[^\s,}]+)/g;

const decodeFieldValue = (raw) => {
  if (!raw) return "";
  if (!raw.startsWith('"')) return raw.replace(/(?:\\"|")+$/, "");
  try {
    return String(JSON.parse(raw));
  } catch {
    return "";
  }
};

const parseDiagnosticFields = (line) => {
  const fields = {
    disposition: "",
    sessionKey: "",
    sessionId: "",
    channel: "",
    reason: "",
    runId: "",
    activeRunId: "",
  };
  const trimmed = String(line ?? "").trim();
  let flatJsonText = "";
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed);
      const source =
        parsed && typeof parsed === "object" && parsed["1"] && typeof parsed["1"] === "object" && !Array.isArray(parsed["1"])
          ? parsed["1"]
          : parsed;
      if (source && typeof source === "object") {
        for (const key of kDiagnosticFieldNames) {
          if (source[key] != null) fields[key] = String(source[key]);
        }
        if (fields.disposition || fields.channel || fields.sessionKey || fields.sessionId) {
          return fields;
        }
      }
      if (parsed && typeof parsed === "object") {
        flatJsonText = Object.values(parsed)
          .filter((value) => typeof value === "string")
          .join(" ");
      }
    } catch {}
  }
  const candidate = flatJsonText || trimmed;
  const msgIdx = candidate.indexOf(kQueuedMessage);
  const scanTarget = msgIdx >= 0 ? candidate.slice(msgIdx + kQueuedMessage.length) : candidate;
  kDiagnosticToken.lastIndex = 0;
  let match;
  while ((match = kDiagnosticToken.exec(scanTarget)) !== null) {
    const key = match[1] || match[2];
    if (!key || !kDiagnosticFieldNames.has(key)) continue;
    if (!fields[key]) fields[key] = decodeFieldValue(match[3]);
  }
  return fields;
};

// "telegram:-100123:topic:45", "-100123:topic:45", "telegram:group:-100123",
// "123" (a DM). The thread id from deliveryContext wins over a suffix.
const parseTelegramChat = (to, threadId) => {
  const raw = String(to ?? "").trim().replace(/^(?:telegram|tg):/i, "").replace(/^group:/i, "");
  const match = /^(-?\d{1,20})(?::topic:(\d{1,12}))?$/.exec(raw);
  if (!match) return null;
  const thread = threadId != null && /^\d{1,12}$/.test(String(threadId)) ? String(threadId) : match[2] || "";
  return { chatId: match[1], threadId: thread };
};

// The chat a session answers in: its deliveryContext, else its last route,
// else what the session key names (agent:<id>:telegram:group:<chat>:topic:<n>
// or agent:<id>:telegram:direct:<user>).
const resolveTelegramTarget = (row) => {
  const delivery = row?.deliveryContext || {};
  const accountId = delivery.accountId || row?.lastAccountId || row?.accountId || "";
  if ((delivery.channel || "telegram") === "telegram" && delivery.to) {
    const chat = parseTelegramChat(delivery.to, delivery.threadId);
    if (chat) return { ...chat, accountId };
  }
  if (row?.lastChannel === "telegram" && row?.lastTo) {
    const chat = parseTelegramChat(row.lastTo, row.lastThreadId);
    if (chat) return { ...chat, accountId };
  }
  const route = parseSessionDeliveryRoute(row?.key);
  if (route && route.channel === "telegram") {
    const resolvedAccount = accountId || route.accountId || "";
    if (route.scope === "group" && /^-\d{1,20}$/.test(route.groupId || "")) {
      const threadId = route.threadId && /^\d{1,12}$/.test(route.threadId) ? route.threadId : "";
      return { chatId: route.groupId, threadId, accountId: resolvedAccount };
    }
    if (route.scope === "direct" && /^\d{1,20}$/.test(route.peerId || "")) {
      const rawThread =
        route.threadId && /^\d{1,12}$/.test(route.threadId)
          ? route.threadId
          : delivery.threadId != null && /^\d{1,12}$/.test(String(delivery.threadId))
            ? String(delivery.threadId)
            : "";
      const threadId = rawThread && rawThread !== kGeneralTopicId ? rawThread : "";
      return { chatId: route.peerId, threadId, accountId: resolvedAccount };
    }
  }
  return null;
};

const createQueuedMessageNotice = ({
  listSessions = async () => null,
  sendTelegram = async () => {},
  readOwnerIds = () => [],
  insertEvent = null,
  now = () => Date.now(),
  setTimer = (fn, ms) => {
    const handle = setTimeout(fn, ms);
    handle.unref?.();
    return handle;
  },
  clearTimer = (handle) => clearTimeout(handle),
  minRunAgeMs = kMinRunAgeMs,
  authorityMismatchMinRunAgeMs = kAuthorityMismatchMinRunAgeMs,
  logger = console,
} = {}) => {
  const ownerMarks = [];
  const notified = new Map();
  const scheduled = new Map();
  let outputCarry = "";
  let pending = Promise.resolve();

  const log = (message) => logger.log?.("[alphaclaw] queued-notice: " + message);

  const recordEvent = (status, details) => {
    try {
      insertEvent?.({ eventType: "queued_message_notice", source: "queued_notice", status, details });
    } catch {}
  };

  const pruneNotified = (atMs) => {
    for (const [key, at] of notified) {
      if (atMs - at > kNotifiedTtlMs || notified.size > kMaxNotified) notified.delete(key);
    }
  };

  // Each owner turn leaves one mark and each queued line spends at most one
  // logged no later than the line and at most 30 s before it (OpenClaw marks
  // and queues a turn within moments), so a stranger's message queued after
  // an owner's in the same chat finds none, and an owner mark left by a
  // message OpenClaw steered instead of queueing soon expires.
  const usable = (entry, queuedAtMs) => !entry.used && entry.atMs <= queuedAtMs && queuedAtMs - entry.atMs <= kOwnerMarkWindowMs;

  const hasOwnerMark = (queuedAtMs) => {
    while (ownerMarks.length && queuedAtMs - ownerMarks[0].atMs > kOwnerMarkWindowMs) ownerMarks.shift();
    return ownerMarks.some((entry) => usable(entry, queuedAtMs));
  };

  const hasOwnerMarkFor = (sessionKey, queuedAtMs) => {
    if (!hasOwnerMark(queuedAtMs)) return false;
    const hash = ownerInboundKey(sessionKey);
    return ownerMarks.some((entry) => entry.hash === hash && usable(entry, queuedAtMs));
  };

  const takeOwnerMark = (sessionKey, queuedAtMs) => {
    if (!hasOwnerMark(queuedAtMs)) return false;
    const hash = ownerInboundKey(sessionKey);
    const mark = ownerMarks.find((entry) => entry.hash === hash && usable(entry, queuedAtMs));
    if (!mark) return false;
    mark.used = true;
    return true;
  };

  const findRow = async ({ sessionKey, sessionId }) => {
    const body = await listSessions({ activeOnly: true, limit: kListLimit, rowMode: "compact" });
    const rows = Array.isArray(body?.sessions) ? body.sessions : [];
    const normalizedKey = sessionKey ? sessionKey.trim().toLowerCase() : "";
    return (
      rows.find(
        (row) =>
          (normalizedKey && typeof row?.key === "string" && row.key.trim().toLowerCase() === normalizedKey) ||
          (sessionId && row?.sessionId === sessionId),
      ) || null
    );
  };

  const runKeyOf = (row, activeRunId = "") => {
    const runIds = Array.isArray(row?.activeRunIds) ? row.activeRunIds.filter((id) => typeof id === "string" && id) : [];
    if (runIds.length) return runIds.slice().sort().join(",");
    if (activeRunId) return activeRunId;
    return Number.isFinite(row?.startedAt) ? "started:" + row.startedAt : "";
  };

  const thresholdFor = (reason) =>
    kPolicyMismatchReasons.has(reason) ? Math.min(minRunAgeMs, authorityMismatchMinRunAgeMs) : minRunAgeMs;

  // A follow-up waits behind a run that is still going. Post when that run is
  // at least thresholdFor(reason) old; a younger run is looked at again once
  // it would be, and only that same run earns the notice. A run that started
  // after the message was queued, or that is the queued message's own run, is
  // the owner's message already running, never the run ahead of it.
  const consider = async ({ sessionKey = "", sessionId = "", channel, reason, runId, activeRunId = "", queuedAtMs }, { recheck = null } = {}) => {
    const skip = (status) => {
      log("skipped status=" + status + (recheck ? " recheck=true" : "") + (reason ? " reason=" + reason : ""));
      return status;
    };
    if (!recheck && !hasOwnerMark(queuedAtMs)) return skip("not_owner");
    if (!recheck && sessionKey && !hasOwnerMarkFor(sessionKey, queuedAtMs)) return skip("not_owner");
    const row = await findRow({ sessionKey, sessionId });
    if (!row || row.hasActiveRun !== true || typeof row.key !== "string") return skip("not_active");
    if (!recheck && !takeOwnerMark(row.key, queuedAtMs)) return skip("not_owner");
    if (runId && ((Array.isArray(row.activeRunIds) && row.activeRunIds.includes(runId)) || (activeRunId && activeRunId === runId))) {
      return skip("own_run");
    }
    const runKey = runKeyOf(row, activeRunId);
    if (recheck && runKey !== recheck.runKey) return skip("run_changed");
    // The chat is fixed when the message is queued: a DM session shared by
    // several senders (dmScope main) moves its route to whoever wrote last.
    const target = recheck ? recheck.target : resolveTelegramTarget(row);
    if (!target) return skip("no_target");
    const kind = target.chatId.startsWith("-") ? (target.threadId ? "topic" : "group") : "dm";
    if (kind === "dm") {
      let owners = [];
      try {
        owners = readOwnerIds() || [];
      } catch {}
      if (!owners.includes(target.chatId)) return skip("not_owner_dm");
    }
    const atMs = now();
    if (Number.isFinite(row.startedAt) && row.startedAt > queuedAtMs) return skip("run_changed");
    const startedAt = Number.isFinite(row.startedAt) ? row.startedAt : null;
    const ageMs = startedAt === null ? atMs - queuedAtMs : atMs - startedAt;
    const minAgeMs = thresholdFor(reason);
    const sessionRef = row.key || sessionKey || sessionId;
    if (ageMs < minAgeMs) {
      if (recheck) return skip("young");
      const scheduleKey = sessionRef + "|" + runKey;
      const delayMs = minAgeMs - ageMs;
      const dueAt = atMs + delayMs;
      const existing = scheduled.get(scheduleKey);
      if (existing && existing.dueAt <= dueAt) return skip("scheduled");
      if (existing) {
        try {
          clearTimer(existing.handle);
        } catch {}
      }
      const entry = { handle: null, dueAt };
      scheduled.set(scheduleKey, entry);
      entry.handle = setTimer(() => {
        if (scheduled.get(scheduleKey) !== entry) return;
        scheduled.delete(scheduleKey);
        pending = pending
          .then(() => consider({ sessionKey, sessionId, channel, reason, runId, activeRunId, queuedAtMs }, { recheck: { runKey, target } }))
          .catch(() => {});
      }, delayMs);
      return skip("scheduled");
    }
    const accountId = normalizeAccountId(target.accountId);
    const dedupeKey = target.chatId + ":" + target.threadId + ":" + accountId + "|" + (runKey || sessionRef);
    if (notified.has(dedupeKey)) return skip("already_notified");
    notified.set(dedupeKey, atMs);
    pruneNotified(atMs);
    const threadId = target.threadId && target.threadId !== kGeneralTopicId ? target.threadId : "";
    const text = kind === "topic" ? kTopicNoticeText : kNoticeText;
    const runAgeS = Math.round(ageMs / 1000);
    try {
      await sendTelegram({ accountId, chatId: target.chatId, threadId, text });
    } catch (error) {
      log("send failed chat=" + kind + ": " + String(error?.message || error).slice(0, 200));
      recordEvent("failed", { channel, chat: kind, runAgeS, reason });
      return "send_failed";
    }
    log("sent chat=" + kind + " runAgeS=" + runAgeS + (reason ? " reason=" + reason : ""));
    recordEvent("sent", { channel, chat: kind, runAgeS, reason });
    return "sent";
  };

  const observeLine = (rawLine) => {
    if (rawLine.includes(kOwnerInboundLine)) {
      const hash = kOwnerMark.exec(rawLine.replace(kAnsi, ""))?.[1];
      if (!hash) return;
      ownerMarks.push({ hash, atMs: now(), used: false });
      if (ownerMarks.length > kMaxOwnerMarks) ownerMarks.shift();
      return;
    }
    if (!rawLine.includes(kQueuedMessage)) return;
    const line = rawLine.replace(kAnsi, "");
    const fields = parseDiagnosticFields(line);
    if (!kQueuedDispositions.has(fields.disposition)) return;
    const channel = fields.channel.toLowerCase();
    if (channel !== "telegram") return;
    const reason = fields.reason.replace(/[^a-z0-9_-]/gi, "").slice(0, 80);
    const sessionKey = fields.sessionKey.trim();
    const sessionId = fields.sessionId.trim();
    if (!sessionKey && !sessionId) {
      log("skipped status=missing_session_ref" + (reason ? " reason=" + reason : ""));
      return;
    }
    const runId = fields.runId.trim();
    const activeRunId = fields.activeRunId.trim();
    const queuedAtMs = now();
    pending = pending.then(() => consider({ sessionKey, sessionId, channel, reason, runId, activeRunId, queuedAtMs })).catch((error) => {
      logger.warn?.("[alphaclaw] queued-notice: check failed: " + String(error?.message || error).slice(0, 200));
    });
  };

  const observeGatewayOutput = (text) => {
    const lines = (outputCarry + String(text ?? "")).split("\n");
    outputCarry = lines.pop().slice(-kMaxOutputCarry);
    for (const line of lines) observeLine(line);
  };

  return { observeGatewayOutput, settled: () => pending };
};

module.exports = {
  createQueuedMessageNotice,
  parseDiagnosticFields,
  parseTelegramChat,
  resolveTelegramTarget,
  kNoticeText,
  kTopicNoticeText,
  kMinRunAgeMs,
  kAuthorityMismatchMinRunAgeMs,
};
