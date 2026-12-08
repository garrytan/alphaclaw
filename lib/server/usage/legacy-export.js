const crypto = require("crypto");
const { kContractVersion } = require("./pricing-contract");
const {
  deriveClientFromSessionKey,
  deriveAgentIdFromSessionKey,
  readRewindIncarnations,
  resolveRowSourceDbId,
} = require("../../plugin/usage-tracker/spool");

const ensureSourceDbId = (database) => {
  database.exec(`
    CREATE TABLE IF NOT EXISTS usage_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
  `);
  const existing = database
    .prepare("SELECT value FROM usage_meta WHERE key = 'source_db_id'")
    .get();
  if (existing?.value) return String(existing.value);
  const generated = crypto.randomUUID();
  database
    .prepare("INSERT OR IGNORE INTO usage_meta (key, value) VALUES ('source_db_id', $value)")
    .run({ $value: generated });
  const row = database
    .prepare("SELECT value FROM usage_meta WHERE key = 'source_db_id'")
    .get();
  return String(row?.value || generated);
};

const exportUsageDbForGbrain = ({
  database,
  sourceDbId = "",
  legacyCacheBeforeMs = 0,
  afterUsageEventId = 0,
  afterToolEventId = 0,
} = {}) => {
  const dbId = String(sourceDbId || ensureSourceDbId(database));
  const incarnations = readRewindIncarnations(database);
  const legacyCutoff = Number.isFinite(Number(legacyCacheBeforeMs))
    ? Number(legacyCacheBeforeMs)
    : 0;

  const usageRows = database
    .prepare(
      `SELECT id, timestamp, session_id, session_key, run_id, provider, model,
              input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, total_tokens
         FROM usage_events
        WHERE id > $afterId
        ORDER BY id ASC`,
    )
    .all({ $afterId: Number(afterUsageEventId) || 0 });

  const usageEvents = usageRows.map((row) => {
    const rowId = Number(row.id);
    const ts = Number(row.timestamp || 0);
    const sessionKey = String(row.session_key || "");
    const sessionId = String(row.session_id || "");
    const runId = String(row.run_id || "");
    const rawCacheRead = Number(row.cache_read_tokens || 0);
    const rawCacheWrite = Number(row.cache_write_tokens || 0);
    const isLegacyUnknownCache =
      legacyCutoff > 0 && ts < legacyCutoff && rawCacheRead === 0 && rawCacheWrite === 0;
    const inputTokens = Number(row.input_tokens || 0);
    const outputTokens = Number(row.output_tokens || 0);
    const totalTokens =
      Number(row.total_tokens || 0) ||
      inputTokens + outputTokens + (isLegacyUnknownCache ? 0 : rawCacheRead + rawCacheWrite);

    const rowDbId = resolveRowSourceDbId("usage_events", rowId, dbId, incarnations);
    return {
      contract_version: kContractVersion,
      record_type: "usage_event",
      event_id: `oc:${rowDbId}:usage_events:${rowId}`,
      source_db_id: rowDbId,
      source_row_id: rowId,
      timestamp_ms: ts,
      harness: "openclaw",
      client: deriveClientFromSessionKey(sessionKey || sessionId),
      agent_id: deriveAgentIdFromSessionKey(sessionKey),
      session_id: sessionId,
      session_key: sessionKey,
      run_id: runId,
      run_key: runId ? `openclaw:${runId}` : `openclaw:event:${rowDbId}:${rowId}`,
      provider: String(row.provider || "unknown"),
      model: String(row.model || "unknown"),
      resolved_ref:
        row.provider && row.model && !String(row.model).includes("/")
          ? `${row.provider}/${row.model}`
          : String(row.model || ""),
      harness_id: "openclaw",
      input_tokens: inputTokens,
      output_tokens: outputTokens,
      cache_read_tokens: isLegacyUnknownCache ? null : rawCacheRead,
      cache_write_tokens: isLegacyUnknownCache ? null : rawCacheWrite,
      total_tokens: totalTokens,
      cache_status: isLegacyUnknownCache ? "unknown-legacy" : "measured",
      prompt_prefix_hash: null,
    };
  });

  const toolRows = database
    .prepare(
      `SELECT id, timestamp, session_id, session_key, tool_name, success, duration_ms
         FROM tool_events
        WHERE id > $afterId
        ORDER BY id ASC`,
    )
    .all({ $afterId: Number(afterToolEventId) || 0 });

  const toolEvents = toolRows.map((row) => {
    const rowId = Number(row.id);
    const rowDbId = resolveRowSourceDbId("tool_events", rowId, dbId, incarnations);
    const sessionKey = String(row.session_key || "");
    const sessionId = String(row.session_id || "");
    return {
      contract_version: kContractVersion,
      record_type: "tool_event",
      event_id: `oc:${rowDbId}:tool_events:${rowId}`,
      source_db_id: rowDbId,
      source_row_id: rowId,
      timestamp_ms: Number(row.timestamp || 0),
      harness: "openclaw",
      client: deriveClientFromSessionKey(sessionKey || sessionId),
      agent_id: deriveAgentIdFromSessionKey(sessionKey),
      session_id: sessionId,
      session_key: sessionKey,
      run_id: "",
      run_key: `openclaw:tool:${rowDbId}:${rowId}`,
      tool_name: String(row.tool_name || ""),
      success: Number(row.success || 0) === 1,
      duration_ms: row.duration_ms === null || row.duration_ms === undefined ? null : Number(row.duration_ms),
    };
  });

  return {
    contract_version: kContractVersion,
    source_db_id: dbId,
    watermarks: {
      usage_events: usageEvents.length ? usageEvents[usageEvents.length - 1].source_row_id : Number(afterUsageEventId) || 0,
      tool_events: toolEvents.length ? toolEvents[toolEvents.length - 1].source_row_id : Number(afterToolEventId) || 0,
    },
    usage_events: usageEvents,
    tool_events: toolEvents,
  };
};

module.exports = {
  ensureSourceDbId,
  exportUsageDbForGbrain,
};
