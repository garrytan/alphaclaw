const { createGatewayMutationPolicy } = require("./gateway-mutation-policy");
const { createMedicAdmission, medicBlockedOutcome } = require("./medic-admission");
const { createCrashRecovery, waitForRecovery, readRecoveryDiscovery } = require("./watchdog-crash-recovery");
const { createRepairOperation, kRepairCleanupAllowanceMs } = require("./repair-operation");
const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const {
  kWatchdogCheckIntervalMs,
  kGatewayTcpWatchIntervalMs,
  kWatchdogConnectedHealthCadenceMs,
  kGatewayTcpTransitionDebounceMs,
  kWatchdogDegradedCheckIntervalMs,
  kWatchdogDegradedCheckMaxIntervalMs,
  kWatchdogStartupFailureThreshold,
  kWatchdogMaxRepairAttempts,
  kWatchdogCrashLoopWindowMs,
  kWatchdogCrashLoopThreshold,
  kWatchdogDiskFullFloorBytes,
  kWatchdogDiskResumeFreeBytes,
  kWatchdogDiskFullPollMs,
  kWatchdogDiskFullRetryDelaysMs,
  kGatewayLifecycleLeaseMs,
  kGatewayRestartOperationBudgetMs,
  kGatewayRestartReadyTimeoutMs,
  kWatchdogDegradedRepairThreshold,
  kOpenclawManagedDir,
  OPENCLAW_DIR,
} = require("./constants");
const {
  isSupervisorModeActive,
  kGatewayLaunchOutcomes,
  isCallerAbortError,
} = require("./gateway");
// Exit-1 ownership-conflict wording and /proc start ticks (the pid-reuse
// guard) live beside the gateway's own process scan in ONE stamped module.
const lockContention = require("./openclaw-lock-contention");
const { resolveProcessVerdict } = require("./gateway-identity");
const ownerLease = require("./openclaw-owner-lease");
// Conflict kinds neither Doctor nor `gateway stop` can resolve (a transient
// state writer; a 2026.9.4+ owner lease whose holder is unverifiable from this
// host). They share the backoff-relaunch ladder, its latch and its window.
const isTransientConflictKind = (kind) => lockContention.kTransientConflictKinds.has(kind);
const { normalizeStateDbVersions } = require("./openclaw-schema-versions");
const { describeReportVersions } = require("./boot-report");
const { describeDiskFull, formatMegabytes, measureFullestDisk } = require("./disk-full");
const { createDiskFullHold } = require("./watchdog-disk-full");
const { kSnapshotSweepIntervalMs } = require("./openclaw-snapshot-sweep");
const { getBoxLock, isBoxLockError, boxLockErrorBody, kBoxLockHttpMaxWaitMs } = require("./box-lock");
const { getRequestAbortSignal } = require("./utils/request-abort");
const { summarizeDoctorResult } = require("./doctor-outcome");
// Remediation vocabulary for the give-up notice (#76 B3): the labels come
// from the ONE action catalog the Watchdog card renders, never inline copy.
const { actionsForState } = require("./gateway-state");
// Stage 3 (#76 B1): the cause-keyed structural ladder + the scoped pause. The
// module is DI'd like the medic (structuralRepair option); the default below
// composes it from renameStrayExecApprovals so production needs no extra wiring.
const {
  createStructuralRepair,
  kStructuralRepairSource,
  kAutoRepairPauseReasons,
  kAutoRepairPauseReplacementWindowMs,
  kAutoRepairPauseHealthHoldMs,
  crashCauseLadderDisabled,
  isVersionFamilyCause,
  normalizeAutoRepairPause,
} = require("./watchdog-structural-repair");
// Crash-cause fingerprint + corroboration helpers (issue #76 A3). The stderr
// classifier itself is INJECTED (classifyGatewayCrash) so the legacy harness
// stays byte-identical; requiring the pure helpers here is cycle-safe — that
// module lazy-requires this one only at classification time.
const {
  fingerprintGatewayCrash,
  corroborateGatewayCrash,
  kVersionFamilyGatewayCrashCauses,
  kCorroboratedGatewayCrashCauses,
} = require("./gateway-crash-cause");
const { consumeRestartHandoff } = require("./gateway-restart-handoff");
// Memory fast-leak profile bounds/defaults — ONE owner (alphaclaw-config);
// the watchdog re-clamps only to guard an injected/legacy settings shape.
const {
  kWatchdogMemoryBounds,
  kDefaultAlphaclawConfig,
} = require("./alphaclaw-config");
const { resolveOpenclawConfigPath } = require("./openclaw-config");
const { deriveWatchdogPhase } = require("./watchdog-phase");
const {
  createGatewayMemoryMonitor,
  buildIdleMemoryTrendSnapshot,
  kDefaultMonitorConfig,
} = require("./gateway-memory-monitor");
const { createMemoryAttribution } = require("./gateway-memory/attribution");
const { createContainerPressureTracker } = require("./gateway-memory/container-alerts");
const { createContainerPressureRecord } = require("./gateway-memory/container-restart-record");
const { createDiskSpaceTracker } = require("./disk-space");
const { describeRestartAtLimit } = require("./gateway-memory/container-notice");
const { resolveMemoryDrainBudget } = require("./gateway-memory/drain-budget");
const { readGatewayMemorySample } = require("./gateway-memory/sample");
const { projectMemoryEvidence, describeMemoryEvidence, describeMemoryBudget, describeRssBasis } = require("./gateway-memory/evidence");
// Advisory Doctor evidence (#87 B2/B3): the clawCmd fallback is classified
// through the shared CLI classifier (usable output only — never stderr), and
// the structured secret finding comes from ONE pure helper shared with the
// doctor tests. Both modules import only utils/json, constants and sanitize —
// cycle-safe for this hot-path file.
const { classifySecretFindings } = require("./doctor/advisory-findings");
const { scheduleRegistry: defaultScheduleRegistry } = require("./box-status/schedule-registry");
const { describeEditedPackageNotice } = require("./openclaw-package-override");
const {
  kOpenclawConfigErrorExitCode,
  kStateMigrationRefusalPattern,
  kHeapOomPattern,
  isDuplicateGatewayLaunchExit,
  isHealthyIncumbentStepAsideExit,
} = require("./gateway-exit-signatures");
const {
  humanizeToken,
  formatMemoryEta,
  buildMemoryStatsLine,
  describeContainerPsi,
  describeDrainBudget,
  createCorrelationId,
  asInlineCode,
  describeOwnerLease,
  ownerLeaseGraceUntilMs,
  ownerHeartbeatLapseAtMs,
  describeRestartFailureNote,
} = require("./watchdog-format");
const {
  describePendingReplacement,
  observePendingIdentity,
  pendingMatchesExit,
  pendingMatchesLaunch,
} = require("./watchdog-pending-replacement");
const {
  describeExit,
  sanitizeModelDiagnosis,
  detectStateMigrationRefusal,
  deriveHeapOomRemedy,
  causeIsCorroboratable,
  causeRowDetails,
  causeExitFields,
  suspectedCauseLines,
  describeConflict,
} = require("./watchdog-exit-cause");

const kHealthStartupGraceMs = 30 * 1000;
const kBootstrapHealthCheckMs = 5 * 1000;
// degradedReason value narrating a launch the prelaunch hook aborted
// (onPrelaunchHook). Not a phase: the 15-value phase enum is unchanged.
const kPrelaunchHookFailedReason = "prelaunch_hook_failed";
// degradedReason for a launch the pinned OpenClaw package check refused
// (ALPHACLAW_OPENCLAW_PACKAGES; reported through the same prelaunch channel
// with step "openclaw_package").
const kOpenclawPackageRefusedReason = "openclaw_package_refused";
// degradedReason for a launch refused because a plugin
// ALPHACLAW_REQUIRED_PLUGINS names is held as missing (required-plugins-guard.js;
// reported through the prelaunch channel with step "required_plugins").
const kRequiredPluginsHeldReason = "required_plugins_held";
const kPrelaunchFailureReasons = new Set([kPrelaunchHookFailedReason, kOpenclawPackageRefusedReason, kRequiredPluginsHeldReason]);
// degradedReason enum values the repair contract writes (free-text probe
// prose is the other writer). The UI copy map (watchdog-tab/helpers.js
// kDegradedReasonCopy) mirrors this set; a drift test pins both sides so an
// internal enum name never renders.
const kDegradedReasons = Object.freeze({
  READINESS_FAILING: "readiness_failing",
  GATEWAY_CONFLICT_UNHEALTHY: "gateway_conflict_unhealthy",
  STATE_WRITER_CONFLICT: "state_writer_conflict",
  // 2026.9.4+: the previous gateway's owner lease is still inside its TTL and
  // this host cannot prove its holder dead; relaunch waits for the expiry.
  OWNER_LEASE_HELD: "owner_lease_held",
  INCUMBENT_UNHEALTHY: "incumbent_unhealthy",
  REPLACEMENT_NOT_READY: "replacement_not_ready",
  PRELAUNCH_HOOK_FAILED: kPrelaunchHookFailedReason,
  OPENCLAW_PACKAGE_REFUSED: kOpenclawPackageRefusedReason,
  REQUIRED_PLUGINS_HELD: "required_plugins_held",
  // Issue #76 A4: a corroborated version-family crash cause — the exited
  // build cannot use the files on disk (schema, legacy store, plugin API).
  VERSION_MISMATCH: "version_mismatch",
});
// runRepair skip reasons the crash-loop retry ladder treats as transient
// (retry on a short bounded cadence instead of dropping the promised repair).
const kTransientRepairSkipReasons = new Set([
  "operation_in_progress",
  "replacement_pending",
  "lease_expired",
]);

const sleep = waitForRecovery;
// OpenClaw 2026.8 adds a 30s control-plane restart cooldown: a restart requested
// during the cooldown is SCHEDULED after it expires, not rejected, so a restart can
// land up to ~30s late. Widen the health-suppression window past that so a
// cooldown-delayed restart is never misread as a failed one (the restart ready
// budget is far larger still — env-tunable, 300s default). Was 15s.
const kExpectedRestartWindowMs = 50 * 1000;
const kGatewayHealthTimeoutMs = 5 * 1000;
// Failed-restart handoff (bug #137). A route restart that ended stop_failed /
// launch_failed / aborted with the gateway actually DOWN used to hand the
// watchdog nothing: operation_end probed once without repair, lifecycle fell
// to "stopped" (the degraded-retry loop never arms there) and the 120s health
// timer then needed degradedRepairThreshold consecutive misses before Doctor
// — ~6 minutes of nothing. The route now files ONE note (noteRestartFailure);
// while it is active and names the port as down, the bounded recheck ladder
// below probes with repair allowed and runHealthCheck's sustained-failure
// gate is bypassed. Every other guard (pendingExitClassification,
// operationInProgress, the expected-restart window, the config-error latch,
// readRepairAdmission itself) stays.
const kRestartFailureRecheckDelaysMs = Object.freeze([0, 5_000, 15_000, 30_000, 60_000]);
const kRestartFailureNoteTtlMs = 15 * 60 * 1000;
const kRestartFailureRecheckSource = "restart_failure_recheck";
const kRestartFailureCodes = new Set([
  "stop_failed",
  "launch_failed",
  "ready_timeout",
  "aborted",
  "restart_failed",
]);
// Readiness vocabulary + /readyz classifier live in gateway-readiness.js
// (shared with the restart pipeline's ready wait); re-exported below so the
// enums stay reachable from this module.
const {
  kReadinessStatuses,
  kReadinessProbeKinds,
  kUnreadyReasons,
  kReadinessTransitionalReasons,
  kReadinessTransportErrorKinds,
  kReadyzListMaxEntries,
  kReadyzEntryMaxChars,
  kReadyzBodyMaxChars,
  classifyReadinessResponse,
  readyzStringList,
  probeGatewayReadiness: probeGatewayReadinessAt,
} = require("./gateway-readiness");
// Telemetry row floors (decisions 4.1 / 4.2): one readiness_probe_error row
// per readinessProbe transition with a per-kind floor; one event_loop_pressure
// warn per pressure episode with a re-log floor.
const kReadinessProbeErrorFloorMs = 5 * 60 * 1000;
const kEventLoopPressureWarnFloorMs = 10 * 60 * 1000;
// Detached advisory Doctor floors: one `doctor --lint --json` collect per
// failing-component key per window, so a /readyz flapping ready↔not_ready on
// the same components cannot spawn a collector on every ""→key transition —
// and, per gateway generation, at most one collect per GLOBAL window
// regardless of key (#87 F4): the component names are gateway-controlled, so
// a rotating failing[] list would otherwise defeat the per-key floor with a
// new key on every probe. Both reset with the telemetry floors.
const kAdvisoryDoctorFloorMs = 10 * 60 * 1000;
const kAdvisoryDoctorGlobalFloorMs = 2 * 60 * 1000;
// A failed plugin hot reload (GST-3345). OpenClaw 2026.11.4 keeps /readyz at
// 503 failing:["plugin-reload"] with pluginReload.phase "failed" until a later
// reload succeeds or the gateway restarts (a hot reload gives each plugin
// service start 5 s; a boot gives it no deadline). Two consumed bodies at
// least this far apart, both phase "failed", buy one restart per config.
const kPluginReloadRepairConfirmMs = 30 * 1000;
const kPluginReloadRepairReason = "plugin_reload_failed";
const isFailedPluginReload = (observation) =>
  observation?.ok === true &&
  observation.kind === "not_ready" &&
  Array.isArray(observation.failing) &&
  observation.failing.includes("plugin-reload") &&
  observation.pluginReload?.phase === "failed";
// Degraded-retry backoff exponent guard: 2s floor × 2^8 = 512s already exceeds
// the 120s cap ceiling, so the clamp never changes a real delay — it only keeps
// 2**n from reaching Infinity on very long episodes.
const kDegradedRetryMaxExponent = 8;
// Startup-medic ceiling per EX_CONFIG incident: one deterministic pass plus
// one after-a-fix retry. Anything past that latches the legacy pause.
const kWatchdogMedicMaxAttempts = 2;
// Cross-incident brake: a gateway that reaches "listening" and then exits 78
// (config-reload rejection) resets medicAttempts on every launch, so without
// a window cap a listen-then-die flapper would re-arm the medic — and its
// LLM spend and backup churn — forever.
const kWatchdogMedicRunWindowMs = 60 * 60 * 1000;
const kWatchdogMedicMaxRunsPerWindow = 5;
// Accepted-handoff relaunch brake: an accepted restart handoff is an
// expected restart (no crash accounting, prompt relaunch), so a 2026.8.1
// gateway stuck in a restart-request loop — every boot writes a handoff row
// and exits 0 — would relaunch promptly FOREVER with the crash-loop brake
// bypassed and no notification. Cap accepted-handoff relaunches per window;
// past the cap the exit takes the normal crash flow (accounting, backoff,
// crash-loop notification).
const kWatchdogHandoffRelaunchWindowMs = 60 * 60 * 1000;
const kWatchdogHandoffMaxRelaunchesPerWindow = 5;
// Gateway memory monitor: one RSS sample per minute feeds the pure trend
// detector (gateway-memory-monitor.js). Mitigation policy (all of it lives
// HERE — the detector never restarts anything): critical held ≥2 evals,
// opt-in via watchdog.memory.autoRestart, braked to watchdog.memory.
// maxRestartsPerDay restarts per rolling 24h (default 2) spaced at least
// min(6h, 24h / (2 × maxRestartsPerDay)) apart — so the default keeps the
// original 2/24h, ≥6h posture and a diagnosed fast leak (issue #56: ~10
// MB/min, critical every few hours) can be given a larger budget without
// disabling the brake. The brake is PERSISTED (fast-pressure path can
// re-latch minutes after a parent restart; an in-memory brake would reset).
const kWatchdogMemorySampleIntervalMs = 60 * 1000;
const kMemoryMitigationCriticalEvals = 2;
const kMemoryMitigationWindowMs = 24 * 60 * 60 * 1000;
const kMemoryMitigationDefaultMaxPerWindow =
  kDefaultAlphaclawConfig.watchdog.memory.maxRestartsPerDay;
const kMemoryMitigationMaxIntervalMs = 6 * 60 * 60 * 1000;
const kMb = 1024 * 1024;
// Brake shape for a given per-day budget (pure; exported below for tests).
const resolveMemoryMitigationBrake = (maxRestartsPerDay) => {
  const maxPerWindow =
    Number.isInteger(maxRestartsPerDay) &&
    maxRestartsPerDay >= kWatchdogMemoryBounds.maxRestartsPerDay.min &&
    maxRestartsPerDay <= kWatchdogMemoryBounds.maxRestartsPerDay.max
      ? maxRestartsPerDay
      : kMemoryMitigationDefaultMaxPerWindow;
  return {
    maxPerWindow,
    minIntervalMs: Math.min(
      kMemoryMitigationMaxIntervalMs,
      Math.floor(kMemoryMitigationWindowMs / (2 * maxPerWindow)),
    ),
  };
};
// Operator RSS budget (MB) → bytes for the detector's cap; null = derived cap.
const resolveMemoryBudgetBytes = (budgetMb) =>
  Number.isFinite(budgetMb) && budgetMb > 0 ? budgetMb * kMb : null;
// A FAILED restart never consumes the maxRestartsPerDay success budget (that would let
// two transient spawn failures disable protection for a day while RSS keeps
// climbing) — it gets this shorter anti-thrash cooldown instead.
const kMemoryMitigationFailureCooldownMs = 15 * 60 * 1000;
const kMemoryMitigationStateFileName = "memory-mitigation-state.json";
// A memory restart that did not help (ALPH-26): within an hour of the
// restart, the new worker is back to 90% of the memory that triggered it
// (two fresh samples in a row). The restart only bought minutes, so the
// growth comes from the workload, not from state a restart clears: memory
// restarts are paused for that episode and for 24 hours, and the owner is
// told once. An hour keeps a diagnosed slow leak (issue #56, hours between
// restarts) out of it.
const kMemoryMitigationRegrowthWindowMs = 60 * 60 * 1000;
const kMemoryMitigationRegrowthFraction = 0.9;
const kMemoryMitigationRegrowthConfirmSamples = 2;
// 2026.8.1 overloads exit 78 with a BENIGN case (healthy-incumbent
// step-aside, see isHealthyIncumbentStepAsideExit below). Step-aside exits
// happen at boot — the losing process exits within seconds of its own spawn —
// so the classification additionally requires the exit to land inside this
// window of the launch (2× kHealthStartupGraceMs) plus a healthy /health
// probe of the incumbent.
const kStepAsideStartupWindowMs = 60 * 1000;
// A gateway that finds the state directory owned waits for it before it exits:
// up to 95 s for an owner in another PID namespace and up to 5 min for any
// other owner (2026.12.4 dist/gateway-lock-*.mjs), plus the bootstrap before
// that wait. Its exit-1 ownership refusal is read as one inside this window.
const kOwnershipConflictStartupWindowMs = 6 * 60 * 1000;
const kStepAsideHealthProbeAttempts = 2;
// `doctor --fix` ceiling (streamed runner and clawCmd fallback alike). The
// repair hold is leased at this PLUS the cold-restart budget: a Doctor run
// that hits its ceiling and is followed by a `replace` cold restart must
// still be inside its lease, or it launches into a successor's operation.
const kRepairTimeoutMs = 10 * 60 * 1000;
// Verdicts of the one relaunch primitive (runVerifiedRelaunch below);
// getStatus().lastRepairVerdict carries the repair path's latest.
const kRestartVerdicts = Object.freeze({
  REPLACEMENT_READY: "replacement_ready",
  REPLACEMENT_PENDING: "replacement_pending",
  REPLACEMENT_FAILED: "replacement_failed",
  REPLACEMENT_SUPERSEDED: "replacement_superseded",
  INCUMBENT_ADOPTED: "incumbent_adopted",
  INCUMBENT_UNHEALTHY: "incumbent_unhealthy",
  CHILD_RETAINED: "child_retained",
  LAUNCH_ABORTED: "launch_aborted",
  LAUNCH_FAILED: "launch_failed",
  LEASE_EXPIRED: "lease_expired",
});
// Lifecycle-lock ownership query (gateway-lifecycle-lock.js release.isValid).
// A bare function (legacy mock, no lock wired) is always valid: the fence
// only ever tightens behaviour where the real lock is present.
const holdStillValid = (release) =>
  typeof release?.isValid === "function" ? release.isValid() : true;

const shellEscapeArg = (value) => {
  const safeValue = String(value || "");
  return `'${safeValue.replace(/'/g, `'\\''`)}'`;
};

const {
  isNotificationsDisabled,
  isVerboseEnabled,
  shouldSendNotification,
  sanitizeNotificationText,
  utcDayBucket,
} = require("./notification-policy");

const isTruthy = (value) =>
  ["1", "true", "yes", "on"].includes(
    String(value || "")
      .trim()
      .toLowerCase(),
  );


const createWatchdog = ({
  clawCmd,
  // Rate-limit-aware variant for gateway control-plane bursts (e.g. resuming many
  // suppressed channels). Defaults to clawCmd so existing callers/tests are unchanged.
  clawCmdWithRetry = clawCmd,
  // Advisory doctor output for the readiness-degraded transition hint:
  // usable doctor JSON or null (the shared single-flight collector — never
  // raw stderr, never a crashed CLI's noise). Defaults to a clawCmd-backed
  // shim so existing tests keep driving it through clawCmdImpl.
  collectAdvisoryDoctorJson = null,
  launchGatewayProcess,
  probeGatewayTcp = null,
  gatewayLifecycleLock = null,
  insertWatchdogEvent,
  notifier,
  readEnvFile,
  writeEnvFile,
  // Locked read-modify-write over the env file (lib/server/env.js
  // updateEnvFile). Optional: tests that stub readEnvFile/writeEnvFile get an
  // unlocked fallback with identical semantics; production wiring passes the
  // real one so two concurrent per-field settings PUTs can't lose an update.
  updateEnvFile = null,
  reloadEnv,
  resolveSetupUrl,
  resolveGatewayHealthUrl = () => "",
  resolveGatewayReadyzUrl = () => "",
  // The OpenClaw build this box runs (openclaw-runtime.js getInfo):
  // () → { installedVersion, pinnedVersion, installedDiverged } | null.
  // Keys the auto-repair pause to the build it named and feeds the
  // version-mismatch latch and notices. Optional; null = versions unknown.
  getOpenclawInfo = null,
  // Rung 2 of the structural ladder (#23): rename a legacy exec-approvals.json
  // the corroborator proved fatal on a sqlite-era box
  // (() → { reaped, strayPath?, error? }). Optional; null = rung unavailable.
  renameStrayExecApprovals = null,
  // Injectable for tests (crash-restart backoff timing).
  sleepImpl = sleep,
  // Streaming runner for `doctor --fix` (spawn-based, 10min ceiling, no
  // maxBuffer). Default null falls back to clawCmd with a raised timeout —
  // the old 15s default killed real repairs mid-flight and parked the
  // watchdog on "manual action required".
  repairRunner = null,
  // (floorMs) → ms: the repair's Doctor ceiling sized from the measured
  // state (doctor-budget.js); the fixed 10 min is its floor.
  resolveDoctorTimeoutMs = (floorMs) => floorMs,
  // Gateway startup medic (lib/server/gateway-medic.js): automatic EX_CONFIG
  // repair, consulted before the exit-78 latch. Optional — null keeps the
  // legacy latch-and-notify behavior.
  configMedic = null,
  // Read-only consult (claude-code-local): a one-line rescue-session link
  // appended to incident-class notifications when the session is already
  // running. Never blocks or throws into the notify path; the dedup seam
  // (sentIncidentNotifications) is untouched.
  getRescueSessionLine = null,
  // One medic run must finish well inside the lifecycle-lock lease (the run
  // is followed by a relaunch under the same hold). Injectable for tests.
  medicRunBudgetMs = kGatewayLifecycleLeaseMs - 2 * 60 * 1000,
  // Restart-handoff consume (both injectable for tests). The default gate
  // mirrors the supervisor-mode env the gateway child gets (default ON with
  // an off|none escape hatch — see openclaw-runtime-env.js): an
  // escape-hatched gateway writes no handoff rows, so the consume CLI is
  // never spawned for it.
  supervisorModeActive = isSupervisorModeActive,
  consumeRestartHandoffImpl = consumeRestartHandoff,
  // Regenerates SKILL.md/TOOLS.md so a live container resize reaches the
  // agent's prompt artifacts without waiting for the next boot. Optional.
  doSyncPromptFiles = null,
  // How long an exit-78 medic queues behind a live lifecycle holder before
  // latching (issue #20: the boot lock made the medic skip entirely and the
  // box crash-looped; boots/restarts release within seconds). Injectable.
  medicLockWaitMs = 60_000,
  // openclaw.json mtime read for the EX_CONFIG latch auto-retry (issue #21
  // bug 9): null = file missing/unreadable, treated as "unchanged".
  readConfigMtimeMs = () => {
    try {
      return fs.statSync(
        resolveOpenclawConfigPath({ openclawDir: OPENCLAW_DIR }),
      ).mtimeMs;
    } catch {
      return null;
    }
  },
  // Gateway memory monitor (RSS trend detection + opt-in pre-OOM mitigation).
  // Everything injectable for tests; the null defaults lazily compose the
  // real readers (system-resources / machine-profile / autotune / config).
  readMemorySample = null,
  memorySampleIntervalMs = kWatchdogMemorySampleIntervalMs,
  readMemorySettings = null,
  memoryMonitorConfig = undefined,
  // Reload-wrapped restartGateway from lib/server.js. NO restart primitive
  // self-locks (serialization is caller-owned, routes/system.js pattern) —
  // the watchdog tryAcquires the lifecycle lock before calling this.
  restartGatewayForMitigation = null,
  memoryMitigationStatePath = null,
  // Where the last full container sample is kept for the next boot's
  // "restarted at the memory limit" check (ALPH-25). Null disables it, so a
  // harness never reads or writes a shared file; lib/server.js passes the
  // managed-dir path.
  containerPressureRecordPath = null,
  // Disk-space early warning (lib/server/disk-space): createDiskSpaceTracker
  // options ({ stateDir, censusRoots, readVolumes, runCensus, nowFn,
  // sampleIntervalMs, ... }). Null disables it, so a harness never statfs's
  // or walks the real disk; lib/server.js passes the state dir and roots.
  diskSpace = null,
  // Periodic sweep of OpenClaw's abandoned SQLite snapshot copies
  // (openclaw-snapshot-sweep.js, ALPH-36): called every
  // snapshotSweepIntervalMs between start() and stop(), skipped while an
  // operation runs (its launch sweeps). Null disables it; lib/server.js
  // passes the sweep bound to the gateway's env.
  sweepSnapshotCopies = null,
  snapshotSweepIntervalMs = kSnapshotSweepIntervalMs,
  // Where the timers report their runs for GET /api/box/schedules (ALPH-40).
  scheduleRegistry = defaultScheduleRegistry,
  readProcessStartedAtMs = () => Date.now() - process.uptime() * 1000,
  // How long a memory episode's opening alert waits (ALPH-22): an episode
  // that clears inside it never pages. Test seam.
  memoryNoticeHoldMs = 5 * 60 * 1000,
  // gateway.getLastGatewayPrelaunchHookOutcome: the outcome of the prelaunch
  // hook that gated the most recent launch attempt ({ status: "ran"|"refused"
  // |"failed", ... } or null). Consulted when a relaunch returns no child on a
  // config-error path, to tell a fail-closed hook abort from EX_CONFIG. Null
  // = read it lazily from the gateway module (production has one instance;
  // tests fresh-require gateway.js, so a load-time binding would go stale).
  getLastGatewayPrelaunchHookOutcome = null,
  // ── Relaunch / identity seams (v0.9.75; all optional, defaults keep the
  // legacy harness construction working) ────────────────────────────────
  // gateway.requestGatewayLaunch — the outcome-shaped relaunch primitive.
  // Default: a shim over launchGatewayProcess (child → launch_requested,
  // null → launch_aborted, throw → launch_failed).
  requestGatewayLaunch = null,
  // gateway.resolveServingIdentity — { rootPid, workerPid, startTicks, pids }
  // | null for a gateway AlphaClaw did not spawn. Null dep = never adopts.
  discoverServingIdentity = null,
  // /proc start ticks of a pid (pid-reuse guard for the serving root).
  readProcStartTicks = lockContention.readProcStartTicks,
  // process.kill(pid, 0) liveness (ESRCH = gone, EPERM = alive but not ours)
  // for the probe-detected death fast path; server.js wires the same module
  // function explicitly, tests inject stubs.
  pidAlive = lockContention.pidAlive,
  // Free space on the disks the gateway writes to: { dir, freeBytes } of the
  // fullest, or null. Feeds the disk-full hold.
  measureDiskFree = () => measureFullestDisk([OPENCLAW_DIR, os.tmpdir()]),
  // Three-way liveness of the launched child for the slow-boot hold in the
  // liveness-failure path; only "alive" holds, "unknown" counts as today.
  resolvePidVerdict = (pid) => resolveProcessVerdict(pid).verdict,
  // Exit-1 ownership-conflict classifier over the gateway's stderr tail.
  classifyOwnershipConflict = lockContention.classifyOwnershipConflict,
  // 2026.9.4+ gateway-owner lease reader (state_leases, scope "gateway-owner"):
  // consulted ONCE per owner_lease_held conflict exit and once per relaunch
  // tick, so the relaunch waits for the recorded expiry instead of burning the
  // conflict-relaunch budget on a lease that lapses by itself. Read-only.
  readGatewayOwnerLease = (options = {}) =>
    ownerLease.readGatewayOwnerLease({
      stateDbPath: path.join(OPENCLAW_DIR, "state", "openclaw.sqlite"),
      ...options,
    }),
  // The one write on that table: delete a FOREIGN-host row whose holder has
  // missed >= 3 heartbeats, fenced on owner + last beat (openclaw-owner-lease.js).
  reclaimGatewayOwnerLease = (options = {}) =>
    ownerLease.reclaimStaleForeignGatewayOwnerLease({
      stateDbPath: path.join(OPENCLAW_DIR, "state", "openclaw.sqlite"),
      ...options,
    }),
  // Consecutive failed liveness probes of an ESTABLISHED gateway before
  // doctor --fix (deployment-only knob, constants.js).
  degradedRepairThreshold = kWatchdogDegradedRepairThreshold,
  // Cold restart (restartGateway → runGatewayColdStart, #59 verdict) for the
  // repair path's `replace` intent AND the memory mitigation. New name;
  // restartGatewayForMitigation above is the same function under its older
  // name — either is accepted, the new one wins when both are passed.
  restartGatewayColdStart = null,
  // Fingerprint of openclaw.json for the failed-plugin-reload restart cap
  // (GST-3345): one restart per config the failure happened on. Null =
  // unreadable, which counts as one config of its own.
  readOpenclawConfigFingerprint = () => {
    try {
      return crypto
        .createHash("sha256")
        .update(fs.readFileSync(resolveOpenclawConfigPath({ openclawDir: OPENCLAW_DIR })))
        .digest("hex")
        .slice(0, 16);
    } catch {
      return null;
    }
  },
  // gateway.getLaunchGeneration — the spawn-counter snapshot a pending
  // replacement is watermarked with, so a launch handler firing DURING the
  // launch call is matched (generation > watermark), never missed.
  getLaunchGeneration = null,
  // Issue #76 A2: async reader of the state DBs' PRAGMA user_version
  // ({ userVersion, agentUserVersions[] }). Consulted ONCE per verified
  // relaunch, at REQUEST time (before requestGatewayLaunch), so the
  // `restart/<source>/requested` row names the schema the new child was
  // launched against — never on the 2 s health tick. Optional; a missing or
  // throwing reader leaves the row without `stateDb`.
  readStateDbVersions = null,
  // Bug #137 PR 2: the restart-required record learns that the port answered
  // ready again after a FAILED restart, with who brought it back
  // (watchdog_repair | restart_child | unknown) and when that gateway was
  // launched, so it can decide whether the user's changes are live.
  onRestartFailureRecovered = null,
  // Bug C: every other way the failed restart's note ends (a refused or
  // failed repair, the recheck ladder ending with the port still down, a
  // newer restart, expiry, stop) settles the record's `recovery` once:
  // ({ operationId, code, status, reason, at }). The vocabulary is
  // restart-failure-copy.js kSettledRecoveryCopy plus the refusal reasons.
  onRestartFailureSettled = null,
  // Issue #76 A3: pure stderr classifier ({ code, signal, stderrTail } →
  // { cause, detail, matchedLine, versions?, dbPath? } | null; the
  // gateway-crash-cause.js export). Consulted synchronously at the head of
  // the two unexpected-exit handlers; null (the default) leaves every row
  // exactly as before.
  classifyGatewayCrash = null,
  // Async reader of the facts that corroborate a cause INDEPENDENTLY of
  // stderr: { userVersionsByPath, supportedSchema, installedDiverged,
  // legacyExecApprovalsPresent }. Read after the crash row is written (never
  // delays the ladder); the verdict lands on a follow-up `crash_cause` row.
  readCrashFacts = null,
  // Sync reader of the container cgroup's kernel oom_kill counter (v2
  // memory.events only; v1 reads as null) → count | null. Read at each
  // gateway exit and launch notice: a SIGKILL is called an OOM kill only
  // when the counter rose since the later of the two.
  // Null = unreadable, the SIGKILL stays inconclusive.
  readOomKillCount = null,
  // ── Stage 3 (#76 B1 / B3 / C2 runtime) ───────────────────────────────────
  // watchdog-structural-repair.js instance ({ runStructuralRepair }). Null =
  // composed from renameStrayExecApprovals above.
  structuralRepair = null,
  // Persisted pause seams (<managedDir>/auto-repair-pause.json — the store
  // createAutoRepairPauseStore builds): readPersistedPause() → raw | null is
  // consulted ONCE at construction (re-arm), writePersistedPause(pause | null)
  // on every latch/clear. Null = in-memory pause only.
  readPersistedPause = null,
  writePersistedPause = null,
  readPreUpgradeConfigHold = null,
  // The health hold a paused box must pass before the pause clears on its own
  // (Codex 10 b): consecutive healthy + identity-clear ticks for this long.
  pauseHealthHoldMs = kAutoRepairPauseHealthHoldMs,
}) => {
  const coldRestartGateway =
    restartGatewayColdStart ?? restartGatewayForMitigation ?? null;
  const state = {
    lifecycle: "stopped",
    // Kernel oom_kill counter the next exit is compared with: the count at
    // the serving gateway's launch notice, and from each exit until the next
    // notice the count at that exit, so a relaunch killed while booting
    // (before it listens and sends its notice) is not compared with its
    // predecessor's launch. exitOomKillEvidence is the { before, after } pair
    // captured at an exit event (consumed by the unexpected-exit handlers,
    // which can run after a successor launched).
    oomKillAtLaunch: null,
    exitOomKillEvidence: null,
    health: "unknown",
    uptimeStartedAt: null,
    lastHealthCheckAt: null,
    lastHealthCheckAtMs: 0,
    statusClientsConnected: false,
    repairAttempts: 0,
    repairAttemptSeq: 0,
    activeRepairAttempt: null,
    crashTimestamps: [],
    // State-writer conflict relaunches (backoff ladder) — their own window so
    // crashCountInWindow / the `flapping` headline never rise without a
    // `crash` row to back them (the classification promises "no crash count").
    conflictRelaunchTimestamps: [],
    lastConflictRepairSkipSource: null,
    // owner_lease_held: the last reclaim skip reason already booked (one row
    // per distinct reason, not one per degraded tick).
    lastOwnerLeaseReclaimSkip: null,
    // Cold-boot budget for an EXTERNAL incumbent that holds the port/state
    // directory but is not healthy yet (ownership conflict, incumbent_unhealthy):
    // repair may not `gateway stop` it before this passes — upstream takes the
    // lock and the port before /health is green, and cold boots run minutes.
    incumbentGraceUntilMs: null,
    // The holder the grace protects (conflict holder pid / unhealthy incumbent
    // root): when it is gone the grace has nothing left to protect.
    incumbentGracePid: null,
    // A `replace` that failed (stop refused, launch failed): the automatic
    // ladder waits for a recovery — unless the incumbent it could not replace
    // is gone (pid evidence), when there is nothing left to wait for.
    failedReplacement: null,
    autoRepair: isTruthy(process.env.WATCHDOG_AUTO_REPAIR),
    // No notifications mirror: notification-policy.js reads the env live
    // (reloadEnv keeps it fresh) — a state copy is a second, divergeable
    // authority for the same toggle.
    operationInProgress: false,
    gatewayStartedAt: null,
    gatewayLaunchedAt: null,
    servingStartedAt: null,
    gatewayPid: null,
    lastExitedGatewayPid: null,
    crashRecoveryActive: false,
    expectedRestartInProgress: false,
    healthConfirmedSinceLaunch: false,
    // Explicit stop() latch (distinct from lifecycle === "stopped", which is
    // also the never-started initial state): after stop(), gateway exit
    // events and backoff wakeups must not re-arm probes or relaunch.
    stopRequested: false,
    expectedRestartUntilMs: 0,
    pendingRecoveryNoticeSource: "",
    // The one active failed-restart note (bug #137) — see noteRestartFailure.
    restartFailureNote: null,
    awaitingAutoRepairRecovery: false,
    startupConsecutiveHealthFailures: 0,
    configurationErrorActive: false,
    // EX_CONFIG auto-retry baselines (issue #21 bug 9): openclaw.json's mtime
    // when the latch was set, and the last mtime a retry already fired for —
    // together they bound the retry to exactly once per distinct config edit.
    configErrorConfigMtimeMs: null,
    configRetryLastMtimeMs: null,
    // Medic runs per EX_CONFIG incident: attempt 2 only happens when a fix
    // relaunched the gateway and it exited 78 again; reset on a real launch.
    medicAttempts: 0,
    // Rolling window of actual medic run start times (cross-incident brake).
    medicRunTimestamps: [],
    // Rolling window of accepted-handoff relaunch times (restart-request
    // loop brake — see resolveSupervisedCleanExit). Like medicRunTimestamps,
    // deliberately NOT reset on launch: each loop iteration is a real launch.
    handoffRelaunchTimestamps: [],
    safeMode: false,
    suppressedChannels: [],
    safeModeNotifiedKey: "",
    eventLoopDegraded: false,
    readyzFailing: [],
    readinessDegradedKey: "",
    degradedSince: null,
    // Operator-facing "why" capture (display-only; never consulted by the
    // escalation ladder): last failed probe reason, last unexpected gateway
    // exit, and the live crash-relaunch backoff window.
    degradedReason: null,
    lastExit: null,
    // Issue #76 A3/A4: the last classified crash (cause + corroboration
    // verdict, for the Stage 3 ladder and diagnostics), the latched version
    // mismatch { expected, running, source, detectedAt } | null, and the last
    // boot verdict handed over by the boot report.
    lastCrashCause: null,
    versionMismatch: null,
    bootVerdict: null,
    // Stage 3 (#76 B1.3): the scoped auto-repair pause — a scalar record
    // { at, cause, fingerprint, installedVersion, attempts, lastPlan, reason,
    //   corroborated, expected } | null, persisted by writePersistedPause and
    // re-armed from readPersistedPause at construction. While set, runRepair /
    // restartAfterCrash / the crash ladder refuse (skipped auto_repair_paused).
    autoRepairPaused: null,
    // Last refused/failed gateway prelaunch hook outcome (gateway.js
    // setGatewayPrelaunchHookHandler → onPrelaunchHook): the launch it gated
    // was ABORTED, so this rides getStatus() as the operator-facing "why"
    // until the next real launch or a healthy probe. Display-only.
    prelaunchHook: null,
    backoffUntilMs: 0,
    backoffAttempt: 0,
    // True while an exit classification is resolving ASYNCHRONOUSLY (exit-78
    // step-aside probe, restart-handoff consume): lifecycle/health still show
    // the pre-exit state during that window, so readiness gates must not
    // dispatch against them. Cleared on settle and by any newer lifecycle
    // event (advancePendingExitProbeToken).
    pendingExitClassification: false,
    // Serving identity (v0.9.75): WHICH process answers the port, kept apart
    // from gatewayPid (the child AlphaClaw spawned — the UI's managed
    // signal). servingPid = the worker (the gateway behind the `gateway run`
    // launcher, resolved from /proc); servingRootPid = the
    // process-tree root the memory sampler walks; servingStartTicks = the
    // root's /proc start ticks (pid-reuse guard); servingSeq = watchdog-local
    // launch counter (probe fence); servingLaunchGeneration = gateway.js's
    // spawn counter for the serving launch (null for an adopted incumbent).
    // Cleared when the root/worker exits or the start ticks stop matching.
    servingPid: null,
    // True only when servingPid was proven from /proc as the process holding
    // the gateway port (gateway.js's launch payload); the memory monitor's
    // worker basis requires it (ALPH-17).
    servingWorkerVerified: false,
    servingRootPid: null,
    servingStartTicks: null,
    servingSeq: 0,
    servingLaunchGeneration: null,
    supervisionMode: "detached",
    // Readiness axis, orthogonal to liveness: what /readyz said on the last
    // green /health. "not_ready" gates recovery / incident close / the pause tick;
    // "unknown" (no readyz URL, transport error, thrown evaluation) fails
    // open for recovery but never certifies a pending replacement.
    readiness: "unknown",
    readinessReason: null,
    // #87: what the last consumed /readyz body said about its phase
    // (kReadinessStatuses | null) and what the transport layer observed on
    // the last probe (kReadinessProbeKinds | null). Both are stable enums
    // for getStatus(). A transitional not_ready (starting/draining) is
    // bounded by kGatewayRestartReadyTimeoutMs from readinessTransitionalSinceMs;
    // past it readinessTransitionalExpired makes the observation a real
    // not_ready (X2). The transitional clock is generation-local like the
    // episode key (#87 F1): a liveness flap resets the axis but keeps it, so
    // a flap never restarts the budget and the next /readyz transport error
    // still knows this generation was `starting`. readinessProbeErrorSinceMs
    // bounds the X1 recovery hold (generation-local too).
    readinessStatus: null,
    readinessProbe: null,
    readinessTransitionalSinceMs: null,
    readinessTransitionalExpired: false,
    readinessProbeErrorSinceMs: null,
    // Monotonic id of the readiness-degradation EPISODE (X4): bumped on every
    // ""→key transition of readinessDegradedKey and never reset, so evidence
    // captured for one episode can never attach to a later same-key one.
    readinessEpisodeSeq: 0,
    // The relaunch obligation runVerifiedRelaunch installs and the deferred
    // verifier resolves (lifecycle diagram above runVerifiedRelaunch).
    pendingReplacement: null,
    // Consecutive failed liveness probes since /health last answered: the
    // sustained-failure gate in front of doctor --fix. Startup failures count
    // too: at the default threshold (3) the 3-strike startup behaviour is
    // unchanged; a higher threshold also gates startup repair (the effective
    // gate is max(startup strikes, threshold)).
    degradedConsecutiveFailures: 0,
    // Latest verdict of the repair path's relaunch (kRestartVerdicts).
    lastRepairVerdict: null,
    // An exit-1 ownership conflict whose holder was NOT healthy: the ladder
    // consults the kind (state-writer contention gets backoff relaunches
    // only — never doctor --fix, never gateway stop). Cleared by a green
    // probe, a launch, or a benign exit classification.
    incumbentConflict: null,
  };
  let healthTimer = null;
  const activeRepairOperations = new Set();
  const finishRepairOperation = async (operation, hold) => {
    operation.cancel("completed");
    // Clear our bookkeeping before release can admit a successor. During a
    // drain the lifecycle lock itself remains the admission/status owner.
    const active = gatewayLifecycleLock?.getActiveOperation();
    if (!active || active.holdId === hold?.holdId) state.operationInProgress = false;
    if (hold) await hold();
    else await operation.cleanup.wait();
    // Shutdown must still see operations whose work has timed out but whose
    // writers or restore guards have not confirmed cleanup yet.
    activeRepairOperations.delete(operation);
  };
  let bootstrapHealthTimer = null;
  let degradedHealthTimer = null;
  // Single-shot 5s re-probe for a transitional readiness (starting|draining)
  // observed OUTSIDE the bootstrap loop (#87 R7): the regular timer, a
  // degraded retry, a tcp_transition or fast_cadence probe. Every
  // transitional observation re-arms one shot, so the cadence lasts exactly
  // while transitional and the X2 budget bounds it. Never armed while the
  // bootstrap loop runs (it already supplies the 5s cadence).
  let transitionalRecheckTimer = null;
  // Degraded-retry backoff (state machine above scheduleDegradedHealthCheck).
  // `attempt` = COMPLETED retries this episode, so the armed timer's delay is
  // always f(attempt); `delayMs`/`dueAtMs` describe that armed timer.
  let degradedRetryAttempt = 0;
  let degradedRetryDelayMs = null;
  let degradedRetryDueAtMs = null;
  let degradedRetryInFlight = false;
  // Bumped by runHealthCheck iff it actually probes (beside the
  // lastHealthCheckAtMs stamp). The degraded-retry tick compares it before
  // and after to tell a skipped tick from a real probe — a monotonic count,
  // unlike the timestamp, cannot collide when two probes land in one ms.
  let healthProbeSeq = 0;
  // Failed-restart note versioning (monotonic; a replacing note bumps it so a
  // stale recheck timer can tell) and the running recheck ladder:
  // { version, step, timer, decided } | null.
  let restartFailureNoteVersion = 0;
  let restartFailureRecheck = null;
  // Highest probe seq whose VERDICT was applied (#87 B1, "newest completed
  // wins"): a probe is superseded once a newer probe fully applied, so an
  // older observation can never land over a newer one, while sustained
  // overlapping arrivals cannot starve readiness (every completed probe
  // either applies or lost to a completed newer one). Never reset.
  let lastAcceptedProbeSeq = 0;
  // Telemetry floors: the event-loop pressure episode, the per-kind
  // readiness_probe_error floor and the advisory Doctor floors (per key, and
  // the generation-wide global one — #87 F4). They survive a liveness flap
  // (a failed /health resets only the readiness AXIS — resetReadinessAxis)
  // and reset on a gateway generation change (resetReadinessTelemetryFloors:
  // launch, exit, adoption, expected restart, relaunch request, start,
  // stop), so a flapping /health cannot re-arm a row or a collector spawn
  // inside its floor.
  let eventLoopEpisode = { sinceMs: null, lastWarnAt: null, logged: false };
  let probeErrorLastLoggedAt = {};
  let advisoryDoctorStartedAt = {};
  let advisoryDoctorLastSpawnAt = null;
  // The advisory Doctor hint a floor turned away (#87 G3): { key, episodeSeq }
  // of the degradation episode that still owes its Doctor evidence. The
  // episode's later same-key probes retry the spawn once the floors allow
  // (maybeSpawnAdvisoryDoctor); the marker is validated against the live
  // key + episode on every use, cleared by a spawn, a key clear and the
  // generation change (resetReadinessTelemetryFloors), and logs `floor`
  // exactly once when it is recorded — never once per probe.
  let advisoryDoctorDeferred = null;
  // Failed plugin hot reload (GST-3345): when this generation's /readyz first
  // said pluginReload.phase "failed" (any other consumed body clears it), the
  // plugins it named, the config fingerprint the watchdog last restarted for
  // (one restart per config change), the one it told the owner it would not
  // restart again for, and the last logged skip.
  let pluginReloadFailedSinceMs = null;
  let pluginReloadPluginIds = [];
  let pluginReloadRestartConfigKey = null;
  let pluginReloadCapNotifiedKey = null;
  let pluginReloadSkipKey = null;
  let pluginReloadRepairInFlight = false;
  let tcpWatchTimer = null;
  let tcpTransitionDebounceTimer = null;
  // Two exit classifications resolve ASYNCHRONOUSLY: the exit-78 step-aside
  // health probe and the restart-handoff consume. The token pins each pending
  // resolution to the exit that started it — any newer lifecycle event
  // (launch, another exit, expected restart, start/stop) advances the token
  // and the stale result is discarded.
  let pendingExitProbeToken = 0;
  let crashRecovery = null;
  const advancePendingExitProbeToken = () => {
    pendingExitProbeToken += 1;
    // The newer event owns state: a still-pending classification from an
    // older exit is moot (its resolver will observe a stale token).
    state.pendingExitClassification = false;
    return pendingExitProbeToken;
  };
  const pendingExitProbeStale = (token) =>
    token !== pendingExitProbeToken || state.stopRequested;

  // The readiness axis is generation-local (#87 A4): every launch, expected
  // restart, relaunch request, liveness loss, start() and stop() forgets what
  // /readyz said, the transport kind it said it with and the event-loop
  // telemetry. Four things are NOT part of the axis and survive a liveness
  // flap (resetReadinessAxis alone): the degradation-episode key
  // (readinessDegradedKey — what THIS generation's last consumed /readyz
  // said; the X1 recovery hold is keyed on it), the transitional clock
  // (readinessTransitionalSinceMs / readinessTransitionalExpired — that this
  // generation consumed a `starting` / `draining` body and when its budget
  // started; #87 F1: the hold is keyed on it too, and a flap never restarts
  // the X2 budget), the hold clock (readinessProbeErrorSinceMs — the hold's
  // bound) and the telemetry floors. A generation change clears all of them
  // too (resetReadinessGeneration — TODOS T-e, done: a relaunched gateway
  // that fails on the same components starts a NEW episode with its own
  // opening row). readinessEpisodeSeq is monotonic and never reset.
  const clearTransitionalRecheck = () => {
    if (!transitionalRecheckTimer) return;
    clearTimeout(transitionalRecheckTimer);
    transitionalRecheckTimer = null;
  };
  // Arm the single-shot transitional re-probe (#87 R7). No-op while the
  // bootstrap loop runs (its own 5s tick is the cadence) or while a shot is
  // already armed. The shot is a plain probe: its /health failure takes the
  // liveness ladder, its readiness observation re-arms (still transitional)
  // or ends the cadence (ready / expired / real not_ready / transport error).
  // A shot that probed NOTHING — runHealthCheck returned before minting a
  // token because an exit classification was pending or an operation was in
  // progress (#87 G4) — re-arms itself while the generation is still
  // transitional and running: without that the cadence ended on the skipped
  // tick and recovery detection / the X2 expiry drifted to the 120s timer.
  // Same skipped-tick test as the degraded retry loop: healthProbeSeq moves
  // iff a probe ran.
  const scheduleTransitionalRecheck = () => {
    if (bootstrapHealthTimer || transitionalRecheckTimer) return;
    transitionalRecheckTimer = setTimeout(() => {
      transitionalRecheckTimer = null;
      const seqBefore = healthProbeSeq;
      void runHealthCheck({ source: "readiness_recheck" }).then(() => {
        if (
          healthProbeSeq === seqBefore &&
          consumedTransitionalNotReady() &&
          state.lifecycle === "running"
        ) {
          scheduleTransitionalRecheck();
        }
      });
    }, kBootstrapHealthCheckMs);
    transitionalRecheckTimer.unref?.();
  };
  // Liveness loss (a failed /health): whatever /readyz said is stale — the
  // AXIS only. The episode key, the transitional clock, the hold clock and
  // the floors stay: a flapping /health must not turn the next /readyz
  // transport error into an assumed recovery (#87 RT2 — and F1 for a
  // gateway that was `starting`), restart the X2 budget, re-arm a row or
  // re-spawn the collector. The armed recheck shot IS cancelled: the
  // liveness ladder owns the cadence until /health answers again.
  const resetReadinessAxis = () => {
    state.readiness = "unknown";
    state.readinessReason = null;
    state.readinessStatus = null;
    state.readinessProbe = null;
    state.eventLoopDegraded = false;
    state.readyzFailing = [];
    clearTransitionalRecheck();
  };
  const resetReadinessTelemetryFloors = () => {
    eventLoopEpisode = { sinceMs: null, lastWarnAt: null, logged: false };
    probeErrorLastLoggedAt = {};
    advisoryDoctorStartedAt = {};
    advisoryDoctorLastSpawnAt = null;
    advisoryDoctorDeferred = null;
  };
  // A gateway generation change (launch, classified exit, adoption, expected
  // restart, relaunch request, start, stop): the axis, the episode key, the
  // transitional clock, the hold clock AND the floors (incl. the advisory
  // Doctor floors) start clean. A new generation is a new readiness episode
  // (TODOS T-e): the same failing components on the relaunched gateway write
  // their own readiness_degraded/failed row and bump readinessEpisodeSeq;
  // nothing said by the previous process can hold or dedupe the new one.
  const resetReadinessGeneration = () => {
    resetReadinessAxis();
    state.readinessDegradedKey = "";
    state.readinessTransitionalSinceMs = null;
    state.readinessTransitionalExpired = false;
    state.readinessProbeErrorSinceMs = null;
    pluginReloadFailedSinceMs = null;
    resetReadinessTelemetryFloors();
  };
  // Readiness became ready, unknown or a NON-transitional not_ready inside a
  // generation: the transitional clock ends (decision 4.3, #87 R4 — a later
  // fresh `starting` phase gets a fresh budget) and so does the 5s recheck
  // cadence — the rest of the axis is the observation's.
  const clearTransitionalReadiness = () => {
    state.readinessTransitionalSinceMs = null;
    state.readinessTransitionalExpired = false;
    clearTransitionalRecheck();
  };
  // A transitional not_ready (starting/draining) still inside its budget:
  // never an incident, never a degradedReason, never a hook — the bootstrap
  // loop keeps the 5s cadence until it resolves or the budget expires (X2).
  const isReadinessTransitional = () =>
    state.readiness === "not_ready" &&
    kReadinessTransitionalReasons.has(state.readinessStatus) &&
    !state.readinessTransitionalExpired;
  // The generation-local memory of the same fact (#87 F1): THIS generation's
  // last consumed /readyz was a transitional not_ready still inside its
  // budget. Unlike isReadinessTransitional it survives a liveness flap (the
  // axis reads unknown; the clock stayed) — it ends only with a consumed
  // non-transitional body, a fail-open, the X2 expiry (which makes the phase
  // a real not_ready with its own episode key) or a generation change. The
  // X1 hold's tell and flavour and the bootstrap loop's 5s cadence key on it.
  const consumedTransitionalNotReady = () =>
    state.readinessTransitionalSinceMs != null && !state.readinessTransitionalExpired;

  // Probe ownership (#87 B1). runHealthCheck mints one token per probe —
  // { seq, servingSeq, gatewayStartedAt, repairAttemptSeq, lifecycleAtStart,
  // source, startedAtMs } — and every state write downstream is fenced on
  // it:
  //   fence 1  after /health          (runHealthCheck; also a lifecycle that
  //                                    LEFT running and !== lifecycleAtStart →
  //                                    discarded, RT5 — an exit does not move
  //                                    the serving generation)
  //   fence 2  after /readyz          (evaluateReadiness — no write of any kind
  //                                    happens before fence 3; the readiness
  //                                    telemetry AND the safe-mode axis are
  //                                    consumed post-claim, R3 / G2 — no await
  //                                    separates this fence from fence 3)
  //   fence 3  before the claim + every readiness/latch write (applyHealthyProbeResult;
  //            also a lifecycle that LEFT running and !== lifecycleAtStart →
  //            identity-only result, R5)
  //   fence 4  after the recovery notice    (applyHealthyProbeResult; also
  //            latches on lifecycle, G1: the claim's latches wrote "running",
  //            so ANY other lifecycle here is an exit/stop that landed during
  //            the notice await — identity-only result, nothing more written)
  // A probe is superseded when a NEWER probe already applied its verdict
  // (claimProbe), when a launch moved the serving generation under it, or
  // when a repair attempt was admitted meanwhile. Claims happen at verdict
  // APPLY ("newest completed wins"), never after /health, so sustained
  // overlapping arrivals cannot starve readiness: every completed probe
  // either applies or lost to a completed newer one.
  const isStaleAfterRestart = (probe) =>
    (probe.gatewayStartedAt != null &&
      state.gatewayStartedAt != null &&
      state.gatewayStartedAt !== probe.gatewayStartedAt) ||
    state.servingSeq !== probe.servingSeq;
  const isProbeSuperseded = (probe) =>
    probe.seq < lastAcceptedProbeSeq ||
    isStaleAfterRestart(probe) ||
    state.repairAttemptSeq !== probe.repairAttemptSeq;
  const claimProbe = (probe) => {
    lastAcceptedProbeSeq = Math.max(lastAcceptedProbeSeq, probe.seq);
  };
  // Decision 8.1: a discarded probe is console-visible only — no event row
  // (the tracker would stamp it onto an incident) and no status field (the
  // 2s SSE frame dedupe must not see a per-probe counter).
  // The lifecycle case (#87 RT5) is the fall-through: fence 1 discards a
  // probe whose lifecycle LEFT running under the /health await (an exit or
  // stop landed — neither moves the serving generation, so the identity
  // tests above cannot see it).
  const logSupersededProbe = (probe) => {
    const by =
      probe.seq < lastAcceptedProbeSeq
        ? `#${lastAcceptedProbeSeq}`
        : isStaleAfterRestart(probe)
          ? "a newer gateway generation"
          : state.repairAttemptSeq !== probe.repairAttemptSeq
            ? "a newer repair attempt"
            : `a lifecycle change (${probe.lifecycleAtStart} → ${state.lifecycle})`;
    console.log(
      `[watchdog] probe #${probe.seq} (${probe.source}) superseded by ${by} — discarded`,
    );
  };

  // { installedVersion, pinnedVersion, installedDiverged } | null — a read
  // error is "unknown", never a throw into the caller.
  const openclawInfo = () => {
    try {
      return getOpenclawInfo?.() || null;
    } catch {
      return null;
    }
  };
  const medicAdmission = createMedicAdmission();
  // getStatus() rides the 2s SSE tick for every connected client, so the
  // divergence / pause-scope observers run off a short-TTL memo of the
  // installed-build info instead of on every status read.
  let openclawInfoMemo = { at: 0, info: null };
  const kOpenclawInfoMemoTtlMs = 5000;
  const observeOpenclawInfo = () => {
    const now = Date.now();
    if (now - openclawInfoMemo.at <= kOpenclawInfoMemoTtlMs) return;
    openclawInfoMemo = { at: now, info: openclawInfo() };
    observeRuntimeDivergence(openclawInfoMemo.info);
    observePauseScope(openclawInfoMemo.info, { deferEvent: true });
  };

  // ── version mismatch (issue #76 A4) ───────────────────────────────────────
  // state.versionMismatch = { expected, running, source, detectedAt } | null,
  // latched by (a) the boot verdict (setBootVerdict, source "boot"), (b) a
  // CORROBORATED version-family crash cause (source "crash"), (c) the
  // runtime info's installedDiverged (source "runtime", via the memo above). The
  // latch is a stable scalar object (detectedAt fixed at latch time) so the
  // SSE frame dedupe never churns on it. Every latch writes ONE
  // `version_mismatch` event through the incident sink (opens an incident
  // when none is open, escalates an open one — watchdog-incidents.js).
  const latchVersionMismatch = ({
    expected = null,
    running = null,
    source,
    correlationId = "",
    details = {},
    // The runtime memo runs inside getStatus(): defer its DB write off the
    // status tick so getStatus() itself stays in-memory.
    deferEvent = false,
  }) => {
    const next = {
      expected: expected ?? null,
      running: running ?? null,
      source,
      detectedAt: new Date().toISOString(),
    };
    const prev = state.versionMismatch;
    if (prev && prev.expected === next.expected && prev.running === next.running) {
      // Same mismatch already latched: keep the first detection (its source
      // and time are the evidence), write nothing.
      return false;
    }
    state.versionMismatch = next;
    const emit = () =>
      logEvent(
        "version_mismatch",
        source,
        "failed",
        { expected: next.expected, running: next.running, source, ...details },
        correlationId,
      );
    if (deferEvent) setImmediate(emit);
    else emit();
    return true;
  };
  // Only a runtime-sourced latch clears itself (the runtime info says the
  // tree converged on the pin); boot- and crash-sourced latches describe THIS
  // boot / the binary that crashed and stay until AlphaClaw restarts.
  // A deliberate hold (info.installedHeld: the deployment's exact
  // overrides.openclaw, openclaw-pin-state.js) is not a mismatch: it never
  // latches, and it clears a runtime latch like a converged tree.
  const observeRuntimeDivergence = (info) => {
    if (!info || typeof info !== "object") return;
    if (info.installedDiverged === true && info.installedHeld !== true) {
      latchVersionMismatch({
        expected: info.pinnedVersion ?? null,
        running: info.installedVersion ?? null,
        source: "runtime",
        details: { installedDiverged: true },
        deferEvent: true,
      });
    } else if (
      (info.installedDiverged === false || info.installedHeld === true) &&
      state.versionMismatch?.source === "runtime"
    ) {
      state.versionMismatch = null;
    }
  };
  const versionMismatchLine = () =>
    state.versionMismatch
      ? `⚠️ Version mismatch: running ${state.versionMismatch.running ?? "unknown"}, expected ${state.versionMismatch.expected ?? "unknown"}`
      : null;
  // ── auto-repair pause (issue #76 B1.3 / B3, Codex 9 / 10) ─────────────────
  // state.autoRepairPaused is set ONLY by (a) a corroborated version-family
  // cause whose structural repair failed and (b) a replacement child that
  // exited inside its launch window twice with the same version-family
  // fingerprint. It clears ONLY on an installedVersion change (observed via
  // the runtime memo and at every gate), a gateway that passes the health
  // hold (consecutive healthy + identity-clear ticks for pauseHealthHoldMs —
  // never one green probe), or an explicit one-shot operator resume
  // (triggerRepair({ force: true }) → runRepair resumePaused). A manual
  // restart never touches it. Plain repairAttempts exhaustion is NOT a pause
  // (runRepair alone refuses; crash relaunches continue).
  let pauseHealthySinceMs = null;
  // { fingerprint, attempts } of the last cleared pause so a re-latch of the
  // same fingerprint keeps counting.
  let lastClearedPause = null;
  // Rule (b): replacement-child crash fingerprints since the last verified
  // replacement / pause clear.
  const replacementCrashFingerprints = new Map();
  // Set by failPendingReplacement(replacement_exited) in the same tick as the
  // exit; consumed by handleCrashExit.
  let lastReplacementExit = null;
  const persistPause = (pause) => {
    if (typeof writePersistedPause !== "function") return;
    try {
      writePersistedPause(pause);
    } catch (err) {
      console.warn(`[watchdog] auto-repair pause persistence failed: ${err?.message || err}`);
    }
  };
  const describeAutoRepairPause = () => state.autoRepairPaused;
  const clearAutoRepairPause = ({
    reason,
    source = "watchdog",
    correlationId = "",
    deferEvent = false,
  }) => {
    const prev = state.autoRepairPaused;
    if (!prev) return false;
    state.autoRepairPaused = null;
    pauseHealthySinceMs = null;
    replacementCrashFingerprints.clear();
    lastClearedPause = { fingerprint: prev.fingerprint, attempts: prev.attempts };
    persistPause(null);
    const emit = () =>
      logEvent(
        "repair",
        source,
        "ok",
        {
          pauseCleared: reason,
          cause: prev.cause,
          fingerprint: prev.fingerprint,
          attempts: prev.attempts,
          installedVersion: prev.installedVersion,
        },
        correlationId,
      );
    if (deferEvent) setImmediate(emit);
    else emit();
    console.log(
      `[watchdog] auto-repair pause cleared (${reason}): ${prev.cause} on ${prev.installedVersion ?? "unknown"}`,
    );
    return true;
  };
  // An installedVersion change ends the pause: it was keyed to the build that
  // could not be repaired. Runs from the runtime memo (deferred write) and
  // from every gate (fresh info).
  const observePauseScope = (info, { deferEvent = false } = {}) => {
    const pause = state.autoRepairPaused;
    if (!pause || !pause.installedVersion || !info?.installedVersion) return false;
    if (info.installedVersion === pause.installedVersion) return false;
    return clearAutoRepairPause({
      reason: "installed_version_changed",
      source: "runtime",
      deferEvent,
    });
  };
  const autoRepairPauseActive = () => {
    if (!state.autoRepairPaused) return false;
    observePauseScope(openclawInfo());
    return Boolean(state.autoRepairPaused);
  };
  // The same verdict without the scope settle (peekRepairAdmission): a pause
  // keyed to a build that is no longer installed reads as not paused.
  const autoRepairPauseStanding = () => {
    const pause = state.autoRepairPaused;
    if (!pause) return false;
    const installed = openclawInfo()?.installedVersion;
    return !(pause.installedVersion && installed && installed !== pause.installedVersion);
  };
  // Health clock (Codex 10 b): consecutive healthy + identity-clear ticks
  // for pauseHealthHoldMs clear the pause; any unhealthy signal resets it.
  const notePauseHealthyTick = () => {
    if (!state.autoRepairPaused) return;
    const now = Date.now();
    if (pauseHealthySinceMs == null) {
      pauseHealthySinceMs = now;
      return;
    }
    if (now - pauseHealthySinceMs >= pauseHealthHoldMs) {
      clearAutoRepairPause({ reason: "healthy_acceptance", source: "health_check" });
    }
  };
  const notePauseUnhealthy = () => {
    pauseHealthySinceMs = null;
  };
  // B3 — the informative give-up. Fires whenever the pause latches, once per
  // incident per fingerprint (notifyOncePerIncident) and once per UTC day per
  // fingerprint through the outbox id. eventType "crash" so the rescue-session
  // line rides along (kRescueLineEventTypes).
  const notifyAutoRepairPaused = async ({ pause, corroborated, correlationId }) => {
    const info = openclawInfo();
    const running =
      info?.installedVersion ?? state.versionMismatch?.running ?? pause.installedVersion ?? "unknown";
    const expected = info?.pinnedVersion ?? state.versionMismatch?.expected ?? "unknown";
    const stateDb = await readRecoveryDiscovery(readStateDbForLaunch).catch(() => null);
    const supported = lastCrashFacts?.supportedSchema ?? null;
    const versions = state.lastCrashCause?.versions ?? null;
    const supportsFor = (kind) => {
      const declared = supported && Number.isInteger(supported[kind]) ? supported[kind] : null;
      if (declared != null) return declared;
      if (kind === "state" && pause.cause === "state_schema_too_new") return versions?.supports ?? null;
      if (kind === "agent" && pause.cause === "agent_schema_too_new") return versions?.supports ?? null;
      return null;
    };
    const schemaPart = (kind, found) => {
      const supports = supportsFor(kind);
      return `${kind} ${found ?? "—"} (${supports != null ? `running build supports ${supports}` : "—"})`;
    };
    const agentFound =
      stateDb && stateDb.agentUserVersions.length > 0 ? Math.max(...stateDb.agentUserVersions) : null;
    const lastPlan = pause.lastPlan?.rung
      ? `${pause.lastPlan.rung} → ${humanizeToken(pause.lastPlan.outcome ?? "unknown")}`
      : pause.reason === kAutoRepairPauseReasons.REPLACEMENT_EXITED_TWICE
        ? "relaunched build exited twice inside its launch window"
        : "none";
    const labels = actionsForState("down", { operationActive: false }).map((entry) => entry.label);
    await notifyOncePerIncident(
      `auto-repair-paused:${pause.fingerprint}`,
      [
        kNoticeHeader,
        withViewLogsSuffix("🔴 Auto-repair paused"),
        `${corroborated ? "Cause" : "Suspected cause"}: ${asInlineCode(pause.cause)}`,
        `Running: ${running} · Expected: ${expected}`,
        `DB schema: ${schemaPart("state", stateDb?.userVersion ?? null)} · ${schemaPart("agent", agentFound)}`,
        `Last plan: ${lastPlan}`,
        `Next: ${labels.join(" · ")} from the Watchdog tab — a Repair sent with force resumes automatic repair once.`,
        "Details: `alphaclaw diagnose`",
      ].join("\n"),
      correlationId,
      "crash",
      { id: `auto-repair-paused-${pause.fingerprint}-${utcDayBucket()}` },
    );
  };
  const latchAutoRepairPause = async ({
    cause,
    fingerprint,
    reason,
    plan = [],
    corroborated = null,
    source = kStructuralRepairSource,
    correlationId = "",
  }) => {
    const info = openclawInfo();
    const last = plan.length > 0 ? plan[plan.length - 1] : null;
    const prior =
      state.autoRepairPaused?.fingerprint === fingerprint
        ? state.autoRepairPaused.attempts
        : lastClearedPause?.fingerprint === fingerprint
          ? lastClearedPause.attempts
          : 0;
    const atMs = Date.now();
    const persisted = {
      at: atMs,
      cause,
      fingerprint,
      installedVersion: info?.installedVersion ?? null,
      attempts: prior + 1,
      lastPlan: last ? { rung: last.step, outcome: last.outcome } : null,
      reason,
    };
    state.autoRepairPaused = {
      ...persisted,
      at: new Date(atMs).toISOString(),
      corroborated,
      expected: info?.pinnedVersion ?? null,
    };
    crashRecovery?.cancel("auto_repair_paused");
    pauseHealthySinceMs = null;
    persistPause(persisted);
    // A kCriticalEventTypes member: the open incident escalates to critical.
    logEvent(
      "auto_repair_paused",
      source,
      "failed",
      {
        cause,
        fingerprint,
        reason,
        attempts: persisted.attempts,
        installedVersion: persisted.installedVersion,
        expected: state.autoRepairPaused.expected,
        corroborated,
        lastPlan: persisted.lastPlan,
        plan,
      },
      correlationId,
    );
    console.warn(
      `[watchdog] 🔴 auto-repair PAUSED (${reason}): ${cause} on ${persisted.installedVersion ?? "unknown"} — fingerprint ${fingerprint}, attempt ${persisted.attempts}`,
    );
    try {
      await notifyAutoRepairPaused({
        pause: state.autoRepairPaused,
        corroborated: corroborated === true,
        correlationId,
      });
    } catch (err) {
      console.error(`[watchdog] auto-repair pause notice failed: ${err?.message || err}`);
    }
    return state.autoRepairPaused;
  };
  // Construction-time re-arm from disk: the pause survives a platform restart
  // (four reboots must not replay the ladder); a different installed version
  // drops it (the build it named is gone).
  const rearmPersistedPause = () => {
    if (typeof readPersistedPause !== "function") return null;
    let raw = null;
    try {
      raw = readPersistedPause();
    } catch (err) {
      console.warn(`[watchdog] persisted auto-repair pause unreadable: ${err?.message || err}`);
      return null;
    }
    const pause = normalizeAutoRepairPause(raw);
    if (!pause) return null;
    const info = openclawInfo();
    if (pause.installedVersion && info?.installedVersion && info.installedVersion !== pause.installedVersion) {
      persistPause(null);
      console.log(
        `[watchdog] persisted auto-repair pause for OpenClaw ${pause.installedVersion} dropped — installed is now ${info.installedVersion}`,
      );
      return null;
    }
    state.autoRepairPaused = {
      ...pause,
      at: new Date(pause.at || Date.now()).toISOString(),
      corroborated: null,
      expected: info?.pinnedVersion ?? null,
    };
    console.warn(
      `[watchdog] auto-repair pause re-armed from disk: ${pause.cause} on ${pause.installedVersion ?? "unknown"} (fingerprint ${pause.fingerprint}, ${pause.attempts} attempt${pause.attempts === 1 ? "" : "s"}) — automatic repair stays off until an operator resumes it, the installed build changes or the gateway passes the health hold`,
    );
    logEvent("repair", kStructuralRepairSource, "skipped", {
      reason: "auto_repair_paused",
      rearmed: true,
      cause: pause.cause,
      fingerprint: pause.fingerprint,
      installedVersion: pause.installedVersion,
      attempts: pause.attempts,
    });
    return state.autoRepairPaused;
  };

  // The boot report's verdict (boot-report-steps.js finalizeBootReport hands
  // the finished report over): installed_not_expected latches the mismatch
  // with the SAME versions the verdict judged — describeReportVersions, the
  // report's one reader (the declared pin vs the installed tree).
  const setBootVerdict = (report) => {
    const rawVerdict = Array.isArray(report?.serverPhase?.verdict)
      ? report.serverPhase.verdict
      : Array.isArray(report?.verdict)
        ? report.verdict
        : [];
    const verdict = rawVerdict.filter((entry) => typeof entry === "string" && entry);
    const bootId = typeof report?.bootId === "string" ? report.bootId : null;
    state.bootVerdict = { bootId, verdict, at: new Date().toISOString() };
    if (verdict.includes("installed_not_expected")) {
      const versions = describeReportVersions(report);
      latchVersionMismatch({
        expected: versions.expected,
        running: versions.running,
        source: "boot",
        details: { bootId, verdict },
      });
    }
    return state.versionMismatch;
  };
  // Single home for setting the EX_CONFIG latch (issue #21 bug 9): every
  // latch site records openclaw.json's current mtime as the auto-retry
  // baseline, so a later config edit — by an operator, the medic, or a boot
  // restore — re-arms exactly one relaunch attempt. Deliberately NOT
  // persisted: a process restart relaunches the gateway anyway, and a
  // still-broken config re-latches within seconds, while a persisted latch
  // could block a fixed gateway after restart.
  const latchConfigError = () => {
    crashRecovery?.cancel("configuration_error");
    state.configurationErrorActive = true;
    state.lifecycle = "configuration_error";
    state.health = "unhealthy";
    try {
      state.configErrorConfigMtimeMs = readConfigMtimeMs();
    } catch {
      state.configErrorConfigMtimeMs = null;
    }
  };
  // A relaunch that returned NO child because the gateway PRELAUNCH HOOK
  // refused/failed is a fail-closed abort, not EX_CONFIG: gateway.js records
  // the outcome before launchGatewayProcess resolves null, and the installed
  // handler (createGatewayPrelaunchHookHandler → onPrelaunchHook) has already
  // narrated it as degradedReason "prelaunch_hook_failed" and notified the
  // operator. Re-latching configuration_error on that path would tell the
  // operator "fix openclaw.json" for a hook problem, send the EX_CONFIG
  // notification, and arm the mtime auto-retry against the wrong cause.
  // Returns the refused/failed outcome that aborted the last launch, or null.
  const readLastPrelaunchHookOutcome = () => {
    try {
      const read =
        typeof getLastGatewayPrelaunchHookOutcome === "function"
          ? getLastGatewayPrelaunchHookOutcome
          : require("./gateway").getLastGatewayPrelaunchHookOutcome;
      return typeof read === "function" ? read() || null : null;
    } catch {
      return null;
    }
  };
  const prelaunchHookAbortedLaunch = () => {
    const outcome = readLastPrelaunchHookOutcome();
    const status = String(outcome?.status || "");
    return status === "refused" || status === "failed" ? outcome : null;
  };
  // What the config-error paths do INSTEAD of the latch for a hook-aborted
  // relaunch: the gateway is down (nothing launched) so lifecycle reads
  // stopped, the hook reason stays/returns on the status surface, and one
  // ledger row names why the config-error path stood down. The handler
  // already ran onPrelaunchHook for this outcome when it is wired, so the
  // narration is refreshed only when the reason is not already showing (no
  // duplicate degraded row).
  const noteLaunchAbortedByPrelaunchHook = (
    outcome,
    { source, correlationId = undefined } = {},
  ) => {
    state.lifecycle = "stopped";
    state.health = "unhealthy";
    state.uptimeStartedAt = null;
    if (!kPrelaunchFailureReasons.has(state.degradedReason)) {
      onPrelaunchHook(outcome);
    }
    logEvent(
      "config_error",
      source,
      "skipped",
      {
        reason: "prelaunch_hook_aborted_launch",
        hookStatus: String(outcome?.status || ""),
        code: typeof outcome?.code === "string" ? outcome.code : null,
        site: typeof outcome?.site === "string" ? outcome.site : null,
      },
      correlationId,
    );
  };
  // Ledger detail for the relaunch paths that only log "returned no child":
  // name the hook abort when that is the cause (the real reason otherwise
  // appears only in console.error).
  const noChildDetails = () => {
    const outcome = prelaunchHookAbortedLaunch();
    return {
      reason: "launchGatewayProcess returned no child",
      ...(outcome
        ? {
            prelaunchHook: {
              status: String(outcome.status || ""),
              code: typeof outcome.code === "string" ? outcome.code : null,
            },
          }
        : {}),
    };
  };

  // ── Serving identity ────────────────────────────────────────────────────
  // Launch-generation snapshot (gateway.getLaunchGeneration): null when the
  // seam is not wired (legacy harness) — pending-replacement matching then
  // falls back to the launcher pid and, when neither side carries a
  // generation, to null-leniency (see pendingMatchesLaunch).
  const readLaunchGeneration = () => {
    if (typeof getLaunchGeneration !== "function") return null;
    try {
      const value = getLaunchGeneration();
      return Number.isInteger(value) ? value : null;
    } catch {
      return null;
    }
  };
  const readStartTicksSafe = (pid) => {
    if (pid == null || typeof readProcStartTicks !== "function") return null;
    try {
      const ticks = readProcStartTicks(pid);
      return Number.isInteger(ticks) ? ticks : null;
    } catch {
      return null;
    }
  };
  const normalizeLaunchTimestamp = (value) =>
    typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
  const clearServingIdentity = () => {
    state.servingPid = null;
    state.servingWorkerVerified = false;
    state.servingRootPid = null;
    state.servingStartTicks = null;
    state.servingLaunchGeneration = null;
    state.gatewayLaunchedAt = null;
    state.servingStartedAt = null;
    // gatewayPid keeps the managed signal across a relaunch window; only a
    // lost ADOPTED identity falls back to detached.
    if (state.supervisionMode === "adopted") state.supervisionMode = "detached";
  };
  const isServingProcess = (pid) =>
    pid != null && (pid === state.servingRootPid || pid === state.servingPid);
  // Adopt a discovered incumbent identity as the serving process. `identity`
  // undefined → scan through the injected dep (null dep = no-op); a scan that
  // finds our own managed child (or the identity already recorded) changes
  // nothing — adoption is for a gateway AlphaClaw did NOT spawn. Routed
  // through onGatewayLaunch so the adopted-while-running rule (identity
  // only, no health/counter/incident reset) lives in one place.
  const adoptDiscoveredIdentity = (identity = undefined) => {
    let found = identity;
    if (found === undefined) {
      if (typeof discoverServingIdentity !== "function") return null;
      try {
        found = discoverServingIdentity();
      } catch {
        return null;
      }
    }
    if (!found || found.rootPid == null) return null;
    if (
      found.rootPid === state.servingRootPid ||
      found.rootPid === state.gatewayPid
    ) {
      return found;
    }
    onGatewayLaunch({
      startedAt: Date.now(),
      pid: null,
      rootPid: found.rootPid,
      servingPid: found.workerPid ?? found.rootPid,
      workerPid: found.workerPid ?? null,
      workerVerified: found.workerVerified === true,
      startTicks: found.startTicks ?? null,
      generation: null,
      supervision: "adopted",
    });
    return found;
  };
  // Memory-tick identity check: the serving root's /proc start ticks must
  // still be the ones recorded at launch/adoption — a different value means
  // the pid was reused by a stranger whose RSS must never enter the trend.
  const servingIdentityLost = (pid) => {
    if (pid == null || pid !== state.servingRootPid) return false;
    if (state.servingStartTicks == null) return false;
    const observed = readStartTicksSafe(pid);
    if (observed == null || observed === state.servingStartTicks) return false;
    logEvent(
      "serving_identity_lost",
      "memory-monitor",
      "failed",
      {
        pid,
        expectedStartTicks: state.servingStartTicks,
        observedStartTicks: observed,
      },
      createCorrelationId(),
    );
    dropServingProcess(pid);
    return true;
  };
  // The serving process is gone (pid reused, or death proven by the probe):
  // drop the identity and stop sampling it. Callers own the idle-state
  // bookkeeping that differs per site.
  const dropServingProcess = (pid) => {
    clearServingIdentity();
    memoryMonitoredPid = null;
    try {
      const liveEpisodeId = memoryMonitor.getTrend().episodeId;
      memoryMonitor.noteProcessExited(Date.now(), pid);
      clearLiveMemoryEpisode(liveEpisodeId);
    } catch {}
  };
  // Probe-detected death needs PID evidence (a port-down observation alone is
  // startup, drain, a stall or a socket blip): the serving root is gone or
  // its start ticks changed. Only for an ADOPTED identity — a managed child
  // reports its own exit through onGatewayExit moments later, and acting on
  // the probe first would relaunch twice.
  const servingProcessDeathEvidence = () => {
    if (state.supervisionMode !== "adopted") return null;
    const pid = state.servingRootPid;
    if (pid == null) return null;
    let alive = true;
    try {
      alive = pidAlive(pid) !== false;
    } catch {
      alive = true;
    }
    if (!alive) return { pid, kind: "pid_gone" };
    if (state.servingStartTicks != null) {
      const observed = readStartTicksSafe(pid);
      if (observed != null && observed !== state.servingStartTicks) {
        return {
          pid,
          kind: "start_ticks_changed",
          expectedStartTicks: state.servingStartTicks,
          observedStartTicks: observed,
        };
      }
    }
    return null;
  };

  // ── Pending replacement ─────────────────────────────────────────────────
  //
  //   runVerifiedRelaunch(source, intent)
  //     │ hold invalid ──────────────────────────────▶ skipped {lease_expired}   (no mutation)
  //     │ snapshots the launch-generation watermark FIRST; installs pendingReplacement on arm (a launch handler
  //     │ firing during the call is matched by generation > watermark, never missed;
  //     │ an older unresolved pending books failed {replacement_superseded})
  //     ▼
  //   requestGatewayLaunch({ reconcileIncumbent, shouldAbort: () => !hold.isValid() })
  //     ├ launch_requested ──────────────▶ requested {pid, generation, intent}; pending armed
  //     ├ child_retained
  //     │    relaunch_if_absent ────────▶ skipped {child_retained}   (the probe verifies)
  //     │    replace ──────────────────▶ cold restart (below)
  //     ├ incumbent_present
  //     │    replace ──────────────────▶ cold restart: onExpectedRestart → restartGatewayColdStart
  //     │                                ({shouldAbort}) → onExpectedRestartSettled → requested
  //     │                                | failed {stop_refused | stop_failed | launch_failed | ready_timeout | reason}
  //     │    relaunch_if_absent, healthy, identity root ≠ lastExitedGatewayPid
  //     │                               ▶ skipped {incumbent_adopted} + adoptDiscoveredIdentity
  //     │    relaunch_if_absent, healthy, root === lastExitedGatewayPid (draining corpse)
  //     │                               ▶ spawn alongside (reconcileIncumbent: false)
  //     │    relaunch_if_absent, unhealthy ▶ skipped {incumbent_unhealthy}; degraded ladder owns it
  //     ├ launch_aborted ──────────────▶ failed noChildDetails()  (lease_expired → skipped)
  //     └ launch_failed ───────────────▶ failed {error}
  //
  //   pendingReplacement ─▶ onGatewayLaunch (generation > watermark | pid) ─▶ identity observed
  //                      ─▶ green probe: serving-identity snapshot whose ONLY root is our launcher
  //                      ─▶ healthy + ready + observed ─▶ restart/<source>/ok {verified: true}
  //                                                        (ONLY THEN repairAttempts/crashTimestamps reset)
  //                      ├▶ exit of the pending child ──▶ failed {replacement_exited}, then classification
  //                      ├▶ deadline (ready budget) on a later tick ─▶ failed {replacement_not_ready}
  //                      └▶ newer relaunch (exit-driven or forced) ─▶ failed {replacement_superseded}
  //   A pending blocks tick-driven relaunches (repair, probe death) until it resolves.
  const requestLaunch =
    typeof requestGatewayLaunch === "function"
      ? requestGatewayLaunch
      : async () => {
          const shape = (outcome, fields = {}) => ({
            outcome,
            child: null,
            pid: null,
            generation: null,
            serving: null,
            error: null,
            detail: null,
            ...fields,
          });
          try {
            const child = await launchGatewayProcess();
            return child
              ? shape(kGatewayLaunchOutcomes.LAUNCH_REQUESTED, { child, pid: child.pid ?? null })
              : shape(kGatewayLaunchOutcomes.LAUNCH_ABORTED);
          } catch (error) {
            return shape(kGatewayLaunchOutcomes.LAUNCH_FAILED, {
              error,
              detail: String(error?.message || error),
            });
          }
        };
  // Deduped "up but …" probe rows (readinessPending / replacementPending):
  // the first row of a run logs in full, identical repeats are counted in
  // memory, one summary row lands when the key changes or the run ends.
  let pendingProbeRun = null; // { key, source, marker, count, firstAtMs, lastAtMs }
  const flushPendingProbeRun = () => {
    const run = pendingProbeRun;
    pendingProbeRun = null;
    if (!run || run.count <= 1) return;
    logEvent(
      "health_check",
      run.source,
      "ok",
      {
        ...run.marker,
        repeatedProbes: run.count - 1,
        firstAt: new Date(run.firstAtMs).toISOString(),
        lastAt: new Date(run.lastAtMs).toISOString(),
      },
      createCorrelationId(),
    );
  };
  const countPendingProbeRow = ({ key, source, marker, details, correlationId }) => {
    const now = Date.now();
    if (pendingProbeRun && pendingProbeRun.key === key) {
      pendingProbeRun.count += 1;
      pendingProbeRun.lastAtMs = now;
      return;
    }
    flushPendingProbeRun();
    pendingProbeRun = { key, source, marker, count: 1, firstAtMs: now, lastAtMs: now };
    logEvent("health_check", source, "ok", { ...details, ...marker }, correlationId);
  };
  const noteRepairVerdict = (source, verdict) => {
    if (source === "repair") state.lastRepairVerdict = verdict;
  };
  // Creates the obligation with its generation watermark but does NOT take
  // ownership yet: state.pendingReplacement only moves (superseding a prior
  // obligation) inside armPendingReplacement, i.e. when a spawn or cold
  // restart is actually requested. A relaunch that ends in child_retained,
  // incumbent_adopted, launch_aborted, launch_failed or lease_expired replaced
  // nothing, so the earlier in-flight replacement keeps its right to be
  // verified. A launch payload that fired between the watermark and the arm
  // is retro-matched by generation in armPendingReplacement.
  const installPendingReplacement = ({ source, correlationId, intent }) => {
    const pending = {
      source,
      correlationId,
      intent,
      repairAttemptId: source === "repair" ? state.activeRepairAttempt?.id ?? null : null,
      repairAttemptSeq: state.repairAttemptSeq,
      generationWatermark: readLaunchGeneration(),
      launcherPid: null,
      workerPid: null,
      generation: null,
      launchedAt: null,
      requestedAtMs: null,
      deadlineMs: null,
      identityObservedAt: null,
      coldRestart: false,
    };
    return pending;
  };
  const clearPendingReplacement = (pending) => {
    if (state.pendingReplacement === pending) state.pendingReplacement = null;
  };
  const armPendingReplacement = (pending, { pid = null, generation = null, launchedAt = null, coldRestart = false }) => {
    const prior = state.pendingReplacement;
    if (prior && prior !== pending) {
      logEvent(
        "restart",
        prior.source,
        "failed",
        {
          reason: "replacement_superseded",
          pid: prior.launcherPid ?? null,
          generation: prior.generation ?? null,
          supersededBy: pending.source,
        },
        prior.correlationId,
      );
      noteRepairVerdict(prior.source, kRestartVerdicts.REPLACEMENT_SUPERSEDED);
    }
    state.pendingReplacement = pending;
    const now = Date.now();
    if (pid != null) pending.launcherPid = pid;
    if (generation != null) pending.generation = generation;
    if (launchedAt != null) pending.launchedAt = normalizeLaunchTimestamp(launchedAt);
    pending.requestedAtMs = now;
    pending.deadlineMs = now + kGatewayRestartReadyTimeoutMs;
    pending.coldRestart = coldRestart;
    // A launch notification that landed between the watermark and this arm
    // (the cold-restart path notifies before returning) already moved the
    // serving generation past the watermark: that launch is ours.
    if (
      !pending.identityObservedAt &&
      pending.generationWatermark != null &&
      state.servingLaunchGeneration != null &&
      state.servingLaunchGeneration > pending.generationWatermark &&
      // A known generation must match exactly: a foreign launch (boot, the
      // restart route) between the watermark and this arm is not ours.
      (pending.generation == null || pending.generation === state.servingLaunchGeneration)
    ) {
      if (pending.generation == null) pending.generation = state.servingLaunchGeneration;
      if (pending.launcherPid == null && state.servingRootPid != null) {
        pending.launcherPid = state.servingRootPid;
      }
      observePendingIdentity(pending);
    }
  };
  const resolvePendingReplacementReady = (pending) => {
    if (state.pendingReplacement !== pending) return;
    logEvent(
      "restart",
      pending.source,
      "ok",
      {
        pid: state.servingRootPid ?? pending.launcherPid ?? null,
        servingPid: state.servingPid ?? null,
        generation: pending.generation ?? state.servingLaunchGeneration ?? null,
        intent: pending.intent,
        verified: true,
      },
      pending.correlationId,
    );
    clearPendingReplacement(pending);
    flushPendingProbeRun();
    noteRepairVerdict(pending.source, kRestartVerdicts.REPLACEMENT_READY);
    // The replacement is proven: only now do the repair/crash counters reset
    // (a green answer from an unverified process must not clear them).
    if (pending.repairAttemptSeq === state.repairAttemptSeq) state.repairAttempts = 0;
    state.crashTimestamps = [];
    state.awaitingAutoRepairRecovery = false;
    state.failedReplacement = null;
    replacementCrashFingerprints.clear();
  };
  const failPendingReplacement = (
    pending,
    reason,
    extra = {},
    verdict = kRestartVerdicts.REPLACEMENT_FAILED,
  ) => {
    if (state.pendingReplacement !== pending) return;
    logEvent(
      "restart",
      pending.source,
      "failed",
      {
        reason,
        pid: pending.launcherPid ?? null,
        generation: pending.generation ?? null,
        intent: pending.intent,
        ...extra,
      },
      pending.correlationId,
    );
    clearPendingReplacement(pending);
    flushPendingProbeRun();
    noteRepairVerdict(pending.source, verdict);
    if (reason === "replacement_exited") {
      const nowMs = Date.now();
      lastReplacementExit = {
        atMs: nowMs,
        source: pending.source,
        sinceLaunchMs: pending.requestedAtMs != null ? nowMs - pending.requestedAtMs : null,
      };
    }
  };
  // Every exit path that returns early (stale predecessor, generation fence)
  // and the main classification share this: the pending child's own exit
  // ends its obligation as replacement_exited, whatever else the exit is.
  const failPendingIfExitMatches = ({ pid, workerPid, generation, code, signal, expectedExit, extra = {} }) => {
    const pending = state.pendingReplacement;
    if (!pending || !pendingMatchesExit(pending, { pid, workerPid, generation })) return false;
    failPendingReplacement(pending, "replacement_exited", {
      code: code ?? null,
      signal: signal ?? null,
      expectedExit,
      ...extra,
    });
    return true;
  };
  // Snapshot exclusivity (the gateway's /health carries no instance id): the
  // pending launcher is the ONLY serving-pattern tree root in /proc, so the
  // green answer can only be ours. A foreign root still alive keeps the
  // pending unobserved; the deadline then decides.
  const tryObservePendingIdentityFromSnapshot = (pending) => {
    if (pending.launcherPid == null || typeof discoverServingIdentity !== "function") {
      return false;
    }
    let identity = null;
    try {
      identity = discoverServingIdentity();
    } catch {
      return false;
    }
    if (!identity || identity.rootPid !== pending.launcherPid) return false;
    observePendingIdentity(pending, identity);
    const nextGeneration = pending.generation ?? null;
    const observedStartTicks =
      identity.startTicks ?? readStartTicksSafe(identity.rootPid);
    const replacementSwitched =
      state.servingRootPid !== identity.rootPid ||
      state.supervisionMode !== "managed" ||
      state.servingLaunchGeneration !== nextGeneration ||
      (observedStartTicks != null &&
        state.servingStartTicks != null &&
        observedStartTicks !== state.servingStartTicks);
    if (replacementSwitched) {
      // The child we spawned IS the serving tree: record it as its "listening
      // on" sniff would have (no servingSeq bump — not a lifecycle event).
      // Capture the cgroup oom_kill baseline here too: when /health answers
      // before stdout logs "listening on", onGatewayLaunch later hits its
      // idempotent early return and would otherwise leave oomKillAtLaunch null.
      state.servingRootPid = identity.rootPid;
      state.servingPid = identity.workerPid ?? identity.rootPid;
      state.servingWorkerVerified = identity.workerVerified === true;
      state.servingStartTicks = observedStartTicks;
      state.servingLaunchGeneration = nextGeneration;
      state.supervisionMode = "managed";
      state.gatewayLaunchedAt = normalizeLaunchTimestamp(pending.launchedAt);
      state.servingStartedAt = null;
      state.exitOomKillEvidence = null;
      state.oomKillAtLaunch = readOomKillCountSafe();
      state.gatewayPid = identity.rootPid;
      memoryMonitoredPid = identity.rootPid;
    } else {
      if (state.oomKillAtLaunch === null) {
        state.oomKillAtLaunch = readOomKillCountSafe();
      }
      if (state.servingStartTicks === null && observedStartTicks != null) {
        state.servingStartTicks = observedStartTicks;
      }
      if (state.gatewayLaunchedAt === null && pending.launchedAt != null) {
        state.gatewayLaunchedAt = normalizeLaunchTimestamp(pending.launchedAt);
      }
    }
    return true;
  };
  // A replacement that missed its ready budget: the port may still answer
  // (an incumbent's), but the gateway we asked for is not proven up.
  const markReplacementNotReady = () => {
    state.health = "unhealthy";
    state.degradedReason = kDegradedReasons.REPLACEMENT_NOT_READY;
  };
  // A pending replacement still inside its ready budget (pure: the deadline
  // read evaluatePendingReplacementDeadline would settle, without the write).
  const pendingReplacementStanding = () => {
    const pending = state.pendingReplacement;
    return !!pending && (pending.deadlineMs == null || Date.now() < pending.deadlineMs);
  };
  // Evaluated AFTER a tick's probe result has been applied, so identity
  // arriving on the deadline tick still wins. Any unresolved pending — observed
  // or not — past its ready budget is replacement_not_ready.
  const evaluatePendingReplacementDeadline = ({ onExpired = null } = {}) => {
    const pending = state.pendingReplacement;
    if (!pending || pending.deadlineMs == null || Date.now() < pending.deadlineMs) {
      return false;
    }
    failPendingReplacement(pending, "replacement_not_ready", {
      identityObserved: !!pending.identityObservedAt,
      readiness: state.readiness,
    });
    onExpired?.();
    return true;
  };
  // What every relaunch site shares once a NEW child is under way: a fresh
  // failure episode for the probe ladder. Lifecycle/health stay the caller's
  // (a crash relaunch keeps "crashed" until the child reports in or a probe
  // answers; the repair path sets running/unknown as it always did; medic and
  // config retry keep their deliberate "restarting").
  const markRelaunchRequested = () => {
    resetReadinessGeneration();
    state.startupConsecutiveHealthFailures = 0;
    state.degradedConsecutiveFailures = 0;
    // Our own child is under way: the external incumbent's cold-boot grace no
    // longer applies (a conflict exit re-arms it if that incumbent still holds).
    state.incumbentGraceUntilMs = null;
    state.incumbentGracePid = null;
    // A state-writer conflict is LATCHED across its own backoff relaunch: the
    // relaunched contender may re-exit outside the 60s startup window (lock
    // timeout wording) or hang on the lock until the pending deadline, and
    // neither Doctor nor a cold restart can release a writer's lock. Cleared
    // by a green probe, an adoption, or a non-conflict crash classification.
    if (!isTransientConflictKind(state.incumbentConflict?.kind)) {
      state.incumbentConflict = null;
    }
  };

  // The one relaunch primitive (diagram above). Never throws; `hold` is the
  // caller's lifecycle-lock release fn (or null), re-checked after every
  // await and handed to the spawn/cold-restart fence as shouldAbort.
  // { userVersion, agentUserVersions } | null — one bounded read per relaunch
  // request; a reader failure costs one log line, never the relaunch.
  const readStateDbForLaunch = async () => {
    if (typeof readStateDbVersions !== "function") return null;
    try {
      return normalizeStateDbVersions(await readStateDbVersions());
    } catch (error) {
      console.warn(
        `[watchdog] state DB schema read failed before relaunch: ${error?.message || error}`,
      );
      return null;
    }
  };

  const runVerifiedRelaunch = async ({
    source,
    correlationId = "",
    hold = null,
    intent = "relaunch_if_absent",
    isCurrent = () => true,
    signal = null,
  }) => {
    // Filled right before the launch request (below); both `requested` rows
    // carry it so the incidents timeline shows which schema each relaunch
    // ran against (#76 A2).
    let stateDb = null;
    const servingSeqAtStart = state.servingSeq;
    const finish = (verdict, extra = {}) => {
      console.log(`[watchdog] relaunch ${source} (${intent}): ${verdict}`);
      noteRepairVerdict(source, verdict);
      return { verdict, intent, ...extra };
    };
    const relaunchStillValid = () => holdStillValid(hold) && isCurrent();
    const leaseExpiredSkip = (extra = {}) => {
      const superseded = holdStillValid(hold) && !isCurrent();
      logEvent(
        "restart",
        source,
        "skipped",
        {
          reason: superseded ? "recovery_superseded" : "lease_expired",
          intent,
          expired: typeof hold?.isExpired === "function" ? hold.isExpired() : null,
          ...extra,
        },
        correlationId,
      );
      return finish(superseded ? kRestartVerdicts.LAUNCH_ABORTED : kRestartVerdicts.LEASE_EXPIRED);
    };
    if (!relaunchStillValid()) return leaseExpiredSkip();
    const pending = installPendingReplacement({ source, correlationId, intent });
    const shouldAbort = () => !relaunchStillValid();

    const applyLaunchOutcome = async (launch, { allowIncumbent }) => {
      const outcome = String(launch?.outcome || kGatewayLaunchOutcomes.LAUNCH_FAILED);
      // Our own synchronous launch notification can satisfy the recovery
      // record before this result arrives. Accept that matching identity;
      // a different successor must not inherit this stale launch's resets.
      const observedThisLaunch = isServingProcess(launch?.pid ?? launch?.child?.pid) ||
        (launch?.generation != null && launch.generation === state.servingLaunchGeneration);
      if (!isCurrent() && (state.stopRequested ||
        (state.servingSeq !== servingSeqAtStart && !observedThisLaunch))) {
        clearPendingReplacement(pending);
        return leaseExpiredSkip({ phase: "launch_result" });
      }
      if (outcome === kGatewayLaunchOutcomes.LAUNCH_REQUESTED) {
        if (isTransientConflictKind(source)) state.conflictRelaunchTimestamps.push(Date.now());
        armPendingReplacement(pending, {
          pid: launch.pid ?? launch.child?.pid ?? null,
          generation: launch.generation ?? null,
          launchedAt: launch.launchedAt ?? null,
        });
        markRelaunchRequested();
        logEvent(
          "restart",
          source,
          "requested",
          {
            pid: pending.launcherPid,
            generation: pending.generation,
            intent,
            ...(stateDb ? { stateDb } : {}),
          },
          correlationId,
        );
        return finish(kRestartVerdicts.REPLACEMENT_PENDING, {
          pid: pending.launcherPid,
          generation: pending.generation,
          coldRestart: false,
        });
      }
      if (
        outcome === kGatewayLaunchOutcomes.CHILD_RETAINED ||
        outcome === kGatewayLaunchOutcomes.INCUMBENT_PRESENT
      ) {
        if (intent === "replace") return replaceIncumbent(launch);
        if (outcome === kGatewayLaunchOutcomes.CHILD_RETAINED) {
          clearPendingReplacement(pending);
          logEvent(
            "restart",
            source,
            "skipped",
            {
              reason: "child_retained",
              pid: launch.pid ?? null,
              generation: launch.generation ?? null,
              intent,
            },
            correlationId,
          );
          return finish(kRestartVerdicts.CHILD_RETAINED, { pid: launch.pid ?? null });
        }
        return resolveIncumbentPresent(launch, { allowIncumbent });
      }
      clearPendingReplacement(pending);
      if (outcome === kGatewayLaunchOutcomes.LAUNCH_ABORTED) {
        if (launch.detail === "lease_expired") return leaseExpiredSkip({ detail: launch.detail });
        logEvent("restart", source, "failed", noChildDetails(), correlationId);
        return finish(kRestartVerdicts.LAUNCH_ABORTED, { detail: launch.detail ?? null });
      }
      logEvent(
        "restart",
        source,
        "failed",
        { error: String(launch?.error?.message || launch?.detail || "launch failed") },
        correlationId,
      );
      return finish(kRestartVerdicts.LAUNCH_FAILED, { error: launch?.error ?? null });
    };

    // relaunch_if_absent: the port answers and no child of ours is live.
    const resolveIncumbentPresent = async (launch, { allowIncumbent }) => {
      const healthy = await probeIncumbentHealthy();
      if (!relaunchStillValid()) {
        clearPendingReplacement(pending);
        return leaseExpiredSkip();
      }
      const identity = launch.serving && launch.serving.rootPid != null ? launch.serving : null;
      if (!healthy) {
        clearPendingReplacement(pending);
        state.lifecycle = "running";
        state.health = "degraded";
        state.degradedReason = kDegradedReasons.INCUMBENT_UNHEALTHY;
        if (!state.degradedSince) state.degradedSince = Date.now();
        // Someone ELSE's gateway holds the port and is not green yet: give it
        // a cold-boot budget before repair may stop it. Not for a port with no
        // identifiable owner, and not for the draining corpse of the process
        // that just exited — neither is a booting gateway to protect.
        const externalHolder =
          identity != null && identity.rootPid !== state.lastExitedGatewayPid;
        if (externalHolder) {
          state.incumbentGraceUntilMs = Date.now() + kGatewayRestartReadyTimeoutMs;
          state.incumbentGracePid = identity.rootPid;
        }
        openIncident("gateway_recovery");
        scheduleDegradedHealthCheck();
        logEvent(
          "restart",
          source,
          "skipped",
          { reason: "incumbent_unhealthy", pid: identity?.rootPid ?? null, intent },
          correlationId,
        );
        return finish(kRestartVerdicts.INCUMBENT_UNHEALTHY, {
          pid: identity?.rootPid ?? null,
        });
      }
      // A healthy answer from the process that just exited is a draining
      // corpse, not an incumbent: adopting it would wait out its drain and
      // one backoff cycle. Spawn alongside; the lock decides.
      const corpse =
        allowIncumbent &&
        identity != null &&
        state.lastExitedGatewayPid != null &&
        identity.rootPid === state.lastExitedGatewayPid;
      if (corpse) {
        const spawn = await requestLaunch({ reconcileIncumbent: false, shouldAbort });
        return applyLaunchOutcome(spawn, { allowIncumbent: false });
      }
      clearPendingReplacement(pending);
      adoptDiscoveredIdentity(identity ?? undefined);
      if (state.lifecycle !== "running") {
        // No discoverable identity: today's shape — the port answer alone
        // makes the gateway "running" with servingPid null. Its readiness is
        // unknown until a probe reads it (#87 R1: no inherited hold).
        state.lifecycle = "running";
        state.health = "unknown";
        resetReadinessGeneration();
        state.startupConsecutiveHealthFailures = 0;
        state.crashRecoveryActive = false;
        if (!state.uptimeStartedAt) state.uptimeStartedAt = Date.now();
        startBootstrapHealthChecks();
      }
      logEvent(
        "restart",
        source,
        "skipped",
        {
          reason: "incumbent_adopted",
          pid: identity?.rootPid ?? null,
          servingPid: state.servingPid ?? null,
          intent,
        },
        correlationId,
      );
      return finish(kRestartVerdicts.INCUMBENT_ADOPTED, { pid: identity?.rootPid ?? null });
    };

    // replace: the incumbent IS the problem — recycle it through the verified
    // cold-restart path (gateway stop → --force → ready wait → #59 verdict)
    // under the held lock, bracketed exactly like the memory mitigation.
    const replaceIncumbent = async (launch) => {
      if (typeof coldRestartGateway !== "function") {
        clearPendingReplacement(pending);
        logEvent(
          "restart",
          source,
          "failed",
          { reason: "cold_restart_unavailable", intent },
          correlationId,
        );
        return finish(kRestartVerdicts.REPLACEMENT_FAILED, {
          reason: "cold_restart_unavailable",
        });
      }
      // A replacement is for an UNHEALTHY incumbent. Doctor may have run for
      // minutes: the process answering now may have recovered, or be one the
      // operator started meanwhile. Re-probe before `gateway stop` — a healthy
      // incumbent is retained (our child) or adopted (external), never
      // cold-restarted by a repair. "Healthy" here is STABLE: every probe of
      // the run must answer (the ladder needed consecutive failures to get
      // here; a flapper that answers one probe in two is still the problem,
      // and retaining it would run doctor --fix every cycle without ever
      // replacing anything). The draining corpse of the process that just
      // exited is not an incumbent either.
      const identity =
        launch.serving && launch.serving.rootPid != null ? launch.serving : null;
      const corpse =
        identity != null &&
        state.lastExitedGatewayPid != null &&
        identity.rootPid === state.lastExitedGatewayPid;
      const healthyNow = !corpse && (await probeIncumbentStable());
      if (!relaunchStillValid()) {
        clearPendingReplacement(pending);
        return leaseExpiredSkip({ phase: "incumbent_probe" });
      }
      if (healthyNow) {
        clearPendingReplacement(pending);
        const retained = launch.outcome === kGatewayLaunchOutcomes.CHILD_RETAINED;
        const pid = retained ? (launch.pid ?? null) : (identity?.rootPid ?? null);
        if (!retained) adoptDiscoveredIdentity(identity ?? undefined);
        if (state.lifecycle !== "running") {
          state.lifecycle = "running";
          state.health = "unknown";
          resetReadinessGeneration();
          state.startupConsecutiveHealthFailures = 0;
          state.crashRecoveryActive = false;
          if (!state.uptimeStartedAt) state.uptimeStartedAt = Date.now();
          startBootstrapHealthChecks();
        }
        logEvent(
          "restart",
          source,
          "skipped",
          {
            reason: retained ? "child_retained" : "incumbent_adopted",
            recoveredBeforeReplace: true,
            // A healthy port whose owner /proc cannot name (zero or several
            // serving roots): kept — it answers — but nothing was adopted.
            identityAmbiguous: !retained && identity == null,
            pid,
            servingPid: state.servingPid ?? null,
            intent,
          },
          correlationId,
        );
        return finish(
          retained ? kRestartVerdicts.CHILD_RETAINED : kRestartVerdicts.INCUMBENT_ADOPTED,
          { pid, recovered: true },
        );
      }
      // The expected-restart window opens BEFORE the obligation is armed: the
      // handler supersedes any earlier pending (a route restart does the same
      // to ours), so it must not see the one we are about to install.
      onExpectedRestart({
        expiresAt: Date.now() + kGatewayRestartOperationBudgetMs,
      });
      armPendingReplacement(pending, { coldRestart: true });
      logEvent(
        "restart",
        source,
        "requested",
        {
          pid: null,
          generation: null,
          intent,
          coldRestart: true,
          incumbent: launch.outcome,
          incumbentPid: launch.pid ?? null,
          ...(stateDb ? { stateDb } : {}),
        },
        correlationId,
      );
      const attribution = { opId: crypto.randomUUID(), source: "watchdog:repair_replace", reason: `${source} ${intent}` };
      recordOperationEvent({
        kind: "gateway_restart",
        status: "started",
        details: { trigger: "repair", source, opId: attribution.opId, restartSource: attribution.source },
      });
      state.incumbentConflict = null;
      const incumbentPid = launch.pid ?? identity?.rootPid ?? null;
      try {
        await coldRestartGateway({ shouldAbort, ...attribution });
        recordOperationEvent({
          kind: "gateway_restart",
          status: "ok",
          details: { trigger: "repair", source, opId: attribution.opId, restartSource: attribution.source },
        });
        if (state.pendingReplacement === pending) {
          if (pending.generation == null) pending.generation = readLaunchGeneration();
          // The cold restart's own verdict (port released or pid replaced)
          // is the identity proof when its launch notification did not
          // reach us first.
          if (!pending.identityObservedAt) observePendingIdentity(pending);
        }
        onExpectedRestartSettled();
        return finish(kRestartVerdicts.REPLACEMENT_PENDING, {
          pid: pending.launcherPid,
          generation: pending.generation,
          coldRestart: true,
        });
      } catch (err) {
        onExpectedRestartSettled();
        const aborted = isCallerAbortError(err);
        // The stop ladder names which half failed (stop_refused / stop_failed
        // on a GatewayStopError, launch_failed / ready_timeout in evidence);
        // the ledger row carries that class as its reason.
        const reason = aborted
          ? "lease_expired"
          : String(err?.code || err?.evidence?.code || err?.reason || "cold_restart_failed");
        recordOperationEvent({
          kind: "gateway_restart",
          status: "failed",
          details: {
            trigger: "repair",
            source,
            opId: attribution.opId,
            restartSource: attribution.source,
            reason,
            error: String(err?.message || err).slice(0, 400),
          },
        });
        clearPendingReplacement(pending);
        if (aborted) return leaseExpiredSkip({ phase: "cold_restart" });
        logEvent(
          "restart",
          source,
          "failed",
          { reason, error: String(err?.message || err).slice(0, 400), intent },
          correlationId,
        );
        state.health = "unhealthy";
        return finish(kRestartVerdicts.REPLACEMENT_FAILED, { reason, pid: incumbentPid });
      }
    };

    // Request time: what the DBs say BEFORE the new child (which may migrate
    // them) is asked to start.
    try {
      stateDb = await readRecoveryDiscovery(readStateDbForLaunch,
        { signal, deadlineAt: hold?.expiresAt ?? Infinity });
    } catch {
      clearPendingReplacement(pending);
      if (!relaunchStillValid()) return leaseExpiredSkip({ phase: "launch_discovery" });
      logEvent("restart", source, "failed", {
        reason: "launch_discovery_timeout", intent,
      }, correlationId);
      return finish(kRestartVerdicts.LAUNCH_FAILED, { reason: "launch_discovery_timeout" });
    }
    if (!relaunchStillValid()) {
      clearPendingReplacement(pending);
      return leaseExpiredSkip({ phase: "launch_discovery" });
    }
    const launch = await requestLaunch({ reconcileIncumbent: true, shouldAbort });
    return applyLaunchOutcome(launch, { allowIncumbent: true });
  };
  // EX_CONFIG auto-retry (issue #21 bug 9): while latched, the health timer
  // keeps ticking but bails — instead of bailing blind, watch openclaw.json's
  // mtime. A distinct new mtime (operator edit, medic fix, boot restore)
  // clears the latch and relaunches ONCE; another exit 78 re-latches with the
  // new baseline, so this can never loop. A missing file reads as null =
  // "unchanged" until it reappears with a fresh mtime.
  const maybeRetryAfterConfigChange = () => {
    if (!state.configurationErrorActive) return false;
    if (state.operationInProgress) return false;
    let mtime = null;
    try {
      mtime = readConfigMtimeMs();
    } catch {
      return false;
    }
    if (mtime == null) return false;
    if (
      state.configErrorConfigMtimeMs != null &&
      mtime === state.configErrorConfigMtimeMs
    ) {
      return false;
    }
    if (
      state.configRetryLastMtimeMs != null &&
      mtime === state.configRetryLastMtimeMs
    ) {
      return false;
    }
    // Take the lifecycle lock BEFORE moving the mtime baseline: a retry that
    // skips because another operation holds the lock must stay armed for the
    // next tick (moving the baseline first would spend this edit's one
    // relaunch on a skip). One deduped skipped row per hold.
    const releaseLifecycleLock = gatewayLifecycleLock
      ? gatewayLifecycleLock.tryAcquire("config_retry")
      : null;
    if (gatewayLifecycleLock && !releaseLifecycleLock) {
      const holdId =
        gatewayLifecycleLock.getActiveOperation?.()?.holdId ?? null;
      const skipKey = `config_retry:${holdId ?? "queued"}`;
      if (configRetrySkipKey !== skipKey) {
        configRetrySkipKey = skipKey;
        logEvent("config_error", "config_changed", "skipped", {
          reason: "lifecycle_operation_in_progress",
          mtimeMs: mtime,
        });
      }
      return false;
    }
    configRetrySkipKey = null;
    state.configRetryLastMtimeMs = mtime;
    state.configurationErrorActive = false;
    state.lifecycle = "restarting";
    state.health = "unknown";
    logEvent("config_error", "config_changed", "retry", { mtimeMs: mtime });
    // Informational: the outcome notifies either way (running-again or a
    // fresh config-error latch). The outbox id is keyed to the LATCH episode
    // (the mtime captured when the error latched), not the edit — an
    // operator's editor autosaving during one latch produces one notice, not
    // one per save (adversarial review F3).
    void notify(
      [
        "🐺 *AlphaClaw Watchdog*",
        withViewLogsSuffix(
          "🟡 Config change detected — retrying gateway start",
        ),
      ].join("\n"),
      "",
      "recovery",
      {
        verbose: true,
        id: `config-retry-${state.configErrorConfigMtimeMs ?? "unlatched"}`,
      },
    );
    void (async () => {
      try {
        const relaunch = await runVerifiedRelaunch({
          source: "config_changed",
          hold: releaseLifecycleLock,
          intent: "relaunch_if_absent",
        });
        if (relaunch.verdict === kRestartVerdicts.LAUNCH_ABORTED) {
          // No child: the prelaunch hook aborted the relaunch (fail-closed,
          // not a config error — see noteLaunchAbortedByPrelaunchHook) or the
          // launch was cancelled; only the latter re-latches EX_CONFIG.
          const hookOutcome = prelaunchHookAbortedLaunch();
          if (hookOutcome) {
            noteLaunchAbortedByPrelaunchHook(hookOutcome, {
              source: "config_changed",
            });
            return;
          }
          latchConfigError();
          return;
        }
        if (
          relaunch.verdict === kRestartVerdicts.LAUNCH_FAILED ||
          relaunch.verdict === kRestartVerdicts.LEASE_EXPIRED
        ) {
          latchConfigError();
        }
      } finally {
        releaseLifecycleLock?.();
      }
    })();
    return true;
  };
  let activeIncidentKey = "";
  let sentIncidentNotifications = new Set();
  // Dedupe key of the last config-retry skip (one row per lock hold).
  let configRetrySkipKey = null;
  // Dedupe key of the last repair skip caused by an unresolved pending
  // replacement (one row per pending, per source).
  let lastRepairPendingSkipKey = null;
  // One `repair/skipped {incumbent_startup_grace}` row per grace budget.
  let lastIncumbentGraceSkipKey = null;
  // One `repair/skipped {auto_repair_paused}` row per automatic source per
  // pause, one `repair/skipped {repair_attempts_exhausted}` row per source
  // per count (Stage 3 B1.3 / F015).
  let lastPauseRepairSkipKey = null;
  let lastExhaustedRepairSkipKey = null;
  let lastDiskFullRepairSkipKey = null;
  let lastRepairLivenessSkipKey = null;
  let lastBoxLockRepairSkipKey = null;
  // The facts the last corroboration read (supportedSchema for the B3 notice).
  let lastCrashFacts = null;

  const openIncident = (incidentKey = "gateway") => {
    const normalizedKey = String(incidentKey || "gateway");
    if (activeIncidentKey === normalizedKey) return;
    activeIncidentKey = normalizedKey;
    sentIncidentNotifications = new Set();
  };

  const closeIncident = () => {
    activeIncidentKey = "";
    sentIncidentNotifications = new Set();
  };

  const computeDegradedRetryDelayMs = () =>
    Math.min(
      kWatchdogDegradedCheckIntervalMs *
        2 ** Math.min(degradedRetryAttempt, kDegradedRetryMaxExponent),
      kWatchdogDegradedCheckMaxIntervalMs,
    );

  // The one predicate for "the degraded-retry loop may arm (or keep) a
  // timer": degraded, running, and not under the config-error latch. Used by
  // scheduleDegradedHealthCheck's guard, the tick's stale-fire and re-arm
  // checks, and the degrade site's "will a retry be pending" promise.
  const canArmDegradedRetry = () =>
    state.health === "degraded" &&
    state.lifecycle === "running" &&
    !state.configurationErrorActive;

  // "The loop owns the cadence": a timer is armed OR a tick is mid-probe. The
  // two are distinct — another probe source (ok path, exit) can clear the
  // handle under an in-flight tick, and that tick still owns the cadence
  // until it settles.
  const isDegradedRetryLoopActive = () =>
    !!degradedHealthTimer || degradedRetryInFlight;

  // What a failed-probe row promises as "next retry in Ns". Inside the loop's
  // own tick the counter was already bumped at fire, so f(attempt) is the
  // delay the callback re-arms next. From any other source (a fresh
  // degradation, or a tcp_transition / health_timer failure landing while a
  // timer is armed) the pending retry is the armed timer, so report its
  // REMAINING time — on a fresh degradation that is exactly the delay just
  // armed.
  const nextDegradedRetryDelayMs = () =>
    degradedRetryInFlight
      ? computeDegradedRetryDelayMs()
      : Math.max(0, (degradedRetryDueAtMs ?? Date.now()) - Date.now());

  // Does NOT touch degradedRetryInFlight — the retry callback's finally owns it.
  const resetDegradedRetryBackoff = () => {
    degradedRetryAttempt = 0;
    degradedRetryDelayMs = null;
    degradedRetryDueAtMs = null;
  };

  const clearDegradedHealthCheckTimer = ({ resetBackoff = true } = {}) => {
    // Reset BEFORE the handle guard: mid-tick the ok path has already nulled
    // the handle while the counter still stands, and a clear landing there
    // (restart, exit, stop) must still end the episode.
    if (resetBackoff) resetDegradedRetryBackoff();
    if (!degradedHealthTimer) return;
    clearTimeout(degradedHealthTimer);
    degradedHealthTimer = null;
  };

  // Degraded-retry loop — one episode of exponential backoff:
  //
  //   healthy ──probe fails──▶ degraded   attempt=0, arm f(0)=5s
  //                              │ fires → attempt=1 → probe → still degraded → arm f(1)=10s
  //                              │ fires → attempt=2 → probe → arm f(2)=20s
  //                              │ fires → attempt=3 → probe → arm f(3)=30s   (cap)
  //                              └ fires → attempt=4 → probe → arm 30s …      (holds at cap)
  //
  //   f(n) = min(kWatchdogDegradedCheckIntervalMs · 2^min(n, kDegradedRetryMaxExponent),
  //              kWatchdogDegradedCheckMaxIntervalMs)   (the exponent guard never moves a
  //              real delay — 2s · 2^8 already clears the 120s cap ceiling)
  //
  //   Exits and resets:
  //     recovery         probe ok → clear({ resetBackoff: false }) → evaluateReadiness
  //                      (green /health + failing /readyz re-degrades and re-arms f(attempt) in
  //                      the SAME tick, keeping the counter; so does the X1 recovery hold when
  //                      /readyz errors while readiness is not_ready) → reset only if still
  //                      healthy. The advisory Doctor is DETACHED from the tick (#87 B2).
  //     launch / expected restart / gateway exit / start() / stop()
  //                      clearDegradedHealthCheckTimer() → clear + reset
  //     stale fire       callback wakes with health ≠ degraded or lifecycle ≠ running (repair
  //                      failure → "unhealthy", config medic → "unknown"): no probe, handle
  //                      nulled, reset. Re-degrading BEFORE the stale fire continues the armed
  //                      timer and its counter — same incident.
  //     skipped tick     runHealthCheck returned before probing (operation in progress, pending
  //                      exit classification, config latch): not a retry, so the fire-time
  //                      increment is undone and f(attempt) re-arms unchanged.
  //
  //   The handle stays non-null through a FAILING tick; a recovering tick (ok path) or an
  //   exit/restart from another source can null it mid-probe, which is why isDegradedRetryLoopActive
  //   also reads degradedRetryInFlight. That (handle OR in-flight) is what startTcpWatcher's
  //   fast_cadence gate and getStatus().degradedRetry read as "the loop owns the cadence".
  //
  //   Escalation (sustained-failure gate): every failing probe — startup or steady state —
  //   bumps degradedConsecutiveFailures (reset when /health answers). The loop's OWN ticks
  //   carry allowAutoRepair, so once the count reaches kWatchdogDegradedRepairThreshold
  //   (default 3 = first miss + f(0) + f(1), ~15s) the tick escalates to runRepair in-tick
  //   (doctor --fix → verified replacement; operationInProgress parks the other probe
  //   sources meanwhile) instead of waiting for the 120s health timer; below it the tick
  //   books repair/degraded_retry/skipped {awaiting_sustained_failure}. operation_end and
  //   repair_verify probes never escalate. Readiness-only degradation never counts.
  //
  //     degraded ──tick fails, n <  threshold──▶ skipped row, re-arm f(attempt)
  //              ──tick fails, n >= threshold──▶ runRepair (in-tick) → operation_end resync
  //              ──adopted serving pid proven dead──▶ crash/probe_death → restartAfterCrash
  //                                                   (crash-restart discipline, no Doctor)
  //              ──state-writer conflict holder──▶ backoff relaunch only (never Doctor)
  const scheduleDegradedHealthCheck = () => {
    if (degradedHealthTimer) return;
    if (!canArmDegradedRetry()) return;
    const delayMs = computeDegradedRetryDelayMs();
    degradedRetryDelayMs = delayMs;
    degradedRetryDueAtMs = Date.now() + delayMs;
    degradedHealthTimer = setTimeout(async () => {
      // Hold the handle through the tick: it doubles as "the degraded loop
      // owns the cadence" for the fast_cadence gate and for getStatus, and a
      // tick can run several seconds (the readiness path awaits /readyz, up
      // to its 5s timeout; the advisory Doctor is detached and never extends
      // the tick, #87 B2) — nulling before the await would open a hole. The
      // finally compares against THIS handle:
      // a mid-tick clear + re-arm from another probe source (a tcp_transition
      // recovery followed by this probe's own failure result) legitimately
      // arms a NEW timer whose handle must not be wiped.
      const armedHandle = degradedHealthTimer;
      if (!canArmDegradedRetry()) {
        degradedHealthTimer = null;
        resetDegradedRetryBackoff();
        return;
      }
      degradedRetryAttempt += 1;
      degradedRetryInFlight = true;
      // runHealthCheck bumps healthProbeSeq iff it actually probes — its
      // early returns (config-error latch, pending exit classification, an
      // operation in progress) all come before the bump. A tick that never
      // probed is not a retry: the finally un-counts it, so a long repair
      // cannot walk the counter to the cap without a single probe. The
      // increment stays at fire time so the degrade-site row inside a REAL
      // tick still sees f(attempt). A monotonic count (not the
      // lastHealthCheckAtMs timestamp) so two probes landing in the same
      // millisecond cannot be mistaken for a skipped tick.
      const seqBefore = healthProbeSeq;
      try {
        // The loop's own tick may escalate once the failure is sustained
        // (gate inside runHealthCheck) — that is what turns "first miss →
        // degraded" into "repair ~15s later" without the 120s timer.
        await runHealthCheck({
          source: "degraded_retry",
          allowAutoRepair: true,
        });
      } catch (err) {
        // A throw anywhere inside the probe must not skip the re-arm below —
        // an unhandled rejection here would silently end the loop.
        console.error(
          `[watchdog] degraded retry probe threw: ${err?.message || err}`,
        );
      } finally {
        degradedRetryInFlight = false;
        if (healthProbeSeq === seqBefore && degradedRetryAttempt > 0) {
          degradedRetryAttempt -= 1;
        }
        if (degradedHealthTimer === armedHandle) degradedHealthTimer = null;
      }
      if (canArmDegradedRetry()) {
        scheduleDegradedHealthCheck();
      }
    }, delayMs);
    if (typeof degradedHealthTimer.unref === "function")
      degradedHealthTimer.unref();
  };

  // WI-6.4 event hygiene: inside an expected-restart window the bootstrap
  // cadence probes every 5s and every failing probe used to write its own
  // identical `health_check ok {skipped, expectedRestartActive}` row — a
  // 10-minute operation lease could add 120 rows saying the same thing. Now
  // the FIRST row of a run of identical failures (same probe reason) is
  // logged as before, identical repeats are only counted in memory, and ONE
  // summary row lands on the transition (window closed, reason changed).
  // In-memory only: never a DB update on the probe path.
  let restartWindowSkipRun = null; // { reason, source, count, firstAtMs, lastAtMs }

  const flushRestartWindowSkipRun = () => {
    const run = restartWindowSkipRun;
    restartWindowSkipRun = null;
    if (!run || run.count <= 1) return;
    logEvent(
      "health_check",
      run.source,
      "ok",
      {
        reason: run.reason,
        skipped: true,
        expectedRestartActive: true,
        // Summary of the identical probes that followed the logged first row.
        repeatedProbes: run.count - 1,
        firstAt: new Date(run.firstAtMs).toISOString(),
        lastAt: new Date(run.lastAtMs).toISOString(),
      },
      createCorrelationId(),
    );
  };

  // Returns true when this failure is an identical repeat (already counted,
  // nothing to log); false when the caller must log it as the run's first row.
  const countRestartWindowSkip = ({ reason, source }) => {
    const key = String(reason || "");
    const now = Date.now();
    if (restartWindowSkipRun && restartWindowSkipRun.reason === key) {
      restartWindowSkipRun.count += 1;
      restartWindowSkipRun.lastAtMs = now;
      return true;
    }
    flushRestartWindowSkipRun();
    restartWindowSkipRun = { reason: key, source, count: 1, firstAtMs: now, lastAtMs: now };
    return false;
  };

  let expectedRestartOwner = null;
  const clearExpectedRestartWindow = () => {
    expectedRestartOwner = null;
    state.expectedRestartInProgress = false;
    state.expectedRestartUntilMs = 0;
    flushRestartWindowSkipRun();
  };

  const markExpectedRestartWindow = (durationMs = kExpectedRestartWindowMs) => {
    const safeDuration = Math.max(
      5000,
      Number(durationMs) || kExpectedRestartWindowMs,
    );
    // Never SHRINK an active window: the expected-exit event during a route
    // restart would otherwise replace the operation's lease with the 15s
    // default — 8x shorter than the 120s ready budget.
    state.expectedRestartInProgress = true;
    state.expectedRestartUntilMs = Math.max(
      state.expectedRestartUntilMs,
      Date.now() + safeDuration,
    );
  };

  // Live container resize (platform vertical scaling, no reboot): the health
  // tick piggybacks a cheap capacity re-read — machine-profile compares two
  // cgroup values, never the watchdog reading files itself. On a change the
  // profile refreshes, non-restart knobs re-apply, and the operator is told
  // which restart finishes the job. tryAcquire skip-if-busy: a retune must
  // never queue behind (or deadlock with) a running lifecycle operation — the
  // next tick retries.
  let resizeCheckInFlight = false;
  // Two-tick debounce ON THE VALUE, not a boolean: a transient cgroup read
  // failure (EMFILE under load) reads as a capacity change; two DIFFERENT
  // transient misreads must not confirm each other. The confirming tick has
  // to observe the SAME changed capacity the arming tick pinned — and a
  // degraded read (cgroup limit was readable, now isn't) never arms at all.
  let pendingResizeCapacity = null;
  const checkContainerResize = async () => {
    if (resizeCheckInFlight) return;
    try {
      const {
        getMachineProfile,
        readCurrentCapacity,
        capacityOf,
        sameCapacity,
      } = require("./machine-profile");
      const profile = getMachineProfile();
      const fresh = readCurrentCapacity();
      if (fresh.degraded && profile?.memory?.source !== "host") {
        // The memoized limit is cgroup-sourced but this read fell back to
        // host values — a transient failure, not a resize.
        pendingResizeCapacity = null;
        return;
      }
      if (sameCapacity(fresh, capacityOf(profile))) {
        pendingResizeCapacity = null;
        return;
      }
      if (
        !pendingResizeCapacity ||
        !sameCapacity(fresh, pendingResizeCapacity)
      ) {
        pendingResizeCapacity = fresh; // arm (or re-arm on a different reading)
        return;
      }
      pendingResizeCapacity = null;
    } catch {
      return;
    }
    resizeCheckInFlight = true;
    const releaseLifecycleLock = gatewayLifecycleLock
      ? gatewayLifecycleLock.tryAcquire("autotune_resize")
      : null;
    if (gatewayLifecycleLock && !releaseLifecycleLock) {
      resizeCheckInFlight = false;
      return;
    }
    try {
      const { applyResourceAutotune } = require("./autotune");
      await applyResourceAutotune({
        trigger: "resize",
        refreshProfile: true,
        deps: {
          emitWatchdogEvent: ({ eventType = "autotune", message } = {}) =>
            logEvent(eventType, "autotune", "info", { message }),
          notify: (message, opts) => void notify(message, "", "autotune", opts),
          markRestartRequired: (reason) => {
            try {
              const {
                writeRestartRequiredFlag,
              } = require("./restart-required-flag");
              writeRestartRequiredFlag({ reason, source: "autotune" });
            } catch {}
          },
          syncPromptFiles: doSyncPromptFiles || null,
        },
      });
    } catch (err) {
      console.error(`[watchdog] autotune resize retune failed: ${err.message}`);
    } finally {
      releaseLifecycleLock?.();
      resizeCheckInFlight = false;
    }
  };

  // ---------------------------------------------------------------------
  // Gateway memory monitor — RSS trend detection + opt-in pre-OOM mitigation.
  //
  //   60s tick ──▶ settings (fail-closed fallback: read error forces
  //      │         autoRestart OFF, detection keeps last state)
  //      │  disabled → idle "disabled" snapshot   no pid → "no_gateway"
  //      │  serving root's /proc start ticks ≠ recorded → pid REUSED by a
  //      │      stranger: "no_gateway", identity cleared, one
  //      │      serving_identity_lost row (never sample the reused pid)
  //      ▼
  //   readMemorySample(pid) ──▶ monitor.addSample ──▶ monitor.evaluate
  //      │      transitions: latched / escalated_critical / cleared
  //      ▼      (events + per-episode notification dedupe live HERE —
  //   mitigation gate            the detector stays pure)
  //      ├─ !effectiveAutoRestart or criticalEvalStreak < 2 ──▶ done
  //      ├─ operation / safe mode / crash recovery / expected restart ─▶ skip
  //      ├─ persisted rate brake (maxRestartsPerDay per 24h, spaced) ─▶ skip + one notice
  //      ├─ gatewayLifecycleLock.tryAcquire skip-if-busy ─▶ retry next tick
  //      ▼
  //   onExpectedRestart ─▶ restartGatewayColdStart() ─▶ settle in FINALLY
  //   (a failed restart settles the window immediately — the settle probe
  //   and normal crash machinery own recovery, never hidden as "expected")
  // ---------------------------------------------------------------------
  const memoryMonitor = createGatewayMemoryMonitor({
    config: memoryMonitorConfig,
  });
  const memoryAttribution = createMemoryAttribution();
  const containerPressureRecord = containerPressureRecordPath
    ? createContainerPressureRecord({ filePath: containerPressureRecordPath }) : null;
  let containerRestartChecked = false;
  const containerMemoryMonitor = createContainerPressureTracker({
    record: containerPressureRecord,
    logEvent: (...args) => logEvent(...args),
    createCorrelationId: () => createCorrelationId(),
    withViewLogsSuffix: (message) => withViewLogsSuffix(message),
    notifyOnce: (...args) => notifyMemoryOncePerEpisode(...args),
    forgetEpisode: (id) => memoryNotifiedKeys.delete(`${id}:container_critical`),
  });
  const diskSpaceTracker = diskSpace ? createDiskSpaceTracker({
    ...diskSpace,
    logEvent: (...args) => logEvent(...args),
    notify: (message, correlationId) => notify(message, correlationId, "disk"),
    withViewLogsSuffix: (message) => withViewLogsSuffix(message),
    createCorrelationId: () => createCorrelationId(),
  }) : null;
  let memoryDiagnosticStatusSeen = null;
  let memoryCgroupPressure = null; // the latest tick's cgroup PSI + events, for notices
  let memoryTimer = null;
  let snapshotSweepTimer = null;
  let memoryTickInFlight = false;
  let memoryIdleState = null; // "disabled" | "no_gateway" | null (monitor owns)
  let memoryTrendStateSeen = null;
  let memoryTrendSinceMs = null;
  let memoryLastGoodSettings = {
    enabled: true,
    autoRestart: false,
    effectiveAutoRestart: false,
    budgetMb: null,
    maxRestartsPerDay: kMemoryMitigationDefaultMaxPerWindow,
  };
  // What the last tick ACTUALLY enforced (includes the fail-closed override
  // on a broken settings read) — the status surface must never claim an
  // auto-restart that the enforcement path would refuse.
  let memoryEffectiveSettings = { ...memoryLastGoodSettings };
  // Per-episode notification dedupe (`${episodeId}:${kind}`), watchdog-owned:
  // notifyOncePerIncident's set resets on unrelated incident cycles and would
  // re-notify a live episode. Entries are dropped when their episode clears.
  const memoryNotifiedKeys = new Set();
  let memoryMitigationTimestamps = null; // lazy-loaded from the persisted brake
  let memoryMitigationLastFailureAtMs = 0; // in-memory anti-thrash cooldown
  // The last memory restart's trigger, watched for regrowth for an hour.
  let memoryMitigationRegrowthWatch = null;
  // Persisted beside the brake stamps: a restart that did not help pauses
  // memory restarts until untilMs, and for the episode it was found in.
  let memoryMitigationIneffective = null;
  let memoryBrakeEpisodeId = null;
  let memoryBoxLockDeferKey = null;
  // The memory tick's OWN pid tracking, nulled on a monitored exit: the OS
  // can reuse a pid before relaunch, and a foreign process's RSS must never
  // blend into the gateway's trend. Deliberately separate from
  // state.gatewayPid, which status/supervision surfaces keep across the
  // crash-relaunch window (an AlphaClaw-relaunched gateway is not "detached").
  let memoryMonitoredPid = null;

  const resolveMemoryMitigationStatePath = () =>
    memoryMitigationStatePath ||
    path.join(kOpenclawManagedDir, kMemoryMitigationStateFileName);

  const loadMemoryMitigationTimestamps = () => {
    if (memoryMitigationTimestamps) return memoryMitigationTimestamps;
    try {
      const parsed = JSON.parse(
        fs.readFileSync(resolveMemoryMitigationStatePath(), "utf8"),
      );
      // Sanitize, don't trust: the min-interval check reads the LAST entry,
      // so unsorted stamps under-brake; a future-dated stamp (clock rollback,
      // hand-edited file) would brake forever. Finite, not-future, sorted.
      const nowMs = Date.now();
      memoryMitigationTimestamps = Array.isArray(parsed?.restarts)
        ? parsed.restarts
            .filter((t) => Number.isFinite(t) && t <= nowMs)
            .sort((a, b) => a - b)
        : [];
      const ineffective = parsed?.ineffective;
      memoryMitigationIneffective = ineffective && Number.isFinite(ineffective.detectedAtMs) &&
        ineffective.detectedAtMs <= nowMs && Number.isFinite(ineffective.untilMs) &&
        ineffective.untilMs <= ineffective.detectedAtMs + kMemoryMitigationWindowMs
        ? ineffective : null;
    } catch {
      memoryMitigationTimestamps = [];
    }
    return memoryMitigationTimestamps;
  };

  // Ledger pattern: the in-memory copy keeps serving if the disk write fails.
  // Atomic (tmp + rename): the brake is enforcement state — a crash mid-write
  // must never leave a truncated file that parses as "no history" and
  // re-opens the 2-per-24h budget.
  const persistMemoryMitigationTimestamps = () => {
    try {
      const statePath = resolveMemoryMitigationStatePath();
      fs.mkdirSync(path.dirname(statePath), { recursive: true });
      const tmpPath = `${statePath}.tmp`;
      fs.writeFileSync(
        tmpPath,
        `${JSON.stringify({
          restarts: memoryMitigationTimestamps,
          ...(memoryMitigationIneffective ? { ineffective: memoryMitigationIneffective } : {}),
        })}\n`,
      );
      fs.renameSync(tmpPath, statePath);
    } catch {}
  };

  // The pause a restart that did not help put on memory restarts, or null:
  // 24 hours from the finding, plus the episode it first held back, to that
  // episode's end. `claim` records that episode.
  const activeMemoryMitigationIneffective = (nowMs, episodeId, { claim = false } = {}) => {
    loadMemoryMitigationTimestamps();
    const record = memoryMitigationIneffective;
    if (!record) return null;
    if (nowMs < record.untilMs) {
      if (claim && episodeId && !record.episodeId) {
        record.episodeId = episodeId;
        persistMemoryMitigationTimestamps();
      }
      return record;
    }
    return episodeId && record.episodeId === episodeId ? record : null;
  };

  const readMemorySettingsSafe = () => {
    try {
      const settings = readMemorySettings
        ? readMemorySettings()
        : require("./alphaclaw-config").readWatchdogMemorySettings({
            openclawDir: OPENCLAW_DIR,
          });
      if (settings && typeof settings === "object") {
        memoryLastGoodSettings = {
          enabled: settings.enabled === true,
          autoRestart: settings.autoRestart === true,
          effectiveAutoRestart: settings.effectiveAutoRestart === true,
          // Fast-leak profile (issue #56); the config reader already bounds
          // both, this only guards an injected/legacy settings shape.
          budgetMb:
            Number.isFinite(settings.budgetMb) && settings.budgetMb > 0
              ? settings.budgetMb
              : null,
          maxRestartsPerDay: resolveMemoryMitigationBrake(
            settings.maxRestartsPerDay,
          ).maxPerWindow,
        };
        memoryEffectiveSettings = memoryLastGoodSettings;
        return memoryLastGoodSettings;
      }
    } catch {}
    // Fail closed on the enforcement half only: detection keeps its last
    // known state, autoRestart is forced off until a clean read.
    memoryEffectiveSettings = {
      ...memoryLastGoodSettings,
      autoRestart: false,
      effectiveAutoRestart: false,
    };
    return memoryEffectiveSettings;
  };

  const readMemorySampleSafe = (pid) => {
    try {
      if (typeof readMemorySample === "function") {
        return readMemorySample(pid) || {};
      }
      // The worker basis needs the port holder proven from /proc for THIS
      // tree, never the `servingPid ?? pid` or first-child fallbacks.
      return readGatewayMemorySample({ rootPid: pid, workerPid: state.servingPid ?? pid,
        workerVerified: state.servingWorkerVerified && state.servingPid != null && state.servingRootPid === pid,
        rootSource: state.servingRootPid ? "serving_root" : "managed_root", stateDir: OPENCLAW_DIR });
    } catch {
      return {};
    }
  };

  // Cached-snapshot read for every consumer (resources payload, doctor
  // getter, incident close sample) — never recomputes. Idle states keep the
  // frozen lastEpisodeSummary visible (a post-crash close must still see the
  // episode that killed the predecessor).
  const getMemoryTrend = () => {
    if (memoryIdleState) {
      return {
        ...buildIdleMemoryTrendSnapshot(memoryIdleState),
        lastEpisodeSummary: memoryMonitor.getTrend().lastEpisodeSummary,
        container: containerMemoryMonitor.getSnapshot(),
      };
    }
    return { ...memoryMonitor.getTrend(), container: containerMemoryMonitor.getSnapshot() };
  };

  // The cap the next memory evaluation uses for this budget (the settings
  // PUT/GET report it beside the stored value) and the last one evaluated.
  const getMemoryCapPreview = (budgetMb) => {
    const trend = memoryMonitor.getTrend();
    return {
      ...memoryMonitor.previewCap(resolveMemoryBudgetBytes(budgetMb)),
      lastEvaluated: trend.evaluatedAt
        ? { effectiveCapMb: trend.effectiveCapMb, capSource: trend.capSource, evaluatedAt: trend.evaluatedAt }
        : null,
    };
  };

  const noteMemoryTrendState = (nextState) => {
    if (nextState !== memoryTrendStateSeen) {
      memoryTrendStateSeen = nextState;
      memoryTrendSinceMs = Date.now();
    }
  };

  const isNotificationAccepted = (result) =>
    result?.ok === true &&
    result?.delivered !== false &&
    result?.skipped !== true &&
    result?.suppressed !== true &&
    result?.expired !== true &&
    result?.held !== true;

  const isHighRiskMemoryWarning = (snapshot) => {
    const highBudgetPressure =
      Number.isFinite(snapshot?.pressureFraction) &&
      snapshot.pressureFraction >= kDefaultMonitorConfig.pressureFraction;
    const highContainerPressure =
      Number.isFinite(snapshot?.containerPressureFraction) &&
      snapshot.containerPressureFraction >= kDefaultMonitorConfig.pressureFraction;
    const highHeapPressure =
      snapshot?.heap?.status === "fresh" &&
      Number.isFinite(snapshot.heap.fraction) &&
      snapshot.heap.fraction >= kDefaultMonitorConfig.heapNearFraction;
    return highBudgetPressure || highContainerPressure || highHeapPressure;
  };

  // One message per episode (ALPH-22). The opening alert waits
  // memoryNoticeHoldMs: an episode that clears inside it never pages, and a
  // critical that clears inside it gets one combined "spiked and recovered"
  // message instead of a red alert. Tiers: one warning, one critical (a
  // restart or brake notice takes the critical slot), and one cleared
  // follow-up only when an opening alert was actually delivered.
  const memoryEpisodeNotices = new Map();
  const pendingMemoryOutbox = new Map(); // outboxId -> { episodeId, tier, kind, isVerbose }
  const retiredMemoryOutboxIds = new Set();
  const isRetiredMemoryOutboxId = (id) => retiredMemoryOutboxIds.has(id);
  const retirePendingMemoryNoticeIds = (ids) => {
    if (!ids || ids.size === 0) return;
    for (const id of ids) {
      pendingMemoryOutbox.delete(id);
      retiredMemoryOutboxIds.add(id);
      if (retiredMemoryOutboxIds.size > 200) {
        retiredMemoryOutboxIds.delete(retiredMemoryOutboxIds.values().next().value);
      }
    }
    try {
      notifier?.retire?.(isRetiredMemoryOutboxId);
    } catch {}
  };
  let unsubscribeNotifierSettled = null;
  if (typeof notifier?.onSettled === "function") {
    try {
      unsubscribeNotifierSettled = notifier.onSettled((outboxId, outcome) => {
        const tracked = pendingMemoryOutbox.get(outboxId);
        if (!tracked) return;
        pendingMemoryOutbox.delete(outboxId);
        const notice = memoryEpisodeNotices.get(tracked.episodeId);
        if (!notice) return;
        notice.pendingWarningIds.delete(outboxId);
        notice.pendingCriticalIds.delete(outboxId);
        if (notice.pendingVerboseWarningId === outboxId) {
          notice.pendingVerboseWarningId = null;
        }
        if (outcome === "delivered") {
          if (tracked.tier === "critical") notice.deliveredCritical = true;
          else notice.deliveredWarning = true;
          return;
        }
        if (outcome === "suppressed" && tracked.isVerbose && tracked.tier === "warning") {
          memoryNotifiedKeys.delete(`${tracked.episodeId || "none"}:${tracked.kind}`);
          notice.warningAccepted = false;
          notice.suppressedLowRiskWarning = true;
        }
      });
    } catch {}
  }

  const notifyMemoryOncePerEpisode = async (
    episodeId,
    kind,
    message,
    correlationId,
    opts = {},
  ) => {
    const key = `${episodeId || "none"}:${kind}`;
    if (memoryNotifiedKeys.has(key)) {
      return {
        ok: false,
        delivered: false,
        queued: false,
        accepted: false,
        skipped: true,
        reason: "memory_notification_already_sent",
      };
    }
    const notifyOpts =
      opts.id || kind === "mitigation"
        ? opts
        : { ...opts, id: `memory-${episodeId || "none"}-${kind}` };
    const result = await notify(message, correlationId, "memory", notifyOpts);
    const accepted = isNotificationAccepted(result);
    const queued =
      accepted &&
      result?.queued === true &&
      typeof result?.id === "string" &&
      typeof unsubscribeNotifierSettled === "function";
    const delivered = accepted && !queued;
    if (accepted) memoryNotifiedKeys.add(key);
    return {
      ...result,
      accepted,
      queued,
      delivered,
      outboxId: queued ? result.id : null,
      kind,
      isVerbose: opts.verbose === true,
      skipped: result?.skipped === true,
    };
  };
  const minutesText = (ms) => {
    const minutes = Math.max(1, Math.round((ms ?? 0) / 60_000));
    return `${minutes} minute${minutes === 1 ? "" : "s"}`;
  };
  const describeRestartStance = (snapshot) => {
    if (!memoryEffectiveSettings.effectiveAutoRestart) {
      return "Automatic restart is off, so the watchdog will not restart the gateway. Run Doctor for a diagnosis.";
    }
    if (snapshot.rssBasis !== "worker") {
      return "The gateway worker could not be identified, so the watchdog will not restart the gateway on this measurement. Run Doctor for a diagnosis.";
    }
    const ineffective = activeMemoryMitigationIneffective(Date.now(), snapshot.episodeId);
    if (ineffective) {
      return `Automatic memory restarts are paused until ${new Date(ineffective.untilMs).toISOString()}: the last one did not help (the new worker was back to ${ineffective.regrowthMb} MB within ${minutesText(ineffective.regrowthAfterMs)}). Run Doctor for a diagnosis.`;
    }
    if (!snapshot.restartAuthority && Number.isFinite(snapshot.budgetFloorHoldsAtMs)) {
      return `The worker is over the memory budget. If it stays there until ${new Date(snapshot.budgetFloorHoldsAtMs).toISOString()}, the watchdog will restart the gateway through the graceful drain.`;
    }
    if (!snapshot.restartAuthority) {
      const heap = snapshot.heap?.status === "fresh" && Number.isFinite(snapshot.heap.fraction)
        ? `the V8 heap is at ${Math.round(snapshot.heap.fraction * 100)}% of its limit` : "heap telemetry is unavailable";
      return `The watchdog will not restart the gateway: ${heap} and the worker is not filling the container, so a restart would not help. Run Doctor for a diagnosis.`;
    }
    return "If it keeps rising, the watchdog will restart the gateway through the graceful drain.";
  };
  const clearLiveMemoryEpisode = (episodeId) => {
    if (!episodeId) return;
    const notice = memoryEpisodeNotices.get(episodeId);
    memoryEpisodeNotices.delete(episodeId);
    if (notice?.pendingWarningIds?.size) {
      retirePendingMemoryNoticeIds(notice.pendingWarningIds);
      notice.pendingWarningIds.clear();
    }
    if (notice?.pendingCriticalIds?.size) {
      for (const id of notice.pendingCriticalIds) pendingMemoryOutbox.delete(id);
      notice.pendingCriticalIds.clear();
    }
    for (const key of [...memoryNotifiedKeys]) {
      if (key.startsWith(`${episodeId}:`)) memoryNotifiedKeys.delete(key);
    }
  };
  const openMemoryNotice = (t) => {
    if (!t.episodeId || memoryEpisodeNotices.has(t.episodeId)) return;
    memoryEpisodeNotices.set(t.episodeId, {
      openedAtMs: Date.now(),
      criticalAtMs: null,
      deliveredWarning: false,
      deliveredCritical: false,
      pendingWarningIds: new Set(),
      pendingCriticalIds: new Set(),
      pendingVerboseWarningId: null,
      warningAccepted: false,
      criticalAccepted: false,
      criticalAttempted: false,
      suppressedLowRiskWarning: false,
    });
  };
  const noteMemoryNoticeCritical = (t) => {
    openMemoryNotice(t);
    const notice = memoryEpisodeNotices.get(t.episodeId);
    if (notice && notice.criticalAtMs === null) notice.criticalAtMs = Date.now();
  };
  const recordMemoryNoticeOutcome = (episodeId, tier, outcome) => {
    const notice = memoryEpisodeNotices.get(episodeId);
    if (!notice || !outcome?.accepted) return;
    if (tier === "critical") {
      notice.criticalAccepted = true;
      if (outcome.delivered) {
        notice.deliveredCritical = true;
      } else if (outcome.outboxId) {
        notice.pendingCriticalIds.add(outcome.outboxId);
        pendingMemoryOutbox.set(outcome.outboxId, {
          episodeId,
          tier: "critical",
          kind: outcome.kind || "critical",
          isVerbose: false,
        });
      }
      return;
    }
    notice.warningAccepted = true;
    notice.suppressedLowRiskWarning = false;
    if (outcome.delivered) {
      notice.deliveredWarning = true;
    } else if (outcome.outboxId) {
      notice.pendingWarningIds.add(outcome.outboxId);
      if (outcome.isVerbose) notice.pendingVerboseWarningId = outcome.outboxId;
      pendingMemoryOutbox.set(outcome.outboxId, {
        episodeId,
        tier: "warning",
        kind: outcome.kind || "latched",
        isVerbose: outcome.isVerbose === true,
      });
    }
  };
  const flushMemoryNotices = async (snapshot, correlationId, { criticalClaimedThisTick = false } = {}) => {
    const notice = memoryEpisodeNotices.get(snapshot.episodeId);
    if (!notice || notice.deliveredCritical || notice.criticalAccepted || criticalClaimedThisTick || state.stopRequested) return;
    const nowMs = Date.now();
    const eta = formatMemoryEta(snapshot.projectedBudgetCrossingAt ?? snapshot.projectedExhaustionAt);
    const { budget } = describeRssBasis(snapshot.rssBasis);
    if (snapshot.state === "critical" && notice.criticalAtMs !== null && nowMs - notice.criticalAtMs >= memoryNoticeHoldMs) {
      notice.criticalAttempted = true;
      const outcome = await notifyMemoryOncePerEpisode(snapshot.episodeId, "critical", [
        "🐺 *AlphaClaw Watchdog*",
        withViewLogsSuffix(`🔴 Gateway memory critical${eta ? ` — projected ${budget} crossing ${eta}` : ""}`),
        "Trigger: `memory_leak`",
        buildMemoryStatsLine(snapshot),
        describeContainerPsi(memoryCgroupPressure),
        describeMemoryEvidence(snapshot.evidence),
        describeMemoryBudget(snapshot),
        describeRestartStance(snapshot),
      ].filter(Boolean).join("\n"), correlationId);
      recordMemoryNoticeOutcome(snapshot.episodeId, "critical", outcome);
      return;
    }
    if (nowMs - notice.openedAtMs >= memoryNoticeHoldMs &&
      (notice.criticalAtMs === null || snapshot.state !== "critical")) {
      const highRisk = isHighRiskMemoryWarning(snapshot);
      if (highRisk && !notice.deliveredWarning && notice.pendingVerboseWarningId) {
        const pendingId = notice.pendingVerboseWarningId;
        notice.pendingVerboseWarningId = null;
        notice.pendingWarningIds.delete(pendingId);
        retirePendingMemoryNoticeIds(new Set([pendingId]));
        memoryNotifiedKeys.delete(`${snapshot.episodeId || "none"}:latched`);
        notice.warningAccepted = false;
      }
      if (notice.deliveredWarning || notice.warningAccepted) return;
      if (!highRisk && notice.suppressedLowRiskWarning && !isVerboseEnabled()) return;
      const headline = eta
        ? `🟡 Gateway memory rising steadily — projected to cross its ${budget} ${eta}`
        : snapshot.capSource === "none"
          ? `🟡 Gateway memory rising steadily (no ${budget} known)`
          : "🟡 Gateway memory rising steadily";
      const warningId = highRisk
        ? `memory-${snapshot.episodeId || "none"}-latched-high`
        : `memory-${snapshot.episodeId || "none"}-latched`;
      const outcome = await notifyMemoryOncePerEpisode(snapshot.episodeId, "latched", [
        "🐺 *AlphaClaw Watchdog*",
        withViewLogsSuffix(headline),
        "Trigger: `memory_growth_trend`",
        buildMemoryStatsLine(snapshot),
        describeContainerPsi(memoryCgroupPressure),
        describeMemoryEvidence(snapshot.evidence),
        describeMemoryBudget(snapshot),
        "Run a Drift Doctor scan for a guided diagnosis — the finding card lands on the next scan.",
      ].filter(Boolean).join("\n"), correlationId, { verbose: !highRisk, id: warningId });
      if (outcome.accepted) {
        recordMemoryNoticeOutcome(snapshot.episodeId, "warning", outcome);
      } else if (outcome.skipped && !highRisk) {
        notice.suppressedLowRiskWarning = true;
      }
    }
  };
  const closeMemoryNotice = async (t, correlationId) => {
    const notice = memoryEpisodeNotices.get(t.episodeId);
    memoryEpisodeNotices.delete(t.episodeId);
    if (!notice || state.stopRequested) return;
    // Retire any still-pending trend warning so a stale "rising steadily"
    // notice cannot deliver after recovery; never retire critical, mitigation,
    // or brake notices (a restart or pause still happened and must be seen).
    if (notice.pendingWarningIds.size > 0) {
      retirePendingMemoryNoticeIds(notice.pendingWarningIds);
      notice.pendingWarningIds.clear();
    }
    if (notice.pendingCriticalIds.size > 0) {
      for (const id of notice.pendingCriticalIds) pendingMemoryOutbox.delete(id);
      notice.pendingCriticalIds.clear();
    }
    const restarts = t.mitigationCount ? ` The watchdog restarted the gateway ${t.mitigationCount} time${t.mitigationCount === 1 ? "" : "s"} during it.` : "";
    const nowStats = `Now:\n${buildMemoryStatsLine({ ...t, evidence: t.sampleEvidence ?? t.evidence })}`;
    if (notice.deliveredWarning || notice.deliveredCritical) {
      const trigger = notice.criticalAtMs !== null ? "memory_leak" : "memory_growth_trend";
      await notify([
        "🐺 *AlphaClaw Watchdog*",
        withViewLogsSuffix("✅ Gateway memory back to normal"),
        `Trigger: \`${trigger}\``,
        `The episode lasted ${minutesText(t.durationMs)} and peaked at ${t.peakRssMb ?? "?"} MB${notice.criticalAtMs !== null ? ", reaching critical" : ""}.${restarts}`,
        nowStats,
      ].join("\n"), correlationId, "memory", {
        verbose: true,
        id: `memory-${t.episodeId || "none"}-cleared`,
      });
      return;
    }
    if (notice.criticalAtMs === null || notice.criticalAttempted) return;
    await notify([
      "🐺 *AlphaClaw Watchdog*",
      withViewLogsSuffix("🟡 Gateway memory spiked and recovered"),
      "Trigger: `memory_leak`",
      `Memory reached critical for ${minutesText(Date.now() - notice.criticalAtMs)} (peak ${t.peakRssMb ?? "?"} MB) and cleared on its own after ${minutesText(t.durationMs)}.${restarts || " The watchdog took no action."}`,
      nowStats,
      "Run Doctor if it keeps happening; the evidence is in the watchdog's memory events.",
    ].join("\n"), correlationId, "memory", {
      verbose: true,
      id: `memory-${t.episodeId || "none"}-spiked_recovered`,
    });
  };

  const handleMemoryTransitions = async (transitions, correlationId) => {
    for (const t of transitions) {
      // A shutdown drain mid-loop (each iteration awaits a notify) must not
      // keep emitting events/notifications for a watchdog that is stopping.
      if (state.stopRequested) return;
      if (t.type === "latched") {
        logEvent(
          "memory",
          "memory-monitor",
          "warning",
          {
            kind: "leak_suspected",
            via: t.via,
            episodeId: t.episodeId,
            rssMb: t.rssMb,
            slopeMbPerHour: t.slopeMbPerHour,
            effectiveCapMb: t.effectiveCapMb,
            capSource: t.capSource,
            projectedExhaustionAt: t.projectedExhaustionAt,
            evidence: projectMemoryEvidence(t.evidence),
            pressureSource: t.pressureSource,
            rssBasis: t.rssBasis ?? null,
            memoryMb: t.memoryMb ?? null,
            memoryMeasure: t.memoryMeasure ?? null,
            heap: t.heap ?? null,
            criticalGates: t.criticalGates ?? null,
            capPhysicalMb: t.capPhysicalMb ?? null,
            capFraction: t.capFraction ?? null,
            expectedSizeMb: t.expectedSizeMb ?? null,
          },
          correlationId,
        );
        openMemoryNotice(t);
      } else if (t.type === "escalated_critical") {
        logEvent(
          "memory",
          "memory-monitor",
          "warning",
          {
            kind: "leak_critical",
            episodeId: t.episodeId,
            rssMb: t.rssMb,
            effectiveCapMb: t.effectiveCapMb,
            projectedExhaustionAt: t.projectedExhaustionAt,
            evidence: projectMemoryEvidence(t.evidence),
            capSource: t.capSource,
            pressureSource: t.pressureSource,
            rssBasis: t.rssBasis ?? null,
            memoryMb: t.memoryMb ?? null,
            memoryMeasure: t.memoryMeasure ?? null,
            heap: t.heap ?? null,
            criticalGates: t.criticalGates ?? null,
            capPhysicalMb: t.capPhysicalMb ?? null,
            capFraction: t.capFraction ?? null,
            expectedSizeMb: t.expectedSizeMb ?? null,
          },
          correlationId,
        );
        noteMemoryNoticeCritical(t);
      } else if (t.type === "cleared") {
        logEvent(
          "memory",
          "memory-monitor",
          "info",
          {
            kind: "leak_cleared",
            episodeId: t.episodeId,
            durationMs: t.durationMs,
            peakRssMb: t.peakRssMb,
            mitigationCount: t.mitigationCount,
          },
          correlationId,
        );
        await closeMemoryNotice(t, correlationId);
        for (const key of [...memoryNotifiedKeys]) {
          if (key.startsWith(`${t.episodeId}:`)) memoryNotifiedKeys.delete(key);
        }
      }
    }
  };

  // Every veto the enforcement path honors, in ONE place: checked before the
  // brake AND re-checked after the awaited notify (red team: a shutdown
  // drain, safe-mode latch, fresh crash, or disarm PUT landing during that
  // multi-second window must still stop the restart).
  const memoryMitigationVetoReason = (settings) => {
    if (state.stopRequested) return "watchdog_stopping";
    if (!settings.effectiveAutoRestart) return "auto_restart_off";
    if (
      state.operationInProgress ||
      state.safeMode ||
      state.crashRecoveryActive ||
      state.expectedRestartInProgress
    ) {
      return "busy_state";
    }
    return null;
  };

  // A notification can outlive the sample that authorized it. Revalidate
  // the authoritative measurement times at admission and after the await;
  // a latched critical verdict alone never authorizes a delayed restart.
  const memoryMitigationEvidenceIsFresh = (snapshot, cgroupAtMs) => {
    const nowMs = Date.now();
    const maxAgeMs = memoryMonitorConfig?.maxSampleAgeMs ??
      kDefaultMonitorConfig.maxSampleAgeMs;
    const withinAge = (atMs) => Number.isFinite(atMs) && atMs <= nowMs &&
      nowMs - atMs <= maxAgeMs;
    return withinAge(Date.parse(snapshot.sampledAt || "")) &&
      (snapshot.pressureSource !== "container" || withinAge(cgroupAtMs));
  };

  const reportMemoryMitigationBrake = async (
    snapshot, brake, restartsInWindow, correlationId, { recheck = false } = {},
  ) => {
    if (memoryBrakeEpisodeId !== snapshot.episodeId) {
      memoryBrakeEpisodeId = snapshot.episodeId;
      logEvent("memory", "memory-monitor", "warning", {
        kind: "mitigation_skipped",
        reason: "rate_brake",
        episodeId: snapshot.episodeId,
        restartsInWindow,
        maxRestartsPerDay: brake.maxPerWindow,
        minIntervalMs: brake.minIntervalMs,
        ...(recheck ? { recheck: true } : {}),
      }, correlationId);
    }
    // The brake notice takes the episode's critical slot (ALPH-22) once
    // delivered. It never advises a manual restart: that is the harmful step
    // the brake exists to stop repeating.
    const brakeNotice = memoryEpisodeNotices.get(snapshot.episodeId);
    if (brakeNotice) brakeNotice.criticalAttempted = true;
    const stamps = loadMemoryMitigationTimestamps();
    const resumeAtMs = stamps.length >= brake.maxPerWindow
      ? stamps[stamps.length - brake.maxPerWindow] + kMemoryMitigationWindowMs
      : (stamps.at(-1) ?? Date.now()) + brake.minIntervalMs;
    const brakeOutcome = await notifyMemoryOncePerEpisode(snapshot.episodeId, "brake", [
      "🐺 *AlphaClaw Watchdog*",
      withViewLogsSuffix("🔴 Gateway memory critical — automatic restart is paused"),
      "Trigger: `memory_leak`",
      buildMemoryStatsLine(snapshot),
      describeContainerPsi(memoryCgroupPressure),
      `Why: the watchdog already restarted the gateway ${restartsInWindow} time${restartsInWindow === 1 ? "" : "s"} for memory in the last 24 hours (limit ${brake.maxPerWindow}, at least ${Math.round(brake.minIntervalMs / 60000)} minutes apart), so it will not restart it again before ${new Date(resumeAtMs).toISOString()}. Restarting more often would interrupt agent turns without fixing the growth.`,
      "Run Doctor for a diagnosis; the evidence is in the watchdog's memory events.",
    ].filter(Boolean).join("\n"), correlationId);
    recordMemoryNoticeOutcome(snapshot.episodeId, "critical", brakeOutcome);
  };

  const maybeRunMemoryMitigation = async (
    snapshot,
    settings,
    correlationId,
    { freshEvidence = true, cgroupAtMs = null, cgroupUsedBytes = null, containerLimitBytes = null } = {},
  ) => {
    if (
      snapshot.state !== "critical" ||
      snapshot.criticalEvalStreak < kMemoryMitigationCriticalEvals
    ) {
      return;
    }
    if (typeof coldRestartGateway !== "function") return;
    // A restart is evidence-backed or it doesn't happen: a held verdict from
    // a read-miss tick (detector doctrine: "a read-miss tick would otherwise
    // confirm itself") detects, but never enforces.
    if (!freshEvidence || !memoryMitigationEvidenceIsFresh(snapshot, cgroupAtMs)) return;
    // Auto-restart off: record once per episode what it would have done, so
    // an operator can judge the policy before arming it. No notification.
    if (!settings.effectiveAutoRestart && snapshot.rssBasis === "worker" && snapshot.restartAuthority) {
      const key = `${snapshot.episodeId || "none"}:restart_would_have_run`;
      if (!memoryNotifiedKeys.has(key)) {
        memoryNotifiedKeys.add(key);
        logEvent("memory", "memory-monitor", "info", {
          kind: "restart_would_have_run", episodeId: snapshot.episodeId, restartAuthority: snapshot.restartAuthority,
          rssMb: snapshot.rssMb, memoryMb: snapshot.memoryMb ?? null, memoryMeasure: snapshot.memoryMeasure ?? null,
          groupRssMb: snapshot.groupRssMb ?? null, slopeMbPerHour: snapshot.slopeMbPerHour,
          effectiveCapMb: snapshot.effectiveCapMb, capSource: snapshot.capSource,
          pressureFraction: snapshot.pressureFraction, containerPressureFraction: snapshot.containerPressureFraction ?? null,
          heap: snapshot.heap ?? null, criticalGates: snapshot.criticalGates ?? null,
          evidence: projectMemoryEvidence(snapshot.evidence),
        }, correlationId);
      }
    }
    if (memoryMitigationVetoReason(settings) !== null) return;
    // A restart can only fix the gateway worker. Without a verified worker
    // the verdict measured the whole group (tool children included), so it
    // alerts but never restarts (ALPH-17). A worker-basis critical restarts
    // only with a restart authority (ALPH-22): the V8 heap near its limit,
    // the worker itself filling the container, or the operator's budget.
    if (snapshot.rssBasis === "worker" && !snapshot.restartAuthority) {
      const key = `${snapshot.episodeId || "none"}:mitigation_not_warranted`;
      if (!Number.isFinite(snapshot.budgetFloorHoldsAtMs) && !memoryNotifiedKeys.has(key)) {
        memoryNotifiedKeys.add(key);
        logEvent("memory", "memory-monitor", "info", {
          kind: "mitigation_skipped", reason: "not_near_limit",
          episodeId: snapshot.episodeId, memoryMb: snapshot.memoryMb, heap: snapshot.heap ?? null,
          containerPressureFraction: snapshot.containerPressureFraction ?? null,
        }, correlationId);
      }
      return;
    }
    if (snapshot.rssBasis !== "worker") {
      const key = `${snapshot.episodeId || "none"}:mitigation_unattributed`;
      if (!memoryNotifiedKeys.has(key)) {
        memoryNotifiedKeys.add(key);
        logEvent("memory", "memory-monitor", "warning", {
          kind: "mitigation_skipped", reason: "worker_unverified",
          episodeId: snapshot.episodeId, rssBasis: snapshot.rssBasis ?? null, rssMb: snapshot.rssMb,
        }, correlationId);
      }
      return;
    }
    const now = Date.now();
    const ineffective = activeMemoryMitigationIneffective(now, snapshot.episodeId, { claim: true });
    if (ineffective) {
      const key = `${snapshot.episodeId || "none"}:mitigation_ineffective`;
      if (!memoryNotifiedKeys.has(key)) {
        memoryNotifiedKeys.add(key);
        logEvent("memory", "memory-monitor", "info", {
          kind: "mitigation_skipped", reason: "restart_ineffective", episodeId: snapshot.episodeId,
          pausedUntil: new Date(ineffective.untilMs).toISOString(), ineffectiveOpId: ineffective.opId ?? null,
        }, correlationId);
      }
      return;
    }
    if (
      memoryMitigationLastFailureAtMs &&
      now - memoryMitigationLastFailureAtMs < kMemoryMitigationFailureCooldownMs
    ) {
      return; // failed-restart anti-thrash cooldown, never the 24h budget
    }
    const stamps = loadMemoryMitigationTimestamps().filter(
      (t) => now - t < kMemoryMitigationWindowMs,
    );
    memoryMitigationTimestamps = stamps;
    const brake = resolveMemoryMitigationBrake(settings.maxRestartsPerDay);
    const braked =
      stamps.length >= brake.maxPerWindow ||
      (stamps.length > 0 &&
        now - stamps[stamps.length - 1] < brake.minIntervalMs);
    if (braked) {
      await reportMemoryMitigationBrake(snapshot, brake, stamps.length, correlationId);
      return true;
    }
    memoryBrakeEpisodeId = null;
    // Another operator holds the box lock (box-lock.js): defer without a
    // notice or a restart row, one event per holder; the next tick retries.
    const boxHolder = await getBoxLock().readBusyHolder();
    if (boxHolder) {
      const deferKey = `${snapshot.episodeId || "none"}:${boxHolder.started_at || "unknown"}`;
      if (memoryBoxLockDeferKey !== deferKey) {
        memoryBoxLockDeferKey = deferKey;
        logEvent("memory", "memory-monitor", "warning", { kind: "mitigation_skipped", reason: "box_locked", episodeId: snapshot.episodeId, holder: boxHolder }, correlationId);
      }
      return;
    }
    const releaseLifecycleLock = gatewayLifecycleLock
      ? gatewayLifecycleLock.tryAcquire("memory_mitigation", {
          // Restart-class hold: the full cold start (preflight + stop + the
          // configurable ready wait) must fit inside the lease, or a
          // force-release mid-restart lets a competing launch land.
          leaseMs: kGatewayRestartOperationBudgetMs,
        })
      : null;
    // Skip-if-busy, never queue: the next tick retries.
    if (gatewayLifecycleLock && !releaseLifecycleLock) return;
    const refundBrakeStamp = () => {
      memoryMitigationTimestamps = memoryMitigationTimestamps.filter(
        (t) => t !== now,
      );
      persistMemoryMitigationTimestamps();
    };
    // EVERYTHING after a successful acquire runs under this try/finally: a
    // throwing notifier or event sink between acquire and restart must never
    // leave the lifecycle lock held forever (it gates all gateway lifecycle
    // work). Settle is guarded — never clear an expected-restart window this
    // path didn't arm.
    let expectedRestartArmed = false;
    // Drain budget from time to exhaustion (ALPH-17): decided now, then
    // re-derived from a fresh sample right before the ask spawns, never later
    // than the exhaustion time fixed here.
    const mb = (value) => Number.isFinite(value) ? value * 1024 * 1024 : null;
    const slopeBytesPerMs = Number.isFinite(snapshot.slopeMbPerHour)
      ? mb(snapshot.slopeMbPerHour) / 3_600_000 : null;
    const freshHeap = (heap) => heap?.status === "fresh" ? heap : null;
    const decidedHeap = freshHeap(snapshot.heap);
    const decidedBudget = resolveMemoryDrainBudget({
      nowMs: now, rssBytes: mb(snapshot.memoryMb ?? snapshot.rssMb), capBytes: mb(snapshot.effectiveCapMb),
      slopeBytesPerMs, cgroupUsedBytes, containerLimitBytes,
      heapUsedBytes: mb(decidedHeap?.usedMb), heapLimitBytes: mb(decidedHeap?.limitMb),
    });
    const exhaustionDeadlineAtMs = decidedBudget.etaMs === null ? null : now + decidedBudget.etaMs;
    const attribution = { opId: crypto.randomUUID(), source: "watchdog:memory_mitigation",
      reason: `episode ${snapshot.episodeId || "none"}` };
    let askBudget = null;
    const resolveAskBudget = () => {
      const fresh = readMemorySampleSafe(memoryMonitoredPid);
      const freshRss = fresh.rssBasis === "worker" && Number.isFinite(fresh.rssBytes) && fresh.rssBytes > 0
        ? fresh.workerPrivateBytes ?? fresh.rssBytes : mb(snapshot.memoryMb ?? snapshot.rssMb);
      const askHeap = freshHeap(fresh.heap);
      askBudget = resolveMemoryDrainBudget({
        nowMs: Date.now(), rssBytes: freshRss, capBytes: mb(snapshot.effectiveCapMb), slopeBytesPerMs,
        cgroupUsedBytes: fresh.cgroupUsedBytes ?? null, containerLimitBytes: fresh.containerLimitBytes ?? null,
        heapUsedBytes: askHeap?.usedBytes ?? mb(decidedHeap?.usedMb), heapLimitBytes: askHeap?.limitBytes ?? mb(decidedHeap?.limitMb),
        exhaustionDeadlineAtMs,
      });
      return askBudget;
    };
    try {
      memoryMitigationTimestamps.push(now);
      persistMemoryMitigationTimestamps();
      logEvent(
        "memory",
        "memory-monitor",
        "warning",
        {
          kind: "mitigation_restart",
          episodeId: snapshot.episodeId,
          restartAuthority: snapshot.restartAuthority ?? null,
          rssMb: snapshot.rssMb,
          effectiveCapMb: snapshot.effectiveCapMb,
          drainBudget: decidedBudget,
          opId: attribution.opId,
        },
        correlationId,
      );
      const mitigationNotice = await notifyMemoryOncePerEpisode(
        snapshot.episodeId,
        "mitigation",
        [
          "🐺 *AlphaClaw Watchdog*",
          withViewLogsSuffix(
            "🟡 Restarting gateway before it runs out of memory",
          ),
          "Trigger: `memory_leak`",
          buildMemoryStatsLine(snapshot),
          describeDrainBudget(decidedBudget),
        ].join("\n"),
        correlationId,
      );
      // TOCTOU re-check: the notify above can take seconds. Re-read the
      // gates (fresh settings read too — a disarm PUT counts) and refund the
      // brake stamp on veto: no restart happened, the budget wasn't spent.
      const freshSettings = readMemorySettingsSafe();
      const vetoReason = memoryMitigationVetoReason(freshSettings) ??
        (memoryMitigationEvidenceIsFresh(snapshot, cgroupAtMs) ? null : "stale_memory_evidence");
      if (vetoReason !== null) {
        refundBrakeStamp();
        // Refund the notification dedupe too: the message announced a
        // restart that never happened — the retry that restarts must notify.
        memoryNotifiedKeys.delete(
          `${snapshot.episodeId || "none"}:mitigation`,
        );
        logEvent(
          "memory",
          "memory-monitor",
          "warning",
          {
            kind: "mitigation_skipped",
            reason: vetoReason,
            episodeId: snapshot.episodeId,
          },
          correlationId,
        );
        return;
      }
      // Same TOCTOU window for the brake: an operator who LOWERED
      // maxRestartsPerDay during the notify await must not be honored one
      // restart late. Re-derive against the stamps that predate this attempt.
      const freshBrake = resolveMemoryMitigationBrake(
        freshSettings.maxRestartsPerDay,
      );
      const priorStamps = memoryMitigationTimestamps.filter((t) => t !== now);
      const rebraked =
        priorStamps.length >= freshBrake.maxPerWindow ||
        (priorStamps.length > 0 &&
          now - priorStamps[priorStamps.length - 1] < freshBrake.minIntervalMs);
      if (rebraked) {
        refundBrakeStamp();
        memoryNotifiedKeys.delete(
          `${snapshot.episodeId || "none"}:mitigation`,
        );
        await reportMemoryMitigationBrake(snapshot, freshBrake, priorStamps.length,
          correlationId, { recheck: true });
        return true;
      }
      memoryMonitor.noteMitigation();
      const activeNotice = memoryEpisodeNotices.get(snapshot.episodeId);
      if (activeNotice) activeNotice.criticalAttempted = true;
      recordMemoryNoticeOutcome(snapshot.episodeId, "critical", mitigationNotice);
      recordOperationEvent({
        kind: "gateway_restart",
        status: "started",
        details: {
          trigger: "memory_mitigation",
          episodeId: snapshot.episodeId,
          opId: attribution.opId,
          restartSource: attribution.source,
        },
      });
      onExpectedRestart({
        // Suppression must cover the whole operation budget (which tracks the
        // configurable ready wait), not the fixed default lease — a mitigation
        // restart still legitimately waiting must not be re-classified.
        expiresAt: Date.now() + kGatewayRestartOperationBudgetMs,
      });
      expectedRestartArmed = true;
      try {
        // Same lease fence as the repair path: a hold force-released mid-stop
        // must not spawn `gateway --force` into the successor's operation.
        const priorRootPid = memoryMonitoredPid;
        await coldRestartGateway({
          shouldAbort: () => !holdStillValid(releaseLifecycleLock),
          ladder: { askGraceMs: resolveAskBudget },
          ...attribution,
        });
        memoryMitigationRegrowthWatch = {
          restartedAtMs: Date.now(), priorRootPid, opId: attribution.opId, episodeId: snapshot.episodeId,
          restartAuthority: snapshot.restartAuthority ?? null,
          measure: snapshot.memoryMeasure === "private" ? "private" : "rss",
          triggerMb: snapshot.memoryMb ?? snapshot.rssMb, triggerRssMb: snapshot.rssMb,
          triggerHeapUsedMb: snapshot.heap?.status === "fresh" ? snapshot.heap.usedMb ?? null : null,
          streaks: {},
        };
        recordOperationEvent({
          kind: "gateway_restart",
          status: "ok",
          details: {
            trigger: "memory_mitigation",
            opId: attribution.opId,
            restartSource: attribution.source,
            drainBudget: askBudget ?? decidedBudget,
            ...(holdStillValid(releaseLifecycleLock) ? {} : { leaseExpiredAfterRestart: true }),
          },
        });
        return true;
      } catch (err) {
        // Another operator holds the box lock (box-lock.js): nothing was
        // stopped and nothing failed. Refund the stamp, skip the failure
        // cooldown and the failure notice; the next tick retries.
        if (isBoxLockError(err)) {
          refundBrakeStamp();
          logEvent(
            "memory",
            "memory-monitor",
            "warning",
            { kind: "mitigation_skipped", reason: err.code, episodeId: snapshot.episodeId, holder: err.holder ?? null, opId: attribution.opId },
            correlationId,
          );
          recordOperationEvent({
            kind: "gateway_restart",
            status: "skipped",
            details: { trigger: "memory_mitigation", opId: attribution.opId, restartSource: attribution.source, reason: err.code },
          });
          return;
        }
        // Refund the budget stamp — a failed restart mitigated nothing, and
        // two transient failures must not disable protection for 24h. The
        // shorter failure cooldown (above) owns anti-thrash instead. A stop
        // the ladder refused or could not complete (gateway.js
        // GatewayStopError: the OLD, leaking gateway is still on the port)
        // arrives as a throw with its class in `code` and takes exactly this
        // path — the restart never happened — with that class named on the
        // record and the notification.
        const abortedByLease = isCallerAbortError(err);
        const reason = abortedByLease
          ? "lease_expired"
          : typeof err?.code === "string" && err.code
            ? err.code
            : typeof err?.evidence?.code === "string" && err.evidence.code
              ? err.evidence.code
              : null;
        refundBrakeStamp();
        memoryMitigationLastFailureAtMs = now;
        logEvent(
          "memory",
          "memory-monitor",
          "failed",
          {
            kind: "mitigation_restart_failed",
            episodeId: snapshot.episodeId,
            message: String(err?.message || err),
            ...(reason ? { reason } : {}),
          },
          correlationId,
        );
        recordOperationEvent({
          kind: "gateway_restart",
          status: "failed",
          details: {
            trigger: "memory_mitigation",
            opId: attribution.opId,
            restartSource: attribution.source,
            drainBudget: askBudget ?? decidedBudget,
            error: String(err?.message || err).slice(0, 400),
            ...(reason ? { reason } : {}),
          },
        });
        await notify(
          [
            "🐺 *AlphaClaw Watchdog*",
            withViewLogsSuffix("🔴 Pre-OOM gateway restart failed"),
            "Trigger: `memory_leak`",
            ...(reason
              ? [
                  `Reason: \`${reason}\``,
                  abortedByLease
                    ? "The mitigation lost its lifecycle-lock lease before the new gateway was up, so it stood down for the operation that took over; the growth was not mitigated — it will be re-evaluated on the next tick."
                    : reason === "stop_refused" || reason === "stop_failed"
                      ? "The previous gateway is still running, so the growth was not mitigated; the watchdog re-evaluates on the next tick. Run Doctor for a diagnosis."
                      : "The old gateway stopped but the new one did not come up ready; the watchdog's relaunch ladder owns it from here.",
                ]
              : []),
          ].join("\n"),
          correlationId,
          "crash",
        );
        return true;
      }
    } catch (err) {
      // An unexpected throw before the restart attempt (notifier, event
      // sink): the budget wasn't spent on anything — refund and rethrow to
      // the tick's own catch.
      refundBrakeStamp();
      throw err;
    } finally {
      // Settle when armed (mitigation success = restart resolved AND the
      // settle probe confirms healthy; a FAILED restart must never stay
      // hidden inside an expected-restart window). Release ALWAYS.
      if (expectedRestartArmed) onExpectedRestartSettled();
      releaseLifecycleLock?.();
    }
  };

  // After a memory restart: is the new worker back where the old one was?
  // Compares like with like (private memory to private memory, else RSS to
  // RSS; for a heap-authority restart, also heap to heap) on fresh samples
  // of a new gateway process only.
  const checkMemoryMitigationRegrowth = async (sample, pid, nowMs) => {
    const watch = memoryMitigationRegrowthWatch;
    if (!watch) return;
    const sinceMs = nowMs - watch.restartedAtMs;
    if (sinceMs > kMemoryMitigationRegrowthWindowMs) {
      memoryMitigationRegrowthWatch = null;
      logEvent("memory", "memory-monitor", "info", {
        kind: "mitigation_outcome", outcome: "held", episodeId: watch.episodeId, opId: watch.opId,
        triggerMb: watch.triggerMb, windowMs: kMemoryMitigationRegrowthWindowMs,
      }, createCorrelationId());
      return;
    }
    if (pid === watch.priorRootPid || sample.rssBasis !== "worker" || (sample.sampleStatus ?? "fresh") !== "fresh" ||
      !Number.isFinite(sample.rssBytes) || sample.rssBytes <= 0) return;
    // Each measure keeps its own streak and counts an observation once: the
    // PSS sampler and the heap telemetry repeat a cached reading across
    // ticks, and one transient reading must not confirm itself.
    const privateAtMs = sample.process?.pss?.workerAtMs;
    const privateNow = watch.measure === "private" && Number.isFinite(sample.workerPrivateBytes) &&
      sample.workerPrivateBytes > 0 && Number.isFinite(privateAtMs);
    const memory = privateNow
      ? { measure: "private", atMs: privateAtMs, mb: Math.round(sample.workerPrivateBytes / kMb), triggerMb: watch.triggerMb }
      : { measure: "rss", atMs: sample.atMs ?? nowMs, mb: Math.round(sample.rssBytes / kMb), triggerMb: watch.triggerRssMb };
    const heap = watch.restartAuthority === "heap_near_limit" && sample.heap?.status === "fresh" &&
      Number.isFinite(sample.heap.usedBytes) && Number.isFinite(sample.heap.atMs)
      ? { measure: "heap", atMs: sample.heap.atMs, mb: Math.round(sample.heap.usedBytes / kMb), triggerMb: watch.triggerHeapUsedMb }
      : null;
    const confirmed = [memory, heap].filter(Boolean).find((reading) => {
      const streak = watch.streaks[reading.measure] ?? { hits: 0, atMs: null };
      if (streak.atMs !== null && reading.atMs <= streak.atMs) return false;
      const regrew = Number.isFinite(reading.triggerMb) && reading.mb >= reading.triggerMb * kMemoryMitigationRegrowthFraction;
      watch.streaks[reading.measure] = { hits: regrew ? streak.hits + 1 : 0, atMs: reading.atMs };
      return watch.streaks[reading.measure].hits >= kMemoryMitigationRegrowthConfirmSamples;
    });
    if (!confirmed) return;
    const measure = confirmed.measure === "heap" ? memory.measure : confirmed.measure;
    const nowMb = memory.mb;
    const triggerMb = memory.triggerMb;
    const heapRegrew = confirmed.measure === "heap";
    const heapUsedMb = heap?.mb ?? null;
    memoryMitigationRegrowthWatch = null;
    loadMemoryMitigationTimestamps();
    memoryMitigationIneffective = {
      detectedAtMs: nowMs, untilMs: nowMs + kMemoryMitigationWindowMs, opId: watch.opId,
      restartedAtMs: watch.restartedAtMs, regrowthAfterMs: sinceMs, measure,
      triggerMb, regrowthMb: nowMb, heapUsedMb, triggerHeapUsedMb: watch.triggerHeapUsedMb,
      restartAuthority: watch.restartAuthority, episodeId: memoryMonitor.getTrend().episodeId ?? null,
    };
    persistMemoryMitigationTimestamps();
    const correlationId = createCorrelationId();
    logEvent("memory", "memory-monitor", "warning", {
      kind: "mitigation_ineffective", ...memoryMitigationIneffective,
      restartedAt: new Date(watch.restartedAtMs).toISOString(),
      pausedUntil: new Date(memoryMitigationIneffective.untilMs).toISOString(),
    }, correlationId);
    const label = measure === "private" ? "private memory" : "RSS";
    await notify([
      "🐺 *AlphaClaw Watchdog*",
      withViewLogsSuffix("🟡 The memory restart did not help"),
      "Trigger: `memory_leak`",
      `The watchdog restarted the gateway at ${new Date(watch.restartedAtMs).toISOString()} with the worker at ${triggerMb} MB ${label}${watch.restartAuthority === "heap_near_limit" && Number.isFinite(watch.triggerHeapUsedMb) ? ` (V8 heap ${watch.triggerHeapUsedMb} MB)` : ""}. The new worker was back to ${nowMb} MB ${label}${heapRegrew ? ` (V8 heap ${heapUsedMb} MB)` : ""} within ${minutesText(sinceMs)}.`,
      describeContainerPsi(memoryCgroupPressure),
      `Automatic memory restarts are paused until ${new Date(memoryMitigationIneffective.untilMs).toISOString()}: another restart would interrupt agent turns without lowering memory.`,
      "Run Doctor for a diagnosis; the evidence is in the watchdog's memory events.",
    ].filter(Boolean).join("\n"), correlationId, "memory");
  };

  const checkMemoryTrend = async () => {
    if (memoryTickInFlight) return;
    // A stopping watchdog must not start new detection work (stop() clears
    // the interval, but a straggler invocation can still be in flight).
    if (state.stopRequested) return;
    memoryTickInFlight = true;
    try {
      const settings = readMemorySettingsSafe();
      if (!settings.enabled) {
        // Transition edge only: freeze any live episode (honest reason) and
        // drop the sample buffers, so a later re-enable starts detection
        // from scratch instead of advancing a stale critical episode straight
        // into the mitigation gate off one fresh sample.
        if (memoryIdleState !== "disabled") {
          try {
            const liveEpisodeId = memoryMonitor.getTrend().episodeId;
            memoryMonitor.noteDetectionDisabled(Date.now());
            clearLiveMemoryEpisode(liveEpisodeId);
          } catch {}
        }
        memoryIdleState = "disabled";
        memoryAttribution.reset();
        containerMemoryMonitor.disable(Date.now());
        noteMemoryTrendState("disabled");
        return;
      }
      const pid = memoryMonitoredPid;
      // Check identity before any process read; container sampling continues
      // with a null root after exit or PID reuse.
      const hasGateway = !!pid && !servingIdentityLost(pid);
      const sample = readMemorySampleSafe(hasGateway ? pid : null);
      memoryCgroupPressure = sample.cgroupPressure ?? null;
      const nowMs = Date.now();
      if (!hasGateway) {
        containerMemoryMonitor.sample(sample, nowMs);
        memoryAttribution.reset();
        memoryIdleState = "no_gateway";
        noteMemoryTrendState("no_gateway");
        return;
      }
      memoryIdleState = null;
      let evidence = null;
      // Attribution is advisory. A sampler/parser fault must never skip the
      // independent RSS detector or turn off an already-armed protection.
      try {
        memoryAttribution.addSample({ process: sample.process, telemetry: sample.telemetry });
        evidence = projectMemoryEvidence({ process: sample.process, telemetry: sample.telemetry,
          attribution: memoryAttribution.evaluate(nowMs) });
        if (sample.process) {
          const key = [evidence.process?.status, evidence.telemetry.status, evidence.process?.pss?.status].join(":");
          if (key !== memoryDiagnosticStatusSeen) {
            memoryDiagnosticStatusSeen = key;
            logEvent("memory", "memory-monitor", "info", {
              kind: "diagnostic_availability", processStatus: evidence.process?.status,
              telemetryStatus: evidence.telemetry.status, pssStatus: evidence.process?.pss?.status,
            }, createCorrelationId());
          }
        }
      } catch {}
      // After attribution, so a container alert can say whether tool
      // children, not the gateway worker, are what grew.
      containerMemoryMonitor.sample(sample, nowMs, evidence);
      memoryMonitor.addSample({
        atMs: sample.atMs ?? nowMs,
        pid,
        identityToken: sample.identityToken,
        rssBasis: sample.rssBasis ?? "group",
        groupRssBytes: sample.groupRssBytes ?? null,
        sampleStatus: sample.sampleStatus ?? "fresh",
        cgroupAtMs: sample.cgroupAtMs ?? nowMs,
        evidence,
        rssBytes: sample.rssBytes ?? null,
        workerPrivateBytes: sample.workerPrivateBytes ?? null,
        heap: sample.heap ? {
          ...sample.heap,
          floorsRising: evidence?.attribution?.causes?.includes("possible_heap_retention") === true,
        } : null,
        cgroupUsedBytes: sample.cgroupUsedBytes ?? null,
        cgroupUsageBasis: sample.cgroupUsageBasis ?? null,
        containerLimitBytes: sample.containerLimitBytes ?? null,
        activeHeapMb: sample.activeHeapMb ?? null,
        hostTotalBytes: sample.hostTotalBytes ?? null,
        budgetBytes: resolveMemoryBudgetBytes(settings.budgetMb),
      });
      const { snapshot, transitions } = memoryMonitor.evaluate(nowMs);
      noteMemoryTrendState(snapshot.state);
      await checkMemoryMitigationRegrowth(sample, pid, nowMs);
      const correlationId = transitions.length ? createCorrelationId() : "";
      if (transitions.length) {
        await handleMemoryTransitions(transitions, correlationId);
      }
      const criticalClaimedThisTick = Boolean(await maybeRunMemoryMitigation(
        snapshot,
        settings,
        correlationId || createCorrelationId(),
        // Same MISS predicate the monitor's addSample uses (0/NaN included):
        // the held critical verdict keeps detecting, but enforcement demands
        // this tick's own evidence.
        {
          cgroupAtMs: sample.cgroupAtMs ?? nowMs,
          cgroupUsedBytes: sample.cgroupUsedBytes ?? null,
          containerLimitBytes: sample.containerLimitBytes ?? null,
          freshEvidence:
            Number.isFinite(sample.rssBytes) && sample.rssBytes > 0 &&
            snapshot.sampleStatus === "fresh" &&
            (sample.sampleStatus == null || sample.sampleStatus === "fresh"),
        },
      ));
      // Episodes that ended without a clear (gateway exit, basis change)
      // drop their pending notice and retire any still-pending trend warning;
      // the live one may be due its alert.
      for (const episodeId of [...memoryEpisodeNotices.keys()]) {
        if (episodeId !== snapshot.episodeId) clearLiveMemoryEpisode(episodeId);
      }
      await flushMemoryNotices(snapshot, correlationId || createCorrelationId(), { criticalClaimedThisTick });
    } catch (err) {
      // A tick throw must never kill the interval.
      console.error(`[watchdog] memory trend check failed: ${err.message}`);
    } finally {
      memoryTickInFlight = false;
    }
  };

  const trackedMemoryCheck = () => scheduleRegistry.track("watchdog.memory", checkMemoryTrend);
  const startMemoryMonitor = () => {
    if (memoryTimer) return;
    scheduleRegistry.define("watchdog.memory", {
      title: "Gateway memory sample",
      schedule: `every ${Math.round(memorySampleIntervalMs / 1000)} s`,
      intervalMs: memorySampleIntervalMs,
    });
    scheduleRegistry.setActive("watchdog.memory", true);
    memoryTimer = setInterval(() => {
      void trackedMemoryCheck();
    }, memorySampleIntervalMs);
    if (typeof memoryTimer.unref === "function") memoryTimer.unref();
    // Immediate first tick: setInterval's first fire is a full interval out,
    // which would leave status.memory claiming "no_gateway" for up to 60s
    // after start() even with a live pid.
    void trackedMemoryCheck();
  };

  const stopMemoryMonitor = () => {
    if (memoryTimer) {
      clearInterval(memoryTimer);
      memoryTimer = null;
    }
    scheduleRegistry.setActive("watchdog.memory", false);
  };

  const startSnapshotSweep = () => {
    if (!sweepSnapshotCopies || snapshotSweepTimer) return;
    scheduleRegistry.define("watchdog.snapshot_sweep", {
      title: "Sweep of OpenClaw's abandoned SQLite snapshot copies and retention of backups and update captures",
      schedule: `every ${Math.round(snapshotSweepIntervalMs / 60000)} min`,
      intervalMs: snapshotSweepIntervalMs,
    });
    scheduleRegistry.setActive("watchdog.snapshot_sweep", true);
    snapshotSweepTimer = setInterval(() => {
      if (state.operationInProgress) {
        scheduleRegistry.started("watchdog.snapshot_sweep");
        scheduleRegistry.finished("watchdog.snapshot_sweep", { outcome: "skipped", detail: "an operation was running" });
        return;
      }
      try {
        scheduleRegistry.track("watchdog.snapshot_sweep", () => sweepSnapshotCopies(), (result) => (
          Number.isFinite(result?.removed) ? {
            outcome: "ok",
            detail: `removed ${result.removed} of ${result.candidates}` +
              (Number.isFinite(result.retention?.removed) ? `; retention removed ${result.retention.removed} of ${result.retention.due} due` : ""),
          } : null
        ));
      } catch (err) {
        console.error(`[watchdog] snapshot sweep failed: ${err.message}`);
      }
    }, snapshotSweepIntervalMs);
    if (typeof snapshotSweepTimer.unref === "function") snapshotSweepTimer.unref();
  };

  const stopSnapshotSweep = () => {
    if (!snapshotSweepTimer) return;
    clearInterval(snapshotSweepTimer);
    snapshotSweepTimer = null;
    scheduleRegistry.setActive("watchdog.snapshot_sweep", false);
  };

  const startRegularHealthChecks = () => {
    if (healthTimer) return;
    scheduleRegistry.define("watchdog.health", {
      title: "Gateway health and readiness check",
      schedule: `every ${Math.round(kWatchdogCheckIntervalMs / 1000)} s`,
      intervalMs: kWatchdogCheckIntervalMs,
    });
    scheduleRegistry.setActive("watchdog.health", true);
    healthTimer = setInterval(() => {
      void scheduleRegistry.track("watchdog.health", () => runHealthCheck(), (healthy) => ({ outcome: healthy ? "healthy" : "unhealthy" }));
      void checkContainerResize();
    }, kWatchdogCheckIntervalMs);
    if (typeof healthTimer.unref === "function") healthTimer.unref();
  };

  const startBootstrapHealthChecks = () => {
    if (bootstrapHealthTimer) return;
    const runBootstrapCheck = async () => {
      const healthy = await runHealthCheck();
      // Bootstrap checks are only for the "initializing" phase. As soon as we
      // either become healthy or transition into any non-unknown state
      // (degraded/unhealthy/etc.), stop 5s polling and fall back to normal
      // interval checks to avoid noisy health-check spam. A transitional
      // readiness (starting/draining, #87 A3) keeps the 5s cadence: the port
      // answers but the gateway has not finished coming up, and this loop is
      // what closes a crash incident within 5s of `started`. So does a green
      // /health over a transitional HOLD after a liveness flap (#87 F1: the
      // axis reads unknown, the transitional clock survived, /readyz cannot
      // be read) — the recheck shot is a no-op while this loop runs, so the
      // loop carries the cadence itself. Terminates by the transitional
      // budget (X2) at the latest; a failed /health hands the cadence to the
      // degraded ladder.
      const transitionalCadence =
        isReadinessTransitional() || (Boolean(healthy) && consumedTransitionalNotReady());
      if (!transitionalCadence && (healthy || state.health !== "unknown")) {
        if (bootstrapHealthTimer) {
          clearTimeout(bootstrapHealthTimer);
          bootstrapHealthTimer = null;
        }
        startRegularHealthChecks();
        return;
      }
      bootstrapHealthTimer = setTimeout(() => {
        void runBootstrapCheck();
      }, kBootstrapHealthCheckMs);
      if (typeof bootstrapHealthTimer.unref === "function") {
        bootstrapHealthTimer.unref();
      }
      // The loop owns the 5s cadence: a transitional recheck the FIRST probe
      // armed (it ran before this handle existed) would double the probes.
      clearTransitionalRecheck();
    };
    void runBootstrapCheck();
  };

  const trimCrashWindow = () => {
    const threshold = Date.now() - kWatchdogCrashLoopWindowMs;
    state.crashTimestamps = state.crashTimestamps.filter(
      (ts) => ts >= threshold,
    );
  };


  const logEvent = (
    eventType,
    source,
    status,
    details = null,
    correlationId = "",
  ) => {
    try {
      insertWatchdogEvent({
        eventType,
        source,
        status,
        details,
        correlationId,
      });
    } catch (err) {
      console.error(`[watchdog] failed to log event: ${err.message}`);
    }
  };

  // opts.verbose tags informational notices (suppressed in "Important only"
  // mode — classification rules in notification-policy.js). Suppressions log
  // a `skipped` event row, never a spurious `failed`.
  //
  // Incident-class notifications carry the rescue-session link (when one is
  // already running — a cold spawn takes ~15-30s, so the open notification
  // typically goes out without it and no follow-up is sent; escalation and
  // outcome notifications are the realistic carriers).
  const kRescueLineEventTypes = new Set([
    "crash",
    "crash_loop",
    "health_check",
    "config_error",
    "safe_mode",
  ]);

  // While a version mismatch is latched every notice carries the line (#76
  // A4) — right after the house header when the message has one, so the
  // header stays first; prepended otherwise.
  const kNoticeHeader = "🐺 *AlphaClaw Watchdog*";
  const withVersionMismatchLine = (message) => {
    const line = versionMismatchLine();
    if (!line) return message;
    const text = String(message ?? "");
    if (text.startsWith(`${kNoticeHeader}\n`)) {
      return `${kNoticeHeader}\n${line}\n${text.slice(kNoticeHeader.length + 1)}`;
    }
    if (text === kNoticeHeader) return `${kNoticeHeader}\n${line}`;
    return `${line}\n${text}`;
  };

  const notify = async (
    message,
    correlationId = "",
    eventType = "info",
    opts = {},
  ) => {
    const { verbose = false, audit = false, id, operationId } = opts;
    // Honor both operator toggles consistently (fail-open on policy error;
    // audit-class notices remain exempt per notification-policy.js).
    let policyVerdict = { ok: true };
    try {
      policyVerdict = shouldSendNotification({ verbose, audit }) || { ok: true };
    } catch {
      policyVerdict = { ok: true };
    }
    if (!policyVerdict.ok) {
      return { ok: false, skipped: true, reason: policyVerdict.reason };
    }
    if (!notifier?.notify) return { ok: false, reason: "notifier_unavailable" };
    let outgoing = withVersionMismatchLine(message);
    if (
      typeof getRescueSessionLine === "function" &&
      kRescueLineEventTypes.has(eventType)
    ) {
      try {
        const line = getRescueSessionLine();
        if (line) outgoing = `${message}\n${line}`;
      } catch {}
    }
    // Forward the WHOLE delivery envelope: dropping id/operationId here cost
    // the resize-path autotune notices their outbox dedupe ids (pre-landing
    // review, multi-specialist finding).
    const delivered = await notifier.notify(outgoing, {
      eventType,
      verbose,
      audit,
      ...(id ? { id } : {}),
      ...(operationId ? { operationId } : {}),
    });
    // A notifier that resolves to a non-object (undefined, a bare boolean)
    // is a failed delivery — never a TypeError on the probe path (#87 RT3).
    const result =
      delivered && typeof delivered === "object"
        ? delivered
        : { ok: false, reason: "notifier_invalid_result" };
    logEvent(
      "notification",
      "watchdog",
      result.ok ? "ok" : result.skipped ? "skipped" : "failed",
      result,
      correlationId,
    );
    return result;
  };

  const notifyOncePerIncident = async (
    notificationKey,
    message,
    correlationId = "",
    eventType = "info",
    opts = {},
  ) => {
    const key = String(notificationKey || "").trim();
    if (!key) return notify(message, correlationId, eventType, opts);
    if (sentIncidentNotifications.has(key)) {
      return {
        ok: false,
        skipped: true,
        reason: "incident_notification_already_sent",
      };
    }
    const result = await notify(message, correlationId, eventType, opts);
    if (result?.ok || result?.skipped) {
      sentIncidentNotifications.add(key);
    }
    return result;
  };

  const getWatchdogSetupUrl = () => {
    try {
      const base =
        typeof resolveSetupUrl === "function"
          ? String(resolveSetupUrl() || "")
          : "";
      if (base) return `${base.replace(/\/+$/, "")}/#/watchdog`;
      const fallbackPort =
        Number.parseInt(String(process.env.PORT || "3000"), 10) || 3000;
      return `http://localhost:${fallbackPort}/#/watchdog`;
    } catch {
      return "";
    }
  };

  const withViewLogsSuffix = (line) => {
    const setupUrl = getWatchdogSetupUrl();
    if (!setupUrl) return line;
    return `${line} - [View logs](${setupUrl})`;
  };



  const notifyAutoRepairOutcome = async ({
    source,
    correlationId,
    ok,
    verifiedHealthy = null,
    attempts = 0,
  }) => {
    if (source === "manual") return;
    openIncident("gateway_recovery");
    const title = ok
      ? verifiedHealthy
        ? "🟢 Auto-repair complete, gateway healthy"
        : "🟡 Auto-repair started, awaiting health check"
      : "🔴 Auto-repair failed";
    const notificationKey = ok
      ? verifiedHealthy
        ? "auto_repair_complete"
        : "auto_repair_awaiting_health"
      : "auto_repair_failed";
    await notifyOncePerIncident(
      notificationKey,
      [
        "🐺 *AlphaClaw Watchdog*",
        withViewLogsSuffix(title),
        `Trigger: ${asInlineCode(source)}`,
        ...(attempts > 0 ? [`Attempt count: ${attempts}`] : []),
      ].join("\n"),
      correlationId,
      ok && verifiedHealthy ? "recovery" : "crash",
    );
  };

  const getSettings = () => ({
    autoRepair: state.autoRepair,
    notificationsEnabled: !isNotificationsDisabled(),
    notificationsVerbose: isVerboseEnabled(),
  });

  const probeGatewayHealth = async () => {
    const healthUrl = String(resolveGatewayHealthUrl() || "").trim();
    if (!healthUrl) {
      return {
        ok: false,
        reason: "gateway health URL unavailable",
      };
    }
    const controller = new AbortController();
    const timeoutId = setTimeout(
      () => controller.abort(),
      kGatewayHealthTimeoutMs,
    );
    try {
      const response = await fetch(healthUrl, {
        method: "GET",
        headers: { Accept: "application/json" },
        signal: controller.signal,
      });
      const rawBody = await response.text();
      let parsedBody = null;
      try {
        parsedBody = rawBody ? JSON.parse(rawBody) : null;
      } catch {}
      if (!response.ok) {
        return {
          ok: false,
          reason:
            parsedBody?.error ||
            `gateway health returned HTTP ${response.status}`,
        };
      }
      if (parsedBody?.ok === false) {
        return {
          ok: false,
          reason: parsedBody?.error || "gateway unhealthy",
        };
      }
      return {
        ok: true,
        details: parsedBody,
      };
    } catch (error) {
      const message =
        error?.name === "AbortError"
          ? `gateway health timed out after ${kGatewayHealthTimeoutMs}ms`
          : error?.message || "gateway health request failed";
      return {
        ok: false,
        reason: message,
      };
    } finally {
      clearTimeout(timeoutId);
    }
  };

  // OpenClaw 2026.7.1+ can boot into control-plane-safe mode after its own
  // crash-loop breaker trips: /health stays green while channel autostart is
  // suppressed. /readyz reports the suppressed channels. Transport + classifier
  // are the shared gateway-readiness module (#87 A1); this binds the URL and
  // the health timeout.
  const probeGatewayReadiness = () =>
    probeGatewayReadinessAt({
      url: resolveGatewayReadyzUrl(),
      timeoutMs: kGatewayHealthTimeoutMs,
    });

  const clearSafeModeState = () => {
    state.safeMode = false;
    state.suppressedChannels = [];
    state.safeModeNotifiedKey = "";
  };

  // ── Readiness evaluation (#87 A2) ────────────────────────────────────────
  //
  // Two steps, split at the claim (#87 R3 — no fenced write may follow an
  // await):
  //   evaluateReadiness(probe)        awaits /readyz, applies fence 2 and
  //                                   returns { superseded, observation } — NO
  //                                   write of any kind, and no await after
  //                                   fence 2: the probe reaches fence 3 / the
  //                                   claim with nothing in between (G2).
  //   applyReadinessObservation(obs)  runs only AFTER claimProbe: telemetry
  //                                   (readinessProbe, readyzFailing, readinessStatus,
  //                                   eventLoopDegraded + event_loop_pressure rows,
  //                                   readiness_probe_error rows), the safe-mode
  //                                   commit (state + safe_mode row; its notices
  //                                   are DETACHED — G2), the transitional
  //                                   clock / X2 expiry, and returns the outcome:
  //   { probed:false, kind, reason }               readyz not consumed: unconfigured /
  //                                                 unsupported (silent) or a transport
  //                                                 kind (unavailable|timeout|malformed)
  //   { probed:true, degraded, transitional, status, reason, degradedKey }
  //                                                 body consumed; `degraded` ONLY for a
  //                                                 native not_ready (components / explicit
  //                                                 ready:false / expired transitional);
  //                                                 `transitional` for starting|draining
  //                                                 inside the ready budget
  // Event-loop pressure is telemetry (event_loop_pressure rows + eventLoopDegraded)
  // and never degrades readiness — OpenClaw's contract says the diagnostic "does
  // not change the readiness result by itself".

  // One readiness_probe_error row per readinessProbe transition into a
  // transport kind, with a per-kind floor (decision 4.1) so a flapping
  // unavailable↔timeout pair cannot write a row per probe. unconfigured /
  // unsupported stay silent (readiness "unknown", recovery allowed).
  // Returns the kind it recorded: getStatus().readinessProbe is a closed
  // enum, so an observation kind outside kReadinessProbeKinds reads
  // `malformed` (the transport could not be classified).
  const recordReadinessProbeError = (observation, source, correlationId) => {
    const kind = kReadinessProbeKinds.includes(observation.kind)
      ? observation.kind
      : "malformed";
    const previousKind = state.readinessProbe;
    state.readinessProbe = kind;
    if (!kReadinessTransportErrorKinds.has(kind)) {
      state.readinessProbeErrorSinceMs = null;
      return kind;
    }
    const now = Date.now();
    if (state.readinessProbeErrorSinceMs == null) {
      state.readinessProbeErrorSinceMs = now;
    }
    if (previousKind === kind) return kind;
    const lastLoggedAt = probeErrorLastLoggedAt[kind];
    if (lastLoggedAt != null && now - lastLoggedAt < kReadinessProbeErrorFloorMs) {
      return kind;
    }
    probeErrorLastLoggedAt[kind] = now;
    logEvent(
      "readiness_probe_error",
      source,
      "failed",
      {
        kind,
        httpStatus: observation.httpStatus ?? null,
        reason: String(observation.reason || "").slice(0, 200),
      },
      correlationId,
    );
    return kind;
  };

  // event_loop_pressure telemetry (decision 4.2): `warn` on the false→true
  // edge at most once per kEventLoopPressureWarnFloorMs (the floor spans
  // episodes, so a flapping diagnostic logs one warn per 10 min, not one per
  // probe), re-logged on the same floor inside a long episode; `ok
  // {durationMs}` only closes an episode that logged a warn. Append-only for
  // the incident tracker — never opens or closes anything.
  const recordEventLoopPressure = (observation, source, correlationId) => {
    const now = Date.now();
    if (observation.eventLoopDegraded) {
      if (eventLoopEpisode.sinceMs == null) eventLoopEpisode.sinceMs = now;
      if (
        eventLoopEpisode.lastWarnAt != null &&
        now - eventLoopEpisode.lastWarnAt < kEventLoopPressureWarnFloorMs
      ) {
        return;
      }
      eventLoopEpisode.lastWarnAt = now;
      eventLoopEpisode.logged = true;
      logEvent(
        "event_loop_pressure",
        source,
        "warn",
        {
          degraded: true,
          reasons: observation.eventLoop?.reasons ?? [],
          delayP99Ms: observation.eventLoop?.delayP99Ms ?? null,
        },
        correlationId,
      );
      return;
    }
    if (eventLoopEpisode.sinceMs == null) return;
    if (eventLoopEpisode.logged) {
      logEvent(
        "event_loop_pressure",
        source,
        "ok",
        { degraded: false, durationMs: Math.max(0, now - eventLoopEpisode.sinceMs) },
        correlationId,
      );
    }
    eventLoopEpisode.sinceMs = null;
    eventLoopEpisode.logged = false;
  };

  // Safe-mode notices are DETACHED from the probe (#87 G2: the commit is
  // post-claim and nothing awaits them — `void notifySafeMode(...)`), so a
  // rejecting notifier can never turn a consumed /readyz body into a
  // readiness_probe_error + fail-open (RT3) or surface as an unhandled
  // rejection. The safe_mode row is already written by then; the delivery
  // failure is one console line. The injected notifier is still INVOKED
  // synchronously at the call (notify's first await is the delivery itself).
  const notifySafeMode = async (message, correlationId, eventType, opts) => {
    try {
      await notify(message, correlationId, eventType, opts);
    } catch (error) {
      console.log(
        `[watchdog] safe-mode notice failed: ${error?.message || error}`,
      );
    }
  };

  // Safe mode (OpenClaw 2026.7.1+ control-plane-safe boot after its own
  // crash-loop breaker): /health stays green while channel autostart is
  // suppressed; /readyz names the suppressed channels. Runs for every
  // consumed observation, independent of the readiness verdict — and only
  // for the probe that OWNS state (post-claim, from applyReadinessObservation,
  // #87 G2): committed pre-claim, an older probe's unsuppressed body arriving
  // during a newer probe's notice await cleared safe mode and sent "resumed"
  // over channels the newer body still named suppressed. Synchronous; the
  // notices are fire-and-forget.
  const applySafeModeObservation = (observation, source, correlationId) => {
    const suppressed = observation.suppressed;
    if (suppressed.length > 0) {
      const notifiedKey = suppressed.slice().sort().join(",");
      const changed = state.safeModeNotifiedKey !== notifiedKey;
      state.safeMode = true;
      state.suppressedChannels = suppressed;
      if (!changed) return;
      state.safeModeNotifiedKey = notifiedKey;
      logEvent(
        "safe_mode",
        source,
        "failed",
        { suppressed, failing: observation.failing },
        correlationId,
      );
      void notifySafeMode(
        [
          "🐺 *AlphaClaw Watchdog*",
          withViewLogsSuffix(
            "🟡 Gateway channels paused — autostart suppressed by its crash-loop breaker",
          ),
          `Suppressed channels: ${suppressed.join(", ")}`,
          "The gateway is up but these channels are not delivering messages. OpenClaw starts them again by itself once it has stayed up; to do it now, resume them from the Watchdog tab.",
        ].join("\n"),
        correlationId,
        "crash",
      );
      return;
    }
    if (state.safeMode) {
      clearSafeModeState();
      logEvent("safe_mode", source, "ok", { recovered: true }, correlationId);
      void notifySafeMode(
        [
          "🐺 *AlphaClaw Watchdog*",
          withViewLogsSuffix("🟢 Gateway channels resumed — pause cleared"),
        ].join("\n"),
        correlationId,
        "recovery",
        { verbose: true },
      );
    }
  };

  // Detached advisory Doctor (#87 B2). Beta gateways START degraded (instead
  // of refusing) when SecretRefs fail — OpenClaw's own Doctor names that as a
  // structured finding. The hint runs OFF the probe's critical path (`void`,
  // fully try/catch-wrapped; decision 2.1) and attaches its evidence only if
  // the SAME degradation episode is still current when it settles:
  //   generation      the serving gateway changed under the probe
  //   superseded      a repair attempt was admitted meanwhile
  //   episode_closed  readinessEpisodeSeq moved (X4: a recovery + same-key
  //                   re-degradation is a NEW episode)
  //   degradation_cleared  the key changed (a ready body, a fail-open or a
  //                   different failing set — NOT a liveness flap: the key
  //                   survives one, #87 F2, so a Doctor that settles while
  //                   /health is briefly down still attaches)
  //   stale_doctor_job     the single-flight collector coalesced this call onto a
  //                   spawn that started BEFORE this probe (Y4)
  //   floor           a hint for the SAME failing-component key started less
  //                   than kAdvisoryDoctorFloorMs ago, or any hint less than
  //                   kAdvisoryDoctorGlobalFloorMs after the last spawn
  //                   (`(global)`) — decided before the collector is called,
  //                   no spawn; logged ONCE per deferred episode, which
  //                   retries on its later same-key probes and spawns once
  //                   both floors allow (G3)
  //   unconfigured    no collector injected (server.js always injects
  //                   collectWithMeta; a bare harness has no Doctor) — no
  //                   spawn, no fallback command
  //   unusable / hygiene_only / no_finding / failed
  // Every drop is one console line, never silent. The row it writes is
  // append-only for the tracker (readiness_advisory never opens an incident).
  const logAdvisoryDrop = (reason, probe, extra = "") => {
    console.log(
      `[watchdog] readiness advisory dropped (${reason}) for probe #${probe.seq} (${probe.source})${extra}`,
    );
  };
  const logAdvisoryFailure = (probe) => (error) => {
    logAdvisoryDrop("failed", probe, `: ${error?.message || error}`);
  };
  const advisorySettleDropReason = ({ probe, degradedKey, episodeSeq, spawnStartedAtMs }) => {
    if (isStaleAfterRestart(probe)) return "generation";
    if (state.repairAttemptSeq !== probe.repairAttemptSeq) return "superseded";
    if (state.readinessEpisodeSeq !== episodeSeq) return "episode_closed";
    if (state.readinessDegradedKey !== degradedKey) return "degradation_cleared";
    if (spawnStartedAtMs != null && spawnStartedAtMs < probe.startedAtMs) {
      return "stale_doctor_job";
    }
    return null;
  };
  // One collector call → { stdout, spawnStartedAtMs, budgetExpired }. The
  // injected collector is collectWithMeta (server.js): it resolves
  // { stdout, spawnStartedAtMs } with stdout = usable Doctor output or null,
  // plus `budgetExpired: true` when the caller's personal budget ran out
  // while the shared spawn is STILL running (#87 F8). Anything that is not an
  // object reads as { stdout: null } → `unusable`; there is no fallback
  // command (the verified `doctor --lint --json` invocation lives in the
  // collector, never here).
  const collectAdvisoryDoctor = async () => {
    const collected = await collectAdvisoryDoctorJson();
    const record = collected && typeof collected === "object" ? collected : { stdout: null };
    return {
      stdout: typeof record.stdout === "string" ? record.stdout : null,
      spawnStartedAtMs: Number.isFinite(record.spawnStartedAtMs) ? record.spawnStartedAtMs : null,
      budgetExpired: record.budgetExpired === true,
    };
  };
  // A stale_doctor_job settle is retried ONCE (#87 RT4): the coalesced spawn
  // has settled, so the collector's next call starts a fresh spawn stamped
  // after this probe. Without the retry the episode's single hint attempt is
  // spent on a Doctor that never looked at this degradation, and the per-key
  // floor blocks another for kAdvisoryDoctorFloorMs. A retry that is stale
  // again is dropped for good — no third spawn. A personal-budget expiry is
  // never retried (#87 F8): the spawn it joined is STILL running, so a retry
  // would only re-join it and wait the budget out again — `unusable`.
  const kAdvisoryStaleRetries = 1;
  const runAdvisoryDoctorHint = async ({ probe, source, correlationId, degradedKey, episodeSeq }) => {
    if (typeof collectAdvisoryDoctorJson !== "function") {
      logAdvisoryDrop("unconfigured", probe);
      return;
    }
    let stdout = null;
    let spawnStartedAtMs = null;
    let budgetExpired = false;
    let dropReason = null;
    for (let attempt = 0; ; attempt += 1) {
      try {
        ({ stdout, spawnStartedAtMs, budgetExpired } = await collectAdvisoryDoctor());
      } catch (error) {
        logAdvisoryFailure(probe)(error);
        return;
      }
      dropReason = advisorySettleDropReason({
        probe,
        degradedKey,
        episodeSeq,
        spawnStartedAtMs,
      });
      // An expired budget on a stale spawn is `unusable`, not a retry (F8).
      if (budgetExpired && dropReason === "stale_doctor_job") dropReason = null;
      if (budgetExpired || dropReason !== "stale_doctor_job" || attempt >= kAdvisoryStaleRetries) {
        break;
      }
      logAdvisoryDrop(dropReason, probe, " — retrying once with a fresh spawn");
    }
    if (dropReason) {
      logAdvisoryDrop(dropReason, probe);
      return;
    }
    if (!stdout) {
      logAdvisoryDrop("unusable", probe, budgetExpired ? " — doctor budget expired" : "");
      return;
    }
    const classified = classifySecretFindings(stdout);
    if (!classified.finding) {
      logAdvisoryDrop(
        classified.reason === "hygiene_only" ? "hygiene_only" : "no_finding",
        probe,
        classified.hygieneCheckIds.length > 0
          ? `: ${classified.hygieneCheckIds.join(", ")}`
          : "",
      );
      return;
    }
    logEvent(
      "readiness_advisory",
      source,
      "warn",
      {
        finding: classified.finding,
        observedAt: new Date(probe.startedAtMs).toISOString(),
        doctorStartedAt:
          spawnStartedAtMs != null ? new Date(spawnStartedAtMs).toISOString() : null,
        doctorSettledAt: new Date().toISOString(),
        episode: episodeSeq,
      },
      correlationId,
    );
  };

  // Floor-checked collector spawn (#87 P2 / F4 / G3). One collector spawn per
  // failing-component key per kAdvisoryDoctorFloorMs: a /readyz flapping
  // ready↔not_ready on the same components logs `floor` instead of spawning
  // again (P2) — and at most one spawn per kAdvisoryDoctorGlobalFloorMs
  // regardless of key (F4, logged `floor` … `(global)`): the key is built
  // from gateway-controlled component names, so a rotating failing[] list
  // must not buy a Doctor per probe. Both floors are generation-local
  // (resetReadinessTelemetryFloors). A key turned away by a floor is NOT
  // forgotten (G3): the drop records advisoryDoctorDeferred for the episode
  // and logs `floor` once; the episode's later same-key probes call back in
  // here (applyReadinessVerdict's same-key path) and spawn once both floors
  // allow — a degradation that began inside a floor still gets its Doctor
  // evidence. Returns true iff it spawned.
  const maybeSpawnAdvisoryDoctor = ({ probe, source, correlationId, degradedKey, episodeSeq }) => {
    const now = Date.now();
    const lastStartedAt = advisoryDoctorStartedAt[degradedKey];
    const keyFloored = lastStartedAt != null && now - lastStartedAt < kAdvisoryDoctorFloorMs;
    const globalFloored =
      advisoryDoctorLastSpawnAt != null &&
      now - advisoryDoctorLastSpawnAt < kAdvisoryDoctorGlobalFloorMs;
    if (keyFloored || globalFloored) {
      const alreadyDeferred =
        advisoryDoctorDeferred != null &&
        advisoryDoctorDeferred.key === degradedKey &&
        advisoryDoctorDeferred.episodeSeq === episodeSeq;
      if (!alreadyDeferred) {
        advisoryDoctorDeferred = { key: degradedKey, episodeSeq };
        logAdvisoryDrop("floor", probe, keyFloored ? "" : " (global)");
      }
      return false;
    }
    advisoryDoctorDeferred = null;
    for (const [key, startedAt] of Object.entries(advisoryDoctorStartedAt)) {
      if (now - startedAt >= kAdvisoryDoctorFloorMs) delete advisoryDoctorStartedAt[key];
    }
    advisoryDoctorStartedAt[degradedKey] = now;
    advisoryDoctorLastSpawnAt = now;
    scheduleRegistry.define("watchdog.readiness_advisory", {
      title: "Readiness advisory (doctor --lint on a degraded /readyz)",
      schedule: "when /readyz reports a degraded component, at most once per floor",
    });
    void scheduleRegistry.track("watchdog.readiness_advisory", () =>
      runAdvisoryDoctorHint({ probe, source, correlationId, degradedKey, episodeSeq })).catch(
      logAdvisoryFailure(probe),
    );
    return true;
  };

  const evaluateReadiness = async (probe) => {
    const observation = await probeGatewayReadiness();
    // Fence 2: nothing below runs for a probe a newer one already beat, or
    // that straddled a launch / repair admission (E2).
    if (isProbeSuperseded(probe)) {
      return { superseded: true, observation: null };
    }
    // Nothing else runs here — not even the safe-mode axis (#87 G2: it is
    // committed post-claim in applyReadinessObservation) — so the probe has
    // NO await between fence 2 and fence 3 / the claim (#87 R3).
    return { superseded: false, observation };
  };

  // Post-claim consumption of the /readyz observation (#87 R3): telemetry,
  // probe-error rows, the transitional clock and the classification. Runs
  // only for the probe that owns state (after fence 3 + claimProbe), so an
  // older probe's body arriving during a newer probe's notify await can no
  // longer overwrite the winner's telemetry or transitional clock.
  const applyReadinessObservation = (observation, source, correlationId) => {
    if (!observation.ok) {
      const kind = recordReadinessProbeError(observation, source, correlationId);
      return {
        probed: false,
        kind,
        degraded: false,
        transitional: false,
        status: null,
        reason: observation.reason || null,
      };
    }
    // Telemetry writes: what the body said, read-only for the UI ("green
    // /health does not mean fully healthy"). Never drive restart.
    // Both enums are validated against their closed lists before they reach
    // state / event rows (getStatus() carries stable enums only).
    state.readinessProbe = "ok";
    state.readinessProbeErrorSinceMs = null;
    state.eventLoopDegraded = observation.eventLoopDegraded === true;
    state.readyzFailing = readyzStringList(observation.failing);
    state.readinessStatus = kReadinessStatuses.includes(observation.status)
      ? observation.status
      : null;
    // Safe-mode axis (#87 G2): committed here, post-claim, with detached
    // notices — the newest completed probe's suppressed[] is the truth.
    applySafeModeObservation(observation, source, correlationId);
    recordEventLoopPressure(observation, source, correlationId);
    if (isFailedPluginReload(observation)) {
      pluginReloadFailedSinceMs ??= Date.now();
      pluginReloadPluginIds = readyzStringList(observation.pluginReload.pluginIds);
    } else {
      pluginReloadFailedSinceMs = null;
    }
    const unreadyReason = kUnreadyReasons.includes(observation.unreadyReason)
      ? observation.unreadyReason
      : null;

    let transitional = false;
    let degraded = false;
    let reason = null;
    let degradedKey = "";
    if (observation.kind === "not_ready" && kReadinessTransitionalReasons.has(unreadyReason)) {
      // starting / draining: bounded by the ready budget (X2). Inside it the
      // observation is transitional (no incident, no degradedReason); past it
      // the gateway provably did not come up and this is a real not_ready.
      const now = Date.now();
      if (state.readinessTransitionalSinceMs == null) {
        state.readinessTransitionalSinceMs = now;
      }
      if (
        !state.readinessTransitionalExpired &&
        now - state.readinessTransitionalSinceMs > kGatewayRestartReadyTimeoutMs
      ) {
        state.readinessTransitionalExpired = true;
      }
      if (state.readinessTransitionalExpired) {
        degraded = true;
        reason = `${unreadyReason} did not complete within ${Math.round(
          kGatewayRestartReadyTimeoutMs / 1000,
        )}s`;
        degradedKey = `${unreadyReason}:expired`;
      } else {
        transitional = true;
        reason = unreadyReason;
      }
    } else {
      // A non-transitional body (ready, or not_ready with components /
      // explicit ready:false) ends the transitional phase and its clock: a
      // later fresh `starting` gets a fresh budget instead of inheriting an
      // expired one (#87 R4).
      clearTransitionalReadiness();
      // Native readiness is authoritative: only a not_ready with failing
      // components or an explicit ready:false degrades. The event-loop term
      // is gone from key and reason.
      degraded = observation.kind === "not_ready";
      if (degraded) {
        reason =
          unreadyReason === "explicit"
            ? "ready:false"
            : state.readyzFailing.join(", ").slice(0, 200) || "ready:false";
        degradedKey =
          unreadyReason === "explicit"
            ? "ready:false"
            : state.readyzFailing.slice().sort().join(",");
      }
    }
    // The verdict writes (readiness axis, health degrade, transition rows,
    // episode id, Doctor hint) belong to applyReadinessVerdict.
    return {
      probed: true,
      kind: observation.kind,
      degraded,
      transitional,
      status: state.readinessStatus,
      unreadyReason,
      reason,
      degradedKey,
    };
  };

  // Fail-open readiness (#87 F1): the axis reads "unknown" and step 5
  // recovery follows (X1 bound expiry, a 404 `unsupported` / `unconfigured`
  // observation, or a thrown readiness evaluation). An open degradation
  // episode ends HERE — with its own row, so the incident timeline names the
  // assumed recovery — and the key clears, so a later SAME-key not_ready in
  // this generation is a new episode (new opening row, episode bump, Doctor
  // hint, persisted incident) instead of an early return.
  const failOpenReadiness = ({ source, correlationId, kind }) => {
    state.readiness = "unknown";
    state.readinessReason = null;
    clearTransitionalReadiness();
    if (!state.readinessDegradedKey) return;
    state.readinessDegradedKey = "";
    advisoryDoctorDeferred = null;
    logEvent(
      "readiness_degraded",
      source,
      "ok",
      { recovered: true, assumed: true, kind: kind ?? null },
      correlationId,
    );
  };

  // The consumed, non-transitional readiness verdict — applied ONLY after
  // fence 3 and the Y1 liveness re-assert (#87): readiness axis, the health
  // degrade + retry re-arm, the transition rows, the episode id and the
  // detached Doctor hint (which therefore always starts with this probe's
  // verdict already applied, so an instantly-settling collector still sees
  // readiness "not_ready").
  const applyReadinessVerdict = ({ probe, source, correlationId, outcome }) => {
    state.readiness = outcome.degraded ? "not_ready" : "ready";
    state.readinessReason = outcome.degraded ? outcome.reason : null;
    if (!outcome.degraded) {
      if (state.readinessDegradedKey) {
        state.readinessDegradedKey = "";
        // The episode ends: a Doctor hint it deferred behind a floor is moot.
        advisoryDoctorDeferred = null;
        logEvent(
          "readiness_degraded",
          source,
          "ok",
          { recovered: true },
          correlationId,
        );
      }
      return;
    }
    // 1.8: green /health + degraded readiness → health reads "degraded" so
    // the UI never shows a plain green dot over failing components, and the
    // degraded-retry loop re-arms f(attempt) in this tick (the counter
    // survived applyLivenessPortTruth). Deliberately does NOT set degradedSince:
    // readiness degradation only re-checks; it never drives repair (the one
    // restart it can cause, a failed plugin reload, is step 4's
    // maybeRepairFailedPluginReload). Step 4
    // resets the pause health clock on the not-ready tick (D4) so a
    // green-/health, failing-/readyz build never clears a pause.
    if (state.health === "healthy") {
      state.health = "degraded";
      scheduleDegradedHealthCheck();
    }
    // A closed in-memory incident with a stale key means the watchdog has
    // nothing open for the tracker to keep open: a same-key not_ready must
    // open a NEW episode / incident (opening row, episode bump, Doctor hint),
    // not early-return into the closed one. NOT while a replacement is
    // pending (#87 F3): the identity gate (step 3) returns before step 4
    // opens the incident, so a pending-but-unobserved replacement
    // legitimately has a key and no in-memory incident — resetting here
    // would write a new opening row and bump the episode on EVERY probe and
    // drop the in-flight Doctor hint as episode_closed.
    if (!activeIncidentKey && !state.pendingReplacement && state.readinessDegradedKey) {
      state.readinessDegradedKey = "";
    }
    if (state.readinessDegradedKey === outcome.degradedKey) {
      // Same episode, same key: nothing to write — except the Doctor hint a
      // floor turned away when this key appeared (#87 G3): it is retried
      // here and spawns once the floors allow (the marker is validated
      // against the live key + episode; a re-drop inside the floor is silent).
      if (
        advisoryDoctorDeferred != null &&
        advisoryDoctorDeferred.key === outcome.degradedKey &&
        advisoryDoctorDeferred.episodeSeq === state.readinessEpisodeSeq
      ) {
        maybeSpawnAdvisoryDoctor({
          probe,
          source,
          correlationId,
          degradedKey: outcome.degradedKey,
          episodeSeq: state.readinessEpisodeSeq,
        });
      }
      return;
    }
    // Episode id (X4): a ""→key transition starts a new degradation episode;
    // a key→key' change (different components) is the same one.
    if (!state.readinessDegradedKey) state.readinessEpisodeSeq += 1;
    state.readinessDegradedKey = outcome.degradedKey;
    logEvent(
      "readiness_degraded",
      source,
      "failed",
      {
        eventLoopDegraded: state.eventLoopDegraded,
        failing: state.readyzFailing,
        status: outcome.status,
        unreadyReason: outcome.unreadyReason,
        reason: outcome.reason,
        ...restartFailureCauseDetails(),
      },
      correlationId,
    );
    // Detached: the probe's verdict is already applied; the tick continues
    // immediately (decision 2.1). The floors decide whether the collector
    // spawns now or is deferred to a later same-key probe of this episode
    // (#87 P2 / F4 / G3 — maybeSpawnAdvisoryDoctor).
    maybeSpawnAdvisoryDoctor({
      probe,
      source,
      correlationId,
      degradedKey: outcome.degradedKey,
      episodeSeq: state.readinessEpisodeSeq,
    });
  };

// Failed plugin hot reload → one restart per config (GST-3345). OpenClaw
  // 2026.11.4 leaves /readyz at failing:["plugin-reload"] with
  // pluginReload.phase "failed" until a later reload succeeds or the gateway
  // restarts, and readiness-only degradation never drives repair, so a failed
  // reload kept the gateway not ready until someone restarted it. Called from
  // step 4 (up but not ready) on every probe; it acts once the failure has
  // held for kPluginReloadRepairConfirmMs across consumed bodies (any other
  // body, a reload still reloading or recovering included, resets the clock).
  // The restart is detached so the probe returns; it goes through the same
  // ladder as the memory mitigation (lifecycle lock, expected-restart window,
  // coldRestartGateway) with source `watchdog` and reason
  // `plugin_reload_failed`. A second failure on the same openclaw.json does
  // not restart again: the owner is told once instead.
  const maybeRepairFailedPluginReload = ({ correlationId }) => {
    if (pluginReloadRepairInFlight || pluginReloadFailedSinceMs == null) return;
    if (Date.now() - pluginReloadFailedSinceMs < kPluginReloadRepairConfirmMs) return;
    if (typeof coldRestartGateway !== "function") return;
    pluginReloadRepairInFlight = true;
    void runPluginReloadRepair({ correlationId })
      .catch((err) => {
        console.error(`[watchdog] plugin reload repair threw: ${err?.message || err}`);
      })
      .finally(() => {
        pluginReloadRepairInFlight = false;
      });
  };

  const describePluginReloadPlugins = (pluginIds) =>
    pluginIds.length > 0
      ? `Plugins: ${pluginIds.map((id) => asInlineCode(sanitizeNotificationText(id))).join(", ")}`
      : null;

  const runPluginReloadRepair = async ({ correlationId }) => {
    const source = "watchdog";
    const configKey = readOpenclawConfigFingerprint() || "unreadable";
    const pluginIds = pluginReloadPluginIds.slice();
    const failedForMs = Date.now() - pluginReloadFailedSinceMs;
    const details = { trigger: kPluginReloadRepairReason, pluginIds, failedForMs };
    if (pluginReloadRestartConfigKey === configKey) {
      if (pluginReloadCapNotifiedKey === configKey) return;
      pluginReloadCapNotifiedKey = configKey;
      logEvent("repair", source, "skipped", { ...details, reason: "already_restarted_for_config" }, correlationId);
      await notify(
        [
          "🐺 *AlphaClaw Watchdog*",
          withViewLogsSuffix("🔴 A plugin reload failed again and the gateway is not ready"),
          `Trigger: ${asInlineCode(kPluginReloadRepairReason)}`,
          describePluginReloadPlugins(pluginIds),
          "The watchdog already restarted the gateway once for this OpenClaw config, so it will not restart it again until the config changes. Check the plugin's config and the gateway log, then restart the gateway from AlphaClaw.",
        ].filter(Boolean).join("\n"),
        correlationId,
        "crash",
      );
      return;
    }
    const skip = (reason, extra = {}) => {
      const key = `${configKey}:${reason}`;
      if (pluginReloadSkipKey === key) return;
      pluginReloadSkipKey = key;
      logEvent("repair", source, "skipped", { ...details, reason, ...extra }, correlationId);
    };
    if (state.stopRequested) return;
    if (state.expectedRestartInProgress || state.crashRecoveryActive) return skip("busy_state");
    const admission = decideRepairAdmission({ source, correlationId });
    if (!admission.ok) return skip(admission.reason);
    const boxHolder = await getBoxLock().readBusyHolder();
    if (boxHolder) return skip("box_locked", { holder: boxHolder });
    const releaseLifecycleLock = gatewayLifecycleLock
      ? gatewayLifecycleLock.tryAcquire("plugin_reload_repair", {
          leaseMs: kGatewayRestartOperationBudgetMs,
        })
      : null;
    if (gatewayLifecycleLock && !releaseLifecycleLock) return skip("lifecycle_busy");
    let expectedRestartArmed = false;
    try {
      if (pluginReloadFailedSinceMs == null || state.lifecycle !== "running" || state.stopRequested) return;
      const previousConfigKey = pluginReloadRestartConfigKey;
      pluginReloadRestartConfigKey = configKey;
      pluginReloadSkipKey = null;
      const attribution = { opId: crypto.randomUUID(), source, reason: kPluginReloadRepairReason };
      const operationDetails = { trigger: kPluginReloadRepairReason, opId: attribution.opId, restartSource: source };
      logEvent("repair", source, "started", { ...details, opId: attribution.opId }, correlationId);
      await notifyOncePerIncident(
        "plugin_reload_restart",
        [
          "🐺 *AlphaClaw Watchdog*",
          withViewLogsSuffix("🟡 Restarting gateway: a plugin reload failed and left it not ready"),
          `Trigger: ${asInlineCode(kPluginReloadRepairReason)}`,
          describePluginReloadPlugins(pluginIds),
          `The gateway reported the failed reload for ${Math.round(failedForMs / 1000)}s. A restart loads the plugins fresh.`,
        ].filter(Boolean).join("\n"),
        correlationId,
        "crash",
      );
      const recheck = decideRepairAdmission({ source, correlationId });
      if (!recheck.ok || pluginReloadFailedSinceMs == null || state.lifecycle !== "running" || state.stopRequested) {
        pluginReloadRestartConfigKey = previousConfigKey;
        if (!recheck.ok) skip(recheck.reason);
        return;
      }
      recordOperationEvent({ kind: "gateway_restart", status: "started", details: operationDetails });
      state.pendingRecoveryNoticeSource = source;
      onExpectedRestart({ expiresAt: Date.now() + kGatewayRestartOperationBudgetMs });
      expectedRestartArmed = true;
      try {
        await coldRestartGateway({
          shouldAbort: () => !holdStillValid(releaseLifecycleLock),
          ...attribution,
        });
        logEvent("repair", source, "ok", { ...details, opId: attribution.opId }, correlationId);
        recordOperationEvent({ kind: "gateway_restart", status: "ok", details: operationDetails });
      } catch (err) {
        if (isBoxLockError(err)) {
          pluginReloadRestartConfigKey = previousConfigKey;
          state.pendingRecoveryNoticeSource = "";
          logEvent("repair", source, "skipped", { ...details, reason: err.code, holder: err.holder ?? null, opId: attribution.opId }, correlationId);
          recordOperationEvent({ kind: "gateway_restart", status: "skipped", details: { ...operationDetails, reason: err.code } });
          return;
        }
        const reason = isCallerAbortError(err)
          ? "lease_expired"
          : typeof err?.code === "string" && err.code
            ? err.code
            : typeof err?.evidence?.code === "string" && err.evidence.code
              ? err.evidence.code
              : null;
        const message = String(err?.message || err).slice(0, 400);
        logEvent("repair", source, "failed", { ...details, opId: attribution.opId, message, ...(reason ? { reason } : {}) }, correlationId);
        recordOperationEvent({ kind: "gateway_restart", status: "failed", details: { ...operationDetails, error: message, ...(reason ? { reason } : {}) } });
        await notify(
          [
            "🐺 *AlphaClaw Watchdog*",
            withViewLogsSuffix("🔴 Gateway restart after a failed plugin reload failed"),
            `Trigger: ${asInlineCode(kPluginReloadRepairReason)}`,
            ...(reason ? [`Reason: ${asInlineCode(reason)}`] : []),
            "The watchdog will not restart it again for this config. Run Doctor or restart the gateway from AlphaClaw.",
          ].join("\n"),
          correlationId,
          "crash",
        );
      }
    } finally {
      if (expectedRestartArmed) onExpectedRestartSettled();
      releaseLifecycleLock?.();
    }
  };

  const resumeChannels = async () => {
    const correlationId = createCorrelationId();
    const channels = [...state.suppressedChannels];
    if (channels.length === 0) {
      return { ok: false, skipped: true, reason: "no_suppressed_channels" };
    }
    const results = [];
    for (const channel of channels) {
      const params = JSON.stringify({ channel });
      // Resuming several suppressed channels at once can trip the gateway's
      // 30/min control-plane rate limit; honor retryAfterMs instead of failing.
      const result = await clawCmdWithRetry(
        `gateway call channels.start --params ${shellEscapeArg(params)}`,
        { quiet: true },
      );
      const ok = !!result?.ok;
      results.push({ channel, ok, stderr: ok ? undefined : result?.stderr });
      logEvent(
        "safe_mode_resume",
        "manual",
        ok ? "ok" : "failed",
        { channel, stderr: result?.stderr || null },
        correlationId,
      );
    }
    await runHealthCheck({
      source: "resume_channels",
      allowAutoRepair: false,
      allowDuringOperation: true,
    });
    return { ok: results.every((entry) => entry.ok), results };
  };

  const updateSettings = ({
    autoRepair,
    notificationsEnabled,
    notificationsVerbose,
  } = {}) => {
    const hasAutoRepair = typeof autoRepair === "boolean";
    const hasNotificationsEnabled = typeof notificationsEnabled === "boolean";
    const hasNotificationsVerbose = typeof notificationsVerbose === "boolean";
    // A present-but-non-boolean field must 400 even when a sibling field is
    // valid — never silently drop a mistyped toggle from a mixed payload.
    const badField =
      (autoRepair !== undefined && !hasAutoRepair) ||
      (notificationsEnabled !== undefined && !hasNotificationsEnabled) ||
      (notificationsVerbose !== undefined && !hasNotificationsVerbose);
    if (
      badField ||
      (!hasAutoRepair && !hasNotificationsEnabled && !hasNotificationsVerbose)
    ) {
      throw new Error(
        "Expected autoRepair, notificationsEnabled, and/or notificationsVerbose boolean",
      );
    }
    const setEnvVar = (envVars, key, value) => {
      const existingIdx = envVars.findIndex((item) => item.key === key);
      if (existingIdx >= 0) {
        envVars[existingIdx] = { ...envVars[existingIdx], value };
      } else {
        envVars.push({ key, value });
      }
    };
    const mutate = (envVars) => {
      if (hasAutoRepair) {
        setEnvVar(
          envVars,
          "WATCHDOG_AUTO_REPAIR",
          autoRepair ? "true" : "false",
        );
      }
      if (hasNotificationsEnabled) {
        // Inverted persistence: the env flag is the DISABLED switch.
        setEnvVar(
          envVars,
          "WATCHDOG_NOTIFICATIONS_DISABLED",
          notificationsEnabled ? "false" : "true",
        );
      }
      if (hasNotificationsVerbose) {
        // Inverted persistence: the env flag is the QUIET switch (absent =
        // verbose ON, the default — see notification-policy.js).
        setEnvVar(
          envVars,
          "WATCHDOG_NOTIFICATIONS_QUIET",
          notificationsVerbose ? "false" : "true",
        );
      }
      return envVars;
    };
    // Locked read-modify-write when the real env module is wired: two
    // concurrent per-field PUTs must not lose a toggle change. The fallback
    // (tests stubbing readEnvFile/writeEnvFile) keeps the legacy semantics.
    if (typeof updateEnvFile === "function") {
      updateEnvFile(mutate);
    } else {
      writeEnvFile(mutate(readEnvFile()));
    }
    reloadEnv();
    state.autoRepair = isTruthy(process.env.WATCHDOG_AUTO_REPAIR);
    return getSettings();
  };

  // The repair admission decision tree — ONE chain for both readers, same
  // gate order, same `reason` vocabulary. readRepairAdmission walks it with
  // `settle`: the lazy latches it passes are settled in place (a grace whose
  // holder is gone, a pending replacement past its ready budget) and every
  // refusal books its deduped ledger row. peekRepairAdmission walks it pure
  // (the route previews "will repair run?" after a failed restart, bug #137):
  // no ledger row, no pause clear, no deadline settle, no dedupe-key write.
  const decideRepairAdmission = ({
    source = "",
    correlationId = "",
    force = false,
    settle = false,
  } = {}) => {
    // Stage 3 (#76 B1.3): a latched pause outranks every other gate — the
    // build provably cannot use what is on disk, so Doctor + relaunch of it is
    // the exact mutation the pause exists to stop. Only the explicit resume
    // (readRepairAdmission's resumePaused) clears it, for this one attempt.
    if (settle ? autoRepairPauseActive() : autoRepairPauseStanding()) {
      const pause = state.autoRepairPaused;
      if (settle) {
        const skipKey = `${source}:auto_repair_paused:${pause.fingerprint}`;
        if (source === "manual" || lastPauseRepairSkipKey !== skipKey) {
          lastPauseRepairSkipKey = skipKey;
          logEvent(
            "repair",
            source,
            "skipped",
            {
              reason: "auto_repair_paused",
              cause: pause.cause,
              fingerprint: pause.fingerprint,
              pauseReason: pause.reason,
              pausedAt: pause.at,
            },
            correlationId,
          );
        }
      }
      return { ok: false, skipped: true, reason: "auto_repair_paused", pause };
    }
    if (state.configurationErrorActive && !force) {
      return { ok: false, skipped: true, reason: "configuration_error" };
    }
    if (!force && typeof readPreUpgradeConfigHold === "function") {
      let preUpgradeConfigHold = null;
      try {
        preUpgradeConfigHold = readPreUpgradeConfigHold();
      } catch (error) {
        console.error(`[watchdog] pre-upgrade config hold check failed: ${error?.message || error}`);
        preUpgradeConfigHold = null;
      }
      if (preUpgradeConfigHold) {
        if (settle) {
          logEvent(
            "repair",
            source,
            "skipped",
            {
              reason: "pre_upgrade_config_held",
              holdReason: preUpgradeConfigHold.reason || "pre_upgrade_config_failed",
              detail: preUpgradeConfigHold.detail || null,
            },
            correlationId,
          );
        }
        return {
          ok: false,
          skipped: true,
          reason: "pre_upgrade_config_held",
          preUpgradeConfigHold,
        };
      }
    }
    // A full disk: Doctor would fail the same way and spend the budget. The
    // hold relaunches the gateway itself once space is freed, with auto-repair
    // on or off (crash relaunches never consult it), so it outranks that gate.
    if (!force && diskFullHold.active()) {
      const hold = diskFullHold.describe();
      const skipKey = source + ":" + hold.since;
      if (settle && lastDiskFullRepairSkipKey !== skipKey) {
        lastDiskFullRepairSkipKey = skipKey;
        logEvent("repair", source, "skipped", { reason: "disk_full", dir: hold.dir, freeBytes: hold.freeBytes }, correlationId);
      }
      return {
        ok: false,
        skipped: true,
        reason: "disk_full",
        diskFull: { dir: hold.dir, freeBytes: hold.freeBytes, resumeAtFreeBytes: hold.resumeAtFreeBytes },
      };
    }
    if (!force && !state.autoRepair) {
      return { ok: false, skipped: true, reason: "auto_repair_disabled" };
    }
    if (!force && state.awaitingAutoRepairRecovery) {
      return { ok: false, skipped: true, reason: "awaiting_health_recovery" };
    }
    // F015: past the cap Doctor does not run again for automatic sources
    // until a verified replacement resets the counter (resolvePending-
    // ReplacementReady); the reducer's `down` row is reachable (§4 row 5).
    // restartAfterCrash never consults this — backoff relaunches continue.
    if (!force && state.repairAttempts >= kWatchdogMaxRepairAttempts) {
      const skipKey = `${source}:${state.repairAttempts}`;
      if (settle && lastExhaustedRepairSkipKey !== skipKey) {
        lastExhaustedRepairSkipKey = skipKey;
        logEvent(
          "repair",
          source,
          "skipped",
          {
            reason: "repair_attempts_exhausted",
            attempts: state.repairAttempts,
            limit: kWatchdogMaxRepairAttempts,
          },
          correlationId,
        );
      }
      return {
        ok: false,
        skipped: true,
        reason: "repair_attempts_exhausted",
        attempts: state.repairAttempts,
        limit: kWatchdogMaxRepairAttempts,
      };
    }
    // A latched state-writer conflict (another OpenClaw process holds the
    // state directory) is not a config problem: `doctor --fix` cannot release
    // it and a `replace` cold restart would `gateway stop` a process that is
    // not the holder. The backoff relaunch ladder owns recovery; one ledger
    // row per distinct source keeps the incident legible.
    if (!force && isTransientConflictKind(state.incumbentConflict?.kind)) {
      const kind = state.incumbentConflict.kind;
      if (settle && state.lastConflictRepairSkipSource !== source) {
        state.lastConflictRepairSkipSource = source;
        logEvent(
          "repair",
          source,
          "skipped",
          {
            reason: kind,
            holderPid: state.incumbentConflict.holderPid ?? null,
            holderRole: state.incumbentConflict.holderRole ?? null,
            ...(state.incumbentConflict.lease ? { lease: state.incumbentConflict.lease } : {}),
          },
          correlationId,
        );
      }
      return { ok: false, skipped: true, reason: kind };
    }
    if (settle) state.lastConflictRepairSkipSource = null;
    // An EXTERNAL incumbent that holds the port/state directory but is not
    // green yet keeps its cold-boot budget: `replace` would `gateway stop` a
    // gateway that is still coming up. Gated here (not only in the ladder) so
    // the crash_loop callers honour it too; a manual repair does not. One
    // ledger row per budget; the grace ends early when the holder is gone.
    if (!force && (settle ? incumbentGraceActive() : incumbentGraceStanding())) {
      const graceKey = String(state.incumbentGraceUntilMs);
      if (settle && lastIncumbentGraceSkipKey !== graceKey) {
        lastIncumbentGraceSkipKey = graceKey;
        logEvent(
          "repair",
          source,
          "skipped",
          {
            reason: "incumbent_startup_grace",
            until: new Date(state.incumbentGraceUntilMs).toISOString(),
            holderPid: state.incumbentGracePid ?? null,
            failures: state.degradedConsecutiveFailures,
          },
          correlationId,
        );
      }
      return { ok: false, skipped: true, reason: "incumbent_startup_grace" };
    }
    if (state.operationInProgress) {
      return { ok: false, skipped: true, reason: "operation_in_progress" };
    }
    // A pending replacement past its ready budget must not block repair for
    // the rest of that budget when probes have stopped (crash_loop, config
    // latch): settle it here, before the gate below reads it — and only
    // OUTSIDE an in-flight operation (gate above): a cold-restart replace
    // arms its pending before the stop/preflight and may legitimately still
    // be running when that deadline lapses; failing it from a manual repair
    // would strand the operation's own obligation. The pure walk reads an
    // expired pending as absent — the same verdict without the write.
    if (settle) evaluatePendingReplacementDeadline({ onExpired: markReplacementNotReady });
    // An unresolved pending replacement blocks tick-driven repair: a child
    // we just relaunched (or cold-restarted) is still inside its ready
    // budget, and a Doctor + replace on top of it would recycle a gateway
    // that may be seconds from ready. Only its exit or the deadline ends the
    // obligation; a forced (manual) repair supersedes it instead.
    if (!force && pendingReplacementStanding()) {
      const pending = state.pendingReplacement;
      const skipKey = `${source}:${pending.source}:${pending.requestedAtMs ?? ""}`;
      if (settle && lastRepairPendingSkipKey !== skipKey) {
        lastRepairPendingSkipKey = skipKey;
        logEvent(
          "repair",
          source,
          "skipped",
          {
            reason: "replacement_pending",
            pendingSource: pending.source,
            pid: pending.launcherPid ?? null,
            generation: pending.generation ?? null,
          },
          correlationId,
        );
      }
      return { ok: false, skipped: true, reason: "replacement_pending" };
    }
    if (settle) lastRepairPendingSkipKey = null;
    return { ok: true };
  };

  // Read the same admission state before taking the lifecycle lock and again
  // under its ownership: no automatic budget or recovery latch is a cached
  // grant.
  const readRepairAdmission = ({ source, correlationId, force = false, resumePaused = false }) => {
    if (resumePaused && autoRepairPauseActive()) {
      clearAutoRepairPause({ reason: "operator_resume", source, correlationId });
    }
    return decideRepairAdmission({ source, correlationId, force, settle: true });
  };

  // The route's preview after a failed restart (bug #137): the verdict
  // readRepairAdmission({ source: "restart_failure_preview" }) would reach,
  // without any of its writes. `{ ok: true } | { ok: false, reason, attempts?,
  // limit?, pause? }`.
  const peekRepairAdmission = () => {
    const { skipped, ...admission } = decideRepairAdmission({
      source: "restart_failure_preview",
    });
    return admission;
  };

  const runRepair = async ({
    source,
    correlationId,
    force = false,
    // Stage 3 (Codex 10 c): the explicit one-shot operator resume of a
    // latched auto-repair pause (triggerRepair({ force: true })).
    resumePaused = false,
    // The Repair button's box lock wait (undefined: the configured wait).
    boxLockWaitMs = undefined,
    signal = null,
  }) => {
    const manual = source === "manual";
    const boxLockSignal = manual ? (signal || getRequestAbortSignal()) : signal;
    if (manual && boxLockSignal?.aborted) {
      return { ok: false, skipped: true, reason: "box_lock_aborted" };
    }
    // kWatchdogMaxRepairAttempts is ENFORCED for automatic sources (the gate
    // below, TODOS F015); this notice fires once the count reaches it, from
    // both failure shapes (Doctor failed / relaunch failed), and says what
    // actually stops: Doctor. Crash relaunches continue — a total pause is
    // reserved for a proven structural cause (state.autoRepairPaused).
    const notifyIfRepairAttemptsExhausted = async () => {
      if (state.repairAttempts < kWatchdogMaxRepairAttempts) return;
      if (diskFullHold.active()) return;
      const repairLabel =
        actionsForState("down", { operationActive: false }).find(
          (entry) => entry.id === "repair",
        )?.label ?? "Repair";
      await notify(
        [
          kNoticeHeader,
          withViewLogsSuffix(
            `🔴 Auto-repair attempts exhausted (${state.repairAttempts}/${kWatchdogMaxRepairAttempts})`,
          ),
          "Doctor (`doctor --fix`) will not run again automatically until a relaunched gateway is verified healthy; crash relaunches continue with backoff.",
          `Use ${repairLabel} from the Watchdog tab to run Doctor again.`,
        ].join("\n"),
        correlationId,
        "crash",
        { id: `repair-attempts-exhausted-${state.repairAttempts}-${utcDayBucket()}` },
      );
    };
    const initialAdmission = readRepairAdmission({ source, correlationId, force, resumePaused });
    if (!initialAdmission.ok) return initialAdmission;
    // Serialize with route restarts / boot: background
    // recovery SKIPS when another lifecycle operation holds the lock — a
    // repair must never run doctor mutations or launch a gateway under a
    // live restart. Leased at the Doctor ceiling PLUS the cold-restart budget:
    // a `replace` that follows a full-length doctor run must still own the
    // lock (the default lease equalled the Doctor ceiling alone).
    let releaseLifecycleLock = null;
    let repairTimeoutMs = kRepairTimeoutMs;
    try {
      repairTimeoutMs = resolveDoctorTimeoutMs(kRepairTimeoutMs) ?? kRepairTimeoutMs;
    } catch {}
    const operation = createRepairOperation({
      isCurrent: () => !state.stopRequested && holdStillValid(releaseLifecycleLock),
    });
    releaseLifecycleLock = gatewayLifecycleLock
      ? gatewayLifecycleLock.tryAcquire("repair", {
          leaseMs: repairTimeoutMs + kRepairCleanupAllowanceMs + kGatewayRestartOperationBudgetMs,
          cleanup: operation.cleanup,
        })
      : null;
    if (gatewayLifecycleLock && !releaseLifecycleLock) {
      logEvent(
        "repair",
        source,
        "skipped",
        { reason: "lifecycle_operation_in_progress" },
        correlationId,
      );
      return { ok: false, skipped: true, reason: "operation_in_progress" };
    }
    // The explicit resume was spent on the pause present at request time.
    // A pause established since requires a new human action.
    const ownedAdmission = readRepairAdmission({ source, correlationId, force });
    if (!ownedAdmission.ok) {
      await releaseLifecycleLock?.();
      return ownedAdmission;
    }
    const repairPolicy = createGatewayMutationPolicy({ lock: gatewayLifecycleLock });
    const admission = repairPolicy.read({ hold: releaseLifecycleLock });
    if (admission) {
      await releaseLifecycleLock?.();
      logEvent("repair", source, "skipped", { reason: admission.code }, correlationId);
      return { ok: false, skipped: true, reason: admission.code };
    }
    let livePid = null;
    let livenessUnknown = false;
    try {
      const serving = discoverServingIdentity?.();
      const pids = new Set([state.servingRootPid, state.servingPid, state.incumbentConflict?.holderPid,
        serving?.rootPid, serving?.workerPid, ...(serving?.pids || [])]);
      livePid = [...pids].find((pid) => pid != null && pidAlive(pid) !== false) ?? null;
    } catch {
      livenessUnknown = true;
    }
    if (livenessUnknown) {
      await releaseLifecycleLock?.();
      const reason = "gateway_liveness_unknown";
      const skipKey = `${source}:${state.servingSeq}:${reason}:${livePid}`;
      if (lastRepairLivenessSkipKey !== skipKey) {
        lastRepairLivenessSkipKey = skipKey;
        logEvent("repair", source, "skipped", {
          reason,
          pid: livePid,
          hint: "Doctor requires a stopped gateway. Restart the gateway or stop it before running Doctor.",
        }, correlationId);
      }
      return { ok: false, skipped: true, reason };
    }
    lastRepairLivenessSkipKey = null;
    // Operator box lock (box-lock.js), taken after the lifecycle lock and
    // held from Doctor through the replace to the end of the repair. An
    // automatic repair never waits: it is skipped and a later tick retries.
    // The Repair button waits up to the configured time, then refuses.
    let boxHold = null;
    let boxRc = 1;
    const boxLock = getBoxLock();
    if (boxLock.enabled) {
      try {
        boxHold = await boxLock.acquire({
          step: "doctor-fix",
          by: manual ? "api:repair" : `watchdog:repair_${source}`,
          waitMs: manual ? boxLockWaitMs : 0,
          maxWaitMs: manual ? kBoxLockHttpMaxWaitMs : undefined,
          signal: manual ? boxLockSignal : null,
          background: !manual,
          opId: correlationId,
        });
      } catch (error) {
        if (!isBoxLockError(error)) throw error;
        await releaseLifecycleLock?.();
        const skipKey = `${source}:${error.code}:${error.holder?.started_at || ""}`;
        if (manual || lastBoxLockRepairSkipKey !== skipKey) {
          lastBoxLockRepairSkipKey = skipKey;
          logEvent("repair", source, "skipped", { reason: error.code, holder: error.holder ?? null }, correlationId);
        }
        return { ok: false, skipped: true, reason: error.code, statusCode: error.statusCode, message: error.message, hint: error.hint, boxLock: boxLockErrorBody(error).boxLock };
      }
    }
    if (manual && boxLockSignal?.aborted) {
      boxHold?.release(1);
      await releaseLifecycleLock?.();
      return { ok: false, skipped: true, reason: "box_lock_aborted" };
    }
    const inBoxLock = (fn) => (boxHold ? boxHold.run(fn) : fn());
    if (force) {
      state.configurationErrorActive = false;
    }

    state.operationInProgress = true;
    activeRepairOperations.add(operation);
    operation.start(repairTimeoutMs);
    // Charge admission exactly once. Doctor success is still an attempt when
    // its replacement later exits, times out, or loses lifecycle ownership.
    let attempt = null;
    try {
      attempt = { id: ++state.repairAttemptSeq, correlationId, source };
      state.activeRepairAttempt = attempt;
      state.repairAttempts += 1;
      logEvent("repair_attempt", source, "running", { attemptId: attempt.id,
        attempts: state.repairAttempts }, correlationId);
      const result = livePid !== null
        ? { skipped: true, reason: "gateway_running", pid: livePid }
        : await inBoxLock(() => operation.read(() => operation.runWriter(() => repairRunner
        ? repairRunner({ correlationId,
            timeoutMs: repairTimeoutMs, signal: operation.signal, deadlineAt: operation.deadlineAt, operation })
        : clawCmd("doctor --fix --yes", {
            quiet: true,
            timeoutMs: repairTimeoutMs,
            signal: operation.signal,
          }))));
      operation.finishWork();
      await operation.cleanup.wait();
      // The lock may have been force-released while Doctor ran (lease
      // expiry): a successor may own the gateway now, so nothing below may
      // launch or mutate lifecycle/attempt state.
      if (!holdStillValid(releaseLifecycleLock) || operation.signal.aborted || state.stopRequested) {
        logEvent(
          "repair",
          source,
          "skipped",
          { reason: "lease_expired", doctorOk: !!result?.ok },
          correlationId,
        );
        return { ok: false, skipped: true, reason: "lease_expired" };
      }
      const relaunchBlocker = repairPolicy.read({ hold: releaseLifecycleLock });
      if (relaunchBlocker) return { ok: false, skipped: true, reason: relaunchBlocker.code };
      if (state.configurationErrorActive && !force) {
        return { ok: false, skipped: true, reason: "configuration_error" };
      }
      const ok = livePid !== null || !!result?.ok;
      logEvent(
        "repair",
        source,
        result?.skipped ? "skipped" : ok ? "ok" : "failed",
        result,
        correlationId,
      );
      if (ok) {
        // The incumbent IS the problem after a sustained degradation:
        // `replace` recycles a live one through the verified cold-restart
        // path and spawns fresh when nothing answers. No counter reset here —
        // repairAttempts/crashTimestamps/awaitingAutoRepairRecovery reset only
        // when the verifier records replacement_ready.
        const relaunch = await inBoxLock(() => runVerifiedRelaunch({
          source: "repair",
          correlationId,
          hold: releaseLifecycleLock,
          intent: "replace",
          signal: operation.signal,
          isCurrent: () => !state.stopRequested,
        }));
        const verdict = relaunch.verdict;
        if (verdict === kRestartVerdicts.LEASE_EXPIRED) {
          return {
            ok: false,
            skipped: true,
            reason: "lease_expired",
            verdict,
            launchedGateway: false,
            result,
          };
        }
        // The incumbent answered the pre-replace probe healthy (it recovered
        // during Doctor, or the operator restarted it): nothing to replace —
        // the verify probe below certifies it like any green tick.
        const retained =
          verdict === kRestartVerdicts.CHILD_RETAINED ||
          verdict === kRestartVerdicts.INCUMBENT_ADOPTED;
        if (verdict !== kRestartVerdicts.REPLACEMENT_PENDING && !retained) {
          // launch_aborted / launch_failed / replacement_failed: Doctor ran
          // but nothing replaced the gateway — an honest failure, never
          // "awaiting health check". Lifecycle stays as the failure left it.
          // Counted like a failed Doctor run, and (automatic sources) the
          // ladder waits for a recovery before another repair: a wedged
          // incumbent that refuses `gateway stop` must not re-run
          // doctor --fix + stop on every failing tick.
          state.health = "unhealthy";
          if (source !== "manual") {
            state.pendingRecoveryNoticeSource = source;
            state.awaitingAutoRepairRecovery = true;
            // The ladder lifts this latch itself once the incumbent it could
            // not replace is gone (pidGone).
            state.failedReplacement = {
              pid: relaunch.pid ?? null,
              verdict,
              at: Date.now(),
            };
          }
          await notifyAutoRepairOutcome({
            source,
            correlationId,
            ok: false,
            attempts: state.repairAttempts,
          });
          await notifyIfRepairAttemptsExhausted();
          return {
            ok: false,
            reason: verdict,
            verdict,
            verifiedHealthy: false,
            launchedGateway: false,
            pending: false,
            result,
          };
        }
        // A fresh spawn reads running/unknown until the verify probe (as
        // before); a cold restart's lifecycle belongs to its launch
        // notification and settle probe (restarting → running | stopped); a
        // retained/adopted incumbent keeps whatever the probe said.
        if (!relaunch.coldRestart && !retained) {
          state.health = "unknown";
          state.lifecycle = "running";
        }
        const verify = await runHealthCheck({
          allowDuringOperation: true,
          source: "repair_verify",
          allowAutoRepair: false,
        });
        // Green + ready + identity-clear, and not the mid-restart
        // short-circuit: only that certifies the replacement.
        const verifiedHealthy = !!(
          verify &&
          verify.probeOk &&
          verify.healthy &&
          verify.ready &&
          verify.identityClear &&
          !verify.midRestart
        );
        await notifyAutoRepairOutcome({
          source,
          correlationId,
          ok: true,
          verifiedHealthy,
          attempts: state.repairAttempts,
        });
        // Either way this is the verify-miss latch (a relaunched child not yet
        // proven), not a failed replacement: the lift-by-pid rule must not
        // apply to it.
        state.failedReplacement = null;
        if (!verifiedHealthy && source !== "manual") {
          state.pendingRecoveryNoticeSource = source;
          state.awaitingAutoRepairRecovery = true;
        } else {
          state.pendingRecoveryNoticeSource = "";
          state.awaitingAutoRepairRecovery = false;
        }
        // Read AFTER the verify probe: a replacement the verifier already
        // certified reports replacement_ready, not the pre-probe pending.
        const settledVerdict = state.lastRepairVerdict ?? verdict;
        boxRc = 0;
        return {
          ok: true,
          verifiedHealthy,
          launchedGateway: !retained,
          pending: settledVerdict === kRestartVerdicts.REPLACEMENT_PENDING,
          verdict: settledVerdict,
          result,
        };
      }

      state.health = "unhealthy";
      if (summarizeDoctorResult(result).reason === "disk_full" && holdForDiskFull({ source, correlationId })) {
        return { ok: false, reason: "disk_full", result };
      }
      await notifyAutoRepairOutcome({
        source,
        correlationId,
        ok: false,
        attempts: state.repairAttempts,
      });
      await notifyIfRepairAttemptsExhausted();
      return { ok: false, result };
    } catch (error) {
      if (operation.signal.aborted) {
        logEvent("repair", source, "failed", { code: error.code || "operation_cancelled" }, correlationId);
        return { ok: false, reason: error.code || "operation_cancelled" };
      }
      if (!holdStillValid(releaseLifecycleLock)) {
        return { ok: false, skipped: true, reason: "lease_expired" };
      }
      logEvent("repair", source, "failed", { attemptId: attempt?.id ?? null,
        error: String(error?.message || error).slice(0, 300) }, correlationId);
      state.health = "unhealthy";
      await notifyIfRepairAttemptsExhausted();
      return { ok: false, result: { ok: false }, reason: "repair_failed" };
    } finally {
      if (state.activeRepairAttempt === attempt) state.activeRepairAttempt = null;
      await finishRepairOperation(operation, releaseLifecycleLock);
      boxHold?.release(boxRc);
      // Re-probe immediately at operation end — reality changed (or didn't);
      // never leave a stale lifecycle (e.g. crash_loop) standing for up to
      // 120s while the gateway is already back. Resync only: letting this
      // probe start another repair would chain repair → probe → repair
      // without a timer gap while the gateway is down.
      void runHealthCheck({
        source: "operation_end",
        allowDuringOperation: true,
        allowAutoRepair: false,
      });
    }
  };

  // Structured result for a PASSED liveness probe. Truthiness stays "the
  // liveness probe passed" for every legacy call site (bootstrap loop, settle
  // demotion, resume-channels, …): a failed probe returns false, a passed one
  // returns this object. runRepair reads the fields — verifiedHealthy needs
  // probeOk && healthy && ready && identityClear && !midRestart.
  const probePassed = (fields = {}) => ({
    probeOk: true,
    healthy: state.health === "healthy",
    ready: state.readiness === "ready",
    identityClear:
      !state.pendingReplacement || !!state.pendingReplacement.identityObservedAt,
    midRestart: false,
    verdict: null,
    ...fields,
  });
  // The verdict a tick reports for the pending replacement it captured:
  // still open → replacement_pending, resolved (failed / superseded) under
  // the tick → replacement_failed, none captured → null.
  const pendingVerdict = (pending) =>
    pending
      ? state.pendingReplacement
        ? kRestartVerdicts.REPLACEMENT_PENDING
        : kRestartVerdicts.REPLACEMENT_FAILED
      : null;

  // Liveness writes for a green /health, split at the claim (#87 Y1 / R5).
  //
  // applyLivenessPortTruth — step 1, BEFORE the claim, and re-asserted right
  // after it: only what the answering port proves — the failure counters,
  // the degraded episode and health itself. A probe later discarded at fence
  // 2/3 leaves nothing else standing. Idempotent.
  const applyLivenessPortTruth = () => {
    state.startupConsecutiveHealthFailures = 0;
    state.degradedConsecutiveFailures = 0;
    // Keep the retry counter: readiness below can re-degrade (green /health,
    // failing /readyz) and re-arm in this tick.
    clearDegradedHealthCheckTimer({ resetBackoff: false });
    state.health = "healthy";
    state.degradedSince = null;
    state.degradedReason = null;
    state.healthConfirmedSinceLaunch = true;
  };
  // applyLivenessLatches — AFTER the claim only: the lifecycle flip and every
  // latch a green answer releases (last exit, backoff, conflict, grace,
  // expected-restart window, crash recovery, uptime).
  // These describe the port whoever answers it; recovery, the incident
  // close, the pause tick and the repair/crash counter reset still wait for the
  // identity gate below. Idempotent.
  const applyLivenessLatches = ({ wasUnhealthy }) => {
    if (!expectedRestartOwner) clearExpectedRestartWindow();
    state.lifecycle = "running";
    state.lastExit = null;
    state.prelaunchHook = null;
    state.backoffUntilMs = 0;
    state.backoffAttempt = 0;
    state.incumbentConflict = null;
    state.incumbentGraceUntilMs = null;
    state.incumbentGracePid = null;
    state.conflictRelaunchTimestamps = [];
    state.lastConflictRepairSkipSource = null;
    if (!state.uptimeStartedAt || wasUnhealthy)
      state.uptimeStartedAt = Date.now();
    state.crashRecoveryActive = false;
  };

  // "Up but not recovered" tail shared by the two non-incident pending
  // outcomes of a green /health (#87 A3 / X1): one deduped pending row keeps
  // an open incident open (the tracker appends on readinessPending), the
  // pending replacement's deadline still runs (it is certified only by a
  // `ready` observation) and the tick reports ready:false. NOT an incident,
  // NOT a degradation, no hooks, no notice.
  //   transitional  /readyz consumed a starting|draining body inside the
  //                 ready budget — marker {readinessStatus}; `recheck` arms
  //                 the 5s cadence outside the bootstrap loop (one shot per
  //                 observation, #87 R7)
  //   held          the X1 recovery hold — marker {readinessProbe}; health /
  //                 the retry loop (or the recheck shot) were restored when
  //                 the hold was decided (R6), so no recheck here
  const recordPendingReadinessRow = ({
    source,
    correlationId,
    parsed,
    pending,
    key,
    marker,
    recheck = false,
  }) => {
    countPendingProbeRow({
      key,
      source,
      correlationId,
      marker,
      details: parsed.details || { ok: true },
    });
    if (recheck) scheduleTransitionalRecheck();
    evaluatePendingReplacementDeadline();
    return probePassed({ ready: false, verdict: pendingVerdict(pending) });
  };

  // Success branch of runHealthCheck — ordering is the contract (#87):
  //
  //   [fence 1 after /health: superseded (newer verdict / generation / repair) → return false;
  //             lifecycle left running AND ≠ lifecycleAtStart (exit/stop landed) → return false, RT5]
  //   probe ok ─▶ [fence 1 passed] ─▶ 1. applyLivenessPortTruth()   (pre-claim: failure counters,
  //                                        │   degraded episode, health="healthy" — nothing else)
  //                                        ▼
  //                                   2. evaluateReadiness (try/catch): await /readyz
  //                                        ├─ [fence 2 after /readyz: superseded → no writes;
  //                                        │   NO await follows — the safe-mode axis is
  //                                        │   committed post-claim, G2]
  //                                        │ threw → readiness fails open below
  //                                        ▼
  //   [fence 3: superseded → return false, nothing written;
  //             lifecycle left running AND ≠ lifecycleAtStart during the /readyz
  //             await (launch/exit/stop landed) → identity only]
  //   claimProbe() · applyLivenessPortTruth() again (Y1: both axes commit together)
  //   · applyLivenessLatches() (R5: lifecycle "running", lastExit, backoff, conflict, grace,
  //     expected-restart window, crash recovery, uptime — post-claim only)
  //   · applyReadinessObservation() (R3: telemetry, the safe-mode commit — state + safe_mode
  //     row, notices DETACHED (G2) — probe-error rows, transitional clock / X2 expiry,
  //     classification — all post-claim)
  //                    │
  //     ┌──────────────┼─────────────────────────┬──────────────────────────────┐
  //     ▼              ▼                         ▼                              ▼
  //  ready / unknown   not_ready (real)     not_ready (transitional)    probe error while the episode
  //  (a fail-open      applyReadinessVerdict starting|draining           key is set / transitional /
  //   ends an open                          inside the ready budget     not_ready: unavailable|timeout|
  //   episode with                                                      malformed → X1 recovery hold,
  //   ok {assumed} +                                                    DECIDED HERE (R6): health
  //   clears the key)                                                   degraded + retry re-armed (Y2)
  //     │              │                         │                      unless transitional → one
  //     │              │                         │                      recheck shot (R7); the key
  //     │              │                         │                      survives a liveness flap (RT2)
  //     ▼              ▼                         ▼                              ▼
  //   3. identity gate: pendingReplacement unobserved? ─▶ health_check/ok {replacementPending}
  //     │  (liveness only: no recovery, no incident close, no pause tick,
  //     │   no counter reset; deadline evaluated after this result)
  //     ▼              ▼                         ▼                              ▼
  //   recovery row   health = degraded      health stays healthy;      3b. no recovery, no unknown
  //   + notice       (readiness),           deduped ok {readinessPending,   write; deduped ok
  //   closeIncident  degradedReason          readinessStatus}; deadline   {readinessPending,
  //   health_check   readiness_failing;      evaluated; NO incident,     readinessProbe}; bounded by
  //   /ok row        gateway_readiness       NO hooks, NO notice; 5s     the ready budget → fail
  //   resetDegraded  incident opens when     cadence (bootstrap loop or  open with
  //   RetryBackoff   none is open;           one transitional recheck    readiness_probe_error
  //   pause tick     readiness_degraded/     shot per observation) until {recoveryAssumed}; 404
  //   verify pending failed row on the       ready or the budget expires fails open at once
  //   → ok{verified} transition; Doctor      (X2 → real not_ready)      (both pending rows via
  //   + counter      DETACHED; ok                                       recordPendingReadinessRow)
  //   reset          {readinessPending}
  //                  (deduped); pause clock reset;
  //                  one "up but not ready"
  //                  notice; incident open
  //     │
  //   [fence 4 after the recovery notice: superseded → return false;
  //             lifecycle ≠ running (an exit/stop landed mid-notice — the claim's latches
  //             wrote "running", G1) → identity only, nothing more written;
  //             pending moved → no reset]
  //
  //   Impossible by construction: a recovery notice with health != healthy; a pause tick
  //   with readiness not_ready; restart ok without an observed identity; an older
  //   probe's readiness landing over a newer probe's verdict (fences 2–4); a discarded
  //   probe flipping lifecycle or releasing a latch (R5); a fenced write after an await (R3);
  //   a green /health answer writing "healthy" over a crash exit that landed mid-probe (RT5);
  //   a relaunched gateway inheriting the previous generation's hold or episode key (T-e, RT1);
  //   a liveness flap turning the next /readyz transport error into an assumed recovery (RT2 —
  //   for a `starting` gateway too, F1) or restarting a transitional gateway's X2 budget (F1);
  //   an exit landing during the recovery notice letting the old green probe close the NEW
  //   crash's incident, write its ok row or reset its counters (G1); a "channels resumed"
  //   notice from an older probe over channels a newer probe's body still named suppressed (G2).
  const applyHealthyProbeResult = async ({
    probe,
    source,
    correlationId,
    parsed,
  }) => {
    const recoveredFromCrashLoop = state.lifecycle === "crash_loop";
    const shouldNotifyRecovery =
      !!activeIncidentKey ||
      recoveredFromCrashLoop ||
      !!state.pendingRecoveryNoticeSource ||
      state.awaitingAutoRepairRecovery;
    const healthAtStart = state.health;
    // 1. Liveness port truth: /health answered — failure counters, degraded
    // episode and health only (R5: the lifecycle flip and the latches wait
    // for the claim, so a probe discarded below leaves nothing standing).
    applyLivenessPortTruth();
    // 2. Readiness BEFORE recovery: a green /health over a failing /readyz
    // must not announce recovery, close the incident or feed the pause clock.
    // Nothing is written here (R3): the observation is consumed after the
    // claim.
    let readinessResult = null;
    let readinessError = null;
    try {
      readinessResult = await evaluateReadiness(probe);
    } catch (err) {
      readinessError = err;
    }
    // Fence 3: a newer probe applied its verdict, or a launch / repair
    // admission landed during the readiness await — this probe's verdict is
    // stale and must not touch readiness (E2). A lifecycle that LEFT running
    // during the /readyz await (exit, stop, expected restart —
    // every event lifecycle is non-running; the /health await is fence 1's,
    // RT5) owns state too: record nothing. An unchanged
    // non-running lifecycle (crashed / crash_loop) is the gateway coming
    // back and proceeds (R5 — the latch below flips it); a move TO running
    // (an older probe's latch, an adoption, a benign exit) is not an event.
    if (readinessResult?.superseded || isProbeSuperseded(probe)) {
      logSupersededProbe(probe);
      return false;
    }
    if (state.lifecycle !== "running" && state.lifecycle !== probe.lifecycleAtStart) {
      return probePassed({ identityClear: false });
    }
    // This probe's verdict applies: newest completed wins from here (#87 B1).
    claimProbe(probe);
    // Y1: an older probe's liveness FAILURE may have committed during the
    // readyz await (degraded, retry armed). The newest completed probe owns
    // BOTH axes, so re-assert the port truth and apply the latches (R5)
    // before the readiness write.
    const wasUnhealthy = healthAtStart !== "healthy" || state.health !== "healthy";
    applyLivenessPortTruth();
    applyLivenessLatches({ wasUnhealthy });
    // R3: the /readyz observation is consumed only now — post-claim.
    const readinessOutcome = readinessError
      ? null
      : applyReadinessObservation(readinessResult.observation, source, correlationId);
    let recoveryHeld = false;
    if (readinessError) {
      failOpenReadiness({ source, correlationId, kind: "error" });
      logEvent(
        "readiness_probe_error",
        source,
        "failed",
        { error: String(readinessError?.message || readinessError).slice(0, 200) },
        correlationId,
      );
    } else if (!readinessOutcome.probed) {
      // X1 recovery hold: the last CONSUMED /readyz in THIS gateway
      // generation said not ready and this one could not be read at all
      // (transport kind). Assuming recovery here is what manufactured the
      // issue's false "running again"; hold instead, bounded by the ready
      // budget. The tell is the open episode key (readinessDegradedKey — it
      // survives a liveness flap, which resets `readiness` to "unknown", and
      // is cleared only by a ready body, a fail-open or a generation change;
      // #87 RT2) or the transitional clock (readinessTransitionalSinceMs —
      // this generation consumed a `starting` / `draining` body still inside
      // its budget; the key is never set for those, and the clock survives a
      // flap the same way, #87 F1); `readiness === "not_ready"` is the
      // same-tick tell for both. `unsupported` (404 — endpoint gone) and
      // `unconfigured` fail open at once. Every launch/exit/stop resets the
      // axis, the key AND the clock, so a fresh gateway never inherits a
      // hold (E1, R1).
      const kind = readinessOutcome.kind ?? null;
      const lastConsumedNotReady =
        state.readinessDegradedKey !== "" ||
        state.readinessTransitionalSinceMs != null ||
        isReadinessTransitional() ||
        state.readiness === "not_ready";
      if (kReadinessTransportErrorKinds.has(kind) && lastConsumedNotReady) {
        const heldMs = Date.now() - (state.readinessProbeErrorSinceMs ?? Date.now());
        if (heldMs > kGatewayRestartReadyTimeoutMs) {
          logEvent(
            "readiness_probe_error",
            source,
            "failed",
            { kind, recoveryAssumed: true, heldMs },
            correlationId,
          );
          failOpenReadiness({ source, correlationId, kind });
        } else {
          recoveryHeld = true;
          // Y2, decided HERE — before the identity gate (R6), so a held probe
          // that leaves through step 3 (pending replacement unobserved) still
          // keeps its retry loop. For a REAL not_ready the hold restores the
          // degraded health the readiness path would have written and
          // re-arms the retry loop (step 1 wrote healthy, which would starve
          // canArmDegradedRetry and let the hold drift to the 120s timer); a
          // transitional not_ready keeps health healthy and takes the 5s
          // recheck cadence instead (R7) — decided from the generation's
          // transitional clock, so the flavour survives a liveness flap too
          // (#87 F1: the axis reads unknown, but the phase was `starting`).
          if (consumedTransitionalNotReady()) {
            scheduleTransitionalRecheck();
          } else {
            state.health = "degraded";
            state.degradedReason = kDegradedReasons.READINESS_FAILING;
            scheduleDegradedHealthCheck();
          }
        }
      } else {
        failOpenReadiness({ source, correlationId, kind });
      }
    } else if (readinessOutcome.transitional) {
      state.readiness = "not_ready";
      state.readinessReason = readinessOutcome.status;
    } else {
      applyReadinessVerdict({ probe, source, correlationId, outcome: readinessOutcome });
    }
    // 3. Identity gate: while a replacement is pending and unobserved, this
    // green answer may be an incumbent's — record liveness only.
    const pending = state.pendingReplacement;
    if (pending && !pending.identityObservedAt) {
      tryObservePendingIdentityFromSnapshot(pending);
    }
    if (pending && !pending.identityObservedAt) {
      countPendingProbeRow({
        key: `replacement:${pending.launcherPid ?? "?"}:${pending.generation ?? "?"}`,
        source,
        correlationId,
        marker: {
          replacementPending: true,
          pid: pending.launcherPid ?? null,
          generation: pending.generation ?? null,
        },
        details: parsed.details || { ok: true },
      });
      evaluatePendingReplacementDeadline({ onExpired: markReplacementNotReady });
      return probePassed({ identityClear: false, verdict: pendingVerdict(pending) });
    }
    // 3b. X1 recovery hold: this generation's last consumed /readyz said not
    // ready and this probe's /readyz could not be read. No recovery, no
    // "unknown" write: one deduped pending row (the incident stays open —
    // tracker appends on readinessPending). Health and the retry loop (or
    // the transitional recheck shot) were restored when the hold was decided
    // above (R6), so no recheck is armed here.
    if (recoveryHeld) {
      const kind = readinessOutcome.kind;
      return recordPendingReadinessRow({
        source,
        correlationId,
        parsed,
        pending,
        key: `readiness:probe_${kind}`,
        marker: {
          readinessPending: true,
          readinessReason: `readiness probe ${kind}`,
          readinessProbe: kind,
        },
      });
    }
    // 4. Up but not ready: liveness recovered, readiness did not.
    if (state.readiness === "not_ready") {
      // 4a. Transitional (starting|draining inside the ready budget): never an
      // incident, never a degradation, no hooks, no notice (#87 A3).
      if (isReadinessTransitional()) {
        const status = state.readinessStatus;
        return recordPendingReadinessRow({
          source,
          correlationId,
          parsed,
          pending,
          key: `readiness:${status}`,
          marker: { readinessPending: true, readinessReason: status, readinessStatus: status },
          recheck: true,
        });
      }
      if (!activeIncidentKey) openIncident("gateway_readiness");
      const reason = state.readinessReason || "readiness checks failing";
      countPendingProbeRow({
        key: `readiness:${reason}`,
        source,
        correlationId,
        marker: { readinessPending: true, readinessReason: reason },
        details: parsed.details || { ok: true },
      });
      state.degradedReason = kDegradedReasons.READINESS_FAILING;
      // A green /health over a failing /readyz must not clear a pause: the
      // pause health clock hears "unhealthy".
      notePauseUnhealthy();
      // `reason` echoes /readyz component names (gateway/plugin-controlled
      // text): strip link/markup syntax before it reaches the alert channel.
      await notifyOncePerIncident(
        "gateway_not_ready",
        [
          "🐺 *AlphaClaw Watchdog*",
          withViewLogsSuffix(
            `🟡 Gateway is up but not ready — ${sanitizeNotificationText(reason).replace(
              /\bhttps?:\/\/\S+/gi,
              "[link removed]",
            )}`,
          ),
        ].join("\n"),
        correlationId,
        "health_check",
        { verbose: true },
      );
      maybeRepairFailedPluginReload({ correlationId });
      // A pending that expires on a not-ready tick keeps readiness_failing as
      // the reason (the port answers; the components are what is wrong) —
      // the failed row still names replacement_not_ready.
      evaluatePendingReplacementDeadline();
      return probePassed({ verdict: pendingVerdict(pending) });
    }
    // 5. Healthy and identity-clear: recovery.
    crashRecovery?.cancel("recovery_verified");
    flushPendingProbeRun();
    if (shouldNotifyRecovery) {
      logEvent(
        "recovery",
        source,
        "ok",
        {
          previousLifecycle: recoveredFromCrashLoop ? "crash_loop" : null,
          previousRecoverySource: state.pendingRecoveryNoticeSource || null,
          health: "healthy",
        },
        correlationId,
      );
      // Recovery names the resolving action so the alert thread reads as a
      // closed incident, not a mystery flip back to green.
      const resolvedBy = state.pendingRecoveryNoticeSource
        ? "Recovered after automatic repair."
        : recoveredFromCrashLoop
          ? "The instability cleared — the gateway stayed up."
          : null;
      // An ASSUMED recovery — readiness failed open (the hold outlived the
      // ready budget, a 404 `unsupported`, an `unconfigured` URL or a thrown
      // evaluation) — says so (#87 F7): the port answers and /health is
      // green, but no /readyz body vouched for it. Same notice, same key,
      // same quiet-mode class.
      const readinessUnverified = state.readiness === "unknown";
      await notifyOncePerIncident(
        "gateway_healthy_again",
        [
          "🐺 *AlphaClaw Watchdog*",
          withViewLogsSuffix(
            `🟢 Gateway running again${readinessUnverified ? " — readiness unverified" : ""}`,
          ),
          ...(resolvedBy ? [resolvedBy] : []),
        ].join("\n"),
        correlationId,
        "recovery",
        { verbose: true },
      );
    }
    // Fence 4: a notification await can overlap a newer probe's verdict, a
    // newly admitted Doctor, a launch, or a replacement's failure/
    // supersession. This older green result must not clear the newer
    // attempt's counter, recovery latch, or obligation.
    if (isProbeSuperseded(probe)) {
      logSupersededProbe(probe);
      return false;
    }
    // Fence 4, lifecycle (#87 G1): an exit or stop that landed during the
    // recovery-notice await moves no serving generation (only a launch
    // does), so the identity test above cannot see it — yet handleCrashExit
    // already owns lifecycle "crashed" and the incident it kept open. The
    // claim's latches wrote "running" (applyLivenessLatches), so ANY other
    // lifecycle here is that newer event; lifecycleAtStart is no baseline any
    // more — a probe that STARTED crashed (the gateway coming back, R5) and
    // saw a second crash mid-notice must latch too. Record nothing more: no
    // incident close, no ok row, no backoff reset, no pause health tick.
    if (state.lifecycle !== "running") {
      return probePassed({ healthy: false, ready: false, identityClear: false });
    }
    if (state.pendingReplacement !== pending) {
      return probePassed({ healthy: false, ready: false, identityClear: false });
    }
    // The failed restart's note (bug #137) ends at the first identity-clear
    // green probe; the recovery is the watchdog's own when the note rode a
    // planned restart of ours into the generation that just answered.
    const failureNote = activeRestartFailureNote();
    if (failureNote) {
      clearRestartFailureNote();
      const recoveredLaunchedAt =
        normalizeLaunchTimestamp(state.gatewayLaunchedAt) ??
        normalizeLaunchTimestamp(state.servingStartedAt);
      // `restart_child`: a ready_timeout leaves the failed restart's own child
      // running (nothing was relaunched since — the note did not transfer and
      // no managed launch moved servingSeq past the one the route started).
      // `watchdog_repair`: requires a live managed launch timestamp on this
      // generation; if the launched child exited or was replaced by an
      // adopted/detached process, fail closed to `unknown` rather than
      // attributing recovery with `launchedAt: null`.
      const recoveredBy =
        failureNote.transferredToGeneration != null &&
        failureNote.transferredToGeneration === state.servingSeq &&
        state.supervisionMode === "managed" &&
        recoveredLaunchedAt != null
          ? "watchdog_repair"
          : failureNote.code === "ready_timeout" &&
              failureNote.transferredToGeneration == null &&
              !failureNote.restartChildInvalidated &&
              state.supervisionMode !== "adopted"
            ? "restart_child"
            : "unknown";
      logEvent(
        "restart",
        "restart_failure_note",
        "ok",
        {
          operationId: failureNote.operationId,
          code: failureNote.code,
          recoveredBy,
        },
        correlationId,
      );
      if (typeof onRestartFailureRecovered === "function") {
        try {
          onRestartFailureRecovered({
            operationId: failureNote.operationId,
            code: failureNote.code,
            by: recoveredBy,
            launchedAt: recoveredLaunchedAt,
            at: Date.now(),
          });
        } catch (err) {
          console.warn(`[watchdog] restart-failure recovery hook threw: ${err?.message || err}`);
        }
      }
    }
    state.pendingRecoveryNoticeSource = "";
    // The recovery notice latch ends with the recovery (it must not re-fire
    // every tick while a verified-but-not-yet-ready replacement waits);
    // repairAttempts/crashTimestamps wait for replacement_ready below.
    state.awaitingAutoRepairRecovery = false;
    state.failedReplacement = null;
    clearDiskFullHold("gateway_healthy", correlationId);
    closeIncident();
    logEvent(
      "health_check",
      source,
      "ok",
      parsed.details || { ok: true },
      correlationId,
    );
    resetDegradedRetryBackoff();
    // A paused box that comes back on its own: the pause health clock counts
    // healthy + identity-clear ticks; the hold, not one green probe, clears it.
    notePauseHealthyTick();
    // 6. Deferred replacement verification: identity observed + ready. Only
    // the obligation this tick captured AND still owns is resolved — two
    // concurrent probes (or a probe racing an exit / a newer relaunch) must
    // not book `ok {verified: true}` twice or reset counters for a
    // replacement that already failed or was superseded across the awaits.
    let verdict = null;
    if (pending && state.pendingReplacement === pending) {
      if (state.readiness === "ready") {
        resolvePendingReplacementReady(pending);
        verdict = kRestartVerdicts.REPLACEMENT_READY;
      } else {
        // Readiness unknown (D5): recovery proceeds, the obligation stays
        // open until a ready probe or the deadline.
        verdict = evaluatePendingReplacementDeadline({ onExpired: markReplacementNotReady })
          ? kRestartVerdicts.REPLACEMENT_FAILED
          : kRestartVerdicts.REPLACEMENT_PENDING;
      }
    } else if (!state.activeRepairAttempt) {
      state.repairAttempts = 0;
    }
    return probePassed({ verdict });
  };

  // Probe-detected death of an ADOPTED gateway (pid evidence only — see
  // servingProcessDeathEvidence): no exit event will ever arrive for it, so
  // the probe path books the crash itself and relaunches under the crash-
  // restart discipline. Doctor is never consulted for a dead process.
  const handleProbeDetectedDeath = ({ correlationId, evidence, probeReason }) => {
    const pid = evidence.pid;
    dropServingProcess(pid);
    try {
      memoryIdleState = "no_gateway";
      noteMemoryTrendState("no_gateway");
    } catch {}
    state.lastExitedGatewayPid = pid;
    state.exitOomKillEvidence = null;
    handleCrashExit({
      code: null,
      signal: null,
      stderrTail: [],
      correlationId,
      source: "probe_death",
      reason: "process_gone",
      evidence: { ...evidence, probeReason: String(probeReason || "").slice(0, 200) },
    });
  };

  const readOwnerLeaseSafe = () => {
    if (typeof readGatewayOwnerLease !== "function") return null;
    try {
      return readGatewayOwnerLease() || null;
    } catch {
      return null;
    }
  };
  const reclaimOwnerLeaseSafe = () => {
    if (typeof reclaimGatewayOwnerLease !== "function") return null;
    try {
      return reclaimGatewayOwnerLease() || null;
    } catch (error) {
      return { status: "unreadable", reason: "write_failed", error: { message: String(error?.message ?? error).slice(0, 200) } };
    }
  };
  // One wake at the instant OpenClaw's namespace refusal said the previous
  // gateway's heartbeat lapses, so the relaunch does not wait for the next
  // degraded tick (up to 30 s later). A newer conflict or a cleared one makes
  // the wake a no-op.
  let ownerHeartbeatLapseTimer = null;
  const crashLoopRetryTimers = new Set();
  const clearCrashLoopRetryTimers = () => {
    for (const timer of crashLoopRetryTimers) {
      clearTimeout(timer);
    }
    crashLoopRetryTimers.clear();
  };
  const clearOwnerHeartbeatLapseTimer = () => {
    if (ownerHeartbeatLapseTimer) clearTimeout(ownerHeartbeatLapseTimer);
    ownerHeartbeatLapseTimer = null;
  };
  const armOwnerHeartbeatLapseTimer = (atMs) => {
    clearOwnerHeartbeatLapseTimer();
    ownerHeartbeatLapseTimer = setTimeout(() => {
      ownerHeartbeatLapseTimer = null;
      if (state.stopRequested || state.incumbentConflict?.heartbeatLapseAtMs !== atMs) return;
      void runHealthCheck({ source: "owner_heartbeat_lapsed" });
    }, Math.max(0, atMs - Date.now()));
    ownerHeartbeatLapseTimer.unref?.();
  };
  const relaunchAfterTransientConflict = async (correlationId) => {
    if (state.operationInProgress || state.pendingReplacement) return;
    if (state.lifecycle !== "running") return;
    const kind = state.incumbentConflict?.kind ?? "state_writer_conflict";
    const windowStart = Date.now() - kWatchdogCrashLoopWindowMs;
    state.conflictRelaunchTimestamps = state.conflictRelaunchTimestamps.filter(
      (ts) => ts >= windowStart,
    );
    if (state.conflictRelaunchTimestamps.length >= kWatchdogCrashLoopThreshold) {
      crashRecovery?.cancel("crash_loop");
      state.lifecycle = "crash_loop";
      state.health = "unhealthy";
      openIncident("gateway_recovery");
      logEvent(
        "crash_loop",
        kind,
        "failed",
        {
          relaunchesInWindow: state.conflictRelaunchTimestamps.length,
          windowMs: kWatchdogCrashLoopWindowMs,
          holderPid: state.incumbentConflict?.holderPid ?? null,
          holderRole: state.incumbentConflict?.holderRole ?? null,
          ...(state.incumbentConflict?.lease ? { lease: state.incumbentConflict.lease } : {}),
        },
        correlationId,
      );
      const ownerLeaseLatched = kind === "owner_lease_held";
      void notifyOncePerIncident(
        ownerLeaseLatched ? "owner_lease_held_latched" : "state_writer_conflict_latched",
        [
          "🐺 *AlphaClaw Watchdog*",
          withViewLogsSuffix(
            ownerLeaseLatched
              ? "🔴 Gateway could not start — a gateway owner lease keeps being renewed in the state directory, so another gateway is running against it"
              : "🔴 Gateway could not start — another OpenClaw process keeps the state directory locked",
          ),
          `Relaunch attempts: ${state.conflictRelaunchTimestamps.length} in the last ${Math.floor(kWatchdogCrashLoopWindowMs / 1000)}s`,
          ownerLeaseLatched
            ? "Automatic gateway restart paused; manual action required — stop the other gateway using this state directory (a second container on the same volume?), then use Restart from the Watchdog tab."
            : "Automatic gateway restart paused; manual action required — stop the other OpenClaw process, then use Restart from the Watchdog tab.",
        ].join("\n"),
        correlationId,
        "crash",
      );
      return;
    }
    const heartbeatLapseAtMs = state.incumbentConflict?.heartbeatLapseAtMs;
    if (kind === "owner_lease_held" && Number.isFinite(heartbeatLapseAtMs)) {
      // OpenClaw 2026.10's namespace refusal: the previous gateway's
      // heartbeat is under 90 s old and upstream said when it will accept the
      // takeover. Wait exactly that long, then relaunch and let upstream
      // decide again — a holder that is still beating refuses with a new
      // countdown, and the relaunch budget above caps that loop.
      if (heartbeatLapseAtMs > Date.now()) {
        state.incumbentGraceUntilMs = heartbeatLapseAtMs;
        armOwnerHeartbeatLapseTimer(heartbeatLapseAtMs);
        return;
      }
      state.incumbentGraceUntilMs = null;
    } else if (kind === "owner_lease_held") {
      // Re-read on every tick: a lease that is being RENEWED (a live gateway
      // elsewhere on this state directory) pushes the grace out and the
      // status shows the new expiry; a lapsed one frees the relaunch.
      const lease = readOwnerLeaseSafe();
      const graceUntilMs = ownerLeaseGraceUntilMs(lease);
      if (state.incumbentConflict) {
        state.incumbentConflict = { ...state.incumbentConflict, lease: describeOwnerLease(lease) };
      }
      if (graceUntilMs > Date.now()) {
        // Before waiting out the TTL: a foreign-host holder that has missed
        // >= 3 heartbeats is provably not beating — reclaim its row (fenced on
        // owner + last beat) and relaunch now. Anything short of that
        // certainty keeps waiting; one ledger row per distinct skip reason.
        const reclaim = reclaimOwnerLeaseSafe();
        if (reclaim?.status === "reclaimed") {
          state.incumbentConflict = {
            ...state.incumbentConflict,
            lease: { ...describeOwnerLease(lease), reclaimed: true },
          };
          state.incumbentGraceUntilMs = null;
          state.lastOwnerLeaseReclaimSkip = null;
          logEvent(
            "repair",
            kind,
            "ok",
            {
              reason: "stale_owner_lease_reclaimed",
              lease: describeOwnerLease(lease),
              staleForMs: lease?.heartbeatAt ? Math.max(0, Date.now() - lease.heartbeatAt) : null,
            },
            correlationId,
          );
        } else {
          const skipReason = reclaim?.reason ?? "reclaim_unavailable";
          if (state.lastOwnerLeaseReclaimSkip !== skipReason) {
            state.lastOwnerLeaseReclaimSkip = skipReason;
            logEvent(
              "repair",
              kind,
              "skipped",
              {
                reason: skipReason,
                lease: describeOwnerLease(lease),
                waitUntil: new Date(graceUntilMs).toISOString(),
                ...(reclaim?.error ? { error: reclaim.error } : {}),
              },
              correlationId,
            );
          }
          state.incumbentGraceUntilMs = graceUntilMs;
          return;
        }
      } else {
        state.incumbentGraceUntilMs = null;
      }
    }
    await restartAfterCrash(correlationId, { source: kind });
  };

  const runHealthCheck = async ({
    allowDuringOperation = false,
    source = "health_timer",
    allowAutoRepair = true,
  } = {}) => {
    if (state.configurationErrorActive) {
      // Latched: nothing probes, but a config edit re-arms one relaunch.
      maybeRetryAfterConfigChange();
      return false;
    }
    // While an async exit resolver is classifying the last exit (handoff
    // consume ≤5s + step-aside probes), lifecycle/health still read the
    // pre-exit state; a health tick here could mark degraded or start
    // auto-repair paths racing the resolver. The resolver owns the
    // next transition — the flag clears on settle and on any newer lifecycle
    // event (advancePendingExitProbeToken).
    if (state.pendingExitClassification) return false;
    if (
      state.expectedRestartInProgress &&
      Date.now() >= state.expectedRestartUntilMs
    ) {
      clearExpectedRestartWindow();
    }
    if (state.operationInProgress && !allowDuringOperation) return false;
    const correlationId = createCorrelationId();
    state.lastHealthCheckAt = new Date().toISOString();
    state.lastHealthCheckAtMs = Date.now();
    // The probe token (#87 B1): the bump position is unchanged so the degraded
    // retry loop's `healthProbeSeq === seqBefore` skipped-tick test still
    // works; the generation fields fence every write downstream.
    healthProbeSeq += 1;
    const probe = {
      seq: healthProbeSeq,
      servingSeq: state.servingSeq,
      gatewayStartedAt: state.gatewayStartedAt,
      repairAttemptSeq: state.repairAttemptSeq,
      // Fence 3 compares against THIS, not against "running" (#87 R5): the
      // lifecycle latch is deferred to the claim, so an unchanged
      // crashed/crash_loop lifecycle is the gateway coming back and must
      // apply; a launch/exit/stop/expected restart that landed during the
      // awaits changed it and owns state.
      lifecycleAtStart: state.lifecycle,
      source,
      startedAtMs: Date.now(),
    };
    const parsed = await probeGatewayHealth();
    // The gateway may exit with EX_CONFIG while a probe is in flight. Keep the
    // latched configuration-error state from being overwritten by that result.
    if (state.configurationErrorActive) return false;
    const restartWindowActive =
      state.expectedRestartInProgress &&
      Date.now() < state.expectedRestartUntilMs;
    // Fence 1: a launch that landed mid-probe (gatewayStartedAt moved, or the
    // serving identity changed) owns state — this probe answered for a
    // predecessor; a repair admission or a NEWER probe's applied verdict
    // supersedes it the same way.
    if (isProbeSuperseded(probe)) {
      logSupersededProbe(probe);
      return false;
    }
    // Fence 1, lifecycle (#87 RT5): an exit or stop that landed during the
    // /health await does not move the serving generation (only a launch
    // does), yet handleCrashExit already owns lifecycle "crashed" / health
    // "unhealthy". This answer came from the process that just died — it
    // must not write "healthy" over that (the pre-claim port truth in
    // applyHealthyProbeResult would stand even after fence 3 returns
    // identity-only). Same test as fence 3: an unchanged non-running
    // lifecycle is the gateway coming back and proceeds.
    if (state.lifecycle !== "running" && state.lifecycle !== probe.lifecycleAtStart) {
      logSupersededProbe(probe);
      return false;
    }
    if (parsed.ok) {
      // Mid-restart "up" is not recovery: with prepare-before-stop the OLD
      // gateway still answers probes before the stop lands, and one healthy
      // probe here used to wipe the entire suppression window (then the stop
      // made the watchdog see an "unexpected" outage and start a competing
      // doctor-repair + launch under the live restart). The window ends via
      // onExpectedRestartSettled (always called when the operation ends) or
      // lease expiry — not via a probe that may be seeing the old process.
      // The result stays truthy (liveness passed) but never certifies a
      // replacement: midRestart is the caller's tell.
      if (restartWindowActive && (state.lifecycle === "restarting" || expectedRestartOwner)) {
        // `skipped` is the tracker's tell (classifyEvent closes on a plain
        // health_check/ok): an answer from the process about to be stopped
        // must never close the incident the restart is meant to resolve
        // (#87 RT1). The UI reads it as "skipped (planned restart)".
        logEvent(
          "health_check",
          source,
          "ok",
          { ok: true, skipped: true, midRestart: true, expectedRestartActive: true },
          correlationId,
        );
        return probePassed({
          healthy: false,
          ready: false,
          identityClear: false,
          midRestart: true,
        });
      }
      return applyHealthyProbeResult({ probe, source, correlationId, parsed });
    }
    if (restartWindowActive) {
      state.startupConsecutiveHealthFailures = 0;
      clearDegradedHealthCheckTimer();
      // Identical repeat inside the window: counted, not logged (WI-6.4).
      if (countRestartWindowSkip({ reason: parsed.reason, source })) return false;
      logEvent(
        "health_check",
        source,
        "ok",
        {
          reason: parsed.reason,
          details: parsed.details || null,
          skipped: true,
          expectedRestartActive: true,
          expectedRestartUntilMs: state.expectedRestartUntilMs,
        },
        correlationId,
      );
      return false;
    }

    const withinStartupGrace =
      !!state.gatewayStartedAt &&
      Date.now() - state.gatewayStartedAt < kHealthStartupGraceMs &&
      state.lifecycle === "running" &&
      !state.crashRecoveryActive &&
      !state.incumbentConflict &&
      // Grace exists for slow cold boots. Once THIS launch has answered one
      // health probe, it has provably booted — later failures are real and
      // must not hide behind the boot window.
      !state.healthConfirmedSinceLaunch;
    if (withinStartupGrace) {
      state.startupConsecutiveHealthFailures = 0;
      clearDegradedHealthCheckTimer();
      logEvent(
        "health_check",
        source,
        "ok",
        {
          reason: parsed.reason,
          details: parsed.details || null,
          skipped: true,
          startupGraceActive: true,
          startupGraceMs: kHealthStartupGraceMs,
        },
        correlationId,
      );
      return false;
    }

    // A slow boot is not an incident (#144: a 41 s DB admission of a 3.6 GB
    // agent DB opened gateway_degraded and a rescue session). While the
    // launch's replacement obligation stands inside its ready budget, its
    // identity is not yet observed and the launched child is alive, /health
    // failing is the gateway still starting: no incident, no Doctor, no
    // counters. The deadline still fails it (replacement_not_ready) and an
    // exit still books the crash.
    const pendingLaunch = state.pendingReplacement;
    if (
      pendingLaunch &&
      !pendingLaunch.identityObservedAt &&
      pendingReplacementStanding() &&
      pendingLaunch.launcherPid != null &&
      resolvePidVerdict(pendingLaunch.launcherPid) === "alive"
    ) {
      state.startupConsecutiveHealthFailures = 0;
      clearDegradedHealthCheckTimer();
      logEvent(
        "health_check",
        source,
        "ok",
        {
          reason: parsed.reason,
          details: parsed.details || null,
          skipped: true,
          replacementPending: true,
          startupInProgress: true,
        },
        correlationId,
      );
      return false;
    }

    // Every counted failure — startup or steady state — feeds the sustained-
    // failure gate below; /health answering resets it.
    state.degradedConsecutiveFailures += 1;
    // Probe-detected death (adopted identity, pid evidence): no exit event
    // will come, so book the crash here and relaunch — never Doctor. Skipped
    // while a replacement is already pending (its own deadline decides).
    if (!state.pendingReplacement && state.lifecycle === "running") {
      const evidence = servingProcessDeathEvidence();
      if (evidence) {
        handleProbeDetectedDeath({
          correlationId,
          evidence,
          probeReason: parsed.reason,
        });
        return false;
      }
    }

    if (state.health === "unknown" && state.lifecycle === "running") {
      state.startupConsecutiveHealthFailures += 1;
      if (
        state.startupConsecutiveHealthFailures <
        kWatchdogStartupFailureThreshold
      ) {
        logEvent(
          "health_check",
          source,
          "ok",
          {
            reason: parsed.reason,
            details: parsed.details || null,
            skipped: true,
            startupFailureRetryActive: true,
            startupConsecutiveFailures: state.startupConsecutiveHealthFailures,
            startupFailureThreshold: kWatchdogStartupFailureThreshold,
          },
          correlationId,
        );
        return false;
      }
    } else {
      state.startupConsecutiveHealthFailures = 0;
    }

    // This probe's verdict applies: newer-completed wins from here (#87 B1).
    claimProbe(probe);
    state.health = "degraded";
    // /health stopped answering: whatever /readyz said last is stale — the
    // AXIS only; the episode key + hold clock (RT2) and the telemetry floors
    // (P1) survive a liveness flap.
    resetReadinessAxis();
    // A latched ownership conflict — or an external incumbent inside its
    // cold-boot grace, or a latched version mismatch (#76 A4/C2) — names the
    // cause better than probe prose; the enum survives until the latch/grace
    // clears (green probe / relaunch).
    const mismatchNamed =
      state.degradedReason === kDegradedReasons.VERSION_MISMATCH && Boolean(state.versionMismatch);
    const prelaunchNamed = kPrelaunchFailureReasons.has(state.degradedReason) && Boolean(state.prelaunchHook);
    if (
      !state.incumbentConflict &&
      !(state.incumbentGraceUntilMs > Date.now()) &&
      !mismatchNamed &&
      !prelaunchNamed
    ) {
      state.degradedReason = String(parsed.reason || "").slice(0, 200) || null;
    }
    scheduleDegradedHealthCheck();
    // Only promise a retry that WILL be armed — the incidents UI renders this
    // field as "next retry in Ns". The loop refuses to arm outside lifecycle
    // "running" (restarting past its window, crash_loop) or under the
    // config-error latch, and the in-flight tick's own re-arm applies the same
    // test: a crash exit landing mid-probe clears the handle and flips
    // lifecycle, so when that probe's failure reaches this site neither the
    // schedule above nor the callback will arm anything.
    const degradedRetryArmed =
      !!degradedHealthTimer ||
      (degradedRetryInFlight && canArmDegradedRetry());
    if (!state.degradedSince) state.degradedSince = Date.now();
    notePauseUnhealthy();
    logEvent(
      "health_check",
      source,
      "failed",
      {
        reason: parsed.reason,
        details: parsed.details || null,
        // The retry pending after this row: f(attempt) inside the loop's own
        // tick, otherwise the armed timer's remaining time (see
        // nextDegradedRetryDelayMs).
        degradedRetry: degradedRetryArmed
          ? {
              attempt: degradedRetryAttempt,
              nextDelayMs: nextDegradedRetryDelayMs(),
            }
          : null,
        ...(state.degradedConsecutiveFailures > 0
          ? { consecutiveFailures: state.degradedConsecutiveFailures }
          : {}),
        ...restartFailureCauseDetails(),
      },
      correlationId,
    );
    // A pending replacement past its ready budget while the port is down: the
    // obligation ends here (replacement_not_ready) so the ladder below may
    // escalate instead of being blocked by a dead pending.
    evaluatePendingReplacementDeadline();
    // State-writer contention / a held owner lease: relaunch with backoff
    // (the lease: after its recorded expiry), never Doctor.
    if (
      allowAutoRepair &&
      isTransientConflictKind(state.incumbentConflict?.kind)
    ) {
      void relaunchAfterTransientConflict(correlationId);
      return false;
    }
    if (!state.autoRepair || !allowAutoRepair) return false;
    // A failed `replace` latched the ladder until a recovery — but a recovery
    // can never come once the incumbent it could not replace is gone (the
    // operator killed the wedged gateway the notice named). Nothing is left
    // to replace, so a relaunch is safe: lift the latch. Pid evidence only —
    // a TCP "port closed" would also be true for launch_failed/aborted (no
    // pid) and would turn this into a repair per degraded tick.
    const failedReplacement = state.awaitingAutoRepairRecovery ? state.failedReplacement : null;
    if (failedReplacement && pidGone(failedReplacement.pid)) {
      logEvent(
        "repair",
        source,
        "ok",
        {
          latchLifted: true,
          reason: "nothing_left_to_replace",
          pid: failedReplacement.pid ?? null,
          failedVerdict: failedReplacement.verdict ?? null,
        },
        correlationId,
      );
      state.awaitingAutoRepairRecovery = false;
      state.pendingRecoveryNoticeSource = "";
      state.failedReplacement = null;
    }
    if (state.awaitingAutoRepairRecovery) return false;
    // Sustained-failure gate: one transient timeout is not an incident. The
    // degraded ladder re-probes first; Doctor runs only once the failure has
    // held for degradedRepairThreshold consecutive probes. Bypassed while a
    // failed-restart note names the port as down (bug #137): the route
    // already proved the outage, so the gate's "one transient timeout"
    // premise does not hold and waiting out three 120s ticks is the bug.
    if (
      state.degradedConsecutiveFailures < degradedRepairThreshold &&
      !restartFailureBypassActive()
    ) {
      logEvent(
        "repair",
        source,
        "skipped",
        {
          reason: "awaiting_sustained_failure",
          failures: state.degradedConsecutiveFailures,
          threshold: degradedRepairThreshold,
        },
        correlationId,
      );
      return false;
    }
    // (The external incumbent's cold-boot grace is a runRepair gate, so the
    // crash_loop callers honour it too.) Reaching runRepair is the recheck
    // ladder's "a decision was made" — admitted or refused (its own deduped
    // row), the ladder stops here.
    const recheck = source === kRestartFailureRecheckSource ? restartFailureRecheck : null;
    if (recheck) recheck.decided = true;
    const repair = await runRepair({ source, correlationId });
    if (recheck) recheck.repair = repair;
    return false;
  };

  // "Nothing left to replace/protect": the pid we could not stop (or the
  // holder the grace protects) is gone. Pid evidence only, dep-tolerant (a
  // throwing probe or a null pid means "unknown", never "gone").
  const pidGone = (pid) => {
    if (pid == null) return false;
    try {
      return pidAlive(pid) === false;
    } catch {
      return false;
    }
  };
  // The grace stands only while its holder is alive.
  const incumbentGraceStanding = () =>
    !!state.incumbentGraceUntilMs &&
    Date.now() < state.incumbentGraceUntilMs &&
    !pidGone(state.incumbentGracePid);
  // Same verdict, and a grace whose holder is gone is cleared in passing.
  const incumbentGraceActive = () => {
    if (!state.incumbentGraceUntilMs || Date.now() >= state.incumbentGraceUntilMs) return false;
    if (pidGone(state.incumbentGracePid)) {
      state.incumbentGraceUntilMs = null;
      state.incumbentGracePid = null;
      return false;
    }
    return true;
  };

  crashRecovery = createCrashRecovery({
    getServingSeq: () => state.servingSeq,
    initialWait: (ms, options) => sleepImpl(ms, options),
    readAdmission: (record) => {
      if (state.stopRequested) return { cancel: "stopped" };
      if (autoRepairPauseActive()) return { cancel: "auto_repair_paused" };
      if (state.configurationErrorActive) return { cancel: "configuration_error" };
      if (diskFullHold.active() && !kDiskFullRelaunchSources.has(record.source)) return { cancel: "disk_full" };
      if (state.lifecycle === "crash_loop") return { cancel: "crash_loop" };
      if (state.operationInProgress) return { defer: "operation_in_progress" };
      if (state.pendingReplacement) return { defer: "replacement_pending" };
      // An accepted restart handoff asks US to launch inside its expected
      // window. A route-owned restart only defers an earlier crash: if it
      // fails without a successor, the same obligation remains armed.
      if (!record.handoff && state.expectedRestartInProgress &&
        Date.now() < state.expectedRestartUntilMs) return { defer: "expected_restart" };
      return null;
    },
    onChange: (snapshot, { record, reason }) => {
      state.backoffUntilMs = record.dueAt || 0;
      state.backoffAttempt = snapshot ? Math.max(record.recentCrashes, record.retryCount) : 0;
      if (!snapshot) {
        state.backoffUntilMs = 0;
        if (reason === "auto_repair_paused") logEvent("restart", record.source, "skipped", {
          reason, cause: state.autoRepairPaused?.cause,
          fingerprint: state.autoRepairPaused?.fingerprint,
        }, record.correlationId);
        return;
      }
      // One event per change of blocker, not one per retry tick during a
      // ten-minute operation. Timing/count changes remain visible in status.
      if (snapshot.reason === "dispatching" || record.lastLoggedReason === snapshot.reason) return;
      record.lastLoggedReason = snapshot.reason;
      if (snapshot.reason === "crash_backoff") {
        logEvent("restart", record.source, "backoff", {
          backoffMs: Math.max(0, record.dueAt - Date.now()),
          recentCrashes: record.recentCrashes,
        }, record.correlationId);
      } else if (snapshot.reason !== "lease_expired") {
        logEvent("restart", record.source, "skipped", {
          reason: snapshot.reason, recoveryPending: true,
        }, record.correlationId);
      }
    },
    attempt: async (record, isCurrent) => {
      const releaseLifecycleLock = gatewayLifecycleLock
        ? gatewayLifecycleLock.tryAcquire("crash_restart") : null;
      if (gatewayLifecycleLock && !releaseLifecycleLock) {
        return { retry: "lifecycle_operation_in_progress" };
      }
      state.operationInProgress = true;
      try {
        const result = await runVerifiedRelaunch({
          source: record.source, correlationId: record.correlationId,
          hold: releaseLifecycleLock, intent: "relaunch_if_absent", isCurrent,
          signal: record.signal,
        });
        const noLaunch = [kRestartVerdicts.LEASE_EXPIRED, kRestartVerdicts.LAUNCH_FAILED,
          kRestartVerdicts.LAUNCH_ABORTED, kRestartVerdicts.CHILD_RETAINED,
          kRestartVerdicts.INCUMBENT_UNHEALTHY].includes(result.verdict);
        // A failed/blocked dispatch or retained child does not establish a
        // successor, so keep the old crash obligation until one is accepted.
        return noLaunch ? { retry: result.verdict } : { reason: result.verdict };
      } finally {
        releaseLifecycleLock?.();
        const active = gatewayLifecycleLock?.getActiveOperation();
        if (!active || active.holdId === releaseLifecycleLock?.holdId) state.operationInProgress = false;
        void runHealthCheck({ source: "operation_end", allowDuringOperation: true,
          allowAutoRepair: false });
      }
    },
  });

  // The disk-full hold (ENOSPC / EDQUOT; lib/server/watchdog-disk-full.js).
  // While it stands Doctor and crash relaunches wait; its own backoff retry
  // and the free-space resume are the only relaunches it lets through.
  const kDiskFullRelaunchSources = new Set(["disk_full_retry", "disk_space_recovered"]);
  const diskFullHold = createDiskFullHold({
    measure: () => {
      try {
        return measureDiskFree() || null;
      } catch {
        return null;
      }
    },
    entryFloorBytes: kWatchdogDiskFullFloorBytes,
    resumeMarginBytes: kWatchdogDiskResumeFreeBytes,
    pollMs: kWatchdogDiskFullPollMs,
    retryDelaysMs: kWatchdogDiskFullRetryDelaysMs,
    onRetry: (hold) => {
      if (state.stopRequested) return;
      const correlationId = createCorrelationId();
      logEvent("disk_full", "disk_full_retry", "info", { dir: hold.dir, freeBytes: hold.freeBytes, retries: hold.retries }, correlationId);
      void crashRecovery?.request({ source: "disk_full_retry", correlationId });
    },
    onRecovered: (hold) => {
      if (state.stopRequested) return;
      const correlationId = createCorrelationId();
      // A fresh budget: nothing the full disk made fail counts against the
      // gateway that starts on a disk with room.
      state.repairAttempts = 0;
      state.crashTimestamps = [];
      state.awaitingAutoRepairRecovery = false;
      state.failedReplacement = null;
      lastExhaustedRepairSkipKey = null;
      if (state.lifecycle === "crash_loop") state.lifecycle = "crashed";
      logEvent("disk_full", "disk_space_recovered", "ok", {
        dir: hold.dir,
        freeBytes: hold.freeBytes,
        resumeAtFreeBytes: hold.resumeAtFreeBytes,
        heldMs: Date.now() - hold.since,
      }, correlationId);
      void notify(
        [
          kNoticeHeader,
          withViewLogsSuffix(
            "🟡 Space was freed on the disk holding " + hold.dir + " (" + formatMegabytes(hold.freeBytes) + " free); starting the gateway again",
          ),
        ].join("\n"),
        correlationId,
        "crash",
      );
      void crashRecovery?.request({ source: "disk_space_recovered", correlationId });
    },
  });
  // Starts (or re-arms) the hold for a disk-full exit or Doctor run. False
  // when the measured free space does not back the output's claim; the
  // caller's ordinary ladder runs then.
  const holdForDiskFull = ({ source, correlationId }) => {
    const hold = diskFullHold.enter();
    if (!hold) return false;
    crashRecovery?.cancel("disk_full");
    if (state.lifecycle === "crash_loop") state.lifecycle = "crashed";
    state.health = "unhealthy";
    openIncident("gateway_recovery");
    const sentence = describeDiskFull(hold);
    logEvent("disk_full", source, "failed", {
      cause: "disk_full",
      corroborated: true,
      by: "free_space",
      dir: hold.dir,
      freeBytes: hold.freeBytes,
      resumeAtFreeBytes: hold.resumeAtFreeBytes,
      retries: hold.retries,
      nextRetryAt: hold.nextRetryAt == null ? null : new Date(hold.nextRetryAt).toISOString(),
      message: sentence,
    }, correlationId);
    if (hold.entered) {
      void notifyOncePerIncident(
        "disk_full",
        [
          kNoticeHeader,
          withViewLogsSuffix("🔴 " + sentence),
          "AlphaClaw starts it again on its own once " + formatMegabytes(hold.resumeAtFreeBytes) +
            " is free there. Until then Doctor and crash relaunches wait; one relaunch is still tried every few minutes.",
        ].join("\n"),
        correlationId,
        "crash",
      );
    }
    return true;
  };
  const clearDiskFullHold = (reason, correlationId = createCorrelationId()) => {
    const ended = diskFullHold.clear();
    if (!ended) return;
    logEvent("disk_full", reason, "ok", { reason, dir: ended.dir, freeBytes: ended.freeBytes, heldMs: Date.now() - ended.since }, correlationId);
  };

  const restartAfterCrash = (correlationId, { source = "exit_event", handoff = false } = {}) => {
    trimCrashWindow();
    const recentCrashes = isTransientConflictKind(source)
      ? state.conflictRelaunchTimestamps.length + 1 : state.crashTimestamps.length;
    return crashRecovery.request({ source, correlationId, handoff, recentCrashes,
      delayMs: recentCrashes > 1 ? Math.min(30_000, 1000 * 2 ** (recentCrashes - 1)) : 0 });
  };



  const notifyConfigErrorLatched = async ({
    correlationId,
    diagnosis = null,
    stderrTail = [],
  }) => {
    const diagnosisLine = sanitizeModelDiagnosis(diagnosis);
    const migrationRefusal = detectStateMigrationRefusal(stderrTail);
    return notifyOncePerIncident(
      "gateway_config_error",
      [
        "🐺 *AlphaClaw Watchdog*",
        withViewLogsSuffix("🔴 Gateway configuration error"),
        migrationRefusal
          ? `OpenClaw stopped with \`EX_CONFIG\` because a state migration is pending ("${migrationRefusal}") — this is a database migration, not a config mistake. The update pipeline's migration gate owns the repair; automatic gateway restart is paused meanwhile.`
          : "OpenClaw stopped with `EX_CONFIG`; automatic gateway restart is paused until the config is fixed.",
        ...(diagnosisLine ? [diagnosisLine] : []),
      ].join("\n"),
      correlationId,
      "config_error",
    );
  };

  const runConfigMedic = async ({
    exitCode,
    stderrTail,
    correlationId,
    attempt,
  }) => {
    // Launch-generation marker at the exit-78 observation: if ANY gateway
    // launch lands while the medic queues for the lock below, the observation
    // is stale and the medic must stand down (see the supersede check).
    const observedLaunchGeneration = state.gatewayStartedAt;
    const observedServingSeq = state.servingSeq;
    // Serialize with route restarts / applies / boot exactly like runRepair:
    // the medic mutates openclaw.json and ends in a relaunch. A held lock is
    // usually TRANSIENT — issue #20's boot-time exit-78 hit exactly this
    // skip because the boot sequence still held the lock, so the medic never
    // ran and the box crash-looped. Queue behind the active holder for a
    // bounded window before giving up; a boot/restart releases within
    // seconds, and a wedged holder is bounded by the lock lease.
    let releaseLifecycleLock = null;
    const operation = createRepairOperation({ isCurrent: () =>
      !state.stopRequested && state.servingSeq === observedServingSeq && holdStillValid(releaseLifecycleLock),
    });
    const medicLeaseOptions = {
      leaseMs: medicRunBudgetMs + kRepairCleanupAllowanceMs + kGatewayRestartOperationBudgetMs,
      cleanup: operation.cleanup,
    };
    releaseLifecycleLock = gatewayLifecycleLock
      ? gatewayLifecycleLock.tryAcquire("medic", medicLeaseOptions) : null;
    let queuedBehindHolder = false;
    if (gatewayLifecycleLock && !releaseLifecycleLock) {
      queuedBehindHolder = true;
      let waitTimedOut = false;
      releaseLifecycleLock = await Promise.race([
        Promise.resolve()
          .then(() => gatewayLifecycleLock.acquire("medic", medicLeaseOptions))
          .then((release) => {
            if (!waitTimedOut) return release;
            // The wait already gave up — never strand the lock.
            try {
              release?.();
            } catch {}
            return null;
          })
          .catch(() => null),
        new Promise((resolve) => {
          const timer = setTimeout(() => {
            waitTimedOut = true;
            resolve(null);
          }, medicLockWaitMs);
          timer.unref?.();
        }),
      ]);
    }
    if (gatewayLifecycleLock && !releaseLifecycleLock) {
      // A skip is not a medic run — refund the attempt so two lock-contended
      // exits can't exhaust the cap without the medic ever executing.
      state.medicAttempts = Math.max(0, state.medicAttempts - 1);
      logEvent(
        "medic",
        "exit_event",
        "skipped",
        { reason: "lifecycle_operation_in_progress", attempt },
        correlationId,
      );
      try {
        await notifyConfigErrorLatched({ correlationId, stderrTail });
      } catch {}
      return;
    }
    if (queuedBehindHolder) {
      // The queued wait can resolve up to medicLockWaitMs after the exit-78
      // observation — long enough for the prior holder (boot, a route
      // restart) to have already repaired the config and relaunched. Acting
      // on the stale observation would mutate openclaw.json and doctor state
      // under a gateway that now owns the DBs. A health probe cannot decide
      // this: a just-relaunched gateway still WARMING probes not-ok and would
      // read as dead. The launch generation can — any launch while queued
      // (onGatewayLaunch moved gatewayStartedAt) supersedes the observation,
      // warming or not, while a genuinely-down gateway (no launch happened)
      // keeps the marker unchanged and the medic proceeds.
      if (state.gatewayStartedAt !== observedLaunchGeneration) {
        // A superseded skip is not a medic run — refund the attempt.
        state.medicAttempts = Math.max(0, state.medicAttempts - 1);
        logEvent(
          "medic",
          "exit_event",
          "skipped",
          { reason: "medic_superseded", attempt },
          correlationId,
        );
        releaseLifecycleLock?.();
        return;
      }
    }
    const medicBlocker = medicAdmission.read();
    if (medicBlocker) {
      state.medicAttempts = Math.max(0, state.medicAttempts - 1);
      logEvent("medic", "exit_event", "skipped", {
        reason: medicBlocker.code,
        error: medicBlocker.error,
        attempt,
      }, correlationId);
      releaseLifecycleLock?.();
      try {
        await notifyConfigErrorLatched({ correlationId, stderrTail });
      } catch {}
      return;
    }
    state.medicRunTimestamps.push(Date.now());
    state.operationInProgress = true;
    activeRepairOperations.add(operation);
    operation.start(medicRunBudgetMs);
    try {
      let outcome;
      try {
        outcome = await operation.read(() => configMedic.run({
            exitCode,
            stderrTail,
            allowDoctorFix: !medicAdmission.read({ doctor: true }),
            attempt,
            budgetMs: medicRunBudgetMs,
            operation,
            signal: operation.signal,
            deadlineAt: operation.deadlineAt,
            assertMutationAllowed: ({ doctor = false } = {}) => medicAdmission.assert({ doctor }),
          }));
        operation.finishWork();
        await operation.cleanup.wait();
      } catch (error) {
        outcome = medicBlockedOutcome(error) || {
          fixed: false, tier: operation.signal.aborted ? "timeout" : "error", error: error.message,
        };
      }
      // A cancelled writer drains in finally. No recovery handoff or late
      // lifecycle mutation may race it or overwrite a newer serving identity.
      if (state.stopRequested || state.servingSeq !== observedServingSeq) return;
      if (releaseLifecycleLock?.isExpired?.()) {
        logEvent("restart", "medic", "skipped", { reason: "lease_expired" }, correlationId);
      }
      logEvent(
        "medic",
        "exit_event",
        outcome.fixed ? "ok" : outcome.skipped ? "skipped" : "failed",
        {
          attempt,
          tier: outcome.tier || null,
          model: outcome.model || null,
          actions: outcome.actions || null,
          backup: outcome.backup || null,
          diagnosis: outcome.diagnosis || null,
          error: outcome.error || null,
          reason: outcome.reason || null,
        },
        correlationId,
      );
      if (!outcome.fixed) {
        await notifyConfigErrorLatched({
          correlationId,
          diagnosis: outcome.diagnosis || null,
          stderrTail,
        });
        return;
      }
      // Lease check comes BEFORE the recovery notification: on expiry no
      // relaunch happens, and a "Restarting the gateway." message would
      // contradict the latch that follows. Ownership is asked of the lock
      // itself (release.isValid), never inferred from elapsed time against
      // the default constant — an overridden lease is honoured.
      if (!holdStillValid(releaseLifecycleLock)) {
        // The lock's lease expired mid-run and may have been force-released
        // to another operation — that operation owns the gateway now; a
        // launch here would race it.
        logEvent(
          "restart",
          "medic",
          "skipped",
          { reason: "lease_expired" },
          correlationId,
        );
        latchConfigError();
        await notifyConfigErrorLatched({
          correlationId,
          diagnosis: outcome.diagnosis || null,
          stderrTail,
        });
        return;
      }
      state.configurationErrorActive = false;
      state.lifecycle = "restarting";
      state.health = "unknown";
      const diagnosisLine = sanitizeModelDiagnosis(outcome.diagnosis);
      await notify(
        [
          "🐺 *AlphaClaw Watchdog*",
          withViewLogsSuffix("🩹 Gateway config auto-repaired"),
          `Fix: ${(outcome.actions || []).join("; ") || outcome.tier}${
            outcome.model ? ` (chosen by ${outcome.model})` : ""
          }.`,
          ...(diagnosisLine ? [diagnosisLine] : []),
          ...(outcome.backup ? [`Backup: ${outcome.backup}`] : []),
          "Restarting the gateway.",
        ].join("\n"),
        correlationId,
        "recovery",
      );
      const relaunch = await runVerifiedRelaunch({
        source: "medic",
        correlationId,
        hold: releaseLifecycleLock,
        intent: "relaunch_if_absent",
        isCurrent: () => !state.stopRequested && state.servingSeq === observedServingSeq,
        signal: operation.signal,
      });
      // An aborted launch is the prelaunch hook's fail-closed abort (or a
      // shutdown cancel) — not a second EX_CONFIG. The hook path stands down
      // without the latch or its notification (the hook handler already
      // notified); a failed, cancelled or lease-expired launch keeps latching.
      const hookOutcome =
        relaunch.verdict === kRestartVerdicts.LAUNCH_ABORTED
          ? prelaunchHookAbortedLaunch()
          : null;
      if (hookOutcome) {
        noteLaunchAbortedByPrelaunchHook(hookOutcome, {
          source: "medic",
          correlationId,
        });
      } else if (
        relaunch.verdict === kRestartVerdicts.LAUNCH_ABORTED ||
        relaunch.verdict === kRestartVerdicts.LAUNCH_FAILED ||
        relaunch.verdict === kRestartVerdicts.LEASE_EXPIRED
      ) {
        latchConfigError();
        await notifyConfigErrorLatched({
          correlationId,
          diagnosis: outcome.diagnosis || null,
          stderrTail,
        });
      }
    } finally {
      await finishRepairOperation(operation, releaseLifecycleLock);
    }
  };

  // Step-aside exits happen at boot: the losing process probes the incumbent
  // and exits within seconds of its own spawn. Prefer the per-child spawn
  // timestamp carried on the exit event; fall back to the last recorded
  // launch. No reference at all fails the window (fail-safe toward the
  // config-error flow below, medic included).
  const withinStartupWindow = (launchedAt, windowMs) => {
    const referenceAt = Number(launchedAt) || state.gatewayStartedAt || 0;
    return referenceAt > 0 && Date.now() - referenceAt <= windowMs;
  };
  const withinStepAsideStartupWindow = (launchedAt) => withinStartupWindow(launchedAt, kStepAsideStartupWindowMs);

  // Shared by the deferred exit resolvers (resolveExitAfterIncumbentProbe:
  // step-aside, ownership conflict, supervised clean exit) and by
  // runVerifiedRelaunch's incumbent_present branch — which runs under the
  // held lifecycle lock, so it spends up to kStepAsideHealthProbeAttempts ×
  // kGatewayHealthTimeoutMs inside the hold. Bounded probe attempts against
  // the incumbent's /health; a throwing probe reads as unhealthy (fail-safe
  // toward the existing config-error/crash flows).
  const probeIncumbentHealthy = async () => {
    try {
      for (
        let attempt = 0;
        attempt < kStepAsideHealthProbeAttempts;
        attempt += 1
      ) {
        const probe = await probeGatewayHealth();
        if (probe?.ok === true) return true;
      }
    } catch {}
    return false;
  };
  // All-of-N twin of the above: every probe must answer. Used where a single
  // green answer must not stand down a replacement (a flapping incumbent).
  const probeIncumbentStable = async () => {
    try {
      for (
        let attempt = 0;
        attempt < kStepAsideHealthProbeAttempts;
        attempt += 1
      ) {
        const probe = await probeGatewayHealth();
        if (probe?.ok !== true) return false;
      }
      return true;
    } catch {
      return false;
    }
  };

  const readOomKillCountSafe = () => {
    if (typeof readOomKillCount !== "function") return null;
    try {
      const count = readOomKillCount();
      return Number.isSafeInteger(count) && count >= 0 ? count : null;
    } catch {
      return null;
    }
  };
  // true: the kernel OOM killer fired in this cgroup during the exited
  // gateway's life; false: it provably did not; null: no evidence.
  const consumeKernelOomKill = () => {
    const evidence = state.exitOomKillEvidence ?? {
      before: state.oomKillAtLaunch,
      after: readOomKillCountSafe(),
      supervisionMode: state.supervisionMode,
    };
    state.exitOomKillEvidence = null;
    if (evidence.after === null) return null;
    // An adopted gateway may live in a different host systemd cgroup from
    // AlphaClaw itself, so a zero counter in AlphaClaw's own cgroup without
    // a managed baseline is not conclusive proof for an adopted incumbent.
    if (evidence.after === 0 && evidence.supervisionMode !== "adopted") return false;
    if (evidence.before === null) return null;
    return evidence.after > evidence.before;
  };

  // What an out-of-memory exit says: { kind, details, key, message }, where
  // key and message are null for a SIGKILL another process sent (memory advice
  // would send the owner after the wrong cause); null for any other exit. The
  // down or crash-loop notice of the same exit carries the message
  // (notifyCrash); classifyOomExit sends it alone when none did.
  const describeOomExit = ({ code, signal, stderrTail = [], kernelOomKill = null } = {}) => {
    try {
      if (kHeapOomPattern.test((stderrTail || []).join("\n"))) {
        return {
          kind: "heap_oom",
          details: {},
          key: "autotune_heap_oom",
          message: `Gateway ran out of JavaScript heap and crashed. ${deriveHeapOomRemedy()}`,
        };
      }
      if (code !== 137 && signal !== "SIGKILL") return null;
      // The cgroup's oom_kill counter did not rise: another process sent
      // the SIGKILL (an operator kill -9, a supervisor, a platform stop).
      if (kernelOomKill === false) return { kind: "outside_signal", details: {}, key: null, message: null };
      const containerSnap = containerMemoryMonitor.getSnapshot();
      const sampledAtMs = Date.parse(containerSnap?.sampledAt || "");
      const containerSampleFreshNow =
        containerSnap?.sampleStatus === "fresh" &&
        Number.isFinite(sampledAtMs) &&
        Date.now() - sampledAtMs >= 0 &&
        Date.now() - sampledAtMs <= 90_000;
      const hasLowContainerMem =
        kernelOomKill === null &&
        containerSampleFreshNow &&
        Number.isFinite(containerSnap.pressureFraction) &&
        containerSnap.pressureFraction < 0.7 &&
        Number.isFinite(containerSnap.usedBytes) &&
        Number.isFinite(containerSnap.limitBytes) &&
        containerSnap.limitBytes > 0;
      const formatMemLabel = (bytes) =>
        bytes >= 1024 * 1024 * 1024
          ? `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GiB`
          : `${Math.round(bytes / (1024 * 1024))} MiB`;
      // Without a readable counter, exit 137/SIGKILL is not conclusive OOM
      // evidence (an operator kill -9 or a supervisor/platform stop looks
      // identical) — say so, and call out low non-reclaimable container RAM
      // when we have a fresh sample.
      const containerOomMessage =
        kernelOomKill === true
          ? "Gateway was force-killed (exit 137/SIGKILL) and the container's oom_kill counter rose while it ran, so the kernel OOM killer most likely killed it because the BOX ran out of memory. Reduce concurrent load or upgrade the container's memory plan; raising the gateway heap will not help."
          : hasLowContainerMem
            ? `Gateway was force-killed (exit 137/SIGKILL). The container's oom_kill counter could not be compared, and recent non-reclaimable container memory was low (${Math.round(containerSnap.pressureFraction * 100)}% — ${formatMemLabel(containerSnap.usedBytes)} / ${formatMemLabel(containerSnap.limitBytes)}), so this is more likely an external SIGKILL (operator, supervisor, or platform stop) than a container OOM. Check recent process/supervisor logs; raising the gateway heap will not help.`
            : "Gateway was force-killed (exit 137/SIGKILL) — commonly the kernel OOM killer when the BOX runs out of memory. If memory pressure is the cause, reduce concurrent load or upgrade the container's memory plan; raising the gateway heap will not help.";
      return {
        kind: "container_oom",
        details: {
          kernelOomKill,
          ...(hasLowContainerMem
            ? { containerPressureFraction: Number(containerSnap.pressureFraction.toFixed(3)) }
            : {}),
        },
        key: "autotune_container_oom",
        message: containerOomMessage,
      };
    } catch (err) {
      console.error(`[watchdog] oom classification failed: ${err.message}`);
      return null;
    }
  };

  // A crash's one notice: the outage lines plus, when this exit was out of
  // memory, its advice. The advice stays unsent when the outage notice was
  // already sent for this incident or this one could not be delivered.
  const notifyCrash = async ({ key, lines, correlationId, oom }) => {
    const withAdvice = Boolean(oom?.message) && !sentIncidentNotifications.has(key) && !sentIncidentNotifications.has(oom.key);
    if (withAdvice) {
      oom.told = true;
      sentIncidentNotifications.add(oom.key);
    }
    const result = await notifyOncePerIncident(
      key,
      [...lines, ...(withAdvice ? [oom.message] : [])].join("\n"),
      correlationId,
      "crash",
    );
    if (withAdvice && !result?.ok && !result?.skipped) sentIncidentNotifications.delete(oom.key);
  };

  const classifyOomExit = async ({ oom, code, signal, correlationId = "" } = {}) => {
    if (!oom) return;
    try {
      logEvent(
        "autotune",
        "oom_classifier",
        "info",
        { kind: oom.kind, code: code ?? null, signal: signal ?? null, ...oom.details },
        correlationId,
      );
      if (oom.message && !oom.told) await notifyOncePerIncident(oom.key, oom.message, correlationId, "autotune");
    } catch (err) {
      console.error(`[watchdog] oom classification failed: ${err.message}`);
    }
  };

  // ── crash cause (issue #76 A3) ────────────────────────────────────────────
  // Synchronous half: the injected pure classifier reads the exit + stderr
  // tail and yields ONE cause plus a fingerprint. stderr is untrusted text, so
  // the cause is only SUGGESTED here; a cause with an independent
  // corroborator (kCorroboratedGatewayCrashCauses) is stamped suspectedCause
  // until the async half below agrees. Never throws into the exit handler.
  const classifyExitCause = ({ code, signal, stderrTail, kernelOomKill = null }) => {
    if (typeof classifyGatewayCrash !== "function") return null;
    try {
      const classification = classifyGatewayCrash({
        code: code ?? null,
        signal: signal ?? null,
        stderrTail: Array.isArray(stderrTail) ? stderrTail : [],
        kernelOomKill,
      });
      if (!classification || typeof classification.cause !== "string") return null;
      return {
        ...classification,
        fingerprint: fingerprintGatewayCrash({
          cause: classification.cause,
          code: code ?? null,
          signal: signal ?? null,
          matchedLine: classification.matchedLine ?? null,
        }),
      };
    } catch (err) {
      console.warn(`[watchdog] crash classification failed: ${err?.message || err}`);
      return null;
    }
  };
  const rememberCrashCause = (classified, { at, correlationId }) => {
    state.lastCrashCause = classified
      ? {
          cause: classified.cause,
          fingerprint: classified.fingerprint,
          detail: classified.detail ?? null,
          matchedLine: classified.matchedLine ?? null,
          versions: classified.versions ?? null,
          dbPath: classified.dbPath ?? null,
          corroborated: null,
          by: null,
          at,
          correlationId,
        }
      : null;
  };
  // Async half: gather the facts (state DB user_versions, the installed
  // tree's supported schema, installedDiverged, the legacy exec-approvals
  // file) and ask the pure corroborator. Runs off a setImmediate AFTER the
  // crash row — it never delays the ladder — and writes ONE `crash_cause` row
  // for a corroboratable cause (non-corroboratable causes are fully told by
  // the crash row; the legacy ladder owns them). A corroborated version-family
  // cause latches the version mismatch (source "crash") and names the
  // degradation. Every write is fenced on `exitAt`: a newer exit owns state.
  const corroborateCrashCause = async ({ classified, code, signal, correlationId, exitAt }) => {
    if (!classified || !causeIsCorroboratable(classified.cause)) return null;
    try {
      let facts = null;
      let factsError = null;
      if (typeof readCrashFacts === "function") {
        try {
          facts = (await readCrashFacts()) ?? null;
        } catch (err) {
          factsError = String(err?.message || err).slice(0, 200);
        }
      }
      const verdict = corroborateGatewayCrash({
        classification: classified,
        facts: facts || {},
      });
      if (facts) lastCrashFacts = facts;
      const current = state.lastExit?.at === exitAt;
      if (current && state.lastExit) {
        state.lastExit.corroborated = verdict.corroborated;
      }
      if (state.lastCrashCause?.at === exitAt) {
        state.lastCrashCause.corroborated = verdict.corroborated;
        state.lastCrashCause.by = verdict.by;
      }
      logEvent(
        "crash_cause",
        "crash_classifier",
        verdict.corroborated ? "failed" : "info",
        {
          cause: classified.cause,
          fingerprint: classified.fingerprint,
          corroborated: verdict.corroborated,
          by: verdict.by,
          suspectedCause: verdict.corroborated ? null : classified.cause,
          detail: classified.detail ?? null,
          versions: classified.versions ?? null,
          dbPath: classified.dbPath ?? null,
          code: code ?? null,
          signal: signal ?? null,
          ...(facts ? {} : { factsUnavailable: true }),
          ...(factsError ? { factsError } : {}),
        },
        correlationId,
      );
      if (
        verdict.corroborated &&
        kVersionFamilyGatewayCrashCauses.includes(classified.cause)
      ) {
        if (current && state.lifecycle !== "running") {
          state.degradedReason = kDegradedReasons.VERSION_MISMATCH;
        }
        const info = openclawInfo();
        latchVersionMismatch({
          expected: info?.pinnedVersion ?? null,
          running: info?.installedVersion ?? null,
          source: "crash",
          correlationId,
          details: {
            cause: classified.cause,
            fingerprint: classified.fingerprint,
            by: verdict.by,
          },
        });
      }
      return verdict;
    } catch (err) {
      console.error(`[watchdog] crash-cause corroboration failed: ${err.message}`);
      return null;
    }
  };

  // One benign-exit applier for the three "the incumbent keeps the port"
  // classifications — duplicateLaunch (sync, port/listener wording),
  // stepAside (exit 78 + healthy incumbent probe) and incumbentConflict
  // (exit 1 ownership wording + healthy incumbent probe): no latch, no
  // medic run, no crash accounting, no notification. The
  // incumbent's identity is adopted when discoverable (no-op otherwise), so
  // the memory monitor and pid-reuse guard cover it.
  const applyBenignExitClassification = ({
    kind,
    code,
    signal,
    stderrTail,
    correlationId,
    conflict = null,
  }) => {
    state.lifecycle = "running";
    state.health = "unknown";
    // The incumbent is adopted as the serving gateway: its readiness is read
    // fresh by the next probe (#87 R1).
    resetReadinessGeneration();
    state.crashRecoveryActive = false;
    state.startupConsecutiveHealthFailures = 0;
    state.incumbentConflict = null;
    if (!state.uptimeStartedAt) {
      state.uptimeStartedAt = Date.now();
    }
    startBootstrapHealthChecks();
    logEvent(
      "restart",
      "exit_event",
      "ok",
      {
        [kind]: true,
        code: code ?? null,
        signal: signal ?? null,
        stderrTail,
        ...(conflict ? { conflict: describeConflict(conflict) } : {}),
      },
      correlationId,
    );
    adoptDiscoveredIdentity();
  };


  // The incumbent's exit-1 ownership conflict was NOT corroborated by a
  // healthy port: the holder has the state directory but nobody serves.
  // Degraded + incident + ONE notice naming the case (pid/role only — stderr
  // stays in the ledger row); no crash count, no blind relaunch into the
  // conflict. Escalation differs by kind: a gateway holder that stays
  // unhealthy is replaced by repair (`intent: replace` after the sustained
  // gate); a state-writer holder gets backoff relaunches only.
  const applyUnhealthyIncumbentConflict = ({
    conflict,
    code,
    signal,
    stderrTail,
    correlationId,
  }) => {
    const stateWriter = conflict.kind === "state_writer_conflict";
    const leaseHeld = conflict.kind === "owner_lease_held";
    // The lease's recorded facts (expiry, holder host/pid) — read once here;
    // the relaunch tick re-reads. Null when the reader is absent or throws.
    const lease = leaseHeld ? readOwnerLeaseSafe() : null;
    state.lifecycle = "running";
    state.health = "degraded";
    state.degradedReason = leaseHeld
      ? kDegradedReasons.OWNER_LEASE_HELD
      : stateWriter
        ? kDegradedReasons.STATE_WRITER_CONFLICT
        : kDegradedReasons.GATEWAY_CONFLICT_UNHEALTHY;
    // onGatewayExit nulled degradedSince before classification; this IS a
    // degradation, so the "Degraded for" clock starts now, not one probe
    // later.
    if (!state.degradedSince) state.degradedSince = Date.now();
    state.crashRecoveryActive = false;
    state.startupConsecutiveHealthFailures = 0;
    state.incumbentConflict = {
      ...describeConflict(conflict),
      ...(leaseHeld ? { lease: describeOwnerLease(lease) } : {}),
      at: Date.now(),
    };
    // The holder is coming up (or wedged): a cold-boot budget before repair
    // may `gateway stop` it — upstream takes the lock before /health is green.
    // Re-checked against the holder's liveness on every failing tick. For a
    // held owner lease the grace IS the lease's recorded expiry: nothing to
    // stop, the relaunch simply waits for the row to lapse.
    // OpenClaw 2026.10's namespace refusal counts down to the heartbeat's
    // lapse itself, which comes up to 210 s before the lease's recorded
    // expiry: that countdown wins when the refusal carried one.
    const heartbeatLapseAtMs = leaseHeld && Number.isFinite(conflict.heartbeatLapseAtMs)
      ? conflict.heartbeatLapseAtMs
      : null;
    state.incumbentGraceUntilMs = heartbeatLapseAtMs
      ?? (leaseHeld ? ownerLeaseGraceUntilMs(lease) : Date.now() + kGatewayRestartReadyTimeoutMs);
    state.incumbentGracePid = conflict.holderPid ?? null;
    if (heartbeatLapseAtMs != null) armOwnerHeartbeatLapseTimer(heartbeatLapseAtMs);
    openIncident("gateway_recovery");
    scheduleDegradedHealthCheck();
    logEvent(
      "restart",
      "exit_event",
      "skipped",
      {
        reason: "incumbent_conflict_unhealthy",
        conflict: describeConflict(conflict),
        code: code ?? null,
        signal: signal ?? null,
        stderrTail,
      },
      correlationId,
    );
    const holder = conflict.holderPid != null ? `pid ${conflict.holderPid}` : "pid unknown";
    // The role is a closed token by construction (classifyOwnershipConflict);
    // sanitize anyway — it is stderr text reaching the alert channel.
    const role = sanitizeNotificationText(conflict.holderRole || "state writer", 40);
    // Lease facts come from the state DB, not stderr; the host is a closed
    // token by construction (openclaw-owner-lease.js) and the wait is derived.
    const leaseHolder = lease?.owner
      ? [lease.owner.host ? `host ${lease.owner.host}` : null, lease.owner.pid ? `pid ${lease.owner.pid}` : null]
          .filter(Boolean)
          .join(", ") || "holder unknown"
      : "holder unknown";
    const leaseWaitSeconds = Math.max(0, Math.ceil((state.incumbentGraceUntilMs - Date.now()) / 1000));
    void notifyOncePerIncident(
      leaseHeld ? "owner_lease_held" : stateWriter ? "state_writer_conflict" : "gateway_conflict_unhealthy",
      [
        "🐺 *AlphaClaw Watchdog*",
        withViewLogsSuffix(
          leaseHeld && heartbeatLapseAtMs != null
            ? `🟡 The previous gateway (${leaseHolder}) still holds OpenClaw's state ownership from another container or PID namespace, and OpenClaw accepts a new gateway only once that heartbeat is 90 s old — relaunching in about ${leaseWaitSeconds}s`
            : leaseHeld
            ? `🟡 The previous gateway's owner lease (${leaseHolder}) is still recorded in the state directory — the gateway will be relaunched once that lease is provably stale, or when it lapses (about ${leaseWaitSeconds}s at the latest)`
            : stateWriter
              ? `🟡 Another OpenClaw process (${role}, ${holder}) holds the state directory — the gateway will be relaunched once it releases`
              : `🔴 Another gateway (${holder}) holds the state directory but is not healthy — not relaunching into the conflict`,
        ),
      ].join("\n"),
      correlationId,
      "crash",
    );
  };

  // Only the resolver whose exit still owns classification may clear the
  // in-flight flag: a newer event that advanced the token already cleared it
  // (and may have re-set it for its OWN deferral).
  const settlePendingExitClassification = (probeToken) => {
    if (probeToken === pendingExitProbeToken) {
      state.pendingExitClassification = false;
    }
  };

  // The one deferred resolver behind every "corroborate the exit against the
  // incumbent" classification: owns the in-flight flag, the bounded /health
  // probe, the stale-token discard and the settle. Callers supply what a
  // healthy / unhealthy incumbent means for THEIR exit shape.
  const resolveExitAfterIncumbentProbe = async ({
    probeToken,
    onHealthy,
    onUnhealthy,
  }) => {
    state.pendingExitClassification = true;
    try {
      const healthy = await probeIncumbentHealthy();
      if (pendingExitProbeStale(probeToken)) return;
      if (healthy) onHealthy();
      else onUnhealthy();
    } finally {
      settlePendingExitClassification(probeToken);
    }
  };

  // Deferred exit-78 resolution: the step-aside stderr signature and startup
  // window already matched; the third signal is a healthy /health probe of
  // the incumbent (a signature alone could be a stale or dying incumbent).
  // All three signals → treat like the duplicate-launch branch. Probe
  // unhealthy, unreachable, or throwing → the EXISTING config-error flow
  // (medic → latch), unchanged.
  const resolveStepAsideExit = ({
    code,
    signal,
    stderrTail,
    correlationId,
    probeToken,
  }) =>
    resolveExitAfterIncumbentProbe({
      probeToken,
      onHealthy: () =>
        applyBenignExitClassification({
          kind: "stepAside",
          code,
          signal,
          stderrTail,
          correlationId,
        }),
      onUnhealthy: () =>
        handleConfigErrorExit({ code, signal, stderrTail, correlationId }),
    });

  // Deferred exit-1 ownership-conflict resolution (gap 4): the losing
  // contender printed lock/ownership wording inside the startup window; a
  // healthy incumbent on the port makes its exit benign (whoever held the
  // lock), no healthy gateway means the holder is the problem.
  const resolveOwnershipConflictExit = ({
    conflict,
    code,
    signal,
    stderrTail,
    correlationId,
    probeToken,
  }) =>
    resolveExitAfterIncumbentProbe({
      probeToken,
      onHealthy: () =>
        applyBenignExitClassification({
          kind: "incumbentConflict",
          conflict,
          code,
          signal,
          stderrTail,
          correlationId,
        }),
      onUnhealthy: () =>
        applyUnhealthyIncumbentConflict({
          conflict,
          code,
          signal,
          stderrTail,
          correlationId,
        }),
    });

  // Deferred clean-exit resolution (external supervision, 2026.8.1+): consume
  // the gateway's restart-handoff row for the exited PID. `accepted` proves
  // this exit was a restart REQUEST (config-write restart, /restart, SIGUSR1,
  // plugin change) — expected-restart handling plus a prompt relaunch, no
  // crash accounting or backoff. none/rejected/error → probe the incumbent
  // before falling back to the existing crash classification (see below).
  const resolveSupervisedCleanExit = async ({
    code,
    signal,
    stderrTail,
    pid,
    correlationId,
    probeToken,
  }) => {
    state.pendingExitClassification = true;
    try {
      let consumed = null;
      try {
        consumed = await consumeRestartHandoffImpl({ clawCmd, pid });
      } catch {
        consumed = { status: "error", reason: null, handoff: null };
      }
      if (pendingExitProbeStale(probeToken)) return;
      if (consumed?.status === "accepted") {
        // Brake before the fast path: a gateway that requests a restart on
        // every boot proves "accepted" each time, and each pass here skips
        // crash accounting — so the crash-loop brake would never engage.
        // Past the window cap, classify like any other crash (accounting,
        // backoff, crash-loop notification).
        const now = Date.now();
        state.handoffRelaunchTimestamps =
          state.handoffRelaunchTimestamps.filter(
            (ts) => now - ts < kWatchdogHandoffRelaunchWindowMs,
          );
        if (
          state.handoffRelaunchTimestamps.length >=
          kWatchdogHandoffMaxRelaunchesPerWindow
        ) {
          logEvent(
            "restart",
            "handoff",
            "skipped",
            {
              reason: "rate_limited",
              relaunchesInWindow: state.handoffRelaunchTimestamps.length,
              windowMs: kWatchdogHandoffRelaunchWindowMs,
              code: code ?? null,
              signal: signal ?? null,
            },
            correlationId,
          );
          handleCrashExit({ code, signal, stderrTail, correlationId });
          return;
        }
        state.handoffRelaunchTimestamps.push(now);
        state.lifecycle = "restarting";
        state.health = "unknown";
        state.uptimeStartedAt = null;
        state.crashRecoveryActive = false;
        markExpectedRestartWindow();
        startBootstrapHealthChecks();
        logEvent(
          "restart",
          "handoff",
          "ok",
          {
            source: consumed.handoff?.source ?? null,
            reason: consumed.handoff?.reason ?? null,
            restartKind: consumed.handoff?.restartKind ?? null,
            pid: consumed.handoff?.pid ?? pid ?? null,
            code: code ?? null,
            signal: signal ?? null,
          },
          correlationId,
        );
        // Unlike expectedExit (where the managed restart path relaunches),
        // the gateway deferred its OWN restart to us — relaunch promptly.
        await restartAfterCrash(correlationId, { handoff: true });
        return;
      }
      if (consumed?.status === "rejected") {
        // Info only: a rejected row (pid-mismatch/expired) is not this exit's.
        console.log(
          `[watchdog] gateway restart handoff rejected (${consumed.reason || "unknown"}); classifying exit normally`,
        );
      }
      // A missing handoff row does NOT prove a crash: a beta newcomer that
      // finds a healthy incumbent yields with a plain exit 0 and NO handoff
      // row (the "existing gateway is healthy, leaving it in control" line
      // goes to stdout via log.info — verified in openclaw@2026.8.1-beta.3
      // dist run-*.js — so no stderr signature is available either). A
      // healthy incumbent probe disambiguates: a genuine clean-exit crash
      // leaves no healthy listener behind.
      await resolveExitAfterIncumbentProbe({
        probeToken,
        onHealthy: () =>
          applyBenignExitClassification({
            kind: "stepAside",
            code,
            signal,
            stderrTail,
            correlationId,
          }),
        onUnhealthy: () =>
          handleCrashExit({ code, signal, stderrTail, correlationId }),
      });
    } finally {
      settlePendingExitClassification(probeToken);
    }
  };

  const handleConfigErrorExit = ({
    code,
    signal,
    stderrTail,
    correlationId,
  }) => {
    // Issue #76 A3: classify FIRST (synchronous, pure) so every row this
    // handler writes carries the cause + fingerprint.
    const kernelOomKill = consumeKernelOomKill();
    const classified = classifyExitCause({ code, signal, stderrTail, kernelOomKill });
    const oom = describeOomExit({ code, signal, stderrTail, kernelOomKill });
    const exitAt = new Date().toISOString();
    // Scheduled AFTER this handler's synchronous config_error logEvent so the
    // classifiers' events land INSIDE the incident those events open (the
    // incident tracker stamps events to the active incident).
    setImmediate(() => {
      void classifyOomExit({ oom, code, signal, correlationId });
      void corroborateCrashCause({ classified, code, signal, correlationId, exitAt });
    });
    // Unexpected exit: record it for the status surface. Managed, expected,
    // duplicate-launch, step-aside, and accepted-handoff exits never reach
    // this handler (they are benign by classification).
    state.lastExit = {
      code: code ?? null,
      signal: signal ?? null,
      at: exitAt,
      ...causeExitFields(classified),
    };
    rememberCrashCause(classified, { at: exitAt, correlationId });
    latchConfigError();
    state.uptimeStartedAt = null;
    state.crashRecoveryActive = false;
    state.startupConsecutiveHealthFailures = 0;
    logEvent(
      "config_error",
      "exit_event",
      "failed",
      { code, signal: signal ?? null, stderrTail, ...causeRowDetails(classified) },
      correlationId,
    );
    // Startup medic: bounded automatic repair (managed-key strip, doctor,
    // AI-chosen whitelisted remedy) before the restart-paused latch. It
    // relaunches on success; only when it gives up does the incident latch
    // with the legacy notification.
    const medicRateLimited = (() => {
      const now = Date.now();
      state.medicRunTimestamps = state.medicRunTimestamps.filter(
        (ts) => now - ts < kWatchdogMedicRunWindowMs,
      );
      return state.medicRunTimestamps.length >= kWatchdogMedicMaxRunsPerWindow;
    })();
    if (
      configMedic?.isEnabled?.() &&
      !medicRateLimited &&
      state.medicAttempts < kWatchdogMedicMaxAttempts
    ) {
      state.medicAttempts += 1;
      void runConfigMedic({
        exitCode: code,
        stderrTail,
        correlationId,
        attempt: state.medicAttempts,
      });
      return;
    }
    if (medicRateLimited && configMedic?.isEnabled?.()) {
      logEvent(
        "medic",
        "exit_event",
        "skipped",
        {
          reason: "rate_limited",
          runsInWindow: state.medicRunTimestamps.length,
          windowMs: kWatchdogMedicRunWindowMs,
        },
        correlationId,
      );
    }
    void notifyConfigErrorLatched({ correlationId, stderrTail });
  };

  // ── structural ladder (issue #76 B1, Stage 3) ─────────────────────────────
  //
  //   handleCrashExit ─▶ classify (sync) ─▶ crash row ─▶ structuralCandidate?
  //     ├ no  ─▶ legacy ladder now (crash loop / backoff relaunch); the
  //     │        corroboration lands on its follow-up row as before
  //     └ yes ─▶ runCauseLadder (setImmediate): await the corroboration
  //          ├ corroborated ─▶ runStructuralLadder: tryAcquire the lifecycle
  //          │    lock ("structural_repair"), pass the hold (not re-entrant),
  //          │    structuralRepair.runStructuralRepair → rename exec-approvals
  //          │    → runVerifiedRelaunch ({ intent: "replace" }); no remedy
  //          │    for the cause (schema / plugin / cli) ─▶ PAUSE (a)
  //          ├ uncorroborated + replacement child died inside its launch
  //          │    window with the same fingerprint twice ─▶ PAUSE (b)
  //          └ uncorroborated ─▶ legacy ladder (suspectedCause on its rows)
  //   NEVER: doctor --fix for a corroborated version-family cause; relaunch
  //   of the same binary from this path.
  //   Kill switch OPENCLAW_CRASH_CAUSE_LADDER=off: classification still
  //   records, the ladder and the pause never act (legacy behaviour).
  let structuralRepairMemo = structuralRepair ?? undefined;
  const getStructuralRepair = () => {
    if (structuralRepairMemo !== undefined) return structuralRepairMemo;
    structuralRepairMemo =
      typeof renameStrayExecApprovals === "function"
        ? createStructuralRepair({ renameStrayExecApprovals: () => renameStrayExecApprovals() })
        : null;
    return structuralRepairMemo;
  };
  const ladderArmed = () => !crashCauseLadderDisabled() && Boolean(getStructuralRepair());
  const structuralCandidate = (classified) =>
    Boolean(classified) &&
    isVersionFamilyCause(classified.cause) &&
    causeIsCorroboratable(classified.cause) &&
    ladderArmed();
  // Rule (b) evidence for THIS exit: failPendingReplacement booked
  // replacement_exited in the same tick (onGatewayExit runs it right before
  // the crash handler); anything older is a stale record.
  const consumeReplacementCrash = () => {
    const last = lastReplacementExit;
    lastReplacementExit = null;
    if (!last || Date.now() - last.atMs > 1000) return null;
    return last;
  };
  const runStructuralLadder = async ({ classified, verdict, correlationId, source }) => {
    const { cause, fingerprint } = classified;
    const skip = (reason, extra = {}) => {
      logEvent(
        "repair",
        kStructuralRepairSource,
        "skipped",
        { reason, cause, fingerprint, trigger: source, ...extra },
        correlationId,
      );
      return null;
    };
    if (state.stopRequested) return null;
    if (autoRepairPauseActive()) {
      return skip("auto_repair_paused", { pauseReason: state.autoRepairPaused.reason });
    }
    if (state.operationInProgress) return skip("operation_in_progress");
    const impl = getStructuralRepair();
    if (!impl) return skip("unavailable");
    // Serialize with route restarts / boot like every relaunch site; leased
    // for the relaunch budget.
    const releaseLifecycleLock = gatewayLifecycleLock
      ? gatewayLifecycleLock.tryAcquire("structural_repair", {
          leaseMs: kGatewayRestartOperationBudgetMs,
        })
      : null;
    if (gatewayLifecycleLock && !releaseLifecycleLock) {
      return skip("lifecycle_operation_in_progress");
    }
    state.operationInProgress = true;
    let result = null;
    try {
      result = await impl.runStructuralRepair({
        cause,
        fingerprint,
        corroboration: verdict,
        hold: releaseLifecycleLock,
        correlationId,
        relaunch: runVerifiedRelaunch,
        logEvent,
        source: kStructuralRepairSource,
      });
    } catch (err) {
      console.error(`[watchdog] structural repair threw: ${err?.message || err}`);
      result = {
        ok: false,
        plan: [{ step: "ladder", outcome: "threw", detail: String(err?.message || err).slice(0, 200) }],
        paused: kAutoRepairPauseReasons.STRUCTURAL_REPAIR_FAILED,
      };
    } finally {
      releaseLifecycleLock?.();
      state.operationInProgress = false;
    }
    if (result?.paused) {
      await latchAutoRepairPause({
        cause,
        fingerprint,
        reason: result.paused,
        plan: result.plan,
        corroborated: verdict?.corroborated === true,
        source: kStructuralRepairSource,
        correlationId,
      });
    }
    // Resync only (see runRepair) — must not chain into another repair.
    void runHealthCheck({
      source: "operation_end",
      allowDuringOperation: true,
      allowAutoRepair: false,
    });
    return result;
  };
  const runCauseLadder = async ({
    classified,
    code,
    signal,
    correlationId,
    exitAt,
    source,
    replacementCrash,
  }) => {
    const verdict = await corroborateCrashCause({ classified, code, signal, correlationId, exitAt });
    if (state.stopRequested) return;
    // A newer exit (or a launch) owns recovery now.
    if (state.lastExit?.at !== exitAt) return;
    if (verdict?.corroborated === true) {
      void notifyOncePerIncident(
        "gateway_went_down",
        [
          kNoticeHeader,
          // Deliberately NOT the legacy "went down … will retry" headline: this
          // path does not relaunch the crashed binary (the E5 parity pin reads
          // that copy verbatim).
          withViewLogsSuffix(
            `🔴 Gateway stopped (${describeExit(code, signal)}) — cause ${asInlineCode(classified.cause)} confirmed; ${
              classified.cause === "legacy_exec_approvals"
                ? "AlphaClaw is moving the legacy exec-approvals file aside before relaunching"
                : "relaunching this build would not help, so automatic repair stands down"
            }`,
          ),
        ].join("\n"),
        correlationId,
        "crash",
      );
      const result = await runStructuralLadder({ classified, verdict, correlationId, source });
      // Only a ladder that stood down for a NON-lock reason hands back to the
      // legacy path (kill switch flipped mid-flight, unexpected cause).
      if (result?.skipped === "disabled" || result?.skipped === "not_structural") {
        runLegacyCrashLadder({ code, signal, classified, correlationId, source });
      }
      return;
    }
    // Rule (b): the relaunched child died inside its launch window with the
    // same version-family fingerprint twice — stop the loop even without an
    // independent corroborator (the notice says "Suspected cause").
    if (
      replacementCrash &&
      replacementCrash.sinceLaunchMs != null &&
      replacementCrash.sinceLaunchMs <= kAutoRepairPauseReplacementWindowMs &&
      !state.autoRepairPaused
    ) {
      const count = (replacementCrashFingerprints.get(classified.fingerprint) || 0) + 1;
      replacementCrashFingerprints.set(classified.fingerprint, count);
      if (count >= 2) {
        await latchAutoRepairPause({
          cause: classified.cause,
          fingerprint: classified.fingerprint,
          reason: kAutoRepairPauseReasons.REPLACEMENT_EXITED_TWICE,
          plan: [],
          corroborated: false,
          source,
          correlationId,
        });
        return;
      }
    }
    runLegacyCrashLadder({ code, signal, classified, correlationId, source });
  };

  const handleCrashExit = ({
    code,
    signal,
    stderrTail,
    correlationId,
    // "exit_event" for a managed child's exit; "probe_death" when the probe
    // path proved an adopted serving pid dead (rows and the relaunch source
    // carry it so the ledger names how the death was observed).
    source = "exit_event",
    reason = null,
    evidence = null,
  }) => {
    // Issue #76 A3: classify FIRST (synchronous, pure) so every row this
    // handler writes carries the cause + fingerprint.
    const kernelOomKill = consumeKernelOomKill();
    const classified = classifyExitCause({ code, signal, stderrTail, kernelOomKill });
    const oom = describeOomExit({ code, signal, stderrTail, kernelOomKill });
    const exitAt = new Date().toISOString();
    // Stage 3: was this the pending replacement child inside its launch
    // window (rule b), and does the cause qualify for the structural ladder?
    const replacementCrash = consumeReplacementCrash();
    const structural = structuralCandidate(classified);
    // Scheduled AFTER this handler's synchronous crash logEvent so the
    // classifiers' events land INSIDE the incident those events open (the
    // incident tracker stamps events to the active incident). For a
    // structural candidate the ladder decision itself waits for the verdict.
    setImmediate(() => {
      void classifyOomExit({ oom, code, signal, correlationId });
      if (structural) {
        void runCauseLadder({
          classified,
          code,
          signal,
          correlationId,
          exitAt,
          source,
          replacementCrash,
        });
      } else {
        void corroborateCrashCause({ classified, code, signal, correlationId, exitAt });
      }
    });
    // Unexpected exit: record it for the status surface. Managed, expected,
    // duplicate-launch, step-aside, and accepted-handoff exits never reach
    // this handler (they are benign by classification).
    state.lastExit = {
      code: code ?? null,
      signal: signal ?? null,
      at: exitAt,
      ...causeExitFields(classified),
    };
    rememberCrashCause(classified, { at: exitAt, correlationId });
    notePauseUnhealthy();
    state.lifecycle = "crashed";
    state.health = "unhealthy";
    state.uptimeStartedAt = null;
    state.crashRecoveryActive = true;
    state.crashTimestamps.push(Date.now());
    trimCrashWindow();
    logEvent(
      "crash",
      source,
      "failed",
      {
        code: code ?? null,
        signal: signal ?? null,
        stderrTail,
        // The crashed process's identity — the incident tracker uses it to
        // correlate a frozen leak-episode summary to THIS crash instead of
        // trusting the time window alone.
        pid: state.lastExitedGatewayPid ?? null,
        ...(reason ? { reason } : {}),
        ...(evidence ? { evidence } : {}),
        ...causeRowDetails(classified),
      },
      correlationId,
    );
    // Open the incident at the FIRST unexpected exit: the down notice below
    // dedupes on it, and recovery (shouldNotifyRecovery keys off an open
    // incident) becomes symmetric — the operator who hears "went down" also
    // hears "running again" (the latter classified verbose). Same-key
    // openIncident calls are no-ops, so the crash-loop branch's own open
    // cannot reset the sent-keys seam.
    openIncident("gateway_recovery");
    if (structural) {
      // The ladder decision waits for the corroboration verdict: a
      // corroborated version-family cause must NOT relaunch this binary, an
      // uncorroborated one takes the legacy ladder from runCauseLadder.
      return;
    }
    runLegacyCrashLadder({ code, signal, classified, correlationId, source, oom });
  };

  // The pre-Stage-3 crash ladder: crash loop → doctor, else the backoff
  // relaunch of the same binary.
  const runLegacyCrashLadder = ({ code, signal, classified, correlationId, source, oom = null }) => {
    if (classified?.cause === "disk_full" && holdForDiskFull({ source, correlationId })) return;
    // While the disk is held full, an exit that names no cause is the same
    // outage; one with another recognised cause hands back to this ladder.
    if (diskFullHold.active()) {
      if (!classified || classified.cause === "unknown") return;
      clearDiskFullHold("other_cause", correlationId);
    }
    if (state.crashTimestamps.length >= kWatchdogCrashLoopThreshold) {
      crashRecovery?.cancel("crash_loop");
      state.lifecycle = "crash_loop";
      openIncident("gateway_recovery");
      logEvent(
        "crash_loop",
        source,
        "failed",
        {
          crashesInWindow: state.crashTimestamps.length,
          windowMs: kWatchdogCrashLoopWindowMs,
          ...causeRowDetails(classified),
        },
        correlationId,
      );
      // A latched pause stops the whole branch: no doctor — the pause names
      // a build that provably cannot use what is on disk; only an operator
      // (or the health hold) lifts it.
      if (autoRepairPauseActive()) {
        logEvent(
          "repair",
          source,
          "skipped",
          {
            reason: "auto_repair_paused",
            cause: state.autoRepairPaused.cause,
            fingerprint: state.autoRepairPaused.fingerprint,
          },
          correlationId,
        );
        return;
      }
      void notifyCrash({
        key: "crash_loop_detected",
        correlationId,
        oom,
        lines: [
          "🐺 *AlphaClaw Watchdog*",
          withViewLogsSuffix(
            state.autoRepair
              ? "🔴 Gateway unstable — crash loop detected, auto-repairing..."
              : "🔴 Gateway unstable — crash loop detected",
          ),
          `Crashes: ${state.crashTimestamps.length} in the last ${Math.floor(kWatchdogCrashLoopWindowMs / 1000)}s`,
          `Last exit: ${describeExit(code, signal)}`,
          ...suspectedCauseLines(classified),
          ...(state.autoRepair
            ? []
            : [
                // E5 (TODOS.md "Notification remediation-action parity"):
                // name the remediation with the Watchdog
                // card's own action vocabulary — a crash-looping gateway with
                // restarts paused is the `down` state, whose primary action is
                // Restart with Repair secondary (gateway-state.js catalog; the
                // parity test asserts these literals against the catalog).
                "Automatic gateway restart paused; manual action required — use Restart (or Repair) from the Watchdog tab.",
              ]),
        ],
      });
      if (state.autoRepair) {
        void runRepair({
          source: "crash_loop",
          correlationId,
        }).then((result) => {
          // A crash-loop repair racing an in-flight relaunch is skipped with
          // operation_in_progress, a still-unverified replacement with
          // replacement_pending, and a lost lease with lease_expired — all
          // transient (kTransientRepairSkipReasons); keep retrying on a short
          // cadence (bounded) instead of silently dropping the repair the
          // notification promised.
          const scheduleRetry = (attempt) => {
            if (state.stopRequested || attempt > 5) return;
            const retryTimer = setTimeout(() => {
              crashLoopRetryTimers.delete(retryTimer);
              if (state.stopRequested) return;
              void runRepair({
                source: "crash_loop_retry",
                correlationId,
              }).then((retryResult) => {
                if (
                  !state.stopRequested &&
                  retryResult?.skipped &&
                  kTransientRepairSkipReasons.has(retryResult?.reason)
                ) {
                  scheduleRetry(attempt + 1);
                }
              });
            }, 2000);
            crashLoopRetryTimers.add(retryTimer);
            if (typeof retryTimer.unref === "function") retryTimer.unref();
          };
          if (!state.stopRequested && result?.skipped && kTransientRepairSkipReasons.has(result?.reason)) {
            scheduleRetry(1);
          }
        });
        return;
      }
      return;
    }

    // Below the crash-loop early returns: restart IS the selected action
    // here, so the copy can say so — but non-committally ("will retry"), a
    // selected branch is not a completed action. Once per incident; the
    // backoff retries inside restartAfterCrash stay silent.
    void notifyCrash({
      key: "gateway_went_down",
      correlationId,
      oom,
      lines: [
        "🐺 *AlphaClaw Watchdog*",
        withViewLogsSuffix(
          `🔴 Gateway went down (${describeExit(code, signal)}) — AlphaClaw will retry automatically`,
        ),
        ...suspectedCauseLines(classified),
      ],
    });
    void restartAfterCrash(correlationId, { source });
  };

  const onGatewayExit = ({
    code,
    signal,
    expectedExit = false,
    stderrTail = [],
    pid = null,
    // Adopted cold-restart supervisor (issue #56): the real gateway's pid,
    // which is what the restart-handoff row is keyed by, and the shape flag.
    workerPid = null,
    supervisor = false,
    launchedAt = null,
    // The launch generation this child was spawned under (gateway.js spawn
    // counter; null for a legacy payload) — the exit fence below.
    generation = null,
  } = {}) => {
    // A stopped watchdog (shutdown drain, deliberate stop) must not react to
    // the gateway exit it caused — re-arming health probes or logging restart
    // events mid-drain. Boot-time crashes are unaffected: stopRequested is
    // only ever set by stop().
    if (state.stopRequested) return;
    // Stale predecessor (issue #56): a cold restart marks the OLD supervisor
    // expected, forgets it, and adopts the NEW one — but the old gateway can
    // drain for minutes and its launcher exits long after onGatewayLaunch
    // moved state.gatewayPid to the successor. Booking that late exit as the
    // live gateway's "restarting" would arm an expected-restart window over a
    // healthy process and blind detection until a probe clears it. Record it
    // and stop; the successor's lifecycle is untouched.
    if (
      expectedExit &&
      pid != null &&
      state.gatewayPid != null &&
      pid !== state.gatewayPid
    ) {
      logEvent(
        "restart",
        "exit_event",
        "ok",
        {
          expectedExit: true,
          stalePredecessor: true,
          pid,
          currentPid: state.gatewayPid,
          code: code ?? null,
          signal: signal ?? null,
        },
        createCorrelationId(),
      );
      // A pending child stopped by a route restart drains after the successor
      // took gatewayPid: still its exit — end the obligation here too.
      failPendingIfExitMatches({
        pid,
        workerPid,
        generation,
        code,
        signal,
        expectedExit,
        extra: { stalePredecessor: true },
      });
      return;
    }
    // Generation fence: an UNEXPECTED late exit of an older launch (a
    // launcher that died after "listening on" moved the identity to its
    // successor) must not re-arm the crash window or the restart ladder for
    // the gateway that is serving now. Both generations known and the exit's
    // older → record and stop. A relaunch that dies before it ever served
    // carries a generation ≥ the serving one and classifies normally.
    if (
      generation != null &&
      state.servingLaunchGeneration != null &&
      generation < state.servingLaunchGeneration
    ) {
      logEvent(
        "restart",
        "exit_event",
        "ok",
        {
          expectedExit,
          stalePredecessor: true,
          generation,
          currentGeneration: state.servingLaunchGeneration,
          pid,
          currentPid: state.servingRootPid ?? state.gatewayPid ?? null,
          code: code ?? null,
          signal: signal ?? null,
        },
        createCorrelationId(),
      );
      // The fenced exit may be the pending child itself (a foreign launch
      // moved the serving generation past ours): its obligation ends here,
      // or it would block repair until the deadline.
      failPendingIfExitMatches({
        pid,
        workerPid,
        generation,
        code,
        signal,
        expectedExit,
        extra: { stalePredecessor: true },
      });
      return;
    }
    // The exiting process's identity, for crash-event details (episode
    // correlation) — captured before any classification path runs.
    state.lastExitedGatewayPid = pid ?? state.gatewayPid ?? null;
    const oomKillAfter = readOomKillCountSafe();
    state.exitOomKillEvidence = {
      before: state.oomKillAtLaunch,
      after: oomKillAfter,
      supervisionMode: state.supervisionMode,
    };
    // Always update to oomKillAfter (including null when unreadable) so an
    // earlier generation's baseline cannot falsely attribute a pre-launch OOM
    // to the next generation.
    state.oomKillAtLaunch = oomKillAfter;
    if (!expectedExit && expectedRestartOwner) clearExpectedRestartWindow();
    // Freeze a live leak episode NOW, not on the replacement pid's first
    // sample (up to one 60s tick later): an incident that closes inside that
    // window must still carry the episode that killed the predecessor. Also
    // drop the dead episode's notification-dedupe keys (they can never fire
    // again; pid-change episodes otherwise never emit the `cleared`
    // transition that prunes them). Guarded by pid: a duplicate-launch or
    // step-aside exit (the incumbent keeps running) must not freeze a live
    // episode on the surviving process.
    const monitoredExit =
      pid == null ||
      (state.gatewayPid == null && state.servingRootPid == null) ||
      pid === state.gatewayPid ||
      isServingProcess(pid) ||
      isServingProcess(workerPid);
    if (monitoredExit) {
      try {
        const liveEpisodeId = memoryMonitor.getTrend().episodeId;
        memoryMonitor.noteProcessExited(Date.now(), pid);
        clearLiveMemoryEpisode(liveEpisodeId);
        // Both status surfaces flip together: without this, the 2s SSE keeps
        // claiming the pre-exit trend for up to 60s (until the next tick)
        // while the resources payload already says no_gateway.
        memoryIdleState = "no_gateway";
        noteMemoryTrendState("no_gateway");
      } catch {}
      // Stop sampling the dead pid (memory tick only — state.gatewayPid stays
      // for status/supervision/classification across the relaunch window).
      memoryMonitoredPid = null;
    }
    // The serving identity ends with its process (root or worker; a legacy
    // payload without a pid IS the managed child). gatewayPid keeps today's
    // semantics — retained across the relaunch window.
    if (pid == null || isServingProcess(pid) || isServingProcess(workerPid)) {
      clearServingIdentity();
    }
    if (
      state.restartFailureNote &&
      state.restartFailureNote.transferredToGeneration == null
    ) {
      state.restartFailureNote.restartChildInvalidated = true;
    }
    // Every exit supersedes any pending async classification from an earlier
    // exit; the token captured here guards this exit's own deferrals.
    const probeToken = advancePendingExitProbeToken();
    const correlationId = createCorrelationId();
    clearDegradedHealthCheckTimer();
    clearSafeModeState();
    // The readiness axis is generation-local (#87 A4 / R1): whatever /readyz
    // said was said by the process that just exited. Reset here, on EVERY
    // classified exit path (relaunch or not), so a gateway adopted or
    // relaunched later never inherits a not_ready and its X1 recovery hold.
    resetReadinessGeneration();
    state.degradedSince = null;
    flushPendingProbeRun();
    // The pending replacement's own child exited: the obligation fails as
    // replacement_exited, then the exit classifies normally below (crash,
    // expected restart, benign — whatever it was).
    failPendingIfExitMatches({ pid, workerPid, generation, code, signal, expectedExit });
    // openclaw >= 2026.9.1-beta.1 exits 130 (SIGINT) / 143 (SIGTERM) on
    // forwarded signals instead of dying BY the signal (code null) or exiting
    // 1 — an alphaclaw-initiated stop/restart must not be booked as a crash.
    // Only honored under expectedExit; an unexpected 130/143 (external kill)
    // still runs crash accounting. SIGKILL escalation still lands in
    // code == null.
    // Adopted supervisor (issue #56): the OpenClaw launcher forwards our
    // SIGTERM, then hard-kills a gateway still draining at 2s and exits 1 —
    // so an EXPECTED stop of that shape legitimately lands as code 1.
    if (
      expectedExit &&
      (code == null ||
        code === 0 ||
        code === 130 ||
        code === 143 ||
        (supervisor && code === 1))
    ) {
      state.lifecycle = "restarting";
      state.health = "unknown";
      state.uptimeStartedAt = null;
      state.crashRecoveryActive = false;
      markExpectedRestartWindow();
      startBootstrapHealthChecks();
      state.exitOomKillEvidence = null;
      logEvent(
        "restart",
        "exit_event",
        "ok",
        { expectedExit: true, code: code ?? null, signal: signal ?? null },
        correlationId,
      );
      return;
    }
    // A clean exit AlphaClaw did NOT initiate: under external supervision
    // (2026.8.1+, supervisor mode on by default) this can be the gateway's
    // own restart request — the handoff row proves it. Only this gated case
    // goes async; with supervisor mode escape-hatched off the crash
    // classification below stays synchronous and the consume CLI is never
    // spawned.
    if (code === 0 && supervisorModeActive()) {
      void resolveSupervisedCleanExit({
        code,
        signal,
        stderrTail,
        // The handoff row carries the GATEWAY's pid; for an adopted
        // supervisor that is the resolved worker pid, not the launcher's.
        pid: workerPid ?? pid ?? state.gatewayPid,
        correlationId,
        probeToken,
      });
      return;
    }
    if (isDuplicateGatewayLaunchExit({ code, stderrTail })) {
      state.exitOomKillEvidence = null;
      // Synchronous by contract (tests pin it): the listener/port wording
      // alone is conclusive — the incumbent answered the bind.
      applyBenignExitClassification({
        kind: "duplicateLaunch",
        code,
        signal,
        stderrTail,
        correlationId,
      });
      return;
    }
    // Exit-1 ownership conflict (gap 4): the state-ownership / gateway-lock
    // wording family a LOSING contender prints — never EADDRINUSE, because
    // upstream acquires ownership before the bind. Inside the startup window
    // the exit is corroborated against the incumbent asynchronously (same
    // protocol as the exit-78 step-aside). Outside the window: today's crash
    // flow.
    if (
      code === 1 &&
      (withinStartupWindow(launchedAt, kOwnershipConflictStartupWindowMs) ||
        isTransientConflictKind(state.incumbentConflict?.kind))
    ) {
      const conflict = classifyConflictSafe(stderrTail);
      if (conflict) {
        // Upstream's countdown is relative to its refusal, which printed
        // moments before this exit: anchor it now.
        if (conflict.retryAfterMs != null) {
          conflict.heartbeatLapseAtMs = ownerHeartbeatLapseAtMs(conflict.retryAfterMs);
        }
        void resolveOwnershipConflictExit({
          conflict,
          code,
          signal,
          stderrTail,
          correlationId,
          probeToken,
        });
        return;
      }
    }

    if (code === kOpenclawConfigErrorExitCode) {
      // 2026.8.1 overloads exit 78: a healthy-incumbent step-aside must not
      // latch or spend a medic run (a false-positive config classification
      // would cost an unnecessary medic run + notification). Signature +
      // startup window match here; the third signal (healthy incumbent probe)
      // resolves asynchronously — any signal missing keeps the synchronous
      // config-error flow below (medic → latch).
      if (
        isHealthyIncumbentStepAsideExit({ code, stderrTail }) &&
        withinStepAsideStartupWindow(launchedAt)
      ) {
        void resolveStepAsideExit({
          code,
          signal,
          stderrTail,
          correlationId,
          probeToken,
        });
        return;
      }
      handleConfigErrorExit({ code, signal, stderrTail, correlationId });
      return;
    }

    handleCrashExit({ code, signal, stderrTail, correlationId });
  };

  // Exit-1 ownership-conflict classification over the stderr tail (dep null
  // or throwing → no classification; the exit takes today's crash flow).
  const classifyConflictSafe = (stderrTail) => {
    if (typeof classifyOwnershipConflict !== "function") return null;
    const text = (Array.isArray(stderrTail) ? stderrTail : [])
      .map((line) => String(line ?? ""))
      .join("\n");
    if (!text) return null;
    try {
      return classifyOwnershipConflict(text) || null;
    } catch {
      return null;
    }
  };

  // Launch notification (gateway.setGatewayLaunchHandler). Payload:
  //   { startedAt, launchedAt, pid, servingPid, rootPid, workerPid, startTicks,
  //     generation, supervision: "managed" | "adopted" | "detached" }
  //   pid        the child AlphaClaw spawned (gatewayPid — the UI's managed
  //              signal); null for adopted/detached
  //   rootPid    process-tree root (launcher/supervisor) → servingRootPid,
  //              the memory sampler's subtree root
  //   servingPid / workerPid   the process answering the port → servingPid
  //   generation gateway.js's spawn counter → servingLaunchGeneration (the
  //              exit fence); null for adopted
  // Fenced and idempotent: a payload whose generation is OLDER than the
  // serving one is a delayed notification from a predecessor and is ignored;
  // a payload for the CURRENT (generation, rootPid) neither bumps servingSeq
  // nor resets state — it may only enrich servingPid with a later-resolved
  // worker. "adopted" while lifecycle is already running updates identity
  // only (an unhealthy incumbent stays visibly unhealthy); every other case
  // is today's full launch reset. A pending replacement is matched here
  // (identity observed) so the next green + ready probe can certify it.
  const onGatewayLaunch = ({
    startedAt = Date.now(),
    launchedAt = null,
    pid = null,
    servingPid = null,
    rootPid = null,
    workerPid = null,
    workerVerified = false,
    startTicks = null,
    generation = null,
    supervision = "managed",
  } = {}) => {
    const mode =
      supervision === "adopted" || supervision === "detached"
        ? supervision
        : "managed";
    const nextLaunchedAt = mode === "managed" ? normalizeLaunchTimestamp(launchedAt) : null;
    const nextServingStartedAt = mode === "managed" ? normalizeLaunchTimestamp(startedAt) : null;
    const nextRoot = rootPid ?? pid ?? null;
    const nextServing = workerPid ?? servingPid ?? nextRoot;
    if (
      generation != null &&
      state.servingLaunchGeneration != null &&
      generation < state.servingLaunchGeneration
    ) {
      logEvent(
        "restart",
        "launch_event",
        "skipped",
        {
          reason: "stale_launch_generation",
          generation,
          currentGeneration: state.servingLaunchGeneration,
          pid: nextRoot,
        },
        createCorrelationId(),
      );
      return;
    }
    const nextStartTicks = startTicks ?? readStartTicksSafe(nextRoot);
    if (
      nextRoot != null &&
      nextRoot === state.servingRootPid &&
      mode === state.supervisionMode &&
      (mode === "adopted" ? null : generation) === state.servingLaunchGeneration &&
      (nextStartTicks == null || state.servingStartTicks == null || nextStartTicks === state.servingStartTicks)
    ) {
      // Idempotent redelivery (managed: same mode + generation + root + startTicks;
      // adopted: same mode + root + startTicks, generation null on both sides);
      // the worker may resolve later than the root.
      if (nextServing != null && nextServing !== state.servingPid) {
        state.servingPid = nextServing;
        state.servingWorkerVerified = workerVerified === true;
      } else if (nextServing != null && workerVerified === true) {
        state.servingWorkerVerified = true;
      }
      if (state.oomKillAtLaunch === null) state.oomKillAtLaunch = readOomKillCountSafe();
      if (state.servingStartTicks === null && nextStartTicks != null) {
        state.servingStartTicks = nextStartTicks;
      }
      if (mode !== "managed" && state.restartFailureNote && state.restartFailureNote.transferredToGeneration == null) {
        state.restartFailureNote.restartChildInvalidated = true;
      }
      if (mode === "managed" && pid != null) {
        state.gatewayPid = pid;
      }
      if (mode === "managed" && state.lifecycle === "running") {
        if (state.gatewayLaunchedAt === null && nextLaunchedAt !== null) {
          state.gatewayLaunchedAt = nextLaunchedAt;
        }
        if (state.servingStartedAt === null && nextServingStartedAt !== null) {
          state.servingStartedAt = nextServingStartedAt;
        }
      }
      return;
    }
    const alreadyRunning = state.lifecycle === "running";
    const previousRoot = state.servingRootPid;
    crashRecovery?.cancel("successor_observed");
    state.servingSeq += 1;
    state.servingPid = nextServing;
    state.servingWorkerVerified = nextServing != null && workerVerified === true;
    state.servingRootPid = nextRoot;
    state.servingStartTicks = nextStartTicks;
    state.servingLaunchGeneration = mode === "adopted" ? null : generation;
    state.supervisionMode = mode;
    if (mode !== "managed" && state.restartFailureNote && state.restartFailureNote.transferredToGeneration == null) {
      state.restartFailureNote.restartChildInvalidated = true;
    }
    state.exitOomKillEvidence = null;
    state.oomKillAtLaunch = readOomKillCountSafe();
    // Subtree root, not the worker: `gateway run` forks the worker that
    // holds the real heap and the sampler walks the tree from the root.
    memoryMonitoredPid = nextRoot;
    flushPendingProbeRun();
    const pending = state.pendingReplacement;
    if (
      pending &&
      !pending.identityObservedAt &&
      pendingMatchesLaunch(pending, { pid, rootPid: nextRoot, generation, supervision: mode })
    ) {
      observePendingIdentity(pending, {
        rootPid: nextRoot,
        workerPid: workerPid ?? null,
        generation,
      });
    }
    if (mode === "adopted" && alreadyRunning) {
      // Identity only: adoption never resets health, degraded counters or the
      // incident of a gateway that is already being watched. A DIFFERENT root
      // pid, though, is a new gateway generation (servingSeq moved above, so
      // every in-flight probe is already superseded): its readiness starts
      // clean — axis, episode key, transitional / hold clocks and the
      // telemetry floors (#87 G6) — or the new process would inherit the
      // predecessor's not-ready episode and be HELD against it for up to the
      // ready budget while its own /readyz is still unavailable. The first
      // identification of the process already being watched (previousRoot
      // null) resets nothing.
      if (previousRoot != null && nextRoot != null && nextRoot !== previousRoot) {
        resetReadinessGeneration();
      }
      state.gatewayLaunchedAt = null;
      state.servingStartedAt = null;
      if (!state.uptimeStartedAt) state.uptimeStartedAt = startedAt;
      return;
    }
    advancePendingExitProbeToken();
    clearDegradedHealthCheckTimer();
    state.configurationErrorActive = false;
    state.medicAttempts = 0;
    // A real launch happened, so an earlier hook-aborted launch is history.
    clearPrelaunchHookFailure();
    state.lifecycle = "running";
    state.health = "unknown";
    resetReadinessGeneration();
    state.startupConsecutiveHealthFailures = 0;
    state.degradedConsecutiveFailures = 0;
    state.incumbentConflict = null;
    // A managed launch of ours is on the port now: the external incumbent's
    // cold-boot grace no longer applies.
    state.incumbentGraceUntilMs = null;
    state.incumbentGracePid = null;
    state.crashRecoveryActive = false;
    if (!expectedRestartOwner) clearExpectedRestartWindow();
    state.uptimeStartedAt = startedAt;
    state.gatewayStartedAt = startedAt;
    state.gatewayLaunchedAt = nextLaunchedAt;
    state.servingStartedAt = nextServingStartedAt;
    state.healthConfirmedSinceLaunch = false;
    // The child AlphaClaw spawned — set only by launches (null for an
    // adopted/detached incumbent), retained across the relaunch window.
    state.gatewayPid = pid;
    startBootstrapHealthChecks();
  };

  // Suppression follows the caller's operation lease when provided (a manual
  // restart's ready budget), not a fixed window 8x shorter than the budget.
  // The expected-restart window is bounded by the operation LEASE (a worst-
  // case ceiling), but a settled operation must close it immediately: with a
  // dead gateway no successful probe will ever arrive to clear it, and a
  // 10-minute suppression window would hide the death from detection,
  // notifications, and repair.
  const onExpectedRestartSettled = (owner = null) => {
    if (owner !== expectedRestartOwner) return;
    clearExpectedRestartWindow();
    const generationAtSettle = pendingExitProbeToken;
    void runHealthCheck({
      source: "operation_end",
      allowDuringOperation: true,
      allowAutoRepair: false,
    }).then((healthy) => {
      if (generationAtSettle !== pendingExitProbeToken) return;
      if (!healthy && state.lifecycle === "restarting") {
        // The operation is over and the gateway did NOT come back healthy.
        // Left as "restarting", the reducer reads launch-in-progress and the
        // card pulses "Starting" forever with no Retry — demote to stopped so
        // it reports Down with real remediation actions.
        state.lifecycle = "stopped";
        state.uptimeStartedAt = null;
      }
    });
  };

  // `supersedes: "user"` (the route only): a NEW user restart supersedes the
  // failed one's note. The watchdog's own planned restarts (the repair's
  // cold restart, memory mitigation) keep the note and stamp the generation
  // their launch will take, so the recovery can be attributed to them.
  const onExpectedRestart = ({ expiresAt = 0, retainUntilReady = false, supersedes = null } = {}) => {
    expectedRestartOwner = retainUntilReady ? Object.freeze({}) : null;
    advancePendingExitProbeToken();
    clearDegradedHealthCheckTimer();
    clearSafeModeState();
    flushPendingProbeRun();
    if (supersedes === "user") {
      settleRestartFailureNote(activeRestartFailureNote(), "superseded");
      clearRestartFailureNote();
    } else {
      const failureNote = activeRestartFailureNote();
      if (failureNote) failureNote.transferredToGeneration = state.servingSeq + 1;
    }
    // A planned restart (route, mitigation, the repair's own cold restart)
    // stops whatever we relaunched: an open obligation can never be proven
    // now, and left standing it would keep every green probe liveness-only
    // for the rest of its budget. Supersede it; the restart's own launch
    // notification carries the next identity.
    if (state.pendingReplacement) {
      failPendingReplacement(
        state.pendingReplacement,
        "replacement_superseded",
        { supersededBy: "expected_restart" },
        kRestartVerdicts.REPLACEMENT_SUPERSEDED,
      );
    }
    state.lifecycle = "restarting";
    state.health = "unknown";
    resetReadinessGeneration();
    state.uptimeStartedAt = null;
    state.gatewayLaunchedAt = null;
    state.servingStartedAt = null;
    state.startupConsecutiveHealthFailures = 0;
    state.degradedConsecutiveFailures = 0;
    state.incumbentConflict = null;
    state.crashRecoveryActive = false;
    const leaseMs = expiresAt > Date.now() ? expiresAt - Date.now() : undefined;
    markExpectedRestartWindow(leaseMs);
    startBootstrapHealthChecks();
    return expectedRestartOwner;
  };

  // ── failed-restart note + recheck ladder (bug #137) ──────────────────────
  // Lifecycle: filed by the route (noteRestartFailure) → cleared by a new user
  // restart (onExpectedRestart supersedes "user"), by the first identity-clear
  // green probe (applyHealthyProbeResult step 5, one `restart /
  // restart_failure_note / ok` row naming recoveredBy) or lazily at its 15 min
  // expiry (an expired note is no note). The watchdog's own planned restarts
  // carry it (transferredToGeneration). Rechecks are fenced on the note's
  // version: a replaced or cleared note turns a late timer into a no-op.
  const activeRestartFailureNote = () => {
    const note = state.restartFailureNote;
    if (!note) return null;
    if (Date.now() >= note.expiresAtMs) {
      settleRestartFailureNote(note, "expired");
      clearRestartFailureNote();
      return null;
    }
    return note;
  };
  // The first ending wins (a refusal is not rewritten as "expired" ten
  // minutes later); a later green probe still reports recovered through
  // onRestartFailureRecovered, which the record lets override.
  const settleRestartFailureNote = (note, status, reason = null) => {
    if (!note || note.settled) return;
    note.settled = { status, reason };
    if (typeof onRestartFailureSettled !== "function") return;
    try {
      onRestartFailureSettled({ operationId: note.operationId, code: note.code, status, reason, at: Date.now() });
    } catch (err) {
      console.warn(`[watchdog] restart-failure settle hook threw: ${err?.message || err}`);
    }
  };
  const getRestartFailureNote = () => describeRestartFailureNote(activeRestartFailureNote());
  const cancelRestartFailureRecheck = () => {
    if (restartFailureRecheck?.timer) clearTimeout(restartFailureRecheck.timer);
    restartFailureRecheck = null;
  };
  const clearRestartFailureNote = () => {
    state.restartFailureNote = null;
    cancelRestartFailureRecheck();
  };
  // runHealthCheck's tell for the sustained-failure bypass.
  const restartFailureBypassActive = () => activeRestartFailureNote()?.gatewayDown === true;
  // Incident cause linkage (bug #137 PR 2). While the note stands the port
  // has not answered ready since the failed restart (the note clears at the
  // first identity-clear green probe), so the health_check / readiness_degraded
  // rows that open or feed a degraded incident name the restart op as the
  // SUSPECTED cause — the tracker's trackCause reads cause/by/corroborated
  // off any row's details, and a corroborated crash cause always outranks
  // this suspicion. Null when no note stands: the rows stay as they were.
  const restartFailureCauseDetails = () => {
    const note = activeRestartFailureNote();
    if (!note) return null;
    return {
      cause: note.code === "restart_failed" ? "restart_failed" : `restart_${note.code}`,
      by: note.operationId == null ? null : `restart:${note.operationId}`,
      corroborated: false,
    };
  };

  const armRestartFailureRecheck = (sequence) => {
    sequence.timer = setTimeout(() => {
      sequence.timer = null;
      void runRestartFailureRecheck(sequence);
    }, kRestartFailureRecheckDelaysMs[sequence.step]);
    if (typeof sequence.timer.unref === "function") sequence.timer.unref();
  };
  // One rung: probe with repair allowed, then stop at the first of a healthy
  // answer, a repair decision (runRepair reached — admitted or refused by its
  // own deduped row), the note cleared / superseded / expired, stop(), or the
  // ladder's end. A rung that never probed (pendingExitClassification, an
  // operation in progress) is not a decision: the next rung still fires.
  const runRestartFailureRecheck = async (sequence) => {
    const noteStands = () => {
      const note = restartFailureRecheck === sequence ? activeRestartFailureNote() : null;
      return !!note && note.version === sequence.version && note.gatewayDown && !state.stopRequested;
    };
    if (!noteStands()) {
      if (restartFailureRecheck === sequence) restartFailureRecheck = null;
      return;
    }
    let result = false;
    try {
      result = await runHealthCheck({
        source: kRestartFailureRecheckSource,
        allowAutoRepair: true,
      });
    } catch (err) {
      console.error(`[watchdog] restart-failure recheck probe threw: ${err?.message || err}`);
    }
    if (restartFailureRecheck !== sequence) return;
    sequence.step += 1;
    const stands = noteStands();
    if (
      !stands ||
      sequence.decided ||
      result?.healthy === true ||
      sequence.step >= kRestartFailureRecheckDelaysMs.length
    ) {
      restartFailureRecheck = null;
      // A note that ended (green probe, newer restart, expiry, stop) was
      // settled where it ended; an admitted repair settles at its green
      // probe or the note's expiry. What is left settles here.
      const repair = sequence.repair;
      if (!stands || result?.healthy === true || repair?.ok === true) return;
      const note = activeRestartFailureNote();
      if (!sequence.decided) settleRestartFailureNote(note, "still_down");
      else if (repair?.skipped && repair.reason) settleRestartFailureNote(note, repair.reason, repair.reason);
      else settleRestartFailureNote(note, "repair_failed", repair?.reason ?? null);
      return;
    }
    armRestartFailureRecheck(sequence);
  };

  // The route's handoff after a failed restart. Idempotent per operationId
  // (the same failure reported twice returns the live note, no second
  // ladder); a different operationId replaces the note and bumps its
  // version. The ladder arms only when the port is proven down AND repair
  // would be admitted right now — any refusal is the route's to render.
  const noteRestartFailure = ({
    operationId = null,
    code = "restart_failed",
    phase = null,
    signalled = false,
    gatewayDown = false,
  } = {}) => {
    const id = operationId == null ? null : String(operationId).slice(0, 120);
    const existing = activeRestartFailureNote();
    if (existing && id != null && existing.operationId === id) {
      const live = restartFailureRecheck?.version === existing.version ? restartFailureRecheck : null;
      return {
        admission: peekRepairAdmission(),
        recheck: {
          scheduled: live != null,
          delaysMs: live ? kRestartFailureRecheckDelaysMs.slice(live.step) : [],
        },
        note: describeRestartFailureNote(existing),
        ...(existing.settled ? { settled: { ...existing.settled } } : {}),
      };
    }
    settleRestartFailureNote(existing, "superseded");
    cancelRestartFailureRecheck();
    restartFailureNoteVersion += 1;
    const atMs = Date.now();
    const note = {
      version: restartFailureNoteVersion,
      operationId: id,
      code: kRestartFailureCodes.has(code) ? code : "restart_failed",
      phase: phase == null ? null : String(phase).slice(0, 80),
      signalled: signalled === true,
      gatewayDown: gatewayDown === true,
      at: new Date(atMs).toISOString(),
      atMs,
      expiresAtMs: atMs + kRestartFailureNoteTtlMs,
      transferredToGeneration: null,
      restartChildInvalidated: false,
    };
    state.restartFailureNote = note;
    // One row per filed note: an incident already open at this moment takes
    // the restart as its suspected cause through the tracker's normal append
    // path; with nothing open the row is plain history and the next failed
    // probe (restartFailureCauseDetails) carries the cause into the open.
    logEvent(
      "restart",
      "restart_failed",
      "failed",
      {
        operationId: note.operationId,
        code: note.code,
        phase: note.phase,
        signalled: note.signalled,
        gatewayDown: note.gatewayDown,
        ...restartFailureCauseDetails(),
      },
      createCorrelationId(),
    );
    const admission = peekRepairAdmission();
    const scheduled = note.gatewayDown && admission.ok && !state.stopRequested;
    if (scheduled) {
      restartFailureRecheck = { version: note.version, step: 0, timer: null, decided: false };
      armRestartFailureRecheck(restartFailureRecheck);
    } else if (note.gatewayDown) {
      // Nothing will recheck: a refusal is the ending now (the route renders
      // the same clause), and so is a watchdog that is stopping.
      const reason = admission.ok ? null : String(admission.reason || "blocked");
      settleRestartFailureNote(note, reason ?? "stopped", reason);
    }
    return {
      admission,
      recheck: { scheduled, delaysMs: scheduled ? [...kRestartFailureRecheckDelaysMs] : [] },
      note: describeRestartFailureNote(note),
      ...(note.settled ? { settled: { ...note.settled } } : {}),
    };
  };

  // `force` (POST /api/watchdog/repair { force: true }) is the explicit
  // one-shot resume of a latched auto-repair pause (Codex 10 c): the pause
  // clears for THIS attempt; the same fingerprint re-latches if the repair
  // fails again. A plain manual repair while paused is refused
  // (skipped auto_repair_paused) — manual repairs are always `force`d past the
  // legacy latches (config error, awaiting recovery), as before.
  const triggerRepair = async ({ force = false, boxLockWaitMs = undefined, signal = null } = {}) => {
    const correlationId = createCorrelationId();
    return runRepair({
      source: "manual",
      correlationId,
      force: true,
      resumePaused: force === true,
      boxLockWaitMs,
      signal,
    });
  };

  // Gateway prelaunch hook outcome (gateway.js setGatewayPrelaunchHookHandler,
  // composed in lib/server.js via createGatewayPrelaunchHookHandler). Shape:
  // { status: "ran"|"refused"|"failed", code, hookPath, message, site,
  //   durationMs, exitCode, signal }.
  //   refused|failed → the launch at `site` was ABORTED (nothing new is
  //                    running): degradedReason names it and ONE
  //                    health_check/failed row opens/appends the degraded
  //                    incident (watchdog-incidents.js classifies exactly that
  //                    row as "open"); the next successful launch or healthy
  //                    probe clears both, and that probe's ok row closes it.
  //   ran            → clears an earlier failure (this launch proceeds).
  // No phase change: the phase enum stays at its 15 values — the phase the
  // latches already derive (stopped / crash_backoff / healthy for a refused
  // light restart of a live gateway) is narrated by the new reason instead.
  // Display-only like every degradedReason: the ladder never reads it.
  const clearPrelaunchHookFailure = () => {
    if (kPrelaunchFailureReasons.has(state.degradedReason)) {
      state.degradedReason = null;
    }
    state.prelaunchHook = null;
  };

  // The required-plugins guard stopped (or is about to stop) the gateway
  // because a plugin ALPHACLAW_REQUIRED_PLUGINS names did not load. A pending
  // replacement ends here as replacement_not_ready, so the stop that follows
  // is never booked as the replacement's crash.
  const onRequiredPluginsHold = ({ ids = [], message = null } = {}) => {
    const pending = state.pendingReplacement;
    if (pending) {
      failPendingReplacement(
        pending,
        "replacement_not_ready",
        { requiredPlugins: true, ids: ids.slice(0, 20) },
      );
    }
    onPrelaunchHook({ step: "required_plugins", status: "refused", code: "required_plugins_hold", site: "running", ids, message });
  };

  const onPrelaunchHook = (outcome = {}) => {
    const status = String(outcome?.status || "");
    if (status === "ran") {
      clearPrelaunchHookFailure();
      return;
    }
    if (status !== "refused" && status !== "failed") return;
    const site = String(outcome.site || "launch").slice(0, 60);
    const code = typeof outcome.code === "string" ? outcome.code.slice(0, 80) : null;
    const packageStep = outcome.step === "openclaw_package";
    const requiredStep = outcome.step === "required_plugins";
    state.prelaunchHook = {
      status,
      code,
      site,
      hookPath: typeof outcome.hookPath === "string" ? outcome.hookPath : null,
      ...(packageStep
        ? { step: "openclaw_package", packageFile: typeof outcome.packageFile === "string" ? outcome.packageFile : null }
        : {}),
      ...(requiredStep
        ? { step: "required_plugins", ids: Array.isArray(outcome.ids) ? outcome.ids.slice(0, 20).map((id) => String(id).slice(0, 128)) : [] }
        : {}),
      message: String(outcome.message || "").slice(0, requiredStep ? 400 : 200) || null,
      at: new Date().toISOString(),
    };
    state.degradedReason = packageStep
      ? kOpenclawPackageRefusedReason
      : requiredStep
        ? kRequiredPluginsHeldReason
        : kPrelaunchHookFailedReason;
    logEvent(
      "health_check",
      packageStep ? "openclaw_package" : requiredStep ? "required_plugins" : "prelaunch_hook",
      "failed",
      {
        reason: state.degradedReason,
        launchAborted: true,
        hookStatus: status,
        code,
        site,
        hookPath: state.prelaunchHook.hookPath,
        exitCode: Number.isFinite(outcome.exitCode) ? outcome.exitCode : null,
        signal: typeof outcome.signal === "string" ? outcome.signal : null,
        durationMs: Number.isFinite(outcome.durationMs) ? outcome.durationMs : null,
        message: state.prelaunchHook.message,
      },
      createCorrelationId(),
    );
  };

  // External lifecycle operations (manual restarts via the route) land in the
  // incident ledger so history shows what ran, when, and how it ended.
  const recordOperationEvent = ({ kind, status, details = {} } = {}) => {
    try {
      logEvent(
        "operation",
        String(kind || "operation"),
        String(status || "ok"),
        details,
        createCorrelationId(),
      );
    } catch {}
  };

  const setStatusClientsConnected = (connected) => {
    state.statusClientsConnected = !!connected;
  };

  // Debounced immediate re-probe when the shared TCP probe sees the port
  // flip up<->down — reality changed; don't wait out the health timer.
  const onGatewayTcpTransition = () => {
    if (tcpTransitionDebounceTimer) return;
    tcpTransitionDebounceTimer = setTimeout(() => {
      tcpTransitionDebounceTimer = null;
      void runHealthCheck({ source: "tcp_transition" });
    }, kGatewayTcpTransitionDebounceMs);
    tcpTransitionDebounceTimer.unref?.();
  };

  // Always-on liveness watcher: keeps tcp observations fresh (and transition
  // events firing) even with no browser connected, and tightens the health
  // cadence to ~30s while someone is watching. fast_cadence is suppressed
  // while the degraded loop is armed OR in flight (its 30s cap would
  // otherwise trip the stamp gap and open a second probe path carrying
  // allowAutoRepair) — an in-flight tick whose handle another probe source
  // cleared still owns the cadence until it settles; degraded states WITHOUT
  // the loop (lifecycle restarting / crash_loop) keep it as their sub-120s
  // probe.
  const startTcpWatcher = () => {
    if (tcpWatchTimer || typeof probeGatewayTcp !== "function") return;
    tcpWatchTimer = setInterval(async () => {
      try {
        await probeGatewayTcp();
      } catch {}
      if (
        !isDegradedRetryLoopActive() &&
        state.statusClientsConnected &&
        Date.now() - state.lastHealthCheckAtMs >=
          kWatchdogConnectedHealthCadenceMs
      ) {
        void runHealthCheck({ source: "fast_cadence" });
      }
    }, kGatewayTcpWatchIntervalMs);
    tcpWatchTimer.unref?.();
  };

  const stopTcpWatcher = () => {
    if (tcpWatchTimer) {
      clearInterval(tcpWatchTimer);
      tcpWatchTimer = null;
    }
    if (tcpTransitionDebounceTimer) {
      clearTimeout(tcpTransitionDebounceTimer);
      tcpTransitionDebounceTimer = null;
    }
  };

  // Once per process, before the first memory tick can overwrite the record:
  // did the previous process end at the container's memory limit?
  const reportContainerRestartAtLimit = () => {
    if (!containerPressureRecord || containerRestartChecked) return;
    containerRestartChecked = true;
    let cause = null;
    try { cause = containerPressureRecord.consumeAtBoot({ processStartedAtMs: readProcessStartedAtMs() }); } catch {}
    if (!cause) return;
    const correlationId = createCorrelationId();
    logEvent("memory", "memory-monitor", "warning", {
      kind: "container_restarted_at_limit", scope: "container",
      lastSampleAt: new Date(cause.atMs).toISOString(), usedBytes: cause.usedBytes, limitBytes: cause.limitBytes,
      largestProcess: cause.largest ? { rssBytes: cause.largest.rssBytes } : null,
    }, correlationId);
    void notify([
      "🐺 *AlphaClaw Watchdog*",
      withViewLogsSuffix("🔴 Restarted at the container's memory limit"),
      ...describeRestartAtLimit(cause),
    ].join("\n"), correlationId, "memory", { id: `container-restart-at-limit-${cause.atMs}` }).catch(() => {});
  };

  const start = ({ child = null } = {}) => {
    if (healthTimer || bootstrapHealthTimer) return;
    reportContainerRestartAtLimit();
    crashRecovery?.cancel("watchdog_started");
    advancePendingExitProbeToken();
    clearDegradedHealthCheckTimer();
    state.stopRequested = false;
    // A config-error latch set before start() survives it: "running" here
    // would present a plain down-with-Retry card over a rejected config.
    // Timers still start — the health/repair paths already no-op on the latch.
    if (!state.configurationErrorActive) {
      state.lifecycle = "running";
      state.health = "unknown";
    }
    state.startupConsecutiveHealthFailures = 0;
    state.degradedConsecutiveFailures = 0;
    resetReadinessGeneration();
    // Nothing is known about who serves until a launch notification arrives
    // (boot around an incumbent adopts; a managed launch is "managed").
    if (state.servingRootPid == null) state.supervisionMode = "detached";
    if (state.oomKillAtLaunch === null) state.oomKillAtLaunch = readOomKillCountSafe();
    state.gatewayStartedAt = Date.now();
    state.healthConfirmedSinceLaunch = false;
    if (child?.pid && child.exitCode == null && child.signalCode == null && !child.killed) {
      const pending = installPendingReplacement({
        source: "boot",
        correlationId: createCorrelationId(),
        intent: "relaunch_if_absent",
      });
      armPendingReplacement(pending, { pid: child.pid, generation: readLaunchGeneration() });
    }
    startBootstrapHealthChecks();
    startTcpWatcher();
    startMemoryMonitor();
    startSnapshotSweep();
    diskSpaceTracker?.start();
  };

  const stop = () => {
    const drainingRepairs = [...activeRepairOperations];
    for (const operation of drainingRepairs) operation.cancel("shutdown");
    crashRecovery?.cancel("stopped");
    diskFullHold.clear();
    state.stopRequested = true;
    advancePendingExitProbeToken();
    clearDegradedHealthCheckTimer();
    clearOwnerHeartbeatLapseTimer();
    clearCrashLoopRetryTimers();
    stopTcpWatcher();
    stopMemoryMonitor();
    try { unsubscribeNotifierSettled?.(); } catch {}
    unsubscribeNotifierSettled = null;
    pendingMemoryOutbox.clear();
    stopSnapshotSweep();
    diskSpaceTracker?.stop();
    try { containerPressureRecord?.markClean(Date.now()); } catch {}
    if (bootstrapHealthTimer) {
      clearTimeout(bootstrapHealthTimer);
      bootstrapHealthTimer = null;
    }
    clearTransitionalRecheck();
    cancelRestartFailureRecheck();
    settleRestartFailureNote(activeRestartFailureNote(), "stopped");
    if (healthTimer) {
      clearInterval(healthTimer);
      healthTimer = null;
    }
    scheduleRegistry.setActive("watchdog.health", false);
    state.lifecycle = "stopped";
    state.uptimeStartedAt = null;
    state.gatewayLaunchedAt = null;
    state.servingStartedAt = null;
    state.startupConsecutiveHealthFailures = 0;
    state.degradedConsecutiveFailures = 0;
    state.awaitingAutoRepairRecovery = false;
    state.failedReplacement = null;
    state.pendingRecoveryNoticeSource = "";
    // A stopped watchdog verifies nothing: the obligation dies with it, and
    // so does the external incumbent's grace.
    state.pendingReplacement = null;
    state.incumbentGraceUntilMs = null;
    state.incumbentGracePid = null;
    // A stopped watchdog knows nothing about readiness either (#87 E4).
    resetReadinessGeneration();
    flushPendingProbeRun();
    clearSafeModeState();
    closeIncident();
    return Promise.allSettled(drainingRepairs.map((operation) => operation.cleanup.wait()));
  };

  const getStatus = () => {
    trimCrashWindow();
    const now = Date.now();
    // Every additional field below is an in-memory read or pure arithmetic —
    // getStatus() rides the 2s SSE tick, so no DB/fs/network here (the
    // installed-build observers run off the 5s memo above).
    observeOpenclawInfo();
    return {
      lifecycle: state.lifecycle,
      health: state.health,
      uptimeMs: state.uptimeStartedAt ? now - state.uptimeStartedAt : 0,
      uptimeStartedAt: state.uptimeStartedAt
        ? new Date(state.uptimeStartedAt).toISOString()
        : null,
      lastHealthCheckAt: state.lastHealthCheckAt,
      repairAttempts: state.repairAttempts,
      repairAttemptLimit: kWatchdogMaxRepairAttempts,
      autoRepair: state.autoRepair,
      crashCountInWindow: state.crashTimestamps.length,
      crashLoopThreshold: kWatchdogCrashLoopThreshold,
      crashLoopWindowMs: kWatchdogCrashLoopWindowMs,
      operationInProgress: state.operationInProgress,
      recoveryPending: crashRecovery?.describe() || null,
      diskFull: diskFullHold.describe(),
      lifecycleOperation: gatewayLifecycleLock?.getActiveOperation?.() || null,
      pendingExitClassification: state.pendingExitClassification,
      gatewayPid: state.gatewayPid,
      // Serving identity + readiness axis (v0.9.75). Stable scalars/ISO only
      // (SSE frame dedupe): who answers the port, how it is supervised, what
      // /readyz said last, and the relaunch obligation still unverified.
      servingPid: state.servingPid,
      servingRootPid: state.servingRootPid,
      supervisionMode: state.supervisionMode,
      readiness: state.readiness,
      readinessReason: state.readinessReason,
      // #87: enums only — the /readyz phase the last consumed body named and
      // the transport kind of the last probe (null until a probe ran).
      readinessStatus: state.readinessStatus,
      readinessProbe: state.readinessProbe,
      replacementPending: describePendingReplacement(state.pendingReplacement),
      lastRepairVerdict: state.lastRepairVerdict,
      degradedRepairThreshold,
      // Latched exit-1 ownership conflict (kind + what stderr named about the
      // holder) and the external incumbent's cold-boot grace, so the UI can
      // say "blocked by another process" instead of "running doctor repair".
      incumbentConflict: state.incumbentConflict
        ? describeConflict(state.incumbentConflict)
        : null,
      incumbentGraceUntil:
        state.incumbentGraceUntilMs && state.incumbentGraceUntilMs > now
          ? new Date(state.incumbentGraceUntilMs).toISOString()
          : null,
      safeMode: state.safeMode,
      suppressedChannels: [...state.suppressedChannels],
      eventLoopDegraded: state.eventLoopDegraded,
      readyzFailing: [...state.readyzFailing],
      degradedSince: state.degradedSince
        ? new Date(state.degradedSince).toISOString()
        : null,
      degradedReason: state.degradedReason,
      lastExit: state.lastExit,
      // Latched scalar object (#76 A4) — detectedAt is fixed at latch time so
      // the frame dedupe never churns; null until a mismatch is detected.
      versionMismatch: state.versionMismatch,
      // Stage 3 (#76 B1.3): the scoped auto-repair pause (scalar record fixed
      // at latch time; null while automatic repair is armed).
      autoRepairPaused: describeAutoRepairPause(),
      // Stable strings/ISO only (frame-dedupe safe), null unless a hook
      // aborted the last launch.
      prelaunchHook: state.prelaunchHook,
      startupGraceUntil:
        state.gatewayStartedAt &&
        now - state.gatewayStartedAt < kHealthStartupGraceMs
          ? new Date(
              state.gatewayStartedAt + kHealthStartupGraceMs,
            ).toISOString()
          : null,
      expectedRestartUntil:
        state.expectedRestartInProgress && state.expectedRestartUntilMs > now
          ? new Date(state.expectedRestartUntilMs).toISOString()
          : null,
      backoff: {
        active: state.backoffUntilMs > now,
        untilMs: state.backoffUntilMs > now ? state.backoffUntilMs : null,
        attempt: state.backoffAttempt || 0,
      },
      // Degraded-retry loop — distinct from `backoff` (crash-relaunch
      // backoff). null unless the loop is armed or its probe is in flight.
      // `nextDelayMs` intentionally reports the delay the armed (or, while
      // inFlight, just-fired) timer was scheduled with — a value stable
      // across reads so the 2s SSE projection does not churn; the event rows
      // carry time-to-next-retry instead.
      degradedRetry: isDegradedRetryLoopActive()
        ? {
            attempt: degradedRetryAttempt,
            nextDelayMs: degradedRetryDelayMs,
            dueAt: degradedRetryDueAtMs
              ? new Date(degradedRetryDueAtMs).toISOString()
              : null,
            inFlight: degradedRetryInFlight,
          }
        : null,
      awaitingAutoRepairRecovery: state.awaitingAutoRepairRecovery,
      // The active failed-restart note (bug #137): scalars + ISO only, null
      // when none (or expired).
      restartFailureNote: getRestartFailureNote(),
      // Latched enum + ISO + boolean ONLY (the 2s SSE frame-dedupe projection
      // must never see an always-changing numeric). Full trend numerics ride
      // GET /api/watchdog/resources instead.
      memory: {
        trendState: memoryTrendStateSeen || memoryIdleState || "no_gateway",
        trendSince: memoryTrendSinceMs
          ? new Date(memoryTrendSinceMs).toISOString()
          : null,
        autoRestartEnabled: memoryEffectiveSettings.effectiveAutoRestart,
      },
      phase: deriveWatchdogPhase(
        {
          lifecycle: state.lifecycle,
          health: state.health,
          configurationErrorActive: state.configurationErrorActive,
          expectedRestartInProgress: state.expectedRestartInProgress,
          expectedRestartUntilMs: state.expectedRestartUntilMs,
          safeMode: state.safeMode,
          crashRecoveryActive: state.crashRecoveryActive,
          gatewayStartedAt: state.gatewayStartedAt,
          startupGraceMs: kHealthStartupGraceMs,
          awaitingAutoRepairRecovery: state.awaitingAutoRepairRecovery,
          operationInProgress: state.operationInProgress,
        },
        now,
      ),
      serverNow: now,
    };
  };

  // Single readiness owner for expensive dispatches (doctor LLM runs and
  // card fixes): only the watchdog sees pending async exit classification
  // and safe mode alongside lifecycle/health.
  // lib/server.js delegates getGatewayReadiness here. A medic run is covered
  // twice over: it holds operationInProgress for its whole run and only ever
  // starts from lifecycle "configuration_error" (blocked below). Reasons are
  // operator-facing (surfaced as 503 bodies and Run-button tooltips).
  const isReadyForDispatch = () => {
    if (state.pendingExitClassification) {
      return { ok: false, reason: "a gateway exit is being classified" };
    }
    if (state.operationInProgress) {
      return {
        ok: false,
        reason: "a gateway lifecycle operation is in progress",
      };
    }
    if (state.safeMode) {
      return { ok: false, reason: "gateway is in safe mode" };
    }
    if (!["running", "initializing"].includes(state.lifecycle)) {
      return { ok: false, reason: `gateway lifecycle is ${state.lifecycle}` };
    }
    if (state.health === "unhealthy") {
      return { ok: false, reason: "gateway is unhealthy" };
    }
    if (state.health === "degraded") {
      return {
        ok: false,
        reason: "gateway health is degraded (failing health probes)",
      };
    }
    return { ok: true, reason: "" };
  };

  // Re-arm a pause a previous process persisted (Stage 3 B1.3): every helper
  // above is initialised by now, so the re-arm may log its row.
  rearmPersistedPause();

  return {
    getStatus,
    isReadyForDispatch,
    onRequiredPluginsHold,
    getSettings,
    updateSettings,
    triggerRepair,
    resumeChannels,
    onExpectedRestart,
    onExpectedRestartSettled,
    // Failed-restart handoff (bug #137): the route's preview, note and reader.
    peekRepairAdmission,
    noteRestartFailure,
    getRestartFailureNote,
    onGatewayTcpTransition,
    setStatusClientsConnected,
    recordOperationEvent,
    onGatewayExit,
    onGatewayLaunch,
    onPrelaunchHook,
    checkContainerResize,
    getMemoryTrend,
    getMemoryCapPreview,
    getDiskSpace: () => diskSpaceTracker?.getSnapshot() ?? null,
    // Shared heap-raise remedy (OOM classifier + memory notifications + the
    // doctor's leak-card fixPrompt all consume this ONE derivation).
    deriveHeapOomRemedy,
    // exported for tests (checkMemoryTrend mirrors checkContainerResize:
    // tests drive ticks directly instead of waiting out the interval)
    checkMemoryTrend,
    runHealthCheck,
    probeGatewayHealth,
    probeGatewayReadiness,
    // Issue #76 A4: the boot report hands its verdict over here
    // (boot-report-steps.js finalizeBootReport).
    setBootVerdict,
    // Internal Doctor entrypoint.
    runRepair,
    start,
    stop,
  };
};

// The handler lib/server.js installs via gateway.setGatewayPrelaunchHookHandler
// — one composition, kept here (not inline in server.js) so it is testable:
//   every outcome  → ledger row (operation kind "prelaunch_hook", status
//                    ran|refused|failed) + watchdog.onPrelaunchHook
//   refused|failed → ONE important-class operator notification (untagged,
//                    never verbose — an aborted launch is exactly what an
//                    operator must hear about), deduped by the outbox on
//                    `prelaunch-hook-<code>-<site>-<hour bucket>`: a boot
//                    loop inside one hour collapses to one notice, while a
//                    fresh incident hours later re-alerts (a delivered outbox
//                    entry never revives, so a time-free id would silence
//                    every later independent failure at that site). `notify`
//                    is the upgradeNotifier.notify shape (message, opts) and
//                    is fire-and-forget here: gateway.js calls the handler
//                    synchronously inside a launch and only logs a throw.
const kPrelaunchHookNotifyBucketMs = 60 * 60 * 1000;
const createGatewayPrelaunchHookHandler = ({
  watchdog,
  notify = null,
  // Called after a refused pinned-package check, so lib/server.js re-arms
  // the watch that restarts AlphaClaw once the package file verifies again.
  onOpenclawPackageRefused = null,
  nowFn = Date.now,
} = {}) => {
  if (!watchdog || typeof watchdog.recordOperationEvent !== "function") {
    throw new TypeError("createGatewayPrelaunchHookHandler: watchdog is required");
  }
  return (outcome = {}) => {
    const status = String(outcome?.status || "");
    const code = typeof outcome?.code === "string" ? outcome.code : null;
    const site = String(outcome?.site || "launch");
    if (outcome?.step === "openclaw_package") {
      watchdog.recordOperationEvent({
        kind: "openclaw_package",
        status,
        details: {
          code,
          site,
          packageFile: outcome?.packageFile ?? null,
          packageSha256: outcome?.packageSha256 ?? null,
          durationMs: outcome?.durationMs ?? null,
          message: outcome?.message ?? null,
          ...(Array.isArray(outcome?.reappliedFiles) ? { reappliedFiles: outcome.reappliedFiles, reappliedFileCount: outcome.reappliedFileCount ?? null } : {}),
        },
      });
      // Something edited the applied files and the launch put the verified
      // package back (GST-3061): one important notice a day naming the files.
      if (status === "ran" && Array.isArray(outcome?.reappliedFiles) && typeof notify === "function") {
        const notice = describeEditedPackageNotice({
          files: outcome.reappliedFiles,
          fileCount: outcome.reappliedFileCount || 0,
          file: outcome?.packageFile ?? null,
          sha256: outcome?.packageSha256 ?? null,
          atMs: nowFn(),
        });
        try {
          Promise.resolve(notify(notice.message, { eventType: "openclaw_package", id: notice.id })).catch((err) => {
            console.warn(`[alphaclaw] openclaw-package notification failed: ${String(err?.message || err)}`);
          });
        } catch (err) {
          console.warn(`[alphaclaw] openclaw-package notification failed: ${String(err?.message || err)}`);
        }
      }
      if (status !== "ran" && typeof notify === "function") {
        const sha = String(outcome?.packageSha256 || "").slice(0, 12);
        const message = [
          "🐺 *AlphaClaw Watchdog*",
          "🔴 Gateway not started: the pinned OpenClaw package was refused",
          `Reason: ${String(outcome?.message || code || "unknown").slice(0, 300)}`,
          ...(outcome?.packageFile ? [`Package: ${outcome.packageFile}${sha ? ` (${sha}…)` : ""}`] : []),
          "AlphaClaw and its web page are still up. Either put the right package file back at the path in ALPHACLAW_OPENCLAW_PACKAGES (AlphaClaw notices and restarts itself), or remove ALPHACLAW_OPENCLAW_PACKAGES from the deployment env to run the stock OpenClaw on purpose.",
        ].join("\n");
        const day = new Date(nowFn()).toISOString().slice(0, 10);
        try {
          Promise.resolve(
            notify(message, {
              eventType: "openclaw_package",
              id: `openclaw-package-${String(outcome?.reason || code || status)}-${sha || "none"}-${day}`,
            }),
          ).catch((err) => {
            console.warn(`[alphaclaw] openclaw-package notification failed: ${String(err?.message || err)}`);
          });
        } catch (err) {
          console.warn(`[alphaclaw] openclaw-package notification failed: ${String(err?.message || err)}`);
        }
      }
      if (status === "refused" && typeof onOpenclawPackageRefused === "function") {
        try {
          onOpenclawPackageRefused(outcome);
        } catch (err) {
          console.warn(`[alphaclaw] openclaw-package refusal handler failed: ${String(err?.message || err)}`);
        }
      }
      watchdog.onPrelaunchHook?.(outcome);
      return;
    }
    // The required-plugins guard (required-plugins-guard.js) owns the owner's
    // notice for a hold; a refused launch is narrated and recorded only.
    if (outcome?.step === "required_plugins") {
      watchdog.recordOperationEvent({
        kind: "required_plugins",
        status,
        details: {
          code,
          site,
          ids: Array.isArray(outcome?.ids) ? outcome.ids.slice(0, 20) : [],
          message: outcome?.message ?? null,
        },
      });
      watchdog.onPrelaunchHook?.(outcome);
      return;
    }
    watchdog.recordOperationEvent({
      kind: "prelaunch_hook",
      status,
      details: {
        code,
        hookPath: outcome?.hookPath ?? null,
        site,
        durationMs: outcome?.durationMs ?? null,
        exitCode: outcome?.exitCode ?? null,
        signal: outcome?.signal ?? null,
        message: outcome?.message ?? null,
      },
    });
    if (status !== "ran" && typeof notify === "function") {
      const message = [
        "🐺 *AlphaClaw Watchdog*",
        "🔴 Gateway launch aborted by the prelaunch hook",
        `Reason: \`${code || status || "unknown"}\``,
        `Site: ${site}`,
        ...(outcome?.message ? [`Detail: ${String(outcome.message).slice(0, 300)}`] : []),
        "The gateway was not started. Fix the hook (ALPHACLAW_GATEWAY_PRELAUNCH_HOOK), then restart the gateway.",
      ].join("\n");
      try {
        Promise.resolve(
          notify(message, {
            eventType: "prelaunch_hook",
            id: `prelaunch-hook-${code || status}-${site.replace(/\s+/g, "-")}-${Math.floor(
              nowFn() / kPrelaunchHookNotifyBucketMs,
            )}`,
          }),
        ).catch((err) => {
          console.warn(
            `[alphaclaw] prelaunch-hook notification failed: ${String(err?.message || err)}`,
          );
        });
      } catch (err) {
        console.warn(
          `[alphaclaw] prelaunch-hook notification failed: ${String(err?.message || err)}`,
        );
      }
    }
    watchdog.onPrelaunchHook?.(outcome);
  };
};

module.exports = {
  createWatchdog,
  createGatewayPrelaunchHookHandler,
  resolveMemoryMitigationBrake,
  // #87: pure /readyz classification + its enums (status / probe kind /
  // unready reason) for tests and the status consumers.
  classifyReadinessResponse,
  kReadinessStatuses,
  kReadinessProbeKinds,
  kUnreadyReasons,
  kAdvisoryDoctorFloorMs,
  kAdvisoryDoctorGlobalFloorMs,
  kReadyzListMaxEntries,
  kReadyzEntryMaxChars,
  kReadyzBodyMaxChars,
  // Relaunch verdict vocabulary (runVerifiedRelaunch / getStatus().lastRepairVerdict).
  kRestartVerdicts,
  kDegradedReasons,
  // Failed-restart handoff (bug #137): recheck ladder + note TTL, for tests.
  kRestartFailureRecheckDelaysMs,
  kRestartFailureNoteTtlMs,
  // Stderr / exit signatures the pure crash-cause classifier
  // (gateway-crash-cause.js) delegates to — declared once, here.
  kStateMigrationRefusalPattern,
  kHeapOomPattern,
  kOpenclawConfigErrorExitCode,
};
