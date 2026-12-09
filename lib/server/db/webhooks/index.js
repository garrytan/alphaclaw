const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { DatabaseSync } = require("node:sqlite");
const { applyOperationalPragmas } = require("../pragmas");
const { createSchema } = require("./schema");

let db = null;
let pruneTimer = null;

const kDefaultRequestLimit = 50;
const kMaxRequestLimit = 200;
const kPruneIntervalMs = 12 * 60 * 60 * 1000;
const kHealthSummaryWindow = 25;
// Per-hook retention (fix wave F155): age-only pruning (boot + 12h timer) let a
// chatty hook grow the table without bound, and the summary query ranks the
// whole table synchronously on every 15s list poll. Trim on insert so the
// table stays ≤ kMaxRequestsPerHook rows per hook; the age prune still runs.
const kMaxRequestsPerHook = 500;
// Global retention (GST-1743): the hook name is the caller's first path
// segment, so per-hook trimming alone never bounds rows spread over random
// names. Keep at most this many rows across every hook, oldest first.
const kMaxRequestsTotal = 2500;
// Per-hook floor (ALPH-71): without it, six or more busy hooks filled the
// global cap and evicted a quiet hook's every row, so its health badge went
// blank. Rows beyond each hook's newest kHealthSummaryWindow go first; the
// absolute cap still holds when the floors alone exceed it (100+ hooks).
const kMinRequestsPerHook = kHealthSummaryWindow;

const ensureDb = () => {
  if (!db) throw new Error("Webhooks DB not initialized");
  return db;
};

const closeWebhooksDb = () => {
  if (pruneTimer) {
    clearInterval(pruneTimer);
    pruneTimer = null;
  }
  if (!db) return;
  const database = db;
  db = null;
  database.close();
};

const initWebhooksDb = ({ rootDir, pruneDays = 30 }) => {
  closeWebhooksDb();
  const dbDir = path.join(rootDir, "db");
  fs.mkdirSync(dbDir, { recursive: true });
  const dbPath = path.join(dbDir, "webhooks.db");
  db = new DatabaseSync(dbPath);
  // WAL keeps readers unblocked during writes; NORMAL sync is the standard
  // WAL pairing (durable enough for operational telemetry, far fewer fsyncs).
  applyOperationalPragmas(db);
  createSchema(db);
  scrubLegacyRequestBodies(db);
  pruneOldEntries(pruneDays);
  trimToGlobalCap(db);
  pruneTimer = setInterval(() => {
    try {
      pruneOldEntries(pruneDays);
    } catch (err) {
      console.error("[webhooks-db] prune error:", err.message);
    }
  }, kPruneIntervalMs);
  if (typeof pruneTimer.unref === "function") pruneTimer.unref();
  return { path: dbPath };
};

const parseJsonText = (value) => {
  if (typeof value !== "string" || !value) return null;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
};

const generateOauthCallbackId = () => crypto.randomBytes(16).toString("hex");

const toOauthCallbackModel = (row) => {
  if (!row) return null;
  return {
    callbackId: String(row.callback_id || ""),
    hookName: String(row.hook_name || ""),
    createdAt: row.created_at || null,
    rotatedAt: row.rotated_at || null,
    lastUsedAt: row.last_used_at || null,
    ownerConfirmedAt: row.owner_confirmed_at || null,
  };
};

const kFixedGatewayDiagnosticLabels = Object.freeze([
  "[NOT DURABLY ACCEPTED]",
  "[UPSTREAM ABORTED]",
  "[UPSTREAM ERROR]",
  "[GATEWAY ERROR]",
]);

const kSafeLocalDiagnosticPrefixes = Object.freeze([
  "AlphaClaw refused ",
  "gateway did not answer within ",
  "client closed the connection ",
]);

const extractSafeGatewayDiagnostic = (value) => {
  const text = String(value || "").trim();
  if (!text) return "";
  for (const label of kFixedGatewayDiagnosticLabels) {
    if (text.startsWith(label)) return label;
  }
  if (kSafeLocalDiagnosticPrefixes.some((prefix) => text.startsWith(prefix))) {
    return text.slice(0, 256).trimEnd();
  }
  return "";
};

const kDirtyGatewayBodyWhereSql = `(
  gateway_body IS NOT NULL
  AND gateway_body != ''
  AND gateway_body NOT IN (
    '[NOT DURABLY ACCEPTED]',
    '[UPSTREAM ABORTED]',
    '[UPSTREAM ERROR]',
    '[GATEWAY ERROR]'
  )
  AND NOT (
    (
      instr(gateway_body, 'AlphaClaw refused ') = 1
      OR instr(gateway_body, 'gateway did not answer within ') = 1
      OR instr(gateway_body, 'client closed the connection ') = 1
    )
    AND gateway_body = trim(gateway_body)
    AND length(gateway_body) <= 256
  )
)`;

// Clear raw request/response bodies left in webhooks.db by earlier versions
// in pure SQL (no multi-MB row buffering in JS) while preserving schema
// columns and fixed operational diagnostics.
const scrubLegacyRequestBodies = (database) => {
  const hasDirtyPayload = Boolean(
    database
      .prepare(
        "SELECT 1 AS found FROM webhook_requests WHERE (payload IS NOT NULL AND payload != '') OR payload_truncated != 0 LIMIT 1",
      )
      .get(),
  );
  const hasDirtyGateway = Boolean(
    database
      .prepare(`SELECT 1 AS found FROM webhook_requests WHERE ${kDirtyGatewayBodyWhereSql} LIMIT 1`)
      .get(),
  );
  if (!hasDirtyPayload && !hasDirtyGateway) return;
  database.exec("PRAGMA secure_delete = ON");
  database.exec("BEGIN");
  try {
    if (hasDirtyPayload) {
      database.exec(
        "UPDATE webhook_requests SET payload = '', payload_truncated = 0 WHERE (payload IS NOT NULL AND payload != '') OR payload_truncated != 0",
      );
    }
    if (hasDirtyGateway) {
      database.exec(`
        UPDATE webhook_requests
        SET gateway_body = CASE
          WHEN instr(trim(gateway_body), '[NOT DURABLY ACCEPTED]') = 1 THEN '[NOT DURABLY ACCEPTED]'
          WHEN instr(trim(gateway_body), '[UPSTREAM ABORTED]') = 1 THEN '[UPSTREAM ABORTED]'
          WHEN instr(trim(gateway_body), '[UPSTREAM ERROR]') = 1 THEN '[UPSTREAM ERROR]'
          WHEN instr(trim(gateway_body), '[GATEWAY ERROR]') = 1 THEN '[GATEWAY ERROR]'
          WHEN instr(trim(gateway_body), 'AlphaClaw refused ') = 1 THEN rtrim(substr(trim(gateway_body), 1, 256))
          WHEN instr(trim(gateway_body), 'gateway did not answer within ') = 1 THEN rtrim(substr(trim(gateway_body), 1, 256))
          WHEN instr(trim(gateway_body), 'client closed the connection ') = 1 THEN rtrim(substr(trim(gateway_body), 1, 256))
          ELSE ''
        END
        WHERE ${kDirtyGatewayBodyWhereSql}
      `);
    }
    database.exec("COMMIT");
  } catch (err) {
    try {
      database.exec("ROLLBACK");
    } catch {}
    throw err;
  } finally {
    try {
      database.exec("PRAGMA secure_delete = OFF");
    } catch {}
  }
  try {
    database.exec("VACUUM");
  } catch (err) {
    console.warn("[webhooks-db] post-scrub vacuum failed:", err?.message || err);
  }
  try {
    database.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  } catch (err) {
    console.warn("[webhooks-db] post-scrub wal_checkpoint failed:", err?.message || err);
  }
};

const toRequestModel = (row) => {
  if (!row) return null;
  const diagnosticNote = extractSafeGatewayDiagnostic(row.gateway_body);
  return {
    id: row.id,
    hookName: row.hook_name,
    method: row.method || "",
    headers: parseJsonText(row.headers) || {},
    payloadSize: Number(row.payload_size || 0),
    sourceIp: row.source_ip || "",
    gatewayStatus: row.gateway_status == null ? null : Number(row.gateway_status),
    notDurablyAccepted: diagnosticNote === "[NOT DURABLY ACCEPTED]",
    diagnosticNote,
    authMethod: row.auth_method || null,
    authKey: row.auth_key == null ? null : Number(row.auth_key),
    gatewayMs: row.gateway_ms == null ? null : Number(row.gateway_ms),
    createdAt: row.created_at,
    status:
      row.gateway_status >= 200 && row.gateway_status < 300 ? "success" : "error",
  };
};

const insertRequest = ({
  hookName,
  method,
  headers,
  payloadSize,
  sourceIp,
  gatewayStatus,
  gatewayBody,
  authMethod = null,
  authKey = null,
  gatewayMs = null,
}) => {
  const database = ensureDb();
  const stmt = database.prepare(`
    INSERT INTO webhook_requests (
      hook_name,
      method,
      headers,
      payload,
      payload_truncated,
      payload_size,
      source_ip,
      gateway_status,
      gateway_body,
      auth_method,
      auth_key,
      gateway_ms
    ) VALUES (
      $hook_name,
      $method,
      $headers,
      $payload,
      $payload_truncated,
      $payload_size,
      $source_ip,
      $gateway_status,
      $gateway_body,
      $auth_method,
      $auth_key,
      $gateway_ms
    )
  `);
  const info = stmt.run({
    $hook_name: hookName,
    $method: method || "",
    $headers: JSON.stringify(headers || {}),
    $payload: "",
    $payload_truncated: 0,
    $payload_size: Number(payloadSize || 0),
    $source_ip: sourceIp || "",
    $gateway_status:
      Number.isFinite(Number(gatewayStatus)) ? Number(gatewayStatus) : null,
    $gateway_body: extractSafeGatewayDiagnostic(gatewayBody),
    $auth_method: authMethod ? String(authMethod).slice(0, 64) : null,
    $auth_key: Number.isInteger(authKey) && authKey > 0 ? authKey : null,
    $gateway_ms: Number.isFinite(Number(gatewayMs)) && gatewayMs !== null ? Math.round(Number(gatewayMs)) : null,
  });
  database
    .prepare(`
      DELETE FROM webhook_requests
      WHERE hook_name = $hook_name
        AND id NOT IN (
          SELECT id FROM webhook_requests
          WHERE hook_name = $hook_name
          ORDER BY created_at DESC, id DESC
          LIMIT $keep
        )
    `)
    .run({ $hook_name: hookName, $keep: kMaxRequestsPerHook });
  trimToGlobalCap(database);
  return Number(info.lastInsertRowid || 0);
};

// Runs at open as well as on insert, so a table left over the cap by an older
// version is trimmed at boot rather than inside the first delivery.
const trimToGlobalCap = (database) => {
  const { count } = database.prepare("SELECT COUNT(*) AS count FROM webhook_requests").get();
  const excess = Number(count) - kMaxRequestsTotal;
  if (excess <= 0) return;
  database
    .prepare(`
      DELETE FROM webhook_requests
      WHERE id IN (
        SELECT id FROM (
          SELECT id, ROW_NUMBER() OVER (PARTITION BY hook_name ORDER BY id DESC) AS rank
          FROM webhook_requests
        )
        WHERE rank > $floor
        ORDER BY id ASC
        LIMIT $excess
      )
    `)
    .run({ $floor: kMinRequestsPerHook, $excess: excess });
  database
    .prepare(`
      DELETE FROM webhook_requests
      WHERE id <= (
        SELECT id FROM webhook_requests
        ORDER BY id DESC
        LIMIT 1 OFFSET $keep
      )
    `)
    .run({ $keep: kMaxRequestsTotal });
};

const resolveStatusWhereClause = (status) => {
  if (status === "success") return "AND gateway_status >= 200 AND gateway_status < 300";
  if (status === "error")
    return "AND (gateway_status IS NULL OR gateway_status < 200 OR gateway_status >= 300)";
  return "";
};

const getRequests = (hookName, { limit, offset, status = "all" } = {}) => {
  const database = ensureDb();
  const safeLimit = Math.max(
    1,
    Math.min(Number.parseInt(String(limit || kDefaultRequestLimit), 10) || kDefaultRequestLimit, kMaxRequestLimit),
  );
  const safeOffset = Math.max(0, Number.parseInt(String(offset || 0), 10) || 0);
  const statusClause = resolveStatusWhereClause(status);
  const rows = database
    .prepare(`
      SELECT
        id,
        hook_name,
        method,
        headers,
        payload,
        payload_truncated,
        payload_size,
        source_ip,
        gateway_status,
        gateway_body,
        auth_method,
        auth_key,
        gateway_ms,
        created_at
      FROM webhook_requests
      WHERE hook_name = $hook_name
      ${statusClause}
      ORDER BY created_at DESC
      LIMIT $limit
      OFFSET $offset
    `)
    .all({
      $hook_name: hookName,
      $limit: safeLimit,
      $offset: safeOffset,
    });
  return rows.map(toRequestModel);
};

// Whether the log holds any delivery the gateway accepted for this hook. The
// log is capped and pruned, so "no" means unknown, never "never used".
const hasAcceptedRequest = (hookName) => {
  const database = ensureDb();
  const row = database
    .prepare(`
      SELECT 1 AS found FROM webhook_requests
      WHERE hook_name = $hook_name
        AND gateway_status >= 200 AND gateway_status < 300
      LIMIT 1
    `)
    .get({ $hook_name: hookName });
  return !!row;
};

const getRequestById = (hookName, id) => {
  const database = ensureDb();
  const row = database
    .prepare(`
      SELECT
        id,
        hook_name,
        method,
        headers,
        payload,
        payload_truncated,
        payload_size,
        source_ip,
        gateway_status,
        gateway_body,
        auth_method,
        auth_key,
        gateway_ms,
        created_at
      FROM webhook_requests
      WHERE hook_name = $hook_name
        AND id = $id
      LIMIT 1
    `)
    .get({
      $hook_name: hookName,
      $id: Number.parseInt(String(id || 0), 10) || 0,
    });
  return toRequestModel(row);
};

const getHookSummaries = () => {
  const database = ensureDb();
  const rows = database
    .prepare(`
      WITH ranked_requests AS (
        SELECT
          hook_name,
          created_at,
          gateway_status,
          ROW_NUMBER() OVER (
            PARTITION BY hook_name
            ORDER BY created_at DESC, id DESC
          ) AS row_num
        FROM webhook_requests
      ),
      overall_counts AS (
        SELECT
          hook_name,
          MAX(created_at) AS last_received,
          COUNT(*) AS total_count,
          SUM(CASE WHEN gateway_status >= 200 AND gateway_status < 300 THEN 1 ELSE 0 END) AS success_count,
          SUM(CASE WHEN gateway_status IS NULL OR gateway_status < 200 OR gateway_status >= 300 THEN 1 ELSE 0 END) AS error_count
        FROM webhook_requests
        GROUP BY hook_name
      ),
      recent_counts AS (
        SELECT
          hook_name,
          COUNT(*) AS recent_total_count,
          SUM(CASE WHEN gateway_status >= 200 AND gateway_status < 300 THEN 1 ELSE 0 END) AS recent_success_count,
          SUM(CASE WHEN gateway_status IS NULL OR gateway_status < 200 OR gateway_status >= 300 THEN 1 ELSE 0 END) AS recent_error_count
        FROM ranked_requests
        WHERE row_num <= $health_window
        GROUP BY hook_name
      )
      SELECT
        overall_counts.hook_name,
        overall_counts.last_received,
        overall_counts.total_count,
        overall_counts.success_count,
        overall_counts.error_count,
        COALESCE(recent_counts.recent_total_count, 0) AS recent_total_count,
        COALESCE(recent_counts.recent_success_count, 0) AS recent_success_count,
        COALESCE(recent_counts.recent_error_count, 0) AS recent_error_count
      FROM overall_counts
      LEFT JOIN recent_counts
        ON recent_counts.hook_name = overall_counts.hook_name
    `)
    .all({ $health_window: kHealthSummaryWindow });
  return rows.map((row) => ({
    hookName: row.hook_name,
    lastReceived: row.last_received || null,
    totalCount: Number(row.total_count || 0),
    successCount: Number(row.success_count || 0),
    errorCount: Number(row.error_count || 0),
    recentTotalCount: Number(row.recent_total_count || 0),
    recentSuccessCount: Number(row.recent_success_count || 0),
    recentErrorCount: Number(row.recent_error_count || 0),
    healthWindowSize: kHealthSummaryWindow,
  }));
};

const deleteRequestsByHook = (hookName) => {
  const database = ensureDb();
  const result = database
    .prepare(`
      DELETE FROM webhook_requests
      WHERE hook_name = $hook_name
    `)
    .run({
      $hook_name: String(hookName || ""),
    });
  return Number(result.changes || 0);
};

// ownerConfirmed: a person made this alias while its hook verifies its sender
// (GST-2134 PR 3); only such an alias delivers to a hook off the shared token.
const createOauthCallback = ({ hookName, ownerConfirmed = false }) => {
  const database = ensureDb();
  const normalizedHookName = String(hookName || "").trim();
  if (!normalizedHookName) throw new Error("hookName is required");
  const callbackId = generateOauthCallbackId();
  database
    .prepare(`
      INSERT INTO oauth_callbacks (
        callback_id,
        hook_name,
        owner_confirmed_at
      ) VALUES (
        $callback_id,
        $hook_name,
        CASE WHEN $owner_confirmed = 1 THEN strftime('%Y-%m-%dT%H:%M:%fZ','now') ELSE NULL END
      )
    `)
    .run({
      $callback_id: callbackId,
      $hook_name: normalizedHookName,
      $owner_confirmed: ownerConfirmed ? 1 : 0,
    });
  const inserted = database
    .prepare(`
      SELECT
        callback_id,
        hook_name,
        created_at,
        rotated_at,
        last_used_at,
        owner_confirmed_at
      FROM oauth_callbacks
      WHERE callback_id = $callback_id
      LIMIT 1
    `)
    .get({ $callback_id: callbackId });
  return toOauthCallbackModel(inserted);
};

const getOauthCallbackByHook = (hookName) => {
  const database = ensureDb();
  const normalizedHookName = String(hookName || "").trim();
  if (!normalizedHookName) return null;
  const row = database
    .prepare(`
      SELECT
        callback_id,
        hook_name,
        created_at,
        rotated_at,
        last_used_at,
        owner_confirmed_at
      FROM oauth_callbacks
      WHERE hook_name = $hook_name
      LIMIT 1
    `)
    .get({ $hook_name: normalizedHookName });
  return toOauthCallbackModel(row);
};

const getOauthCallbackById = (callbackId) => {
  const database = ensureDb();
  const normalizedCallbackId = String(callbackId || "").trim();
  if (!normalizedCallbackId) return null;
  const row = database
    .prepare(`
      SELECT
        callback_id,
        hook_name,
        created_at,
        rotated_at,
        last_used_at,
        owner_confirmed_at
      FROM oauth_callbacks
      WHERE callback_id = $callback_id
      LIMIT 1
    `)
    .get({ $callback_id: normalizedCallbackId });
  return toOauthCallbackModel(row);
};

const rotateOauthCallback = (hookName, { ownerConfirmed = false } = {}) => {
  const database = ensureDb();
  const normalizedHookName = String(hookName || "").trim();
  if (!normalizedHookName) throw new Error("hookName is required");
  const existing = getOauthCallbackByHook(normalizedHookName);
  if (!existing) throw new Error("OAuth callback not found");
  const nextCallbackId = generateOauthCallbackId();
  database
    .prepare(`
      UPDATE oauth_callbacks
      SET
        callback_id = $callback_id,
        rotated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now'),
        owner_confirmed_at = CASE WHEN $owner_confirmed = 1 THEN strftime('%Y-%m-%dT%H:%M:%fZ','now') ELSE NULL END
      WHERE hook_name = $hook_name
    `)
    .run({
      $callback_id: nextCallbackId,
      $hook_name: normalizedHookName,
      $owner_confirmed: ownerConfirmed ? 1 : 0,
    });
  return getOauthCallbackById(nextCallbackId);
};

const deleteOauthCallback = (hookName) => {
  const database = ensureDb();
  const normalizedHookName = String(hookName || "").trim();
  if (!normalizedHookName) return 0;
  const result = database
    .prepare(`
      DELETE FROM oauth_callbacks
      WHERE hook_name = $hook_name
    `)
    .run({ $hook_name: normalizedHookName });
  return Number(result.changes || 0);
};

// The hook went back to the shared token: a person's confirmation no longer
// holds, because the agent could read the alias while the hook was on it.
// It runs before the new secret and policy, which are fsynced, so it is
// synced too: a power loss must not keep the new mode and lose the clear.
const clearOauthCallbackConfirmation = (hookName) => {
  const database = ensureDb();
  const normalizedHookName = String(hookName || "").trim();
  if (!normalizedHookName) return 0;
  database.exec("PRAGMA synchronous=FULL;");
  try {
    const result = database
      .prepare(`
        UPDATE oauth_callbacks
        SET owner_confirmed_at = NULL
        WHERE hook_name = $hook_name
      `)
      .run({ $hook_name: normalizedHookName });
    return Number(result.changes || 0);
  } finally {
    database.exec("PRAGMA synchronous=NORMAL;");
  }
};

const markOauthCallbackUsed = (callbackId) => {
  const database = ensureDb();
  const normalizedCallbackId = String(callbackId || "").trim();
  if (!normalizedCallbackId) return 0;
  const result = database
    .prepare(`
      UPDATE oauth_callbacks
      SET last_used_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
      WHERE callback_id = $callback_id
    `)
    .run({ $callback_id: normalizedCallbackId });
  return Number(result.changes || 0);
};

// Signed-delivery replay keys (GST-2134 PR 2). A key is written only after the
// gateway answered 2xx; expired keys of the hook are pruned on each insert and
// the hook keeps at most kMaxReplayKeysPerHook, oldest expiry first.
const kMaxReplayKeysPerHook = 50_000;

const hasReplayKey = (hookName, replayKey, nowMs = Date.now()) => {
  const database = ensureDb();
  const row = database
    .prepare("SELECT 1 AS found FROM hook_replay WHERE hook_name = $hook_name AND replay_key = $replay_key AND expires_at > $now")
    .get({ $hook_name: String(hookName || ""), $replay_key: String(replayKey || ""), $now: nowMs });
  return !!row;
};

const recordReplayKey = (hookName, replayKey, expiresAtMs, nowMs = Date.now()) => {
  const database = ensureDb();
  const hook = String(hookName || "");
  database.prepare("DELETE FROM hook_replay WHERE hook_name = $hook_name AND expires_at <= $now").run({ $hook_name: hook, $now: nowMs });
  database
    .prepare(
      "INSERT INTO hook_replay (hook_name, replay_key, expires_at) VALUES ($hook_name, $replay_key, $expires_at) " +
        "ON CONFLICT(hook_name, replay_key) DO UPDATE SET expires_at = MAX(expires_at, excluded.expires_at)",
    )
    .run({ $hook_name: hook, $replay_key: String(replayKey || ""), $expires_at: Math.round(expiresAtMs) });
  database
    .prepare(
      "DELETE FROM hook_replay WHERE hook_name = $hook_name AND replay_key IN (" +
        "SELECT replay_key FROM hook_replay WHERE hook_name = $hook_name ORDER BY expires_at DESC LIMIT -1 OFFSET $keep)",
    )
    .run({ $hook_name: hook, $keep: kMaxReplayKeysPerHook });
};

const deleteReplayKeysByHook = (hookName) => {
  const database = ensureDb();
  const result = database.prepare("DELETE FROM hook_replay WHERE hook_name = $hook_name").run({ $hook_name: String(hookName || "") });
  return Number(result.changes || 0);
};

// How the hook's logged deliveries (at most kMaxRequestsPerHook) were
// authenticated: { signed, shared_token, per_hook_token, rejected, ... }.
const countAuthMethods = (hookName) => {
  const database = ensureDb();
  const rows = database
    .prepare(
      "SELECT CASE WHEN auth_method LIKE 'rejected:%' THEN 'rejected' ELSE COALESCE(auth_method, 'unknown') END AS kind, COUNT(*) AS count " +
        "FROM webhook_requests WHERE hook_name = $hook_name GROUP BY kind",
    )
    .all({ $hook_name: String(hookName || "") });
  const counts = {};
  for (const row of rows) counts[row.kind] = Number(row.count || 0);
  return counts;
};

// Fix probes (GST-3436): one hook's deliveries since sinceIso, classed by how
// AlphaClaw authenticated them. rejected:* rows are deliveries AlphaClaw
// refused and count on their own, never as unsigned or failed. Also the
// hook's retained row count and oldest row, so the caller can tell whether
// retention trimmed the window. Counts only.
const summarizeHookDeliveries = ({ hookName, sinceIso }) => {
  const database = ensureDb();
  const row = database
    .prepare(
      "SELECT " +
        "COALESCE(SUM(CASE WHEN created_at >= $since AND auth_method = 'signed' AND gateway_status >= 200 AND gateway_status < 300 THEN 1 ELSE 0 END), 0) AS signed2xx, " +
        "COALESCE(SUM(CASE WHEN created_at >= $since AND COALESCE(auth_method, '') NOT LIKE 'rejected:%' AND COALESCE(auth_method, '') != 'signed' AND gateway_status >= 200 AND gateway_status < 300 THEN 1 ELSE 0 END), 0) AS admittedUnsigned, " +
        "COALESCE(SUM(CASE WHEN created_at >= $since AND auth_method LIKE 'rejected:%' THEN 1 ELSE 0 END), 0) AS rejected, " +
        "COALESCE(SUM(CASE WHEN created_at >= $since AND COALESCE(auth_method, '') NOT LIKE 'rejected:%' AND (gateway_status IS NULL OR gateway_status < 200 OR gateway_status >= 300) THEN 1 ELSE 0 END), 0) AS failed, " +
        "COUNT(*) AS rowCount, MIN(created_at) AS oldestAt, (SELECT MIN(created_at) FROM webhook_requests) AS globalOldestAt " +
        "FROM webhook_requests WHERE hook_name = $hook_name",
    )
    .get({ $hook_name: String(hookName || ""), $since: String(sinceIso || "") });
  return {
    signed2xx: Number(row?.signed2xx || 0),
    admittedUnsigned: Number(row?.admittedUnsigned || 0),
    rejected: Number(row?.rejected || 0),
    failed: Number(row?.failed || 0),
    rowCount: Number(row?.rowCount || 0),
    oldestAt: row?.oldestAt || null,
    globalOldestAt: row?.globalOldestAt || null,
  };
};

const pruneOldEntries = (days = 30) => {
  const database = ensureDb();
  const safeDays = Math.max(1, Number.parseInt(String(days || 30), 10) || 30);
  const modifier = `-${safeDays} days`;
  const result = database
    .prepare(`
      DELETE FROM webhook_requests
      WHERE created_at < strftime('%Y-%m-%dT%H:%M:%fZ', 'now', $modifier)
    `)
    .run({ $modifier: modifier });
  return Number(result.changes || 0);
};

module.exports = {
  kMaxRequestsPerHook,
  kMaxRequestsTotal,
  kMaxReplayKeysPerHook,
  initWebhooksDb,
  closeWebhooksDb,
  insertRequest,
  getRequests,
  getRequestById,
  hasAcceptedRequest,
  getHookSummaries,
  deleteRequestsByHook,
  createOauthCallback,
  getOauthCallbackByHook,
  getOauthCallbackById,
  rotateOauthCallback,
  deleteOauthCallback,
  markOauthCallbackUsed,
  pruneOldEntries,
  hasReplayKey,
  recordReplayKey,
  deleteReplayKeysByHook,
  clearOauthCallbackConfirmation,
  countAuthMethods,
  summarizeHookDeliveries,
};
