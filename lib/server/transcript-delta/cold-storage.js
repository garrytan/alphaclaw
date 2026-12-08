"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const zlib = require("node:zlib");
const { timingSafeStringEqual } = require("../utils/timing-safe");
const { kMaxColdArchiveBytes } = require("./constants");

const kValidColdArchiveNamePattern = /^[a-f0-9]{64}\.jsonl\.zst$/;
const utf8Decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

class ColdStorageError extends Error {
  constructor(message, code = "cold_storage_missing", { retryable = false } = {}) {
    super(message);
    this.name = "ColdStorageError";
    this.code = code;
    this.retryable = Boolean(retryable);
  }
}

const verifyColdArchiveBytes = (bytes, archiveRow) => {
  if (!Buffer.isBuffer(bytes)) {
    throw new ColdStorageError("Cold archive payload is not a Buffer.", "trace_blob_corrupt");
  }
  if (bytes.byteLength > kMaxColdArchiveBytes) {
    throw new ColdStorageError(
      "Cold archive exceeds maximum compressed size (" + kMaxColdArchiveBytes + " bytes).",
      "trace_blob_corrupt",
    );
  }
  if (
    typeof archiveRow.archive_bytes === "number" &&
    bytes.byteLength !== archiveRow.archive_bytes
  ) {
    throw new ColdStorageError(
      "Cold archive byte length mismatch for " + String(archiveRow.archive_name || "unknown") + ".",
      "trace_blob_corrupt",
    );
  }
  const actualSha = crypto.createHash("sha256").update(bytes).digest("hex");
  if (!timingSafeStringEqual(actualSha, String(archiveRow.archive_sha256 || "").toLowerCase())) {
    throw new ColdStorageError(
      "Cold archive SHA-256 verification failed for " + String(archiveRow.archive_name || "unknown") + ".",
      "trace_blob_corrupt",
    );
  }
  return bytes;
};

const readContainedColdFile = ({ sessionsDir, archiveName, fsModule = fs }) => {
  if (!kValidColdArchiveNamePattern.test(String(archiveName || ""))) {
    throw new ColdStorageError("Invalid cold transcript archive filename.", "trace_blob_corrupt");
  }
  const coldDir = path.join(sessionsDir, "cold");
  let realColdDir;
  try {
    realColdDir = fsModule.realpathSync(coldDir);
  } catch {
    throw new ColdStorageError(
      "Cold transcript archive directory is missing or unreadable.",
      "cold_storage_missing",
      { retryable: true },
    );
  }
  const candidatePath = path.join(realColdDir, archiveName);
  let realArchivePath;
  try {
    realArchivePath = fsModule.realpathSync(candidatePath);
  } catch {
    throw new ColdStorageError(
      "Cold transcript archive file " + archiveName + " is missing or unreadable.",
      "cold_storage_missing",
      { retryable: true },
    );
  }
  const rel = path.relative(realColdDir, realArchivePath);
  if (!rel || rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel)) {
    throw new ColdStorageError(
      "Cold transcript archive escaped cold storage root via symlink.",
      "trace_blob_corrupt",
    );
  }
  let stat;
  try {
    stat = fsModule.statSync(realArchivePath);
  } catch {
    throw new ColdStorageError(
      "Cold transcript archive file could not be stat'd.",
      "cold_storage_missing",
      { retryable: true },
    );
  }
  if (!stat.isFile()) {
    throw new ColdStorageError("Cold transcript archive path is not a regular file.", "trace_blob_corrupt");
  }
  if (stat.size > kMaxColdArchiveBytes) {
    throw new ColdStorageError(
      "Cold transcript archive file exceeds 64 MiB safety cap.",
      "trace_blob_corrupt",
    );
  }
  try {
    return fsModule.readFileSync(realArchivePath);
  } catch {
    throw new ColdStorageError(
      "Cold transcript archive file could not be read.",
      "cold_storage_missing",
      { retryable: true },
    );
  }
};

const loadColdArchiveEvents = ({ archiveRow, sessionsDir, fsModule = fs }) => {
  if (!archiveRow) {
    throw new ColdStorageError("No session_transcript_cold_archives row found.", "cold_storage_missing");
  }
  let compressedBytes;
  if (archiveRow.storage === "sqlite") {
    if (!archiveRow.archive_blob) {
      throw new ColdStorageError("SQLite cold archive row has empty archive_blob.", "trace_blob_corrupt");
    }
    compressedBytes = Buffer.from(archiveRow.archive_blob);
  } else if (archiveRow.storage === "file") {
    compressedBytes = readContainedColdFile({
      sessionsDir,
      archiveName: archiveRow.archive_name,
      fsModule,
    });
  } else {
    throw new ColdStorageError(
      "Unsupported cold archive storage backend: " + String(archiveRow.storage),
      "trace_blob_corrupt",
    );
  }

  verifyColdArchiveBytes(compressedBytes, archiveRow);

  let decompressed;
  try {
    decompressed = zlib.zstdDecompressSync(compressedBytes, {
      maxOutputLength: kMaxColdArchiveBytes,
    });
  } catch (err) {
    throw new ColdStorageError(
      "Failed to decompress cold archive: " + (err?.message || "zstd error"),
      "trace_blob_corrupt",
    );
  }

  let text;
  try {
    text = utf8Decoder.decode(decompressed);
  } catch {
    throw new ColdStorageError("Cold archive payload is not valid UTF-8.", "trace_blob_corrupt");
  }
  const eventsBySeq = new Map();
  const identitiesBySeq = new Map();
  let sawHeader = false;

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    let rec;
    try {
      rec = JSON.parse(line);
    } catch {
      throw new ColdStorageError("Cold archive contains malformed JSON line.", "trace_blob_corrupt");
    }
    if (!rec || typeof rec !== "object") continue;
    if (rec.kind === "header") {
      if (
        sawHeader ||
        rec.version !== 1 ||
        rec.sessionId !== archiveRow.session_id ||
        rec.generation !== archiveRow.generation
      ) {
        throw new ColdStorageError("Cold archive header metadata mismatch.", "trace_blob_corrupt");
      }
      sawHeader = true;
      continue;
    }
    if (!sawHeader) {
      throw new ColdStorageError("Cold archive missing leading header record.", "trace_blob_corrupt");
    }
    if (rec.kind === "event" && rec.row && typeof rec.row.seq === "number" && typeof rec.row.event_json === "string") {
      eventsBySeq.set(rec.row.seq, {
        seq: rec.row.seq,
        event_json: rec.row.event_json,
        created_at: rec.row.created_at ?? 0,
      });
    } else if (rec.kind === "identity" && rec.row && typeof rec.row.seq === "number") {
      identitiesBySeq.set(rec.row.seq, rec.row);
    }
  }

  if (!sawHeader) {
    throw new ColdStorageError("Cold archive has no header record.", "trace_blob_corrupt");
  }

  return { eventsBySeq, identitiesBySeq };
};

module.exports = {
  ColdStorageError,
  kValidColdArchiveNamePattern,
  verifyColdArchiveBytes,
  readContainedColdFile,
  loadColdArchiveEvents,
};
