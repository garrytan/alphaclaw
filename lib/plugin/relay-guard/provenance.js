const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

// Owner provenance, the guard's half (GST-2090 PR4). OpenClaw tells plugins
// which channel message started a turn (message_received: chat, topic,
// message id, sender, text) and, on each tool call, who asked for the turn
// (ctx.requester, with senderIsOwner). When the box agent calls the relay's
// relay_send or relay_reply in a turn the owner started on Telegram, the
// guard writes a claim for that one message into bridge.db and sets
// provenance_ref on the call; AlphaClaw signs it when the message leaves
// (lib/server/relay/outbound.js). On every other call to those tools the
// guard removes provenance_ref, so an agent cannot set one itself.
const kRelaySendTools = Object.freeze(["relay__relay_send", "relay__relay_reply"]);
const kOwnerChannels = Object.freeze(["telegram"]);
const kTurnTtlMs = 30 * 60 * 1000;
const kMaxTurns = 200;
const kMaxRuns = 1000;
// AlphaClaw masks the claim text before it cuts the 2,000-character quote,
// so a credential that crosses the cut is still masked whole.
const kMaxClaimTextChars = 16000;

const isRelaySendTool = (toolName) => kRelaySendTools.includes(String(toolName || "").toLowerCase());

const text = (value, max = 200) => (value === undefined || value === null || value === "" ? null : String(value).slice(0, max));

// The latest owner-channel message per session, kept in memory only.
const createOwnerTurns = ({ now = () => Date.now() } = {}) => {
  const turns = new Map();
  const record = (event = {}, ctx = {}) => {
    const channel = String(ctx?.channelId || "").toLowerCase();
    if (!kOwnerChannels.includes(channel)) return;
    const sessionKey = text(event?.sessionKey || ctx?.sessionKey, 300);
    const messageId = text(event?.messageId, 120);
    const senderId = text(event?.senderId, 120);
    if (!sessionKey || !messageId || !senderId) return;
    if (turns.size >= kMaxTurns && !turns.has(sessionKey)) turns.delete(turns.keys().next().value);
    const content = String(event?.content ?? "");
    turns.delete(sessionKey);
    turns.set(sessionKey, {
      channel,
      accountId: text(ctx?.accountId, 120),
      conversationId: text(ctx?.conversationId, 200),
      threadId: text(event?.threadId, 120),
      messageId,
      senderId,
      textSha256: crypto.createHash("sha256").update(content, "utf8").digest("hex"),
      quote: content.slice(0, kMaxClaimTextChars),
      receivedAt: Number.isFinite(event?.timestamp) ? event.timestamp : now(),
      at: now(),
    });
  };
  // When each run made its first tool call. OpenClaw gives message_received
  // no run id, so a message that arrived after that call is newer than the
  // run, and the run's sends never name it.
  const runs = new Map();
  const noteRun = (runId) => {
    const id = text(runId, 200);
    if (!id || runs.has(id)) return;
    if (runs.size >= kMaxRuns) runs.delete(runs.keys().next().value);
    runs.set(id, now());
  };
  // The turn behind a tool call, when the owner asked for it on the same
  // channel, from the same sender (named by OpenClaw), recently, and before
  // this run's first tool call.
  const ownerTurnFor = (ctx = {}, runId = ctx?.runId) => {
    const requester = ctx?.requester || {};
    if (requester.senderIsOwner !== true) return null;
    const turn = turns.get(String(ctx?.sessionKey || ""));
    if (!turn || now() - turn.at > kTurnTtlMs) return null;
    const started = runs.get(String(runId || ""));
    if (started === undefined || turn.at > started) return null;
    if (String(requester.channel || ctx?.channelId || "").toLowerCase() !== turn.channel) return null;
    if (requester.senderId === undefined || requester.senderId === null || String(requester.senderId) !== turn.senderId) return null;
    return turn;
  };
  return { record, noteRun, ownerTurnFor, size: () => turns.size };
};

// Writes the claim AlphaClaw signs and returns its ref, or null when the
// relay has no bridge.db or no claims table yet.
const writeClaim = ({ rootDir, sessionKey, turn, now = Date.now(), fsModule = fs }) => {
  const dbPath = path.join(rootDir, "relay", "bridge.db");
  if (!fsModule.existsSync(dbPath)) return null;
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(dbPath);
  try {
    db.exec("PRAGMA busy_timeout = 2000;");
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'relay_provenance'").get()) return null;
    const ref = "pv_" + crypto.randomBytes(12).toString("hex");
    db.prepare(
      "INSERT INTO relay_provenance (ref, session_key, channel, account_id, conversation_id, thread_id, message_id, sender_id, text_sha256, quote, received_at, created_at)" +
        " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(ref, String(sessionKey), turn.channel, turn.accountId, turn.conversationId, turn.threadId, turn.messageId, turn.senderId, turn.textSha256, turn.quote, turn.receivedAt, now);
    return ref;
  } finally {
    db.close();
  }
};

const kValidOriginSessionKeyPattern = /^agent:[A-Za-z0-9_.-]{1,64}:[^\s\x00-\x1f]{1,220}$/;
const kRelaySessionKeyPattern = /^agent:[^:]+:relay-/i;
const kDisallowedOriginSessionSegment = /:(?:hook|webhook|cron|subagent|doctor|heartbeat)(?::|$)|:dashboard:incognito-/i;
const kBobochangKidAgentId = "bobochang-kid";

const normalizeOriginAgentId = (raw) => {
  const value = String(raw || "").trim();
  const lower = value.toLowerCase();
  if (/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(value)) return lower;
  return lower.replace(/[^a-z0-9_-]+/g, "-").replace(/^-+/, "").replace(/-+$/, "").slice(0, 64) || "main";
};

const isEligibleOriginSessionKey = (sessionKey) => {
  const key = text(sessionKey, 300);
  if (!key || !kValidOriginSessionKeyPattern.test(key) || kRelaySessionKeyPattern.test(key) || kDisallowedOriginSessionSegment.test(key)) {
    return false;
  }
  const agentSegment = key.split(":")[1] || "";
  return normalizeOriginAgentId(agentSegment) !== kBobochangKidAgentId;
};

const writeOriginClaim = ({ rootDir, sessionKey, now = Date.now(), fsModule = fs }) => {
  const key = text(sessionKey, 300);
  if (!isEligibleOriginSessionKey(key)) return null;
  const dbPath = path.join(rootDir, "relay", "bridge.db");
  if (!fsModule.existsSync(dbPath)) return null;
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(dbPath);
  try {
    db.exec("PRAGMA busy_timeout = 2000;");
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'relay_origin_claims'").get()) return null;
    const ref = "or_" + crypto.randomBytes(12).toString("hex");
    db.prepare("INSERT INTO relay_origin_claims (ref, session_key, created_at) VALUES (?, ?, ?)").run(ref, key, now);
    return ref;
  } finally {
    db.close();
  }
};

// The params a relay send goes out with, or null to leave the call as it is:
// the guard's own provenance_ref on an owner turn and origin_ref for the
// calling session, never caller-supplied values. OpenClaw merges a hook's
// params over the call's (2026.11.2, mergeParamsWithApprovalOverrides), so
// caller-supplied values are blanked, not left out.
const withProvenance = ({ params, ref = null, originRef = null }) => {
  const base = params && typeof params === "object" ? params : {};
  const patch = {};
  if (ref) patch.provenance_ref = ref;
  else if (Object.hasOwn(base, "provenance_ref")) patch.provenance_ref = "";
  if (originRef) patch.origin_ref = originRef;
  else if (Object.hasOwn(base, "origin_ref")) patch.origin_ref = "";
  return Object.keys(patch).length ? { ...base, ...patch } : null;
};

module.exports = { kRelaySendTools, kOwnerChannels, kTurnTtlMs, isRelaySendTool, isEligibleOriginSessionKey, createOwnerTurns, writeClaim, writeOriginClaim, withProvenance };
