const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { DatabaseSync } = require("node:sqlite");
const {
  kDefaultSpoolMaxBytes,
  kDefaultSpoolMaxAgeDays,
  deriveClientFromContext,
  deriveAgentIdFromSessionKey,
  buildUsageEventEnvelope,
  buildToolEventEnvelope,
  buildAgentRunEnvelope,
  createBoundedSpool,
} = require("./spool");

const kPluginId = "usage-tracker";
const kFallbackRootDir = path.join(os.homedir(), ".alphaclaw");
const kAllowedBackends = new Set(["local", "dual", "gbrain"]);
const kDefaultSpoolFailureBackoffMs = 30_000;

const coerceCount = (value) => {
  const parsed = Number.parseInt(String(value ?? 0), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
};

const resolveRootDir = (overrideRootDir = "") =>
  overrideRootDir ||
  process.env.ALPHACLAW_ROOT_DIR ||
  process.env.OPENCLAW_HOME ||
  process.env.OPENCLAW_ROOT_DIR ||
  kFallbackRootDir;

const resolveEffectivePluginConfig = (rawConfig) => {
  const cfg = rawConfig && typeof rawConfig === "object" ? rawConfig : {};
  const rawBackend = String(cfg.backend || "local").trim().toLowerCase();
  const backend = kAllowedBackends.has(rawBackend) ? rawBackend : "local";
  const rawGbrainHome = typeof cfg.gbrainHome === "string" ? cfg.gbrainHome.trim() : "";
  const gbrainHome =
    rawGbrainHome && path.isAbsolute(rawGbrainHome) && !rawGbrainHome.split(/[\\/]/).includes("..")
      ? path.resolve(rawGbrainHome)
      : "";
  const rawSpoolDir = typeof cfg.spoolDir === "string" ? cfg.spoolDir.trim() : "";
  const spoolDir =
    rawSpoolDir && path.isAbsolute(rawSpoolDir) && !rawSpoolDir.split(/[\\/]/).includes("..")
      ? path.resolve(rawSpoolDir)
      : path.join(gbrainHome || os.homedir(), ".gbrain", "usage-spool", "openclaw");
  const spoolMaxBytes =
    Number.isInteger(cfg.spoolMaxBytes) && cfg.spoolMaxBytes >= 1024
      ? cfg.spoolMaxBytes
      : kDefaultSpoolMaxBytes;
  const spoolMaxAgeDays =
    Number.isInteger(cfg.spoolMaxAgeDays) && cfg.spoolMaxAgeDays >= 1
      ? cfg.spoolMaxAgeDays
      : kDefaultSpoolMaxAgeDays;
  return {
    backend,
    gbrainHome,
    spoolDir,
    spoolMaxBytes,
    spoolMaxAgeDays,
  };
};

const safeAlterTable = (database, sql) => {
  try {
    database.exec(sql);
  } catch (err) {
    const message = String(err?.message || "").toLowerCase();
    if (!message.includes("duplicate column name")) throw err;
  }
};

const ensureSchema = (database) => {
  database.exec("PRAGMA journal_mode=WAL;");
  database.exec("PRAGMA synchronous=NORMAL;");
  database.exec("PRAGMA busy_timeout=5000;");
  database.exec(`
    CREATE TABLE IF NOT EXISTS usage_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
  `);
  database.exec(`
    CREATE TABLE IF NOT EXISTS usage_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      timestamp INTEGER NOT NULL,
      session_id TEXT,
      session_key TEXT,
      run_id TEXT,
      provider TEXT NOT NULL,
      model TEXT NOT NULL,
      input_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      cache_read_tokens INTEGER NOT NULL DEFAULT 0,
      cache_write_tokens INTEGER NOT NULL DEFAULT 0,
      total_tokens INTEGER NOT NULL DEFAULT 0
    );
  `);
  database.exec(`
    CREATE INDEX IF NOT EXISTS idx_usage_events_ts
    ON usage_events(timestamp DESC);
  `);
  database.exec(`
    CREATE INDEX IF NOT EXISTS idx_usage_events_session
    ON usage_events(session_id);
  `);
  safeAlterTable(
    database,
    "ALTER TABLE usage_events ADD COLUMN session_key TEXT;",
  );
  database.exec(`
    CREATE INDEX IF NOT EXISTS idx_usage_events_session_key
    ON usage_events(session_key);
  `);
  database.exec(`
    CREATE TABLE IF NOT EXISTS usage_daily (
      date TEXT NOT NULL,
      model TEXT NOT NULL,
      provider TEXT,
      input_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      cache_read_tokens INTEGER NOT NULL DEFAULT 0,
      cache_write_tokens INTEGER NOT NULL DEFAULT 0,
      total_tokens INTEGER NOT NULL DEFAULT 0,
      turn_count INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (date, model)
    );
  `);
  database.exec(`
    CREATE TABLE IF NOT EXISTS tool_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      timestamp INTEGER NOT NULL,
      session_id TEXT,
      session_key TEXT,
      tool_name TEXT NOT NULL,
      success INTEGER NOT NULL DEFAULT 1,
      duration_ms INTEGER
    );
  `);
  database.exec(`
    CREATE INDEX IF NOT EXISTS idx_tool_events_session
    ON tool_events(session_id);
  `);
  safeAlterTable(
    database,
    "ALTER TABLE tool_events ADD COLUMN session_key TEXT;",
  );
  database.exec(`
    CREATE INDEX IF NOT EXISTS idx_tool_events_session_key
    ON tool_events(session_key);
  `);
};

const readOrCreateSourceDbId = (database) => {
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

const createPlugin = ({
  rootDirOverride = "",
  now = () => Date.now(),
  spoolFailureBackoffMs = kDefaultSpoolFailureBackoffMs,
} = {}) => {
  let database = null;
  let dbPath = "";
  let sourceDbId = "";
  let insertUsageEventStmt = null;
  let upsertUsageDailyStmt = null;
  let insertToolEventStmt = null;
  let effectiveConfig = resolveEffectivePluginConfig(null);
  let spool = null;
  let nextSpoolRetryAtMs = 0;
  const activeRunStarts = new Map();

  const getDatabase = () => {
    if (database) return database;
    const rootDir = resolveRootDir(rootDirOverride);
    const dbDir = path.join(rootDir, "db");
    fs.mkdirSync(dbDir, { recursive: true });
    dbPath = path.join(dbDir, "usage.db");
    database = new DatabaseSync(dbPath);
    ensureSchema(database);
    sourceDbId = readOrCreateSourceDbId(database);
    insertUsageEventStmt = database.prepare(`
      INSERT INTO usage_events (
        timestamp,
        session_id,
        session_key,
        run_id,
        provider,
        model,
        input_tokens,
        output_tokens,
        cache_read_tokens,
        cache_write_tokens,
        total_tokens
      ) VALUES (
        $timestamp,
        $session_id,
        $session_key,
        $run_id,
        $provider,
        $model,
        $input_tokens,
        $output_tokens,
        $cache_read_tokens,
        $cache_write_tokens,
        $total_tokens
      )
    `);
    upsertUsageDailyStmt = database.prepare(`
      INSERT INTO usage_daily (
        date,
        model,
        provider,
        input_tokens,
        output_tokens,
        cache_read_tokens,
        cache_write_tokens,
        total_tokens,
        turn_count
      ) VALUES (
        $date,
        $model,
        $provider,
        $input_tokens,
        $output_tokens,
        $cache_read_tokens,
        $cache_write_tokens,
        $total_tokens,
        1
      )
      ON CONFLICT(date, model) DO UPDATE SET
        provider = excluded.provider,
        input_tokens = usage_daily.input_tokens + excluded.input_tokens,
        output_tokens = usage_daily.output_tokens + excluded.output_tokens,
        cache_read_tokens = usage_daily.cache_read_tokens + excluded.cache_read_tokens,
        cache_write_tokens = usage_daily.cache_write_tokens + excluded.cache_write_tokens,
        total_tokens = usage_daily.total_tokens + excluded.total_tokens,
        turn_count = usage_daily.turn_count + 1
    `);
    insertToolEventStmt = database.prepare(`
      INSERT INTO tool_events (
        timestamp,
        session_id,
        session_key,
        tool_name,
        success,
        duration_ms
      ) VALUES (
        $timestamp,
        $session_id,
        $session_key,
        $tool_name,
        $success,
        $duration_ms
      )
    `);
    return database;
  };

  const getSpool = () => {
    if (effectiveConfig.backend === "local") return null;
    if (!spool) {
      spool = createBoundedSpool({
        spoolDir: effectiveConfig.spoolDir,
        maxBytes: effectiveConfig.spoolMaxBytes,
        maxAgeDays: effectiveConfig.spoolMaxAgeDays,
        now,
      });
    }
    return spool;
  };

  const runBoundedCatchUp = (activeSpool, options = {}) => {
    const recovery = activeSpool.catchUpFromSqlite(database, { sourceDbId, ...options });
    if (recovery.rotatedSourceDbId) {
      sourceDbId = recovery.rotatedSourceDbId;
    }
    return recovery;
  };

  const spoolWithBackoff = (activeSpool, tableName, sourceRowId, buildEnvelope, logger) => {
    const currentNow = now();
    if (nextSpoolRetryAtMs > 0 && currentNow < nextSpoolRetryAtMs) {
      return;
    }
    try {
      const currentCursor = Number(activeSpool.readState(sourceDbId).cursors[tableName] || 0);
      if (sourceRowId > currentCursor + 1 || sourceRowId < currentCursor) {
        // Replay every committed row after the durable cursor (or rotate
        // incarnation on a rewound DB) before advancing the watermark.
        runBoundedCatchUp(activeSpool, { pendingRowIds: { [tableName]: sourceRowId } });
      } else if (sourceRowId > currentCursor) {
        const envelope = buildEnvelope(sourceDbId, sourceRowId);
        activeSpool.appendRecords([envelope], {
          sourceDbId,
          cursorUpdate: { [tableName]: sourceRowId },
        });
      }
      nextSpoolRetryAtMs = 0;
    } catch (err) {
      nextSpoolRetryAtMs = currentNow + Math.max(0, Number(spoolFailureBackoffMs) || 0);
      logger?.error?.(
        `[${kPluginId}] spool append failed (local usage.db preserved; backing off): ${err?.message || err}`,
      );
    }
  };

  const writeUsageEvent = (event, ctx, logger) => {
    const usage = event?.usage ?? {};
    const timestamp = now();
    const date = new Date(timestamp).toISOString().slice(0, 10);
    const inputTokens = coerceCount(usage.input);
    const outputTokens = coerceCount(usage.output);
    const cacheReadTokens = coerceCount(usage.cacheRead);
    const cacheWriteTokens = coerceCount(usage.cacheWrite);
    const fallbackTotal = inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens;
    const totalTokens = coerceCount(usage.total) || fallbackTotal;
    if (totalTokens <= 0) return;

    const sessionId = String(event?.sessionId || ctx?.sessionId || "");
    const sessionKey = String(ctx?.sessionKey || "");
    const runId = String(event?.runId || "");
    const provider = String(event?.provider || "unknown");
    const model = String(event?.model || "unknown");

    // Always commit to local usage.db across local, dual, and gbrain modes so
    // cron-service, topic-discovery, commit-before-spool catch-up, and instant
    // rollback stay intact until local usage.db retirement.
    getDatabase();
    const result = insertUsageEventStmt.run({
      $timestamp: timestamp,
      $session_id: sessionId,
      $session_key: sessionKey,
      $run_id: runId,
      $provider: provider,
      $model: model,
      $input_tokens: inputTokens,
      $output_tokens: outputTokens,
      $cache_read_tokens: cacheReadTokens,
      $cache_write_tokens: cacheWriteTokens,
      $total_tokens: totalTokens,
    });
    const sourceRowId = Number(result?.lastInsertRowid ?? 0) || null;
    upsertUsageDailyStmt.run({
      $date: date,
      $model: model,
      $provider: provider,
      $input_tokens: inputTokens,
      $output_tokens: outputTokens,
      $cache_read_tokens: cacheReadTokens,
      $cache_write_tokens: cacheWriteTokens,
      $total_tokens: totalTokens,
    });

    const activeSpool = getSpool();
    if (activeSpool && sourceRowId !== null) {
      spoolWithBackoff(
        activeSpool,
        "usage_events",
        sourceRowId,
        (dbId, rowId) =>
          buildUsageEventEnvelope({
            sourceDbId: dbId,
            sourceRowId: rowId,
            timestampMs: timestamp,
            client: deriveClientFromContext({ event, ctx }),
            agentId: deriveAgentIdFromSessionKey(sessionKey, ctx?.agentId),
            sessionId,
            sessionKey,
            runId,
            provider,
            model,
            resolvedRef: String(event?.resolvedRef || ""),
            harnessId: String(event?.harnessId || "openclaw"),
            inputTokens,
            outputTokens,
            cacheReadTokens,
            cacheWriteTokens,
            totalTokens,
            cacheStatus: "measured",
          }),
        logger,
      );
    }

    if (logger?.debug) {
      logger.debug(
        `[${kPluginId}] recorded usage model=${model} total=${totalTokens} backend=${effectiveConfig.backend}`,
      );
    }
  };

  const deriveToolSuccess = (event) => {
    if (event?.error) return 0;
    const message = event?.message;
    if (message?.isError === true) return 0;
    if (message?.details?.status === "error") return 0;
    if (message?.details?.error) return 0;
    return 1;
  };

  const writeToolEvent = (event, ctx, logger) => {
    const toolName = String(event?.toolName || "").trim();
    if (!toolName) return;
    const sessionKey = String(ctx?.sessionKey || "").trim();
    const sessionId = String(ctx?.sessionId || "").trim();
    if (!sessionKey && !sessionId) return;
    const timestamp = now();
    const successInt = deriveToolSuccess(event);
    const durationMs = coerceCount(event?.durationMs) || null;

    getDatabase();
    const result = insertToolEventStmt.run({
      $timestamp: timestamp,
      $session_id: sessionId,
      $session_key: sessionKey,
      $tool_name: toolName,
      $success: successInt,
      $duration_ms: durationMs,
    });
    const sourceRowId = Number(result?.lastInsertRowid ?? 0) || null;

    const activeSpool = getSpool();
    if (activeSpool && sourceRowId !== null) {
      spoolWithBackoff(
        activeSpool,
        "tool_events",
        sourceRowId,
        (dbId, rowId) =>
          buildToolEventEnvelope({
            sourceDbId: dbId,
            sourceRowId: rowId,
            timestampMs: timestamp,
            client: deriveClientFromContext({ event, ctx }),
            agentId: deriveAgentIdFromSessionKey(sessionKey, ctx?.agentId),
            sessionId,
            sessionKey,
            runId: String(event?.runId || ""),
            toolName,
            success: successInt === 1,
            durationMs,
          }),
        logger,
      );
    }
  };

  const writeAgentRun = (phase, event, ctx, logger) => {
    const activeSpool = getSpool();
    if (!activeSpool) return;
    const currentNow = now();
    if (nextSpoolRetryAtMs > 0 && currentNow < nextSpoolRetryAtMs) return;
    const runId = String(event?.runId || ctx?.runId || "").trim();
    if (!runId) return;
    const sessionKey = String(ctx?.sessionKey || event?.sessionKey || "").trim();
    try {
      if (phase === "start") {
        // Deduplicate repeated start callbacks for the same runId.
        if (activeRunStarts.has(runId)) return;
        if (activeRunStarts.size >= 1000) activeRunStarts.clear();
        activeRunStarts.set(runId, currentNow);
        const envelope = buildAgentRunEnvelope({
          runId,
          client: deriveClientFromContext({ event, ctx }),
          agentId: deriveAgentIdFromSessionKey(sessionKey, ctx?.agentId),
          sessionKey,
          triggerKind: sessionKey.includes(":cron:") ? "cron" : sessionKey.includes(":hook:") ? "hook" : "chat",
          status: "running",
          startedAtMs: currentNow,
        });
        activeSpool.appendRecords([envelope], { sourceDbId });
        return;
      }
      const startedAtMs = activeRunStarts.get(runId) ?? (event?.durationMs ? currentNow - coerceCount(event.durationMs) : currentNow);
      activeRunStarts.delete(runId);
      const envelope = buildAgentRunEnvelope({
        runId,
        client: deriveClientFromContext({ event, ctx }),
        agentId: deriveAgentIdFromSessionKey(sessionKey, ctx?.agentId),
        sessionKey,
        triggerKind: sessionKey.includes(":cron:") ? "cron" : sessionKey.includes(":hook:") ? "hook" : "chat",
        status: event?.success === false ? "failed" : "completed",
        startedAtMs,
        endedAtMs: currentNow,
        durationMs: coerceCount(event?.durationMs) || Math.max(0, currentNow - startedAtMs),
        errorCode: event?.success === false ? "agent_run_failed" : null,
      });
      activeSpool.appendRecords([envelope], { sourceDbId });
    } catch (err) {
      nextSpoolRetryAtMs = currentNow + Math.max(0, Number(spoolFailureBackoffMs) || 0);
      logger?.error?.(`[${kPluginId}] agent_run spool append failed: ${err?.message || err}`);
    }
  };

  const close = () => {
    if (database) {
      try {
        database.close();
      } catch {}
      database = null;
    }
  };

  return {
    id: kPluginId,
    name: "AlphaClaw Usage Tracker",
    description: "Captures LLM and tool usage into SQLite and optional GBrain spool for Usage UI",
    getEffectiveConfig: () => ({ ...effectiveConfig }),
    close,
    register: (api) => {
      const logger = api?.logger;
      effectiveConfig = resolveEffectivePluginConfig(api?.pluginConfig);
      spool = null;
      nextSpoolRetryAtMs = 0;
      try {
        getDatabase();
        logger?.info?.(`[${kPluginId}] initialized db=${dbPath} backend=${effectiveConfig.backend}`);
      } catch (err) {
        logger?.error?.(`[${kPluginId}] failed to initialize database: ${err?.message || err}`);
        return;
      }
      // Keep startup spool catch-up isolated from local SQLite capture so a
      // full or unwritable spool never disables llm_output/tool_result_persist
      // registration.
      try {
        const activeSpool = getSpool();
        if (activeSpool && database) {
          const recovery = runBoundedCatchUp(activeSpool);
          if (recovery.recoveredUsage > 0 || recovery.recoveredTools > 0) {
            logger?.info?.(
              `[${kPluginId}] recovered ${recovery.recoveredUsage} usage and ${recovery.recoveredTools} tool events into spool`,
            );
          }
        }
      } catch (err) {
        nextSpoolRetryAtMs = now() + Math.max(0, Number(spoolFailureBackoffMs) || 0);
        logger?.error?.(`[${kPluginId}] startup spool recovery failed (local capture remains active): ${err?.message || err}`);
      }
      api.on("llm_output", (event, ctx) => {
        try {
          writeUsageEvent(event, ctx, logger);
        } catch (err) {
          logger?.error?.(`[${kPluginId}] llm_output write error: ${err?.message || err}`);
        }
      });
      api.on("tool_result_persist", (event, ctx) => {
        try {
          writeToolEvent(
            {
              ...event,
              toolName: String(event?.toolName || ctx?.toolName || ""),
              durationMs: event?.durationMs,
            },
            ctx,
            logger,
          );
        } catch (err) {
          logger?.error?.(`[${kPluginId}] tool_result_persist write error: ${err?.message || err}`);
        }
        return {};
      });
      if (effectiveConfig.backend !== "local") {
        // OpenClaw 2026.12.4 exposes model_call_started (pure void observational
        // hook, matching agentrun-reporter) and agent_end in PLUGIN_HOOK_METADATA.
        // Avoid before_agent_run, which is a modifying admission-gate hook.
        api.on("model_call_started", (event, ctx) => {
          try {
            writeAgentRun("start", event, ctx, logger);
          } catch (err) {
            logger?.error?.(`[${kPluginId}] model_call_started error: ${err?.message || err}`);
          }
        });
        api.on("agent_end", (event, ctx) => {
          try {
            writeAgentRun("end", event, ctx, logger);
          } catch (err) {
            logger?.error?.(`[${kPluginId}] agent_end error: ${err?.message || err}`);
          }
        });
      }
    },
  };
};

const plugin = createPlugin();
module.exports = plugin;
module.exports.default = plugin;
module.exports.createPlugin = createPlugin;
module.exports.resolveEffectivePluginConfig = resolveEffectivePluginConfig;
