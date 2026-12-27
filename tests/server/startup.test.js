const childProcess = require("child_process");
const { EventEmitter } = require("events");
const fs = require("fs");
const net = require("net");
const { runOnboardedBootSequence } = require("../../lib/server/startup");
const { setBootPhase, getBootPhase } = require("../../lib/server/boot-phase");
const { createGatewayLifecycleLock } = require("../../lib/server/gateway-lifecycle-lock");
const {
  kOpenclawBootMigrationLeaseMarginMs,
  kOpenclawBootMigrationLeaseMs,
  kOpenclawBootMigrationTimeoutMs,
} = require("../../lib/server/constants");

describe("server/startup", () => {
  // runOnboardedBootSequence mutates the boot-phase module singleton; leave
  // every test on a settled boot so nothing leaks across tests.
  afterEach(() => {
    setBootPhase("ready");
    vi.restoreAllMocks();
  });

  it("changes nothing in the OpenClaw folder in a read-only setup, and still starts the gateway", async () => {
    const writers = {
      normalizeBootConfig: vi.fn(),
      runBootMigration: vi.fn(),
      runBootNativeMaintenance: vi.fn(),
      applyResourceAutotuneOnBoot: vi.fn(),
      ensureManagedExecDefaults: vi.fn(),
      ensureUsageTrackerPluginConfig: vi.fn(),
      ensureWebhookMappingIds: vi.fn(),
      doSyncPromptFiles: vi.fn(),
      syncChannelConfig: vi.fn(),
      ensureGatewayProxyConfig: vi.fn(),
    };
    const reloadEnv = vi.fn();
    const startGateway = vi.fn();
    await runOnboardedBootSequence({
      ...writers,
      isConfigReadOnly: () => true,
      reportLockContentionAtBoot: vi.fn(),
      reloadEnv,
      readEnvFile: () => [],
      resolveSetupUrl: () => "",
      startGateway,
      watchdog: { start: vi.fn() },
      gmailWatchService: { start: vi.fn() },
    });
    for (const [name, writer] of Object.entries(writers)) {
      expect(writer, name).not.toHaveBeenCalled();
    }
    expect(reloadEnv).toHaveBeenCalledOnce();
    expect(startGateway).toHaveBeenCalledOnce();
  });

  it("reports lock contention FIRST inside the boot lock — before any step that can spawn the openclaw CLI", async () => {
    const callOrder = [];
    const mkStep = (name, ret) =>
      vi.fn(() => {
        callOrder.push(name);
        return ret;
      });
    await runOnboardedBootSequence({
      reportLockContentionAtBoot: mkStep("reportLockContentionAtBoot", {
        live: [],
        lockDirs: [],
        lines: [],
      }),
      ensureManagedExecDefaults: mkStep("ensureManagedExecDefaults"),
      ensureUsageTrackerPluginConfig: mkStep("ensureUsageTrackerPluginConfig"),
      ensureWebhookMappingIds: mkStep("ensureWebhookMappingIds", {
        changed: false,
        updatedIds: [],
      }),
      doSyncPromptFiles: mkStep("doSyncPromptFiles"),
      reloadEnv: mkStep("reloadEnv"),
      syncChannelConfig: mkStep("syncChannelConfig"),
      readEnvFile: mkStep("readEnvFile", []),
      ensureGatewayProxyConfig: mkStep("ensureGatewayProxyConfig"),
      resolveSetupUrl: mkStep("resolveSetupUrl", "https://setup.example.com"),
      runBootMigration: mkStep("runBootMigration", { status: "ok", ran: false }),
      startGateway: mkStep("startGateway"),
      watchdog: { start: mkStep("watchdog.start") },
      gmailWatchService: { start: mkStep("gmailWatchService.start") },
    });
    // The report must beat every CLI-spawning step: on openclaw >= 2026.9.1
    // all CLI work serializes on the state-lifecycle coordinator held by a
    // LIVE process — an orphan from a killed previous boot is what a later
    // "owns state-lifecycle" refusal points at; name it before anything can
    // contend with it.
    expect(callOrder[0]).toBe("reportLockContentionAtBoot");
    expect(callOrder.indexOf("reportLockContentionAtBoot")).toBeLessThan(
      callOrder.indexOf("ensureManagedExecDefaults"),
    );
    expect(callOrder.indexOf("reportLockContentionAtBoot")).toBeLessThan(
      callOrder.indexOf("syncChannelConfig"),
    );
    expect(callOrder.indexOf("reportLockContentionAtBoot")).toBeLessThan(
      callOrder.indexOf("runBootMigration"),
    );
    expect(callOrder.indexOf("runBootMigration")).toBeLessThan(
      callOrder.indexOf("startGateway"),
    );
  });

  it("a throwing boot contention report never aborts the boot sequence", async () => {
    const startGateway = vi.fn();
    await runOnboardedBootSequence({
      reportLockContentionAtBoot: vi.fn(() => {
        throw new Error("report exploded");
      }),
      ensureManagedExecDefaults: vi.fn(),
      ensureUsageTrackerPluginConfig: vi.fn(),
      ensureWebhookMappingIds: vi.fn(() => ({ changed: false, updatedIds: [] })),
      doSyncPromptFiles: vi.fn(),
      reloadEnv: vi.fn(),
      syncChannelConfig: vi.fn(),
      readEnvFile: vi.fn(() => []),
      ensureGatewayProxyConfig: vi.fn(),
      resolveSetupUrl: vi.fn(() => "https://setup.example.com"),
      startGateway,
      watchdog: { start: vi.fn() },
      gmailWatchService: { start: vi.fn() },
    });
    expect(startGateway).toHaveBeenCalled();
  });

  it("syncs gateway proxy config with the resolved setup URL before startup", async () => {
    const callOrder = [];
    const ensureManagedExecDefaults = vi.fn(() =>
      callOrder.push("ensureManagedExecDefaults"),
    );
    const ensureUsageTrackerPluginConfig = vi.fn(() =>
      callOrder.push("ensureUsageTrackerPluginConfig"),
    );
    const ensureWebhookMappingIds = vi.fn(() => {
      callOrder.push("ensureWebhookMappingIds");
      return { changed: false, updatedIds: [] };
    });
    const doSyncPromptFiles = vi.fn(() => callOrder.push("doSyncPromptFiles"));
    const reloadEnv = vi.fn(() => callOrder.push("reloadEnv"));
    const readEnvFile = vi.fn(() => {
      callOrder.push("readEnvFile");
      return [{ key: "OPENAI_API_KEY", value: "sk-test" }];
    });
    const syncChannelConfig = vi.fn(() => callOrder.push("syncChannelConfig"));
    const resolveSetupUrl = vi.fn(() => {
      callOrder.push("resolveSetupUrl");
      return "https://setup.example.com";
    });
    const ensureGatewayProxyConfig = vi.fn(() => callOrder.push("ensureGatewayProxyConfig"));
    const startGateway = vi.fn(() => callOrder.push("startGateway"));
    const watchdog = {
      start: vi.fn(() => callOrder.push("watchdog.start")),
    };
    const gmailWatchService = {
      start: vi.fn(() => callOrder.push("gmailWatchService.start")),
    };

    await runOnboardedBootSequence({
      ensureManagedExecDefaults,
      ensureUsageTrackerPluginConfig,
      ensureWebhookMappingIds,
      doSyncPromptFiles,
      reloadEnv,
      syncChannelConfig,
      readEnvFile,
      ensureGatewayProxyConfig,
      resolveSetupUrl,
      startGateway,
      watchdog,
      gmailWatchService,
    });

    expect(ensureGatewayProxyConfig).toHaveBeenCalledWith("https://setup.example.com");
    expect(callOrder).toEqual([
      "ensureManagedExecDefaults",
      "ensureUsageTrackerPluginConfig",
      "ensureWebhookMappingIds",
      "doSyncPromptFiles",
      "reloadEnv",
      "readEnvFile",
      "syncChannelConfig",
      "resolveSetupUrl",
      "ensureGatewayProxyConfig",
      "startGateway",
      "watchdog.start",
      "gmailWatchService.start",
    ]);
  });

  const createBootDeps = (overrides = {}) => ({
    ensureManagedExecDefaults: vi.fn(),
    ensureUsageTrackerPluginConfig: vi.fn(),
    ensureWebhookMappingIds: vi.fn(() => ({ changed: false, updatedIds: [] })),
    doSyncPromptFiles: vi.fn(),
    reloadEnv: vi.fn(),
    syncChannelConfig: vi.fn(),
    readEnvFile: vi.fn(() => []),
    ensureGatewayProxyConfig: vi.fn(),
    resolveSetupUrl: vi.fn(() => "https://setup.example.com"),
    startGateway: vi.fn(),
    watchdog: { start: vi.fn() },
    gmailWatchService: { start: vi.fn() },
    ...overrides,
  });

  it("a throwing prompt-file sync, env reload, or proxy-config step never skips the gateway launch (F008)", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const deps = createBootDeps({
      doSyncPromptFiles: vi.fn(() => {
        throw new Error("EACCES: mkdir gogcli");
      }),
      reloadEnv: vi.fn(() => {
        throw new Error("env reload broke");
      }),
      ensureGatewayProxyConfig: vi.fn(() => {
        throw new Error("proxy config broke");
      }),
    });

    await runOnboardedBootSequence(deps);

    expect(deps.syncChannelConfig).toHaveBeenCalledTimes(1);
    expect(deps.startGateway).toHaveBeenCalledTimes(1);
    expect(deps.watchdog.start).toHaveBeenCalledTimes(1);
    expect(errorSpy).toHaveBeenCalledWith(
      "[alphaclaw] Boot prompt-file sync failed: EACCES: mkdir gogcli",
    );
    expect(errorSpy).toHaveBeenCalledWith("[alphaclaw] Boot env reload failed: env reload broke");
    expect(errorSpy).toHaveBeenCalledWith(
      "[alphaclaw] Boot gateway proxy config failed: proxy config broke",
    );
    expect(errorSpy).not.toHaveBeenCalledWith(expect.stringContaining("Boot sequence failed"));
    errorSpy.mockRestore();
  });

  it("logs and continues when the ensure steps fail", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const deps = createBootDeps({
      ensureManagedExecDefaults: vi.fn(() => {
        throw new Error("exec defaults broke");
      }),
      ensureUsageTrackerPluginConfig: vi.fn(() => {
        throw new Error("usage tracker broke");
      }),
      ensureWebhookMappingIds: vi.fn(() => {
        throw new Error("webhook ids broke");
      }),
    });

    await runOnboardedBootSequence(deps);

    expect(errorSpy).toHaveBeenCalledWith(
      "[alphaclaw] Failed to ensure managed exec defaults on boot: exec defaults broke",
    );
    expect(errorSpy).toHaveBeenCalledWith(
      "[alphaclaw] Failed to ensure usage-tracker plugin config on boot: usage tracker broke",
    );
    expect(errorSpy).toHaveBeenCalledWith(
      "[alphaclaw] Failed to ensure webhook mapping IDs on boot: webhook ids broke",
    );
    // Boot still proceeds through the remaining steps.
    expect(deps.startGateway).toHaveBeenCalled();
    expect(deps.watchdog.start).toHaveBeenCalled();
    expect(deps.gmailWatchService.start).toHaveBeenCalled();
  });

  it("resolves with a failed boot phase and releases the lock when startGateway rejects", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const release = vi.fn();
    const acquireLifecycleLock = vi.fn(async () => release);
    const deps = createBootDeps({
      acquireLifecycleLock,
      startGateway: vi.fn(async () => {
        throw new Error("gateway refused to launch");
      }),
    });

    // Boot failures are reported via boot-phase, never thrown at the caller
    // (callers fire-and-forget; a rejection here would be unhandled).
    await expect(runOnboardedBootSequence(deps)).resolves.toBeUndefined();

    expect(getBootPhase()).toEqual({
      phase: "failed",
      error: expect.stringContaining("gateway refused to launch"),
    });
    expect(errorSpy).toHaveBeenCalledWith(
      "[alphaclaw] Boot gateway start failed: gateway refused to launch",
    );
    // The lifecycle lock must not stay held after a failed boot.
    expect(release).toHaveBeenCalledTimes(1);
    // Supervision still starts: recovering a down gateway is the watchdog's
    // job, and the boot_failed phase (above) carries the remediation UI.
    expect(deps.watchdog.start).toHaveBeenCalled();
    expect(deps.gmailWatchService.start).toHaveBeenCalled();
  });

  it("reaches the ready boot phase and releases the lock on a successful boot", async () => {
    const release = vi.fn();
    const acquireLifecycleLock = vi.fn(async () => release);
    const deps = createBootDeps({ acquireLifecycleLock });

    await runOnboardedBootSequence(deps);

    // The migration step can run doctor --fix (up to 30 min):
    // the boot hold must carry the sized lease, not the default 10-min one
    // whose force-release would hand the gateway to a queued operation
    // mid-migration.
    expect(acquireLifecycleLock).toHaveBeenCalledWith("boot", {
      leaseMs: kOpenclawBootMigrationLeaseMs,
      cleanup: expect.objectContaining({ wait: expect.any(Function) }),
    });
    expect(getBootPhase()).toEqual({ phase: "ready", error: null });
    expect(release).toHaveBeenCalledTimes(1);
    expect(deps.startGateway).toHaveBeenCalledTimes(1);
    expect(deps.watchdog.start).toHaveBeenCalledTimes(1);
  });

  it("awaits the lifecycle lock before running any gateway-mutating step", async () => {
    let resolveLock;
    const release = vi.fn();
    const acquireLifecycleLock = vi.fn(
      () =>
        new Promise((resolve) => {
          resolveLock = () => resolve(release);
        }),
    );
    const deps = createBootDeps({ acquireLifecycleLock });

    const bootPromise = runOnboardedBootSequence(deps);
    await new Promise((resolve) => setImmediate(resolve));

    // Boot is parked on acquire("boot"): nothing that mutates gateway or
    // channel state may run while another operation holds the lock.
    expect(acquireLifecycleLock).toHaveBeenCalledWith("boot", {
      leaseMs: kOpenclawBootMigrationLeaseMs,
      cleanup: expect.objectContaining({ wait: expect.any(Function) }),
    });
    expect(deps.ensureManagedExecDefaults).not.toHaveBeenCalled();
    expect(deps.syncChannelConfig).not.toHaveBeenCalled();
    expect(deps.startGateway).not.toHaveBeenCalled();
    // The phase already reports "starting" while waiting, though.
    expect(getBootPhase()).toEqual({ phase: "starting_gateway", error: null });

    resolveLock();
    await bootPromise;

    expect(deps.startGateway).toHaveBeenCalledTimes(1);
    expect(getBootPhase()).toEqual({ phase: "ready", error: null });
    expect(release).toHaveBeenCalledTimes(1);
  });

  const flushMicrotasks = () => new Promise((resolve) => setImmediate(resolve));

  it("logs a rejected channel sync without aborting the boot sequence", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const deps = createBootDeps({
      syncChannelConfig: vi.fn(() =>
        Promise.reject(new Error("channel sync exploded")),
      ),
    });

    runOnboardedBootSequence(deps);
    await flushMicrotasks();

    expect(errorSpy).toHaveBeenCalledWith(
      "[alphaclaw] Boot channel sync failed: channel sync exploded",
    );
    // The rejection never blocked the rest of the boot tick.
    expect(deps.startGateway).toHaveBeenCalled();
    expect(deps.watchdog.start).toHaveBeenCalled();
    expect(deps.gmailWatchService.start).toHaveBeenCalled();
  });

  it("logs a synchronous readEnvFile throw as a channel sync failure and keeps booting", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const deps = createBootDeps({
      readEnvFile: vi.fn(() => {
        throw new Error("env file unreadable");
      }),
    });

    await runOnboardedBootSequence(deps);

    // readEnvFile throws during argument evaluation — synchronously, before
    // syncChannelConfig can even be invoked.
    expect(deps.syncChannelConfig).not.toHaveBeenCalled();
    expect(errorSpy).toHaveBeenCalledWith(
      "[alphaclaw] Boot channel sync failed: env file unreadable",
    );
    expect(deps.ensureGatewayProxyConfig).toHaveBeenCalled();
    expect(deps.startGateway).toHaveBeenCalled();
    expect(deps.watchdog.start).toHaveBeenCalled();
    expect(deps.gmailWatchService.start).toHaveBeenCalled();
  });

  it("starts the gateway strictly after the doctor migration and only when onboarded", async () => {
    const callOrder = [];
    const deps = createBootDeps({
      runBootMigration: vi.fn(async () => {
        callOrder.push("runBootMigration");
        return { status: "ok", ran: true };
      }),
      startGateway: vi.fn(async () => {
        callOrder.push("startGateway");
      }),
    });

    await runOnboardedBootSequence(deps);

    expect(callOrder).toEqual(["runBootMigration", "startGateway"]);
    expect(deps.runBootMigration).toHaveBeenCalledWith(expect.objectContaining({ operation: expect.objectContaining({ signal: expect.anything() }) }));
    expect(getBootPhase()).toEqual({ phase: "ready", error: null });
  });

  it("sizes the boot Doctor's ceiling and the boot lease from the measured state (ALPH-23)", async () => {
    const release = vi.fn();
    const acquireLifecycleLock = vi.fn(async () => release);
    const twoHoursMs = 2 * 60 * 60 * 1000;
    const resolveDoctorTimeoutMs = vi.fn(() => twoHoursMs);
    const deps = createBootDeps({
      acquireLifecycleLock,
      resolveDoctorTimeoutMs,
      runBootMigration: vi.fn(async () => ({ status: "ok", ran: true })),
    });

    await runOnboardedBootSequence(deps);

    expect(resolveDoctorTimeoutMs).toHaveBeenCalledWith(kOpenclawBootMigrationTimeoutMs);
    expect(acquireLifecycleLock).toHaveBeenCalledWith("boot", {
      leaseMs: twoHoursMs + kOpenclawBootMigrationLeaseMarginMs,
      cleanup: expect.objectContaining({ wait: expect.any(Function) }),
    });
    expect(deps.runBootMigration).toHaveBeenCalledWith(expect.objectContaining({ timeoutMs: twoHoursMs }));
  });

  it("keeps the 30-min floor when the state cannot be measured", async () => {
    const acquireLifecycleLock = vi.fn(async () => vi.fn());
    const deps = createBootDeps({
      acquireLifecycleLock,
      resolveDoctorTimeoutMs: () => {
        throw new Error("EACCES");
      },
      runBootMigration: vi.fn(async () => ({ status: "ok", ran: true })),
    });

    await runOnboardedBootSequence(deps);

    expect(acquireLifecycleLock).toHaveBeenCalledWith("boot", expect.objectContaining({ leaseMs: kOpenclawBootMigrationLeaseMs }));
    expect(deps.runBootMigration).toHaveBeenCalledWith(expect.objectContaining({ timeoutMs: kOpenclawBootMigrationTimeoutMs }));
  });

  it("a failed doctor migration is reported and the gateway starts anyway", async () => {
    const deps = createBootDeps({
      runBootMigration: vi.fn(async () => ({ status: "failed", ran: true, reason: "timed out" })),
      finalizeBootReport: vi.fn(),
    });

    await runOnboardedBootSequence(deps);

    expect(deps.startGateway).toHaveBeenCalledTimes(1);
    expect(deps.finalizeBootReport).toHaveBeenCalledWith({
      migration: { status: "failed", ran: true, reason: "timed out" },
      gatewayHeld: false,
    });
    expect(getBootPhase()).toEqual({ phase: "ready", error: null });
  });

  it("a throwing doctor migration is logged, recorded as an error, and never holds the gateway", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const deps = createBootDeps({
      runBootMigration: vi.fn(async () => {
        throw new Error("doctor exploded");
      }),
      finalizeBootReport: vi.fn(),
    });

    await runOnboardedBootSequence(deps);

    expect(errorSpy).toHaveBeenCalledWith("[alphaclaw] Boot doctor migration failed: doctor exploded");
    expect(deps.finalizeBootReport).toHaveBeenCalledWith({
      migration: { status: "error", reason: "doctor exploded" },
      gatewayHeld: false,
    });
    expect(deps.startGateway).toHaveBeenCalledTimes(1);
    expect(deps.watchdog.start).toHaveBeenCalledTimes(1);
  });

  it("holds the gateway when the boot lease is lost — another owner now runs the lifecycle", async () => {
    let valid = true;
    const release = Object.assign(vi.fn(), { isValid: () => valid });
    const deps = createBootDeps({
      acquireLifecycleLock: vi.fn(async () => release),
      runBootMigration: vi.fn(async () => {
        valid = false;
        return { status: "ok", ran: true };
      }),
      finalizeBootReport: vi.fn(),
    });

    await runOnboardedBootSequence(deps);

    expect(deps.startGateway).not.toHaveBeenCalled();
    expect(deps.ensureManagedExecDefaults).not.toHaveBeenCalled();
    expect(deps.finalizeBootReport).toHaveBeenCalledWith(expect.objectContaining({ gatewayHeld: true }));
    expect(deps.watchdog.start).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledTimes(1);
  });

  // ── boot order: restart-op closer → report → normalization → doctor
  // migration → ensure steps → finalizeBootReport → startGateway ──
  const mkOrderedDeps = (callOrder, overrides = {}) => {
    const step = (name, ret) =>
      vi.fn(async () => {
        callOrder.push(name);
        return ret;
      });
    return createBootDeps({
      reportLockContentionAtBoot: vi.fn(() => {
        callOrder.push("reportLockContentionAtBoot");
        return { live: [], lockDirs: [], lines: [] };
      }),
      reconcileRestartOperationAtBoot: step("reconcileRestartOperationAtBoot"),
      recordBootReportServerPhase: step("recordBootReportServerPhase", { serverPhase: {} }),
      normalizeBootConfig: step("normalizeBootConfig", { changed: false }),
      runBootMigration: step("runBootMigration", { status: "ok", ran: false }),
      ensureManagedExecDefaults: step("ensureManagedExecDefaults"),
      ensureUsageTrackerPluginConfig: vi.fn(() => callOrder.push("ensureUsageTrackerPluginConfig")),
      ensureWebhookMappingIds: vi.fn(() => {
        callOrder.push("ensureWebhookMappingIds");
        return { changed: false, updatedIds: [] };
      }),
      doSyncPromptFiles: vi.fn(() => callOrder.push("doSyncPromptFiles")),
      reloadEnv: vi.fn(() => callOrder.push("reloadEnv")),
      readEnvFile: vi.fn(() => {
        callOrder.push("readEnvFile");
        return [];
      }),
      syncChannelConfig: step("syncChannelConfig"),
      resolveSetupUrl: vi.fn(() => {
        callOrder.push("resolveSetupUrl");
        return "https://setup.example.com";
      }),
      ensureGatewayProxyConfig: vi.fn(() => callOrder.push("ensureGatewayProxyConfig")),
      finalizeBootReport: step("finalizeBootReport", null),
      startGateway: step("startGateway"),
      watchdog: { start: vi.fn(() => callOrder.push("watchdog.start")) },
      gmailWatchService: { start: vi.fn(() => callOrder.push("gmailWatchService.start")) },
      ...overrides,
    });
  };

  it("runs the boot steps in the fixed order: restart-op closer → report → normalization → doctor migration → ensure steps → finalizeBootReport → startGateway", async () => {
    const callOrder = [];
    const deps = mkOrderedDeps(callOrder);

    await runOnboardedBootSequence(deps);

    expect(callOrder).toEqual([
      "reportLockContentionAtBoot",
      "reconcileRestartOperationAtBoot",
      "recordBootReportServerPhase",
      "normalizeBootConfig",
      "runBootMigration",
      "ensureManagedExecDefaults",
      "ensureUsageTrackerPluginConfig",
      "ensureWebhookMappingIds",
      "doSyncPromptFiles",
      "reloadEnv",
      "readEnvFile",
      "syncChannelConfig",
      "resolveSetupUrl",
      "ensureGatewayProxyConfig",
      "finalizeBootReport",
      "startGateway",
      "watchdog.start",
      "gmailWatchService.start",
    ]);
    expect(getBootPhase()).toEqual({ phase: "ready", error: null });
  });

  it("runs normalization and the doctor migration under the boot lease, before startGateway", async () => {
    const callOrder = [];
    const release = Object.assign(vi.fn(() => callOrder.push("release")), { isValid: () => true });
    const deps = mkOrderedDeps(callOrder, {
      acquireLifecycleLock: vi.fn(async () => {
        callOrder.push("acquireLock");
        return release;
      }),
    });

    await runOnboardedBootSequence(deps);

    expect(deps.normalizeBootConfig).toHaveBeenCalledWith({ hold: release, assertLease: expect.any(Function) });
    expect(callOrder.indexOf("acquireLock")).toBeLessThan(callOrder.indexOf("normalizeBootConfig"));
    expect(callOrder.indexOf("runBootMigration")).toBeLessThan(callOrder.indexOf("startGateway"));
    expect(callOrder.indexOf("startGateway")).toBeLessThan(callOrder.indexOf("release"));
    expect(release).toHaveBeenCalledTimes(1);
  });

  it("pre-onboarding: normalizes the config, never runs the doctor migration, finalizes and never launches", async () => {
    const callOrder = [];
    const deps = mkOrderedDeps(callOrder, { onboarded: false });

    await runOnboardedBootSequence(deps);

    expect(callOrder).toEqual([
      "reportLockContentionAtBoot",
      "reconcileRestartOperationAtBoot",
      "recordBootReportServerPhase",
      "normalizeBootConfig",
      "finalizeBootReport",
    ]);
    expect(deps.runBootMigration).not.toHaveBeenCalled();
    expect(deps.finalizeBootReport).toHaveBeenCalledWith({ migration: null, gatewayHeld: false });
    expect(deps.startGateway).not.toHaveBeenCalled();
    expect(deps.watchdog.start).not.toHaveBeenCalled();
    expect(getBootPhase()).toEqual({ phase: "ready", error: null });
  });

  it("a throwing normalization is logged and the boot continues", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const deps = mkOrderedDeps([], {
      normalizeBootConfig: vi.fn(async () => {
        throw new Error("normalize exploded");
      }),
    });

    await runOnboardedBootSequence(deps);

    expect(errorSpy).toHaveBeenCalledWith("[alphaclaw] Boot config normalization failed: normalize exploded");
    expect(deps.runBootMigration).toHaveBeenCalledTimes(1);
    expect(deps.startGateway).toHaveBeenCalledTimes(1);
  });

  it("boot step failures are logged and still launch the gateway (F008)", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const boom = (label) =>
      vi.fn(async () => {
        throw new Error(`${label} exploded`);
      });
    const deps = mkOrderedDeps([], {
      reconcileRestartOperationAtBoot: boom("restart-op"),
      recordBootReportServerPhase: boom("report"),
      finalizeBootReport: boom("finalize"),
    });

    await runOnboardedBootSequence(deps);

    expect(deps.runBootMigration).toHaveBeenCalledTimes(1);
    expect(deps.startGateway).toHaveBeenCalledTimes(1);
    expect(deps.watchdog.start).toHaveBeenCalledTimes(1);
    expect(getBootPhase()).toEqual({ phase: "ready", error: null });
    for (const label of [
      "Boot restart-operation reconcile failed: restart-op exploded",
      "Boot report server phase failed: report exploded",
      "Boot report finalize failed: finalize exploded",
    ]) {
      expect(errorSpy).toHaveBeenCalledWith(`[alphaclaw] ${label}`);
    }
    expect(errorSpy).not.toHaveBeenCalledWith(expect.stringContaining("Boot sequence failed"));
  });

  it("logs a primeStatusCaches throw after the watchdog has already started", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const deps = createBootDeps({
      primeStatusCaches: vi.fn(() => {
        throw new Error("caches broke");
      }),
    });

    await runOnboardedBootSequence(deps);

    expect(errorSpy).toHaveBeenCalledWith(
      "[alphaclaw] Failed to prime status caches on boot: caches broke",
    );
    expect(deps.primeStatusCaches).toHaveBeenCalled();
    expect(deps.watchdog.start).toHaveBeenCalled();
    expect(deps.gmailWatchService.start).toHaveBeenCalled();
  });

  it("holds config normalization, Doctor, post-Doctor convergence, and gateway launch when bin-phase pre-upgrade config snapshot failed", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const finalizeBootReport = vi.fn();
    const normalizeBootConfig = vi.fn();
    const runBootMigration = vi.fn();
    const runBootNativeMaintenance = vi.fn();
    const deps = createBootDeps({
      readPreUpgradeConfigHold: vi.fn(() => ({
        reason: "pre_upgrade_config_failed",
        detail: "openclaw-boot-migration.json is unreadable",
        message: "could not save and verify a pre-upgrade copy of openclaw.json",
      })),
      normalizeBootConfig,
      runBootMigration,
      runBootNativeMaintenance,
      finalizeBootReport,
    });

    await runOnboardedBootSequence(deps);

    expect(normalizeBootConfig).not.toHaveBeenCalled();
    expect(deps.runBootMigration).not.toHaveBeenCalled();
    expect(runBootNativeMaintenance).not.toHaveBeenCalled();
    expect(deps.ensureManagedExecDefaults).not.toHaveBeenCalled();
    expect(deps.syncChannelConfig).not.toHaveBeenCalled();
    expect(deps.ensureGatewayProxyConfig).not.toHaveBeenCalled();
    expect(deps.startGateway).not.toHaveBeenCalled();
    expect(finalizeBootReport).toHaveBeenCalledWith({
      migration: { status: "held", ran: false, reason: "pre_upgrade_config_failed" },
      gatewayHeld: true,
    });
    expect(getBootPhase()).toMatchObject({ phase: "failed" });
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining("Boot config mutations and gateway launch held"));
  });

  it("keeps async startGateway inside the cleanup barrier and fences ownership loss without marking boot ready", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const lock = createGatewayLifecycleLock({ logger: { warn: vi.fn() } });
      let resolveLaunch;
      let launchEntered;
      const entered = new Promise((resolve) => {
        launchEntered = resolve;
      });
      let observedShouldAbort = null;
      let observedSignal = null;
      let successorHold = null;

      const deps = createBootDeps({
        acquireLifecycleLock: (kind, options) => lock.acquire(kind, { ...options, leaseMs: 40 }),
        startGateway: vi.fn(async ({ shouldAbort, signal }) => {
          observedShouldAbort = shouldAbort;
          observedSignal = signal;
          launchEntered();
          await new Promise((resolve) => {
            resolveLaunch = resolve;
          });
          return shouldAbort() ? null : { pid: 9999 };
        }),
      });

      const boot = runOnboardedBootSequence(deps);
      await entered;

      expect(typeof observedShouldAbort).toBe("function");
      expect(observedShouldAbort()).toBe(false);
      expect(observedSignal.aborted).toBe(false);

      const successor = lock.acquire("restart").then((release) => {
        successorHold = release;
        return release;
      });

      await vi.advanceTimersByTimeAsync(50);

      expect(observedSignal.aborted).toBe(true);
      expect(observedShouldAbort()).toBe(true);
      // Cleanup barrier holds the lifecycle lock in cleanup until the tracked
      // boot launch drains — successor cannot enter while launch is still active.
      expect(lock.getActiveOperation()).toMatchObject({ kind: "boot", phase: "cleanup" });
      expect(successorHold).toBeNull();

      resolveLaunch();
      await boot;
      const heldBySuccessor = await successor;
      try {
        expect(lock.getActiveOperation()).toMatchObject({ kind: "restart" });
        expect(deps.watchdog.start).toHaveBeenCalledWith({ child: null });
        expect(getBootPhase().phase).toBe("failed");
        expect(getBootPhase().phase).not.toBe("ready");
      } finally {
        await heldBySuccessor();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  describe("boot + real gateway.startGateway lifecycle ownership fencing", () => {
    const gatewayModulePath = require.resolve("../../lib/server/gateway");
    const { kOnboardingMarkerPath } = require("../../lib/server/constants");
    const snapshotSweep = require("../../lib/server/openclaw-snapshot-sweep");
    const sqliteTmp = require("../../lib/server/gateway-sqlite-tmp");
    const archiveCache = require("../../lib/server/openclaw-archive-read-cache");
    const modelPolicy = require("../../lib/server/model-policy");
    const modelDefaults = require("../../lib/server/providers/model-defaults");
    const lockRecovery = require("../../lib/server/openclaw-lock-recovery");

    const runComposedBootScenario = async (mode) => {
      const originals = {
        spawn: childProcess.spawn,
        execFile: childProcess.execFile,
        createConnection: net.createConnection,
        existsSync: fs.existsSync,
        snapshot: snapshotSweep.sweepAbandonedSnapshotCopies,
        sqliteTmp: sqliteTmp.sweepGatewaySqliteTmpDir,
        archiveCache: archiveCache.relocateOpenclawArchiveReadCache,
        modelPolicy: modelPolicy.applyModelPolicyBeforeLaunch,
        modelDefaults: modelDefaults.applyOwnedProviderThinkingDefaultsBeforeLaunch,
        lockRecovery: lockRecovery.recoverStaleForeignGatewayLock,
      };
      const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const sweeps = [];
      const spawns = [];
      let successorHold = null;
      let successorPromise = null;
      const lock = createGatewayLifecycleLock({ logger: { warn: vi.fn() } });
      const shutdownController = new AbortController();
      const progress = { step: vi.fn(), abort: vi.fn() };
      let gateway;
      let probeCount = 0;

      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      try {
        snapshotSweep.sweepAbandonedSnapshotCopies = vi.fn(() => sweeps.push("snapshot"));
        sqliteTmp.sweepGatewaySqliteTmpDir = vi.fn(() => sweeps.push("sqlite_tmp"));
        archiveCache.relocateOpenclawArchiveReadCache = vi.fn(() => sweeps.push("archive_cache"));
        modelPolicy.applyModelPolicyBeforeLaunch = vi.fn(() => sweeps.push("model_policy"));
        modelDefaults.applyOwnedProviderThinkingDefaultsBeforeLaunch = vi.fn(() => sweeps.push("thinking_defaults"));
        lockRecovery.recoverStaleForeignGatewayLock = vi.fn(async () => {});
        fs.existsSync = vi.fn((targetPath) => targetPath === kOnboardingMarkerPath);
        childProcess.execFile = vi.fn((_file, _args, _opts, cb) => cb(null, "", ""));
        childProcess.spawn = vi.fn((cmd, args, opts) => {
          spawns.push({
            cmd,
            args,
            detached: opts?.detached,
            owner: lock.getActiveOperation()?.kind || null,
          });
          return Object.assign(new EventEmitter(), {
            pid: 4321,
            stdout: new EventEmitter(),
            stderr: new EventEmitter(),
            exitCode: null,
            signalCode: null,
            killed: false,
            kill: vi.fn(),
            unref: vi.fn(),
          });
        });

        net.createConnection = vi.fn(() => {
          const sock = Object.assign(new EventEmitter(), {
            setTimeout: vi.fn(),
            destroy: vi.fn(),
          });
          const probeNumber = ++probeCount;
          queueMicrotask(async () => {
            if (mode === "expired_final_probe" && probeNumber === 2) {
              successorPromise = lock.acquire("restart").then((release) => {
                successorHold = release;
                return release;
              });
              await vi.advanceTimersByTimeAsync(100);
            }
            if (mode === "expired_initial_probe" && probeNumber === 1) {
              successorPromise = lock.acquire("restart").then((release) => {
                successorHold = release;
                return release;
              });
              await vi.advanceTimersByTimeAsync(100);
            }
            if (mode === "shutdown_final_probe" && probeNumber === 2) {
              shutdownController.abort("shutdown");
              await lock.cancelActiveCleanup("shutdown");
              gateway.abortGatewayWaits("shutdown");
            }
            sock.emit("error", new Error("ECONNREFUSED"));
          });
          return sock;
        });

        delete require.cache[gatewayModulePath];
        gateway = require(gatewayModulePath);

        const deps = createBootDeps({
          signal: shutdownController.signal,
          progress,
          acquireLifecycleLock: (kind, options) =>
            lock.acquire(kind, {
              ...options,
              leaseMs: mode.startsWith("expired_") ? 80 : 10_000,
            }),
          startGateway: gateway.startGateway,
        });

        await runOnboardedBootSequence(deps);
        if (successorPromise) await successorPromise;

        return {
          sweeps,
          spawns,
          probeCount,
          successorAcquired: successorHold !== null,
          activeOwner: lock.getActiveOperation()?.kind || null,
          bootPhase: getBootPhase(),
          watchdogStart: deps.watchdog.start,
          progress,
        };
      } finally {
        await successorHold?.();
        childProcess.spawn = originals.spawn;
        childProcess.execFile = originals.execFile;
        net.createConnection = originals.createConnection;
        fs.existsSync = originals.existsSync;
        snapshotSweep.sweepAbandonedSnapshotCopies = originals.snapshot;
        sqliteTmp.sweepGatewaySqliteTmpDir = originals.sqliteTmp;
        archiveCache.relocateOpenclawArchiveReadCache = originals.archiveCache;
        modelPolicy.applyModelPolicyBeforeLaunch = originals.modelPolicy;
        modelDefaults.applyOwnedProviderThinkingDefaultsBeforeLaunch = originals.modelDefaults;
        lockRecovery.recoverStaleForeignGatewayLock = originals.lockRecovery;
        delete require.cache[gatewayModulePath];
        logSpy.mockRestore();
        warnSpy.mockRestore();
        errorSpy.mockRestore();
        vi.useRealTimers();
      }
    };

    it("prevents stale sweeps and detached spawns when the real boot lease expires during the final TCP port probe and hands off to a successor restart", async () => {
      const outcome = await runComposedBootScenario("expired_final_probe");

      expect(outcome.probeCount).toBe(2);
      expect(outcome.successorAcquired).toBe(true);
      expect(outcome.activeOwner).toBe("restart");
      expect(outcome.sweeps).toEqual([]);
      expect(outcome.spawns).toEqual([]);
      expect(outcome.watchdogStart).toHaveBeenCalledWith({ child: null });
      expect(outcome.bootPhase.phase).toBe("failed");
      expect(outcome.bootPhase.phase).not.toBe("ready");
    });

    it("prevents stale sweeps and detached spawns when the real boot lease expires during the initial TCP port probe", async () => {
      const outcome = await runComposedBootScenario("expired_initial_probe");

      expect(outcome.probeCount).toBe(1);
      expect(outcome.successorAcquired).toBe(true);
      expect(outcome.activeOwner).toBe("restart");
      expect(outcome.sweeps).toEqual([]);
      expect(outcome.spawns).toEqual([]);
      expect(outcome.watchdogStart).toHaveBeenCalledWith({ child: null });
      expect(outcome.bootPhase.phase).toBe("failed");
      expect(outcome.bootPhase.phase).not.toBe("ready");
    });

    it("suppresses pre-launch sweeps and detached spawn when shutdown fires during the final negative TCP port probe", async () => {
      const outcome = await runComposedBootScenario("shutdown_final_probe");

      expect(outcome.probeCount).toBe(2);
      expect(outcome.sweeps).toEqual([]);
      expect(outcome.spawns).toEqual([]);
      expect(outcome.watchdogStart).not.toHaveBeenCalled();
      expect(outcome.progress.abort).toHaveBeenCalledWith("shutdown");
      expect(outcome.bootPhase.phase).toBe("starting_gateway");
      expect(outcome.bootPhase.phase).not.toBe("ready");
    });

    it("completes normal boot with active ownership, running sweeps, spawning detached gateway, and marking boot ready", async () => {
      const outcome = await runComposedBootScenario("normal");

      expect(outcome.probeCount).toBe(2);
      expect(outcome.sweeps).toEqual([
        "snapshot",
        "sqlite_tmp",
        "archive_cache",
        "model_policy",
        "thinking_defaults",
      ]);
      expect(outcome.spawns).toEqual([
        {
          cmd: "openclaw",
          args: ["gateway", "run"],
          detached: true,
          owner: "boot",
        },
      ]);
      expect(outcome.activeOwner).toBeNull();
      expect(outcome.watchdogStart).toHaveBeenCalledWith({
        child: expect.objectContaining({ pid: 4321 }),
      });
      expect(outcome.bootPhase).toEqual({ phase: "ready", error: null });
    });
  });

  it("does not clobber a ready boot phase set by a successor restart while a lost-owner boot exits", async () => {
    let valid = true;
    const release = Object.assign(
      vi.fn(async () => {
        // Simulate a successor restart completing and clearing boot_failed -> ready.
        setBootPhase("ready");
      }),
      { isValid: () => valid },
    );
    const deps = createBootDeps({
      acquireLifecycleLock: vi.fn(async () => release),
      runBootMigration: vi.fn(async () => {
        valid = false;
        return { status: "ok", ran: true };
      }),
    });

    await runOnboardedBootSequence(deps);

    expect(deps.startGateway).not.toHaveBeenCalled();
    expect(getBootPhase()).toEqual({ phase: "ready", error: null });
  });

  it("marks bootPhase failed immediately when pre-launch ownership is lost before release runs", async () => {
    let valid = true;
    let phaseDuringRelease = null;
    const release = Object.assign(
      vi.fn(async () => {
        phaseDuringRelease = getBootPhase().phase;
      }),
      { isValid: () => valid },
    );
    const deps = createBootDeps({
      acquireLifecycleLock: vi.fn(async () => release),
      runBootMigration: vi.fn(async () => {
        valid = false;
        return { status: "ok", ran: true };
      }),
    });

    await runOnboardedBootSequence(deps);

    expect(deps.startGateway).not.toHaveBeenCalled();
    expect(phaseDuringRelease).toBe("failed");
    expect(getBootPhase().phase).toBe("failed");
  });

  it("flips bootPhase to failed synchronously on lease expiry during syncChannelConfig without stalling shutdown cancelActiveCleanup", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const lock = createGatewayLifecycleLock({ logger: { warn: vi.fn() } });
      let resolveChannelSync;
      let syncEntered;
      const entered = new Promise((resolve) => {
        syncEntered = resolve;
      });

      const deps = createBootDeps({
        acquireLifecycleLock: (kind, options) => lock.acquire(kind, { ...options, leaseMs: 40 }),
        syncChannelConfig: vi.fn(async () => {
          syncEntered();
          await new Promise((resolve) => {
            resolveChannelSync = resolve;
          });
        }),
      });

      const boot = runOnboardedBootSequence(deps);
      await entered;

      const successor = lock.acquire("restart");
      await vi.advanceTimersByTimeAsync(50);

      // Lease expiry synchronously flips bootPhase to failed BEFORE a
      // successor restart completes, so the successor sees failed -> ready.
      expect(getBootPhase().phase).toBe("failed");
      const heldBySuccessor = await successor;
      try {
        setBootPhase("ready");
        resolveChannelSync();
        await boot;
        // Late syncChannelConfig return must neither spawn a gateway nor
        // overwrite the successor's ready phase back to failed.
        expect(getBootPhase()).toEqual({ phase: "ready", error: null });
        expect(deps.startGateway).not.toHaveBeenCalled();
      } finally {
        await heldBySuccessor();
      }

      // Shutdown ordering check: cancelActiveCleanup("shutdown") (stopWatchdog)
      // must return immediately while syncChannelConfig is still pending so
      // stopGateway() can run next and abort gatewayAbortController.
      const shutdownLock = createGatewayLifecycleLock({ logger: { warn: vi.fn() } });
      const shutdownController = new AbortController();
      let resolveShutdownSync;
      let shutdownSyncEntered;
      const shutdownEntered = new Promise((resolve) => {
        shutdownSyncEntered = resolve;
      });
      const shutdownBoot = runOnboardedBootSequence(
        createBootDeps({
          signal: shutdownController.signal,
          acquireLifecycleLock: (kind, options) => shutdownLock.acquire(kind, { ...options, leaseMs: 10_000 }),
          syncChannelConfig: vi.fn(async () => {
            shutdownSyncEntered();
            await new Promise((resolve) => {
              resolveShutdownSync = resolve;
            });
          }),
        }),
      );
      await shutdownEntered;
      shutdownController.abort("shutdown");
      await expect(shutdownLock.cancelActiveCleanup("shutdown")).resolves.toBeUndefined();
      resolveShutdownSync();
      await shutdownBoot;
    } finally {
      vi.useRealTimers();
    }
  });
});
