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
  computeTrajectoryContentHmac16,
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
  queryTranscriptEventsPage,
  queryTranscriptIdentitiesFromSeq,
  queryColdArchiveRow,
  queryTrajectoryBounds,
  queryTrajectoryEventAtSeq,
  queryTrajectoryEventsPage,
  createLazyColdLoaderFromRow,
  decodeTranscriptEventRow,
  decodeTrajectoryEventRow,
} = require("./sqlite-reader");
const {
  discoverArchiveFilesWithDiagnostics,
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

const resolveDefaultOpenclawPackageJsonPath = () => {
  try {
    return require.resolve("openclaw/package.json");
  } catch {
    return path.resolve(__dirname, "..", "..", "..", "node_modules", "openclaw", "package.json");
  }
};

const resolveDeclaredOpenclawAgentSchemaVersion = ({
  openclawPackageJsonPath = null,
  fsModule = fs,
} = {}) => {
  const pkgPath =
    typeof openclawPackageJsonPath === "string" && openclawPackageJsonPath
      ? openclawPackageJsonPath
      : resolveDefaultOpenclawPackageJsonPath();
  try {
    const pkg = JSON.parse(fsModule.readFileSync(pkgPath, "utf8"));
    const declared = pkg?.openclaw?.schemaVersions?.agent;
    if (Number.isInteger(declared) && declared >= kExpectedOpenclawAgentSchemaVersion) {
      return declared;
    }
  } catch {}
  return kExpectedOpenclawAgentSchemaVersion;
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

const isValidCalendarDate = (yyyy, mm, dd) => {
  if (mm < 1 || mm > 12 || dd < 1 || dd > 31) return false;
  const dt = new Date(Date.UTC(yyyy, mm - 1, dd));
  return (
    dt.getUTCFullYear() === yyyy &&
    dt.getUTCMonth() + 1 === mm &&
    dt.getUTCDate() === dd
  );
};

const parseStrictTimeBound = (raw, isEnd, flagName = "time bound") => {
  if (raw === null || raw === undefined || raw === "") return null;
  if (typeof raw !== "string") {
    throw new Error("Invalid " + flagName + " timestamp: expected ISO-8601 date or timestamp.");
  }
  const text = raw.trim();
  if (!text) {
    throw new Error("Invalid " + flagName + " timestamp: empty value.");
  }
  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (dateOnly) {
    const y = Number.parseInt(dateOnly[1], 10);
    const mo = Number.parseInt(dateOnly[2], 10);
    const d = Number.parseInt(dateOnly[3], 10);
    if (!isValidCalendarDate(y, mo, d)) {
      throw new Error("Invalid calendar date for " + flagName + ": " + text);
    }
    const ms = Date.parse(text + (isEnd ? "T23:59:59.999Z" : "T00:00:00.000Z"));
    if (!Number.isFinite(ms)) {
      throw new Error("Invalid date for " + flagName + ": " + text);
    }
    return ms;
  }
  const isoTs =
    /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:?\d{2})$/.exec(
      text,
    );
  if (!isoTs) {
    throw new Error(
      "Invalid " + flagName + " timestamp (" + text + "): expected YYYY-MM-DD or ISO-8601 timestamp with timezone.",
    );
  }
  const y = Number.parseInt(isoTs[1], 10);
  const mo = Number.parseInt(isoTs[2], 10);
  const d = Number.parseInt(isoTs[3], 10);
  const hh = Number.parseInt(isoTs[4], 10);
  const mi = Number.parseInt(isoTs[5], 10);
  const ss = isoTs[6] ? Number.parseInt(isoTs[6], 10) : 0;
  if (!isValidCalendarDate(y, mo, d) || hh > 23 || mi > 59 || ss > 59) {
    throw new Error("Invalid calendar date/time for " + flagName + ": " + text);
  }
  const ms = Date.parse(text);
  if (!Number.isFinite(ms)) {
    throw new Error("Invalid timestamp for " + flagName + ": " + text);
  }
  return ms;
};

const discoverAgentIds = ({ openclawStateDir, agentFilter = null, fsModule = fs }) => {
  if (!openclawStateDir) {
    return {
      ids: [],
      error: {
        code: "trace_state_dir_unreadable",
        message: "OpenClaw state directory path is required.",
      },
    };
  }
  let stateStat;
  try {
    stateStat = fsModule.statSync(openclawStateDir);
  } catch (err) {
    return {
      ids: [],
      error: {
        code: "trace_state_dir_unreadable",
        message:
          "OpenClaw state directory is missing or unreadable: " +
          (err?.code || err?.message || "access error"),
      },
    };
  }
  if (!stateStat.isDirectory()) {
    return {
      ids: [],
      error: {
        code: "trace_state_dir_unreadable",
        message: "OpenClaw state path is not a directory.",
      },
    };
  }
  const agentsDir = path.join(openclawStateDir, "agents");
  let entries;
  try {
    entries = fsModule.readdirSync(agentsDir, { withFileTypes: true });
  } catch (err) {
    if (err && err.code === "ENOENT") {
      return { ids: [], error: null };
    }
    return {
      ids: [],
      error: {
        code: "trace_state_dir_unreadable",
        message:
          "Failed reading OpenClaw agents directory: " +
          (err?.code || err?.message || "readdir error"),
      },
    };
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
  return { ids, error: null };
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

  if (typeof out.tool_name === "string" && out.tool_name) {
    const res = planRedaction(out.tool_name, { echoSet, allowEchoHarvest: false });
    if (res.redacted) {
      out.tool_name = res.text;
      redacted = true;
      mergeCountMaps(counts, res.counts);
    }
  }

  if (typeof out.opaque_reason === "string" && out.opaque_reason) {
    const res = planRedaction(out.opaque_reason, { echoSet, allowEchoHarvest: false });
    if (res.redacted) {
      out.opaque_reason = res.text;
      redacted = true;
      mergeCountMaps(counts, res.counts);
    }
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
  openclawSchemaVersion: openclawSchemaVersionOverride = null,
  openclawPackageJsonPath = null,
  now = () => Date.now(),
  onFrame = null,
  stdout = process.stdout,
} = {}) => {
  const startMs = now();
  const producerVersion =
    typeof producerVersionOverride === "string" && producerVersionOverride
      ? producerVersionOverride
      : readPackageVersion();
  const openclawSchemaVersion =
    Number.isInteger(openclawSchemaVersionOverride) &&
    openclawSchemaVersionOverride >= kExpectedOpenclawAgentSchemaVersion
      ? openclawSchemaVersionOverride
      : resolveDeclaredOpenclawAgentSchemaVersion({ openclawPackageJsonPath, fsModule });
  let fromMs = null;
  let toMs = null;
  let timeBoundErr = null;
  try {
    fromMs = parseStrictTimeBound(from, false, "--from");
    toMs = parseStrictTimeBound(to, true, "--to");
    if (fromMs !== null && toMs !== null && fromMs > toMs) {
      throw new Error("--from must be less than or equal to --to.");
    }
  } catch (err) {
    timeBoundErr = err;
  }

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
      assertNoLeakedSecrets(line, { echoSet, frame });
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

  if (timeBoundErr) {
    await emitErrorFrame({
      code: "trace_cli_usage",
      fatal: true,
      message: timeBoundErr.message || "Invalid --from/--to time bound.",
    });
    return {
      ok: false,
      exitCode: 2,
      errorCode: "trace_cli_usage",
      eventsEmitted,
      bytesEmitted,
    };
  }

  // 1. Load & verify echo HMAC key file (fail-closed if missing/loose/invalid).
  let echoKey;
  try {
    echoKey = loadEchoHmacKeyFile({
      keyFilePath: echoHmacKeyFile,
      openclawStateDir,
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
    openclaw_schema_version: openclawSchemaVersion,
    host_id: effectiveHostId,
    echo_hmac_key_id: echoKey.keyId,
    echo_state: "keyed",
    redaction_version: kRedactionVersion,
    checkpoint_max_events: checkpointMaxEvents,
    checkpoint_max_bytes: checkpointMaxBytes,
  });

  // 4. Discover agents and stream live SQLite + optional .zst archive backfill.
  const discovered = discoverAgentIds({
    openclawStateDir,
    agentFilter: agents,
    fsModule,
  });
  if (discovered.error) {
    await emitErrorFrame({
      code: discovered.error.code,
      fatal: true,
      message: discovered.error.message,
    });
    return {
      ok: false,
      exitCode: 1,
      errorCode: discovered.error.code,
      eventsEmitted,
      bytesEmitted,
    };
  }
  const discoveredAgents = discovered.ids;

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
          lastTrajectoryTailHmac: prev?.last_trajectory_tail_hmac || null,
          trailingDanglingLabel: prev?.trailing_dangling_label || null,
          liveObserved: prev ? prev.live_observed === true : false,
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

      let dbExists = false;
      let dbAccessError = null;
      try {
        fsModule.statSync(dbPath);
        dbExists = true;
      } catch (statErr) {
        if (statErr && statErr.code === "ENOENT") {
          dbExists = false;
        } else {
          dbAccessError = statErr;
        }
      }

      if (dbAccessError) {
        await emitErrorFrame({
          code: "trace_sqlite_read_failed",
          fatal: false,
          agentId,
          message:
            "Agent SQLite database is unreadable: " +
            (dbAccessError?.code || dbAccessError?.message || "access error"),
        });
      } else if (dbExists) {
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

            // 4a. Process every active + non-current session window matching filters first
            // so vanished-session eviction gaps never starve live sessions under tight budgets.
            const computeSqlitePageLimit = () => {
              const baseCap = Math.min(500, Math.max(1, checkpointMaxEvents));
              if (typeof maxEvents === "number" && maxEvents > 0) {
                return Math.max(1, Math.min(baseCap, maxEvents - eventsEmitted));
              }
              return baseCap;
            };

            for (const w of windows) {
              if (isBudgetExhausted()) break;
              if (session && w.session_id !== session) continue;
              const resolvedCh = resolveChannelForSession(w.channel, w.session_key);
              if (!matchesChannelFilter(channel, resolvedCh)) continue;

              const st = getOrCreateSessionState(w.session_id, w.session_key);
              const prevGen = st.prevCursor ? st.prevCursor.generation : null;

              // Short BEGIN DEFERRED metadata snapshot for this window; actual payload
              // rows are fetched in bounded LIMIT pages below so large sessions never OOM.
              const windowMeta = withReadSnapshot(db, (snapDb) => {
                const freshWin = querySessionWindowById(snapDb, w.session_id);
                if (!freshWin) {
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
                let snapTrajectoryTailMismatch = false;
                if (
                  st.lastTrajectorySeq >= 0 &&
                  snapRBounds.row_count > 0 &&
                  snapRBounds.max_seq >= st.lastTrajectorySeq &&
                  st.lastTrajectoryTailHmac
                ) {
                  const tailRow = queryTrajectoryEventAtSeq(snapDb, w.session_id, st.lastTrajectorySeq);
                  if (!tailRow) {
                    snapTrajectoryTailMismatch = true;
                  } else {
                    try {
                      const tailPayloadText = decodeTrajectoryEventRow(tailRow);
                      let tailParsed;
                      try {
                        tailParsed = JSON.parse(tailPayloadText);
                      } catch {
                        tailParsed = { raw_text: tailPayloadText };
                      }
                      const actualTailHmac = computeTrajectoryContentHmac16({
                        row: tailRow,
                        parsedPayload: tailParsed,
                        echoKeyBytes: echoKey.keyBytes,
                      });
                      if (!timingSafeStringEqual(actualTailHmac, st.lastTrajectoryTailHmac)) {
                        snapTrajectoryTailMismatch = true;
                      }
                    } catch {
                      snapTrajectoryTailMismatch = true;
                    }
                  }
                }
                const snapHasNewTrajectory =
                  snapTrajectoryTailMismatch ||
                  (snapRBounds.row_count > 0 && snapRBounds.max_seq > st.lastTrajectorySeq) ||
                  (st.lastTrajectorySeq >= 0 &&
                    (snapRBounds.row_count === 0 || snapRBounds.max_seq < st.lastTrajectorySeq));
                const snapIsBrandNew = !st.prevCursor;
                if (!snapIsBrandNew && !snapHasNewTranscript && !snapHasNewTrajectory) {
                  return null;
                }
                return {
                  currentGen: snapCurrentGen,
                  generationChanged: snapGenerationChanged,
                  tBounds: snapTBounds,
                  rBounds: snapRBounds,
                  hasNewTranscript: snapHasNewTranscript,
                  hasNewTrajectory: snapHasNewTrajectory,
                  trajectoryTailMismatch: snapTrajectoryTailMismatch,
                };
              });

              if (!windowMeta) {
                continue;
              }
              const {
                currentGen,
                generationChanged,
                tBounds,
                rBounds,
                hasNewTranscript,
                trajectoryTailMismatch,
              } = windowMeta;
              st.liveObserved = true;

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
                    ...(st.lastTrajectoryTailHmac
                      ? { last_trajectory_tail_hmac: st.lastTrajectoryTailHmac }
                      : {}),
                    live_observed: true,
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

              const emitEventOrQuarantine = async (redactedEvent, { stream, seqForGap }) => {
                try {
                  const frameBytes = await emitSafeFrame(
                    { type: "event", protocol: kProtocolVersion, event: redactedEvent },
                    { echoSet: st.echoSet },
                  );
                  eventsEmitted += 1;
                  pendingCheckpointEvents += 1;
                  pendingCheckpointBytes += frameBytes;
                } catch (err) {
                  if (!(err instanceof TraceRedactionError)) throw err;
                  await emitErrorFrame({
                    code: err.code || "trace_redaction_failed",
                    fatal: false,
                    agentId,
                    sessionId: w.session_id,
                    message:
                      "Quarantined " + stream + " event at seq " + seqForGap + " after post-serialization redaction safety check.",
                  });
                  await emitGap({
                    stream,
                    reason: "redaction_blocked",
                    expectedFromSeq: seqForGap,
                    observedToSeq: seqForGap,
                    detail: "Event withheld by post-serialization redaction safety check.",
                    coverageLevel: "partial",
                  });
                }
              };

              let transcriptBlockedTraj = false;

              // --- Transcript stream (bounded paged snapshots) ---
              if (hasNewTranscript) {
                const prevTranscriptSeqBeforeGen = st.lastTranscriptSeq;
                let transcriptReset = false;
                if (generationChanged) {
                  // Under a new rewrite generation, seq restarts from 0 (and may
                  // shrink below the old high-water mark after compaction). Reset
                  // seq state before scanning; unchanged envelopes still dedup
                  // with 0 duplicates via st.recentEnvelopes.
                  st.generation = currentGen;
                  st.lastTranscriptSeq = -1;
                  st.nextTranscriptBlockIndex = 0;
                  transcriptReset = true;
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
                  st.lastTranscriptSeq = -1;
                  st.nextTranscriptBlockIndex = 0;
                  transcriptReset = true;
                }

                let cachedColdLoader = null;
                let coldErrorReported = false;
                let expectedNextTranscriptSeq =
                  !generationChanged && !transcriptReset && st.lastTranscriptSeq >= 0
                    ? st.nextTranscriptBlockIndex > 0
                      ? st.lastTranscriptSeq
                      : st.lastTranscriptSeq + 1
                    : 0;
                const initialExpectedTranscriptSeq = expectedNextTranscriptSeq;
                let nextPageFromSeq = Math.max(0, expectedNextTranscriptSeq);
                let isFirstTranscriptRow = true;
                let firstExcludedByToSeq = null;
                let transcriptStoppedByColdMissing = false;

                while (
                  tBounds.row_count > 0 &&
                  !sessionIncomplete &&
                  !isBudgetExhausted() &&
                  !transcriptStoppedByColdMissing
                ) {
                  const pageLimit = computeSqlitePageLimit();
                  const pageSnap = withReadSnapshot(db, (snapDb) => {
                    const freshWin = querySessionWindowById(snapDb, w.session_id);
                    if (!freshWin || (freshWin.watermark_generation || null) !== currentGen) {
                      return { drifted: true, pageRows: [], pageHasMore: false, identitiesBySeq: new Map(), coldArchiveRow: null };
                    }
                    const { rows: pageRows, hasMore: pageHasMore } = queryTranscriptEventsPage(
                      snapDb,
                      w.session_id,
                      nextPageFromSeq,
                      { limit: pageLimit },
                    );
                    if (pageRows.length === 0) {
                      return { drifted: false, pageRows, pageHasMore: false, identitiesBySeq: new Map(), coldArchiveRow: null };
                    }
                    const maxSeqInPage = pageRows[pageRows.length - 1].seq;
                    const identitiesBySeq = queryTranscriptIdentitiesFromSeq(snapDb, w.session_id, nextPageFromSeq, {
                      maxSeq: maxSeqInPage,
                    });
                    let coldArchiveRow = null;
                    if (!cachedColdLoader) {
                      const needsCold = pageRows.some(
                        (r) =>
                          !(typeof r.event_json === "string" && r.event_json.length > 0) &&
                          (r.event_zstd === null || r.event_zstd === undefined),
                      );
                      if (needsCold) {
                        coldArchiveRow = queryColdArchiveRow(snapDb, w.session_id);
                      }
                    }
                    return { drifted: false, pageRows, pageHasMore, identitiesBySeq, coldArchiveRow };
                  });

                  if (pageSnap.drifted) {
                    sessionIncomplete = true;
                    transcriptBlockedTraj = true;
                    break;
                  }
                  if (pageSnap.pageRows.length === 0) {
                    break;
                  }
                  if (!cachedColdLoader && pageSnap.coldArchiveRow !== null) {
                    cachedColdLoader = createLazyColdLoaderFromRow({
                      archiveRow: pageSnap.coldArchiveRow,
                      sessionsDir,
                      fsModule,
                    });
                  }
                  const loadCold =
                    cachedColdLoader ||
                    createLazyColdLoaderFromRow({
                      archiveRow: null,
                      sessionsDir,
                      fsModule,
                    });

                  for (const row of pageSnap.pageRows) {
                    if (isBudgetExhausted()) {
                      sessionIncomplete = true;
                      break;
                    }

                    if (row.seq > expectedNextTranscriptSeq) {
                      const isPrefix =
                        isFirstTranscriptRow &&
                        expectedNextTranscriptSeq === initialExpectedTranscriptSeq;
                      await emitGap({
                        stream: "transcript",
                        reason: isPrefix ? "transcript_prefix_gap" : "transcript_interior_gap",
                        expectedFromSeq: expectedNextTranscriptSeq,
                        observedToSeq: row.seq - 1,
                        detail: "Missing transcript_events seq range.",
                        coverageLevel: "partial",
                      });
                    }
                    isFirstTranscriptRow = false;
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
                      if (firstExcludedByToSeq === null) {
                        st.lastTranscriptSeq = row.seq;
                        st.nextTranscriptBlockIndex = 0;
                      }
                      continue;
                    }

                    if (decoded.kind === "cold_missing") {
                      const coldErrCode = decoded.error?.code || "cold_storage_missing";
                      if (!coldErrorReported) {
                        coldErrorReported = true;
                        await emitErrorFrame({
                          code: coldErrCode,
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
                      if (decoded.error?.retryable === true) {
                        // Missing or temporarily unreadable cold file/directory on disk may recover on retry;
                        // hold cursor before this row so subsequent polls can recover it cleanly.
                        transcriptStoppedByColdMissing = true;
                        transcriptBlockedTraj = true;
                        sessionIncomplete = true;
                        break;
                      }
                      // Permanent corruption / SHA mismatch / symlink escape: skip past the bad row.
                      if (firstExcludedByToSeq === null) {
                        st.lastTranscriptSeq = row.seq;
                        st.nextTranscriptBlockIndex = 0;
                      }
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
                      if (firstExcludedByToSeq === null) {
                        st.lastTranscriptSeq = row.seq;
                        st.nextTranscriptBlockIndex = 0;
                      }
                      continue;
                    }

                    if (!parsedEnv || typeof parsedEnv !== "object" || Array.isArray(parsedEnv)) {
                      await emitErrorFrame({
                        code: "archive_decode_error",
                        fatal: false,
                        agentId,
                        sessionId: w.session_id,
                        message: "Non-object JSON envelope in transcript_events seq " + row.seq,
                      });
                      await emitGap({
                        stream: "transcript",
                        reason: "archive_decode_error",
                        expectedFromSeq: row.seq,
                        observedToSeq: row.seq,
                        detail: "Non-object JSON envelope in transcript_events seq " + row.seq,
                        coverageLevel: "partial",
                      });
                      if (firstExcludedByToSeq === null) {
                        st.lastTranscriptSeq = row.seq;
                        st.nextTranscriptBlockIndex = 0;
                      }
                      continue;
                    }

                    const identity = pageSnap.identitiesBySeq.get(row.seq) || decoded.coldIdentity || null;
                    let extracted;
                    try {
                      extracted = extractTranscriptEnvelope(parsedEnv, {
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
                    } catch (err) {
                      await emitErrorFrame({
                        code: err?.code || "archive_decode_error",
                        fatal: false,
                        agentId,
                        sessionId: w.session_id,
                        message: err?.message || "Failed to extract transcript envelope seq " + row.seq,
                      });
                      await emitGap({
                        stream: "transcript",
                        reason: "archive_decode_error",
                        expectedFromSeq: row.seq,
                        observedToSeq: row.seq,
                        detail: err?.message || "Malformed transcript envelope at seq " + row.seq,
                        coverageLevel: "partial",
                      });
                      if (firstExcludedByToSeq === null) {
                        st.lastTranscriptSeq = row.seq;
                        st.nextTranscriptBlockIndex = 0;
                      }
                      continue;
                    }

                    const isResumingMidEnvelope =
                      !generationChanged &&
                      !transcriptReset &&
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
                        if (firstExcludedByToSeq === null) {
                          st.lastTranscriptSeq = Math.max(st.lastTranscriptSeq, row.seq);
                          st.nextTranscriptBlockIndex = 0;
                        }
                        continue;
                      }
                      revision = sameEnvelope ? prevEnv.r || 0 : (prevEnv.r || 0) + 1;
                    }

                    const startBlock = isResumingMidEnvelope ? st.nextTranscriptBlockIndex : 0;
                    const totalBlocks = extracted.blocks.length;
                    let rowExcludedByTo = false;
                    let anyBlockInFromRange = false;

                    for (let bi = startBlock; bi < totalBlocks; bi += 1) {
                      const blockEntry = extracted.blocks[bi];
                      const draft = { ...blockEntry.draft, revision };
                      const tsMs = Date.parse(draft.timestamp);
                      if (toMs !== null && tsMs > toMs) {
                        rowExcludedByTo = true;
                        if (firstExcludedByToSeq === null) firstExcludedByToSeq = row.seq;
                        continue;
                      }
                      const afterFrom = fromMs === null || tsMs >= fromMs;
                      if (afterFrom) anyBlockInFromRange = true;

                      const { event: redactedEvent, nextDangling } = redactEventDraft(draft, {
                        echoSet: st.echoSet,
                        leadingDangling: st.trailingDanglingLabel,
                      });
                      st.trailingDanglingLabel = nextDangling;

                      if (afterFrom) {
                        await emitEventOrQuarantine(redactedEvent, {
                          stream: "transcript",
                          seqForGap: row.seq,
                        });
                      }

                      // Mid-envelope split checkpoint on >500-block envelopes or byte/budget cap!
                      const hasMoreBlocksInEnvelope = bi + 1 < totalBlocks;
                      if (
                        hasMoreBlocksInEnvelope &&
                        (pendingCheckpointEvents >= checkpointMaxEvents ||
                          pendingCheckpointBytes >= checkpointMaxBytes ||
                          isBudgetExhausted())
                      ) {
                        if (firstExcludedByToSeq === null) {
                          st.lastTranscriptSeq = row.seq;
                          st.nextTranscriptBlockIndex = bi + 1;
                        }
                        await flushSessionCheckpoint({ completeForSession: false });
                        if (isBudgetExhausted()) {
                          sessionIncomplete = true;
                          break;
                        }
                      }
                    }

                    if (sessionIncomplete) break;

                    // Envelope finished cleanly: record digest only if at least one block was
                    // in-range (never suppress unexported pre---from history), and hold cursor
                    // before the first --to-excluded row so out-of-order rows still emit.
                    if (!rowExcludedByTo && (anyBlockInFromRange || (totalBlocks === 0 && fromMs === null))) {
                      const envRecord = { h: extracted.envelopeHmac16, r: revision, s: "live" };
                      addRecentEnvelope(st.recentEnvelopes, extracted.baseEnvelopeId, envRecord);
                      recentEnvelopesDelta[extracted.baseEnvelopeId] = envRecord;
                    }
                    if (firstExcludedByToSeq === null) {
                      st.lastTranscriptSeq = Math.max(st.lastTranscriptSeq, row.seq);
                      st.nextTranscriptBlockIndex = 0;
                    }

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

                  nextPageFromSeq = pageSnap.pageRows[pageSnap.pageRows.length - 1].seq + 1;
                  if (!pageSnap.pageHasMore) {
                    break;
                  }
                }
                if (firstExcludedByToSeq !== null) {
                  sessionIncomplete = true;
                }
              }

              if (currentGen !== null) {
                st.generation = currentGen;
              }

              // --- Trajectory runtime stream (bounded paged snapshots) ---
              // A --to cutoff in transcript_events must NOT freeze trajectory_runtime_events
              // whose own timestamps fall within the --to window.
              if (!transcriptBlockedTraj && !isBudgetExhausted()) {
                let prevTrajSeq = st.lastTrajectorySeq;
                let trajSwept = false;
                if (
                  prevTrajSeq >= 0 &&
                  (rBounds.row_count === 0 || rBounds.max_seq < prevTrajSeq || trajectoryTailMismatch)
                ) {
                  // Terminal-group sweep deleted (or replaced after nextSeq -> 0 reset) the tracked tail -> coverage: unknown!
                  await emitGap({
                    stream: "trajectory",
                    reason: "trajectory_terminal_sweep",
                    expectedFromSeq: prevTrajSeq + 1,
                    observedToSeq: rBounds.max_seq ?? null,
                    detail:
                      "Tracked trajectory runtime tail was evicted (14d/512 MiB retention or terminal-group sweep).",
                    coverageLevel: "unknown",
                  });
                  st.lastTrajectorySeq = -1;
                  st.lastTrajectoryTailHmac = null;
                  prevTrajSeq = -1;
                  trajSwept = true;
                }

                if (rBounds.row_count > 0) {
                  // Prefix gap check (10 MiB FIFO rollover or head sweep).
                  if (!trajSwept) {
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
                      st.lastTrajectorySeq = Math.max(st.lastTrajectorySeq, rBounds.min_seq - 1);
                      st.lastTrajectoryTailHmac = null;
                      prevTrajSeq = st.lastTrajectorySeq;
                    } else if (prevTrajSeq < 0 && rBounds.min_seq > 0) {
                      await emitGap({
                        stream: "trajectory",
                        reason: "trajectory_prefix_gap",
                        expectedFromSeq: 0,
                        observedToSeq: rBounds.min_seq - 1,
                        detail:
                          "Pre-existing trajectory runtime FIFO rollover detected before initial poll.",
                        coverageLevel: "partial",
                      });
                      st.lastTrajectorySeq = rBounds.min_seq - 1;
                      st.lastTrajectoryTailHmac = null;
                      prevTrajSeq = st.lastTrajectorySeq;
                    }
                  }

                  if (isBudgetExhausted()) {
                    sessionIncomplete = true;
                  }

                  let lastSeenSeq =
                    !trajSwept && prevTrajSeq >= 0 && rBounds.min_seq <= prevTrajSeq + 1
                      ? prevTrajSeq
                      : null;
                  let nextTrajAfterSeq = prevTrajSeq;
                  let firstTrajExcludedByToSeq = null;
                  let trajStoppedByBudget = false;
                  let expectedPagePrevSeq =
                    !trajSwept && prevTrajSeq >= 0 && st.lastTrajectoryTailHmac ? prevTrajSeq : null;
                  let expectedPagePrevHmac =
                    !trajSwept && prevTrajSeq >= 0 && st.lastTrajectoryTailHmac ? st.lastTrajectoryTailHmac : null;

                  while (!trajStoppedByBudget && !isBudgetExhausted()) {
                    const pageLimit = computeSqlitePageLimit();
                    const trajSnap = withReadSnapshot(db, (snapDb) => {
                      if (expectedPagePrevSeq !== null && expectedPagePrevHmac !== null) {
                        const prevRow = queryTrajectoryEventAtSeq(snapDb, w.session_id, expectedPagePrevSeq);
                        if (!prevRow) {
                          return { drifted: true, rows: [], hasMore: false };
                        }
                        try {
                          const prevText = decodeTrajectoryEventRow(prevRow);
                          let prevParsed;
                          try {
                            prevParsed = JSON.parse(prevText);
                          } catch {
                            prevParsed = { raw_text: prevText };
                          }
                          const actualPrevHmac = computeTrajectoryContentHmac16({
                            row: prevRow,
                            parsedPayload: prevParsed,
                            echoKeyBytes: echoKey.keyBytes,
                          });
                          if (!timingSafeStringEqual(actualPrevHmac, expectedPagePrevHmac)) {
                            return { drifted: true, rows: [], hasMore: false };
                          }
                        } catch {
                          return { drifted: true, rows: [], hasMore: false };
                        }
                      }
                      const page = queryTrajectoryEventsPage(snapDb, w.session_id, nextTrajAfterSeq, {
                        limit: pageLimit,
                      });
                      return { drifted: false, rows: page.rows, hasMore: page.hasMore };
                    });
                    if (trajSnap.drifted) {
                      sessionIncomplete = true;
                      break;
                    }
                    const trajPage = trajSnap.rows;
                    if (trajPage.length === 0) break;

                    for (const rRow of trajPage) {
                      if (isBudgetExhausted()) {
                        trajStoppedByBudget = true;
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
                        if (firstTrajExcludedByToSeq === null) {
                          st.lastTrajectorySeq = rRow.seq;
                          st.lastTrajectoryTailHmac = null;
                        }
                        expectedPagePrevSeq = null;
                        expectedPagePrevHmac = null;
                        continue;
                      }

                      let parsedPayload;
                      try {
                        parsedPayload = JSON.parse(payloadText);
                      } catch {
                        parsedPayload = { raw_text: payloadText };
                      }

                      let draft;
                      let rowTailHmac = null;
                      try {
                        draft = extractTrajectoryEvent(rRow, parsedPayload, {
                          agentId,
                          sessionId: w.session_id,
                          scopeKey: w.session_key,
                          parentSessionId,
                          subagentId,
                          isSidechain,
                          defaultModelProvider: w.model_provider,
                          defaultModel: w.model,
                          echoKeyBytes: echoKey.keyBytes,
                        });
                        rowTailHmac = computeTrajectoryContentHmac16({
                          row: rRow,
                          parsedPayload,
                          echoKeyBytes: echoKey.keyBytes,
                        });
                      } catch (err) {
                        await emitErrorFrame({
                          code: err?.code || "archive_decode_error",
                          fatal: false,
                          agentId,
                          sessionId: w.session_id,
                          message: err?.message || "Failed to extract trajectory event seq " + rRow.seq,
                        });
                        await emitGap({
                          stream: "trajectory",
                          reason: "archive_decode_error",
                          expectedFromSeq: rRow.seq,
                          observedToSeq: rRow.seq,
                          detail: err?.message || "Malformed trajectory event at seq " + rRow.seq,
                          coverageLevel: "partial",
                        });
                        if (firstTrajExcludedByToSeq === null) {
                          st.lastTrajectorySeq = rRow.seq;
                          st.lastTrajectoryTailHmac = null;
                        }
                        expectedPagePrevSeq = null;
                        expectedPagePrevHmac = null;
                        continue;
                      }

                      const tsMs = Date.parse(draft.timestamp);
                      if (toMs !== null && tsMs > toMs) {
                        if (firstTrajExcludedByToSeq === null) firstTrajExcludedByToSeq = rRow.seq;
                        sessionIncomplete = true;
                        continue;
                      }
                      const afterFrom = fromMs === null || tsMs >= fromMs;

                      const { event: redactedEvent } = redactEventDraft(draft, {
                        echoSet: st.echoSet,
                        leadingDangling: null,
                      });

                      if (afterFrom) {
                        await emitEventOrQuarantine(redactedEvent, {
                          stream: "trajectory",
                          seqForGap: rRow.seq,
                        });
                      }

                      if (firstTrajExcludedByToSeq === null) {
                        st.lastTrajectorySeq = rRow.seq;
                        st.lastTrajectoryTailHmac = rowTailHmac;
                      }
                      expectedPagePrevSeq = rRow.seq;
                      expectedPagePrevHmac = rowTailHmac;

                      if (
                        pendingCheckpointEvents >= checkpointMaxEvents ||
                        pendingCheckpointBytes >= checkpointMaxBytes ||
                        isBudgetExhausted()
                      ) {
                        await flushSessionCheckpoint({ completeForSession: false });
                        if (isBudgetExhausted()) {
                          trajStoppedByBudget = true;
                          sessionIncomplete = true;
                          break;
                        }
                      }
                    }

                    nextTrajAfterSeq = trajPage[trajPage.length - 1].seq;
                    if (!trajSnap.hasMore) break;
                  }
                }
              }

              // Final session_cursor for this session.
              await flushSessionCheckpoint({ completeForSession: !sessionIncomplete });
            }

            // 4b. Window-inventory reconciliation: tracked sessions that vanished from session_windows.
            // Runs after live windows and skips sessions already tombstoned with evicted: true
            // so a missing session never starves live exports on tight --max-events budgets.
            for (const [trackedSessionId, prev] of agentCursor.sessions.entries()) {
              if (isBudgetExhausted()) break;
              if (session && trackedSessionId !== session) continue;
              if (seenWindowSessionIds.has(trackedSessionId)) continue;
              if (prev.evicted || !prev.live_observed) continue;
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
                  evicted: true,
                  complete_for_session: true,
                },
                { echoSet: st.echoSet },
              );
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
          if (prev.evicted || !prev.live_observed) continue;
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
              evicted: true,
              complete_for_session: true,
            },
            { echoSet: st.echoSet },
          );
        }
      }

      // 4c. Optional --include-archives streaming .zst backfill (O(new files) via watermark).
      if (includeArchives && !isBudgetExhausted()) {
        const archiveDiag = discoverArchiveFilesWithDiagnostics({ sessionsDir, fsModule });
        const archiveFiles = archiveDiag.files;
        for (const diagErr of archiveDiag.errors) {
          await emitErrorFrame({
            code: diagErr.code || "archive_read_failed",
            fatal: false,
            agentId,
            sessionId: diagErr.sessionId || null,
            message: diagErr.message || "Failed discovering archive files.",
          });
        }
        const effectiveChannelFilter =
          channel && channel !== "all" ? String(channel).trim().toLowerCase() : "all";
        const initialWatermark = agentCursor.archive_watermark
          ? { ...agentCursor.archive_watermark }
          : null;
        // A watermark recorded by a narrower --channel filter (e.g. "telegram")
        // does not cover a wider ("all") or different ("discord") scan, so only
        // reuse it when its channel_filter is absent/"all" or matches this scan.
        const watermarkCoversCurrentChannel =
          !initialWatermark ||
          !initialWatermark.channel_filter ||
          initialWatermark.channel_filter === "all" ||
          initialWatermark.channel_filter === effectiveChannelFilter;
        let watermark =
          watermarkCoversCurrentChannel && initialWatermark ? { ...initialWatermark } : null;
        const hasArchiveReadFailure =
          archiveDiag.dirUnreadable ||
          archiveDiag.errors.some((diagErr) => diagErr.code === "archive_read_failed");
        // Single-session (--session), time-bounded (--from/--to), and scans with unreadable
        // archive discovery errors must NEVER advance the agent-wide archive watermark past
        // skipped or temporarily unreadable files.
        const canAdvanceAgentWatermark =
          !session && fromMs === null && toMs === null && !hasArchiveReadFailure;
        let filesScanned = 0;
        let filesSkippedBeforeWatermark = 0;
        let archiveAgentComplete = canAdvanceAgentWatermark;

        const sessionArchiveCursorMatchesQuery = (sac) => {
          if (!sac) return false;
          const sacCh = sac.channel_filter || "all";
          if (sacCh !== "all" && sacCh !== effectiveChannelFilter) return false;
          const sacFrom = typeof sac.from_ms === "number" ? sac.from_ms : null;
          const sacTo = typeof sac.to_ms === "number" ? sac.to_ms : null;
          return sacFrom === fromMs && sacTo === toMs;
        };

        const kMaxUndecidedArchiveLines = 64;
        const kMaxUndecidedArchiveBytes = 512 * 1024;

        for (const file of archiveFiles) {
          if (isBudgetExhausted()) {
            archiveAgentComplete = false;
            break;
          }
          if (session && file.sessionId !== session) {
            continue;
          }

          const liveWin = windowBySessionId.get(file.sessionId) || null;
          const st = getOrCreateSessionState(file.sessionId, liveWin?.session_key || null);
          const candidateSessionArchiveCursor = sessionArchiveCursorMatchesQuery(
            st.prevCursor?.session_archive_cursor,
          )
            ? st.prevCursor.session_archive_cursor
            : null;
          const effectiveWatermarkForFile = canAdvanceAgentWatermark
            ? watermark
            : candidateSessionArchiveCursor;
          const cmp = compareFileToWatermark(file, effectiveWatermarkForFile);
          if (cmp < 0 || (cmp === 0 && effectiveWatermarkForFile.file_complete)) {
            filesSkippedBeforeWatermark += 1;
            continue;
          }

          filesScanned += 1;
          const resumeLine = cmp === 0 ? effectiveWatermarkForFile.last_line_offset : 0;
          const resumeBlock = cmp === 0 ? effectiveWatermarkForFile.next_block_index : 0;

          let resolvedCh = resolveChannelForSession(liveWin?.channel || null, st.scopeKey);
          let channelDecided = resolvedCh !== null;
          let channelAccepted = matchesChannelFilter(channel, resolvedCh);

          let pendingCheckpointEvents = 0;
          let pendingCheckpointBytes = 0;
          let recentEnvelopesDelta = {};
          let lastLineNum = resumeLine;
          let firstExcludedByToLine = null;
          let fileStoppedEarly = false;
          let archiveStreamFailed = false;
          const pendingUndecidedItems = [];
          let pendingUndecidedBytes = 0;
          let undecidedPrefixOverflow = false;
          let undecidedOverflowFirstLine = null;
          let undecidedOverflowLastLine = null;

          const effectiveCheckpointLineOffset = (candidateLine) =>
            firstExcludedByToLine !== null
              ? Math.max(0, firstExcludedByToLine - 1)
              : candidateLine;

          const ensureArchiveMetaEmitted = async () => {
            if (st.metaEmitted) return;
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
          };

          const emitArchiveLineError = async (errLineNum, detailMessage) => {
            await ensureArchiveMetaEmitted();
            await emitErrorFrame({
              code: "archive_decode_error",
              fatal: false,
              agentId,
              sessionId: file.sessionId,
              message: detailMessage,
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
              expectedFromSeq: Math.max(0, errLineNum - 1),
              observedToSeq: Math.max(0, errLineNum - 1),
              detail: detailMessage,
              timestamp: pollTimestampIso,
            });
            const gapBytes = await emitSafeFrame(
              { type: "event", protocol: kProtocolVersion, event: archGapEv },
              { echoSet: st.echoSet },
            );
            eventsEmitted += 1;
            pendingCheckpointEvents += 1;
            pendingCheckpointBytes += gapBytes;
          };

          const handleCorruptArchiveLine = async (errLineNum, detailMessage) => {
            if (channel && channel !== "all") {
              if (!channelDecided) {
                if (pendingUndecidedItems.length < kMaxUndecidedArchiveLines) {
                  pendingUndecidedItems.push({ kind: "error", lineNum: errLineNum, detail: detailMessage });
                } else {
                  undecidedPrefixOverflow = true;
                  if (undecidedOverflowFirstLine === null) undecidedOverflowFirstLine = errLineNum;
                  undecidedOverflowLastLine = errLineNum;
                }
                return;
              }
              if (!channelAccepted) {
                return;
              }
            }
            await emitArchiveLineError(errLineNum, detailMessage);
          };

          const flushArchiveSessionCheckpoint = async ({ lineOffset, nextBlockIndex, fileComplete }) => {
            const safeLineOffset = effectiveCheckpointLineOffset(lineOffset);
            const safeComplete = fileComplete && firstExcludedByToLine === null;
            const step = canAdvanceAgentWatermark
              ? {
                  archive_file: file.fileName,
                  archive_mtime_ms: file.mtimeMs,
                  line_offset: safeLineOffset,
                  next_block_index: firstExcludedByToLine !== null ? 0 : nextBlockIndex,
                  file_complete: safeComplete,
                  channel_filter: effectiveChannelFilter,
                }
              : null;
            const sessionArchStep = !canAdvanceAgentWatermark
              ? {
                  last_archive_mtime_ms: file.mtimeMs,
                  last_archive_file: file.fileName,
                  last_line_offset: safeLineOffset,
                  next_block_index: firstExcludedByToLine !== null ? 0 : nextBlockIndex,
                  file_complete: safeComplete,
                  ...(effectiveChannelFilter !== "all" ? { channel_filter: effectiveChannelFilter } : {}),
                  ...(fromMs !== null ? { from_ms: fromMs } : {}),
                  ...(toMs !== null ? { to_ms: toMs } : {}),
                }
              : null;
            if (canAdvanceAgentWatermark) {
              watermark = {
                last_archive_mtime_ms: file.mtimeMs,
                last_archive_file: file.fileName,
                last_line_offset: safeLineOffset,
                next_block_index: firstExcludedByToLine !== null ? 0 : nextBlockIndex,
                file_complete: safeComplete,
                channel_filter: effectiveChannelFilter,
              };
            }
            await ensureArchiveMetaEmitted();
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
                ...(st.lastTrajectoryTailHmac
                  ? { last_trajectory_tail_hmac: st.lastTrajectoryTailHmac }
                  : {}),
                live_observed: st.liveObserved,
                last_polled_at: pollTimestampIso,
                archive_watermark_step: step,
                ...(sessionArchStep ? { session_archive_cursor: sessionArchStep } : {}),
                recent_envelopes_delta: recentEnvelopesDelta,
                echo_digests_delta: st.echoSet.drainDelta(),
                echo_capacity_overflow: st.echoSet.overflow,
                trailing_dangling_label: st.trailingDanglingLabel,
                coverage: st.coverage,
                gap_detected: st.gapDetected,
                ["complete_for_session"]: safeComplete,
              },
              { echoSet: st.echoSet },
            );
            pendingCheckpointEvents = 0;
            pendingCheckpointBytes = 0;
            recentEnvelopesDelta = {};
          };

          const processAcceptedArchiveLine = async (lineNum, parsedEnv) => {
            await ensureArchiveMetaEmitted();

            let extracted;
            try {
              extracted = extractTranscriptEnvelope(parsedEnv, {
                agentId,
                sessionId: file.sessionId,
                scopeKey: st.scopeKey,
                seq: lineNum - 1,
                source: "zst_archive",
                defaultTimestampMs: file.mtimeMs,
                echoKeyBytes: echoKey.keyBytes,
              });
            } catch (err) {
              await emitArchiveLineError(
                lineNum,
                "Malformed envelope in archive " +
                  file.fileName +
                  " at line " +
                  lineNum +
                  ": " +
                  (err?.message || "extract error"),
              );
              if (firstExcludedByToLine === null) lastLineNum = lineNum;
              return;
            }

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
                if (firstExcludedByToLine === null) lastLineNum = lineNum;
                return;
              }
              if (!sameEnvelope && prevEnv.s === "live") {
                // Live SQLite already holds the authoritative newer revision for this
                // envelope; never let an older historical .zst snapshot supersede it.
                if (firstExcludedByToLine === null) lastLineNum = lineNum;
                return;
              }
              revision = sameEnvelope ? prevEnv.r || 0 : (prevEnv.r || 0) + 1;
            }

            const startBlock = isResumingLine ? resumeBlock : 0;
            const totalBlocks = extracted.blocks.length;
            let lineExcludedByTo = false;
            let anyBlockInFromRange = false;

            for (let bi = startBlock; bi < totalBlocks; bi += 1) {
              const blockEntry = extracted.blocks[bi];
              const draft = { ...blockEntry.draft, revision };
              const tsMs = Date.parse(draft.timestamp);
              if (toMs !== null && tsMs > toMs) {
                lineExcludedByTo = true;
                if (firstExcludedByToLine === null) firstExcludedByToLine = lineNum;
                archiveAgentComplete = false;
                continue;
              }
              const afterFrom = fromMs === null || tsMs >= fromMs;
              if (afterFrom) anyBlockInFromRange = true;

              const { event: redactedEvent, nextDangling } = redactEventDraft(draft, {
                echoSet: st.echoSet,
                leadingDangling: st.trailingDanglingLabel,
              });
              st.trailingDanglingLabel = nextDangling;

              if (afterFrom) {
                try {
                  const frameBytes = await emitSafeFrame(
                    { type: "event", protocol: kProtocolVersion, event: redactedEvent },
                    { echoSet: st.echoSet },
                  );
                  eventsEmitted += 1;
                  pendingCheckpointEvents += 1;
                  pendingCheckpointBytes += frameBytes;
                } catch (err) {
                  if (!(err instanceof TraceRedactionError)) throw err;
                  await emitErrorFrame({
                    code: err.code || "trace_redaction_failed",
                    fatal: false,
                    agentId,
                    sessionId: file.sessionId,
                    message:
                      "Quarantined archive event in " +
                      file.fileName +
                      " line " +
                      lineNum +
                      " after post-serialization redaction safety check.",
                  });
                  st.coverage = elevateCoverage(st.coverage, "partial");
                  st.gapDetected = true;
                  gapsDetected += 1;
                  const qGapEv = buildGapEvent({
                    agentId,
                    sessionId: file.sessionId,
                    scopeKey: st.scopeKey,
                    stream: "transcript",
                    reason: "redaction_blocked",
                    expectedFromSeq: Math.max(0, lineNum - 1),
                    observedToSeq: Math.max(0, lineNum - 1),
                    detail: "Archive event withheld by post-serialization redaction safety check.",
                    timestamp: pollTimestampIso,
                  });
                  const qGapBytes = await emitSafeFrame(
                    { type: "event", protocol: kProtocolVersion, event: qGapEv },
                    { echoSet: st.echoSet },
                  );
                  eventsEmitted += 1;
                  pendingCheckpointEvents += 1;
                  pendingCheckpointBytes += qGapBytes;
                }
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
                  return;
                }
              }
            }

            if (fileStoppedEarly) return;

            if (!lineExcludedByTo && (anyBlockInFromRange || (totalBlocks === 0 && fromMs === null))) {
              const envRecord = { h: extracted.envelopeHmac16, r: revision, s: "archive" };
              addRecentEnvelope(st.recentEnvelopes, extracted.baseEnvelopeId, envRecord);
              recentEnvelopesDelta[extracted.baseEnvelopeId] = envRecord;
            }
            if (firstExcludedByToLine === null) lastLineNum = lineNum;

            if (
              pendingCheckpointEvents >= checkpointMaxEvents ||
              pendingCheckpointBytes >= checkpointMaxBytes ||
              isBudgetExhausted()
            ) {
              await flushArchiveSessionCheckpoint({
                lineOffset: lastLineNum,
                nextBlockIndex: 0,
                fileComplete: false,
              });
              if (isBudgetExhausted()) {
                fileStoppedEarly = true;
                archiveAgentComplete = false;
              }
            }
          };

          const flushPendingUndecidedItems = async () => {
            if (pendingUndecidedItems.length === 0 && !undecidedPrefixOverflow) return;
            const queued = pendingUndecidedItems.splice(0, pendingUndecidedItems.length);
            pendingUndecidedBytes = 0;
            for (const entry of queued) {
              if (fileStoppedEarly || isBudgetExhausted()) {
                fileStoppedEarly = true;
                archiveAgentComplete = false;
                return;
              }
              if (entry.kind === "error") {
                await emitArchiveLineError(entry.lineNum, entry.detail);
              } else {
                await processAcceptedArchiveLine(entry.lineNum, entry.parsedEnv);
              }
            }
            if (undecidedPrefixOverflow) {
              await ensureArchiveMetaEmitted();
              st.coverage = elevateCoverage(st.coverage, "partial");
              st.gapDetected = true;
              gapsDetected += 1;
              const ovGap = buildGapEvent({
                agentId,
                sessionId: file.sessionId,
                scopeKey: st.scopeKey,
                stream: "transcript",
                reason: "transcript_prefix_gap",
                expectedFromSeq: Math.max(0, (undecidedOverflowFirstLine || 1) - 1),
                observedToSeq: Math.max(0, (undecidedOverflowLastLine || 1) - 1),
                detail: "Archive prefix exceeded undecided-channel lookahead buffer before channel was identified.",
                timestamp: pollTimestampIso,
              });
              const ovBytes = await emitSafeFrame(
                { type: "event", protocol: kProtocolVersion, event: ovGap },
                { echoSet: st.echoSet },
              );
              eventsEmitted += 1;
              pendingCheckpointEvents += 1;
              pendingCheckpointBytes += ovBytes;
              undecidedPrefixOverflow = false;
            }
          };

          try {
            for await (const lineRec of streamZstdLines(file.filePath, { fsModule })) {
              const lineNum = lineRec.lineNumber;
              if (lineNum < resumeLine || (lineNum === resumeLine && resumeBlock === 0 && resumeLine > 0)) {
                if (!channelDecided && typeof lineRec.text === "string") {
                  try {
                    const skippedEnv = JSON.parse(lineRec.text.trim());
                    if (skippedEnv && typeof skippedEnv === "object" && !Array.isArray(skippedEnv)) {
                      const skippedScope =
                        skippedEnv.sessionKey || skippedEnv.scopeKey || skippedEnv.session_key || null;
                      if (skippedScope && !st.scopeKey) st.scopeKey = String(skippedScope);
                      const skippedCh = resolveChannelForSession(
                        skippedEnv.channel || skippedEnv?.message?.channel || null,
                        st.scopeKey,
                      );
                      if (skippedCh) {
                        resolvedCh = skippedCh;
                        channelDecided = true;
                        channelAccepted = matchesChannelFilter(channel, resolvedCh);
                      }
                    }
                  } catch {
                    // Ignore malformed skipped line.
                  }
                }
                continue;
              }

              if (lineRec.decodeError || typeof lineRec.text !== "string") {
                await handleCorruptArchiveLine(
                  lineNum,
                  (lineRec.decodeError || "Corrupt archive line") +
                    " in archive " +
                    file.fileName +
                    " at line " +
                    lineNum +
                    ".",
                );
                if (firstExcludedByToLine === null) lastLineNum = lineNum;
                continue;
              }

              const trimmed = lineRec.text.trim();
              if (!trimmed) {
                if (firstExcludedByToLine === null) lastLineNum = lineNum;
                continue;
              }
              let parsedEnv;
              try {
                parsedEnv = JSON.parse(trimmed);
              } catch {
                await handleCorruptArchiveLine(
                  lineNum,
                  "Malformed JSON in archive " + file.fileName + " at line " + lineNum + ".",
                );
                if (firstExcludedByToLine === null) lastLineNum = lineNum;
                continue;
              }

              if (!parsedEnv || typeof parsedEnv !== "object" || Array.isArray(parsedEnv)) {
                await handleCorruptArchiveLine(
                  lineNum,
                  "Non-object JSON envelope in archive " + file.fileName + " at line " + lineNum + ".",
                );
                if (firstExcludedByToLine === null) lastLineNum = lineNum;
                continue;
              }

              // Extract sessionKey/channel from leading session header if unknown.
              if (parsedEnv.type === "session") {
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
                pendingUndecidedItems.length = 0;
                pendingUndecidedBytes = 0;
                if (firstExcludedByToLine === null) lastLineNum = lineNum;
                break;
              }

              if (channel && channel !== "all" && !channelDecided) {
                // Check message metadata for channel hints before buffering prefix lines.
                const msgCh = resolveChannelForSession(
                  parsedEnv?.channel || parsedEnv?.message?.channel || null,
                  parsedEnv?.sessionKey || st.scopeKey,
                );
                if (msgCh) {
                  resolvedCh = msgCh;
                  channelDecided = true;
                  channelAccepted = matchesChannelFilter(channel, resolvedCh);
                }
                if (!channelDecided) {
                  const approxBytes = Buffer.byteLength(trimmed, "utf8");
                  if (
                    pendingUndecidedItems.length < kMaxUndecidedArchiveLines &&
                    pendingUndecidedBytes + approxBytes <= kMaxUndecidedArchiveBytes
                  ) {
                    pendingUndecidedItems.push({ kind: "line", lineNum, parsedEnv });
                    pendingUndecidedBytes += approxBytes;
                  } else {
                    undecidedPrefixOverflow = true;
                    if (undecidedOverflowFirstLine === null) undecidedOverflowFirstLine = lineNum;
                    undecidedOverflowLastLine = lineNum;
                  }
                  continue;
                }
                if (!channelAccepted) {
                  pendingUndecidedItems.length = 0;
                  pendingUndecidedBytes = 0;
                  if (firstExcludedByToLine === null) lastLineNum = lineNum;
                  break;
                }
              }

              if (pendingUndecidedItems.length > 0 || undecidedPrefixOverflow) {
                await flushPendingUndecidedItems();
                if (fileStoppedEarly) break;
              }

              await processAcceptedArchiveLine(lineNum, parsedEnv);
              if (fileStoppedEarly) break;
            }
          } catch (err) {
            if (err instanceof TraceRedactionError) throw err;
            fileStoppedEarly = true;
            archiveStreamFailed = true;
            archiveAgentComplete = false;
            await ensureArchiveMetaEmitted();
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
            const streamGapEv = buildGapEvent({
              agentId,
              sessionId: file.sessionId,
              scopeKey: st.scopeKey,
              stream: "transcript",
              reason: "archive_decode_error",
              expectedFromSeq: Math.max(0, lastLineNum),
              observedToSeq: null,
              detail: "Archive stream aborted: " + (err?.message || "decode error"),
              timestamp: pollTimestampIso,
            });
            await emitSafeFrame(
              { type: "event", protocol: kProtocolVersion, event: streamGapEv },
              { echoSet: st.echoSet },
            );
            eventsEmitted += 1;
            await flushArchiveSessionCheckpoint({
              lineOffset: lastLineNum,
              nextBlockIndex: 0,
              fileComplete: false,
            });
          }

          if (archiveStreamFailed) {
            // Do not advance ordered archive scan past an unread/truncated file (may still be flushing).
            break;
          }

          if (!fileStoppedEarly) {
            if (channelAccepted) {
              await flushArchiveSessionCheckpoint({
                lineOffset: lastLineNum,
                nextBlockIndex: 0,
                fileComplete: firstExcludedByToLine === null,
              });
            } else if (canAdvanceAgentWatermark) {
              watermark = {
                last_archive_mtime_ms: file.mtimeMs,
                last_archive_file: file.fileName,
                last_line_offset: lastLineNum,
                next_block_index: 0,
                file_complete: true,
                channel_filter: effectiveChannelFilter,
              };
            }
          }
        }

        if (watermark || archiveFiles.length > 0 || archiveDiag.dirUnreadable) {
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
  resolveDeclaredOpenclawAgentSchemaVersion,
  parseStrictTimeBound,
  resolveChannelForSession,
  matchesChannelFilter,
  discoverAgentIds,
  redactEventDraft,
};
