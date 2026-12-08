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

const createPlugin = ({ rootDirOverride = "", now = () => Date.now() } = {}) => {
  let database = null;
  let dbPath = "";
  let sourceDbId = "";
  let insertUsageEventStmt = null;
  let upsertUsageDailyStmt = null;
  let insertToolEventStmt = null;
  let effectiveConfig = resolveEffectivePluginConfig(null);
  let spool = null;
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
    let sourceRowId = null;

    if (effectiveConfig.backend !== "gbrain") {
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
      sourceRowId = Number(result?.lastInsertRowid ?? 0) || null;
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
    }

    const activeSpool = getSpool();
    if (activeSpool) {
      try {
        if (effectiveConfig.backend === "dual" && database && sourceRowId !== null) {
          const currentCursor = Number(activeSpool.readState(sourceDbId).cursors.usage_events || 0);
          if (sourceRowId > currentCursor + 1) {
            // Replay every committed row after the durable cursor before
            // advancing the watermark so a prior failed append is never skipped.
            activeSpool.catchUpFromSqlite(database, { sourceDbId });
          } else if (sourceRowId > currentCursor) {
            const envelope = buildUsageEventEnvelope({
              sourceDbId,
              sourceRowId,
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
            });
            activeSpool.appendRecords([envelope], {
              sourceDbId,
              cursorUpdate: { usage_events: sourceRowId },
            });
          }
        } else {
          const envelope = buildUsageEventEnvelope({
            sourceDbId: null,
            sourceRowId: null,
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
          });
          activeSpool.appendRecords([envelope]);
        }
      } catch (err) {
        if (effectiveConfig.backend === "gbrain") throw err;
        logger?.error?.(`[${kPluginId}] dual-mode spool append failed (local usage.db preserved): ${err?.message || err}`);
      }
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

  const writeToolEvent = (event, ctx) => {
    const toolName = String(event?.toolName || "").trim();
    if (!toolName) return;
    const sessionKey = String(ctx?.sessionKey || "").trim();
    const sessionId = String(ctx?.sessionId || "").trim();
    if (!sessionKey && !sessionId) return;
    const timestamp = now();
    const successInt = deriveToolSuccess(event);
    const durationMs = coerceCount(event?.durationMs) || null;
    let sourceRowId = null;

    if (effectiveConfig.backend !== "gbrain") {
      getDatabase();
      const result = insertToolEventStmt.run({
        $timestamp: timestamp,
        $session_id: sessionId,
        $session_key: sessionKey,
        $tool_name: toolName,
        $success: successInt,
        $duration_ms: durationMs,
      });
      sourceRowId = Number(result?.lastInsertRowid ?? 0) || null;
    }

    const activeSpool = getSpool();
    if (activeSpool) {
      try {
        if (effectiveConfig.backend === "dual" && database && sourceRowId !== null) {
          const currentCursor = Number(activeSpool.readState(sourceDbId).cursors.tool_events || 0);
          if (sourceRowId > currentCursor + 1) {
            activeSpool.catchUpFromSqlite(database, { sourceDbId });
          } else if (sourceRowId > currentCursor) {
            const envelope = buildToolEventEnvelope({
              sourceDbId,
              sourceRowId,
              timestampMs: timestamp,
              client: deriveClientFromContext({ event, ctx }),
              agentId: deriveAgentIdFromSessionKey(sessionKey, ctx?.agentId),
              sessionId,
              sessionKey,
              runId: String(event?.runId || ""),
              toolName,
              success: successInt === 1,
              durationMs,
            });
            activeSpool.appendRecords([envelope], {
              sourceDbId,
              cursorUpdate: { tool_events: sourceRowId },
            });
          }
        } else {
          const envelope = buildToolEventEnvelope({
            sourceDbId: null,
            sourceRowId: null,
            timestampMs: timestamp,
            client: deriveClientFromContext({ event, ctx }),
            agentId: deriveAgentIdFromSessionKey(sessionKey, ctx?.agentId),
            sessionId,
            sessionKey,
            runId: String(event?.runId || ""),
            toolName,
            success: successInt === 1,
            durationMs,
          });
          activeSpool.appendRecords([envelope]);
        }
      } catch (err) {
        if (effectiveConfig.backend === "gbrain") throw err;
        // Local tool_events commit succeeded; keep cursor unadvanced for catch-up.
      }
    }
  };

  const writeAgentRun = (phase, event, ctx) => {
    const activeSpool = getSpool();
    if (!activeSpool) return;
    const runId = String(event?.runId || ctx?.runId || "").trim();
    if (!runId) return;
    const sessionKey = String(ctx?.sessionKey || event?.sessionKey || "").trim();
    const ts = now();
    if (phase === "start") {
      if (activeRunStarts.size >= 1000) activeRunStarts.clear();
      activeRunStarts.set(runId, ts);
      const envelope = buildAgentRunEnvelope({
        runId,
        client: deriveClientFromContext({ event, ctx }),
        agentId: deriveAgentIdFromSessionKey(sessionKey, ctx?.agentId),
        sessionKey,
        triggerKind: sessionKey.includes(":cron:") ? "cron" : sessionKey.includes(":hook:") ? "hook" : "chat",
        status: "running",
        startedAtMs: ts,
      });
      activeSpool.appendRecords([envelope], {
        sourceDbId: effectiveConfig.backend === "dual" ? sourceDbId : "",
      });
      return;
    }
    const startedAtMs = activeRunStarts.get(runId) ?? (event?.durationMs ? ts - coerceCount(event.durationMs) : ts);
    activeRunStarts.delete(runId);
    const envelope = buildAgentRunEnvelope({
      runId,
      client: deriveClientFromContext({ event, ctx }),
      agentId: deriveAgentIdFromSessionKey(sessionKey, ctx?.agentId),
      sessionKey,
      triggerKind: sessionKey.includes(":cron:") ? "cron" : sessionKey.includes(":hook:") ? "hook" : "chat",
      status: event?.success === false ? "failed" : "completed",
      startedAtMs,
      endedAtMs: ts,
      durationMs: coerceCount(event?.durationMs) || Math.max(0, ts - startedAtMs),
      errorCode: event?.success === false ? "agent_run_failed" : null,
    });
    activeSpool.appendRecords([envelope], {
      sourceDbId: effectiveConfig.backend === "dual" ? sourceDbId : "",
    });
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
      try {
        if (effectiveConfig.backend !== "gbrain") {
          getDatabase();
          logger?.info?.(`[${kPluginId}] initialized db=${dbPath} backend=${effectiveConfig.backend}`);
        } else {
          logger?.info?.(`[${kPluginId}] initialized spool-only backend=gbrain`);
        }
      } catch (err) {
        logger?.error?.(`[${kPluginId}] failed to initialize usage backend: ${err?.message || err}`);
        return;
      }
      // Keep startup spool catch-up isolated from local SQLite capture so a
      // full or unwritable spool never disables llm_output/tool_result_persist
      // registration in dual mode.
      try {
        const activeSpool = getSpool();
        if (activeSpool && effectiveConfig.backend === "dual" && database) {
          const recovery = activeSpool.catchUpFromSqlite(database, { sourceDbId });
          if (recovery.recoveredUsage > 0 || recovery.recoveredTools > 0) {
            logger?.info?.(
              `[${kPluginId}] recovered ${recovery.recoveredUsage} usage and ${recovery.recoveredTools} tool events into spool`,
            );
          }
        } else if (activeSpool && effectiveConfig.backend === "gbrain") {
          activeSpool.prune();
        }
      } catch (err) {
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
          );
        } catch (err) {
          logger?.error?.(`[${kPluginId}] tool_result_persist write error: ${err?.message || err}`);
        }
        return {};
      });
      if (effectiveConfig.backend !== "local") {
        api.on("before_agent_start", (event, ctx) => {
          try {
            writeAgentRun("start", event, ctx);
          } catch (err) {
            logger?.error?.(`[${kPluginId}] before_agent_start error: ${err?.message || err}`);
          }
        });
        api.on("agent_end", (event, ctx) => {
          try {
            writeAgentRun("end", event, ctx);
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
