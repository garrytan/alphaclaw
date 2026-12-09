"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const zlib = require("node:zlib");
const {
  runTranscriptDelta,
  deriveEchoHmacKeyId,
  computeEchoDigest,
} = require("../../../lib/server/transcript-delta");
const {
  createAgentSqliteV43,
  writeEchoKeyFile,
  writeResetArchiveZst,
} = require("./fixture-builder");

const kGoldenEchoKey = "trace-producer-v1-golden-echo-key-0123456789abcdef";
const kGoldenNowMs = 1796742000000; // 2026-12-08T15:00:00.000Z
const kGoldenProducerVersion = "0.10.381";
const kGoldenOpenclawSchemaVersion = 43;

const buildGoldenScenario = async (scratchDir) => {
  const stateDir = path.join(scratchDir, ".openclaw");
  const keyDir = path.join(scratchDir, "trace-state");
  const keyPath = writeEchoKeyFile(keyDir, kGoldenEchoKey);
  const keyBytes = Buffer.from(kGoldenEchoKey, "utf8");
  const keyId = deriveEchoHmacKeyId(keyBytes);

  const dbPath = path.join(stateDir, "agents", "main", "agent", "openclaw-agent.sqlite");
  const sessionsDir = path.join(stateDir, "agents", "main", "sessions");
  const db = createAgentSqliteV43(dbPath);

  // Decoy auth rows that must never leak.
  db.prepare("INSERT INTO auth_profile_store (profile_id, provider, secret_json) VALUES (?, ?, ?)").run(
    "anthropic:default",
    "anthropic",
    JSON.stringify({ apiKey: ["sk", "ant", "GOLDEN_DECOY_NEVER_EMIT_1234567890"].join("-") }),
  );

  // Session 1: Active Telegram forum topic with inline, zstd, brotli trajectory, prefix + interior trajectory gaps.
  db.prepare(
    "INSERT INTO session_nodes (session_key, current_session_id, updated_at, display_name) VALUES (?, ?, ?, ?)",
  ).run(
    "agent:main:telegram:group:-1001234567890:topic:42",
    "sess-alice-001",
    kGoldenNowMs - 5000,
    "Acme Example Sprint",
  );
  db.prepare(
    "INSERT INTO session_windows (session_id, session_key, created_at, updated_at, status, chat_type, channel, primary_conversation_id, model_provider, model, display_name) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(
    "sess-alice-001",
    "agent:main:telegram:group:-1001234567890:topic:42",
    kGoldenNowMs - 3600000,
    kGoldenNowMs - 5000,
    "active",
    "group",
    "telegram",
    "-1001234567890",
    "anthropic",
    "claude-opus-5-5",
    "Acme Example Sprint",
  );
  db.prepare(
    "INSERT INTO transcript_rewrite_watermarks (session_id, generation, updated_at) VALUES (?, ?, ?)",
  ).run("sess-alice-001", "gen-1", kGoldenNowMs - 5000);

  // seq 0 was already captured in prior poll (cursor last_transcript_seq = 0).
  db.prepare(
    "INSERT INTO transcript_events (session_id, seq, event_json, created_at) VALUES (?, 0, ?, ?)",
  ).run(
    "sess-alice-001",
    JSON.stringify({
      id: "env-000",
      type: "message",
      timestamp: "2026-12-08T14:50:00.000Z",
      message: { role: "user", content: "Start sprint review for acme-example." },
    }),
    kGoldenNowMs - 600000,
  );

  // seq 1: inline user message with query param secret and trailing dangling label.
  db.prepare(
    "INSERT INTO transcript_events (session_id, seq, event_json, created_at) VALUES (?, 1, ?, ?)",
  ).run(
    "sess-alice-001",
    JSON.stringify({
      id: "env-001",
      type: "message",
      timestamp: "2026-12-08T14:55:00.000Z",
      message: {
        role: "user",
        content: "Check https://api.acme-example.test/v1?key=GoldenQuerySecret99&x=1; backup password:",
      },
    }),
    kGoldenNowMs - 300000,
  );

  // seq 2: follow-up user message supplying the dangling secret value ("hunter2").
  db.prepare(
    "INSERT INTO transcript_events (session_id, seq, event_json, created_at) VALUES (?, 2, ?, ?)",
  ).run(
    "sess-alice-001",
    JSON.stringify({
      id: "env-001b",
      type: "message",
      timestamp: "2026-12-08T14:55:02.000Z",
      message: {
        role: "user",
        content: "hunter2",
      },
    }),
    kGoldenNowMs - 298000,
  );

  // seq 3: zstd-compressed assistant turn with thinking, redacted_thinking, tool_call, assistant_message.
  const zstdEnvelope = JSON.stringify({
    id: "env-002",
    type: "message",
    timestamp: "2026-12-08T14:55:10.000Z",
    message: {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "Verifying acme-example staging health without exposing GoldenQuerySecret99." },
        { type: "redacted_thinking", signature: "opaque-provider-signature" },
        {
          type: "toolCall",
          id: "call-001",
          name: "check_db",
          arguments: JSON.stringify({
            ["db_password"]: ["Golden", "Password", "88"].join(""),
            pin: 482910,
            key: "Enter",
            ["sessionKey"]: ["agent", "main", "telegram", "group", "-1001234567890", "topic", "42"].join(":"),
            input_tokens: 420,
            token_type: "Bearer",
          }),
        },
        { type: "text", text: "Staging check passed; prior echo PreSeededSecret77 and GoldenPassword88 scrubbed." },
      ],
    },
  });
  const zstdBytes = zlib.zstdCompressSync(Buffer.from(zstdEnvelope, "utf8"));
  db.prepare(
    "INSERT INTO transcript_events (session_id, seq, event_json, created_at, event_zstd, event_utf8_bytes) VALUES (?, 3, NULL, ?, ?, ?)",
  ).run("sess-alice-001", kGoldenNowMs - 290000, zstdBytes, Buffer.byteLength(zstdEnvelope, "utf8"));

  // seq 4: tool_result message.
  db.prepare(
    "INSERT INTO transcript_events (session_id, seq, event_json, created_at) VALUES (?, 4, ?, ?)",
  ).run(
    "sess-alice-001",
    JSON.stringify({
      id: "env-003",
      type: "message",
      timestamp: "2026-12-08T14:55:12.000Z",
      message: {
        role: "toolResult",
        toolCallId: "call-001",
        toolName: "check_db",
        content: { ok: true, latency_ms: 14, input_tokens: 420 },
      },
    }),
    kGoldenNowMs - 288000,
  );

  // Trajectory events: cursor last_trajectory_seq = 1; present seqs = 4 (prefix gap 2..3) and 8 (interior gap 5..7, brotli).
  db.prepare(
    "INSERT INTO trajectory_runtime_events (session_id, seq, run_id, event_json, created_at) VALUES (?, 4, 'run-002', ?, ?)",
  ).run(
    "sess-alice-001",
    JSON.stringify({ type: "run.start", ts: "2026-12-08T14:55:01.000Z", runId: "run-002" }),
    kGoldenNowMs - 299000,
  );
  const brPayload = JSON.stringify({
    type: "tool.completed",
    ts: "2026-12-08T14:55:12.000Z",
    runId: "run-003",
    toolName: "check_db",
    durationMs: 14,
    note: "acme-example runtime payload",
  });
  const brBuf = zlib.brotliCompressSync(Buffer.from(brPayload, "utf8"));
  db.prepare(
    "INSERT INTO trajectory_runtime_events (session_id, seq, run_id, event_json, created_at, event_utf8_bytes, event_payload, event_codec) VALUES (?, 8, 'run-003', '', ?, ?, ?, 'br')",
  ).run("sess-alice-001", kGoldenNowMs - 288000, Buffer.byteLength(brPayload, "utf8"), brBuf);

  // Session 2: Non-current Telegram window with missing cold archive file (exercises non-fatal producer_error + cold_storage_missing).
  db.prepare(
    "INSERT INTO session_windows (session_id, session_key, created_at, updated_at, ended_at, status, channel) VALUES (?, ?, ?, ?, ?, ?, ?)",
  ).run(
    "sess-cold-missing-002",
    "agent:main:telegram:direct:1001",
    kGoldenNowMs - 7200000,
    kGoldenNowMs - 3600000,
    kGoldenNowMs - 3600000,
    "ended",
    "telegram",
  );
  db.prepare(
    "INSERT INTO transcript_rewrite_watermarks (session_id, generation, updated_at) VALUES (?, 'gen-cold-1', ?)",
  ).run("sess-cold-missing-002", kGoldenNowMs - 3600000);
  const fakeSha = "a".repeat(64);
  db.prepare(
    "INSERT INTO session_transcript_cold_archives (session_id, generation, archive_name, archive_sha256, event_count, raw_bytes, archive_bytes, last_seq, archived_at, storage) VALUES (?, 'gen-cold-1', ?, ?, 1, 128, 64, 0, ?, 'file')",
  ).run("sess-cold-missing-002", fakeSha + ".jsonl.zst", fakeSha, kGoldenNowMs - 3600000);
  db.prepare(
    "INSERT INTO transcript_events (session_id, seq, event_json, created_at, event_zstd, event_utf8_bytes, navigation_json) VALUES (?, 0, NULL, ?, NULL, 128, '{}')",
  ).run("sess-cold-missing-002", kGoldenNowMs - 7000000);
  db.close();

  // Archive files: 1 old (skipped before watermark) + 1 new (streamed).
  writeResetArchiveZst({
    sessionsDir,
    fileName: "sess-old-000.jsonl.reset.2026-12-06T12-00-00.000Z.zst",
    mtimeMs: 1796558400000,
    envelopes: [
      { type: "session", id: "old-hdr", sessionKey: "agent:main:telegram:direct:1001", timestamp: "2026-12-06T11:59:00.000Z" },
    ],
  });
  writeResetArchiveZst({
    sessionsDir,
    fileName: "sess-archive-003.jsonl.reset.2026-12-07T18-00-00.000Z.zst",
    mtimeMs: 1796666400000,
    envelopes: [
      { type: "session", id: "arch-hdr-1", sessionKey: "agent:main:telegram:direct:1001", timestamp: "2026-12-07T17:55:00.000Z" },
      {
        id: "arch-msg-1",
        type: "message",
        timestamp: "2026-12-07T17:56:00.000Z",
        message: { role: "user", content: "Archived sprint note from alice-example." },
      },
    ],
  });

  const cursorInput = {
    protocol: 1,
    host_id: "host-example-1",
    echo_hmac_key_id: keyId,
    agents: {
      main: {
        archive_watermark: {
          last_archive_mtime_ms: 1796558400000,
          last_archive_file: "sess-old-000.jsonl.reset.2026-12-06T12-00-00.000Z.zst",
          last_line_offset: 1,
          next_block_index: 0,
          file_complete: true,
        },
        sessions: {
          "sess-alice-001": {
            ["scope_key"]: ["agent", "main", "telegram", "group", "-1001234567890", "topic", "42"].join(":"),
            generation: "gen-1",
            last_transcript_seq: 0,
            next_transcript_block_index: 0,
            last_trajectory_seq: 1,
            last_polled_at: "2026-12-08T14:50:00.000Z",
            trailing_dangling_label: null,
            echo_digests: [computeEchoDigest(keyBytes, "PreSeededSecret77")],
            recent_envelopes: {},
          },
          "sess-vanished-000": {
            ["scope_key"]: ["agent", "main", "telegram", "direct", "1002"].join(":"),
            generation: "gen-0",
            last_transcript_seq: 4,
            next_transcript_block_index: 0,
            last_trajectory_seq: 2,
            last_polled_at: "2026-12-08T14:50:00.000Z",
            trailing_dangling_label: null,
            echo_digests: [],
            recent_envelopes: {},
          },
        },
      },
    },
  };

  const cursorJson = JSON.stringify(cursorInput) + "\n";
  const ndjsonLines = [];
  const res = await runTranscriptDelta({
    openclawStateDir: stateDir,
    echoHmacKeyFile: keyPath,
    cursorJsonText: cursorJson,
    channel: "telegram",
    includeArchives: true,
    hostId: "host-example-1",
    producerVersion: kGoldenProducerVersion,
    openclawSchemaVersion: kGoldenOpenclawSchemaVersion,
    now: () => kGoldenNowMs,
    onFrame: (line) => {
      ndjsonLines.push(line);
    },
  });

  if (!res.ok) {
    throw new Error("Golden scenario failed: " + JSON.stringify(res));
  }

  const ndjsonText = ndjsonLines.join("\n") + "\n";
  return { cursorJson, ndjsonText };
};

const sha256Hex = (text) => crypto.createHash("sha256").update(text, "utf8").digest("hex");

module.exports = {
  kGoldenEchoKey,
  kGoldenNowMs,
  kGoldenProducerVersion,
  buildGoldenScenario,
  sha256Hex,
};
