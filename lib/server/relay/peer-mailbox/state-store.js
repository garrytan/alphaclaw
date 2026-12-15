const fs = require("fs");
const path = require("path");
const { DatabaseSync } = require("node:sqlite");
const { applyOperationalPragmas } = require("../../db/pragmas");
const { timingSafeStringEqual } = require("../../utils/timing-safe");
const { kValidLastEventIdPattern } = require("./constants");
const { PeerMailboxError } = require("./errors");

const kPrivateFileMode = 0o600;
const kPrivateDirMode = 0o700;

const enforceSqliteFileModes = (dbPath) => {
  if (!dbPath || dbPath === ":memory:") return;
  for (const suffix of ["", "-wal", "-shm"]) {
    const candidate = dbPath + suffix;
    try {
      if (fs.existsSync(candidate)) {
        fs.chmodSync(candidate, kPrivateFileMode);
      }
    } catch {
      // Best-effort on platforms/filesystems without POSIX chmod.
    }
  }
};

const createSchema = (db) => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS mailbox_client_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS mailbox_outbound_idempotency (
      logical_key TEXT PRIMARY KEY,
      idempotency_key TEXT NOT NULL UNIQUE,
      op TEXT NOT NULL,
      to_principal_id TEXT NOT NULL,
      thread_id TEXT,
      in_reply_to TEXT,
      message_id TEXT,
      content_mode TEXT NOT NULL,
      intent_hash TEXT NOT NULL,
      request_hash TEXT NOT NULL,
      wire_body_json TEXT NOT NULL,
      plaintext_json TEXT,
      metadata_json TEXT,
      ttl_seconds INTEGER,
      status TEXT NOT NULL,
      server_seq INTEGER,
      server_message_id TEXT,
      server_thread_id TEXT,
      response_json TEXT,
      error_code TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_outbound_status
      ON mailbox_outbound_idempotency (status, updated_at);

    CREATE TABLE IF NOT EXISTS mailbox_inbound_ledger (
      message_id TEXT PRIMARY KEY,
      seq INTEGER NOT NULL,
      thread_id TEXT NOT NULL,
      in_reply_to TEXT,
      from_principal_id TEXT NOT NULL,
      to_principal_id TEXT NOT NULL,
      content_mode TEXT NOT NULL,
      state TEXT NOT NULL,
      first_lease_id TEXT,
      last_lease_id TEXT,
      delivery_count INTEGER NOT NULL DEFAULT 1,
      handler_attempts INTEGER NOT NULL DEFAULT 0,
      effect_id TEXT,
      reply_message_id TEXT,
      reply_idempotency_key TEXT,
      reply_logical_key TEXT,
      error_code TEXT,
      received_at TEXT NOT NULL,
      processed_at TEXT,
      acked_at TEXT,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_inbound_thread
      ON mailbox_inbound_ledger (thread_id, seq);

    CREATE INDEX IF NOT EXISTS idx_inbound_state
      ON mailbox_inbound_ledger (state, seq);

    CREATE TABLE IF NOT EXISTS mailbox_threads (
      thread_id TEXT PRIMARY KEY,
      peer_principal_id TEXT NOT NULL,
      local_session_ref TEXT,
      direction TEXT NOT NULL,
      last_message_id TEXT,
      last_seq INTEGER,
      message_count INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_threads_peer
      ON mailbox_threads (peer_principal_id, updated_at);

    CREATE TABLE IF NOT EXISTS mailbox_messages_history (
      message_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      in_reply_to TEXT,
      direction TEXT NOT NULL,
      from_principal_id TEXT NOT NULL,
      to_principal_id TEXT NOT NULL,
      seq INTEGER,
      content_mode TEXT NOT NULL,
      plaintext_json TEXT,
      metadata_json TEXT,
      created_at TEXT NOT NULL,
      recorded_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_history_thread
      ON mailbox_messages_history (thread_id, recorded_at);
  `);
  const outboundCols = db.prepare("PRAGMA table_info(mailbox_outbound_idempotency)").all();
  if (!outboundCols.some((c) => c.name === "plaintext_json")) {
    db.exec("ALTER TABLE mailbox_outbound_idempotency ADD COLUMN plaintext_json TEXT;");
  }
  if (!outboundCols.some((c) => c.name === "ttl_seconds")) {
    db.exec("ALTER TABLE mailbox_outbound_idempotency ADD COLUMN ttl_seconds INTEGER;");
  }
  const inboundCols = db.prepare("PRAGMA table_info(mailbox_inbound_ledger)").all();
  if (!inboundCols.some((c) => c.name === "handler_attempts")) {
    db.exec("ALTER TABLE mailbox_inbound_ledger ADD COLUMN handler_attempts INTEGER NOT NULL DEFAULT 0;");
  }
};

const openPeerMailboxStateStore = ({ dbPath, now = () => new Date().toISOString() } = {}) => {
  if (!dbPath || typeof dbPath !== "string") {
    throw new PeerMailboxError("invalid_request", "dbPath is required for openPeerMailboxStateStore");
  }
  if (dbPath !== ":memory:") {
    const dir = path.dirname(dbPath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true, mode: kPrivateDirMode });
    }
  }

  const db = new DatabaseSync(dbPath);
  if (dbPath !== ":memory:") {
    applyOperationalPragmas(db);
  } else {
    db.exec("PRAGMA foreign_keys = ON;");
  }
  createSchema(db);
  enforceSqliteFileModes(dbPath);

  const runImmediate = (fn) => {
    db.exec("BEGIN IMMEDIATE;");
    try {
      const result = fn();
      db.exec("COMMIT;");
      return result;
    } catch (err) {
      try {
        db.exec("ROLLBACK;");
      } catch {
        // Ignore rollback failure when transaction already aborted.
      }
      throw err;
    }
  };

  const getMeta = (key, fallback = null) => {
    const row = db.prepare("SELECT value FROM mailbox_client_meta WHERE key = ?").get(String(key));
    return row ? row.value : fallback;
  };

  const setMeta = (key, value) => {
    const ts = now();
    db.prepare(
      `INSERT INTO mailbox_client_meta (key, value, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    ).run(String(key), String(value), ts);
    return String(value);
  };

  const getLastEventId = () => getMeta("last_event_id", null);

  const setLastEventId = (eventId) => {
    if (eventId === null || eventId === undefined) return getMeta("last_event_id", null);
    const str = String(eventId);
    if (!kValidLastEventIdPattern.test(str)) return getMeta("last_event_id", null);
    return runImmediate(() => {
      const current = getMeta("last_event_id", null);
      if (current !== null && /^\d+$/.test(current)) {
        if (!/^\d+$/.test(str)) return current;
        if (BigInt(str) <= BigInt(current)) return current;
      }
      return setMeta("last_event_id", str);
    });
  };

  const getHighestAckedSeq = () => {
    const raw = getMeta("highest_acked_seq", "0");
    const n = Number(raw);
    return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 0;
  };

  const advanceHighestAckedSeq = (seq) => {
    const candidate = Number(seq);
    if (!Number.isFinite(candidate) || candidate < 0) return getHighestAckedSeq();
    return runImmediate(() => {
      const current = getHighestAckedSeq();
      const next = Math.max(current, Math.floor(candidate));
      setMeta("highest_acked_seq", String(next));
      return next;
    });
  };

  const getOutboundByLogicalKey = (logicalKey) =>
    db.prepare("SELECT * FROM mailbox_outbound_idempotency WHERE logical_key = ?").get(String(logicalKey)) || null;

  const reserveOutbound = ({
    logicalKey,
    idempotencyKey,
    op,
    toPrincipalId,
    threadId = null,
    inReplyTo = null,
    messageId = null,
    contentMode,
    intentHash,
    requestHash,
    wireBodyJson,
    plaintextJson = null,
    metadataJson = null,
    ttlSeconds = null,
  }) =>
    runImmediate(() => {
      const existing = db
        .prepare("SELECT * FROM mailbox_outbound_idempotency WHERE logical_key = ?")
        .get(String(logicalKey));
      if (existing) {
        if (!timingSafeStringEqual(existing.intent_hash, String(intentHash))) {
          throw new PeerMailboxError(
            "local_idempotency_conflict",
            `Logical key ${logicalKey} already reserved with different payload intent`,
            { status: 409, notAdmitted: true },
          );
        }
        return { reused: true, record: existing };
      }
      const existingByIdem = db
        .prepare("SELECT * FROM mailbox_outbound_idempotency WHERE idempotency_key = ?")
        .get(String(idempotencyKey));
      if (existingByIdem) {
        throw new PeerMailboxError(
          "local_idempotency_conflict",
          `Idempotency key ${idempotencyKey} already reserved under another logical key`,
          { status: 409, notAdmitted: true },
        );
      }
      const ts = now();
      try {
        db.prepare(
          `INSERT INTO mailbox_outbound_idempotency (
             logical_key, idempotency_key, op, to_principal_id, thread_id, in_reply_to,
             message_id, content_mode, intent_hash, request_hash, wire_body_json,
             plaintext_json, metadata_json, ttl_seconds, status, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
        ).run(
          String(logicalKey),
          String(idempotencyKey),
          String(op),
          String(toPrincipalId || ""),
          threadId ? String(threadId) : null,
          inReplyTo ? String(inReplyTo) : null,
          messageId ? String(messageId) : null,
          String(contentMode),
          String(intentHash),
          String(requestHash),
          String(wireBodyJson),
          plaintextJson !== null && plaintextJson !== undefined ? String(plaintextJson) : null,
          metadataJson !== null && metadataJson !== undefined ? String(metadataJson) : null,
          ttlSeconds !== null && ttlSeconds !== undefined ? Math.floor(Number(ttlSeconds)) : null,
          ts,
          ts,
        );
      } catch (err) {
        if (String(err?.message || "").includes("UNIQUE constraint failed")) {
          throw new PeerMailboxError(
            "local_idempotency_conflict",
            `Idempotency reservation conflict for ${logicalKey}`,
            { status: 409, notAdmitted: true, cause: err },
          );
        }
        throw err;
      }
      const created = db
        .prepare("SELECT * FROM mailbox_outbound_idempotency WHERE logical_key = ?")
        .get(String(logicalKey));
      return { reused: false, record: created };
    });

  const markOutboundSent = ({ logicalKey, serverSeq = null, messageId = null, threadId = null, response = null }) => {
    const ts = now();
    db.prepare(
      `UPDATE mailbox_outbound_idempotency
       SET status = 'sent',
           server_seq = COALESCE(?, server_seq),
           server_message_id = COALESCE(?, server_message_id),
           server_thread_id = COALESCE(?, server_thread_id),
           response_json = ?,
           error_code = NULL,
           updated_at = ?
       WHERE logical_key = ?`,
    ).run(
      serverSeq !== null && serverSeq !== undefined ? Number(serverSeq) : null,
      messageId ? String(messageId) : null,
      threadId ? String(threadId) : null,
      response ? JSON.stringify(response) : null,
      ts,
      String(logicalKey),
    );
  };

  const markOutboundFailed = ({ logicalKey, errorCode, permanent = false }) => {
    const ts = now();
    db.prepare(
      `UPDATE mailbox_outbound_idempotency
       SET status = ?,
           error_code = ?,
           updated_at = ?
       WHERE logical_key = ? AND status != 'sent'`,
    ).run(permanent ? "failed" : "pending", String(errorCode || "error"), ts, String(logicalKey));
  };

  const getInbound = (messageId) =>
    db.prepare("SELECT * FROM mailbox_inbound_ledger WHERE message_id = ?").get(String(messageId)) || null;

  const beginInboundProcessing = ({
    messageId,
    seq,
    threadId,
    inReplyTo = null,
    fromPrincipalId,
    toPrincipalId,
    contentMode,
    leaseId = null,
    deliveryCount = 1,
    replyLogicalKey = null,
  }) =>
    runImmediate(() => {
      const ts = now();
      const existing = db
        .prepare("SELECT * FROM mailbox_inbound_ledger WHERE message_id = ?")
        .get(String(messageId));

      if (existing) {
        const nextCount = Math.max(Number(existing.delivery_count || 1), Number(deliveryCount || 1));
        db.prepare(
          `UPDATE mailbox_inbound_ledger
           SET last_lease_id = COALESCE(?, last_lease_id),
               delivery_count = ?,
               updated_at = ?
           WHERE message_id = ?`,
        ).run(leaseId ? String(leaseId) : null, nextCount, ts, String(messageId));
        const updated = db
          .prepare("SELECT * FROM mailbox_inbound_ledger WHERE message_id = ?")
          .get(String(messageId));

        if (updated.state === "acked") {
          return { action: "skip_acked", record: updated };
        }
        if (updated.state === "processed") {
          return { action: "finish_reply_and_ack", record: updated };
        }
        if (updated.state === "rejected") {
          return { action: "skip_rejected", record: updated };
        }
        // Check if a reply reservation already exists from an interrupted prior run.
        const lookupKey = updated.reply_logical_key || replyLogicalKey;
        if (lookupKey) {
          const priorReply = db
            .prepare("SELECT * FROM mailbox_outbound_idempotency WHERE logical_key = ?")
            .get(String(lookupKey));
          if (priorReply) {
            return { action: "finish_reply_and_ack", record: updated, priorReply };
          }
        }
        return { action: "process", record: updated, redelivered: true };
      }

      db.prepare(
        `INSERT INTO mailbox_inbound_ledger (
           message_id, seq, thread_id, in_reply_to, from_principal_id, to_principal_id,
           content_mode, state, first_lease_id, last_lease_id, delivery_count,
           reply_logical_key, received_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, 'processing', ?, ?, ?, ?, ?, ?)`,
      ).run(
        String(messageId),
        Number(seq),
        String(threadId),
        inReplyTo ? String(inReplyTo) : null,
        String(fromPrincipalId),
        String(toPrincipalId),
        String(contentMode),
        leaseId ? String(leaseId) : null,
        leaseId ? String(leaseId) : null,
        Number(deliveryCount || 1),
        null,
        ts,
        ts,
      );
      const created = db
        .prepare("SELECT * FROM mailbox_inbound_ledger WHERE message_id = ?")
        .get(String(messageId));
      return { action: "process", record: created, redelivered: false };
    });

  const incrementInboundHandlerAttempts = (messageId) =>
    runImmediate(() => {
      const ts = now();
      db.prepare(
        `UPDATE mailbox_inbound_ledger
         SET handler_attempts = handler_attempts + 1,
             updated_at = ?
         WHERE message_id = ? AND state = 'processing'`,
      ).run(ts, String(messageId));
      const row = db
        .prepare("SELECT handler_attempts FROM mailbox_inbound_ledger WHERE message_id = ?")
        .get(String(messageId));
      return Number(row?.handler_attempts || 0);
    });

  const decrementInboundHandlerAttempts = (messageId) =>
    runImmediate(() => {
      const ts = now();
      db.prepare(
        `UPDATE mailbox_inbound_ledger
         SET handler_attempts = MAX(0, handler_attempts - 1),
             updated_at = ?
         WHERE message_id = ? AND state = 'processing'`,
      ).run(ts, String(messageId));
      const row = db
        .prepare("SELECT handler_attempts FROM mailbox_inbound_ledger WHERE message_id = ?")
        .get(String(messageId));
      return Number(row?.handler_attempts || 0);
    });

  const markInboundProcessed = ({
    messageId,
    effectId = null,
    replyMessageId = null,
    replyIdempotencyKey = null,
    replyLogicalKey = null,
    errorCode = null,
  }) => {
    const ts = now();
    db.prepare(
      `UPDATE mailbox_inbound_ledger
       SET state = 'processed',
           effect_id = COALESCE(?, effect_id),
           reply_message_id = COALESCE(?, reply_message_id),
           reply_idempotency_key = COALESCE(?, reply_idempotency_key),
           reply_logical_key = COALESCE(?, reply_logical_key),
           error_code = COALESCE(?, error_code),
           processed_at = COALESCE(processed_at, ?),
           updated_at = ?
       WHERE message_id = ? AND state != 'acked'`,
    ).run(
      effectId ? String(effectId) : null,
      replyMessageId ? String(replyMessageId) : null,
      replyIdempotencyKey ? String(replyIdempotencyKey) : null,
      replyLogicalKey ? String(replyLogicalKey) : null,
      errorCode ? String(errorCode) : null,
      ts,
      ts,
      String(messageId),
    );
  };

  const markInboundAcked = ({ messageId, seq = null, leaseId = null, ackedAt = null, errorCode = null }) =>
    runImmediate(() => {
      const ts = now();
      const ackTs = ackedAt ? String(ackedAt) : ts;
      db.prepare(
        `UPDATE mailbox_inbound_ledger
         SET state = 'acked',
             last_lease_id = COALESCE(?, last_lease_id),
             error_code = COALESCE(?, error_code),
             acked_at = COALESCE(acked_at, ?),
             updated_at = ?
         WHERE message_id = ?`,
      ).run(
        leaseId ? String(leaseId) : null,
        errorCode ? String(errorCode) : null,
        ackTs,
        ts,
        String(messageId),
      );

      // Advance local highest_acked_seq strictly contiguously (+1 at a time) using idx_inbound_state
      // so filtered polls or out-of-order deliveries never skip an unpolled lower sequence number.
      // Authoritative jumps come from server poll/status highest_acked_seq via advanceHighestAckedSeq().
      if (seq !== null && seq !== undefined) {
        let current = getHighestAckedSeq();
        const checkAckedSeq = db.prepare(
          "SELECT 1 AS ok FROM mailbox_inbound_ledger WHERE state = 'acked' AND seq = ? LIMIT 1",
        );
        while (checkAckedSeq.get(current + 1)) {
          current += 1;
        }
        setMeta("highest_acked_seq", String(current));
      }
    });

  const markInboundRejected = ({ messageId, errorCode }) => {
    const ts = now();
    db.prepare(
      `UPDATE mailbox_inbound_ledger
       SET state = 'rejected',
           error_code = ?,
           updated_at = ?
       WHERE message_id = ? AND state = 'processing'`,
    ).run(String(errorCode || "rejected"), ts, String(messageId));
  };

  const upsertThread = ({
    threadId,
    peerPrincipalId = null,
    localSessionRef = null,
    direction = "outbound",
    lastMessageId = null,
    lastSeq = null,
    incrementCount = true,
  }) =>
    runImmediate(() => {
      const ts = now();
      const safePeer = peerPrincipalId ? String(peerPrincipalId) : "";
      const existing = db.prepare("SELECT * FROM mailbox_threads WHERE thread_id = ?").get(String(threadId));
      if (existing) {
        const delta = incrementCount ? 1 : 0;
        db.prepare(
          `UPDATE mailbox_threads
           SET peer_principal_id = CASE WHEN peer_principal_id = '' AND ? != '' THEN ? ELSE peer_principal_id END,
               local_session_ref = COALESCE(?, local_session_ref),
               last_message_id = COALESCE(?, last_message_id),
               last_seq = CASE
                 WHEN ? IS NULL THEN last_seq
                 WHEN last_seq IS NULL OR ? > last_seq THEN ?
                 ELSE last_seq
               END,
               message_count = message_count + ?,
               updated_at = ?
           WHERE thread_id = ?`,
        ).run(
          safePeer,
          safePeer,
          localSessionRef ? String(localSessionRef) : null,
          lastMessageId ? String(lastMessageId) : null,
          lastSeq !== null && lastSeq !== undefined ? Number(lastSeq) : null,
          lastSeq !== null && lastSeq !== undefined ? Number(lastSeq) : null,
          lastSeq !== null && lastSeq !== undefined ? Number(lastSeq) : null,
          delta,
          ts,
          String(threadId),
        );
      } else {
        db.prepare(
          `INSERT INTO mailbox_threads (
             thread_id, peer_principal_id, local_session_ref, direction,
             last_message_id, last_seq, message_count, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          String(threadId),
          safePeer,
          localSessionRef ? String(localSessionRef) : null,
          String(direction),
          lastMessageId ? String(lastMessageId) : null,
          lastSeq !== null && lastSeq !== undefined ? Number(lastSeq) : null,
          incrementCount ? 1 : 0,
          ts,
          ts,
        );
      }
      return db.prepare("SELECT * FROM mailbox_threads WHERE thread_id = ?").get(String(threadId));
    });

  const getThread = (threadId) =>
    db.prepare("SELECT * FROM mailbox_threads WHERE thread_id = ?").get(String(threadId)) || null;

  const listThreads = () =>
    db.prepare("SELECT * FROM mailbox_threads ORDER BY updated_at DESC").all();

  const recordMessageHistory = ({
    messageId,
    threadId,
    inReplyTo = null,
    direction,
    fromPrincipalId = "",
    toPrincipalId = "",
    seq = null,
    contentMode,
    plaintextBody = null,
    metadata = null,
    createdAt = null,
  }) => {
    const ts = now();
    const res = db.prepare(
      `INSERT OR IGNORE INTO mailbox_messages_history (
         message_id, thread_id, in_reply_to, direction, from_principal_id, to_principal_id,
         seq, content_mode, plaintext_json, metadata_json, created_at, recorded_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      String(messageId),
      String(threadId),
      inReplyTo ? String(inReplyTo) : null,
      String(direction),
      fromPrincipalId ? String(fromPrincipalId) : "",
      toPrincipalId ? String(toPrincipalId) : "",
      seq !== null && seq !== undefined ? Number(seq) : null,
      String(contentMode),
      plaintextBody !== null && plaintextBody !== undefined ? JSON.stringify(plaintextBody) : null,
      metadata !== null && metadata !== undefined ? JSON.stringify(metadata) : null,
      createdAt ? String(createdAt) : ts,
      ts,
    );
    return { inserted: Number(res?.changes || 0) > 0 };
  };

  const getThreadHistory = (threadId, { limit = 50 } = {}) => {
    const clampedLimit = Math.max(1, Math.min(500, Number(limit) || 50));
    const rows = db
      .prepare(
        `SELECT * FROM mailbox_messages_history
         WHERE thread_id = ?
         ORDER BY rowid DESC
         LIMIT ?`,
      )
      .all(String(threadId), clampedLimit)
      .reverse();
    return rows.map((row) => ({
      ...row,
      body: row.plaintext_json ? JSON.parse(row.plaintext_json) : null,
      metadata: row.metadata_json ? JSON.parse(row.metadata_json) : null,
    }));
  };

  const getStats = () => {
    const inboundCounts = db
      .prepare("SELECT state, COUNT(*) AS cnt FROM mailbox_inbound_ledger GROUP BY state")
      .all();
    const outboundCounts = db
      .prepare("SELECT status, COUNT(*) AS cnt FROM mailbox_outbound_idempotency GROUP BY status")
      .all();
    const threadCount = db.prepare("SELECT COUNT(*) AS cnt FROM mailbox_threads").get()?.cnt || 0;
    return {
      lastEventId: getLastEventId(),
      highestAckedSeq: getHighestAckedSeq(),
      threads: Number(threadCount),
      inbound: Object.fromEntries(inboundCounts.map((r) => [r.state, Number(r.cnt)])),
      outbound: Object.fromEntries(outboundCounts.map((r) => [r.status, Number(r.cnt)])),
    };
  };

  const close = () => {
    enforceSqliteFileModes(dbPath);
    db.close();
  };

  return {
    dbPath,
    getMeta,
    setMeta,
    getLastEventId,
    setLastEventId,
    getHighestAckedSeq,
    advanceHighestAckedSeq,
    getOutboundByLogicalKey,
    reserveOutbound,
    markOutboundSent,
    markOutboundFailed,
    getInbound,
    beginInboundProcessing,
    incrementInboundHandlerAttempts,
    decrementInboundHandlerAttempts,
    markInboundProcessed,
    markInboundAcked,
    markInboundRejected,
    upsertThread,
    getThread,
    listThreads,
    recordMessageHistory,
    getThreadHistory,
    getStats,
    close,
  };
};

module.exports = {
  openPeerMailboxStateStore,
  enforceSqliteFileModes,
};
