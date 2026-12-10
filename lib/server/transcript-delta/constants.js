"use strict";

const kProtocolVersion = 1;
const kSchemaVersion = 1;
const kProducerName = "alphaclaw-transcript-delta";
const kExpectedOpenclawAgentSchemaVersion = 43;

const kSqliteBusyTimeoutMs = 2000;
const kMaxZstdEventBytes = 16 * 1024 * 1024;
const kMaxBrotliEventBytes = 16 * 1024 * 1024;
const kMaxColdArchiveBytes = 64 * 1024 * 1024;
const kMaxArchiveLineBytes = 16 * 1024 * 1024;
const kMaxCursorInputBytes = 16 * 1024 * 1024;
const kMaxFrameBytes = 16 * 1024 * 1024;

const kDefaultCheckpointMaxEvents = 500;
const kDefaultCheckpointMaxBytes = 8 * 1024 * 1024;
const kTraceBlockMaxBytes = 256 * 1024;

const kMaxRedactionDepth = 128;
const kMaxRedactionNodes = 25_000;
const kMaxEchoDigestsPerSession = 512;
const kMaxRecentEnvelopesPerSession = 16_384;
const kRedactionVersion = 1;

const kEchoKeyIdDomain = "gbrain-trace-echo-key-id:";
const kEchoDigestDomain = "echo:";
const kBlockHmacDomain = "block:";
const kEnvelopeHmacDomain = "env:";
const kFallbackIdDomain = "fb:";
const kMinEchoKeyBytes = 16;

const kEchoHmacKeyPathEnv = "GBRAIN_TRACE_ECHO_HMAC_KEY_PATH";

// Matches OpenClaw 2026.12.7 agent IDs (including underscores/dots/case) while
// blocking path separators, traversal, leading dots, and prototype keys.
const kValidTraceAgentIdPattern = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const kReservedAgentIdNames = Object.freeze(new Set(["__proto__", "constructor", "prototype"]));
const isValidTraceAgentId = (value) => {
  if (typeof value !== "string") return false;
  const id = value.trim();
  if (!id || id !== value) return false;
  return kValidTraceAgentIdPattern.test(id) && !kReservedAgentIdNames.has(id.toLowerCase());
};

const kAllowedTableColumns = Object.freeze({
  session_nodes: Object.freeze([
    "session_key",
    "current_session_id",
    "display_name",
    "parent_session_key",
    "updated_at",
  ]),
  session_windows: Object.freeze([
    "session_id",
    "session_key",
    "previous_session_id",
    "reason",
    "session_scope",
    "created_at",
    "updated_at",
    "transcript_updated_at",
    "started_at",
    "ended_at",
    "status",
    "chat_type",
    "channel",
    "account_id",
    "primary_conversation_id",
    "model_provider",
    "model",
    "parent_session_key",
    "spawned_by",
    "display_name",
  ]),
  transcript_events: Object.freeze([
    "session_id",
    "seq",
    "event_json",
    "created_at",
    "event_zstd",
    "event_utf8_bytes",
    "navigation_json",
  ]),
  transcript_event_identities: Object.freeze([
    "session_id",
    "event_id",
    "seq",
    "event_type",
    "parent_id",
    "message_idempotency_key",
    "created_at",
  ]),
  transcript_rewrite_watermarks: Object.freeze([
    "session_id",
    "generation",
    "updated_at",
  ]),
  trajectory_runtime_events: Object.freeze([
    "session_id",
    "seq",
    "run_id",
    "event_json",
    "created_at",
    "event_utf8_bytes",
    "event_payload",
    "event_codec",
  ]),
  session_transcript_cold_archives: Object.freeze([
    "session_id",
    "generation",
    "archive_name",
    "archive_sha256",
    "event_count",
    "raw_bytes",
    "archive_bytes",
    "last_seq",
    "archived_at",
    "storage",
    "archive_blob",
  ]),
});

const kAllowedTables = Object.freeze(Object.keys(kAllowedTableColumns));

const kWireFrameTypes = Object.freeze([
  "producer_hello",
  "session_meta",
  "event",
  "session_cursor",
  "agent_archive_cursor",
  "producer_error",
  "producer_done",
]);

module.exports = {
  kProtocolVersion,
  kSchemaVersion,
  kProducerName,
  kExpectedOpenclawAgentSchemaVersion,
  kSqliteBusyTimeoutMs,
  kMaxZstdEventBytes,
  kMaxBrotliEventBytes,
  kMaxColdArchiveBytes,
  kMaxArchiveLineBytes,
  kMaxCursorInputBytes,
  kMaxFrameBytes,
  kDefaultCheckpointMaxEvents,
  kDefaultCheckpointMaxBytes,
  kTraceBlockMaxBytes,
  kMaxRedactionDepth,
  kMaxRedactionNodes,
  kMaxEchoDigestsPerSession,
  kMaxRecentEnvelopesPerSession,
  kRedactionVersion,
  kEchoKeyIdDomain,
  kEchoDigestDomain,
  kBlockHmacDomain,
  kEnvelopeHmacDomain,
  kFallbackIdDomain,
  kMinEchoKeyBytes,
  kEchoHmacKeyPathEnv,
  kValidTraceAgentIdPattern,
  kReservedAgentIdNames,
  isValidTraceAgentId,
  kAllowedTableColumns,
  kAllowedTables,
  kWireFrameTypes,
};
