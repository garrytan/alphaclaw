const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");
const express = require("express");
const request = require("supertest");
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { readClampedNonNegativeEnvNumber } = require("../../lib/server/utils/number");
const { kDeploymentOnlyEnvKeys } = require("../../lib/server/deployment-only-env");
const { parseDeferredRestartEnv } = require("../../lib/server/constants");
const {
  resolveRestartAttribution,
  deriveRestartAttribution,
  buildRestartProblem,
} = require("../../lib/server/restart-attribution");
const {
  createRestartIntentStore,
  kRestartIntentFileName,
  hashIdempotencyKey,
  computeRequestDigest,
} = require("../../lib/server/restart-intent-store");
const { createRestartRequiredState } = require("../../lib/server/restart-required-state");
const { createRestartScheduler } = require("../../lib/server/restart-schedule");
const { readDeferredRestartProbe } = require("../../lib/server/gateway-activity");
const { createLastRestartStore } = require("../../lib/server/box-status/last-restart");
const { registerSystemRoutes } = require("../../lib/server/routes/system");
const { registerAgentRoutes } = require("../../lib/server/routes/agents");
const { createGatewayLifecycleLock } = require("../../lib/server/gateway-lifecycle-lock");
const { checkRestartCooldown } = require("../../lib/server/deferred-restart-service");
const { buildDeterministicCards } = require("../../lib/server/doctor/deterministic-checks");
const { resolveRestartClass } = require("../../lib/server/gateway");
const { requestGatewayRestart: relayGuardRequestRestart } = require("../../lib/plugin/relay-guard/restart");
const { findOp } = require("../../lib/server/admin-manifest");
const { runAdminCommand } = require("../../lib/cli/admin");

const mkTempDir = (prefix = "alphaclaw-deferred-") =>
  fs.mkdtempSync(path.join(os.tmpdir(), prefix));

const tempDirs = [];
const cleanupFns = [];
const trackTemp = (prefix) => {
  const dir = mkTempDir(prefix);
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  while (cleanupFns.length) {
    const fn = cleanupFns.pop();
    try {
      fn();
    } catch {}
  }
  while (tempDirs.length) {
    const dir = tempDirs.pop();
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
});

describe("deferred restart env parsing & deployment-only lock", () => {
  it("preserves explicit 0, clamps bounds, and falls back cleanly on junk", () => {
    expect(kDeploymentOnlyEnvKeys).toContain("ALPHACLAW_DEFERRED_RESTART_QUIET_MINUTES");
    expect(kDeploymentOnlyEnvKeys).toContain("ALPHACLAW_RESTART_COOLDOWN_SECONDS");

    const defaults = parseDeferredRestartEnv({});
    expect(defaults).toEqual({
      quietMinutes: 10,
      quietMs: 600_000,
      cooldownSeconds: 300,
      cooldownMs: 300_000,
    });

    const explicitZero = parseDeferredRestartEnv({
      ALPHACLAW_DEFERRED_RESTART_QUIET_MINUTES: "0",
      ALPHACLAW_RESTART_COOLDOWN_SECONDS: "0",
    });
    expect(explicitZero).toEqual({
      quietMinutes: 0,
      quietMs: 0,
      cooldownSeconds: 0,
      cooldownMs: 0,
    });

    const warn = vi.fn();
    const clamped = parseDeferredRestartEnv(
      {
        ALPHACLAW_DEFERRED_RESTART_QUIET_MINUTES: "999",
        ALPHACLAW_RESTART_COOLDOWN_SECONDS: "99999",
      },
      { logger: { warn } },
    );
    expect(clamped.quietMinutes).toBe(120);
    expect(clamped.cooldownSeconds).toBe(3600);
    expect(warn).toHaveBeenCalledTimes(2);

    const warnBad = vi.fn();
    const bad = readClampedNonNegativeEnvNumber("ALPHACLAW_DEFERRED_RESTART_QUIET_MINUTES", {
      fallback: 10,
      min: 0,
      max: 120,
      unit: "m",
      env: { ALPHACLAW_DEFERRED_RESTART_QUIET_MINUTES: "not-a-number" },
      logger: { warn: warnBad },
    });
    expect(bad).toBe(10);
    expect(warnBad).toHaveBeenCalledTimes(1);
    expect(warnBad.mock.calls[0][0]).not.toContain("not-a-number");
  });
});

describe("restart attribution & class classification", () => {
  it("classifies agent: sources as routine, never recovery", () => {
    expect(resolveRestartClass("agent:config_apply")).toBe("routine");
    expect(resolveRestartClass("agent:restart")).toBe("routine");
    expect(resolveRestartClass("api:restart")).toBe("routine");
    expect(resolveRestartClass("custom:tool", { restartIntent: "routine" })).toBe("routine");
    expect(resolveRestartClass("watchdog:crash_loop")).toBe("repair");
  });

  it("refuses to trust X-AlphaClaw-Client: setup-ui without same-origin browser metadata", () => {
    const spoofed = resolveRestartAttribution({
      headers: {
        "x-alphaclaw-client": "setup-ui",
        host: "box.example.com",
        origin: "https://evil.example.net",
      },
      alphaclawIdentity: { kind: "legacy", role: "admin" },
    });
    expect(spoofed.ok).toBe(true);
    expect(spoofed.reportedClient).toBe("api");
    expect(spoofed.principal).toBe("api_cookie");

    const genuine = resolveRestartAttribution({
      headers: {
        "x-alphaclaw-client": "setup-ui",
        "sec-fetch-site": "same-origin",
        host: "box.example.com",
      },
      alphaclawIdentity: { kind: "legacy", role: "admin" },
    });
    expect(genuine.ok).toBe(true);
    expect(genuine.reportedClient).toBe("setup-ui");
    expect(genuine.principal).toBe("session_owner");

    const agent = deriveRestartAttribution(
      { alphaclawActor: { type: "agent" }, headers: { "x-alphaclaw-client": "setup-ui" } },
      { sourceTag: "skill_sync", trigger: "deferred_idle" },
    );
    expect(agent.principal).toBe("agent");
    expect(agent.reportedClient).toBe("agent-cli");
    expect(agent.source).toBe("agent:skill_sync");
    expect(agent.isAgent).toBe(true);
    expect(agent.isHumanAdmin).toBe(false);
  });

  it("accepts both status and httpStatus in buildRestartProblem without NaN", () => {
    const p1 = buildRestartProblem({ status: 409, code: "test_conflict", title: "Conflict", detail: "Nope" });
    expect(p1.status).toBe(409);
    expect(p1.ok).toBe(false);
    expect(p1.code).toBe("test_conflict");
    const p2 = buildRestartProblem({ httpStatus: 429, code: "limit", title: "Limit", detail: "Too many" });
    expect(p2.status).toBe(429);
  });
});

describe("restart-intent-store durability, migration, boot reconciliation, and Doctor", () => {
  it("persists 0600 atomic state, migrates & unlinks legacy schedule, and enforces alias cap (64)", () => {
    const dir = trackTemp("intent-store-");
    const legacyPath = path.join(dir, "alphaclaw-restart-schedule.json");
    const futureAt = Date.now() + 3_600_000;
    fs.writeFileSync(legacyPath, JSON.stringify({ at: futureAt, createdAt: Date.now() - 1000 }), "utf8");

    const store = createRestartIntentStore({
      managedDir: dir,
      legacyScheduleFilePath: legacyPath,
      getBootId: () => "boot-1",
    });
    store.reconcileOnBoot({});

    expect(fs.existsSync(legacyPath)).toBe(false);
    const intentFile = path.join(dir, kRestartIntentFileName);
    expect(fs.existsSync(intentFile)).toBe(true);
    expect(fs.statSync(intentFile).mode & 0o777).toBe(0o600);
    expect(store.getActiveIntent()).toMatchObject({ mode: "at", state: "waiting", at: futureAt });

    // Cancel timed schedule, then admit idle + fill 64 distinct aliases -> 65th fails with 429
    expect(store.cancelActiveIntent().ok).toBe(true);
    const digest = computeRequestDigest({ when: "idle", force: false, quietMinutes: 10, at: null });
    for (let i = 0; i < 64; i += 1) {
      const r = store.admitIdleIntent({
        quietMs: 600_000,
        reasonRevision: 1,
        requestedBy: { principal: "agent", reportedClient: "agent-cli", source: "agent:restart" },
        alias: { principal: "agent", keyHash: hashIdempotencyKey(`k-${i}`), requestDigest: digest, force: false },
      });
      expect(r.ok).toBe(true);
    }
    const over = store.admitIdleIntent({
      quietMs: 600_000,
      reasonRevision: 1,
      requestedBy: { principal: "agent", reportedClient: "agent-cli", source: "agent:restart" },
      alias: { principal: "agent", keyHash: hashIdempotencyKey("k-overflow"), requestDigest: digest, force: false },
    });
    expect(over.ok).toBe(false);
    expect(over.status).toBe(429);
    expect(over.code).toBe("restart_alias_limit_reached");
  });

  it("reconciles prior-boot committed intents against last-gateway-restart.json (succeeded vs interrupted)", () => {
    const dir = trackTemp("intent-reconcile-");
    const store1 = createRestartIntentStore({ managedDir: dir, getBootId: () => "boot-old" });
    const digest = computeRequestDigest({ when: "idle", force: false, quietMinutes: 10, at: null });
    const keyHash = hashIdempotencyKey("pre-crash-key");
    const admitted = store1.admitIdleIntent({
      quietMs: 600_000,
      reasonRevision: 2,
      requestedBy: { principal: "agent", reportedClient: "agent-cli", source: "agent:restart" },
      alias: { principal: "agent", keyHash, confirmId: "conf-123", requestDigest: digest, force: false },
    });
    const gen = store1.getGeneration();
    const committed = store1.commitActiveIntent({
      expectedGeneration: gen,
      expectedQueueId: admitted.intent.queueId,
      operationId: "op-prior-boot-1",
      committedReasonRevision: 2,
      executedBy: { principal: "scheduler", source: "scheduler:deferred_idle", trigger: "deferred_idle" },
    });
    expect(committed.ok).toBe(true);

    // Case A: Prior boot finished ready -> reconciled as succeeded receipt
    const store2 = createRestartIntentStore({ managedDir: dir, getBootId: () => "boot-new" });
    store2.reconcileOnBoot({
      lastRestartRecord: {
        opId: "op-prior-boot-1",
        outcome: "ready",
        completedAt: Date.now() - 5000,
        durationMs: 2500,
        downtimeMs: 400,
        how: "graceful",
      },
    });
    expect(store2.getActiveIntent()).toBeNull();
    const byKey = store2.lookupByHandle({ principal: "agent", keyHash });
    expect(byKey).toMatchObject({ active: false, receipt: { status: "succeeded", operationId: "op-prior-boot-1" } });
    const byConfirm = store2.lookupByHandle({ principal: "agent", confirmId: "conf-123" });
    expect(byConfirm).toMatchObject({ active: false, receipt: { status: "succeeded" } });

    // Case B: Committed intent without verified ready -> reconciled as interrupted (never re-runs)
    const dir2 = trackTemp("intent-interrupted-");
    const sA = createRestartIntentStore({ managedDir: dir2, getBootId: () => "boot-old" });
    const adm2 = sA.admitIdleIntent({
      quietMs: 600_000,
      reasonRevision: 1,
      requestedBy: { principal: "agent", reportedClient: "agent-cli", source: "agent:restart" },
      alias: { principal: "agent", keyHash, requestDigest: digest, force: false },
    });
    sA.commitActiveIntent({
      expectedGeneration: sA.getGeneration(),
      expectedQueueId: adm2.intent.queueId,
      operationId: "op-uncertain-1",
      committedReasonRevision: 1,
      executedBy: { principal: "scheduler", source: "scheduler:deferred_idle", trigger: "deferred_idle" },
    });
    const sB = createRestartIntentStore({ managedDir: dir2, getBootId: () => "boot-new" });
    sB.reconcileOnBoot({ lastRestartRecord: null, lastOperationRecord: null });
    expect(sB.getActiveIntent()).toMatchObject({
      state: "suspended_failed",
      operationId: "op-uncertain-1",
      failure: expect.objectContaining({ code: "interrupted" }),
    });
    const rec = sB.lookupByHandle({ principal: "agent", keyHash });
    expect(rec).toMatchObject({
      active: true,
      intent: expect.objectContaining({ state: "suspended_failed", operationId: "op-uncertain-1" }),
    });
  });

  it("fails closed with RESTART_INTENT_UNREADABLE on corrupt file and surfaces Doctor check", () => {
    const dir = trackTemp("intent-corrupt-");
    const intentPath = path.join(dir, kRestartIntentFileName);
    fs.writeFileSync(intentPath, "{not valid json", { mode: 0o600 });

    const store = createRestartIntentStore({ managedDir: dir });
    expect(() => store.ensureLoaded()).toThrow();
    try {
      store.ensureLoaded();
    } catch (err) {
      expect(err.code).toBe("RESTART_INTENT_UNREADABLE");
    }

    // Doctor deterministic check detects corrupt restart-intent file
    const managedDir = path.join(dir, ".alphaclaw");
    fs.mkdirSync(managedDir, { recursive: true });
    fs.writeFileSync(path.join(managedDir, kRestartIntentFileName), "{corrupt", { mode: 0o600 });
    const cards = buildDeterministicCards({ workspaceRoot: dir, managedRoot: managedDir });
    const card = cards.find((c) => String(c.sourceKey || "").includes("alphaclaw-restart-intent.json"));
    expect(card).toBeTruthy();
  });
});

describe("readDeferredRestartProbe (OpenClaw 2026.12.4 preflight LAST + sessions pagination + chat counts)", () => {
  it("parses exact OpenClaw 2026.12.4 preflight counts, blocks on active work or recent human activity, and clears when quiet", async () => {
    const nowMs = 2_000_000;
    const callOrder = [];
    const readGatewayRpc = vi.fn(async (method, params) => {
      callOrder.push(method);
      if (method === "sessions.list") {
        expect(params.archived).toBe("all");
        expect(params.rowMode).toBe("compact");
        return {
          sessions: [
            { key: "agent:main:cron:nightly", lastInteractionAt: nowMs - 10_000, hasActiveRun: false },
            { key: "agent:main:telegram:dm:12345", lastInteractionAt: nowMs - 30_000, hasActiveRun: false },
          ],
          total: 2,
        };
      }
      if (method === "sessions.get") {
        expect(params).toEqual({ key: "agent:main:telegram:dm:12345", limit: 20 });
        return {
          messages: [
            { role: "user", content: [{ type: "text", text: "ping" }], timestamp: nowMs - 30_000 },
          ],
        };
      }
      if (method === "gateway.restart.preflight") {
        return {
          safe: true,
          counts: {
            queueSize: 0,
            pendingReplies: 0,
            embeddedRuns: 0,
            cronRuns: 0,
            backgroundExecSessions: 0,
            rootRequests: 0,
            agentRuns: 0,
            acpRuns: 0,
            mediaRuns: 0,
            sessionAdmissions: 0,
            sessionMutations: 0,
            chatRuns: 0,
            queuedTurns: 0,
            terminalPersistence: 0,
            terminalSessions: 0,
            totalActive: 0,
          },
          blockers: [],
        };
      }
      throw new Error("unexpected rpc " + method);
    });

    // Recent telegram DM (30s ago < 10m quietMs) blocks with recent_human_activity; preflight runs LAST
    const recent = await readDeferredRestartProbe(
      {
        readGatewayRpc,
        getChatActivityCounts: () => ({ live: 0 }),
        nowMs: () => nowMs,
      },
      { quietMs: 600_000 },
    );
    expect(callOrder).toEqual(["sessions.list", "sessions.get", "gateway.restart.preflight"]);
    expect(recent.quiet).toBe(false);
    expect(recent.blockedBy).toContain("recent_human_activity");
    expect(recent.quietRemainingMs).toBe(570_000);

    // Non-zero preflight backgroundExecSessions blocks with active_work even when human quiet
    const activePreflight = await readDeferredRestartProbe(
      {
        readGatewayRpc: async (method) => {
          if (method === "sessions.list") {
            return {
              sessions: [{ key: "agent:main:telegram:dm:12345", lastInteractionAt: nowMs - 900_000 }],
              total: 1,
            };
          }
          return {
            safe: false,
            counts: { backgroundExecSessions: 1, totalActive: 1 },
            blockers: ["backgroundExecSessions"],
          };
        },
        getChatActivityCounts: () => ({ live: 0 }),
        nowMs: () => nowMs,
      },
      { quietMs: 600_000 },
    );
    expect(activePreflight.quiet).toBe(false);
    expect(activePreflight.blockedBy).toContain("active_work");
    expect(activePreflight.preflightActiveWorkCount).toBe(1);

    // Quiet: 0 active work + 15m since human interaction -> quiet: true
    const quietRes = await readDeferredRestartProbe(
      {
        readGatewayRpc: async (method) => {
          if (method === "sessions.list") {
            return {
              sessions: [
                { key: "agent:main:cron:nightly", lastInteractionAt: nowMs - 5_000 },
                { key: "agent:main:telegram:dm:12345", lastInteractionAt: nowMs - 900_000 },
              ],
              total: 2,
            };
          }
          return { safe: true, counts: { totalActive: 0 }, blockers: [] };
        },
        getChatActivityCounts: () => ({ live: 0 }),
        nowMs: () => nowMs,
      },
      { quietMs: 600_000 },
    );
    expect(quietRes.quiet).toBe(true);
    expect(quietRes.blockedBy).toEqual([]);
  });
});

describe("POST /api/gateway/restart deferred idle default, coalescing, idempotency, cooldown & overrides", () => {
  const createTestHarness = ({
    initialHash = "hash-v1",
    probeResult = null,
    presence = { state: "running" },
    asAgent = false,
    asAdmin = true,
    cooldownSeconds = 300,
  } = {}) => {
    const dir = trackTemp("deferred-api-");
    let nowMs = 10_000_000;
    let currentHash = initialHash;
    let managedGen = 1;
    let lastHumanTs = nowMs - 60_000;
    let preflightActive = 0;
    const readGatewayRpc = vi.fn(async (method) => {
      if (method === "sessions.list") {
        return {
          sessions: [{ key: "agent:main:telegram:dm:12345", lastInteractionAt: lastHumanTs }],
          total: 1,
        };
      }
      if (method === "gateway.restart.preflight") {
        return {
          safe: preflightActive === 0,
          counts: { totalActive: preflightActive },
          blockers: preflightActive > 0 ? ["embeddedRuns"] : [],
        };
      }
      throw new Error("unexpected rpc " + method);
    });
    const timers = [];
    const setTimer = (fn, ms) => {
      const entry = { fn, ms, cleared: false };
      timers.push(entry);
      return entry;
    };
    const clearTimer = (entry) => {
      if (entry) entry.cleared = true;
    };

    const restartRequiredState = createRestartRequiredState({
      isGatewayRunning: async () => presence.state === "running",
      stateDir: dir,
      flagStore: { read: () => null, write: () => {}, clear: () => {} },
      now: () => nowMs,
      getBootId: () => "boot-test",
    });
    restartRequiredState.reconcileOnBoot();

    const lastRestartStore = createLastRestartStore({
      managedDir: dir,
      bootId: "boot-test",
      now: () => nowMs,
    });

    const intentStore = createRestartIntentStore({
      managedDir: dir,
      now: () => nowMs,
      getBootId: () => "boot-test",
    });
    intentStore.reconcileOnBoot({});

    const restartCalls = [];
    const restartGateway = vi.fn(async (opts) => {
      restartCalls.push(opts);
      managedGen += 1;
      const hashAtSpawn = currentHash;
      opts?.onSpawn?.({
        generation: managedGen,
        bootId: "boot-test",
        effectiveInputsHash: hashAtSpawn,
        spawnedAt: nowMs,
      });
      return {
        ok: true,
        durationMs: 1200,
        downtimeMs: 300,
        how: "graceful",
        spawnGeneration: managedGen,
        spawnBootId: "boot-test",
        effectiveInputsHash: hashAtSpawn,
      };
    });

    const watchdog = {
      getStatus: vi.fn(() => ({ lifecycle: "running", degraded: false })),
      onExpectedRestart: vi.fn(),
      onExpectedRestartSettled: vi.fn(),
      recordOperationEvent: vi.fn(),
    };

    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      if (asAgent) {
        req.alphaclawActor = { type: "agent" };
      } else if (asAdmin) {
        req.alphaclawIdentity = { kind: "legacy", role: "admin" };
      } else {
        req.alphaclawIdentity = { kind: "member", role: "member", memberId: "mem-1" };
      }
      next();
    });

    const savedCooldown = process.env.ALPHACLAW_RESTART_COOLDOWN_SECONDS;
    process.env.ALPHACLAW_RESTART_COOLDOWN_SECONDS = String(cooldownSeconds);
    cleanupFns.push(() => {
      if (savedCooldown === undefined) delete process.env.ALPHACLAW_RESTART_COOLDOWN_SECONDS;
      else process.env.ALPHACLAW_RESTART_COOLDOWN_SECONDS = savedCooldown;
    });
    const { requestGatewayRestart, restartScheduler } = registerSystemRoutes({
      app,
      OPENCLAW_DIR: dir,
      kKnownVars: [],
      kReservedVars: [],
      isOnboarded: () => true,
      isGatewayRunning: async () => presence.state === "running",
      inspectGatewayPresence: async () => presence,
      restartGateway,
      restartRequiredState,
      restartIntentStore: intentStore,
      managedDir: dir,
      gatewayLifecycleLock: createGatewayLifecycleLock({ leaseMs: 60_000 }),
      watchdog,
      operationEvents: {
        createOperation: vi.fn(),
        publish: vi.fn(),
        complete: vi.fn(),
        fail: vi.fn(),
      },
      readGatewayRpc,
      getChatActivityCounts: () => ({ live: 0 }),
      getManagedGatewayGeneration: () => managedGen,
      computeCurrentLaunchInputsHash: () => currentHash,
      readLastRestartRecord: () => lastRestartStore.read(),
      getBootId: () => "boot-test",
      restartScheduleTimers: { now: () => nowMs, setTimer, clearTimer },
      agentSessionsCacheTtlMs: 0,
    });
    cleanupFns.push(() => restartScheduler?.beginDrain?.());

    return {
      app,
      dir,
      intentStore,
      restartRequiredState,
      lastRestartStore,
      restartGateway,
      restartCalls,
      watchdog,
      requestGatewayRestart,
      restartScheduler,
      stopRestartScheduler: () => restartScheduler?.beginDrain?.(),
      setNow: (v) => { nowMs = v; },
      advanceNow: (ms) => { nowMs += ms; },
      setHash: (h) => { currentHash = h; },
      setQuietState: ({ lastHumanAt, active = 0 }) => {
        if (lastHumanAt !== undefined) lastHumanTs = lastHumanAt;
        preflightActive = active;
      },
      fireActiveTimers: async () => {
        const due = timers.filter((t) => !t.cleared);
        for (const t of due) {
          t.cleared = true;
          await t.fn();
        }
      },
    };
  };

  it("defaults bare POST /api/gateway/restart to idle 202, coalesces duplicates, replays Idempotency-Key, and executes once quiet", async () => {
    const h = createTestHarness();
    h.restartRequiredState.markRequired("env_vars_changed");

    // 1. Bare POST defaults to idle 202 without restarting immediately
    const first = await request(h.app)
      .post("/api/gateway/restart")
      .set("Idempotency-Key", "deploy-run-1")
      .send({ reason: "apply new env" });
    expect(first.status).toBe(202);
    expect(first.body).toMatchObject({
      ok: true,
      status: "queued",
      restartStatus: "queued",
      coalesced: false,
      deduplicated: false,
      quietMs: 600_000,
    });
    expect(first.body.queueId).toMatch(/^rq_/);
    expect(h.restartGateway).not.toHaveBeenCalled();

    // 2. Duplicate POST with another key coalesces into the SAME queueId (preserving strictest quietMs)
    const second = await request(h.app)
      .post("/api/gateway/restart")
      .set("Idempotency-Key", "deploy-run-2")
      .send({ quietMinutes: 15 });
    expect(second.status).toBe(202);
    expect(second.body.queueId).toBe(first.body.queueId);
    expect(second.body.coalesced).toBe(true);
    expect(second.body.quietMs).toBe(900_000); // max(10m, 15m)

    // 3. Exact replay of deploy-run-1 returns deduplicated receipt; different params -> 409 conflict
    const replay = await request(h.app)
      .post("/api/gateway/restart")
      .set("Idempotency-Key", "deploy-run-1")
      .send({ reason: "apply new env" });
    expect(replay.status).toBe(202);
    expect(replay.body.deduplicated).toBe(true);
    expect(replay.body.queueId).toBe(first.body.queueId);

    const conflict = await request(h.app)
      .post("/api/gateway/restart")
      .set("Idempotency-Key", "deploy-run-1")
      .send({ quietMinutes: 2 });
    expect(conflict.status).toBe(409);
    expect(conflict.body.code).toBe("idempotency_key_conflict");

    // 4. Pre-POST receipt lookup via header and /:queueId work without collision
    const lookupByKey = await request(h.app)
      .get("/api/gateway/restart/requests")
      .set("Idempotency-Key", "deploy-run-1");
    expect(lookupByKey.status).toBe(202);
    expect(lookupByKey.body.queueId).toBe(first.body.queueId);

    const lookupById = await request(h.app).get(first.body.requestUrl);
    expect(lookupById.status).toBe(202);
    expect(lookupById.body.queueId).toBe(first.body.queueId);

    // Query-string idempotencyKey is rejected with 400
    const badQuery = await request(h.app).get("/api/gateway/restart/requests?idempotencyKey=deploy-run-1");
    expect(badQuery.status).toBe(400);
    expect(badQuery.body.code).toBe("invalid_idempotency_key");

    // 5. While busy, running a scheduler tick does NOT restart
    await h.restartScheduler.runTick();
    expect(h.restartGateway).not.toHaveBeenCalled();

    // 6. Once quiet (15m+ since human interaction), running a scheduler tick commits and runs ONE restart
    h.advanceNow(960_000);
    h.setQuietState({ active: 0 });
    await h.restartScheduler.runTick();
    expect(h.restartGateway).toHaveBeenCalledTimes(1);
    expect(h.restartCalls[0].ladder?.requireGracefulAsk).toBe(true);
    expect(h.restartCalls[0].trigger).toBe("deferred_idle");

    // 7. Terminal receipt reports succeeded on both keys!
    const done1 = await request(h.app)
      .get("/api/gateway/restart/requests")
      .set("Idempotency-Key", "deploy-run-1");
    expect(done1.status).toBe(200);
    expect(done1.body).toMatchObject({ ok: true, status: "succeeded", queueId: first.body.queueId });

    // 8. Spawn-verified cooldown returns 200 already_restarted when nothing changed
    const coolHit = await request(h.app).post("/api/gateway/restart").send({});
    expect(coolHit.status).toBe(200);
    expect(coolHit.body).toMatchObject({ ok: true, status: "already_restarted", alreadyRestarted: true });
    expect(h.restartGateway).toHaveBeenCalledTimes(1);

    // 9. Changing inputs hash invalidates cooldown immediately -> queues new idle restart!
    h.setHash("hash-v2-edited");
    const afterChange = await request(h.app).post("/api/gateway/restart").send({});
    expect(afterChange.status).toBe(202);
    expect(afterChange.body.status).toBe("queued");

    h.stopRestartScheduler();
  });

  it("enforces F9 stale-tab guard (?async=1 without X-AlphaClaw-Restart-Protocol: 2 -> 409 client_refresh_required)", async () => {
    const h = createTestHarness();
    const stale = await request(h.app).post("/api/gateway/restart?async=1").send({});
    expect(stale.status).toBe(409);
    expect(stale.body).toMatchObject({
      ok: false,
      code: "client_refresh_required",
      sideEffects: "none",
      recovery: "refresh_client",
    });
    expect(h.intentStore.getActiveIntent()).toBeNull();

    const modern = await request(h.app)
      .post("/api/gateway/restart?async=1")
      .set("X-AlphaClaw-Restart-Protocol", "2")
      .send({});
    expect(modern.status).toBe(202);
    expect(modern.body.status).toBe("queued");
    h.stopRestartScheduler();
  });

  it("enforces agent human-only deny on when:now / force:true / shortened quietMinutes, while permitting idle default", async () => {
    const h = createTestHarness({ asAgent: true });

    const denyNow = await request(h.app).post("/api/gateway/restart").send({ when: "now" });
    expect(denyNow.status).toBe(403);
    expect(denyNow.body.code).toBe("human_required");

    const denyForce = await request(h.app).post("/api/gateway/restart").send({ force: true });
    expect(denyForce.status).toBe(403);
    expect(denyForce.body.code).toBe("human_required");

    const denyShort = await request(h.app).post("/api/gateway/restart").send({ quietMinutes: 1 });
    expect(denyShort.status).toBe(403);
    expect(denyShort.body.code).toBe("human_required");

    const allowIdle = await request(h.app).post("/api/gateway/restart").send({ source: "my_bot" });
    expect(allowIdle.status).toBe(202);
    expect(allowIdle.body.requestedBy).toMatchObject({
      principal: "agent",
      reportedClient: "agent-cli",
      source: "agent:my_bot",
    });

    // Verify admin-manifest tierResolver matches the exact policy
    const op = findOp("POST", "/api/gateway/restart");
    expect(op.tierResolver({ body: {} })).toBe("dangerous");
    expect(op.tierResolver({ body: { when: "idle" } })).toBe("dangerous");
    expect(op.tierResolver({ body: { when: "now" } })).toBe("denied");
    expect(op.tierResolver({ body: { force: true } })).toBe("denied");
    expect(op.tierResolver({ body: { quietMinutes: 0 } })).toBe("denied");
    expect(op.denyResponse().code).toBe("human_required");

    h.stopRestartScheduler();
  });

  it("supports conditional cancel by queueId and human force override superseding waiting idle intent", async () => {
    const h = createTestHarness();
    const queued = await request(h.app)
      .post("/api/gateway/restart")
      .set("Idempotency-Key", "cancel-test")
      .send({});
    expect(queued.status).toBe(202);

    // Mismatched queueId fails cleanly with 409 queue_id_mismatch
    const mismatch = await request(h.app).delete("/api/gateway/restart/schedule?queueId=rq_wrong");
    expect(mismatch.status).toBe(409);
    expect(mismatch.body.code).toBe("queue_id_mismatch");

    // Matching queueId cancels cleanly
    const okCancel = await request(h.app).delete(
      `/api/gateway/restart/schedule?queueId=${queued.body.queueId}`,
    );
    expect(okCancel.status).toBe(200);
    expect(okCancel.body).toMatchObject({ ok: true, cancelled: true, status: "cancelled" });

    // Queue again, then human force override supersedes waiting intent cleanly
    const queued2 = await request(h.app)
      .post("/api/gateway/restart")
      .set("Idempotency-Key", "superseded-key")
      .send({});
    expect(queued2.status).toBe(202);

    const forced = await request(h.app)
      .post("/api/gateway/restart")
      .send({ when: "now", force: true });
    expect(forced.status).toBe(200);
    expect(h.restartGateway).toHaveBeenCalledTimes(1);

    const oldReceipt = await request(h.app)
      .get("/api/gateway/restart/requests")
      .set("Idempotency-Key", "superseded-key");
    expect(oldReceipt.status).toBe(200);
    expect(oldReceipt.body.status).toBe("superseded");

    h.stopRestartScheduler();
  });

  it("dismissing banner preserves active deferred intent and deferred_restart_requested reason", async () => {
    const h = createTestHarness();
    const queued = await request(h.app).post("/api/gateway/restart").send({});
    expect(queued.status).toBe(202);
    expect(h.restartRequiredState.hasReason("deferred_restart_requested")).toBe(true);

    const dismiss = await request(h.app).post("/api/restart-status/dismiss");
    expect(dismiss.status).toBe(200);
    expect(h.intentStore.getActiveIntent()?.queueId).toBe(queued.body.queueId);
    expect(h.restartRequiredState.hasReason("deferred_restart_requested")).toBe(true);
    h.stopRestartScheduler();
  });

  it("never clears a config edit added after spawn (F7/F8) and invalidates cooldown on every failure mode", async () => {
    const h = createTestHarness();
    h.restartRequiredState.markRequired("env_vars_changed");
    let postSpawnDone = false;
    h.restartGateway.mockImplementationOnce(async (opts) => {
      opts?.onSpawn?.({ generation: 2, bootId: "boot-test", effectiveInputsHash: "hash-v1", spawnedAt: 10_000_000 });
      // Edit lands AFTER spawn, BEFORE ready!
      h.restartRequiredState.markRequired("model_config_changed");
      postSpawnDone = true;
      return { ok: true, durationMs: 500, downtimeMs: 100, how: "graceful", generation: 2, effectiveInputsHash: "hash-v1" };
    });

    const immediate = await request(h.app).post("/api/gateway/restart").send({ when: "now" });
    expect(immediate.status).toBe(200);
    expect(postSpawnDone).toBe(true);
    // The post-spawn reason MUST remain pending!
    expect(h.restartRequiredState.hasReason("model_config_changed")).toBe(true);
    expect(h.restartRequiredState.hasReason("env_vars_changed")).toBe(false);

    // Cooldown MUST NOT hit because model_config_changed is newer than coveredReasonRevision!
    const next = await request(h.app).post("/api/gateway/restart").send({});
    expect(next.status).toBe(202);
    expect(next.body.status).toBe("queued");
    h.stopRestartScheduler();
  });

  it("cancels cleanly during provisional checking phase without starting gateway restart (F5)", async () => {
    const dir = trackTemp("deferred-provisional-");
    let nowMs = 20_000_000;
    let releasePrepare;
    const prepareStarted = new Promise((resolve) => {
      // resolved inside prepareGatewayLaunch
      releasePrepare = resolve;
    });
    let resolvePrepareHold;
    const prepareGatewayLaunch = vi.fn(() => {
      releasePrepare();
      return new Promise((resolve) => {
        resolvePrepareHold = () => resolve({ ok: true });
      });
    });

    const lock = createGatewayLifecycleLock({ leaseMs: 60_000 });
    const restartRequiredState = createRestartRequiredState({
      isGatewayRunning: async () => true,
      stateDir: dir,
      flagStore: { read: () => null, write: () => {}, clear: () => {} },
      now: () => nowMs,
      getBootId: () => "boot-prov",
    });
    restartRequiredState.reconcileOnBoot();
    const intentStore = createRestartIntentStore({ managedDir: dir, now: () => nowMs, getBootId: () => "boot-prov" });
    intentStore.reconcileOnBoot({});
    const restartGateway = vi.fn(async () => ({ ok: true, durationMs: 100 }));

    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.alphaclawIdentity = { kind: "legacy", role: "admin" };
      next();
    });
    const { restartScheduler } = registerSystemRoutes({
      app,
      OPENCLAW_DIR: dir,
      kKnownVars: [],
      kReservedVars: [],
      isOnboarded: () => true,
      isGatewayRunning: async () => true,
      inspectGatewayPresence: async () => ({ state: "running" }),
      restartGateway,
      prepareGatewayLaunch,
      restartRequiredState,
      restartIntentStore: intentStore,
      managedDir: dir,
      gatewayLifecycleLock: lock,
      watchdog: { getStatus: () => ({ lifecycle: "running" }), onExpectedRestart: vi.fn(), onExpectedRestartSettled: vi.fn(), recordOperationEvent: vi.fn() },
      readGatewayRpc: async (method) =>
        method === "sessions.list"
          ? { sessions: [{ key: "agent:main:telegram:dm:1", lastInteractionAt: nowMs - 900_000 }], total: 1 }
          : { safe: true, counts: { totalActive: 0 }, blockers: [] },
      getChatActivityCounts: () => ({ live: 0 }),
      getManagedGatewayGeneration: () => 1,
      computeCurrentLaunchInputsHash: () => "h1",
      getBootId: () => "boot-prov",
      restartScheduleTimers: { now: () => nowMs, setTimer: () => ({ unref: () => {} }), clearTimer: () => {} },
      agentSessionsCacheTtlMs: 0,
    });

    const queued = await request(app).post("/api/gateway/restart").send({});
    expect(queued.status).toBe(202);
    const tickPromise = restartScheduler.runTick();
    await prepareStarted;
    // Mid-provisional checking: status shows checking, lock is held, DELETE cancels cleanly!
    expect(restartScheduler.getStatus().checking).toBe(true);
    const cancelled = await request(app).delete(`/api/gateway/restart/schedule?queueId=${queued.body.queueId}`);
    expect(cancelled.status).toBe(200);
    resolvePrepareHold();
    await tickPromise;
    expect(restartGateway).not.toHaveBeenCalled();
    expect(lock.getActiveOperation()).toBeNull();
    restartScheduler.beginDrain();
  });

  it("stops retrying on prelaunch_refused, preserves timed schedule precedence, and isolates members", async () => {
    const dir = trackTemp("deferred-prelaunch-");
    let nowMs = 30_000_000;
    const restartRequiredState = createRestartRequiredState({
      isGatewayRunning: async () => true,
      stateDir: dir,
      flagStore: { read: () => null, write: () => {}, clear: () => {} },
      now: () => nowMs,
      getBootId: () => "boot-pre",
    });
    restartRequiredState.reconcileOnBoot();
    restartRequiredState.markRequired("env_vars_changed");
    const intentStore = createRestartIntentStore({ managedDir: dir, now: () => nowMs, getBootId: () => "boot-pre" });
    intentStore.reconcileOnBoot({});

    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      if (req.headers["x-as-member"] === "1") {
        req.alphaclawIdentity = { kind: "member", role: "member", memberId: "m-42" };
      } else {
        req.alphaclawIdentity = { kind: "legacy", role: "admin" };
      }
      next();
    });
    const { restartScheduler } = registerSystemRoutes({
      app,
      OPENCLAW_DIR: dir,
      kKnownVars: [],
      kReservedVars: [],
      isOnboarded: () => true,
      isGatewayRunning: async () => true,
      inspectGatewayPresence: async () => ({ state: "running" }),
      restartGateway: vi.fn(async () => ({ ok: true, durationMs: 100 })),
      prepareGatewayLaunch: vi.fn(async () => {
        const err = new Error("Required plugin missing");
        err.code = "required_plugins_hold";
        throw err;
      }),
      restartRequiredState,
      restartIntentStore: intentStore,
      managedDir: dir,
      gatewayLifecycleLock: createGatewayLifecycleLock({ leaseMs: 60_000 }),
      watchdog: { getStatus: () => ({ lifecycle: "running" }), onExpectedRestart: vi.fn(), onExpectedRestartSettled: vi.fn(), recordOperationEvent: vi.fn() },
      readGatewayRpc: async (method) =>
        method === "sessions.list"
          ? { sessions: [{ key: "agent:main:telegram:dm:1", lastInteractionAt: nowMs - 900_000 }], total: 1 }
          : { safe: true, counts: { totalActive: 0 }, blockers: [] },
      getChatActivityCounts: () => ({ live: 0 }),
      getManagedGatewayGeneration: () => 1,
      computeCurrentLaunchInputsHash: () => "h1",
      getBootId: () => "boot-pre",
      restartScheduleTimers: { now: () => nowMs, setTimer: () => ({ unref: () => {} }), clearTimer: () => {} },
      agentSessionsCacheTtlMs: 0,
    });

    // Timed schedule is NOT displaced by idle request (409 schedule_conflict)
    const futureIso = new Date(nowMs + 3_600_000).toISOString();
    const timed = await request(app).post("/api/gateway/restart/schedule").send({ at: futureIso });
    expect(timed.status).toBe(200);
    const conflict = await request(app).post("/api/gateway/restart").send({});
    expect(conflict.status).toBe(409);
    expect(conflict.body.code).toBe("schedule_conflict");
    await request(app).delete("/api/gateway/restart/schedule");

    // Idle request hits prelaunch_refused -> stops retrying & refuses follow-up idle with 409
    const queued = await request(app).post("/api/gateway/restart").send({});
    expect(queued.status).toBe(202);
    await restartScheduler.runTick();
    expect(intentStore.getActiveIntent()?.state).toBe("prelaunch_refused");

    const blockedFollowUp = await request(app).post("/api/gateway/restart").send({});
    expect(blockedFollowUp.status).toBe(409);
    expect(blockedFollowUp.body.restartStatus).toBe("prelaunch_refused");

    // Member gets coarse status only (canControlRestarts=false, no requestedBy/requestUrl) and 403 on /requests
    const memberStatus = await request(app).get("/api/restart-status").set("x-as-member", "1");
    expect(memberStatus.status).toBe(200);
    expect(memberStatus.body.capabilities).toEqual({ canControlRestarts: false });
    expect(memberStatus.body.deferredRestart.requestedBy).toBeUndefined();
    expect(memberStatus.body.deferredRestart.requestUrl).toBeUndefined();

    const memberReceipt = await request(app)
      .get(`/api/gateway/restart/requests/${queued.body.queueId}`)
      .set("x-as-member", "1");
    expect(memberReceipt.status).toBe(403);
    expect(memberReceipt.body.code).toBe("admin_required");
    restartScheduler.beginDrain();
  });
});

describe("automated channel deferral (D1), relay guard, and CLI strict response validation", () => {
  it("defers agent channel create/delete restarts to when:idle while keeping human UI immediate", async () => {
    const createChannelAccount = vi.fn(async (_input, opts) => {
      if (opts?.deferRestart) {
        const queued = await opts.deferRestart({ source: "channels_create", reason: "channel added" });
        return { ok: true, deferredRestart: queued };
      }
      return { ok: true, immediate: true };
    });
    const requestGatewayRestart = vi.fn(async (opts) => ({
      ok: true,
      status: "queued",
      queueId: "rq_chan_1",
      requestUrl: "/api/gateway/restart/requests/rq_chan_1",
      opts,
    }));
    const restartRequiredState = { markRequired: vi.fn() };

    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      if (req.headers["x-test-agent"] === "1") req.alphaclawActor = { type: "agent" };
      else req.alphaclawIdentity = { kind: "legacy", role: "admin" };
      next();
    });
    registerAgentRoutes({
      app,
      agentsService: {
        createChannelAccount,
        updateChannelAccount: vi.fn(),
        deleteChannelAccount: vi.fn(),
      },
      restartRequiredState,
      requestGatewayRestart,
    });

    const agentRes = await request(app)
      .post("/api/channels/accounts")
      .set("x-test-agent", "1")
      .send({ provider: "telegram", name: "Bot", token: "123:abc", agentId: "main" });
    expect(agentRes.status).toBe(201);
    expect(requestGatewayRestart).toHaveBeenCalledWith(
      expect.objectContaining({ when: "idle", principal: "agent" }),
    );
    expect(restartRequiredState.markRequired).toHaveBeenCalledWith(
      "channel_config_changed",
      expect.any(Object),
    );

    const humanRes = await request(app)
      .post("/api/channels/accounts")
      .send({ provider: "telegram", name: "Bot2", token: "123:def", agentId: "main" });
    expect(humanRes.status).toBe(201);
    expect(humanRes.body.immediate).toBe(true);
    expect(requestGatewayRestart).toHaveBeenCalledTimes(1);
  });

  it("handles relay queued, already_restarted, and transport_uncertain cleanly", async () => {
    const dir = trackTemp("relay-guard-");
    fs.mkdirSync(path.join(dir, "relay"), { recursive: true });
    fs.writeFileSync(path.join(dir, "relay", "internal.secret"), "a".repeat(64), { mode: 0o600 });

    let mode = "queued";
    const server = http.createServer((req, res) => {
      if (mode === "html") {
        res.statusCode = 202;
        res.setHeader("Content-Type", "text/html");
        res.end("<html>proxy glitch</html>");
        return;
      }
      res.setHeader("Content-Type", "application/json");
      if (mode === "already_restarted") {
        res.statusCode = 200;
        res.end(
          JSON.stringify({
            ok: true,
            status: "already_restarted",
            alreadyRestarted: true,
            coalesced: true,
            operationId: "op-cool-1",
            source: "relay:ALPH-85",
          }),
        );
        return;
      }
      res.statusCode = 202;
      res.end(
        JSON.stringify({
          ok: true,
          status: "queued",
          queueId: "rq_rel_1",
          requestUrl: "/api/gateway/restart/requests/rq_rel_1",
          source: "relay:ALPH-85",
        }),
      );
    });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    try {
      const env = { PORT: String(server.address().port) };
      const q = await relayGuardRequestRestart({ rootDir: dir, messageId: "501", env });
      expect(q).toMatchObject({ ok: true, status: "queued", queueId: "rq_rel_1" });

      mode = "already_restarted";
      const cool = await relayGuardRequestRestart({ rootDir: dir, messageId: "502", env });
      expect(cool).toMatchObject({ ok: true, status: "already_restarted", alreadyRestarted: true });

      mode = "html";
      const unc = await relayGuardRequestRestart({ rootDir: dir, messageId: "503", env });
      expect(unc).toMatchObject({ ok: false, code: "transport_uncertain", outcome: "unknown_after_send" });
    } finally {
      await new Promise((r) => server.close(r));
    }
  });

  it("supports CLI --idempotency-key / --confirm-id and rejects malformed 2xx restart responses", async () => {
    const tokenStore = require("../../lib/server/agent-admin/token-store");
    const dir = trackTemp("cli-admin-");
    const openclawDir = path.join(dir, ".openclaw");
    fs.mkdirSync(openclawDir, { recursive: true });
    tokenStore.ensureToken({ openclawDir });

    const seenHeaders = [];
    let responseMode = "valid";
    const server = http.createServer((req, res) => {
      seenHeaders.push({
        url: req.url,
        method: req.method,
        idem: req.headers["idempotency-key"],
        confirm: req.headers["x-alphaclaw-confirm-id"],
      });
      if (responseMode === "html") {
        res.statusCode = 202;
        res.setHeader("Content-Type", "text/html");
        res.end("<html>proxy error</html>");
        return;
      }
      if (responseMode === "bad_schema") {
        res.statusCode = 202;
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ ok: true, mystery: true }));
        return;
      }
      res.statusCode = 202;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ ok: true, status: "queued", queueId: "rq_cli_1" }));
    });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const port = String(server.address().port);
      const okCode = await runAdminCommand({
        rootDir: dir,
        argv: [
          "POST",
          "/api/gateway/restart",
          "--port",
          port,
          "--idempotency-key",
          "cli-run-9",
          "--confirm-id",
          "cfm-1",
          "--json",
        ],
      });
      expect(okCode).toBe(0);
      expect(seenHeaders[0]).toMatchObject({
        method: "POST",
        url: "/api/gateway/restart",
        idem: "cli-run-9",
        confirm: "cfm-1",
      });

      responseMode = "html";
      const htmlCode = await runAdminCommand({
        rootDir: dir,
        argv: ["POST", "/api/gateway/restart", "--port", port, "--json"],
      });
      expect(htmlCode).toBe(1);

      responseMode = "bad_schema";
      const badCode = await runAdminCommand({
        rootDir: dir,
        argv: ["POST", "/api/gateway/restart", "--port", port, "--json"],
      });
      expect(badCode).toBe(1);
    } finally {
      stdoutSpy.mockRestore();
      stderrSpy.mockRestore();
      await new Promise((r) => server.close(r));
    }
  });

  it("CLI accepts already_restarted with null operationId (post-boot/watchdog cooldown)", async () => {
    const tokenStore = require("../../lib/server/agent-admin/token-store");
    const dir = trackTemp("cli-cool-null-");
    const openclawDir = path.join(dir, ".openclaw");
    fs.mkdirSync(openclawDir, { recursive: true });
    tokenStore.ensureToken({ openclawDir });

    const server = http.createServer((_req, res) => {
      res.statusCode = 200;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ ok: true, status: "already_restarted", alreadyRestarted: true, operationId: null }));
    });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const port = String(server.address().port);
      const code = await runAdminCommand({
        rootDir: dir,
        argv: ["POST", "/api/gateway/restart", "--port", port, "--json"],
      });
      expect(code).toBe(0);
    } finally {
      stdoutSpy.mockRestore();
      stderrSpy.mockRestore();
      await new Promise((r) => server.close(r));
    }
  });
});

describe("state-matrix & review regression coverage (Pass 1 fixes)", () => {
  it("idle × applied_by_other_launch: settles pre-spawn reasons, keeps post-spawn reasons queued, preserves same-launch cooldown metadata", () => {
    const dir = trackTemp("applied-by-other-");
    let clock = 1_700_000_000_000;
    const store = createRestartIntentStore({
      intentFilePath: path.join(dir, kRestartIntentFileName),
      now: () => clock,
      getBootId: () => "boot-1",
    });
    const rrs = createRestartRequiredState({
      isGatewayRunning: async () => true,
      now: () => clock,
      stateDir: dir,
      flagStore: { read: () => null, write: () => null, clear: () => {} },
    });
    rrs.setOnAppliedByLaunch(({ by, generation, coveredReasonRevision, hasUncoveredReasons, effectiveInputsHash }) => {
      store.onVerifiedManagedLaunch({
        by,
        coveredReasonRevision,
        hasUncoveredReasons,
        spawnGeneration: generation,
        spawnBootId: "boot-1",
        effectiveInputsHash,
      });
    });

    // Case A: Launch spawned BEFORE edit -> post-spawn idle intent MUST remain queued!
    const earlyLaunchAt = clock;
    clock += 5_000;
    rrs.markRequired("env_vars_changed");
    const postSpawn = store.admitIdleIntent({
      quietMs: 600_000,
      reasonRevision: rrs.getReasonRevision(),
      requestedBy: { principal: "agent", source: "agent:restart" },
    });
    rrs.markAppliedByLaunch({
      launchedAt: earlyLaunchAt,
      generation: 2,
      effectiveInputsHash: "hash-early",
    });
    expect(store.getActiveIntent()?.queueId).toBe(postSpawn.intent.queueId);

    // Case B: Launch spawned AFTER edit -> settles idle intent as applied_by_other!
    clock += 5_000;
    const coveringLaunchAt = clock;
    rrs.markAppliedByLaunch({
      launchedAt: coveringLaunchAt,
      generation: 3,
      effectiveInputsHash: "hash-cover",
    });
    expect(store.getActiveIntent()).toBeNull();
    const lookup = store.lookupByQueueId({ queueId: postSpawn.intent.queueId, isAdmin: true });
    expect(lookup?.receipt?.status).toBe("applied_by_other");

    // Case C: Duplicate verification for the same boot+generation preserves richer operationId & hash.
    store.commitImmediateIntent({
      operationId: "op-rich-1",
      reasonRevision: rrs.getReasonRevision(),
      requestedBy: { principal: "session_owner", source: "api:restart" },
      executedBy: { principal: "session_owner", source: "api:restart", trigger: "immediate" },
    });
    store.settleCommittedSuccess({
      operationId: "op-rich-1",
      spawnGeneration: 4,
      spawnBootId: "boot-1",
      effectiveInputsHash: "hash-rich-4",
      coveredReasonRevision: 5,
    });
    store.onVerifiedManagedLaunch({
      operationId: null,
      spawnGeneration: 4,
      spawnBootId: "boot-1",
      effectiveInputsHash: null,
      coveredReasonRevision: 1,
    });
    expect(store.getLastVerifiedLaunch()).toMatchObject({
      operationId: "op-rich-1",
      effectiveInputsHash: "hash-rich-4",
      coveredReasonRevision: 5,
      spawnGeneration: 4,
    });
  });

  it("at × dismiss cancels timed schedule while idle × dismiss preserves idle queue", async () => {
    const dir = trackTemp("dismiss-at-");
    let nowMs = 1_700_000_000_000;
    const intentStore = createRestartIntentStore({
      intentFilePath: path.join(dir, kRestartIntentFileName),
      now: () => nowMs,
      getBootId: () => "boot-1",
    });
    const restartRequiredState = createRestartRequiredState({
      isGatewayRunning: async () => true,
      now: () => nowMs,
      stateDir: dir,
      flagStore: { read: () => null, write: () => null, clear: () => {} },
    });
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.alphaclawIdentity = { kind: "legacy", role: "admin" };
      next();
    });
    const { restartScheduler } = registerSystemRoutes({
      app,
      OPENCLAW_DIR: dir,
      kKnownVars: [],
      kReservedVars: [],
      isOnboarded: () => true,
      isGatewayRunning: async () => true,
      restartGateway: vi.fn(async () => ({ ok: true })),
      restartRequiredState,
      restartIntentStore: intentStore,
      managedDir: dir,
      restartScheduleTimers: { now: () => nowMs, setTimer: () => ({ unref() {} }), clearTimer: () => {} },
      agentSessionsCacheTtlMs: 0,
    });
    cleanupFns.push(() => restartScheduler.beginDrain());

    restartRequiredState.markRequired("env_vars_changed");
    const scheduled = await request(app)
      .post("/api/gateway/restart/schedule")
      .send({ at: new Date(nowMs + 3_600_000).toISOString() });
    expect(scheduled.status).toBe(200);
    expect(intentStore.getActiveIntent()?.mode).toBe("at");

    const dismissAt = await request(app).post("/api/restart-status/dismiss");
    expect(dismissAt.status).toBe(200);
    expect(intentStore.getActiveIntent()).toBeNull();
    expect(dismissAt.body.restartRequired).toBe(false);

    // Replacing a synthetic-only idle intent with a timed schedule transfers synthetic reason so banner stays visible.
    const idleRes = await request(app).post("/api/gateway/restart").send({});
    expect(idleRes.status).toBe(202);
    const sched2 = await request(app)
      .post("/api/gateway/restart/schedule")
      .send({ at: new Date(nowMs + 3_600_000).toISOString() });
    expect(sched2.status).toBe(200);
    const statusAfterReplace = await request(app).get("/api/restart-status");
    expect(statusAfterReplace.body.restartRequired).toBe(true);
    expect(statusAfterReplace.body.schedule?.at).toBe(nowMs + 3_600_000);
  });

  it("idle × post_commit_failure suspends intent without retry and refuses follow-up idle POST with 409", async () => {
    const dir = trackTemp("post-commit-fail-");
    let nowMs = 1_700_000_000_000;
    const intentStore = createRestartIntentStore({
      intentFilePath: path.join(dir, kRestartIntentFileName),
      now: () => nowMs,
      getBootId: () => "boot-1",
    });
    const restartRequiredState = createRestartRequiredState({
      isGatewayRunning: async () => true,
      now: () => nowMs,
      stateDir: dir,
      flagStore: { read: () => null, write: () => null, clear: () => {} },
    });
    const restartGateway = vi.fn(async () => {
      throw new Error("gateway exited during start");
    });
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.alphaclawIdentity = { kind: "legacy", role: "admin" };
      next();
    });
    const { restartScheduler } = registerSystemRoutes({
      app,
      OPENCLAW_DIR: dir,
      kKnownVars: [],
      kReservedVars: [],
      isOnboarded: () => true,
      isGatewayRunning: async () => true,
      inspectGatewayPresence: async () => ({ state: "running" }),
      restartGateway,
      restartRequiredState,
      restartIntentStore: intentStore,
      managedDir: dir,
      gatewayLifecycleLock: createGatewayLifecycleLock({ leaseMs: 60_000 }),
      readGatewayRpc: async (method) =>
        method === "gateway.restart.preflight"
          ? { safe: true, counts: { totalActive: 0 }, blockers: [] }
          : { sessions: [], total: 0 },
      getChatActivityCounts: () => ({ live: 0 }),
      restartScheduleTimers: { now: () => nowMs, setTimer: () => ({ unref() {} }), clearTimer: () => {} },
      agentSessionsCacheTtlMs: 0,
    });
    cleanupFns.push(() => restartScheduler.beginDrain());

    const q = await request(app).post("/api/gateway/restart").send({});
    expect(q.status).toBe(202);
    await restartScheduler.runTick();

    const active = intentStore.getActiveIntent();
    expect(active?.state).toBe("suspended_failed");
    expect(active?.failure?.operationId).toBeTruthy();
    expect(restartGateway).toHaveBeenCalledTimes(1);

    // Next scheduler tick must NOT retry a suspended_failed intent.
    await restartScheduler.runTick();
    expect(restartGateway).toHaveBeenCalledTimes(1);

    const followUp = await request(app).post("/api/gateway/restart").send({});
    expect(followUp.status).toBe(409);
    expect(followUp.body.code).toBe("restart_suspended_failed");
  });

  it("now × boot_reconcile settles unverified to interrupted and verified via lastRestartStore.read() directly to succeeded with finishedAt", () => {
    const dir = trackTemp("now-boot-reconcile-");
    const filePath = path.join(dir, kRestartIntentFileName);

    // Case 1: unverified immediate intent -> interrupted receipt, activeIntent null
    const storeA = createRestartIntentStore({ intentFilePath: filePath, getBootId: () => "boot-A" });
    const c1 = storeA.commitImmediateIntent({
      operationId: "op-now-unverified",
      reasonRevision: 1,
      requestedBy: { principal: "session_owner", source: "api:restart" },
      executedBy: { principal: "session_owner", source: "api:restart", trigger: "immediate" },
    });
    const storeB = createRestartIntentStore({ intentFilePath: filePath, getBootId: () => "boot-B" });
    storeB.reconcileOnBoot({ lastRestartRecord: null, lastOperationRecord: null });
    expect(storeB.getActiveIntent()).toBeNull();
    expect(storeB.lookupByQueueId({ queueId: c1.intent.queueId, isAdmin: true })?.receipt?.status).toBe("interrupted");

    // Case 2: verified via lastRestartStore.read() direct shape (no .lastRestart wrapper)
    const finishedAt = Date.now() - 5_000;
    const boxStore = createLastRestartStore({ managedDir: dir, bootId: "boot-B", nowFn: () => finishedAt });
    boxStore.recorder.requested({
      opId: "op-box-verified",
      source: "api:restart",
      reason: "test",
      restartClass: "routine",
    });
    boxStore.recorder.finished({
      opId: "op-box-verified",
      outcome: "ready",
      durationMs: 3000,
      downtimeMs: 1200,
      how: "sigterm",
    });
    const c2 = storeB.commitImmediateIntent({
      operationId: "op-box-verified",
      reasonRevision: 2,
      requestedBy: { principal: "session_owner", source: "api:restart" },
      executedBy: { principal: "session_owner", source: "api:restart", trigger: "immediate" },
    });
    const storeC = createRestartIntentStore({ intentFilePath: filePath, getBootId: () => "boot-C" });
    storeC.reconcileOnBoot({ lastRestartRecord: boxStore.read(), lastOperationRecord: null });
    expect(storeC.getActiveIntent()).toBeNull();
    const rec = storeC.lookupByQueueId({ queueId: c2.intent.queueId, isAdmin: true })?.receipt;
    expect(rec?.status).toBe("succeeded");
    expect(rec?.completedAt).toBe(finishedAt);
  });

  it("when:now override during checking supersedes provisional hold (never 409) and runs only the override", async () => {
    const dir = trackTemp("override-checking-");
    let nowMs = 1_700_000_000_000;
    const intentStore = createRestartIntentStore({
      intentFilePath: path.join(dir, kRestartIntentFileName),
      now: () => nowMs,
      getBootId: () => "boot-1",
    });
    const restartRequiredState = createRestartRequiredState({
      isGatewayRunning: async () => true,
      now: () => nowMs,
      stateDir: dir,
      flagStore: { read: () => null, write: () => null, clear: () => {} },
    });
    let releasePrepare = null;
    let enteredPrepare = null;
    let writerExited = false;
    const prepareEntered = new Promise((r) => { enteredPrepare = r; });
    const prepareGatewayLaunch = vi.fn(async ({ signal } = {}) => {
      enteredPrepare();
      await new Promise((r) => {
        releasePrepare = r;
        signal?.addEventListener?.("abort", () => r(), { once: true });
      });
      writerExited = true;
      return { ok: true };
    });
    const restartGateway = vi.fn(async () => {
      expect(writerExited).toBe(true);
      return { ok: true, durationMs: 200, downtimeMs: 50, how: "graceful", generation: 2 };
    });
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.alphaclawIdentity = { kind: "legacy", role: "admin" };
      next();
    });
    const { restartScheduler } = registerSystemRoutes({
      app,
      OPENCLAW_DIR: dir,
      kKnownVars: [],
      kReservedVars: [],
      isOnboarded: () => true,
      isGatewayRunning: async () => true,
      inspectGatewayPresence: async () => ({ state: "running" }),
      restartGateway,
      prepareGatewayLaunch,
      restartRequiredState,
      restartIntentStore: intentStore,
      managedDir: dir,
      gatewayLifecycleLock: createGatewayLifecycleLock({ leaseMs: 60_000 }),
      readGatewayRpc: async (method) =>
        method === "gateway.restart.preflight"
          ? { safe: true, counts: { totalActive: 0 }, blockers: [] }
          : { sessions: [], total: 0 },
      getChatActivityCounts: () => ({ live: 0 }),
      restartScheduleTimers: { now: () => nowMs, setTimer: () => ({ unref() {} }), clearTimer: () => {} },
      agentSessionsCacheTtlMs: 0,
    });
    cleanupFns.push(() => restartScheduler.beginDrain());

    const queued = await request(app).post("/api/gateway/restart").send({});
    expect(queued.status).toBe(202);
    const tickPromise = restartScheduler.runTick();
    await prepareEntered;
    expect(restartScheduler.getStatus().checking).toBe(true);

    // Override while checking holds lifecycle lock — MUST succeed (202), NOT 409!
    const override = await request(app).post("/api/gateway/restart?async=1").send({ when: "now" });
    expect(override.status).toBe(202);
    expect(override.body.status).toBe("started");

    // Unblock provisional prepare — the superseded deferred cycle MUST NOT commit or run a second restart!
    releasePrepare();
    await tickPromise;
    await vi.waitFor(() => expect(restartGateway).toHaveBeenCalledTimes(1));
    expect(intentStore.lookupByQueueId({ queueId: queued.body.queueId, isAdmin: true })?.receipt?.status).toBe("superseded");
  });

  it("second when:now joining restartInFlight records its Idempotency-Key alias and refuses uncovered newer edits (409)", async () => {
    const dir = trackTemp("attach-alias-");
    let nowMs = 1_700_000_000_000;
    const intentStore = createRestartIntentStore({
      intentFilePath: path.join(dir, kRestartIntentFileName),
      now: () => nowMs,
      getBootId: () => "boot-1",
    });
    const restartRequiredState = createRestartRequiredState({
      isGatewayRunning: async () => true,
      now: () => nowMs,
      stateDir: dir,
      flagStore: { read: () => null, write: () => null, clear: () => {} },
    });
    let finishRestart = null;
    const restartGateway = vi.fn(
      () =>
        new Promise((resolve) => {
          finishRestart = () => resolve({ ok: true, durationMs: 250, downtimeMs: 50, how: "graceful", generation: 2 });
        }),
    );
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.alphaclawIdentity = { kind: "legacy", role: "admin" };
      next();
    });
    const { restartScheduler } = registerSystemRoutes({
      app,
      OPENCLAW_DIR: dir,
      kKnownVars: [],
      kReservedVars: [],
      isOnboarded: () => true,
      isGatewayRunning: async () => true,
      restartGateway,
      restartRequiredState,
      restartIntentStore: intentStore,
      managedDir: dir,
      gatewayLifecycleLock: createGatewayLifecycleLock({ leaseMs: 60_000 }),
      restartScheduleTimers: { now: () => nowMs, setTimer: () => ({ unref() {} }), clearTimer: () => {} },
      agentSessionsCacheTtlMs: 0,
    });
    cleanupFns.push(() => restartScheduler.beginDrain());

    restartRequiredState.markRequired("env_vars_changed");
    const first = await request(app)
      .post("/api/gateway/restart?async=1")
      .set("Idempotency-Key", "now-k1")
      .send({ when: "now" });
    expect(first.status).toBe(202);

    // Joiner with fresh Idempotency-Key before any new edit attaches and records alias!
    const joiner = await request(app)
      .post("/api/gateway/restart?async=1")
      .set("Idempotency-Key", "now-k2")
      .send({ when: "now" });
    expect(joiner.status).toBe(202);
    expect(joiner.body.attached).toBe(true);

    const lookupJoiner = await request(app)
      .get("/api/gateway/restart/requests")
      .set("Idempotency-Key", "now-k2");
    expect(lookupJoiner.status).toBe(202);
    expect(lookupJoiner.body.operationId).toBe(first.body.operationId);

    // Mark a NEW change while the restart is in flight -> a third joiner MUST get 409 restart_in_progress_uncovered!
    nowMs += 2000;
    restartRequiredState.markRequired("config_changed");
    const uncovered = await request(app)
      .post("/api/gateway/restart?async=1")
      .set("Idempotency-Key", "now-k3")
      .send({ when: "now" });
    expect(uncovered.status).toBe(409);
    expect(uncovered.body.code).toBe("restart_in_progress_uncovered");

    finishRestart();
    await vi.waitFor(() => expect(intentStore.getActiveIntent()).toBeNull());

    // Retrying joiner's Idempotency-Key after completion replays succeeded without starting a second restart!
    const replay = await request(app)
      .post("/api/gateway/restart?async=1")
      .set("Idempotency-Key", "now-k2")
      .send({ when: "now" });
    expect(replay.status).toBe(200);
    expect(replay.body.status).toBe("succeeded");
    expect(restartGateway).toHaveBeenCalledTimes(1);
  });

  it("recovers from transient settlement write failure without stranding committed state or rerunning restart", async () => {
    const dir = trackTemp("settle-retry-");
    const realStore = createRestartIntentStore({
      intentFilePath: path.join(dir, kRestartIntentFileName),
      getBootId: () => "boot-1",
    });
    let failOnce = true;
    const flakyStore = {
      ...realStore,
      settleCommittedSuccess: (args) => {
        if (failOnce) {
          failOnce = false;
          throw new Error("ENOSPC transient write error");
        }
        return realStore.settleCommittedSuccess(args);
      },
    };
    const restartRequiredState = createRestartRequiredState({
      isGatewayRunning: async () => true,
      stateDir: dir,
      flagStore: { read: () => null, write: () => null, clear: () => {} },
    });
    const restartGateway = vi.fn(async () => ({ ok: true, durationMs: 100, downtimeMs: 20, how: "graceful", generation: 2 }));
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.alphaclawIdentity = { kind: "legacy", role: "admin" };
      next();
    });
    const { restartScheduler } = registerSystemRoutes({
      app,
      OPENCLAW_DIR: dir,
      kKnownVars: [],
      kReservedVars: [],
      isOnboarded: () => true,
      isGatewayRunning: async () => true,
      restartGateway,
      restartRequiredState,
      restartIntentStore: flakyStore,
      managedDir: dir,
      gatewayLifecycleLock: createGatewayLifecycleLock({ leaseMs: 60_000 }),
      agentSessionsCacheTtlMs: 0,
    });
    cleanupFns.push(() => restartScheduler.beginDrain());

    const res = await request(app)
      .post("/api/gateway/restart")
      .set("Idempotency-Key", "flaky-settle-1")
      .send({ when: "now" });
    expect(res.status).toBe(200);
    // Initial settlement write failed transiently so slot was still committed right after return
    expect(realStore.getActiveIntent()?.state).toBe("committed");

    // Next receipt lookup reconciles pending settlement cleanly without rerunning restartGateway!
    const lookup = await request(app)
      .get("/api/gateway/restart/requests")
      .set("Idempotency-Key", "flaky-settle-1");
    expect(lookup.status).toBe(200);
    expect(lookup.body.status).toBe("succeeded");
    expect(realStore.getActiveIntent()).toBeNull();
    expect(restartGateway).toHaveBeenCalledTimes(1);
  });

  it("relay replay of paused or failed/cancelled intents returns 409 refusal (never 202 ok:true), and 64-char source tags preserve attribution", async () => {
    const dir = trackTemp("relay-replay-");
    let nowMs = 1_700_000_000_000;
    const intentStore = createRestartIntentStore({
      intentFilePath: path.join(dir, kRestartIntentFileName),
      now: () => nowMs,
      getBootId: () => "boot-1",
    });
    const restartRequiredState = createRestartRequiredState({
      isGatewayRunning: async () => true,
      now: () => nowMs,
      stateDir: dir,
      flagStore: { read: () => null, write: () => null, clear: () => {} },
    });
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.alphaclawIdentity = { kind: "legacy", role: "admin" };
      next();
    });
    const { requestGatewayRestart, restartScheduler } = registerSystemRoutes({
      app,
      OPENCLAW_DIR: dir,
      kKnownVars: [],
      kReservedVars: [],
      isOnboarded: () => true,
      isGatewayRunning: async () => true,
      inspectGatewayPresence: async () => ({ state: "running" }),
      restartGateway: vi.fn(async () => ({ ok: true })),
      restartRequiredState,
      restartIntentStore: intentStore,
      managedDir: dir,
      gatewayLifecycleLock: createGatewayLifecycleLock({ leaseMs: 60_000 }),
      readGatewayRpc: async (method) =>
        method === "gateway.restart.preflight"
          ? { safe: true, counts: { totalActive: 0 }, blockers: [] }
          : { sessions: [], total: 0 },
      getChatActivityCounts: () => ({ live: 0 }),
      restartScheduleTimers: { now: () => nowMs, setTimer: () => ({ unref() {} }), clearTimer: () => {} },
      agentSessionsCacheTtlMs: 0,
    });
    cleanupFns.push(() => restartScheduler.beginDrain());

    // Queue via relay, then cancel -> replaying same relay idempotencyKey MUST return 409 refusal!
    const q1 = await requestGatewayRestart({
      actor: "relay",
      source: "relay:ALPH-85",
      principal: "relay:ALPH-85",
      when: "idle",
      idempotencyKey: "relay:msg-cancel-1",
    });
    expect(q1.status).toBe("queued");
    restartScheduler.cancel({ queueId: q1.queueId });

    const replayCancelled = await requestGatewayRestart({
      actor: "relay",
      source: "relay:ALPH-85",
      principal: "relay:ALPH-85",
      when: "idle",
      idempotencyKey: "relay:msg-cancel-1",
    });
    expect(replayCancelled.refusal?.statusCode).toBe(409);
    expect(replayCancelled.refusal?.body?.ok).toBe(false);

    // Queue via relay, suspend via prelaunch_refused -> replaying MUST return 409 refusal (not queued)!
    const q2 = await requestGatewayRestart({
      actor: "relay",
      source: "relay:ALPH-85",
      principal: "relay:ALPH-85",
      when: "idle",
      idempotencyKey: "relay:msg-refused-2",
    });
    intentStore.suspendPrelaunchRefused({
      expectedQueueId: q2.queueId,
      code: "required_plugins_missing",
      message: "Required plugin missing",
    });
    const replayPaused = await requestGatewayRestart({
      actor: "relay",
      source: "relay:ALPH-85",
      principal: "relay:ALPH-85",
      when: "idle",
      idempotencyKey: "relay:msg-refused-2",
    });
    expect(replayPaused.refusal?.statusCode).toBe(409);
    expect(replayPaused.refusal?.body?.code).toBe("restart_prelaunch_refused");

    // 64-character source tag is preserved verbatim without collapsing to generic restart tag.
    restartScheduler.cancel({ queueId: q2.queueId });
    const longSource = "deploy-pipeline-with-a-long-valid-identifier-tag-up-to-64-chars1";
    expect(longSource.length).toBe(64);
    const tagged = await request(app)
      .post("/api/gateway/restart")
      .send({ source: longSource });
    expect(tagged.status).toBe(202);
    expect(tagged.body.requestedBy?.source).toBe(`api:${longSource}`);
  });

  it("reconciles orphaned committed intents on status read (interrupted vs box-verified succeeded) without rerunning restartGateway", async () => {
    const dir = trackTemp("orphan-reconcile-");
    const intentStore = createRestartIntentStore({
      intentFilePath: path.join(dir, kRestartIntentFileName),
      getBootId: () => "boot-1",
    });
    const restartRequiredState = createRestartRequiredState({
      isGatewayRunning: async () => true,
      stateDir: dir,
      flagStore: { read: () => null, write: () => null, clear: () => {} },
    });
    const restartGateway = vi.fn(async () => ({ ok: true }));
    let mockBoxRecord = null;
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.alphaclawIdentity = { kind: "legacy", role: "admin" };
      next();
    });
    const { restartScheduler } = registerSystemRoutes({
      app,
      OPENCLAW_DIR: dir,
      kKnownVars: [],
      kReservedVars: [],
      isOnboarded: () => true,
      isGatewayRunning: async () => true,
      restartGateway,
      restartRequiredState,
      restartIntentStore: intentStore,
      readLastRestartRecord: () => mockBoxRecord,
      managedDir: dir,
      agentSessionsCacheTtlMs: 0,
    });
    cleanupFns.push(() => restartScheduler.beginDrain());

    // Case A: orphaned committed immediate intent with no verified record -> interrupted/committed_orphaned
    const c1 = intentStore.commitImmediateIntent({
      operationId: "op-orphan-1",
      reasonRevision: 1,
      requestedBy: { principal: "session_owner", source: "api:restart" },
      executedBy: { principal: "session_owner", source: "api:restart", trigger: "immediate" },
    });
    const st1 = await request(app).get("/api/restart-status");
    expect(st1.status).toBe(200);
    expect(intentStore.getActiveIntent()).toBeNull();
    expect(intentStore.lookupByQueueId({ queueId: c1.intent.queueId, isAdmin: true })?.receipt).toMatchObject({
      status: "failed",
      code: "interrupted",
      lastConfirmedPhase: "committed_orphaned",
    });

    // Case B: orphaned committed intent verified by box record -> succeeded with box metrics
    mockBoxRecord = { opId: "op-orphan-2", outcome: "ready", durationMs: 900, downtimeMs: 250, how: "graceful" };
    const c2 = intentStore.commitImmediateIntent({
      operationId: "op-orphan-2",
      reasonRevision: 2,
      requestedBy: { principal: "session_owner", source: "api:restart" },
      executedBy: { principal: "session_owner", source: "api:restart", trigger: "immediate" },
    });
    const st2 = await request(app).get("/api/restart-status");
    expect(st2.status).toBe(200);
    expect(intentStore.getActiveIntent()).toBeNull();
    expect(intentStore.lookupByQueueId({ queueId: c2.intent.queueId, isAdmin: true })?.receipt).toMatchObject({
      status: "succeeded",
      durationMs: 900,
      downtimeMs: 250,
      how: "graceful",
    });
    expect(restartGateway).not.toHaveBeenCalled();
  });

  it("covers relay suspended_failed, superseded replay, createRelayRestartRequests ok:false refusal, dismiss write failure, missed_window synthetic clear, and box-only boot metrics", async () => {
    const dir = trackTemp("p2-edges-");
    let nowMs = Date.now();
    const intentStore = createRestartIntentStore({
      intentFilePath: path.join(dir, kRestartIntentFileName),
      now: () => nowMs,
      getBootId: () => "boot-1",
    });
    const restartRequiredState = createRestartRequiredState({
      isGatewayRunning: async () => true,
      now: () => nowMs,
      stateDir: dir,
      flagStore: { read: () => null, write: () => null, clear: () => {} },
    });
    const restartGateway = vi.fn(async () => {
      throw new Error("boom");
    });
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.alphaclawIdentity = { kind: "legacy", role: "admin" };
      next();
    });
    const { requestGatewayRestart, restartScheduler } = registerSystemRoutes({
      app,
      OPENCLAW_DIR: dir,
      kKnownVars: [],
      kReservedVars: [],
      isOnboarded: () => true,
      isGatewayRunning: async () => true,
      inspectGatewayPresence: async () => ({ state: "running" }),
      restartGateway,
      restartRequiredState,
      restartIntentStore: intentStore,
      managedDir: dir,
      gatewayLifecycleLock: createGatewayLifecycleLock({ leaseMs: 60_000 }),
      readGatewayRpc: async (method) =>
        method === "gateway.restart.preflight"
          ? { safe: true, counts: { totalActive: 0 }, blockers: [] }
          : { sessions: [], total: 0 },
      getChatActivityCounts: () => ({ live: 0 }),
      restartScheduleTimers: { now: () => nowMs, setTimer: () => ({ unref() {} }), clearTimer: () => {} },
      agentSessionsCacheTtlMs: 0,
    });
    cleanupFns.push(() => restartScheduler.beginDrain());

    // 1. Relay suspended_failed replay returns 409 restart_suspended_failed
    const qFail = await requestGatewayRestart({
      actor: "relay",
      source: "relay:ALPH-85",
      principal: "relay:ALPH-85",
      when: "idle",
      idempotencyKey: "relay:msg-susp-1",
    });
    await restartScheduler.runTick();
    expect(intentStore.getActiveIntent()?.state).toBe("suspended_failed");
    const replaySusp = await requestGatewayRestart({
      actor: "relay",
      source: "relay:ALPH-85",
      principal: "relay:ALPH-85",
      when: "idle",
      idempotencyKey: "relay:msg-susp-1",
    });
    expect(replaySusp.refusal?.statusCode).toBe(409);
    expect(replaySusp.refusal?.body?.code).toBe("restart_suspended_failed");

    // 2. Superseded relay replay returns 409 refusal
    const schedSup = await request(app)
      .post("/api/gateway/restart/schedule")
      .send({ at: new Date(nowMs + 60_000).toISOString() });
    expect(schedSup.status).toBe(200);
    // Timed schedule keeps hasActiveDeferredIntent true (TCP heuristic protected) while hasActiveIdleIntent is false
    expect(intentStore.hasActiveDeferredIntent()).toBe(true);
    expect(intentStore.hasActiveIdleIntent()).toBe(false);
    const replaySup = await requestGatewayRestart({
      actor: "relay",
      source: "relay:ALPH-85",
      principal: "relay:ALPH-85",
      when: "idle",
      idempotencyKey: "relay:msg-susp-1",
    });
    expect(replaySup.refusal?.statusCode).toBe(409);
    expect(replaySup.refusal?.body?.status).toBe("superseded");

    // 3. Timed intent inheriting synthetic reason clears synthetic reason on missed_window expiry
    nowMs += 20 * 60_000;
    await restartScheduler.runTick();
    expect(intentStore.getActiveIntent()).toBeNull();
    expect((await restartRequiredState.getSnapshot()).restartRequired).toBe(false);

    // 4. Dismiss fails loudly (does not clear reasons) if cancelling timed schedule throws
    restartRequiredState.markRequired("env_vars_changed");
    const schedFail = await request(app)
      .post("/api/gateway/restart/schedule")
      .send({ at: new Date(nowMs + 3_600_000).toISOString() });
    expect(schedFail.status).toBe(200);
    const cancelSpy = vi.spyOn(intentStore, "cancelActiveIntent").mockImplementationOnce(() => {
      throw new Error("disk full");
    });
    const dismissErr = await request(app).post("/api/restart-status/dismiss");
    cancelSpy.mockRestore();
    expect(dismissErr.status).toBe(500);
    expect(intentStore.getActiveIntent()?.mode).toBe("at");
    expect((await restartRequiredState.getSnapshot()).restartRequired).toBe(true);

    // 5. Boot reconciliation verified by box record alone uses box finishedAt/metrics, ignoring interrupted operation record
    const dirBox = trackTemp("box-only-boot-");
    const fpBox = path.join(dirBox, kRestartIntentFileName);
    const s1 = createRestartIntentStore({ intentFilePath: fpBox, getBootId: () => "b1" });
    const cBox = s1.commitImmediateIntent({
      operationId: "op-box-only",
      reasonRevision: 1,
      requestedBy: { principal: "session_owner", source: "api:restart" },
      executedBy: { principal: "session_owner", source: "api:restart", trigger: "immediate" },
    });
    const boxFinished = Date.now() - 10_000;
    const s2 = createRestartIntentStore({ intentFilePath: fpBox, getBootId: () => "b2" });
    s2.reconcileOnBoot({
      lastRestartRecord: { opId: "op-box-only", outcome: "ready", finishedAt: new Date(boxFinished).toISOString(), durationMs: 777, downtimeMs: 111, how: "sigterm" },
      lastOperationRecord: { operationId: "op-box-only", status: "interrupted", completedAt: Date.now(), durationMs: 99999, how: "wrong" },
    });
    expect(s2.lookupByQueueId({ queueId: cBox.intent.queueId, isAdmin: true })?.receipt).toMatchObject({
      status: "succeeded",
      completedAt: boxFinished,
      durationMs: 777,
      downtimeMs: 111,
      how: "sigterm",
    });
  });

  it("stops sessions.list pagination early past the quiet cutoff (prevents >5k archived-session activity_truncated stall) and skips repeated WS timeout after CLI fallback", async () => {
    const now = 1_700_000_000_000;
    const sessionField = "key";
    const oldCronRows = Array.from({ length: 200 }, (_, i) => ({
      [sessionField]: `agent:main:cron:job-${i}`,
      lastInteractionAt: now - (20 + i) * 60_000,
      archivedAt: now - (15 + i) * 60_000,
    }));
    const rpcMethods = [];
    const readGatewayRpc = vi.fn(async (method) => {
      rpcMethods.push(method);
      if (method === "sessions.list") {
        // Simulates a large box with 10,000+ archived rows (hasMore: true, nextOffset: 200)
        return { sessions: oldCronRows, hasMore: true, nextOffset: 200 };
      }
      if (method === "gateway.restart.preflight") {
        return { safe: true, counts: { totalActive: 0 }, blockers: [] };
      }
      throw new Error("unexpected " + method);
    });

    const probe = await readDeferredRestartProbe(
      {
        readGatewayRpc,
        inspectGatewayPresence: async () => ({ state: "running" }),
        isGatewayRunning: async () => true,
        isOnboarded: () => true,
        getChatActivityCounts: () => ({ live: 0 }),
        nowMs: () => now,
      },
      { quietMs: 10 * 60_000 },
    );
    expect(probe.quiet).toBe(true);
    expect(probe.truncated).toBe(false);
    expect(probe.blockedBy).toEqual([]);
    // Stopped on page 1 instead of paging 25 times into >5,000 archived rows!
    expect(rpcMethods).toEqual(["sessions.list", "gateway.restart.preflight"]);

    // When WS fails on sessions.list and CLI fallback succeeds, preflight skips WS and goes straight to CLI.
    const wsFail = vi.fn(async () => {
      throw new Error("ws disconnected");
    });
    const cliCalls = [];
    const clawCmd = vi.fn(async (cmd) => {
      cliCalls.push(cmd);
      if (cmd.includes("sessions.list")) {
        return { ok: true, stdout: JSON.stringify({ sessions: oldCronRows, hasMore: false }) };
      }
      return { ok: true, stdout: JSON.stringify({ safe: true, counts: { totalActive: 0 }, blockers: [] }) };
    });
    const cliProbe = await readDeferredRestartProbe(
      {
        readGatewayRpc: wsFail,
        clawCmd,
        inspectGatewayPresence: async () => ({ state: "running" }),
        isGatewayRunning: async () => true,
        isOnboarded: () => true,
        getChatActivityCounts: () => ({ live: 0 }),
        nowMs: () => now,
      },
      { quietMs: 10 * 60_000 },
    );
    expect(cliProbe.quiet).toBe(true);
    // WS was attempted only once (for sessions.list), then skipped for preflight!
    expect(wsFail).toHaveBeenCalledTimes(1);
    expect(cliCalls.length).toBe(2);
  });

  it("requeues deferred idle intent to waiting on pre-stop stop_refused busy race instead of permanent suspended_failed", async () => {
    const dir = trackTemp("requeue-stop-refused-");
    let nowMs = Date.now();
    const intentStore = createRestartIntentStore({
      intentFilePath: path.join(dir, kRestartIntentFileName),
      now: () => nowMs,
      getBootId: () => "boot-1",
    });
    const restartRequiredState = createRestartRequiredState({
      isGatewayRunning: async () => true,
      now: () => nowMs,
      stateDir: dir,
      flagStore: { read: () => null, write: () => null, clear: () => {} },
    });
    const { GatewayStopError } = require("../../lib/server/gateway");
    let attempts = 0;
    const restartGateway = vi.fn(async () => {
      attempts += 1;
      if (attempts === 1) {
        throw new GatewayStopError("stop_refused", "Graceful restart ask refused: busy turn in progress", {
          reason: "ask_refused_busy",
          signalled: false,
          requeueable: true,
        });
      }
      return { ok: true, durationMs: 150, downtimeMs: 40, how: "graceful", generation: 2 };
    });
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.alphaclawIdentity = { kind: "legacy", role: "admin" };
      next();
    });
    const { restartScheduler } = registerSystemRoutes({
      app,
      OPENCLAW_DIR: dir,
      kKnownVars: [],
      kReservedVars: [],
      isOnboarded: () => true,
      isGatewayRunning: async () => true,
      inspectGatewayPresence: async () => ({ state: "running" }),
      restartGateway,
      restartRequiredState,
      restartIntentStore: intentStore,
      managedDir: dir,
      gatewayLifecycleLock: createGatewayLifecycleLock({ leaseMs: 60_000 }),
      readGatewayRpc: async (method) =>
        method === "gateway.restart.preflight"
          ? { safe: true, counts: { totalActive: 0 }, blockers: [] }
          : { sessions: [], total: 0 },
      getChatActivityCounts: () => ({ live: 0 }),
      restartScheduleTimers: { now: () => nowMs, setTimer: () => ({ unref() {} }), clearTimer: () => {} },
      agentSessionsCacheTtlMs: 0,
    });
    cleanupFns.push(() => restartScheduler.beginDrain());

    const queued = await request(app).post("/api/gateway/restart").send({});
    expect(queued.status).toBe(202);
    await restartScheduler.runTick();

    // First attempt refused before stop (signalled=false) -> returned cleanly to waiting, NOT suspended_failed!
    expect(intentStore.getActiveIntent()?.state).toBe("waiting");
    expect(intentStore.getActiveIntent()?.queueId).toBe(queued.body.queueId);

    // Next quiet tick retries and succeeds cleanly!
    await restartScheduler.runTick();
    expect(intentStore.getActiveIntent()).toBeNull();
    expect(intentStore.lookupByQueueId({ queueId: queued.body.queueId, isAdmin: true })?.receipt?.status).toBe("succeeded");
    expect(restartGateway).toHaveBeenCalledTimes(2);

    // Permanent non-requeueable stop_refused suspends immediately instead of looping every 30s
    const dirPerm = trackTemp("perm-stop-refused-");
    const storePerm = createRestartIntentStore({ intentFilePath: path.join(dirPerm, kRestartIntentFileName), now: () => nowMs, getBootId: () => "boot-1" });
    const rrsPerm = createRestartRequiredState({ isGatewayRunning: async () => true, now: () => nowMs, stateDir: dirPerm, flagStore: { read: () => null, write: () => null, clear: () => {} } });
    const appPerm = express();
    appPerm.use(express.json());
    appPerm.use((req, _res, next) => { req.alphaclawIdentity = { kind: "legacy", role: "admin" }; next(); });
    const { restartScheduler: schedPerm } = registerSystemRoutes({
      app: appPerm,
      OPENCLAW_DIR: dirPerm,
      kKnownVars: [],
      kReservedVars: [],
      isOnboarded: () => true,
      isGatewayRunning: async () => true,
      inspectGatewayPresence: async () => ({ state: "running" }),
      restartGateway: vi.fn(async () => {
        throw new GatewayStopError("stop_refused", "Graceful restart ask unavailable (no_lsof)", { reason: "no_lsof", signalled: false, requeueable: false });
      }),
      restartRequiredState: rrsPerm,
      restartIntentStore: storePerm,
      managedDir: dirPerm,
      gatewayLifecycleLock: createGatewayLifecycleLock({ leaseMs: 60_000 }),
      readGatewayRpc: async (method) => (method === "gateway.restart.preflight" ? { safe: true, counts: { totalActive: 0 }, blockers: [] } : { sessions: [], total: 0 }),
      getChatActivityCounts: () => ({ live: 0 }),
      restartScheduleTimers: { now: () => nowMs, setTimer: () => ({ unref() {} }), clearTimer: () => {} },
      agentSessionsCacheTtlMs: 0,
    });
    cleanupFns.push(() => schedPerm.beginDrain());
    const qPerm = await request(appPerm).post("/api/gateway/restart").send({});
    expect(qPerm.status).toBe(202);
    await schedPerm.runTick();
    expect(storePerm.getActiveIntent()?.state).toBe("suspended_failed");

    // Production watchdog health/lifecycle/readiness & ISO lastExit.at disable cooldown
    const dirWd = trackTemp("wd-cooldown-");
    const storeWd = createRestartIntentStore({ intentFilePath: path.join(dirWd, kRestartIntentFileName), now: () => nowMs, getBootId: () => "boot-1" });
    const rrsWd = createRestartRequiredState({ isGatewayRunning: async () => true, now: () => nowMs, stateDir: dirWd, flagStore: { read: () => null, write: () => null, clear: () => {} } });
    storeWd.onVerifiedManagedLaunch({
      operationId: "op-wd",
      coveredReasonRevision: 0,
      spawnGeneration: 1,
      spawnBootId: "boot-1",
      effectiveInputsHash: "hash-1",
    });
    nowMs += 10_000;
    const baseEvalArgs = {
      intentStore: storeWd,
      restartRequiredState: rrsWd,
      cooldownMs: 300_000,
      now: () => nowMs,
      inspectGatewayPresence: async () => ({ state: "running" }),
      getBootId: () => "boot-1",
      getManagedGatewayGeneration: () => 1,
      computeCurrentLaunchInputsHash: () => "hash-1",
    };
    const { checkRestartCooldown } = require("../../lib/server/deferred-restart-service");
    expect((await checkRestartCooldown({ ...baseEvalArgs, watchdog: { getStatus: () => ({ health: "degraded", lifecycle: "running", readiness: "ready" }) } })).hit).toBe(false);
    expect((await checkRestartCooldown({ ...baseEvalArgs, watchdog: { getStatus: () => ({ health: "healthy", lifecycle: "restarting", readiness: "ready" }) } })).hit).toBe(false);
    expect((await checkRestartCooldown({ ...baseEvalArgs, watchdog: { getStatus: () => ({ health: "healthy", lifecycle: "running", readiness: "failed" }) } })).hit).toBe(false);
    expect((await checkRestartCooldown({ ...baseEvalArgs, watchdog: { getStatus: () => ({ health: "healthy", lifecycle: "running", readiness: "ready", lastExit: { at: new Date(nowMs - 1000).toISOString() } }) } })).hit).toBe(false);
    expect((await checkRestartCooldown({ ...baseEvalArgs, watchdog: { getStatus: () => ({ health: "healthy", lifecycle: "running", readiness: "ready", lastExit: { at: new Date(nowMs - 60_000).toISOString() } }) } })).hit).toBe(true);

    // Timed schedule exposes queueId header & /api/restart-status exposes scheduleQueueId while preserving 2-key schedule
    restartRequiredState.markRequired("env_vars_changed");
    const schedAt = new Date(nowMs + 600_000).toISOString();
    const postSched = await request(app).post("/api/gateway/restart/schedule").send({ at: schedAt });
    expect(postSched.status, JSON.stringify(postSched.body)).toBe(200);
    expect(Object.keys(postSched.body.schedule).sort()).toEqual(["at", "createdAt"]);
    expect(postSched.headers["x-alphaclaw-restart-queue-id"]).toMatch(/^rq_/);
    const statusSched = await request(app).get("/api/restart-status");
    expect(statusSched.body.scheduleQueueId).toBe(postSched.headers["x-alphaclaw-restart-queue-id"]);
    expect(Object.keys(statusSched.body.schedule).sort()).toEqual(["at", "createdAt"]);
  });

  it("allows human admin emergency when:now on corrupt intent file, blocks human members with 403, requires queueId to cancel idle, and preserves flag seq identity", async () => {
    const dir = trackTemp("corrupt-bypass-member-");
    const intentPath = path.join(dir, kRestartIntentFileName);
    fs.writeFileSync(intentPath, "{not valid json!!!", { mode: 0o600 });
    const intentStore = createRestartIntentStore({ intentFilePath: intentPath, getBootId: () => "boot-1" });
    const restartRequiredState = createRestartRequiredState({
      isGatewayRunning: async () => true,
      stateDir: dir,
    });
    const restartGateway = vi.fn(async () => ({ ok: true, durationMs: 100, downtimeMs: 25, how: "graceful", generation: 2 }));
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      if (req.headers["x-role"] === "member") {
        req.alphaclawIdentity = { kind: "member", role: "member", memberId: "m-1" };
      } else {
        req.alphaclawIdentity = { kind: "legacy", role: "admin" };
      }
      next();
    });
    const { restartScheduler } = registerSystemRoutes({
      app,
      OPENCLAW_DIR: dir,
      kKnownVars: [],
      kReservedVars: [],
      isOnboarded: () => true,
      isGatewayRunning: async () => true,
      restartGateway,
      restartRequiredState,
      restartIntentStore: intentStore,
      managedDir: dir,
      gatewayLifecycleLock: createGatewayLifecycleLock({ leaseMs: 60_000 }),
      agentSessionsCacheTtlMs: 0,
    });
    cleanupFns.push(() => restartScheduler.beginDrain());

    // Member gets 403 admin_required on POST /api/gateway/restart, POST schedule, DELETE schedule
    expect((await request(app).post("/api/gateway/restart").set("x-role", "member").send({ when: "now" })).status).toBe(403);
    expect((await request(app).post("/api/gateway/restart/schedule").set("x-role", "member").send({ at: new Date(Date.now() + 60_000).toISOString() })).status).toBe(403);
    expect((await request(app).delete("/api/gateway/restart/schedule").set("x-role", "member")).status).toBe(403);

    // Corrupt intent store fails closed (503) for idle queue, but allows human admin emergency when:now!
    const idleCorrupt = await request(app).post("/api/gateway/restart").send({});
    expect(idleCorrupt.status).toBe(503);
    const emergencyNow = await request(app).post("/api/gateway/restart").send({ when: "now" });
    expect(emergencyNow.status).toBe(200);
    expect(restartGateway).toHaveBeenCalledTimes(1);

    // Unqualified DELETE /api/gateway/restart/schedule refuses 409 queue_id_required over an active idle intent
    const dir2 = trackTemp("unqual-cancel-");
    const store2 = createRestartIntentStore({ intentFilePath: path.join(dir2, kRestartIntentFileName), getBootId: () => "b1" });
    const rrs2 = createRestartRequiredState({ isGatewayRunning: async () => true, stateDir: dir2 });
    const app2 = express();
    app2.use(express.json());
    app2.use((req, _res, next) => { req.alphaclawIdentity = { kind: "legacy", role: "admin" }; next(); });
    const { restartScheduler: sched2 } = registerSystemRoutes({
      app: app2,
      OPENCLAW_DIR: dir2,
      kKnownVars: [],
      kReservedVars: [],
      isOnboarded: () => true,
      isGatewayRunning: async () => true,
      restartGateway: vi.fn(async () => ({ ok: true })),
      restartRequiredState: rrs2,
      restartIntentStore: store2,
      managedDir: dir2,
      agentSessionsCacheTtlMs: 0,
    });
    cleanupFns.push(() => sched2.beginDrain());
    const qIdle = await request(app2).post("/api/gateway/restart").send({});
    expect(qIdle.status).toBe(202);
    const badDel = await request(app2).delete("/api/gateway/restart/schedule");
    expect(badDel.status).toBe(409);
    expect(badDel.body.code).toBe("queue_id_required");
    expect(store2.getActiveIntent()?.queueId).toBe(qIdle.body.queueId);

    // Flag write + adoptPersistedFlag does NOT double-bump revision on AlphaClaw's own write!
    const flagDir = trackTemp("flag-id-");
    const flagPath = path.join(flagDir, "flag.json");
    const { writeRestartRequiredFlag, readRestartRequiredFlag, clearRestartRequiredFlag } = require("../../lib/server/restart-required-flag");
    const rrsFlag = createRestartRequiredState({
      isGatewayRunning: async () => true,
      stateDir: flagDir,
      flagStore: {
        read: () => readRestartRequiredFlag({ flagPath }),
        write: (reason, source) => writeRestartRequiredFlag({ flagPath, reason, source }),
        clear: (opts) => clearRestartRequiredFlag({ flagPath, ...(opts || {}) }),
      },
    });
    const rev1 = rrsFlag.markRequired("env_vars_changed");
    expect(rrsFlag.getReasonRevision()).toBe(rev1);
    expect(rrsFlag.getReasonRevision()).toBe(rev1);
  });

  it("CLI admin.js reports unknown_after_send without hanging when server destroys socket mid-response", async () => {
    const tokenStore = require("../../lib/server/agent-admin/token-store");
    const dir = trackTemp("cli-abort-");
    const openclawDir = path.join(dir, ".openclaw");
    fs.mkdirSync(openclawDir, { recursive: true });
    tokenStore.ensureToken({ openclawDir });

    const server = http.createServer((_req, res) => {
      res.writeHead(202, { "Content-Type": "application/json", "Content-Length": "120" });
      res.write('{"ok":true,"stat');
      res.destroy();
    });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const chunks = [];
    const stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation((s) => { chunks.push(String(s)); return true; });
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation((s) => { chunks.push(String(s)); return true; });
    try {
      const port = String(server.address().port);
      const code = await runAdminCommand({
        rootDir: dir,
        argv: ["POST", "/api/gateway/restart", "--port", port, "--json"],
      });
      expect(code).toBe(1);
      expect(chunks.join("")).toContain("unknown_after_send");
    } finally {
      stdoutSpy.mockRestore();
      stderrSpy.mockRestore();
      await new Promise((r) => server.close(r));
    }
  });

  it("proves sortBy:activity + archived:all pagination merges unarchived updatedAt-only, archived, and pinned rows monotonically without missing recent chats", async () => {
    const { computeSessionActivityTimestamp } = require("../../lib/server/gateway-activity");
    const now = 1_750_000_000_000;
    const quietMs = 10 * 60_000;
    const seenParams = [];

    const allRows = [
      { key: "agent:main:cron:pulse", lastInteractionAt: now - 60_000, archivedAt: now - 30_000 },
      { key: "agent:main:telegram:dm:updated-only", updatedAt: now - 3 * 60_000 },
      { key: "agent:main:telegram:dm:pinned-old", lastInteractionAt: now - 20 * 60_000, pinnedAt: now - 10_000 },
      { key: "agent:main:telegram:dm:maint-touched", lastActivityAt: now - 30 * 60_000, updatedAt: now - 2 * 60_000 },
      { key: "agent:main:telegram:dm:archived-old", lastInteractionAt: now - 40 * 60_000, archivedAt: now - 35 * 60_000 },
    ];
    expect(allRows.map(computeSessionActivityTimestamp)).toEqual([
      now - 60_000,
      now - 3 * 60_000,
      now - 20 * 60_000,
      now - 30 * 60_000,
      now - 40 * 60_000,
    ]);

    const probeRecent = await readDeferredRestartProbe(
      {
        readGatewayRpc: async (method, params) => {
          if (method === "sessions.list") {
            seenParams.push(params);
            const slice = allRows.slice(params.offset, params.offset + params.limit);
            const nextOffset = params.offset + slice.length;
            return { sessions: slice, hasMore: nextOffset < allRows.length, nextOffset: nextOffset < allRows.length ? nextOffset : null };
          }
          return { safe: true, counts: { totalActive: 0 }, blockers: [] };
        },
        isGatewayRunning: async () => true,
        isOnboarded: () => true,
        getChatActivityCounts: () => ({ live: 0 }),
        nowMs: () => now,
        pageLimit: 2,
      },
      { quietMs },
    );
    expect(seenParams[0]).toMatchObject({ archived: "all", sortBy: "activity", rowMode: "compact" });
    expect(seenParams[0].ownerFirst).toBeUndefined();
    expect(seenParams).toHaveLength(1);
    expect(probeRecent.quiet).toBe(false);
    expect(probeRecent.blockedBy).toEqual(["recent_human_activity"]);
    expect(probeRecent.lastHumanInteractionAt).toBe(now - 3 * 60_000);

    const quietRows = allRows.filter((r) => r.key !== "agent:main:telegram:dm:updated-only");
    const quietPages = [];
    const probeQuiet = await readDeferredRestartProbe(
      {
        readGatewayRpc: async (method, params) => {
          if (method === "sessions.list") {
            quietPages.push(params.offset);
            const slice = quietRows.slice(params.offset, params.offset + params.limit);
            const nextOffset = params.offset + slice.length;
            return { sessions: slice, hasMore: nextOffset < quietRows.length, nextOffset: nextOffset < quietRows.length ? nextOffset : null };
          }
          return { safe: true, counts: { totalActive: 0 }, blockers: [] };
        },
        isGatewayRunning: async () => true,
        isOnboarded: () => true,
        getChatActivityCounts: () => ({ live: 0 }),
        nowMs: () => now,
        pageLimit: 2,
      },
      { quietMs },
    );
    expect(quietPages).toEqual([0]);
    expect(probeQuiet.quiet).toBe(true);
    expect(probeQuiet.blockedBy).toEqual([]);
    expect(probeQuiet.lastHumanInteractionAt).toBe(now - 20 * 60_000);
  });

  it("reconciles suspended_failed on attributable markRecovered, commits timed schedule in place, preserves generation on duplicate joins, skips prelaunch on ask-ineligible box, rejects non-numeric quietMinutes, and fails closed on $include hash", async () => {
    // 1. Attributable markRecovered settles suspended_failed intent (preserving uncovered post-spawn revisions)
    const dirRec = trackTemp("mark-recovered-settle-");
    let nowMs = 1_750_000_000_000;
    const storeRec = createRestartIntentStore({ intentFilePath: path.join(dirRec, kRestartIntentFileName), now: () => nowMs, getBootId: () => "boot-rec" });
    const rrsRec = createRestartRequiredState({
      isGatewayRunning: async () => true,
      now: () => nowMs,
      stateDir: dirRec,
      flagStore: { read: () => null, write: () => null, clear: () => {} },
    });
    rrsRec.setOnAppliedByLaunch?.(({ by, generation, coveredReasonRevision, hasUncoveredReasons, effectiveInputsHash }) => {
      storeRec.onVerifiedManagedLaunch({
        by,
        coveredReasonRevision,
        hasUncoveredReasons,
        spawnGeneration: generation,
        spawnBootId: "boot-rec",
        effectiveInputsHash,
      });
    });
    const rev1 = rrsRec.markRequired("env_vars_changed");
    const enq = storeRec.admitIdleIntent({ reasonRevision: rev1, quietMs: 600_000, requestedBy: { principal: "session_owner", source: "api" } });
    const begin = rrsRec.beginRestart({ trigger: "deferred_idle", coveredReasonRevision: rev1 });
    storeRec.commitActiveIntent({ expectedQueueId: enq.intent.queueId, operationId: begin.operationId, committedReasonRevision: rev1, executedBy: { principal: "scheduler", source: "scheduler:deferred_idle", trigger: "deferred_idle" } });
    rrsRec.completeRestart({ operationId: begin.operationId, ok: false, code: "ready_timeout", errorSummary: "timed out" });
    storeRec.settleCommittedFailure({ operationId: begin.operationId, code: "ready_timeout", message: "timed out" });
    expect(storeRec.getActiveIntent()?.state).toBe("suspended_failed");

    nowMs += 5000;
    rrsRec.markRecovered({ operationId: begin.operationId, by: "restart_child", launchedAt: nowMs - 1000 });
    expect(storeRec.getActiveIntent()).toBeNull();
    expect(storeRec.lookupByQueueId({ queueId: enq.intent.queueId, isAdmin: true })?.receipt?.status).toBe("applied_by_other");

    // 2. Duplicate unkeyed idle join with unchanged quietMs/minReasonRevision preserves intentGeneration
    const enq2 = storeRec.admitIdleIntent({ reasonRevision: rev1, quietMs: 600_000, requestedBy: { principal: "session_owner", source: "api" } });
    const genBefore = storeRec.getGeneration();
    const dup = storeRec.admitIdleIntent({ reasonRevision: rev1, quietMs: 600_000, requestedBy: { principal: "session_owner", source: "api" } });
    expect(dup.coalesced).toBe(true);
    expect(storeRec.getGeneration()).toBe(genBefore);
    expect(dup.intent.queueId).toBe(enq2.intent.queueId);

    // 3. Timed schedule commits in place preserving its queueId & succeeded receipt (never superseded!)
    const dirAt = trackTemp("timed-in-place-");
    let nowAt = 1_750_000_100_000;
    const storeAt = createRestartIntentStore({ intentFilePath: path.join(dirAt, kRestartIntentFileName), now: () => nowAt, getBootId: () => "boot-at" });
    const rrsAt = createRestartRequiredState({
      isGatewayRunning: async () => true,
      now: () => nowAt,
      stateDir: dirAt,
      flagStore: { read: () => null, write: () => null, clear: () => {} },
    });
    const appAt = express();
    appAt.use(express.json());
    appAt.use((req, _res, next) => { req.alphaclawIdentity = { kind: "legacy", role: "admin" }; next(); });
    const { restartScheduler: schedAt } = registerSystemRoutes({
      app: appAt,
      OPENCLAW_DIR: dirAt,
      kKnownVars: [],
      kReservedVars: [],
      isOnboarded: () => true,
      isGatewayRunning: async () => true,
      restartGateway: vi.fn(async () => ({ ok: true, durationMs: 50, downtimeMs: 10, how: "graceful", generation: 3 })),
      restartRequiredState: rrsAt,
      restartIntentStore: storeAt,
      managedDir: dirAt,
      gatewayLifecycleLock: createGatewayLifecycleLock({ leaseMs: 60_000 }),
      restartScheduleTimers: { now: () => nowAt, setTimer: () => ({ unref() {} }), clearTimer: () => {} },
      agentSessionsCacheTtlMs: 0,
    });
    cleanupFns.push(() => schedAt.beginDrain());
    rrsAt.markRequired("env_vars_changed");
    const schedIso = new Date(nowAt + 120_000).toISOString();
    const postAt = await request(appAt).post("/api/gateway/restart/schedule").send({ at: schedIso });
    expect(postAt.status).toBe(200);
    const schedQueueId = postAt.headers["x-alphaclaw-restart-queue-id"];
    expect(schedQueueId).toMatch(/^rq_/);

    nowAt += 120_000;
    await schedAt.runTick();
    await vi.waitFor(() => {
      const lookupAt = storeAt.lookupByQueueId({ queueId: schedQueueId, isAdmin: true });
      expect(lookupAt?.receipt?.status).toBe("succeeded");
    });

    // 4. Non-numeric quietMinutes ("", "  ", []) is rejected with 400 invalid_quiet_minutes
    for (const badVal of ["", "  ", [], true, false, "5"]) {
      const badRes = await request(appAt).post("/api/gateway/restart").send({ quietMinutes: badVal });
      expect(badRes.status, `quietMinutes=${JSON.stringify(badVal)}`).toBe(400);
      expect(badRes.body.code).toBe("invalid_quiet_minutes");
    }

    // 5. Pre-check graceful ask eligibility BEFORE acquiring lifecycle lock or running prepareGatewayLaunch
    const dirAsk = trackTemp("pre-ask-skip-");
    const storeAsk = createRestartIntentStore({ intentFilePath: path.join(dirAsk, kRestartIntentFileName), now: () => nowAt, getBootId: () => "boot-ask" });
    const rrsAsk = createRestartRequiredState({ isGatewayRunning: async () => true, now: () => nowAt, stateDir: dirAsk, flagStore: { read: () => null, write: () => null, clear: () => {} } });
    const prepareSpy = vi.fn(async () => ({}));
    const lockAsk = createGatewayLifecycleLock({ leaseMs: 60_000 });
    const acquireSpy = vi.spyOn(lockAsk, "tryAcquire");
    const appAsk = express();
    appAsk.use(express.json());
    appAsk.use((req, _res, next) => { req.alphaclawIdentity = { kind: "legacy", role: "admin" }; next(); });
    const { restartScheduler: schedAsk } = registerSystemRoutes({
      app: appAsk,
      OPENCLAW_DIR: dirAsk,
      kKnownVars: [],
      kReservedVars: [],
      isOnboarded: () => true,
      isGatewayRunning: async () => true,
      inspectGatewayPresence: async () => ({ state: "running" }),
      restartGateway: vi.fn(async () => ({ ok: true })),
      restartRequiredState: rrsAsk,
      restartIntentStore: storeAsk,
      managedDir: dirAsk,
      gatewayLifecycleLock: lockAsk,
      prepareGatewayLaunch: prepareSpy,
      checkGracefulAskEligibility: () => ({ eligible: false, reason: "caller_disabled" }),
      readGatewayRpc: async (m) => (m === "gateway.restart.preflight" ? { safe: true, counts: { totalActive: 0 }, blockers: [] } : { sessions: [], total: 0 }),
      getChatActivityCounts: () => ({ live: 0 }),
      restartScheduleTimers: { now: () => nowAt, setTimer: () => ({ unref() {} }), clearTimer: () => {} },
      agentSessionsCacheTtlMs: 0,
    });
    cleanupFns.push(() => schedAsk.beginDrain());
    await request(appAsk).post("/api/gateway/restart").send({});
    await schedAsk.runTick();
    expect(acquireSpy).not.toHaveBeenCalled();
    expect(prepareSpy).not.toHaveBeenCalled();
    const stAsk = await request(appAsk).get("/api/restart-status");
    expect(stAsk.body.deferredRestart?.lastCheck?.blockedBy).toEqual(["graceful_ask_unavailable"]);

    // 6. Failed or interrupted timed (mode:"at") restarts settle terminally without stranding schedule_conflict,
    // and running (committed) timed restarts let covered idle joins attach cleanly.
    const dirAtFail = trackTemp("timed-fail-terminal-");
    const storeAtFail = createRestartIntentStore({ intentFilePath: path.join(dirAtFail, kRestartIntentFileName), now: () => nowAt, getBootId: () => "boot-at-1" });
    const sch1 = storeAtFail.scheduleTimedIntent({ at: nowAt + 5000, reasonRevision: 1, requestedBy: { principal: "session_owner", source: "api" } });
    expect(sch1.ok).toBe(true);
    const comm1 = storeAtFail.commitActiveIntent({ expectedQueueId: sch1.intent.queueId, operationId: "op-at-1", committedReasonRevision: 1, executedBy: { principal: "scheduler", source: "scheduler:scheduled_restart", trigger: "scheduled" } });
    expect(comm1.ok).toBe(true);
    const joinRunningAt = storeAtFail.admitIdleIntent({ quietMs: 600_000, reasonRevision: 1, requestedBy: { principal: "agent", source: "api" } });
    expect(joinRunningAt.ok).toBe(true);
    expect(joinRunningAt.attached).toBe(true);
    const failAt = storeAtFail.settleCommittedFailure({ operationId: "op-at-1", code: "ready_timeout", message: "timed out" });
    expect(failAt.settled).toBe(true);
    expect(failAt.suspended).toBe(false);
    expect(storeAtFail.getActiveIntent()).toBeNull();
    expect(storeAtFail.lookupByQueueId({ queueId: sch1.intent.queueId, isAdmin: true })?.receipt?.status).toBe("failed");
    const afterAtFail = storeAtFail.admitIdleIntent({ quietMs: 600_000, reasonRevision: 2, requestedBy: { principal: "agent", source: "api" } });
    expect(afterAtFail.ok).toBe(true);
    // Interrupted committed mode:"at" on AlphaClaw reboot also settles terminally
    const sch2 = storeAtFail.scheduleTimedIntent({ at: nowAt + 5000, reasonRevision: 2, requestedBy: { principal: "session_owner", source: "api" } });
    storeAtFail.commitActiveIntent({ expectedQueueId: sch2.intent.queueId, operationId: "op-at-2", committedReasonRevision: 2, executedBy: { principal: "scheduler", source: "scheduler:scheduled_restart", trigger: "scheduled" } });
    const storeAtReboot = createRestartIntentStore({ intentFilePath: path.join(dirAtFail, kRestartIntentFileName), now: () => nowAt + 10_000, getBootId: () => "boot-at-2" });
    storeAtReboot.reconcileOnBoot({ lastRestartRecord: null, lastOperationRecord: null });
    expect(storeAtReboot.getActiveIntent()).toBeNull();
    expect(storeAtReboot.lookupByQueueId({ queueId: sch2.intent.queueId, isAdmin: true })?.receipt?.status).toBe("interrupted");

    // 7. clearRestartRequiredFlag leaves flag intact under real lock contention (fresh .lock file)
    const flagDir = trackTemp("flag-lock-");
    const flagPath = path.join(flagDir, "flag.json");
    const { writeRestartRequiredFlag, clearRestartRequiredFlag, readRestartRequiredFlag } = require("../../lib/server/restart-required-flag");
    writeRestartRequiredFlag({ flagPath, reason: "env_vars_changed", source: "test" });
    const lockFile = `${flagPath}.lock`;
    fs.writeFileSync(lockFile, String(process.pid));
    const fastLockFs = {
      ...fs,
      openSync: (p, flags, mode) => {
        if (String(p) === lockFile) {
          const e = new Error("lock busy");
          e.code = "EEXIST";
          throw e;
        }
        return fs.openSync(p, flags, mode);
      },
      statSync: (p) => (String(p) === lockFile ? { mtimeMs: Date.now() + 60_000 } : fs.statSync(p)),
    };
    expect(clearRestartRequiredFlag({ fsModule: fastLockFs, flagPath })).toBe(false);
    expect(readRestartRequiredFlag({ flagPath })?.reason).toBe("env_vars_changed");
    try { fs.unlinkSync(lockFile); } catch {}
  });

  it("retains an observed silent-command human watermark across polls when a later cron result overwrites lastInteractionAt", async () => {
    const dir = trackTemp("silent-cmd-watermark-");
    let nowMs = 1_760_000_000_000;
    const quietMs = 10 * 60_000;
    const topic = "agent:main:telegram:group:-1004242:topic:7";
    const oldUserTs = nowMs - 30 * 60_000;
    const silentCommandTs = nowMs - 2 * 60_000;
    let cronOverwroteRow = false;
    let cronArtifactTs = null;
    const committedOps = [];

    const intentStore = createRestartIntentStore({
      intentFilePath: path.join(dir, kRestartIntentFileName),
      now: () => nowMs,
      getBootId: () => "boot-watermark",
    });
    const rrs = createRestartRequiredState({
      isGatewayRunning: async () => true,
      now: () => nowMs,
      stateDir: dir,
      flagStore: { read: () => null, write: () => null, clear: () => {} },
    });
    const lock = createGatewayLifecycleLock();

    const scheduler = createRestartScheduler({
      restartRequiredState: rrs,
      restartIntentStore: intentStore,
      gatewayLifecycleLock: lock,
      now: () => nowMs,
      setTimer: () => ({ unref: () => {} }),
      clearTimer: () => {},
      probeDeferredRestart: ({ quietMs: qMs }) =>
        readDeferredRestartProbe(
          {
            readGatewayRpc: async (method) => {
              if (method === "sessions.list") {
                return {
                  sessions: [
                    {
                      key: topic,
                      lastInteractionAt: cronOverwroteRow ? cronArtifactTs : silentCommandTs,
                      lastActivityAt: cronOverwroteRow ? cronArtifactTs : silentCommandTs,
                    },
                  ],
                  hasMore: false,
                };
              }
              if (method === "sessions.get") {
                const messages = [
                  { role: "user", content: [{ type: "text", text: "earlier chat" }], timestamp: oldUserTs },
                ];
                if (cronOverwroteRow) {
                  messages.push({
                    role: "assistant",
                    api: "openclaw-transcript",
                    provider: "openclaw",
                    model: "automation-result",
                    content: [{ type: "text", text: "cron tick" }],
                    timestamp: cronArtifactTs,
                  });
                }
                return { messages };
              }
              return { safe: true, counts: { totalActive: 0 }, blockers: [] };
            },
            isGatewayRunning: async () => true,
            isOnboarded: () => true,
            getChatActivityCounts: () => ({ live: 0 }),
            nowMs: () => nowMs,
          },
          { quietMs: qMs },
        ),
      executeCommittedRestart: async ({ operationId, hold }) => {
        committedOps.push(operationId);
        hold?.release?.();
      },
    });
    cleanupFns.push(() => scheduler.beginDrain());

    const admitted = intentStore.admitIdleIntent({
      quietMs,
      reasonRevision: 1,
      requestedBy: { principal: "session_owner", source: "api" },
    });
    expect(admitted.ok).toBe(true);

    // Poll 1: silent inline command at T-2m has no matching artifact -> blocks & records watermark
    await scheduler.runTick();
    expect(committedOps).toHaveLength(0);
    expect(scheduler.getStatus().lastCheck.quiet).toBe(false);
    expect(scheduler.getStatus().lastCheck.blockedBy).toEqual(["recent_human_activity"]);
    expect(scheduler.getStatus().lastCheck.lastHumanInteractionAt).toBe(silentCommandTs);

    // Poll 2 (1m later): cron overwrites lastInteractionAt with a matching automation-result artifact.
    // Raw probe would discount to oldUserTs, but the scheduler's per-intent watermark keeps blocking.
    nowMs += 60_000;
    cronOverwroteRow = true;
    cronArtifactTs = nowMs - 10_000;
    await scheduler.runTick();
    expect(committedOps).toHaveLength(0);
    expect(scheduler.getStatus().lastCheck.quiet).toBe(false);
    expect(scheduler.getStatus().lastCheck.blockedBy).toEqual(["recent_human_activity"]);
    expect(scheduler.getStatus().lastCheck.lastHumanInteractionAt).toBe(silentCommandTs);
    expect(scheduler.getStatus().lastCheck.quietRemainingMs).toBe(7 * 60_000);

    // Poll 3 (after full 10m has elapsed since silentCommandTs): watermark ages out and restart commits
    nowMs = silentCommandTs + quietMs + 1_000;
    cronArtifactTs = nowMs - 10_000;
    await scheduler.runTick();
    expect(committedOps).toHaveLength(1);
  });

  it("handles end-to-end Protocol-2 idle restart across busy preflight, cancel, mixed human+automation quiet deferral, and repeated topic automations (GST-6851)", async () => {
    const dir = trackTemp("topic-auto-e2e-");
    let nowMs = 1_797_156_000_000;
    const quietMs = 10 * 60_000;
    const topic = "agent:main:telegram:group:-100999:topic:1001";
    const humanDm = "agent:main:telegram:dm:5001";
    const oldHumanTs = nowMs - 30 * 60_000;
    let topicHumanTs = nowMs - 4 * 60_000;
    let topicAutomationTs = nowMs - 60_000;
    let activeRunCount = 1;
    let preflightActive = 1;
    let includeTopicHumanInWindow = true;
    let automationSeq = 1;

    const buildTopicMessages = () => {
      const msgs = [
        { role: "user", content: [{ type: "text", text: "old ping" }], timestamp: oldHumanTs },
      ];
      if (includeTopicHumanInWindow) {
        msgs.push(
          { role: "user", content: [{ type: "text", text: "human follow-up" }], timestamp: topicHumanTs - 5_000 },
          {
            role: "assistant",
            provider: "openai",
            model: "gpt-6.3-astra",
            content: [{ type: "text", text: "human reply" }],
            stopReason: "stop",
            timestamp: topicHumanTs,
            __openclaw: { runId: "human-turn-1", recordTimestampMs: topicHumanTs },
          },
        );
      }
      const runId = `auto-run-${automationSeq}`;
      msgs.push(
        {
          role: "user",
          display: false,
          provenance: {
            kind: "internal_system",
            sourceTool: "cron_execution",
            jobId: "job-topic-1",
            runId: `job-topic-1:${automationSeq}`,
            sourceSessionKey: topic,
          },
          content: "Scheduled check",
          timestamp: topicAutomationTs - 12_000,
          __openclaw: { recordTimestampMs: topicAutomationTs - 12_000 },
        },
        {
          role: "assistant",
          provider: "openai",
          model: "gpt-6.3-astra",
          display: false,
          stopReason: "toolUse",
          content: [{ type: "toolCall", id: "c1", name: "code_mode", arguments: {} }],
          timestamp: topicAutomationTs - 10_000,
          __openclaw: { runId, recordTimestampMs: topicAutomationTs - 10_000 },
        },
        {
          role: "custom",
          customType: "openclaw.nested-tool.v1",
          display: true,
          excludeFromContext: true,
          content: "",
          details: {
            runId,
            toolName: "check_feed",
            startedAt: topicAutomationTs - 8_000,
            timestamp: topicAutomationTs - 8_000,
          },
          timestamp: topicAutomationTs - 8_000,
          __openclaw: { recordTimestampMs: topicAutomationTs - 8_000 },
        },
        {
          role: "toolResult",
          display: false,
          isError: false,
          content: [{ type: "text", text: "ok" }],
          timestamp: topicAutomationTs - 6_000,
          __openclaw: { runId, recordTimestampMs: topicAutomationTs - 6_000 },
        },
        {
          role: "assistant",
          provider: "openai",
          model: "gpt-6.3-astra",
          display: false,
          stopReason: "stop",
          content: [{ type: "text", text: "done" }],
          timestamp: topicAutomationTs - 2_000,
          __openclaw: { runId, recordTimestampMs: topicAutomationTs - 2_000 },
        },
        {
          role: "assistant",
          api: "openclaw-transcript",
          provider: "openclaw",
          model: "automation-result",
          openclawAutomation: { kind: "cron", jobId: "job-topic-1", runId: `job-topic-1:${automationSeq}` },
          excludeFromContext: true,
          content: [{ type: "text", text: "Posted update" }],
          timestamp: topicAutomationTs,
          __openclaw: { recordTimestampMs: topicAutomationTs },
        },
      );
      return msgs;
    };

    const readGatewayRpc = vi.fn(async (method, params) => {
      if (method === "sessions.list") {
        return {
          sessions: [
            {
              key: topic,
              lastInteractionAt: topicAutomationTs,
              lastActivityAt: topicAutomationTs,
              hasActiveRun: activeRunCount > 0,
              activeRunIds: activeRunCount > 0 ? ["live-human-req-1"] : [],
            },
            {
              key: humanDm,
              lastInteractionAt: oldHumanTs,
              lastActivityAt: oldHumanTs,
              hasActiveRun: false,
            },
          ],
          hasMore: false,
        };
      }
      if (method === "sessions.get" && params.key === topic) {
        return { messages: buildTopicMessages() };
      }
      if (method === "gateway.restart.preflight") {
        return {
          safe: preflightActive === 0,
          counts: { embeddedRuns: preflightActive, totalActive: preflightActive },
          blockers: preflightActive > 0 ? ["embeddedRuns"] : [],
        };
      }
      throw new Error("unexpected rpc " + method);
    });

    const timers = [];
    const setTimer = (fn, ms) => {
      const entry = { fn, ms, cleared: false };
      timers.push(entry);
      return entry;
    };
    const clearTimer = (entry) => {
      if (entry) entry.cleared = true;
    };

    const restartRequiredState = createRestartRequiredState({
      isGatewayRunning: async () => true,
      stateDir: dir,
      flagStore: { read: () => null, write: () => {}, clear: () => {} },
      now: () => nowMs,
      getBootId: () => "boot-auto-e2e",
    });
    restartRequiredState.reconcileOnBoot();

    const lastRestartStore = createLastRestartStore({
      managedDir: dir,
      bootId: "boot-auto-e2e",
      now: () => nowMs,
    });

    const intentStore = createRestartIntentStore({
      managedDir: dir,
      now: () => nowMs,
      getBootId: () => "boot-auto-e2e",
    });
    intentStore.reconcileOnBoot({});

    let managedGen = 1;
    const restartGateway = vi.fn(async (opts) => {
      managedGen += 1;
      opts?.onSpawn?.({
        generation: managedGen,
        bootId: "boot-auto-e2e",
        effectiveInputsHash: "hash-e2e",
        spawnedAt: nowMs,
      });
      return {
        ok: true,
        durationMs: 800,
        downtimeMs: 200,
        how: "graceful",
        spawnGeneration: managedGen,
        spawnBootId: "boot-auto-e2e",
        effectiveInputsHash: "hash-e2e",
      };
    });

    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.alphaclawIdentity = { kind: "legacy", role: "admin" };
      next();
    });

    const { restartScheduler } = registerSystemRoutes({
      app,
      OPENCLAW_DIR: dir,
      managedDir: dir,
      kKnownVars: [],
      kReservedVars: [],
      isOnboarded: () => true,
      isGatewayRunning: async () => true,
      inspectGatewayPresence: async () => ({ state: "running", pid: 43210, detail: "managed" }),
      restartGateway,
      restartRequiredState,
      restartIntentStore: intentStore,
      gatewayLifecycleLock: createGatewayLifecycleLock({ leaseMs: 60_000 }),
      watchdog: {
        getStatus: vi.fn(() => ({ lifecycle: "running", degraded: false })),
        onExpectedRestart: vi.fn(),
        onExpectedRestartSettled: vi.fn(),
        recordOperationEvent: vi.fn(),
      },
      operationEvents: {
        createOperation: vi.fn(),
        publish: vi.fn(),
        complete: vi.fn(),
        fail: vi.fn(),
      },
      readGatewayRpc,
      getChatActivityCounts: () => ({ live: 0 }),
      getManagedGatewayGeneration: () => managedGen,
      computeCurrentLaunchInputsHash: () => "hash-e2e",
      readLastRestartRecord: () => lastRestartStore.read(),
      getBootId: () => "boot-auto-e2e",
      restartScheduleTimers: { now: () => nowMs, setTimer, clearTimer },
      agentSessionsCacheTtlMs: 0,
    });
    cleanupFns.push(() => restartScheduler?.beginDrain?.());

    // 1. Queue Protocol-2 idle restart while active human request + busy preflight exist -> stays queued & blocked on active_work + recent_human_activity
    const q1 = await request(app)
      .post("/api/gateway/restart?async=1")
      .set("X-AlphaClaw-Restart-Protocol", "2")
      .set("Idempotency-Key", "e2e-auto-busy-1")
      .send({ when: "idle", quietMinutes: 10 });
    expect(q1.status).toBe(202);
    expect(q1.body).toMatchObject({
      ok: true,
      status: "queued",
      restartStatus: "queued",
    });
    expect(q1.body.queueId).toMatch(/^rq_/);

    await restartScheduler.runTick();
    expect(restartGateway).not.toHaveBeenCalled();
    const statusBusy = await request(app).get("/api/restart-status");
    expect(statusBusy.status).toBe(200);
    expect(statusBusy.body.deferredRestart.lastCheck.quiet).toBe(false);
    expect(statusBusy.body.deferredRestart.lastCheck.blockedBy).toEqual(
      expect.arrayContaining(["active_work", "recent_human_activity"]),
    );

    // 2. Cancel queued restart cleanly via DELETE /api/gateway/restart/schedule?queueId=...
    const cancelRes = await request(app)
      .delete(`/api/gateway/restart/schedule?queueId=${encodeURIComponent(q1.body.queueId)}`);
    expect(cancelRes.status).toBe(200);
    expect(cancelRes.body.ok).toBe(true);
    expect(restartGateway).not.toHaveBeenCalled();

    // 3. Re-queue idle restart once active work clears, while mixed human + automation topic is still inside quietMs -> defers without committing
    activeRunCount = 0;
    preflightActive = 0;

    const q2 = await request(app)
      .post("/api/gateway/restart?async=1")
      .set("X-AlphaClaw-Restart-Protocol", "2")
      .set("Idempotency-Key", "e2e-auto-quiet-2")
      .send({ when: "idle", quietMinutes: 10 });
    expect(q2.status).toBe(202);

    await restartScheduler.runTick();
    expect(restartGateway).not.toHaveBeenCalled();
    const statusMixed = await request(app).get("/api/restart-status");
    expect(statusMixed.status).toBe(200);
    expect(statusMixed.body.deferredRestart.lastCheck.quiet).toBe(false);
    expect(statusMixed.body.deferredRestart.lastCheck.blockedBy).toEqual(["recent_human_activity"]);

    // 4. At topicHumanTs + quietMs + 5s, a fresh automation fires inside the new window.
    // The earlier mixed-window safety watermark (initialMixedAutomationTs) stays bounded and is NOT extended by the fresh automation.
    const initialMixedAutomationTs = topicAutomationTs;
    nowMs = topicHumanTs + quietMs + 5_000;
    automationSeq += 1;
    topicAutomationTs = nowMs - 30_000;

    await restartScheduler.runTick();
    expect(restartGateway).not.toHaveBeenCalled();
    const statusWatermarkBounded = await request(app).get("/api/restart-status");
    expect(statusWatermarkBounded.status).toBe(200);
    expect(statusWatermarkBounded.body.deferredRestart.lastCheck.lastHumanInteractionAt).toBe(
      initialMixedAutomationTs,
    );

    // 5. Once that bounded watermark expires, even with a third topic automation inside the new quiet window -> discounts and commits cleanly
    nowMs = initialMixedAutomationTs + quietMs + 5_000;
    automationSeq += 1;
    topicAutomationTs = nowMs - 15_000;

    await restartScheduler.runTick();
    expect(restartGateway).toHaveBeenCalledTimes(1);
    const statusAfter = await request(app).get("/api/restart-status");
    expect(statusAfter.status).toBe(200);
    expect(statusAfter.body.deferredRestart).toBeNull();
  });
});
