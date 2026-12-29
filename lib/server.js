const { createGatewayMutationPolicy, GatewayMutationBlockedError } = require("./server/gateway-mutation-policy");
const express = require("express");
const compression = require("compression");
const { shouldCompress } = require("./server/compression-filter");
const { apiRouteMissHandler } = require("./server/api-route-miss");
const http = require("http");
const { EventEmitter } = require("events");
// http-proxy-3: maintained, API-compatible rewrite of node-http-proxy
// (unmaintained since 2018 with documented socket-leak classes). Pinned exact.
const httpProxy = require("http-proxy-3");
const { createTeamPresence } = require("./server/team/presence");
const os = require("os");
const path = require("path");
const fs = require("fs");

const constants = require("./server/constants");
const {
  initLogWriter,
  readLogTail,
  readLogTailInfo,
  flushLogWriter,
} = require("./server/log-writer");
initLogWriter({
  rootDir: constants.kRootDir,
  maxBytes: constants.kLogMaxBytes,
});
const {
  parseJsonFromNoisyOutput,
  normalizeOnboardingModels,
  resolveModelProvider,
  resolveGithubRepoUrl,
  createPkcePair,
  parseCodexAuthorizationInput,
  getCodexAccountId,
  getBaseUrl,
  getApiEnableUrl,
  readGoogleCredentials,
  getClientKey,
} = require("./server/helpers");
const {
  initWebhooksDb,
  closeWebhooksDb,
  insertRequest,
  hasAcceptedRequest,
  getRequests,
  hasReplayKey,
  recordReplayKey,
  deleteReplayKeysByHook,
  clearOauthCallbackConfirmation,
  countAuthMethods,
  summarizeHookDeliveries,
  getRequestById,
  getHookSummaries,
  deleteRequestsByHook,
  createOauthCallback,
  getOauthCallbackByHook,
  getOauthCallbackById,
  rotateOauthCallback,
  deleteOauthCallback,
  markOauthCallbackUsed,
} = require("./server/db/webhooks");
const {
  initWatchdogDb,
  closeWatchdogDb,
  insertWatchdogEvent,
  getRecentEvents,
} = require("./server/db/watchdog");
const watchdogDb = require("./server/db/watchdog");
const {
  createWatchdogIncidentTracker,
} = require("./server/watchdog-incidents");
const { getSystemResources, readCgroupOomKillCount } = require("./server/system-resources");
const { resolveGatewayMemoryTarget, withGatewayMemoryDetails } = require("./server/gateway-memory/resources");
const { kContainerPressureFileName } = require("./server/gateway-memory/container-restart-record");
const {
  initUsageDb,
  closeUsageDb,
  readDailySummary,
  getSessionsList,
  getSessionDetail,
  getSessionTimeSeries,
  getSessionUsageByKeyPattern,
  getTelegramSessionKeysAfterId,
} = require("./server/db/usage");
const topicRegistry = require("./server/topic-registry");
const { createTopicDiscoveryService } = require("./server/topic-discovery");
const { readTopicNameCache } = require("./server/topic-name-cache");
const { resolveAccountIdForGroup } = require("./server/telegram-workspace");
const { parseTelegramSessionKey } = require("./server/utils/session-keys");
const {
  initDoctorDb,
  closeDoctorDb,
  listDoctorRuns,
  listDoctorRunSummaries,
  listDoctorCards,
  getInitialWorkspaceBaseline,
  setInitialWorkspaceBaseline,
  createDoctorRun,
  completeDoctorRun,
  insertDoctorCards,
  getDoctorRun,
  getDoctorRunManifest,
  getLatestCompletedRunSummary,
  getDoctorCardsByRunId,
  getDoctorCard,
  updateDoctorCardStatus,
  startDoctorCardFix,
  cancelDoctorCardFix,
} = require("./server/db/doctor");
const chatRunsStore = require("./server/db/chat-runs");
const { initChatRunsDb } = chatRunsStore;
const {
  initAuthDb,
  closeAuthDb,
  createLoginThrottleStore,
  getAuthDb,
} = require("./server/db/auth");
const { createMembersStore } = require("./server/db/auth/members");
const { createWebhookMiddleware } = require("./server/webhook-middleware");
const { createKnownHookChecker, listWebhooks } = require("./server/webhooks");
const {
  readEnvFile,
  readEnvFileStrict,
  writeEnvFile,
  updateEnvFile,
  reloadEnv,
  startEnvWatcher,
  stopEnvWatcher,
} = require("./server/env");
const {
  wrapRawNotifierWithPolicy,
} = require("./server/notification-policy");
const {
  gatewayEnv,
  gatewayLaunchEnv,
  getGatewayLaunchedEnv,
  getGatewayPort,
  getGatewayUrl,
  isOnboarded,
  isGatewayRunning,
  probeGatewayTcp,
  setGatewayTcpTransitionHandler,
  startGateway,
  restartGateway: restartGatewayWithReload,
  stopGatewayForShutdown,
  ensureGatewayProxyConfig,
  syncChannelConfig,
  getChannelStatus,
  launchGatewayProcess,
  // v0.9.75 relaunch/identity seams the watchdog drives (see createWatchdog).
  requestGatewayLaunch,
  resolveServingIdentity,
  getLaunchGeneration,
  getManagedGatewayGeneration,
  computeCurrentLaunchInputsHash,
  inspectGatewayPresence,
  checkGracefulAskEligibility,
  prepareGatewayLaunch,
  getBoxLock,
  isManagedLaunchCurrent,
  setGatewayExitHandler,
  setGatewayLaunchHandler,
  setGatewayRestartRequestedHandler,
  reportOpenclawPackageHold,
  setGatewayPrelaunchHookHandler,
  killManagedGatewayChildNow,
} = require("./server/gateway");
// /proc start ticks (pid-reuse guard) + exit-1 ownership-conflict classifier.
const lockContention = require("./server/openclaw-lock-contention");
const { createCommands } = require("./server/commands");
const { createAuthProfiles } = require("./server/auth-profiles");
const { createLoginThrottle } = require("./server/login-throttle");
const { resolveLoginClientIp } = require("./server/login-client-ip");
const { setupUiSecurityHeaders } = require("./server/setup-ui-headers");
const { createOpenclawVersionService } = require("./server/openclaw-version");
const { createIsProxiedPath } = require("./server/routes/proxy");
const { createAlphaclawVersionService } = require("./server/alphaclaw-version");
const { classifyBootCause, consumeShutdownRecord, writeShutdownRecord } = require("./server/box-status/boot-cause");
const {
  createRestartRequiredState,
} = require("./server/restart-required-state");
const {
  createRestartRequiredLaunchClear,
} = require("./server/restart-required-launch-clear");
const {
  ensureOpenclawRuntimeArtifacts,
  resolveSetupUiUrl,
  syncBootstrapPromptFiles,
} = require("./server/onboarding/workspace");
const {
  cleanupStaleImportTempDirs,
} = require("./server/onboarding/import/import-temp");
const {
  migrateManagedInternalFiles,
} = require("./server/internal-files-migration");
const { installGogCliSkill } = require("./server/gog-skill");
const { createTelegramApi } = require("./server/telegram-api");
const { createDiscordApi } = require("./server/discord-api");
const { createSlackApi } = require("./server/slack-api");
const {
  createWatchdogNotifier,
  resolveTelegramBotToken,
} = require("./server/watchdog-notify");
const { createUpgradeNotifier } = require("./server/upgrade-notifier");
const { createPublicDiskFullNotice } = require("./server/disk-full");
const { sweepAbandonedSnapshotCopies, trackSnapshotCopiesOfRun } = require("./server/openclaw-snapshot-sweep");
const { sweepRetainedCopies } = require("./server/copy-retention");
const { createTerminalErrorHandler } = require("./server/terminal-error-handler");
const { createNotifyOutbox } = require("./server/notify-outbox");
const { createOperatorsStore } = require("./server/operators-store");
const { createFeatureGates } = require("./server/openclaw-feature-gates");
const { createRunStream } = require("./server/openclaw-run-stream");
const {
  createWatchdog,
  createGatewayPrelaunchHookHandler,
} = require("./server/watchdog");
const {
  createOpenclawCapabilities,
} = require("./server/openclaw-capabilities");
const {
  createGatewayLifecycleLock,
} = require("./server/gateway-lifecycle-lock");
const { createOpenclawRuntime } = require("./server/openclaw-runtime");
const { createDoctorProgressReader } = require("./server/doctor-progress");
const { evaluateCapturePreflight } = require("./server/openclaw-capture-preflight");
const { evaluateUpgradeDiskCheck } = require("./server/upgrade-disk-check");
const { createDoctorTimeoutResolver, resolveDoctorLintTimeoutMs } = require("./server/doctor-budget");
const { runBootMigration } = require("./server/openclaw-boot-migration");
const {
  relocateOpenclawArchiveReadCache,
  isStreamingArchivePin,
} = require("./server/openclaw-archive-read-cache");
const { deliverRetirementNotice, isRetiredChannelStripe } = require("./server/openclaw-channel-retirement");
const { createServerPidfile } = require("./server/server-pidfile");
const { createWatchdogTerminalService } = require("./server/watchdog-terminal");
const {
  createClaudeCodeLocalService,
} = require("./server/claude-code-local");
const {
  createWatchdogTerminalWsBridge,
} = require("./server/watchdog-terminal-ws");
const { createDoctorService } = require("./server/doctor/service");
const { findSignalCollisions } = require("./server/node-options-signal-flags");
const { createAgentsService } = require("./server/agents/service");
const { createAsyncMutex } = require("./server/utils/async-mutex");
const { createOperationEventsService } = require("./server/operation-events");
const { createChatWsService } = require("./server/chat-ws");
const { kLogoutEvent } = require("./server/logout-sockets");
const chatProtocol = require("./server/chat/protocol");
const { classifyError: classifyChatError } = require("./server/chat/errors");
const { runOnboardedBootSequence } = require("./server/startup");
const { createBootReportWriter } = require("./server/boot-report");
const { createBootReportSteps } = require("./server/boot-report-steps");
// #76 B4: the rescue bundle's diagnose section is the SAME collector the route
// and the CLI run (one collector, three callers).
const { collectDiagnose } = require("./server/diagnose/collect");
const { renderDiagnoseMarkdown } = require("./server/diagnose/render");
const {
  collectSecretValues: collectRedactionSecrets,
  redactSecrets: redactCollectedSecrets,
} = require("./server/utils/redact");
const { getProcessBootId } = require("./server/boot-id");
const { createCronService } = require("./server/cron-service");
const { closeCronStoreDb } = require("./server/cron-store");
const {
  initializeServerRuntime,
  initializeServerDatabases,
} = require("./server/init/runtime-init");
const {
  registerServerRoutes,
} = require("./server/init/register-server-routes");
const {
  createServerLifecycle,
} = require("./server/init/server-lifecycle");
const {
  createDisposableRegistry,
} = require("./server/init/disposable-registry");
const {
  ensureUsageTrackerPluginConfig,
} = require("./server/usage-tracker-config");
const {
  ensureManagedExecDefaults,
  resolveExecApprovalsConfigPath,
  reapStrayLegacyExecApprovals,
} = require("./server/exec-defaults-config");
// Stage 3 (#76 B1.3): the persisted auto-repair pause lives beside the other
// managed-dir records; the store's managedDir is the ONE path authority.
const {
  createAutoRepairPauseStore,
  kAutoRepairPauseFileName,
} = require("./server/watchdog-structural-repair");
const { createStateEra } = require("./server/openclaw-state-era");
// Issue #76 A3: the pure stderr crash classifier the watchdog consults at
// the head of every unexpected-exit handler.
const { classifyGatewayCrash } = require("./server/gateway-crash-cause");
const {
  ensureOpenclawStartupEnv,
} = require("./server/openclaw-runtime-env");
const {
  isOpenAiCompatApiEnabled,
  readTeamSettings,
  readTeamSettingsStrict,
  readOpenclawMedicEnabled,
  readWatchdogOverseerEnabled,
  updateWatchdogOverseerEnabled,
  readWatchdogMemorySettings,
  updateWatchdogMemorySettings,
} = require("./server/alphaclaw-config");
const { createWatchdogOverseer } = require("./server/watchdog-overseer");
const { createGatewayMedic } = require("./server/gateway-medic");
const { createDoctorGuard } = require("./server/doctor-guard");
const { createDoctorFixRunner } = require("./server/doctor-fix-runner");
const { createFrontierLlmClient } = require("./server/llm-client");

const { PORT, kTrustProxyHops, SETUP_API_PREFIXES } = constants;

const { registerDisposable, disposeAll } = createDisposableRegistry();

initializeServerRuntime({
  fs,
  constants,
  ensureOpenclawStartupEnv,
  startEnvWatcher,
  cleanupStaleImportTempDirs,
  migrateManagedInternalFiles,
});
registerDisposable("envWatcher", () => stopEnvWatcher());
const { mainThreadStall, noteRequestStep } = require("./server/main-thread-stall");
mainThreadStall.start();
registerDisposable("mainThreadStall", () => mainThreadStall.stop());

const isKnownHook = createKnownHookChecker({
  listHookNames: () => listWebhooks({ fs, constants }).map((hook) => hook.name),
});
// One edge decision for every /hooks delivery (GST-2134). Its notices and
// request-log writes run at request time, after the databases and the
// notifier below exist.
const hookIngress = require("./server/hook-ingress").createHookIngress({
  openclawDir: constants.OPENCLAW_DIR,
  rootDir: constants.kRootDir,
  readOpenclawConfig: () =>
    require("./server/openclaw-config").readOpenclawConfig({ openclawDir: constants.OPENCLAW_DIR, fallback: null }),
  getLaunchEnv: () => getGatewayLaunchedEnv(),
  insertRequest,
  isKnownHook,
  hasAcceptedRequest,
  hasReplayKey,
  recordReplayKey,
  deleteReplayKeysByHook,
  clearAliasConfirmation: clearOauthCallbackConfirmation,
  countAuthMethods,
  listHookNames: () => listWebhooks({ fs, constants }).map((hook) => hook.name),
  getHookSources: (name) => require("./server/webhooks").getWebhookRequestSources({ fs, constants, name }),
  notify: (message, opts) => upgradeNotifier.notify(message, opts),
  getSetupUrl: () => resolveSetupUrl(),
  getPageUrl: () => resolvePageUrl(),
});

const app = express();
app.set("trust proxy", kTrustProxyHops);
app.use(noteRequestStep);
// The relay's tailnet route (GST-2368) runs first: on its ingress only the
// relay's client paths exist, and in "required" mode the public port
// refuses them. Bound once the relay config is read, below.
let relayTailnetGate = null;
app.use((req, res, next) => (relayTailnetGate ? relayTailnetGate(req, res, next) : next()));
// The page only over Tailscale, when the deployment asks for it: before
// anything reads a body, a file or a session.
const tailnetPageModule = require("./server/tailnet-page");
const tailnetPage = tailnetPageModule.createTailnetPage({
  app,
  config: tailnetPageModule.readTailnetPageConfig({ publicPort: PORT }),
  notify: (message, opts) => upgradeNotifier.notify(message, opts),
  onBlockedSignIn: (req) =>
    signIns.record({ result: "blocked", ip: resolveLoginClientIp(req), browser: String(req.headers["user-agent"] || ""), actor: "" }),
});
app.use(tailnetPage.gate);
registerDisposable("tailnetPage", () => tailnetPage.stop());
app.use(compression({ filter: shouldCompress }));
app.use(setupUiSecurityHeaders);
// Required plugins (ALPHACLAW_REQUIRED_PLUGINS, deployment env only): every
// launch is refused while a named plugin is held as missing, a gateway that
// started without one is stopped, and webhooks wait until the serving gateway
// is confirmed (required-plugins-guard.js). Off when the env is unset.
const requiredPluginsGuard = (() => {
  const gatewayModule = require("./server/gateway");
  let gatewayClient = null;
  const requestGateway = (method, params, timeoutMs) => {
    gatewayClient = gatewayClient || require("./server/chat/gateway-client").createGatewayClient({
      fs,
      openclawDir: constants.OPENCLAW_DIR,
      getGatewayPort,
      WebSocketImpl: require("ws").WebSocket,
    });
    return gatewayClient.requestGateway(method, params, timeoutMs);
  };
  const withLifecycleLock = async (kind, fn) => {
    const release = await gatewayLifecycleLock.acquire(kind, { leaseMs: constants.kGatewayRestartOperationBudgetMs });
    try {
      return await fn();
    } finally {
      release();
    }
  };
  const guard = require("./server/required-plugins-guard").createRequiredPluginsGuard({
    readConfig: () =>
      require("./server/openclaw-config").readOpenclawConfig({ openclawDir: constants.OPENCLAW_DIR, fallback: null }),
    baseDir: constants.OPENCLAW_DIR,
    holdFilePath: path.join(constants.ALPHACLAW_DIR, "required-plugins-hold.json"),
    readOpenclawVersion: () => require("./server/installed-openclaw-version").readInstalledOpenclawVersion(),
    requestGateway,
    isGatewayServing: () => isGatewayRunning(),
    isGatewayReady: async () => {
      const obs = await require("./server/gateway-readiness").probeGatewayReadiness({
        url: `${getGatewayUrl()}/readyz`,
      });
      return obs.ok && obs.kind === "ready";
    },
    getGatewayGeneration: () => gatewayModule.getLaunchGeneration(),
    getGatewayBootStartedAt: (generation) => gatewayModule.getManagedLaunchStartedAt(generation),
    stopGatewayForHold: ({ ids, message }) =>
      withLifecycleLock("required_plugins_hold", async () => {
        watchdog.onRequiredPluginsHold({ ids, message });
        await gatewayModule.stopGatewayLadder({ allowGracefulRestart: false, askGraceMs: 0 });
      }),
    runProbe: () => withLifecycleLock("required_plugins_probe", () => gatewayModule.runGatewayPluginProbe()),
    relaunch: ({ reason }) =>
      withLifecycleLock("restart", () =>
        gatewayMutationPolicy.restart({
          hold: null,
          restartGateway: (options) => restartGatewayWithReload(reloadEnv, options),
          options: { source: "required_plugins", reason },
        }),
      ),
    notify: (message, opts) => upgradeNotifier.notify(message, opts),
  });
  gatewayModule.setGatewayRequiredPluginsGate(guard.launchGate);
  gatewayModule.setGatewayListeningObserver(guard.onListening);
  gatewayModule.setGatewayPluginDiagnosticObserver(guard.onPluginDiagnostic);
  guard.start();
  return guard;
})();
app.use(["/webhook", "/hooks"], requiredPluginsGuard.hookGate, hookIngress.preParseGate, express.raw({ type: "*/*", limit: "5mb" }));
app.use("/gmail-pubsub", express.raw({ type: "*/*", limit: "5mb" }));
// 20mb (was 50mb): parsing a 50MB JSON body can transiently need hundreds of
// MB — an OOM vector on the 512MB instances this app commonly runs on. With
// resource autotune active the limits scale by memory tier instead. NOTE:
// parsing runs BEFORE the route-level auth/throttle — the /v1 mount below
// rejects bearer-less requests pre-parse so unauthenticated drive-bys never
// buffer a body; a present-but-wrong bearer still parses then 401s in the
// route, where the auth throttle records the guess. Parsers are built at
// module load, so a mid-run settings change shows as pending an ALPHACLAW
// restart in the autotune ledger.
const autotuneBodyLimits = (() => {
  try {
    return require("./server/autotune").deriveBodyLimits();
  } catch {
    return null;
  }
})();
const openAiCompatJsonParser = express.json({
  limit: autotuneBodyLimits?.openAiCompat || "20mb",
});
const isOpenAiCompatApiCurrentlyEnabled = () =>
  isOpenAiCompatApiEnabled({
    fsModule: fs,
    openclawDir: constants.OPENCLAW_DIR,
  });
app.use("/v1", (req, res, next) => {
  if (!isOpenAiCompatApiCurrentlyEnabled()) {
    return res.status(404).json({ error: "Not found" });
  }
  // Every /v1 route requires a bearer (proxyOpenAiCompatRequest 401s without
  // one), and auth needs only headers — so reject header-less requests BEFORE
  // buffering up to the (machine-scaled) body limit.
  if (!/^Bearer\s+\S+/i.test(String(req.headers.authorization || ""))) {
    return res.status(401).json({ error: "Unauthorized" });
  }
  return openAiCompatJsonParser(req, res, next);
});
// Body parsing must SKIP proxied paths: a parsed request stream is already
// consumed when http-proxy pipes it, so the gateway waits forever on a body
// that never arrives (every proxied JSON POST/PUT used to hang until the
// gateway timed out). createIsProxiedPath is the single routing authority
// shared with routes/proxy.js. Proxied bodies get their own streamed-bytes
// cap there instead of this parser's limit.
const isProxiedPath = createIsProxiedPath(constants.SETUP_API_PREFIXES);
const localJsonParser = express.json({
  limit: autotuneBodyLimits?.local || "5mb",
});
// The secret drop's Save (routes/secret-drop.js) reads its own form body with
// its own cap, so a value never meets this parser or its error path.
app.use((req, res, next) => {
  if (isProxiedPath(req) || req.path.startsWith("/secret/")) return next();
  return localJsonParser(req, res, next);
});

// Env-tunable so operators with slow gateways can raise it — and so the e2e
// suite can prove the hung-gateway 504 path without waiting out 30 seconds.
const kProxyTimeoutMs =
  Number.parseInt(process.env.ALPHACLAW_PROXY_TIMEOUT_MS || "", 10) || 30000;
const proxy = httpProxy.createProxyServer({
  target: getGatewayUrl(),
  ws: true,
  changeOrigin: true,
  // Fail fast on a hung gateway instead of dangling the request forever.
  proxyTimeout: kProxyTimeoutMs,
});
// http-proxy-3 arms proxyTimeout as an IDLE timeout on the gateway socket for
// the whole exchange, so a legitimately slow streaming response (>30s between
// bytes) would be destroyed mid-stream. The timeout's only clean-504 window
// is before headers arrive anyway — once the gateway responds, relax the idle
// bound to 15 minutes: generous enough for slow streams, still reaps zombie
// connections whose peer stopped reading forever.
// Known limitation: http-proxy-3 skips the proxyReq event for requests
// carrying an Expect header (e.g. curl's automatic 100-continue on large
// uploads), so those keep the strict 30s idle bound for their whole exchange.
const kProxyPostHeaderIdleMs = 15 * 60 * 1000;
proxy.on("proxyReq", (proxyReq, req) => {
  // http-proxy-3's timeout handler destroys proxyReq with NO error, so the
  // error handler below would see ECONNRESET and report 502 — mark the
  // request so a genuine gateway timeout still surfaces as 504.
  proxyReq.on("timeout", () => {
    if (req) req.__gatewayTimedOut = true;
  });
  proxyReq.on("response", () => proxyReq.setTimeout(kProxyPostHeaderIdleMs));
});
// Identity handling for gateway-bound traffic (4.3) lives in ONE layer:
// routes/proxy.js forwardToGateway (HTTP) and watchdog-terminal-ws (WS
// upgrades) sanitize inbound identity/forwarded-evidence headers and inject
// the VERIFIED member identity via lib/server/proxy-identity.js.
const teamPresence = createTeamPresence();
// Roster-change hook filled in once the team gateway-config service exists.
const teamHooks = { onMemberRosterChanged: async () => {} };
proxy.on("error", (err, req, res) => {
  // `res` is a ServerResponse for HTTP requests but a raw net.Socket for
  // failed WS upgrades — and for HTTP it may already have flushed headers.
  // writeHead in either state throws from inside an EventEmitter handler,
  // which (with no uncaughtException handler) kills the whole process.
  if (!res) return;
  if (typeof res.writeHead !== "function") {
    // WS upgrade socket: destroy it or it leaks an FD per retry.
    try {
      res.destroy();
    } catch {}
    return;
  }
  if (res.headersSent || res.writableEnded) {
    try {
      res.destroy();
    } catch {}
    return;
  }
  const status =
    err?.code === "ETIMEDOUT" || req?.__gatewayTimedOut ? 504 : 502;
  try {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        error: status === 504 ? "Gateway timed out" : "Gateway unavailable",
      }),
    );
  } catch {
    try {
      res.destroy();
    } catch {}
  }
});

const authProfiles = createAuthProfiles();
const readOpenclawHold = () =>
  require("./server/openclaw-package-override").readRefusedPackageUpgradeHold({ managedDir: constants.kOpenclawManagedDir });
const { shellCmd, execFileCmd, clawCmd, clawCmdWithRetry, gogCmd } =
  createCommands({
    gatewayEnv,
    readOpenclawHold,
  });
// Shared across channel mutations, Envars writes, and Telegram group policy
// mutations so concurrent saves never race or interleave read-modify-write
// sequences on .env and openclaw.json. Lock order is always:
//   gatewayLifecycleLock -> boxLock -> configMutationLock -> single file lock
const configMutationLock = createAsyncMutex();
const agentsService = createAgentsService({
  fs,
  OPENCLAW_DIR: constants.OPENCLAW_DIR,
  readEnvFile,
  readEnvFileStrict,
  writeEnvFile,
  updateEnvFile,
  mutationLock: configMutationLock,
  reloadEnv,
  // Channel create/delete/WhatsApp flows restart the gateway from service
  // code; serialize them through the shared lifecycle lock so they can never
  // interleave with a route restart, repair, or boot. (User paths queue.)
  restartGateway: async (attribution = {}) => {
    // A caller that streams progress (the channel-add operation) gets the
    // cold start's own steps, and is told when it queues behind another
    // gateway operation instead of looking stalled.
    const onStep = typeof attribution.onStep === "function" ? attribution.onStep : null;
    const queued = !!onStep && !!gatewayLifecycleLock.getActiveOperation?.();
    if (queued) onStep({ step: "waiting_for_lock", status: "running" });
    // Restart-class lease: the operation budget (which tracks the
    // configurable ready wait), not the fixed default — see constants.js.
    const release = await gatewayLifecycleLock.acquire("restart", {
      leaseMs: constants.kGatewayRestartOperationBudgetMs,
    });
    if (queued) onStep({ step: "waiting_for_lock", status: "done" });
    try {
      try {
        return await gatewayMutationPolicy.restart({
          hold: release,
          restartGateway: (options) => restartGatewayWithReload(reloadEnv, options),
          options: {
            source: attribution.source,
            reason: attribution.reason,
            restartIntent: "routine",
            ...(attribution.principal ? { principal: attribution.principal } : {}),
            ...(attribution.reportedClient ? { reportedClient: attribution.reportedClient } : {}),
            ...(attribution.trigger ? { trigger: attribution.trigger } : {}),
            ...(attribution.requestedBy ? { requestedBy: attribution.requestedBy } : {}),
            ...(attribution.executedBy ? { executedBy: attribution.executedBy } : {}),
            ...(onStep ? { onStep } : {}),
          },
        });
      } catch (error) {
        restartRequiredState.markRequired("channel_restart_deferred");
        throw error;
      }
    } finally {
      release();
    }
  },
  clawCmd,
  gatewayEnv,
});
const signIns = require("./server/db/auth/sign-ins").createSignInsStore({ getDb: getAuthDb });
const loginThrottleStore = createLoginThrottleStore();
// The sign-in limiter keys its per-IP block on resolveLoginClientIp, which
// honours X-Forwarded-For only from a loopback or private proxy hop; every
// other scope keeps getClientKey (req.ip).
const loginThrottle = {
  ...createLoginThrottle({ store: loginThrottleStore }),
  getClientKey: (req) => resolveLoginClientIp(req),
};
const openAiCompatApiThrottle = {
  ...createLoginThrottle({
    store: loginThrottleStore,
    scope: "openai-compat-api",
    windowMs: constants.kOpenAiCompatApiRateWindowMs,
    maxAttempts: constants.kOpenAiCompatApiRateMaxAttempts,
    baseLockMs: constants.kOpenAiCompatApiRateBaseLockMs,
    maxLockMs: constants.kOpenAiCompatApiRateMaxLockMs,
    globalWindowMs: constants.kOpenAiCompatApiRateGlobalWindowMs,
    globalMaxAttempts: constants.kOpenAiCompatApiRateGlobalMaxAttempts,
    globalBaseLockMs: constants.kOpenAiCompatApiRateGlobalBaseLockMs,
    globalMaxLockMs: constants.kOpenAiCompatApiRateGlobalMaxLockMs,
    stateTtlMs: constants.kOpenAiCompatApiRateStateTtlMs,
  }),
  getClientKey,
};
// Separate scope from the login buckets (F2): agent-bearer failures must
// never lock a human out of the dashboard. Reuses the openai-compat rate
// knobs — same "automated caller" shape.
const agentAdminThrottle = {
  ...createLoginThrottle({
    store: loginThrottleStore,
    scope: "agent-admin",
    windowMs: constants.kOpenAiCompatApiRateWindowMs,
    maxAttempts: constants.kOpenAiCompatApiRateMaxAttempts,
    baseLockMs: constants.kOpenAiCompatApiRateBaseLockMs,
    maxLockMs: constants.kOpenAiCompatApiRateMaxLockMs,
    globalWindowMs: constants.kOpenAiCompatApiRateGlobalWindowMs,
    globalMaxAttempts: constants.kOpenAiCompatApiRateGlobalMaxAttempts,
    globalBaseLockMs: constants.kOpenAiCompatApiRateGlobalBaseLockMs,
    globalMaxLockMs: constants.kOpenAiCompatApiRateGlobalMaxLockMs,
    stateTtlMs: constants.kOpenAiCompatApiRateStateTtlMs,
  }),
  getClientKey,
};
const resolveSetupUrl = () =>
  resolveSetupUiUrl(
    process.env.ALPHACLAW_SETUP_URL ||
      process.env.ALPHACLAW_BASE_URL ||
      process.env.RENDER_EXTERNAL_URL ||
      process.env.URL,
  );
// Where a person opens the page: its Tailscale address when it opens only
// there. Links people open use this; addresses outside services call back
// (webhooks, OAuth redirects, the relay) stay resolveSetupUrl.
const resolvePageUrl = () => tailnetPage.pageUrl || resolveSetupUrl();
const restartGateway = (options) => restartGatewayWithReload(reloadEnv, options);
const openclawVersionService = createOpenclawVersionService({ gatewayEnv });
// Prewarm the version cache off the event loop so the first status snapshot
// (and the model catalog) never wait on a cold `openclaw --version` spawn.
openclawVersionService.refreshOpenclawVersion().catch(() => {});
// Assigned at the bottom of this file once the HTTP server exists; the drain
// hook below late-binds to it so restart paths can drain before exiting.
let serverLifecycle = null;

const alphaclawVersionService = createAlphaclawVersionService({
  readOpenclawVersion: () => openclawVersionService.readOpenclawVersion(),
  // Every restart path (self-update, restart requests) drains through
  // the single lifecycle orchestrator instead of raw process.exit.
  drain: async () => {
    if (serverLifecycle) await serverLifecycle.drain();
    else await stopGatewayForShutdown().catch(() => {});
  },
  // Latch the lifecycle's exiting state before that drain so a signal landing
  // inside the ≤10s restart window exits immediately (already-draining fast
  // path) instead of starting a second concurrent drain.
  markExiting: (code) => serverLifecycle?.markExiting(code),
  killGatewayNow: killManagedGatewayChildNow,
  // The next process reads this boot as an AlphaClaw restart, not an unclean exit.
  onRestart: () => writeShutdownRecord({ managedDir: constants.kOpenclawManagedDir, kind: "restart", reason: "update" }),
});
// The pinned OpenClaw this AlphaClaw runs: version facts, the state DBs'
// schema reads and "Back up now". Installed-binary spawns run with the real
// gateway env — never ambient process.env (issue #20).
const openclawRuntime = createOpenclawRuntime({
  openclawSpawnEnv: () => gatewayEnv(),
  // Back up now also copies the relay's databases and keys (relay/backup.js).
  // It also saves the hook ingress policy and secrets as one unit.
  onBackupVerified: ({ archivePath, backupsDir }) => ({
    ...(relayService.config.enabled
      ? { relay: require("./server/relay/backup").backupRelay({ paths: relayService.paths, backupsDir, archivePath }) }
      : {}),
    hookIngress: require("./server/hook-ingress/backup").backupHookIngress({
      rootDir: constants.kRootDir,
      openclawDir: constants.OPENCLAW_DIR,
      backupsDir,
      archivePath,
    }),
  }),
  // A verified backup records whether the pin's data upgrade had completed
  // (the upgrade alert's "pre-upgrade" vs "current state" label).
  readCompletedForVersion: () =>
    require("./server/openclaw-boot-migration").readCompletedForVersion({
      managedDir: constants.kOpenclawManagedDir,
    }),
});
// Issue #76 A2: the restart-op record and every verified relaunch name the
// state DBs' PRAGMA user_version at REQUEST time — never on the status tick.
const readStateDbVersions = async () => openclawRuntime.readStateDbVersions();
// Issue #76 A3: the facts that corroborate a stderr-suggested crash cause
// INDEPENDENTLY of stderr — per-DB PRAGMA user_version through the tracked
// read-only handle + the installed tree's supported schema (one
// describeStateDbSchema read), whether the install diverged from the pin, and whether a
// legacy exec-approvals file exists on a sqlite-era box (issue #23's
// existence-fatal shape; null when the era is indeterminate). Late-bound like
// readStateDbVersions; called only from the watchdog's post-crash
// setImmediate, never on a status tick.
const readCrashFacts = async () => {
  const schema = await openclawRuntime.describeStateDbSchema();
  const userVersionsByPath = {};
  for (const entry of Array.isArray(schema?.stateDb) ? schema.stateDb : []) {
    if (entry?.path && Number.isInteger(entry.userVersion)) {
      userVersionsByPath[entry.path] = entry.userVersion;
    }
  }
  const legacyExecApprovalsPresent = fs.existsSync(
    resolveExecApprovalsConfigPath({ openclawDir: constants.OPENCLAW_DIR }),
  );
  return {
    userVersionsByPath,
    supportedSchema: schema?.supportedSchema ?? null,
    installedDiverged: openclawRuntime.getInfo().installedDiverged === true,
    legacyExecApprovalsPresent,
  };
};
const restartRequiredState = createRestartRequiredState({
  isGatewayRunning,
  readStateDbVersions,
  // #76 A3: a failed restart's record names the crash cause the watchdog
  // classified (in-memory read; the watchdog is constructed below and the
  // read happens at completion time).
  readLastExitCause: () => watchdogRef?.getStatus?.()?.lastExit?.cause ?? null,
});
const operationEvents = createOperationEventsService();
// Logout emits kLogoutEvent here (routes/auth.js onLogout); the terminal and
// chat socket servers close the sockets of the sessions it ended.
const authSessionEvents = new EventEmitter();
const chatWsService = createChatWsService({
  fs,
  openclawDir: constants.OPENCLAW_DIR,
  getGatewayPort,
  // Durable run outcomes (markers, cross-restart dedupe, boot reconciliation).
  // The DB opens in initializeServerDatabases below — safe: the service only
  // touches the store once browser connections arrive, and every store call
  // is wrapped best-effort (a store failure never blocks a send).
  chatRunsStore,
  insertWatchdogEvent,
  authSessionEvents,
});
registerDisposable("chatWsService", () => chatWsService.close());
const cronService = createCronService({
  clawCmd,
  OPENCLAW_DIR: constants.OPENCLAW_DIR,
  getSessionUsageByKeyPattern,
});

initializeServerDatabases({
  constants,
  initAuthDb,
  initWebhooksDb,
  initWatchdogDb,
  initUsageDb,
  initDoctorDb,
  initChatRunsDb,
});
registerDisposable("authDb", () => closeAuthDb(), { phase: "database" });
registerDisposable("webhooksDb", () => closeWebhooksDb(), { phase: "database" });
registerDisposable("watchdogDb", () => closeWatchdogDb(), { phase: "database" });
registerDisposable("usageDb", () => closeUsageDb(), { phase: "database" });
registerDisposable("doctorDb", () => closeDoctorDb(), { phase: "database" });
registerDisposable("chatRunsDb", () => chatRunsStore.closeChatRunsDb(), { phase: "database" });
registerDisposable("cronStoreDb", () => closeCronStoreDb(), { phase: "database" });
// Agent-admin confirm store (dangerous-op one-time codes). Initialized
// unconditionally like the other DBs; unused while the flag is off.
const agentAdminDb = require("./server/db/agent-admin");
agentAdminDb.initAgentAdminDb({
  rootDir: constants.kRootDir,
});
registerDisposable("agentAdminDb", () => agentAdminDb.closeAgentAdminDb(), { phase: "database" });
// Team mode (4.1/4.2): member accounts live in the auth DB; team settings in
// alphaclaw.json.
const membersStore = createMembersStore({ getDb: getAuthDb });
// Strict variant: an existing-but-unparseable alphaclaw.json must fail the
// auth boundary CLOSED (configUnreadable), never merge onto defaults (F049).
const readTeamSettingsFromConfig = () =>
  readTeamSettingsStrict({ openclawDir: constants.OPENCLAW_DIR });
const publicDiskFullNotice = createPublicDiskFullNotice({ dirs: [constants.OPENCLAW_DIR] });
const webhookMiddleware = createWebhookMiddleware({
  getGatewayUrl,
  insertRequest,
  maxPayloadBytes: constants.kMaxPayloadBytes,
  isKnownHook,
  hookIngress,
});
// Shared Telegram token resolver: env first, then the literal token
// onboarding writes into openclaw.json (channels.telegram.botToken). Wired
// into BOTH the API client and the notifier's configured-check so a box
// whose token lives only in openclaw.json can still deliver alerts (the #21
// no_channels_delivered gap). Config read failures degrade to env-only.
const getTelegramToken = () =>
  resolveTelegramBotToken({ openclawDir: constants.OPENCLAW_DIR });
const telegramApi = createTelegramApi(getTelegramToken);
const discordApi = createDiscordApi(() => process.env.DISCORD_BOT_TOKEN);
const slackApi = createSlackApi(() => process.env.SLACK_BOT_TOKEN);
const watchdogNotifier = createWatchdogNotifier({
  telegramApi,
  discordApi,
  slackApi,
  clawCmd,
  readEnvFile,
  getTelegramToken,
  nativeDelivery: require("./server/native-notification-delivery").createNativeNotificationDelivery({
    isBootAdmitted: () => isOnboarded() && require("./server/boot-phase").getBootPhase().phase === "ready" && !shutdownAbort.signal.aborted,
    tryAcquire: (options) => gatewayLifecycleLock.tryAcquire("native_notification", options),
    getExecutingBuild: () => openclawRuntime.getExecutingBuild(),
    getEnv: () => gatewayEnv(),
  }),
});
// Durable, admin-routed delivery on top of the raw fan-out notifier: events
// are persisted first (outbox), routed to explicit admin targets when
// configured (preferred channel first, fallback only on delivery error), and
// re-drained after the activation restart.
const operatorsStore = createOperatorsStore({});
const notifyOutbox = createNotifyOutbox({
  // 48h age-outs persist a `notification_abandoned` watchdog event so a lost
  // alert is visible in the incidents UI even when no channel ever worked.
  // (initializeServerDatabases above has already opened the watchdog DB.)
  insertEvent: insertWatchdogEvent,
});
const upgradeNotifier = createUpgradeNotifier({
  notifier: watchdogNotifier,
  outbox: notifyOutbox,
  operatorsStore,
});
upgradeNotifier.start();
registerDisposable("upgradeNotifier", () => upgradeNotifier.stop());
hookIngress.runBuiltinMigration();
hookIngress.runHooksPolicyMigration();
{
  const bind = require("./server/openclaw-config").readOpenclawConfig({ openclawDir: constants.OPENCLAW_DIR, fallback: null })?.gateway?.bind;
  if (typeof bind === "string" && bind.trim() && bind.trim() !== "loopback") {
    console.warn(
      `[hooks] gateway.bind is ${JSON.stringify(bind.trim().slice(0, 40))}: the gateway also answers /hooks/* on its own port, where AlphaClaw's edge checks do not run. Point proxies at AlphaClaw and set gateway.bind to "loopback" at a planned restart (Doctor has details).`,
    );
  }
}
// AlphaClaw self-version status, delivered like every other update event.
// The outbox dedups by id, so each new upstream version notifies exactly once
// no matter how many boots or daily checks see it.
const kAlphaclawUpdateCheckDelayMs = 60_000;
const kAlphaclawUpdateCheckIntervalMs = 24 * 60 * 60 * 1000;
const notifyAlphaclawUpdateStatus = async () => {
  try {
    const status = await alphaclawVersionService.getVersionStatus(false);
    if (status?.ok && status.hasUpdate && status.latestVersion) {
      await upgradeNotifier.notify(
        `⬆️ AlphaClaw ${status.latestVersion} is available (running ${status.currentVersion}). Update from the sidebar dialog.`,
        // Informational (verbose): optional maintenance, nothing broken — the
        // sidebar dialog carries the update permanently.
        { eventType: "info", id: `alphaclaw-update-${status.latestVersion}`, verbose: true },
      );
    }
  } catch {}
};
const alphaclawUpdateDelayTimer = setTimeout(notifyAlphaclawUpdateStatus, kAlphaclawUpdateCheckDelayMs);
alphaclawUpdateDelayTimer.unref();
const alphaclawUpdateIntervalTimer = setInterval(notifyAlphaclawUpdateStatus, kAlphaclawUpdateCheckIntervalMs);
alphaclawUpdateIntervalTimer.unref();
registerDisposable("alphaclawVersionTimers", () => {
  clearTimeout(alphaclawUpdateDelayTimer);
  clearInterval(alphaclawUpdateIntervalTimer);
});
let watchdogRef = null;
// Aborted on shutdown: boot steps, background sweeps and native notification
// delivery stop admitting new work.
const shutdownAbort = new AbortController();
// What the pinned OpenClaw can do (constants; GET /api/openclaw/capabilities).
const openclawCapabilities = createOpenclawCapabilities();

// OpenClaw feature map: constant on the pin (GET /api/openclaw/features).
const openclawFeatureGates = createFeatureGates({
  getInstalledVersion: () => openclawRuntime.getInfo().installedVersion,
});
// Supervisor-mode env (OPENCLAW_SUPERVISOR_MODE=external) is applied
// unconditionally by openclaw-runtime-env.js — a harmless no-op on stable,
// with the off|none escape hatch. No feature-gate wiring needed here.
// THE verified cross-version machine invocation of OpenClaw's doctor:
// `doctor --lint --json` (bare --json is NOT lint mode on the pinned stable
// and flattens exit codes on the beta — see docs/designs/
// openclaw-context-contract.md). One runner for the Drift Doctor bridge and
// the shared evidence collector. Spawn-capped capture; a cap-sized tail is
// flagged truncated so parsers skip rather than misread.
const doctorRunStream = createRunStream({});
const {
  classifyFromRunStream,
} = require("./server/doctor/classify-doctor-cli");
const {
  createDoctorAvailability,
} = require("./server/doctor/availability");
const {
  createDoctorJsonCollector,
} = require("./server/doctor/collect-doctor-json");
const { createDoctorLintRunner } = require("./server/doctor/lint-runner");
const { createLintDiskCheck } = require("./server/doctor/lint-disk-check");
const { kAdvisoryLintCheckIds, kEvidenceLintCheckIds } = require("./server/doctor/advisory-findings");
// Doctor-CLI availability: transition-only doctor_probe events (late-bound —
// the watchdog is constructed further down; a pre-wire transition drops
// harmlessly and the console line still lands in process.log).
const doctorAvailability = createDoctorAvailability({
  getInstalledVersion: () => openclawRuntime.getInfo().installedVersion,
  onEvent: (event) => watchdogRef?.recordOperationEvent?.(event),
});
// ALPH-23: every Doctor ceiling (boot migration, Retry upgrade, watchdog
// repair, a full doctor --lint) is sized from the SQLite bytes Doctor will
// copy and check.
const resolveDoctorTimeoutMs = createDoctorTimeoutResolver({ listStateDbFiles: () => openclawRuntime.listStateDbFiles() });
// The one owner of `doctor --lint --json` (ALPH-36, lint-runner.js): full
// lints are single-flight across every caller with a cooldown, and their
// ceiling is the floor plus the state term (#488), so no caller kills one
// mid-copy.
const resolveDoctorLintCeilingMs = createDoctorTimeoutResolver({
  listStateDbFiles: () => openclawRuntime.listStateDbFiles(),
  resolve: resolveDoctorLintTimeoutMs,
});
const doctorLintRunner = (() => {
  const {
    kDoctorOpenclawDoctorTimeoutMs,
    kDoctorOpenclawDoctorMaxCaptureBytes,
    kDoctorLintCooldownMs,
    kDoctorLintTimeoutCooldownMs,
  } = require("./server/doctor/constants");
  return createDoctorLintRunner({
    runStreamed: (options) => {
      const hold = readOpenclawHold();
      if (hold) throw new Error(hold.message);
      return doctorRunStream.runStreamed(options);
    },
    getEnv: () => gatewayEnv(),
    resolveTimeoutMs: (floorMs) => resolveDoctorLintCeilingMs(floorMs),
    trackSnapshotCopies: trackSnapshotCopiesOfRun,
    checkDisk: createLintDiskCheck({ listStateDbFiles: () => openclawRuntime.listStateDbFiles() }),
    classify: classifyFromRunStream,
    recordAvailability: (classification) => doctorAvailability.record(classification, { source: "lint_json" }),
    timeoutFloorMs: kDoctorOpenclawDoctorTimeoutMs,
    captureBytes: kDoctorOpenclawDoctorMaxCaptureBytes,
    cooldownMs: kDoctorLintCooldownMs,
    timeoutCooldownMs: kDoctorLintTimeoutCooldownMs,
  });
})();
const runOpenclawDoctorLintJson = () => doctorLintRunner.run();
// Single-flight evidence collector shared by the medic and the watchdog
// overseer. Never a full lint: each caller leaves after 60 s, while a full
// lint of a multi-GB agent database copies it for many minutes more.
const doctorEvidenceCollector = createDoctorJsonCollector({
  runLintJson: () => doctorLintRunner.run({ only: kEvidenceLintCheckIds }),
  // The runner already classifies+records; the collector reuses the attached
  // classification instead of re-deriving it.
  classify: (result) => result.classification,
  availability: null,
  source: "evidence_collector",
});
// The watchdog readiness advisory reads only the gateway and security
// checks, so its collector runs those with --only: seconds, no agent-database
// copy (a full lint on a 4.6 GB agent database outlived the advisory's
// 60 s spawn every time and was killed mid-copy).
const doctorAdvisoryCollector = createDoctorJsonCollector({
  runLintJson: () => doctorLintRunner.run({ only: kAdvisoryLintCheckIds }),
  classify: (result) => result.classification,
  availability: null,
  source: "advisory_collector",
});
// Exec approvals live in SQLite on the pin (issue #23). The state era answers
// whether a stray legacy exec-approvals.json may be reaped: the state-db row
// AND an installed runtime known to be on the SQLite era (boot + onboarding).
const openclawStateEra = createStateEra({
  openclawDir: constants.OPENCLAW_DIR,
  getInstalledVersion: () => openclawRuntime.getInfo().installedVersion,
});
// The single-instance pidfile bin/alphaclaw.js judged and claimed for this
// process (boot-instance-guard.js): re-claimed here (a no-op when it already
// names us) and released on exit.
const serverPidfile = createServerPidfile({ managedDir: constants.kOpenclawManagedDir });
serverPidfile.writeServerPid();
process.on("exit", () => {
  try {
    serverPidfile.clearServerPid();
  } catch {}
});

// Shared with registerServerRoutes: one lock serializes route restarts,
// applies, boot, and the watchdog's own background recovery.
const gatewayLifecycleLock = createGatewayLifecycleLock();
const gatewayMutationPolicy = createGatewayMutationPolicy({
  lock: gatewayLifecycleLock,
  readRequiredPluginsHold: () => requiredPluginsGuard.describeHoldRefusal(),
});
// Delete Agent through OpenClaw's own agents.delete on the serving gateway,
// with an optional snapshot kept first (lib/server/agents/delete-agent).
const agentDeleter = require("./server/agents/delete-agent").createAgentDeleter({
  openclawDir: constants.OPENCLAW_DIR,
  archivesRoot: constants.kAgentArchivesDir,
  execFileCmd,
  gatewayEnv,
  isGatewayRunning,
  lifecycleLock: gatewayLifecycleLock,
  countCronJobs: (agentId) => {
    try {
      return cronService.listJobs().jobs.filter((job) => String(job?.agentId || "") === agentId).length;
    } catch {
      return null;
    }
  },
  insertEvent: insertWatchdogEvent,
  notify: (message, opts) => upgradeNotifier.notify(message, opts),
});
agentDeleter.cleanupStaging();
const repairRunStream = createRunStream({ fsModule: fs });
// Streamed doctor --fix, guard-wrapped (issue #20 bug 3) — construction and
// rationale live in ./server/doctor-fix-runner. Shared by the watchdog's
// auto-repair and the startup medic.
const serverDoctorGuard = createDoctorGuard({
  openclawDir: constants.OPENCLAW_DIR,
});
// ALPH-23: room for OpenClaw's data upgrade, from the same measurements the
// snapshot preflight shows (the SQLite state and the free space beside it).
const checkUpgradeDisk = () => {
  const preflight = evaluateCapturePreflight({
    stateDir: gatewayEnv().OPENCLAW_STATE_DIR || constants.OPENCLAW_DIR,
    databaseFiles: openclawRuntime.listStateDbFiles(),
  });
  return evaluateUpgradeDiskCheck({ stateBytes: preflight.captureBytes, freeBytes: preflight.freeBytes });
};
const runStreamedDoctorFix = createDoctorFixRunner({
  openclawDir: constants.OPENCLAW_DIR,
  doctorGuard: serverDoctorGuard,
  runStream: repairRunStream,
  gatewayEnv,
  notifier: upgradeNotifier,
  managedDir: constants.kOpenclawManagedDir,
  getOpenclawVersion: () => openclawRuntime.getInfo().installedVersion,
  readProgress: createDoctorProgressReader({
    stateDir: () => gatewayEnv().OPENCLAW_STATE_DIR || constants.OPENCLAW_DIR,
    listStateDbFiles: () => openclawRuntime.listStateDbFiles(),
  }),
  checkUpgradeDisk,
});
// Gateway startup medic: automatic EX_CONFIG repair consulted by the watchdog
// before the exit-78 restart-paused latch. Deterministic whitelisted actions;
// the AI tier (smartest frontier model with a configured key) only ever picks
// from that whitelist. Default ON, opt-out at updates.openclaw.medic.enabled.
const gatewayMedic = createGatewayMedic({
  openclawDir: constants.OPENCLAW_DIR,
  isEnabled: () =>
    readOpenclawMedicEnabled({ openclawDir: constants.OPENCLAW_DIR }),
  llmClient: createFrontierLlmClient({}),
  runDoctorFix: (options) => runStreamedDoctorFix({ ...options, source: "medic" }),
  // Shared single-flight collector: usable doctor output or null — the old
  // `result.stderr || null` fallback laundered CLI crash text into the
  // medic's LLM prompt (the 2026-09-01 red herring).
  collectDoctorJson: () => doctorEvidenceCollector.collect({ timeoutMs: 60_000 }),
  getOpenclawInfo: () => openclawRuntime.getInfo(),
  readEnvFile,
  isManagedStripeValue: (value) => !value || isRetiredChannelStripe(value),
});

// Incident tracker: wraps ONLY the watchdog's event sink (foreign writers
// keep the unwrapped insertWatchdogEvent), deriving persisted incident rows
// from event transitions. It never touches the watchdog's in-memory incident
// bookkeeping — that is the notification-dedup seam. getStatus is late-bound
// (the tracker is constructed before createWatchdog), same closure pattern as
// watchdogLatch above.
// Late-bound like getStatus below: the incident tracker is constructed
// before the rescue service exists (it is created near watchdogTerminal),
// so the hook closes over this slot instead of reordering construction.
let claudeCodeLocalService = null;

// #76 B4: the incident-activity context the rescue service composes its
// INCIDENT-<id>.md from. The tracker hands over { kind, eventType, incidentId };
// this enriches it with what the process knows at that moment — the crash
// fingerprint and cause (the incident's persisted cause_json, else the newest
// crash-class event row), the stderr tail that row captured, the versions in
// play and the structural-repair plan/pause. Every read is best-effort: a
// failing seam leaves its field null and the bundle says so; the hook itself
// never throws into incident processing.
const kIncidentEvidenceEventTypes = new Set([
  "crash",
  "crash_cause",
  "crash_loop",
  "config_error",
  "version_mismatch",
]);
const kIncidentEvidenceEventLimit = 40;
const describeIncidentEvidence = (context = {}) => {
  const evidence = { ...context };
  const incidentId = context?.incidentId ?? null;
  let status = null;
  try {
    status = watchdogRef?.getStatus?.() ?? null;
  } catch {}
  let incident = null;
  let events = [];
  if (incidentId !== null && incidentId !== undefined) {
    try {
      incident = watchdogDb.getIncidentById?.(incidentId) ?? null;
    } catch {}
    try {
      const read = watchdogDb.getIncidentEvents?.(incidentId, {
        limit: kIncidentEvidenceEventLimit,
        order: "desc",
      });
      events = Array.isArray(read?.events) ? read.events : [];
    } catch {}
  }
  const detailsOf = (event) =>
    event && event.details && typeof event.details === "object" ? event.details : null;
  // Newest first: the latest exit's stderr and the latest corroboration row.
  const crashRow = events.find(
    (event) => ["crash", "config_error"].includes(event?.eventType) && detailsOf(event),
  );
  const causeRow = events.find(
    (event) => event?.eventType === "crash_cause" && detailsOf(event),
  );
  const anyCauseRow = events.find(
    (event) =>
      kIncidentEvidenceEventTypes.has(event?.eventType) &&
      typeof detailsOf(event)?.fingerprint === "string",
  );
  const crash = detailsOf(crashRow);
  const causeDetails = detailsOf(causeRow);
  const persistedCause =
    incident?.cause && typeof incident.cause === "object" ? incident.cause : null;
  const pause = status?.autoRepairPaused ?? null;
  const fingerprint =
    persistedCause?.fingerprint ??
    causeDetails?.fingerprint ??
    crash?.fingerprint ??
    detailsOf(anyCauseRow)?.fingerprint ??
    pause?.fingerprint ??
    null;
  const cause =
    persistedCause?.cause ?? causeDetails?.cause ?? crash?.cause ?? status?.lastExit?.cause ?? null;
  let openclawInfo = null;
  try {
    openclawInfo = openclawRuntime.getInfo();
  } catch {}
  const mismatch = status?.versionMismatch ?? null;
  evidence.fingerprint = typeof fingerprint === "string" ? fingerprint : null;
  evidence.cause = typeof cause === "string" ? cause : null;
  evidence.suspectedCause =
    persistedCause?.suspectedCause ?? causeDetails?.suspectedCause ?? crash?.suspectedCause ?? null;
  evidence.corroborated =
    persistedCause?.corroborated === true || causeDetails?.corroborated === true
      ? true
      : persistedCause || causeDetails
        ? false
        : (status?.lastExit?.corroborated ?? null);
  evidence.crash = crash || causeDetails || status?.lastExit
    ? {
        cause: evidence.cause,
        detail: causeDetails?.detail ?? null,
        code: crash?.code ?? causeDetails?.code ?? status?.lastExit?.code ?? null,
        signal: crash?.signal ?? causeDetails?.signal ?? status?.lastExit?.signal ?? null,
      }
    : null;
  evidence.stderrLines = Array.isArray(crash?.stderrTail) ? crash.stderrTail : null;
  evidence.exit = status?.lastExit ?? null;
  evidence.versions = {
    running: openclawInfo?.installedVersion ?? mismatch?.running ?? null,
    expected: openclawInfo?.pinnedVersion ?? mismatch?.expected ?? null,
    diverged: typeof openclawInfo?.installedDiverged === "boolean" ? openclawInfo.installedDiverged : null,
    found: causeDetails?.versions?.found ?? null,
    supports: causeDetails?.versions?.supports ?? null,
  };
  evidence.plan = pause
    ? {
        paused: true,
        reason: pause.reason ?? null,
        attempts: pause.attempts ?? null,
        lastPlan: pause.lastPlan ?? null,
      }
    : null;
  return evidence;
};

const watchdogIncidentTracker = createWatchdogIncidentTracker({
  db: watchdogDb,
  getStatus: () => watchdogRef?.getStatus?.() ?? null,
  onIncidentActivity: (context) => {
    try {
      let evidence = context;
      try {
        evidence = describeIncidentEvidence(context);
      } catch {}
      claudeCodeLocalService?.ensureForIncident?.(evidence);
    } catch {}
  },
  getResourceSample: () => {
    try {
      // Same pid the resources route samples: the serving process (an adopted
      // incumbent has no launch pid), else the managed child.
      const watchdogStatus = watchdogRef?.getStatus?.() ?? null;
      return {
        ...withGatewayMemoryDetails(
          getSystemResources(resolveGatewayMemoryTarget(watchdogStatus)),
          watchdogRef?.getMemoryTrend?.() ?? null,
        ),

      };
    } catch {
      return null;
    }
  },
});
// ONE tracker-wrapped sink: the watchdog's own events and the boot report's
// `boot` verdict event (below) must reach the same incident bookkeeping.
const watchdogEventSink = watchdogIncidentTracker.wrapInsertEvent(
  insertWatchdogEvent,
);
// <managedDir>/auto-repair-pause.json — read once at watchdog construction
// (re-arm), written on every latch/clear (writeFileAtomic).
const autoRepairPauseStore = createAutoRepairPauseStore({
  filePath: path.join(constants.kOpenclawManagedDir, kAutoRepairPauseFileName),
});
const watchdog = createWatchdog({
  clawCmd,
  clawCmdWithRetry,
  // 20s advisory budget raced against the advisory's own --only spawn.
  // collectWithMeta carries spawnStartedAtMs so the watchdog can drop a
  // coalesced spawn that started before its probe (#87 Y4, stale_doctor_job).
  collectAdvisoryDoctorJson: () =>
    doctorAdvisoryCollector.collectWithMeta({ timeoutMs: 20_000 }),
  launchGatewayProcess,
  probeGatewayTcp,
  gatewayLifecycleLock,
  insertWatchdogEvent: watchdogEventSink,
  // #76 A2: schema stamp on every `restart/<source>/requested` row.
  readStateDbVersions,
  // Bug #137 PR 2: a FAILED restart's recovery (the port answered ready
  // again) lands on the restart-required record — banner truth is decided
  // there, never by the down→up heuristic.
  onRestartFailureRecovered: ({ operationId, by, launchedAt, at }) => {
    restartRequiredState.markRecovered({ operationId, by, launchedAt, at });
  },
  // Bug C: the record's `recovery` always settles (the route wrote only
  // what the watchdog WOULD do, e.g. will_check).
  onRestartFailureSettled: ({ operationId, status, reason }) => {
    restartRequiredState.patchRestartOperation({ operationId, recovery: { status, reason } });
  },
  // #76 A3: stderr-suggested crash cause on every crash/config_error row, and
  // the independent facts that corroborate it on the follow-up crash_cause row.
  classifyGatewayCrash,
  readCrashFacts,
  // A SIGKILL is an OOM kill only when the cgroup's oom_kill counter rose.
  readOomKillCount: readCgroupOomKillCount,
  // #76 B1.3: the scoped pause survives a process restart.
  readPersistedPause: () => autoRepairPauseStore.read(),
  writePersistedPause: (pause) => autoRepairPauseStore.write(pause),
  readPreUpgradeConfigHold: () =>
    require("./server/openclaw-package-override").readPreUpgradeConfigHold({
      managedDir: constants.kOpenclawManagedDir,
    }),
  // Read-only rescue-session link for incident-class notifications
  // (claude-code-local); late-bound via the slot above.
  getRescueSessionLine: () =>
    claudeCodeLocalService?.getNotificationLine?.() ?? null,
  // Live-resize retunes regenerate the agent's prompt artifacts (the machine
  // line in SKILL.md/TOOLS.md) without waiting for the next boot. Late-bound:
  // doSyncPromptFiles is declared further down this module.
  doSyncPromptFiles: () => doSyncPromptFiles(),
  // Watchdog alerts (crash/recovery/safe-mode) get the same durable outbox +
  // admin routing as upgrade lifecycle events.
  notifier: upgradeNotifier,
  readEnvFile,
  writeEnvFile,
  // Locked read-modify-write for settings toggles: two concurrent per-field
  // PUTs must not lose each other's env change.
  updateEnvFile,
  reloadEnv,
  resolveSetupUrl: resolvePageUrl,
  repairRunner: runStreamedDoctorFix,
  resolveDoctorTimeoutMs,
  configMedic: gatewayMedic,
  // Cold restart for the pre-OOM mitigation (opt-in via
  // watchdog.memory.autoRestart) AND the repair path's `replace` intent. The
  // reload-wrapped restart is lock-free itself — serialization is caller-owned
  // and the watchdog tryAcquires the lifecycle lock before calling this; its
  // lease fence rides through as { shouldAbort } (runGatewayColdStart).
  restartGatewayColdStart: (options) => restartGateway(options),
  // Outcome-shaped relaunch primitive + serving identity (v0.9.75): boot
  // around an incumbent adopts its pid tree, a relaunch is `requested` until
  // the new child is proven to be the process answering the port, and the
  // exit-1 ownership-conflict family is classified instead of crash-counted.
  requestGatewayLaunch,
  discoverServingIdentity: resolveServingIdentity,
  readProcStartTicks: lockContention.readProcStartTicks,
  classifyOwnershipConflict: lockContention.classifyOwnershipConflict,
  pidAlive: lockContention.pidAlive,
  getLaunchGeneration,
  readMemorySettings: () =>
    readWatchdogMemorySettings({ openclawDir: constants.OPENCLAW_DIR }),
  containerPressureRecordPath: path.join(constants.kOpenclawManagedDir, kContainerPressureFileName),
  diskSpace: {
    stateDir: constants.OPENCLAW_DIR,
    censusRoots: [constants.kRootDir, os.tmpdir()],
    fillHistoryPath: path.join(constants.kOpenclawManagedDir, "disk-fill-history.json"),
    tmpWatch: {},
  },
  sweepSnapshotCopies: () => {
    const env = gatewayEnv();
    const result = sweepAbandonedSnapshotCopies({ env, trigger: "periodic" });
    const retention = sweepRetainedCopies({
      backupsDir: constants.kOpenclawBackupsDir,
      stateDir: env.OPENCLAW_STATE_DIR || constants.OPENCLAW_DIR,
    });
    return { ...result, retention };
  },
  resolveGatewayHealthUrl: () => `${getGatewayUrl()}/health`,
  resolveGatewayReadyzUrl: () => `${getGatewayUrl()}/readyz`,
  getOpenclawInfo: () => openclawRuntime.getInfo(),
  // Rung 2 (#23): the corroborator proved a legacy exec-approvals.json on a
  // sqlite-era box; the boot reaper's own helper renames it to .stray-<ts>.
  renameStrayExecApprovals: () =>
    reapStrayLegacyExecApprovals({
      openclawDir: constants.OPENCLAW_DIR,
      reapAllowed: true,
    }),
});
watchdogRef = watchdog;
// boot-report.json server phase (#76 A1/A7/CEO 8.1): the writer merges into
// the report the bin phase wrote for THIS bootId (getProcessBootId is shared
// with bin/alphaclaw.js through boot-id.js); the steps run from the listening
// path inside runOnboardedBootSequence — see boot-report-steps.js. A writer
// that cannot be constructed costs one warning; the steps then no-op.
let bootReportWriter = null;
try {
  bootReportWriter = createBootReportWriter({
    managedDir: constants.kOpenclawManagedDir,
    bootId: getProcessBootId(),
  });
} catch (error) {
  console.warn(
    `[boot-report] server-phase writer unavailable (${error?.message || error})`,
  );
}
const bootReportSteps = createBootReportSteps({
  bootReport: bootReportWriter,
  openclawRuntime,
  restartRequiredState,
  insertWatchdogEvent: watchdogEventSink,
  getWatchdog: () => watchdog,
  // INCONSISTENT verdicts ride the durable outbox like every other boot
  // notice (plus the pre-outbox webhook inside the step).
  notify: (message, opts) => upgradeNotifier.notify(message, opts),
  openclawDir: constants.OPENCLAW_DIR,
  readOpenclawConfig: require("./server/openclaw-config").readOpenclawConfig,
});
// Memory-trend line for the numeric machine summary (medic + watchdog
// overseer prompts): machine-summary.js cannot require the watchdog instance, so the
// source is registered here (module-level hook with a test-reset export).
require("./server/machine-summary").registerGatewayMemoryTrendSource(() =>
  watchdog.getMemoryTrend?.() ?? null,
);
// Watchdog incident overseer: advisory-only by construction — its DI gets
// read functions, incident persistence, an append-only audit sink, and
// notify; never triggerRepair. Default off
// (alphaclaw.json watchdog.overseer.enabled). Automatic reviews run from a
// healthy steady state; the operator's manual review runs in any state.
const watchdogOverseer = createWatchdogOverseer({
  incidentsDb: watchdogDb,
  getWatchdogStatus: () => watchdog.getStatus(),
  readLogTail,
  readLogTailInfo,
  // The UNWRAPPED sink on purpose: the tracker-wrapped one would classify the
  // audit event as `append` and stamp it onto whatever incident is active.
  // The overseer passes its own incidentId (the incident it reviewed, or the
  // live one a situation report looked at) or none.
  recordEvent: (event) => insertWatchdogEvent(event),
  // Same collector as the medic: usable output or null, never stderr.
  getDoctorJson: () => doctorEvidenceCollector.collect({ timeoutMs: 60_000 }),
  notify: (message, opts) => upgradeNotifier.notify(message, opts),
  isEnabled: () =>
    readWatchdogOverseerEnabled({ openclawDir: constants.OPENCLAW_DIR }),
  notificationsEnabled: () =>
    watchdog.getSettings().notificationsEnabled !== false,
  getBaseUrl: () => resolvePageUrl(),
  // Richer redaction sources (gateway-medic bar): .env values + inline
  // openclaw.json secrets join the env-var scrub before any Anthropic send.
  // STRICT readers: a legitimately-absent file reads as empty, but a real
  // read/parse failure THROWS so the overseer refuses the review (fail
  // closed) rather than sending evidence with an incomplete secret list.
  readEnvFile: readEnvFileStrict,
  getConfigObject: () =>
    readOpenclawConfigForWrite({ openclawDir: constants.OPENCLAW_DIR }),
});
watchdogOverseer.start();
registerDisposable("watchdogOverseer", () => watchdogOverseer.stop());
// The one-time notice for a box the bin phase found on the retired in-app
// OpenClaw version switch (openclaw-channel-retirement.js), once the notifier
// stack (telegram pairing etc.) has had time to come up.
const kRetirementNoticeDelayMs = 10_000;
const retirementNoticeTimer = setTimeout(() => {
  deliverRetirementNotice({
    managedDir: constants.kOpenclawManagedDir,
    notify: (message, opts) => upgradeNotifier.notify(message, opts),
    removeRetiredStripe: () =>
      require("./server/openclaw-config").updateOpenclawConfig({
        openclawDir: constants.OPENCLAW_DIR,
        mutate: (config) => {
          const controlUi = config.gateway?.controlUi;
          if (!isRetiredChannelStripe(controlUi?.environment)) return { changed: false, skipWrite: true };
          delete controlUi.environment;
          if (Object.keys(controlUi).length === 0) delete config.gateway.controlUi;
          return { changed: true };
        },
      }),
  }).catch((error) => {
    console.warn(`[alphaclaw] retirement notice not delivered: ${error?.message || error}`);
  });
}, kRetirementNoticeDelayMs);
retirementNoticeTimer.unref();
registerDisposable("retirementNoticeTimer", () => clearTimeout(retirementNoticeTimer));
const watchdogTerminal = createWatchdogTerminalService({
  cwd: constants.OPENCLAW_DIR,
});
// Local Claude Code rescue session (assigns the late-bound slot the incident
// tracker and watchdog close over). Boot reconcile is fire-and-forget and
// deliberately OUTSIDE the gateway lifecycle lock: the rescue session must
// come up even when the gateway boot is wedged — that is its purpose.
claudeCodeLocalService = createClaudeCodeLocalService({
  runStream: createRunStream({}),
  getResources: () => getSystemResources({}),
  // Public base for the rescue link in notification lines (no request there);
  // unresolvable ⇒ the service falls back to the raw claude.ai URL.
  resolveExternalBaseUrl: resolvePageUrl,
  // #76 B4: what INCIDENT-<id>.md is composed from. The boot reports come
  // from the server-phase writer's reader; the diagnose section is the live
  // collector with the same seams GET /api/diagnose passes (register-server-
  // routes.js); the redactor is the value-based scrub over the box's collected
  // secret set (.env values, openclaw.json secrets, secret-named env keys) —
  // the bundle module adds the shape floor itself. Each seam fails open.
  incidentEvidence: {
    readBootReports: () => bootReportWriter?.readBootReports?.() ?? null,
    collectDiagnoseMarkdown: async () =>
      renderDiagnoseMarkdown(
        await collectDiagnose({
          fsModule: fs,
          rootDir: constants.kRootDir,
          openclawDir: constants.OPENCLAW_DIR,

          envFileVars: readEnvFile(),
          readLogTail,
          incidentsDb: watchdogDb,
          getWatchdogStatus: () => watchdogRef?.getStatus?.() ?? null,
          openclawRuntime,
          bootReports: bootReportWriter,
        }),
        // The bundle is read later: label "live" as of now and leave the
        // watchdog's moving counters out (an "0 of 2 attempts" read as current).
        { frozen: true },
      ),
    buildRedactor: () => {
      const configObjects = [];
      try {
        const config = require("./server/openclaw-config").readOpenclawConfig({
          openclawDir: constants.OPENCLAW_DIR,
          fallback: null,
        });
        if (config && typeof config === "object") configObjects.push(config);
      } catch {}
      const secrets = collectRedactionSecrets({
        env: process.env,
        envFileVars: readEnvFile(),
        configObjects,
      });
      return (text) => redactCollectedSecrets(text, { secrets });
    },
  },
});
registerDisposable("claudeCodeLocalService", () => claudeCodeLocalService?.dispose?.());
if (isOnboarded()) {
  claudeCodeLocalService.reconcileOnBoot();
}
// Agent Relay (self-hosted Relaycast engine + the OpenClaw bridge): on by
// default, ALPHACLAW_RELAY=off in the deployment env turns it off. The engine
// is a built-in sidecar (relay-engine) supervised beside the operator's; the
// relay service starts it once the pinned binary is verified, provisions the
// workspace and the box agent, and bridges relay DMs into agent runs.
const relayModule = require("./server/relay");
let relayRemote = null;
let relayTailnet = null;
const relayService = relayModule.createRelayService({
  getTailnetStatus: () => relayTailnet?.getStatus() || null,
  onRelayMessage: (routed) => relayRemote?.onRelayMessage(routed),
  onReady: () => relayRemote?.onRelayReady(),
  notifyOwner: (message, opts) => upgradeNotifier.notify(message, opts),
  resolveSenderTrust: (sender) => (relayRemote ? relayRemote.resolveDelegate(sender) : { trust: "peer", reason: "remote_unavailable" }),
  resolveSetupUrl: () => resolvePageUrl(),
  countRevokesSince: (since) => relayRemote?.countEventsSince("grant_revoked", since) || 0,
  resolveGrantCreator: (id) => relayRemote?.grantCreator(id) || null,
  resolveBindingThread: (agent) => relayRemote?.bindingThread(agent) || null,
  getBlockedHookIds: () => requiredPluginsGuard.getBlockedHookIds(),
  rootDir: constants.kRootDir,
  getSupervisor: () => sidecarService.find(require("./server/relay/constants").kRelaySidecarName),
  readDefaultAgentLabel: () => {
    const cfg = require("./server/openclaw-config").readOpenclawConfig({ openclawDir: constants.OPENCLAW_DIR, fallback: {} });
    const { resolveDefaultAgentId } = require("./server/openclaw-config-migrations");
    const id = resolveDefaultAgentId(cfg);
    const list = Array.isArray(cfg?.agents?.list) ? cfg.agents.list : [];
    const entry = list.find((agent) => String(agent?.id || "").trim() === id) || null;
    return String(entry?.identity?.name || entry?.name || "").trim();
  },
  resolveAgentId: () =>
    require("./server/openclaw-config-migrations").resolveDefaultAgentId(
      require("./server/openclaw-config").readOpenclawConfig({ openclawDir: constants.OPENCLAW_DIR, fallback: {} }),
    ),
  // Called twice: the admin socket, and the peer socket with its own scopes
  // (relay/index.js), so scopes must pass through.
  createGatewayClient: ({ onEvent, onDisconnect, scopes }) =>
    require("./server/chat/gateway-client").createGatewayClient({
      fs,
      openclawDir: constants.OPENCLAW_DIR,
      getGatewayPort,
      WebSocketImpl: require("ws").WebSocket,
      onEvent,
      onDisconnect,
      scopes,
    }),
});
// The remote side (OAuth MCP endpoint /relay/mcp and wakes to bound Capy
// threads): routes/relay-remote.js, needs ALPHACLAW_SETUP_URL to be https.
relayRemote = require("./server/relay/remote").createRelayRemote({
  relayService,
  getPublicUrl: () => require("./server/relay/remote").resolveRelayPublicUrl({ resolveSetupUrl }),
});
const relayTailnetModule = require("./server/relay/tailnet");
const relayTailnetIngress = relayTailnetModule.createTailnetIngress({
  handler: app,
  whois: relayTailnetModule.whoisOverSocket(relayTailnetModule.tailnetPaths(relayService.paths.dir).socket),
  allowedTags: relayService.config.tailnet.tags,
});
relayTailnet = relayTailnetModule.createTailnetService({
  config: relayService.config,
  relayDir: relayService.paths.dir,
  getSupervisor: () => sidecarService.find(relayTailnetModule.kTailscaledSidecarName),
  ingress: relayTailnetIngress,
});
relayTailnetGate = relayTailnetModule.createTailnetGate({ getMode: relayTailnet.getMode, identityOf: relayTailnetIngress.identityOf });
// Guest notes (GST-2662): group members' saves, written by this root
// process into gbrain's guests source on the member's behalf.
const guestWrites = require("./server/guest-writes").createGuestWritesService({
  rootDir: constants.kRootDir,
  readConfig: () => require("./server/alphaclaw-config").readAlphaclawConfig({ openclawDir: constants.OPENCLAW_DIR }),
  updateConfig: (mutate) => require("./server/alphaclaw-config").updateAlphaclawConfig({ openclawDir: constants.OPENCLAW_DIR, mutate, strictRead: true }),
  version: require("../package.json").version,
});
registerDisposable("relayRemote", () => relayRemote?.stop());
registerDisposable("relayService", () => relayService.stop());
registerDisposable("guestWrites", () => guestWrites.stop());
registerDisposable("relayTailnet", () => relayTailnet?.stop());
const startRelay = () => {
  try {
    guestWrites.start();
  } catch (error) {
    console.log("[alphaclaw] guest-notes: start failed: " + (error?.code || error?.message || error));
  }
  relayService.start();
  if (relayService.config.enabled) relayTailnet.start();
};
const relayBuiltinSidecars = relayModule
  .buildRelayBuiltinSidecars({ config: relayService.config, paths: relayService.paths })
  .map((entry) => require("./server/sidecars/registry").normalizeBuiltinSidecarEntry(entry));
// Rebuild notice (ALPH-91): which commands on the gateway's PATH a new
// container lost, told once per container from its own post-serving job.
const { createToolInventory, readContainerId, resolveGatewayPathDirs, kSkillsCheckTimeoutMs } = require("./server/tool-inventory");
const toolInventory = createToolInventory({
  managedDir: constants.kOpenclawManagedDir,
  containerId: readContainerId(),
  getPathDirs: () => resolveGatewayPathDirs(gatewayEnv()),
  readIgnoreMissing: () =>
    require("./server/alphaclaw-config").readAlphaclawConfig({ openclawDir: constants.OPENCLAW_DIR }).tools?.ignoreMissing,
  resolveBinDir: () => path.join(gatewayEnv().OPENCLAW_STATE_DIR || constants.OPENCLAW_DIR, "bin"),
  runSkillsCheck: () =>
    execFileCmd("openclaw", ["skills", "check", "--json"], {
      env: gatewayEnv(),
      cwd: constants.OPENCLAW_DIR,
      timeout: kSkillsCheckTimeoutMs,
    }),
  notify: (message, opts) => upgradeNotifier.notify(message, opts),
  scheduleRegistry: require("./server/box-status/schedule-registry").scheduleRegistry,
});
registerDisposable("toolInventory", () => toolInventory.stop());
// Operator sidecars (ALPHACLAW_SIDECARS) and the post-boot hook
// (ALPHACLAW_POST_BOOT_HOOK): started once the server listens and the
// gateway first answers ready (or the 10-min fallback), stopped beside the
// gateway on shutdown. The deploy announcer's "back" fires when the gateway
// first serves, never at the fallback.
const sidecarService = require("./server/sidecars").createSidecarService({
  rootDir: constants.kRootDir,
  builtinEntries: relayBuiltinSidecars,
  notify: (message, opts) => upgradeNotifier.notify(message, opts),
  insertEvent: insertWatchdogEvent,
  resolveReadyzUrl: () => `${getGatewayUrl()}/readyz`,
  probeReadiness: require("./server/gateway-readiness").probeGatewayReadiness,
  getBootId: getProcessBootId,
  isShuttingDown: () => shutdownAbort.signal.aborted,
  onGatewayReady: (payload) => {
    startRelay();
    setImmediate(() => {
      agentDeleter.reconcileInterrupted().catch((error) =>
        console.warn(`[alphaclaw] interrupted agent delete check failed: ${error.message}`),
      );
    });
    setImmediate(() =>
      require("./server/doctor-after-serving").reportDoctorFactsAfterServing({
        openclawDir: constants.OPENCLAW_DIR,
        managedDir: constants.kOpenclawManagedDir,
        archivesRoot: constants.kAgentArchivesDir,
        processStartedAtMs,
        readConfig: () => require("./server/openclaw-config").readOpenclawConfig({ openclawDir: constants.OPENCLAW_DIR }),
        mergeBootReport: bootReportWriter ? (facts) => bootReportWriter.mergeServerPhase(facts) : null,
      }),
    );
    mcpWatch.onGatewayReady(payload);
    fixProbes.onGatewayReady();
    afterGatewayReady.onGatewayReady();
    void oauthCallbackSmoke.onGatewayReady(payload);
    setImmediate(() => {
      void toolInventory.onGatewayReady();
    });
    return deployAnnouncer.onGatewayReady(payload);
  },
  runPostBootHook: ({ hookPath, timeoutMs, readyAt, sidecarsStartedAt, bootId }) => {
    const { runGatewayPrelaunchHook, minimalHookEnv } = require("./server/gateway");
    return runGatewayPrelaunchHook({
      hookPath,
      hookLabel: "Post-boot hook",
      timeoutMs,
      env: {
        ...minimalHookEnv(),
        ALPHACLAW_BOOT_ID: String(bootId || ""),
        ALPHACLAW_GATEWAY_READY_AT: String(readyAt || ""),
        ALPHACLAW_SIDECARS_STARTED_AT: String(sidecarsStartedAt || ""),
        ALPHACLAW_LAST_DOWNTIME_SECONDS: String(deployAnnouncer.getLastDowntimeSeconds() ?? ""),
      },
    });
  },
});
// Deploy announcements (POST /api/deploy/announce), the SIGTERM shutdown
// notice and the measured downtime after the next boot.
const deployAnnouncer = require("./server/deploy-announce").createDeployAnnouncer({
  rootDir: constants.kRootDir,
  notify: (message, opts) => upgradeNotifier.notify(message, opts),
  flushNotifications: () => upgradeNotifier.flush(),
  retireNotices: (matchesId) => upgradeNotifier.retire(matchesId),
  gatewayExpectedAtBoot: isOnboarded(),
  sidecarService,
  insertEvent: insertWatchdogEvent,
});
// Single reader for the scheduled-scan flag: the scheduler and the settings
// route must always see the same view of alphaclaw.json.
const readDoctorAutoRun = () =>
  require("./server/alphaclaw-config").readDoctorAutoRunEnabled({
    openclawDir: constants.OPENCLAW_DIR,
  });
const afterGatewayReady = require("./server/after-gateway-ready").createAfterGatewayReady();
registerDisposable("afterGatewayReady", () => afterGatewayReady.stop());
const doctorService = createDoctorService({
  isBackgroundScanHeld: () => !afterGatewayReady.isOpen(),
  // Doctor's `gateway call` sites hit the beta's 30/min per-method control-
  // plane rate limit — honor {code:"UNAVAILABLE", retryAfterMs} (1.9).
  clawCmd: clawCmdWithRetry,
  getDoctorAvailability: () => doctorAvailability.get(),
  listDoctorRuns,
  listDoctorRunSummaries,
  getDoctorRunManifest,
  getLatestCompletedRunSummary,
  listDoctorCards,
  getInitialWorkspaceBaseline,
  setInitialWorkspaceBaseline,
  createDoctorRun,
  completeDoctorRun,
  insertDoctorCards,
  getDoctorRun,
  getDoctorCardsByRunId,
  getDoctorCard,
  updateDoctorCardStatus,
  startDoctorCardFix,
  cancelDoctorCardFix,
  workspaceRoot: constants.WORKSPACE_DIR,
  managedRoot: constants.OPENCLAW_DIR,
  alphaclawRootDir: constants.kRootDir,
  protectedPaths: Array.from(constants.kProtectedBrowsePaths || []),
  lockedPaths: Array.from(constants.kLockedBrowsePaths || []),
  getInstalledVersion: () => openclawRuntime.getInfo().installedVersion || "",
  readOpenclawConfig: require("./server/openclaw-config").readOpenclawConfig,
  isOnboarded,
  // Upstream-doctor bridge: the verified `doctor --lint --json` runner
  // (single owner of the invocation).
  runDoctorLintJson: runOpenclawDoctorLintJson,
  // Fail-fast dispatch: an LLM doctor run against a degraded gateway would
  // burn its 10-minute timeout for nothing. Readiness is owned by the
  // watchdog (isReadyForDispatch) — the only module that sees managed update
  // operations and pending async exit classification alongside
  // lifecycle/health/safe-mode state.
  getGatewayReadiness: () => watchdog.isReadyForDispatch(),
  // Memory-leak trend for the deterministic leak cards (cached snapshot —
  // recomputed fresh on every scan including reuse runs) + the shared
  // heap-raise remedy so the card's runbook can't drift from the classifier.
  getGatewayMemoryTrend: () => watchdog.getMemoryTrend?.() ?? null,
  getDiskSpace: () => watchdog.getDiskSpace?.() ?? null,
  getRelayStatus: () => relayService.getStatus(),
  getRequiredPluginsStatus: () => requiredPluginsGuard.getStatus(),
  getToolInventory: () => toolInventory.getStatus(),
  getOpenclawInfo: () => openclawRuntime.getInfo(),
  getNodeOptionsSignalCollisions: () => findSignalCollisions(process.env.NODE_OPTIONS),
  // Heap-raise advice reaches the leak card ONLY when the live trend says
  // the pressure is against the heap-derived cap — container-sourced
  // pressure gets the fixPrompt's own "do not raise limits blindly" line
  // instead (a bigger heap cannot relieve co-resident/native pressure).
  getGatewayHeapAdvice: () =>
    watchdog.getMemoryTrend?.()?.capSource === "heap"
      ? watchdog.deriveHeapOomRemedy?.() ?? ""
      : "",
  // New-P0 notifications ride the same durable outbox + admin routing as
  // watchdog/upgrade events; watchdog notification settings are respected.
  notify: (message, opts) => {
    if (watchdog.getSettings?.().notificationsEnabled === false) {
      return Promise.resolve({ ok: false, skipped: true });
    }
    return upgradeNotifier.notify(message, {
      ...opts,
      eventType: "doctor",
    });
  },
  readAutoRunEnabled: readDoctorAutoRun,
  // Configured scan caps, read at call time (settings PUT needs no restart).
  readScanCaps: () =>
    require("./server/alphaclaw-config").readDoctorScanConfig({
      openclawDir: constants.OPENCLAW_DIR,
    }),
  // Fix-dispatch observability record on the card.
  setDoctorCardFixDelivery:
    require("./server/db/doctor").setDoctorCardFixDelivery,
  // Fix targets validate against the same live session list
  // POST /api/agent/message uses.
  findSendableSession: require("./server/utils/agent-session-lookup")
    .createSendableSessionLookup({ clawCmd: clawCmdWithRetry }),
  getDoctorMeta: require("./server/db/doctor").getDoctorMeta,
  setDoctorMeta: require("./server/db/doctor").setDoctorMeta,
  listDismissedSourceKeys:
    require("./server/db/doctor").listDismissedDoctorSourceKeys,
});
registerDisposable("doctorService", () => doctorService.dispose());
setGatewayTcpTransitionHandler(() => watchdog.onGatewayTcpTransition());
const gatewayServingStampPath = path.join(constants.kOpenclawManagedDir, "gateway-last-serving.json");
// Why this process booted (restart history on the Box card): the previous
// process's shutdown record, consumed once, against the persisted last-serving
// stamp. Read before the downtime note or the boot timeline write anything.
const processStartedAtMs = Date.now() - Math.round(process.uptime() * 1000);
const bootCause = classifyBootCause({
  shutdown: consumeShutdownRecord({ managedDir: constants.kOpenclawManagedDir }),
  lastServingAt: require("./server/gateway-downtime-note").readStamp(gatewayServingStampPath).lastServingAt,
  startedAtMs: processStartedAtMs,
  hasHistory: require("./server/boot-progress/history").readBootHistory({ managedDir: constants.kOpenclawManagedDir }).entries.length > 0,
});
console.log(`[alphaclaw] boot cause: ${bootCause.kind} gap_ms=${bootCause.gapMs ?? "-"}`);
// The previous process's open incident stays open until a ready gateway
// closes it, and the close names this restart.
watchdogIncidentTracker.carryOverOnBoot({ bootCause: bootCause.kind });
// Gateway downtime note (ALPH-39): after an outage or a restart that kept
// the gateway away for more than 2 minutes, one system event on the default
// agent's main session tells the agent's next turn how long it was down and
// which restarts, launches and Doctor run AlphaClaw made meanwhile.
const gatewayDowntimeNote = require("./server/gateway-downtime-note").createGatewayDowntimeNote({
  clawCmd,
  stampPath: gatewayServingStampPath,
  bootCause: bootCause.kind,
  insertEvent: insertWatchdogEvent,
  readLastDoctorRun: () =>
    require("./server/openclaw-boot-migration").readMigrationRecord({ managedDir: constants.kOpenclawManagedDir }).lastOutcome,
  resolveReadyzUrl: () => `${getGatewayUrl()}/readyz`,
});
gatewayDowntimeNote.start();
registerDisposable("gatewayDowntimeNote", () => gatewayDowntimeNote.stop());
setGatewayExitHandler((payload) => {
  gatewayDowntimeNote.onGatewayExit(payload);
  mcpWatch.onGatewayExit(payload);
  watchdog.onGatewayExit(payload);
});
// Post-relaunch lost-turn check (ALPH-17 PR 6; OpenClaw 2026.11.5+): after
// every launch (restart, crash relaunch, boot), once the new gateway is ready
// + 90 s and OpenClaw's own resume pass is done, tells the admin targets once
// about turns a crash or SIGKILL cut off and OpenClaw did not resume.
const sessionWedgeSweep = require("./server/session-wedge-sweep").createSessionWedgeSweep({
  clawCmd,
  notify: (message, opts) => upgradeNotifier.notify(message, opts),
  insertEvent: insertWatchdogEvent,
  resolveReadyzUrl: () => `${getGatewayUrl()}/readyz`,
  skipSession: (key, updatedAtMs) => resumedDoctorTurns.hasStopped(key, updatedAtMs),
});
// A managed launch that reaches ready applied every restart-required reason
// recorded before its spawn; a fresh boot's first launch included.
const restartRequiredLaunchClear = createRestartRequiredLaunchClear({
  restartRequiredState,
  resolveReadyzUrl: () => `${getGatewayUrl()}/readyz`,
  isLaunchCurrent: isManagedLaunchCurrent,
  insertEvent: insertWatchdogEvent,
});
// OpenClaw's own scheduled restart that never completes (ALPH-34): reads the
// gateway output, raises one event and one owner notice, signals nothing.
const restartLoopWatch = require("./server/openclaw-restart-loop-watch").createRestartLoopWatch({
  notify: (message, opts) => upgradeNotifier.notify(message, opts),
  insertEvent: insertWatchdogEvent,
});
// MCP servers that fail to start (ALPH-40): reads OpenClaw's bundle-mcp
// warnings from the gateway output, one owner notice per server per launch.
const mcpWatch = require("./server/mcp-watch").createMcpWatch({
  notify: (message, opts) => upgradeNotifier.notify(message, opts),
  onNotifierSettled: (listener) => upgradeNotifier.onSettled(listener),
  insertEvent: insertWatchdogEvent,
  getSecrets: () => collectRedactionSecrets({ env: process.env, envFileVars: readEnvFile() }),
  bootId: getProcessBootId(),
});
registerDisposable("mcpWatch", () => mcpWatch.stop());
let httpServer = null;
// Bounded post-restart public-route smoke check for /oauth/mcp/callback and
// /oauth/mcp/callback/complete (OAUTH-28475 / GST-7058). Runs once per launch
// generation (cold boot + warm restart) after /readyz is ready against
// AlphaClaw's own front-door Express listener; keeps fixProbes socket-free.
const oauthCallbackSmoke = require("./server/oauth-callback-smoke").createOauthCallbackSmoke({
  openclawDir: constants.OPENCLAW_DIR,
  readOpenclawConfig: () =>
    require("./server/openclaw-config").readOpenclawConfig({
      openclawDir: constants.OPENCLAW_DIR,
      fallback: null,
    }),
  getFrontDoorBaseUrl: () => {
    const addr = httpServer?.address?.();
    const boundPort = addr && typeof addr === "object" && addr.port ? addr.port : PORT;
    return boundPort ? `http://127.0.0.1:${boundPort}` : "";
  },
  getPublicOrigin: () => require("./server/public-origin").resolveConfiguredOrigin(),
  getGatewayGeneration: () => getLaunchGeneration(),
  resolveReadyzUrl: () => `${getGatewayUrl()}/readyz`,
  probeReadiness: require("./server/gateway-readiness").probeGatewayReadiness,
  isOnboarded,
  isShuttingDown: () => shutdownAbort.signal.aborted,
  notify: (message, opts) => upgradeNotifier.notify(message, opts),
  insertEvent: insertWatchdogEvent,
});
registerDisposable("oauthCallbackSmoke", () => oauthCallbackSmoke.stop());
// Model check + model_not_found watch (ALPH-47): the check tests whether each
// configured model's provider accepts it; the watch reads OpenClaw's
// model-fallback decisions and tells the owner which model failed and why.
const readModelConfig = () =>
  require("./server/openclaw-config").readOpenclawConfig({ openclawDir: constants.OPENCLAW_DIR, fallback: {} });
const modelCheck = require("./server/model-check").createModelCheck({
  readConfig: readModelConfig,
  getEnv: () => gatewayEnv(),
  listProfiles: () => authProfiles.listProfiles(),
  listOpenclawModels: async () =>
    parseJsonFromNoisyOutput(
      await execFileCmd("openclaw", ["models", "list", "--json"], { env: gatewayEnv(), timeout: 60_000 }),
    )?.models ?? null,
  redact: (text) =>
    require("./server/utils/redact").redactLine(text, {
      secrets: collectRedactionSecrets({ env: process.env, envFileVars: readEnvFile() }),
      maxLength: 300,
    }),
  isEnvRestartPending: () => restartRequiredState.hasReason?.("env_vars_changed") === true,
});
const modelFailureWatch = require("./server/model-failure-watch").createModelFailureWatch({
  notify: (message, opts) => upgradeNotifier.notify(message, opts),
  insertEvent: insertWatchdogEvent,
  checkRef: (ref) => modelCheck.checkRef(ref),
  readDefaultModel: () => {
    const model = readModelConfig()?.agents?.defaults?.model;
    return typeof model === "string" ? model : model?.primary || null;
  },
  getSecrets: () => collectRedactionSecrets({ env: process.env, envFileVars: readEnvFile() }),
});
// Queued-message notice (GST-3049): when OpenClaw queues an owner's message
// behind a run that started a minute or more earlier, say so in that chat.
// The group-guard plugin's owner-inbound marks say whose message it was.
const listGatewaySessionsForNotices = async (params) => {
  const { ok, body } = await require("./server/gateway-call").callGateway(clawCmd, "sessions.list", params);
  return ok ? body : null;
};
const sendTelegramNotice = ({ accountId, chatId, threadId, text }) => {
  const api = require("./server/routes/telegram").resolveStrictAccountTelegramApi(accountId, telegramApi, {
    readConfig: readModelConfig,
  });
  if (!api) return Promise.reject(new Error("Telegram account has no configured bot token"));
  return api.sendMessage(chatId, text, threadId ? { messageThreadId: Number(threadId) } : {});
};
const readTelegramOwnerIds = () => require("./server/telegram-groups").resolveAllOwnerIds(readModelConfig());
const readTelegramAccountIds = () => {
  const accounts = readModelConfig()?.channels?.telegram?.accounts;
  const ids = accounts && typeof accounts === "object" ? Object.keys(accounts) : [];
  return ["default", ...ids];
};
const isBlockedTelegramGroup = (chatId) => {
  const tgGroups = require("./server/telegram-groups");
  try {
    // Missing group-rules.json (fresh install) returns emptyState() here;
    // catch runs only when the rules file exists and is unreadable/corrupt.
    const state = tgGroups.readState({ rootDir: constants.kRootDir });
    return tgGroups.isBlockedGroupRecord(state.groups?.[chatId]);
  } catch {
    try {
      const { lastGoodPath } = tgGroups.resolveStatePaths(constants.kRootDir);
      const saved = JSON.parse(fs.readFileSync(lastGoodPath, "utf8"));
      if (!saved || typeof saved !== "object" || Array.isArray(saved)) return true;
      if (saved.groups !== undefined && (!saved.groups || typeof saved.groups !== "object" || Array.isArray(saved.groups))) {
        return true;
      }
      return tgGroups.isBlockedGroupRecord(saved.groups?.[chatId]);
    } catch {
      return true;
    }
  }
};
const queuedMessageNotice = require("./server/queued-message-notice").createQueuedMessageNotice({
  listSessions: listGatewaySessionsForNotices,
  sendTelegram: sendTelegramNotice,
  readOwnerIds: readTelegramOwnerIds,
  insertEvent: insertWatchdogEvent,
});
// Deterministic subagent-spawn ack (GST-5668): coalesces parallel background
// subagent launches in a Telegram chat/topic and sends one fixed human line.
const subagentSpawnAck = require("./server/subagent-spawn-ack").createSubagentSpawnAck({
  listSessions: listGatewaySessionsForNotices,
  sendTelegram: sendTelegramNotice,
  readOwnerIds: readTelegramOwnerIds,
  readAccountIds: readTelegramAccountIds,
  isBlockedGroup: isBlockedTelegramGroup,
  insertEvent: insertWatchdogEvent,
});
registerDisposable("subagentSpawnAck", () => subagentSpawnAck.stop());
// AgentRun reporter (GST-2907): posts finished OpenClaw turns to AgentRun as
// SDK runs, metadata only unless a cron job is on the content list. Off
// unless ALPHACLAW_AGENTRUN_URL is set; never on a turn's path.
const agentrunReporter = require("./server/agentrun-reporter").createAgentrunReporter({
  rootDir: constants.kRootDir,
  readCronJobs: () => require("./server/cron-store").readCronStore({ openclawDir: constants.OPENCLAW_DIR }).jobs,
  readOpenclawConfig: () => require("./server/openclaw-config").readOpenclawConfig({ openclawDir: constants.OPENCLAW_DIR, fallback: null }),
  scrub: (text) => {
    const { redactSecrets, redactSecretShapes } = require("./server/utils/redact");
    return redactSecretShapes(redactSecrets(text, { secrets: collectRedactionSecrets({ env: process.env, envFileVars: readEnvFile() }) }));
  },
});
agentrunReporter.start();
registerDisposable("agentrunReporter", () => agentrunReporter.stop());
setGatewayRestartRequestedHandler((payload) => {
  restartLoopWatch.onRestartRequested();
  mcpWatch.onRestartRequested();
  gatewayDowntimeNote.onRestartRequested(payload);
});
// OpenClaw's restart recovery restarts an interrupted Doctor turn that
// AlphaClaw already marked failed; this stops that exact run once the
// gateway is ready.
const { createResumedDoctorTurnStop, createCutOffRunCheck, createEventStopReader } = require("./server/doctor/resumed-turns");
const resumedDoctorTurns = createResumedDoctorTurnStop({
  clawCmd,
  getActiveRunId: () => doctorService.getActiveRunId(),
  mayHaveCutOffRun: createCutOffRunCheck({ listRuns: () => listDoctorRunSummaries({ limit: 10 }) }),
  probeReadiness: require("./server/gateway-readiness").probeGatewayReadiness,
  resolveReadyzUrl: () => `${getGatewayUrl()}/readyz`,
  insertEvent: insertWatchdogEvent,
  listStoppedSince: createEventStopReader(getRecentEvents),
});
setGatewayLaunchHandler((payload) => {
  watchdog.onGatewayLaunch(payload);
  void sessionWedgeSweep.onGatewayLaunch(payload);
  void restartRequiredLaunchClear.onGatewayLaunch(payload);
  restartLoopWatch.onGatewayLaunch();
  mcpWatch.onGatewayLaunch(payload);
  void gatewayDowntimeNote.onGatewayLaunch(payload);
  void resumedDoctorTurns.onGatewayLaunch(payload);
  requiredPluginsGuard.onGatewayReady(payload);
  void oauthCallbackSmoke.onGatewayLaunch(payload);
});
// Prelaunch hook outcomes (ALPHACLAW_GATEWAY_PRELAUNCH_HOOK): ledger row +
// watchdog narration on every outcome; a refused/failed hook (launch aborted)
// also notifies operators through the durable outbox — important class,
// deduped on `prelaunch-hook-<code>-<site>`.
setGatewayPrelaunchHookHandler(
  createGatewayPrelaunchHookHandler({
    watchdog,
    notify: (message, opts) => upgradeNotifier.notify(message, opts),
    onOpenclawPackageRefused: () => armOpenclawPackageWatch(),
  }),
);
// The pinned OpenClaw package (ALPHACLAW_OPENCLAW_PACKAGES): after a refusal
// the file itself can clear (missing, wrong sha, unsafe mode), AlphaClaw
// restarts itself once the file verifies again, so the next start applies it.
// The watch is armed at boot and again when a launch's re-apply of an edited
// package is refused for its file (GST-3061). When the setting was removed,
// the owner hears once that the stock build runs.
let stopOpenclawPackageWatch = () => {};
const armOpenclawPackageWatch = () => {
  try {
    stopOpenclawPackageWatch();
    stopOpenclawPackageWatch = require("./server/openclaw-package-override").watchForPackageRestore({
      managedDir: constants.kOpenclawManagedDir,
      openclawDir: constants.OPENCLAW_DIR,
      onRestorable: () => {
        void alphaclawVersionService.restartProcess();
      },
    });
  } catch (error) {
    console.warn(`[alphaclaw] openclaw package watch not started: ${error.message}`);
  }
};
try {
  const openclawPackageOverride = require("./server/openclaw-package-override");
  const packageVerdict = openclawPackageOverride.readVerdict({ managedDir: constants.kOpenclawManagedDir });
  for (const notice of openclawPackageOverride.describeOpenclawPackageNotices(packageVerdict)) {
    Promise.resolve(upgradeNotifier.notify(notice.message, { eventType: "openclaw_package", id: notice.id })).catch(() => {});
  }
} catch (error) {
  console.warn(`[alphaclaw] openclaw package notices not sent: ${error.message}`);
}
armOpenclawPackageWatch();
registerDisposable("openclawPackageWatch", () => stopOpenclawPackageWatch());
// Order matters (A23): token → skill → bootstrap. The bootstrap TOOLS.md
// stanza is conditional on the agent-admin skill being installed, so the
// skill must exist first or the stanza misses on first enable.
const syncAgentAdminArtifacts = () => {
  try {
    const {
      isAgentAdminEnabled,
    } = require("./server/alphaclaw-config");
    const tokenStore = require("./server/agent-admin/token-store");
    const openclawDir = constants.OPENCLAW_DIR;
    if (isAgentAdminEnabled({ openclawDir })) {
      const { error } = tokenStore.ensureToken({ openclawDir });
      if (error) {
        insertWatchdogEvent({
          eventType: "agent_admin",
          source: "agent-admin",
          status: "failed",
          details: { phase: "token_mint_failed", error: error.message },
        });
      }
    } else {
      tokenStore.removeToken({ openclawDir });
    }
    // Skill install/unlink AFTER the token exists (A23 ordering).
    const {
      installAlphaclawAdminSkill,
    } = require("./server/agent-admin/skill");
    installAlphaclawAdminSkill({ fs, openclawDir });
  } catch (e) {
    console.error("[agent-admin] artifact sync error:", e.message);
  }
};
const doSyncPromptFiles = () => {
  const setupUiUrl = resolvePageUrl();
  ensureOpenclawRuntimeArtifacts({
    fs,
    openclawDir: constants.OPENCLAW_DIR,
  });
  syncAgentAdminArtifacts();
  syncBootstrapPromptFiles({
    fs,
    workspaceDir: constants.WORKSPACE_DIR,
    baseUrl: setupUiUrl,
    // Hardening sync failures are flagship-feature breakage — surface them in
    // the Watchdog event log, not just the console.
    onFailure: (stage, error) => {
      try {
        insertWatchdogEvent({
          eventType: "bootstrap_sync",
          source: stage,
          status: "failed",
          details: { message: error?.message || String(error) },
        });
      } catch {}
    },
    // A bootstrap file OpenClaw will cut: one event per condition, naming the
    // sections that will not reach the agent.
    onOverCap: ({ path: filePath, chars, capChars, sections }) => {
      try {
        insertWatchdogEvent({
          eventType: "bootstrap_budget",
          source: filePath,
          status: "warning",
          details: { chars, capChars, sections },
        });
      } catch {}
    },
  });
  installGogCliSkill({ fs, openclawDir: constants.OPENCLAW_DIR });
};
const {
  readOpenclawConfig,
  readOpenclawConfigForWrite,
} = require("./server/openclaw-config");
const topicDiscovery = createTopicDiscoveryService({
  canSweep: () => {
    return !shutdownAbort.signal.aborted &&
      require("./server/boot-phase").getBootPhase().phase === "ready";
  },
  openclawDir: constants.OPENCLAW_DIR,
  topicRegistry,
  usageDb: { getTelegramSessionKeysAfterId },
  readConfig: () =>
    readOpenclawConfig({ openclawDir: constants.OPENCLAW_DIR, fallback: {} }),
  readNameCache: readTopicNameCache,
  resolveAccountIdForGroup,
  parseTelegramSessionKey,
  syncPromptFiles: doSyncPromptFiles,
  // Raw-notifier wrapper (bypasses the outbox): the shared policy wrapper
  // applies the SAME gate as the central pipeline — master + verbose + audit
  // exemption, fail-open — so this path can never drift from it.
  notify: wrapRawNotifierWithPolicy((message, opts) =>
    watchdogNotifier.notify(message, opts),
  ),
  logEvent: ({ status, source, details }) => {
    try {
      insertWatchdogEvent({
        eventType: "topic_discovery",
        source,
        status,
        details,
      });
    } catch {}
  },
});
topicDiscovery.start();
registerDisposable("topicDiscovery", () => topicDiscovery.stop());
// Issue #140: a refused or failing `alphaclaw git-sync` (usually the cron
// run) becomes one notification per episode instead of a log line only.
const { createGitSyncHealth } = require("./server/git-sync-health");
const gitSyncHealth = createGitSyncHealth({
  openclawDir: constants.OPENCLAW_DIR,
  notify: (message, opts) => upgradeNotifier.notify(message, opts),
  recordEvent: (event) => insertWatchdogEvent(event),
});
gitSyncHealth.start();
registerDisposable("gitSyncHealth", () => gitSyncHealth.stop());
// GST-2960: push checkouts listed in alphaclaw.json gitPushChecks (and, since
// GST-3351, every github.com checkout found under gitPushChecks.discover) get
// a read-only credential-routing, ls-remote, write-path and unpushed-commit
// check once the gateway is ready and on a timer, run in the gateway's environment. GST-3351:
// each check first keeps AlphaClaw's managed GitHub credential helper
// (alphaclaw.json gitCredentials) in place.
const gitPushChecks = require("./server/git-push-checks").createGitPushChecks({
  openclawDir: constants.OPENCLAW_DIR,
  readConfig: () => require("./server/alphaclaw-config").readAlphaclawConfig({ openclawDir: constants.OPENCLAW_DIR }).gitPushChecks,
  getEnv: gatewayEnv,
  notify: (message, opts) => upgradeNotifier.notify(message, opts),
  recordEvent: (event) => insertWatchdogEvent(event),
  managedCredentials: require("./server/git-credentials").createManagedGitCredentials({
    openclawDir: constants.OPENCLAW_DIR,
    configPath: require("./server/alphaclaw-config").resolveAlphaclawConfigPath({ openclawDir: constants.OPENCLAW_DIR }),
    envFilePath: constants.ENV_FILE_PATH,
    readConfig: () => require("./server/alphaclaw-config").readAlphaclawConfig({ openclawDir: constants.OPENCLAW_DIR }).gitCredentials,
    refusedEnvKeys: require("./server/gateway-env-policy").kBlankedGatewayEnvKeys,
    notify: (message, opts) => upgradeNotifier.notify(message, opts),
  }),
});
afterGatewayReady.run(() => gitPushChecks.start());
registerDisposable("gitPushChecks", () => gitPushChecks.stop());
// GST-3436: fix probes. alphaclaw.json fixProbes lists read-only checks, each
// tied to the issue whose fix it proves; they run 10 min after the gateway
// first answers ready (20 min after start if it never does), daily and on
// demand, and tell the owner once per cause when one turns red.
const fixProbes = require("./server/fix-probes").createFixProbes({
  openclawDir: constants.OPENCLAW_DIR,
  workspaceDir: constants.WORKSPACE_DIR,
  readConfig: () => require("./server/alphaclaw-config").readAlphaclawConfig({ openclawDir: constants.OPENCLAW_DIR }).fixProbes,
  readLogFile: () => require("./server/openclaw-config").readOpenclawConfig({ openclawDir: constants.OPENCLAW_DIR })?.logging?.file || null,
  summarizeHookDeliveries,
  readRelayLongReplies: ({ days, nowMs }) => {
    if (!relayService.config.enabled) return null;
    return relayService.getStore()?.readLongReplies({ days, nowMs }) ?? undefined;
  },
  notify: (message, opts) => upgradeNotifier.notify(message, opts),
  insertEvent: (event) => insertWatchdogEvent(event),
});
fixProbes.start();
registerDisposable("fixProbes", () => fixProbes.stop());
// Telegram group rules (GST-1975 PR 1): the Groups API's service, and the
// join watcher that reads OpenClaw's file log for groups the bot was added
// to, tells the owner once per new group and leaves blocked groups again.
const telegramHostConsent = require("./server/telegram-host-consent").createEnvHostConsentHook({
  rootDir: constants.kRootDir,
  openclawDir: constants.OPENCLAW_DIR,
});
const telegramGroups = require("./server/telegram-groups").createTelegramGroups({
  openclawDir: constants.OPENCLAW_DIR,
  rootDir: constants.kRootDir,
  telegramApi,
  resolveTelegramApi: (accountId, { cfg } = {}) =>
    require("./server/routes/telegram").resolveStrictAccountTelegramApi(accountId, telegramApi, {
      readConfig: () => cfg ?? readModelConfig(),
    }),
  validatePatch: require("./server/telegram-groups").createOpenclawPatchValidator({ execFileCmd, gatewayEnv }),
  readGatewayRpc: (method, params, opts) => chatWsService.readGatewayRpc(method, params, opts),
  notify: (message, opts) => upgradeNotifier.notify(message, opts),
  mutationLock: configMutationLock,
  ...(telegramHostConsent ? { hostConsent: telegramHostConsent } : {}),
});
// Group display names (ALPH-GROUPS-288760 part 1a): memory only, display
// only, fed by a read-only fetcher built here from the bot the gateway uses
// for each account. The names code never holds the shared client.
const telegramDisplayNames = require("./server/telegram-display-names").createTelegramDisplayNames({
  resolveFetcher: require("./server/telegram-names-fetcher").createNamesFetcherResolver({
    getDefaultToken: getTelegramToken,
    readConfig: readModelConfig,
  }),
});
try {
  telegramGroups.syncOwners();
} catch (error) {
  console.log("[alphaclaw] telegram groups: could not sync owners: " + String(error?.message || error).slice(0, 200));
}
const telegramJoinWatch = require("./server/telegram-join-watch").createTelegramJoinWatch({
  openclawDir: constants.OPENCLAW_DIR,
  rootDir: constants.kRootDir,
  groups: telegramGroups,
  notify: (message, opts) => upgradeNotifier.notify(message, opts),
});
telegramJoinWatch.start();
registerDisposable("telegramJoinWatch", () => telegramJoinWatch.stop());
const {
  isAuthorizedRequest,
  isAdminRequest,
  requireAdmin,
  resolveRequestIdentity,
  resolveProxyIdentity,
  gmailWatchService,
  restartScheduler,
  runOnboardedBootSequence: runOnboardedBoot,
} = registerServerRoutes({
  requiredPluginsGuard,
  bootSignal: shutdownAbort.signal,
  listGatewaySessionRows: () => chatWsService.listSessionRows(),
  readGatewayRpc: (method, params, opts) => chatWsService.readGatewayRpc(method, params, opts),
  getChatActivityCounts: () => chatWsService.getChatActivityCounts(),
  inspectGatewayPresence,
  checkGracefulAskEligibility,
  prepareGatewayLaunch,
  getBoxLock,
  getManagedGatewayGeneration,
  computeCurrentLaunchInputsHash,
  mcpWatch,
  modelCheck,
  modelFailureWatch,
  toolInventory,
  resolveDoctorTimeoutMs,
  checkUpgradeDisk,
  runDoctorFix: (options) => runStreamedDoctorFix(options),
  app,
  fs,
  constants,
  probeGatewayTcp,
  gatewayLifecycleLock,
  gatewayStatePersistPath: path.join(constants.ALPHACLAW_DIR, "gateway-state.json"),
  loginThrottle,
  membersStore,
  readTeamSettings: readTeamSettingsFromConfig,
  readDiskFullNotice: () => publicDiskFullNotice.read(),
  onMemberActivity: (identity) => teamPresence.touch(identity),
  onLogout: (event) => authSessionEvents.emit(kLogoutEvent, event),
  authSessionEvents,
  // Late-bound: the team gateway-config service is constructed after routes
  // register; the hook resolves through this holder at call time.
  onMemberRosterChanged: (event) => teamHooks.onMemberRosterChanged(event),
  shellCmd,
  execFileCmd,
  clawCmd,
  clawCmdWithRetry,
  gogCmd,
  gatewayEnv,
  gatewayLaunchEnv,
  parseJsonFromNoisyOutput,
  normalizeOnboardingModels,
  authProfiles,
  readEnvFile,
  readEnvFileStrict,
  writeEnvFile,
  updateEnvFile,
  mutationLock: configMutationLock,
  reloadEnv,
  isOnboarded,
  isGatewayRunning,
  resolveGithubRepoUrl,
  resolveModelProvider,
  ensureGatewayProxyConfig,
  isOpenAiCompatApiEnabled: isOpenAiCompatApiCurrentlyEnabled,
  openAiCompatApiThrottle,
  agentAdminThrottle,
  getBaseUrl,
  startGateway,
  ensureManagedExecDefaults: () =>
    ensureManagedExecDefaults({
      fsModule: fs,
      openclawDir: constants.OPENCLAW_DIR,
      resolveExecApprovalsBackend: openclawStateEra.resolveExecApprovalsBackend,
      // Auto-fix announcements (stray-file reap/merge) ride the durable
      // outbox; upgradeNotifier exists at module init, before the boot
      // sequence runs this, and enqueue is durable pre-drain.
      notify: (message, opts) => upgradeNotifier.notify(message, opts),
    }),
  resolveExecApprovalsBackend: openclawStateEra.resolveExecApprovalsBackend,
  ensureUsageTrackerPluginConfig: () =>
    ensureUsageTrackerPluginConfig({
      fsModule: fs,
      openclawDir: constants.OPENCLAW_DIR,
    }),
  resolveSetupUrl,
  resolvePageUrl,
  tailnetPageUrl: tailnetPage.pageUrl,
  signIns,
  resolveSignInAddress: tailnetPage.clientAddressOf,
  syncChannelConfig,
  getChannelStatus,
  openclawVersionService,
  alphaclawVersionService,
  restartGateway,
  restartRequiredState,
  topicRegistry,
  createPkcePair,
  parseCodexAuthorizationInput,
  getCodexAccountId,
  readGoogleCredentials,
  getApiEnableUrl,
  telegramApi,
  telegramGroups,
  telegramDisplayNames,
  doSyncPromptFiles,
  getRequests,
  getRequestById,
  getHookSummaries,
  deleteRequestsByHook,
  createOauthCallback,
  getOauthCallbackByHook,
  getOauthCallbackById,
  rotateOauthCallback,
  deleteOauthCallback,
  markOauthCallbackUsed,
  watchdog,
  watchdogNotifier,
  getRecentEvents,
  readLogTail,
  watchdogTerminal,
  // Late-bound: serverLifecycle is created after routes register.
  getRejectionStats: () =>
    serverLifecycle?.getRejectionStats?.() || { total: 0, inWindow: 0 },
  incidentsDb: watchdogDb,
  claudeCodeLocalService,
  sidecarService,
  relayService,
  relayRemote,
  guestWrites,
  relayRouteOf: (req) => (relayTailnetIngress.identityOf(req) ? "tailnet" : "public"),
  deployAnnouncer,
  fixProbes,
  watchdogOverseer,
  readWatchdogOverseerEnabled: () =>
    readWatchdogOverseerEnabled({ openclawDir: constants.OPENCLAW_DIR }),
  updateWatchdogOverseerEnabled: ({ enabled }) =>
    updateWatchdogOverseerEnabled({
      openclawDir: constants.OPENCLAW_DIR,
      enabled,
    }),
  readWatchdogMemorySettings: () =>
    readWatchdogMemorySettings({ openclawDir: constants.OPENCLAW_DIR }),
  updateWatchdogMemorySettings: ({ enabled, autoRestart, budgetMb, maxRestartsPerDay }) =>
    updateWatchdogMemorySettings({
      openclawDir: constants.OPENCLAW_DIR,
      enabled,
      autoRestart,
      budgetMb,
      maxRestartsPerDay,
    }),
  getDailySummary: readDailySummary,
  getSessionsList,
  getSessionDetail,
  getSessionTimeSeries,
  cronService,
  doctorService,
  afterGatewayReady,
  doctorAutoRunSettings: {
    read: readDoctorAutoRun,
    update: (enabled) =>
      require("./server/alphaclaw-config").updateDoctorAutoRunEnabled({
        openclawDir: constants.OPENCLAW_DIR,
        enabled,
      }),
  },
  doctorScanSettings: {
    read: () =>
      require("./server/alphaclaw-config").readDoctorScanConfig({
        openclawDir: constants.OPENCLAW_DIR,
      }),
    update: ({ maxFiles, maxFileMb } = {}) =>
      require("./server/alphaclaw-config").updateDoctorScanConfig({
        openclawDir: constants.OPENCLAW_DIR,
        maxFiles,
        maxFileMb,
      }),
    // One locked RMW for mixed toggle+caps bodies — never half-applies.
    updateCombined: ({ autoRunEnabled, maxFiles, maxFileMb } = {}) =>
      require("./server/alphaclaw-config").updateDoctorSettingsConfig({
        openclawDir: constants.OPENCLAW_DIR,
        autoRunEnabled,
        maxFiles,
        maxFileMb,
      }),
  },
  agentsService,
  agentDeleter,
  operationEvents,
  openclawRuntime,
  openclawFeatureGates,
  operatorsStore,
  upgradeNotifier,
  gatewayMedic,
  // #76: the listening-path closer + boot-report server phase run as the
  // first steps of the onboarded boot sequence (startup.js fixes the order),
  // then the once-per-pin doctor migration.
  bootSteps: {
    ...bootReportSteps,
    readPreUpgradeConfigHold: () =>
      require("./server/openclaw-package-override").readPreUpgradeConfigHold({
        managedDir: constants.kOpenclawManagedDir,
      }),
    reportOpenclawPackageHold: () => reportOpenclawPackageHold(),
    runBootMigration: async ({ operation, timeoutMs, onDoctorStart = null, onActivity = null, onProgress = null } = {}) => {
      // A crash mid-repair can strand openclaw.json.last-good in quarantine;
      // put it back before doctor runs again.
      try {
        const quarantine = serverDoctorGuard.recoverQuarantinedLastGood();
        if (quarantine?.recovered > 0) {
          console.log(`[alphaclaw] recovered ${quarantine.recovered} stranded openclaw.json.last-good file(s) from an interrupted repair`);
        }
      } catch {}
      try {
        const bootOpenclawVersion = openclawRuntime.getInfo().installedVersion ?? "";
        if (isStreamingArchivePin(bootOpenclawVersion)) {
          relocateOpenclawArchiveReadCache({ openclawVersion: bootOpenclawVersion });
        }
      } catch {}
      return runBootMigration({
        managedDir: constants.kOpenclawManagedDir,
        openclawDir: constants.OPENCLAW_DIR,
        installedVersion: openclawRuntime.getInfo().installedVersion,
        alphaclawVersion: require("../package.json").version,
        runDoctorFix: runStreamedDoctorFix,
        operation,
        timeoutMs,
        onDoctorStart: (info) => {
          onDoctorStart?.(info);
          if (!info?.fromVersion || info.fromVersion === info.toVersion) return;
          const lastDurationMs = require("./server/openclaw-boot-migration").readMigrationRecord({
            managedDir: constants.kOpenclawManagedDir,
          }).lastPinUpgrade?.durationMs ?? null;
          let disk = null;
          try {
            disk = checkUpgradeDisk();
          } catch {}
          void deployAnnouncer.onDataUpgradeStart({ ...info, lastDurationMs, diskCheck: disk });
        },
        onActivity,
        onProgress,
        notify: (message, opts) => upgradeNotifier.notify(message, opts),
      });
    },
  },
  proxy,
  oauthCallbackProxyTimeoutMs: kProxyTimeoutMs,
  getGatewayUrl,
  SETUP_API_PREFIXES,
  webhookMiddleware,
  hookIngress,
  topicDiscovery,
});
// Team routes (4.5): roster, invites, enable/disable — mounted after the auth
// + role-matrix middleware, admin-gated per mutation inside the module.
{
  const { updateOpenclawConfig } = require("./server/openclaw-config");
  const { updateTeamSettings } = require("./server/alphaclaw-config");
  const { createTeamStateStore } = require("./server/team/state");
  const { createTeamGatewayConfig } = require("./server/team/gateway-config");
  const { createTeamService } = require("./server/team-service");
  const { registerTeamRoutes } = require("./server/routes/team");
  const teamStateStore = createTeamStateStore({ rootDir: constants.kRootDir });
  const teamGatewayConfig = createTeamGatewayConfig({
    openclawDir: constants.OPENCLAW_DIR,
    updateOpenclawConfig,
    teamStateStore,
    membersStore,
  });
  // Transition facade: enable/disable run snapshot -> write-from-roster ->
  // restart -> identity probe -> auto-restore, under a mutex.
  const teamService = createTeamService({
    fsModule: fs,
    openclawDir: constants.OPENCLAW_DIR,
    restartGateway,
    // Own the entire auth transition, including an authorized restore.
    withGatewayTransition: async (run) => {
      const hold = await gatewayLifecycleLock.acquire("team_transition", {
        leaseMs: 2 * constants.kGatewayRestartOperationBudgetMs + 60_000,
      });
      try {
        gatewayMutationPolicy.assert({ hold });
        return await run({
          assertCanMutate: () => gatewayMutationPolicy.assert({ hold }),
          restartGateway: (options) => gatewayMutationPolicy.restart({ hold, restartGateway, options }),
        });
      } finally {
        hold();
      }
    },
    getGatewayUrl,
    membersStore,
    applyTeamGatewayConfig: (options) => teamGatewayConfig.applyTeamGatewayConfig(options),
    // The automatic auth restore after a failed enable announces itself via
    // the durable outbox (an auto-fix on the operator's gateway config).
    notify: (message, opts) => upgradeNotifier.notify(message, opts),
  });
  // E-C8: invite acceptance mutates the roster outside the admin routes —
  // rebuild the gateway auth from the roster and flag the restart.
  teamHooks.onMemberRosterChanged = async () => {
    let restartRequired = false;
    try {
      restartRequired = await teamService.reconcileRoster();
    } catch (error) {
      restartRequired = error instanceof GatewayMutationBlockedError;
      throw error;
    } finally {
      if (restartRequired) {
        try { restartRequiredState?.markRequired?.("team_member_accepted"); } catch {}
      }
    }
  };
  registerTeamRoutes({
    app,
    requireAdmin,
    membersStore,
    teamStateStore,
    teamService,
    presence: teamPresence,
    readTeamSettings: readTeamSettingsFromConfig,
    updateTeamSettings: ({ enabled, disableLegacyLogin }) =>
      updateTeamSettings({
        openclawDir: constants.OPENCLAW_DIR,
        enabled,
        disableLegacyLogin,
      }),
    restartRequiredState,
    openclawCapabilities,
    insertWatchdogEvent,
    resolveSetupUrl: resolvePageUrl,
    // Role changes, disable, remove, team-off and the legacy-login lockdown
    // end sessions; their sockets close like a logout's.
    onSessionsEnded: (event) => authSessionEvents.emit(kLogoutEvent, event),
  });
}
// Buzz channel wizard (5.2): resumable server-side setup state machine.
{
  const { createRunStream } = require("./server/openclaw-run-stream");
  const { createTeamStateStore } = require("./server/team/state");
  const { createBuzzSetup, kBuzzStateFileName } = require("./server/buzz-setup");
  const { registerBuzzRoutes } = require("./server/routes/buzz");
  const buzzSetup = createBuzzSetup({
    openclawDir: constants.OPENCLAW_DIR,
    stateStore: createTeamStateStore({
      rootDir: constants.kRootDir,
      fileName: kBuzzStateFileName,
    }),
    runStream: createRunStream(),
    clawCmd,
    gatewayEnv,
    restartRequiredState,
  });
  registerBuzzRoutes({ app, requireAdmin, buzzSetup });
}
// Pinned OpenClaw capabilities (routes/openclaw-capabilities.js).
// Registered here, after every API route module and before express.static.
{
  const { registerOpenclawCapabilitiesRoutes } = require("./server/routes/openclaw-capabilities");
  registerOpenclawCapabilitiesRoutes({ app, openclawCapabilities });
}
// Static assets come AFTER the API routes: with static first, every API call
// paid a filesystem stat against public/ before reaching its handler.
app.use(express.static(path.join(__dirname, "public")));
app.get("/api/chat/history", async (req, res) => {
  const upgradeReq = {
    headers: req.headers,
    path: req.path,
    query: req.query || {},
  };
  if (!isAuthorizedRequest(upgradeReq)) {
    return res.status(401).json({ ok: false, error: "Unauthorized" });
  }
  if (!isAdminRequest(upgradeReq)) {
    return res.status(403).json({
      ok: false,
      error: "Admin access required",
      code: "admin_required",
    });
  }
  const sessionKey = String(req.query?.sessionKey || "").trim();
  if (!sessionKey) {
    return res.status(400).json({ ok: false, error: "sessionKey is required" });
  }
  if (!chatProtocol.isValidId(sessionKey)) {
    return res.status(400).json({ ok: false, error: "sessionKey is invalid" });
  }
  try {
    const { messages, rawHistory, markers, truncated } =
      await chatWsService.fetchHistory(sessionKey);
    return res.json({
      ok: true,
      sessionKey,
      messages,
      markers: markers || [],
      rawHistory,
      truncated: truncated === true,
    });
  } catch (err) {
    // Classified message only — raw gateway error text can carry prompts,
    // paths, or tokens (same rule as the WS path).
    return res.status(502).json({
      ok: false,
      error: classifyChatError(err).message || "Could not load chat history",
    });
  }
});

// Unknown /api routes answer JSON 404/405 instead of Express's HTML page.
// Mounted after every /api route; requireAuth runs first, so only an
// authenticated caller ever gets here (api-route-miss.js).
app.use("/api", apiRouteMissHandler);

app.use(createTerminalErrorHandler({ diskFullNotice: publicDiskFullNotice }));

const server = http.createServer(app);
httpServer = server;
createWatchdogTerminalWsBridge({
  server,
  proxy,
  getGatewayUrl,
  isAuthorizedRequest,
  isAdminRequest,
  watchdogTerminal,
  chatWsService,
  resolveProxyIdentity,
  getTrustedBrowserOrigin: resolveSetupUrl,
  resolveRequestIdentity,
  authSessionEvents,
  isPageRequest: tailnetPage.isPageRequest,
});

// Honest boot status (PR 3): the process's boot timeline begins at listen —
// the port bind proved this is the admitted instance (bin's boot-instance
// guard refused any second start before this module loaded), so the one
// thing it persists, boot-history.json, can never come from a refused start.
// The pre-listen work is its Preparing stage, measured from the process start.
const bootProgress = require("./server/boot-progress");
const beginBootProgress = (onboarded) =>
  bootProgress.beginBootTimeline({
    bootId: getProcessBootId(),
    startedAtMs: processStartedAtMs,
    cause: bootCause,
    // Updating AlphaClaw when the bin phase recorded the first boot of this
    // version; a version-change Doctor promotes it to Upgrading OpenClaw.
    kind: bootReportWriter?.readOwnReport?.()?.alphaclaw?.firstBootOfVersion === true
      ? "updating_alphaclaw"
      : "restarting",
    managedDir: constants.kOpenclawManagedDir,
    readVersions: () => ({
      alphaclaw: require("../package.json").version,
      openclaw: openclawRuntime.getInfo().installedVersion || null,
    }),
    readSources: () => ({
      bootPhase: require("./server/boot-phase").getBootPhase(),
      watchdog: watchdog.getStatus(),
      activeOperation: gatewayLifecycleLock.getActiveOperation?.() || null,
    }),
    readyBudgetMs: constants.kGatewayRestartReadyTimeoutMs,
    onboarded,
  });
require("./server/gateway").setGatewayOutputObserver((text) => {
  bootProgress.getBootTimeline()?.noteGatewayOutput(text);
  restartLoopWatch.observeGatewayOutput(text);
  sessionWedgeSweep.observeGatewayOutput(text);
  mcpWatch.observeGatewayOutput(text);
  modelFailureWatch.observeGatewayOutput(text);
  queuedMessageNotice.observeGatewayOutput(text);
  subagentSpawnAck.observeGatewayOutput(text);
});

serverLifecycle = createServerLifecycle({
  server,
  PORT,
  isOnboarded,
  runOnboardedBootSequence: () => runOnboardedBoot({ progress: beginBootProgress(true) }),
  onShutdownStart: ({ code, reason }) => {
    toolInventory.recordSnapshot({ reason: "shutdown" });
    writeShutdownRecord({ managedDir: constants.kOpenclawManagedDir, kind: "shutdown", reason, code });
    requiredPluginsGuard.stop();
    return deployAnnouncer.onShutdown({ reason });
  },
  onListening: () => {
    beginBootProgress(false);
    return runOnboardedBoot();
  },
  // Sidecars stop beside the gateway, inside the same shutdown deadline.
  // Reset tailnet serve before sidecars stop relay-tailscaled so the CLI can
  // reach the live daemon and never stalls later in disposeAll().
  stopGateway: async ({ deadlineAt = null } = {}) => {
    const [gateway] = await Promise.allSettled([
      stopGatewayForShutdown({ deadlineAt }),
      (async () => {
        try {
          await relayTailnet?.stop?.();
        } catch {}
        await sidecarService.stopAll({ reason: "shutdown" });
      })(),
    ]);
    if (gateway.status === "rejected") throw gateway.reason;
    return gateway.value;
  },
  stopRestartScheduler: () => {
    restartScheduler?.beginDrain?.();
  },
  stopWatchdog: () => {
    shutdownAbort.abort("shutdown");
    bootProgress.getBootTimeline()?.abort("shutdown");
    return Promise.allSettled([
      watchdog.stop(),
      gatewayLifecycleLock.cancelActiveCleanup("shutdown"),
    ]);
  },
  // Synchronous last-ditch reap for the abandoned-drain escape hatches
  // (supervisor-aware: an adopted launcher reaps its own gateway, issue #56).
  killGatewayNow: killManagedGatewayChildNow,
  gmailWatchService,
  watchdogTerminal,
  disposeServices: () => disposeAll(),
  flushLogs: () => flushLogWriter(),
});
serverLifecycle.installCrashGuards();
server.once("listening", () => {
  tailnetPage.start({ mainServer: server });
  void sidecarService
    .start()
    .catch((error) => {
      console.error(`[sidecar] start failed: ${error?.message || error}`);
    })
    .then(() => {
      if (isOnboarded()) startRelay();
    });
});
serverLifecycle.startListening();
