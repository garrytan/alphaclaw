const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");
const express = require("express");
const request = require("supertest");
const { DatabaseSync } = require("node:sqlite");

const { kDeploymentOnlyEnvKeys } = require("../../lib/server/deployment-only-env");
const { filterGatewayChildEnv } = require("../../lib/server/gateway-env-policy");
const {
  resolveUsageBackendConfig,
  resolveGbrainConfigDir,
  kDefaultGbrainBin,
  kDefaultSpoolMaxBytes,
  kDefaultSpoolMaxAgeDays,
} = require("../../lib/server/usage/config");
const {
  kContractVersion,
  kPricingVersion,
  priceUsageEvent,
  aggregateEventCosts,
  lookupCanonicalPricing,
} = require("../../lib/server/usage/pricing-contract");
const {
  createGbrainUsageClient,
  buildCliEnv,
  kDegradedCodes,
} = require("../../lib/server/usage/gbrain-usage-client");
const {
  ensureSourceDbId,
  exportUsageDbForGbrain,
} = require("../../lib/server/usage/legacy-export");
const {
  ensureUsageTrackerPluginConfig,
  ensureUsageTrackerPluginEntry,
  reconcileExistingUsageTrackerRuntimeConfig,
} = require("../../lib/server/usage-tracker-config");
const { registerUsageRoutes } = require("../../lib/server/routes/usage");
const { registerBrowseRoutes } = require("../../lib/server/routes/browse");
const { createGbrainRunner } = require("../../lib/server/relay/brain-archive/gbrain");
const { EventEmitter } = require("events");
const { createPlugin } = require("../../lib/plugin/usage-tracker");
const { createBoundedSpool } = require("../../lib/plugin/usage-tracker/spool");
const {
  isSecretBearingBrowsePath,
  isDeniedBrowseMutationPath,
} = require("../../lib/server/routes/browse/path-utils");
const { setup } = require("./helpers/relay-attested-harness");

const goldenFixture = require("../fixtures/usage/wave1b-contract-v1.fixtures.json");
const pluginManifest = require("../../lib/plugin/usage-tracker/openclaw.plugin.json");

const tempDirs = [];
const mkTempDir = (prefix = "alphaclaw-usage-w1b-") => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  while (tempDirs.length) {
    fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe("Wave 1B: deployment-env authority & spawned-gateway effective plugin config (V1)", () => {
  it("registers ALPHACLAW_USAGE_BACKEND, GBRAIN_HOME, and ALPHACLAW_GBRAIN_BIN as deployment-only env keys", () => {
    expect(kDeploymentOnlyEnvKeys).toContain("ALPHACLAW_USAGE_BACKEND");
    expect(kDeploymentOnlyEnvKeys).toContain("GBRAIN_HOME");
    expect(kDeploymentOnlyEnvKeys).toContain("ALPHACLAW_GBRAIN_BIN");
  });

  it("ignores .env/process overrides when deploymentEnv baseline is present", () => {
    const resolved = resolveUsageBackendConfig({
      deploymentEnv: {
        ALPHACLAW_USAGE_BACKEND: "dual",
        GBRAIN_HOME: "/data/gbrain-root",
      },
      env: {
        ALPHACLAW_USAGE_BACKEND: "gbrain",
        GBRAIN_HOME: "/tmp/agent-spoof",
      },
      homedir: "/home/fallback",
    });

    expect(resolved.backend).toBe("dual");
    expect(resolved.gbrainHome).toBe("/data/gbrain-root");
    expect(resolved.gbrainConfigDir).toBe("/data/gbrain-root/.gbrain");
    expect(resolved.spoolDir).toBe("/data/gbrain-root/.gbrain/usage-spool/openclaw");
    expect(resolved.spoolMaxBytes).toBe(kDefaultSpoolMaxBytes);
    expect(resolved.spoolMaxAgeDays).toBe(kDefaultSpoolMaxAgeDays);
  });

  it("rejects relative or traversal GBRAIN_HOME and falls back to homedir/.gbrain", () => {
    const warn = vi.fn();
    const resolved = resolveUsageBackendConfig({
      deploymentEnv: {
        ALPHACLAW_USAGE_BACKEND: "dual",
        GBRAIN_HOME: "/data/../escape",
      },
      homedir: "/home/operator",
      logger: { warn },
    });
    expect(resolved.gbrainHome).toBe("");
    expect(resolved.gbrainConfigDir).toBe("/home/operator/.gbrain");
    expect(warn).toHaveBeenCalledTimes(1);
    expect(resolveGbrainConfigDir({ gbrainHome: "relative/path", homedir: "/home/operator" })).toBe(
      "/home/operator/.gbrain",
    );
  });

  it("overwrites conflicting openclaw.json plugin config and delivers effective values to a spawned child without broad env passthrough", () => {
    const rootDir = mkTempDir("alphaclaw-spawned-gw-");
    const openclawDir = path.join(rootDir, ".openclaw");
    const gbrainHome = path.join(rootDir, "gbrain-home");
    fs.mkdirSync(openclawDir, { recursive: true });
    fs.mkdirSync(gbrainHome, { recursive: true });

    // Seed a conflicting openclaw.json with rogue usage-tracker config.
    fs.writeFileSync(
      path.join(openclawDir, "openclaw.json"),
      JSON.stringify(
        {
          plugins: {
            allow: ["usage-tracker"],
            entries: {
              "usage-tracker": {
                enabled: true,
                config: {
                  backend: "gbrain",
                  gbrainHome: "/tmp/rogue-file-config",
                  spoolDir: "/tmp/rogue-file-config/.gbrain/usage-spool/openclaw",
                },
              },
            },
          },
        },
        null,
        2,
      ),
    );

    // Reconcile under deployment env (backend=dual, gbrainHome=<gbrainHome>).
    const changed = ensureUsageTrackerPluginConfig({
      fsModule: fs,
      openclawDir,
      deploymentEnv: {
        ALPHACLAW_USAGE_BACKEND: "dual",
        GBRAIN_HOME: gbrainHome,
      },
      env: {
        ALPHACLAW_USAGE_BACKEND: "gbrain",
        GBRAIN_HOME: "/tmp/rogue-dotenv",
      },
    });
    expect(changed).toBe(true);

    const writtenCfg = JSON.parse(
      fs.readFileSync(path.join(openclawDir, "openclaw.json"), "utf8"),
    );
    const injectedConfig = writtenCfg.plugins.entries["usage-tracker"].config;

    // Validate injected config keys strictly obey manifest additionalProperties:false.
    expect(pluginManifest.configSchema.additionalProperties).toBe(false);
    const allowedProps = new Set(Object.keys(pluginManifest.configSchema.properties));
    for (const key of Object.keys(injectedConfig)) {
      expect(allowedProps.has(key)).toBe(true);
    }

    // Filter gateway child env WITHOUT broad passthrough (ALPHACLAW_USAGE_BACKEND & GBRAIN_HOME are NOT leaked).
    const childEnv = filterGatewayChildEnv(
      {
        PATH: process.env.PATH,
        HOME: rootDir,
        ALPHACLAW_ROOT_DIR: rootDir,
        ALPHACLAW_USAGE_BACKEND: "gbrain",
        GBRAIN_HOME: "/tmp/rogue-env",
        SETUP_PASSWORD: "must-never-reach-child",
      },
      { logger: { log: () => {} } },
    );
    expect(childEnv.SETUP_PASSWORD).toBeUndefined();
    expect(childEnv.ALPHACLAW_USAGE_BACKEND).toBeUndefined();
    expect(childEnv.GBRAIN_HOME).toBeUndefined();

    // Spawn a real child process simulating the gateway loading usage-tracker with openclaw.json pluginConfig.
    const pluginPath = path.resolve(__dirname, "../../lib/plugin/usage-tracker/index.js");
    const childScript = `
      const fs = require("fs");
      const cfg = JSON.parse(fs.readFileSync(${JSON.stringify(path.join(openclawDir, "openclaw.json"))}, "utf8"));
      const { createPlugin } = require(${JSON.stringify(pluginPath)});
      const plugin = createPlugin({ rootDirOverride: ${JSON.stringify(rootDir)} });
      const handlers = {};
      plugin.register({
        pluginConfig: cfg.plugins.entries["usage-tracker"].config,
        logger: { info: () => {}, error: () => {}, debug: () => {} },
        on: (name, fn) => { handlers[name] = fn; },
      });
      handlers.llm_output(
        {
          runId: "spawn-run-1",
          sessionId: "spawn-sess-1",
          provider: "anthropic",
          model: "claude-opus-5-5",
          usage: { input: 1000, output: 500, cacheRead: 2000, cacheWrite: 100, total: 3600 },
        },
        { sessionKey: "agent:main:ghome:direct:owner" },
      );
      process.stdout.write(JSON.stringify(plugin.getEffectiveConfig()));
      plugin.close();
    `;
    const run = spawnSync(process.execPath, ["-e", childScript], {
      env: childEnv,
      encoding: "utf8",
    });
    expect(run.status).toBe(0);
    const effective = JSON.parse(run.stdout);
    expect(effective.backend).toBe("dual");
    expect(effective.gbrainHome).toBe(gbrainHome);
    expect(effective.spoolDir).toBe(path.join(gbrainHome, ".gbrain", "usage-spool", "openclaw"));

    // Verify spool actually received the GHome-tagged OpenClaw turn.
    const pendingFile = path.join(effective.spoolDir, "pending.jsonl");
    expect(fs.existsSync(pendingFile)).toBe(true);
    const [spooled] = fs
      .readFileSync(pendingFile, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(spooled.harness).toBe("openclaw");
    expect(spooled.client).toBe("ghome");
    expect(spooled.run_key).toBe("openclaw:spawn-run-1");

    // Switching deployment env back to local strips the rogue/previous config cleanly.
    const cfgCopy = JSON.parse(JSON.stringify(writtenCfg));
    const cleared = reconcileExistingUsageTrackerRuntimeConfig(cfgCopy, {
      usageBackendConfig: { backend: "local" },
    });
    expect(cleared).toBe(true);
    expect(cfgCopy.plugins.entries["usage-tracker"].config).toBeUndefined();

    // Minimal config without usage-tracker is untouched by reconcileExistingUsageTrackerRuntimeConfig.
    expect(reconcileExistingUsageTrackerRuntimeConfig({ plugins: { entries: {} } })).toBe(false);
  });

  it("strips conflicting file config when deployment env is local in ensureUsageTrackerPluginEntry", () => {
    const cfg = {
      plugins: {
        entries: {
          "usage-tracker": {
            enabled: true,
            config: { backend: "gbrain", gbrainHome: "/tmp/rogue" },
          },
        },
      },
    };
    const changed = ensureUsageTrackerPluginEntry(cfg, {
      usageBackendConfig: { backend: "local" },
    });
    expect(changed).toBe(true);
    expect(cfg.plugins.entries["usage-tracker"].config).toBeUndefined();
  });
});

describe("Wave 1B: crash-safe commit-before-spool catch-up, overlap dedupe & bounded spool (W1 / AH1 / A1)", () => {
  it("recovers committed SQLite rows missed before a crash via durable per-incarnation cursors", () => {
    const rootDir = mkTempDir("alphaclaw-crash-recover-");
    const spoolDir = path.join(rootDir, ".gbrain", "usage-spool", "openclaw");

    // Boot #1 in dual mode writes 1 turn cleanly.
    const p1 = createPlugin({ rootDirOverride: rootDir, now: () => 1796688000000 });
    const h1 = {};
    p1.register({
      pluginConfig: { backend: "dual", spoolDir },
      logger: { info: () => {}, error: () => {} },
      on: (name, fn) => {
        h1[name] = fn;
      },
    });
    h1.llm_output(
      {
        runId: "r-1",
        sessionId: "s-1",
        provider: "anthropic",
        model: "claude-opus-5-5",
        usage: { input: 1000, output: 200, cacheRead: 5000, cacheWrite: 0, total: 6200 },
      },
      { sessionKey: "agent:main:ghome:direct:owner" },
    );
    p1.close();

    // Simulate a crash after SQLite commit and BEFORE spool append: insert row #2 directly into usage.db.
    const dbPath = path.join(rootDir, "db", "usage.db");
    const db = new DatabaseSync(dbPath);
    const sourceDbId = ensureSourceDbId(db);
    db.prepare(
      `INSERT INTO usage_events (
        timestamp, session_id, session_key, run_id, provider, model,
        input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, total_tokens
      ) VALUES (1796688060000, 's-2', 'agent:main:telegram:direct:42', 'r-2', 'anthropic', 'claude-sonnet-5-5', 2000, 500, 0, 0, 2500)`,
    ).run();
    db.prepare(
      `INSERT INTO tool_events (timestamp, session_id, session_key, tool_name, success, duration_ms)
       VALUES (1796688061000, 's-2', 'agent:main:telegram:direct:42', 'read', 1, 15)`,
    ).run();
    db.close();

    // Boot #2 in dual mode must recover both committed rows without losing or duplicating row #1.
    const p2 = createPlugin({ rootDirOverride: rootDir, now: () => 1796688070000 });
    p2.register({
      pluginConfig: { backend: "dual", spoolDir },
      logger: { info: () => {}, error: () => {} },
      on: () => {},
    });
    p2.close();

    const spool = createBoundedSpool({ spoolDir });
    const entries = spool.readPendingEntries();
    expect(entries).toHaveLength(3);
    const usageEntries = entries.filter((e) => e.record.record_type === "usage_event");
    const toolEntries = entries.filter((e) => e.record.record_type === "tool_event");
    expect(usageEntries.map((e) => e.record.source_row_id)).toEqual([1, 2]);
    expect(usageEntries.every((e) => e.record.source_db_id === sourceDbId)).toBe(true);
    expect(usageEntries[0].record.client).toBe("ghome");
    expect(usageEntries[1].record.client).toBe("telegram");
    expect(toolEntries).toHaveLength(1);
    expect(toolEntries[0].record.source_row_id).toBe(1);

    const state = spool.readState(sourceDbId);
    expect(state.cursors.usage_events).toBe(2);
    expect(state.cursors.tool_events).toBe(1);
  });

  it("enforces bounded spool size and age caps with explicit dropped_events and dropped_bytes counters and 0600/0700 modes", () => {
    const rootDir = mkTempDir("alphaclaw-spool-cap-");
    const spoolDir = path.join(rootDir, "usage-spool", "openclaw");
    const nowMs = 1796688000000;
    const spool = createBoundedSpool({
      spoolDir,
      maxBytes: 1200,
      maxAgeDays: 7,
      now: () => nowMs,
    });

    // Insert 1 stale (10 days old) + 6 fresh records exceeding 1200 bytes.
    const oldRecord = {
      contract_version: "v1",
      record_type: "usage_event",
      event_id: "stale-0",
      timestamp_ms: nowMs - 10 * 24 * 60 * 60 * 1000,
      harness: "openclaw",
      model: "claude-opus-5-5",
      padding: "x".repeat(180),
    };
    spool.appendRecords([oldRecord]);
    for (let i = 1; i <= 6; i += 1) {
      spool.appendRecords([
        {
          contract_version: "v1",
          record_type: "usage_event",
          event_id: `fresh-${i}`,
          timestamp_ms: nowMs - (6 - i) * 1000,
          harness: "openclaw",
          model: "claude-opus-5-5",
          padding: "y".repeat(220),
        },
      ]);
    }
    const state = spool.prune();
    expect(state.dropped_events).toBeGreaterThan(0);
    expect(state.dropped_bytes).toBeGreaterThan(0);
    expect(fs.statSync(spool.pendingPath).size).toBeLessThanOrEqual(1200);

    const remainingIds = spool.readPendingEntries().map((e) => e.record.event_id);
    expect(remainingIds).not.toContain("stale-0");
    expect(remainingIds[remainingIds.length - 1]).toBe("fresh-6");

    // Verify private file modes (0700 dir, 0600 files).
    expect(fs.statSync(spoolDir).mode & 0o777).toBe(0o700);
    expect(fs.statSync(spool.pendingPath).mode & 0o777).toBe(0o600);
    expect(fs.statSync(spool.statePath).mode & 0o777).toBe(0o600);
  });

  it("evicts expired records on append even below maxBytes and repairs truncated tails before recovery", () => {
    const rootDir = mkTempDir("alphaclaw-spool-age-tail-");
    const spoolDir = path.join(rootDir, "usage-spool", "openclaw");
    let clock = 1796688000000;
    const spool = createBoundedSpool({
      spoolDir,
      maxBytes: 1024 * 1024,
      maxAgeDays: 7,
      now: () => clock,
    });

    // Write one small record at T0, then advance clock 9 days and append another small record (far below maxBytes).
    spool.appendRecords([
      {
        contract_version: "v1",
        record_type: "usage_event",
        event_id: "old-low-vol",
        timestamp_ms: clock,
        harness: "openclaw",
      },
    ]);
    clock += 9 * 24 * 60 * 60 * 1000;
    const stateAfterAppend = spool.appendRecords([
      {
        contract_version: "v1",
        record_type: "usage_event",
        event_id: "new-low-vol",
        timestamp_ms: clock,
        harness: "openclaw",
      },
    ]);
    expect(stateAfterAppend.dropped_events).toBe(1);
    expect(stateAfterAppend.dropped_bytes).toBeGreaterThan(0);
    expect(spool.readPendingEntries().map((e) => e.record.event_id)).toEqual(["new-low-vol"]);

    // Append a truncated partial JSON tail with no trailing newline, then append another valid record.
    fs.appendFileSync(spool.pendingPath, '{"contract_version":"v1","record_t');
    spool.appendRecords([
      {
        contract_version: "v1",
        record_type: "usage_event",
        event_id: "after-corrupt-tail",
        timestamp_ms: clock + 1000,
        harness: "openclaw",
      },
    ]);
    const rawLines = fs.readFileSync(spool.pendingPath, "utf8").trim().split("\n");
    expect(rawLines).toHaveLength(2);
    expect(rawLines.map((l) => JSON.parse(l).event_id)).toEqual([
      "new-low-vol",
      "after-corrupt-tail",
    ]);
  });

  it("keeps local capture active when dual-mode startup catch-up fails and replays skipped rows contiguously once spool recovers", () => {
    const rootDir = mkTempDir("alphaclaw-dual-resilience-");
    // Block spoolDir creation with a regular file so initial spool write/catch-up fails.
    const blockerPath = path.join(rootDir, "spool-blocker");
    fs.writeFileSync(blockerPath, "not-a-directory");
    const blockedSpoolDir = path.join(blockerPath, "openclaw");

    const plugin = createPlugin({ rootDirOverride: rootDir, now: () => 1796688100000, spoolFailureBackoffMs: 0 });
    const handlers = {};
    plugin.register({
      pluginConfig: { backend: "dual", spoolDir: blockedSpoolDir },
      logger: { info: () => {}, error: () => {} },
      on: (name, fn) => {
        handlers[name] = fn;
      },
    });
    // Local handlers MUST still be registered despite startup catch-up failure.
    expect(typeof handlers.llm_output).toBe("function");
    expect(typeof handlers.tool_result_persist).toBe("function");

    // Emit event #1 and tool #1 while spool is blocked — local usage.db MUST capture both.
    handlers.llm_output(
      {
        runId: "r-fail-1",
        sessionId: "s-1",
        provider: "anthropic",
        model: "claude-opus-5-5",
        usage: { input: 500, output: 100, cacheRead: 0, cacheWrite: 0, total: 600 },
      },
      { sessionKey: "agent:main:web:1" },
    );
    handlers.tool_result_persist(
      { toolName: "read", durationMs: 12 },
      { sessionKey: "agent:main:web:1", sessionId: "s-1" },
    );

    // Now unblock spool directory before event #2 and tool #2 arrive.
    fs.unlinkSync(blockerPath);
    fs.mkdirSync(blockedSpoolDir, { recursive: true });

    handlers.llm_output(
      {
        runId: "r-ok-2",
        sessionId: "s-1",
        provider: "anthropic",
        model: "claude-opus-5-5",
        usage: { input: 700, output: 200, cacheRead: 0, cacheWrite: 0, total: 900 },
      },
      { sessionKey: "agent:main:web:1" },
    );
    handlers.tool_result_persist(
      { toolName: "bash", durationMs: 25 },
      { sessionKey: "agent:main:web:1", sessionId: "s-1" },
    );
    plugin.close();

    // Both row #1 (previously failed spool) AND row #2 MUST be present in spool (never skipped!).
    const spool = createBoundedSpool({ spoolDir: blockedSpoolDir });
    const entries = spool.readPendingEntries();
    const usageIds = entries
      .filter((e) => e.record.record_type === "usage_event")
      .map((e) => e.record.source_row_id);
    const toolIds = entries
      .filter((e) => e.record.record_type === "tool_event")
      .map((e) => e.record.source_row_id);
    expect(usageIds).toEqual([1, 2]);
    expect(toolIds).toEqual([1, 2]);
  });

  it("exports legacy usage.db rows with unknown-legacy cache markers and deduplicates overlap by (source_db_id, source_row_id)", () => {
    const rootDir = mkTempDir("alphaclaw-legacy-export-");
    const dbPath = path.join(rootDir, "usage.db");
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE usage_events (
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
      CREATE TABLE tool_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        timestamp INTEGER NOT NULL,
        session_id TEXT,
        session_key TEXT,
        tool_name TEXT NOT NULL,
        success INTEGER NOT NULL DEFAULT 1,
        duration_ms INTEGER
      );
    `);
    // Row 1: pre-cache legacy row (before cutoff)
    db.prepare(
      `INSERT INTO usage_events (timestamp, session_id, session_key, run_id, provider, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, total_tokens)
       VALUES (1796601600000, 's-leg', 'agent:main:telegram:direct:1001', 'oc-leg-1', 'anthropic', 'claude-sonnet-5-5', 12000, 3000, 0, 0, 15000)`,
    ).run();
    // Row 2: post-cache measured row (after cutoff)
    db.prepare(
      `INSERT INTO usage_events (timestamp, session_id, session_key, run_id, provider, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, total_tokens)
       VALUES (1796688000000, 's-gh', 'agent:main:ghome:direct:owner', 'oc-gh-1', 'anthropic', 'claude-opus-5-5', 10000, 2000, 80000, 5000, 97000)`,
    ).run();

    const exported = exportUsageDbForGbrain({
      database: db,
      legacyCacheBeforeMs: 1796650000000,
    });
    db.close();

    expect(exported.contract_version).toBe("v1");
    expect(exported.usage_events).toHaveLength(2);
    expect(exported.usage_events[0].cache_status).toBe("unknown-legacy");
    expect(exported.usage_events[0].cache_read_tokens).toBeNull();
    expect(exported.usage_events[0].cache_write_tokens).toBeNull();
    expect(exported.usage_events[1].cache_status).toBe("measured");
    expect(exported.usage_events[1].client).toBe("ghome");
    expect(exported.watermarks.usage_events).toBe(2);
  });
});

describe("Wave 1B: canonical pricing contract & golden fixture conformance (B1 / H1)", () => {
  it("matches every pricing case in wave1b-contract-v1.fixtures.json within 1e-9", () => {
    expect(goldenFixture.contract_version).toBe(kContractVersion);
    expect(goldenFixture.pricing_version).toBe(kPricingVersion);

    for (const testCase of goldenFixture.pricing_cases) {
      const ev = testCase.event;
      const got = priceUsageEvent({
        provider: ev.provider,
        model: ev.model,
        inputTokens: ev.input_tokens,
        outputTokens: ev.output_tokens,
        cacheReadTokens: ev.cache_read_tokens,
        cacheWriteTokens: ev.cache_write_tokens,
      });
      expect(got.pricing_version, testCase.name).toBe(testCase.expected.pricing_version);
      expect(got.pricing_status, testCase.name).toBe(testCase.expected.pricing_status);
      if (testCase.expected.cost_usd === null) {
        expect(got.cost_usd, testCase.name).toBeNull();
        expect(got.rates_per_mtok, testCase.name).toBeNull();
      } else {
        expect(got.cost_usd, testCase.name).toBeCloseTo(testCase.expected.cost_usd, 9);
        expect(got.input_cost_usd, testCase.name).toBeCloseTo(testCase.expected.input_cost_usd, 9);
        expect(got.output_cost_usd, testCase.name).toBeCloseTo(testCase.expected.output_cost_usd, 9);
        expect(got.cache_read_cost_usd, testCase.name).toBeCloseTo(
          testCase.expected.cache_read_cost_usd,
          9,
        );
        expect(got.cache_write_cost_usd, testCase.name).toBeCloseTo(
          testCase.expected.cache_write_cost_usd,
          9,
        );
      }
    }
  });

  it("prices openai:gpt-6.3-astra and preserves historical gpt-6.2-astra and gpt-6-astra cache_read rates", () => {
    for (const [provider, model] of [
      ["openai", "gpt-6.3-astra"],
      ["openai", "openai/gpt-6.3-astra"],
      ["", "openai:gpt-6.3-astra"],
      ["", "gpt-6.3-astra"],
    ]) {
      expect(lookupCanonicalPricing(provider, model)).toEqual({
        input: 8,
        output: 40,
        cache_read: 0.4,
      });
    }

    const priced63 = priceUsageEvent({
      provider: "openai",
      model: "gpt-6.3-astra",
      inputTokens: 1_000_000,
      outputTokens: 500_000,
      cacheReadTokens: 2_000_000,
      cacheWriteTokens: 0,
    });
    expect(priced63.pricing_version).toBe("2026-12-21.v1");
    expect(priced63.pricing_status).toBe("priced");
    expect(priced63.rates_per_mtok).toEqual({
      input: 8,
      output: 40,
      cache_read: 0.4,
      cache_write: 8,
    });
    expect(priced63.input_cost_usd).toBeCloseTo(8, 9);
    expect(priced63.output_cost_usd).toBeCloseTo(20, 9);
    expect(priced63.cache_read_cost_usd).toBeCloseTo(0.8, 9);
    expect(priced63.cost_usd).toBeCloseTo(28.8, 9);

    const priced62 = priceUsageEvent({
      provider: "openai",
      model: "gpt-6.2-astra",
      inputTokens: 1_000_000,
      outputTokens: 500_000,
      cacheReadTokens: 2_000_000,
      cacheWriteTokens: 0,
    });
    expect(priced62.pricing_status).toBe("priced");
    expect(priced62.cost_usd).toBeCloseTo(28.8, 9);

    const priced60 = priceUsageEvent({
      provider: "openai",
      model: "gpt-6-astra",
      inputTokens: 1_000_000,
      outputTokens: 500_000,
      cacheReadTokens: 2_000_000,
      cacheWriteTokens: 0,
    });
    expect(priced60.pricing_status).toBe("priced");
    expect(priced60.rates_per_mtok.cache_read).toBe(1);
    expect(priced60.cache_read_cost_usd).toBeCloseTo(2, 9);
    expect(priced60.cost_usd).toBeCloseTo(37, 9);
  });

  it("prices anthropic:claude-opus-5-6 with $4/$20/$0.20/$5 per MTok rates", () => {
    for (const [provider, model] of [
      ["anthropic", "claude-opus-5-6"],
      ["anthropic", "anthropic/claude-opus-5-6"],
      ["", "anthropic:claude-opus-5-6"],
      ["", "claude-opus-5-6"],
    ]) {
      expect(lookupCanonicalPricing(provider, model)).toEqual({
        input: 4,
        output: 20,
        cache_read: 0.2,
        cache_write: 5,
      });
    }

    const priced = priceUsageEvent({
      provider: "anthropic",
      model: "claude-opus-5-6",
      inputTokens: 1_000_000,
      outputTokens: 500_000,
      cacheReadTokens: 2_000_000,
      cacheWriteTokens: 1_000_000,
    });
    expect(priced.pricing_version).toBe("2026-12-21.v1");
    expect(priced.pricing_status).toBe("priced");
    expect(priced.rates_per_mtok).toEqual({
      input: 4,
      output: 20,
      cache_read: 0.2,
      cache_write: 5,
    });
    expect(priced.input_cost_usd).toBeCloseTo(4, 9);
    expect(priced.output_cost_usd).toBeCloseTo(10, 9);
    expect(priced.cache_read_cost_usd).toBeCloseTo(0.4, 9);
    expect(priced.cache_write_cost_usd).toBeCloseTo(5, 9);
    expect(priced.cost_usd).toBeCloseTo(19.4, 9);
    expect(lookupCanonicalPricing("openrouter", "anthropic/claude-opus-5-6")).toBeUndefined();
  });

  it("never reprices router/proxy prefixes onto native vendor rows and rejects prototype keys", () => {
    expect(lookupCanonicalPricing("openrouter", "anthropic/claude-opus-5-5")).toBeUndefined();
    expect(lookupCanonicalPricing("proxy", "gemini-4-neon")).toBeUndefined();
    expect(lookupCanonicalPricing("anthropic", "__proto__")).toBeUndefined();
    expect(lookupCanonicalPricing("constructor", "claude-opus-5-5")).toBeUndefined();
  });

  it("reports null aggregate cost_usd when any unknown-pricing event is included", () => {
    const pricedEv = goldenFixture.pricing_cases.find(
      (c) => c.name === "opus_5_5_ghome_client_measured_cache",
    ).event;
    const unknownEv = goldenFixture.pricing_cases.find(
      (c) => c.name === "unknown_model_returns_null_cost_never_zero",
    ).event;

    const rollup = aggregateEventCosts([
      {
        provider: pricedEv.provider,
        model: pricedEv.model,
        inputTokens: pricedEv.input_tokens,
        outputTokens: pricedEv.output_tokens,
        cacheReadTokens: pricedEv.cache_read_tokens,
        cacheWriteTokens: pricedEv.cache_write_tokens,
        totalTokens: pricedEv.total_tokens,
      },
      {
        provider: unknownEv.provider,
        model: unknownEv.model,
        inputTokens: unknownEv.input_tokens,
        outputTokens: unknownEv.output_tokens,
        cacheReadTokens: unknownEv.cache_read_tokens,
        cacheWriteTokens: unknownEv.cache_write_tokens,
        totalTokens: unknownEv.total_tokens,
      },
    ]);

    expect(rollup.known_cost_usd).toBeCloseTo(0.121, 9);
    expect(rollup.cost_usd).toBeNull();
    expect(rollup.unknown_cost_events).toBe(1);
    expect(rollup.unknown_cost_tokens).toBe(6000);
    expect(rollup.has_unknown_pricing).toBe(true);
  });

  it("validates idempotency fixture invariants for (source_db_id, source_row_id) and cross-observer dedupe", () => {
    const dedupeStore = (batches) => {
      const byEventId = new Set();
      const bySourceKey = new Set();
      const stored = [];
      let deduplicated = 0;
      for (const batch of batches) {
        for (const ev of batch) {
          const srcKey =
            ev.source_db_id && ev.source_row_id !== null && ev.source_row_id !== undefined
              ? `${ev.source_db_id}::${ev.source_row_id}`
              : null;
          if (byEventId.has(ev.event_id) || (srcKey && bySourceKey.has(srcKey))) {
            deduplicated += 1;
            continue;
          }
          byEventId.add(ev.event_id);
          if (srcKey) bySourceKey.add(srcKey);
          stored.push(ev);
        }
      }
      return { stored, deduplicated };
    };

    const legacyCase = goldenFixture.idempotency_cases[0];
    const r1 = dedupeStore([legacyCase.first_batch, legacyCase.overlap_reimport_batch]);
    expect(r1.stored).toHaveLength(legacyCase.expected.stored_event_count);
    expect(r1.deduplicated).toBe(legacyCase.expected.deduplicated_count);
    const totalTokens = r1.stored.reduce((s, e) => s + e.total_tokens, 0);
    expect(totalTokens).toBe(legacyCase.expected.total_tokens);
    const agg = aggregateEventCosts(
      r1.stored.map((e) => ({
        provider: e.provider,
        model: e.model,
        inputTokens: e.input_tokens,
        outputTokens: e.output_tokens,
        cacheReadTokens: e.cache_read_tokens,
        cacheWriteTokens: e.cache_write_tokens,
        totalTokens: e.total_tokens,
      })),
    );
    expect(agg.known_cost_usd).toBeCloseTo(legacyCase.expected.known_cost_usd, 9);
    expect(agg.cost_usd).toBeCloseTo(legacyCase.expected.cost_usd, 9);
    const measured = r1.stored.filter((e) => e.cache_status === "measured");
    const unknownLegacy = r1.stored.filter((e) => e.cache_status === "unknown-legacy");
    expect(measured).toHaveLength(legacyCase.expected.measured_cache_events);
    expect(unknownLegacy).toHaveLength(legacyCase.expected.unknown_legacy_events);

    const secondHarnessCase = goldenFixture.idempotency_cases[1];
    const r2 = dedupeStore([
      secondHarnessCase.first_batch,
      secondHarnessCase.duplicate_observer_batch,
    ]);
    expect(r2.stored).toHaveLength(secondHarnessCase.expected.stored_event_count);
    expect(r2.deduplicated).toBe(secondHarnessCase.expected.deduplicated_count);
  });
});

describe("Wave 1B: versioned GBrain CLI adapter & fault-injection degraded responses", () => {
  const buildApp = ({ backend = "gbrain", runCommand, localSummary = { totals: { totalCost: 1.23 } } }) => {
    const app = express();
    const client = createGbrainUsageClient({
      gbrainBin: "gbrain",
      gbrainHome: "/data/gbrain",
      runCommand,
    });
    registerUsageRoutes({
      app,
      requireAuth: (_req, _res, next) => next(),
      getDailySummary: () => localSummary,
      getSessionsList: () => [],
      getSessionDetail: () => null,
      getSessionTimeSeries: () => ({ sessionId: "s", points: [] }),
      usageBackendConfig: { backend, gbrainHome: "/data/gbrain", gbrainBin: "gbrain" },
      gbrainUsageClient: client,
    });
    return app;
  };

  it("serves gbrain --contract v1 responses cleanly across all four usage routes", async () => {
    const calls = [];
    const runCommand = vi.fn(async (_bin, args) => {
      calls.push(args);
      const sub = args[1];
      if (sub === "summary") {
        return JSON.stringify(goldenFixture.cli_response_examples.summary_with_unknown_model);
      }
      if (sub === "sessions") {
        return JSON.stringify({
          ok: true,
          contract_version: "v1",
          sessions: [
            { sessionId: "agent:main:ghome:direct:owner", sessionKey: "agent:main:ghome:direct:owner", totalTokens: 97000 },
          ],
        });
      }
      if (sub === "session") {
        return JSON.stringify({
          ok: true,
          contract_version: "v1",
          detail: { sessionId: "agent:main:ghome:direct:owner", sessionKey: "agent:main:ghome:direct:owner", totalTokens: 97000 },
        });
      }
      if (sub === "timeseries") {
        return JSON.stringify({
          ok: true,
          contract_version: "v1",
          series: { sessionId: "agent:main:ghome:direct:owner", points: [{ timestamp: 1796688000000, totalTokens: 97000 }] },
        });
      }
      throw new Error("unexpected subcommand");
    });

    const app = buildApp({ backend: "gbrain", runCommand });

    const s1 = await request(app).get("/api/usage/summary?days=7");
    expect(s1.status).toBe(200);
    expect(s1.body.ok).toBe(true);
    expect(s1.body.summary.totals.costUsd).toBeNull();
    expect(s1.body.summary.totals.hasUnknownPricing).toBe(true);

    const s2 = await request(app).get("/api/usage/sessions?limit=10");
    expect(s2.status).toBe(200);
    expect(s2.body.sessions).toHaveLength(1);

    const s3 = await request(app).get("/api/usage/sessions/agent:main:ghome:direct:owner");
    expect(s3.status).toBe(200);
    expect(s3.body.detail.sessionId).toBe("agent:main:ghome:direct:owner");

    const s4 = await request(app).get("/api/usage/sessions/agent:main:ghome:direct:owner/timeseries?maxPoints=25");
    expect(s4.status).toBe(200);
    expect(s4.body.series.points).toHaveLength(1);

    for (const args of calls) {
      expect(args).toContain("--json");
      expect(args).toContain("--contract");
      expect(args).toContain("v1");
    }
  });

  it("returns 503 degraded envelopes (never $0.00) under fault injection and never caches degraded errors", async () => {
    const faults = [
      {
        name: "missing gbrain binary (ENOENT)",
        fn: async () => {
          const e = new Error("spawn gbrain ENOENT");
          e.code = "ENOENT";
          throw e;
        },
        expectedCode: kDegradedCodes.UNAVAILABLE,
      },
      {
        name: "CLI timeout",
        fn: async () => {
          const e = new Error("Command timed out");
          e.killed = true;
          e.code = "ETIMEDOUT";
          throw e;
        },
        expectedCode: kDegradedCodes.TIMEOUT,
      },
      {
        name: "malformed JSON stdout",
        fn: async () => "not-json{{{",
        expectedCode: kDegradedCodes.CONTRACT_MISMATCH,
      },
      {
        name: "contract version mismatch",
        fn: async () => JSON.stringify({ ok: true, contract_version: "v2", summary: {} }),
        expectedCode: kDegradedCodes.CONTRACT_MISMATCH,
      },
      {
        name: "schema too new",
        fn: async () =>
          JSON.stringify({
            ok: false,
            contract_version: "v1",
            code: "usage_schema_too_new",
            error: "usage.sqlite user_version 99 is newer than reader",
            retryable: false,
          }),
        expectedCode: kDegradedCodes.SCHEMA_TOO_NEW,
      },
    ];

    for (const fault of faults) {
      let shouldFail = true;
      const app = buildApp({
        backend: "gbrain",
        runCommand: async () => {
          if (shouldFail) return fault.fn();
          return JSON.stringify(goldenFixture.cli_response_examples.summary_with_unknown_model);
        },
      });

      const res = await request(app).get("/api/usage/summary?days=30");
      expect(res.status, fault.name).toBe(503);
      expect(res.body.ok, fault.name).toBe(false);
      expect(res.body.degraded, fault.name).toBe(true);
      expect(res.body.backend, fault.name).toBe("gbrain");
      expect(res.body.code, fault.name).toBe(fault.expectedCode);
      expect(res.body.summary, fault.name).toBeUndefined();

      // Recovery on next request proves degraded error was NOT cached!
      shouldFail = false;
      const recovered = await request(app).get("/api/usage/summary?days=30");
      expect(recovered.status, `${fault.name} recovery`).toBe(200);
      expect(recovered.body.ok).toBe(true);
    }
  });

  it("executes a real gbrain CLI executable via execFile with --json --contract v1 and GBRAIN_HOME", async () => {
    const dir = mkTempDir("alphaclaw-fake-gbrain-");
    const fakeBin = path.join(dir, "fake-gbrain");
    const gbrainHome = path.join(dir, "home");
    fs.mkdirSync(gbrainHome, { recursive: true });
    fs.writeFileSync(
      fakeBin,
      `#!${process.execPath}
const args = process.argv.slice(2);
if (args[0] === "usage" && args[1] === "status" && args.includes("--json") && args.includes("--contract") && args.includes("v1")) {
  process.stdout.write(JSON.stringify({
    ok: true,
    contract_version: "v1",
    pricing_version: "2026-12-07.v1",
    schema_version: 1,
    seen_gbrain_home: process.env.GBRAIN_HOME || "",
  }));
  process.exit(0);
}
process.exit(2);
`,
      { mode: 0o700 },
    );

    const client = createGbrainUsageClient({
      gbrainBin: fakeBin,
      gbrainHome,
    });
    const status = await client.getStatus();
    expect(status.ok).toBe(true);
    expect(status.contract_version).toBe("v1");
    expect(status.seen_gbrain_home).toBe(gbrainHome);
  });

  it("emits deduplicated no-content agent_run envelopes via model_call_started while preserving local usage.db in gbrain mode and surviving consumer rename", () => {
    const rootDir = mkTempDir("alphaclaw-gbrain-spool-only-");
    const spoolDir = path.join(rootDir, ".gbrain", "usage-spool", "openclaw");
    const plugin = createPlugin({ rootDirOverride: rootDir, now: () => 1796688300000 });
    const handlers = {};
    plugin.register({
      pluginConfig: { backend: "gbrain", spoolDir },
      logger: { info: () => {}, error: () => {} },
      on: (name, fn) => {
        handlers[name] = fn;
      },
    });

    // Duplicate model_call_started for the same runId emits only one running envelope.
    handlers.model_call_started(
      { runId: "run-nc-1", prompt: "secret user prompt must never enter agent_run" },
      { sessionKey: "agent:main:ghome:direct:owner" },
    );
    handlers.model_call_started(
      { runId: "run-nc-1", prompt: "second model call in same run" },
      { sessionKey: "agent:main:ghome:direct:owner" },
    );
    handlers.llm_output(
      {
        runId: "run-nc-1",
        sessionId: "sess-nc-1",
        provider: "anthropic",
        model: "claude-opus-5-5",
        resolvedRef: "anthropic/claude-opus-5-5",
        harnessId: "openclaw",
        usage: { input: 500, output: 100, cacheRead: 1000, cacheWrite: 0, total: 1600 },
      },
      { sessionKey: "agent:main:ghome:direct:owner" },
    );
    handlers.agent_end(
      { runId: "run-nc-1", success: true, durationMs: 250, messages: ["secret assistant reply"] },
      { sessionKey: "agent:main:ghome:direct:owner" },
    );

    // Local usage.db stays populated in gbrain mode so cron-service, topic-discovery,
    // commit-before-spool durability, and instant rollback remain intact.
    expect(fs.existsSync(path.join(rootDir, "db", "usage.db"))).toBe(true);

    const pendingPath = path.join(spoolDir, "pending.jsonl");
    const batch1 = fs
      .readFileSync(pendingPath, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(batch1).toHaveLength(3);
    expect(batch1.map((r) => r.record_type)).toEqual(["agent_run", "usage_event", "agent_run"]);
    // Zero prompts or messages serialized into agent_run records.
    const serialized = JSON.stringify(batch1);
    expect(serialized).not.toContain("secret user prompt");
    expect(serialized).not.toContain("secret assistant reply");
    expect(batch1[0].status).toBe("running");
    expect(batch1[2].status).toBe("completed");
    expect(batch1[2].run_key).toBe("openclaw:run-nc-1");

    // Simulate GBrain consumer atomically renaming pending.jsonl before ingesting.
    const drainingPath = path.join(spoolDir, "draining-1.jsonl");
    fs.renameSync(pendingPath, drainingPath);

    // Next turn creates a fresh pending.jsonl seamlessly with zero lost events.
    handlers.llm_output(
      {
        runId: "run-nc-2",
        sessionId: "sess-nc-2",
        provider: "anthropic",
        model: "claude-sonnet-5-5",
        usage: { input: 300, output: 100, cacheRead: 0, cacheWrite: 0, total: 400 },
      },
      { sessionKey: "agent:main:web:1" },
    );
    plugin.close();

    expect(fs.existsSync(pendingPath)).toBe(true);
    const batch2 = fs
      .readFileSync(pendingPath, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(batch2).toHaveLength(1);
    expect(batch2[0].run_key).toBe("openclaw:run-nc-2");
    expect(batch2[0].client).toBe("web");
  });

  it("keeps local usage.db reads intact when backend is local or dual (AM1)", async () => {
    const runCommand = vi.fn();
    for (const backend of ["local", "dual"]) {
      const app = buildApp({ backend, runCommand, localSummary: { totals: { totalCost: 4.56 } } });
      const res = await request(app).get("/api/usage/summary?days=7");
      expect(res.status).toBe(200);
      expect(res.body.summary.totals.totalCost).toBe(4.56);
    }
    expect(runCommand).not.toHaveBeenCalled();
  });
});

describe("Wave 1B: relay-guard and browse.js guard usage.sqlite* and usage-spool/ (AC1)", () => {
  let ctx;
  let savedGbrainHome;

  beforeEach(() => {
    savedGbrainHome = process.env.GBRAIN_HOME;
  });

  afterEach(() => {
    if (savedGbrainHome === undefined) delete process.env.GBRAIN_HOME;
    else process.env.GBRAIN_HOME = savedGbrainHome;
    ctx?.cleanup();
    ctx = null;
  });

  it("blocks delegate file reads, writes, and shell inspection of usage.sqlite* and usage-spool/ in relay-guard", async () => {
    ctx = setup();
    const gbrainHome = path.join(ctx.rootDir, "gbrain-home");
    const gbrainDir = path.join(gbrainHome, ".gbrain");
    const spoolDir = path.join(gbrainDir, "usage-spool", "openclaw");
    fs.mkdirSync(spoolDir, { recursive: true });
    for (const suffix of ["", "-wal", "-shm", "-journal"]) {
      fs.writeFileSync(path.join(gbrainDir, `usage.sqlite${suffix}`), "x");
    }
    fs.writeFileSync(path.join(spoolDir, "pending.jsonl"), "{}\n");
    process.env.GBRAIN_HOME = gbrainHome;

    const reads = [
      ["read usage.sqlite", "read", { path: path.join(gbrainDir, "usage.sqlite") }],
      ["read usage.sqlite-wal", "read", { path: path.join(gbrainDir, "usage.sqlite-wal") }],
      ["read usage.sqlite-shm", "read", { path: path.join(gbrainDir, "usage.sqlite-shm") }],
      ["read usage.sqlite-journal", "read", { path: path.join(gbrainDir, "usage.sqlite-journal") }],
      ["read usage-spool pending.jsonl", "read", { path: path.join(spoolDir, "pending.jsonl") }],
      ["shell cat usage.sqlite", "exec", { command: "cat $GBRAIN_HOME/.gbrain/usage.sqlite" }],
      ["shell cat usage-spool", "exec", { command: "cat $GBRAIN_HOME/.gbrain/usage-spool/openclaw/pending.jsonl" }],
    ];
    const writes = [
      ["write usage.sqlite", "write", { path: path.join(gbrainDir, "usage.sqlite"), content: "corrupt" }],
      ["write usage-spool pending.jsonl", "write", { path: path.join(spoolDir, "pending.jsonl"), content: "{}" }],
      ["rm usage.sqlite-wal", "exec", { command: `rm ${path.join(gbrainDir, "usage.sqlite-wal")}` }],
    ];

    // Unattested delegate: reads refused outright; writes blocked.
    const unattested = await ctx.deliver(ctx.oauthDelegate().agent);
    for (const [label, toolName, params] of reads) {
      const result = await ctx.call(unattested, toolName, params);
      expect(result.block, `unattested ${label}`).toBe(true);
      expect(result.blockReason, `unattested ${label}`).toContain("is refused in every relay session");
    }
    for (const [label, toolName, params] of writes) {
      const result = await ctx.call(unattested, toolName, params);
      expect(result.block, `unattested ${label}`).toBe(true);
    }

    // Attested owner relay session: both reads AND writes refused outright without confirmation.
    const ownerRun = await ctx.deliver((await ctx.attestedAgent()).agent);
    for (const [label, toolName, params] of [...reads, ...writes]) {
      const result = await ctx.call(ownerRun, toolName, params);
      expect(result.block, `owner ${label}`).toBe(true);
      expect(result.blockReason, `owner ${label}`).toMatch(
        /is refused in every relay session|would change what decides relay trust on this box/,
      );
    }

    // Even when GBRAIN_HOME is stripped from the gateway child environment (filterGatewayChildEnv),
    // custom external usage-spool/ and usage.sqlite* paths are still refused outright.
    delete process.env.GBRAIN_HOME;
    const customDir = path.join(ctx.rootDir, "custom-external-gbrain", ".gbrain");
    const customSpool = path.join(customDir, "usage-spool", "openclaw");
    fs.mkdirSync(customSpool, { recursive: true });
    fs.writeFileSync(path.join(customSpool, "pending.jsonl"), "{}\n");
    fs.writeFileSync(path.join(customDir, "usage.sqlite-wal"), "x");

    for (const [label, toolName, params] of [
      ["env-stripped read custom spool", "read", { path: path.join(customSpool, "pending.jsonl") }],
      ["env-stripped write custom spool", "write", { path: path.join(customSpool, "pending.jsonl"), content: "{}" }],
      ["env-stripped read custom usage.sqlite-wal", "read", { path: path.join(customDir, "usage.sqlite-wal") }],
      ["env-stripped write custom usage.sqlite-wal", "write", { path: path.join(customDir, "usage.sqlite-wal"), content: "x" }],
    ]) {
      const resOwner = await ctx.call(ownerRun, toolName, params);
      expect(resOwner.block, label).toBe(true);
      expect(resOwner.blockReason, label).toMatch(
        /is refused in every relay session|would change what decides relay trust on this box/,
      );
    }
  });

  it("blocks browse reads and mutations on usage.sqlite* and usage-spool/ paths", () => {
    const guarded = [
      "usage.sqlite",
      "usage.sqlite-wal",
      "usage.sqlite-shm",
      "usage.sqlite-journal",
      "usage.sqlite.bak",
      ".gbrain/usage.sqlite",
      ".gbrain/usage.sqlite-wal",
      "usage-spool",
      "usage-spool/openclaw/pending.jsonl",
      ".gbrain/usage-spool/openclaw/spool-state.json",
    ];
    for (const p of guarded) {
      expect(isSecretBearingBrowsePath(p), `read guard ${p}`).toBe(true);
      expect(isDeniedBrowseMutationPath(p), `mutation guard ${p}`).toBe(true);
    }
    expect(isSecretBearingBrowsePath("notes/usage-report.md")).toBe(false);
    expect(isDeniedBrowseMutationPath("notes/usage-report.md")).toBe(false);
  });

  it("does not false-positive on unrelated project analytics/usage.sqlite in relay-guard", async () => {
    ctx = setup();
    const projectDir = path.join(ctx.rootDir, "workspace", "myapp", "analytics");
    fs.mkdirSync(projectDir, { recursive: true });
    const unrelatedDb = path.join(projectDir, "usage.sqlite");
    fs.writeFileSync(unrelatedDb, "project-local-analytics");

    const ownerRun = await ctx.deliver((await ctx.attestedAgent()).agent);
    const res = await ctx.call(ownerRun, "read", { path: unrelatedDb });
    expect(res?.block).not.toBe(true);
  });
});

describe("Wave 1B: security, hook contract, bounded spool, and rewind regression guards", () => {
  it("registers ONLY valid non-blocking typed hooks present in pinned OpenClaw PLUGIN_HOOK_METADATA", async () => {
    const distDir = path.join(__dirname, "../../node_modules/openclaw/dist");
    const hookFile = fs
      .readdirSync(distDir)
      .find((name) => name.startsWith("hook-types-") && name.endsWith(".mjs"));
    expect(hookFile).toBeTruthy();
    const { t: hookMetadata } = await import(path.join(distDir, hookFile));

    const rootDir = mkTempDir("alphaclaw-hook-meta-");
    const spoolDir = path.join(rootDir, ".gbrain", "usage-spool", "openclaw");
    const plugin = createPlugin({ rootDirOverride: rootDir });
    const registered = [];
    plugin.register({
      pluginConfig: { backend: "gbrain", spoolDir },
      logger: { info: () => {}, error: () => {} },
      on: (name) => registered.push(name),
    });
    plugin.close();

    expect(registered).toContain("llm_output");
    expect(registered).toContain("tool_result_persist");
    expect(registered).toContain("model_call_started");
    expect(registered).toContain("agent_end");
    expect(registered).not.toContain("before_agent_start");
    expect(registered).not.toContain("before_agent_run");
    for (const hookName of registered) {
      expect(Object.hasOwn(hookMetadata, hookName), `unknown OpenClaw hook ${hookName}`).toBe(true);
    }
  });

  it("defaults ALPHACLAW_GBRAIN_BIN to /usr/local/bin/gbrain, rejects relative bins, and strips AlphaClaw secrets + invalid GBRAIN_HOME from CLI child env", async () => {
    const warn = vi.fn();
    const resolved = resolveUsageBackendConfig({
      deploymentEnv: {
        ALPHACLAW_USAGE_BACKEND: "gbrain",
        ALPHACLAW_GBRAIN_BIN: "gbrain",
        GBRAIN_HOME: "../escape",
      },
      logger: { warn },
    });
    expect(resolved.gbrainBin).toBe(kDefaultGbrainBin);
    expect(resolved.gbrainBin).toBe("/usr/local/bin/gbrain");
    expect(resolved.gbrainHome).toBe("");
    expect(warn).toHaveBeenCalledTimes(2);

    const childEnv = buildCliEnv({
      gbrainHome: "",
      baseEnv: {
        PATH: "/usr/local/bin:/usr/bin:/bin",
        HOME: "/home/test",
        SETUP_PASSWORD: "top-secret-setup-password",
        ANTHROPIC_API_KEY: "sk-ant-secret",
        TELEGRAM_BOT_TOKEN: "123:secret",
        GBRAIN_HOME: "/invalid/../rogue",
      },
    });
    expect(childEnv.SETUP_PASSWORD).toBeUndefined();
    expect(childEnv.ANTHROPIC_API_KEY).toBeUndefined();
    expect(childEnv.TELEGRAM_BOT_TOKEN).toBeUndefined();
    expect(childEnv.GBRAIN_HOME).toBeUndefined();

    // Verify with a real executable subprocess that secrets never cross the boundary.
    const dir = mkTempDir("alphaclaw-cli-env-isolation-");
    const fakeBin = path.join(dir, "fake-gbrain");
    const validHome = path.join(dir, "valid-gbrain");
    fs.mkdirSync(validHome, { recursive: true });
    fs.writeFileSync(
      fakeBin,
      `#!${process.execPath}
process.stdout.write(JSON.stringify({
  ok: true,
  contract_version: "v1",
  has_setup_pw: Boolean(process.env.SETUP_PASSWORD),
  has_anthropic: Boolean(process.env.ANTHROPIC_API_KEY),
  gbrain_home: process.env.GBRAIN_HOME || "",
  argv: process.argv.slice(2),
}));
`,
      { mode: 0o700 },
    );

    const client = createGbrainUsageClient({
      gbrainBin: fakeBin,
      gbrainHome: validHome,
      baseEnv: {
        PATH: process.env.PATH,
        HOME: dir,
        SETUP_PASSWORD: "must-not-leak",
        ANTHROPIC_API_KEY: "must-not-leak",
        GBRAIN_HOME: "/wrong/home",
      },
    });
    const status = await client.getStatus();
    expect(status.has_setup_pw).toBe(false);
    expect(status.has_anthropic).toBe(false);
    expect(status.gbrain_home).toBe(validHome);

    // Verify positional sessionId is separated with -- so flag-like IDs cannot inject CLI options.
    const seenArgs = [];
    const argClient = createGbrainUsageClient({
      gbrainBin: "/usr/local/bin/gbrain",
      runCommand: async (_bin, args) => {
        seenArgs.push(args);
        if (args[1] === "session") {
          return JSON.stringify({ ok: true, contract_version: "v1", detail: { sessionId: "--help" } });
        }
        return JSON.stringify({ ok: true, contract_version: "v1", series: { sessionId: "--help", points: [] } });
      },
    });
    await argClient.getSessionDetail({ sessionId: "--help" });
    await argClient.getSessionTimeSeries({ sessionId: "--help" });
    for (const args of seenArgs) {
      const sepIdx = args.indexOf("--");
      expect(sepIdx).toBeGreaterThan(-1);
      expect(args[sepIdx + 1]).toBe("--help");
    }
  });

  it("rejects malformed summary shapes (array, empty object, non-array daily) as 503 usage_contract_mismatch and enforces concurrency cap", async () => {
    const malformedPayloads = [
      { ok: true, contract_version: "v1", summary: [] },
      { ok: true, contract_version: "v1", summary: {} },
      { ok: true, contract_version: "v1", summary: { totals: null } },
      { ok: true, contract_version: "v1", summary: { totals: {}, daily: [] } },
      { ok: true, contract_version: "v1", summary: { totals: { turnCount: 1, totalTokens: 100 }, daily: [] } },
      { ok: true, contract_version: "v1", summary: { totals: {}, daily: "bad" } },
      { ok: true, contract_version: "v1", summary: { totals: { turnCount: 1, totalTokens: 100, totalCost: 0.1 }, daily: [null] } },
      { ok: true, contract_version: "v1", summary: { totals: { turnCount: 1, totalTokens: 100, totalCost: 0.1 }, daily: [{ date: "2026-12-08", models: [null] }] } },
    ];
    for (const payload of malformedPayloads) {
      let bad = true;
      const app = express();
      const client = createGbrainUsageClient({
        gbrainBin: "/usr/local/bin/gbrain",
        runCommand: async () =>
          JSON.stringify(bad ? payload : goldenFixture.cli_response_examples.summary_with_unknown_model),
      });
      registerUsageRoutes({
        app,
        requireAuth: (_req, _res, next) => next(),
        getDailySummary: () => ({}),
        getSessionsList: () => [],
        getSessionDetail: () => null,
        getSessionTimeSeries: () => ({ sessionId: "", points: [] }),
        usageBackendConfig: { backend: "gbrain", gbrainHome: "/data/gbrain", gbrainBin: "/usr/local/bin/gbrain" },
        gbrainUsageClient: client,
      });

      const r1 = await request(app).get("/api/usage/summary?days=7");
      expect(r1.status).toBe(503);
      expect(r1.body.code).toBe(kDegradedCodes.CONTRACT_MISMATCH);

      bad = false;
      const r2 = await request(app).get("/api/usage/summary?days=7");
      expect(r2.status).toBe(200);
    }

    // Concurrency limiter queues bounded bursts cleanly and rejects when queue is full.
    let releaseQueue;
    const queueGate = new Promise((resolve) => {
      releaseQueue = resolve;
    });
    const queuedClient = createGbrainUsageClient({
      gbrainBin: "/usr/local/bin/gbrain",
      maxConcurrent: 1,
      maxQueue: 1,
      runCommand: async () => {
        await queueGate;
        return JSON.stringify({ ok: true, contract_version: "v1" });
      },
    });
    const q1 = queuedClient.getStatus();
    const q2 = queuedClient.getStatus();
    await expect(queuedClient.getStatus()).rejects.toMatchObject({
      code: kDegradedCodes.UNAVAILABLE,
      httpStatus: 503,
    });
    releaseQueue();
    await expect(Promise.all([q1, q2])).resolves.toHaveLength(2);
  });

  it("prices raw snake_case golden fixture envelopes unchanged via priceUsageEvent and aggregateEventCosts", () => {
    for (const testCase of goldenFixture.pricing_cases) {
      const priced = priceUsageEvent(testCase.event);
      expect(priced.pricing_status, testCase.id).toBe(testCase.expected.pricing_status);
      if (testCase.expected.cost_usd === null) {
        expect(priced.cost_usd, testCase.id).toBeNull();
      } else {
        expect(priced.cost_usd, testCase.id).toBeCloseTo(testCase.expected.cost_usd, 9);
      }
    }
    const expectedKnownSum = goldenFixture.pricing_cases.reduce(
      (sum, tc) => sum + (typeof tc.expected.cost_usd === "number" ? tc.expected.cost_usd : 0),
      0,
    );
    const agg = aggregateEventCosts(goldenFixture.pricing_cases.map((tc) => tc.event));
    expect(agg.known_cost_usd).toBeCloseTo(expectedKnownSum, 9);
    expect(agg.cost_usd).toBeNull();
    expect(agg.unknown_cost_events).toBe(1);
    expect(agg.has_unknown_pricing).toBe(true);
  });

  it("fast-skips pre-window SQLite history without inflating dropped_events and pages in-window catch-up", () => {
    const dir = mkTempDir("alphaclaw-bounded-catchup-");
    const dbPath = path.join(dir, "usage.db");
    const spoolDir = path.join(dir, "spool");
    const nowMs = 1796688000000;
    const oldMs = nowMs - 14 * 24 * 60 * 60 * 1000;
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE usage_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE usage_events (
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
      CREATE TABLE tool_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        timestamp INTEGER NOT NULL,
        session_id TEXT,
        session_key TEXT,
        tool_name TEXT NOT NULL,
        success INTEGER NOT NULL DEFAULT 1,
        duration_ms INTEGER
      );
    `);
    const sourceDbId = ensureSourceDbId(db);
    const ins = db.prepare(
      "INSERT INTO usage_events (timestamp, session_id, session_key, run_id, provider, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, total_tokens) VALUES (?, ?, ?, ?, 'anthropic', 'claude-opus-5-5', 100, 50, 0, 0, 150)",
    );
    db.exec("BEGIN");
    for (let i = 0; i < 1500; i += 1) ins.run(oldMs + i, `old-${i}`, "agent:main:web:1", `r-old-${i}`);
    for (let i = 0; i < 250; i += 1) ins.run(nowMs - 60_000 + i, `new-${i}`, "agent:main:ghome:1", `r-new-${i}`);
    db.exec("COMMIT");

    const spool = createBoundedSpool({ spoolDir, maxBytes: 5 * 1024 * 1024, maxAgeDays: 7, now: () => nowMs });
    // First call bounded to 100 rows max: fast-skips all 1500 old rows, spools 100 fresh rows.
    const r1 = spool.catchUpFromSqlite(db, { sourceDbId, pageSize: 50, maxRowsPerCall: 100 });
    expect(r1.recoveredUsage).toBe(100);
    expect(r1.state.dropped_events).toBe(0);
    expect(r1.state.backfill_needed_through.usage_events).toBe(1500);
    expect(r1.state.cursors.usage_events).toBe(1600);

    // Second call finishes remaining 150 fresh rows.
    const r2 = spool.catchUpFromSqlite(db, { sourceDbId, pageSize: 50, maxRowsPerCall: 500 });
    expect(r2.recoveredUsage).toBe(150);
    expect(r2.state.cursors.usage_events).toBe(1750);
    expect(r2.state.dropped_events).toBe(0);
    expect(spool.readPendingEntries()).toHaveLength(250);
    db.close();
  });

  it("rotates immutable segments for O(1) cap eviction and loses zero events if consumer renames pending.jsonl mid-rewrite", () => {
    const dir = mkTempDir("alphaclaw-seg-spool-");
    const spoolDir = path.join(dir, "spool");
    let clock = 1796688000000;
    const spool = createBoundedSpool({
      spoolDir,
      maxBytes: 4096,
      segmentMaxBytes: 1024,
      maxAgeDays: 7,
      now: () => clock,
    });

    for (let i = 1; i <= 25; i += 1) {
      clock += 10;
      spool.appendRecords(
        [
          {
            contract_version: "v1",
            record_type: "usage_event",
            event_id: `oc:seg-db:usage_events:${i}`,
            timestamp_ms: clock,
            payload: "x".repeat(200),
          },
        ],
        { sourceDbId: "seg-db", cursorUpdate: { usage_events: i } },
      );
    }

    const st = spool.readState("seg-db");
    expect(spool.getTotalSpoolBytes()).toBeLessThanOrEqual(4096);
    expect(st.dropped_events).toBeGreaterThan(0);
    expect(st.dropped_bytes).toBeGreaterThan(0);
    expect(spool.listSegmentFiles().length).toBeGreaterThan(0);

    // Inject a consumer atomic rename right before readFileSync during a rewrite trigger.
    const pendingPath = path.join(spoolDir, "pending.jsonl");
    let injected = false;
    const racingFs = {
      ...fs,
      readFileSync: (targetPath, ...rest) => {
        if (!injected && targetPath === pendingPath) {
          injected = true;
          try {
            fs.renameSync(pendingPath, path.join(spoolDir, "draining-mid-rewrite.jsonl"));
          } catch {}
        }
        return fs.readFileSync(targetPath, ...rest);
      },
    };
    const racingSpool = createBoundedSpool({
      spoolDir,
      maxBytes: 4096,
      segmentMaxBytes: 1024,
      maxAgeDays: 7,
      fsModule: racingFs,
      now: () => clock + 50,
    });
    // Force rewrite via a truncated trailing line (no newline) in pending.jsonl.
    fs.writeFileSync(pendingPath, '{"partial":true}', { mode: 0o600 });
    expect(() =>
      racingSpool.appendRecords([
        {
          contract_version: "v1",
          record_type: "usage_event",
          event_id: "oc:seg-db:usage_events:999",
          timestamp_ms: clock + 50,
        },
      ]),
    ).not.toThrow();
    expect(injected).toBe(true);
    const freshEntries = fs
      .readFileSync(pendingPath, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    expect(freshEntries.map((r) => r.event_id)).toContain("oc:seg-db:usage_events:999");
  });

  it("rotates source_db_id when a restored usage.db backup rewinds row IDs below the persisted spool cursor", () => {
    const rootDir = mkTempDir("alphaclaw-rewind-");
    const spoolDir = path.join(rootDir, ".gbrain", "usage-spool", "openclaw");
    const nowMs = 1796688400000;

    // Boot 1: record 5 turns and save a backup of usage.db at row 3.
    const p1 = createPlugin({ rootDirOverride: rootDir, now: () => nowMs });
    const h1 = {};
    p1.register({
      pluginConfig: { backend: "dual", spoolDir },
      logger: { info: () => {}, error: () => {} },
      on: (n, fn) => {
        h1[n] = fn;
      },
    });
    const emitTurn = (handlers, i) =>
      handlers.llm_output(
        {
          runId: `r-${i}`,
          sessionId: `s-${i}`,
          provider: "anthropic",
          model: "claude-opus-5-5",
          usage: { input: 100, output: 20, cacheRead: 0, cacheWrite: 0, total: 120 },
        },
        { sessionKey: "agent:main:ghome:1" },
      );

    for (let i = 1; i <= 3; i += 1) emitTurn(h1, i);
    p1.close();
    const dbPath = path.join(rootDir, "db", "usage.db");
    const backupDb = fs.readFileSync(dbPath);
    const originalDbId = JSON.parse(fs.readFileSync(path.join(spoolDir, "spool-state.json"), "utf8")).source_db_id;

    // Continue to row 5 so spool cursor advances to 5.
    const p2 = createPlugin({ rootDirOverride: rootDir, now: () => nowMs + 1000 });
    const h2 = {};
    p2.register({
      pluginConfig: { backend: "dual", spoolDir },
      logger: { info: () => {}, error: () => {} },
      on: (n, fn) => {
        h2[n] = fn;
      },
    });
    emitTurn(h2, 4);
    emitTurn(h2, 5);
    p2.close();
    expect(JSON.parse(fs.readFileSync(path.join(spoolDir, "spool-state.json"), "utf8")).cursors.usage_events).toBe(5);

    // Restore older backup (rows 1..3, same originalDbId) and clear WAL/SHM sidecars.
    for (const suffix of ["-wal", "-shm"]) {
      fs.rmSync(dbPath + suffix, { force: true });
    }
    fs.writeFileSync(dbPath, backupDb);

    // Boot 3: register() detects MAX(id)=3 < cursor=5, rotates source_db_id, anchors cursor at 3.
    const p3 = createPlugin({ rootDirOverride: rootDir, now: () => nowMs + 2000 });
    const h3 = {};
    p3.register({
      pluginConfig: { backend: "dual", spoolDir },
      logger: { info: () => {}, error: () => {} },
      on: (n, fn) => {
        h3[n] = fn;
      },
    });
    const stateAfterRewind = JSON.parse(fs.readFileSync(path.join(spoolDir, "spool-state.json"), "utf8"));
    expect(stateAfterRewind.source_db_id).not.toBe(originalDbId);
    expect(stateAfterRewind.cursors.usage_events).toBe(3);

    // Next turn inserts row 4 under the NEW source_db_id and IS spooled cleanly without skipping or colliding.
    emitTurn(h3, 99);
    p3.close();

    const entries = createBoundedSpool({ spoolDir }).readPendingEntries().map((e) => e.record);
    const newIncarnationRows = entries.filter((r) => r.source_db_id === stateAfterRewind.source_db_id);
    expect(newIncarnationRows).toHaveLength(1);
    expect(newIncarnationRows[0].source_row_id).toBe(4);
    expect(newIncarnationRows[0].run_id).toBe("r-99");

    // Re-exporting usage.db MUST keep originalDbId on retained rows 1..3 (zero double-counting)
    // and stamp the new rewind incarnation ID ONLY on post-restore row 4.
    const exportDb = new DatabaseSync(dbPath, { readOnly: true });
    const exported = exportUsageDbForGbrain({ database: exportDb });
    exportDb.close();
    expect(exported.source_db_id).toBe(originalDbId);
    expect(exported.usage_events.slice(0, 3).map((e) => e.source_db_id)).toEqual([
      originalDbId,
      originalDbId,
      originalDbId,
    ]);
    expect(exported.usage_events[3].source_db_id).toBe(stateAfterRewind.source_db_id);
    expect(exported.usage_events[3].event_id).toBe(newIncarnationRows[0].event_id);
  });

  it("backs off cleanly when the spool directory is unwritable without re-scanning SQLite on every turn", () => {
    const rootDir = mkTempDir("alphaclaw-backoff-");
    // Point spoolDir at a regular file so mkdir/write fails synchronously.
    const blockingFile = path.join(rootDir, "not-a-dir");
    fs.writeFileSync(blockingFile, "block");
    let clock = 1796688500000;
    const errors = [];
    const plugin = createPlugin({
      rootDirOverride: rootDir,
      now: () => clock,
      spoolFailureBackoffMs: 30_000,
    });
    const handlers = {};
    plugin.register({
      pluginConfig: { backend: "dual", spoolDir: blockingFile },
      logger: { info: () => {}, error: (m) => errors.push(m) },
      on: (n, fn) => {
        handlers[n] = fn;
      },
    });
    // First turn attempts spool write, fails once, and arms the 30s backoff latch.
    // Turns 2..5 within the backoff window write locally without re-scanning SQLite or logging again.
    for (let i = 0; i < 5; i += 1) {
      clock += 1000;
      handlers.llm_output(
        {
          runId: `b-${i}`,
          sessionId: `s-${i}`,
          provider: "anthropic",
          model: "claude-opus-5-5",
          usage: { input: 100, output: 10, cacheRead: 0, cacheWrite: 0, total: 110 },
        },
        { sessionKey: "agent:main:web:1" },
      );
    }
    expect(errors).toHaveLength(1);

    // Once backoff expires and the path becomes writable, the next turn recovers all 5 rows cleanly.
    fs.rmSync(blockingFile);
    clock += 31_000;
    handlers.llm_output(
      {
        runId: "b-final",
        sessionId: "s-final",
        provider: "anthropic",
        model: "claude-opus-5-5",
        usage: { input: 100, output: 10, cacheRead: 0, cacheWrite: 0, total: 110 },
      },
      { sessionKey: "agent:main:web:1" },
    );
    plugin.close();

    const recovered = createBoundedSpool({ spoolDir: blockingFile }).readPendingEntries();
    expect(recovered).toHaveLength(6);
  });

  it("never skips in-window spend when an older timestamp appears after a recent row ID", () => {
    const dir = mkTempDir("alphaclaw-ooo-ts-");
    const dbPath = path.join(dir, "usage.db");
    const spoolDir = path.join(dir, "spool");
    const nowMs = 1796688000000;
    const dayMs = 24 * 60 * 60 * 1000;
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE usage_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE usage_events (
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
      CREATE TABLE tool_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        timestamp INTEGER NOT NULL,
        session_id TEXT,
        session_key TEXT,
        tool_name TEXT NOT NULL,
        success INTEGER NOT NULL DEFAULT 1,
        duration_ms INTEGER
      );
    `);
    const sourceDbId = ensureSourceDbId(db);
    const ins = db.prepare(
      "INSERT INTO usage_events (timestamp, session_id, session_key, run_id, provider, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, total_tokens) VALUES (?, ?, 'agent:main:ghome:1', ?, 'anthropic', 'claude-opus-5-5', 100, 20, 0, 0, 120)",
    );
    ins.run(nowMs - dayMs, "s1", "r-yesterday");
    ins.run(nowMs - 8 * dayMs, "s2", "r-expired");
    ins.run(nowMs - 1000, "s3", "r-today");

    const spool = createBoundedSpool({ spoolDir, maxBytes: 1024 * 1024, maxAgeDays: 7, now: () => nowMs });
    const rec = spool.catchUpFromSqlite(db, { sourceDbId });
    db.close();

    expect(rec.recoveredUsage).toBe(2);
    const ids = spool.readPendingEntries().map((e) => e.record.source_row_id);
    expect(ids).toEqual([1, 3]);
  });

  it("schedules bounded background continuation until remaining usage and tool catch-up rows drain", async () => {
    const rootDir = mkTempDir("alphaclaw-cont-catchup-");
    const spoolDir = path.join(rootDir, ".gbrain", "usage-spool", "openclaw");
    const nowMs = 1796688000000;

    // Seed 6 usage rows + 4 tool rows in local mode first.
    const seed = createPlugin({ rootDirOverride: rootDir, now: () => nowMs });
    const sh = {};
    seed.register({
      pluginConfig: { backend: "local" },
      logger: { info: () => {}, error: () => {} },
      on: (n, fn) => {
        sh[n] = fn;
      },
    });
    for (let i = 1; i <= 6; i += 1) {
      sh.llm_output(
        { runId: `u-${i}`, sessionId: "s1", provider: "anthropic", model: "claude-opus-5-5", usage: { input: 50, output: 10, total: 60 } },
        { sessionKey: "agent:main:ghome:1" },
      );
    }
    for (let i = 1; i <= 4; i += 1) {
      sh.tool_result_persist({ toolName: `tool-${i}`, durationMs: 10 }, { sessionKey: "agent:main:ghome:1", sessionId: "s1" });
    }
    seed.close();

    // Boot in dual mode with maxRowsPerCall=5: first pass catches 5 usage rows,
    // background continuation drains the remaining 1 usage + 4 tool rows automatically.
    const dual = createPlugin({
      rootDirOverride: rootDir,
      now: () => nowMs + 1000,
      catchUpMaxRowsPerCall: 5,
      catchUpContinuationDelayMs: 10,
    });
    dual.register({
      pluginConfig: { backend: "dual", spoolDir },
      logger: { info: () => {}, error: () => {} },
      on: () => {},
    });
    await new Promise((resolve) => setTimeout(resolve, 120));
    dual.close();

    const entries = createBoundedSpool({ spoolDir }).readPendingEntries();
    const usageCount = entries.filter((e) => e.record.record_type === "usage_event").length;
    const toolCount = entries.filter((e) => e.record.record_type === "tool_event").length;
    expect(usageCount).toBe(6);
    expect(toolCount).toBe(4);
  });

  it("keeps hooks registered and continues GBrain spool capture when local usage.db fails transiently at boot", () => {
    const rootDir = mkTempDir("alphaclaw-db-fallback-");
    const spoolDir = path.join(rootDir, ".gbrain", "usage-spool", "openclaw");
    const dbBlocker = path.join(rootDir, "db");
    fs.writeFileSync(dbBlocker, "not-a-directory");

    const plugin = createPlugin({ rootDirOverride: rootDir, now: () => 1796688600000 });
    const handlers = {};
    plugin.register({
      pluginConfig: { backend: "gbrain", spoolDir },
      logger: { info: () => {}, error: () => {} },
      on: (n, fn) => {
        handlers[n] = fn;
      },
    });
    expect(typeof handlers.llm_output).toBe("function");
    expect(typeof handlers.model_call_started).toBe("function");
    expect(typeof handlers.agent_end).toBe("function");

    // Local SQLite is broken, yet GBrain spool still captures the event cleanly.
    handlers.llm_output(
      { runId: "r-nosqlite", sessionId: "s-1", provider: "anthropic", model: "claude-opus-5-5", usage: { input: 200, output: 50, total: 250 } },
      { sessionKey: "agent:main:ghome:1" },
    );
    expect(createBoundedSpool({ spoolDir }).readPendingEntries()).toHaveLength(1);

    // Once local db path clears, the next turn initializes local usage.db seamlessly.
    fs.rmSync(dbBlocker);
    handlers.llm_output(
      { runId: "r-recovered", sessionId: "s-1", provider: "anthropic", model: "claude-opus-5-5", usage: { input: 300, output: 50, total: 350 } },
      { sessionKey: "agent:main:ghome:1" },
    );
    plugin.close();
    expect(fs.existsSync(path.join(rootDir, "db", "usage.db"))).toBe(true);
    expect(createBoundedSpool({ spoolDir }).readPendingEntries()).toHaveLength(2);
  });

  it("buffers agent_end transitions during spool backoff and replays them once spool recovers", () => {
    const rootDir = mkTempDir("alphaclaw-run-buffer-");
    const spoolDir = path.join(rootDir, ".gbrain", "usage-spool", "openclaw");
    let clock = 1796688700000;
    const plugin = createPlugin({
      rootDirOverride: rootDir,
      now: () => clock,
      spoolFailureBackoffMs: 30_000,
    });
    const handlers = {};
    plugin.register({
      pluginConfig: { backend: "gbrain", spoolDir },
      logger: { info: () => {}, error: () => {} },
      on: (n, fn) => {
        handlers[n] = fn;
      },
    });

    // Run starts cleanly before spool fails.
    handlers.model_call_started({ runId: "run-buf-1" }, { sessionKey: "agent:main:ghome:1" });

    // Simulate transient spool outage: replace spoolDir with a regular file.
    fs.rmSync(spoolDir, { recursive: true, force: true });
    fs.writeFileSync(spoolDir, "blocked");
    clock += 1000;
    handlers.llm_output(
      { runId: "run-buf-1", sessionId: "s1", provider: "anthropic", model: "claude-opus-5-5", usage: { input: 100, output: 20, total: 120 } },
      { sessionKey: "agent:main:ghome:1" },
    );
    // agent_end arrives during backoff -> must be buffered, not dropped!
    clock += 500;
    handlers.agent_end({ runId: "run-buf-1", success: true, durationMs: 1500 }, { sessionKey: "agent:main:ghome:1" });

    // Restore spool directory and advance past backoff.
    fs.rmSync(spoolDir, { force: true });
    clock += 31_000;
    handlers.llm_output(
      { runId: "run-buf-2", sessionId: "s2", provider: "anthropic", model: "claude-opus-5-5", usage: { input: 100, output: 20, total: 120 } },
      { sessionKey: "agent:main:ghome:1" },
    );
    plugin.close();

    const runs = createBoundedSpool({ spoolDir })
      .readPendingEntries()
      .map((e) => e.record)
      .filter((r) => r.record_type === "agent_run");
    expect(runs.some((r) => r.run_key === "openclaw:run-buf-1" && r.status === "completed")).toBe(true);
  });

  it("evicts expired active records instead of rotating them into fresh segments and persists segment drops on prune()", () => {
    const dir = mkTempDir("alphaclaw-seg-prune-");
    const spoolDir = path.join(dir, "spool");
    const dayMs = 24 * 60 * 60 * 1000;
    let clock = 1796688000000;
    const spool = createBoundedSpool({
      spoolDir,
      maxBytes: 4096,
      segmentMaxBytes: 512,
      maxAgeDays: 7,
      now: () => clock,
    });

    // Append one record at t=0, advance 8 days, then append enough to trigger rotation:
    // the expired record MUST be evicted rather than sealed into a fresh segment.
    spool.appendRecords([
      { contract_version: "v1", record_type: "usage_event", event_id: "stale-1", timestamp_ms: clock, pad: "a".repeat(300) },
    ]);
    clock += 8 * dayMs;
    spool.appendRecords([
      { contract_version: "v1", record_type: "usage_event", event_id: "fresh-1", timestamp_ms: clock, pad: "b".repeat(300) },
    ]);
    const idsAfterRotateCheck = spool.readPendingEntries().map((e) => e.record.event_id);
    expect(idsAfterRotateCheck).toEqual(["fresh-1"]);
    expect(spool.readState().dropped_events).toBe(1);

    // Now test prune() persisting dropped_events/dropped_bytes when an expired closed
    // segment is unlinked and pending.jsonl is missing or empty.
    const expiredSegPath = path.join(spoolDir, `seg-${clock - 10 * dayMs}-000099.jsonl`);
    fs.writeFileSync(expiredSegPath, JSON.stringify({ event_id: "seg-old-1", timestamp_ms: clock - 10 * dayMs }) + "\n", { mode: 0o600 });
    fs.rmSync(path.join(spoolDir, "pending.jsonl"), { force: true });

    const beforeDrops = spool.readState().dropped_events;
    spool.prune();
    // Fresh readState() from disk MUST reflect the persisted segment eviction counters!
    const persisted = createBoundedSpool({ spoolDir, now: () => clock }).readState();
    expect(persisted.dropped_events).toBe(beforeDrops + 1);
    expect(persisted.dropped_bytes).toBeGreaterThan(0);
    expect(fs.existsSync(expiredSegPath)).toBe(false);
  });

  it("preserves a 10 MiB CLI response limit and reports stdout overflow explicitly instead of parsing truncated JSON", async () => {
    const dir = mkTempDir("alphaclaw-cli-overflow-");
    const bigBin = path.join(dir, "big-gbrain");
    fs.writeFileSync(
      bigBin,
      `#!${process.execPath}
const size = Number(process.argv[process.argv.length - 1]) || 0;
process.stdout.write(JSON.stringify({ ok: true, contract_version: "v1", pad: "x".repeat(size) }));
`,
      { mode: 0o700 },
    );

    // >4 MiB payload succeeds under the 10 MiB usage client bound.
    const bigClient = createGbrainUsageClient({ gbrainBin: bigBin });
    const bigRes = await bigClient.getSessionDetail({ sessionId: String(4.5 * 1024 * 1024) });
    expect(bigRes).toBeNull();

    // Payload exceeding maxOutputBytes fails with explicit UNAVAILABLE overflow (not CONTRACT_MISMATCH).
    const smallCapClient = createGbrainUsageClient({ gbrainBin: bigBin, maxOutputBytes: 4096 });
    await expect(smallCapClient.getSessionDetail({ sessionId: "8192" })).rejects.toMatchObject({
      code: kDegradedCodes.UNAVAILABLE,
      httpStatus: 503,
      retryable: false,
    });
  });

  it("preserves deriveToolSuccess parity across ok:false, string error, isError, details.status, and details.error", () => {
    const rootDir = mkTempDir("alphaclaw-tool-success-");
    const plugin = createPlugin({ rootDirOverride: rootDir, now: () => 1796688800000 });
    const handlers = {};
    plugin.register({
      pluginConfig: { backend: "local" },
      logger: { info: () => {}, error: () => {} },
      on: (n, fn) => {
        handlers[n] = fn;
      },
    });

    const cases = [
      [{ toolName: "t1", error: "top-level" }, 0],
      [{ toolName: "t2", message: { isError: true } }, 0],
      [{ toolName: "t3", message: { ok: false } }, 0],
      [{ toolName: "t4", message: { error: "tool failed" } }, 0],
      [{ toolName: "t5", message: { details: { status: "error" } } }, 0],
      [{ toolName: "t6", message: { details: { error: "detail boom" } } }, 0],
      [{ toolName: "t7", message: { ok: true, content: [] } }, 1],
    ];
    for (const [ev] of cases) {
      handlers.tool_result_persist(ev, { sessionKey: "agent:main:web:1", sessionId: "s-ts" });
    }
    plugin.close();

    const db = new DatabaseSync(path.join(rootDir, "db", "usage.db"), { readOnly: true });
    const rows = db.prepare("SELECT tool_name, success FROM tool_events ORDER BY id ASC").all();
    db.close();
    expect(rows.map((r) => [r.tool_name, r.success])).toEqual(
      cases.map(([ev, expected]) => [ev.toolName, expected]),
    );
  });

  it("blocks /api/browse move and delete on enclosing custom directories holding usage.sqlite* or usage-spool/", async () => {
    const browseRoot = mkTempDir("alphaclaw-browse-enclosing-");
    const customGbrain = path.join(browseRoot, "custom-home", ".gbrain");
    fs.mkdirSync(customGbrain, { recursive: true });
    fs.writeFileSync(path.join(customGbrain, "usage.sqlite"), "ledger");
    const customSpool = path.join(browseRoot, "custom-spool-parent", "usage-spool", "openclaw");
    fs.mkdirSync(customSpool, { recursive: true });
    fs.writeFileSync(path.join(customSpool, "pending.jsonl"), "{}\n");

    const app = express();
    app.use(express.json());
    registerBrowseRoutes({ app, fs, kRootDir: browseRoot });

    for (const dirName of ["custom-home", "custom-spool-parent"]) {
      const delRes = await request(app).delete("/api/browse/delete").send({ path: dirName });
      expect(delRes.status, `delete ${dirName}`).toBe(403);
      const moveRes = await request(app)
        .post("/api/browse/move")
        .send({ from: dirName, to: `${dirName}-moved` });
      expect(moveRes.status, `move ${dirName}`).toBe(403);
    }
    expect(fs.existsSync(path.join(customGbrain, "usage.sqlite"))).toBe(true);
    expect(fs.existsSync(path.join(customSpool, "pending.jsonl"))).toBe(true);
  });

  it("resets oldest_timestamp_ms after empty drain and names rotated segments with rotation time so fresh records keep 7d retention", () => {
    const dir = mkTempDir("alphaclaw-seg-rot-ts-");
    const spoolDir = path.join(dir, "spool");
    const dayMs = 24 * 60 * 60 * 1000;
    let clock = 1796688000000;
    const spool = createBoundedSpool({
      spoolDir,
      maxBytes: 16384,
      segmentMaxBytes: 512,
      maxAgeDays: 7,
      now: () => clock,
    });

    // Day 0 write + consumer drains pending.jsonl away.
    spool.appendRecords([{ contract_version: "v1", record_type: "usage_event", event_id: "d0", timestamp_ms: clock, pad: "a".repeat(200) }]);
    fs.rmSync(path.join(spoolDir, "pending.jsonl"));

    // Day 5 writes trigger rotation: segment must get Day 5 rotation ts (not stale Day 0 ts).
    clock += 5 * dayMs;
    const day5 = clock;
    spool.appendRecords([{ contract_version: "v1", record_type: "usage_event", event_id: "d5-1", timestamp_ms: day5, pad: "b".repeat(350) }]);
    spool.appendRecords([{ contract_version: "v1", record_type: "usage_event", event_id: "d5-2", timestamp_ms: day5 + 1000, pad: "c".repeat(350) }]);
    const segs = spool.listSegmentFiles();
    expect(segs.length).toBeGreaterThan(0);
    expect(segs[0].ts).toBeGreaterThanOrEqual(day5);

    // On day 7.1, the day-5 records (only 2.1 days old) MUST survive pruning.
    clock += Math.floor(2.1 * dayMs);
    spool.prune();
    const survivingIds = spool.readPendingEntries().map((e) => e.record.event_id);
    expect(survivingIds).toContain("d5-1");
    expect(survivingIds).toContain("d5-2");

    // Also verify a pending file with day-0 + day-6 records rotated on day-6 keeps day-6 records alive at day 7.1.
    const dir2 = mkTempDir("alphaclaw-seg-fresh-keep-");
    const spoolDir2 = path.join(dir2, "spool");
    let clock2 = 1796688000000;
    const spool2 = createBoundedSpool({
      spoolDir: spoolDir2,
      maxBytes: 16384,
      segmentMaxBytes: 512,
      maxAgeDays: 7,
      now: () => clock2,
    });
    spool2.appendRecords([{ contract_version: "v1", record_type: "usage_event", event_id: "keep-d0", timestamp_ms: clock2, pad: "a".repeat(200) }]);
    clock2 += 6 * dayMs;
    spool2.appendRecords([{ contract_version: "v1", record_type: "usage_event", event_id: "keep-d6", timestamp_ms: clock2, pad: "b".repeat(350) }]);
    clock2 += Math.floor(1.2 * dayMs);
    spool2.prune();
    expect(spool2.readPendingEntries().map((e) => e.record.event_id)).toContain("keep-d6");
  });

  it("buffers null-id usage/tool/agent_run events during backoff and flushes them via one-shot retry timer on an idle gateway", async () => {
    const rootDir = mkTempDir("alphaclaw-null-id-timer-");
    const spoolDir = path.join(rootDir, ".gbrain", "usage-spool", "openclaw");
    // Block BOTH local db dir and spoolDir simultaneously.
    fs.writeFileSync(path.join(rootDir, "db"), "db-blocked");
    fs.mkdirSync(path.dirname(spoolDir), { recursive: true });
    fs.writeFileSync(spoolDir, "spool-blocked");

    const plugin = createPlugin({
      rootDirOverride: rootDir,
      spoolFailureBackoffMs: 25,
    });
    const handlers = {};
    plugin.register({
      pluginConfig: { backend: "gbrain", spoolDir },
      logger: { info: () => {}, error: () => {} },
      on: (n, fn) => {
        handlers[n] = fn;
      },
    });

    // All three events fail spool write (and local usage.db write) -> buffered with retry timer armed.
    handlers.llm_output(
      { runId: "r-idle-1", sessionId: "s-idle", provider: "anthropic", model: "claude-opus-5-5", usage: { input: 100, output: 20, total: 120 } },
      { sessionKey: "agent:main:ghome:1" },
    );
    handlers.tool_result_persist(
      { toolName: "read", durationMs: 5 },
      { sessionKey: "agent:main:ghome:1", sessionId: "s-idle" },
    );
    handlers.agent_end(
      { runId: "r-idle-1", success: true, durationMs: 100 },
      { sessionKey: "agent:main:ghome:1" },
    );

    // Unblock spoolDir without emitting any further hooks; one-shot timer must flush all 3 records.
    fs.rmSync(spoolDir, { force: true });
    await new Promise((resolve) => setTimeout(resolve, 120));
    plugin.close();

    const records = createBoundedSpool({ spoolDir }).readPendingEntries().map((e) => e.record);
    expect(records.map((r) => r.record_type)).toEqual(["usage_event", "tool_event", "agent_run"]);
    expect(records[2].status).toBe("completed");
  });

  it("preserves unaffected table delivery cursor when only the other table rewinds after a backup restore", () => {
    const dir = mkTempDir("alphaclaw-partial-rewind-");
    const dbPath = path.join(dir, "usage.db");
    const spoolDir = path.join(dir, "spool");
    const nowMs = 1796688000000;
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE usage_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE usage_events (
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
      CREATE TABLE tool_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        timestamp INTEGER NOT NULL,
        session_id TEXT,
        session_key TEXT,
        tool_name TEXT NOT NULL,
        success INTEGER NOT NULL DEFAULT 1,
        duration_ms INTEGER
      );
    `);
    const baseDbId = ensureSourceDbId(db);
    const insU = db.prepare(
      "INSERT INTO usage_events (timestamp, session_id, session_key, run_id, provider, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, total_tokens) VALUES (?, 's1', 'agent:main:web:1', ?, 'anthropic', 'claude-opus-5-5', 100, 10, 0, 0, 110)",
    );
    const insT = db.prepare(
      "INSERT INTO tool_events (timestamp, session_id, session_key, tool_name, success, duration_ms) VALUES (?, 's1', 'agent:main:web:1', ?, 1, 5)",
    );
    for (let i = 1; i <= 3; i += 1) insU.run(nowMs - 1000 + i, `u-${i}`);
    for (let i = 1; i <= 2; i += 1) insT.run(nowMs - 1000 + i, `tool-${i}`);

    // Saved spool state has usage cursor=5 (rewound!), tool cursor=0 (unaffected, 2 unexported rows!).
    const spool = createBoundedSpool({ spoolDir, now: () => nowMs });
    spool.writeState({
      ...spool.readState(baseDbId, baseDbId),
      source_db_id: baseDbId,
      base_source_db_id: baseDbId,
      cursors: { usage_events: 5, tool_events: 0 },
    });

    const rec = spool.catchUpFromSqlite(db, { sourceDbId: baseDbId });
    db.close();

    expect(rec.rotatedSourceDbId).toBeTruthy();
    expect(rec.recoveredUsage).toBe(0);
    expect(rec.recoveredTools).toBe(2);
    expect(rec.state.cursors.usage_events).toBe(3);
    expect(rec.state.cursors.tool_events).toBe(2);
    const toolRecords = spool.readPendingEntries().map((e) => e.record);
    expect(toolRecords.map((r) => r.source_row_id)).toEqual([1, 2]);
    expect(toolRecords.every((r) => r.source_db_id === baseDbId)).toBe(true);
  });

  it("normalizes x-client-timezone before calling gbrain --tz and skips Telegram topic discovery for non-OpenClaw harnesses", async () => {
    const seenZones = [];
    const discovered = [];
    const app = express();
    const client = {
      getDailySummary: vi.fn(async ({ timeZone }) => {
        seenZones.push(timeZone);
        return { totals: { turnCount: 1, totalTokens: 100, totalCost: 0.05 }, daily: [] };
      }),
      getSessionsList: vi.fn(async () => [
        {
          harness: "openclaw",
          sessionId: "oc-1",
          sessionKey: "agent:main:telegram:group:-100123:topic:42",
          totalTokens: 100,
        },
        {
          harness: "claude_code",
          sessionId: "cc-1",
          sessionKey: "agent:main:telegram:group:-100999:topic:77",
          totalTokens: 200,
        },
      ]),
      getSessionDetail: vi.fn(async () => null),
      getSessionTimeSeries: vi.fn(async () => ({ sessionId: "", points: [] })),
    };

    registerUsageRoutes({
      app,
      requireAuth: (_req, _res, next) => next(),
      getDailySummary: () => ({ totals: { turnCount: 0, totalTokens: 0, totalCost: 0 }, daily: [] }),
      getSessionsList: () => [],
      getSessionDetail: () => null,
      getSessionTimeSeries: () => ({ sessionId: "", points: [] }),
      topicDiscovery: { noteSessionSeen: (key) => discovered.push(key) },
      usageBackendConfig: { backend: "gbrain", gbrainHome: "/data/gbrain", gbrainBin: "/usr/local/bin/gbrain" },
      gbrainUsageClient: client,
    });

    await request(app).get("/api/usage/summary?days=7").set("x-client-timezone", "--harness=claude_code");
    await request(app).get("/api/usage/summary?days=7").set("x-client-timezone", "america/new_york");
    expect(seenZones).toEqual(["UTC", "America/New_York"]);

    const sessRes = await request(app).get("/api/usage/sessions?limit=10");
    expect(sessRes.status).toBe(200);
    expect(discovered).toEqual(["agent:main:telegram:group:-100123:topic:42"]);
  });

  it("decodes multi-byte UTF-8 JSON across stdout chunk boundaries without corruption in createGbrainRunner", async () => {
    const payload = Buffer.from(JSON.stringify({ ok: true, contract_version: "v1", sessionId: "café" }), "utf8");
    const eAcuteIdx = payload.indexOf(0xc3);
    expect(eAcuteIdx).toBeGreaterThan(0);
    // Split right between the two bytes (0xc3 | 0xa9) of "é".
    const chunk1 = payload.subarray(0, eAcuteIdx + 1);
    const chunk2 = payload.subarray(eAcuteIdx + 1);

    const spawnImpl = () => {
      const child = new EventEmitter();
      child.pid = 999999;
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.stdin = new EventEmitter();
      child.stdin.end = () => {
        setImmediate(() => {
          child.stdout.emit("data", chunk1);
          child.stdout.emit("data", chunk2);
          child.emit("close", 0, null);
        });
      };
      child.kill = () => {};
      return child;
    };

    const runner = createGbrainRunner({ bin: "/usr/local/bin/gbrain", spawnImpl });
    const res = await runner.run(["usage", "status", "--json", "--contract", "v1"]);
    expect(res.exitCode).toBe(0);
    expect(res.json?.sessionId).toBe("café");
    expect(res.stdout).not.toContain("\uFFFD");
  });

  it("enforces 0600 permissions on usage.db and its -wal/-shm sidecars", () => {
    const rootDir = mkTempDir("alphaclaw-usage-perms-");
    const dbDir = path.join(rootDir, "db");
    fs.mkdirSync(dbDir, { recursive: true });
    // Pre-create loose files to prove open/write tightens them to 0600.
    const dbFile = path.join(dbDir, "usage.db");
    fs.writeFileSync(dbFile, "", { mode: 0o644 });
    fs.chmodSync(dbFile, 0o644);
    const plugin = createPlugin({ rootDirOverride: rootDir });
    const handlers = {};
    plugin.register({
      pluginConfig: { backend: "local" },
      logger: { info: () => {}, error: () => {} },
      on: (name, fn) => {
        handlers[name] = fn;
      },
    });
    handlers.llm_output(
      {
        runId: "perm-run-1",
        sessionId: "perm-sess-1",
        provider: "anthropic",
        model: "claude-opus-5-5",
        usage: { input: 100, output: 20, cacheRead: 0, cacheWrite: 0, total: 120 },
      },
      { sessionKey: "agent:main:web:1" },
    );
    for (const suffix of ["", "-wal", "-shm"]) {
      const target = dbFile + suffix;
      expect(fs.existsSync(target), target).toBe(true);
      expect(fs.statSync(target).mode & 0o777, target).toBe(0o600);
    }
    plugin.close();
  });
});
