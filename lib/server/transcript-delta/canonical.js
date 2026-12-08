"use strict";

const crypto = require("node:crypto");
const { kSchemaVersion, kMaxRedactionDepth } = require("./constants");
const {
  computeContentHmac16,
  computeEnvelopeHmac16,
  computeFallbackEnvelopeId,
} = require("./key-file");

const sha256Hex16 = (value) =>
  crypto.createHash("sha256").update(String(value ?? ""), "utf8").digest("hex").slice(0, 16);

// Iterative/bounded canonical JSON for deterministic HMAC computation across
// live SQLite rows and .zst archives regardless of object key order.
const canonicalJson = (value, maxDepth = kMaxRedactionDepth) => {
  const encode = (v, depth) => {
    if (v === null || v === undefined) return "null";
    const t = typeof v;
    if (t === "boolean" || t === "number") {
      return Number.isFinite(v) || t === "boolean" ? JSON.stringify(v) : "null";
    }
    if (t === "string") return JSON.stringify(v);
    if (depth >= maxDepth) return JSON.stringify("<depth>");
    if (Array.isArray(v)) {
      return "[" + v.map((item) => encode(item, depth + 1)).join(",") + "]";
    }
    if (Buffer.isBuffer(v) || v instanceof Uint8Array) {
      return JSON.stringify("bin:" + v.byteLength);
    }
    if (t === "object") {
      const keys = Object.keys(v)
        .filter((k) => v[k] !== undefined)
        .sort();
      return (
        "{" +
        keys.map((k) => JSON.stringify(k) + ":" + encode(v[k], depth + 1)).join(",") +
        "}"
      );
    }
    return "null";
  };
  return encode(value, 0);
};

const kMaxEcmaDateMs = 8.64e15;

const safeDateToIso = (ms) => {
  if (typeof ms !== "number" || !Number.isFinite(ms) || Math.abs(ms) > kMaxEcmaDateMs) {
    return null;
  }
  const d = new Date(ms);
  const t = d.getTime();
  return Number.isFinite(t) ? d.toISOString() : null;
};

const toIsoTimestamp = (rawTs, fallbackMs = 0) => {
  if (typeof rawTs === "string" && rawTs.trim()) {
    const parsed = Date.parse(rawTs);
    const iso = safeDateToIso(parsed);
    if (iso) return iso;
  }
  if (typeof rawTs === "number" && Number.isFinite(rawTs)) {
    const ms = Math.abs(rawTs) > 1e12 ? rawTs : rawTs * 1000;
    const iso = safeDateToIso(ms);
    if (iso) return iso;
  }
  if (typeof fallbackMs === "number" && Number.isFinite(fallbackMs) && fallbackMs > 0) {
    const iso = safeDateToIso(fallbackMs);
    if (iso) return iso;
  }
  return new Date(0).toISOString();
};

const tryParseJsonObject = (value) => {
  if (value && typeof value === "object") return value;
  if (typeof value !== "string") return value;
  const trimmed = value.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed[0] === "{" && trimmed[trimmed.length - 1] === "}") ||
      (trimmed[0] === "[" && trimmed[trimmed.length - 1] === "]"))
  ) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return value;
    }
  }
  return value;
};

const extractToolResultPayload = (block, message) => {
  if (block) {
    if (block.content !== undefined) return block.content;
    if (block.output !== undefined) return block.output;
    if (block.result !== undefined) return block.result;
    if (typeof block.text === "string") return block.text;
    return block;
  }
  if (message) {
    if (message.content !== undefined) return message.content;
    if (message.details !== undefined) return message.details;
    return null;
  }
  return null;
};

const makeOpenclawTranscriptEventId = ({
  agentId,
  sessionIdHash,
  envId,
  fallbackId,
  blockIndex,
  contentHmac16,
}) =>
  "oc:" +
  (agentId || "default") +
  ":" +
  sessionIdHash +
  ":t:" +
  (envId || fallbackId) +
  ":b" +
  blockIndex +
  ":" +
  contentHmac16;

const makeOpenclawTrajectoryEventId = ({ agentId, sessionIdHash, seq, contentHmac16 }) =>
  "oc:" +
  (agentId || "default") +
  ":" +
  sessionIdHash +
  ":r:" +
  seq +
  (contentHmac16 ? ":" + contentHmac16 : "");

const computeTrajectoryContentHmac16 = ({ row, parsedPayload, echoKeyBytes }) => {
  const canonicalTuple = canonicalJson({
    seq: row?.seq ?? null,
    run_id: typeof row?.run_id === "string" ? row.run_id : null,
    created_at: row?.created_at ?? null,
    payload: parsedPayload ?? null,
  });
  return echoKeyBytes
    ? computeContentHmac16(echoKeyBytes, canonicalTuple)
    : sha256Hex16(canonicalTuple);
};

const makeOpenclawGapEventId = ({
  agentId,
  sessionIdHash,
  stream,
  reason,
  expectedFromSeq,
  observedToSeq,
  timestamp,
}) => {
  const suffix =
    expectedFromSeq != null || observedToSeq != null
      ? String(expectedFromSeq ?? "none") + ":" + String(observedToSeq ?? "none")
      : "ts:" + String(Date.parse(timestamp) || 0);
  return (
    "oc:" +
    (agentId || "default") +
    ":" +
    sessionIdHash +
    ":g:" +
    (stream || "session") +
    ":" +
    reason +
    ":" +
    suffix
  );
};

const normalizeRawBlocksFromEnvelope = (envelope, defaultTimestampMs) => {
  if (!envelope || typeof envelope !== "object" || Array.isArray(envelope)) {
    const err = new Error("Transcript envelope must be a JSON object.");
    err.code = "archive_decode_error";
    throw err;
  }
  const rawType = typeof envelope.type === "string" ? envelope.type : "unknown";
  const timestamp = toIsoTimestamp(
    envelope?.timestamp ?? envelope?.message?.timestamp,
    defaultTimestampMs,
  );
  const runId =
    typeof envelope?.runId === "string"
      ? envelope.runId
      : typeof envelope?.message?.runId === "string"
        ? envelope.message.runId
        : null;
  const modelProvider =
    typeof envelope?.provider === "string"
      ? envelope.provider
      : typeof envelope?.message?.provider === "string"
        ? envelope.message.provider
        : null;
  const model =
    typeof envelope?.model === "string"
      ? envelope.model
      : typeof envelope?.message?.model === "string"
        ? envelope.message.model
        : null;

  const blocks = [];

  if (rawType === "message" && envelope.message && typeof envelope.message === "object") {
    const msg = envelope.message;
    const role = typeof msg.role === "string" ? msg.role : "unknown";

    if (role === "toolResult" || role === "tool") {
      const toolCallId =
        typeof msg.toolCallId === "string"
          ? msg.toolCallId
          : typeof msg.tool_call_id === "string"
            ? msg.tool_call_id
            : null;
      const toolName =
        typeof msg.toolName === "string"
          ? msg.toolName
          : typeof msg.tool_name === "string"
            ? msg.tool_name
            : typeof msg.name === "string"
              ? msg.name
              : null;
      blocks.push({
        kind: "tool_result",
        role,
        timestamp,
        run_id: runId,
        model_provider: modelProvider,
        model,
        tool_call_id: toolCallId,
        tool_name: toolName,
        text: null,
        tool_input: null,
        tool_output: extractToolResultPayload(null, msg),
        is_error: msg.isError === true || msg.is_error === true,
        opaque_reason: null,
        compaction: null,
      });
      return blocks;
    }

    const content = msg.content;
    if (typeof content === "string") {
      blocks.push({
        kind:
          role === "user"
            ? "user_message"
            : role === "assistant"
              ? "assistant_message"
              : "message",
        role,
        timestamp,
        run_id: runId,
        model_provider: modelProvider,
        model,
        tool_call_id: null,
        tool_name: null,
        text: content,
        tool_input: null,
        tool_output: null,
        is_error: msg.isError === true,
        opaque_reason: null,
        compaction: null,
      });
      return blocks;
    }

    if (Array.isArray(content)) {
      for (const item of content) {
        if (typeof item === "string") {
          blocks.push({
            kind:
              role === "user"
                ? "user_message"
                : role === "assistant"
                  ? "assistant_message"
                  : "message",
            role,
            timestamp,
            run_id: runId,
            model_provider: modelProvider,
            model,
            tool_call_id: null,
            tool_name: null,
            text: item,
            tool_input: null,
            tool_output: null,
            is_error: false,
            opaque_reason: null,
            compaction: null,
          });
          continue;
        }
        if (!item || typeof item !== "object") continue;
        const bType = typeof item.type === "string" ? item.type.trim().toLowerCase() : "";

        if (bType === "thinking" || bType === "reasoning") {
          const thinkingText =
            typeof item.thinking === "string"
              ? item.thinking
              : typeof item.text === "string"
                ? item.text
                : typeof item.reasoning === "string"
                  ? item.reasoning
                  : "";
          const isOpaque =
            item.redacted === true ||
            (!thinkingText && Boolean(item.thinkingSignature || item.signature || item.data));
          blocks.push({
            kind: isOpaque ? "redacted_thinking" : "thinking",
            role,
            timestamp,
            run_id: runId,
            model_provider: modelProvider,
            model,
            tool_call_id: null,
            tool_name: null,
            text: isOpaque ? null : thinkingText,
            tool_input: null,
            tool_output: null,
            is_error: false,
            opaque_reason: isOpaque ? "provider_redacted_thinking" : null,
            compaction: null,
          });
          continue;
        }

        if (bType === "redacted_thinking") {
          blocks.push({
            kind: "redacted_thinking",
            role,
            timestamp,
            run_id: runId,
            model_provider: modelProvider,
            model,
            tool_call_id: null,
            tool_name: null,
            text: null,
            tool_input: null,
            tool_output: null,
            is_error: false,
            opaque_reason: "provider_redacted_thinking",
            compaction: null,
          });
          continue;
        }

        if (
          bType === "toolcall" ||
          bType === "tool_use" ||
          bType === "tooluse" ||
          bType === "functioncall" ||
          bType === "function_call"
        ) {
          const rawArgs = item.arguments ?? item.input ?? item.parameters ?? null;
          blocks.push({
            kind: "tool_call",
            role,
            timestamp,
            run_id: runId,
            model_provider: modelProvider,
            model,
            tool_call_id:
              typeof item.id === "string"
                ? item.id
                : typeof item.toolCallId === "string"
                  ? item.toolCallId
                  : null,
            tool_name: typeof item.name === "string" ? item.name : null,
            text: null,
            tool_input: tryParseJsonObject(rawArgs),
            tool_output: null,
            is_error: false,
            opaque_reason: null,
            compaction: null,
          });
          continue;
        }

        if (bType === "toolresult" || bType === "tool_result") {
          blocks.push({
            kind: "tool_result",
            role,
            timestamp,
            run_id: runId,
            model_provider: modelProvider,
            model,
            tool_call_id:
              typeof item.tool_use_id === "string"
                ? item.tool_use_id
                : typeof item.toolCallId === "string"
                  ? item.toolCallId
                  : typeof item.id === "string"
                    ? item.id
                    : null,
            tool_name:
              typeof item.name === "string"
                ? item.name
                : typeof item.toolName === "string"
                  ? item.toolName
                  : null,
            text: null,
            tool_input: null,
            tool_output: extractToolResultPayload(item, null),
            is_error: item.is_error === true || item.isError === true,
            opaque_reason: null,
            compaction: null,
          });
          continue;
        }

        if (bType === "text" || bType === "output_text" || bType === "input_text") {
          blocks.push({
            kind:
              role === "user"
                ? "user_message"
                : role === "assistant"
                  ? "assistant_message"
                  : "message",
            role,
            timestamp,
            run_id: runId,
            model_provider: modelProvider,
            model,
            tool_call_id: null,
            tool_name: null,
            text: typeof item.text === "string" ? item.text : "",
            tool_input: null,
            tool_output: null,
            is_error: false,
            opaque_reason: null,
            compaction: null,
          });
          continue;
        }

        // Preserve other structured content blocks (e.g. image metadata, custom blocks)
        // as sanitized structured tool/message payloads without dropping history.
        blocks.push({
          kind:
            role === "user"
              ? "user_message"
              : role === "assistant"
                ? "assistant_message"
                : "message",
          role,
          timestamp,
          run_id: runId,
          model_provider: modelProvider,
          model,
          tool_call_id: null,
          tool_name: null,
          text: typeof item.text === "string" ? item.text : null,
          tool_input: null,
          tool_output: typeof item.text === "string" ? null : item,
          is_error: false,
          opaque_reason: bType ? "content_block:" + bType : null,
          compaction: null,
        });
      }
      return blocks;
    }

    // Message with empty/non-array content.
    blocks.push({
      kind:
        role === "user"
          ? "user_message"
          : role === "assistant"
            ? "assistant_message"
            : "message",
      role,
      timestamp,
      run_id: runId,
      model_provider: modelProvider,
      model,
      tool_call_id: null,
      tool_name: null,
      text: "",
      tool_input: null,
      tool_output: null,
      is_error: msg.isError === true,
      opaque_reason: null,
      compaction: null,
    });
    return blocks;
  }

  if (rawType === "compaction" || rawType === "branch_summary") {
    blocks.push({
      kind: "compaction",
      role: "system",
      timestamp,
      run_id: runId,
      model_provider: modelProvider,
      model,
      tool_call_id: null,
      tool_name: null,
      text: typeof envelope.summary === "string" ? envelope.summary : null,
      tool_input: null,
      tool_output: null,
      is_error: false,
      opaque_reason: null,
      compaction: {
        type: rawType,
        first_kept_entry_id: envelope.firstKeptEntryId ?? null,
        tokens_before: envelope.tokensBefore ?? null,
        summary: envelope.summary ?? null,
      },
    });
    return blocks;
  }

  // Session header, model_change, thinking_level_change, custom, reset, etc.
  blocks.push({
    kind: "session_event",
    role: "system",
    timestamp,
    run_id: runId,
    model_provider: modelProvider,
    model,
    tool_call_id: null,
    tool_name: null,
    text: typeof envelope.customType === "string" ? envelope.customType : rawType,
    tool_input: null,
    tool_output: envelope,
    is_error: false,
    opaque_reason: null,
    compaction: null,
  });
  return blocks;
};

const extractTranscriptEnvelope = (
  envelope,
  {
    agentId,
    sessionId,
    scopeKey,
    parentSessionId = null,
    subagentId = null,
    isSidechain = false,
    seq,
    source = "sqlite",
    identity = null,
    defaultTimestampMs = 0,
    defaultModelProvider = null,
    defaultModel = null,
    echoKeyBytes,
  },
) => {
  const sessionIdHash = sha256Hex16(sessionId);
  const conversationKey = sessionId;
  const conversationKeyHash = sessionIdHash;

  const rawBlocks = normalizeRawBlocksFromEnvelope(envelope, defaultTimestampMs);
  const explicitEnvId =
    typeof envelope?.id === "string" && envelope.id.trim()
      ? envelope.id.trim()
      : typeof identity?.event_id === "string" && identity.event_id.trim()
        ? identity.event_id.trim()
        : null;
  const parentEnvelopeId =
    typeof envelope?.parentId === "string" && envelope.parentId.trim()
      ? envelope.parentId.trim()
      : typeof identity?.parent_id === "string" && identity.parent_id.trim()
        ? identity.parent_id.trim()
        : null;

  // Canonical envelope hash computed over normalized pre-redaction blocks so
  // live SQLite and .zst archives hash identically even if DB-only metadata differs.
  const canonicalBlocks = rawBlocks.map((b, blockIndex) => {
    const hashPayload = canonicalJson({
      kind: b.kind,
      role: b.role,
      text: b.text,
      tool_call_id: b.tool_call_id,
      tool_name: b.tool_name,
      tool_input: b.tool_input,
      tool_output: b.tool_output,
      is_error: b.is_error,
      opaque_reason: b.opaque_reason,
      compaction: b.compaction,
    });
    const contentHmac16 = computeContentHmac16(echoKeyBytes, hashPayload);
    const fallbackId = explicitEnvId
      ? null
      : computeFallbackEnvelopeId(
          echoKeyBytes,
          canonicalJson([b.timestamp, b.kind, blockIndex, contentHmac16]),
        );
    const eventId = makeOpenclawTranscriptEventId({
      agentId,
      sessionIdHash,
      envId: explicitEnvId,
      fallbackId,
      blockIndex,
      contentHmac16,
    });
    return {
      blockIndex,
      contentHmac16,
      fallbackId,
      eventId,
      draft: {
        schema_version: kSchemaVersion,
        event_id: eventId,
        harness: "openclaw",
        agent_id: agentId,
        session_id: sessionId,
        session_id_hash: sessionIdHash,
        ["conversation_key"]: conversationKey,
        conversation_key_hash: conversationKeyHash,
        scope_key: scopeKey || null,
        parent_session_id: parentSessionId,
        subagent_id: subagentId,
        is_sidechain: Boolean(isSidechain),
        stream: "transcript",
        source,
        seq,
        block_index: blockIndex,
        base_envelope_id: explicitEnvId || fallbackId,
        parent_envelope_id: parentEnvelopeId,
        revision: 0,
        timestamp: b.timestamp,
        kind: b.kind,
        role: b.role,
        model_provider: b.model_provider || defaultModelProvider || null,
        model: b.model || defaultModel || null,
        run_id: b.run_id,
        tool_call_id: b.tool_call_id,
        tool_name: b.tool_name,
        text: b.text,
        tool_input: b.tool_input,
        tool_output: b.tool_output,
        is_error: b.is_error,
        opaque_reason: b.opaque_reason,
        runtime_event: null,
        compaction: b.compaction,
        gap: null,
        truncated: false,
      },
    };
  });

  const baseEnvelopeId =
    explicitEnvId ||
    (canonicalBlocks[0] ? canonicalBlocks[0].fallbackId : computeFallbackEnvelopeId(echoKeyBytes, canonicalJson(envelope)));
  const envelopeHmac16 = computeEnvelopeHmac16(
    echoKeyBytes,
    canonicalJson(canonicalBlocks.map((c) => [c.blockIndex, c.contentHmac16])),
  );

  return {
    baseEnvelopeId,
    envelopeHmac16,
    blocks: canonicalBlocks,
  };
};

const extractTrajectoryEvent = (
  row,
  parsedPayload,
  {
    agentId,
    sessionId,
    scopeKey,
    parentSessionId = null,
    subagentId = null,
    isSidechain = false,
    defaultModelProvider = null,
    defaultModel = null,
    echoKeyBytes = null,
  },
) => {
  const sessionIdHash = sha256Hex16(sessionId);
  const eventType =
    typeof parsedPayload?.type === "string"
      ? parsedPayload.type
      : typeof parsedPayload?.event === "string"
        ? parsedPayload.event
        : "runtime";
  const timestamp = toIsoTimestamp(
    parsedPayload?.ts ?? parsedPayload?.timestamp,
    row.created_at,
  );
  const runId =
    typeof row.run_id === "string" && row.run_id
      ? row.run_id
      : typeof parsedPayload?.runId === "string"
        ? parsedPayload.runId
        : null;
  const toolCallId =
    typeof parsedPayload?.toolCallId === "string"
      ? parsedPayload.toolCallId
      : typeof parsedPayload?.tool_call_id === "string"
        ? parsedPayload.tool_call_id
        : null;
  const toolName =
    typeof parsedPayload?.toolName === "string"
      ? parsedPayload.toolName
      : typeof parsedPayload?.tool_name === "string"
        ? parsedPayload.tool_name
        : typeof parsedPayload?.name === "string"
          ? parsedPayload.name
          : null;
  const contentHmac16 = computeTrajectoryContentHmac16({
    row,
    parsedPayload,
    echoKeyBytes,
  });
  const eventId = makeOpenclawTrajectoryEventId({
    agentId,
    sessionIdHash,
    seq: row.seq,
    contentHmac16,
  });
  return {
    schema_version: kSchemaVersion,
    event_id: eventId,
    harness: "openclaw",
    agent_id: agentId,
    session_id: sessionId,
    session_id_hash: sessionIdHash,
    conversation_key: sessionId,
    conversation_key_hash: sessionIdHash,
    scope_key: scopeKey || null,
    parent_session_id: parentSessionId,
    subagent_id: subagentId,
    is_sidechain: Boolean(isSidechain),
    stream: "trajectory",
    source: "sqlite",
    seq: row.seq,
    block_index: 0,
    base_envelope_id: eventId,
    parent_envelope_id: null,
    revision: 0,
    timestamp,
    kind: "runtime_event",
    role: "system",
    model_provider:
      typeof parsedPayload?.provider === "string"
        ? parsedPayload.provider
        : defaultModelProvider || null,
    model:
      typeof parsedPayload?.model === "string"
        ? parsedPayload.model
        : defaultModel || null,
    run_id: runId,
    tool_call_id: toolCallId,
    tool_name: toolName,
    text: null,
    tool_input: null,
    tool_output: null,
    is_error: parsedPayload?.isError === true || parsedPayload?.ok === false,
    opaque_reason: null,
    runtime_event: {
      event_type: eventType,
      run_id: runId,
      payload: parsedPayload,
    },
    compaction: null,
    gap: null,
    truncated: false,
  };
};

const buildGapEvent = ({
  agentId,
  sessionId,
  scopeKey,
  parentSessionId = null,
  subagentId = null,
  isSidechain = false,
  stream,
  reason,
  expectedFromSeq = null,
  observedToSeq = null,
  detail = "",
  timestamp,
}) => {
  const sessionIdHash = sha256Hex16(sessionId);
  const ts = toIsoTimestamp(timestamp, Date.now());
  const eventId = makeOpenclawGapEventId({
    agentId,
    sessionIdHash,
    stream,
    reason,
    expectedFromSeq,
    observedToSeq,
    timestamp: ts,
  });
  return {
    schema_version: kSchemaVersion,
    event_id: eventId,
    harness: "openclaw",
    agent_id: agentId,
    session_id: sessionId,
    session_id_hash: sessionIdHash,
    conversation_key: sessionId,
    conversation_key_hash: sessionIdHash,
    scope_key: scopeKey || null,
    parent_session_id: parentSessionId,
    subagent_id: subagentId,
    is_sidechain: Boolean(isSidechain),
    stream,
    source: "producer",
    seq: typeof expectedFromSeq === "number" ? expectedFromSeq : 0,
    block_index: 0,
    base_envelope_id: eventId,
    parent_envelope_id: null,
    revision: 0,
    timestamp: ts,
    kind: "gap_marker",
    role: "system",
    model_provider: null,
    model: null,
    run_id: null,
    tool_call_id: null,
    tool_name: null,
    text: null,
    tool_input: null,
    tool_output: null,
    is_error: false,
    opaque_reason: null,
    runtime_event: null,
    compaction: null,
    gap: {
      reason,
      stream,
      expected_from_seq: expectedFromSeq,
      observed_to_seq: observedToSeq,
      detail,
    },
    truncated: false,
    redaction: {
      redacted: false,
      counts: {},
      depth_truncated: false,
    },
  };
};

module.exports = {
  sha256Hex16,
  canonicalJson,
  toIsoTimestamp,
  makeOpenclawTranscriptEventId,
  makeOpenclawTrajectoryEventId,
  computeTrajectoryContentHmac16,
  makeOpenclawGapEventId,
  extractTranscriptEnvelope,
  extractTrajectoryEvent,
  buildGapEvent,
};
