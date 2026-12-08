const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const kContractVersion = "v1";
const kDefaultSpoolMaxBytes = 50 * 1024 * 1024;
const kDefaultSpoolMaxAgeDays = 7;
const kDayMs = 24 * 60 * 60 * 1000;
const kKnownClients = new Set([
  "ghome",
  "telegram",
  "discord",
  "slack",
  "whatsapp",
  "web",
  "cron",
  "hook",
  "api",
  "cli",
]);

const normalizeClientName = (raw) => {
  const lowered = String(raw || "").trim().toLowerCase();
  if (!lowered) return "";
  if (lowered.startsWith("ghome")) return "ghome";
  if (kKnownClients.has(lowered)) return lowered;
  return "";
};

const deriveClientFromSessionKey = (sessionRef) => {
  const raw = String(sessionRef || "").trim().toLowerCase();
  if (!raw) return "unknown";
  const parts = raw.split(":").filter(Boolean);
  for (const part of parts) {
    if (part === "ghome" || part.startsWith("ghome-")) return "ghome";
  }
  for (const known of ["telegram", "discord", "slack", "whatsapp", "web", "hook", "cron", "api", "cli"]) {
    if (parts.includes(known)) return known;
  }
  return "unknown";
};

const deriveClientFromContext = ({ event = null, ctx = null } = {}) => {
  const explicitCandidates = [
    ctx?.client,
    event?.client,
    ctx?.channel,
    event?.channel,
    ctx?.source,
    event?.source,
  ];
  for (const candidate of explicitCandidates) {
    const normalized = normalizeClientName(candidate);
    if (normalized) return normalized;
  }
  return deriveClientFromSessionKey(ctx?.sessionKey || event?.sessionKey || event?.sessionId || "");
};

const deriveAgentIdFromSessionKey = (sessionKey, fallback = "") => {
  const explicit = String(fallback || "").trim();
  if (explicit) return explicit;
  const raw = String(sessionKey || "").trim();
  if (!raw) return "unknown";
  const parts = raw.split(":");
  if (parts[0] === "agent" && parts[1]) return String(parts[1]).trim() || "unknown";
  return "unknown";
};

const ensurePrivateDir = (dirPath, fsModule = fs) => {
  fsModule.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  try {
    fsModule.chmodSync(dirPath, 0o700);
  } catch {}
};

const writePrivateFileAtomic = (filePath, content, fsModule = fs) => {
  const dirPath = path.dirname(filePath);
  ensurePrivateDir(dirPath, fsModule);
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  fsModule.writeFileSync(tmpPath, content, { encoding: "utf8", mode: 0o600 });
  try {
    fsModule.chmodSync(tmpPath, 0o600);
  } catch {}
  fsModule.renameSync(tmpPath, filePath);
};

const createEmptySpoolState = (sourceDbId = "") => ({
  contract_version: kContractVersion,
  source_db_id: String(sourceDbId || ""),
  cursors: {
    usage_events: 0,
    tool_events: 0,
  },
  dropped_events: 0,
  dropped_bytes: 0,
  oldest_timestamp_ms: null,
  last_flush_at_ms: null,
  last_error: null,
});

const extractRecordTimestampMs = (record, fallbackMs) => {
  const ts = Number(
    record?.timestamp_ms ?? record?.ended_at_ms ?? record?.started_at_ms ?? fallbackMs,
  );
  return Number.isFinite(ts) ? ts : fallbackMs;
};

const hasTrailingNewline = (filePath, fileSize, fsModule = fs) => {
  if (fileSize <= 0) return true;
  try {
    const fd = fsModule.openSync(filePath, "r");
    try {
      const buf = Buffer.alloc(1);
      const readBytes = fsModule.readSync(fd, buf, 0, 1, fileSize - 1);
      return readBytes === 1 && buf[0] === 0x0a;
    } finally {
      fsModule.closeSync(fd);
    }
  } catch {
    return false;
  }
};

const buildUsageEventEnvelope = ({
  sourceDbId = null,
  sourceRowId = null,
  eventId = "",
  timestampMs = Date.now(),
  client = "unknown",
  agentId = "unknown",
  sessionId = "",
  sessionKey = "",
  runId = "",
  provider = "unknown",
  model = "unknown",
  resolvedRef = "",
  harnessId = "openclaw",
  inputTokens = 0,
  outputTokens = 0,
  cacheReadTokens = 0,
  cacheWriteTokens = 0,
  totalTokens = 0,
  cacheStatus = "measured",
} = {}) => {
  const safeRowId =
    sourceRowId !== null && sourceRowId !== undefined && Number.isFinite(Number(sourceRowId))
      ? Number(sourceRowId)
      : null;
  const safeDbId = sourceDbId ? String(sourceDbId) : null;
  const computedEventId =
    String(eventId || "").trim() ||
    (safeDbId && safeRowId !== null
      ? `oc:${safeDbId}:usage_events:${safeRowId}`
      : `oc:spool:${crypto.randomUUID()}`);
  const safeRunId = String(runId || "");
  const runKey = safeRunId
    ? `openclaw:${safeRunId}`
    : `openclaw:event:${computedEventId}`;
  const isLegacy = cacheStatus === "unknown-legacy";
  const cr = isLegacy ? null : Number(cacheReadTokens || 0);
  const cw = isLegacy ? null : Number(cacheWriteTokens || 0);
  const inTok = Number(inputTokens || 0);
  const outTok = Number(outputTokens || 0);
  const totTok = Number(totalTokens || 0) || inTok + outTok + (cr || 0) + (cw || 0);
  const normalizedResolvedRef =
    String(resolvedRef || "").trim() ||
    (provider && model && !String(model).includes("/") ? `${provider}/${model}` : String(model || ""));

  return {
    contract_version: kContractVersion,
    record_type: "usage_event",
    event_id: computedEventId,
    source_db_id: safeDbId,
    source_row_id: safeRowId,
    timestamp_ms: Number(timestampMs || Date.now()),
    harness: "openclaw",
    client: String(client || "unknown"),
    agent_id: String(agentId || "unknown"),
    session_id: String(sessionId || ""),
    session_key: String(sessionKey || ""),
    run_id: safeRunId,
    run_key: runKey,
    provider: String(provider || "unknown"),
    model: String(model || "unknown"),
    resolved_ref: normalizedResolvedRef,
    harness_id: String(harnessId || "openclaw"),
    input_tokens: inTok,
    output_tokens: outTok,
    cache_read_tokens: cr,
    cache_write_tokens: cw,
    total_tokens: totTok,
    cache_status: isLegacy ? "unknown-legacy" : "measured",
    prompt_prefix_hash: null,
  };
};

const buildToolEventEnvelope = ({
  sourceDbId = null,
  sourceRowId = null,
  eventId = "",
  timestampMs = Date.now(),
  client = "unknown",
  agentId = "unknown",
  sessionId = "",
  sessionKey = "",
  runId = "",
  toolName = "",
  success = true,
  durationMs = null,
} = {}) => {
  const safeRowId =
    sourceRowId !== null && sourceRowId !== undefined && Number.isFinite(Number(sourceRowId))
      ? Number(sourceRowId)
      : null;
  const safeDbId = sourceDbId ? String(sourceDbId) : null;
  const computedEventId =
    String(eventId || "").trim() ||
    (safeDbId && safeRowId !== null
      ? `oc:${safeDbId}:tool_events:${safeRowId}`
      : `oc:spool:tool:${crypto.randomUUID()}`);
  const safeRunId = String(runId || "");
  return {
    contract_version: kContractVersion,
    record_type: "tool_event",
    event_id: computedEventId,
    source_db_id: safeDbId,
    source_row_id: safeRowId,
    timestamp_ms: Number(timestampMs || Date.now()),
    harness: "openclaw",
    client: String(client || "unknown"),
    agent_id: String(agentId || "unknown"),
    session_id: String(sessionId || ""),
    session_key: String(sessionKey || ""),
    run_id: safeRunId,
    run_key: safeRunId ? `openclaw:${safeRunId}` : `openclaw:tool:${computedEventId}`,
    tool_name: String(toolName || ""),
    success: Boolean(success),
    duration_ms:
      durationMs !== null && durationMs !== undefined && Number.isFinite(Number(durationMs))
        ? Number(durationMs)
        : null,
  };
};

const buildAgentRunEnvelope = ({
  runId = "",
  client = "unknown",
  agentId = "unknown",
  sessionKey = "",
  triggerKind = "chat",
  status = "running",
  startedAtMs = Date.now(),
  endedAtMs = null,
  durationMs = null,
  errorCode = null,
  inputTokens = null,
  outputTokens = null,
} = {}) => {
  const safeRunId = String(runId || "").trim() || crypto.randomUUID();
  return {
    contract_version: kContractVersion,
    record_type: "agent_run",
    run_key: `openclaw:${safeRunId}`,
    harness: "openclaw",
    client: String(client || "unknown"),
    agent_id: String(agentId || "unknown"),
    session_key: String(sessionKey || ""),
    trigger_kind: String(triggerKind || "chat"),
    status: String(status || "running"),
    started_at_ms: Number(startedAtMs || Date.now()),
    ended_at_ms: endedAtMs === null || endedAtMs === undefined ? null : Number(endedAtMs),
    duration_ms: durationMs === null || durationMs === undefined ? null : Number(durationMs),
    error_code: errorCode ? String(errorCode) : null,
    input_tokens: inputTokens === null || inputTokens === undefined ? null : Number(inputTokens),
    output_tokens: outputTokens === null || outputTokens === undefined ? null : Number(outputTokens),
  };
};

const createBoundedSpool = ({
  spoolDir,
  maxBytes = kDefaultSpoolMaxBytes,
  maxAgeDays = kDefaultSpoolMaxAgeDays,
  fsModule = fs,
  now = () => Date.now(),
} = {}) => {
  const resolvedDir = path.resolve(String(spoolDir || ""));
  const pendingPath = path.join(resolvedDir, "pending.jsonl");
  const statePath = path.join(resolvedDir, "spool-state.json");
  const safeMaxBytes = Math.max(1024, Number(maxBytes) || kDefaultSpoolMaxBytes);
  const safeMaxAgeMs = Math.max(1, Number(maxAgeDays) || kDefaultSpoolMaxAgeDays) * kDayMs;

  const readState = (sourceDbId = "") => {
    try {
      const raw = fsModule.readFileSync(statePath, "utf8");
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object") {
        const currentDbId = String(sourceDbId || parsed.source_db_id || "");
        const sameIncarnation = !sourceDbId || !parsed.source_db_id || parsed.source_db_id === sourceDbId;
        return {
          contract_version: kContractVersion,
          source_db_id: currentDbId,
          cursors: sameIncarnation
            ? {
                usage_events: Number(parsed.cursors?.usage_events || 0),
                tool_events: Number(parsed.cursors?.tool_events || 0),
              }
            : { usage_events: 0, tool_events: 0 },
          dropped_events: Number(parsed.dropped_events || 0),
          dropped_bytes: Number(parsed.dropped_bytes || 0),
          oldest_timestamp_ms:
            Number.isFinite(Number(parsed.oldest_timestamp_ms)) && parsed.oldest_timestamp_ms !== null
              ? Number(parsed.oldest_timestamp_ms)
              : null,
          last_flush_at_ms: parsed.last_flush_at_ms ?? null,
          last_error: parsed.last_error ?? null,
        };
      }
    } catch {}
    return createEmptySpoolState(sourceDbId);
  };

  const writeState = (state) => {
    writePrivateFileAtomic(statePath, JSON.stringify(state, null, 2) + "\n", fsModule);
    return state;
  };

  const readPendingEntries = () => {
    if (!fsModule.existsSync(pendingPath)) return [];
    const raw = fsModule.readFileSync(pendingPath, "utf8");
    const lines = raw.split("\n").filter((line) => line.trim().length > 0);
    const entries = [];
    for (const line of lines) {
      const bytes = Buffer.byteLength(line + "\n", "utf8");
      try {
        const record = JSON.parse(line);
        entries.push({ line, bytes, record });
      } catch {
        // Ignore truncated partial trailing line from a hard power loss.
      }
    }
    return entries;
  };

  const pruneEntries = (entries, state) => {
    const cutoffMs = now() - safeMaxAgeMs;
    const kept = [];
    let droppedEvents = 0;
    let droppedBytes = 0;

    for (const entry of entries) {
      const ts = Number(
        entry.record?.timestamp_ms ??
          entry.record?.ended_at_ms ??
          entry.record?.started_at_ms ??
          now(),
      );
      if (Number.isFinite(ts) && ts < cutoffMs) {
        droppedEvents += 1;
        droppedBytes += entry.bytes;
      } else {
        kept.push(entry);
      }
    }

    let totalBytes = kept.reduce((sum, entry) => sum + entry.bytes, 0);
    while (kept.length > 0 && totalBytes > safeMaxBytes) {
      const evicted = kept.shift();
      totalBytes -= evicted.bytes;
      droppedEvents += 1;
      droppedBytes += evicted.bytes;
    }

    if (droppedEvents > 0) {
      state.dropped_events += droppedEvents;
      state.dropped_bytes += droppedBytes;
    }

    return { kept, droppedEvents, droppedBytes, totalBytes };
  };

  const appendRecords = (records = [], { sourceDbId = "", cursorUpdate = null } = {}) => {
    const list = Array.isArray(records) ? records.filter(Boolean) : [records].filter(Boolean);
    if (list.length === 0 && !cursorUpdate) return readState(sourceDbId);

    ensurePrivateDir(resolvedDir, fsModule);
    const state = readState(sourceDbId);
    if (sourceDbId) state.source_db_id = String(sourceDbId);

    const newLines = [];
    let addedBytes = 0;
    for (const record of list) {
      const serialized = JSON.stringify(record);
      const byteLen = Buffer.byteLength(serialized + "\n", "utf8");
      if (byteLen > safeMaxBytes) {
        state.dropped_events += 1;
        state.dropped_bytes += byteLen;
        continue;
      }
      newLines.push({ line: serialized, bytes: byteLen, record });
      addedBytes += byteLen;
    }

    let currentSize = 0;
    try {
      currentSize = fsModule.statSync(pendingPath).size;
    } catch {}

    const currentNow = now();
    const cutoffMs = currentNow - safeMaxAgeMs;
    const hasTruncatedTail = currentSize > 0 && !hasTrailingNewline(pendingPath, currentSize, fsModule);
    const hasExpiredKnownOldest =
      currentSize > 0 &&
      (state.oldest_timestamp_ms === null || state.oldest_timestamp_ms < cutoffMs);

    if (newLines.length > 0 || hasTruncatedTail || hasExpiredKnownOldest) {
      const hasExpiredIncoming = newLines.some(
        (entry) => extractRecordTimestampMs(entry.record, currentNow) < cutoffMs,
      );
      const needsRewrite =
        currentSize + addedBytes > safeMaxBytes ||
        hasTruncatedTail ||
        hasExpiredKnownOldest ||
        hasExpiredIncoming;
      if (!needsRewrite) {
        if (newLines.length > 0) {
          const payload = newLines.map((entry) => entry.line).join("\n") + "\n";
          fsModule.appendFileSync(pendingPath, payload, { encoding: "utf8", mode: 0o600 });
          try {
            fsModule.chmodSync(pendingPath, 0o600);
          } catch {}
          for (const entry of newLines) {
            const ts = extractRecordTimestampMs(entry.record, currentNow);
            state.oldest_timestamp_ms =
              state.oldest_timestamp_ms === null ? ts : Math.min(state.oldest_timestamp_ms, ts);
          }
        }
      } else {
        const existing = readPendingEntries();
        const combined = [...existing, ...newLines];
        const { kept } = pruneEntries(combined, state);
        const body = kept.length > 0 ? kept.map((entry) => entry.line).join("\n") + "\n" : "";
        writePrivateFileAtomic(pendingPath, body, fsModule);
        state.oldest_timestamp_ms =
          kept.length > 0
            ? kept.reduce(
                (minTs, entry) => Math.min(minTs, extractRecordTimestampMs(entry.record, currentNow)),
                Infinity,
              )
            : null;
      }
    }

    if (cursorUpdate && typeof cursorUpdate === "object") {
      if (Number.isFinite(Number(cursorUpdate.usage_events))) {
        state.cursors.usage_events = Math.max(
          state.cursors.usage_events,
          Number(cursorUpdate.usage_events),
        );
      }
      if (Number.isFinite(Number(cursorUpdate.tool_events))) {
        state.cursors.tool_events = Math.max(
          state.cursors.tool_events,
          Number(cursorUpdate.tool_events),
        );
      }
    }

    return writeState(state);
  };

  const prune = ({ sourceDbId = "" } = {}) => {
    const state = readState(sourceDbId);
    if (!fsModule.existsSync(pendingPath)) {
      if (state.oldest_timestamp_ms !== null) {
        state.oldest_timestamp_ms = null;
        writeState(state);
      }
      return state;
    }
    const currentSize = fsModule.statSync(pendingPath).size;
    const truncatedTail = currentSize > 0 && !hasTrailingNewline(pendingPath, currentSize, fsModule);
    const entries = readPendingEntries();
    const { kept, droppedEvents } = pruneEntries(entries, state);
    const currentNow = now();
    const nextOldest =
      kept.length > 0
        ? kept.reduce(
            (minTs, entry) => Math.min(minTs, extractRecordTimestampMs(entry.record, currentNow)),
            Infinity,
          )
        : null;
    if (
      droppedEvents > 0 ||
      kept.length !== entries.length ||
      truncatedTail ||
      state.oldest_timestamp_ms !== nextOldest
    ) {
      const body = kept.length > 0 ? kept.map((entry) => entry.line).join("\n") + "\n" : "";
      writePrivateFileAtomic(pendingPath, body, fsModule);
      state.oldest_timestamp_ms = nextOldest;
      writeState(state);
    }
    return state;
  };

  const catchUpFromSqlite = (database, { sourceDbId }) => {
    const state = readState(sourceDbId);
    const usageCursor = Number(state.cursors.usage_events || 0);
    const toolCursor = Number(state.cursors.tool_events || 0);

    const missedUsage = database
      .prepare(
        `SELECT id, timestamp, session_id, session_key, run_id, provider, model,
                input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, total_tokens
           FROM usage_events
          WHERE id > $cursor
          ORDER BY id ASC`,
      )
      .all({ $cursor: usageCursor });

    const missedTools = database
      .prepare(
        `SELECT id, timestamp, session_id, session_key, tool_name, success, duration_ms
           FROM tool_events
          WHERE id > $cursor
          ORDER BY id ASC`,
      )
      .all({ $cursor: toolCursor });

    if (missedUsage.length === 0 && missedTools.length === 0) {
      const pruned = prune({ sourceDbId });
      if (pruned.source_db_id !== String(sourceDbId || "")) {
        pruned.source_db_id = String(sourceDbId || "");
        writeState(pruned);
      }
      return { recoveredUsage: 0, recoveredTools: 0, state: pruned };
    }

    const envelopes = [];
    let maxUsageId = usageCursor;
    let maxToolId = toolCursor;

    for (const row of missedUsage) {
      const rowId = Number(row.id);
      if (rowId > maxUsageId) maxUsageId = rowId;
      const sessionKey = String(row.session_key || "");
      const sessionId = String(row.session_id || "");
      envelopes.push(
        buildUsageEventEnvelope({
          sourceDbId,
          sourceRowId: rowId,
          timestampMs: Number(row.timestamp || now()),
          client: deriveClientFromSessionKey(sessionKey || sessionId),
          agentId: deriveAgentIdFromSessionKey(sessionKey),
          sessionId,
          sessionKey,
          runId: String(row.run_id || ""),
          provider: String(row.provider || "unknown"),
          model: String(row.model || "unknown"),
          inputTokens: Number(row.input_tokens || 0),
          outputTokens: Number(row.output_tokens || 0),
          cacheReadTokens: Number(row.cache_read_tokens || 0),
          cacheWriteTokens: Number(row.cache_write_tokens || 0),
          totalTokens: Number(row.total_tokens || 0),
          cacheStatus: "measured",
        }),
      );
    }

    for (const row of missedTools) {
      const rowId = Number(row.id);
      if (rowId > maxToolId) maxToolId = rowId;
      const sessionKey = String(row.session_key || "");
      const sessionId = String(row.session_id || "");
      envelopes.push(
        buildToolEventEnvelope({
          sourceDbId,
          sourceRowId: rowId,
          timestampMs: Number(row.timestamp || now()),
          client: deriveClientFromSessionKey(sessionKey || sessionId),
          agentId: deriveAgentIdFromSessionKey(sessionKey),
          sessionId,
          sessionKey,
          toolName: String(row.tool_name || ""),
          success: Number(row.success || 0) === 1,
          durationMs: row.duration_ms ?? null,
        }),
      );
    }

    const updated = appendRecords(envelopes, {
      sourceDbId,
      cursorUpdate: {
        usage_events: maxUsageId,
        tool_events: maxToolId,
      },
    });
    return {
      recoveredUsage: missedUsage.length,
      recoveredTools: missedTools.length,
      state: updated,
    };
  };

  return {
    spoolDir: resolvedDir,
    pendingPath,
    statePath,
    maxBytes: safeMaxBytes,
    maxAgeMs: safeMaxAgeMs,
    readState,
    writeState,
    readPendingEntries,
    appendRecords,
    prune,
    catchUpFromSqlite,
  };
};

module.exports = {
  kContractVersion,
  kDefaultSpoolMaxBytes,
  kDefaultSpoolMaxAgeDays,
  deriveClientFromSessionKey,
  deriveClientFromContext,
  deriveAgentIdFromSessionKey,
  buildUsageEventEnvelope,
  buildToolEventEnvelope,
  buildAgentRunEnvelope,
  createBoundedSpool,
};
