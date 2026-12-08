"use strict";

const fs = require("node:fs");
const path = require("node:path");
const {
  kProtocolVersion,
  kMaxCursorInputBytes,
  kMaxEchoDigestsPerSession,
  kMaxRecentEnvelopesPerSession,
  isValidTraceAgentId,
} = require("./constants");
const { TraceEchoKeyError, verifyEchoKeyIdMatch } = require("./key-file");

class TraceCursorError extends Error {
  constructor(message, code = "trace_cursor_invalid") {
    super(message);
    this.name = "TraceCursorError";
    this.code = code;
  }
}

const isPlainObject = (value) =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

const toNonNegativeInt = (value, fallback = -1) => {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    return fallback;
  }
  return value;
};

const normalizeArchiveWatermark = (raw) => {
  if (!isPlainObject(raw)) return null;
  const lastArchiveFile =
    typeof raw.last_archive_file === "string" && raw.last_archive_file.trim()
      ? raw.last_archive_file.trim()
      : null;
  if (!lastArchiveFile) return null;
  const lastArchiveMtimeMs =
    typeof raw.last_archive_mtime_ms === "number" &&
    Number.isFinite(raw.last_archive_mtime_ms)
      ? Math.floor(raw.last_archive_mtime_ms)
      : 0;
  const lastLineOffset = toNonNegativeInt(raw.last_line_offset, 0);
  const nextBlockIndex = toNonNegativeInt(raw.next_block_index, 0);
  const fileComplete = raw.file_complete === true;
  const channelFilter =
    typeof raw.channel_filter === "string" && raw.channel_filter.trim()
      ? raw.channel_filter.trim().toLowerCase()
      : null;
  const fromMs =
    typeof raw.from_ms === "number" && Number.isFinite(raw.from_ms)
      ? Math.floor(raw.from_ms)
      : null;
  const toMs =
    typeof raw.to_ms === "number" && Number.isFinite(raw.to_ms)
      ? Math.floor(raw.to_ms)
      : null;
  return {
    last_archive_mtime_ms: lastArchiveMtimeMs,
    last_archive_file: lastArchiveFile,
    last_line_offset: lastLineOffset,
    next_block_index: nextBlockIndex,
    file_complete: fileComplete,
    ...(channelFilter ? { channel_filter: channelFilter } : {}),
    ...(fromMs !== null ? { from_ms: fromMs } : {}),
    ...(toMs !== null ? { to_ms: toMs } : {}),
  };
};

const normalizeRecentEnvelopes = (raw) => {
  const map = new Map();
  if (!isPlainObject(raw)) return map;
  const entries = Object.entries(raw);
  const start = Math.max(0, entries.length - kMaxRecentEnvelopesPerSession);
  for (let i = start; i < entries.length; i += 1) {
    const [envId, val] = entries[i];
    if (!envId) continue;
    if (typeof val === "string" && val.length > 0) {
      map.set(envId, { h: val, r: 0 });
    } else if (isPlainObject(val)) {
      const h =
        typeof val.h === "string"
          ? val.h
          : typeof val.content_hash === "string"
            ? val.content_hash
            : "";
      if (!h) continue;
      const r = toNonNegativeInt(val.r ?? val.revision, 0);
      const s = val.s === "live" || val.s === "archive" ? val.s : undefined;
      map.set(envId, s ? { h, r, s } : { h, r });
    }
  }
  return map;
};

const normalizeEchoDigests = (raw) => {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    if (typeof item !== "string" || !/^[a-f0-9]{16,64}$/i.test(item)) continue;
    const lower = item.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    out.push(lower);
  }
  if (out.length > kMaxEchoDigestsPerSession) {
    return out.slice(out.length - kMaxEchoDigestsPerSession);
  }
  return out;
};

const normalizeSessionCursor = (raw) => {
  if (!isPlainObject(raw)) {
    return {
      scope_key: null,
      generation: null,
      last_transcript_seq: -1,
      next_transcript_block_index: 0,
      last_trajectory_seq: -1,
      last_trajectory_tail_hmac: null,
      last_polled_at: null,
      trailing_dangling_label: null,
      evicted: false,
      live_observed: false,
      session_archive_cursor: null,
      echo_digests: [],
      recent_envelopes: new Map(),
    };
  }
  const scopeKey =
    typeof raw.scope_key === "string" && raw.scope_key.trim()
      ? raw.scope_key.trim()
      : typeof raw.session_key === "string" && raw.session_key.trim()
        ? raw.session_key.trim()
        : null;
  const generation =
    typeof raw.generation === "string" && raw.generation.length > 0
      ? raw.generation
      : null;
  const trailingDanglingLabel =
    typeof raw.trailing_dangling_label === "string" &&
    raw.trailing_dangling_label.trim()
      ? raw.trailing_dangling_label.trim().toLowerCase()
      : null;
  const lastTranscriptSeq = toNonNegativeInt(raw.last_transcript_seq, -1);
  const lastTrajectorySeq = toNonNegativeInt(raw.last_trajectory_seq, -1);
  const lastTrajectoryTailHmac =
    typeof raw.last_trajectory_tail_hmac === "string" &&
    /^[a-f0-9]{16}$/i.test(raw.last_trajectory_tail_hmac)
      ? raw.last_trajectory_tail_hmac.toLowerCase()
      : null;
  const sessionArchiveCursor = normalizeArchiveWatermark(raw.session_archive_cursor);
  const recentEnvelopes = normalizeRecentEnvelopes(raw.recent_envelopes);
  const looksArchiveOnly =
    lastTranscriptSeq < 0 &&
    lastTrajectorySeq < 0 &&
    !generation &&
    (Boolean(sessionArchiveCursor) ||
      (recentEnvelopes.size > 0 &&
        [...recentEnvelopes.values()].every((entry) => entry.s === "archive")));
  const liveObserved =
    typeof raw.live_observed === "boolean" ? raw.live_observed : !looksArchiveOnly;
  return {
    scope_key: scopeKey,
    generation,
    last_transcript_seq: lastTranscriptSeq,
    next_transcript_block_index: toNonNegativeInt(raw.next_transcript_block_index, 0),
    last_trajectory_seq: lastTrajectorySeq,
    last_trajectory_tail_hmac: lastTrajectoryTailHmac,
    last_polled_at:
      typeof raw.last_polled_at === "string" ? raw.last_polled_at : null,
    trailing_dangling_label: trailingDanglingLabel,
    evicted: raw.evicted === true,
    live_observed: liveObserved,
    session_archive_cursor: sessionArchiveCursor,
    echo_digests: normalizeEchoDigests(raw.echo_digests),
    recent_envelopes: recentEnvelopes,
  };
};

const parseCursorInputObject = (rawText, { expectedEchoKeyId }) => {
  if (!rawText || !rawText.trim()) {
    return {
      protocol: kProtocolVersion,
      host_id: null,
      echo_hmac_key_id: expectedEchoKeyId,
      agents: new Map(),
    };
  }
  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new TraceCursorError("Cursor input is not valid JSON.");
  }
  if (!isPlainObject(parsed)) {
    throw new TraceCursorError("Cursor input must be a JSON object.");
  }
  if (parsed.protocol !== undefined && parsed.protocol !== kProtocolVersion) {
    throw new TraceCursorError(
      "Unsupported cursor protocol version: " + String(parsed.protocol) + " (expected " + kProtocolVersion + ").",
    );
  }

  const agents = new Map();
  let hasAnyStoredEchoDigests = false;

  if (isPlainObject(parsed.agents)) {
    for (const [agentId, agentData] of Object.entries(parsed.agents)) {
      if (!isValidTraceAgentId(agentId)) {
        throw new TraceCursorError(
          "Invalid agent_id in cursor input: " + JSON.stringify(String(agentId)),
        );
      }
      if (!isPlainObject(agentData)) continue;
      const sessions = new Map();
      if (isPlainObject(agentData.sessions)) {
        for (const [sessionId, sessionData] of Object.entries(agentData.sessions)) {
          if (!sessionId) continue;
          const norm = normalizeSessionCursor(sessionData);
          if (norm.echo_digests.length > 0 || norm.recent_envelopes.size > 0) {
            hasAnyStoredEchoDigests = true;
          }
          sessions.set(sessionId, norm);
        }
      }
      agents.set(agentId, {
        archive_watermark: normalizeArchiveWatermark(agentData.archive_watermark),
        sessions,
      });
    }
  }

  const presentedKeyId = parsed.echo_hmac_key_id;
  if (presentedKeyId !== undefined && presentedKeyId !== null && presentedKeyId !== "") {
    if (
      typeof presentedKeyId !== "string" ||
      !verifyEchoKeyIdMatch(presentedKeyId, expectedEchoKeyId)
    ) {
      throw new TraceEchoKeyError(
        "Cursor echo_hmac_key_id does not match the loaded echo HMAC key.",
      );
    }
  } else if (hasAnyStoredEchoDigests) {
    throw new TraceEchoKeyError(
      "Cursor carries keyed echo/envelope state without echo_hmac_key_id.",
    );
  }

  return {
    protocol: kProtocolVersion,
    host_id:
      typeof parsed.host_id === "string" && parsed.host_id.trim()
        ? parsed.host_id.trim()
        : null,
    echo_hmac_key_id: expectedEchoKeyId,
    agents,
  };
};

const readCursorFromStream = async (stream, { maxBytes = kMaxCursorInputBytes } = {}) =>
  new Promise((resolve, reject) => {
    const chunks = [];
    let totalBytes = 0;
    let settled = false;

    const fail = (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    stream.on("data", (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buf.length;
      if (totalBytes > maxBytes) {
        stream.destroy();
        fail(
          new TraceCursorError(
            "Cursor input on stdin exceeded maximum size (" + maxBytes + " bytes).",
          ),
        );
        return;
      }
      chunks.push(buf);
    });
    stream.on("error", (err) => {
      fail(new TraceCursorError("Failed reading cursor stdin: " + (err?.message || err)));
    });
    stream.on("end", () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks).toString("utf8"));
    });
  });

const readCursorFromFile = (
  cursorFilePath,
  { fsModule = fs, skipModeCheck = false, maxBytes = kMaxCursorInputBytes } = {},
) => {
  const resolved = path.resolve(String(cursorFilePath || "").trim());
  const parentDir = path.dirname(resolved);
  let dirStat;
  try {
    dirStat = fsModule.lstatSync(parentDir);
  } catch {
    throw new TraceCursorError("Cursor file parent directory is missing or unreadable.");
  }
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    throw new TraceCursorError("Cursor file parent directory must be a real directory.");
  }
  if (!skipModeCheck && process.platform !== "win32") {
    const dirPerm = dirStat.mode & 0o777;
    if ((dirPerm & 0o077) !== 0) {
      throw new TraceCursorError(
        "Cursor file directory permissions must be 0700 or stricter (got 0" + dirPerm.toString(8) + ").",
      );
    }
  }

  let fileStat;
  try {
    fileStat = fsModule.lstatSync(resolved);
  } catch {
    throw new TraceCursorError("Cursor file is missing or unreadable.");
  }
  if (fileStat.isSymbolicLink() || !fileStat.isFile()) {
    throw new TraceCursorError("Cursor file must be a regular non-symlink file.");
  }
  if (!skipModeCheck && process.platform !== "win32") {
    const filePerm = fileStat.mode & 0o777;
    if ((filePerm & 0o077) !== 0) {
      throw new TraceCursorError(
        "Cursor file permissions must be 0600 or stricter (got 0" + filePerm.toString(8) + ").",
      );
    }
  }
  if (fileStat.size > maxBytes) {
    throw new TraceCursorError(
      "Cursor file exceeds maximum size (" + maxBytes + " bytes).",
    );
  }
  try {
    return fsModule.readFileSync(resolved, "utf8");
  } catch {
    throw new TraceCursorError("Cursor file could not be read.");
  }
};

module.exports = {
  TraceCursorError,
  parseCursorInputObject,
  readCursorFromStream,
  readCursorFromFile,
};
