const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const kContractVersion = "v1";
const kDefaultSpoolMaxBytes = 50 * 1024 * 1024;
const kDefaultSpoolMaxAgeDays = 7;
const kDefaultSegmentMaxBytes = 1024 * 1024;
const kDefaultCatchUpPageSize = 200;
const kDefaultMaxCatchUpRows = 1000;
const kDayMs = 24 * 60 * 60 * 1000;
const kSegmentFilePattern = /^seg-(\d+)-(\d+)\.jsonl$/;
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
  backfill_needed_through: {
    usage_events: 0,
    tool_events: 0,
  },
  dropped_events: 0,
  dropped_bytes: 0,
  oldest_timestamp_ms: null,
  segment_seq: 0,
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
    return true;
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

const countLinesAndBytes = (filePath, fsModule = fs) => {
  try {
    const raw = fsModule.readFileSync(filePath, "utf8");
    const lines = raw.split("\n").filter((line) => line.trim().length > 0).length;
    return { lines, bytes: Buffer.byteLength(raw, "utf8") };
  } catch {
    return { lines: 0, bytes: 0 };
  }
};

const createBoundedSpool = ({
  spoolDir,
  maxBytes = kDefaultSpoolMaxBytes,
  maxAgeDays = kDefaultSpoolMaxAgeDays,
  segmentMaxBytes = 0,
  fsModule = fs,
  now = () => Date.now(),
} = {}) => {
  const resolvedDir = path.resolve(String(spoolDir || ""));
  const pendingPath = path.join(resolvedDir, "pending.jsonl");
  const statePath = path.join(resolvedDir, "spool-state.json");
  const safeMaxBytes = Math.max(1024, Number(maxBytes) || kDefaultSpoolMaxBytes);
  const safeSegmentMaxBytes = Math.max(
    512,
    Math.min(
      Number(segmentMaxBytes) || kDefaultSegmentMaxBytes,
      Math.max(512, Math.floor(safeMaxBytes / 2)),
    ),
  );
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
          backfill_needed_through: {
            usage_events: Number(parsed.backfill_needed_through?.usage_events || 0),
            tool_events: Number(parsed.backfill_needed_through?.tool_events || 0),
          },
          dropped_events: Number(parsed.dropped_events || 0),
          dropped_bytes: Number(parsed.dropped_bytes || 0),
          oldest_timestamp_ms:
            Number.isFinite(Number(parsed.oldest_timestamp_ms)) && parsed.oldest_timestamp_ms !== null
              ? Number(parsed.oldest_timestamp_ms)
              : null,
          segment_seq: Number(parsed.segment_seq || 0),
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

  const listSegmentFiles = () => {
    let names;
    try {
      names = fsModule.readdirSync(resolvedDir);
    } catch {
      return [];
    }
    const segments = [];
    for (const name of names) {
      const match = kSegmentFilePattern.exec(name);
      if (!match) continue;
      const fullPath = path.join(resolvedDir, name);
      try {
        const stat = fsModule.statSync(fullPath);
        segments.push({
          name,
          fullPath,
          ts: Number(match[1]),
          seq: Number(match[2]),
          bytes: stat.size,
        });
      } catch {
        // Consumer may have unlinked the segment concurrently.
      }
    }
    segments.sort((a, b) => (a.ts !== b.ts ? a.ts - b.ts : a.seq - b.seq));
    return segments;
  };

  const readJsonlFileEntries = (filePath) => {
    let raw;
    try {
      raw = fsModule.readFileSync(filePath, "utf8");
    } catch (err) {
      if (err?.code === "ENOENT") return [];
      throw err;
    }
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

  const readPendingEntries = () => {
    const entries = [];
    for (const seg of listSegmentFiles()) {
      entries.push(...readJsonlFileEntries(seg.fullPath));
    }
    entries.push(...readJsonlFileEntries(pendingPath));
    return entries;
  };

  const getTotalSpoolBytes = () => {
    let total = 0;
    for (const seg of listSegmentFiles()) total += seg.bytes;
    try {
      total += fsModule.statSync(pendingPath).size;
    } catch {}
    return total;
  };

  const evictClosedSegments = (state, currentNow, reserveBytes = 0) => {
    const cutoffMs = currentNow - safeMaxAgeMs;
    const segments = listSegmentFiles();
    const keptSegments = [];
    let closedBytes = 0;

    for (const seg of segments) {
      if (seg.ts < cutoffMs) {
        const { lines, bytes } = countLinesAndBytes(seg.fullPath, fsModule);
        try {
          fsModule.unlinkSync(seg.fullPath);
          state.dropped_events += lines;
          state.dropped_bytes += bytes || seg.bytes;
        } catch {}
      } else {
        keptSegments.push(seg);
        closedBytes += seg.bytes;
      }
    }

    let pendingBytes = 0;
    try {
      pendingBytes = fsModule.statSync(pendingPath).size;
    } catch {}
    const budgetTarget = Math.max(512, Math.floor(safeMaxBytes * 0.85));
    if (closedBytes + pendingBytes + reserveBytes > safeMaxBytes) {
      while (keptSegments.length > 0 && closedBytes + pendingBytes + reserveBytes > budgetTarget) {
        const oldest = keptSegments.shift();
        const { lines, bytes } = countLinesAndBytes(oldest.fullPath, fsModule);
        try {
          fsModule.unlinkSync(oldest.fullPath);
          closedBytes -= oldest.bytes;
          state.dropped_events += lines;
          state.dropped_bytes += bytes || oldest.bytes;
        } catch {}
      }
    }

    return { closedBytes, keptSegments };
  };

  const pruneEntries = (entries, state, targetMaxBytes = safeMaxBytes) => {
    const currentNow = now();
    const cutoffMs = currentNow - safeMaxAgeMs;
    const kept = [];
    let droppedEvents = 0;
    let droppedBytes = 0;

    for (const entry of entries) {
      const ts = extractRecordTimestampMs(entry.record, currentNow);
      if (ts < cutoffMs) {
        droppedEvents += 1;
        droppedBytes += entry.bytes;
      } else {
        kept.push(entry);
      }
    }

    let totalBytes = kept.reduce((sum, entry) => sum + entry.bytes, 0);
    while (kept.length > 0 && totalBytes > targetMaxBytes) {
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

  const rotatePendingToSegment = (state, currentNow) => {
    state.segment_seq = (Number(state.segment_seq) || 0) + 1;
    const seq = String(state.segment_seq).padStart(6, "0");
    const segPath = path.join(resolvedDir, `seg-${currentNow}-${seq}.jsonl`);
    try {
      fsModule.renameSync(pendingPath, segPath);
      try {
        fsModule.chmodSync(segPath, 0o600);
      } catch {}
      return true;
    } catch (err) {
      // Consumer may have atomically renamed pending.jsonl out from under us.
      if (err?.code === "ENOENT") return false;
      throw err;
    }
  };

  const appendRecords = (records = [], { sourceDbId = "", cursorUpdate = null } = {}) => {
    const list = Array.isArray(records) ? records.filter(Boolean) : [records].filter(Boolean);
    if (list.length === 0 && !cursorUpdate) return readState(sourceDbId);

    ensurePrivateDir(resolvedDir, fsModule);
    const state = readState(sourceDbId);
    if (sourceDbId) state.source_db_id = String(sourceDbId);
    const currentNow = now();
    const cutoffMs = currentNow - safeMaxAgeMs;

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

    // Evict expired or over-cap closed segments in O(1) per segment file.
    let { closedBytes } = evictClosedSegments(state, currentNow, addedBytes);

    let currentPendingSize = 0;
    try {
      currentPendingSize = fsModule.statSync(pendingPath).size;
    } catch {}

    // If pending.jsonl has a clean boundary and reached segmentMaxBytes, rotate it
    // into an immutable segment so future cap evictions stay O(1) without rewriting.
    if (
      currentPendingSize > 0 &&
      currentPendingSize + addedBytes > safeSegmentMaxBytes &&
      hasTrailingNewline(pendingPath, currentPendingSize, fsModule)
    ) {
      if (rotatePendingToSegment(state, currentNow)) {
        currentPendingSize = 0;
        closedBytes = evictClosedSegments(state, currentNow, addedBytes).closedBytes;
      } else {
        currentPendingSize = 0;
      }
    }

    const activeBudget = Math.max(512, safeMaxBytes - Math.min(closedBytes, safeMaxBytes - 512));
    const hasTruncatedTail =
      currentPendingSize > 0 && !hasTrailingNewline(pendingPath, currentPendingSize, fsModule);
    const hasExpiredKnownOldest =
      currentPendingSize > 0 &&
      (state.oldest_timestamp_ms === null || state.oldest_timestamp_ms < cutoffMs);
    const hasExpiredIncoming = newLines.some(
      (entry) => extractRecordTimestampMs(entry.record, currentNow) < cutoffMs,
    );

    if (newLines.length > 0 || hasTruncatedTail || hasExpiredKnownOldest) {
      const needsRewrite =
        currentPendingSize + addedBytes > activeBudget ||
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
        // ENOENT-safe read: if a consumer atomically renamed pending.jsonl between
        // statSync and readFileSync, readJsonlFileEntries returns [] and newLines
        // are safely written to a fresh pending.jsonl with zero lost events.
        const existing = readJsonlFileEntries(pendingPath);
        const combined = [...existing, ...newLines];
        const pruneBudget =
          currentPendingSize + addedBytes > activeBudget
            ? Math.max(512, Math.floor(activeBudget * 0.85))
            : activeBudget;
        const { kept } = pruneEntries(combined, state, pruneBudget);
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
    const currentNow = now();
    const { closedBytes } = evictClosedSegments(state, currentNow, 0);

    let currentSize = 0;
    try {
      currentSize = fsModule.statSync(pendingPath).size;
    } catch {
      if (state.oldest_timestamp_ms !== null) {
        state.oldest_timestamp_ms = null;
        writeState(state);
      }
      return state;
    }

    const truncatedTail = currentSize > 0 && !hasTrailingNewline(pendingPath, currentSize, fsModule);
    const entries = readJsonlFileEntries(pendingPath);
    const activeBudget = Math.max(512, safeMaxBytes - Math.min(closedBytes, safeMaxBytes - 512));
    const { kept, droppedEvents } = pruneEntries(entries, state, activeBudget);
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

  const catchUpFromSqlite = (
    database,
    {
      sourceDbId,
      pageSize = kDefaultCatchUpPageSize,
      maxRowsPerCall = kDefaultMaxCatchUpRows,
      pendingRowIds = null,
    } = {},
  ) => {
    let effectiveDbId = String(sourceDbId || "");
    let state = readState(effectiveDbId);
    let rotatedSourceDbId = null;

    // Detect restored/rewound usage.db backup sharing the same source_db_id:
    // if MAX(id) in SQLite is below the persisted spool cursor, mint a fresh
    // incarnation UUID and anchor the cursor at the backup's current max ID
    // (minus any just-inserted pending row) so previously ingested rows 1..N
    // are not double-counted while every new row N+1.. is captured cleanly.
    const maxUsageRow = database.prepare("SELECT COALESCE(MAX(id), 0) AS max_id FROM usage_events").get();
    const maxToolRow = database.prepare("SELECT COALESCE(MAX(id), 0) AS max_id FROM tool_events").get();
    const maxUsageIdInDb = Number(maxUsageRow?.max_id || 0);
    const maxToolIdInDb = Number(maxToolRow?.max_id || 0);
    if (
      state.source_db_id === effectiveDbId &&
      (maxUsageIdInDb < Number(state.cursors.usage_events || 0) ||
        maxToolIdInDb < Number(state.cursors.tool_events || 0))
    ) {
      rotatedSourceDbId = crypto.randomUUID();
      database
        .prepare("INSERT OR REPLACE INTO usage_meta (key, value) VALUES ('source_db_id', $value)")
        .run({ $value: rotatedSourceDbId });
      effectiveDbId = rotatedSourceDbId;
      const pendingUsage = Number(pendingRowIds?.usage_events || 0);
      const pendingTool = Number(pendingRowIds?.tool_events || 0);
      const nextUsageCursor =
        pendingUsage > 0 ? Math.max(0, Math.min(maxUsageIdInDb, pendingUsage - 1)) : maxUsageIdInDb;
      const nextToolCursor =
        pendingTool > 0 ? Math.max(0, Math.min(maxToolIdInDb, pendingTool - 1)) : maxToolIdInDb;
      state = readState(effectiveDbId);
      state.source_db_id = effectiveDbId;
      state.cursors = { usage_events: nextUsageCursor, tool_events: nextToolCursor };
      writeState(state);
    }

    const currentNow = now();
    const cutoffMs = currentNow - safeMaxAgeMs;
    let usageCursor = Number(state.cursors.usage_events || 0);
    let toolCursor = Number(state.cursors.tool_events || 0);

    // Fast-skip pre-window history (> maxAgeDays old) in O(log N) without
    // loading old rows into memory or inflating dropped_events; record the
    // backfill watermark so import-alphaclaw can still ingest historical data.
    const expiredUsageMax = database
      .prepare(
        "SELECT COALESCE(MAX(id), 0) AS max_id FROM usage_events WHERE id > $cursor AND timestamp < $cutoff",
      )
      .get({ $cursor: usageCursor, $cutoff: cutoffMs });
    const expiredToolMax = database
      .prepare(
        "SELECT COALESCE(MAX(id), 0) AS max_id FROM tool_events WHERE id > $cursor AND timestamp < $cutoff",
      )
      .get({ $cursor: toolCursor, $cutoff: cutoffMs });

    let skippedPreWindow = 0;
    if (Number(expiredUsageMax?.max_id || 0) > usageCursor) {
      usageCursor = Number(expiredUsageMax.max_id);
      state.cursors.usage_events = usageCursor;
      state.backfill_needed_through.usage_events = Math.max(
        state.backfill_needed_through.usage_events,
        usageCursor,
      );
      skippedPreWindow += 1;
    }
    if (Number(expiredToolMax?.max_id || 0) > toolCursor) {
      toolCursor = Number(expiredToolMax.max_id);
      state.cursors.tool_events = toolCursor;
      state.backfill_needed_through.tool_events = Math.max(
        state.backfill_needed_through.tool_events,
        toolCursor,
      );
      skippedPreWindow += 1;
    }
    if (skippedPreWindow > 0) {
      state.source_db_id = effectiveDbId;
      writeState(state);
    }

    const safePageSize = Math.max(1, Math.min(Number(pageSize) || kDefaultCatchUpPageSize, 500));
    const safeMaxRows = Math.max(1, Number(maxRowsPerCall) || kDefaultMaxCatchUpRows);
    let recoveredUsage = 0;
    let recoveredTools = 0;
    let budgetRemaining = safeMaxRows;

    const usageStmt = database.prepare(
      `SELECT id, timestamp, session_id, session_key, run_id, provider, model,
              input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, total_tokens
         FROM usage_events
        WHERE id > $cursor AND timestamp >= $cutoff
        ORDER BY id ASC
        LIMIT $limit`,
    );
    while (budgetRemaining > 0) {
      const limit = Math.min(safePageSize, budgetRemaining);
      const rows = usageStmt.all({ $cursor: usageCursor, $cutoff: cutoffMs, $limit: limit });
      if (rows.length === 0) break;
      const envelopes = [];
      let batchMaxId = usageCursor;
      for (const row of rows) {
        const rowId = Number(row.id);
        if (rowId > batchMaxId) batchMaxId = rowId;
        const sessionKey = String(row.session_key || "");
        const sessionId = String(row.session_id || "");
        envelopes.push(
          buildUsageEventEnvelope({
            sourceDbId: effectiveDbId,
            sourceRowId: rowId,
            timestampMs: Number(row.timestamp || currentNow),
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
      state = appendRecords(envelopes, {
        sourceDbId: effectiveDbId,
        cursorUpdate: { usage_events: batchMaxId },
      });
      usageCursor = batchMaxId;
      recoveredUsage += rows.length;
      budgetRemaining -= rows.length;
      if (rows.length < limit) break;
    }

    const toolStmt = database.prepare(
      `SELECT id, timestamp, session_id, session_key, tool_name, success, duration_ms
         FROM tool_events
        WHERE id > $cursor AND timestamp >= $cutoff
        ORDER BY id ASC
        LIMIT $limit`,
    );
    while (budgetRemaining > 0) {
      const limit = Math.min(safePageSize, budgetRemaining);
      const rows = toolStmt.all({ $cursor: toolCursor, $cutoff: cutoffMs, $limit: limit });
      if (rows.length === 0) break;
      const envelopes = [];
      let batchMaxId = toolCursor;
      for (const row of rows) {
        const rowId = Number(row.id);
        if (rowId > batchMaxId) batchMaxId = rowId;
        const sessionKey = String(row.session_key || "");
        const sessionId = String(row.session_id || "");
        envelopes.push(
          buildToolEventEnvelope({
            sourceDbId: effectiveDbId,
            sourceRowId: rowId,
            timestampMs: Number(row.timestamp || currentNow),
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
      state = appendRecords(envelopes, {
        sourceDbId: effectiveDbId,
        cursorUpdate: { tool_events: batchMaxId },
      });
      toolCursor = batchMaxId;
      recoveredTools += rows.length;
      budgetRemaining -= rows.length;
      if (rows.length < limit) break;
    }

    if (recoveredUsage === 0 && recoveredTools === 0) {
      state = prune({ sourceDbId: effectiveDbId });
      if (state.source_db_id !== effectiveDbId) {
        state.source_db_id = effectiveDbId;
        writeState(state);
      }
    }

    return {
      recoveredUsage,
      recoveredTools,
      skippedPreWindow,
      rotatedSourceDbId,
      state,
    };
  };

  return {
    spoolDir: resolvedDir,
    pendingPath,
    statePath,
    maxBytes: safeMaxBytes,
    segmentMaxBytes: safeSegmentMaxBytes,
    maxAgeMs: safeMaxAgeMs,
    readState,
    writeState,
    listSegmentFiles,
    getTotalSpoolBytes,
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
  kDefaultSegmentMaxBytes,
  kDefaultCatchUpPageSize,
  kDefaultMaxCatchUpRows,
  deriveClientFromSessionKey,
  deriveClientFromContext,
  deriveAgentIdFromSessionKey,
  buildUsageEventEnvelope,
  buildToolEventEnvelope,
  buildAgentRunEnvelope,
  createBoundedSpool,
};
