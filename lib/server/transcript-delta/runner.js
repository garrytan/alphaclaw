"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {
  parseTelegramSessionKey,
  parseSessionDeliveryRoute,
} = require("../utils/session-keys");
const { redactSecretText } = require("../utils/redact");
const { timingSafeStringEqual } = require("../utils/timing-safe");
const {
  kProtocolVersion,
  kSchemaVersion,
  kProducerName,
  kExpectedOpenclawAgentSchemaVersion,
  kDefaultCheckpointMaxEvents,
  kDefaultCheckpointMaxBytes,
  kMaxFrameBytes,
  kMaxRecentEnvelopesPerSession,
  kRedactionVersion,
  isValidTraceAgentId,
} = require("./constants");
const {
  TraceEchoKeyError,
  loadEchoHmacKeyFile,
} = require("./key-file");
const {
  TraceCursorError,
  parseCursorInputObject,
  readCursorFromStream,
  readCursorFromFile,
} = require("./cursor");
const {
  TraceRedactionError,
  EchoSet,
  planRedaction,
  redactStructuredValue,
  applyBlockSizeCap,
  assertNoLeakedSecrets,
} = require("./redact");
const {
  sha256Hex16,
  toIsoTimestamp,
  extractTranscriptEnvelope,
  extractTrajectoryEvent,
  buildGapEvent,
} = require("./canonical");
const {
  isSqliteBusyError,
  openReadOnlyAgentDb,
  withReadSnapshot,
  querySessionWindows,
  querySessionWindowById,
  queryTranscriptBounds,
  queryTranscriptEventsFromSeq,
  queryTranscriptIdentitiesFromSeq,
  queryColdArchiveRow,
  queryTrajectoryBounds,
  queryTrajectoryEventsAfterSeq,
  createLazyColdLoaderFromRow,
  decodeTranscriptEventRow,
  decodeTrajectoryEventRow,
} = require("./sqlite-reader");
const {
  discoverArchiveFiles,
  compareFileToWatermark,
  streamZstdLines,
} = require("./archives");

const kValidAgentIdPattern = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const kReservedNames = new Set(["__proto__", "constructor", "prototype"]);

const readPackageVersion = () => {
  try {
    const pkg = JSON.parse(
      fs.readFileSync(path.resolve(__dirname, "..", "..", "..", "package.json"), "utf8"),
    );
    return String(pkg.version || "0.0.0");
  } catch {
    return "0.0.0";
  }
};

const resolveChannelForSession = (explicitChannel, scopeKey) => {
  const explicit = String(explicitChannel || "").trim().toLowerCase();
  if (explicit) return explicit;
  const key = String(scopeKey || "").trim();
  if (!key) return null;
  if (parseTelegramSessionKey(key)) return "telegram";
  const route = parseSessionDeliveryRoute(key);
  if (route?.channel) return String(route.channel).toLowerCase();
  return null;
};

const matchesChannelFilter = (channelFilter, resolvedChannel) => {
  if (!channelFilter || channelFilter === "all") return true;
  if (!resolvedChannel) return false;
  return resolvedChannel.toLowerCase() === channelFilter.toLowerCase();
};

const parseTimeBound = (raw, isEnd) => {
  if (!raw) return null;
  const text = String(raw).trim();
  if (!text) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) {
    const ms = Date.parse(text + (isEnd ? "T23:59:59.999Z" : "T00:00:00.000Z"));
    return Number.isFinite(ms) ? ms : null;
  }
  const ms = Date.parse(text);
  return Number.isFinite(ms) ? ms : null;
};

const discoverAgentIds = ({ openclawStateDir, agentFilter = null, fsModule = fs }) => {
  const agentsDir = path.join(openclawStateDir, "agents");
  if (!fsModule.existsSync(agentsDir)) return [];
  let entries;
  try {
    entries = fsModule.readdirSync(agentsDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const filterSet =
    Array.isArray(agentFilter) && agentFilter.length > 0
      ? new Set(agentFilter.map((a) => String(a).trim()).filter(Boolean))
      : null;

  const ids = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const id = entry.name;
    if (kReservedNames.has(id) || !kValidAgentIdPattern.test(id)) continue;
    if (filterSet && !filterSet.has(id)) continue;
    ids.push(id);
  }
  ids.sort();
  return ids;
};

const mergeCountMaps = (target, src) => {
  for (const [k, v] of Object.entries(src || {})) {
    target[k] = (target[k] || 0) + v;
  }
};

const redactEventDraft = (draft, { echoSet, leadingDangling }) => {
  const counts = {};
  let redacted = false;
  let depthTruncated = false;
  let nextDangling = leadingDangling;

  const out = { ...draft };

  if (typeof out.text === "string") {
    const useDangling =
      out.kind === "user_message" || out.kind === "assistant_message"
        ? leadingDangling
        : null;
    const res = redactStructuredValue(out.text, {
      echoSet,
      leadingDangling: useDangling,
    });
    out.text = res.value;
    if (res.redacted) redacted = true;
    if (res.depthTruncated) depthTruncated = true;
    mergeCountMaps(counts, res.counts);
    if (out.text.trim().length > 0) {
      nextDangling = res.trailingDanglingLabel || null;
    }
  }

  if (out.tool_input != null) {
    const res = redactStructuredValue(out.tool_input, { echoSet });
    out.tool_input = res.value;
    if (res.redacted) redacted = true;
    if (res.depthTruncated) depthTruncated = true;
    mergeCountMaps(counts, res.counts);
    nextDangling = null;
  }

  if (out.tool_output != null) {
    const res = redactStructuredValue(out.tool_output, { echoSet });
    out.tool_output = res.value;
    if (res.redacted) redacted = true;
    if (res.depthTruncated) depthTruncated = true;
    mergeCountMaps(counts, res.counts);
    nextDangling = null;
  }

  if (out.compaction != null) {
    const res = redactStructuredValue(out.compaction, { echoSet });
    out.compaction = res.value;
    if (res.redacted) redacted = true;
    if (res.depthTruncated) depthTruncated = true;
    mergeCountMaps(counts, res.counts);
  }

  if (out.runtime_event && out.runtime_event.payload != null) {
    const res = redactStructuredValue(out.runtime_event.payload, { echoSet });
    out.runtime_event = {
      ...out.runtime_event,
      payload: res.value,
    };
    if (res.redacted) redacted = true;
    if (res.depthTruncated) depthTruncated = true;
    mergeCountMaps(counts, res.counts);
  }

  if (out.gap && typeof out.gap.detail === "string" && out.gap.detail) {
    const res = planRedaction(out.gap.detail, { echoSet, allowEchoHarvest: false });
    out.gap = { ...out.gap, detail: res.text };
    if (res.redacted) redacted = true;
    mergeCountMaps(counts, res.counts);
  }

  const capped = applyBlockSizeCap(out);
  capped.redaction = {
    redacted,
    counts,
    depth_truncated: depthTruncated,
  };

  return {
    event: capped,
    nextDangling,
  };
};

const addRecentEnvelope = (map, envId, entry) => {
  if (map.has(envId)) {
    map.delete(envId);
  } else if (map.size >= kMaxRecentEnvelopesPerSession) {
    const oldest = map.keys().next().value;
    map.delete(oldest);
  }
  map.set(envId, entry);
};

const elevateCoverage = (current, next) => {
  if (current === "unknown" || next === "unknown") return "unknown";
  if (current === "partial" || next === "partial") return "partial";
  return "complete";
};

const buildSessionMetaFrame = ({
  agentId,
  sessionId,
  scopeKey,
  channel,
  chatType = null,
  accountId = null,
  primaryConversationId = null,
  displayName = null,
  parentSessionId = null,
  parentSessionKey = null,
  isCurrentWindow = false,
  windowStatus = null,
  source = "sqlite",
  modelProvider = null,
  model = null,
  createdAt = null,
  updatedAt = null,
  echoSet = null,
}) => {
  const sessionIdHash = sha256Hex16(sessionId);
  const safeDisplayName =
    typeof displayName === "string" && displayName
      ? planRedaction(displayName, { echoSet, allowEchoHarvest: false }).text
      : null;
  return {
    type: "session_meta",
    protocol: kProtocolVersion,
    harness: "openclaw",
    agent_id: agentId,
    session_id: sessionId,
    session_id_hash: sessionIdHash,
    conversation_key: sessionId,
    conversation_key_hash: sessionIdHash,
    scope_key: scopeKey || null,
    channel: channel || null,
    chat_type: chatType || null,
    account_id: accountId || null,
    primary_conversation_id: primaryConversationId || null,
    display_name: safeDisplayName,
    parent_session_id: parentSessionId || null,
    ["parent_session_key"]: parentSessionKey || null,
    is_current_window: Boolean(isCurrentWindow),
    window_status: windowStatus || null,
    source,
    model_provider: modelProvider || null,
    model: model || null,
    created_at: createdAt != null ? toIsoTimestamp(createdAt) : null,
    updated_at: updatedAt != null ? toIsoTimestamp(updatedAt) : null,
  };
};

const runTranscriptDelta = async ({
  openclawStateDir,
  echoHmacKeyFile = null,
  cursorStdin = false,
  cursorFile = null,
  cursorJsonText = null,
  stdinStream = process.stdin,
  channel = null,
  agents = null,
  session = null,
  includeArchives = false,
  from = null,
  to = null,
  hostId = null,
  maxBytes = null,
  maxEvents = null,
  checkpointMaxEvents = kDefaultCheckpointMaxEvents,
  checkpointMaxBytes = kDefaultCheckpointMaxBytes,
  budgetMs = null,
  env = process.env,
  fsModule = fs,
  skipModeCheck = false,
  producerVersion: producerVersionOverride = null,
  now = () => Date.now(),
  onFrame = null,
  stdout = process.stdout,
} = {}) => {
  const startMs = now();
  const producerVersion =
    typeof producerVersionOverride === "string" && producerVersionOverride
      ? producerVersionOverride
      : readPackageVersion();
  const fromMs = parseTimeBound(from, false);
  const toMs = parseTimeBound(to, true);

  let bytesEmitted = 0;
  let eventsEmitted = 0;
  let gapsDetected = 0;
  let errorCount = 0;
  let agentsScanned = 0;
  let sessionsScanned = 0;
  let budgetExhausted = false;

  const waitForStdoutDrain = (stream) =>
    new Promise((resolve, reject) => {
      if (!stream || stream.destroyed || !stream.writable) {
        resolve();
        return;
      }
      const cleanup = () => {
        stream.off("drain", onDrain);
        stream.off("close", onClose);
        stream.off("error", onError);
      };
      const onDrain = () => {
        cleanup();
        resolve();
      };
      const onClose = () => {
        cleanup();
        resolve();
      };
      const onError = (err) => {
        cleanup();
        reject(err);
      };
      stream.once("drain", onDrain);
      stream.once("close", onClose);
      stream.once("error", onError);
    });

  const writeRawLine = async (line, frame) => {
    const byteLen = Buffer.byteLength(line, "utf8") + 1;
    if (byteLen > kMaxFrameBytes) {
      throw new TraceRedactionError(
        "Outbound frame exceeded MAX_FRAME_BYTES (" + kMaxFrameBytes + ").",
      );
    }
    bytesEmitted += byteLen;
    if (onFrame) {
      onFrame(line, frame);
    } else if (stdout) {
      const ok = stdout.write(line + "\n");
      if (ok === false && typeof stdout.once === "function") {
        await waitForStdoutDrain(stdout);
      }
    }
    return byteLen;
  };

  const emitSafeFrame = async (frame, { echoSet = null, skipLeakCheck = false } = {}) => {
    const line = JSON.stringify(frame);
    if (!skipLeakCheck) {
      assertNoLeakedSecrets(line, { echoSet });
    }
    return writeRawLine(line, frame);
  };

  const emitErrorFrame = async ({ code, fatal = false, agentId = null, sessionId = null, message }) => {
    errorCount += 1;
    const safeMsg = redactSecretText(String(message || "Unknown producer error"));
    await emitSafeFrame(
      {
        type: "producer_error",
        protocol: kProtocolVersion,
        code,
        fatal: Boolean(fatal),
        agent_id: agentId,
        session_id: sessionId,
        message: safeMsg,
      },
      { skipLeakCheck: true },
    );
  };

  const isBudgetExhausted = () => {
    if (budgetExhausted) return true;
    if (typeof maxBytes === "number" && maxBytes > 0 && bytesEmitted >= maxBytes) {
      budgetExhausted = true;
      return true;
    }
    if (typeof maxEvents === "number" && maxEvents > 0 && eventsEmitted >= maxEvents) {
      budgetExhausted = true;
      return true;
    }
    if (typeof budgetMs === "number" && budgetMs > 0 && now() - startMs >= budgetMs) {
      budgetExhausted = true;
      return true;
    }
    return false;
  };

  // 1. Load & verify echo HMAC key file (fail-closed if missing/loose/invalid).
  let echoKey;
  try {
    echoKey = loadEchoHmacKeyFile({
      keyFilePath: echoHmacKeyFile,
      env,
      fsModule,
      skipModeCheck,
    });
  } catch (err) {
    await emitErrorFrame({
      code: err?.code || "trace_echo_key_mismatch",
      fatal: true,
      message: err?.message || "Echo HMAC key validation failed.",
    });
    return {
      ok: false,
      exitCode: 1,
      errorCode: err?.code || "trace_echo_key_mismatch",
      eventsEmitted,
      bytesEmitted,
    };
  }

  // 2. Load & verify cursor input (--cursor-stdin or --cursor-file) + echo_hmac_key_id handshake.
  let cursor;
  try {
    let rawCursorText = "";
    if (typeof cursorJsonText === "string") {
      rawCursorText = cursorJsonText;
    } else if (cursorStdin) {
      rawCursorText = await readCursorFromStream(stdinStream);
    } else if (cursorFile) {
      rawCursorText = readCursorFromFile(cursorFile, { fsModule, skipModeCheck });
    }
    cursor = parseCursorInputObject(rawCursorText, {
      expectedEchoKeyId: echoKey.keyId,
    });
  } catch (err) {
    const code =
      err instanceof TraceEchoKeyError
        ? err.code
        : err instanceof TraceCursorError
          ? err.code
          : "trace_cursor_invalid";
    await emitErrorFrame({
      code,
      fatal: true,
      message: err?.message || "Cursor validation failed.",
    });
    return {
      ok: false,
      exitCode: 1,
      errorCode: code,
      eventsEmitted,
      bytesEmitted,
    };
  }

  const effectiveHostId = hostId || cursor.host_id || os.hostname() || "host-unknown";

  // Validate any caller-supplied agent filter IDs fail-closed before scanning.
  if (Array.isArray(agents)) {
    for (const candidateAgentId of agents) {
      if (!isValidTraceAgentId(candidateAgentId)) {
        await emitErrorFrame({
          code: "trace_cursor_invalid",
          fatal: true,
          message: "Invalid agent_id filter: " + JSON.stringify(String(candidateAgentId)),
        });
        return {
          ok: false,
          exitCode: 1,
          errorCode: "trace_cursor_invalid",
          eventsEmitted,
          bytesEmitted,
        };
      }
    }
  }

  // 3. Emit producer_hello.
  await emitSafeFrame({
    type: "producer_hello",
    protocol: kProtocolVersion,
    schema_version: kSchemaVersion,
    producer: kProducerName,
    producer_version: producerVersion,
    openclaw_schema_version: kExpectedOpenclawAgentSchemaVersion,
    host_id: effectiveHostId,
    echo_hmac_key_id: echoKey.keyId,
    echo_state: "keyed",
    redaction_version: kRedactionVersion,
    checkpoint_max_events: checkpointMaxEvents,
    checkpoint_max_bytes: checkpointMaxBytes,
  });

  // 4. Discover agents and stream live SQLite + optional .zst archive backfill.
  const discoveredAgents = discoverAgentIds({
    openclawStateDir,
    agentFilter: agents,
    fsModule,
  });

  // Also include any cursor-tracked agents not present on disk (if matching filter)
  // so vanished sessions get reconciled honestly.
  const agentSet = new Set(discoveredAgents);
  const agentFilterSet =
    Array.isArray(agents) && agents.length > 0 ? new Set(agents) : null;
  for (const cursorAgentId of cursor.agents.keys()) {
    if (!isValidTraceAgentId(cursorAgentId)) continue;
    if (agentFilterSet && !agentFilterSet.has(cursorAgentId)) continue;
    if (!agentSet.has(cursorAgentId)) {
      agentSet.add(cursorAgentId);
    }
  }
  const allAgentIds = [...agentSet].sort();
  const agentsRootDir = path.resolve(openclawStateDir, "agents");

  const pollTimestampIso = new Date(now()).toISOString();

  try {
    for (const agentId of allAgentIds) {
      if (isBudgetExhausted()) break;
      if (!isValidTraceAgentId(agentId)) continue;
      const agentDir = path.resolve(agentsRootDir, agentId);
      const relAgent = path.relative(agentsRootDir, agentDir);
      if (!relAgent || relAgent.startsWith("..") || path.isAbsolute(relAgent)) {
        continue;
      }
      agentsScanned += 1;

      const agentCursor = cursor.agents.get(agentId) || {
        archive_watermark: null,
        sessions: new Map(),
      };
      const dbPath = path.join(agentDir, "agent", "openclaw-agent.sqlite");
      const sessionsDir = path.join(agentDir, "sessions");

      // Maintain live per-session EchoSet + recentEnvelopes map across live SQLite
      // and .zst archive pass for this agent so live + archive deduplicates cleanly.
      const sessionRuntimeState = new Map();
      const getOrCreateSessionState = (sessionId, scopeKeyHint = null) => {
        if (sessionRuntimeState.has(sessionId)) {
          const existing = sessionRuntimeState.get(sessionId);
          if (!existing.scopeKey && scopeKeyHint) existing.scopeKey = scopeKeyHint;
          return existing;
        }
        const prev = agentCursor.sessions.get(sessionId) || null;
        const echoSet = new EchoSet({
          keyBytes: echoKey.keyBytes,
          initialDigests: prev?.echo_digests || [],
        });
        const recentEnvelopes = new Map(prev?.recent_envelopes || []);
        const state = {
          sessionId,
          scopeKey: scopeKeyHint || prev?.scope_key || null,
          generation: prev?.generation || null,
          lastTranscriptSeq: prev ? prev.last_transcript_seq : -1,
          nextTranscriptBlockIndex: prev ? prev.next_transcript_block_index : 0,
          lastTrajectorySeq: prev ? prev.last_trajectory_seq : -1,
          trailingDanglingLabel: prev?.trailing_dangling_label || null,
          echoSet,
          recentEnvelopes,
          coverage: "complete",
          gapDetected: false,
          metaEmitted: false,
          prevCursor: prev,
        };
        sessionRuntimeState.set(sessionId, state);
        return state;
      };

      const windowBySessionId = new Map();
      const seenWindowSessionIds = new Set();

      if (fsModule.existsSync(dbPath)) {
        let db = null;
        try {
          db = openReadOnlyAgentDb(dbPath);
          const windows = withReadSnapshot(db, (snapDb) => querySessionWindows(snapDb));
            // Build lookup from session_key -> current_session_id for parent_session_id resolution.
            const currentByKey = new Map();
            for (const w of windows) {
              if (w.session_key && w.current_session_id) {
                currentByKey.set(w.session_key, w.current_session_id);
              }
              seenWindowSessionIds.add(w.session_id);
              windowBySessionId.set(w.session_id, w);
            }

            // 4a. Window-inventory reconciliation: tracked sessions that vanished from session_windows.
            for (const [trackedSessionId, prev] of agentCursor.sessions.entries()) {
              if (isBudgetExhausted()) break;
              if (session && trackedSessionId !== session) continue;
              if (seenWindowSessionIds.has(trackedSessionId)) continue;
              const resolvedCh = resolveChannelForSession(null, prev.scope_key);
              if (!matchesChannelFilter(channel, resolvedCh)) continue;

              const st = getOrCreateSessionState(trackedSessionId, prev.scope_key);
              st.coverage = "unknown";
              st.gapDetected = true;
              sessionsScanned += 1;

              await emitSafeFrame(
                buildSessionMetaFrame({
                  agentId,
                  sessionId: trackedSessionId,
                  scopeKey: st.scopeKey,
                  channel: resolvedCh,
                  isCurrentWindow: false,
                  windowStatus: "evicted",
                  source: "reconciled",
                  echoSet: st.echoSet,
                }),
                { echoSet: st.echoSet },
              );
              st.metaEmitted = true;

              const gapEv = buildGapEvent({
                agentId,
                sessionId: trackedSessionId,
                scopeKey: st.scopeKey,
                stream: "session",
                reason: "reset_eviction",
                expectedFromSeq: st.lastTranscriptSeq >= 0 ? st.lastTranscriptSeq + 1 : 0,
                observedToSeq: null,
                detail:
                  "Tracked session window no longer exists in session_windows (reset or eviction cascade).",
                timestamp: pollTimestampIso,
              });
              await emitSafeFrame(
                { type: "event", protocol: kProtocolVersion, event: gapEv },
                { echoSet: st.echoSet },
              );
              eventsEmitted += 1;
              gapsDetected += 1;

              await emitSafeFrame(
                {
                  type: "session_cursor",
                  protocol: kProtocolVersion,
                  agent_id: agentId,
                  session_id: trackedSessionId,
                  ["scope_key"]: st.scopeKey,
                  generation: st.generation,
                  last_transcript_seq: st.lastTranscriptSeq,
                  next_transcript_block_index: st.nextTranscriptBlockIndex,
                  last_trajectory_seq: st.lastTrajectorySeq,
                  last_polled_at: pollTimestampIso,
                  archive_watermark_step: null,
                  recent_envelopes_delta: {},
                  echo_digests_delta: st.echoSet.drainDelta(),
                  echo_capacity_overflow: st.echoSet.overflow,
                  trailing_dangling_label: st.trailingDanglingLabel,
                  coverage: "unknown",
                  gap_detected: true,
                  complete_for_session: true,
                },
                { echoSet: st.echoSet },
              );
            }

            // 4b. Process every active + non-current session window matching filters.
            for (const w of windows) {
              if (isBudgetExhausted()) break;
              if (session && w.session_id !== session) continue;
              const resolvedCh = resolveChannelForSession(w.channel, w.session_key);
              if (!matchesChannelFilter(channel, resolvedCh)) continue;

              const st = getOrCreateSessionState(w.session_id, w.session_key);
              const prevGen = st.prevCursor ? st.prevCursor.generation : null;

              // Acquire one short BEGIN DEFERRED read snapshot for this single session
              // window, re-read its session_windows + transcript_rewrite_watermarks row
              // in the SAME snapshot as its rows so mid-run rewrites never see stale
              // generation metadata, and release BEFORE redaction and async stdout writes.
              const windowSnapshot = withReadSnapshot(db, (snapDb) => {
                const freshWin = querySessionWindowById(snapDb, w.session_id);
                if (!freshWin) {
                  // Window was evicted between the inventory read and this snapshot;
                  // skip cleanly so the next poll's reconcile path emits reset_eviction.
                  return null;
                }
                const snapCurrentGen = freshWin.watermark_generation || null;
                const snapGenerationChanged =
                  Boolean(st.prevCursor) &&
                  st.lastTranscriptSeq >= 0 &&
                  snapCurrentGen !== null &&
                  snapCurrentGen !== prevGen;

                const snapTBounds = queryTranscriptBounds(snapDb, w.session_id);
                const snapRBounds = queryTrajectoryBounds(snapDb, w.session_id);
                const snapHasNewTranscript =
                  snapGenerationChanged ||
                  st.nextTranscriptBlockIndex > 0 ||
                  (snapTBounds.row_count > 0 &&
                    (snapTBounds.max_seq > st.lastTranscriptSeq ||
                      (st.lastTranscriptSeq >= 0 && snapTBounds.max_seq < st.lastTranscriptSeq))) ||
                  (!snapGenerationChanged && st.lastTranscriptSeq >= 0 && snapTBounds.row_count === 0);
                const snapHasNewTrajectory =
                  (snapRBounds.row_count > 0 && snapRBounds.max_seq > st.lastTrajectorySeq) ||
                  (st.lastTrajectorySeq >= 0 &&
                    (snapRBounds.row_count === 0 || snapRBounds.max_seq < st.lastTrajectorySeq));
                const snapIsBrandNew = !st.prevCursor;
                if (!snapIsBrandNew && !snapHasNewTranscript && !snapHasNewTrajectory) {
                  return null;
                }
                let snapTRows = [];
                let snapIdentities = new Map();
                let snapColdRow = null;
                if (snapHasNewTranscript) {
                  const snapStartSeq = snapGenerationChanged
                    ? 0
                    : st.nextTranscriptBlockIndex > 0
                      ? st.lastTranscriptSeq
                      : st.lastTranscriptSeq + 1;
                  snapTRows = queryTranscriptEventsFromSeq(snapDb, w.session_id, Math.max(0, snapStartSeq));
                  snapIdentities = queryTranscriptIdentitiesFromSeq(snapDb, w.session_id, Math.max(0, snapStartSeq));
                  const needsCold = snapTRows.some(
                    (r) =>
                      !(typeof r.event_json === "string" && r.event_json.length > 0) &&
                      (r.event_zstd === null || r.event_zstd === undefined),
                  );
                  if (needsCold) {
                    snapColdRow = queryColdArchiveRow(snapDb, w.session_id);
                  }
                }
                let snapRRows = [];
                if (
                  snapRBounds.row_count > 0 &&
                  !(st.lastTrajectorySeq >= 0 && snapRBounds.max_seq < st.lastTrajectorySeq)
                ) {
                  snapRRows = queryTrajectoryEventsAfterSeq(snapDb, w.session_id, st.lastTrajectorySeq);
                }
                return {
                  currentGen: snapCurrentGen,
                  generationChanged: snapGenerationChanged,
                  tBounds: snapTBounds,
                  rBounds: snapRBounds,
                  hasNewTranscript: snapHasNewTranscript,
                  hasNewTrajectory: snapHasNewTrajectory,
                  tRows: snapTRows,
                  identitiesBySeq: snapIdentities,
                  coldArchiveRow: snapColdRow,
                  rRows: snapRRows,
                };
              });

              if (!windowSnapshot) {
                continue;
              }
              const {
                currentGen,
                generationChanged,
                tBounds,
                rBounds,
                hasNewTranscript,
                tRows,
                identitiesBySeq,
                coldArchiveRow,
                rRows,
              } = windowSnapshot;

              sessionsScanned += 1;

              const parentKey = w.parent_session_key || w.node_parent_session_key || null;
              const parentSessionId = parentKey ? currentByKey.get(parentKey) || null : null;
              const isSidechain = Boolean(
                parentKey ||
                  (w.session_key && /:subagent(?::|$)/.test(w.session_key)) ||
                  w.spawned_by,
              );
              const subagentId =
                isSidechain && w.session_key
                  ? (() => {
                      const m = /:subagent:([^:]+)/.exec(w.session_key);
                      return m ? m[1] : w.spawned_by || null;
                    })()
                  : null;

              await emitSafeFrame(
                buildSessionMetaFrame({
                  agentId,
                  sessionId: w.session_id,
                  scopeKey: w.session_key,
                  channel: resolvedCh,
                  chatType: w.chat_type,
                  accountId: w.account_id,
                  primaryConversationId: w.primary_conversation_id,
                  displayName: w.display_name || w.node_display_name || null,
                  parentSessionId,
                  ["parentSessionKey"]: parentKey,
                  isCurrentWindow: w.current_session_id === w.session_id,
                  windowStatus: w.status || (w.ended_at ? "ended" : "active"),
                  source: "sqlite",
                  modelProvider: w.model_provider,
                  model: w.model,
                  createdAt: w.created_at,
                  updatedAt: w.updated_at,
                  echoSet: st.echoSet,
                }),
                { echoSet: st.echoSet },
              );
              st.metaEmitted = true;

              let pendingCheckpointEvents = 0;
              let pendingCheckpointBytes = 0;
              let recentEnvelopesDelta = {};
              let sessionIncomplete = false;

              const flushSessionCheckpoint = async ({ completeForSession }) => {
                await emitSafeFrame(
                  {
                    type: "session_cursor",
                    protocol: kProtocolVersion,
                    agent_id: agentId,
                    session_id: w.session_id,
                    ["scope_key"]: w.session_key,
                    generation: currentGen ?? st.generation,
                    last_transcript_seq: st.lastTranscriptSeq,
                    next_transcript_block_index: st.nextTranscriptBlockIndex,
                    last_trajectory_seq: st.lastTrajectorySeq,
                    last_polled_at: pollTimestampIso,
                    archive_watermark_step: null,
                    recent_envelopes_delta: recentEnvelopesDelta,
                    echo_digests_delta: st.echoSet.drainDelta(),
                    echo_capacity_overflow: st.echoSet.overflow,
                    trailing_dangling_label: st.trailingDanglingLabel,
                    coverage: st.coverage,
                    gap_detected: st.gapDetected,
                    ["complete_for_session"]: completeForSession,
                  },
                  { echoSet: st.echoSet },
                );
                pendingCheckpointEvents = 0;
                pendingCheckpointBytes = 0;
                recentEnvelopesDelta = {};
              };

              const emitGap = async ({ stream, reason, expectedFromSeq, observedToSeq, detail, coverageLevel }) => {
                st.coverage = elevateCoverage(st.coverage, coverageLevel);
                st.gapDetected = true;
                gapsDetected += 1;
                const gapEv = buildGapEvent({
                  agentId,
                  sessionId: w.session_id,
                  scopeKey: w.session_key,
                  parentSessionId,
                  subagentId,
                  isSidechain,
                  stream,
                  reason,
                  expectedFromSeq,
                  observedToSeq,
                  detail,
                  timestamp: pollTimestampIso,
                });
                const bytes = await emitSafeFrame(
                  { type: "event", protocol: kProtocolVersion, event: gapEv },
                  { echoSet: st.echoSet },
                );
                eventsEmitted += 1;
                pendingCheckpointEvents += 1;
                pendingCheckpointBytes += bytes;
              };

              // --- Transcript stream ---
              if (hasNewTranscript) {
                const prevTranscriptSeqBeforeGen = st.lastTranscriptSeq;
                if (generationChanged) {
                  // Under a new rewrite generation, seq restarts from 0 (and may
                  // shrink below the old high-water mark after compaction). Reset
                  // seq state before scanning; unchanged envelopes still dedup
                  // with 0 duplicates via st.recentEnvelopes.
                  st.generation = currentGen;
                  st.lastTranscriptSeq = -1;
                  st.nextTranscriptBlockIndex = 0;
                  if (tBounds.row_count === 0 && prevTranscriptSeqBeforeGen >= 0) {
                    await emitGap({
                      stream: "transcript",
                      reason: "unobserved_window",
                      expectedFromSeq: 0,
                      observedToSeq: null,
                      detail: "Transcript rewrite generation changed and left zero transcript_events rows.",
                      coverageLevel: "unknown",
                    });
                  }
                } else if (
                  st.lastTranscriptSeq >= 0 &&
                  (tBounds.row_count === 0 || tBounds.max_seq < st.lastTranscriptSeq)
                ) {
                  await emitGap({
                    stream: "transcript",
                    reason: "unobserved_window",
                    expectedFromSeq: st.lastTranscriptSeq + 1,
                    observedToSeq: tBounds.row_count > 0 ? tBounds.max_seq : null,
                    detail:
                      tBounds.row_count === 0
                        ? "Transcript rows disappeared below cursor without a watermark generation change."
                        : "Transcript max_seq regressed below cursor without a watermark generation change.",
                    coverageLevel: "unknown",
                  });
                }

                const loadCold = createLazyColdLoaderFromRow({
                  archiveRow: coldArchiveRow,
                  sessionsDir,
                  fsModule,
                });

                let expectedNextTranscriptSeq =
                  !generationChanged && st.lastTranscriptSeq >= 0
                    ? st.nextTranscriptBlockIndex > 0
                      ? st.lastTranscriptSeq
                      : st.lastTranscriptSeq + 1
                    : null;

                let coldErrorReported = false;

                for (const row of tRows) {
                  if (isBudgetExhausted()) {
                    sessionIncomplete = true;
                    break;
                  }

                  if (expectedNextTranscriptSeq !== null && row.seq > expectedNextTranscriptSeq) {
                    const isPrefix =
                      expectedNextTranscriptSeq === st.lastTranscriptSeq + 1 &&
                      row.seq === tRows[0].seq;
                    await emitGap({
                      stream: "transcript",
                      reason: isPrefix ? "transcript_prefix_gap" : "transcript_interior_gap",
                      expectedFromSeq: expectedNextTranscriptSeq,
                      observedToSeq: row.seq - 1,
                      detail: "Missing transcript_events seq range.",
                      coverageLevel: "partial",
                    });
                  }
                  expectedNextTranscriptSeq = row.seq + 1;

                  let decoded;
                  try {
                    decoded = decodeTranscriptEventRow(row, { loadCold });
                  } catch (err) {
                    await emitErrorFrame({
                      code: err?.code || "archive_decode_error",
                      fatal: false,
                      agentId,
                      sessionId: w.session_id,
                      message: err?.message || "Failed to decode transcript row seq " + row.seq,
                    });
                    await emitGap({
                      stream: "transcript",
                      reason: "archive_decode_error",
                      expectedFromSeq: row.seq,
                      observedToSeq: row.seq,
                      detail: err?.message || "Corrupt or oversized transcript row.",
                      coverageLevel: "partial",
                    });
                    st.lastTranscriptSeq = row.seq;
                    st.nextTranscriptBlockIndex = 0;
                    continue;
                  }

                  if (decoded.kind === "cold_missing") {
                    if (!coldErrorReported) {
                      coldErrorReported = true;
                      await emitErrorFrame({
                        code: decoded.error?.code || "cold_storage_missing",
                        fatal: false,
                        agentId,
                        sessionId: w.session_id,
                        message: decoded.error?.message || "Cold storage archive unavailable.",
                      });
                    }
                    await emitGap({
                      stream: "transcript",
                      reason: "cold_storage_missing",
                      expectedFromSeq: row.seq,
                      observedToSeq: row.seq,
                      detail: decoded.error?.message || "Cold archive missing or failed verification.",
                      coverageLevel: "partial",
                    });
                    st.lastTranscriptSeq = row.seq;
                    st.nextTranscriptBlockIndex = 0;
                    continue;
                  }

                  let parsedEnv;
                  try {
                    parsedEnv = JSON.parse(decoded.jsonText);
                  } catch {
                    await emitGap({
                      stream: "transcript",
                      reason: "archive_decode_error",
                      expectedFromSeq: row.seq,
                      observedToSeq: row.seq,
                      detail: "Malformed JSON in transcript_events seq " + row.seq,
                      coverageLevel: "partial",
                    });
                    st.lastTranscriptSeq = row.seq;
                    st.nextTranscriptBlockIndex = 0;
                    continue;
                  }

                  const identity = identitiesBySeq.get(row.seq) || decoded.coldIdentity || null;
                  const extracted = extractTranscriptEnvelope(parsedEnv, {
                    agentId,
                    sessionId: w.session_id,
                    scopeKey: w.session_key,
                    parentSessionId,
                    subagentId,
                    isSidechain,
                    seq: row.seq,
                    source: decoded.cold ? "cold_archive" : "sqlite",
                    identity,
                    defaultTimestampMs: row.created_at,
                    defaultModelProvider: w.model_provider,
                    defaultModel: w.model,
                    echoKeyBytes: echoKey.keyBytes,
                  });

                  const isResumingMidEnvelope =
                    !generationChanged &&
                    row.seq === st.lastTranscriptSeq &&
                    st.nextTranscriptBlockIndex > 0;

                  const prevEnv = st.recentEnvelopes.get(extracted.baseEnvelopeId);
                  let revision = 0;

                  if (prevEnv) {
                    const sameEnvelope = timingSafeStringEqual(
                      prevEnv.h,
                      extracted.envelopeHmac16,
                    );
                    if (!isResumingMidEnvelope && sameEnvelope) {
                      // Unchanged envelope on generation bump or overlap: 0 duplicates!
                      st.lastTranscriptSeq = Math.max(st.lastTranscriptSeq, row.seq);
                      st.nextTranscriptBlockIndex = 0;
                      continue;
                    }
                    revision = sameEnvelope ? prevEnv.r || 0 : (prevEnv.r || 0) + 1;
                  }

                  const startBlock = isResumingMidEnvelope ? st.nextTranscriptBlockIndex : 0;
                  const totalBlocks = extracted.blocks.length;

                  for (let bi = startBlock; bi < totalBlocks; bi += 1) {
                    const blockEntry = extracted.blocks[bi];
                    const draft = { ...blockEntry.draft, revision };
                    const tsMs = Date.parse(draft.timestamp);
                    const withinTimeRange =
                      (fromMs === null || tsMs >= fromMs) &&
                      (toMs === null || tsMs <= toMs);

                    const { event: redactedEvent, nextDangling } = redactEventDraft(draft, {
                      echoSet: st.echoSet,
                      leadingDangling: st.trailingDanglingLabel,
                    });
                    st.trailingDanglingLabel = nextDangling;

                    if (withinTimeRange) {
                      const frameBytes = await emitSafeFrame(
                        { type: "event", protocol: kProtocolVersion, event: redactedEvent },
                        { echoSet: st.echoSet },
                      );
                      eventsEmitted += 1;
                      pendingCheckpointEvents += 1;
                      pendingCheckpointBytes += frameBytes;
                    }

                    // Mid-envelope split checkpoint on >500-block envelopes or byte/budget cap!
                    const hasMoreBlocksInEnvelope = bi + 1 < totalBlocks;
                    if (
                      hasMoreBlocksInEnvelope &&
                      (pendingCheckpointEvents >= checkpointMaxEvents ||
                        pendingCheckpointBytes >= checkpointMaxBytes ||
                        isBudgetExhausted())
                    ) {
                      st.lastTranscriptSeq = row.seq;
                      st.nextTranscriptBlockIndex = bi + 1;
                      await flushSessionCheckpoint({ completeForSession: false });
                      if (isBudgetExhausted()) {
                        sessionIncomplete = true;
                        break;
                      }
                    }
                  }

                  if (sessionIncomplete) break;

                  // Envelope finished cleanly: record digest + advance cursor.
                  const envRecord = { h: extracted.envelopeHmac16, r: revision };
                  addRecentEnvelope(st.recentEnvelopes, extracted.baseEnvelopeId, envRecord);
                  recentEnvelopesDelta[extracted.baseEnvelopeId] = envRecord;
                  st.lastTranscriptSeq = Math.max(st.lastTranscriptSeq, row.seq);
                  st.nextTranscriptBlockIndex = 0;

                  if (
                    pendingCheckpointEvents >= checkpointMaxEvents ||
                    pendingCheckpointBytes >= checkpointMaxBytes ||
                    isBudgetExhausted()
                  ) {
                    await flushSessionCheckpoint({ completeForSession: false });
                    if (isBudgetExhausted()) {
                      sessionIncomplete = true;
                      break;
                    }
                  }
                }
              }

              if (currentGen !== null) {
                st.generation = currentGen;
              }

              // --- Trajectory runtime stream ---
              if (!sessionIncomplete && !isBudgetExhausted()) {
                const prevTrajSeq = st.lastTrajectorySeq;
                if (prevTrajSeq >= 0 && (rBounds.row_count === 0 || rBounds.max_seq < prevTrajSeq)) {
                  // Terminal-group sweep deleted the tracked tail -> coverage: unknown!
                  await emitGap({
                    stream: "trajectory",
                    reason: "trajectory_terminal_sweep",
                    expectedFromSeq: prevTrajSeq + 1,
                    observedToSeq: rBounds.max_seq ?? null,
                    detail:
                      "Tracked trajectory runtime tail was evicted (14d/512 MiB retention or terminal-group sweep).",
                    coverageLevel: "unknown",
                  });
                } else if (rBounds.row_count > 0) {
                  // Prefix gap check (10 MiB FIFO rollover or head sweep).
                  if (prevTrajSeq >= 0 && rBounds.min_seq > prevTrajSeq + 1) {
                    await emitGap({
                      stream: "trajectory",
                      reason: "trajectory_prefix_gap",
                      expectedFromSeq: prevTrajSeq + 1,
                      observedToSeq: rBounds.min_seq - 1,
                      detail:
                        "Trajectory runtime FIFO or retention evicted seqs before observed min_seq.",
                      coverageLevel: "partial",
                    });
                  } else if (prevTrajSeq < 0 && rBounds.min_seq > 1) {
                    await emitGap({
                      stream: "trajectory",
                      reason: "trajectory_prefix_gap",
                      expectedFromSeq: 0,
                      observedToSeq: rBounds.min_seq - 1,
                      detail:
                        "Pre-existing trajectory runtime FIFO rollover detected before initial poll.",
                      coverageLevel: "partial",
                    });
                  }

                  let lastSeenSeq =
                    prevTrajSeq >= 0 && rBounds.min_seq <= prevTrajSeq + 1
                      ? prevTrajSeq
                      : null;

                  for (const rRow of rRows) {
                    if (isBudgetExhausted()) {
                      sessionIncomplete = true;
                      break;
                    }
                    // Interior gap check (14d / 512 MiB (session_id, run_id) group sweep).
                    if (lastSeenSeq !== null && rRow.seq > lastSeenSeq + 1) {
                      await emitGap({
                        stream: "trajectory",
                        reason: "trajectory_interior_gap",
                        expectedFromSeq: lastSeenSeq + 1,
                        observedToSeq: rRow.seq - 1,
                        detail:
                          "Interior trajectory runtime seq range evicted by global retention sweep.",
                        coverageLevel: "partial",
                      });
                    }
                    lastSeenSeq = rRow.seq;

                    let payloadText;
                    try {
                      payloadText = decodeTrajectoryEventRow(rRow);
                    } catch (err) {
                      await emitErrorFrame({
                        code: err?.code || "archive_decode_error",
                        fatal: false,
                        agentId,
                        sessionId: w.session_id,
                        message: err?.message || "Failed to decode trajectory seq " + rRow.seq,
                      });
                      await emitGap({
                        stream: "trajectory",
                        reason: "archive_decode_error",
                        expectedFromSeq: rRow.seq,
                        observedToSeq: rRow.seq,
                        detail: err?.message || "Corrupt or oversized brotli trajectory payload.",
                        coverageLevel: "partial",
                      });
                      st.lastTrajectorySeq = rRow.seq;
                      continue;
                    }

                    let parsedPayload;
                    try {
                      parsedPayload = JSON.parse(payloadText);
                    } catch {
                      parsedPayload = { raw_text: payloadText };
                    }

                    const draft = extractTrajectoryEvent(rRow, parsedPayload, {
                      agentId,
                      sessionId: w.session_id,
                      scopeKey: w.session_key,
                      parentSessionId,
                      subagentId,
                      isSidechain,
                      defaultModelProvider: w.model_provider,
                      defaultModel: w.model,
                    });

                    const tsMs = Date.parse(draft.timestamp);
                    const withinTimeRange =
                      (fromMs === null || tsMs >= fromMs) &&
                      (toMs === null || tsMs <= toMs);

                    const { event: redactedEvent } = redactEventDraft(draft, {
                      echoSet: st.echoSet,
                      leadingDangling: null,
                    });

                    if (withinTimeRange) {
                      const frameBytes = await emitSafeFrame(
                        { type: "event", protocol: kProtocolVersion, event: redactedEvent },
                        { echoSet: st.echoSet },
                      );
                      eventsEmitted += 1;
                      pendingCheckpointEvents += 1;
                      pendingCheckpointBytes += frameBytes;
                    }

                    st.lastTrajectorySeq = rRow.seq;

                    if (
                      pendingCheckpointEvents >= checkpointMaxEvents ||
                      pendingCheckpointBytes >= checkpointMaxBytes ||
                      isBudgetExhausted()
                    ) {
                      await flushSessionCheckpoint({ completeForSession: false });
                      if (isBudgetExhausted()) {
                        sessionIncomplete = true;
                        break;
                      }
                    }
                  }
                }
              }

              // Final session_cursor for this session.
              await flushSessionCheckpoint({ completeForSession: !sessionIncomplete });
            }
        } catch (err) {
          if (err instanceof TraceRedactionError) {
            throw err;
          }
          const code = isSqliteBusyError(err) ? "trace_source_busy" : "trace_sqlite_read_failed";
          await emitErrorFrame({
            code,
            fatal: false,
            agentId,
            message: err?.message || "Failed reading agent SQLite database.",
          });
          continue;
        } finally {
          if (db) {
            try {
              db.close();
            } catch {}
          }
        }
      } else {
        // DB file does not exist on disk: still reconcile any cursor-tracked sessions for this agent!
        for (const [trackedSessionId, prev] of agentCursor.sessions.entries()) {
          if (isBudgetExhausted()) break;
          if (session && trackedSessionId !== session) continue;
          const resolvedCh = resolveChannelForSession(null, prev.scope_key);
          if (!matchesChannelFilter(channel, resolvedCh)) continue;

          const st = getOrCreateSessionState(trackedSessionId, prev.scope_key);
          st.coverage = "unknown";
          st.gapDetected = true;
          sessionsScanned += 1;

          await emitSafeFrame(
            buildSessionMetaFrame({
              agentId,
              sessionId: trackedSessionId,
              scopeKey: st.scopeKey,
              channel: resolvedCh,
              isCurrentWindow: false,
              windowStatus: "evicted",
              source: "reconciled",
              echoSet: st.echoSet,
            }),
            { echoSet: st.echoSet },
          );
          const gapEv = buildGapEvent({
            agentId,
            sessionId: trackedSessionId,
            scopeKey: st.scopeKey,
            stream: "session",
            reason: "reset_eviction",
            expectedFromSeq: st.lastTranscriptSeq >= 0 ? st.lastTranscriptSeq + 1 : 0,
            observedToSeq: null,
            detail: "Agent SQLite database no longer exists on disk.",
            timestamp: pollTimestampIso,
          });
          await emitSafeFrame(
            { type: "event", protocol: kProtocolVersion, event: gapEv },
            { echoSet: st.echoSet },
          );
          eventsEmitted += 1;
          gapsDetected += 1;
          await emitSafeFrame(
            {
              type: "session_cursor",
              protocol: kProtocolVersion,
              agent_id: agentId,
              session_id: trackedSessionId,
              ["scope_key"]: st.scopeKey,
              generation: st.generation,
              last_transcript_seq: st.lastTranscriptSeq,
              next_transcript_block_index: st.nextTranscriptBlockIndex,
              last_trajectory_seq: st.lastTrajectorySeq,
              last_polled_at: pollTimestampIso,
              archive_watermark_step: null,
              recent_envelopes_delta: {},
              echo_digests_delta: st.echoSet.drainDelta(),
              echo_capacity_overflow: st.echoSet.overflow,
              trailing_dangling_label: st.trailingDanglingLabel,
              coverage: "unknown",
              gap_detected: true,
              complete_for_session: true,
            },
            { echoSet: st.echoSet },
          );
        }
      }

      // 4c. Optional --include-archives streaming .zst backfill (O(new files) via watermark).
      if (includeArchives && !isBudgetExhausted()) {
        const archiveFiles = discoverArchiveFiles({ sessionsDir, fsModule });
        const initialWatermark = agentCursor.archive_watermark
          ? { ...agentCursor.archive_watermark }
          : null;
        let watermark = initialWatermark ? { ...initialWatermark } : null;
        // Single-session ad-hoc queries (--session) must NEVER advance the
        // agent-wide archive watermark past other sessions' archive files.
        const canAdvanceAgentWatermark = !session;
        let filesScanned = 0;
        let filesSkippedBeforeWatermark = 0;
        let archiveAgentComplete = canAdvanceAgentWatermark;

        for (const file of archiveFiles) {
          if (isBudgetExhausted()) {
            archiveAgentComplete = false;
            break;
          }
          const cmp = compareFileToWatermark(file, watermark);
          if (cmp < 0 || (cmp === 0 && watermark.file_complete)) {
            filesSkippedBeforeWatermark += 1;
            continue;
          }
          if (session && file.sessionId !== session) {
            continue;
          }

          filesScanned += 1;
          const resumeLine = cmp === 0 ? watermark.last_line_offset : 0;
          const resumeBlock = cmp === 0 ? watermark.next_block_index : 0;

          const liveWin = windowBySessionId.get(file.sessionId) || null;
          const st = getOrCreateSessionState(file.sessionId, liveWin?.session_key || null);
          let resolvedCh = resolveChannelForSession(liveWin?.channel || null, st.scopeKey);
          let channelDecided = resolvedCh !== null;
          let channelAccepted = matchesChannelFilter(channel, resolvedCh);

          let pendingCheckpointEvents = 0;
          let pendingCheckpointBytes = 0;
          let recentEnvelopesDelta = {};
          let lastLineNum = resumeLine;
          let fileStoppedEarly = false;

          const flushArchiveSessionCheckpoint = async ({ lineOffset, nextBlockIndex, fileComplete }) => {
            const step = canAdvanceAgentWatermark
              ? {
                  archive_file: file.fileName,
                  archive_mtime_ms: file.mtimeMs,
                  line_offset: lineOffset,
                  next_block_index: nextBlockIndex,
                  file_complete: fileComplete,
                }
              : null;
            if (canAdvanceAgentWatermark) {
              watermark = {
                last_archive_mtime_ms: file.mtimeMs,
                last_archive_file: file.fileName,
                last_line_offset: lineOffset,
                next_block_index: nextBlockIndex,
                file_complete: fileComplete,
              };
            }
            if (!st.metaEmitted) {
              await emitSafeFrame(
                buildSessionMetaFrame({
                  agentId,
                  sessionId: file.sessionId,
                  scopeKey: st.scopeKey,
                  channel: resolvedCh,
                  isCurrentWindow: false,
                  windowStatus: file.reason,
                  source: "zst_archive",
                  echoSet: st.echoSet,
                }),
                { echoSet: st.echoSet },
              );
              st.metaEmitted = true;
              sessionsScanned += 1;
            }
            await emitSafeFrame(
              {
                type: "session_cursor",
                protocol: kProtocolVersion,
                agent_id: agentId,
                session_id: file.sessionId,
                ["scope_key"]: st.scopeKey,
                generation: st.generation,
                last_transcript_seq: st.lastTranscriptSeq,
                next_transcript_block_index: st.nextTranscriptBlockIndex,
                last_trajectory_seq: st.lastTrajectorySeq,
                last_polled_at: pollTimestampIso,
                archive_watermark_step: step,
                recent_envelopes_delta: recentEnvelopesDelta,
                echo_digests_delta: st.echoSet.drainDelta(),
                echo_capacity_overflow: st.echoSet.overflow,
                trailing_dangling_label: st.trailingDanglingLabel,
                coverage: st.coverage,
                gap_detected: st.gapDetected,
                ["complete_for_session"]: fileComplete,
              },
              { echoSet: st.echoSet },
            );
            pendingCheckpointEvents = 0;
            pendingCheckpointBytes = 0;
            recentEnvelopesDelta = {};
          };

          try {
            for await (const lineRec of streamZstdLines(file.filePath, { fsModule })) {
              const lineNum = lineRec.lineNumber;
              if (lineNum < resumeLine || (lineNum === resumeLine && resumeBlock === 0 && resumeLine > 0)) {
                if (lineNum === 1 && !channelDecided) {
                  try {
                    const hdr = JSON.parse(lineRec.text.trim());
                    if (hdr && typeof hdr === "object" && hdr.type === "session") {
                      const headerScope =
                        hdr.sessionKey || hdr.scopeKey || hdr.session_key || null;
                      if (headerScope && !st.scopeKey) st.scopeKey = String(headerScope);
                      const headerCh = resolveChannelForSession(hdr.channel || null, st.scopeKey);
                      if (headerCh) {
                        resolvedCh = headerCh;
                        channelDecided = true;
                        channelAccepted = matchesChannelFilter(channel, resolvedCh);
                      }
                    }
                  } catch {
                    // Ignore malformed skipped header.
                  }
                }
                continue;
              }
              const trimmed = lineRec.text.trim();
              if (!trimmed) {
                lastLineNum = lineNum;
                continue;
              }
              let parsedEnv;
              try {
                parsedEnv = JSON.parse(trimmed);
              } catch {
                if (channel && channel !== "all" && !channelAccepted) {
                  lastLineNum = lineNum;
                  continue;
                }
                if (!st.metaEmitted) {
                  await emitSafeFrame(
                    buildSessionMetaFrame({
                      agentId,
                      sessionId: file.sessionId,
                      scopeKey: st.scopeKey,
                      channel: resolvedCh,
                      isCurrentWindow: false,
                      windowStatus: file.reason,
                      source: "zst_archive",
                      echoSet: st.echoSet,
                    }),
                    { echoSet: st.echoSet },
                  );
                  st.metaEmitted = true;
                  sessionsScanned += 1;
                }
                await emitErrorFrame({
                  code: "archive_decode_error",
                  fatal: false,
                  agentId,
                  sessionId: file.sessionId,
                  message: "Malformed JSON in archive " + file.fileName + " at line " + lineNum + ".",
                });
                st.coverage = elevateCoverage(st.coverage, "partial");
                st.gapDetected = true;
                gapsDetected += 1;
                const archGapEv = buildGapEvent({
                  agentId,
                  sessionId: file.sessionId,
                  scopeKey: st.scopeKey,
                  stream: "transcript",
                  reason: "archive_decode_error",
                  expectedFromSeq: Math.max(0, lineNum - 1),
                  observedToSeq: Math.max(0, lineNum - 1),
                  detail: "Malformed JSON in archive " + file.fileName + " at line " + lineNum + ".",
                  timestamp: pollTimestampIso,
                });
                const gapBytes = await emitSafeFrame(
                  { type: "event", protocol: kProtocolVersion, event: archGapEv },
                  { echoSet: st.echoSet },
                );
                eventsEmitted += 1;
                pendingCheckpointEvents += 1;
                pendingCheckpointBytes += gapBytes;
                lastLineNum = lineNum;
                continue;
              }

              // Extract sessionKey/channel from leading session header if unknown.
              if (parsedEnv && typeof parsedEnv === "object" && parsedEnv.type === "session") {
                const headerScope =
                  parsedEnv.sessionKey || parsedEnv.scopeKey || parsedEnv.session_key || null;
                if (headerScope && !st.scopeKey) st.scopeKey = String(headerScope);
                const headerCh = resolveChannelForSession(parsedEnv.channel || null, st.scopeKey);
                if (headerCh) {
                  resolvedCh = headerCh;
                  channelDecided = true;
                  channelAccepted = matchesChannelFilter(channel, resolvedCh);
                }
              }

              if (channel && channel !== "all" && channelDecided && !channelAccepted) {
                lastLineNum = lineNum;
                break;
              }

              if (channel && channel !== "all" && !channelDecided) {
                // Check message metadata for channel hints before skipping.
                const msgCh = resolveChannelForSession(
                  parsedEnv?.channel || parsedEnv?.message?.channel || null,
                  parsedEnv?.sessionKey || st.scopeKey,
                );
                if (msgCh) {
                  resolvedCh = msgCh;
                  channelDecided = true;
                  channelAccepted = matchesChannelFilter(channel, resolvedCh);
                }
                if (!channelAccepted) {
                  lastLineNum = lineNum;
                  continue;
                }
              }

              if (!st.metaEmitted) {
                await emitSafeFrame(
                  buildSessionMetaFrame({
                    agentId,
                    sessionId: file.sessionId,
                    scopeKey: st.scopeKey,
                    channel: resolvedCh,
                    isCurrentWindow: false,
                    windowStatus: file.reason,
                    source: "zst_archive",
                    echoSet: st.echoSet,
                  }),
                  { echoSet: st.echoSet },
                );
                st.metaEmitted = true;
                sessionsScanned += 1;
              }

              const extracted = extractTranscriptEnvelope(parsedEnv, {
                agentId,
                sessionId: file.sessionId,
                scopeKey: st.scopeKey,
                seq: lineNum - 1,
                source: "zst_archive",
                defaultTimestampMs: file.mtimeMs,
                echoKeyBytes: echoKey.keyBytes,
              });

              const isResumingLine = lineNum === resumeLine && resumeBlock > 0;
              const prevEnv = st.recentEnvelopes.get(extracted.baseEnvelopeId);
              let revision = 0;

              if (prevEnv) {
                const sameEnvelope = timingSafeStringEqual(
                  prevEnv.h,
                  extracted.envelopeHmac16,
                );
                if (!isResumingLine && sameEnvelope) {
                  // Already captured in live SQLite or earlier archive: 0 duplicates!
                  lastLineNum = lineNum;
                  continue;
                }
                revision = sameEnvelope ? prevEnv.r || 0 : (prevEnv.r || 0) + 1;
              }

              const startBlock = isResumingLine ? resumeBlock : 0;
              const totalBlocks = extracted.blocks.length;

              for (let bi = startBlock; bi < totalBlocks; bi += 1) {
                const blockEntry = extracted.blocks[bi];
                const draft = { ...blockEntry.draft, revision };
                const tsMs = Date.parse(draft.timestamp);
                const withinTimeRange =
                  (fromMs === null || tsMs >= fromMs) &&
                  (toMs === null || tsMs <= toMs);

                const { event: redactedEvent, nextDangling } = redactEventDraft(draft, {
                  echoSet: st.echoSet,
                  leadingDangling: st.trailingDanglingLabel,
                });
                st.trailingDanglingLabel = nextDangling;

                if (withinTimeRange) {
                  const frameBytes = await emitSafeFrame(
                    { type: "event", protocol: kProtocolVersion, event: redactedEvent },
                    { echoSet: st.echoSet },
                  );
                  eventsEmitted += 1;
                  pendingCheckpointEvents += 1;
                  pendingCheckpointBytes += frameBytes;
                }

                const hasMoreBlocks = bi + 1 < totalBlocks;
                if (
                  hasMoreBlocks &&
                  (pendingCheckpointEvents >= checkpointMaxEvents ||
                    pendingCheckpointBytes >= checkpointMaxBytes ||
                    isBudgetExhausted())
                ) {
                  await flushArchiveSessionCheckpoint({
                    lineOffset: lineNum,
                    nextBlockIndex: bi + 1,
                    fileComplete: false,
                  });
                  if (isBudgetExhausted()) {
                    fileStoppedEarly = true;
                    archiveAgentComplete = false;
                    break;
                  }
                }
              }

              if (fileStoppedEarly) break;

              const envRecord = { h: extracted.envelopeHmac16, r: revision };
              addRecentEnvelope(st.recentEnvelopes, extracted.baseEnvelopeId, envRecord);
              recentEnvelopesDelta[extracted.baseEnvelopeId] = envRecord;
              lastLineNum = lineNum;

              if (
                pendingCheckpointEvents >= checkpointMaxEvents ||
                pendingCheckpointBytes >= checkpointMaxBytes ||
                isBudgetExhausted()
              ) {
                await flushArchiveSessionCheckpoint({
                  lineOffset: lineNum,
                  nextBlockIndex: 0,
                  fileComplete: false,
                });
                if (isBudgetExhausted()) {
                  fileStoppedEarly = true;
                  archiveAgentComplete = false;
                  break;
                }
              }
            }
          } catch (err) {
            if (err instanceof TraceRedactionError) throw err;
            await emitErrorFrame({
              code: err?.code || "archive_decode_error",
              fatal: false,
              agentId,
              sessionId: file.sessionId,
              message: "Failed streaming archive " + file.fileName + ": " + (err?.message || "decode error"),
            });
            st.coverage = elevateCoverage(st.coverage, "partial");
            st.gapDetected = true;
            gapsDetected += 1;
          }

          if (!fileStoppedEarly) {
            if (channelAccepted) {
              await flushArchiveSessionCheckpoint({
                lineOffset: lastLineNum,
                nextBlockIndex: 0,
                fileComplete: true,
              });
            } else if (canAdvanceAgentWatermark) {
              watermark = {
                last_archive_mtime_ms: file.mtimeMs,
                last_archive_file: file.fileName,
                last_line_offset: lastLineNum,
                next_block_index: 0,
                file_complete: true,
              };
            }
          }
        }

        if (watermark || archiveFiles.length > 0) {
          await emitSafeFrame({
            type: "agent_archive_cursor",
            protocol: kProtocolVersion,
            agent_id: agentId,
            archive_watermark: canAdvanceAgentWatermark ? watermark : initialWatermark,
            files_scanned: filesScanned,
            files_skipped_before_watermark: filesSkippedBeforeWatermark,
            complete_for_agent: archiveAgentComplete,
          });
        }
      }
    }
  } catch (err) {
    const code = err instanceof TraceRedactionError ? err.code : "trace_producer_error";
    await emitErrorFrame({
      code,
      fatal: true,
      message: err?.message || "Fatal error during transcript-delta run.",
    });
    return {
      ok: false,
      exitCode: 1,
      errorCode: code,
      eventsEmitted,
      bytesEmitted,
    };
  }

  // 5. Emit producer_done.
  await emitSafeFrame({
    type: "producer_done",
    protocol: kProtocolVersion,
    host_id: effectiveHostId,
    echo_hmac_key_id: echoKey.keyId,
    agents_scanned: agentsScanned,
    sessions_scanned: sessionsScanned,
    events_emitted: eventsEmitted,
    gaps_detected: gapsDetected,
    errors: errorCount,
    bytes_emitted: bytesEmitted,
    budget_exhausted: budgetExhausted,
    duration_ms: Math.max(0, now() - startMs),
  });

  return {
    ok: true,
    exitCode: 0,
    echoHmacKeyId: echoKey.keyId,
    agentsScanned,
    sessionsScanned,
    eventsEmitted,
    gapsDetected,
    errors: errorCount,
    bytesEmitted,
    budgetExhausted,
  };
};

module.exports = {
  runTranscriptDelta,
  resolveChannelForSession,
  matchesChannelFilter,
  discoverAgentIds,
  redactEventDraft,
};
