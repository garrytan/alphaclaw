// Contract-faithful SQLite-backed loopback reference server for hermetic
// testing of lib/server/relay/peer-mailbox against relay-v2-mailbox-1.
// TEST HELPER ONLY — never imported by production client code or used for final acceptance.

const crypto = require("crypto");
const fs = require("fs");
const http = require("http");
const path = require("path");
const { DatabaseSync } = require("node:sqlite");
const {
  kEndpoints,
  kPeerScopes,
  kMaxBodyBytes,
  verifyEd25519RequestHeaders,
  verifyE2eeV1EnvelopeIngress,
  computeMailboxRequestHash,
  normalizeInReplyTo,
  signStandardWebhook,
  generateThreadId,
  generateMessageId,
} = require("../../../lib/server/relay/peer-mailbox");

const initSchema = (db) => {
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS grants (
      grant_id TEXT PRIMARY KEY,
      principal_id TEXT NOT NULL,
      role TEXT NOT NULL,
      scopes_json TEXT NOT NULL,
      ed25519_pubkey_b64url TEXT,
      x25519_pubkey_b64url TEXT,
      bearer_token TEXT,
      revoked_at TEXT
    );
    CREATE TABLE IF NOT EXISTS nonces (
      grant_id TEXT NOT NULL,
      nonce TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      PRIMARY KEY (grant_id, nonce)
    );
    CREATE TABLE IF NOT EXISTS routes (
      route_id TEXT PRIMARY KEY,
      from_principal_id TEXT NOT NULL,
      to_principal_id TEXT NOT NULL,
      require_e2ee INTEGER NOT NULL DEFAULT 0,
      allowed_thread_prefix TEXT,
      retention_seconds INTEGER,
      created_at TEXT NOT NULL,
      revoked_at TEXT
    );
    CREATE TABLE IF NOT EXISTS threads (
      thread_id TEXT PRIMARY KEY,
      participant_a TEXT NOT NULL,
      participant_b TEXT NOT NULL,
      created_by_principal_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS sequences (
      principal_id TEXT PRIMARY KEY,
      last_seq INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS messages (
      message_id TEXT PRIMARY KEY,
      seq INTEGER NOT NULL,
      thread_id TEXT NOT NULL,
      in_reply_to TEXT,
      from_principal_id TEXT NOT NULL,
      to_principal_id TEXT NOT NULL,
      from_grant_id TEXT NOT NULL,
      idempotency_key TEXT NOT NULL,
      request_hash TEXT NOT NULL,
      content_mode TEXT NOT NULL,
      body_json TEXT,
      metadata_json TEXT,
      status TEXT NOT NULL,
      lease_id TEXT,
      lease_expires_at TEXT,
      leased_by_grant_id TEXT,
      delivery_count INTEGER NOT NULL DEFAULT 0,
      last_leased_at TEXT,
      acked_at TEXT,
      acked_by_grant_id TEXT,
      acked_lease_id TEXT,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      purged_at TEXT,
      UNIQUE(from_principal_id, idempotency_key),
      UNIQUE(to_principal_id, seq)
    );
    CREATE TABLE IF NOT EXISTS webhooks (
      webhook_id TEXT PRIMARY KEY,
      grant_id TEXT NOT NULL,
      principal_id TEXT NOT NULL,
      url TEXT NOT NULL,
      secret TEXT NOT NULL,
      events_json TEXT NOT NULL,
      disabled_at TEXT
    );
    CREATE TABLE IF NOT EXISTS webhook_deliveries (
      delivery_id TEXT PRIMARY KEY,
      webhook_id TEXT NOT NULL,
      message_id TEXT NOT NULL,
      from_principal_id TEXT NOT NULL,
      to_principal_id TEXT NOT NULL,
      grant_id TEXT NOT NULL,
      event_type TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      status TEXT NOT NULL,
      last_error TEXT,
      created_at TEXT NOT NULL
    );
  `);
};

const sendJson = (res, status, obj) => {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    "content-type": "application/json",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "content-length": Buffer.byteLength(body, "utf8"),
  });
  res.end(body);
};

const readBody = (req) =>
  new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > kMaxBodyBytes) {
        reject(Object.assign(new Error("payload_too_large"), { status: 413, code: "payload_too_large" }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });

const createMailboxTestServer = ({
  dbPath,
  requireE2ee = false,
  heartbeatMs = 20_000,
  webhookDispatchDelayMs = 0,
} = {}) => {
  if (dbPath && dbPath !== ":memory:") {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }
  const db = new DatabaseSync(dbPath || ":memory:");
  initSchema(db);

  let server = null;
  let baseUrl = null;
  let serverRequireE2ee = Boolean(requireE2ee);
  let webhookDelay = Number(webhookDispatchDelayMs) || 0;

  const sseClients = new Set();
  const pollWaiters = new Set();
  const pendingWebhookTimers = new Set();

  const runTx = (fn) => {
    db.exec("BEGIN IMMEDIATE;");
    try {
      const r = fn();
      db.exec("COMMIT;");
      return r;
    } catch (err) {
      try {
        db.exec("ROLLBACK;");
      } catch {
        // Ignore rollback failure.
      }
      throw err;
    }
  };

  const getActiveRoute = (fromPrincipal, toPrincipal) =>
    db
      .prepare(
        "SELECT * FROM routes WHERE from_principal_id = ? AND to_principal_id = ? AND revoked_at IS NULL",
      )
      .get(fromPrincipal, toPrincipal) || null;

  const getActiveInboundRoutes = (principalId) =>
    db
      .prepare("SELECT * FROM routes WHERE to_principal_id = ? AND revoked_at IS NULL")
      .all(principalId);

  const getActiveOutboundRoutes = (principalId) =>
    db
      .prepare("SELECT * FROM routes WHERE from_principal_id = ? AND revoked_at IS NULL")
      .all(principalId);

  const computeHighestAckedSeq = (principalId) => {
    const firstUnacked = db
      .prepare(
        "SELECT MIN(seq) AS min_seq FROM messages WHERE to_principal_id = ? AND status IN ('queued', 'leased')",
      )
      .get(principalId);
    const maxSeqRow = db
      .prepare("SELECT COALESCE(MAX(seq), 0) AS max_seq FROM messages WHERE to_principal_id = ?")
      .get(principalId);
    const maxSeq = Number(maxSeqRow?.max_seq || 0);
    if (!firstUnacked || firstUnacked.min_seq === null) return maxSeq;
    return Math.max(0, Number(firstUnacked.min_seq) - 1);
  };

  const notifyPollWaiters = (principalId, reason = "message") => {
    for (const waiter of Array.from(pollWaiters)) {
      if (!principalId || waiter.principalId === principalId) {
        pollWaiters.delete(waiter);
        waiter.wake(reason);
      }
    }
  };

  const sendSseFrame = (client, lines) => {
    try {
      client.res.write(lines.join("\n") + "\n\n");
    } catch {
      // Closed socket.
    }
  };

  const notifySseMessage = (msgRow) => {
    const payload = {
      message_id: msgRow.message_id,
      seq: msgRow.seq,
      thread_id: msgRow.thread_id,
      in_reply_to: msgRow.in_reply_to,
      from_principal_id: msgRow.from_principal_id,
      to_principal_id: msgRow.to_principal_id,
      content_mode: msgRow.content_mode,
      status: msgRow.status,
      created_at: msgRow.created_at,
      expires_at: msgRow.expires_at,
    };
    for (const client of Array.from(sseClients)) {
      if (client.principalId !== msgRow.to_principal_id) continue;
      if (client.fromPrincipalId && client.fromPrincipalId !== msgRow.from_principal_id) continue;
      if (client.threadId && client.threadId !== msgRow.thread_id) continue;
      sendSseFrame(client, [
        `id: ${msgRow.seq}`,
        "event: mailbox.message",
        `data: ${JSON.stringify(payload)}`,
      ]);
    }
  };

  const closeSseRevoked = (client, payload) => {
    if (!sseClients.has(client)) return;
    sseClients.delete(client);
    if (client.hbTimer) clearInterval(client.hbTimer);
    sendSseFrame(client, ["event: revoked", `data: ${JSON.stringify(payload)}`]);
    try {
      client.res.end();
    } catch {
      // Ignore already ended response.
    }
  };

  const dispatchWebhookDelivery = (deliveryId) => {
    const fire = () => {
      const delivery = db
        .prepare("SELECT * FROM webhook_deliveries WHERE delivery_id = ?")
        .get(deliveryId);
      if (!delivery || delivery.status !== "pending") return;

      // Pre-send gate (claim/beforeConnect/beforeWrite): re-check grant + route + webhook liveness.
      const grant = db.prepare("SELECT * FROM grants WHERE grant_id = ?").get(delivery.grant_id);
      const route = getActiveRoute(delivery.from_principal_id, delivery.to_principal_id);
      const wh = db.prepare("SELECT * FROM webhooks WHERE webhook_id = ?").get(delivery.webhook_id);
      if (!grant || grant.revoked_at) {
        db.prepare("UPDATE webhook_deliveries SET status = 'dlq', last_error = 'grant_revoked' WHERE delivery_id = ?").run(deliveryId);
        return;
      }
      if (!route || route.revoked_at) {
        db.prepare("UPDATE webhook_deliveries SET status = 'dlq', last_error = 'route_revoked' WHERE delivery_id = ?").run(deliveryId);
        return;
      }
      if (!wh || wh.disabled_at) {
        db.prepare("UPDATE webhook_deliveries SET status = 'dlq', last_error = 'webhook_disabled' WHERE delivery_id = ?").run(deliveryId);
        return;
      }

      const ts = Math.floor(Date.now() / 1000);
      const rawBody = delivery.payload_json;
      const { secret } = wh;
      const sig = signStandardWebhook({
        secret,
        webhookId: delivery.delivery_id,
        webhookTimestamp: ts,
        rawBody,
      });

      const target = new URL(wh.url);
      const req = http.request(
        {
          hostname: target.hostname,
          port: target.port || 80,
          path: target.pathname + target.search,
          method: "POST",
          headers: {
            "content-type": "application/json",
            "content-length": Buffer.byteLength(rawBody, "utf8"),
            "webhook-id": delivery.delivery_id,
            "webhook-timestamp": String(ts),
            "webhook-signature": sig,
          },
        },
        (res) => {
          res.resume();
          const ok = (res.statusCode || 0) >= 200 && (res.statusCode || 0) < 300;
          db.prepare("UPDATE webhook_deliveries SET status = ?, last_error = ? WHERE delivery_id = ?").run(
            ok ? "delivered" : "dlq",
            ok ? null : `http_${res.statusCode}`,
            deliveryId,
          );
        },
      );
      req.on("error", (err) => {
        db.prepare("UPDATE webhook_deliveries SET status = 'dlq', last_error = ? WHERE delivery_id = ?").run(
          err.message,
          deliveryId,
        );
      });
      req.write(rawBody);
      req.end();
    };

    if (webhookDelay > 0) {
      const t = setTimeout(() => {
        pendingWebhookTimers.delete(t);
        fire();
      }, webhookDelay);
      pendingWebhookTimers.add(t);
    } else {
      fire();
    }
  };

  const enqueueMailboxWebhooks = (eventType, msgRow) => {
    const rows = db
      .prepare("SELECT * FROM webhooks WHERE principal_id = ? AND disabled_at IS NULL")
      .all(msgRow.to_principal_id);
    const createdIds = [];
    for (const wh of rows) {
      const events = JSON.parse(wh.events_json);
      if (!events.includes(eventType)) continue;
      const deliveryId = `msg_${crypto.randomBytes(16).toString("hex")}`;
      const payload = {
        type: eventType,
        timestamp: new Date().toISOString(),
        data: {
          message_id: msgRow.message_id,
          seq: msgRow.seq,
          thread_id: msgRow.thread_id,
          in_reply_to: msgRow.in_reply_to,
          from_principal_id: msgRow.from_principal_id,
          to_principal_id: msgRow.to_principal_id,
          content_mode: msgRow.content_mode,
          created_at: msgRow.created_at,
          expires_at: msgRow.expires_at,
        },
      };
      db.prepare(
        `INSERT INTO webhook_deliveries (
           delivery_id, webhook_id, message_id, from_principal_id, to_principal_id,
           grant_id, event_type, payload_json, status, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
      ).run(
        deliveryId,
        wh.webhook_id,
        msgRow.message_id,
        msgRow.from_principal_id,
        msgRow.to_principal_id,
        wh.grant_id,
        eventType,
        JSON.stringify(payload),
        new Date().toISOString(),
      );
      createdIds.push(deliveryId);
    }
    return createdIds;
  };

  const authenticate = (req, pathWithQuery, rawBodyBuf) => {
    const authHeader = req.headers.authorization;
    const hasEdHeaders = Boolean(req.headers["x-gbrain-grant-id"] || req.headers["x-gbrain-signature"]);
    if (authHeader && hasEdHeaders) return null;

    if (authHeader) {
      if (!String(authHeader).startsWith("Bearer ")) return null;
      const token = String(authHeader).slice(7).trim();
      const grant = db
        .prepare("SELECT * FROM grants WHERE bearer_token = ? AND revoked_at IS NULL")
        .get(token);
      if (!grant) return null;
      return { ...grant, scopes: JSON.parse(grant.scopes_json) };
    }

    if (hasEdHeaders) {
      const grantId = String(req.headers["x-gbrain-grant-id"] || "");
      const grant = db
        .prepare("SELECT * FROM grants WHERE grant_id = ? AND revoked_at IS NULL")
        .get(grantId);
      if (!grant || !grant.ed25519_pubkey_b64url) return null;
      const check = verifyEd25519RequestHeaders({
        headers: req.headers,
        method: req.method,
        pathWithQuery,
        rawBody: rawBodyBuf,
        expectedAudience: baseUrl,
        publicKeyB64url: grant.ed25519_pubkey_b64url,
      });
      if (!check.ok) return null;
      try {
        const exp = Math.max(Math.floor(Date.now() / 1000) + 605, check.timestamp + 305);
        db.prepare("INSERT INTO nonces (grant_id, nonce, expires_at) VALUES (?, ?, ?)").run(
          grant.grant_id,
          check.nonce,
          exp,
        );
      } catch {
        // Replayed nonce.
        return null;
      }
      return { ...grant, scopes: JSON.parse(grant.scopes_json) };
    }

    return null;
  };

  const handleSendOrReply = (op, grant, parsed, res) => {
    const requiredScope = op === "reply" ? "mailbox:reply" : "mailbox:send";
    if (!grant.scopes.includes(requiredScope)) {
      return sendJson(res, 403, { error: "relay_mailbox_route_forbidden", code: "relay_mailbox_route_forbidden" });
    }
    const payload = parsed || {};
    const idempotencyKey = payload.idempotency_key;
    const contentMode = payload.content_mode;
    const { body, metadata = null, ttl_seconds: ttlSeconds } = payload;

    let inReplyTo;
    try {
      inReplyTo = normalizeInReplyTo(parsed || {});
    } catch (err) {
      return sendJson(res, 400, { error: "invalid_request", code: "invalid_request", message: err.message });
    }

    if (!idempotencyKey || (contentMode !== "plaintext" && contentMode !== "e2ee_v1") || !body || typeof body !== "object") {
      return sendJson(res, 400, { error: "invalid_request", code: "invalid_request" });
    }

    let threadId = parsed.thread_id || null;
    let toPrincipalId = parsed.to_principal_id || null;
    let messageId = parsed.message_id || null;

    if (op === "reply") {
      if (!threadId || !inReplyTo) {
        return sendJson(res, 400, { error: "invalid_request", code: "invalid_request" });
      }
      const existingThread = db.prepare("SELECT * FROM threads WHERE thread_id = ?").get(threadId);
      if (
        !existingThread ||
        (existingThread.participant_a !== grant.principal_id && existingThread.participant_b !== grant.principal_id)
      ) {
        return sendJson(res, 404, { error: "mailbox_not_found", code: "mailbox_not_found" });
      }
      const other =
        existingThread.participant_a === grant.principal_id
          ? existingThread.participant_b
          : existingThread.participant_a;
      if (!toPrincipalId) {
        if (contentMode === "e2ee_v1") {
          return sendJson(res, 400, { error: "invalid_request", code: "invalid_request" });
        }
        toPrincipalId = other;
      } else if (toPrincipalId !== other) {
        return sendJson(res, 404, { error: "mailbox_not_found", code: "mailbox_not_found" });
      }
    }

    if (!toPrincipalId) {
      return sendJson(res, 400, { error: "invalid_request", code: "invalid_request" });
    }

    const route = getActiveRoute(grant.principal_id, toPrincipalId);
    if (!route) {
      return sendJson(res, 403, { error: "relay_mailbox_route_forbidden", code: "relay_mailbox_route_forbidden" });
    }

    const effectiveRequireE2ee = serverRequireE2ee || Boolean(route.require_e2ee);
    if (effectiveRequireE2ee && contentMode !== "e2ee_v1") {
      return sendJson(res, 403, {
        error: "relay_mailbox_e2ee_required",
        code: "relay_mailbox_e2ee_required",
        not_admitted: true,
      });
    }

    if (contentMode === "e2ee_v1") {
      if (!threadId || !messageId) {
        return sendJson(res, 400, { error: "invalid_request", code: "invalid_request" });
      }
      try {
        verifyE2eeV1EnvelopeIngress({
          envelope: body,
          threadId,
          messageId,
          fromPrincipalId: grant.principal_id,
          toPrincipalId,
          expectedSenderEd25519Pubkey: grant.ed25519_pubkey_b64url || null,
        });
      } catch (err) {
        return sendJson(res, 400, {
          error: "relay_mailbox_e2ee_invalid",
          code: "relay_mailbox_e2ee_invalid",
          message: err.message,
        });
      }
    } else {
      if (!threadId) threadId = generateThreadId();
      if (!messageId) messageId = generateMessageId();
    }

    if (route.allowed_thread_prefix && !threadId.startsWith(route.allowed_thread_prefix)) {
      return sendJson(res, 403, { error: "relay_mailbox_route_forbidden", code: "relay_mailbox_route_forbidden" });
    }

    const reqHash = computeMailboxRequestHash({
      op,
      to_principal_id: toPrincipalId,
      thread_id: parsed.thread_id ?? null,
      in_reply_to: inReplyTo,
      message_id: parsed.message_id ?? null,
      content_mode: contentMode,
      body,
      metadata,
    });

    const outcome = runTx(() => {
      const existingIdem = db
        .prepare("SELECT * FROM messages WHERE from_principal_id = ? AND idempotency_key = ?")
        .get(grant.principal_id, idempotencyKey);
      if (existingIdem) {
        if (existingIdem.request_hash !== reqHash) {
          return { status: 409, body: { error: "relay_idempotency_conflict", code: "relay_idempotency_conflict", not_admitted: true } };
        }
        return {
          status: 200,
          body: { ok: true, deduplicated: true, message: formatMessageSummary(existingIdem) },
        };
      }

      const collidingMsg = db.prepare("SELECT message_id FROM messages WHERE message_id = ?").get(messageId);
      if (collidingMsg) {
        return { status: 409, body: { error: "relay_idempotency_conflict", code: "relay_idempotency_conflict", not_admitted: true } };
      }

      const [partA, partB] = [grant.principal_id, toPrincipalId].sort();
      const existingThread = db.prepare("SELECT * FROM threads WHERE thread_id = ?").get(threadId);
      if (existingThread) {
        if (existingThread.participant_a !== partA || existingThread.participant_b !== partB) {
          return { status: 404, body: { error: "mailbox_not_found", code: "mailbox_not_found" } };
        }
      }

      if (inReplyTo) {
        const parent = db.prepare("SELECT * FROM messages WHERE message_id = ?").get(inReplyTo);
        if (!parent) {
          return { status: 404, body: { error: "mailbox_not_found", code: "mailbox_not_found" } };
        }
        const [pA, pB] = [parent.from_principal_id, parent.to_principal_id].sort();
        if (pA !== partA || pB !== partB) {
          return { status: 404, body: { error: "mailbox_not_found", code: "mailbox_not_found" } };
        }
        if (parent.thread_id !== threadId) {
          return { status: 400, body: { error: "invalid_reply_target", code: "invalid_reply_target" } };
        }
      }

      const nowIso = new Date().toISOString();
      const ttl = Math.max(60, Math.min(2_592_000, Number(ttlSeconds) || route.retention_seconds || 604_800));
      const expiresIso = new Date(Date.now() + ttl * 1000).toISOString();

      if (!existingThread) {
        db.prepare(
          "INSERT INTO threads (thread_id, participant_a, participant_b, created_by_principal_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
        ).run(threadId, partA, partB, grant.principal_id, nowIso, nowIso);
      } else {
        db.prepare("UPDATE threads SET updated_at = ? WHERE thread_id = ?").run(nowIso, threadId);
      }

      db.prepare("INSERT OR IGNORE INTO sequences (principal_id, last_seq) VALUES (?, 0)").run(toPrincipalId);
      db.prepare("UPDATE sequences SET last_seq = last_seq + 1 WHERE principal_id = ?").run(toPrincipalId);
      const seq = Number(db.prepare("SELECT last_seq FROM sequences WHERE principal_id = ?").get(toPrincipalId).last_seq);

      db.prepare(
        `INSERT INTO messages (
           message_id, seq, thread_id, in_reply_to, from_principal_id, to_principal_id,
           from_grant_id, idempotency_key, request_hash, content_mode, body_json, metadata_json,
           status, created_at, expires_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?)`,
      ).run(
        messageId,
        seq,
        threadId,
        inReplyTo,
        grant.principal_id,
        toPrincipalId,
        grant.grant_id,
        idempotencyKey,
        reqHash,
        contentMode,
        JSON.stringify(body),
        metadata !== null ? JSON.stringify(metadata) : null,
        nowIso,
        expiresIso,
      );

      const inserted = db.prepare("SELECT * FROM messages WHERE message_id = ?").get(messageId);
      const webhookDeliveryIds = enqueueMailboxWebhooks("mailbox.message.received", inserted);
      return {
        status: 201,
        inserted,
        webhookDeliveryIds,
        body: { ok: true, deduplicated: false, message: formatMessageSummary(inserted) },
      };
    });

    if (outcome.inserted) {
      notifySseMessage(outcome.inserted);
      notifyPollWaiters(outcome.inserted.to_principal_id, "message");
      for (const did of outcome.webhookDeliveryIds || []) {
        dispatchWebhookDelivery(did);
      }
    }
    return sendJson(res, outcome.status, outcome.body);
  };

  const formatMessageSummary = (row) => ({
    message_id: row.message_id,
    seq: row.seq,
    thread_id: row.thread_id,
    in_reply_to: row.in_reply_to,
    from_principal_id: row.from_principal_id,
    to_principal_id: row.to_principal_id,
    from_grant_id: row.from_grant_id,
    content_mode: row.content_mode,
    status: row.status,
    created_at: row.created_at,
    expires_at: row.expires_at,
  });

  const claimMessagesTx = ({ grant, afterSeq, limit, leaseMs, threadId, fromPrincipalId }) =>
    runTx(() => {
      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      const leaseExpIso = new Date(nowMs + leaseMs).toISOString();

      const where = [
        "m.to_principal_id = ?",
        "m.seq > ?",
        "m.expires_at > ?",
        "r.revoked_at IS NULL",
        "(m.status = 'queued' OR (m.status = 'leased' AND m.lease_expires_at <= ?))",
      ];
      const args = [grant.principal_id, afterSeq, nowIso, nowIso];
      if (threadId) {
        where.push("m.thread_id = ?");
        args.push(threadId);
      }
      if (fromPrincipalId) {
        where.push("m.from_principal_id = ?");
        args.push(fromPrincipalId);
      }
      args.push(limit + 1);

      const candidates = db
        .prepare(
          `SELECT m.* FROM messages m
           JOIN routes r ON r.from_principal_id = m.from_principal_id AND r.to_principal_id = m.to_principal_id
           WHERE ${where.join(" AND ")}
           ORDER BY m.seq ASC
           LIMIT ?`,
        )
        .all(...args);

      const hasMore = candidates.length > limit;
      const batch = candidates.slice(0, limit);
      const leased = [];

      for (const row of batch) {
        const leaseId = `ml_${crypto.randomBytes(16).toString("hex")}`;
        db.prepare(
          `UPDATE messages
           SET status = 'leased',
               lease_id = ?,
               lease_expires_at = ?,
               delivery_count = delivery_count + 1,
               last_leased_at = ?,
               leased_by_grant_id = ?
           WHERE message_id = ?`,
        ).run(leaseId, leaseExpIso, nowIso, grant.grant_id, row.message_id);
        const updated = db.prepare("SELECT * FROM messages WHERE message_id = ?").get(row.message_id);
        leased.push({
          message_id: updated.message_id,
          seq: updated.seq,
          thread_id: updated.thread_id,
          in_reply_to: updated.in_reply_to,
          from_principal_id: updated.from_principal_id,
          to_principal_id: updated.to_principal_id,
          from_grant_id: updated.from_grant_id,
          content_mode: updated.content_mode,
          body: updated.body_json ? JSON.parse(updated.body_json) : null,
          metadata: updated.metadata_json ? JSON.parse(updated.metadata_json) : null,
          status: updated.status,
          lease_id: updated.lease_id,
          lease_expires_at: updated.lease_expires_at,
          delivery_count: updated.delivery_count,
          created_at: updated.created_at,
          expires_at: updated.expires_at,
        });
      }

      const nextAfterSeq = leased.length > 0 ? leased[leased.length - 1].seq : afterSeq;
      return {
        ok: true,
        server_time: nowIso,
        messages: leased,
        next_after_seq: nextAfterSeq,
        highest_acked_seq: computeHighestAckedSeq(grant.principal_id),
        has_more: hasMore,
      };
    });

  const handleRequest = async (req, res) => {
    if (req.headers.origin || req.method === "OPTIONS") {
      return sendJson(res, 403, { error: "forbidden_origin", code: "forbidden_origin" });
    }
    const urlObj = new URL(req.url, baseUrl);
    const pathname = urlObj.pathname;
    const pathWithQuery = urlObj.pathname + urlObj.search;

    let rawBody = Buffer.alloc(0);
    if (req.method === "POST") {
      if (!String(req.headers["content-type"] || "").toLowerCase().includes("application/json")) {
        return sendJson(res, 415, { error: "unsupported_media_type", code: "unsupported_media_type" });
      }
      try {
        rawBody = await readBody(req);
      } catch (err) {
        return sendJson(res, err.status || 400, { error: err.code || "bad_request", code: err.code || "bad_request" });
      }
    }

    const grant = authenticate(req, pathWithQuery, rawBody);
    if (!grant) {
      return sendJson(res, 401, { error: "unauthorized", code: "unauthorized" });
    }

    // Non-mailbox surfaces: strict fail-closed role isolation (Section 1.2).
    if (pathname === "/relay/v2/mcp" || /^\/relay\/v2\/sessions\/[^/]+\/events$/.test(pathname)) {
      if (grant.role === "peer" || grant.role === "worker") {
        return sendJson(res, 403, { error: "forbidden", code: "forbidden" });
      }
      return sendJson(res, 200, { ok: true, surface: "session" });
    }
    if (pathname.startsWith("/relay/v2/worker/")) {
      if (grant.role !== "worker") {
        return sendJson(res, 403, { error: "worker_role_required", code: "worker_role_required" });
      }
      return sendJson(res, 200, { ok: true, surface: "worker" });
    }

    if (!pathname.startsWith("/relay/v2/mailbox/")) {
      return sendJson(res, 404, { error: "not_found", code: "not_found" });
    }
    if (grant.role !== "peer") {
      return sendJson(res, 403, { error: "peer_role_required", code: "peer_role_required" });
    }

    let parsedBody = null;
    if (req.method === "POST") {
      try {
        parsedBody = JSON.parse(rawBody.toString("utf8") || "{}");
      } catch {
        return sendJson(res, 400, { error: "bad_request", code: "bad_request" });
      }
    }

    if (pathname === kEndpoints.send) {
      if (req.method !== "POST") return sendJson(res, 405, { error: "method_not_allowed", code: "method_not_allowed" });
      return handleSendOrReply("send", grant, parsedBody, res);
    }

    if (pathname === kEndpoints.reply) {
      if (req.method !== "POST") return sendJson(res, 405, { error: "method_not_allowed", code: "method_not_allowed" });
      return handleSendOrReply("reply", grant, parsedBody, res);
    }

    if (pathname === kEndpoints.poll) {
      if (req.method !== "POST") return sendJson(res, 405, { error: "method_not_allowed", code: "method_not_allowed" });
      if (!grant.scopes.includes("mailbox:poll")) {
        return sendJson(res, 403, { error: "relay_mailbox_route_forbidden", code: "relay_mailbox_route_forbidden" });
      }
      const fromPrincipalId = parsedBody?.from_principal_id || null;
      const inboundRoutes = getActiveInboundRoutes(grant.principal_id);
      if (
        inboundRoutes.length === 0 ||
        (fromPrincipalId && !inboundRoutes.some((r) => r.from_principal_id === fromPrincipalId))
      ) {
        return sendJson(res, 403, { error: "relay_mailbox_route_forbidden", code: "relay_mailbox_route_forbidden" });
      }

      const afterSeq = Math.max(0, Math.floor(Number(parsedBody?.after_seq) || 0));
      const limit = Math.max(1, Math.min(100, Math.floor(Number(parsedBody?.limit) || 20)));
      const leaseMs = Math.max(1000, Math.min(300_000, Math.floor(Number(parsedBody?.lease_ms) || 30_000)));
      const waitMs = Math.max(0, Math.min(25_000, Math.floor(Number(parsedBody?.wait_ms) || 0)));
      const threadId = parsedBody?.thread_id || null;

      let result = claimMessagesTx({ grant, afterSeq, limit, leaseMs, threadId, fromPrincipalId });
      if (result.messages.length === 0 && waitMs > 0) {
        await new Promise((resolve) => {
          const timer = setTimeout(() => {
            pollWaiters.delete(waiter);
            resolve("timeout");
          }, waitMs);
          const waiter = {
            principalId: grant.principal_id,
            wake: (reason) => {
              clearTimeout(timer);
              resolve(reason);
            },
          };
          pollWaiters.add(waiter);
        });
        // Re-check grant & routes after wait.
        const freshGrant = db.prepare("SELECT * FROM grants WHERE grant_id = ?").get(grant.grant_id);
        if (!freshGrant || freshGrant.revoked_at) {
          return sendJson(res, 401, { error: "unauthorized", code: "unauthorized" });
        }
        const freshRoutes = getActiveInboundRoutes(grant.principal_id);
        if (
          freshRoutes.length === 0 ||
          (fromPrincipalId && !freshRoutes.some((r) => r.from_principal_id === fromPrincipalId))
        ) {
          return sendJson(res, 403, { error: "relay_mailbox_route_forbidden", code: "relay_mailbox_route_forbidden" });
        }
        result = claimMessagesTx({ grant, afterSeq, limit, leaseMs, threadId, fromPrincipalId });
      }
      return sendJson(res, 200, result);
    }

    if (pathname === kEndpoints.ack) {
      if (req.method !== "POST") return sendJson(res, 405, { error: "method_not_allowed", code: "method_not_allowed" });
      if (!grant.scopes.includes("mailbox:ack")) {
        return sendJson(res, 403, { error: "relay_mailbox_route_forbidden", code: "relay_mailbox_route_forbidden" });
      }
      const { message_id: messageId, lease_id: leaseId } = parsedBody || {};
      if (!messageId || !leaseId) {
        return sendJson(res, 400, { error: "invalid_request", code: "invalid_request" });
      }
      const outcome = runTx(() => {
        const msg = db.prepare("SELECT * FROM messages WHERE message_id = ?").get(messageId);
        if (!msg || msg.to_principal_id !== grant.principal_id) {
          return { status: 404, body: { error: "mailbox_not_found", code: "mailbox_not_found" } };
        }
        const route = getActiveRoute(msg.from_principal_id, grant.principal_id);
        if (!route) {
          return { status: 403, body: { error: "relay_mailbox_route_forbidden", code: "relay_mailbox_route_forbidden" } };
        }
        const nowIso = new Date().toISOString();
        if (msg.status === "purged" || msg.expires_at <= nowIso) {
          return { status: 410, body: { error: "mailbox_message_expired", code: "mailbox_message_expired" } };
        }
        if (msg.status === "acked" && msg.acked_lease_id === leaseId) {
          return {
            status: 200,
            body: {
              ok: true,
              message_id: msg.message_id,
              thread_id: msg.thread_id,
              lease_id: leaseId,
              status: "acked",
              already_acked: true,
              acked_at: msg.acked_at,
            },
          };
        }
        if (msg.status !== "leased" || msg.lease_id !== leaseId || !msg.lease_expires_at || msg.lease_expires_at <= nowIso) {
          return { status: 409, body: { error: "relay_mailbox_lease_conflict", code: "relay_mailbox_lease_conflict" } };
        }
        db.prepare(
          `UPDATE messages
           SET status = 'acked',
               lease_id = NULL,
               lease_expires_at = NULL,
               acked_at = ?,
               acked_by_grant_id = ?,
               acked_lease_id = ?
           WHERE message_id = ?`,
        ).run(nowIso, grant.grant_id, leaseId, messageId);
        return {
          status: 200,
          body: {
            ok: true,
            message_id: msg.message_id,
            thread_id: msg.thread_id,
            lease_id: leaseId,
            status: "acked",
            already_acked: false,
            acked_at: nowIso,
          },
        };
      });
      return sendJson(res, outcome.status, outcome.body);
    }

    if (pathname === kEndpoints.status) {
      if (req.method !== "GET") return sendJson(res, 405, { error: "method_not_allowed", code: "method_not_allowed" });
      if (!grant.scopes.includes("mailbox:status")) {
        return sendJson(res, 403, { error: "relay_mailbox_route_forbidden", code: "relay_mailbox_route_forbidden" });
      }
      const messageId = urlObj.searchParams.get("message_id");
      const threadId = urlObj.searchParams.get("thread_id");
      if (messageId) {
        const msg = db.prepare("SELECT * FROM messages WHERE message_id = ?").get(messageId);
        if (!msg || (msg.from_principal_id !== grant.principal_id && msg.to_principal_id !== grant.principal_id)) {
          return sendJson(res, 404, { error: "mailbox_not_found", code: "mailbox_not_found" });
        }
        return sendJson(res, 200, {
          ok: true,
          message: {
            message_id: msg.message_id,
            seq: msg.seq,
            thread_id: msg.thread_id,
            in_reply_to: msg.in_reply_to,
            from_principal_id: msg.from_principal_id,
            to_principal_id: msg.to_principal_id,
            content_mode: msg.content_mode,
            status: msg.status,
            delivery_count: msg.delivery_count,
            created_at: msg.created_at,
            last_leased_at: msg.last_leased_at,
            acked_at: msg.acked_at,
            expires_at: msg.expires_at,
          },
        });
      }
      if (threadId) {
        const th = db.prepare("SELECT * FROM threads WHERE thread_id = ?").get(threadId);
        if (!th || (th.participant_a !== grant.principal_id && th.participant_b !== grant.principal_id)) {
          return sendJson(res, 404, { error: "mailbox_not_found", code: "mailbox_not_found" });
        }
        const limit = Math.max(1, Math.min(200, Number(urlObj.searchParams.get("limit")) || 50));
        const msgs = db
          .prepare("SELECT * FROM messages WHERE thread_id = ? ORDER BY created_at ASC LIMIT ?")
          .all(threadId, limit)
          .map((m) => ({
            message_id: m.message_id,
            seq: m.seq,
            thread_id: m.thread_id,
            in_reply_to: m.in_reply_to,
            from_principal_id: m.from_principal_id,
            to_principal_id: m.to_principal_id,
            content_mode: m.content_mode,
            status: m.status,
            delivery_count: m.delivery_count,
            created_at: m.created_at,
            acked_at: m.acked_at,
          }));
        return sendJson(res, 200, {
          ok: true,
          thread: {
            thread_id: th.thread_id,
            participants: [th.participant_a, th.participant_b],
            message_count: msgs.length,
            created_at: th.created_at,
            updated_at: th.updated_at,
          },
          messages: msgs,
        });
      }
      const counts = db
        .prepare("SELECT status, COUNT(*) AS cnt FROM messages WHERE to_principal_id = ? GROUP BY status")
        .all(grant.principal_id);
      const map = Object.fromEntries(counts.map((c) => [c.status, Number(c.cnt)]));
      const seqRow = db.prepare("SELECT last_seq FROM sequences WHERE principal_id = ?").get(grant.principal_id);
      return sendJson(res, 200, {
        ok: true,
        principal_id: grant.principal_id,
        active_inbound_routes: getActiveInboundRoutes(grant.principal_id).map((r) => r.from_principal_id),
        active_outbound_routes: getActiveOutboundRoutes(grant.principal_id).map((r) => r.to_principal_id),
        queued_inbound_count: map.queued || 0,
        leased_inbound_count: map.leased || 0,
        acked_inbound_count: map.acked || 0,
        last_inbox_seq: Number(seqRow?.last_seq || 0),
        highest_acked_seq: computeHighestAckedSeq(grant.principal_id),
      });
    }

    if (pathname === kEndpoints.events) {
      if (req.method !== "GET") return sendJson(res, 405, { error: "method_not_allowed", code: "method_not_allowed" });
      if (!grant.scopes.includes("mailbox:poll")) {
        return sendJson(res, 403, { error: "relay_mailbox_route_forbidden", code: "relay_mailbox_route_forbidden" });
      }
      const fromPrincipalId = urlObj.searchParams.get("from_principal_id") || null;
      const threadId = urlObj.searchParams.get("thread_id") || null;
      const inboundRoutes = getActiveInboundRoutes(grant.principal_id);
      if (
        inboundRoutes.length === 0 ||
        (fromPrincipalId && !inboundRoutes.some((r) => r.from_principal_id === fromPrincipalId))
      ) {
        return sendJson(res, 403, { error: "relay_mailbox_route_forbidden", code: "relay_mailbox_route_forbidden" });
      }

      const lastEventIdHeader = req.headers["last-event-id"];
      const afterSeq =
        lastEventIdHeader !== undefined && /^\d+$/.test(String(lastEventIdHeader).trim())
          ? Number(String(lastEventIdHeader).trim())
          : Math.max(0, Math.floor(Number(urlObj.searchParams.get("after_seq")) || 0));

      res.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache, no-store, no-transform",
        "x-content-type-options": "nosniff",
        connection: "keep-alive",
      });
      res.flushHeaders?.();

      const clientEntry = {
        res,
        grantId: grant.grant_id,
        principalId: grant.principal_id,
        fromPrincipalId,
        threadId,
        watchedRouteIds: new Set(inboundRoutes.map((r) => r.route_id)),
        hbTimer: null,
      };
      sseClients.add(clientEntry);

      // Replay backlog after afterSeq.
      const backlog = db
        .prepare(
          `SELECT m.* FROM messages m
           JOIN routes r ON r.from_principal_id = m.from_principal_id AND r.to_principal_id = m.to_principal_id
           WHERE m.to_principal_id = ? AND m.seq > ? AND m.status IN ('queued', 'leased') AND r.revoked_at IS NULL
           ORDER BY m.seq ASC`,
        )
        .all(grant.principal_id, afterSeq);
      for (const row of backlog) {
        if (fromPrincipalId && row.from_principal_id !== fromPrincipalId) continue;
        if (threadId && row.thread_id !== threadId) continue;
        sendSseFrame(clientEntry, [
          `id: ${row.seq}`,
          "event: mailbox.message",
          `data: ${JSON.stringify({
            message_id: row.message_id,
            seq: row.seq,
            thread_id: row.thread_id,
            in_reply_to: row.in_reply_to,
            from_principal_id: row.from_principal_id,
            to_principal_id: row.to_principal_id,
            content_mode: row.content_mode,
            status: row.status,
            created_at: row.created_at,
            expires_at: row.expires_at,
          })}`,
        ]);
      }

      if (heartbeatMs > 0) {
        clientEntry.hbTimer = setInterval(() => {
          try {
            res.write(":heartbeat\n\n");
          } catch {
            // Closed.
          }
        }, heartbeatMs);
      }

      req.on("close", () => {
        sseClients.delete(clientEntry);
        if (clientEntry.hbTimer) clearInterval(clientEntry.hbTimer);
      });
      return;
    }

    return sendJson(res, 404, { error: "not_found", code: "not_found" });
  };

  const start = async (port = 0) => {
    server = http.createServer((req, res) => {
      handleRequest(req, res).catch((err) => {
        if (!res.headersSent) {
          sendJson(res, 500, { error: "internal_error", code: "internal_error", message: err.message });
        }
      });
    });
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, "127.0.0.1", resolve);
    });
    const addr = server.address();
    baseUrl = `http://127.0.0.1:${addr.port}`;
    return { baseUrl, port: addr.port };
  };

  const stop = async () => {
    for (const t of pendingWebhookTimers) clearTimeout(t);
    pendingWebhookTimers.clear();
    for (const c of Array.from(sseClients)) {
      if (c.hbTimer) clearInterval(c.hbTimer);
      try {
        c.res.destroy();
      } catch {
        // Ignore.
      }
      sseClients.delete(c);
    }
    for (const w of Array.from(pollWaiters)) {
      w.wake("shutdown");
      pollWaiters.delete(w);
    }
    if (server) {
      await new Promise((resolve) => server.close(() => resolve()));
      server = null;
    }
    db.close();
  };

  const createGrant = ({
    grantId = `gr_${crypto.randomBytes(16).toString("hex")}`,
    principalId,
    role = "peer",
    scopes = role === "peer" ? [...kPeerScopes] : [],
    ed25519Pubkey = null,
    x25519Pubkey = null,
    bearerToken = null,
  }) => {
    db.prepare(
      `INSERT INTO grants (grant_id, principal_id, role, scopes_json, ed25519_pubkey_b64url, x25519_pubkey_b64url, bearer_token)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(grantId, principalId, role, JSON.stringify(scopes), ed25519Pubkey, x25519Pubkey, bearerToken);
    return { grantId, principalId, role, scopes, ed25519Pubkey, x25519Pubkey, bearerToken };
  };

  const createRoute = ({
    fromPrincipalId,
    toPrincipalId,
    requireE2ee: routeRequireE2ee = false,
    allowedThreadPrefix = null,
    retentionSeconds = null,
  }) => {
    const routeId = `rt_${crypto.randomBytes(16).toString("hex")}`;
    db.prepare(
      `INSERT INTO routes (route_id, from_principal_id, to_principal_id, require_e2ee, allowed_thread_prefix, retention_seconds, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      routeId,
      fromPrincipalId,
      toPrincipalId,
      routeRequireE2ee ? 1 : 0,
      allowedThreadPrefix,
      retentionSeconds,
      new Date().toISOString(),
    );
    return { routeId, fromPrincipalId, toPrincipalId };
  };

  const createWebhook = ({ grantId, principalId, url, secret, events = ["mailbox.message.received"] }) => {
    const webhookId = `wh_${crypto.randomBytes(12).toString("hex")}`;
    db.prepare(
      "INSERT INTO webhooks (webhook_id, grant_id, principal_id, url, secret, events_json) VALUES (?, ?, ?, ?, ?, ?)",
    ).run(webhookId, grantId, principalId, url, secret, JSON.stringify(events));
    return { webhookId };
  };

  const revokeGrant = (grantId) => {
    const nowIso = new Date().toISOString();
    const grant = db.prepare("SELECT * FROM grants WHERE grant_id = ?").get(grantId);
    if (!grant) return;
    runTx(() => {
      db.prepare("UPDATE grants SET revoked_at = ? WHERE grant_id = ?").run(nowIso, grantId);
      db.prepare("UPDATE webhooks SET disabled_at = ? WHERE grant_id = ?").run(nowIso, grantId);
      db.prepare(
        "UPDATE webhook_deliveries SET status = 'dlq', last_error = 'grant_revoked' WHERE grant_id = ? AND status = 'pending'",
      ).run(grantId);
    });
    for (const c of Array.from(sseClients)) {
      if (c.grantId === grantId) {
        closeSseRevoked(c, { reason: "grant_revoked" });
      }
    }
    notifyPollWaiters(grant.principal_id, "grant_revoked");
  };

  const revokeRoute = (routeId) => {
    const nowIso = new Date().toISOString();
    const route = db.prepare("SELECT * FROM routes WHERE route_id = ?").get(routeId);
    if (!route) return;
    runTx(() => {
      db.prepare("UPDATE routes SET revoked_at = ? WHERE route_id = ?").run(nowIso, routeId);
      db.prepare(
        `UPDATE webhook_deliveries
         SET status = 'dlq', last_error = 'route_revoked'
         WHERE from_principal_id = ? AND to_principal_id = ? AND status = 'pending'`,
      ).run(route.from_principal_id, route.to_principal_id);
    });
    for (const c of Array.from(sseClients)) {
      if (c.watchedRouteIds.has(routeId)) {
        closeSseRevoked(c, {
          reason: "route_revoked",
          route_id: routeId,
          from_principal_id: route.from_principal_id,
        });
      }
    }
    notifyPollWaiters(route.to_principal_id, "route_revoked");
  };

  const setRequireE2ee = (enabled) => {
    serverRequireE2ee = Boolean(enabled);
  };

  const setWebhookDispatchDelayMs = (ms) => {
    webhookDelay = Number(ms) || 0;
  };

  const getMessageRow = (messageId) =>
    db.prepare("SELECT * FROM messages WHERE message_id = ?").get(messageId) || null;

  const getMessageCount = () => Number(db.prepare("SELECT COUNT(*) AS cnt FROM messages").get().cnt);

  const getWebhookDeliveries = () => db.prepare("SELECT * FROM webhook_deliveries").all();

  const expireAllLeases = () => {
    const past = new Date(Date.now() - 5_000).toISOString();
    db.prepare("UPDATE messages SET lease_expires_at = ? WHERE status = 'leased'").run(past);
  };

  return {
    start,
    stop,
    get baseUrl() {
      return baseUrl;
    },
    createGrant,
    createRoute,
    createWebhook,
    revokeGrant,
    revokeRoute,
    setRequireE2ee,
    setWebhookDispatchDelayMs,
    getMessageRow,
    getMessageCount,
    getWebhookDeliveries,
    expireAllLeases,
  };
};

module.exports = {
  createMailboxTestServer,
};
