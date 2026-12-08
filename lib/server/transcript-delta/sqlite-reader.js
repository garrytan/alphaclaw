"use strict";

const { DatabaseSync } = require("node:sqlite");
const zlib = require("node:zlib");
const {
  kAllowedTables,
  kSqliteBusyTimeoutMs,
  kMaxZstdEventBytes,
  kMaxBrotliEventBytes,
} = require("./constants");
const { loadColdArchiveEvents } = require("./cold-storage");

const kAllowedTableSet = new Set(kAllowedTables);
const kForbiddenSqlPattern =
  /\b(?:INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|REPLACE|ATTACH|DETACH|VACUUM|REINDEX|PRAGMA)\b|--|\/\*/i;
const kTableRefPattern = /\b(?:FROM|JOIN)\s+["'`]?([A-Za-z_][A-Za-z0-9_]*)["'`]?/gi;

const utf8Decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

class SqliteAllowlistError extends Error {
  constructor(message) {
    super(message);
    this.name = "SqliteAllowlistError";
    this.code = "trace_sql_allowlist_violation";
  }
}

class SqlitePayloadDecodeError extends Error {
  constructor(message, code = "archive_decode_error") {
    super(message);
    this.name = "SqlitePayloadDecodeError";
    this.code = code;
  }
}

const isSqliteBusyError = (err) => {
  if (!err) return false;
  if (err.errcode === 5 || err.errcode === 6) return true;
  const msg = String(err.message || "");
  return /database is locked|database is busy|SQLITE_BUSY|SQLITE_LOCKED/i.test(msg);
};

const assertAllowedSql = (sql) => {
  const text = String(sql || "").trim();
  if (!text) {
    throw new SqliteAllowlistError("Empty SQL query rejected.");
  }
  if (text.includes(";")) {
    throw new SqliteAllowlistError("Multi-statement SQL rejected.");
  }
  if (!/^SELECT\b/i.test(text)) {
    throw new SqliteAllowlistError("Only SELECT queries are permitted.");
  }
  if (kForbiddenSqlPattern.test(text)) {
    throw new SqliteAllowlistError("Forbidden SQL keyword or comment rejected.");
  }
  kTableRefPattern.lastIndex = 0;
  let match;
  let count = 0;
  while ((match = kTableRefPattern.exec(text)) !== null) {
    const tableName = match[1].toLowerCase();
    count += 1;
    if (!kAllowedTableSet.has(tableName)) {
      throw new SqliteAllowlistError(
        "Table not in strict 7-table allowlist: " + tableName,
      );
    }
  }
  if (count === 0) {
    throw new SqliteAllowlistError("Query must reference an allowlisted table.");
  }
  return text;
};

const prepareAllowed = (db, sql) => db.prepare(assertAllowedSql(sql));

const decodeTranscriptEventRow = (row, { coldArchiveState, loadCold }) => {
  if (typeof row.event_json === "string" && row.event_json.length > 0) {
    return { kind: "ok", jsonText: row.event_json, cold: false };
  }
  if (row.event_zstd !== null && row.event_zstd !== undefined) {
    const blob = row.event_zstd instanceof Uint8Array ? row.event_zstd : Buffer.from(row.event_zstd);
    if (blob.byteLength === 0 || blob.byteLength > kMaxZstdEventBytes) {
      throw new SqlitePayloadDecodeError("event_zstd exceeds 16 MiB bound or is empty.");
    }
    let out;
    try {
      out = zlib.zstdDecompressSync(blob, { maxOutputLength: kMaxZstdEventBytes });
    } catch (err) {
      throw new SqlitePayloadDecodeError(
        "Failed to decompress event_zstd: " + (err?.message || "zstd error"),
      );
    }
    if (
      typeof row.event_utf8_bytes === "number" &&
      row.event_utf8_bytes > 0 &&
      out.byteLength !== row.event_utf8_bytes
    ) {
      throw new SqlitePayloadDecodeError(
        "Decompressed event_zstd byte length does not match event_utf8_bytes.",
      );
    }
    try {
      return { kind: "ok", jsonText: utf8Decoder.decode(out), cold: false };
    } catch {
      throw new SqlitePayloadDecodeError("Decompressed event_zstd is not valid UTF-8.");
    }
  }

  // Cold-storage stub: event_json IS NULL AND event_zstd IS NULL.
  const cold = loadCold();
  if (cold.error) {
    return { kind: "cold_missing", error: cold.error };
  }
  const coldEvent = cold.data.eventsBySeq.get(row.seq);
  if (!coldEvent) {
    return {
      kind: "cold_missing",
      error: new SqlitePayloadDecodeError(
        "Cold archive does not contain seq " + row.seq + ".",
        "cold_storage_missing",
      ),
    };
  }
  return {
    kind: "ok",
    jsonText: coldEvent.event_json,
    cold: true,
    coldIdentity: cold.data.identitiesBySeq.get(row.seq) || null,
  };
};

const decodeTrajectoryEventRow = (row) => {
  const codec = row.event_codec;
  if (codec === null || codec === undefined || codec === "") {
    return String(row.event_json ?? "");
  }
  if (codec === "br") {
    const payload = row.event_payload;
    if (!(payload instanceof Uint8Array) || payload.byteLength === 0 || payload.byteLength > kMaxBrotliEventBytes) {
      throw new SqlitePayloadDecodeError("Brotli trajectory payload missing or exceeds 16 MiB bound.");
    }
    let out;
    try {
      out = zlib.brotliDecompressSync(payload, { maxOutputLength: kMaxBrotliEventBytes });
    } catch (err) {
      throw new SqlitePayloadDecodeError(
        "Failed to decompress brotli trajectory payload: " + (err?.message || "brotli error"),
      );
    }
    if (
      typeof row.event_utf8_bytes === "number" &&
      row.event_utf8_bytes > 0 &&
      out.byteLength !== row.event_utf8_bytes
    ) {
      throw new SqlitePayloadDecodeError(
        "Decompressed brotli trajectory length does not match event_utf8_bytes.",
      );
    }
    try {
      return utf8Decoder.decode(out);
    } catch {
      throw new SqlitePayloadDecodeError("Decompressed brotli trajectory payload is not valid UTF-8.");
    }
  }
  throw new SqlitePayloadDecodeError("Unsupported trajectory event_codec: " + String(codec));
};

const openReadOnlyAgentDb = (dbPath) => {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout = " + kSqliteBusyTimeoutMs + ";");
    db.exec("PRAGMA query_only = ON;");
    return db;
  } catch (err) {
    try {
      db.close();
    } catch {}
    throw err;
  }
};

const withReadSnapshot = (db, fn) => {
  db.exec("BEGIN DEFERRED");
  try {
    return fn(db);
  } finally {
    try {
      db.exec("ROLLBACK");
    } catch {}
  }
};

const withReadOnlyAgentDb = (dbPath, fn) => {
  const db = openReadOnlyAgentDb(dbPath);
  try {
    return withReadSnapshot(db, fn);
  } finally {
    try {
      db.close();
    } catch {}
  }
};

const querySessionWindows = (db) => {
  const stmt = prepareAllowed(
    db,
    [
      "SELECT",
      "  w.session_id,",
      "  w.session_key,",
      "  w.previous_session_id,",
      "  w.reason,",
      "  w.session_scope,",
      "  w.created_at,",
      "  w.updated_at,",
      "  w.transcript_updated_at,",
      "  w.started_at,",
      "  w.ended_at,",
      "  w.status,",
      "  w.chat_type,",
      "  w.channel,",
      "  w.account_id,",
      "  w.primary_conversation_id,",
      "  w.model_provider,",
      "  w.model,",
      "  w.parent_session_key,",
      "  w.spawned_by,",
      "  w.display_name,",
      "  n.current_session_id,",
      "  n.display_name AS node_display_name,",
      "  n.parent_session_key AS node_parent_session_key,",
      "  rw.generation AS watermark_generation,",
      "  rw.updated_at AS watermark_updated_at",
      "FROM session_windows w",
      "LEFT JOIN session_nodes n ON n.session_key = w.session_key",
      "LEFT JOIN transcript_rewrite_watermarks rw ON rw.session_id = w.session_id",
      "ORDER BY w.updated_at DESC, w.session_id ASC",
    ].join(" "),
  );
  return stmt.all();
};

const querySessionWindowById = (db, sessionId) => {
  const stmt = prepareAllowed(
    db,
    [
      "SELECT",
      "  w.session_id,",
      "  w.session_key,",
      "  w.status,",
      "  w.ended_at,",
      "  w.updated_at,",
      "  rw.generation AS watermark_generation",
      "FROM session_windows w",
      "LEFT JOIN transcript_rewrite_watermarks rw ON rw.session_id = w.session_id",
      "WHERE w.session_id = ?",
    ].join(" "),
  );
  return stmt.get(sessionId) || null;
};

const queryTranscriptBounds = (db, sessionId) => {
  const stmt = prepareAllowed(
    db,
    "SELECT MIN(seq) AS min_seq, MAX(seq) AS max_seq, COUNT(*) AS row_count FROM transcript_events WHERE session_id = ?",
  );
  return stmt.get(sessionId) || { min_seq: null, max_seq: null, row_count: 0 };
};

const kDefaultSqlitePageLimit = 500;
const kDefaultSqlitePageMaxBytes = 16 * 1024 * 1024;

const estimateRowBytes = (row) => {
  let bytes = 0;
  if (typeof row?.event_json === "string") bytes += Buffer.byteLength(row.event_json, "utf8");
  if (row?.event_zstd) bytes += row.event_zstd.byteLength || 0;
  if (row?.event_payload) bytes += row.event_payload.byteLength || 0;
  if (typeof row?.navigation_json === "string") bytes += Buffer.byteLength(row.navigation_json, "utf8");
  if (typeof row?.event_utf8_bytes === "number" && row.event_utf8_bytes > bytes) {
    bytes = Math.min(row.event_utf8_bytes, kDefaultSqlitePageMaxBytes);
  }
  return Math.max(256, bytes);
};

const queryTranscriptEventsPage = (
  db,
  sessionId,
  fromSeq,
  { limit = kDefaultSqlitePageLimit, maxPageBytes = kDefaultSqlitePageMaxBytes } = {},
) => {
  const safeLimit = Number.isSafeInteger(limit) && limit > 0 ? limit : kDefaultSqlitePageLimit;
  const safeBytes = Number.isSafeInteger(maxPageBytes) && maxPageBytes > 0 ? maxPageBytes : kDefaultSqlitePageMaxBytes;
  const stmt = prepareAllowed(
    db,
    "SELECT session_id, seq, event_json, created_at, event_zstd, event_utf8_bytes, navigation_json FROM transcript_events WHERE session_id = ? AND seq >= ? ORDER BY seq ASC LIMIT ?",
  );
  const rows = [];
  let pageBytes = 0;
  let hasMore = false;
  for (const row of stmt.iterate(sessionId, fromSeq, safeLimit + 1)) {
    const rowBytes = estimateRowBytes(row);
    if (rows.length >= safeLimit || (rows.length > 0 && pageBytes + rowBytes > safeBytes)) {
      hasMore = true;
      break;
    }
    rows.push(row);
    pageBytes += rowBytes;
  }
  return { rows, hasMore };
};

const queryTranscriptEventsFromSeq = (db, sessionId, fromSeq, opts = {}) =>
  queryTranscriptEventsPage(db, sessionId, fromSeq, opts).rows;

const queryTranscriptIdentitiesFromSeq = (db, sessionId, fromSeq, { maxSeq = null } = {}) => {
  let rows;
  if (typeof maxSeq === "number" && Number.isSafeInteger(maxSeq) && maxSeq >= fromSeq) {
    const stmt = prepareAllowed(
      db,
      "SELECT session_id, event_id, seq, event_type, parent_id, message_idempotency_key, created_at FROM transcript_event_identities WHERE session_id = ? AND seq >= ? AND seq <= ? ORDER BY seq ASC",
    );
    rows = stmt.all(sessionId, fromSeq, maxSeq);
  } else {
    const stmt = prepareAllowed(
      db,
      "SELECT session_id, event_id, seq, event_type, parent_id, message_idempotency_key, created_at FROM transcript_event_identities WHERE session_id = ? AND seq >= ? ORDER BY seq ASC LIMIT ?",
    );
    rows = stmt.all(sessionId, fromSeq, kDefaultSqlitePageLimit * 2);
  }
  const bySeq = new Map();
  for (const r of rows) {
    if (!bySeq.has(r.seq)) bySeq.set(r.seq, r);
  }
  return bySeq;
};

const queryColdArchiveRow = (db, sessionId) => {
  const stmt = prepareAllowed(
    db,
    "SELECT session_id, generation, archive_name, archive_sha256, event_count, raw_bytes, archive_bytes, last_seq, archived_at, storage, archive_blob FROM session_transcript_cold_archives WHERE session_id = ?",
  );
  return stmt.get(sessionId) || null;
};

const queryTrajectoryBounds = (db, sessionId) => {
  const stmt = prepareAllowed(
    db,
    "SELECT MIN(seq) AS min_seq, MAX(seq) AS max_seq, COUNT(*) AS row_count FROM trajectory_runtime_events WHERE session_id = ?",
  );
  return stmt.get(sessionId) || { min_seq: null, max_seq: null, row_count: 0 };
};

const queryTrajectoryEventAtSeq = (db, sessionId, seq) => {
  const stmt = prepareAllowed(
    db,
    "SELECT session_id, seq, run_id, event_json, created_at, event_utf8_bytes, event_payload, event_codec FROM trajectory_runtime_events WHERE session_id = ? AND seq = ? LIMIT 1",
  );
  return stmt.get(sessionId, seq) || null;
};

const queryTrajectoryEventsPage = (
  db,
  sessionId,
  afterSeq,
  { limit = kDefaultSqlitePageLimit, maxPageBytes = kDefaultSqlitePageMaxBytes } = {},
) => {
  const safeLimit = Number.isSafeInteger(limit) && limit > 0 ? limit : kDefaultSqlitePageLimit;
  const safeBytes = Number.isSafeInteger(maxPageBytes) && maxPageBytes > 0 ? maxPageBytes : kDefaultSqlitePageMaxBytes;
  const stmt = prepareAllowed(
    db,
    "SELECT session_id, seq, run_id, event_json, created_at, event_utf8_bytes, event_payload, event_codec FROM trajectory_runtime_events WHERE session_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?",
  );
  const rows = [];
  let pageBytes = 0;
  let hasMore = false;
  for (const row of stmt.iterate(sessionId, afterSeq, safeLimit + 1)) {
    const rowBytes = estimateRowBytes(row);
    if (rows.length >= safeLimit || (rows.length > 0 && pageBytes + rowBytes > safeBytes)) {
      hasMore = true;
      break;
    }
    rows.push(row);
    pageBytes += rowBytes;
  }
  return { rows, hasMore };
};

const queryTrajectoryEventsAfterSeq = (db, sessionId, afterSeq, opts = {}) =>
  queryTrajectoryEventsPage(db, sessionId, afterSeq, opts).rows;

const createLazyColdLoaderFromRow = ({ archiveRow, sessionsDir, fsModule }) => {
  let cached = null;
  return () => {
    if (cached) return cached;
    try {
      const data = loadColdArchiveEvents({ archiveRow, sessionsDir, fsModule });
      cached = { data, error: null };
    } catch (err) {
      cached = { data: null, error: err };
    }
    return cached;
  };
};

const createLazyColdLoader = ({ db, sessionId, sessionsDir, fsModule }) => {
  let cached = null;
  return () => {
    if (cached) return cached;
    try {
      const archiveRow = queryColdArchiveRow(db, sessionId);
      const data = loadColdArchiveEvents({ archiveRow, sessionsDir, fsModule });
      cached = { data, error: null };
    } catch (err) {
      cached = { data: null, error: err };
    }
    return cached;
  };
};

module.exports = {
  SqliteAllowlistError,
  SqlitePayloadDecodeError,
  isSqliteBusyError,
  assertAllowedSql,
  prepareAllowed,
  decodeTranscriptEventRow,
  decodeTrajectoryEventRow,
  openReadOnlyAgentDb,
  withReadSnapshot,
  withReadOnlyAgentDb,
  querySessionWindows,
  querySessionWindowById,
  queryTranscriptBounds,
  kDefaultSqlitePageMaxBytes,
  queryTranscriptEventsPage,
  queryTranscriptEventsFromSeq,
  queryTranscriptIdentitiesFromSeq,
  queryColdArchiveRow,
  queryTrajectoryBounds,
  queryTrajectoryEventAtSeq,
  queryTrajectoryEventsPage,
  queryTrajectoryEventsAfterSeq,
  createLazyColdLoader,
  createLazyColdLoaderFromRow,
};
