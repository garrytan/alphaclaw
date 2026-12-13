const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const {
  OPENCLAW_DIR,
  kGatewayLifecycleLeaseMs,
  kGatewayRestartOperationBudgetMs,
  kRestartOperationRetentionMs,
} = require("./constants");
const { writeFileAtomic } = require("./utils/safe-file");
const { getProcessBootId } = require("./boot-id");
const { normalizeStateDbVersions } = require("./openclaw-schema-versions");
const { sanitizeRequestedBy, sanitizeExecutedBy } = require("./restart-attribution");

// Single source for user-facing restart-reason labels (banner, details list,
// notifications all read from here). Includes aliases for the raw codes
// existing callers already pass ("gmail-watch", "webhooks").
const kRestartReasonLabels = Object.freeze({
  channel_token_updated: "Channel token updated",
  env_vars_changed: "Environment variables changed",
  config_file_edited: "Configuration file edited",
  openai_compat_api_enabled: "OpenAI-compatible API toggled",
  openai_compat_api_disabled: "OpenAI-compatible API toggled",
  gmail_watch_updated: "Gmail watch updated",
  "gmail-watch": "Gmail watch updated",
  webhook_mappings_changed: "Webhook mappings changed",
  webhooks: "Webhook mappings changed",
  telegram_actions_enabled: "Telegram actions enabled",
  config_changed: "Configuration changed",
  model_policy_pending: "Model policy update waits for a restart",
  deferred_restart_requested: "Gateway restart requested",
});

// Unknown codes surface as-is: existing callers pass arbitrary strings and
// hiding them behind a generic label would lose information.
const restartReasonLabelFor = (code) =>
  kRestartReasonLabels[code] || String(code);

// Sibling state files next to the cross-process flag file. The flag file
// format is untouched (the CLI writes it from telegram-workspace.js); these
// two are owned exclusively by the server's store.
const kRestartReasonsFileName = "alphaclaw-restart-reasons.json";
const kRestartOperationFileName = "alphaclaw-restart-operation.json";
const kRestartScheduleFileName = "alphaclaw-restart-schedule.json";
const kRestartReasonsFilePath = path.join(OPENCLAW_DIR, kRestartReasonsFileName);
const kRestartOperationFilePath = path.join(
  OPENCLAW_DIR,
  kRestartOperationFileName,
);
const kRestartScheduleFilePath = path.join(OPENCLAW_DIR, kRestartScheduleFileName);

const kOperationKind = "gateway_restart";
// Retry upgrade (routes/gateway-operations.js): the same record, with the
// Doctor's verdict and where the card's Try again leads.
const kOperationKinds = new Set([kOperationKind, "openclaw_upgrade"]);
const kRetryTargets = new Set(["upgrade", "restart"]);
const kUpgradeDoctorVerdicts = new Set(["ok", "failed", "not_run"]);
const normalizeUpgradeOutcome = (value) => {
  if (!value || typeof value !== "object" || !kUpgradeDoctorVerdicts.has(value.doctor)) return null;
  return {
    doctor: value.doctor,
    reason: typeof value.reason === "string" && value.reason ? value.reason.slice(0, 64) : null,
    sentence: typeof value.sentence === "string" && value.sentence ? value.sentence.slice(0, 400) : null,
    durationMs: Number.isFinite(Number(value.durationMs)) && Number(value.durationMs) >= 0 ? Number(value.durationMs) : null,
    captureState: typeof value.captureState === "string" ? value.captureState.slice(0, 16) : null,
  };
};
const kOperationStatuses = new Set([
  "running",
  "succeeded",
  "failed",
  "interrupted",
]);
const kInterruptedErrorSummary =
  "AlphaClaw restarted before the operation finished";

// One id per process (shared with boot-report.json and
// configMigration.lastRestore through boot-id.js): an operation record whose
// bootId differs from ours was started by a previous AlphaClaw process and can
// never complete.
const kDefaultBootId = getProcessBootId();

const defaultFlagStore = () => {
  const flag = require("./restart-required-flag");
  return {
    read: () => flag.readRestartRequiredFlag(),
    write: (reason, source) =>
      flag.writeRestartRequiredFlag({ reason, source }),
    clear: (opts) => flag.clearRestartRequiredFlag(opts),
  };
};

const normalizeReasonCode = (reason) =>
  String(reason || "config_changed").trim() || "config_changed";

const createRestartRequiredState = ({
  isGatewayRunning,
  flagStore,
  stateDir,
  reasonsFilePath,
  operationFilePath,
  scheduleFilePath,
  now = () => Date.now(),
  getBootId = () => kDefaultBootId,
  // Issue #76 A2: async reader of the state DBs' PRAGMA user_version
  // ({ userVersion, agentUserVersions[] }), consulted ONCE per restart at
  // REQUEST time (beginRestart) so the record names the schema the restart
  // was asked to run against — never on a status tick. Optional; a missing
  // or throwing reader leaves the record without `stateDb`.
  readStateDbVersions = null,
  // Issue #76 A3: synchronous reader of the watchdog's last crash cause
  // (getStatus().lastExit.cause) — consulted by completeRestart for a FAILED
  // restart when the caller did not pass `cause` itself, so the record names
  // why the gateway did not come back. Optional; missing/throwing → null.
  readLastExitCause = null,
  hasActiveDeferredIntent = null,
  onAppliedByLaunch = null,
} = {}) => {
  const flags = flagStore || defaultFlagStore();
  const reasonsPath =
    reasonsFilePath ||
    (stateDir ? path.join(stateDir, kRestartReasonsFileName) : kRestartReasonsFilePath);
  const operationPath =
    operationFilePath ||
    (stateDir
      ? path.join(stateDir, kRestartOperationFileName)
      : kRestartOperationFilePath);
  const schedulePath =
    scheduleFilePath ||
    (stateDir ? path.join(stateDir, kRestartScheduleFileName) : kRestartScheduleFilePath);
  const bootId = String(getBootId());

  const state = {
    restartRequired: false,
    restartInProgress: false,
    sawGatewayDownSincePending: false,
    updatedAt: Date.now(),
    reason: "",
    reasons: [],
    reasonRevision: 0,
    revisionsByCode: {},
    operation: null,
    activeOperationId: null,
    // { at, createdAt }: the one restart an operator scheduled for later.
    schedule: null,
  };
  let booted = false;
  const kFlagUnobserved = Symbol("flag_unobserved");
  const kFlagAbsent = Symbol("flag_absent");
  let lastSeenFlagIdentity = kFlagUnobserved;
  let restartLifecycleEpoch = 0;
  let activeDeferredIntentChecker = typeof hasActiveDeferredIntent === "function" ? hasActiveDeferredIntent : () => false;
  let activeIdleIntentChecker = null;
  let appliedByLaunchListener = typeof onAppliedByLaunch === "function" ? onAppliedByLaunch : null;
  let timedScheduleReader = null;

  const touch = () => {
    state.updatedAt = Date.now();
  };

  const latestReasonCode = () => {
    let latest = null;
    for (const entry of state.reasons) {
      if (!latest || entry.addedAt >= latest.addedAt) latest = entry;
    }
    return latest ? latest.code : "";
  };

  // --- persistence ---------------------------------------------------------

  const persistReasons = () => {
    try {
      if (!state.reasons.length) {
        try {
          fs.unlinkSync(reasonsPath);
        } catch {}
        return;
      }
      const persistedFlagIdentity =
        typeof lastSeenFlagIdentity === "string"
          ? lastSeenFlagIdentity
          : lastSeenFlagIdentity === kFlagAbsent
            ? null
            : undefined;
      writeFileAtomic(
        reasonsPath,
        JSON.stringify(
          {
            reasonRevision: state.reasonRevision,
            revisionsByCode: state.revisionsByCode,
            ...(persistedFlagIdentity !== undefined ? { lastSeenFlagIdentity: persistedFlagIdentity } : {}),
            reasons: state.reasons,
          },
          null,
          2,
        ),
      );
    } catch {}
  };

  const loadPersistedReasons = () => {
    try {
      const parsed = JSON.parse(fs.readFileSync(reasonsPath, "utf8"));
      if (!parsed || !Array.isArray(parsed.reasons)) {
        return { reasons: [], reasonRevision: 0, revisionsByCode: {}, lastSeenFlagIdentity: kFlagUnobserved };
      }
      const reasons = parsed.reasons
        .filter((entry) => entry && typeof entry === "object")
        .map((entry) => {
          const code = String(entry.code || "").trim();
          const addedAt = Number(entry.addedAt) || 0;
          return {
            code,
            label:
              String(entry.label || "").trim() || restartReasonLabelFor(code),
            addedAt,
            // Files written before v0.10.121 have no `since`: the latest
            // mark is the best "pending since" they can offer.
            since: Number(entry.since) || addedAt,
          };
        })
        .filter((entry) => entry.code);
      let maxRev = Number.isInteger(parsed.reasonRevision) && parsed.reasonRevision >= 0 ? parsed.reasonRevision : 0;
      const revisionsByCode = {};
      const rawMap = parsed.revisionsByCode && typeof parsed.revisionsByCode === "object" ? parsed.revisionsByCode : {};
      for (const entry of reasons) {
        const stored = Number(rawMap[entry.code]);
        if (Number.isInteger(stored) && stored > 0) {
          revisionsByCode[entry.code] = stored;
          if (stored > maxRev) maxRev = stored;
        } else {
          maxRev += 1;
          revisionsByCode[entry.code] = maxRev;
        }
      }
      const loadedFlagIdentity =
        typeof parsed.lastSeenFlagIdentity === "string" && parsed.lastSeenFlagIdentity
          ? parsed.lastSeenFlagIdentity
          : parsed.lastSeenFlagIdentity === null
            ? kFlagAbsent
            : kFlagUnobserved;
      return { reasons, reasonRevision: maxRev, revisionsByCode, lastSeenFlagIdentity: loadedFlagIdentity };
    } catch {
      return { reasons: [], reasonRevision: 0, revisionsByCode: {}, lastSeenFlagIdentity: kFlagUnobserved };
    }
  };

  const persistSchedule = () => {
    try {
      if (!state.schedule) {
        try {
          fs.unlinkSync(schedulePath);
        } catch {}
        return;
      }
      writeFileAtomic(schedulePath, JSON.stringify(state.schedule, null, 2));
    } catch (error) {
      console.warn(
        `[alphaclaw] failed to persist the scheduled restart (${error?.code || error?.message || error})`,
      );
    }
  };

  const loadPersistedSchedule = () => {
    try {
      const parsed = JSON.parse(fs.readFileSync(schedulePath, "utf8"));
      const at = Number(parsed?.at);
      if (!Number.isFinite(at) || at <= 0) return null;
      return { at, createdAt: Number(parsed.createdAt) || 0 };
    } catch {
      return null;
    }
  };

  let warnedPersistOperationId = null;
  const persistOperation = () => {
    try {
      if (!state.operation) {
        try {
          fs.unlinkSync(operationPath);
        } catch {}
        return;
      }
      // 0600: the record now carries the redacted failure-evidence tail; the
      // file lives in the gateway-readable state dir, so tighten it to the
      // supervisor user only. Redaction is best-effort — this is a layer.
      writeFileAtomic(operationPath, JSON.stringify(state.operation, null, 2), {
        mode: 0o600,
      });
    } catch (error) {
      // The persisted record is the ONLY post-restart carrier of failure
      // evidence — a silent write failure here surfaces later as "evidence
      // expired" with no clue why. Warn once per operation, not per write.
      const opId = state.operation?.operationId || null;
      if (opId !== warnedPersistOperationId) {
        warnedPersistOperationId = opId;
        console.warn(
          `[alphaclaw] failed to persist restart-operation record (${error?.code || error?.message || error})`,
        );
      }
    }
  };

  // { stepName: epochMs } — slug keys, finite positive timestamps, capped.
  const normalizePhaseAt = (value) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return {};
    const out = {};
    for (const [key, at] of Object.entries(value).slice(0, 16)) {
      if (!/^[a-z_]{1,32}$/.test(key)) continue;
      const ms = Number(at);
      if (Number.isFinite(ms) && ms > 0) out[key] = ms;
    }
    return out;
  };

  // Step timeline (bug #137 PR 2): what the restart did and when, in order,
  // bounded structurally — at most kTimelineCap entries (the head is kept,
  // `timelineOmitted` counts the rest), every string clamped, details
  // limited to the small set the ladder reports (phase/how/reason/signal).
  const kTimelineCap = 32;
  const kTimelineDetailKeys = ["phase", "how", "reason", "signal", "graceSeconds", "status"];
  const normalizeTimelineEntry = (entry) => {
    if (!entry || typeof entry !== "object") return null;
    const at = Number(entry.at);
    const step = typeof entry.step === "string" ? entry.step.slice(0, 32) : "";
    if (!Number.isFinite(at) || at <= 0 || !step) return null;
    const out = { at, step, status: typeof entry.status === "string" ? entry.status.slice(0, 16) : "running" };
    const detail = entry.detail && typeof entry.detail === "object" ? entry.detail : null;
    if (detail) {
      const picked = {};
      for (const key of kTimelineDetailKeys) {
        const value = detail[key];
        if (typeof value === "string" && value) picked[key] = value.slice(0, 80);
        else if (typeof value === "number" && Number.isFinite(value)) picked[key] = value;
      }
      if (Object.keys(picked).length) out.detail = picked;
    }
    return out;
  };
  const normalizeTimeline = (value) =>
    Array.isArray(value) ? value.slice(0, kTimelineCap).map(normalizeTimelineEntry).filter(Boolean) : [];
  const kRecoveredBy = new Set(["watchdog_repair", "restart_child", "unknown"]);
  // Who brought up the gateway that applied a launch clear (markAppliedByLaunch),
  // in markRecovered's words: `boot_launch` is the first gateway this AlphaClaw
  // process brought to ready, `gateway_launch` any later managed launch.
  const kLaunchAppliedBy = new Set(["boot_launch", "gateway_launch"]);
  const normalizeRecovered = (value) => {
    if (!value || typeof value !== "object") return null;
    const at = Number(value.at);
    if (!Number.isFinite(at) || at <= 0) return null;
    return {
      by: kRecoveredBy.has(value.by) ? value.by : "unknown",
      at,
      ...(Number.isFinite(Number(value.launchedAt)) && Number(value.launchedAt) > 0 ? { launchedAt: Number(value.launchedAt) } : {}),
      changesLive: value.changesLive === true,
    };
  };
  const normalizeReasonRevisionsSnapshot = (value) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const out = {};
    for (const [key, rev] of Object.entries(value)) {
      const code = String(key || "").trim();
      if (!code || code === "__proto__" || code === "constructor" || code === "prototype") continue;
      if (!Number.isInteger(rev) || rev < 0) continue;
      out[code] = rev;
    }
    return Object.keys(out).length ? out : null;
  };
  const snapshotReasonRevisions = (codes) => {
    const out = {};
    for (const code of codes) {
      if (!code || code === "__proto__" || code === "constructor" || code === "prototype") continue;
      const rev = Number(state.revisionsByCode[code]);
      out[code] = Number.isInteger(rev) && rev >= 0 ? rev : state.reasonRevision;
    }
    return out;
  };

  const loadPersistedOperation = () => {
    try {
      const parsed = JSON.parse(fs.readFileSync(operationPath, "utf8"));
      if (!parsed || typeof parsed !== "object") return null;
      const operationId = String(parsed.operationId || "").trim();
      if (!operationId || !kOperationStatuses.has(parsed.status)) return null;
      const reasonRevisionsSnapshot = normalizeReasonRevisionsSnapshot(parsed.reasonRevisionsSnapshot);
      return {
        operationId,
        kind: kOperationKinds.has(parsed.kind) ? parsed.kind : kOperationKind,
        ...(normalizeUpgradeOutcome(parsed.upgrade) ? { upgrade: normalizeUpgradeOutcome(parsed.upgrade) } : {}),
        ...(kRetryTargets.has(parsed.retryTarget) ? { retryTarget: parsed.retryTarget } : {}),
        startedAt: Number(parsed.startedAt) || 0,
        bootId: String(parsed.bootId || ""),
        expiresAt: Number(parsed.expiresAt) || 0,
        status: parsed.status,
        lastStep: parsed.lastStep == null ? null : String(parsed.lastStep),
        errorSummary:
          parsed.errorSummary == null ? null : String(parsed.errorSummary),
        completedAt: Number(parsed.completedAt) || null,
        // Policy-refusal code must survive an AlphaClaw restart too: the
        // client's "never resurrect a refusal as a failed restart" guard reads
        // it from the reloaded record.
        code: typeof parsed.code === "string" && parsed.code ? parsed.code : null,
        // Operator-outcome metrics must survive an AlphaClaw restart — the UI
        // reads them from the reloaded record (previously dropped here).
        durationMs: Number.isFinite(Number(parsed.durationMs))
          ? Number(parsed.durationMs)
          : undefined,
        downtimeMs: Number.isFinite(Number(parsed.downtimeMs))
          ? Number(parsed.downtimeMs)
          : undefined,
        // Reload trusts prior redaction (this module never redacts; callers
        // persist already-redacted text). Guarded against hand-edited or
        // corrupted files: strings only, tail-keeping cap like the write path.
        evidenceTail:
          typeof parsed.evidenceTail === "string" && parsed.evidenceTail
            ? parsed.evidenceTail.slice(-4000)
            : undefined,
        reasonsSnapshot: Array.isArray(parsed.reasonsSnapshot)
          ? parsed.reasonsSnapshot.map(String)
          : [],
        // Schema evidence captured at request time (#76 A2); absent on
        // pre-0.9.77 records and when the reader gave nothing.
        ...(normalizeStateDbVersions(parsed.stateDb)
          ? { stateDb: normalizeStateDbVersions(parsed.stateDb) }
          : {}),
        // Crash cause stamped at completion (#76 A3): string or absent.
        ...(typeof parsed.cause === "string" && parsed.cause
          ? { cause: parsed.cause.slice(0, 64) }
          : {}),
        // Card contract (v0.10.0): the one-line hint, how the old gateway
        // went away, the ready budget, and per-step server timestamps so a
        // reload renders the same line and timer.
        hint: typeof parsed.hint === "string" && parsed.hint ? parsed.hint.slice(0, 400) : null,
        how: typeof parsed.how === "string" && parsed.how ? parsed.how.slice(0, 32) : null,
        budgetMs: Number.isFinite(Number(parsed.budgetMs)) ? Number(parsed.budgetMs) : null,
        phaseAt: normalizePhaseAt(parsed.phaseAt),
        // v0.10.2 (bug #137 PR 2): the step timeline and the recovery stamp;
        // absent on older records ("not recorded").
        timeline: normalizeTimeline(parsed.timeline),
        ...(Number.isInteger(parsed.timelineOmitted) && parsed.timelineOmitted > 0 ? { timelineOmitted: parsed.timelineOmitted } : {}),
        ...(normalizeRecovered(parsed.recovered) ? { recovered: normalizeRecovered(parsed.recovered) } : {}),
        ...(reasonRevisionsSnapshot ? { reasonRevisionsSnapshot } : {}),
        ...(Number.isInteger(parsed.coveredReasonRevision) ? { coveredReasonRevision: parsed.coveredReasonRevision } : {}),
        ...(sanitizeRequestedBy(parsed.requestedBy) ? { requestedBy: sanitizeRequestedBy(parsed.requestedBy) } : {}),
        ...(sanitizeExecutedBy(parsed.executedBy) ? { executedBy: sanitizeExecutedBy(parsed.executedBy) } : {}),
        ...(typeof parsed.trigger === "string" && parsed.trigger ? { trigger: parsed.trigger.slice(0, 32) } : {}),
      };
    } catch {
      return null;
    }
  };

  // Attach { userVersion, agentUserVersions } to the record the restart was
  // requested for. Asynchronous and detached: beginRestart stays synchronous
  // for its route callers, the read resolves within milliseconds, and the
  // evidence is stamped onto the record whether it is still running or
  // already completed (it is evidence, not status) — but never onto a
  // DIFFERENT operation that replaced it.
  const captureStateDb = (operationId) => {
    if (typeof readStateDbVersions !== "function") return;
    let pending;
    try {
      pending = Promise.resolve(readStateDbVersions());
    } catch {
      return;
    }
    pending
      .then((raw) => {
        const stateDb = normalizeStateDbVersions(raw);
        const record = state.operation;
        if (!stateDb || !record || record.operationId !== operationId) return;
        record.stateDb = stateDb;
        persistOperation();
      })
      .catch(() => {});
  };

  const copyOperation = (record) =>
    record
      ? {
          ...record,
          reasonsSnapshot: [...record.reasonsSnapshot],
          ...(record.reasonRevisionsSnapshot
            ? { reasonRevisionsSnapshot: { ...record.reasonRevisionsSnapshot } }
            : {}),
        }
      : null;

  // Stop evidence (bug #137) is bounded STRUCTURALLY, never by slicing JSON:
  // counts, verdicts and reasons first, at most kEvidenceSampleCap process
  // samples per list plus an `omitted` count, every string clamped. The
  // caller passes already-redacted strings (this module never redacts).
  const kEvidenceSampleCap = 8;
  const sampleProcesses = (list) => {
    if (!Array.isArray(list)) return { items: [], omitted: 0 };
    const items = list.slice(0, kEvidenceSampleCap).map((entry) => ({
      pid: Number.isInteger(entry?.pid) ? entry.pid : null,
      cmd: String(entry?.cmd ?? "").slice(0, 80),
      ...(entry?.verdict ? { verdict: String(entry.verdict).slice(0, 16) } : {}),
      ...(entry?.reason ? { reason: String(entry.reason).slice(0, 40) } : {}),
    }));
    return { items, omitted: Math.max(0, list.length - items.length) };
  };
  const normalizeStopEvidence = (evidence) => {
    if (!evidence || typeof evidence !== "object") return null;
    const identity = evidence.identity && typeof evidence.identity === "object" ? evidence.identity : null;
    return {
      how: typeof evidence.how === "string" ? evidence.how.slice(0, 32) : null,
      askSkippedReason: typeof evidence.askSkippedReason === "string" ? evidence.askSkippedReason.slice(0, 40) : null,
      askRefusedLine: typeof evidence.askRefusedLine === "string" && evidence.askRefusedLine
        ? evidence.askRefusedLine.slice(0, 240)
        : null,
      askExit: evidence.askExit == null ? null : String(evidence.askExit).slice(0, 24),
      observedExits: {
        helpers: Number.isInteger(evidence.observedExits?.helpers) ? evidence.observedExits.helpers : 0,
        other: sampleProcesses(evidence.observedExits?.other),
      },
      stillRunning: sampleProcesses(evidence.stillRunning),
      survivors: sampleProcesses(evidence.survivors),
      identity: identity
        ? {
            owner: typeof identity.owner === "string" ? identity.owner.slice(0, 16) : null,
            rootPid: Number.isInteger(identity.rootPid) ? identity.rootPid : null,
            workerPid: Number.isInteger(identity.workerPid) ? identity.workerPid : null,
            pgid: Number.isInteger(identity.pgid) ? identity.pgid : null,
            gateway: sampleProcesses(identity.gateway),
            helpers: Number.isInteger(identity.helpers) ? identity.helpers : 0,
            other: sampleProcesses(identity.other),
          }
        : null,
    };
  };

  // Best-effort: the reader is the watchdog's in-memory status; a missing or
  // throwing reader must never fail the completion.
  const readLastExitCauseSafe = () => {
    if (typeof readLastExitCause !== "function") return null;
    try {
      const value = readLastExitCause();
      return typeof value === "string" && value ? value : null;
    } catch {
      return null;
    }
  };

  // --- boot reconciliation ---------------------------------------------------

  const closeAsInterrupted = (record) => {
    record.status = "interrupted";
    record.errorSummary = kInterruptedErrorSummary;
    record.completedAt = now();
    persistOperation();
  };

  const pastRetention = (record) =>
    record.status !== "running" &&
    now() - (record.completedAt || record.startedAt) >
      kRestartOperationRetentionMs;

  // Idempotent: explicit server call and the lazy first-use path share it.
  // Re-running after boot would clobber in-memory reasons with stale disk
  // state, hence the guard.
  const reconcileOnBoot = ({ minReasonRevision = 0 } = {}) => {
    if (booted) {
      const floor = Number(minReasonRevision) || 0;
      if (floor > state.reasonRevision) state.reasonRevision = floor;
      return;
    }
    booted = true;
    const loadedReasons = loadPersistedReasons();
    state.reasons = loadedReasons.reasons;
    state.reasonRevision = Math.max(loadedReasons.reasonRevision, Number(minReasonRevision) || 0);
    state.revisionsByCode = loadedReasons.revisionsByCode;
    lastSeenFlagIdentity = loadedReasons.lastSeenFlagIdentity;
    state.restartRequired = state.reasons.length > 0;
    state.reason = latestReasonCode();
    state.schedule = loadPersistedSchedule();
    // A schedule whose reasons cleared while AlphaClaw was down has nothing
    // left to apply.
    if (state.schedule && !state.restartRequired) {
      state.schedule = null;
      persistSchedule();
    }
    state.operation = loadPersistedOperation();
    const record = state.operation;
    if (
      record &&
      record.status === "running" &&
      (record.bootId !== bootId || now() >= record.expiresAt)
    ) {
      closeAsInterrupted(record);
    }
    if (record && pastRetention(record)) {
      state.operation = null;
      persistOperation();
    }
  };

  const ensureBooted = () => {
    if (!booted) reconcileOnBoot();
  };

  // --- reasons --------------------------------------------------------------

  const flagIdentityOf = (persisted) => {
    if (!persisted || typeof persisted !== "object") return null;
    const hasWriteId = typeof persisted.writeId === "string" && persisted.writeId.length > 0;
    const hasPositiveSeq = Number.isInteger(persisted.seq) && persisted.seq > 0;
    if (hasWriteId || hasPositiveSeq) {
      return `${hasPositiveSeq ? persisted.seq : ""}:${hasWriteId ? persisted.writeId : ""}`;
    }
    return `legacy:${normalizeReasonCode(persisted.reason)}:${Number(persisted.markedAt) || 0}`;
  };

  const bumpRevisionForCode = (code) => {
    state.reasonRevision += 1;
    state.revisionsByCode[code] = state.reasonRevision;
    return state.reasonRevision;
  };

  const markRequired = (reason = "config_changed", { source = "server" } = {}) => {
    ensureBooted();
    adoptPersistedFlag();
    const code = normalizeReasonCode(reason);
    const existing = state.reasons.find((entry) => entry.code === code);
    if (existing) {
      existing.addedAt = now();
    } else {
      const addedAt = now();
      state.reasons.push({
        code,
        label: restartReasonLabelFor(code),
        addedAt,
        since: addedAt,
      });
    }
    const rev = bumpRevisionForCode(code);
    state.restartRequired = true;
    state.reason = code;
    state.sawGatewayDownSincePending = false;
    touch();
    try {
      const written = flags.write(code, source);
      const writtenIdentity = written && typeof written === "object" ? flagIdentityOf(written) : null;
      if (writtenIdentity) {
        lastSeenFlagIdentity = writtenIdentity;
      } else {
        const persisted = flags.read();
        if (persisted) {
          if (normalizeReasonCode(persisted.reason) === code) {
            lastSeenFlagIdentity = flagIdentityOf(persisted);
          }
        } else {
          lastSeenFlagIdentity = kFlagAbsent;
        }
      }
    } catch {}
    persistReasons();
    return rev;
  };

  // The CLI marks restarts by writing the persisted flag file from its own
  // process; fold it into the reasons list whenever we take a snapshot. A
  // legacy flag (no reasons array) becomes one reason entry with its code.
  const adoptPersistedFlag = () => {
    let persisted = null;
    let readOk = false;
    try {
      persisted = flags.read();
      readOk = true;
    } catch {}
    if (!persisted) {
      if (readOk) lastSeenFlagIdentity = kFlagAbsent;
      return false;
    }
    const identity = flagIdentityOf(persisted);
    const code = normalizeReasonCode(persisted.reason);
    const markedAt = Number(persisted.markedAt) || 0;
    const existing = state.reasons.find((entry) => entry.code === code);
    if (existing) {
      if (identity && typeof lastSeenFlagIdentity === "string" && identity === lastSeenFlagIdentity) {
        return false;
      }
      // Distinguish our own write echo from a cross-process CLI rewrite of the
      // same code (even inside the same millisecond via seq/writeId or an
      // absent -> present transition).
      const hasModernIdentity =
        (typeof persisted.writeId === "string" && persisted.writeId.length > 0) ||
        (Number.isInteger(persisted.seq) && persisted.seq > 0);
      const isNewCrossProcessWrite =
        Boolean(identity) &&
        (lastSeenFlagIdentity === kFlagAbsent ||
          (typeof lastSeenFlagIdentity === "string" && identity !== lastSeenFlagIdentity) ||
          (lastSeenFlagIdentity === kFlagUnobserved && (hasModernIdentity || markedAt > existing.addedAt)));
      if (isNewCrossProcessWrite) {
        lastSeenFlagIdentity = identity;
        existing.addedAt = Math.max(existing.addedAt, markedAt || now());
        bumpRevisionForCode(code);
        state.reason = code;
        state.sawGatewayDownSincePending = false;
        persistReasons();
        touch();
        return true;
      }
      if (identity) lastSeenFlagIdentity = identity;
      return false;
    }
    const addedAt = markedAt || now();
    state.reasons.push({
      code,
      label: restartReasonLabelFor(code),
      addedAt,
      since: addedAt,
    });
    bumpRevisionForCode(code);
    if (identity) lastSeenFlagIdentity = identity;
    state.restartRequired = true;
    state.reason = code;
    state.sawGatewayDownSincePending = false;
    persistReasons();
    touch();
    return true;
  };

  const clearReasonCodes = (codes, { maxRevision = null, reasonRevisions = null, preserveSchedule = false } = {}) => {
    const clearSet = new Set(codes);
    if (!clearSet.size) return [];
    const clearedCodes = [];
    state.reasons = state.reasons.filter((entry) => {
      if (!clearSet.has(entry.code)) return true;
      const rev = Number(state.revisionsByCode[entry.code]) || 0;
      const snapRev =
        reasonRevisions && Object.prototype.hasOwnProperty.call(reasonRevisions, entry.code)
          ? Number(reasonRevisions[entry.code])
          : null;
      if (snapRev != null && Number.isFinite(snapRev) && rev > snapRev) return true;
      if (maxRevision != null && rev > maxRevision) return true;
      clearedCodes.push(entry.code);
      delete state.revisionsByCode[entry.code];
      return false;
    });
    if (!clearedCodes.length) return [];
    const clearedSet = new Set(clearedCodes);
    state.restartRequired = state.reasons.length > 0;
    state.reason = latestReasonCode();
    if (!state.restartRequired) {
      state.sawGatewayDownSincePending = false;
      if (!preserveSchedule) clearRestartSchedule();
    }
    // Drop the cross-process flag only when its code was part of this clear
    // and its identity matches the exact flag we already adopted.
    try {
      const persisted = flags.read();
      if (persisted && clearedSet.has(normalizeReasonCode(persisted.reason))) {
        const currentIdentity = flagIdentityOf(persisted);
        if (typeof lastSeenFlagIdentity === "string" && currentIdentity === lastSeenFlagIdentity) {
          const hasPositiveSeq = Number.isInteger(persisted.seq) && persisted.seq > 0;
          const hasWriteId = typeof persisted.writeId === "string" && persisted.writeId.length > 0;
          const cleared = flags.clear({
            expectedMaxSeq: Number.isInteger(persisted.seq) && persisted.seq >= 0 ? persisted.seq : null,
            expectedWriteId: hasWriteId ? persisted.writeId : null,
            expectedMarkedAt: !hasPositiveSeq && !hasWriteId ? Number(persisted.markedAt) || 0 : null,
            expectedCodes: new Set([normalizeReasonCode(persisted.reason)]),
          });
          if (cleared !== false) lastSeenFlagIdentity = kFlagAbsent;
        }
      }
    } catch {}
    persistReasons();
    return clearedCodes;
  };

  const clearSyntheticReason = (code = "deferred_restart_requested", maxRevision = null) => {
    ensureBooted();
    adoptPersistedFlag();
    return clearReasonCodes([code], { maxRevision, preserveSchedule: true });
  };

  const clearRequiredForDismiss = () => {
    ensureBooted();
    const keepSchedule = activeIdleIntentChecker ? activeIdleIntentChecker() : activeDeferredIntentChecker();
    if (keepSchedule) {
      const kept = state.reasons.filter((entry) => entry.code === "deferred_restart_requested");
      state.reasons = kept;
      state.revisionsByCode = Object.fromEntries(
        kept.map((entry) => [entry.code, state.revisionsByCode[entry.code] || state.reasonRevision]),
      );
      state.restartRequired = kept.length > 0;
      state.reason = latestReasonCode();
    } else {
      state.restartRequired = false;
      state.reason = "";
      state.reasons = [];
      state.revisionsByCode = {};
      clearRestartSchedule();
    }
    state.sawGatewayDownSincePending = false;
    touch();
    try {
      const cleared = flags.clear();
      if (cleared !== false) lastSeenFlagIdentity = kFlagAbsent;
    } catch {}
    persistReasons();
  };

  const getReasonRevision = () => {
    ensureBooted();
    adoptPersistedFlag();
    return state.reasonRevision;
  };

  const seedReasonRevision = (floor) => {
    ensureBooted();
    const next = Number(floor) || 0;
    if (next > state.reasonRevision) state.reasonRevision = next;
    return state.reasonRevision;
  };

  // --- scheduled restart -----------------------------------------------------

  // One pending schedule; a new one replaces it. Only while a restart is
  // required: the schedule exists to apply pending reasons, and it is
  // dropped the moment they clear (clearReasonCodes / clearRequired).
  const setRestartSchedule = ({ at } = {}) => {
    ensureBooted();
    adoptPersistedFlag();
    const value = Number(at);
    if (!state.restartRequired || !Number.isFinite(value) || value <= 0) return null;
    state.schedule = { at: value, createdAt: now() };
    persistSchedule();
    touch();
    return { ...state.schedule };
  };

  const getRestartSchedule = () => {
    ensureBooted();
    if (typeof timedScheduleReader === "function") {
      try {
        const live = timedScheduleReader();
        if (live && Number.isFinite(Number(live.at))) {
          return { at: Number(live.at), createdAt: Number(live.createdAt) || now() };
        }
        return null;
      } catch {}
    }
    return state.schedule ? { ...state.schedule } : null;
  };

  const clearRestartSchedule = () => {
    ensureBooted();
    if (!state.schedule) return;
    state.schedule = null;
    persistSchedule();
    touch();
  };

  const hasReason = (code) => {
    ensureBooted();
    return state.reasons.some((entry) => entry.code === code);
  };

  const hasPendingReasons = () => {
    ensureBooted();
    adoptPersistedFlag();
    return state.reasons.length > 0;
  };

  const clearRequired = () => {
    ensureBooted();
    state.restartRequired = false;
    state.reason = "";
    state.reasons = [];
    state.revisionsByCode = {};
    state.sawGatewayDownSincePending = false;
    clearRestartSchedule();
    touch();
    persistReasons();
    try {
      const cleared = flags.clear();
      if (cleared !== false) lastSeenFlagIdentity = kFlagAbsent;
    } catch {}
  };

  // --- legacy in-progress toggles (routes/system.js still calls these) ------

  const markRestartInProgress = () => {
    ensureBooted();
    state.restartInProgress = true;
    state.sawGatewayDownSincePending = false;
    restartLifecycleEpoch += 1;
    touch();
  };

  const markRestartComplete = () => {
    ensureBooted();
    state.restartInProgress = false;
    state.sawGatewayDownSincePending = false;
    restartLifecycleEpoch += 1;
    touch();
  };

  // --- restart operation record ----------------------------------------------

  // Internal: closes a running record the moment we observe it expired, so
  // readers always get a terminal answer (boot reconciliation covers records
  // from previous processes; this covers same-process lease expiry).
  const readActiveOperation = () => {
    const record = state.operation;
    if (!record || record.status !== "running") return null;
    if (record.bootId !== bootId || now() >= record.expiresAt) {
      closeAsInterrupted(record);
      return null;
    }
    return copyOperation(record);
  };

  const beginRestart = ({
    kind = kOperationKind,
    budgetMs = kGatewayRestartOperationBudgetMs,
    operationId: callerOperationId = null,
    requestedBy = null,
    executedBy = null,
    trigger = null,
    coveredReasonRevision = null,
  } = {}) => {
    ensureBooted();
    const active = readActiveOperation();
    if (active) {
      // One active restart at a time: concurrent begins attach to it.
      state.restartInProgress = true;
      state.activeOperationId = active.operationId;
      state.sawGatewayDownSincePending = false;
      restartLifecycleEpoch += 1;
      touch();
      return {
        operationId: active.operationId,
        reasonsSnapshot: [...active.reasonsSnapshot],
        reasonRevisionsSnapshot: active.reasonRevisionsSnapshot ? { ...active.reasonRevisionsSnapshot } : {},
        coveredReasonRevision: Number.isInteger(active.coveredReasonRevision)
          ? active.coveredReasonRevision
          : state.reasonRevision,
        attached: true,
      };
    }
    // Fold in any CLI-written flag first so it is captured by the snapshot
    // and cleared when this restart succeeds.
    adoptPersistedFlag();
    const startedAt = now();
    const normalizedRequestedBy = sanitizeRequestedBy(requestedBy);
    const normalizedExecutedBy = sanitizeExecutedBy(executedBy);
    const rev = Number.isInteger(coveredReasonRevision) ? coveredReasonRevision : state.reasonRevision;
    const reasonsSnapshot = state.reasons.map((entry) => entry.code);
    const reasonRevisionsSnapshot = snapshotReasonRevisions(reasonsSnapshot);
    const record = {
      operationId:
        typeof callerOperationId === "string" && callerOperationId.trim()
          ? callerOperationId.trim()
          : crypto.randomUUID(),
      kind: kOperationKinds.has(kind) ? kind : kOperationKind,
      startedAt,
      bootId,
      // Initial lifetime = one full operation budget. The route refreshes
      // expiresAt while queued behind the lifecycle lock, at lock-acquire,
      // and on each step (updateRestartOperation) — so expiry-reaping only
      // ever catches records whose owning process died mid-operation.
      expiresAt: startedAt + budgetMs,
      status: "running",
      lastStep: null,
      errorSummary: null,
      completedAt: null,
      reasonsSnapshot,
      reasonRevisionsSnapshot,
      coveredReasonRevision: rev,
      ...(normalizedRequestedBy ? { requestedBy: normalizedRequestedBy } : {}),
      ...(normalizedExecutedBy ? { executedBy: normalizedExecutedBy } : {}),
      ...(typeof trigger === "string" && trigger ? { trigger: trigger.slice(0, 32) } : {}),
    };
    state.operation = record;
    persistOperation();
    state.restartInProgress = true;
    state.activeOperationId = record.operationId;
    state.sawGatewayDownSincePending = false;
    restartLifecycleEpoch += 1;
    touch();
    captureStateDb(record.operationId);
    return {
      operationId: record.operationId,
      reasonsSnapshot: [...record.reasonsSnapshot],
      reasonRevisionsSnapshot: { ...reasonRevisionsSnapshot },
      coveredReasonRevision: rev,
      attached: false,
    };
  };

  const updateOperationCoverage = ({ operationId, coveredReasonRevision = null } = {}) => {
    ensureBooted();
    const record = state.operation;
    if (!record || record.status !== "running" || record.operationId !== operationId) return null;
    adoptPersistedFlag();
    const nextRev = Number.isInteger(coveredReasonRevision) ? coveredReasonRevision : state.reasonRevision;
    const reasonsSnapshot = state.reasons.map((entry) => entry.code);
    const reasonRevisionsSnapshot = snapshotReasonRevisions(reasonsSnapshot);
    record.coveredReasonRevision = nextRev;
    record.reasonsSnapshot = reasonsSnapshot;
    record.reasonRevisionsSnapshot = reasonRevisionsSnapshot;
    persistOperation();
    return {
      coveredReasonRevision: nextRev,
      reasonsSnapshot: [...record.reasonsSnapshot],
      reasonRevisionsSnapshot: { ...reasonRevisionsSnapshot },
    };
  };

  const updateRestartOperation = ({ operationId, lastStep, expiresAt, phaseAt, budgetMs, timelineEntry } = {}) => {
    ensureBooted();
    const record = state.operation;
    if (
      !record ||
      record.status !== "running" ||
      record.operationId !== operationId
    ) {
      return null;
    }
    if (lastStep !== undefined) {
      record.lastStep = lastStep == null ? null : String(lastStep);
    }
    const stamped = normalizePhaseAt(phaseAt);
    if (Object.keys(stamped).length > 0) {
      record.phaseAt = { ...(record.phaseAt || {}), ...stamped };
    }
    const entry = normalizeTimelineEntry(timelineEntry);
    if (entry) {
      if (!Array.isArray(record.timeline)) record.timeline = [];
      if (record.timeline.length < kTimelineCap) record.timeline.push(entry);
      else record.timelineOmitted = (record.timelineOmitted || 0) + 1;
    }
    if (Number.isFinite(budgetMs) && budgetMs > 0) record.budgetMs = budgetMs;
    // Keepalive/deadline refresh: the route extends the record's lifetime
    // while it waits for the lifecycle lock and re-anchors it at acquire.
    // Guarded to running records with a matching operationId (above), and to
    // finite timestamps, so a stray caller can never resurrect a closed record.
    if (expiresAt !== undefined && Number.isFinite(expiresAt)) {
      record.expiresAt = expiresAt;
    }
    persistOperation();
    touch();
    return copyOperation(record);
  };

  const completeRestart = ({
    operationId,
    ok,
    errorSummary,
    durationMs = null,
    downtimeMs = null,
    evidenceTail = null,
    // Policy-refusal code (e.g. booting): the record closes not-ok but the client must
    // not resurrect it as a failed restart — nothing ran.
    code = null,
    // Crash cause (#76 A3, kGatewayCrashCauses vocabulary). Explicit wins;
    // undefined → a FAILED restart reads the watchdog's lastExit.cause through
    // the injected reader (a succeeded restart has no crash to explain, and a
    // policy refusal ran nothing).
    cause = undefined,
    hint = null,
    how = null,
    budgetMs = null,
    // What the stop touched (bug #137): the ladder's evidence, bounded here.
    stopEvidence = null,
    // Which ladder phase a failure happened in (asking/stopping/forcing/
    // starting), for the record's one-line story.
    failedPhase = null,
    // Retry upgrade: the Doctor's verdict and the card's Try again target.
    upgrade = null,
    retryTarget = null,
    coveredReasonRevision = null,
  } = {}) => {
    ensureBooted();
    // In-progress state is cleared for this operation regardless of record
    // status, so a failed/expired record never wedges the banner.
    if (state.activeOperationId === operationId) {
      state.restartInProgress = false;
      state.activeOperationId = null;
      state.sawGatewayDownSincePending = false;
      restartLifecycleEpoch += 1;
      touch();
    }
    const record = state.operation;
    if (
      !record ||
      record.operationId !== operationId ||
      record.status !== "running"
    ) {
      return null;
    }
    state.sawGatewayDownSincePending = false;
    restartLifecycleEpoch += 1;
    record.status = ok ? "succeeded" : "failed";
    record.errorSummary = errorSummary == null ? null : String(errorSummary);
    record.code = typeof code === "string" && code ? code : null;
    record.hint = typeof hint === "string" && hint ? hint.slice(0, 400) : null;
    if (typeof how === "string" && how) record.how = how.slice(0, 32);
    if (Number.isFinite(budgetMs) && budgetMs > 0) record.budgetMs = budgetMs;
    const boundedEvidence = normalizeStopEvidence(stopEvidence);
    if (boundedEvidence) record.stopEvidence = boundedEvidence;
    if (typeof failedPhase === "string" && failedPhase) record.failedPhase = failedPhase.slice(0, 32);
    const upgradeOutcome = normalizeUpgradeOutcome(upgrade);
    if (upgradeOutcome) record.upgrade = upgradeOutcome;
    if (kRetryTargets.has(retryTarget)) record.retryTarget = retryTarget;
    record.completedAt = now();
    // Operator-outcome metrics: total operation time and measured gateway
    // downtime (stop → ready). Shown in the success line and incident details.
    if (Number.isFinite(durationMs)) record.durationMs = durationMs;
    if (Number.isFinite(downtimeMs)) record.downtimeMs = downtimeMs;
    // Failure evidence: the caller passes ALREADY-REDACTED text (this module
    // never redacts). Non-empty strings only; tail-keeping cap — the cause
    // line lives at the end.
    if (typeof evidenceTail === "string" && evidenceTail) {
      record.evidenceTail = evidenceTail.slice(-4000);
    }
    const resolvedCause =
      cause !== undefined
        ? cause
        : !ok && record.code === null
          ? readLastExitCauseSafe()
          : null;
    if (typeof resolvedCause === "string" && resolvedCause) {
      record.cause = resolvedCause.slice(0, 64);
    } else {
      delete record.cause;
    }
    let maxRev = null;
    if (ok) {
      maxRev = Number.isInteger(coveredReasonRevision)
        ? coveredReasonRevision
        : Number.isInteger(record.coveredReasonRevision)
          ? record.coveredReasonRevision
          : null;
      if (maxRev != null) record.coveredReasonRevision = maxRev;
    }
    persistOperation();
    // Clear only the reasons captured when the restart began/spawned (and not
    // re-marked at a higher revision or by a new CLI flag after spawn):
    // same-code edits written mid-restart survive.
    if (ok) {
      adoptPersistedFlag();
      clearReasonCodes(record.reasonsSnapshot, {
        maxRevision: maxRev,
        reasonRevisions: record.reasonRevisionsSnapshot || null,
      });
    }
    touch();
    return copyOperation(record);
  };

  // Post-completion patch for a CLOSED record: the recovery clause the route
  // learns from the watchdog AFTER the lock is released and the record is
  // already `failed` (bug #137 D). Only the named fields, only on a closed
  // record with a matching id — never a status change.
  const patchRestartOperation = ({ operationId, recovery } = {}) => {
    ensureBooted();
    const record = state.operation;
    if (!record || record.operationId !== operationId || record.status === "running") return null;
    if (recovery && typeof recovery === "object") {
      record.recovery = {
        status: String(recovery.status ?? "").slice(0, 32) || null,
        reason: recovery.reason == null ? null : String(recovery.reason).slice(0, 64),
        at: now(),
      };
    }
    persistOperation();
    touch();
    return copyOperation(record);
  };

  // The watchdog's verdict that the port answered ready again after a FAILED
  // restart (bug #137 PR 2): stamps the closed record and, when the recovery
  // is attributable (`watchdog_repair` relaunched from the current config,
  // or the failed restart's own child came up — `restart_child`), clears the
  // reasons the failed restart had snapshotted — but only those added at or
  // before the recovering gateway's launch, so a same-code edit made after
  // the spawn still asks for a restart. `unknown` stamps and clears nothing:
  // the banner stays until the user restarts.
  const markRecovered = ({ operationId = null, by = "unknown", launchedAt = null, at = null } = {}) => {
    ensureBooted();
    const record = state.operation;
    if (!record || record.status !== "failed") return null;
    if (operationId != null && record.operationId !== operationId) return null;
    if (record.recovered) return copyOperation(record);
    state.sawGatewayDownSincePending = false;
    restartLifecycleEpoch += 1;
    const recoveredAt = Number.isFinite(Number(at)) && Number(at) > 0 ? Number(at) : now();
    const hasValidLaunchedAt = Number.isFinite(Number(launchedAt)) && Number(launchedAt) > 0;
    const attributable =
      (by === "watchdog_repair" && hasValidLaunchedAt) || by === "restart_child";
    const launchFloor = hasValidLaunchedAt ? Number(launchedAt) : recoveredAt;
    record.recovered = {
      by: kRecoveredBy.has(by) ? by : "unknown",
      at: recoveredAt,
      ...(hasValidLaunchedAt ? { launchedAt: Number(launchedAt) } : {}),
      changesLive: attributable,
    };
    // A recovery outranks whatever the recovery clause settled on before.
    record.recovery = { status: "recovered", reason: null, at: recoveredAt };
    let clearedCodes = [];
    let highestCovered = 0;
    if (attributable) {
      adoptPersistedFlag();
      const snapshot = new Set(record.reasonsSnapshot);
      const isRestartChild = by === "restart_child";
      const childMaxRev =
        isRestartChild && Number.isInteger(record.coveredReasonRevision)
          ? record.coveredReasonRevision
          : null;
      const childReasonRevs = isRestartChild ? record.reasonRevisionsSnapshot || null : null;
      const eligibleEntries = state.reasons.filter((entry) => {
        if (!snapshot.has(entry.code)) return false;
        if (Number(entry.addedAt) >= launchFloor) return false;
        if (isRestartChild) {
          const rev = Number(state.revisionsByCode[entry.code]) || 0;
          const snapRev =
            childReasonRevs && Object.prototype.hasOwnProperty.call(childReasonRevs, entry.code)
              ? Number(childReasonRevs[entry.code])
              : null;
          if (snapRev != null && Number.isFinite(snapRev) && rev > snapRev) return false;
          if (childMaxRev != null && rev > childMaxRev) return false;
        }
        return true;
      });
      clearedCodes = eligibleEntries.map((entry) => entry.code);
      const maxEligibleRev = eligibleEntries.reduce(
        (acc, entry) => Math.max(acc, Number(state.revisionsByCode[entry.code]) || 0),
        0,
      );
      clearReasonCodes(clearedCodes, {
        maxRevision: childMaxRev,
        reasonRevisions: childReasonRevs,
      });
      const minRemainingRev = state.reasons.reduce(
        (acc, entry) => Math.min(acc, Number(state.revisionsByCode[entry.code]) || state.reasonRevision),
        Infinity,
      );
      const baseCovered = Math.max(
        Number(record.coveredReasonRevision) || 0,
        state.reasons.length > 0 ? maxEligibleRev : state.reasonRevision,
      );
      highestCovered =
        state.reasons.length > 0 && Number.isFinite(minRemainingRev)
          ? Math.min(baseCovered, Math.max(0, minRemainingRev - 1))
          : baseCovered;
    }
    persistOperation();
    touch();
    if (attributable && appliedByLaunchListener) {
      try {
        appliedByLaunchListener({
          by: record.recovered.by,
          launchedAt: launchFloor,
          at: recoveredAt,
          generation: null,
          coveredReasonRevision: highestCovered,
          hasUncoveredReasons: state.reasons.length > 0,
          effectiveInputsHash: null,
          codes: clearedCodes,
        });
      } catch {}
    }
    return copyOperation(record);
  };

  // A managed gateway spawned at `launchedAt` reached ready: it started from
  // the config and env as they were at its spawn, so every reason recorded
  // before that spawn is live (a same-millisecond one waits for the next). This is the clear a fresh AlphaClaw process
  // needs: boot reloads the persisted reasons, and the down→up heuristic never
  // sees its first launch unless a client polled during it. A reason recorded
  // after the spawn survives. A running restart (completeRestart decides) and a
  // fresh failed one of this process (markRecovered decides) are left alone; a
  // failed restart persisted by an earlier process has no watchdog note left
  // to recover it, and this process's own launch supersedes it.
  const markAppliedByLaunch = ({
    by = "gateway_launch",
    launchedAt = null,
    at = null,
    generation = null,
    coveredReasonRevision = null,
    effectiveInputsHash = null,
  } = {}) => {
    ensureBooted();
    const launchFloor = Number(launchedAt);
    if (!Number.isFinite(launchFloor) || launchFloor <= 0) return null;
    if (state.restartInProgress) return null;
    if (failedRestartHoldsHeuristic() && state.operation.bootId === bootId) return null;
    state.sawGatewayDownSincePending = false;
    restartLifecycleEpoch += 1;
    adoptPersistedFlag();
    const resolvedBy = kLaunchAppliedBy.has(by) ? by : "gateway_launch";
    const resolvedAt = Number.isFinite(Number(at)) && Number(at) > 0 ? Number(at) : now();
    const maxRev = Number.isInteger(coveredReasonRevision) ? coveredReasonRevision : null;
    const eligibleEntries = [];
    const uncoveredEntries = [];
    for (const entry of state.reasons) {
      const entryRev = Number(state.revisionsByCode[entry.code]) || 0;
      const beforeSpawn = Number(entry.addedAt) < launchFloor;
      const withinMaxRev = maxRev == null || entryRev <= maxRev;
      if (beforeSpawn && withinMaxRev) {
        eligibleEntries.push(entry);
      } else {
        uncoveredEntries.push(entry);
      }
    }
    const codes = eligibleEntries.map((entry) => entry.code);
    const maxEligibleRev = eligibleEntries.reduce(
      (acc, entry) => Math.max(acc, Number(state.revisionsByCode[entry.code]) || 0),
      0,
    );
    const minUncoveredRev = uncoveredEntries.reduce(
      (acc, entry) => Math.min(acc, Number(state.revisionsByCode[entry.code]) || state.reasonRevision),
      Infinity,
    );
    const baseCovered =
      maxRev != null ? maxRev : uncoveredEntries.length > 0 ? maxEligibleRev : state.reasonRevision;
    const highestCovered =
      uncoveredEntries.length > 0 && Number.isFinite(minUncoveredRev)
        ? Math.min(baseCovered, Math.max(0, minUncoveredRev - 1))
        : baseCovered;
    if (codes.length) {
      clearReasonCodes(codes, { maxRevision: maxRev });
      touch();
    }
    if (appliedByLaunchListener) {
      try {
        appliedByLaunchListener({
          by: resolvedBy,
          launchedAt: launchFloor,
          at: resolvedAt,
          generation,
          coveredReasonRevision: highestCovered,
          hasUncoveredReasons: uncoveredEntries.length > 0,
          effectiveInputsHash,
          codes,
        });
      } catch {}
    }
    if (!codes.length) return null;
    return {
      by: resolvedBy,
      at: resolvedAt,
      launchedAt: launchFloor,
      codes,
    };
  };

  const getActiveRestartOperation = () => {
    ensureBooted();
    return readActiveOperation();
  };

  const getLastRestartOperation = () => {
    ensureBooted();
    const record = state.operation;
    if (!record) return null;
    if (pastRetention(record)) {
      state.operation = null;
      persistOperation();
      return null;
    }
    return copyOperation(record);
  };

  // --- snapshot / recovery heuristic -----------------------------------------

  // A failed operation-owned restart holds the down→up heuristic (bug #137
  // PR 2): the port going down and coming back is exactly what a failed stop
  // plus the watchdog's relaunch looks like, and whether THAT relaunch
  // carried the user's changes is markRecovered's verdict, not this guess.
  // Bounded: once the failure is older than kFailedRestartHoldMs the legacy
  // heuristic resumes (a note that expired unrecovered must not pin the
  // banner forever).
  const kFailedRestartHoldMs = 15 * 60 * 1000;
  const failedRestartHoldsHeuristic = () => {
    const record = state.operation;
    if (!record || record.status !== "failed" || record.recovered) return false;
    const completedAt = Number(record.completedAt);
    return Number.isFinite(completedAt) && now() - completedAt < kFailedRestartHoldMs;
  };

  const checkAndClearIfRecovered = async () => {
    ensureBooted();
    adoptPersistedFlag();
    const revBeforeProbe = state.reasonRevision;
    const lifecycleEpochBeforeProbe = restartLifecycleEpoch;
    const canRecordDownBeforeProbe = state.restartRequired && !state.restartInProgress;
    const canClearAfterProbe =
      canRecordDownBeforeProbe && state.sawGatewayDownSincePending;
    const snapshotCodes = canClearAfterProbe ? state.reasons.map((entry) => entry.code) : null;
    const snapshotRevisions = canClearAfterProbe ? snapshotReasonRevisions(snapshotCodes) : null;
    const snapshotMaxRevision = canClearAfterProbe ? state.reasonRevision : null;
    const gatewayRunning = await isGatewayRunning();
    if (state.restartRequired && !state.restartInProgress) {
      if (!gatewayRunning) {
        adoptPersistedFlag();
        if (
          canRecordDownBeforeProbe &&
          state.reasonRevision === revBeforeProbe &&
          restartLifecycleEpoch === lifecycleEpochBeforeProbe
        ) {
          state.sawGatewayDownSincePending = true;
          touch();
        }
      } else if (
        canClearAfterProbe &&
        state.sawGatewayDownSincePending &&
        restartLifecycleEpoch === lifecycleEpochBeforeProbe &&
        !failedRestartHoldsHeuristic() &&
        !activeDeferredIntentChecker()
      ) {
        adoptPersistedFlag();
        if (snapshotCodes.length) {
          clearReasonCodes(snapshotCodes, {
            maxRevision: snapshotMaxRevision,
            reasonRevisions: snapshotRevisions,
          });
        }
      }
    }
    return gatewayRunning;
  };

  const setActiveDeferredIntentChecker = (fn) => {
    activeDeferredIntentChecker = typeof fn === "function" ? fn : () => false;
  };

  const setActiveIdleIntentChecker = (fn) => {
    activeIdleIntentChecker = typeof fn === "function" ? fn : null;
  };

  const setOnAppliedByLaunch = (fn) => {
    appliedByLaunchListener = typeof fn === "function" ? fn : null;
  };

  const setTimedScheduleReader = (fn) => {
    timedScheduleReader = typeof fn === "function" ? fn : null;
  };

  const getSnapshot = async () => {
    ensureBooted();
    const gatewayRunning = await checkAndClearIfRecovered();
    return {
      restartRequired: state.restartRequired,
      restartInProgress: state.restartInProgress,
      gatewayRunning,
      updatedAt: state.updatedAt,
      reason: state.reason,
      reasons: state.reasons.map((entry) => ({ ...entry })),
      activeOperation: readActiveOperation(),
      schedule: getRestartSchedule(),
    };
  };

  return {
    markRequired,
    markRestartInProgress,
    markRestartComplete,
    clearRequired,
    clearRequiredForDismiss,
    clearSyntheticReason,
    adoptPersistedFlag,
    getReasonRevision,
    seedReasonRevision,
    hasReason,
    hasPendingReasons,
    getSnapshot,
    reconcileOnBoot,
    beginRestart,
    updateOperationCoverage,
    updateRestartOperation,
    completeRestart,
    patchRestartOperation,
    markRecovered,
    markAppliedByLaunch,
    getActiveRestartOperation,
    getLastRestartOperation,
    setRestartSchedule,
    getRestartSchedule,
    clearRestartSchedule,
    setActiveDeferredIntentChecker,
    setActiveIdleIntentChecker,
    setOnAppliedByLaunch,
    setTimedScheduleReader,
  };
};

module.exports = {
  createRestartRequiredState,
  kRestartReasonLabels,
  restartReasonLabelFor,
  kRestartReasonsFilePath,
  kRestartOperationFilePath,
  kRestartScheduleFilePath,
};
