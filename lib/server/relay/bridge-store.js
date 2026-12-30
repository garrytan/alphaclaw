const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { DatabaseSync } = require("node:sqlite");
const { applyOperationalPragmas } = require("../db/pragmas");

// The bridge's durable state (relay/bridge.db): the engine event cursor and
// one row per relay message addressed to the box agent, with its state:
//   queued -> dispatched -> completing -> answered | failed | interrupted | unknown
//   queued -> rate_limited | hop_limit   (refused before any run)
//   dispatched -> reconciling -> answered | interrupted   (gateway restart)
//   any run end -> replying -> its final state   (the engine did not take
//                  the reply; pending_reply holds it until it is posted)
// Bodies are not stored here: they live in the engine and are read back when
// a message is dispatched, so retention has one place to act.
// trust is the tier the bridge decided right before chat.send ("delegate" or
// "peer", GST-1982) and approval the owner's approval a delegate's message
// carried (JSON); the relay guard reads both through
// lib/plugin/relay-guard/trust.js.
//
// Relay trust v2 (GST-2090) adds per-message provenance: the lane (its own
// queue and box session), the route the remote call came in on, the grant
// and binding generation the tier was decided under, and the approval's
// state. relay_results keeps a long answer's parts (masked, as the reply)
// for relay_result, pruned with its message.
//
// relay_confirmations (PR2) holds the owner's confirmations for a delegate's
// high-risk calls. The guards write "requested" rows and spend "confirmed"
// ones through lib/plugin/relay-guard/confirm.js; the bridge sends the link
// and records the owner's answer (confirmations.js):
//   requested -> pending (link sent) -> confirmed -> spent
//                                    -> denied | expired
//   any open state -> cancelled (the sender was revoked or removed)
// confirmation_ref on a message is the ref its sender passed to retry a call
// the owner approved.
//
// Narration (GST-2304, narration.js): at intake the bridge stores the
// sender's cleaned one-line summary, is_ack (the body alone is a short
// acknowledgment), body_chars (the whole body's length) and intake_trust (the
// tier at intake, for the label). A narration pass stamps narrated_at and
// narration (sent | capped | off | ack | not_remote) on every row it
// covers in the same transaction that picks it, so a row is narrated at most
// once; rows from before narration existed are stamped before_narration by
// the migration that adds the column.
//
// attested_org and attested_owner (GST-2323) are the
// Capy org and thread owner the bridge verified the sender's binding
// attestation against at dispatch (ALPHACLAW_RELAY_CAPY_ORG and
// ALPHACLAW_RELAY_CAPY_OWNERS), from remote.db and the deployment env only;
// set, the guards admit the run's high-risk calls without a confirmation
// (lib/plugin/relay-guard/trust.js). pinned_binding (GST-2323 PR3) is the
// sender's agent name when the bridge found it on
// ALPHACLAW_RELAY_TRUSTED_BINDINGS as a live delegate at dispatch; the
// guards treat it the same way, with no attestation. key_auth (GST-2323
// PR4) is the fingerprint of the liaison key a message was signed with
// (remote-tools writes relay_key only on the signed key path): a binding
// pinned with a key is pinned only for messages carrying that fingerprint.
// media_wait_until and media_answer_key (GST-3677): an owner thread's turn
// that started a background image, video or music task stays reconciling
// until media_wait_until, and the reply waits for an answer newer than the
// one keyed by media_answer_key (the task's own completion turn).
const kTerminalStates = Object.freeze(["answered", "failed", "interrupted", "unknown", "rate_limited", "hop_limit", "lane_limit"]);
const kRefusedStates = Object.freeze(["rate_limited", "hop_limit", "lane_limit"]);
const kOpenStates = Object.freeze(["queued", "dispatched", "completing", "reconciling", "replying"]);

const kNarrationMetaKeys = Object.freeze(["narration_last_sent_at", "narration_hour_start", "narration_hour_sent", "narration_overflow"]);

const createSchema = (db, now) => {
  db.exec(
    "CREATE TABLE IF NOT EXISTS relay_cursor (id INTEGER PRIMARY KEY CHECK (id = 1), since INTEGER NOT NULL);" +
      "CREATE TABLE IF NOT EXISTS relay_messages (" +
      " message_id TEXT PRIMARY KEY," +
      " sender TEXT NOT NULL," +
      " conversation_id TEXT NOT NULL," +
      " thread_root TEXT NOT NULL," +
      " session_key TEXT NOT NULL," +
      " hop INTEGER NOT NULL DEFAULT 0," +
      " state TEXT NOT NULL," +
      " code TEXT," +
      " run_id TEXT," +
      " attempts INTEGER NOT NULL DEFAULT 0," +
      " next_attempt_at INTEGER NOT NULL DEFAULT 0," +
      " reply_message_id TEXT," +
      " pending_reply TEXT," +
      " received_at INTEGER NOT NULL," +
      " dispatched_at INTEGER," +
      " ended_at INTEGER," +
      " updated_at INTEGER NOT NULL);" +
      "CREATE INDEX IF NOT EXISTS relay_messages_state ON relay_messages (state, received_at);" +
      "CREATE INDEX IF NOT EXISTS relay_messages_sender ON relay_messages (sender, received_at);" +
      "CREATE INDEX IF NOT EXISTS relay_messages_run ON relay_messages (run_id);",
  );
  const columns = db.prepare("PRAGMA table_info(relay_messages)").all().map((column) => column.name);
  if (!columns.includes("pending_reply")) db.exec("ALTER TABLE relay_messages ADD COLUMN pending_reply TEXT");
  if (!columns.includes("trust")) db.exec("ALTER TABLE relay_messages ADD COLUMN trust TEXT");
  if (!columns.includes("approval")) db.exec("ALTER TABLE relay_messages ADD COLUMN approval TEXT");
  for (const [name, type] of [
    ["lane", "TEXT"],
    ["route", "TEXT"],
    ["grant_id", "TEXT"],
    ["binding_generation", "INTEGER"],
    ["attested_until", "INTEGER"],
    ["approval_ref", "TEXT"],
    ["approval_state", "TEXT"],
    ["confirmation_ref", "TEXT"],
    ["summary", "TEXT"],
    ["is_ack", "INTEGER"],
    ["body_chars", "INTEGER"],
    ["intake_trust", "TEXT"],
    ["narration", "TEXT"],
    ["attested_org", "TEXT"],
    ["attested_owner", "TEXT"],
    ["pinned_binding", "TEXT"],
    ["key_auth", "TEXT"],
    ["media_wait_until", "INTEGER"],
    ["media_answer_key", "TEXT"],
    ["in_reply_to", "TEXT"],
    ["origin_session_key", "TEXT"],
    ["resumed_run_id", "TEXT"],
    ["prompt_tier", "TEXT"],
  ]) {
    if (!columns.includes(name)) db.exec("ALTER TABLE relay_messages ADD COLUMN " + name + " " + type);
  }
  // The column and the stamp on every older row land together, so the first
  // narration pass after an upgrade sends no backlog.
  if (!columns.includes("narrated_at")) {
    db.exec("BEGIN IMMEDIATE");
    try {
      db.exec("ALTER TABLE relay_messages ADD COLUMN narrated_at INTEGER");
      db.prepare("UPDATE relay_messages SET narrated_at = ?, narration = 'before_narration' WHERE narrated_at IS NULL").run(now());
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
  db.exec("CREATE INDEX IF NOT EXISTS relay_messages_unnarrated ON relay_messages (received_at) WHERE narrated_at IS NULL");
  db.exec(
    "CREATE TABLE IF NOT EXISTS relay_results (ref TEXT PRIMARY KEY, message_id TEXT NOT NULL, sender TEXT NOT NULL, lane TEXT," +
      " parts TEXT NOT NULL, created_at INTEGER NOT NULL);" +
      "CREATE INDEX IF NOT EXISTS relay_results_message ON relay_results (message_id);" +
      "CREATE TABLE IF NOT EXISTS relay_confirmations (id TEXT PRIMARY KEY, message_id TEXT NOT NULL, sender TEXT NOT NULL, lane TEXT," +
      " generation INTEGER, kind TEXT NOT NULL, action TEXT NOT NULL, target TEXT NOT NULL, state TEXT NOT NULL, token_hash TEXT UNIQUE, csrf TEXT," +
      " created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, notified_at INTEGER, decided_at INTEGER, decided_by TEXT, spent_at INTEGER, spent_message_id TEXT);" +
      "CREATE INDEX IF NOT EXISTS relay_confirmations_match ON relay_confirmations (sender, action, target, state);" +
      "CREATE TABLE IF NOT EXISTS relay_long_messages (ref TEXT PRIMARY KEY, sender TEXT NOT NULL, text TEXT NOT NULL, created_at INTEGER NOT NULL);" +
      "CREATE TABLE IF NOT EXISTS relay_provenance (ref TEXT PRIMARY KEY, session_key TEXT NOT NULL, channel TEXT NOT NULL, account_id TEXT," +
      " conversation_id TEXT, thread_id TEXT, message_id TEXT NOT NULL, sender_id TEXT NOT NULL, text_sha256 TEXT NOT NULL, quote TEXT," +
      " received_at INTEGER, created_at INTEGER NOT NULL, used_at INTEGER);" +
      "CREATE TABLE IF NOT EXISTS relay_origin_claims (ref TEXT PRIMARY KEY, session_key TEXT NOT NULL, created_at INTEGER NOT NULL, used_at INTEGER);" +
      "CREATE TABLE IF NOT EXISTS relay_outbound_origins (origin_id TEXT PRIMARY KEY, peer TEXT NOT NULL, session_key TEXT NOT NULL, origin_kind TEXT NOT NULL," +
      " message_id TEXT, thread_root TEXT, conversation_id TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);" +
      "CREATE INDEX IF NOT EXISTS relay_messages_session_state ON relay_messages (session_key COLLATE NOCASE, state);" +
      "CREATE INDEX IF NOT EXISTS relay_messages_resumed_run ON relay_messages (resumed_run_id);" +
      "CREATE INDEX IF NOT EXISTS relay_outbound_origins_msg ON relay_outbound_origins (peer COLLATE NOCASE, message_id);" +
      "CREATE INDEX IF NOT EXISTS relay_outbound_origins_thread ON relay_outbound_origins (peer COLLATE NOCASE, thread_root);" +
      "CREATE TABLE IF NOT EXISTS relay_meta (key TEXT PRIMARY KEY, value TEXT);" +
      "CREATE TABLE IF NOT EXISTS relay_display_names (agent TEXT PRIMARY KEY, name TEXT NOT NULL, set_at INTEGER NOT NULL, set_by TEXT);",
  );
};

const toConfirmation = (row) =>
  row
    ? {
        id: row.id,
        messageId: row.message_id,
        sender: row.sender,
        lane: row.lane || null,
        generation: Number.isInteger(row.generation) ? row.generation : null,
        kind: row.kind,
        action: row.action,
        target: row.target,
        state: row.state,
        csrf: row.csrf || null,
        createdAt: row.created_at,
        expiresAt: row.expires_at,
        notifiedAt: row.notified_at || null,
        decidedAt: row.decided_at || null,
        decidedBy: row.decided_by || null,
        spentAt: row.spent_at || null,
        spentMessageId: row.spent_message_id || null,
      }
    : null;
const kInFlightStates = Object.freeze(["dispatched", "completing", "reconciling"]);

const kColumns = Object.freeze({
  sessionKey: "session_key",
  state: "state",
  code: "code",
  runId: "run_id",
  attempts: "attempts",
  nextAttemptAt: "next_attempt_at",
  replyMessageId: "reply_message_id",
  pendingReply: "pending_reply",
  dispatchedAt: "dispatched_at",
  endedAt: "ended_at",
  trust: "trust",
  approval: "approval",
  grantId: "grant_id",
  approvalRef: "approval_ref",
  approvalState: "approval_state",
  attestedUntil: "attested_until",
  confirmationRef: "confirmation_ref",
  attestedOrg: "attested_org",
  attestedOwner: "attested_owner",
  pinnedBinding: "pinned_binding",
  promptTier: "prompt_tier",
  keyAuth: "key_auth",
  mediaWaitUntil: "media_wait_until",
  mediaAnswerKey: "media_answer_key",
  inReplyTo: "in_reply_to",
  originSessionKey: "origin_session_key",
  resumedRunId: "resumed_run_id",
});

const toRow = (row) =>
  row
    ? {
        messageId: row.message_id,
        sender: row.sender,
        conversationId: row.conversation_id,
        threadRoot: row.thread_root,
        sessionKey: row.session_key,
        hop: row.hop,
        state: row.state,
        code: row.code || null,
        runId: row.run_id || null,
        attempts: row.attempts,
        nextAttemptAt: row.next_attempt_at,
        replyMessageId: row.reply_message_id || null,
        pendingReply: row.pending_reply || null,
        receivedAt: row.received_at,
        dispatchedAt: row.dispatched_at || null,
        endedAt: row.ended_at || null,
        trust: row.trust === "delegate" ? "delegate" : "peer",
        approval: row.approval || null,
        lane: row.lane || null,
        route: row.route || null,
        grantId: row.grant_id || null,
        bindingGeneration: Number.isInteger(row.binding_generation) ? row.binding_generation : null,
        attestedUntil: row.attested_until || null,
        approvalRef: row.approval_ref || null,
        approvalState: row.approval_state || null,
        confirmationRef: row.confirmation_ref || null,
        summary: row.summary || null,
        isAck: row.is_ack === 1,
        bodyChars: Number.isInteger(row.body_chars) ? row.body_chars : null,
        intakeTrust: row.intake_trust === "delegate" || row.intake_trust === "peer" ? row.intake_trust : null,
        narratedAt: row.narrated_at || null,
        narration: row.narration || null,
        attestedOrg: row.attested_org || null,
        attestedOwner: row.attested_owner || null,
        pinnedBinding: row.pinned_binding || null,
        promptTier: row.prompt_tier || null,
        keyAuth: row.key_auth || null,
        mediaWaitUntil: row.media_wait_until || null,
        mediaAnswerKey: row.media_answer_key || null,
        inReplyTo: row.in_reply_to || null,
        originSessionKey: row.origin_session_key || null,
        resumedRunId: row.resumed_run_id || null,
        updatedAt: row.updated_at,
      }
    : null;

const openBridgeStore = ({ dbPath, now = Date.now, fsModule = fs }) => {
  fsModule.mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(dbPath);
  applyOperationalPragmas(db);
  createSchema(db, now);
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      if (fsModule.existsSync(dbPath + suffix)) fsModule.chmodSync(dbPath + suffix, 0o600);
    } catch {}
  }

  const getCursor = () => db.prepare("SELECT since FROM relay_cursor WHERE id = 1").get()?.since ?? null;
  const setCursor = (since) =>
    db.prepare("INSERT INTO relay_cursor (id, since) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET since = excluded.since").run(since);
  const get = (messageId) => toRow(db.prepare("SELECT * FROM relay_messages WHERE message_id = ?").get(String(messageId)));
  const getByRunId = (runId) => toRow(db.prepare("SELECT * FROM relay_messages WHERE run_id = ?").get(String(runId)));

  const insert = ({
    messageId,
    sender,
    conversationId,
    threadRoot,
    sessionKey,
    hop = 0,
    state = "queued",
    code = null,
    lane = null,
    route = null,
    bindingGeneration = null,
    confirmationRef = null,
    attestedUntil = null,
    summary = null,
    isAck = false,
    bodyChars = null,
    intakeTrust = null,
    keyAuth = null,
    inReplyTo = null,
    originSessionKey = null,
  }) => {
    const at = now();
    const result = db
      .prepare(
        "INSERT OR IGNORE INTO relay_messages (message_id, sender, conversation_id, thread_root, session_key, hop, state, code, received_at, updated_at, ended_at, lane, route, binding_generation, confirmation_ref, attested_until," +
          " summary, is_ack, body_chars, intake_trust, key_auth, in_reply_to, origin_session_key)" +
          " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        String(messageId),
        sender,
        conversationId,
        String(threadRoot),
        sessionKey,
        hop,
        state,
        code,
        at,
        at,
        kTerminalStates.includes(state) ? at : null,
        lane,
        route,
        Number.isInteger(bindingGeneration) ? bindingGeneration : null,
        confirmationRef || null,
        Number.isInteger(attestedUntil) && attestedUntil > 0 ? attestedUntil : null,
        summary || null,
        isAck ? 1 : 0,
        Number.isInteger(bodyChars) && bodyChars >= 0 ? bodyChars : null,
        intakeTrust === "delegate" || intakeTrust === "peer" ? intakeTrust : null,
        typeof keyAuth === "string" && /^[a-f0-9]{16}$/.test(keyAuth) ? keyAuth : null,
        inReplyTo ? String(inReplyTo) : null,
        originSessionKey ? String(originSessionKey) : null,
      );
    return result.changes === 1;
  };

  const update = (messageId, fields) => {
    const sets = [];
    const values = [];
    for (const [key, column] of Object.entries(kColumns)) {
      if (!Object.prototype.hasOwnProperty.call(fields, key)) continue;
      sets.push(column + " = ?");
      values.push(fields[key] ?? null);
    }
    if (fields.state && kTerminalStates.includes(fields.state) && !Object.prototype.hasOwnProperty.call(fields, "endedAt")) {
      sets.push("ended_at = ?");
      values.push(now());
    }
    sets.push("updated_at = ?");
    values.push(now());
    values.push(String(messageId));
    db.prepare("UPDATE relay_messages SET " + sets.join(", ") + " WHERE message_id = ?").run(...values);
  };

  // The tier the session's prompt was built for at its latest dispatch before
  // this message, or null when an older AlphaClaw dispatched it (GST-7293).
  // Rows of one session are dispatched in the order they were stored, so rowid
  // gives the latest even when the clock was set back.
  const lastPromptTier = (sessionKey, messageId) =>
    db
      .prepare("SELECT prompt_tier FROM relay_messages WHERE session_key = ? COLLATE NOCASE AND message_id != ? AND dispatched_at IS NOT NULL ORDER BY rowid DESC LIMIT 1")
      .get(String(sessionKey), String(messageId))?.prompt_tier || null;

  const listByState = (states) => {
    const list = [].concat(states);
    return db
      .prepare("SELECT * FROM relay_messages WHERE state IN (" + list.map(() => "?").join(", ") + ") ORDER BY rowid")
      .all(...list)
      .map(toRow);
  };

  const countRecentFromSender = (sender, sinceMs) =>
    db
      .prepare(
        "SELECT COUNT(*) AS n FROM relay_messages WHERE sender = ? AND received_at >= ? AND state NOT IN (" +
          kRefusedStates.map(() => "?").join(", ") +
          ")",
      )
      .get(sender, sinceMs, ...kRefusedStates).n;

  // The lanes a sender has open (a message queued, running or replying),
  // the default lane as "".
  const openLanes = (sender) =>
    new Set(
      db
        .prepare("SELECT DISTINCT COALESCE(lane, '') AS lane FROM relay_messages WHERE sender = ? AND state IN (" + kOpenStates.map(() => "?").join(", ") + ")")
        .all(String(sender), ...kOpenStates)
        .map((row) => row.lane),
    );

  // Every lane a sender ever used (rows still kept), for the brain archive.
  const lanesForSender = (sender) =>
    db
      .prepare("SELECT DISTINCT lane FROM relay_messages WHERE sender = ? COLLATE NOCASE AND lane IS NOT NULL ORDER BY lane")
      .all(String(sender))
      .map((row) => row.lane);

  const saveResult = ({ ref, messageId, sender, lane = null, parts }) =>
    db
      .prepare("INSERT OR REPLACE INTO relay_results (ref, message_id, sender, lane, parts, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(ref, String(messageId), sender, lane, JSON.stringify(parts), now());
  const getResult = (ref) => {
    const row = db.prepare("SELECT * FROM relay_results WHERE ref = ?").get(String(ref));
    return row ? { ref: row.ref, messageId: row.message_id, sender: row.sender, lane: row.lane || null, parts: JSON.parse(row.parts) } : null;
  };

  // A remote agent's message longer than one engine message: the engine
  // carries its first part and relay_long_ref, the bridge reads it whole here.
  const saveLongMessage = ({ ref, sender, text }) =>
    db.prepare("INSERT OR REPLACE INTO relay_long_messages (ref, sender, text, created_at) VALUES (?, ?, ?, ?)").run(ref, String(sender), String(text), now());
  const getLongMessage = (ref) => {
    const row = db.prepare("SELECT * FROM relay_long_messages WHERE ref = ?").get(String(ref));
    return row ? { ref: row.ref, sender: row.sender, text: row.text } : null;
  };

  // An owner-provenance claim the relay guard wrote for one relay send from
  // a turn the owner started (lib/plugin/relay-guard/provenance.js): spent
  // once, within kProvenanceClaimMs of being written.
  const claimProvenance = (ref, maxAgeMs) => {
    const at = now();
    const row = db.prepare("SELECT * FROM relay_provenance WHERE ref = ?").get(String(ref));
    if (!row || row.used_at || row.created_at < at - maxAgeMs) return null;
    if (db.prepare("UPDATE relay_provenance SET used_at = ? WHERE ref = ? AND used_at IS NULL").run(at, row.ref).changes !== 1) return null;
    return {
      sessionKey: row.session_key,
      channel: row.channel,
      accountId: row.account_id || null,
      conversationId: row.conversation_id || null,
      threadId: row.thread_id || null,
      messageId: row.message_id,
      senderId: row.sender_id,
      textSha256: row.text_sha256,
      quote: row.quote || "",
      receivedAt: row.received_at || null,
    };
  };

  const claimOrigin = (ref, maxAgeMs) => {
    const at = now();
    const row = db.prepare("SELECT * FROM relay_origin_claims WHERE ref = ?").get(String(ref));
    if (!row || row.used_at || row.created_at < at - maxAgeMs) return null;
    if (db.prepare("UPDATE relay_origin_claims SET used_at = ? WHERE ref = ? AND used_at IS NULL").run(at, row.ref).changes !== 1) return null;
    return { sessionKey: row.session_key, createdAt: row.created_at };
  };

  const toOutboundOrigin = (row) =>
    row
      ? {
          originId: row.origin_id,
          peer: row.peer,
          sessionKey: row.session_key,
          originKind: row.origin_kind,
          messageId: row.message_id || null,
          threadRoot: row.thread_root || null,
          conversationId: row.conversation_id || null,
          createdAt: row.created_at,
          updatedAt: row.updated_at,
        }
      : null;

  const saveOutboundOrigin = ({ originId, peer, sessionKey, originKind = "session", messageId = null, threadRoot = null, conversationId = null }) => {
    const at = now();
    const normalizedPeer = String(peer || "").trim().toLowerCase();
    const msg = messageId ? String(messageId) : null;
    const root = threadRoot ? String(threadRoot) : msg;
    db.prepare(
      "INSERT OR REPLACE INTO relay_outbound_origins (origin_id, peer, session_key, origin_kind, message_id, thread_root, conversation_id, created_at, updated_at)" +
        " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(String(originId), normalizedPeer, String(sessionKey), String(originKind), msg, root, conversationId ? String(conversationId) : null, at, at);
  };

  const bindOutboundOrigin = ({ originId, peer, messageId, threadRoot = null, conversationId = null }) => {
    const normalizedPeer = String(peer || "").trim().toLowerCase();
    const msg = String(messageId || "").trim();
    if (!originId || !normalizedPeer || !msg) return false;
    const root = String(threadRoot || msg).trim() || msg;
    const existing = db.prepare("SELECT * FROM relay_outbound_origins WHERE origin_id = ?").get(String(originId));
    if (!existing || String(existing.peer || "").toLowerCase() !== normalizedPeer) return false;
    if (existing.message_id && existing.message_id !== msg) return false;
    db.prepare("UPDATE relay_outbound_origins SET message_id = ?, thread_root = ?, conversation_id = COALESCE(?, conversation_id), updated_at = ? WHERE origin_id = ?").run(
      msg,
      root,
      conversationId ? String(conversationId) : null,
      now(),
      String(originId),
    );
    return true;
  };

  const recordOutboundOrigin = ({ peer, sessionKey, originKind = "session", messageId, threadRoot = null, conversationId = null }) => {
    const msg = String(messageId || "").trim();
    const normalizedPeer = String(peer || "").trim().toLowerCase();
    if (!msg || !normalizedPeer || !sessionKey) return null;
    const originId = "ro_" + crypto.randomBytes(12).toString("hex");
    saveOutboundOrigin({ originId, peer: normalizedPeer, sessionKey, originKind, messageId: msg, threadRoot: threadRoot ? String(threadRoot) : msg, conversationId });
    return originId;
  };

  const getOutboundOriginByMessageId = (messageId) =>
    toOutboundOrigin(db.prepare("SELECT * FROM relay_outbound_origins WHERE message_id = ? LIMIT 1").get(String(messageId)));

  const resolveOutboundOrigin = ({ peer, refs = [] }) => {
    const normalizedPeer = String(peer || "").trim().toLowerCase();
    const ids = [...new Set((Array.isArray(refs) ? refs : []).map((id) => String(id || "").trim()).filter(Boolean))];
    if (!normalizedPeer || !ids.length) return null;
    const placeholders = ids.map(() => "?").join(", ");
    const byMsg = db
      .prepare(
        "SELECT * FROM relay_outbound_origins WHERE peer = ? COLLATE NOCASE AND message_id IN (" +
          placeholders +
          ") ORDER BY updated_at DESC, created_at DESC LIMIT 1",
      )
      .get(normalizedPeer, ...ids);
    if (byMsg) return toOutboundOrigin(byMsg);
    const byThread = db
      .prepare(
        "SELECT * FROM relay_outbound_origins WHERE peer = ? COLLATE NOCASE AND thread_root IN (" +
          placeholders +
          ") ORDER BY updated_at DESC, created_at DESC LIMIT 1",
      )
      .get(normalizedPeer, ...ids);
    return toOutboundOrigin(byThread);
  };

  const recent = ({ limit = 50, before = null } = {}) =>
    db
      .prepare(
        "SELECT * FROM relay_messages" + (before ? " WHERE received_at < ?" : "") + " ORDER BY received_at DESC, message_id DESC LIMIT ?",
      )
      .all(...(before ? [before, limit] : [limit]))
      .map(toRow);

  const listByConversation = (conversationId) =>
    db
      .prepare("SELECT * FROM relay_messages WHERE conversation_id = ? ORDER BY received_at, message_id")
      .all(String(conversationId))
      .map(toRow);

  const latestPerConversation = () =>
    db
      .prepare(
        "SELECT m.* FROM relay_messages m JOIN (SELECT conversation_id, MAX(received_at) AS at FROM relay_messages GROUP BY conversation_id) l" +
          " ON m.conversation_id = l.conversation_id AND m.received_at = l.at",
      )
      .all()
      .map(toRow);

  // Moves a row to toState only while it is still in one of fromStates, so
  // two finishers racing for one message cannot both post its reply.
  const claim = (messageId, fromStates, toState) => {
    const list = [].concat(fromStates);
    const at = now();
    return (
      db
        .prepare(
          "UPDATE relay_messages SET state = ?, updated_at = ? WHERE message_id = ? AND state IN (" + list.map(() => "?").join(", ") + ")",
        )
        .run(toState, at, String(messageId), ...list).changes === 1
    );
  };

  // A revoke, Remove, unbind or expiry: the sender's queued and in-flight
  // rows drop to the peer tier at once (the guard reads it on the next tool
  // call). Returns the in-flight rows so the caller can abort their runs.
  const demoteSender = (sender) => {
    const states = ["queued", ...kInFlightStates, "replying"];
    const placeholders = states.map(() => "?").join(", ");
    const rows = db
      .prepare("SELECT * FROM relay_messages WHERE sender = ? AND state IN (" + placeholders + ")")
      .all(String(sender), ...states)
      .map(toRow);
    db.prepare("UPDATE relay_messages SET trust = 'peer', approval = NULL, attested_org = NULL, attested_owner = NULL, pinned_binding = NULL, updated_at = ? WHERE sender = ? AND state IN (" + placeholders + ")").run(
      now(),
      String(sender),
      ...states,
    );
    db.prepare("UPDATE relay_confirmations SET state = 'cancelled', decided_at = ? WHERE sender = ? AND state IN ('requested', 'pending', 'confirmed')").run(now(), String(sender));
    return rows.filter((row) => kInFlightStates.includes(row.state));
  };

  const counts = () => {
    const out = {};
    for (const row of db.prepare("SELECT state, COUNT(*) AS n FROM relay_messages GROUP BY state").all()) out[row.state] = row.n;
    return out;
  };

  const prune = (retentionDays) => {
    if (!retentionDays) return 0;
    const cutoff = now() - retentionDays * 24 * 60 * 60 * 1000;
    const placeholders = kTerminalStates.map(() => "?").join(", ");
    db.prepare("DELETE FROM relay_results WHERE created_at < ?").run(cutoff);
    db.prepare("DELETE FROM relay_confirmations WHERE created_at < ?").run(cutoff);
    db.prepare("DELETE FROM relay_long_messages WHERE created_at < ?").run(cutoff);
    db.prepare("DELETE FROM relay_provenance WHERE created_at < ?").run(cutoff);
    db.prepare("DELETE FROM relay_origin_claims WHERE created_at < ?").run(cutoff);
    db.prepare("DELETE FROM relay_outbound_origins WHERE created_at < ?").run(cutoff);
    return db
      .prepare("DELETE FROM relay_messages WHERE received_at < ? AND state IN (" + placeholders + ")")
      .run(cutoff, ...kTerminalStates).changes;
  };

  const confirmations = {
    get: (id) => toConfirmation(db.prepare("SELECT * FROM relay_confirmations WHERE id = ?").get(String(id))),
    byTokenHash: (hash) => toConfirmation(db.prepare("SELECT * FROM relay_confirmations WHERE token_hash = ?").get(String(hash))),
    listRequested: () => db.prepare("SELECT * FROM relay_confirmations WHERE state = 'requested' ORDER BY created_at LIMIT 50").all().map(toConfirmation),
    // The link went out: the row waits for the owner until expiresAt.
    markPending: (id, { tokenHash, csrf, expiresAt }) =>
      db
        .prepare("UPDATE relay_confirmations SET state = 'pending', token_hash = ?, csrf = ?, expires_at = ?, notified_at = ? WHERE id = ? AND state = 'requested'")
        .run(tokenHash, csrf, expiresAt, now(), String(id)).changes === 1,
    // The owner's answer, taken once and only while the link is live.
    decide: (id, { state, by, expiresAt }) =>
      db
        .prepare(
          "UPDATE relay_confirmations SET state = ?, decided_at = ?, decided_by = ?, expires_at = ?, token_hash = NULL WHERE id = ? AND state = 'pending' AND expires_at > ?",
        )
        .run(state, now(), by, expiresAt, String(id), now()).changes === 1,
    expire: () =>
      db
        .prepare("UPDATE relay_confirmations SET state = 'expired', token_hash = NULL WHERE state IN ('requested', 'pending', 'confirmed') AND expires_at <= ?")
        .run(now()).changes,
    countsSince: (since) => {
      const out = {};
      for (const row of db.prepare("SELECT state, COUNT(*) AS n FROM relay_confirmations WHERE created_at >= ? GROUP BY state").all(since)) out[row.state] = row.n;
      return out;
    },
    listOpen: () =>
      db
        .prepare("SELECT * FROM relay_confirmations WHERE state IN ('requested', 'pending', 'confirmed') ORDER BY created_at DESC LIMIT 50")
        .all()
        .map(toConfirmation),
  };

  // Delegate activity since a time, for the owner's daily digest: messages
  // per grant and the lanes they used. Counts and ids only, never text.
  const delegateActivitySince = (since) => {
    const rows = db
      .prepare("SELECT sender, grant_id, COALESCE(lane, '') AS lane, COUNT(*) AS n FROM relay_messages WHERE trust = 'delegate' AND received_at >= ? GROUP BY sender, grant_id, lane")
      .all(since);
    return rows.map((row) => ({ sender: row.sender, grantId: row.grant_id || null, lane: row.lane || null, messages: row.n }));
  };

  // The owner's display names for connections (display-names.js), by agent id
  // in lower case. The owner's own words, so prune leaves them.
  const nameKey = (agent) => String(agent || "").toLowerCase();
  const names = {
    get: (agent) => db.prepare("SELECT name FROM relay_display_names WHERE agent = ?").get(nameKey(agent))?.name ?? null,
    list: () => db.prepare("SELECT agent, name FROM relay_display_names ORDER BY agent").all().map((row) => ({ agent: row.agent, name: row.name })),
    set: (agent, name, by = null) =>
      db
        .prepare(
          "INSERT INTO relay_display_names (agent, name, set_at, set_by) VALUES (?, ?, ?, ?)" +
            " ON CONFLICT(agent) DO UPDATE SET name = excluded.name, set_at = excluded.set_at, set_by = excluded.set_by",
        )
        .run(nameKey(agent), String(name), now(), by),
    clear: (agent) => db.prepare("DELETE FROM relay_display_names WHERE agent = ?").run(nameKey(agent)).changes === 1,
  };

  const getMeta = (key) => db.prepare("SELECT value FROM relay_meta WHERE key = ?").get(String(key))?.value ?? null;
  const setMeta = (key, value) =>
    db.prepare("INSERT INTO relay_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(String(key), String(value));

  // One narration pass (narration.js) in one transaction: the unnarrated rows
  // received at or before receivedBefore, oldest first, at most limit, go to
  // decide(rows, meta) with the narration_* meta values. It returns the
  // outcome to stamp on each row it covers ({ messageId, outcome }), the meta
  // values to keep, and a result handed back to the caller. Rows it leaves
  // out stay unnarrated for a later pass.
  const takeNarrationBatch = ({ at, receivedBefore, limit, decide }) => {
    db.exec("BEGIN IMMEDIATE");
    try {
      const rows = db
        .prepare("SELECT * FROM relay_messages WHERE narrated_at IS NULL AND received_at <= ? ORDER BY received_at, message_id LIMIT ?")
        .all(receivedBefore, limit)
        .map(toRow);
      const meta = Object.fromEntries(kNarrationMetaKeys.map((key) => [key, getMeta(key)]));
      const { stamps = [], meta: nextMeta = {}, result = null } = decide(rows, meta) || {};
      const stamp = db.prepare("UPDATE relay_messages SET narrated_at = ?, narration = ? WHERE message_id = ? AND narrated_at IS NULL");
      for (const { messageId, outcome } of stamps) stamp.run(at, outcome, String(messageId));
      for (const [key, value] of Object.entries(nextMeta)) {
        if (kNarrationMetaKeys.includes(key)) setMeta(key, value);
      }
      db.exec("COMMIT");
      return result;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  };

  // Fix probes (GST-3436): per UTC day, how many answers to Capy threads were
  // longer than chat.history's display cap and whether each went out whole
  // or cut. Counts only, in relay_meta, kept 8 days.
  const kLongReplyPrefix = "long_replies:";
  const bumpLongReply = (outcome, atMs = now()) => {
    if (outcome !== "whole" && outcome !== "cut") return;
    const day = new Date(atMs).toISOString().slice(0, 10);
    const key = kLongReplyPrefix + day;
    let counts = { seen: 0, whole: 0, cut: 0 };
    try {
      counts = { ...counts, ...JSON.parse(getMeta(key) || "{}") };
    } catch {}
    counts.seen += 1;
    counts[outcome] += 1;
    setMeta(key, JSON.stringify(counts));
    const oldest = kLongReplyPrefix + new Date(atMs - 8 * 86_400_000).toISOString().slice(0, 10);
    db.prepare("DELETE FROM relay_meta WHERE key LIKE ? AND key < ?").run(kLongReplyPrefix + "%", oldest);
  };
  const readLongReplies = ({ days, nowMs = now() }) => {
    const from = kLongReplyPrefix + new Date(nowMs - (days - 1) * 86_400_000).toISOString().slice(0, 10);
    const total = { seen: 0, whole: 0, cut: 0 };
    for (const row of db.prepare("SELECT value FROM relay_meta WHERE key LIKE ? AND key >= ?").all(kLongReplyPrefix + "%", from)) {
      try {
        const counts = JSON.parse(row.value);
        for (const name of Object.keys(total)) total[name] += Number(counts?.[name]) || 0;
      } catch {}
    }
    return total;
  };

  const backupTo = (targetPath) => db.exec("VACUUM INTO '" + String(targetPath).replace(/'/g, "''") + "'");

  return {
    getCursor,
    setCursor,
    get,
    getByRunId,
    insert,
    update,
    lastPromptTier,
    listByState,
    countRecentFromSender,
    openLanes,
    lanesForSender,
    saveResult,
    getResult,
    saveLongMessage,
    getLongMessage,
    claimProvenance,
    claimOrigin,
    saveOutboundOrigin,
    bindOutboundOrigin,
    recordOutboundOrigin,
    getOutboundOriginByMessageId,
    resolveOutboundOrigin,
    recent,
    listByConversation,
    latestPerConversation,
    claim,
    demoteSender,
    counts,
    prune,
    confirmations,
    delegateActivitySince,
    names,
    getMeta,
    setMeta,
    bumpLongReply,
    readLongReplies,
    takeNarrationBatch,
    backupTo,
    close: () => db.close(),
  };
};

module.exports = { openBridgeStore, kTerminalStates, kOpenStates };
