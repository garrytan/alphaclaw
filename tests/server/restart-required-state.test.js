const fs = require("fs");
const os = require("os");
const path = require("path");

// Point the constants-derived default paths at a temp root before any module
// under test is required, so nothing touches the real ~/.alphaclaw.
const kTempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "alphaclaw-state-"));
process.env.ALPHACLAW_ROOT_DIR = kTempRoot;

const {
  kGatewayRestartOperationBudgetMs,
  kRestartOperationRetentionMs,
} = require("../../lib/server/constants");
const {
  createRestartRequiredState,
  restartReasonLabelFor,
} = require("../../lib/server/restart-required-state");
const {
  readRestartRequiredFlag,
  writeRestartRequiredFlag,
  clearRestartRequiredFlag,
} = require("../../lib/server/restart-required-flag");

const kTempDirs = [];
const makeStateDir = () => {
  const dir = fs.mkdtempSync(path.join(kTempRoot, "store-"));
  kTempDirs.push(dir);
  return dir;
};

const nullFlagStore = () => ({
  read: vi.fn(() => null),
  write: vi.fn(),
  clear: vi.fn(),
});

const makeDiskFlagStore = (flagPath) => ({
  read: () => readRestartRequiredFlag({ flagPath }),
  write: (reason, source) => writeRestartRequiredFlag({ flagPath, reason, source }),
  clear: (opts) => clearRestartRequiredFlag({ flagPath, ...(opts || {}) }),
});

const makeStore = (overrides = {}) =>
  createRestartRequiredState({
    isGatewayRunning: async () => true,
    flagStore: nullFlagStore(),
    stateDir: makeStateDir(),
    ...overrides,
  });

afterAll(() => {
  fs.rmSync(kTempRoot, { recursive: true, force: true });
});

describe("server/restart-required-state (reasons)", () => {
  it("dedupes reasons by code and refreshes addedAt on repeat", async () => {
    let nowMs = 1000;
    const store = makeStore({ now: () => nowMs });

    store.markRequired("channel_token_updated");
    nowMs = 2000;
    store.markRequired("channel_token_updated");

    const snapshot = await store.getSnapshot();
    expect(snapshot.restartRequired).toBe(true);
    expect(snapshot.reasons).toEqual([
      {
        code: "channel_token_updated",
        label: "Channel token updated",
        addedAt: 2000,
        since: 1000,
      },
    ]);
    expect(snapshot.reason).toBe("channel_token_updated");
  });

  it("maps known codes (and legacy aliases) to labels, raw string otherwise", async () => {
    const store = makeStore();
    store.markRequired("env_vars_changed");
    store.markRequired("config_file_edited");
    store.markRequired("gmail-watch");
    store.markRequired("webhooks");
    store.markRequired("some_unknown_reason");

    const { reasons } = await store.getSnapshot();
    const labels = Object.fromEntries(reasons.map((r) => [r.code, r.label]));
    expect(labels).toEqual({
      env_vars_changed: "Environment variables changed",
      config_file_edited: "Configuration file edited",
      "gmail-watch": "Gmail watch updated",
      webhooks: "Webhook mappings changed",
      some_unknown_reason: "some_unknown_reason",
    });
    expect(restartReasonLabelFor("openai_compat_api_enabled")).toBe(
      "OpenAI-compatible API toggled",
    );
    expect(restartReasonLabelFor("openai_compat_api_disabled")).toBe(
      "OpenAI-compatible API toggled",
    );
  });

  it("persists reasons across store instances (round-trip)", async () => {
    const stateDir = makeStateDir();
    const storeA = createRestartRequiredState({
      isGatewayRunning: async () => true,
      flagStore: nullFlagStore(),
      stateDir,
    });
    storeA.markRequired("env_vars_changed");
    storeA.markRequired("config_file_edited");

    const storeB = createRestartRequiredState({
      isGatewayRunning: async () => true,
      flagStore: nullFlagStore(),
      stateDir,
    });
    const snapshot = await storeB.getSnapshot();
    expect(snapshot.restartRequired).toBe(true);
    expect(snapshot.reasons.map((r) => r.code).sort()).toEqual([
      "config_file_edited",
      "env_vars_changed",
    ]);
    expect(snapshot.reasons.every((r) => r.label && r.addedAt > 0)).toBe(true);
  });

  it("adopts a legacy flag file as one coded reason entry", async () => {
    const flagStore = nullFlagStore();
    flagStore.read.mockReturnValue({
      reason: "telegram_actions_enabled",
      source: "cli",
      markedAt: 4242,
    });
    const store = makeStore({ flagStore });

    const snapshot = await store.getSnapshot();
    expect(snapshot.restartRequired).toBe(true);
    expect(snapshot.reason).toBe("telegram_actions_enabled");
    expect(snapshot.reasons).toEqual([
      {
        code: "telegram_actions_enabled",
        label: "Telegram actions enabled",
        addedAt: 4242,
        since: 4242,
      },
    ]);
    // Re-reading the same flag does not duplicate the entry.
    expect((await store.getSnapshot()).reasons).toHaveLength(1);
  });

  it("hasReason answers from the reasons list, a reloaded one included", () => {
    const dir = makeStateDir();
    const store = makeStore({ stateDir: dir });
    expect(store.hasReason("env_vars_changed")).toBe(false);
    store.markRequired("env_vars_changed");
    expect(store.hasReason("env_vars_changed")).toBe(true);
    expect(store.hasReason("config_file_edited")).toBe(false);
    expect(makeStore({ stateDir: dir }).hasReason("env_vars_changed")).toBe(true);
    store.clearRequired();
    expect(store.hasReason("env_vars_changed")).toBe(false);
  });

  it("clearRequired clears all reasons, the flag, and the persisted file", async () => {
    const stateDir = makeStateDir();
    const flagStore = nullFlagStore();
    const store = createRestartRequiredState({
      isGatewayRunning: async () => true,
      flagStore,
      stateDir,
    });
    store.markRequired("env_vars_changed");
    store.markRequired("config_file_edited");
    const reasonsFile = path.join(stateDir, "alphaclaw-restart-reasons.json");
    expect(fs.existsSync(reasonsFile)).toBe(true);

    store.clearRequired();
    expect(flagStore.clear).toHaveBeenCalled();
    expect(fs.existsSync(reasonsFile)).toBe(false);
    const snapshot = await store.getSnapshot();
    expect(snapshot.restartRequired).toBe(false);
    expect(snapshot.reasons).toEqual([]);
    expect(snapshot.reason).toBe("");
  });
});

describe("server/restart-required-state (operation lifecycle)", () => {
  it("begin → update lastStep → complete ok", async () => {
    let nowMs = 10_000;
    const store = makeStore({ now: () => nowMs, getBootId: () => "boot-A" });
    store.markRequired("env_vars_changed");

    const { operationId, reasonsSnapshot } = store.beginRestart();
    expect(operationId).toMatch(/[0-9a-f-]{36}/);
    expect(reasonsSnapshot).toEqual(["env_vars_changed"]);

    const active = store.getActiveRestartOperation();
    expect(active).toMatchObject({
      operationId,
      kind: "gateway_restart",
      startedAt: 10_000,
      bootId: "boot-A",
      // Initial lifetime = the shared restart-operation budget (the route
      // keepalive extends it while queued/running).
      expiresAt: 10_000 + kGatewayRestartOperationBudgetMs,
      status: "running",
      lastStep: null,
      errorSummary: null,
    });
    expect((await store.getSnapshot()).restartInProgress).toBe(true);
    expect((await store.getSnapshot()).activeOperation.operationId).toBe(
      operationId,
    );

    const updated = store.updateRestartOperation({
      operationId,
      lastStep: "stopping",
    });
    expect(updated.lastStep).toBe("stopping");
    expect(store.updateRestartOperation({ operationId: "nope" })).toBeNull();

    nowMs = 20_000;
    const record = store.completeRestart({ operationId, ok: true });
    expect(record).toMatchObject({
      operationId,
      status: "succeeded",
      completedAt: 20_000,
      errorSummary: null,
    });
    expect(store.getActiveRestartOperation()).toBeNull();
    expect(store.getLastRestartOperation().status).toBe("succeeded");

    const snapshot = await store.getSnapshot();
    expect(snapshot.restartRequired).toBe(false);
    expect(snapshot.restartInProgress).toBe(false);
    expect(snapshot.activeOperation).toBeNull();
  });

  it("completeRestart stamps a policy-refusal code on the record and the last-operation read returns it", async () => {
    let nowMs = 10_000;
    const store = makeStore({ now: () => nowMs, getBootId: () => "boot-A" });
    store.markRequired("env_vars_changed");

    const { operationId, reasonsSnapshot } = store.beginRestart();
    expect(operationId).toMatch(/[0-9a-f-]{36}/);
    expect(reasonsSnapshot).toEqual(["env_vars_changed"]);

    const active = store.getActiveRestartOperation();
    expect(active).toMatchObject({
      operationId,
      kind: "gateway_restart",
      startedAt: 10_000,
      bootId: "boot-A",
      // Initial lifetime = the shared restart-operation budget (the route
      // keepalive extends it while queued/running).
      expiresAt: 10_000 + kGatewayRestartOperationBudgetMs,
      status: "running",
      lastStep: null,
      errorSummary: null,
    });
    expect((await store.getSnapshot()).restartInProgress).toBe(true);
    expect((await store.getSnapshot()).activeOperation.operationId).toBe(
      operationId,
    );

    const updated = store.updateRestartOperation({
      operationId,
      lastStep: "stopping",
    });
    expect(updated.lastStep).toBe("stopping");
    expect(store.updateRestartOperation({ operationId: "nope" })).toBeNull();

    nowMs = 20_000;
    const record = store.completeRestart({
      operationId,
      ok: false,
      errorSummary: "held",
      code: "gateway_held",
    });
    expect(record).toMatchObject({ operationId, status: "failed", code: "gateway_held", errorSummary: "held" });
    expect(store.getLastRestartOperation()).toMatchObject({ operationId, code: "gateway_held" });
    // A non-string / empty / absent code normalizes to null.
    for (const code of [123, "", undefined, null, { nope: true }]) {
      const next = store.beginRestart();
      const closed = store.completeRestart({ operationId: next.operationId, ok: false, errorSummary: "x", code });
      expect(closed.code, String(code)).toBeNull();
    }
  });

  it("the policy-refusal code survives a fresh instance over the same dir (reload) — a refusal must never resurrect as a failed restart after an AlphaClaw restart", () => {
    let nowMs = 100_000;
    const stateDir = makeStateDir();
    const storeA = createRestartRequiredState({
      isGatewayRunning: async () => true,
      flagStore: nullFlagStore(),
      stateDir,
      now: () => nowMs,
    });
    const { operationId } = storeA.beginRestart();
    storeA.completeRestart({
      operationId,
      ok: false,
      errorSummary: "The gateway is held after a failed settings migration",
      code: "gateway_held",
    });
    const storeB = createRestartRequiredState({
      isGatewayRunning: async () => true,
      flagStore: nullFlagStore(),
      stateDir,
      now: () => nowMs,
    });
    storeB.reconcileOnBoot();
    expect(storeB.getLastRestartOperation()).toMatchObject({
      operationId,
      status: "failed",
      code: "gateway_held",
    });
  });

  it("clears only the reasons snapshot: mid-restart reasons survive", async () => {
    const store = makeStore();
    store.markRequired("env_vars_changed");

    const { operationId, reasonsSnapshot } = store.beginRestart();
    expect(reasonsSnapshot).toEqual(["env_vars_changed"]);

    // A new reason lands while the restart is in flight.
    store.markRequired("config_file_edited");

    store.completeRestart({ operationId, ok: true });
    const snapshot = await store.getSnapshot();
    expect(snapshot.restartRequired).toBe(true);
    expect(snapshot.reasons.map((r) => r.code)).toEqual(["config_file_edited"]);
    expect(snapshot.restartInProgress).toBe(false);
  });

  it("captures CLI flag reasons in the snapshot and clears the flag on success", async () => {
    const flagStore = nullFlagStore();
    flagStore.read.mockReturnValue({
      reason: "telegram_actions_enabled",
      markedAt: 1,
    });
    const store = makeStore({ flagStore });

    const { operationId, reasonsSnapshot } = store.beginRestart();
    expect(reasonsSnapshot).toEqual(["telegram_actions_enabled"]);

    store.completeRestart({ operationId, ok: true });
    expect(flagStore.clear).toHaveBeenCalled();

    // The flag file is gone now; the reason must not be re-adopted.
    flagStore.read.mockReturnValue(null);
    const snapshot = await store.getSnapshot();
    expect(snapshot.restartRequired).toBe(false);
    expect(snapshot.reasons).toEqual([]);
  });

  it("keeps a flag written mid-restart with a different code", async () => {
    const flagStore = nullFlagStore();
    const store = makeStore({ flagStore });
    store.markRequired("env_vars_changed");
    flagStore.write.mockClear();

    const { operationId } = store.beginRestart();
    // The CLI writes a new flag while the restart is running.
    flagStore.read.mockReturnValue({
      reason: "telegram_actions_enabled",
      markedAt: Date.now(),
    });
    store.completeRestart({ operationId, ok: true });
    expect(flagStore.clear).not.toHaveBeenCalled();

    // The surviving flag is re-adopted on the next snapshot.
    const snapshot = await store.getSnapshot();
    expect(snapshot.restartRequired).toBe(true);
    expect(snapshot.reasons.map((r) => r.code)).toEqual([
      "telegram_actions_enabled",
    ]);
  });

  it("preserves a same-code re-mark recorded after spawn snapshot across successful completion and store reload", async () => {
    const stateDir = makeStateDir();
    const flagPath = path.join(stateDir, "alphaclaw-restart-required.json");
    const flagStore = makeDiskFlagStore(flagPath);
    let nowMs = 10_000;
    const openStore = () =>
      createRestartRequiredState({
        isGatewayRunning: async () => true,
        flagStore,
        stateDir,
        now: () => nowMs,
      });

    const store = openStore();
    store.markRequired("webhooks");
    const { operationId } = store.beginRestart();
    // Pre-spawn edit is absorbed into the spawn coverage snapshot.
    nowMs = 10_010;
    store.markRequired("env_vars_changed");
    const spawnSnap = store.updateOperationCoverage({ operationId });
    expect(spawnSnap.reasonRevisionsSnapshot).toEqual({
      webhooks: 1,
      env_vars_changed: 2,
    });

    // Second edit with the same code lands after spawn (even inside the same ms).
    store.markRequired("webhooks");
    store.completeRestart({ operationId, ok: true });

    expect(store.hasReason("webhooks")).toBe(true);
    expect(store.hasReason("env_vars_changed")).toBe(false);
    const snapshot = await store.getSnapshot();
    expect(snapshot.restartRequired).toBe(true);
    expect(snapshot.reasons.map((r) => r.code)).toEqual(["webhooks"]);
    expect(readRestartRequiredFlag({ flagPath })?.reason).toBe("webhooks");

    const reloaded = await openStore().getSnapshot();
    expect(reloaded.restartRequired).toBe(true);
    expect(reloaded.reasons.map((r) => r.code)).toEqual(["webhooks"]);

    // Even if a caller passes a stale oversized coveredReasonRevision, the
    // per-reason snapshot captured at spawn still protects a post-spawn re-mark.
    const storeB = makeStore({ now: () => nowMs });
    storeB.markRequired("webhooks");
    const opB = storeB.beginRestart();
    storeB.markRequired("webhooks");
    storeB.completeRestart({ operationId: opB.operationId, ok: true, coveredReasonRevision: 99 });
    expect((await storeB.getSnapshot()).restartRequired).toBe(true);
    expect((await storeB.getSnapshot()).reasons.map((r) => r.code)).toEqual(["webhooks"]);
  });

  it("preserves a new same-code CLI flag written during the restart window without a prior poll and across reload", async () => {
    const stateDir = makeStateDir();
    const flagPath = path.join(stateDir, "alphaclaw-restart-required.json");
    const reasonsFile = path.join(stateDir, "alphaclaw-restart-reasons.json");
    const flagStore = makeDiskFlagStore(flagPath);
    let nowMs = 20_000;
    const openStore = () =>
      createRestartRequiredState({
        isGatewayRunning: async () => true,
        flagStore,
        stateDir,
        now: () => nowMs,
      });

    const store = openStore();
    store.markRequired("webhooks");
    const { operationId } = store.beginRestart();
    store.updateOperationCoverage({ operationId });

    // CLI writes a new flag with the SAME code while the restart is in flight
    // and before any getSnapshot() poll runs.
    nowMs = 20_500;
    writeRestartRequiredFlag({ flagPath, reason: "webhooks", source: "cli" });
    store.completeRestart({ operationId, ok: true });

    // Persisted reasons and in-memory state must keep the reason immediately,
    // preserving its original pending-since timestamp and disk flag.
    expect(store.hasReason("webhooks")).toBe(true);
    expect(fs.existsSync(reasonsFile)).toBe(true);
    expect(readRestartRequiredFlag({ flagPath })?.reason).toBe("webhooks");

    const snapshot = await store.getSnapshot();
    expect(snapshot.restartRequired).toBe(true);
    expect(snapshot.reasons).toHaveLength(1);
    expect(snapshot.reasons[0]).toMatchObject({ code: "webhooks", since: 20_000 });

    const reloaded = await openStore().getSnapshot();
    expect(reloaded.restartRequired).toBe(true);
    expect(reloaded.reasons.map((r) => r.code)).toEqual(["webhooks"]);
  });

  it("preserves a new same-code CLI flag written during restart when no disk flag existed at spawn", async () => {
    const stateDir = makeStateDir();
    const flagPath = path.join(stateDir, "alphaclaw-restart-required.json");
    const flagStore = makeDiskFlagStore(flagPath);
    const openStore = () =>
      createRestartRequiredState({
        isGatewayRunning: async () => true,
        flagStore,
        stateDir,
      });

    const store = openStore();
    store.markRequired("webhooks");
    store.markRequired("deferred_restart_requested");
    const { operationId } = store.beginRestart();
    // Displacing a synthetic deferred reason clears the flag file while
    // leaving webhooks pending in the restart snapshot.
    store.clearSyntheticReason("deferred_restart_requested");
    expect(readRestartRequiredFlag({ flagPath })).toBeNull();
    store.updateOperationCoverage({ operationId });

    // CLI writes a brand-new same-code flag while waiting for gateway ready.
    writeRestartRequiredFlag({ flagPath, reason: "webhooks", source: "cli" });
    store.completeRestart({ operationId, ok: true });

    expect(store.hasReason("webhooks")).toBe(true);
    expect(readRestartRequiredFlag({ flagPath })?.reason).toBe("webhooks");
    expect((await store.getSnapshot()).restartRequired).toBe(true);
    expect((await openStore().getSnapshot()).restartRequired).toBe(true);
  });

  it("preserves a new legacy same-code CLI flag (no seq/writeId) written during the restart window", async () => {
    const stateDir = makeStateDir();
    const flagPath = path.join(stateDir, "alphaclaw-restart-required.json");
    const flagStore = makeDiskFlagStore(flagPath);
    const openStore = () =>
      createRestartRequiredState({
        isGatewayRunning: async () => true,
        flagStore,
        stateDir,
      });

    // Legacy flag written before restart (no seq / writeId fields).
    fs.writeFileSync(
      flagPath,
      JSON.stringify({ reason: "webhooks", source: "cli", markedAt: 1000 }),
    );
    const store = openStore();
    const { operationId } = store.beginRestart();

    // Newer legacy flag with the same code written mid-restart.
    fs.writeFileSync(
      flagPath,
      JSON.stringify({ reason: "webhooks", source: "cli", markedAt: 2000 }),
    );
    store.completeRestart({ operationId, ok: true });

    expect(store.hasReason("webhooks")).toBe(true);
    expect(readRestartRequiredFlag({ flagPath })?.markedAt).toBe(2000);
    const snapshot = await store.getSnapshot();
    expect(snapshot.restartRequired).toBe(true);
    expect(snapshot.reasons[0]).toMatchObject({ code: "webhooks", addedAt: 2000 });
    expect((await openStore().getSnapshot()).restartRequired).toBe(true);

    // Same-millisecond legacy flag appearing when no flag existed at beginRestart.
    const mockFlagStore = nullFlagStore();
    const storeMock = makeStore({ flagStore: mockFlagStore, now: () => 5000 });
    storeMock.markRequired("webhooks");
    const opMock = storeMock.beginRestart();
    mockFlagStore.read.mockReturnValue({ reason: "webhooks", source: "cli", markedAt: 5000 });
    storeMock.completeRestart({ operationId: opMock.operationId, ok: true });
    expect(mockFlagStore.clear).not.toHaveBeenCalled();
    expect((await storeMock.getSnapshot()).restartRequired).toBe(true);
  });

  it("clears unmodified reasons and their disk flag cleanly on successful restart across reload", async () => {
    const stateDir = makeStateDir();
    const flagPath = path.join(stateDir, "alphaclaw-restart-required.json");
    const reasonsFile = path.join(stateDir, "alphaclaw-restart-reasons.json");
    const flagStore = makeDiskFlagStore(flagPath);
    const openStore = () =>
      createRestartRequiredState({
        isGatewayRunning: async () => true,
        flagStore,
        stateDir,
      });

    const store = openStore();
    store.markRequired("webhooks");
    const { operationId } = store.beginRestart();
    store.updateOperationCoverage({ operationId });
    store.completeRestart({ operationId, ok: true });

    expect(store.hasReason("webhooks")).toBe(false);
    expect(fs.existsSync(reasonsFile)).toBe(false);
    expect(readRestartRequiredFlag({ flagPath })).toBeNull();
    expect((await store.getSnapshot()).restartRequired).toBe(false);
    expect((await openStore().getSnapshot()).restartRequired).toBe(false);

    // Unmodified legacy CLI flag (no seq/writeId) also clears cleanly.
    fs.writeFileSync(
      flagPath,
      JSON.stringify({ reason: "telegram_actions_enabled", source: "cli", markedAt: 3000 }),
    );
    const storeLegacy = openStore();
    const opLegacy = storeLegacy.beginRestart();
    storeLegacy.completeRestart({ operationId: opLegacy.operationId, ok: true });
    expect(readRestartRequiredFlag({ flagPath })).toBeNull();
    expect((await storeLegacy.getSnapshot()).restartRequired).toBe(false);
  });

  it("clearSyntheticReason clears a pre-v0.10.401 unobserved disk flag without resurrecting and keeps unrelated CLI flags", async () => {
    const stateDir = makeStateDir();
    const flagPath = path.join(stateDir, "alphaclaw-restart-required.json");
    const reasonsFile = path.join(stateDir, "alphaclaw-restart-reasons.json");
    const flagStore = makeDiskFlagStore(flagPath);

    // Pre-v0.10.401 reasons file (no lastSeenFlagIdentity) + matching disk flag.
    fs.writeFileSync(
      reasonsFile,
      JSON.stringify({
        reasonRevision: 1,
        revisionsByCode: { deferred_restart_requested: 1 },
        reasons: [
          {
            code: "deferred_restart_requested",
            label: "Gateway restart requested",
            addedAt: 1000,
            since: 1000,
          },
        ],
      }),
    );
    writeRestartRequiredFlag({
      flagPath,
      reason: "deferred_restart_requested",
      source: "api:restart",
    });

    const store = createRestartRequiredState({
      isGatewayRunning: async () => true,
      flagStore,
      stateDir,
    });
    // Called directly on boot before any getSnapshot() poll (missed_window / schedule cancel).
    expect(store.clearSyntheticReason("deferred_restart_requested")).toEqual([
      "deferred_restart_requested",
    ]);
    expect(readRestartRequiredFlag({ flagPath })).toBeNull();
    expect(fs.existsSync(reasonsFile)).toBe(false);
    expect((await store.getSnapshot()).restartRequired).toBe(false);

    // If an unrelated CLI flag sits on disk, clearing synthetic preserves it.
    fs.writeFileSync(
      reasonsFile,
      JSON.stringify({
        reasonRevision: 1,
        revisionsByCode: { deferred_restart_requested: 1 },
        reasons: [
          {
            code: "deferred_restart_requested",
            label: "Gateway restart requested",
            addedAt: 1000,
            since: 1000,
          },
        ],
      }),
    );
    writeRestartRequiredFlag({ flagPath, reason: "webhooks", source: "cli" });
    const storeOther = createRestartRequiredState({
      isGatewayRunning: async () => true,
      flagStore,
      stateDir,
    });
    storeOther.clearSyntheticReason("deferred_restart_requested");
    expect(readRestartRequiredFlag({ flagPath })?.reason).toBe("webhooks");
    const snapOther = await storeOther.getSnapshot();
    expect(snapOther.restartRequired).toBe(true);
    expect(snapOther.reasons.map((r) => r.code)).toEqual(["webhooks"]);
  });

  it("preserves kFlagAbsent across reload, tolerates flag read throws, and keeps identity when conditional clear returns false", async () => {
    const stateDir = makeStateDir();
    let flagVal = null;
    const mockFlagStore = {
      read: vi.fn(() => flagVal),
      write: vi.fn(),
      clear: vi.fn(() => true),
    };
    const openStore = () =>
      createRestartRequiredState({
        isGatewayRunning: async () => true,
        flagStore: mockFlagStore,
        stateDir,
        now: () => 5000,
      });

    // Store A marks with no disk flag (persists lastSeenFlagIdentity: null).
    const storeA = openStore();
    storeA.markRequired("webhooks");
    // Reload into store B: kFlagAbsent must be restored so a same-ms legacy CLI
    // flag appearing after beginRestart is treated as a new cross-process write.
    const storeB = openStore();
    const { operationId } = storeB.beginRestart();
    flagVal = { reason: "webhooks", source: "cli", markedAt: 5000 };
    storeB.completeRestart({ operationId, ok: true });
    expect(mockFlagStore.clear).not.toHaveBeenCalled();
    expect((await storeB.getSnapshot()).restartRequired).toBe(true);

    // flags.read() throwing in adoptPersistedFlag must not reset lastSeenFlagIdentity
    // to kFlagAbsent (which would spuriously bump on the next successful read).
    const revBeforeThrow = storeB.getReasonRevision();
    mockFlagStore.read.mockImplementationOnce(() => {
      throw new Error("EIO");
    });
    expect(storeB.adoptPersistedFlag()).toBe(false);
    expect(storeB.getReasonRevision()).toBe(revBeforeThrow);

    // flags.clear() returning false (lock contention / concurrent write) leaves
    // the flag identity intact rather than marking it absent.
    const stateDir2 = makeStateDir();
    let currentFlag = { reason: "webhooks", source: "server", markedAt: 5000, seq: 1, writeId: "w1" };
    const contendedFlagStore = {
      read: vi.fn(() => currentFlag),
      write: vi.fn(() => currentFlag),
      clear: vi.fn(() => false),
    };
    const storeC = createRestartRequiredState({
      isGatewayRunning: async () => true,
      flagStore: contendedFlagStore,
      stateDir: stateDir2,
      now: () => 5000,
    });
    storeC.markRequired("webhooks");
    const opC = storeC.beginRestart();
    storeC.completeRestart({ operationId: opC.operationId, ok: true });
    expect(contendedFlagStore.clear).toHaveBeenCalledTimes(1);
    // Simulate a newer write that caused clear() to return false; it is adopted cleanly.
    currentFlag = { reason: "webhooks", source: "cli", markedAt: 5000, seq: 2, writeId: "w2" };
    expect((await storeC.getSnapshot()).restartRequired).toBe(true);

    // Contended clear in clearRequiredForDismiss and clearRequired must not throw.
    storeC.clearRequiredForDismiss();
    storeC.markRequired("webhooks");
    storeC.clearRequired();
    expect(contendedFlagStore.clear).toHaveBeenCalledTimes(3);
  });

  it("round-trips and sanitizes reasonRevisionsSnapshot on operation reload (dropping non-integer/coercible entries)", () => {
    const stateDir = makeStateDir();
    const operationFile = path.join(stateDir, "alphaclaw-restart-operation.json");
    const storeA = makeStore({ stateDir, now: () => 100_000 });
    storeA.markRequired("webhooks");
    const { operationId } = storeA.beginRestart();
    storeA.completeRestart({ operationId, ok: true });

    const reloadedClean = makeStore({ stateDir, now: () => 100_000 });
    expect(reloadedClean.getLastRestartOperation().reasonRevisionsSnapshot).toEqual({
      webhooks: 1,
    });

    // Corrupt with coercible non-numbers, negatives, floats, and reserved keys.
    const raw = JSON.parse(fs.readFileSync(operationFile, "utf8"));
    raw.reasonRevisionsSnapshot = {
      webhooks: 2,
      nullVal: null,
      emptyStr: "",
      falseVal: false,
      trueVal: true,
      arrVal: [],
      negVal: -1,
      floatVal: 1.5,
      strNum: "3",
      constructor: 1,
      prototype: 1,
    };
    fs.writeFileSync(operationFile, JSON.stringify(raw));

    const reloadedSanitized = makeStore({ stateDir, now: () => 100_000 });
    expect(reloadedSanitized.getLastRestartOperation().reasonRevisionsSnapshot).toEqual({
      webhooks: 2,
    });
  });

  it("complete with ok:false marks failed and keeps reasons", async () => {
    const store = makeStore();
    store.markRequired("env_vars_changed");

    const { operationId } = store.beginRestart();
    const record = store.completeRestart({
      operationId,
      ok: false,
      errorSummary: "gateway never became ready",
    });
    expect(record.status).toBe("failed");
    expect(record.errorSummary).toBe("gateway never became ready");
    expect(store.getActiveRestartOperation()).toBeNull();
    expect(store.getLastRestartOperation().status).toBe("failed");

    const snapshot = await store.getSnapshot();
    expect(snapshot.restartRequired).toBe(true);
    expect(snapshot.reasons.map((r) => r.code)).toEqual(["env_vars_changed"]);
    expect(snapshot.restartInProgress).toBe(false);
  });

  it("attaches to the existing operation on concurrent beginRestart", () => {
    const store = makeStore();
    store.markRequired("env_vars_changed");
    const first = store.beginRestart();
    const second = store.beginRestart();
    expect(second.operationId).toBe(first.operationId);
    expect(second.reasonsSnapshot).toEqual(first.reasonsSnapshot);
  });

  it("completeRestart with an unknown operationId is a safe no-op", () => {
    const store = makeStore();
    expect(store.completeRestart({ operationId: "missing", ok: true })).toBeNull();
  });
});

describe("server/restart-required-state (failed-restart recovery truth, bug #137 PR 2)", () => {
  const failedRestart = (store) => {
    store.markRequired("env_vars_changed");
    const { operationId } = store.beginRestart();
    store.completeRestart({ operationId, ok: false, errorSummary: "stop failed", code: "stop_failed" });
    return operationId;
  };

  it("the down→up heuristic no longer clears reasons while the last restart is a fresh unrecovered failure", async () => {
    let nowMs = 100_000;
    let running = true;
    const store = makeStore({ now: () => nowMs, isGatewayRunning: async () => running });
    failedRestart(store);
    running = false;
    await store.getSnapshot();
    running = true;
    expect((await store.getSnapshot()).restartRequired).toBe(true);
    // Past the hold window the legacy heuristic resumes (an expired,
    // unrecovered note must never pin the banner forever).
    nowMs += 15 * 60 * 1000 + 1;
    running = false;
    await store.getSnapshot();
    running = true;
    expect((await store.getSnapshot()).restartRequired).toBe(false);
  });

  it("markRecovered(watchdog_repair) clears only snapshot reasons added at or before the recovering launch; a later same-code edit survives", async () => {
    let nowMs = 100_000;
    const store = makeStore({ now: () => nowMs });
    const operationId = failedRestart(store);
    // The watchdog relaunches at 130 s; the user edits env again at 140 s.
    nowMs = 140_000;
    store.markRequired("env_vars_changed");
    nowMs = 150_000;
    const record = store.markRecovered({ operationId, by: "watchdog_repair", launchedAt: 130_000, at: 150_000 });
    expect(record.recovered).toEqual({ by: "watchdog_repair", at: 150_000, launchedAt: 130_000, changesLive: true });
    expect((await store.getSnapshot()).reasons.map((r) => r.code)).toEqual(["env_vars_changed"]);

    const storeB = makeStore({ now: () => nowMs });
    const opB = failedRestart(storeB);
    storeB.markRecovered({ operationId: opB, by: "watchdog_repair", launchedAt: nowMs + 5_000, at: nowMs + 10_000 });
    expect((await storeB.getSnapshot()).restartRequired).toBe(false);
    expect(storeB.getLastRestartOperation().recovered.changesLive).toBe(true);

    // Without a valid positive finite numeric launchedAt, watchdog_repair fails closed rather than clearing with recoveredAt/Date.now().
    for (const invalidLaunchedAt of [null, undefined, "130000", true, [1], 0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      const storeC = makeStore({ now: () => nowMs });
      const opC = failedRestart(storeC);
      const recC = storeC.markRecovered({
        operationId: opC,
        by: "watchdog_repair",
        launchedAt: invalidLaunchedAt,
        at: nowMs + 10_000,
      });
      expect(recC.recovered).toEqual({ by: "watchdog_repair", at: nowMs + 10_000, changesLive: false });
      expect((await storeC.getSnapshot()).restartRequired).toBe(true);
    }
  });

  it("markRecovered(watchdog_repair) preserves a new same-code CLI flag written after the recovering launch without a prior poll", async () => {
    const stateDir = makeStateDir();
    const flagPath = path.join(stateDir, "alphaclaw-restart-required.json");
    const flagStore = makeDiskFlagStore(flagPath);
    let nowMs = 100_000;
    const store = createRestartRequiredState({
      isGatewayRunning: async () => true,
      flagStore,
      stateDir,
      now: () => nowMs,
    });
    store.markRequired("webhooks");
    const { operationId } = store.beginRestart();
    store.completeRestart({ operationId, ok: false, errorSummary: "ready timeout", code: "ready_timeout" });

    // Recovering launch spawns at 130 s; CLI writes a new same-code flag at 140 s.
    nowMs = 140_000;
    fs.writeFileSync(
      flagPath,
      JSON.stringify({ reason: "webhooks", source: "cli", markedAt: 140_000, seq: 2, writeId: "cli-after-launch" }),
    );
    store.markRecovered({ operationId, by: "watchdog_repair", launchedAt: 130_000, at: 150_000 });
    expect(store.hasReason("webhooks")).toBe(true);
    expect(readRestartRequiredFlag({ flagPath })?.writeId).toBe("cli-after-launch");
    expect((await store.getSnapshot()).restartRequired).toBe(true);
  });

  it("markRecovered(restart_child) preserves post-spawn same-code CLI flags even at equal or later launchFloor", async () => {
    const stateDir = makeStateDir();
    const flagPath = path.join(stateDir, "alphaclaw-restart-required.json");
    const flagStore = makeDiskFlagStore(flagPath);
    const launchNotices = [];
    let nowMs = 5000;
    const store = createRestartRequiredState({
      isGatewayRunning: async () => true,
      flagStore,
      stateDir,
      now: () => nowMs,
      onAppliedByLaunch: (payload) => launchNotices.push(payload),
    });
    store.markRequired("env_vars_changed");
    const { operationId } = store.beginRestart();
    store.updateOperationCoverage({ operationId });
    // Post-spawn CLI flag written inside the startup window (even before listening time).
    nowMs = 5000;
    fs.writeFileSync(
      flagPath,
      JSON.stringify({ reason: "env_vars_changed", source: "cli", markedAt: 5000, seq: 2, writeId: "w2" }),
    );
    store.completeRestart({ operationId, ok: false, errorSummary: "ready timeout", code: "ready_timeout" });
    // Even if launchedAt is reported later (e.g. listening time 6000), restart_child
    // enforces the spawn revision snapshot so post-spawn edits survive and waiting
    // intents see hasUncoveredReasons: true.
    store.markRecovered({ operationId, by: "restart_child", launchedAt: 6000, at: 7000 });
    expect(store.hasPendingReasons()).toBe(true);
    expect(readRestartRequiredFlag({ flagPath })?.writeId).toBe("w2");
    expect(launchNotices).toHaveLength(1);
    expect(launchNotices[0].hasUncoveredReasons).toBe(true);
    expect(launchNotices[0].codes).toEqual([]);
  });

  it("preserves a same-code CLI flag written after gateway down-then-up recovery and during the async probe", async () => {
    // 1. Same-code CLI flag written after down -> up resets sawGatewayDownSincePending.
    let running = false;
    let flag = { reason: "telegram_actions_enabled", source: "cli", markedAt: 1000, seq: 1, writeId: "w1" };
    const flagStore = {
      read: () => flag,
      write: () => flag,
      clear: vi.fn(() => {
        flag = null;
        return true;
      }),
    };
    const store = createRestartRequiredState({
      isGatewayRunning: async () => running,
      flagStore,
      stateDir: makeStateDir(),
      now: () => 5000,
    });
    await store.getSnapshot();
    running = true;
    flag = { reason: "telegram_actions_enabled", source: "cli", markedAt: 5000, seq: 2, writeId: "w2" };
    const snap = await store.getSnapshot();
    expect(snap.restartRequired).toBe(true);
    expect(flag?.writeId).toBe("w2");
    expect(flagStore.clear).not.toHaveBeenCalled();

    // 2. Same-code CLI flag written while await isGatewayRunning() is in flight survives.
    let resolveProbe;
    let probeRunning = false;
    let flag2 = { reason: "telegram_actions_enabled", source: "cli", markedAt: 1000, seq: 1, writeId: "a1" };
    const flagStore2 = {
      read: () => flag2,
      write: () => flag2,
      clear: vi.fn(() => {
        flag2 = null;
        return true;
      }),
    };
    const store2 = createRestartRequiredState({
      isGatewayRunning: () =>
        probeRunning
          ? new Promise((resolve) => {
              resolveProbe = resolve;
            })
          : Promise.resolve(false),
      flagStore: flagStore2,
      stateDir: makeStateDir(),
      now: () => 5000,
    });
    await store2.getSnapshot();
    probeRunning = true;
    const inflight = store2.getSnapshot();
    await new Promise((r) => setImmediate(r));
    flag2 = { reason: "telegram_actions_enabled", source: "cli", markedAt: 5000, seq: 2, writeId: "a2" };
    resolveProbe(true);
    const snap2 = await inflight;
    expect(snap2.restartRequired).toBe(true);
    expect(flag2?.writeId).toBe("a2");
    expect(flagStore2.clear).not.toHaveBeenCalled();
  });

  it("ignores a stale failed gateway probe when markRequired or a CLI flag lands while the probe is in flight", async () => {
    let resolveDownProbe;
    let probeCall = 0;
    const store = createRestartRequiredState({
      isGatewayRunning: () => {
        probeCall += 1;
        if (probeCall === 1) {
          return new Promise((resolve) => {
            resolveDownProbe = resolve;
          });
        }
        return Promise.resolve(true);
      },
      flagStore: nullFlagStore(),
      stateDir: makeStateDir(),
      now: () => 5000,
    });
    store.markRequired("config_changed");
    const inflightDown = store.getSnapshot();
    await new Promise((r) => setImmediate(r));
    store.markRequired("config_changed");
    resolveDownProbe(false);
    await inflightDown;
    const nextSnap = await store.getSnapshot();
    expect(nextSnap.restartRequired).toBe(true);
    expect(nextSnap.reasons.map((r) => r.code)).toEqual(["config_changed"]);

    let resolveDownProbeCli;
    let cliProbeCall = 0;
    let flag = { reason: "config_changed", source: "cli", markedAt: 1000, seq: 1, writeId: "c1" };
    const cliStore = createRestartRequiredState({
      isGatewayRunning: () => {
        cliProbeCall += 1;
        if (cliProbeCall === 1) {
          return new Promise((resolve) => {
            resolveDownProbeCli = resolve;
          });
        }
        return Promise.resolve(true);
      },
      flagStore: {
        read: () => flag,
        write: () => flag,
        clear: vi.fn(() => {
          flag = null;
          return true;
        }),
      },
      stateDir: makeStateDir(),
      now: () => 5000,
    });
    const inflightCliDown = cliStore.getSnapshot();
    await new Promise((r) => setImmediate(r));
    flag = { reason: "config_changed", source: "cli", markedAt: 5000, seq: 2, writeId: "c2" };
    resolveDownProbeCli(false);
    await inflightCliDown;
    const nextCliSnap = await cliStore.getSnapshot();
    expect(nextCliSnap.restartRequired).toBe(true);
    expect(flag?.writeId).toBe("c2");
  });

  it("ignores a down probe started during restartInProgress or spanning a failed restart transition", async () => {
    // 1. Mid-restart probe resolves false right after completeRestart({ ok: true }) preserves a post-spawn edit.
    let resolveMidRestartProbe;
    let callCount = 0;
    const store = createRestartRequiredState({
      isGatewayRunning: () => {
        callCount += 1;
        if (callCount === 1) {
          return new Promise((resolve) => {
            resolveMidRestartProbe = resolve;
          });
        }
        return Promise.resolve(true);
      },
      flagStore: nullFlagStore(),
      stateDir: makeStateDir(),
      now: () => 5000,
    });
    store.markRequired("env_vars_changed");
    const { operationId } = store.beginRestart({ trigger: "manual" });
    store.updateOperationCoverage({ operationId });
    store.markRequired("env_vars_changed");
    const inflightMidRestart = store.getSnapshot();
    await new Promise((r) => setImmediate(r));
    store.completeRestart({ operationId, ok: true });
    resolveMidRestartProbe(false);
    await inflightMidRestart;
    const afterNextPoll = await store.getSnapshot();
    expect(afterNextPoll.restartRequired).toBe(true);
    expect(afterNextPoll.reasons.map((r) => r.code)).toEqual(["env_vars_changed"]);

    // 2. Slow down-probe started before a failed restart does not latch across the restart transition.
    let nowMs = 10_000;
    let resolvePreFailProbe;
    let callCount2 = 0;
    const store2 = createRestartRequiredState({
      isGatewayRunning: () => {
        callCount2 += 1;
        if (callCount2 === 1) {
          return new Promise((resolve) => {
            resolvePreFailProbe = resolve;
          });
        }
        return Promise.resolve(true);
      },
      flagStore: nullFlagStore(),
      stateDir: makeStateDir(),
      now: () => nowMs,
    });
    store2.markRequired("config_changed");
    const inflightPreFail = store2.getSnapshot();
    await new Promise((r) => setImmediate(r));
    const { operationId: op2 } = store2.beginRestart({ trigger: "manual" });
    store2.completeRestart({ operationId: op2, ok: false, errorSummary: "boom" });
    resolvePreFailProbe(false);
    await inflightPreFail;
    nowMs += 15 * 60 * 1000 + 1;
    const afterHoldExpires = await store2.getSnapshot();
    expect(afterHoldExpires.restartRequired).toBe(true);
    expect(afterHoldExpires.reasons.map((r) => r.code)).toEqual(["config_changed"]);

    // 3. Managed launch markAppliedByLaunch resets an earlier booting down-probe and ignores an in-flight down-probe.
    let nowMs3 = 3000;
    let running3 = false;
    const store3 = createRestartRequiredState({
      isGatewayRunning: async () => running3,
      flagStore: nullFlagStore(),
      stateDir: makeStateDir(),
      now: () => nowMs3,
    });
    nowMs3 = 3200;
    store3.markRequired("env_vars_changed");
    nowMs3 = 3500;
    await store3.getSnapshot();
    nowMs3 = 4000;
    running3 = true;
    expect(store3.markAppliedByLaunch({ by: "gateway_launch", launchedAt: 3000, at: 4000 })).toBeNull();
    nowMs3 = 4500;
    const afterLaunch = await store3.getSnapshot();
    expect(afterLaunch.restartRequired).toBe(true);
    expect(afterLaunch.reasons.map((r) => r.code)).toEqual(["env_vars_changed"]);

    let nowMs4 = 3000;
    let resolveLaunchProbe;
    let callCount4 = 0;
    const store4 = createRestartRequiredState({
      isGatewayRunning: () => {
        callCount4 += 1;
        if (callCount4 === 1) {
          return new Promise((resolve) => {
            resolveLaunchProbe = resolve;
          });
        }
        return Promise.resolve(true);
      },
      flagStore: nullFlagStore(),
      stateDir: makeStateDir(),
      now: () => nowMs4,
    });
    nowMs4 = 3200;
    store4.markRequired("env_vars_changed");
    const inflightLaunchProbe = store4.getSnapshot();
    await new Promise((r) => setImmediate(r));
    store4.markAppliedByLaunch({ by: "gateway_launch", launchedAt: 3000, at: 4000 });
    resolveLaunchProbe(false);
    await inflightLaunchProbe;
    const afterInflightLaunch = await store4.getSnapshot();
    expect(afterInflightLaunch.restartRequired).toBe(true);
    expect(afterInflightLaunch.reasons.map((r) => r.code)).toEqual(["env_vars_changed"]);
  });

  it("markRequired folds an unadopted cross-process CLI flag before overwriting the single-slot flag file", async () => {
    const dir = makeStateDir();
    const flagPath = path.join(dir, "alphaclaw-restart-required.json");
    let nowMs = 1000;
    const store = createRestartRequiredState({
      isGatewayRunning: async () => true,
      flagStore: makeDiskFlagStore(flagPath),
      stateDir: dir,
      now: () => nowMs,
    });
    store.markRequired("config_changed");
    const { operationId } = store.beginRestart({ trigger: "manual" });
    store.updateOperationCoverage({ operationId });

    nowMs = 2000;
    writeRestartRequiredFlag({ flagPath, reason: "config_changed", source: "cli" });
    store.markRequired("env_vars_changed");
    store.completeRestart({ operationId, ok: true });

    const snap = await store.getSnapshot();
    expect(snap.restartRequired).toBe(true);
    expect(snap.reasons.map((r) => r.code).sort()).toEqual(["config_changed", "env_vars_changed"]);

    nowMs = 3000;
    writeRestartRequiredFlag({ flagPath, reason: "telegram_actions_enabled", source: "cli" });
    store.markRequired("webhooks_changed");
    const snap2 = await store.getSnapshot();
    expect(snap2.reasons.map((r) => r.code).sort()).toEqual([
      "config_changed",
      "env_vars_changed",
      "telegram_actions_enabled",
      "webhooks_changed",
    ]);
  });

  it("preserves a concurrent legacy same-code flag rewrite between flags.read and flags.clear", async () => {
    const dir = makeStateDir();
    const flagPath = path.join(dir, "alphaclaw-restart-required.json");
    fs.writeFileSync(flagPath, JSON.stringify({ reason: "config_changed", source: "cli", markedAt: 1000 }));
    let raced = false;
    const racingFlagStore = {
      read: () => readRestartRequiredFlag({ flagPath }),
      write: (reason, source) => writeRestartRequiredFlag({ flagPath, reason, source }),
      clear: (opts) => {
        if (!raced) {
          raced = true;
          fs.writeFileSync(flagPath, JSON.stringify({ reason: "config_changed", source: "cli", markedAt: 2000 }));
        }
        return clearRestartRequiredFlag({ flagPath, ...(opts || {}) });
      },
    };
    const store = createRestartRequiredState({
      isGatewayRunning: async () => true,
      flagStore: racingFlagStore,
      stateDir: dir,
      now: () => 1500,
    });
    await store.getSnapshot();
    const { operationId } = store.beginRestart({ trigger: "manual" });
    store.updateOperationCoverage({ operationId });
    store.completeRestart({ operationId, ok: true });

    const persisted = readRestartRequiredFlag({ flagPath });
    expect(persisted).not.toBeNull();
    expect(persisted.markedAt).toBe(2000);
    const snapAfter = await store.getSnapshot();
    expect(snapAfter.restartRequired).toBe(true);
    expect(snapAfter.reasons.map((r) => r.code)).toEqual(["config_changed"]);
  });

  it("markRecovered(unknown) stamps the record but clears nothing; a mismatched or running operation is a no-op; the stamp survives a reload", async () => {
    const dir = makeStateDir();
    const storeA = makeStore({ stateDir: dir, now: () => 100_000 });
    const operationId = failedRestart(storeA);
    expect(storeA.markRecovered({ operationId: "someone-else", by: "watchdog_repair" })).toBeNull();
    const record = storeA.markRecovered({ operationId, by: "unknown", at: 101_000 });
    expect(record.recovered).toEqual({ by: "unknown", at: 101_000, changesLive: false });
    expect((await storeA.getSnapshot()).restartRequired).toBe(true);
    // Idempotent: a second verdict never rewrites the first.
    expect(storeA.markRecovered({ operationId, by: "watchdog_repair", at: 102_000 }).recovered.by).toBe("unknown");

    const storeB = makeStore({ stateDir: dir, now: () => 103_000 });
    expect(storeB.getLastRestartOperation().recovered).toEqual({ by: "unknown", at: 101_000, changesLive: false });
    const { operationId: runningId } = storeB.beginRestart();
    expect(storeB.markRecovered({ operationId: runningId, by: "watchdog_repair" })).toBeNull();
  });

  it("the recovery clause settles on the closed record (Bug C) and a later recovery outranks it", () => {
    let nowMs = 100_000;
    const store = makeStore({ now: () => nowMs });
    const operationId = failedRestart(store);
    // The route's preview, then the watchdog's settle (server.js wiring).
    store.patchRestartOperation({ operationId, recovery: { status: "will_check", reason: null } });
    nowMs = 160_000;
    store.patchRestartOperation({ operationId, recovery: { status: "repair_failed", reason: null } });
    expect(store.getLastRestartOperation().recovery).toEqual({ status: "repair_failed", reason: null, at: 160_000 });
    // A settle for another operation never lands here.
    expect(store.patchRestartOperation({ operationId: "someone-else", recovery: { status: "expired" } })).toBeNull();
    store.markRecovered({ operationId, by: "unknown", at: 200_000 });
    expect(store.getLastRestartOperation().recovery).toEqual({ status: "recovered", reason: null, at: 200_000 });
  });

  it("records the step timeline in order, bounded to 32 entries with an omitted count, and reloads it", () => {
    const dir = makeStateDir();
    let nowMs = 50_000;
    const storeA = makeStore({ stateDir: dir, now: () => nowMs });
    const { operationId } = storeA.beginRestart();
    storeA.updateRestartOperation({ operationId, timelineEntry: { at: 50_100, step: "stopping", status: "running", detail: { phase: "asking", graceSeconds: 30, secret: "nope" } } });
    storeA.updateRestartOperation({ operationId, timelineEntry: { at: 50_200, step: "stopping", status: "running", detail: { phase: "asking", status: "skipped", reason: "no_lsof" } } });
    storeA.updateRestartOperation({ operationId, timelineEntry: { at: "garbage", step: "stopping", status: "done" } });
    for (let i = 0; i < 35; i += 1) {
      storeA.updateRestartOperation({ operationId, timelineEntry: { at: 51_000 + i, step: "waiting_ready", status: "running" } });
    }
    storeA.completeRestart({ operationId, ok: false, errorSummary: "x", code: "ready_timeout" });
    const record = storeA.getLastRestartOperation();
    expect(record.timeline).toHaveLength(32);
    expect(record.timelineOmitted).toBe(5);
    expect(record.timeline[0]).toEqual({ at: 50_100, step: "stopping", status: "running", detail: { phase: "asking", graceSeconds: 30 } });
    expect(record.timeline[1].detail).toEqual({ phase: "asking", status: "skipped", reason: "no_lsof" });

    const storeB = makeStore({ stateDir: dir, now: () => nowMs });
    expect(storeB.getLastRestartOperation().timeline).toEqual(record.timeline);
  });
});

describe("server/restart-required-state (reasons a ready launch already applied)", () => {
  it("repro: a reason persisted by a previous process survives a fresh boot whose polls only ever see the gateway up", async () => {
    const dir = makeStateDir();
    const before = makeStore({ stateDir: dir, now: () => 1_000 });
    before.markRequired("env_vars_changed");

    // New AlphaClaw process: the gateway it launched at 5 s is up on every
    // poll, so the down→up heuristic never fires.
    const booted = makeStore({ stateDir: dir, now: () => 9_000 });
    booted.reconcileOnBoot();
    for (let poll = 0; poll < 3; poll += 1) {
      expect((await booted.getSnapshot()).reasons.map((r) => r.code)).toEqual(["env_vars_changed"]);
    }

    const cleared = booted.markAppliedByLaunch({ by: "boot_launch", launchedAt: 5_000, at: 8_000 });
    expect(cleared).toEqual({ by: "boot_launch", at: 8_000, launchedAt: 5_000, codes: ["env_vars_changed"] });
    expect((await booted.getSnapshot()).restartRequired).toBe(false);
    expect(fs.existsSync(path.join(dir, "alphaclaw-restart-reasons.json"))).toBe(false);
    // And it stays cleared for the next process.
    expect((await makeStore({ stateDir: dir }).getSnapshot()).restartRequired).toBe(false);
  });

  it("keeps a reason recorded after the launch's spawn, a same-code refresh included", async () => {
    let nowMs = 1_000;
    const store = makeStore({ now: () => nowMs });
    store.markRequired("env_vars_changed");
    store.markRequired("config_file_edited");
    // The gateway spawns at 5 s; the env is edited again at 6 s and a webhook
    // mapping changes at 7 s, before the launch reaches ready.
    nowMs = 6_000;
    store.markRequired("env_vars_changed");
    nowMs = 7_000;
    store.markRequired("webhook_mappings_changed");

    const cleared = store.markAppliedByLaunch({ by: "gateway_launch", launchedAt: 5_000 });
    expect(cleared.codes).toEqual(["config_file_edited"]);
    const snapshot = await store.getSnapshot();
    expect(snapshot.reasons.map((r) => r.code).sort()).toEqual(["env_vars_changed", "webhook_mappings_changed"]);
    expect(snapshot.reason).toBe("webhook_mappings_changed");
    // Nothing applied by a launch older than every reason.
    expect(store.markAppliedByLaunch({ by: "gateway_launch", launchedAt: 5_500 })).toBeNull();
  });

  it("folds in a CLI flag written before the spawn and clears it with the reason", async () => {
    const flagStore = nullFlagStore();
    flagStore.read.mockReturnValue({ reason: "telegram_actions_enabled", source: "cli", markedAt: 2_000 });
    const store = makeStore({ flagStore, now: () => 9_000 });
    expect(store.markAppliedByLaunch({ by: "boot_launch", launchedAt: 5_000 }).codes).toEqual(["telegram_actions_enabled"]);
    expect(flagStore.clear).toHaveBeenCalled();
  });

  it("leaves a running restart to completeRestart and a fresh failed one to markRecovered", async () => {
    let nowMs = 100_000;
    const store = makeStore({ now: () => nowMs });
    store.markRequired("env_vars_changed");
    const { operationId } = store.beginRestart();
    expect(store.markAppliedByLaunch({ launchedAt: 110_000 })).toBeNull();
    store.completeRestart({ operationId, ok: false, errorSummary: "launch failed", code: "launch_failed" });
    nowMs = 120_000;
    expect(store.markAppliedByLaunch({ launchedAt: 115_000 })).toBeNull();
    expect((await store.getSnapshot()).restartRequired).toBe(true);
    // Once the failure no longer holds (15 minutes), a later ready launch counts.
    nowMs += 15 * 60 * 1000 + 1;
    expect(store.markAppliedByLaunch({ launchedAt: nowMs - 1_000 }).codes).toEqual(["env_vars_changed"]);
  });

  it("refuses a launch with no spawn time and records an unknown 'by' as gateway_launch", () => {
    const store = makeStore({ now: () => 9_000 });
    store.markRequired("env_vars_changed");
    expect(store.markAppliedByLaunch({ by: "boot_launch" })).toBeNull();
    expect(store.markAppliedByLaunch({ by: "boot_launch", launchedAt: 0 })).toBeNull();
    expect(store.markAppliedByLaunch({ by: "watchdog_repair", launchedAt: 9_001 }).by).toBe("gateway_launch");
  });

  it("a reason recorded in the spawn's own millisecond waits for the next launch", () => {
    const store = makeStore({ now: () => 5_000 });
    store.markRequired("env_vars_changed");
    expect(store.markAppliedByLaunch({ launchedAt: 5_000 })).toBeNull();
    expect(store.markAppliedByLaunch({ launchedAt: 5_001 }).codes).toEqual(["env_vars_changed"]);
  });

  it("a failed restart persisted by an earlier process does not hold the new process's boot launch", async () => {
    const dir = makeStateDir();
    const before = makeStore({ stateDir: dir, now: () => 100_000, getBootId: () => "boot-A" });
    before.markRequired("env_vars_changed");
    const { operationId } = before.beginRestart();
    before.completeRestart({ operationId, ok: false, errorSummary: "stop failed", code: "stop_failed" });

    // AlphaClaw restarts two minutes later: the watchdog's note died with the
    // old process, so nothing would ever call markRecovered for it.
    const booted = makeStore({ stateDir: dir, now: () => 220_000, getBootId: () => "boot-B" });
    booted.reconcileOnBoot();
    expect(booted.getLastRestartOperation().status).toBe("failed");
    expect(booted.markAppliedByLaunch({ by: "boot_launch", launchedAt: 210_000 }).codes).toEqual(["env_vars_changed"]);
    expect((await booted.getSnapshot()).restartRequired).toBe(false);
  });
});

describe("server/restart-required-state (state DB schema stamp, #76 A2)", () => {
  const flushAsync = async () => {
    for (let index = 0; index < 3; index += 1) {
      await new Promise((resolve) => setImmediate(resolve));
    }
  };

  it("beginRestart reads the schema ONCE at request time; completeRestart's record carries stateDb and it survives a reload", async () => {
    const stateDir = makeStateDir();
    const readStateDbVersions = vi.fn(async () => ({
      userVersion: 15,
      agentUserVersions: [19, 19, "junk"],
      entries: [{ path: "/x" }],
    }));
    const storeA = createRestartRequiredState({
      isGatewayRunning: async () => true,
      flagStore: nullFlagStore(),
      stateDir,
      readStateDbVersions,
    });

    const { operationId } = storeA.beginRestart();
    // Synchronous contract for the route: the read is detached.
    expect(readStateDbVersions).toHaveBeenCalledTimes(1);
    await flushAsync();
    expect(storeA.getActiveRestartOperation()).toMatchObject({
      operationId,
      stateDb: { userVersion: 15, agentUserVersions: [19, 19] },
    });

    const record = storeA.completeRestart({ operationId, ok: true });
    expect(record).toMatchObject({
      status: "succeeded",
      stateDb: { userVersion: 15, agentUserVersions: [19, 19] },
    });
    // Never re-read on complete or on status reads: request time only.
    await storeA.getSnapshot();
    expect(readStateDbVersions).toHaveBeenCalledTimes(1);

    const storeB = createRestartRequiredState({
      isGatewayRunning: async () => true,
      flagStore: nullFlagStore(),
      stateDir,
    });
    expect(storeB.getLastRestartOperation()).toMatchObject({
      operationId,
      stateDb: { userVersion: 15, agentUserVersions: [19, 19] },
    });
  });

  it("a slow read that resolves after completion still stamps THAT operation, never a newer one", async () => {
    let resolveRead;
    const readStateDbVersions = vi.fn(
      () =>
        new Promise((resolve) => {
          resolveRead = resolve;
        }),
    );
    const store = makeStore({ readStateDbVersions });

    const first = store.beginRestart();
    store.completeRestart({ operationId: first.operationId, ok: false, errorSummary: "x" });
    expect(store.getLastRestartOperation().stateDb).toBeUndefined();
    resolveRead({ userVersion: 14, agentUserVersions: [] });
    await flushAsync();
    // Completed, but the same operation: evidence lands.
    expect(store.getLastRestartOperation()).toMatchObject({
      operationId: first.operationId,
      stateDb: { userVersion: 14, agentUserVersions: [] },
    });

    // A read that outlives its operation must not stamp the successor.
    const second = store.beginRestart();
    const pendingResolve = resolveRead;
    store.completeRestart({ operationId: second.operationId, ok: true });
    const third = store.beginRestart();
    pendingResolve({ userVersion: 99, agentUserVersions: [99] });
    await flushAsync();
    expect(store.getActiveRestartOperation()).toMatchObject({ operationId: third.operationId });
    expect(store.getActiveRestartOperation().stateDb).toBeUndefined();
  });

  it("a missing, throwing, rejecting or empty reader leaves the record without stateDb (never a throw out of beginRestart)", async () => {
    for (const readStateDbVersions of [
      undefined,
      vi.fn(() => {
        throw new Error("sync boom");
      }),
      vi.fn(async () => {
        throw new Error("async boom");
      }),
      vi.fn(async () => null),
      vi.fn(async () => ({ userVersion: "15", agentUserVersions: "19" })),
    ]) {
      const store = makeStore(readStateDbVersions ? { readStateDbVersions } : {});
      const { operationId } = store.beginRestart();
      await flushAsync();
      const record = store.completeRestart({ operationId, ok: true });
      expect(record.stateDb).toBeUndefined();
      expect(store.getLastRestartOperation().stateDb).toBeUndefined();
    }
  });

  it("reload guards stateDb against corrupted files: non-object or non-integer values are dropped, integers kept", () => {
    const stateDir = makeStateDir();
    const operationPath = path.join(stateDir, "alphaclaw-restart-operation.json");
    const base = {
      operationId: "op-1",
      kind: "gateway_restart",
      startedAt: 1,
      bootId: "boot-A",
      expiresAt: 2,
      status: "failed",
      lastStep: null,
      errorSummary: "boom",
      completedAt: 3,
      reasonsSnapshot: [],
    };
    // A logical clock just past completedAt keeps the record inside retention.
    const reload = () => makeStore({ stateDir, now: () => 10 });
    fs.writeFileSync(operationPath, JSON.stringify({ ...base, stateDb: "garbage" }));
    expect(reload().getLastRestartOperation().stateDb).toBeUndefined();
    fs.writeFileSync(
      operationPath,
      JSON.stringify({ ...base, stateDb: { userVersion: 15.5, agentUserVersions: [19, -1, null, 20] } }),
    );
    expect(reload().getLastRestartOperation().stateDb).toEqual({
      userVersion: null,
      agentUserVersions: [19, 20],
    });
  });
});

describe("server/restart-required-state (boot reconciliation)", () => {
  it("closes a running record from another boot as interrupted", () => {
    const stateDir = makeStateDir();
    const storeA = createRestartRequiredState({
      isGatewayRunning: async () => true,
      flagStore: nullFlagStore(),
      stateDir,
      getBootId: () => "boot-A",
    });
    storeA.markRequired("env_vars_changed");
    const { operationId } = storeA.beginRestart();

    // "AlphaClaw restarts": a new process with a new bootId reads the record.
    const storeB = createRestartRequiredState({
      isGatewayRunning: async () => true,
      flagStore: nullFlagStore(),
      stateDir,
      getBootId: () => "boot-B",
    });
    storeB.reconcileOnBoot();
    expect(storeB.getActiveRestartOperation()).toBeNull();
    const last = storeB.getLastRestartOperation();
    expect(last).toMatchObject({
      operationId,
      status: "interrupted",
      errorSummary: "AlphaClaw restarted before the operation finished",
    });
    // The interrupted reasons were never cleared: they still need a restart.
    expect(last.reasonsSnapshot).toEqual(["env_vars_changed"]);
  });

  it("closes an expired running record as interrupted", () => {
    let nowMs = 50_000;
    const store = makeStore({ now: () => nowMs, getBootId: () => "boot-A" });
    const { operationId } = store.beginRestart();

    nowMs += kGatewayRestartOperationBudgetMs + 1;
    expect(store.getActiveRestartOperation()).toBeNull();
    const last = store.getLastRestartOperation();
    expect(last.operationId).toBe(operationId);
    expect(last.status).toBe("interrupted");
  });

  it("prunes terminal records past retention", () => {
    let nowMs = 100_000;
    const stateDir = makeStateDir();
    const store = createRestartRequiredState({
      isGatewayRunning: async () => true,
      flagStore: nullFlagStore(),
      stateDir,
      now: () => nowMs,
    });
    const { operationId } = store.beginRestart();
    store.completeRestart({ operationId, ok: true });
    expect(store.getLastRestartOperation()).not.toBeNull();

    nowMs += kRestartOperationRetentionMs + 1;
    expect(store.getLastRestartOperation()).toBeNull();
    const operationFile = path.join(
      stateDir,
      "alphaclaw-restart-operation.json",
    );
    expect(fs.existsSync(operationFile)).toBe(false);
  });

  it("durationMs/downtimeMs survive a fresh instance over the same dir (reload previously dropped them)", () => {
    let nowMs = 100_000;
    const stateDir = makeStateDir();
    const storeA = createRestartRequiredState({
      isGatewayRunning: async () => true,
      flagStore: nullFlagStore(),
      stateDir,
      now: () => nowMs,
    });
    const { operationId } = storeA.beginRestart();
    storeA.completeRestart({
      operationId,
      ok: true,
      durationMs: 4200,
      downtimeMs: 3100,
    });

    // Simulated AlphaClaw supervisor restart: a brand-new instance reloads
    // the persisted record — the UI reads these fields from it.
    const storeB = createRestartRequiredState({
      isGatewayRunning: async () => true,
      flagStore: nullFlagStore(),
      stateDir,
      now: () => nowMs,
    });
    storeB.reconcileOnBoot();
    expect(storeB.getLastRestartOperation()).toMatchObject({
      operationId,
      status: "succeeded",
      durationMs: 4200,
      downtimeMs: 3100,
    });
  });

  it("evidenceTail round-trips a reload with a tail-keeping 4000-char cap", () => {
    let nowMs = 100_000;
    const stateDir = makeStateDir();
    const storeA = createRestartRequiredState({
      isGatewayRunning: async () => true,
      flagStore: nullFlagStore(),
      stateDir,
      now: () => nowMs,
    });
    const { operationId } = storeA.beginRestart();
    // Plant the cause line at the very END of an oversized tail: a
    // head-keeping cap would drop it.
    const causeLine = "state-lifecycle lock held by dead pid 57 — cannot start";
    const oversized = `${"noise line\n".repeat(600)}${causeLine}`;
    expect(oversized.length).toBeGreaterThan(4000);
    storeA.completeRestart({
      operationId,
      ok: false,
      errorSummary: "boom",
      evidenceTail: oversized,
    });
    const saved = storeA.getLastRestartOperation();
    expect(saved.evidenceTail.length).toBeLessThanOrEqual(4000);
    expect(saved.evidenceTail.endsWith(causeLine)).toBe(true);

    const storeB = createRestartRequiredState({
      isGatewayRunning: async () => true,
      flagStore: nullFlagStore(),
      stateDir,
      now: () => nowMs,
    });
    storeB.reconcileOnBoot();
    const reloaded = storeB.getLastRestartOperation();
    expect(reloaded.evidenceTail.endsWith(causeLine)).toBe(true);
    // Empty/absent stays absent — never "".
    expect(reloaded.evidenceTail).not.toBe("");
  });

  it("reload guards evidenceTail against corrupted/hand-edited files (non-string, oversized tail-keeping)", () => {
    let nowMs = 100_000;
    const stateDir = makeStateDir();
    const storeA = createRestartRequiredState({
      isGatewayRunning: async () => true,
      flagStore: nullFlagStore(),
      stateDir,
      now: () => nowMs,
    });
    const { operationId } = storeA.beginRestart();
    storeA.completeRestart({ operationId, ok: false, errorSummary: "boom" });

    const operationFile = path.join(
      stateDir,
      "alphaclaw-restart-operation.json",
    );
    // Hand-edit: non-string evidenceTail plus a multi-MB variant.
    const raw = JSON.parse(fs.readFileSync(operationFile, "utf8"));
    raw.evidenceTail = { sneaky: "object" };
    fs.writeFileSync(operationFile, JSON.stringify(raw));
    const storeB = createRestartRequiredState({
      isGatewayRunning: async () => true,
      flagStore: nullFlagStore(),
      stateDir,
      now: () => nowMs,
    });
    storeB.reconcileOnBoot();
    expect(storeB.getLastRestartOperation().evidenceTail).toBeUndefined();

    raw.evidenceTail = `${"x".repeat(3_000_000)}THE-END`;
    fs.writeFileSync(operationFile, JSON.stringify(raw));
    const storeC = createRestartRequiredState({
      isGatewayRunning: async () => true,
      flagStore: nullFlagStore(),
      stateDir,
      now: () => nowMs,
    });
    storeC.reconcileOnBoot();
    const guarded = storeC.getLastRestartOperation().evidenceTail;
    expect(guarded.length).toBe(4000);
    expect(guarded.endsWith("THE-END")).toBe(true);
  });

  it("a legacy (pre-upgrade) operation file without the new fields still loads", () => {
    let nowMs = 100_000;
    const stateDir = makeStateDir();
    const legacy = {
      operationId: "11111111-2222-3333-4444-555555555555",
      kind: "gateway_restart",
      startedAt: nowMs - 1000,
      bootId: "old-boot",
      expiresAt: nowMs + 60_000,
      status: "failed",
      lastStep: "waiting_ready",
      errorSummary: "Gateway did not become ready within 120s",
      completedAt: nowMs - 500,
      reasonsSnapshot: [],
    };
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(
      path.join(stateDir, "alphaclaw-restart-operation.json"),
      JSON.stringify(legacy),
    );
    const store = createRestartRequiredState({
      isGatewayRunning: async () => true,
      flagStore: nullFlagStore(),
      stateDir,
      now: () => nowMs,
    });
    store.reconcileOnBoot();
    const loaded = store.getLastRestartOperation();
    expect(loaded).toMatchObject({
      operationId: legacy.operationId,
      status: "failed",
    });
    expect(loaded.evidenceTail).toBeUndefined();
    expect(loaded.durationMs).toBeUndefined();
  });

  it("updateRestartOperation refreshes expiresAt (queue keepalive) without touching lastStep", () => {
    let nowMs = 10_000;
    const store = makeStore({ now: () => nowMs, getBootId: () => "boot-A" });
    const { operationId } = store.beginRestart();
    store.updateRestartOperation({ operationId, lastStep: "stopping" });

    // Keepalive: expiry extended past the initial budget; lastStep untouched.
    const refreshed = store.updateRestartOperation({
      operationId,
      expiresAt: nowMs + kGatewayRestartOperationBudgetMs * 3,
    });
    expect(refreshed.expiresAt).toBe(
      nowMs + kGatewayRestartOperationBudgetMs * 3,
    );
    expect(refreshed.lastStep).toBe("stopping");

    // The record now survives well past the initial budget...
    nowMs += kGatewayRestartOperationBudgetMs + 1;
    expect(store.getActiveRestartOperation()).not.toBeNull();
    // ...and the eventual completion persists the real outcome + evidence,
    // never "interrupted".
    const done = store.completeRestart({
      operationId,
      ok: false,
      errorSummary: "real failure",
      evidenceTail: "the real cause line",
    });
    expect(done.status).toBe("failed");
    expect(done.evidenceTail).toBe("the real cause line");
    // A non-finite or closed-record refresh is refused.
    expect(
      store.updateRestartOperation({ operationId, expiresAt: nowMs + 1 }),
    ).toBeNull();
  });

  it("a failing operation persist warns ONCE per operation (evidence is load-bearing; silence was the incident's failure mode)", () => {
    const stateDir = makeStateDir();
    const store = createRestartRequiredState({
      isGatewayRunning: async () => true,
      flagStore: nullFlagStore(),
      stateDir,
    });
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { operationId } = store.beginRestart();
    // Break the persist path: a DIRECTORY at the operation file's path makes
    // the atomic rename fail on every subsequent write.
    const operationFile = path.join(stateDir, "alphaclaw-restart-operation.json");
    fs.rmSync(operationFile, { force: true });
    fs.mkdirSync(operationFile);
    fs.writeFileSync(path.join(operationFile, "occupant"), "x");

    store.updateRestartOperation({ operationId, lastStep: "stopping" });
    store.updateRestartOperation({ operationId, lastStep: "launching" });
    const persistWarns = warnSpy.mock.calls.filter(([msg]) =>
      String(msg).includes("failed to persist restart-operation"),
    );
    expect(persistWarns).toHaveLength(1);
    warnSpy.mockRestore();
    fs.rmSync(operationFile, { recursive: true, force: true });
  });

  it("prunes stale terminal records at boot in a fresh instance", () => {
    let nowMs = 100_000;
    const stateDir = makeStateDir();
    const storeA = createRestartRequiredState({
      isGatewayRunning: async () => true,
      flagStore: nullFlagStore(),
      stateDir,
      now: () => nowMs,
    });
    const { operationId } = storeA.beginRestart();
    storeA.completeRestart({ operationId, ok: false, errorSummary: "boom" });

    nowMs += kRestartOperationRetentionMs + 1;
    const storeB = createRestartRequiredState({
      isGatewayRunning: async () => true,
      flagStore: nullFlagStore(),
      stateDir,
      now: () => nowMs,
    });
    storeB.reconcileOnBoot();
    expect(storeB.getLastRestartOperation()).toBeNull();
  });
});

describe("server/restart-required-state (crash cause on the record, #76 A3)", () => {
  it("a FAILED restart reads the watchdog's lastExit.cause once at completion and the cause survives a reload", () => {
    const stateDir = makeStateDir();
    const readLastExitCause = vi.fn(() => "state_schema_too_new");
    const storeA = createRestartRequiredState({
      isGatewayRunning: async () => true,
      flagStore: nullFlagStore(),
      stateDir,
      readLastExitCause,
    });
    const { operationId } = storeA.beginRestart();
    expect(readLastExitCause).not.toHaveBeenCalled();
    const record = storeA.completeRestart({ operationId, ok: false, errorSummary: "boom" });
    expect(readLastExitCause).toHaveBeenCalledTimes(1);
    expect(record).toMatchObject({ status: "failed", cause: "state_schema_too_new" });

    const storeB = createRestartRequiredState({
      isGatewayRunning: async () => true,
      flagStore: nullFlagStore(),
      stateDir,
    });
    expect(storeB.getLastRestartOperation()).toMatchObject({
      operationId,
      cause: "state_schema_too_new",
    });
  });

  it("a succeeded restart and a policy refusal never consult the reader and carry no cause", () => {
    const readLastExitCause = vi.fn(() => "oom");
    const store = makeStore({ readLastExitCause });
    const ok = store.beginRestart();
    const done = store.completeRestart({ operationId: ok.operationId, ok: true });
    expect(done).not.toHaveProperty("cause");
    const refused = store.beginRestart();
    const closed = store.completeRestart({
      operationId: refused.operationId,
      ok: false,
      errorSummary: "held",
      code: "gateway_held",
    });
    expect(closed).not.toHaveProperty("cause");
    expect(readLastExitCause).not.toHaveBeenCalled();
  });

  it("an explicit cause wins over the reader; a missing, throwing or empty reader leaves the record without one", () => {
    const store = makeStore({
      readLastExitCause: () => {
        throw new Error("no watchdog yet");
      },
    });
    const first = store.beginRestart();
    expect(
      store.completeRestart({ operationId: first.operationId, ok: false, errorSummary: "x", cause: "legacy_exec_approvals" }),
    ).toMatchObject({ cause: "legacy_exec_approvals" });
    const second = store.beginRestart();
    expect(
      store.completeRestart({ operationId: second.operationId, ok: false, errorSummary: "x" }),
    ).not.toHaveProperty("cause");
    const storeEmpty = makeStore({ readLastExitCause: () => null });
    const third = storeEmpty.beginRestart();
    expect(
      storeEmpty.completeRestart({ operationId: third.operationId, ok: false, errorSummary: "x" }),
    ).not.toHaveProperty("cause");
    const storeNone = makeStore();
    const fourth = storeNone.beginRestart();
    expect(
      storeNone.completeRestart({ operationId: fourth.operationId, ok: false, errorSummary: "x" }),
    ).not.toHaveProperty("cause");
  });

  it("reload guards cause against corrupted files: non-string dropped, overlong string capped at 64 chars", () => {
    const stateDir = makeStateDir();
    const store = makeStore({ stateDir });
    const { operationId } = store.beginRestart();
    store.completeRestart({ operationId, ok: false, errorSummary: "boom", cause: "x".repeat(200) });
    const filePath = path.join(stateDir, "alphaclaw-restart-operation.json");
    const persisted = JSON.parse(fs.readFileSync(filePath, "utf8"));
    expect(persisted.cause).toHaveLength(64);
    fs.writeFileSync(filePath, JSON.stringify({ ...persisted, cause: { nested: true } }));
    const reloaded = createRestartRequiredState({
      isGatewayRunning: async () => true,
      flagStore: nullFlagStore(),
      stateDir,
    });
    expect(reloaded.getLastRestartOperation()).not.toHaveProperty("cause");
  });
});
