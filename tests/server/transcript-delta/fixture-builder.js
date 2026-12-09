"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const zlib = require("node:zlib");
const { DatabaseSync } = require("node:sqlite");

const createAgentSqliteV43 = (dbPath, { userVersion = 43 } = {}) => {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA foreign_keys = ON;
    PRAGMA user_version = ${Number.isInteger(userVersion) ? userVersion : 43};

    CREATE TABLE auth_profile_store (
      profile_id TEXT PRIMARY KEY,
      provider TEXT NOT NULL,
      secret_json TEXT NOT NULL
    ) STRICT;

    CREATE TABLE auth_profile_state (
      profile_id TEXT PRIMARY KEY,
      access_token TEXT NOT NULL,
      refresh_token TEXT
    ) STRICT;

    CREATE TABLE session_nodes (
      session_key TEXT PRIMARY KEY,
      current_session_id TEXT NOT NULL,
      entry_json TEXT NOT NULL DEFAULT '{}',
      updated_at INTEGER NOT NULL,
      parent_session_key TEXT,
      display_name TEXT
    ) STRICT;

    CREATE TABLE session_windows (
      session_id TEXT PRIMARY KEY,
      session_key TEXT NOT NULL,
      previous_session_id TEXT,
      reason TEXT,
      session_scope TEXT NOT NULL DEFAULT 'direct',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      transcript_updated_at INTEGER,
      started_at INTEGER,
      ended_at INTEGER,
      status TEXT,
      chat_type TEXT,
      channel TEXT,
      account_id TEXT,
      primary_conversation_id TEXT,
      model_provider TEXT,
      model TEXT,
      parent_session_key TEXT,
      spawned_by TEXT,
      display_name TEXT
    ) STRICT;

    CREATE TABLE transcript_events (
      session_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      event_json TEXT,
      created_at INTEGER NOT NULL,
      event_zstd BLOB,
      event_utf8_bytes INTEGER,
      navigation_json TEXT,
      PRIMARY KEY (session_id, seq),
      FOREIGN KEY (session_id) REFERENCES session_windows(session_id) ON DELETE CASCADE
    ) STRICT;

    CREATE TABLE transcript_event_identities (
      session_id TEXT NOT NULL,
      event_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      event_type TEXT,
      parent_id TEXT,
      message_idempotency_key TEXT,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (session_id, event_id),
      FOREIGN KEY (session_id, seq) REFERENCES transcript_events(session_id, seq) ON DELETE CASCADE
    ) STRICT;

    CREATE TABLE transcript_rewrite_watermarks (
      session_id TEXT PRIMARY KEY,
      generation TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      FOREIGN KEY (session_id) REFERENCES session_windows(session_id) ON DELETE CASCADE
    ) STRICT;

    CREATE TABLE trajectory_runtime_events (
      session_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      run_id TEXT,
      event_json TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      event_utf8_bytes INTEGER,
      event_payload BLOB,
      event_codec TEXT,
      PRIMARY KEY (session_id, seq),
      FOREIGN KEY (session_id) REFERENCES session_windows(session_id) ON DELETE CASCADE
    ) STRICT;

    CREATE TABLE session_transcript_cold_archives (
      session_id TEXT PRIMARY KEY,
      generation TEXT NOT NULL,
      archive_name TEXT NOT NULL UNIQUE,
      archive_sha256 TEXT NOT NULL,
      event_count INTEGER NOT NULL,
      raw_bytes INTEGER NOT NULL,
      archive_bytes INTEGER NOT NULL,
      last_seq INTEGER NOT NULL,
      archived_at INTEGER NOT NULL,
      storage TEXT NOT NULL CHECK (storage IN ('file', 'sqlite')),
      archive_blob BLOB,
      FOREIGN KEY (session_id) REFERENCES session_windows(session_id) ON DELETE CASCADE
    ) STRICT;
  `);
  return db;
};

const writeEchoKeyFile = (dir, keyText = "fixture-echo-hmac-key-material-0123456789abcdef") => {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const keyPath = path.join(dir, ".echo-hmac-key");
  fs.writeFileSync(keyPath, keyText + "\n", { mode: 0o600 });
  fs.chmodSync(keyPath, 0o600);
  return keyPath;
};

const buildColdArchivePayload = ({ sessionId, generation, events, identities = [] }) => {
  const lines = [
    JSON.stringify({ kind: "header", version: 1, sessionId, generation }),
    ...events.map((ev) => JSON.stringify({ kind: "event", row: ev })),
    ...identities.map((id) => JSON.stringify({ kind: "identity", row: id })),
  ];
  const raw = Buffer.from(lines.join("\n") + "\n", "utf8");
  const compressed = zlib.zstdCompressSync(raw);
  const sha256 = crypto.createHash("sha256").update(compressed).digest("hex");
  const archiveName = sha256 + ".jsonl.zst";
  return {
    raw,
    compressed,
    sha256,
    archiveName,
    rawBytes: raw.byteLength,
    archiveBytes: compressed.byteLength,
  };
};

const writeResetArchiveZst = ({ sessionsDir, fileName, envelopes, mtimeMs }) => {
  fs.mkdirSync(sessionsDir, { recursive: true });
  const raw = Buffer.from(envelopes.map((e) => JSON.stringify(e)).join("\n") + "\n", "utf8");
  const compressed = zlib.zstdCompressSync(raw);
  const filePath = path.join(sessionsDir, fileName);
  fs.writeFileSync(filePath, compressed);
  if (typeof mtimeMs === "number") {
    const sec = mtimeMs / 1000;
    fs.utimesSync(filePath, sec, sec);
  }
  return filePath;
};

module.exports = {
  createAgentSqliteV43,
  writeEchoKeyFile,
  buildColdArchivePayload,
  writeResetArchiveZst,
};
