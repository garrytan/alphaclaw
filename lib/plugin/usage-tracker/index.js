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
  readRewindIncarnations,
  resolveRowSourceDbId,
  buildUsageEventEnvelope,
  buildToolEventEnvelope,
  buildAgentRunEnvelope,
  createBoundedSpool,
} = require("./spool");

const kPluginId = "usage-tracker";
const kFallbackRootDir = path.join(os.homedir(), ".alphaclaw");
const kAllowedBackends = new Set(["local", "dual", "gbrain"]);
const kDefaultSpoolFailureBackoffMs = 30_000;
const kDefaultCatchUpContinuationDelayMs = 250;
const kMaxPendingAgentRuns = 500;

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
  catchUpContinuationDelayMs = kDefaultCatchUpContinuationDelayMs,
  catchUpMaxRowsPerCall = 0,
} = {}) => {
  let database = null;
  let dbPath = "";
  let baseSourceDbId = "";
  let incarnations = [];
  let insertUsageEventStmt = null;
  let upsertUsageDailyStmt = null;
  let insertToolEventStmt = null;
  let effectiveConfig = resolveEffectivePluginConfig(null);
  let spool = null;
  let nextSpoolRetryAtMs = 0;
  let catchUpTimer = null;
  let bufferFlushTimer = null;
  let closed = false;
  const activeRunStarts = new Map();
  const pendingSpoolRecords = [];

  const getActiveSourceDbId = () =>
    incarnations.length > 0 ? incarnations[incarnations.length - 1].source_db_id : baseSourceDbId;

  const clearCatchUpTimer = () => {
    if (catchUpTimer) {
      clearTimeout(catchUpTimer);
      catchUpTimer = null;
    }
  };

  const clearBufferFlushTimer = () => {
    if (bufferFlushTimer) {
      clearTimeout(bufferFlushTimer);
      bufferFlushTimer = null;
    }
  };

  const enforcePrivateSqliteModes = (dbFilePath) => {
    for (const suffix of ["", "-wal", "-shm"]) {
      const target = dbFilePath + suffix;
      try {
        if (fs.existsSync(target)) fs.chmodSync(target, 0o600);
      } catch {}
    }
  };

  const getDatabase = () => {
    if (database) return database;
    const rootDir = resolveRootDir(rootDirOverride);
    const dbDir = path.join(rootDir, "db");
    fs.mkdirSync(dbDir, { recursive: true });
    const nextDbPath = path.join(dbDir, "usage.db");
    const db = new DatabaseSync(nextDbPath);
    enforcePrivateSqliteModes(nextDbPath);
    try {
      ensureSchema(db);
      const nextBaseId = readOrCreateSourceDbId(db);
      const nextIncarnations = readRewindIncarnations(db);
      enforcePrivateSqliteModes(nextDbPath);
      const nextInsertUsage = db.prepare(`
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
      const nextUpsertDaily = db.prepare(`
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
          provider = COALESCE(excluded.provider, usage_daily.provider),
          input_tokens = usage_daily.input_tokens + excluded.input_tokens,
          output_tokens = usage_daily.output_tokens + excluded.output_tokens,
          cache_read_tokens = usage_daily.cache_read_tokens + excluded.cache_read_tokens,
          cache_write_tokens = usage_daily.cache_write_tokens + excluded.cache_write_tokens,
          total_tokens = usage_daily.total_tokens + excluded.total_tokens,
          turn_count = usage_daily.turn_count + 1
      `);
      const nextInsertTool = db.prepare(`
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
      dbPath = nextDbPath;
      baseSourceDbId = nextBaseId;
      incarnations = nextIncarnations;
      insertUsageEventStmt = nextInsertUsage;
      upsertUsageDailyStmt = nextUpsertDaily;
      insertToolEventStmt = nextInsertTool;
      database = db;
      return database;
    } catch (err) {
      try {
        db.close();
      } catch {}
      throw err;
    }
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

  const enqueuePendingSpoolRecord = (envelope) => {
    if (pendingSpoolRecords.length >= kMaxPendingAgentRuns) {
      pendingSpoolRecords.shift();
    }
    pendingSpoolRecords.push(envelope);
  };

  const flushPendingSpoolRecords = (activeSpool) => {
    if (pendingSpoolRecords.length === 0) return;
    const batch = pendingSpoolRecords.slice();
    activeSpool.appendRecords(batch, {
      sourceDbId: getActiveSourceDbId(),
      baseSourceDbId,
    });
    pendingSpoolRecords.splice(0, batch.length);
    if (pendingSpoolRecords.length === 0) clearBufferFlushTimer();
  };

  const scheduleBufferFlushTimer = (activeSpool, logger) => {
    if (closed || bufferFlushTimer || pendingSpoolRecords.length === 0) return;
    const delayMs = Math.max(1, nextSpoolRetryAtMs > 0 ? nextSpoolRetryAtMs - now() : Number(spoolFailureBackoffMs) || 1);
    bufferFlushTimer = setTimeout(() => {
      bufferFlushTimer = null;
      if (closed || pendingSpoolRecords.length === 0) return;
      const currentNow = now();
      if (nextSpoolRetryAtMs > 0 && currentNow < nextSpoolRetryAtMs) {
        scheduleBufferFlushTimer(activeSpool, logger);
        return;
      }
      try {
        flushPendingSpoolRecords(activeSpool);
        nextSpoolRetryAtMs = 0;
      } catch (err) {
        nextSpoolRetryAtMs = currentNow + Math.max(0, Number(spoolFailureBackoffMs) || 0);
        logger?.error?.(
          `[${kPluginId}] scheduled spool buffer flush failed (re-arming): ${err?.message || err}`,
        );
        scheduleBufferFlushTimer(activeSpool, logger);
      }
    }, delayMs);
    bufferFlushTimer.unref?.();
  };

  const scheduleCatchUpContinuation = (activeSpool, logger, overrideDelayMs = 0) => {
    if (closed || catchUpTimer || !database) return;
    const delayMs = Math.max(
      1,
      Number(overrideDelayMs) || Number(catchUpContinuationDelayMs) || kDefaultCatchUpContinuationDelayMs,
    );
    catchUpTimer = setTimeout(() => {
      catchUpTimer = null;
      if (closed || !database) return;
      const currentNow = now();
      if (nextSpoolRetryAtMs > 0 && currentNow < nextSpoolRetryAtMs) {
        scheduleCatchUpContinuation(activeSpool, logger, Math.max(1, nextSpoolRetryAtMs - currentNow));
        return;
      }
      try {
        const recovery = runBoundedCatchUp(activeSpool, {}, logger);
        flushPendingSpoolRecords(activeSpool);
        nextSpoolRetryAtMs = 0;
        if (recovery.hasMore) {
          scheduleCatchUpContinuation(activeSpool, logger);
        }
      } catch (err) {
        nextSpoolRetryAtMs = currentNow + Math.max(0, Number(spoolFailureBackoffMs) || 0);
        logger?.error?.(
          `[${kPluginId}] background spool catch-up failed (re-arming after backoff): ${err?.message || err}`,
        );
        scheduleCatchUpContinuation(
          activeSpool,
          logger,
          Math.max(1, Number(spoolFailureBackoffMs) || Number(catchUpContinuationDelayMs) || kDefaultCatchUpContinuationDelayMs),
        );
      }
    }, delayMs);
    catchUpTimer.unref?.();
  };

  const runBoundedCatchUp = (activeSpool, options = {}, logger = null) => {
    const catchUpOptions = {
      sourceDbId: baseSourceDbId,
      ...(catchUpMaxRowsPerCall > 0 ? { maxRowsPerCall: catchUpMaxRowsPerCall } : {}),
      ...options,
    };
    const recovery = activeSpool.catchUpFromSqlite(database, catchUpOptions);
    if (Array.isArray(recovery.incarnations)) {
      incarnations = recovery.incarnations;
    }
    if (recovery.hasMore) {
      scheduleCatchUpContinuation(activeSpool, logger);
    }
    return recovery;
  };

  const spoolWithBackoff = (activeSpool, tableName, sourceRowId, buildEnvelope, logger) => {
    const currentNow = now();
    const hasBackedRow = Boolean(database && sourceRowId !== null);
    if (nextSpoolRetryAtMs > 0 && currentNow < nextSpoolRetryAtMs) {
      // Null-id usage/tool envelopes have no SQLite row to replay from, so
      // buffer them alongside agent_run records and arm the retry timer.
      if (!hasBackedRow) {
        enqueuePendingSpoolRecord(buildEnvelope(null, null));
        scheduleBufferFlushTimer(activeSpool, logger);
      }
      return;
    }
    try {
      if (hasBackedRow) {
        const currentCursor = Number(
          activeSpool.readState(getActiveSourceDbId(), baseSourceDbId).cursors[tableName] || 0,
        );
        if (sourceRowId > currentCursor + 1 || sourceRowId < currentCursor) {
          runBoundedCatchUp(activeSpool, { pendingRowIds: { [tableName]: sourceRowId } }, logger);
        } else if (sourceRowId > currentCursor) {
          const rowDbId = resolveRowSourceDbId(tableName, sourceRowId, baseSourceDbId, incarnations);
          const envelope = buildEnvelope(rowDbId, sourceRowId);
          activeSpool.appendRecords([envelope], {
            sourceDbId: getActiveSourceDbId(),
            baseSourceDbId,
            cursorUpdate: { [tableName]: sourceRowId },
          });
        }
        flushPendingSpoolRecords(activeSpool);
      } else {
        // Local SQLite is transiently unavailable: deliver directly (along with
        // any buffered records) with a unique spool event_id.
        const envelope = buildEnvelope(null, null);
        const batch = pendingSpoolRecords.length > 0 ? [...pendingSpoolRecords, envelope] : [envelope];
        activeSpool.appendRecords(batch, {
          sourceDbId: getActiveSourceDbId(),
          baseSourceDbId,
        });
        if (pendingSpoolRecords.length > 0) {
          pendingSpoolRecords.length = 0;
          clearBufferFlushTimer();
        }
      }
      nextSpoolRetryAtMs = 0;
    } catch (err) {
      if (!hasBackedRow) {
        enqueuePendingSpoolRecord(buildEnvelope(null, null));
      }
      nextSpoolRetryAtMs = currentNow + Math.max(0, Number(spoolFailureBackoffMs) || 0);
      if (pendingSpoolRecords.length > 0) {
        scheduleBufferFlushTimer(activeSpool, logger);
      }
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

    // Always try to commit to local usage.db across local, dual, and gbrain modes
    // so cron-service, topic-discovery, commit-before-spool catch-up, and instant
    // rollback stay intact. If local SQLite fails transiently, still fall through
    // to spool capture in dual/gbrain modes so GBrain never goes blind.
    let sourceRowId = null;
    try {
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
      if (dbPath) enforcePrivateSqliteModes(dbPath);
    } catch (err) {
      logger?.error?.(`[${kPluginId}] local usage.db write failed: ${err?.message || err}`);
    }

    const activeSpool = getSpool();
    if (activeSpool) {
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
    if (!message || typeof message !== "object") return 1;
    if (message.isError === true) return 0;
    if (message.ok === false) return 0;
    if (typeof message.error === "string" && message.error.trim()) return 0;
    if (message.details?.status === "error") return 0;
    if (message.details?.error) return 0;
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

    let sourceRowId = null;
    try {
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
      if (dbPath) enforcePrivateSqliteModes(dbPath);
    } catch (err) {
      logger?.error?.(`[${kPluginId}] local usage.db tool write failed: ${err?.message || err}`);
    }

    const activeSpool = getSpool();
    if (activeSpool) {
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
    const runId = String(event?.runId || ctx?.runId || "").trim();
    if (!runId) return;
    const sessionKey = String(ctx?.sessionKey || event?.sessionKey || "").trim();

    let envelope;
    if (phase === "start") {
      if (activeRunStarts.has(runId)) return;
      if (activeRunStarts.size >= 1000) activeRunStarts.clear();
      activeRunStarts.set(runId, currentNow);
      envelope = buildAgentRunEnvelope({
        runId,
        client: deriveClientFromContext({ event, ctx }),
        agentId: deriveAgentIdFromSessionKey(sessionKey, ctx?.agentId),
        sessionKey,
        triggerKind: sessionKey.includes(":cron:") ? "cron" : sessionKey.includes(":hook:") ? "hook" : "chat",
        status: "running",
        startedAtMs: currentNow,
      });
    } else {
      const startedAtMs =
        activeRunStarts.get(runId) ??
        (event?.durationMs ? currentNow - coerceCount(event.durationMs) : currentNow);
      activeRunStarts.delete(runId);
      envelope = buildAgentRunEnvelope({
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
    }

    if (nextSpoolRetryAtMs > 0 && currentNow < nextSpoolRetryAtMs) {
      enqueuePendingSpoolRecord(envelope);
      scheduleBufferFlushTimer(activeSpool, logger);
      return;
    }

    try {
      const batch = pendingSpoolRecords.length > 0 ? [...pendingSpoolRecords, envelope] : [envelope];
      activeSpool.appendRecords(batch, {
        sourceDbId: getActiveSourceDbId(),
        baseSourceDbId,
      });
      if (pendingSpoolRecords.length > 0) {
        pendingSpoolRecords.length = 0;
        clearBufferFlushTimer();
      }
      nextSpoolRetryAtMs = 0;
    } catch (err) {
      enqueuePendingSpoolRecord(envelope);
      nextSpoolRetryAtMs = currentNow + Math.max(0, Number(spoolFailureBackoffMs) || 0);
      scheduleBufferFlushTimer(activeSpool, logger);
      logger?.error?.(`[${kPluginId}] agent_run spool append failed (buffered for replay): ${err?.message || err}`);
    }
  };

  const close = () => {
    closed = true;
    clearCatchUpTimer();
    clearBufferFlushTimer();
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
      closed = false;
      clearCatchUpTimer();
      clearBufferFlushTimer();
      effectiveConfig = resolveEffectivePluginConfig(api?.pluginConfig);
      spool = null;
      nextSpoolRetryAtMs = 0;
      pendingSpoolRecords.length = 0;

      // Never return early on transient local SQLite init failure: always
      // register hooks so local SQLite can retry on later turns and GBrain
      // spool capture stays live even while local usage.db is unavailable.
      try {
        getDatabase();
        logger?.info?.(`[${kPluginId}] initialized db=${dbPath} backend=${effectiveConfig.backend}`);
      } catch (err) {
        logger?.error?.(
          `[${kPluginId}] failed to initialize local usage.db (hooks remain registered for retry/spool): ${err?.message || err}`,
        );
      }
      try {
        const activeSpool = getSpool();
        if (activeSpool && database) {
          const recovery = runBoundedCatchUp(activeSpool, {}, logger);
          if (recovery.recoveredUsage > 0 || recovery.recoveredTools > 0) {
            logger?.info?.(
              `[${kPluginId}] recovered ${recovery.recoveredUsage} usage and ${recovery.recoveredTools} tool events into spool`,
            );
          }
        }
      } catch (err) {
        nextSpoolRetryAtMs = now() + Math.max(0, Number(spoolFailureBackoffMs) || 0);
        logger?.error?.(
          `[${kPluginId}] startup spool recovery failed (local capture remains active): ${err?.message || err}`,
        );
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
        // OpenClaw 2026.12.6 exposes model_call_started (pure void observational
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
