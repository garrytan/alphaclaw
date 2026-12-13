// Gateway restart scheduler: owns both timed ("at") and deferred idle-queued
// ("idle") restarts.
//
// In legacy/unit-test mode (no restartIntentStore injected), preserves the
// exact timed-schedule contract backed by restartRequiredState.
// In full mode (with restartIntentStore), runs a single-flight 30s watcher ONLY
// while an intent is waiting, executes a cancellable provisional checking phase
// before any irreversible side effect, and commits atomically into the shared
// restart pipeline.

const crypto = require("crypto");
const { kGatewayRestartLeaseMs, kGatewayRestartOperationBudgetMs } = require("./constants");
const { buildExecutedBy } = require("./restart-attribution");

const kScheduledRestartSource = "api:scheduled_restart";
const kDeferredIdleExecutedSource = "scheduler:deferred_idle";
const kRestartScheduleMaxAheadMs = 7 * 24 * 60 * 60 * 1000;
const kRestartScheduleRetryMs = 60 * 1000;
const kRestartScheduleRetryWindowMs = 15 * 60 * 1000;
const kIdleWatchIntervalMs = 30 * 1000;
const kProvisionalMaxSampleAgeMs = 5 * 1000;
const kDeferredLongWaitWarningMs = 6 * 60 * 60 * 1000;

const parseScheduleTime = (value) => {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value !== "string" || !value.trim()) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
};

const validateScheduleTime = (value, { nowMs, maxAheadMs = kRestartScheduleMaxAheadMs }) => {
  const at = parseScheduleTime(value);
  if (at == null) {
    return { ok: false, code: "invalid_time", error: "Pick a valid time for the restart." };
  }
  if (at <= nowMs) {
    return { ok: false, code: "time_in_past", error: "That time has already passed. Pick a later time." };
  }
  if (at - nowMs > maxAheadMs) {
    return { ok: false, code: "time_too_far", error: "Pick a time within the next 7 days." };
  }
  return { ok: true, at };
};

// Safe ISO formatter: never calls toISOString on null/absent timestamps (F9).
const formatScheduledFor = (at) => {
  const num = Number(at);
  if (!Number.isFinite(num) || num <= 0) return null;
  return new Date(num).toISOString();
};

const isHardPrelaunchRefusal = (error) => {
  const name = error?.name || "";
  const code = error?.code || "";
  return (
    name === "GatewayPrelaunchHookError" ||
    name === "GatewayRequiredPluginsError" ||
    name === "GatewayOpenclawPackageError" ||
    code === "prelaunch_hook_refused" ||
    code === "required_plugins_hold" ||
    code === "required_plugins_missing" ||
    code === "openclaw_package_mismatch"
  );
};

const prelaunchRefusalCode = (error) => {
  if (error?.name === "GatewayRequiredPluginsError" || error?.code === "required_plugins_hold" || error?.code === "required_plugins_missing") {
    return "required_plugins_missing";
  }
  if (error?.name === "GatewayOpenclawPackageError" || error?.code === "openclaw_package_mismatch") {
    return "openclaw_package_mismatch";
  }
  return "prelaunch_hook_refused";
};

const createRestartScheduler = ({
  restartRequiredState,
  restartIntentStore = null,
  // Timed-schedule runner: ({ schedule, intent }) -> { started: true, operationId } | { started: false, code }
  startRestart = null,
  // Deferred idle committed runner: ({ intent, operationId, hold, prepared, committedReasonRevision, deadlineAt }) -> Promise<void>
  executeCommittedRestart = null,
  // Deferred probe: ({ quietMs, fresh }) -> Promise<probeResult>
  probeDeferredRestart = null,
  gatewayLifecycleLock = null,
  getBoxLock = null,
  prepareGatewayLaunch = null,
  prepareOpenclawChannelPlugins = null,
  checkGracefulAskEligibility = null,
  isWatchdogRecovering = () => false,
  getManagedGatewayGeneration = () => null,
  recordSkipped = () => {},
  onStateChange = () => {},
  now = () => Date.now(),
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  retryMs = kRestartScheduleRetryMs,
  retryWindowMs = kRestartScheduleRetryWindowMs,
  idleWatchIntervalMs = kIdleWatchIntervalMs,
  provisionalMaxSampleAgeMs = kProvisionalMaxSampleAgeMs,
  restartLeaseMs = kGatewayRestartLeaseMs,
  operationBudgetMs = kGatewayRestartOperationBudgetMs,
  logger = console,
} = {}) => {
  let timer = null;
  let draining = false;
  let dispatchInFlight = null;
  let provisionalChecking = false;
  let provisionalQueueId = null;
  let provisionalAbortController = null;
  let provisionalHold = null;
  let provisionalWriterActive = false;
  let lastCheck = null;
  let observedHumanWatermark = null;

  const emitChange = () => {
    try {
      onStateChange();
    } catch {}
  };

  const disarm = () => {
    if (timer) clearTimer(timer);
    timer = null;
  };

  // Abort an in-flight provisional checking cycle. During read-only probes the
  // lifecycle hold can be released immediately; while a preparation writer
  // (prelaunch hook / plugin preflight) is running, keep the hold until the
  // writer exits so two writers never overlap, and let callers await drain.
  const abortProvisional = ({ waitForWriters = false } = {}) => {
    if (provisionalAbortController) {
      try {
        provisionalAbortController.abort();
      } catch {}
      provisionalAbortController = null;
    }
    if (provisionalHold && !provisionalWriterActive) {
      const holdToRelease = provisionalHold;
      provisionalHold = null;
      try {
        if (typeof holdToRelease === "function") holdToRelease();
        else holdToRelease?.release?.();
      } catch {}
    }
    if (provisionalChecking) {
      provisionalChecking = false;
      provisionalQueueId = null;
      emitChange();
    }
    if (waitForWriters && provisionalWriterActive && dispatchInFlight) {
      return dispatchInFlight.catch(() => {});
    }
    return Promise.resolve();
  };

  const beginDrain = () => {
    draining = true;
    disarm();
    abortProvisional();
  };

  // --- Legacy timed-only path (no restartIntentStore injected) -------------
  if (!restartIntentStore) {
    const skip = (schedule, code) => {
      restartRequiredState.clearRestartSchedule();
      logger.warn(
        `[alphaclaw] scheduled restart skipped scheduledFor=${formatScheduledFor(schedule.at) || "unknown"} reason=${code}`,
      );
      try {
        recordSkipped({ code, scheduledFor: schedule.at });
      } catch {}
    };

    const fire = () => {
      timer = null;
      if (draining) return;
      const schedule = restartRequiredState.getRestartSchedule();
      if (!schedule) return;
      const nowMs = now();
      if (schedule.at > nowMs) {
        startTimer(schedule.at - nowMs);
        return;
      }
      if (nowMs - schedule.at > retryWindowMs) {
        skip(schedule, "missed_window");
        return;
      }
      let result;
      try {
        result = startRestart?.({ schedule });
      } catch {
        result = { started: false, code: "start_failed" };
      }
      if (result?.started) {
        restartRequiredState.clearRestartSchedule();
        logger.log(
          `[alphaclaw] scheduled restart started scheduledFor=${formatScheduledFor(schedule.at) || "unknown"} op=${String(result.operationId || "").slice(0, 8)}`,
        );
        return;
      }
      logger.warn(
        `[alphaclaw] scheduled restart refused scheduledFor=${formatScheduledFor(schedule.at) || "unknown"} code=${result?.code || "unknown"} retryInSeconds=${Math.round(retryMs / 1000)}`,
      );
      startTimer(retryMs);
    };

    const startTimer = (delayMs) => {
      if (draining) return;
      timer = setTimer(fire, Math.max(0, delayMs));
      timer?.unref?.();
    };

    const arm = () => {
      disarm();
      if (draining) return;
      const schedule = restartRequiredState.getRestartSchedule?.();
      if (schedule) startTimer(schedule.at - now());
    };

    const schedule = ({ at } = {}) => {
      const validation = validateScheduleTime(at, { nowMs: now() });
      if (!validation.ok) return { ...validation, status: 400 };
      const stored = restartRequiredState.setRestartSchedule({ at: validation.at });
      if (!stored) {
        return {
          ok: false,
          status: 409,
          code: "no_restart_required",
          error: "No gateway restart is pending, so there is nothing to schedule.",
        };
      }
      arm();
      logger.log(`[alphaclaw] scheduled restart set scheduledFor=${formatScheduledFor(stored.at)}`);
      return { ok: true, schedule: stored };
    };

    const cancel = () => {
      const existing = restartRequiredState.getRestartSchedule();
      restartRequiredState.clearRestartSchedule();
      disarm();
      if (existing) {
        logger.log(`[alphaclaw] scheduled restart cancelled scheduledFor=${formatScheduledFor(existing.at)}`);
      }
      return { cancelled: Boolean(existing) };
    };

    return {
      arm,
      kick: () => {},
      schedule,
      cancel,
      abortProvisional,
      beginDrain,
      stop: beginDrain,
      getStatus: () => ({
        activeIntent: null,
        checking: false,
        checkingQueueId: null,
        lastCheck: null,
        longWaitWarning: false,
      }),
    };
  }

  // --- Full durable intent path (mode: "idle" + mode: "at") ----------------

  const isStillValid = (expectedGen, expectedQueueId) => {
    if (draining) return false;
    try {
      if (restartIntentStore.getGeneration() !== expectedGen) return false;
      const current = restartIntentStore.getActiveIntent();
      return Boolean(current && current.queueId === expectedQueueId && current.state === "waiting");
    } catch {
      return false;
    }
  };

  // Retain the highest observed human interaction timestamp across scheduler
  // polls for the active intent so a later background artifact overwrite on
  // OpenClaw's lastInteractionAt cannot erase a silent command observed earlier
  // before the quiet window genuinely expires.
  const applyObservedHumanWatermark = (probe, intent) => {
    if (!probe || !intent?.queueId) return probe;
    if (observedHumanWatermark && observedHumanWatermark.queueId !== intent.queueId) {
      observedHumanWatermark = null;
    }
    const probeClockRaw = Number(probe.earliestObservedAtMs);
    const probeClockMs =
      Number.isFinite(probeClockRaw) && probeClockRaw > 0 ? probeClockRaw : now();
    const observedRaw = Number(probe.lastHumanInteractionAt);
    const probeLastTs = Number.isFinite(observedRaw) && observedRaw > 0 ? observedRaw : null;
    if (probeLastTs !== null) {
      const clampedTs = Math.min(probeLastTs, probeClockMs);
      if (!observedHumanWatermark || clampedTs > observedHumanWatermark.atMs) {
        observedHumanWatermark = { queueId: intent.queueId, atMs: clampedTs };
      }
    }
    const effectiveQuietMs = Math.max(0, Number(intent.quietMs) || 0);
    if (
      probe.available !== true ||
      probe.gatewayRunning === false ||
      effectiveQuietMs <= 0 ||
      !observedHumanWatermark ||
      observedHumanWatermark.queueId !== intent.queueId
    ) {
      return probe;
    }
    const effectiveLastTs =
      probeLastTs !== null
        ? Math.max(probeLastTs, observedHumanWatermark.atMs)
        : observedHumanWatermark.atMs;
    const watermarkAgeMs = Math.max(0, probeClockMs - effectiveLastTs);
    const watermarkRemainingMs = Math.max(0, effectiveQuietMs - watermarkAgeMs);
    if (watermarkRemainingMs > 0 && (probeLastTs === null || effectiveLastTs > probeLastTs)) {
      const blockedBy = Array.isArray(probe.blockedBy)
        ? [...new Set([...probe.blockedBy, "recent_human_activity"])]
        : ["recent_human_activity"];
      return {
        ...probe,
        quiet: false,
        blockedBy,
        lastHumanInteractionAt: effectiveLastTs,
        humanQuietAgeMs: watermarkAgeMs,
        quietRemainingMs: Math.max(Number(probe.quietRemainingMs) || 0, watermarkRemainingMs),
      };
    }
    return probe;
  };

  const recordCheck = (patch) => {
    lastCheck = {
      checkedAt: now(),
      quiet: false,
      available: true,
      blockedBy: [],
      preflightActiveWorkCount: null,
      sessionActiveRunCount: null,
      chatBridgeLiveCount: null,
      lastHumanInteractionAt: null,
      humanQuietAgeMs: null,
      quietRemainingMs: null,
      truncated: false,
      probeTransport: "none",
      ...patch,
    };
  };

  const scheduleNextTick = (delayMs) => {
    disarm();
    if (draining) return;
    timer = setTimer(() => {
      timer = null;
      void runTick();
    }, Math.max(0, delayMs));
    timer?.unref?.();
  };

  const arm = () => {
    disarm();
    if (draining) return;
    let active = null;
    try {
      active = restartIntentStore.getActiveIntent();
    } catch {
      return;
    }
    if (!active || active.state !== "waiting") return;
    if (active.mode === "at") {
      const at = Number(active.at);
      if (!Number.isFinite(at) || at <= 0) return;
      scheduleNextTick(at - now());
      return;
    }
    if (active.mode === "idle") {
      scheduleNextTick(idleWatchIntervalMs);
    }
  };

  const kick = () => {
    if (draining) return;
    let active = null;
    try {
      active = restartIntentStore.getActiveIntent();
    } catch {
      return;
    }
    if (!active || active.state !== "waiting") return;
    if (active.mode === "at") {
      arm();
      return;
    }
    if (dispatchInFlight) return;
    scheduleNextTick(0);
  };

  const runTimedFire = (intent) => {
    const nowMs = now();
    const at = Number(intent.at);
    if (at > nowMs) {
      scheduleNextTick(at - nowMs);
      return;
    }
    if (nowMs - at > retryWindowMs) {
      const iso = formatScheduledFor(at) || "unknown";
      try {
        const cancelRes = restartIntentStore.cancelActiveIntent({ queueId: intent.queueId });
        if (cancelRes?.ok && cancelRes.syntheticReasonAdded) {
          restartRequiredState.clearSyntheticReason?.("deferred_restart_requested");
        }
      } catch {}
      restartRequiredState.clearRestartSchedule?.();
      logger.warn(`[alphaclaw] scheduled restart skipped scheduledFor=${iso} reason=missed_window`);
      try {
        recordSkipped({ code: "missed_window", scheduledFor: at });
      } catch {}
      emitChange();
      return;
    }
    let result;
    try {
      result = startRestart?.({ schedule: { at, createdAt: intent.queuedAt }, intent });
    } catch {
      result = { started: false, code: "start_failed" };
    }
    if (result?.started) {
      logger.log(
        `[alphaclaw] scheduled restart started scheduledFor=${formatScheduledFor(at) || "unknown"} op=${String(result.operationId || "").slice(0, 8)}`,
      );
      return;
    }
    logger.warn(
      `[alphaclaw] scheduled restart refused scheduledFor=${formatScheduledFor(at) || "unknown"} code=${result?.code || "unknown"} retryInSeconds=${Math.round(retryMs / 1000)}`,
    );
    scheduleNextTick(retryMs);
  };

  const runIdleCycle = async (intent, expectedGen) => {
    const expectedQueueId = intent.queueId;

    // Step 1: Cheap pre-checks outside the lifecycle lock.
    const boxLock = typeof getBoxLock === "function" ? getBoxLock() : null;
    if (boxLock?.enabled && typeof boxLock.readBusyHolder === "function") {
      try {
        const holder = await boxLock.readBusyHolder();
        if (!isStillValid(expectedGen, expectedQueueId)) return;
        if (holder) {
          recordCheck({ quiet: false, available: true, blockedBy: ["box_locked"] });
          return;
        }
      } catch {
        recordCheck({ quiet: false, available: false, blockedBy: ["box_locked"] });
        return;
      }
    }

    if (isWatchdogRecovering()) {
      recordCheck({ quiet: false, available: true, blockedBy: ["watchdog_recovering"] });
      return;
    }

    if (typeof probeDeferredRestart !== "function") {
      recordCheck({ quiet: false, available: false, blockedBy: ["probe_unavailable"] });
      return;
    }

    const rawPreProbe = await probeDeferredRestart({ quietMs: intent.quietMs, fresh: false });
    if (!isStillValid(expectedGen, expectedQueueId)) return;
    const preProbe = applyObservedHumanWatermark(rawPreProbe, intent);
    recordCheck(preProbe);
    if (!preProbe?.quiet) {
      return;
    }

    // Cheap pre-lock check: if graceful ask is permanently unavailable (e.g.
    // ALPHACLAW_GATEWAY_STOP_ASK=0 or no lsof), do not acquire the lifecycle
    // lock or re-run prelaunch hooks / plugin preflight every 30s.
    if (preProbe.gatewayRunning !== false && typeof checkGracefulAskEligibility === "function") {
      const preAsk = checkGracefulAskEligibility({ remainingMs: operationBudgetMs });
      if (!preAsk?.eligible) {
        recordCheck({
          ...preProbe,
          quiet: false,
          available: true,
          blockedBy: ["graceful_ask_unavailable"],
          askSkipReason: preAsk?.reason || "unknown",
        });
        return;
      }
    }

    // Step 2: Provisional checking phase (NO watchdog reset, NO history write,
    // NO state: "committed" yet — remains fully cancellable!).
    if (!gatewayLifecycleLock || typeof executeCommittedRestart !== "function") {
      recordCheck({ ...preProbe, quiet: false, blockedBy: ["executor_unavailable"] });
      return;
    }

    const hold = gatewayLifecycleLock.tryAcquire("restart", { leaseMs: restartLeaseMs });
    if (!hold) {
      recordCheck({ ...preProbe, quiet: false, blockedBy: ["lifecycle_locked"] });
      return;
    }

    let handedOffHold = false;
    const abortController = new AbortController();
    provisionalAbortController = abortController;
    provisionalHold = hold;
    provisionalChecking = true;
    provisionalQueueId = expectedQueueId;
    emitChange();

    const deadlineAt = now() + operationBudgetMs;
    const servingGenBefore = getManagedGatewayGeneration();
    const provisionalOpId = crypto.randomUUID();
    const executedBy = buildExecutedBy({
      principal: "scheduler",
      source: kDeferredIdleExecutedSource,
      trigger: "deferred_idle",
    });

    const isHoldOwned = () => {
      if (abortController.signal.aborted) return false;
      if (!hold) return false;
      if (provisionalHold !== hold && !handedOffHold) return false;
      if (typeof hold.isValid === "function") return hold.isValid() !== false;
      if (typeof gatewayLifecycleLock?.owns === "function") return gatewayLifecycleLock.owns(hold);
      return true;
    };
    const releaseHold = () => {
      if (provisionalHold === hold) provisionalHold = null;
      if (typeof hold === "function") hold();
      else hold?.release?.();
    };

    const releaseProvisional = () => {
      if (provisionalAbortController === abortController) {
        provisionalAbortController = null;
      }
      if (provisionalChecking && provisionalQueueId === expectedQueueId) {
        provisionalChecking = false;
        provisionalQueueId = null;
        emitChange();
      }
      if (!handedOffHold) {
        try {
          releaseHold();
        } catch {}
      }
    };

    try {
      if (!isStillValid(expectedGen, expectedQueueId) || isWatchdogRecovering() || !isHoldOwned()) {
        return;
      }

      const runInsideBoxLock = async () => {
        if (!isStillValid(expectedGen, expectedQueueId) || isWatchdogRecovering() || !isHoldOwned()) {
          return;
        }

        // Run prelaunch hook & plugin preflight BEFORE commit while gateway still serves.
        // Mark provisionalWriterActive so abortProvisional waits for the writer
        // to exit before releasing the lifecycle lock (preventing overlapping stage cleans).
        let prepared = null;
        if (typeof prepareGatewayLaunch === "function") {
          provisionalWriterActive = true;
          try {
            prepared = await prepareGatewayLaunch({
              site: "restart",
              beforeStop: true,
              signal: abortController.signal,
            });
          } catch (error) {
            if (abortController.signal.aborted) return;
            if (isHardPrelaunchRefusal(error)) {
              const code = prelaunchRefusalCode(error);
              restartIntentStore.suspendPrelaunchRefused({
                expectedGeneration: expectedGen,
                expectedQueueId,
                code,
                message: String(error?.message || "Prelaunch check refused gateway restart"),
                hint: "Resolve the prelaunch condition, then cancel or queue a new restart.",
              });
              recordCheck({
                ...preProbe,
                quiet: false,
                available: true,
                blockedBy: ["prelaunch_refused"],
              });
              emitChange();
              return;
            }
            recordCheck({ ...preProbe, quiet: false, available: false, blockedBy: ["prepare_failed"] });
            return;
          } finally {
            provisionalWriterActive = false;
          }
        }
        if (!isStillValid(expectedGen, expectedQueueId) || isWatchdogRecovering() || !isHoldOwned()) {
          return;
        }

        if (typeof prepareOpenclawChannelPlugins === "function") {
          provisionalWriterActive = true;
          try {
            await prepareOpenclawChannelPlugins({ signal: abortController.signal });
          } catch {
            // Non-fatal: matches runLockedGatewayColdStart's warning semantics.
          } finally {
            provisionalWriterActive = false;
          }
        }
        if (!isStillValid(expectedGen, expectedQueueId) || isWatchdogRecovering() || !isHoldOwned()) {
          return;
        }

        // Verify graceful-ask readiness BEFORE commit when gateway is running (F6).
        if (preProbe.gatewayRunning !== false && typeof checkGracefulAskEligibility === "function") {
          const askEligibility = checkGracefulAskEligibility({
            remainingMs: Math.max(0, deadlineAt - now()),
          });
          if (!askEligibility?.eligible) {
            recordCheck({
              ...preProbe,
              quiet: false,
              available: true,
              blockedBy: ["graceful_ask_unavailable"],
              askSkipReason: askEligibility?.reason || "unknown",
            });
            return;
          }
        }

        // Final fresh sample with <=5s earliest-observation freshness guard (F6).
        const rawFreshProbe = await probeDeferredRestart({ quietMs: intent.quietMs, fresh: true });
        if (!isStillValid(expectedGen, expectedQueueId) || isWatchdogRecovering() || !isHoldOwned()) {
          return;
        }
        const freshProbe = applyObservedHumanWatermark(rawFreshProbe, intent);
        const sampleAgeMs = Math.max(0, now() - Number(freshProbe?.earliestObservedAtMs || 0));
        if (!freshProbe?.quiet) {
          recordCheck(freshProbe);
          return;
        }
        if (sampleAgeMs > provisionalMaxSampleAgeMs) {
          recordCheck({
            ...freshProbe,
            quiet: false,
            blockedBy: [...new Set([...(freshProbe.blockedBy || []), "probe_stale"])],
          });
          return;
        }

        // Final generation + recovery fence right at commit boundary (F5).
        if (servingGenBefore !== getManagedGatewayGeneration()) {
          recordCheck({ ...freshProbe, quiet: false, blockedBy: ["gateway_generation_changed"] });
          return;
        }

        const committedReasonRevision =
          typeof restartRequiredState.getReasonRevision === "function"
            ? restartRequiredState.getReasonRevision()
            : intent.minReasonRevision || 0;

        if (abortController.signal.aborted || !isStillValid(expectedGen, expectedQueueId) || !isHoldOwned()) {
          return;
        }

        // Step 3: COMMIT BOUNDARY — single operationId persisted BEFORE stopping gateway.
        const commitResult = restartIntentStore.commitActiveIntent({
          expectedGeneration: expectedGen,
          expectedQueueId,
          operationId: provisionalOpId,
          committedReasonRevision,
          executedBy,
        });
        if (!commitResult?.ok) {
          return;
        }

        observedHumanWatermark = null;
        provisionalChecking = false;
        provisionalQueueId = null;
        if (provisionalAbortController === abortController) {
          provisionalAbortController = null;
        }
        if (provisionalHold === hold) {
          provisionalHold = null;
        }
        handedOffHold = true;
        emitChange();

        logger.log(
          `[alphaclaw] deferred idle restart committed queueId=${expectedQueueId} op=${provisionalOpId.slice(0, 8)} requestedBy=${commitResult.intent.requestedBy?.principal || "unknown"}`,
        );

        await executeCommittedRestart({
          intent: commitResult.intent,
          operationId: provisionalOpId,
          hold,
          prepared,
          committedReasonRevision,
          deadlineAt,
        });
      };

      if (boxLock?.enabled && typeof boxLock.withBoxLock === "function") {
        try {
          await boxLock.withBoxLock(
            {
              step: "gateway-restart",
              by: kDeferredIdleExecutedSource,
              opId: provisionalOpId,
              waitMs: 0,
              signal: abortController.signal,
              background: true,
            },
            runInsideBoxLock,
          );
        } catch (error) {
          if (
            error?.code === "box_locked" ||
            error?.code === "box_lock_aborted" ||
            error?.code === "box_lock_unavailable"
          ) {
            recordCheck({ ...preProbe, quiet: false, blockedBy: ["box_locked"] });
            return;
          }
          throw error;
        }
      } else {
        await runInsideBoxLock();
      }
    } finally {
      releaseProvisional();
    }
  };

  const runTick = async () => {
    if (draining || dispatchInFlight) return;
    let active = null;
    let expectedGen = 0;
    try {
      active = restartIntentStore.getActiveIntent();
      expectedGen = restartIntentStore.getGeneration();
    } catch {
      return;
    }
    if (!active || active.state !== "waiting") return;
    if (active.mode === "at") {
      runTimedFire(active);
      return;
    }
    if (active.mode !== "idle") return;

    dispatchInFlight = (async () => {
      try {
        await runIdleCycle(active, expectedGen);
      } catch (error) {
        logger.warn(
          `[alphaclaw] deferred restart check error: ${error?.message || error}`,
        );
      }
    })().finally(() => {
      dispatchInFlight = null;
      if (!draining) arm();
    });
    await dispatchInFlight;
  };

  const schedule = ({ at, requestedBy = null } = {}) => {
    const validation = validateScheduleTime(at, { nowMs: now() });
    if (!validation.ok) return { ...validation, status: 400 };
    // Match legacy rule: a timed schedule requires pending restart reasons
    // (or an existing waiting idle intent being replaced).
    const active = restartIntentStore.getActiveIntent();
    const hasPending =
      typeof restartRequiredState.hasPendingReasons === "function"
        ? restartRequiredState.hasPendingReasons()
        : true;
    if (!active && !hasPending) {
      return {
        ok: false,
        status: 409,
        code: "no_restart_required",
        error: "No gateway restart is pending, so there is nothing to schedule.",
      };
    }
    abortProvisional();
    const rev = restartRequiredState.getReasonRevision?.() ?? 0;
    const res = restartIntentStore.scheduleTimedIntent({
      at: validation.at,
      reasonRevision: rev,
      requestedBy: requestedBy || {
        principal: "session_owner",
        reportedClient: "setup-ui",
        source: kScheduledRestartSource,
      },
    });
    if (!res.ok) return res;
    if (res.displacedSynthetic) {
      restartRequiredState.clearSyntheticReason?.("deferred_restart_requested");
    }
    arm();
    emitChange();
    logger.log(`[alphaclaw] scheduled restart set scheduledFor=${formatScheduledFor(res.intent.at)}`);
    return {
      ok: true,
      schedule: { at: res.intent.at, createdAt: res.intent.queuedAt },
      intent: res.intent,
    };
  };

  const cancel = ({ queueId = null } = {}) => {
    abortProvisional();
    const result = restartIntentStore.cancelActiveIntent({ queueId });
    if (!result.ok) return result;
    if (result.syntheticReasonAdded) {
      restartRequiredState.clearSyntheticReason?.("deferred_restart_requested");
    }
    disarm();
    lastCheck = null;
    emitChange();
    if (result.cancelled) {
      logger.log(`[alphaclaw] queued restart cancelled queueId=${result.queueId}`);
    }
    return result;
  };

  const getStatus = () => {
    let activeIntent = null;
    try {
      activeIntent = restartIntentStore.getActiveIntent();
    } catch {
      activeIntent = null;
    }
    const isChecking = Boolean(
      provisionalChecking && activeIntent && activeIntent.queueId === provisionalQueueId && activeIntent.state === "waiting",
    );
    const waitingMs =
      activeIntent && activeIntent.mode === "idle" && activeIntent.state === "waiting"
        ? Math.max(0, now() - Number(activeIntent.queuedAt || 0))
        : 0;
    return {
      activeIntent,
      checking: isChecking,
      checkingQueueId: isChecking ? provisionalQueueId : null,
      lastCheck: activeIntent && activeIntent.mode === "idle" ? lastCheck : null,
      longWaitWarning: waitingMs >= kDeferredLongWaitWarningMs,
    };
  };

  return {
    arm,
    kick,
    runTick,
    schedule,
    cancel,
    abortProvisional,
    beginDrain,
    stop: beginDrain,
    getStatus,
  };
};

module.exports = {
  createRestartScheduler,
  validateScheduleTime,
  formatScheduledFor,
  kScheduledRestartSource,
  kDeferredIdleExecutedSource,
  kRestartScheduleMaxAheadMs,
  kRestartScheduleRetryMs,
  kRestartScheduleRetryWindowMs,
  kIdleWatchIntervalMs,
  kProvisionalMaxSampleAgeMs,
  kDeferredLongWaitWarningMs,
};
