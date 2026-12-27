const { createGatewayMutationPolicy } = require("../gateway-mutation-policy");
const { buildManagedPaths } = require("../internal-files-migration");
const { readOpenclawConfig } = require("../openclaw-config");
const { ensureOwnedProviders } = require("../providers/ensure");
const { resolveDefaultAgentId } = require("../openclaw-config-migrations");
const { createDashboardUrlService } = require("../gateway-dashboard-url");
const nodeFs = require("fs");
const os = require("os");
const path = require("path");
const { createGatewayActivityReader, readDeferredRestartProbe } = require("../gateway-activity");
const { createRestartIntentStore, kRestartIntentFileName, hashIdempotencyKey } = require("../restart-intent-store");
const {
  deriveRestartAttribution,
  buildExecutedBy,
  sendRestartProblem,
} = require("../restart-attribution");
const {
  buildRequestUrl,
  buildStreamUrl,
  parseIdempotencyKeyHeaderOnly,
  parseRestartRequestInput,
  checkRestartCooldown,
  projectDeferredRestartStatus,
  sendRestartReceiptResponse,
} = require("../deferred-restart-service");
const { readEnforcementGrant } = require("../agent-admin/grant");
const { getProcessBootId } = require("../boot-id");
const { isReadOnlyOnboarding } = require("../onboarding/state");
const { shouldSkipSystemCronInstall } = require("../../cli/git-runtime");
const {
  buildSystemCronFile,
  isSafeCronSchedule,
  resolveSyncScheduleOptions,
} = require("../../cli/system-cron");
const {
  readGitSyncStatus,
  resolveGitSyncStatusPath,
} = require("../../cli/git-sync-status");
const { getGitSyncCode, isGitSyncSuccess, describeGitSyncFailure } = require("../../cli/git-sync-codes");
const { kRootDir } = require("../constants");
const {
  readAlphaclawConfig,
  updateOpenAiCompatApiFeature,
  updateAgentAdminFeature,
} = require("../alphaclaw-config");
const {
  parseTelegramSessionKey,
  getReplyTargetFromSessionKey,
} = require("../utils/session-keys");
const { classifySessionRow, readDmScope } = require("../chat/session-list");
const { createStatusSnapshotService } = require("../status-snapshot");
const { describeOpenclawPin } = require("../openclaw-pin-state");
const {
  reduceGatewayState,
  createGatewayStateTracker,
} = require("../gateway-state");
const { getBootPhase, setBootPhase } = require("../boot-phase");
const {
  projectBootOverlay,
  projectBootProgressHuman,
  pickPublicFrame,
} = require("../boot-progress/projections");
const { wrapAsync } = require("../utils/wrap-async");
const { describeActor } = require("../utils/input-audit");
const { formatRestartLogLine } = require("../gateway-restart-log");
const { createRestartScheduler, kScheduledRestartSource } = require("../restart-schedule");
const {
  collectSecretValues,
  redactSecrets,
  scrubTokenParams,
  redactSecretShapes,
  stripAnsi,
  stripControlChars,
} = require("../utils/redact");
const { pickCauseLine } = require("../utils/cause-line");
const { writeFileAtomic } = require("../utils/safe-file");
const {
  kGatewayRestartLeaseMs,
  kGatewayRestartOperationBudgetMs,
  kOpenclawBootMigrationLeaseMarginMs,
  kOpenclawBootMigrationTimeoutMs,
  parseDeferredRestartEnv,
} = require("../constants");
const { createRepairOperation } = require("../repair-operation");
const { registerEnvRoutes } = require("./env");
const { summarizeDoctorResult } = require("../doctor-outcome");
const { describeDoctorFailure } = require("../doctor-plain-language");
const {
  buildFailureKey,
  readMigrationRecord,
  rememberDoctorFailure,
} = require("../openclaw-boot-migration");
const { readRetryEligibility, readWorkspaceMoveEligibility } = require("../openclaw-upgrade-status");
const { sendIfConfigUnreadable } = require("../utils/config-unreadable");
const { isBoxLockError, boxLockErrorBody } = require("../box-lock");
const { quoteShellArg } = require("../utils/shell");
const { kLogoutEvent, isSocketEndedByLogout } = require("../logout-sockets");

// Default for the injected `resolveSetupUrl`: the same env keys server.js's
// resolveSetupUrl reads (explicit public URL, else the platform's domain),
// "" when none is configured — never anything request-derived.
const resolveConfiguredSetupUrl = () => {
  const explicit = String(
    process.env.ALPHACLAW_SETUP_URL ||
      process.env.ALPHACLAW_BASE_URL ||
      process.env.RENDER_EXTERNAL_URL ||
      process.env.URL ||
      "",
  ).trim();
  if (explicit) return explicit;
  const railwayPublicDomain = String(process.env.RAILWAY_PUBLIC_DOMAIN || "").trim();
  if (railwayPublicDomain) return `https://${railwayPublicDomain}`;
  return String(process.env.RAILWAY_STATIC_URL || "").trim();
};
// The restart primitive's failure class (gateway.js THROWS on every outcome
// that is not "a new gateway is up and ready"; the subclass GatewayStopError
// carries `code` stop_refused | stop_failed, every other failure carries its
// user-facing class in `evidence.code`).
const { GatewayRestartError } = require("../gateway");

const { createSwrCache } = require("../utils/swr-cache");

// Every lifecycle-lock kind acquired anywhere in lib/server gets a label:
// while any of them holds the lock the card disables Restart with "Another
// operation is in progress", and an unlabeled "Working…" badge would leave the
// operator guessing what to wait for. (boot is expressed through bootPhase,
// never through the badge.)
const kOperationBadgeLabels = {
  restart: "Restarting gateway",
  openclaw_upgrade: "Upgrading OpenClaw data",
  team_transition: "Updating team access",
  repair: "Repairing",
  native_notification: "Sending notification",
  medic: "Running startup medic",
  crash_restart: "Relaunching after crash",
  config_retry: "Retrying start after config change",
  memory_mitigation: "Memory-pressure restart",
  plugin_reload_repair: "Restarting after a failed plugin reload",
  autotune_resize: "Retuning resources",
  env_sync: "Saving environment",
  secret_drop: "Storing a secret",
  autotune_settings: "Saving resource settings",
  autotune_reapply: "Reapplying resource tuning",
  // Stage 3 (#76 B1): the watchdog's cause-keyed structural repair.
  structural_repair: "Repairing the installed build",
  required_plugins_hold: "Stopping the gateway: a required plugin is not loaded",
  required_plugins_probe: "Checking the required plugins load",
};
const https = require("https");

const {
  kRestartFailureCopy,
  describeUpgradeRetryFailure,
  describeStopFailed,
  kHumanPhases,
  describeRecovery,
  describeSettledRecovery,
  classifyRestartFailure,
} = require("../restart-failure-copy");
const { kRestartStepLabels } = require("../restart-step-event");

const registerSystemRoutes = ({
  app,
  fs,
  // Session-list micro-cache TTL (0 disables). Hermetic tests that drive one
  // app with per-request CLI mocks pass 0.
  agentSessionsCacheTtlMs = 15_000,
  // () → Promise<raw gateway sessions.list rows> (chat bridge, ALPH-68). The
  // CLI spawn below stays as the fallback while the socket is down.
  listGatewaySessionRows = null,
  readEnvFile,
  readEnvFileStrict = null,
  writeEnvFile,
  updateEnvFile = null,
  mutationLock = null,
  reloadEnv,
  // The env the gateway daemon is launched with (gateway.js
  // gatewayLaunchEnv: the filtered child env plus the daemon's heap cap). An
  // env save asks for a restart only when this changes. Without it every
  // change counts, as before.
  gatewayLaunchEnv = null,
  // ({ keys, envFileValues, gatewayEnv, resolveEnvKeyReach, stateDirEnvLinked }) → env-stale-processes result; the
  // env routes report which running processes still hold an old value.
  scanStaleEnvProcesses = null,
  kKnownVars,
  kKnownKeys,
  kSystemVars,
  syncChannelConfig,
  isGatewayRunning,
  isOnboarded,
  getChannelStatus,
  openclawVersionService,
  alphaclawVersionService,
  requireAdmin = (req, res, next) => req.alphaclawIdentity?.role === "admin" ? next() :
    res.status(403).json({ ok: false, code: "admin_required", error: "Admin access required" }),
  kAlphaclawGithubReleasesBaseUrl,
  // The process's boot timeline snapshot (boot-progress/index.js), null when
  // there is none (no listen-time boot, or a test harness).
  getBootSnapshot = () => require("../boot-progress").getBootSnapshot(),
  clawCmd,
  restartGateway,
  OPENCLAW_DIR,
  restartRequiredState,
  isConfigReadOnly = isReadOnlyOnboarding,
  topicRegistry,
  authProfiles,
  watchdog,
  doctorService,
  ensureGatewayProxyConfig,
  getBaseUrl,
  // Configured public URL (server.js resolveSetupUrl shape: env-derived,
  // never request-derived). Preferred for links embedded in operator
  // notifications; the default reads the same env keys so the module stays
  // constructible from its injected deps alone.
  resolveSetupUrl = resolveConfiguredSetupUrl,
  resolvePageUrl = resolveSetupUrl,
  topicDiscovery = null,
  probeGatewayTcp = null,
  gatewayLifecycleLock = null,
  readRequiredPluginsHold = () => null,
  gatewayStatePersistPath = null,
  operationEvents = null,
  doSyncPromptFiles = null,
  // Production passes the SHARED resolver (register-server-routes) so the
  // single-flight CLI memo spans /api/gateway/dashboard, /gateway/launch,
  // and the doctor check; the local default keeps this module constructible
  // from its injected deps alone (routes-system.test.js parity gate).
  dashboardUrlService = null,
  // Operator notifications (upgradeNotifier.notify shape). Optional: a
  // failed restart is important-class (never verbose) — a restart that did
  // not take effect is exactly what an operator must hear about.
  notify = null,
  // Retry upgrade (POST /api/openclaw/boot-migration/retry): the streamed
  // doctor --fix runner, the boot's post-Doctor convergence
  // (startup.js runPostDoctorConvergence) and the migration record's home.
  runDoctorFix = null,
  convergeAfterDoctor = null,
  // (floorMs) → ms: Retry upgrade's Doctor ceiling sized from the measured
  // state (doctor-budget.js), the same one the boot migration uses.
  resolveDoctorTimeoutMs = (floorMs) => floorMs,
  // () → evaluateUpgradeDiskCheck(...): Retry upgrade refuses before it stops
  // the gateway when the backups would not fit (upgrade-disk-check.js).
  checkUpgradeDisk = () => null,
  managedDir = null,
  alphaclawVersion = null,
  getInstalledOpenclawVersion = () => null,
  // openclawRuntime.getInfo(): the installed-vs-pinned answer for the status
  // payload's openclawPin field.
  getOpenclawInfo = () => null,
  // { now, setTimer, clearTimer } for the scheduled-restart timer (tests).
  restartScheduleTimers = {},
  authSessionEvents = null,
  // Deferred idle restart seams (optional; safe defaults keep unit tests hermetic).
  restartIntentStore: injectedRestartIntentStore = null,
  readGatewayRpc = null,
  getChatActivityCounts = null,
  inspectGatewayPresence = null,
  checkGracefulAskEligibility = null,
  prepareGatewayLaunch = null,
  getBoxLock = null,
  getManagedGatewayGeneration = null,
  computeCurrentLaunchInputsHash = null,
  readLastRestartRecord = null,
  getBootId = () => getProcessBootId(),
}) => {
  const restartIntentStore =
    injectedRestartIntentStore ||
    createRestartIntentStore({
      intentFilePath: managedDir
        ? path.join(managedDir, kRestartIntentFileName)
        : path.join(
            nodeFs.mkdtempSync(path.join(os.tmpdir(), "alphaclaw-restart-intent-")),
            kRestartIntentFileName,
          ),
      now: restartScheduleTimers.now || (() => Date.now()),
      getBootId,
    });
  restartRequiredState?.setActiveDeferredIntentChecker?.(() =>
    restartIntentStore.hasActiveDeferredIntent(),
  );
  restartRequiredState?.setActiveIdleIntentChecker?.(() =>
    typeof restartIntentStore.hasActiveIdleIntent === "function"
      ? restartIntentStore.hasActiveIdleIntent()
      : restartIntentStore.hasActiveDeferredIntent(),
  );
  restartRequiredState?.setTimedScheduleReader?.(() => {
    try {
      const active = restartIntentStore.getActiveIntent();
      if (active && active.mode === "at" && active.state === "waiting") {
        return { at: active.at, createdAt: active.queuedAt };
      }
      return null;
    } catch {
      return null;
    }
  });
  let restartSchedulerRef = null;
  const buildCoarseDeferredRestart = () => {
    try {
      const revision = restartIntentStore.getGeneration();
      const status = restartSchedulerRef?.getStatus?.();
      const active = status?.activeIntent || restartIntentStore.getActiveIntent();
      if (!active || active.mode !== "idle") {
        return { revision, active: false, mode: null, state: null, queueId: null, checking: false };
      }
      const checking = Boolean(status?.checking && status.checkingQueueId === active.queueId);
      return {
        revision,
        active: true,
        mode: active.mode,
        state: checking ? "checking" : active.state,
        queueId: active.queueId,
        checking,
      };
    } catch {
      return { revision: 0, active: false, mode: null, state: null, queueId: null, checking: false };
    }
  };
  const activeStatusStreams = new Set();
  authSessionEvents?.on?.(kLogoutEvent, (event) => {
    for (const stream of [...activeStatusStreams]) {
      if (isSocketEndedByLogout(event, stream.memberId)) {
        stream.cleanup();
      }
    }
  });
  // The env save's restart need lives in the restart-required store as
  // `env_vars_changed`, so every clear the banner sees (a restart, a ready
  // launch started after the save, the down→up check, dismiss) clears it too.
  const isEnvRestartPending = () =>
    isOnboarded() && restartRequiredState?.hasReason?.("env_vars_changed") === true;
  const dashboardUrl =
    dashboardUrlService ||
    createDashboardUrlService({
      fsModule: fs,
      openclawDir: OPENCLAW_DIR,
      readEnvFile,
      clawCmd,
    });
  const kSystemCronPath = "/etc/cron.d/openclaw-hourly-sync";
  const kSystemCronConfigPath = `${OPENCLAW_DIR}/cron/system-sync.json`;
  const { hourlyGitSyncPath: kSystemCronScriptPath } = buildManagedPaths({
    openclawDir: OPENCLAW_DIR,
  });
  // Offset minute, never :00 (issue #140). Derived per read from the repo
  // and managed path, so it needs no storage and every reader agrees.
  const getSyncScheduleOptions = (schedule = "") =>
    resolveSyncScheduleOptions({
      repo: process.env.GITHUB_WORKSPACE_REPO,
      openclawDir: OPENCLAW_DIR,
      schedule,
    });
  // Shared builder (issue #25): all three cron-file writers must emit the
  // same env lines or a later rewrite strips them (cron applies no
  // environment beyond what the file declares).
  const buildSystemCronContent = (schedule) =>
    buildSystemCronFile({
      schedule,
      scriptPath: kSystemCronScriptPath,
      rootDir: kRootDir,
      openclawDir: OPENCLAW_DIR,
    });
  // Shared with the Doctor fix dispatch's session validation — see
  // lib/server/utils/agent-session-lookup.js.
  const {
    kSessionsListCommand,
    parseJsonFromStdout,
    getRawSessionKey,
    getRawSessionsFromPayload,
    getAgentLabelFromSessionKey,
    parseChannelFromSessionKey,
  } = require("../utils/agent-session-lookup");
  const getSessionTopicContext = (sessionKey = "") => {
    const key = String(sessionKey || "");
    const parsed = parseTelegramSessionKey(key);
    if (!parsed || parsed.scope !== "group" || !parsed.threadId) {
      return {
        groupName: "",
        topicName: "",
      };
    }
    // Label-path bonus discovery: this request already proved the topic has
    // real traffic; feed it to the registry without blocking the response.
    try {
      topicDiscovery?.noteSessionSeen?.(key);
    } catch {}
    const { groupId, threadId: topicId } = parsed;
    let groupEntry = null;
    try {
      groupEntry = topicRegistry?.getGroup?.(groupId) || null;
    } catch {}
    return {
      groupName: String(groupEntry?.name || "").trim(),
      topicName: String(groupEntry?.topics?.[topicId]?.name || "").trim(),
    };
  };
  const syncApiKeyAuthProfilesFromEnvVars = (nextEnvVars) => {
    if (!authProfiles) return;
    const envMap = new Map(
      (nextEnvVars || []).map((entry) => [
        String(entry?.key || "").trim(),
        String(entry?.value || ""),
      ]),
    );
    const providers = authProfiles.listApiKeyProviders?.() || [];
    for (const provider of providers) {
      const envKey = authProfiles.getEnvVarForApiKeyProvider?.(provider);
      if (!envKey) continue;
      const value = envMap.get(envKey) || "";
      if (!value.trim()) {
        authProfiles.removeApiKeyProfileForEnvVar?.(provider);
        continue;
      }
      authProfiles.upsertApiKeyProfileForEnvVar(provider, value);
    }
  };
  // Reply targets derive through the canonical suffix/account-tolerant parser
  // — the hand-rolled $-anchored regexes this replaced silently dropped
  // delivery for account-scoped/suffixed Telegram keys, bare groups, and
  // every Discord/Slack DM (the "fix queued but never arrived" bug).
  const getSessionReplyTarget = (sessionKey = "") =>
    getReplyTargetFromSessionKey(sessionKey);

  // One row shape for both sources. The first twelve fields are the agent
  // actor's whole view (admin-manifest system.agent-sessions); kind, label,
  // readOnly, isMain, createdAt, lastActivityAt and running are for signed-in
  // people only.
  const mapAgentSessionRows = (sessions) => {
    const config = readOpenclawConfig({
      fsModule: fs,
      openclawDir: OPENCLAW_DIR,
      fallback: {},
    });
    const dmScope = readDmScope(config);
    return sessions
      .map((sessionRow) => {
        const key = getRawSessionKey(sessionRow);
        if (!key) return null;
        const replyTarget = getSessionReplyTarget(key);
        const agentKeyMatch = key.match(/^agent:([^:]+):/);
        const agentId = String(agentKeyMatch?.[1] || "").trim();
        const channel =
          parseChannelFromSessionKey(key) || replyTarget.replyChannel || "";
        const topicContext = getSessionTopicContext(key);
        const classified = classifySessionRow(sessionRow, { ...topicContext, dmScope });
        return {
          key,
          sessionId: String(sessionRow?.sessionId || sessionRow?.id || ""),
          updatedAt:
            Number(
              sessionRow?.updatedAt ||
                sessionRow?.lastActivityAt ||
                sessionRow?.lastActiveAt,
            ) || 0,
          agentId,
          agentLabel: getAgentLabelFromSessionKey(key, config),
          channel,
          groupName: topicContext.groupName,
          topicName: topicContext.topicName,
          replyChannel: replyTarget.replyChannel,
          replyTo: replyTarget.replyTo,
          replyAccountId: replyTarget.replyAccountId || "",
          deliverable: !!(replyTarget.replyChannel && replyTarget.replyTo),
          kind: classified.kind,
          label: classified.label,
          readOnly: classified.readOnly,
          isMain: classified.isMain,
          createdAt: Number(sessionRow?.createdAt) || 0,
          lastActivityAt:
            Number(sessionRow?.lastActivityAt || sessionRow?.lastInteractionAt || sessionRow?.updatedAt) || 0,
          running: sessionRow?.hasActiveRun === true || String(sessionRow?.status || "") === "running",
        };
      })
      .filter(Boolean)
      .sort((a, b) => b.updatedAt - a.updatedAt);
  };

  // The gateway's own list over the chat bridge's socket; null when it is
  // unavailable (the caller falls back to the CLI).
  const listGatewayAgentSessions = async () => {
    if (typeof listGatewaySessionRows !== "function") return null;
    try {
      const rows = await listGatewaySessionRows();
      return Array.isArray(rows) ? mapAgentSessionRows(rows) : null;
    } catch (error) {
      console.warn(
        `[alphaclaw] agent sessions: gateway list unavailable, using the CLI (${String(error?.code || error?.message || "error").slice(0, 120)})`,
      );
      return null;
    }
  };

  const listCliAgentSessions = async () => {
    const result = await clawCmd(kSessionsListCommand, {
      quiet: true,
    });
    if (!result.ok) {
      throw new Error(result.stderr || "Could not load agent sessions");
    }
    const payload = parseJsonFromStdout(result.stdout);
    return mapAgentSessionRows(getRawSessionsFromPayload(payload));
  };

  const listSendableAgentSessions = async () =>
    (await listGatewayAgentSessions()) || listCliAgentSessions();
  // Every configured agent's main session is always offered (ALPH-68): a box
  // whose first sessions came from Telegram or the relay had no way to start
  // a direct chat. OpenClaw creates a starter row's session on the first
  // message.
  const withStarterSession = (sessions) => {
    if (!isOnboarded()) return sessions;
    const config = readOpenclawConfig({ fsModule: fs, openclawDir: OPENCLAW_DIR, fallback: {} });
    const configuredIds = (Array.isArray(config?.agents?.list) ? config.agents.list : [])
      .map((entry) => String(entry?.id || "").trim())
      .filter(Boolean);
    const defaultAgentId = resolveDefaultAgentId(config);
    const agentIds = [defaultAgentId, ...configuredIds.filter((id) => id !== defaultAgentId)];
    const present = new Set(sessions.map((row) => row.key));
    const starters = agentIds
      .map((agentId) => `agent:${agentId}:main`)
      .filter((key) => !present.has(key))
      .map((key) => ({
        key,
        sessionId: "",
        updatedAt: 0,
        agentId: key.split(":")[1],
        agentLabel: getAgentLabelFromSessionKey(key, config),
        channel: "",
        groupName: "",
        topicName: "",
        replyChannel: "",
        replyTo: "",
        replyAccountId: "",
        deliverable: false,
        kind: "direct",
        label: "Main",
        readOnly: false,
        isMain: true,
        createdAt: 0,
        lastActivityAt: 0,
        running: false,
        starter: true,
      }));
    return starters.length > 0 ? [...sessions, ...starters] : sessions;
  };
  const readSystemCronConfig = () => {
    try {
      const raw = fs.readFileSync(kSystemCronConfigPath, "utf8");
      const parsed = JSON.parse(raw);
      const enabled = parsed.enabled !== false;
      const rawSchedule =
        typeof parsed.schedule === "string" ? parsed.schedule.trim() : "";
      const valid = isSafeCronSchedule(rawSchedule);
      if (rawSchedule && !valid) {
        // An invalid schedule in this file is exactly the injection signal
        // the shared guard exists for — fall back loudly, never silently.
        console.warn(
          `[alphaclaw] Ignoring invalid stored sync-cron schedule ${JSON.stringify(rawSchedule)}; using the default (${getSyncScheduleOptions().defaultSchedule})`,
        );
      }
      return {
        enabled,
        schedule: valid ? rawSchedule : getSyncScheduleOptions().defaultSchedule,
        ...(rawSchedule && !valid
          ? { scheduleFallback: true, invalidStoredSchedule: rawSchedule }
          : {}),
      };
    } catch {
      return { enabled: true, schedule: getSyncScheduleOptions().defaultSchedule };
    }
  };
  // Last git-sync run for the General tab. Rides the status snapshot, which
  // the agent can read, so it carries code, times, counts and the one-line
  // reason only: never the status file's raw detail or the owning process
  // list (issue #140).
  const readGitSyncLastRun = () => {
    const status = readGitSyncStatus({ statusPath: resolveGitSyncStatusPath(OPENCLAW_DIR), fsModule: fs });
    if (!status?.at) return null;
    return {
      at: status.at,
      outcome: status.outcome,
      code: status.code,
      headline: getGitSyncCode(status.code).headline,
      trigger: status.trigger || "",
      shortHash: status.shortHash || "",
      lastSuccessAt: status.lastSuccessAt || null,
      firstFailureAt: status.firstFailureAt || null,
      consecutiveFailures: Number(status.consecutiveFailures) || 0,
      reason: isGitSyncSuccess(status.outcome) ? "" : describeGitSyncFailure(status),
      liveTreeBehindCount: Array.isArray(status.liveTreeBehind?.paths) ? status.liveTreeBehind.paths.length : 0,
      liveTreeBehindSince: status.liveTreeBehind?.since || null,
      heldBackCount: Array.isArray(status.heldBack?.paths) ? status.heldBack.paths.length : 0,
      nestedRepoCount: Array.isArray(status.nestedRepos?.paths) ? status.nestedRepos.paths.length : 0,
    };
  };
  const getSystemCronStatus = () => {
    const config = readSystemCronConfig();
    const { offsetMinute, presets, scheduleLabel } = getSyncScheduleOptions(config.schedule);
    return {
      enabled: config.enabled,
      schedule: config.schedule,
      scheduleLabel,
      offsetMinute,
      presets,
      lastRun: readGitSyncLastRun(),
      ...(config.scheduleFallback
        ? {
            scheduleFallback: true,
            invalidStoredSchedule: config.invalidStoredSchedule,
          }
        : {}),
      installed: fs.existsSync(kSystemCronPath),
      scriptExists: fs.existsSync(kSystemCronScriptPath),
    };
  };
  const applySystemCronConfig = (nextConfig) => {
    fs.mkdirSync(`${OPENCLAW_DIR}/cron`, { recursive: true });
    writeFileAtomic(
      kSystemCronConfigPath,
      JSON.stringify(nextConfig, null, 2),
      { fsModule: fs },
    );
    if (shouldSkipSystemCronInstall()) {
      return getSystemCronStatus();
    }
    if (nextConfig.enabled) {
      const cronContent = buildSystemCronContent(nextConfig.schedule);
      // null = the builder refused (unsafe path/schedule); never write "null",
      // and never report success while /etc/cron.d keeps a stale line.
      if (cronContent) {
        // Atomic install: a crash/ENOSPC mid-write must never leave a
        // truncated root cron file. The dotted temp name is ignored by
        // cron.d until the rename lands; injected fs mocks without renameSync
        // fall back to a plain write inside the helper.
        writeFileAtomic(kSystemCronPath, cronContent, {
          fsModule: fs,
          mode: 0o644,
        });
      } else {
        return { ...getSystemCronStatus(), cronWriteRefused: true };
      }
    } else {
      fs.rmSync(kSystemCronPath, { force: true });
    }
    return getSystemCronStatus();
  };
  const kReleaseNotesCacheTtlMs = 5 * 60 * 1000;
  let kReleaseNotesCache = {
    key: "",
    fetchedAt: 0,
    payload: null,
  };
  const isValidReleaseTag = (value) =>
    /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(String(value || ""));
  const fetchGitHubRelease = (tag = "") =>
    new Promise((resolve, reject) => {
      const normalizedTag = String(tag || "").trim();
      const endpointPath = normalizedTag
        ? `/tags/${encodeURIComponent(normalizedTag)}`
        : "/latest";
      const requestUrl = `${kAlphaclawGithubReleasesBaseUrl}${endpointPath}`;
      const token = String(process.env.GITHUB_TOKEN || "").trim();
      const headers = {
        Accept: "application/vnd.github+json",
        "User-Agent": "alphaclaw-release-notes",
      };
      if (token) headers.Authorization = `Bearer ${token}`;
      const request = https.get(
        requestUrl,
        { headers, timeout: 7000 },
        (response) => {
          let raw = "";
          response.setEncoding("utf8");
          response.on("data", (chunk) => {
            raw += chunk;
          });
          response.on("end", () => {
            let parsed = null;
            try {
              parsed = raw ? JSON.parse(raw) : null;
            } catch {
              parsed = null;
            }
            const statusCode = Number(response.statusCode) || 500;
            if (statusCode >= 400) {
              const message =
                parsed?.message ||
                `GitHub release lookup failed with status ${statusCode}`;
              return reject(
                Object.assign(new Error(message), {
                  statusCode,
                }),
              );
            }
            resolve({
              tag: String(parsed?.tag_name || normalizedTag || ""),
              name: String(parsed?.name || "").trim(),
              body: String(parsed?.body || ""),
              htmlUrl: String(parsed?.html_url || "").trim(),
              publishedAt: String(parsed?.published_at || "").trim(),
            });
          });
        },
      );
      request.on("timeout", () => {
        request.destroy(new Error("GitHub release request timed out"));
      });
      request.on("error", (error) => {
        reject(error);
      });
    });

  const envRoutes = registerEnvRoutes({
    app,
    readEnvFile,
    ...(readEnvFileStrict ? { readEnvFileStrict } : {}),
    writeEnvFile,
    ...(updateEnvFile ? { updateEnvFile } : {}),
    reloadEnv,
    kKnownVars,
    kKnownKeys,
    syncChannelConfig,
    isOnboarded,
    restartRequiredState,
    gatewayLifecycleLock,
    ...(mutationLock ? { mutationLock } : {}),
    gatewayLaunchEnv,
    doSyncPromptFiles,
    syncApiKeyAuthProfiles: syncApiKeyAuthProfilesFromEnvVars,
    ensureOwnedProviders: () => ensureOwnedProviders({ openclawDir: OPENCLAW_DIR, env: process.env }),
    invalidateStatusCaches: () => invalidateStatusCaches(),
    scanStaleEnvProcesses,
  });

  // Legacy /api/status `gateway` values are running|starting|not_onboarded.
  // Map the unified headline onto that vocabulary (kept for one minor
  // release): port-up states -> "running", pre-onboarding -> "not_onboarded",
  // everything else (down, booting, unknown, errors) -> "starting" — matching
  // what the old independent computation showed in those situations.
  const kLegacyRunningStates = new Set([
    "running",
    "degraded",
    "safe_mode",
    "flapping",
  ]);
  const legacyGatewayProjection = (state) => {
    if (state === "not_onboarded") return "not_onboarded";
    return kLegacyRunningStates.has(state) ? "running" : "starting";
  };

  // One TCP observation per snapshot compute, shared with the reducer. The
  // injected shared probe records observations and fires up↔down transition
  // events; the fallback wraps the plain probe for test harnesses.
  const observeGatewayTcp = async () => {
    // A probe failure (e.g. a config edit producing an invalid port makes
    // net.createConnection throw) must degrade to "no observation" — the
    // reducer then reports "unknown" honestly. Letting it reject would fail
    // the whole snapshot compute and freeze the last-good payload forever.
    try {
      if (typeof probeGatewayTcp === "function") return await probeGatewayTcp();
      return { running: await isGatewayRunning(), observedAt: Date.now() };
    } catch {
      return { running: null, observedAt: 0 };
    }
  };

  const kStatusReaderTtlMs = 5000;
  const getChannelStatusCached = createSwrCache(() => getChannelStatus(), kStatusReaderTtlMs);
  const getSystemCronStatusCached = createSwrCache(
    () => getSystemCronStatus(),
    kStatusReaderTtlMs,
  );
  const readAlphaclawConfigCached = createSwrCache(
    () =>
      readAlphaclawConfig({
        fsModule: fs,
        openclawDir: OPENCLAW_DIR,
      }),
    kStatusReaderTtlMs,
  );
  // The autotune sub-reads (isAutotuneActive, getAgentConcurrencyCap) each
  // cost a statSync — fine per request, not per 2s snapshot tick. SWR-cache
  // the whole summary; the profile itself is already a boot memo.
  // Two small package.json reads; cached like the other status readers so the
  // 2s snapshot loop does no fs work per tick.
  const getOpenclawPinCached = createSwrCache(
    () => describeOpenclawPin(getOpenclawInfo()),
    kStatusReaderTtlMs,
  );
  const buildMachineSummaryCached = createSwrCache(
    () => buildMachineSummary(),
    kStatusReaderTtlMs,
  );
  const invalidateStatusCaches = () => {
    getChannelStatusCached.invalidate();
    getSystemCronStatusCached.invalidate();
    readAlphaclawConfigCached.invalidate();
    buildMachineSummaryCached.invalidate();
    getOpenclawPinCached.invalidate();
  };

  const buildStatusPayload = async (tcp) => {
    const configExists = fs.existsSync(`${OPENCLAW_DIR}/openclaw.json`);
    const running = tcp
      ? !!tcp.running
      : (await observeGatewayTcp()).running === true;
    const repo = process.env.GITHUB_WORKSPACE_REPO || "";
    const openclawVersion = openclawVersionService.readOpenclawVersion();
    const alphaclawVersion =
      typeof alphaclawVersionService?.readAlphaclawVersion === "function"
        ? alphaclawVersionService.readAlphaclawVersion()
        : null;
    return {
      gateway: running
        ? "running"
        : configExists
          ? "starting"
          : "not_onboarded",
      configExists,
      channels: getChannelStatusCached(),
      repo,
      openclawVersion,
      // Installed OpenClaw vs the pin (openclaw-pin-state.js); the General
      // tab warns on anything but match/unknown.
      openclawPin: getOpenclawPinCached(),
      alphaclawVersion,
      alphaclaw: readAlphaclawConfigCached(),
      // Both underlying reads are mtime-cached (config + token file), so this
      // stays event-loop-cheap inside the 2s status snapshot.
      agentAdmin: buildAgentAdminStatus(),
      syncCron: getSystemCronStatusCached(),
      bootPhase: getBootPhase(),
      deferredRestart: buildCoarseDeferredRestart(),
      // Capacity summary for the CLI digest and agent surfaces. The profile is
      // an in-memory boot memo and the whole summary is SWR-cached — zero fs
      // work on the 2s snapshot loop's hot path.
      machine: buildMachineSummaryCached(),
    };
  };

  function buildMachineSummary() {
    try {
      const { getMachineProfile } = require("../machine-profile");
      const { getAgentConcurrencyCap, isAutotuneActive } = require("../autotune");
      const profile = getMachineProfile();
      const memoryGb = profile?.memory?.limitBytes
        ? Math.round((profile.memory.limitBytes / 1024 ** 3) * 10) / 10
        : null;
      const gpuDevice = profile?.gpu?.devices?.[0] || null;
      return {
        tier: profile?.tier ?? null,
        memoryGb,
        cores: profile?.cpu?.cores ?? null,
        environment: profile?.environment ?? null,
        gpu: profile?.gpu?.present
          ? { present: true, ...(gpuDevice?.name ? { name: gpuDevice.name } : {}) }
          : { present: false },
        autotune: {
          enabled: isAutotuneActive({ openclawDir: OPENCLAW_DIR }),
          agentConcurrencyCap: getAgentConcurrencyCap({ openclawDir: OPENCLAW_DIR }),
        },
      };
    } catch {
      // Status must render even if the profile probe fails — the machine
      // block is additive.
      return null;
    }
  }

  // Observable tri-state (A39): the server can attest artifact readiness (flag
  // + token file), never whether a chat session has loaded the skill.
  function buildAgentAdminStatus() {
    try {
      const {
        isAgentAdminEnabled,
      } = require("../alphaclaw-config");
      if (!isAgentAdminEnabled({ openclawDir: OPENCLAW_DIR })) {
        return { state: "disabled" };
      }
      const tokenStore = require("../agent-admin/token-store");
      const token = tokenStore.readToken({ openclawDir: OPENCLAW_DIR });
      if (!token) {
        return {
          state: "unavailable",
          reason: "token_missing",
          hint: "Flag is on but no token file exists (mint failure?) — check server logs.",
        };
      }
      return { state: "enabled" };
    } catch {
      return { state: "unavailable", reason: "error" };
    }
  }

  // Frames must stay small: the doctor's full run payload includes the whole
  // workspace manifest and raw result, which nothing client-side reads.
  const slimDoctorStatus = (doctorStatus) => {
    if (!doctorStatus || typeof doctorStatus !== "object") {
      return doctorStatus ?? null;
    }
    const { latestRun, bootstrapContext, changeSummary, ...rest } = doctorStatus;
    const slim = { ...rest };
    // changedPaths lists every drifted workspace file (bounded only by the
    // fingerprint scan cap); the Doctor tab reads it from /api/doctor/status,
    // and the shell only needs the counts and flags.
    if (changeSummary && typeof changeSummary === "object") {
      const { changedPaths, ...slimChangeSummary } = changeSummary;
      slim.changeSummary = slimChangeSummary;
    } else if (changeSummary !== undefined) {
      slim.changeSummary = changeSummary;
    }
    if (latestRun && typeof latestRun === "object") {
      const { workspaceManifest, rawResult, ...slimRun } = latestRun;
      slim.latestRun = slimRun;
    } else if (latestRun !== undefined) {
      slim.latestRun = latestRun;
    }
    // The status stream only feeds the shell's truncation warnings — the full
    // per-file listing (several KB per frame) stays on /api/doctor/status.
    if (bootstrapContext && typeof bootstrapContext === "object") {
      const {
        files,
        activeFiles,
        inactiveTruncatedFiles,
        truncationGuidance,
        ...slimContext
      } = bootstrapContext;
      slim.bootstrapContext = slimContext;
    } else if (bootstrapContext !== undefined) {
      slim.bootstrapContext = bootstrapContext;
    }
    return slim;
  };

  // Per-source failure isolation: a broken watchdog or doctor (e.g. the
  // workspace directory not existing pre-onboarding) must degrade its own
  // field to null, never take down the whole status payload — and never
  // crash the process via an unhandled rejection in the route handler.
  let statusSourceWarned = false;
  const readStatusSource = (label, read) => {
    try {
      return read();
    } catch (err) {
      if (!statusSourceWarned) {
        statusSourceWarned = true;
        console.warn(
          `[alphaclaw] status source "${label}" failed: ${err?.message || err}`,
        );
      }
      return null;
    }
  };

  // Doctor status is the heaviest per-tick source even when memoized inside
  // the service; a 30s route-level SWR (upstream v0.9.36 behavior) keeps the
  // 2s loop off it entirely. Drift acceptance up to ~60s is per the design.
  const readDoctorStatusCached = createSwrCache(
    () =>
      readStatusSource("doctor", () =>
        typeof doctorService?.buildStatus === "function"
          ? slimDoctorStatus(doctorService.buildStatus())
          : null,
      ),
    30000,
  );

  const gatewayStateTracker = createGatewayStateTracker({
    persistPath: gatewayStatePersistPath,
  });

  const activeOperationBadge = () => {
    const active = gatewayLifecycleLock?.getActiveOperation?.() || null;
    if (!active || active.kind === "boot") return null;
    return {
      kind: active.kind,
      label: active.phase === "cleanup_blocked" ? "Repair cleanup needs attention"
        : active.phase === "cleanup" ? "Stopping repair processes"
          : kOperationBadgeLabels[active.kind] || "Working…",
      startedAt: active.startedAt,
    };
  };

  const statusSnapshot = createStatusSnapshotService({
    compute: async () => {
      const tcp = await observeGatewayTcp();
      const status = await buildStatusPayload(tcp);
      const watchdogStatus = readStatusSource("watchdog", () =>
        typeof watchdog?.getStatus === "function" ? watchdog.getStatus() : null,
      );
      const doctorStatus = readDoctorStatusCached();
      // gateway-state.json annotations (#76 A3/A4): the crash classifier's
      // last cause and the watchdog's latched version mismatch ride beside the
      // headline; the tracker persists them only on a change.
      gatewayStateTracker.setCause?.(watchdogStatus?.lastExit?.cause ?? null);
      gatewayStateTracker.setVersionMismatch?.(watchdogStatus?.versionMismatch ?? null);
      // Honest boot status: the human shape rides every frame; the agent
      // actor's response/subscription is cut to the public whitelist below.
      const bootSnapshot = readStatusSource("boot progress", () => getBootSnapshot());
      status.bootProgress = bootSnapshot ? projectBootProgressHuman(bootSnapshot) : null;
      // The unified, user-facing gateway state — derived from the same inputs
      // the legacy fields project from, so old and new can never disagree.
      status.state = gatewayStateTracker.track(
        reduceGatewayState({
          configExists: status.configExists,
          tcp,
          watchdog: watchdogStatus,
          operation: activeOperationBadge(),
          bootPhase: status.bootPhase,
          boot: projectBootOverlay(bootSnapshot),
        }),
      );
      // Compat contract: the legacy field is a PROJECTION of the reduced
      // state, never an independent computation — the two can't disagree.
      status.gateway = legacyGatewayProjection(status.state.state);
      return { status, watchdogStatus, doctorStatus };
    },
    // While a browser is watching, the watchdog tightens its health cadence
    // (wedged-but-TCP-up detection in ~30s instead of ~120s). Suppressed while
    // the degraded retry loop is armed or in flight — that loop
    // (WATCHDOG_DEGRADED_CHECK_INTERVAL → WATCHDOG_DEGRADED_CHECK_MAX_INTERVAL
    // backoff) owns the cadence then.
    onClientCountChange: (count) =>
      watchdog?.setStatusClientsConnected?.(count > 0),
  });

  // Frames are computed actor-neutrally; the agent actor gets the boot
  // timeline in its public shape (no versions, steps, trace text or reasons).
  const isAgentActor = (req) => req?.alphaclawActor?.type === "agent";
  const projectStatusForAgent = (body) =>
    body && typeof body === "object" && body.bootProgress
      ? { ...body, bootProgress: pickPublicFrame(body.bootProgress) }
      : body;

  app.get("/api/status", wrapAsync(async (req, res) => {
    try {
      const payload = await statusSnapshot.getSnapshotPayload();
      const status = isAgentActor(req) ? projectStatusForAgent(payload.status) : payload.status;
      // Staleness markers ride on the wrapper; the REST projection must keep
      // them or a persistently failing compute serves stale state as fresh.
      res.json({
        ...status,
        timestamp: payload.timestamp,
        snapshotEpoch: payload.snapshotEpoch,
        snapshotRevision: payload.snapshotRevision,
        snapshotStale: payload.snapshotStale,
        ...(payload.snapshotErrorCount ? { snapshotErrorCount: payload.snapshotErrorCount } : {}),
        watchdogStatus: payload.watchdogStatus,
        doctorStatus: payload.doctorStatus,
      });
    } catch (err) {
      // Express 4 does not forward async rejections; without this an early
      // failure here kills the whole process.
      res
        .status(500)
        .json({ ok: false, error: err?.message || "status unavailable" });
    }
  }));

  app.get("/api/events/status", wrapAsync(async (req, res) => {
    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("X-Accel-Buffering", "no");
    res.flushHeaders?.();

    // A client whose socket stays backed up across consecutive writes is
    // disconnected rather than allowed to buffer status frames without bound
    // (upstream v0.9.36 hardening). The guard lives in a wrapper client so
    // res.write itself is untouched; snapshot frames and keepalives both go
    // through it.
    const kMaxBackpressuredTicks = 5;
    let backpressuredTicks = 0;
    let cleanedUp = false;
    const isAgent = isAgentActor(req);
    const memberId =
      !isAgent && req.alphaclawIdentity?.kind === "member"
        ? req.alphaclawIdentity.memberId
        : null;
    let keepAliveIntervalId = null;
    let streamEntry = null;

    const cleanup = ({ destroy = false } = {}) => {
      if (cleanedUp) return;
      cleanedUp = true;
      if (keepAliveIntervalId !== null) {
        clearInterval(keepAliveIntervalId);
        keepAliveIntervalId = null;
      }
      if (streamEntry) {
        activeStatusStreams.delete(streamEntry);
      }
      statusSnapshot.removeClient(sseClient);
      try {
        if (destroy) {
          res.destroy?.();
        } else if (!res.destroyed && !res.writableEnded) {
          res.end?.();
        }
      } catch {}
    };

    const sseClient = {
      ...(isAgent
        ? { projectFrame: (envelope) => ({ ...envelope, status: projectStatusForAgent(envelope.status) }) }
        : {}),
      write: (chunk) => {
        if (cleanedUp) return false;
        if (res.destroyed || res.writableEnded) {
          cleanup();
          return false;
        }
        let flushed = false;
        try {
          flushed = res.write(chunk);
        } catch {
          cleanup({ destroy: true });
          return false;
        }
        if (flushed) {
          backpressuredTicks = 0;
          return true;
        }
        backpressuredTicks += 1;
        if (backpressuredTicks >= kMaxBackpressuredTicks) {
          cleanup({ destroy: true });
        }
        return false;
      },
    };

    keepAliveIntervalId = setInterval(() => {
      sseClient.write(": keepalive\n\n");
    }, 15000);
    keepAliveIntervalId.unref?.();

    if (!isAgent) {
      streamEntry = { memberId, cleanup };
      activeStatusStreams.add(streamEntry);
    }

    req.on("close", () => {
      cleanup();
    });
    res.on?.("close", () => {
      cleanup();
    });

    if (req.destroyed || res.destroyed || res.writableEnded) {
      cleanup();
      return;
    }

    await statusSnapshot.addClient(sseClient);
    if (cleanedUp) {
      statusSnapshot.removeClient(sseClient);
    }
  }));

  app.get("/api/sync-cron", (req, res) => {
    res.json({ ok: true, ...getSystemCronStatus() });
  });

  app.put("/api/sync-cron", (req, res) => {
    if (isConfigReadOnly()) {
      return res.status(409).json({
        ok: false,
        error: "This is a read-only setup: AlphaClaw does not sync the OpenClaw folder to Git",
      });
    }
    const current = readSystemCronConfig();
    const { enabled, schedule } = req.body || {};
    if (enabled !== undefined && typeof enabled !== "boolean") {
      return res
        .status(400)
        .json({ ok: false, error: "enabled must be a boolean" });
    }
    if (schedule !== undefined && !isSafeCronSchedule(schedule)) {
      return res.status(400).json({
        ok: false,
        error:
          "schedule must be five space-separated numeric cron fields (ranges/steps allowed; names and @aliases are not)",
      });
    }
    const nextConfig = {
      enabled: typeof enabled === "boolean" ? enabled : current.enabled,
      schedule:
        typeof schedule === "string" && schedule.trim()
          ? schedule.trim()
          : current.schedule,
    };
    const status = applySystemCronConfig(nextConfig);
    if (status.cronWriteRefused) {
      return res.status(500).json({
        ok: false,
        error:
          "cron file not written: the builder refused the current path configuration — check server logs",
        syncCron: status,
      });
    }
    res.json({ ok: true, syncCron: status });
  });

  app.get("/api/alphaclaw/config", (req, res) => {
    res.json({
      ok: true,
      config: readAlphaclawConfig({
        fsModule: fs,
        openclawDir: OPENCLAW_DIR,
      }),
    });
  });

  app.put("/api/alphaclaw/config/features/openai-compat-api", wrapAsync(async (req, res) => {
    const { enabled } = req.body || {};
    if (typeof enabled !== "boolean") {
      return res
        .status(400)
        .json({ ok: false, error: "enabled must be a boolean" });
    }

    try {
      const { config, changed } = updateOpenAiCompatApiFeature({
        fsModule: fs,
        openclawDir: OPENCLAW_DIR,
        enabled,
      });
      let gatewayConfigChanged = false;
      if (isOnboarded() && typeof ensureGatewayProxyConfig === "function") {
        gatewayConfigChanged = enabled
          ? ensureGatewayProxyConfig(getBaseUrl?.(req))
          : ensureGatewayProxyConfig(getBaseUrl?.(req), { disableOpenAiCompat: true });
        if (gatewayConfigChanged && restartRequiredState?.markRequired) {
          restartRequiredState.markRequired(
            enabled ? "openai_compat_api_enabled" : "openai_compat_api_disabled",
          );
        }
      }
      const snapshot =
        typeof restartRequiredState?.getSnapshot === "function"
          ? await restartRequiredState.getSnapshot()
          : null;
      res.json({
        ok: true,
        changed,
        gatewayConfigChanged,
        config,
        restartRequired:
          Boolean(snapshot?.restartRequired) || isEnvRestartPending(),
      });
    } catch (err) {
      res.status(500).json({
        ok: false,
        error: err.message || "Could not update AlphaClaw config",
      });
    }
  }));

  app.put("/api/alphaclaw/config/features/agent-admin", (req, res) => {
    const { enabled } = req.body || {};
    if (typeof enabled !== "boolean") {
      return res
        .status(400)
        .json({ ok: false, error: "enabled must be a boolean" });
    }
    try {
      const { config, changed } = updateAgentAdminFeature({
        fsModule: fs,
        openclawDir: OPENCLAW_DIR,
        enabled,
      });
      // Mint/remove the token immediately so the UI can confirm readiness
      // without waiting for the next boot sync.
      const tokenStore = require("../agent-admin/token-store");
      let tokenState = "disabled";
      if (enabled) {
        const { error } = tokenStore.ensureToken({ openclawDir: OPENCLAW_DIR });
        tokenState = error ? "unavailable" : "enabled_pending_artifacts";
      } else {
        tokenStore.removeToken({ openclawDir: OPENCLAW_DIR });
      }
      // Regenerate prompt/skill artifacts so the change reaches the agent's
      // next session (no live reload — see A6).
      try {
        doSyncPromptFiles?.();
      } catch {}
      res.json({ ok: true, changed, config, agentAdmin: { state: tokenState } });
    } catch (err) {
      res.status(500).json({
        ok: false,
        error: err.message || "Could not update AlphaClaw config",
      });
    }
  });

  app.get("/api/alphaclaw/version", wrapAsync(async (req, res) => {
    const refresh = String(req.query.refresh || "") === "1";
    try { res.json(await alphaclawVersionService.getVersionStatus(refresh)); }
    catch (error) { if (!sendIfConfigUnreadable(res, error)) throw error; }
  }));

  app.get("/api/alphaclaw/release-notes", wrapAsync(async (req, res) => {
    const requestedTag = String(req.query.tag || "").trim();
    if (requestedTag && !isValidReleaseTag(requestedTag)) {
      return res.status(400).json({ ok: false, error: "Invalid release tag" });
    }
    const cacheKey = requestedTag || "latest";
    const now = Date.now();
    if (
      kReleaseNotesCache.payload &&
      kReleaseNotesCache.key === cacheKey &&
      now - kReleaseNotesCache.fetchedAt < kReleaseNotesCacheTtlMs
    ) {
      return res.json({ ok: true, ...kReleaseNotesCache.payload });
    }
    try {
      const payload = await fetchGitHubRelease(requestedTag);
      kReleaseNotesCache = {
        key: cacheKey,
        fetchedAt: Date.now(),
        payload,
      };
      return res.json({ ok: true, ...payload });
    } catch (err) {
      const statusCode = Number(err?.statusCode) || 502;
      return res.status(statusCode).json({
        ok: false,
        error: err?.message || "Could not fetch release notes",
      });
    }
  }));

  app.post("/api/alphaclaw/update", wrapAsync(async (req, res) => {
    console.log("[alphaclaw] /api/alphaclaw/update requested");
    let result;
    try { result = await alphaclawVersionService.updateAlphaclaw(); }
    catch (error) { if (sendIfConfigUnreadable(res, error)) return; throw error; }
    console.log(
      `[alphaclaw] /api/alphaclaw/update result: status=${result.status} ok=${result.body?.ok === true}`,
    );
    if (result.status === 200 && result.body?.ok) {
      res.json(result.body);
      if (!result.body?.managedUpdate) {
        setTimeout(() => alphaclawVersionService.restartProcess(), 1000);
      }
    } else {
      res.status(result.status).json(result.body);
    }
  }));

  app.post("/api/alphaclaw/update/:attemptId/resolve", requireAdmin, wrapAsync(async (req, res) => {
    if (req.alphaclawActor?.type === "agent") {
      return res.status(403).json({ ok: false, code: "human_required", error: "A human admin must check the deployment provider." });
    }
    try {
      const result = await alphaclawVersionService.resolveManagedUpdate({
        attemptId: req.params.attemptId, confirmProviderChecked: req.body?.confirmProviderChecked, outcome: req.body?.outcome,
      });
      res.status(result.status).json(result.body);
    } catch (error) { if (!sendIfConfigUnreadable(res, error)) throw error; }
  }));

  // Session-list micro-cache: every uncached hit spawns an OpenClaw CLI
  // process (`clawCmd("sessions ...")` above) and CLI calls serialize on the
  // startup-migration lease on >=2026.9.1 — with the chat sidebar polling
  // this endpoint, N tabs must share ONE spawn per TTL window, not one each.
  let cachedAgentSessions = null;
  let agentSessionsInFlight = null;
  app.get("/api/agent/sessions", wrapAsync(async (req, res) => {
    try {
      const gatewaySessions = await listGatewayAgentSessions();
      if (gatewaySessions) {
        return res.json({ ok: true, sessions: withStarterSession(gatewaySessions) });
      }
      if (
        agentSessionsCacheTtlMs > 0 &&
        cachedAgentSessions &&
        Date.now() - cachedAgentSessions.atMs < agentSessionsCacheTtlMs
      ) {
        return res.json({ ok: true, sessions: withStarterSession(cachedAgentSessions.sessions) });
      }
      if (!agentSessionsInFlight) {
        agentSessionsInFlight = listCliAgentSessions().finally(() => {
          agentSessionsInFlight = null;
        });
      }
      const sessions = await agentSessionsInFlight;
      // Cache only non-empty lists: an empty result is the transient
      // pre-onboarding state (and would mask a just-created first session).
      if (Array.isArray(sessions) && sessions.length > 0) {
        cachedAgentSessions = { atMs: Date.now(), sessions };
      }
      return res.json({ ok: true, sessions: withStarterSession(sessions) });
    } catch (err) {
      return res.status(502).json({ ok: false, error: err.message });
    }
  }));

  app.post("/api/agent/message", wrapAsync(async (req, res) => {
    const rawMessage = String(req.body?.message || "");
    const message = rawMessage.trim();
    const sessionKey = String(req.body?.sessionKey || "").trim();
    if (!message) {
      return res.status(400).json({ ok: false, error: "message is required" });
    }
    if (message.length > 4000) {
      return res
        .status(400)
        .json({ ok: false, error: "message must be 4000 characters or fewer" });
    }
    let command = `agent --agent main --message ${quoteShellArg(message, { strategy: "single" })}`;
    if (sessionKey) {
      let selectedSession = null;
      try {
        const sessions = withStarterSession(await listSendableAgentSessions());
        selectedSession =
          sessions.find((sessionRow) => sessionRow.key === sessionKey) || null;
      } catch (err) {
        return res.status(502).json({ ok: false, error: err.message });
      }
      if (!selectedSession) {
        return res
          .status(400)
          .json({ ok: false, error: "Selected session was not found" });
      }
      // The turn must run under the SELECTED session's agent — the deliver
      // path passes no sessionKey/sessionId, so a hardcoded `main` would run
      // the wrong agent and deliver its answer into another agent's chat
      // (crossing workspace/tool-policy boundaries).
      const sessionAgentId = String(selectedSession.agentId || "").trim() || "main";
      if (sessionAgentId !== "main") {
        command = `agent --agent ${quoteShellArg(sessionAgentId, { strategy: "single" })} --message ${quoteShellArg(message, { strategy: "single" })}`;
      }
      if (selectedSession.replyChannel && selectedSession.replyTo) {
        command +=
          ` --deliver --reply-channel ${quoteShellArg(selectedSession.replyChannel, { strategy: "single" })}` +
          ` --reply-to ${quoteShellArg(selectedSession.replyTo, { strategy: "single" })}`;
        if (selectedSession.replyAccountId) {
          // Account-scoped DM keys (…:<channel>:<account>:direct:<peer>)
          // deliver through that account, not the default one.
          command += ` --reply-account ${quoteShellArg(selectedSession.replyAccountId, { strategy: "single" })}`;
        }
      } else if (selectedSession.sessionId) {
        command += ` --session-id ${quoteShellArg(selectedSession.sessionId, { strategy: "single" })}`;
      }
    }
    const result = await clawCmd(command, { quiet: true });
    if (!result.ok) {
      return res
        .status(502)
        .json({
          ok: false,
          error: result.stderr || "Could not send message to agent",
        });
    }
    return res.json({ ok: true, stdout: result.stdout || "" });
  }));

  app.get("/api/gateway/dashboard", wrapAsync(async (req, res) => {
    // The url field can carry a live credential — keep it out of the browser
    // HTTP cache (Express's default ETag makes the JSON revalidatable).
    res.set("Cache-Control", "no-store");
    if (!isOnboarded()) return res.json({ ok: false, url: "/openclaw" });
    const { token, source } = await dashboardUrl.resolveDashboardToken();
    if (token && source === "config") {
      return res.json({
        ok: true,
        url: dashboardUrl.buildDashboardUrl(token),
        source: "config",
      });
    }
    if (token) {
      // CLI-scraped fallback: deliberately no `source` key — the response
      // shape is pinned by consumers and tests.
      return res.json({
        ok: true,
        url: dashboardUrl.buildDashboardUrl(token),
      });
    }
    res.json({ ok: true, url: "/openclaw", needsAuth: true });
  }));

  const readActivity = createGatewayActivityReader({
    clawCmd,
    isGatewayRunning,
    isOnboarded,
  });

  app.get("/api/gateway/activity", wrapAsync(async (req, res) => {
    res.set("Cache-Control", "no-store");
    res.json(await readActivity());
  }));

  // Stop evidence (pids, process descriptions, the CLI's refusal line) is
  // operator material: admins see it in the Watchdog tab, members and the
  // agent actor (redactResponse in admin-manifest/domains/system.js) get
  // the record without it.
  const stripOperatorEvidence = (operation) => {
    if (!operation) return operation;
    const { stopEvidence, timeline, timelineOmitted, ...rest } = operation;
    return rest;
  };

  app.get("/api/restart-status", wrapAsync(async (req, res) => {
    try {
      const snapshot = await restartRequiredState.getSnapshot();
      const isAdmin = req.alphaclawIdentity?.role === "admin";
      const lastOperationRaw =
        typeof restartRequiredState.getLastRestartOperation === "function"
          ? restartRequiredState.getLastRestartOperation()
          : null;
      const isAgent = isAgentActor(req);
      const audience = isAgent ? "agent" : isAdmin ? "admin" : "member";
      const viewerPrincipal = deriveRestartAttribution(req).principal;
      try {
        restartIntentStore.ensureLoaded();
        reconcilePendingSettlements();
      } catch {}
      const schedulerStatus = restartSchedulerRef?.getStatus?.() || null;
      let activeIntent = schedulerStatus?.activeIntent || null;
      if (!activeIntent) {
        try {
          activeIntent = restartIntentStore.getActiveIntent();
        } catch {
          activeIntent = null;
        }
      }
      const effectiveSchedule =
        activeIntent && activeIntent.mode === "at" && activeIntent.state === "waiting"
          ? { at: activeIntent.at, createdAt: activeIntent.queuedAt }
          : snapshot.schedule || null;
      const deferredRestart = projectDeferredRestartStatus({
        intentStore: restartIntentStore,
        schedulerStatus,
        audience,
        viewerPrincipal,
      });
      const lastOperation = isAdmin && !isAgent ? lastOperationRaw : stripOperatorEvidence(lastOperationRaw);
      res.json({
        ok: true,
        restartRequired: snapshot.restartRequired,
        restartInProgress: snapshot.restartInProgress,
        gatewayRunning: snapshot.gatewayRunning,
        // The banner finally gets to say WHY a restart is required.
        reasons: snapshot.reasons || [],
        // { at, createdAt } of the restart an operator scheduled, or null.
        schedule: effectiveSchedule,
        ...(isAdmin && !isAgent && activeIntent?.mode === "at" && activeIntent?.state === "waiting" && activeIntent.queueId
          ? { scheduleQueueId: activeIntent.queueId }
          : {}),
        deferredRestart,
        capabilities: {
          canControlRestarts: Boolean(isAdmin && !isAgent),
        },
        activeOperation: snapshot.activeOperation || null,
        lastOperation: lastOperation
          ? (({ evidenceTail, ...rest }) => ({
              ...rest,
              // Evidence precedence: the in-memory copy only when it belongs
              // to THIS operation (stale evidence from a prior operation must
              // never serve under a newer one); otherwise the persisted tail
              // — which survives an AlphaClaw supervisor restart. The raw
              // evidenceTail key is deliberately stripped: `evidence` is the
              // single response contract the UI reads. Empty ⇒ null, not "".
              evidence:
                (lastRestartEvidence?.operationId === lastOperation.operationId
                  ? lastRestartEvidence.redactedTail
                  : evidenceTail) || null,
            }))(lastOperation)
          : null,
      });
    } catch (err) {
      if (sendIfConfigUnreadable(res, err)) return;
      res.status(500).json({ ok: false, error: err.message });
    }
  }));

  app.post("/api/restart-status/dismiss", wrapAsync(async (req, res) => {
    try {
      // Dismiss cancels any waiting timed ("at") schedule per the prior
      // contract while preserving an active idle-queued restart (cancelled
      // only through explicit Cancel). Never clear reasons or report ok:true
      // if cancelling an active timed schedule fails.
      restartIntentStore.ensureLoaded();
      const active = restartIntentStore.getActiveIntent();
      if (active && active.mode === "at") {
        if (active.state === "committed") {
          return res.status(409).json({
            ok: false,
            code: "restart_already_starting",
            error: "The scheduled gateway restart has already started and cannot be dismissed.",
          });
        }
        const cancelRes = restartSchedulerRef?.cancel?.({ queueId: active.queueId });
        if (cancelRes && !cancelRes.ok) {
          return res.status(cancelRes.status || 409).json({
            ok: false,
            code: cancelRes.code || "restart_cancel_refused",
            error: cancelRes.error || "Could not cancel the scheduled gateway restart.",
          });
        }
      }
      if (typeof restartRequiredState.clearRequiredForDismiss === "function") {
        restartRequiredState.clearRequiredForDismiss();
      } else {
        restartRequiredState.clearRequired();
      }
      const snapshot = await restartRequiredState.getSnapshot();
      res.json({
        ok: true,
        restartRequired: snapshot.restartRequired,
        restartInProgress: snapshot.restartInProgress,
        gatewayRunning: snapshot.gatewayRunning,
      });
    } catch (err) {
      if (sendIfConfigUnreadable(res, err)) return;
      res.status(500).json({ ok: false, error: err.message });
    }
  }));

  // The most recent restart failure's redacted evidence, served by reference
  // via /api/restart-status (never embedded in status frames).
  let lastRestartEvidence = null; // { operationId, redactedTail }
  // One active restart or upgrade retry at a time; a second Restart click
  // attaches to a restart, every other combination is refused (409).
  let restartInFlight = null; // { operationId, promise, kind }
  // Pending receipt settlements whose store write failed transiently (retried
  // without ever rerunning the gateway, preventing a stranded committed slot).
  const pendingSettlements = new Map(); // operationId -> { kind, payload, attempts, timer }

  const applySettlementRecord = (kind, payload) => {
    if (kind === "success") {
      return restartIntentStore.settleCommittedSuccess(payload);
    }
    const result = restartIntentStore.settleCommittedFailure(payload);
    if (result?.requeued) {
      restartSchedulerRef?.arm?.();
    }
    return result;
  };

  const settleIntentWithRetry = (kind, payload) => {
    const opId = payload?.operationId;
    try {
      const result = applySettlementRecord(kind, payload);
      if (opId && pendingSettlements.has(opId)) {
        const prev = pendingSettlements.get(opId);
        if (prev?.timer) clearTimeout(prev.timer);
        pendingSettlements.delete(opId);
      }
      return { ok: true, result };
    } catch (err) {
      console.warn(
        `[alphaclaw] restart-intent settlement write failed op=${String(opId || "unknown").slice(0, 8)}: ${err?.message || err}`,
      );
      if (!opId) return false;
      const existing = pendingSettlements.get(opId);
      if (existing?.timer) clearTimeout(existing.timer);
      const attempts = (existing?.attempts || 0) + 1;
      const entry = { kind, payload, attempts, timer: null };
      if (attempts <= 5) {
        const delayMs = Math.min(10_000, attempts * 1000);
        entry.timer = setTimeout(() => {
          const cur = pendingSettlements.get(opId);
          if (!cur) return;
          cur.timer = null;
          settleIntentWithRetry(cur.kind, cur.payload);
        }, delayMs);
        entry.timer?.unref?.();
      }
      pendingSettlements.set(opId, entry);
      return false;
    }
  };

  const reconcilePendingSettlements = () => {
    // 1. Flush any known in-memory outcomes whose persistence transiently failed.
    // Keep any armed retry timer intact if the eager flush fails again so
    // background retries continue once storage recovers.
    for (const [opId, entry] of [...pendingSettlements.entries()]) {
      try {
        applySettlementRecord(entry.kind, entry.payload);
        if (entry.timer) {
          clearTimeout(entry.timer);
          entry.timer = null;
        }
        pendingSettlements.delete(opId);
      } catch (err) {
        console.warn(
          `[alphaclaw] restart-intent settlement retry failed op=${String(opId).slice(0, 8)}: ${err?.message || err}`,
        );
        if (!entry.timer && entry.attempts < 5) {
          settleIntentWithRetry(entry.kind, entry.payload);
        }
      }
    }
    // 2. If the store still holds a committed slot with no live owner in this
    // process, settle it from verified durable records instead of letting it
    // stay stuck as running forever.
    let active = null;
    try {
      active = restartIntentStore.getActiveIntent();
    } catch {
      return;
    }
    if (!active || active.state !== "committed") return;
    const opId = active.operationId;
    if (opId && restartInFlight && restartInFlight.operationId === opId) return;
    if (opId && pendingSettlements.has(opId)) return;
    const lastOp = restartRequiredState?.getLastRestartOperation?.() || null;
    const lastBox = typeof readLastRestartRecord === "function" ? readLastRestartRecord() : null;
    const verifiedByOp = opId && lastOp?.operationId === opId && lastOp?.status === "succeeded";
    const verifiedByBox = opId && lastBox?.opId === opId && lastBox?.outcome === "ready";
    if (verifiedByOp || verifiedByBox) {
      const verifiedOp = verifiedByOp ? lastOp : null;
      const verifiedBox = verifiedByBox ? lastBox : null;
      settleIntentWithRetry("success", {
        operationId: opId,
        durationMs: verifiedOp?.durationMs ?? verifiedBox?.durationMs ?? null,
        downtimeMs: verifiedOp?.downtimeMs ?? verifiedBox?.downtimeMs ?? null,
        how: verifiedOp?.how ?? verifiedBox?.how ?? null,
        coveredReasonRevision: active.committedReasonRevision ?? active.minReasonRevision ?? 0,
        spawnBootId: getBootId(),
      });
      return;
    }
    const failedByOp = opId && lastOp?.operationId === opId && (lastOp?.status === "failed" || lastOp?.status === "interrupted");
    settleIntentWithRetry("failure", {
      operationId: opId,
      code: failedByOp ? lastOp.code || "restart_failed" : "interrupted",
      message: failedByOp
        ? lastOp.errorSummary || "Gateway restart failed"
        : "Committed gateway restart no longer has an active owner; verify gateway status before retrying.",
      hint: failedByOp
        ? lastOp.hint || null
        : "Check GET /api/restart-status and GET /api/box/restart before requesting another restart.",
      lastConfirmedPhase: failedByOp ? lastOp.failedPhase || null : "committed_orphaned",
    });
  };
  // The operation an operator asked to cut short ("Restart now"): the ladder
  // polls it between ask probes and moves on to SIGTERM (ALPH-17).
  let expediteRequestedFor = null;

  const collectEvidenceSecrets = () =>
    collectSecretValues({
      env: process.env,
      envFileVars: typeof readEnvFile === "function" ? readEnvFile() : [],
      // Tokens written inline in openclaw.json (instead of ${ENV} refs) can
      // be echoed to stderr by the gateway — mask those too.
      configObjects: [
        readOpenclawConfig({
          fsModule: fs,
          openclawDir: OPENCLAW_DIR,
          fallback: {},
        }),
      ],
    });

  // Best-effort defense-in-depth (NOT a guarantee — the 0600 operation file
  // and member-gated route are the other layers). Order matters:
  //   1. byte pre-cap (8x the final cap, so a secret straddling the final cut
  //      is still matched whole; ring lines are individually capped upstream)
  //   2. ANSI/control normalization FIRST — an escape inserted inside a
  //      Bearer/JWT/secret defeats matching; stripping after would reveal it
  //   3. value-match (collected secrets), then token params, then shapes
  //   4. final tail-keeping cap — identical for the in-memory copy and the
  //      persisted record, so evidence doesn't change across a restart.
  const redactEvidenceText = (text) => {
    const preCapped = String(text ?? "").slice(-32768);
    if (!preCapped) return "";
    const normalized = stripControlChars(stripAnsi(preCapped));
    return redactSecretShapes(
      scrubTokenParams(
        redactSecrets(normalized, { secrets: collectEvidenceSecrets() }),
      ),
    ).slice(-4000);
  };

  // stdout FIRST, stderr LAST: both tail-keeping caps preserve the end of the
  // merged text, so stderr (where crash causes usually live) survives when
  // the caps bite. Full rings — the byte caps are the real bound.
  const redactEvidenceTail = (stderrTail, stdoutTail) => {
    const merged = [
      ...(Array.isArray(stdoutTail) ? stdoutTail : []),
      ...(Array.isArray(stderrTail) ? stderrTail : []),
    ];
    if (merged.length === 0) return "";
    return redactEvidenceText(merged.join("\n"));
  };

  // Failure MESSAGES can embed gateway output (a bind error quoting a URL
  // with a token) — they get the same masking as the stderr tail.
  const redactFailureMessage = (message) =>
    redactSecretShapes(
      scrubTokenParams(
        redactSecrets(stripControlChars(stripAnsi(String(message || ""))), {
          secrets: collectEvidenceSecrets(),
        }),
      ),
    );

  // Failure body for the synchronous endpoint: the user sentence in `error`,
  // the technical summary in `detail`, class + hint beside them.
  const restartFailureBody = (err) =>
    err?.restartFailure
      ? {
          code: err.restartFailure.code,
          hint: err.restartFailure.hint,
          error: err.restartFailure.error,
          detail: redactFailureMessage(err.message),
          ...(err.restartFailure.phase ? { phase: err.restartFailure.phase } : {}),
          ...(err.restartFailure.how ? { how: err.restartFailure.how } : {}),
          ...(err.restartFailure.budgetMs ? { budgetMs: err.restartFailure.budgetMs } : {}),
        }
      : { error: redactFailureMessage(err?.message) };

  // The link an operator notification may carry: the CONFIGURED public URL
  // when one exists (env-derived, not spoofable), else the request-derived
  // base — which comes from X-Forwarded-Proto/Host, so a forged header could
  // otherwise plant a phishing host or Markdown delimiters inside an
  // important-class message. The request-derived value is embedded only when
  // it parses as http(s) with a plain hostname (letters/digits/dots/hyphens,
  // optional port) and nothing else; anything else costs the link, never the
  // notification. A localhost default from the resolver is "unconfigured"
  // (team.js inviteUrlFor makes the same call).
  const kNotificationLinkBasePattern = /^https?:\/\/[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?(?::\d{1,5})?$/;
  const notificationLinkBase = (requestBaseUrl) => {
    let configured = "";
    try {
      configured = String(resolvePageUrl?.() || "").trim().replace(/\/+$/, "");
    } catch {
      configured = "";
    }
    if (configured && !/^https?:\/\/localhost(:|\/|$)/i.test(configured)) {
      return kNotificationLinkBasePattern.test(configured) ? configured : "";
    }
    const fromRequest = String(requestBaseUrl || "").trim().replace(/\/+$/, "");
    return kNotificationLinkBasePattern.test(fromRequest) ? fromRequest : "";
  };

  // `baseUrl` is the REQUEST-derived setup URL (getBaseUrl(req), resolved by
  // the route handler where `req` exists); the injected getBaseUrl is
  // req-shaped in production and dereferences `req.headers`, so it must never
  // be called from this request-less async tail. Whole body under the catch:
  // a notification failure of any shape is logged, never a rejection that
  // could mask the restart outcome or surface as an unhandled rejection.
  const notifyRestartFailed = async ({ operationId, code, summary, recoveryText = "", baseUrl = "", kind = "restart" }) => {
    if (typeof notify !== "function") return;
    try {
      const base = notificationLinkBase(baseUrl);
      const logsLink = base ? ` - [View logs](${base}/#/watchdog)` : "";
      const message = [
        "🐺 *AlphaClaw Watchdog*",
        `🔴 ${kind === "upgrade" ? "OpenClaw data upgrade retry failed" : "Gateway restart failed"}${logsLink}`,
        summary,
        code === "stop_refused"
          ? "Nothing was stopped: the previous gateway is still running, so the restart-required banner stays up."
          : recoveryText || kRestartFailureCopy[code]?.hint || "Try the restart again; if it keeps failing, open View logs.",
      ].join("\n");
      await notify(message, {
        eventType: "restart_failed",
        id: `restart-failed-${operationId}`,
        operationId,
      });
    } catch (err) {
      console.warn(
        `[alphaclaw] restart-failure notification failed: ${String(err?.message || err)}`,
      );
    }
  };

  const gatewayMutationPolicy = createGatewayMutationPolicy({ lock: gatewayLifecycleLock, readRequiredPluginsHold });
  const readRestartBlocker = (options) => gatewayMutationPolicy.read(options);

  const runRestartOperation = async ({
    operationId,
    baseUrl = "",
    kind = "restart",
    failureKey = null,
    actor = "unknown",
    doctorTimeoutMs = kOpenclawBootMigrationTimeoutMs,
    confirmWorkspaceMove = false,
    source = "api:restart",
    reason = null,
    principal = null,
    reportedClient = null,
    trigger: callerTrigger = null,
    requestedBy = null,
    executedBy = null,
    reasonsSnapshot = null,
    preAcquiredHold = null,
    prepared = null,
    skipPrepare = false,
    requireGracefulAsk = false,
    committedReasonRevision = null,
    deadlineAt: callerDeadlineAt = null,
    skipIntentSettle = false,
  }) => {
    const restartSource = kind === "upgrade" ? "api:upgrade" : source;
    const trigger = callerTrigger || (restartSource === kScheduledRestartSource ? "scheduled" : "manual");
    const ledgerTrigger = trigger === "immediate" ? "manual" : trigger;
    const isUpgrade = kind === "upgrade";
    // F4/F5: an upgrade's lease is sized for Doctor; a routine restart uses
    // the full kGatewayRestartLeaseMs (~925s) rather than the 600s default.
    const operationBudgetMs = isUpgrade ? doctorTimeoutMs + kOpenclawBootMigrationLeaseMarginMs : kGatewayRestartOperationBudgetMs;
    const lockLeaseMs = isUpgrade ? operationBudgetMs : kGatewayRestartLeaseMs;
    let spawnCoveredRevision = Number.isInteger(committedReasonRevision) ? committedReasonRevision : null;
    const ledgerKind = isUpgrade ? "openclaw_upgrade" : "gateway_restart";
    // Step details are structured for the card ({ phase, how, graceSeconds,
    // activeWork }); a string detail (legacy warning text) is redacted like a
    // failure message. `at` is the server clock: the card's elapsed timer
    // counts from step timestamps, never from the click.
    let lastPhase = null;
    const emitStep = ({ step, status, budgetMs, detail }) => {
      const at = Date.now();
      const safeDetail =
        detail == null
          ? undefined
          : typeof detail === "string"
            ? redactFailureMessage(detail)
            : Object.fromEntries(
                Object.entries(detail).map(([key, value]) => [
                  key,
                  typeof value === "string" ? redactFailureMessage(value).slice(0, 240) : value,
                ]),
              );
      if (status === "running") {
        lastPhase =
          step === "stopping" && safeDetail?.phase
            ? kHumanPhases[safeDetail.phase] || String(safeDetail.phase)
            : step === "launching" || step === "waiting_ready"
              ? "starting"
              : lastPhase;
      }
      operationEvents?.publish(operationId, {
        event: "step",
        data: {
          name: step,
          label: kRestartStepLabels[step] || step,
          status,
          at,
          ...(budgetMs ? { budgetMs } : {}),
          ...(safeDetail !== undefined ? { detail: safeDetail } : {}),
        },
      });
      // Every step lands on the record's timeline (bounded there); only a
      // running step moves lastStep / phaseAt / the keepalive.
      restartRequiredState.updateRestartOperation?.({
        operationId,
        timelineEntry: { at, step, status, ...(safeDetail && typeof safeDetail === "object" ? { detail: safeDetail } : {}) },
        ...(status === "running"
          ? {
              lastStep: step,
              phaseAt: { [step]: at },
              ...(budgetMs ? { budgetMs } : {}),
              // Step-transition keepalive: an actively-progressing operation can
              // never be reaped as "interrupted" under its own feet.
              expiresAt: Date.now() + operationBudgetMs,
            }
          : {}),
      });
    };

    let release = null;
    // The expected-restart window is opened only once the restart really
    // starts; a policy refusal must not "settle" a window it never armed.
    let expectedRestartArmed = false;
    // A failure after the gateway was signalled: handed to the watchdog in
    // `finally`, once the lock is released; the terminal stream event
    // follows the recovery clause it produces.
    let pendingFailure = null;
    let emitTerminalFailure = null;
    // Retry upgrade: the Doctor's writers drain through this operation's
    // cleanup before the lease is released (cancellation included).
    const upgradeOperation = isUpgrade
      ? createRepairOperation({ isCurrent: () => release?.isValid?.() !== false })
      : null;
    let doctor = null; // { doctor: ok|failed, reason, sentence, durationMs, captureState }
    let heldAfterStop = false;
    const afterStop = isUpgrade
      ? async () => {
          const doctorStartedAt = Date.now();
          emitStep({ step: "upgrading_data", status: "running" });
          let result;
          try {
            result = await runDoctorFix({
              operation: upgradeOperation,
              timeoutMs: doctorTimeoutMs,
              source: confirmWorkspaceMove ? "workspace_move" : "retry",
              ...(confirmWorkspaceMove ? { force: true } : {}),
              onProgress: ({ elapsedMs, sinceOutputMs, progress }) =>
                emitStep({
                  step: "upgrading_data",
                  status: "running",
                  detail: { elapsedMs, sinceOutputMs, ...(progress?.words ? { words: progress.words } : {}) },
                }),
            });
          } catch (error) {
            result = {
              ok: false,
              stdout: "",
              stderr: String(error?.message || error),
              code: error?.code || "operation_cancelled",
              ...(error?.code === "operation_timed_out" ? { timedOut: true } : { cancelled: true }),
            };
          }
          const summary = summarizeDoctorResult(result, { secrets: collectEvidenceSecrets() });
          doctor = {
            doctor: summary.status === "ok" ? "ok" : "failed",
            reason: summary.reason || null,
            sentence: summary.status === "ok" ? null : describeDoctorFailure(summary),
            durationMs: Date.now() - doctorStartedAt,
            captureState: summary.captureState || null,
          };
          if (summary.status !== "ok" && summary.class === "deterministic" && failureKey && managedDir) {
            try {
              rememberDoctorFailure({ managedDir, key: failureKey, summary, fsModule: fs });
            } catch (error) {
              console.warn(`[alphaclaw] could not remember the retried doctor --fix failure: ${error.message}`);
            }
          }
          emitStep({
            step: "upgrading_data",
            status: summary.status === "ok" ? "done" : "failed",
            detail: { reason: summary.reason || null },
          });
          if (upgradeOperation.signal.aborted) return {};
          // eng review F1: the same convergence the boot runs after its
          // Doctor, whatever the outcome, then the launch is re-prepared.
          emitStep({ step: "converging", status: "running" });
          const convergence = await convergeAfterDoctor({
            hold: release,
            operation: upgradeOperation,
            shouldContinue: () => !upgradeOperation.signal.aborted && release?.isValid?.() !== false,
          });
          emitStep({ step: "converging", status: convergence?.held ? "failed" : "done" });
          heldAfterStop = convergence?.held === true;
          return {
            reprepare: true,
            holdGateway: heldAfterStop,
            holdReason: convergence?.heldReason || null,
          };
        }
      : null;
    try {
      release =
        preAcquiredHold ||
        gatewayLifecycleLock?.tryAcquire?.(isUpgrade ? "openclaw_upgrade" : "restart", {
          leaseMs: lockLeaseMs,
          ...(upgradeOperation ? { cleanup: upgradeOperation.cleanup } : {}),
        }) ||
        null;
      if (gatewayLifecycleLock && !release) {
        throw Object.assign(new Error("Another gateway operation is in progress."), { blocked: true,
          code: "operation_in_progress", statusCode: 409, hint: "Wait for it to finish, then deliberately retry." });
      }
      const blocker = readRestartBlocker({ hold: release });
      if (blocker) {
        throw Object.assign(new Error(blocker.error), {
          code: blocker.code,
          hint: blocker.hint,
          statusCode: blocker.statusCode,
          blocked: true,
        });
      }
      // Re-anchor the record's lifetime at the moment work actually starts,
      // and open the watchdog suppression window to the same deadline.
      const deadline = Number.isFinite(callerDeadlineAt) ? callerDeadlineAt : Date.now() + operationBudgetMs;
      upgradeOperation?.start(operationBudgetMs, release?.expiresAt ?? Infinity);
      restartRequiredState.updateRestartOperation?.({
        operationId,
        expiresAt: deadline,
      });
      const lease =
        restartRequiredState.getActiveRestartOperation?.()?.expiresAt ||
        deadline;
      // A new user restart supersedes any earlier failed restart's note.
      watchdog?.onExpectedRestart?.({ expiresAt: lease, supersedes: "user" });
      expectedRestartArmed = true;
      const result = await gatewayMutationPolicy.restart({
        hold: release,
        restartGateway,
        options: {
          onStep: emitStep,
          deadlineAt: deadline,
          opId: operationId,
          source: restartSource,
          restartIntent: isUpgrade ? null : "routine",
          principal,
          reportedClient,
          trigger,
          requestedBy,
          executedBy,
          reasonsSnapshot,
          ...(skipPrepare ? { skipPrepare: true, prepared } : {}),
          ...(requireGracefulAsk ? { ladder: { requireGracefulAsk: true } } : {}),
          onBeforeSpawn: () => {
            const updated = restartRequiredState.updateOperationCoverage?.({ operationId });
            if (Number.isInteger(updated?.coveredReasonRevision)) {
              spawnCoveredRevision = updated.coveredReasonRevision;
              try {
                restartIntentStore.stampCommittedCoverage({
                  operationId,
                  coveredReasonRevision: spawnCoveredRevision,
                });
              } catch {}
            }
          },
          onSpawn: () => {
            if (Number.isInteger(spawnCoveredRevision)) return;
            const updated = restartRequiredState.updateOperationCoverage?.({ operationId });
            if (Number.isInteger(updated?.coveredReasonRevision)) {
              spawnCoveredRevision = updated.coveredReasonRevision;
              try {
                restartIntentStore.stampCommittedCoverage({
                  operationId,
                  coveredReasonRevision: spawnCoveredRevision,
                });
              } catch {}
            }
          },
          reason: confirmWorkspaceMove
            ? `actor=${actor} confirm=workspace_move`
            : reason
              ? `actor=${actor} ${reason}`
              : `actor=${actor}`,
          shouldExpedite: () => expediteRequestedFor === operationId,
          ...(afterStop
            ? { afterStop, shouldAbort: () => upgradeOperation.signal.aborted === true }
            : {}),
        },
      });
      if (result && result.ok === false) {
        // Contract guard: the restart primitive THROWS on every failure
        // (GatewayRestartError / GatewayStopError); a resolved
        // ok:false would otherwise be recorded below as a success — the #54
        // class. Fail loudly instead of trusting it.
        throw new GatewayRestartError(
          `Gateway restart reported failure without throwing${
            result.detail ? ` — ${result.detail}` : ""
          }`,
          result.evidence || {},
        );
      }
      const durationMs = result?.durationMs ?? null;
      const downtimeMs = result?.downtimeMs ?? null;
      const how = result?.how ?? null;
      const stopEvidence = result?.stopEvidence ?? null;
      const upgrade = isUpgrade ? doctor || { doctor: "not_run" } : null;
      const retryTarget = upgrade?.doctor === "failed" ? "upgrade" : null;
      restartRequiredState.completeRestart?.({
        operationId,
        ok: true,
        durationMs,
        downtimeMs,
        how,
        stopEvidence,
        ...(Number.isInteger(spawnCoveredRevision) ? { coveredReasonRevision: spawnCoveredRevision } : {}),
        ...(upgrade ? { upgrade, retryTarget } : {}),
      });
      const resolvedSpawnGen = Number.isInteger(result?.generation)
        ? result.generation
        : Number.isInteger(result?.spawnGeneration)
          ? result.spawnGeneration
          : null;
      if (!skipIntentSettle) {
        settleIntentWithRetry("success", {
          operationId,
          durationMs,
          downtimeMs,
          how,
          coveredReasonRevision: spawnCoveredRevision,
          spawnGeneration: resolvedSpawnGen,
          spawnBootId: getBootId(),
          effectiveInputsHash: result?.effectiveInputsHash || null,
        });
      }
      if (isUpgrade) {
        try {
          const hasPendingAfter =
            typeof restartRequiredState.hasPendingReasons === "function"
              ? restartRequiredState.hasPendingReasons()
              : false;
          restartIntentStore.onVerifiedManagedLaunch({
            operationId,
            coveredReasonRevision:
              Number.isInteger(spawnCoveredRevision)
                ? spawnCoveredRevision
                : restartRequiredState.getReasonRevision?.() ?? 0,
            hasUncoveredReasons: hasPendingAfter,
            spawnGeneration: resolvedSpawnGen,
            spawnBootId: getBootId(),
            effectiveInputsHash: result?.effectiveInputsHash || null,
            by: "upgrade_retry",
          });
        } catch {}
      }
      restartRequiredState.markRestartComplete();
      // A verified-ready gateway supersedes a failed boot: without this the
      // reducer's boot_failed gate outranks reality forever and the state's
      // own Retry action can never clear the headline it remediates.
      if (getBootPhase().phase === "failed") setBootPhase("ready");
      invalidateStatusCaches();
      emitStep({ step: "ready", status: "done" });
      // The card's success sentence qualifies a forced stop and names how
      // many non-gateway processes exited; the full evidence is the admin's
      // on /api/restart-status.
      const observedExitsCount =
        (stopEvidence?.observedExits?.helpers ?? 0) +
        (Array.isArray(stopEvidence?.observedExits?.other) ? stopEvidence.observedExits.other.length : 0);
      operationEvents?.complete(operationId, {
        ok: true,
        durationMs,
        downtimeMs,
        ...(how ? { how } : {}),
        ...(stopEvidence ? { observedExitsCount, stillRunningCount: stopEvidence.stillRunning?.length ?? 0 } : {}),
        ...(upgrade ? { upgrade, retryTarget } : {}),
      });
      watchdog?.recordOperationEvent?.({
        kind: ledgerKind,
        status: upgrade?.doctor === "failed" ? "warning" : "ok",
        details: {
          operationId,
          restartSource,
          trigger: ledgerTrigger,
          durationMs,
          downtimeMs,
          how,
          observedExitsCount,
          ...(upgrade ? { doctor: upgrade.doctor, reason: upgrade.reason } : {}),
        },
      });
      return result;
    } catch (err) {
      if (err?.blocked) {
        // Policy refusal, not a failed restart: the UI needs a terminal event
        // carrying the blocker's code so the card can name the remedy, the
        // record closes not-ok, but the incident ledger books it as SKIPPED —
        // a safety gate doing its job must never read as a gateway failure.
        restartRequiredState.completeRestart?.({
          operationId,
          ok: false,
          errorSummary: err.message,
          code: err.code,
        });
        if (!skipIntentSettle) {
          settleIntentWithRetry("failure", {
            operationId,
            code: err.code || "restart_blocked",
            message: err.message,
            hint: err.hint || null,
            lastConfirmedPhase: "policy_check",
          });
        }
        restartRequiredState.markRestartComplete();
        operationEvents?.fail(
          operationId,
          Object.assign(new Error(err.message), {
            code: err.code,
            hint: err.hint,
          }),
        );
        watchdog?.recordOperationEvent?.({
          kind: ledgerKind,
          status: "skipped",
          details: { operationId, restartSource, trigger: ledgerTrigger, reason: err.code },
        });
        throw err;
      }
      const failure = classifyRestartFailure(err);
      if (failure.code === "stop_failed") failure.error = describeStopFailed(err?.evidence);
      const redactedTail = redactEvidenceTail(
        err?.evidence?.stderrTail,
        err?.evidence?.stdoutTail,
      );
      lastRestartEvidence = redactedTail ? { operationId, redactedTail } : null;
      const safeMessage = redactFailureMessage(err.message);
      const signalled = err?.evidence?.signalled === true;
      const stopEvidence = err?.evidence?.stopEvidence ?? null;
      const failedPhase =
        kHumanPhases[err?.evidence?.phase] || lastPhase || (failure.code.startsWith("stop") ? "stopping" : "starting");
      // The record keeps the technical summary (what gateway.js said plus
      // the last error-shaped gateway line); the user-facing `error` the card
      // renders is the fixed sentence for the failure class, with the cause
      // line appended only where it is the whole point (OpenClaw failed to
      // start). Composition guarantees the cause survives the length cap.
      const causeLine = pickCauseLine(redactedTail);
      const errorSummary = causeLine
        ? `${safeMessage.slice(0, 150)} — last gateway error: ${causeLine.slice(0, 240)}`
        : safeMessage.slice(0, 400);
      const upgrade = isUpgrade ? doctor || { doctor: "not_run" } : null;
      const retryTarget = upgrade ? (upgrade.doctor === "ok" ? "restart" : "upgrade") : null;
      const baseError = upgrade
        ? describeUpgradeRetryFailure({ code: failure.code, doctor: upgrade, held: heldAfterStop, fallback: failure.error })
        : failure.error;
      const userError =
        failure.code === "launch_failed" && causeLine && !heldAfterStop
          ? `${baseError} ${causeLine.slice(0, 240)}`
          : baseError;
      const how = err?.evidence?.how ?? null;
      const budgetMs = err?.evidence?.budgetMs ?? null;
      // The record closes `failed` SYNCHRONOUSLY here, before the lock is
      // released: no probe can see "ready" against a record that still says
      // running. The recovery clause is learned in `finally`.
      restartRequiredState.completeRestart?.({
        operationId,
        ok: false,
        errorSummary,
        code: failure.code,
        hint: failure.hint,
        how,
        budgetMs,
        evidenceTail: redactedTail || null,
        stopEvidence,
        failedPhase,
        ...(upgrade ? { upgrade, retryTarget } : {}),
      });
      const requeueBusy =
        failure.code === "stop_refused" &&
        !signalled &&
        trigger === "deferred_idle" &&
        err?.requeueable === true;
      let requeuedIntent = false;
      if (!skipIntentSettle) {
        const settled = settleIntentWithRetry("failure", {
          operationId,
          code: failure.code,
          message: userError,
          hint: failure.hint || null,
          lastConfirmedPhase: failedPhase,
          requeueOnBusyRefusal: requeueBusy,
        });
        requeuedIntent = Boolean(settled?.result?.requeued);
      }
      restartRequiredState.markRestartComplete();
      // The terminal stream event is sent from `finally`, AFTER the recovery
      // event: `error` closes the client's stream, so the recovery clause
      // must precede it.
      emitTerminalFailure = () =>
        operationEvents?.fail(
          operationId,
          Object.assign(new Error(userError), {
            code: failure.code,
            hint: failure.hint,
            phase: failedPhase,
            ...(budgetMs ? { budgetMs } : {}),
            ...(how ? { how } : {}),
            ...(upgrade ? { upgrade, retryTarget } : {}),
          }),
        );
      watchdog?.recordOperationEvent?.({
        kind: ledgerKind,
        status: "failed",
        details: { operationId, restartSource, trigger: ledgerTrigger, error: errorSummary, code: failure.code, phase: failedPhase, signalled },
      });
      // A stop that happened (signalled) hands the aftermath to the watchdog
      // in `finally`, after the lock is released; a refusal or a pre-stop
      // abort left the old gateway serving and needs no recovery story.
      if (signalled || failure.code === "launch_failed" || failure.code === "ready_timeout") {
        pendingFailure = {
          operationId,
          code: failure.code,
          phase: failedPhase,
          signalled,
          gatewayDown: failure.code !== "ready_timeout",
          summary: userError,
          kind,
        };
      } else if (failure.code !== "aborted" && !requeuedIntent) {
        void notifyRestartFailed({ operationId, code: failure.code, summary: userError, baseUrl, kind });
      }
      // The synchronous endpoint and joiners render the same envelope the
      // SSE stream carried.
      err.restartFailure = { code: failure.code, error: userError, hint: failure.hint, how, budgetMs, phase: failedPhase };
      throw err;
    } finally {
      // Every Doctor writer and restore guard drains before a successor can
      // take the lifecycle lock.
      if (upgradeOperation) {
        try {
          await upgradeOperation.cleanup.wait();
        } catch {}
      }
      release?.();
      // Close the watchdog's expected-restart window NOW — success or
      // failure, the operation is over; a failed restart must degrade
      // detection-fast, not sit suppressed until the lease expires.
      if (expectedRestartArmed) watchdog?.onExpectedRestartSettled?.();
      // Handoff (bug #137 D): with the lock released and the window
      // settled, the watchdog takes the failure note, previews its repair
      // admission (pure) and starts its repair-eligible rechecks; the
      // record, the card and the notification get the resulting clause.
      if (pendingFailure) handRestartFailureToWatchdog(pendingFailure, baseUrl);
      emitTerminalFailure?.();
    }
  };

  const handRestartFailureToWatchdog = ({ operationId, code, phase, signalled, gatewayDown, summary, kind = "restart" }, baseUrl) => {
    let admission = null;
    let settled = null;
    try {
      const noted = watchdog?.noteRestartFailure?.({ operationId, code, phase, signalled, gatewayDown });
      admission = noted?.admission ?? null;
      settled = noted?.settled ?? null;
    } catch (err) {
      console.warn(`[alphaclaw] restart failure note failed: ${String(err?.message || err)}`);
    }
    // The watchdog settles the record later (onRestartFailureSettled); a note
    // it already settled (filed while it was stopping) keeps that ending; a
    // refusal at filing renders from the admission, which carries its detail.
    const recovery = settled && settled.status !== admission?.reason
      ? describeSettledRecovery(settled)
      : code === "ready_timeout"
        ? { status: "watching", reason: null, text: kRestartFailureCopy.ready_timeout.hint }
        : describeRecovery(admission);
    try {
      restartRequiredState.patchRestartOperation?.({ operationId, recovery: { status: recovery.status, reason: recovery.reason } });
    } catch {}
    operationEvents?.publish(operationId, {
      event: "recovery",
      data: { status: recovery.status, reason: recovery.reason, text: recovery.text, at: Date.now() },
    });
    // Never awaited: an outbox-unavailable direct send blocks on channel I/O.
    if (code !== "aborted") {
      void notifyRestartFailed({ operationId, code, summary, recoveryText: recovery.text, baseUrl, kind });
    }
  };

  // A refusal's body; a box lock refusal also names the holder's label.
  const blockedRestartBody = (err) => ({
    code: err.code,
    hint: err.hint,
    error: err.message,
    ...(isBoxLockError(err) ? { boxLock: boxLockErrorBody(err).boxLock } : {}),
  });
  // The one way a gateway restart starts, for POST /api/gateway/restart and
  // a scheduled restart alike: the fast policy gate (no record yet; the same
  // policy runs again once the lifecycle lock is held), then the record and
  // the run. Returns { refusal: { statusCode, body } } or { operationId, promise }.
  const startGatewayRestart = ({
    baseUrl = "",
    actor,
    source = "api:restart",
    reason = null,
    principal = null,
    reportedClient = null,
    trigger = "immediate",
    requestedBy = null,
    executedBy = null,
    force = false,
    alias = null,
    operationId: preMintedOperationId = null,
    preAcquiredHold = null,
    prepared = null,
    skipPrepare = false,
    requireGracefulAsk = false,
    committedReasonRevision = null,
    deadlineAt = null,
    skipIntentCommit = false,
    commitScheduledQueueId = null,
    skipIntentSettle = false,
  }) => {
    const blocker = readRestartBlocker({ preLock: !preAcquiredHold, hold: preAcquiredHold });
    const watchdogStatus = watchdog?.getStatus?.();
    if (
      !preAcquiredHold &&
      blocker?.code !== "booting" &&
      blocker?.code !== "required_plugins_hold" &&
      (gatewayLifecycleLock?.getActiveOperation?.() ||
        watchdogStatus?.replacementPending ||
        watchdogStatus?.recoveryPending ||
        watchdogStatus?.operationInProgress)
    ) {
      return {
        refusal: {
          statusCode: 409,
          body: {
            ok: false,
            code: "operation_in_progress",
            error: "Another gateway operation or relaunch is in progress.",
            hint: "View its progress, wait for it to finish, then deliberately retry.",
            nextActions: ["observe_operation"],
          },
        },
      };
    }
    if (blocker) {
      return {
        refusal: {
          statusCode: blocker.statusCode,
          body: {
            ok: false,
            code: blocker.code,
            error: blocker.error,
            hint: blocker.hint,
            ...(blocker.details || {}),
          },
        },
      };
    }

    restartRequiredState.markRestartInProgress();
    const begin =
      typeof restartRequiredState.beginRestart === "function"
        ? restartRequiredState.beginRestart({
            operationId: preMintedOperationId,
            requestedBy,
            executedBy,
            trigger,
            coveredReasonRevision: committedReasonRevision,
          })
        : { operationId: preMintedOperationId || null, reasonsSnapshot: [], coveredReasonRevision: 0 };
    const operationId = begin.operationId;
    let queueId = null;
    if (!skipIntentCommit && operationId) {
      try {
        if (commitScheduledQueueId) {
          const committed = restartIntentStore.commitActiveIntent({
            expectedQueueId: commitScheduledQueueId,
            operationId,
            committedReasonRevision: begin.coveredReasonRevision ?? restartRequiredState.getReasonRevision?.() ?? 0,
            executedBy: executedBy || buildExecutedBy({ principal: principal || "unknown", source, trigger }),
          });
          if (!committed?.ok) {
            restartRequiredState.completeRestart?.({
              operationId,
              ok: false,
              errorSummary: "Scheduled restart intent changed before execution.",
              code: committed?.code || "intent_changed",
            });
            restartRequiredState.markRestartComplete();
            return {
              refusal: {
                statusCode: 409,
                body: {
                  ok: false,
                  code: committed?.code || "intent_changed",
                  error: "Scheduled restart intent changed before execution.",
                },
              },
            };
          }
          queueId = committed.intent?.queueId || commitScheduledQueueId;
        } else {
          const committed = restartIntentStore.commitImmediateIntent({
            operationId,
            reasonRevision: begin.coveredReasonRevision ?? restartRequiredState.getReasonRevision?.() ?? 0,
            requestedBy: requestedBy || { principal: principal || "unknown", reportedClient, source },
            executedBy: executedBy || buildExecutedBy({ principal: principal || "unknown", source, trigger }),
            reason,
            force,
            alias,
          });
          queueId = committed?.intent?.queueId || null;
          if (committed?.displacedSynthetic) {
            restartRequiredState.clearSyntheticReason?.("deferred_restart_requested");
          }
        }
      } catch (err) {
        restartRequiredState.completeRestart?.({
          operationId,
          ok: false,
          errorSummary: err.message,
          code: err.code || "restart_state_write_failed",
        });
        restartRequiredState.markRestartComplete();
        return {
          refusal: {
            statusCode: 503,
            body: {
              ok: false,
              code: err.code || "restart_state_write_failed",
              error: err.message,
              hint: "Check filesystem space/permissions for alphaclaw-restart-intent.json, then retry.",
            },
          },
        };
      }
    }
    operationEvents?.createOperation({ type: "gateway_restart", operationId });
    const promise = runRestartOperation({
      operationId,
      baseUrl,
      actor,
      source,
      reason,
      principal,
      reportedClient,
      trigger,
      requestedBy,
      executedBy,
      reasonsSnapshot: begin.reasonsSnapshot || [],
      preAcquiredHold,
      prepared,
      skipPrepare,
      requireGracefulAsk,
      committedReasonRevision: begin.coveredReasonRevision ?? committedReasonRevision,
      deadlineAt,
      skipIntentSettle,
    });
    restartInFlight = { operationId, queueId, promise, kind: "restart" };
    const clearInFlight = () => {
      if (restartInFlight?.promise === promise) restartInFlight = null;
    };
    promise.then(clearInFlight, clearInFlight);
    return { operationId, queueId, promise };
  };

  const restartScheduler = createRestartScheduler({
    restartRequiredState,
    restartIntentStore,
    gatewayLifecycleLock,
    getBoxLock,
    prepareGatewayLaunch,
    checkGracefulAskEligibility,
    getManagedGatewayGeneration: getManagedGatewayGeneration || (() => null),
    isWatchdogRecovering: () => {
      const st = watchdog?.getStatus?.();
      return Boolean(st?.recoveryPending || st?.replacementPending || st?.operationInProgress);
    },
    probeDeferredRestart: ({ quietMs }) =>
      readDeferredRestartProbe(
        {
          clawCmd,
          readGatewayRpc,
          inspectGatewayPresence,
          isGatewayRunning,
          isOnboarded,
          getChatActivityCounts,
          nowMs: restartScheduleTimers.now || Date.now,
        },
        { quietMs },
      ),
    startRestart: ({ schedule, intent }) => {
      if (!isOnboarded()) return { started: false, code: "not_onboarded" };
      if (restartInFlight) return { started: false, code: "operation_in_progress" };
      const iso = Number.isFinite(Number(schedule?.at)) ? new Date(schedule.at).toISOString() : "scheduled";
      const started = startGatewayRestart({
        actor: "scheduler",
        source: kScheduledRestartSource,
        reason: `scheduled_for=${iso}`,
        principal: intent?.requestedBy?.principal || "scheduler",
        reportedClient: intent?.requestedBy?.reportedClient || null,
        trigger: "scheduled",
        requestedBy: intent?.requestedBy || { principal: "session_owner", source: kScheduledRestartSource },
        executedBy: buildExecutedBy({ principal: "scheduler", source: kScheduledRestartSource, trigger: "scheduled" }),
        commitScheduledQueueId: intent?.queueId || null,
      });
      return started.refusal
        ? { started: false, code: started.refusal.body.code }
        : { started: true, operationId: started.operationId };
    },
    executeCommittedRestart: async ({ intent, operationId, hold, prepared, committedReasonRevision, deadlineAt }) => {
      const releaseHoldSafely = () => {
        try {
          if (typeof hold === "function") hold();
          else hold?.release?.();
        } catch {}
      };
      let started;
      try {
        started = startGatewayRestart({
          actor: intent?.requestedBy?.principal || "scheduler",
          source: intent?.requestedBy?.source || "scheduler:deferred_idle",
          reason: intent?.reason || "deferred_idle",
          principal: intent?.requestedBy?.principal || "scheduler",
          reportedClient: intent?.requestedBy?.reportedClient || null,
          trigger: "deferred_idle",
          requestedBy: intent?.requestedBy || null,
          executedBy: intent?.executedBy || buildExecutedBy({ principal: "scheduler", source: "scheduler:deferred_idle", trigger: "deferred_idle" }),
          operationId,
          preAcquiredHold: hold,
          prepared,
          skipPrepare: Boolean(prepared),
          requireGracefulAsk: true,
          committedReasonRevision,
          deadlineAt,
          skipIntentCommit: true,
        });
      } catch (err) {
        releaseHoldSafely();
        settleIntentWithRetry("failure", {
          operationId,
          code: err?.code || "restart_start_failed",
          message: err?.message || "Failed to start committed deferred restart",
          hint: "Check GET /api/restart-status and retry.",
          lastConfirmedPhase: "starting",
        });
        return;
      }
      if (started.refusal) {
        releaseHoldSafely();
        settleIntentWithRetry("failure", {
          operationId,
          code: started.refusal.body.code || "restart_blocked",
          message: started.refusal.body.error || "Deferred restart refused",
          hint: started.refusal.body.hint || null,
          lastConfirmedPhase: "policy_check",
        });
        return;
      }
      if (restartInFlight && restartInFlight.operationId === operationId) {
        restartInFlight.queueId = intent?.queueId || null;
      }
      try {
        await started.promise;
      } catch {
        // runRestartOperation already persisted failure & suspended_failed.
      }
    },
    recordSkipped: ({ code, scheduledFor }) =>
      watchdog?.recordOperationEvent?.({
        kind: "gateway_restart",
        status: "skipped",
        details: {
          restartSource: kScheduledRestartSource,
          trigger: "scheduled",
          reason: code,
          ...(Number.isFinite(Number(scheduledFor))
            ? { scheduledFor: new Date(scheduledFor).toISOString() }
            : {}),
        },
      }),
    ...restartScheduleTimers,
  });
  restartSchedulerRef = restartScheduler;
  restartScheduler.arm();

  const admitDeferredIdleRequest = async ({
    requestedBy,
    reason = null,
    quietMs,
    alias = null,
    skipCooldown = false,
  }) => {
    reconcilePendingSettlements();
    const envConfig = parseDeferredRestartEnv();
    const effectiveQuietMs = Number.isFinite(quietMs) ? Math.max(0, quietMs) : envConfig.quietMs;

    if (!skipCooldown && !alias?.keyHash) {
      const cooldown = await checkRestartCooldown({
        intentStore: restartIntentStore,
        restartRequiredState,
        inspectGatewayPresence,
        isGatewayRunning,
        watchdog,
        getManagedGatewayGeneration,
        computeCurrentLaunchInputsHash,
        getBootId,
        cooldownMs: envConfig.cooldownMs,
        now: restartScheduleTimers.now || (() => Date.now()),
      });
      if (cooldown.hit) {
        return {
          ok: true,
          statusCode: 200,
          alreadyRestarted: true,
          body: {
            ok: true,
            status: "already_restarted",
            restartStatus: "already_restarted",
            coalesced: true,
            alreadyRestarted: true,
            operationId: cooldown.operationId,
            completedAt: cooldown.completedAt,
            cooldownRemainingMs: cooldown.cooldownRemainingMs,
          },
        };
      }
    }

    if (restartInFlight?.kind === "upgrade") {
      return {
        ok: false,
        problem: {
          status: 409,
          code: "operation_in_progress",
          title: "OpenClaw upgrade in progress",
          detail: "OpenClaw's data upgrade is running; wait for it to finish.",
          hint: "Check GET /api/restart-status and retry after the upgrade completes.",
          recovery: "wait_for_operation",
          sideEffects: "none",
          context: { operationId: restartInFlight.operationId, kind: "openclaw_upgrade" },
        },
      };
    }

    restartRequiredState.adoptPersistedFlag?.();
    const hadPending =
      typeof restartRequiredState.hasPendingReasons === "function"
        ? restartRequiredState.hasPendingReasons()
        : false;
    const hadActive = Boolean(restartIntentStore.getActiveIntent());
    let syntheticReasonAdded = false;
    if (!hadPending && !hadActive) {
      restartRequiredState.markRequired?.("deferred_restart_requested", {
        source: requestedBy?.source || "api:restart",
      });
      syntheticReasonAdded = true;
    }
    const reasonRevision = restartRequiredState.getReasonRevision?.() ?? 0;

    let admitted;
    try {
      admitted = restartIntentStore.admitIdleIntent({
        quietMs: effectiveQuietMs,
        reasonRevision,
        syntheticReasonAdded,
        requestedBy,
        reason,
        alias,
      });
    } catch (err) {
      if (syntheticReasonAdded) {
        restartRequiredState.clearSyntheticReason?.("deferred_restart_requested");
      }
      return {
        ok: false,
        problem: {
          status: 503,
          code: err?.code || "restart_state_write_failed",
          title: "Could not persist restart request",
          detail: String(err?.message || "Failed to persist restart intent."),
          hint: "Inspect disk space and permissions for alphaclaw-restart-intent.json, then retry.",
          recovery: "inspect_host_storage",
          sideEffects: "none",
        },
      };
    }

    if (!admitted.ok) {
      if (syntheticReasonAdded) {
        restartRequiredState.clearSyntheticReason?.("deferred_restart_requested");
      }
      if (admitted.code === "schedule_conflict") {
        const atIso = Number.isFinite(admitted.existingSchedule?.at)
          ? new Date(admitted.existingSchedule.at).toISOString()
          : null;
        return {
          ok: false,
          problem: {
            status: 409,
            code: "schedule_conflict",
            title: "Scheduled restart already set",
            detail: atIso
              ? `An operator scheduled a restart for ${atIso}; an idle restart will not displace it.`
              : "An operator-scheduled restart is already set.",
            hint: "Cancel the scheduled restart explicitly (DELETE /api/gateway/restart/schedule) or wait for it to run.",
            recovery: "inspect_or_cancel_schedule",
            sideEffects: "none",
            context: { existingSchedule: admitted.existingSchedule },
          },
        };
      }
      if (admitted.code === "restart_suspended_failed" || admitted.code === "restart_prelaunch_refused") {
        const f = admitted.intent?.failure || {};
        return {
          ok: false,
          problem: {
            status: 409,
            code: admitted.code,
            title:
              admitted.code === "restart_prelaunch_refused"
                ? "Previous queued restart paused by prelaunch check"
                : "Previous queued restart failed",
            detail: f.message || "The previous queued restart did not finish cleanly.",
            hint: f.hint || "Inspect GET /api/restart-status and cancel or clear the paused restart before queueing another.",
            recovery: "inspect_status_before_retry",
            sideEffects: "none",
            restartStatus: admitted.code === "restart_prelaunch_refused" ? "prelaunch_refused" : "failed",
            context: {
              queueId: admitted.intent?.queueId || null,
              operationId: f.operationId || admitted.intent?.operationId || null,
              requestUrl: buildRequestUrl(admitted.intent?.queueId),
            },
          },
        };
      }
      if (admitted.code === "restart_in_progress_uncovered") {
        return {
          ok: false,
          problem: {
            status: 409,
            code: "restart_in_progress_uncovered",
            title: "Active restart started before newer changes",
            detail: "A gateway restart is already running and spawned before the latest configuration changes.",
            hint: "Wait for the active restart to finish (GET /api/restart-status), then submit a fresh idle restart request.",
            recovery: "retry_after_active_restart",
            sideEffects: "none",
            restartStatus: "running",
            context: {
              queueId: admitted.intent?.queueId || null,
              operationId: admitted.intent?.operationId || null,
              pollUrl: "/api/restart-status",
            },
          },
        };
      }
      if (admitted.code === "restart_alias_limit_reached") {
        return {
          ok: false,
          problem: {
            status: 429,
            code: "restart_alias_limit_reached",
            title: "Too many queued idempotency handles",
            detail: "The active queued restart already tracks the maximum number of distinct idempotency handles.",
            hint: "Poll GET /api/restart-status and wait for the queued restart to settle before submitting additional keyed requests.",
            recovery: "poll_status",
            sideEffects: "none",
            retryBound: "wait_for_settlement",
          },
        };
      }
      return {
        ok: false,
        problem: {
          status: admitted.status || 409,
          code: admitted.code || "restart_refused",
          title: "Restart request refused",
          detail: "The restart request could not be admitted.",
          hint: "Inspect GET /api/restart-status before retrying.",
          recovery: "inspect_status",
          sideEffects: "none",
        },
      };
    }

    restartScheduler.kick();
    return { ok: true, admitted };
  };

  // Shared programmatic restart entry for Relay owner threads and automated
  // channel mutations: defaults to when:"idle" (fast durable 202 queue).
  const requestGatewayRestart = async ({
    actor = "relay",
    source = "relay:owner",
    reason = null,
    when = "idle",
    quietMinutes = null,
    idempotencyKey = null,
    principal = null,
    reportedClient = null,
  } = {}) => {
    if (!isOnboarded()) {
      return { refusal: { statusCode: 400, body: { ok: false, code: "not_onboarded", error: "Not onboarded" } } };
    }
    try {
      restartIntentStore.ensureLoaded();
    } catch (err) {
      return {
        refusal: {
          statusCode: 503,
          body: { ok: false, code: "config_unreadable", error: err.message },
        },
      };
    }
    reconcilePendingSettlements();
    const envConfig = parseDeferredRestartEnv();
    const resolvedPrincipal = principal || String(source || actor || "relay");
    if (when === "idle") {
      const keyHash = idempotencyKey ? hashIdempotencyKey(idempotencyKey) : null;
      const effectiveQuietMin = quietMinutes != null && Number.isFinite(Number(quietMinutes))
        ? Math.max(envConfig.quietMinutes, Number(quietMinutes))
        : envConfig.quietMinutes;
      const effectiveQuietMs = Math.round(effectiveQuietMin * 60 * 1000);
      if (keyHash) {
        const lookup = restartIntentStore.lookupByIdempotencyKey({
          principal: resolvedPrincipal,
          keyHash,
          requestDigest: null,
        });
        if (lookup.kind === "match_active") {
          if (lookup.intent.state === "suspended_failed") {
            return {
              refusal: {
                statusCode: 409,
                body: {
                  ok: false,
                  code: "restart_suspended_failed",
                  status: "suspended_failed",
                  queueId: lookup.intent.queueId,
                  operationId: lookup.intent.failure?.operationId || lookup.intent.operationId || null,
                  error: lookup.intent.failure?.message || "Previous queued restart failed and is suspended.",
                  hint: lookup.intent.failure?.hint || "Inspect GET /api/restart-status before retrying.",
                  deduplicated: true,
                },
              },
            };
          }
          if (lookup.intent.state === "prelaunch_refused") {
            return {
              refusal: {
                statusCode: 409,
                body: {
                  ok: false,
                  code: "restart_prelaunch_refused",
                  status: "prelaunch_refused",
                  queueId: lookup.intent.queueId,
                  error: lookup.intent.failure?.message || "Prelaunch check refused the queued restart.",
                  hint: lookup.intent.failure?.hint || "Resolve the prelaunch condition before retrying.",
                  deduplicated: true,
                },
              },
            };
          }
          return {
            ok: true,
            status: lookup.intent.state === "committed" ? "running" : "queued",
            queueId: lookup.intent.queueId,
            operationId: lookup.intent.operationId || null,
            requestUrl: buildRequestUrl(lookup.intent.queueId),
            deduplicated: true,
            coalesced: true,
            quietMs: lookup.intent.quietMs,
          };
        }
        if (lookup.kind === "match_terminal") {
          const isOk = lookup.receipt.status === "succeeded" || lookup.receipt.status === "applied_by_other";
          if (!isOk) {
            return {
              refusal: {
                statusCode: 409,
                body: {
                  ok: false,
                  code: lookup.receipt.code || `restart_${lookup.receipt.status}`,
                  status: lookup.receipt.status,
                  queueId: lookup.receipt.queueId,
                  operationId: lookup.receipt.operationId || null,
                  requestUrl: buildRequestUrl(lookup.receipt.queueId),
                  error:
                    lookup.receipt.safeSummary ||
                    `Previous restart request ended with status ${lookup.receipt.status}.`,
                  deduplicated: true,
                },
              },
            };
          }
          return {
            ok: true,
            status: lookup.receipt.status,
            queueId: lookup.receipt.queueId,
            operationId: lookup.receipt.operationId || null,
            requestUrl: buildRequestUrl(lookup.receipt.queueId),
            deduplicated: true,
          };
        }
      }
      const res = await admitDeferredIdleRequest({
        requestedBy: { principal: resolvedPrincipal, reportedClient, source },
        reason,
        quietMs: effectiveQuietMs,
        alias: keyHash ? { principal: resolvedPrincipal, keyHash, requestDigest: null, force: false } : null,
      });
      if (!res.ok) {
        return { refusal: { statusCode: res.problem.status || 409, body: { ok: false, ...res.problem } } };
      }
      if (res.alreadyRestarted) {
        return {
          ok: true,
          status: "already_restarted",
          alreadyRestarted: true,
          coalesced: true,
          operationId: res.body.operationId,
          cooldownRemainingMs: res.body.cooldownRemainingMs,
        };
      }
      const intent = res.admitted.intent;
      return {
        ok: true,
        status: intent.state === "committed" ? "running" : "queued",
        queueId: intent.queueId,
        operationId: intent.operationId || null,
        requestUrl: buildRequestUrl(intent.queueId),
        coalesced: res.admitted.coalesced,
        attached: res.admitted.attached,
        quietMs: intent.quietMs,
      };
    }
    if (restartInFlight?.kind === "upgrade") {
      return { refusal: { statusCode: 409, body: { ok: false, code: "operation_in_progress", error: "OpenClaw's data upgrade is running." } } };
    }
    if (restartInFlight) return { operationId: restartInFlight.operationId, attached: true, status: "running" };
    const started = startGatewayRestart({
      actor,
      source,
      reason,
      principal: resolvedPrincipal,
      reportedClient,
      trigger: "immediate",
      requestedBy: { principal: resolvedPrincipal, reportedClient, source },
      executedBy: buildExecutedBy({ principal: resolvedPrincipal, source, trigger: "immediate" }),
    });
    return started.refusal
      ? { refusal: started.refusal }
      : { operationId: started.operationId, queueId: started.queueId, status: "started" };
  };

  // Read-only receipt lookup by caller-chosen Idempotency-Key or pre-POST
  // confirmId header (F2, F3 — mounted BEFORE /:queueId).
  app.get("/api/gateway/restart/requests", wrapAsync(async (req, res) => {
    const isAgent = isAgentActor(req);
    const isAdmin = req.alphaclawIdentity?.role === "admin";
    if (!isAdmin && !isAgent) {
      return sendRestartProblem(res, {
        status: 403,
        code: "admin_required",
        title: "Admin access required",
        detail: "Only an admin or authorized agent may look up restart request receipts.",
        hint: "Use GET /api/restart-status for general restart status.",
        recovery: "inspect_status",
        sideEffects: "none",
      });
    }
    try {
      restartIntentStore.ensureLoaded();
    } catch (err) {
      if (sendIfConfigUnreadable(res, err)) return;
      return sendRestartProblem(res, {
        status: 503,
        code: "config_unreadable",
        title: "Restart state unreadable",
        detail: err.message,
        hint: "Inspect alphaclaw-restart-intent.json and check Doctor.",
        recovery: "repair_state_file",
        sideEffects: "none",
      });
    }
    if (req.query?.idempotencyKey !== undefined || req.query?.confirmId !== undefined) {
      return sendRestartProblem(res, {
        status: 400,
        code: "invalid_idempotency_key",
        title: "Lookup handle not allowed in URL query",
        detail: "Pass Idempotency-Key or X-AlphaClaw-Confirm-Id in request headers, never in URL query parameters.",
        hint: "Send Idempotency-Key or X-AlphaClaw-Confirm-Id as an HTTP header.",
        recovery: "retry_with_valid_input",
        sideEffects: "none",
      });
    }
    const keyParsed = parseIdempotencyKeyHeaderOnly(req);
    if (!keyParsed.ok) return sendRestartProblem(res, keyParsed.problem);
    const confirmIdRaw = req.get?.("X-AlphaClaw-Confirm-Id") ?? req.headers?.["x-alphaclaw-confirm-id"];
    const confirmId = confirmIdRaw && String(confirmIdRaw).trim() ? String(confirmIdRaw).trim().slice(0, 128) : null;
    if (!keyParsed.key && !confirmId) {
      return sendRestartProblem(res, {
        status: 400,
        code: "invalid_idempotency_key",
        title: "Lookup handle required",
        detail: "Provide either an Idempotency-Key or X-AlphaClaw-Confirm-Id header.",
        hint: "Retry with Idempotency-Key or X-AlphaClaw-Confirm-Id in request headers.",
        recovery: "retry_with_valid_input",
        sideEffects: "none",
      });
    }
    reconcilePendingSettlements();
    const attribution = deriveRestartAttribution(req);
    const audience = isAgent ? "agent" : "admin";
    const found = restartIntentStore.lookupByHandle({
      principal: attribution.principal,
      isAdmin: isAdmin && !isAgent,
      keyHash: keyParsed.key ? hashIdempotencyKey(keyParsed.key) : null,
      confirmId,
    });
    if (!found) {
      return sendRestartReceiptResponse(res, { active: false, receipt: null, audience });
    }
    return sendRestartReceiptResponse(res, {
      active: found.active,
      intent: found.intent || null,
      receipt: found.receipt || null,
      schedulerStatus: restartScheduler.getStatus(),
      audience,
      revision: restartIntentStore.getGeneration(),
    });
  }));

  // Owner-scoped read-only receipt status by opaque queueId (F2, F3).
  app.get("/api/gateway/restart/requests/:queueId", wrapAsync(async (req, res) => {
    const isAgent = isAgentActor(req);
    const isAdmin = req.alphaclawIdentity?.role === "admin";
    if (!isAdmin && !isAgent) {
      return sendRestartProblem(res, {
        status: 403,
        code: "admin_required",
        title: "Admin access required",
        detail: "Only an admin or authorized agent may inspect restart request receipts.",
        hint: "Use GET /api/restart-status for general restart status.",
        recovery: "inspect_status",
        sideEffects: "none",
      });
    }
    try {
      restartIntentStore.ensureLoaded();
    } catch (err) {
      if (sendIfConfigUnreadable(res, err)) return;
      return sendRestartProblem(res, {
        status: 503,
        code: "config_unreadable",
        title: "Restart state unreadable",
        detail: err.message,
        hint: "Inspect alphaclaw-restart-intent.json and check Doctor.",
        recovery: "repair_state_file",
        sideEffects: "none",
      });
    }
    reconcilePendingSettlements();
    const attribution = deriveRestartAttribution(req);
    const audience = isAgent ? "agent" : "admin";
    const found = restartIntentStore.lookupByQueueId({
      queueId: req.params.queueId,
      principal: attribution.principal,
      isAdmin: isAdmin && !isAgent,
    });
    if (!found) {
      return sendRestartReceiptResponse(res, { active: false, receipt: null, audience });
    }
    return sendRestartReceiptResponse(res, {
      active: found.active,
      intent: found.intent || null,
      receipt: found.receipt || null,
      schedulerStatus: restartScheduler.getStatus(),
      audience,
      revision: restartIntentStore.getGeneration(),
    });
  }));

  app.post("/api/gateway/restart", wrapAsync(async (req, res) => {
    if (!isOnboarded()) {
      return sendRestartProblem(res, {
        status: 400,
        code: "not_onboarded",
        title: "Not onboarded",
        detail: "Not onboarded",
        error: "Not onboarded",
        hint: "Complete initial onboarding before restarting the gateway.",
        recovery: "complete_onboarding",
        sideEffects: "none",
      });
    }

    const isAgent = isAgentActor(req);
    if (!isAgent && req.alphaclawIdentity?.role === "member") {
      return sendRestartProblem(res, {
        status: 403,
        code: "admin_required",
        title: "Admin access required",
        detail: "Only an admin can trigger or override a gateway restart.",
        hint: "Ask an admin to restart the gateway or cancel/override a queued restart.",
        recovery: "ask_human_admin",
        sideEffects: "none",
      });
    }

    const audience = isAgent ? "agent" : "admin";
    const envConfig = parseDeferredRestartEnv();
    const parsedInput = parseRestartRequestInput(req, { isAgent, envConfig });
    if (!parsedInput.ok) {
      return sendRestartProblem(res, parsedInput.problem);
    }
    const input = parsedInput.value;
    const wantsAsync = String(req.query.async || "") === "1";

    let intentStoreReadable = true;
    try {
      restartIntentStore.ensureLoaded();
      reconcilePendingSettlements();
    } catch (err) {
      // Fail closed for queued idle restarts (never queue into a corrupt store),
      // while allowing a human admin's emergency when:"now" / force:true restart
      // to recover the gateway even if alphaclaw-restart-intent.json is corrupt.
      if (input.when === "idle") {
        if (sendIfConfigUnreadable(res, err)) return;
        return sendRestartProblem(res, {
          status: 503,
          code: "config_unreadable",
          title: "Restart state unreadable",
          detail: err.message,
          hint: "Inspect alphaclaw-restart-intent.json and check Doctor.",
          recovery: "repair_state_file",
          sideEffects: "none",
        });
      }
      intentStoreReadable = false;
      console.warn(
        `[alphaclaw] restart-intent store unreadable (${err?.code || err?.message || err}); allowing emergency immediate restart`,
      );
    }

    if (restartInFlight?.kind === "upgrade") {
      return sendRestartProblem(res, {
        status: 409,
        code: "operation_in_progress",
        title: "OpenClaw upgrade in progress",
        detail: "OpenClaw's data upgrade is running.",
        hint: "Wait for it to finish; the gateway restarts as part of it.",
        recovery: "wait_for_operation",
        sideEffects: "none",
        extra: {
          activeOperation: { operationId: restartInFlight.operationId, kind: "openclaw_upgrade" },
          nextActions: ["observe_operation"],
        },
      });
    }

    // F9: Already-open older Setup UI tabs calling ?async=1 without
    // X-AlphaClaw-Restart-Protocol: 2 and without explicit when:"now" cannot
    // interpret a queued 202 response without operationId — refuse cleanly with
    // zero side effects instead of letting them report false success.
    const protocolHeader = String(req.get?.("X-AlphaClaw-Restart-Protocol") || "").trim();
    if (wantsAsync && input.when === "idle" && protocolHeader !== "2") {
      return sendRestartProblem(res, {
        status: 409,
        code: "client_refresh_required",
        title: "Refresh Setup UI tab",
        detail: "This tab uses an older restart protocol that does not support queued idle restarts.",
        hint: "Refresh the browser tab and retry.",
        recovery: "refresh_client",
        sideEffects: "none",
      });
    }

    const attribution = deriveRestartAttribution(req, {
      sourceTag: input.sourceTag,
      reason: input.reason,
      trigger: input.force ? "force" : input.when === "now" ? "immediate" : "deferred_idle",
    });
    const confirmId = readEnforcementGrant(req)?.confirmId || null;
    const alias =
      input.keyHash || confirmId
        ? {
            principal: attribution.principal,
            keyHash: input.keyHash,
            confirmId,
            requestDigest: input.requestDigest,
            force: input.force,
          }
        : null;

    // Principal + digest scoped idempotency replay (works for both idle and force/now!).
    if (intentStoreReadable && input.keyHash) {
      const lookup = restartIntentStore.lookupByIdempotencyKey({
        principal: attribution.principal,
        keyHash: input.keyHash,
        requestDigest: input.requestDigest,
      });
      if (lookup.kind === "conflict") {
        return sendRestartProblem(res, {
          status: 409,
          code: "idempotency_key_conflict",
          title: "Idempotency key reused with different parameters",
          detail: "That Idempotency-Key was already used for a restart request with different options.",
          hint: "Reuse the exact original request parameters, or pick a fresh Idempotency-Key for a different request.",
          recovery: "use_new_idempotency_key",
          sideEffects: "none",
          context: { queueId: lookup.queueId },
        });
      }
      if (lookup.kind === "match_active") {
        return sendRestartReceiptResponse(res, {
          active: true,
          intent: lookup.intent,
          schedulerStatus: restartScheduler.getStatus(),
          deduplicated: true,
          coalesced: true,
          audience,
          revision: restartIntentStore.getGeneration(),
        });
      }
      if (lookup.kind === "match_terminal") {
        return sendRestartReceiptResponse(res, {
          active: false,
          receipt: lookup.receipt,
          schedulerStatus: restartScheduler.getStatus(),
          deduplicated: true,
          audience,
          revision: restartIntentStore.getGeneration(),
        });
      }
    }

    // Path A: Default when:"idle" — fast durable 202 queue + async kick.
    if (input.when === "idle") {
      const admission = await admitDeferredIdleRequest({
        requestedBy: attribution.requestedBy,
        reason: input.reason,
        quietMs: input.quietMs,
        alias,
      });
      if (!admission.ok) {
        return sendRestartProblem(res, admission.problem);
      }
      if (admission.alreadyRestarted) {
        return res.status(200).json(admission.body);
      }
      return sendRestartReceiptResponse(res, {
        active: true,
        intent: admission.admitted.intent,
        schedulerStatus: restartScheduler.getStatus(),
        coalesced: admission.admitted.coalesced,
        attached: admission.admitted.attached,
        deduplicated: false,
        audience,
        revision: restartIntentStore.getGeneration(),
      });
    }

    // Path B: Explicit when:"now" / force:true (human admin only).
    if (restartInFlight?.kind === "upgrade") {
      return res.status(409).json({
        ok: false,
        code: "operation_in_progress",
        error: "OpenClaw's data upgrade is running.",
        hint: "Wait for it to finish; the gateway restarts as part of it.",
        activeOperation: { operationId: restartInFlight.operationId, kind: "openclaw_upgrade" },
        nextActions: ["observe_operation"],
      });
    }
    if (restartInFlight) {
      const { operationId, queueId, promise } = restartInFlight;
      restartRequiredState.adoptPersistedFlag?.();
      const currentReasonRev = restartRequiredState.getReasonRevision?.() ?? 0;
      const attachRes = intentStoreReadable
        ? restartIntentStore.attachAliasToCommitted({
            operationId,
            reasonRevision: currentReasonRev,
            alias,
            checkCoverage: true,
          })
        : null;
      if (attachRes && !attachRes.ok) {
        if (attachRes.code === "restart_in_progress_uncovered") {
          return sendRestartProblem(res, {
            status: 409,
            code: "restart_in_progress_uncovered",
            title: "Restart in progress does not cover newer changes",
            detail:
              "A gateway restart is already in progress for earlier changes and will not include newer edits; wait for it to finish and retry.",
            hint: "Observe the running restart on GET /api/restart-status, then request another restart once it finishes.",
            recovery: "wait_then_retry",
            sideEffects: "none",
            context: {
              operationId,
              ...(queueId ? { queueId } : {}),
            },
          });
        }
        if (attachRes.code === "restart_alias_limit_reached") {
          return sendRestartProblem(res, {
            status: 429,
            code: "restart_alias_limit_reached",
            title: "Too many idempotent callers attached",
            detail: "The active gateway restart already tracks the maximum number of idempotent caller handles.",
            hint: "Reuse an existing Idempotency-Key or wait for the current restart to settle before retrying.",
            recovery: "retry_later",
            sideEffects: "none",
          });
        }
      }
      if (wantsAsync) {
        return res.status(202).json({
          ok: true,
          status: "running",
          restartStatus: "running",
          attached: true,
          operationId,
          ...(queueId ? { queueId, requestUrl: buildRequestUrl(queueId) } : {}),
          pollUrl: "/api/restart-status",
          streamUrl: buildStreamUrl(operationId),
        });
      }
      try {
        await promise;
        const snapshot = await restartRequiredState.getSnapshot();
        return res.json({
          ok: true,
          status: "succeeded",
          attached: true,
          operationId,
          restartRequired: snapshot.restartRequired,
        });
      } catch (err) {
        const blocked = err?.blocked === true;
        return res.status(blocked ? err.statusCode || 409 : 500).json({
          ok: false,
          attached: true,
          operationId,
          ...(blocked ? blockedRestartBody(err) : restartFailureBody(err)),
        });
      }
    }

    // Abort any provisional checking phase and wait for any active preparation
    // writer to exit before acquiring the lifecycle lock for the override.
    await restartScheduler.abortProvisional({ waitForWriters: true });

    const baseUrl = (() => {
      try {
        return typeof getBaseUrl === "function" ? String(getBaseUrl(req) || "") : "";
      } catch {
        return "";
      }
    })();
    const started = startGatewayRestart({
      baseUrl,
      actor: describeActor(req),
      source: attribution.source,
      reason: input.reason,
      principal: attribution.principal,
      reportedClient: attribution.reportedClient,
      trigger: input.force ? "force" : "immediate",
      requestedBy: attribution.requestedBy,
      executedBy: attribution.executedBy,
      force: input.force,
      alias,
      skipIntentCommit: !intentStoreReadable,
      skipIntentSettle: !intentStoreReadable,
    });
    if (started.refusal) return res.status(started.refusal.statusCode).json(started.refusal.body);
    const { operationId, queueId, promise } = started;

    if (wantsAsync) {
      return res.status(202).json({
        ok: true,
        status: "started",
        restartStatus: "started",
        operationId,
        ...(queueId ? { queueId, requestUrl: buildRequestUrl(queueId) } : {}),
        pollUrl: "/api/restart-status",
        streamUrl: buildStreamUrl(operationId),
      });
    }
    try {
      await promise;
      const snapshot = await restartRequiredState.getSnapshot();
      res.json({
        ok: true,
        status: "succeeded",
        operationId,
        restartRequired: snapshot.restartRequired,
      });
    } catch (err) {
      const blocked = err?.blocked === true;
      res.status(blocked ? err.statusCode || 409 : 500).json({
        ok: false,
        operationId,
        ...(blocked ? blockedRestartBody(err) : restartFailureBody(err)),
        evidence:
          lastRestartEvidence?.operationId === operationId
            ? lastRestartEvidence.redactedTail
            : undefined,
      });
    }
  }));

  // "Restart now": cuts an active routine restart's drain short (expedite).
  app.post("/api/gateway/restart/expedite", (req, res) => {
    const operationId = String(req.body?.operationId || "");
    if (!restartInFlight || !operationId || restartInFlight.operationId !== operationId) {
      return res.status(409).json({
        ok: false,
        code: "no_matching_restart",
        error: "That restart is no longer running.",
      });
    }
    expediteRequestedFor = operationId;
    console.log(formatRestartLogLine(operationId, "expedite", { requested: true, actor: describeActor(req) }));
    return res.json({ ok: true, operationId });
  });

  // "Restart at <time>": one pending timed schedule (supersedes waiting idle/at).
  app.post("/api/gateway/restart/schedule", (req, res) => {
    if (req.alphaclawIdentity?.role === "member" && !isAgentActor(req)) {
      return res.status(403).json({
        ok: false,
        code: "admin_required",
        error: "Only an admin can schedule a gateway restart.",
      });
    }
    if (!isOnboarded()) {
      return res.status(400).json({ ok: false, error: "Not onboarded" });
    }
    try {
      restartIntentStore.ensureLoaded();
    } catch (err) {
      if (sendIfConfigUnreadable(res, err)) return;
      return res.status(503).json({ ok: false, code: "config_unreadable", error: err.message });
    }
    reconcilePendingSettlements();
    const attribution = deriveRestartAttribution(req, { trigger: "scheduled" });
    const result = restartScheduler.schedule({ at: req.body?.at, requestedBy: attribution.requestedBy });
    if (!result.ok) {
      return res.status(result.status || 409).json({
        ok: false,
        code: result.code,
        error: result.error || "Could not schedule restart.",
        ...(result.operationId ? { operationId: result.operationId } : {}),
      });
    }
    if (result.intent?.queueId) {
      res.setHeader("X-AlphaClaw-Restart-Queue-Id", result.intent.queueId);
    }
    return res.json({ ok: true, schedule: result.schedule });
  });

  // Conditional cancel of queued idle or scheduled timed restart (pre-commit only).
  app.delete("/api/gateway/restart/schedule", (req, res) => {
    if (req.alphaclawIdentity?.role === "member" && !isAgentActor(req)) {
      return sendRestartProblem(res, {
        status: 403,
        code: "admin_required",
        title: "Admin access required",
        detail: "Only an admin can cancel a queued or scheduled gateway restart.",
        hint: "Ask an admin to cancel the restart.",
        recovery: "ask_human_admin",
        sideEffects: "none",
      });
    }
    try {
      restartIntentStore.ensureLoaded();
    } catch (err) {
      if (sendIfConfigUnreadable(res, err)) return;
      return sendRestartProblem(res, {
        status: 503,
        code: "config_unreadable",
        title: "Restart state unreadable",
        detail: err.message,
        hint: "Inspect alphaclaw-restart-intent.json and check Doctor.",
        recovery: "repair_state_file",
        sideEffects: "none",
      });
    }
    reconcilePendingSettlements();
    const queueId = req.query?.queueId ? String(req.query.queueId).trim() : null;
    const result = restartScheduler.cancel({ queueId });
    if (!result.ok) {
      return sendRestartProblem(res, {
        status: result.status || 409,
        code: result.code || "restart_cancel_refused",
        title:
          result.code === "restart_already_starting"
            ? "Restart already starting"
            : result.code === "queue_id_mismatch" || result.code === "queue_id_required"
              ? "Queued restart changed"
              : "Restart request not found",
        detail:
          result.code === "restart_already_starting"
            ? "The queued gateway restart has already committed and started; it can no longer be cancelled."
            : result.code === "queue_id_required"
              ? "Cancelling a queued idle restart requires passing its current queueId query parameter."
              : result.code === "queue_id_mismatch"
                ? "The active queued restart has a different queueId than the one you tried to cancel."
                : "No matching queued restart was found to cancel.",
        hint:
          result.code === "restart_already_starting"
            ? "Observe the active restart on GET /api/restart-status."
            : "Refresh GET /api/restart-status to inspect the current queued restart.",
        recovery: "inspect_status",
        sideEffects: "none",
        context: {
          ...(result.operationId ? { operationId: result.operationId } : {}),
          ...(result.queueId ? { queueId: result.queueId } : {}),
          ...(result.currentQueueId ? { currentQueueId: result.currentQueueId } : {}),
        },
      });
    }
    return res.json({
      ok: true,
      status: "cancelled",
      restartStatus: "cancelled",
      cancelled: result.cancelled,
      queueId: result.queueId || null,
      schedule: null,
    });
  });

  // Retry upgrade: stop the gateway, run doctor --fix with it down, re-apply
  // AlphaClaw's settings exactly like a boot, relaunch. Admin + dangerous
  // tier; async only (202 + the operation stream). Busy is a 409 — never
  // queued, never attached. "Confirm the workspace moved" is the same
  // operation with doctor --fix --force (startUpgradeOperation below).
  const startUpgradeOperation = ({ req, res, readEligibility, confirmWorkspaceMove = false }) => {
    if (!isOnboarded()) {
      return res.status(400).json({ ok: false, error: "Not onboarded" });
    }
    if (typeof runDoctorFix !== "function" || typeof convergeAfterDoctor !== "function" || !managedDir) {
      return res.status(503).json({ ok: false, code: "unavailable", error: "Retry upgrade isn't available on this server." });
    }
    const busy = (activeOperation) =>
      res.status(409).json({
        ok: false,
        code: "operation_in_progress",
        error: `${kOperationBadgeLabels[activeOperation?.kind] || "Another gateway operation"} is in progress.`,
        hint: "Wait for it to finish, then retry the upgrade.",
        activeOperation: activeOperation || null,
        nextActions: ["observe_operation"],
      });
    if (restartInFlight) {
      return busy({
        operationId: restartInFlight.operationId,
        kind: restartInFlight.kind === "upgrade" ? "openclaw_upgrade" : "restart",
      });
    }
    const blocker = readRestartBlocker({ preLock: true });
    const lockActive = gatewayLifecycleLock?.getActiveOperation?.() || null;
    const watchdogStatus = watchdog?.getStatus?.();
    if (blocker?.code !== "booting" && blocker?.code !== "required_plugins_hold" &&
        (lockActive || watchdogStatus?.replacementPending || watchdogStatus?.recoveryPending || watchdogStatus?.operationInProgress)) {
      return busy(lockActive ? { kind: lockActive.kind } : { kind: "repair" });
    }
    if (blocker) {
      return res.status(blocker.statusCode).json({ ok: false, code: blocker.code, error: blocker.error, hint: blocker.hint, ...(blocker.details || {}) });
    }
    const installedVersion = getInstalledOpenclawVersion() || null;
    const failureKey = installedVersion
      ? buildFailureKey({ openclawDir: OPENCLAW_DIR, installedVersion, alphaclawVersion, fsModule: fs })
      : null;
    const eligibility = readEligibility({
      record: readMigrationRecord({ managedDir, fsModule: fs }),
      installedVersion,
      currentKey: failureKey,
    });
    if (!eligibility.ok) {
      const { ok, ...refusal } = eligibility;
      return res.status(409).json({ ok: false, ...refusal });
    }
    let disk = null;
    try {
      disk = checkUpgradeDisk();
    } catch {}
    if (disk?.verdict === "refuse") {
      return res.status(409).json({ ok: false, code: "insufficient_disk", error: disk.sentences[0] });
    }
    restartRequiredState.markRestartInProgress();
    let doctorTimeoutMs = kOpenclawBootMigrationTimeoutMs;
    try {
      doctorTimeoutMs = resolveDoctorTimeoutMs(kOpenclawBootMigrationTimeoutMs) ?? kOpenclawBootMigrationTimeoutMs;
    } catch {}
    const begin =
      typeof restartRequiredState.beginRestart === "function"
        ? restartRequiredState.beginRestart({
            kind: "openclaw_upgrade",
            budgetMs: doctorTimeoutMs + kOpenclawBootMigrationLeaseMarginMs,
          })
        : { operationId: null };
    const operationId = begin.operationId;
    operationEvents?.createOperation({ type: "openclaw_upgrade", operationId });
    const baseUrl = (() => {
      try {
        return typeof getBaseUrl === "function" ? String(getBaseUrl(req) || "") : "";
      } catch {
        return "";
      }
    })();
    if (confirmWorkspaceMove) {
      console.log(
        `[alphaclaw] workspace move confirmed by ${describeActor(req)}: ${eligibility.workspaceMove.from} -> ${eligibility.workspaceMove.to}; running openclaw doctor --fix --force --yes with the gateway stopped`,
      );
    }
    const promise = runRestartOperation({
      operationId,
      baseUrl,
      kind: "upgrade",
      failureKey,
      actor: describeActor(req),
      doctorTimeoutMs,
      confirmWorkspaceMove,
    });
    restartInFlight = { operationId, promise, kind: "upgrade" };
    const clearInFlight = () => {
      if (restartInFlight?.promise === promise) restartInFlight = null;
    };
    promise.then(clearInFlight, clearInFlight);
    return res.status(202).json({ ok: true, operationId, kind: "openclaw_upgrade" });
  };

  app.post("/api/openclaw/boot-migration/retry", requireAdmin, wrapAsync(async (req, res) =>
    startUpgradeOperation({
      req,
      res,
      readEligibility: (inputs) => readRetryEligibility({ ...inputs, confirmUnchanged: req.body?.confirmUnchanged === true }),
    })));

  // "Confirm the workspace moved": OpenClaw's workspace-alias check stopped
  // the upgrade and only an operator may confirm the move (doctor --fix
  // --force). Human-only: the manifest denies it to the agent and the route
  // refuses an agent actor itself. The body repeats the paths the operator
  // saw; a different move is refused (workspace_move_changed).
  app.post("/api/openclaw/boot-migration/confirm-workspace-move", requireAdmin, wrapAsync(async (req, res) => {
    if (req.alphaclawActor?.type === "agent") {
      return res.status(403).json({
        ok: false,
        error: "Operator session required",
        code: "denied",
        hint: "Only a person may confirm that the workspace folder moved.",
      });
    }
    return startUpgradeOperation({
      req,
      res,
      confirmWorkspaceMove: true,
      readEligibility: (inputs) =>
        readWorkspaceMoveEligibility({
          ...inputs,
          confirmed: { from: String(req.body?.from || ""), to: String(req.body?.to || "") },
        }),
    });
  }));

  return { envRoutes, requestGatewayRestart, restartScheduler, restartIntentStore };
};

module.exports = { registerSystemRoutes, kOperationBadgeLabels };
