const os = require("os");
const path = require("path");
const kBrowseFilePolicies = require("../public/shared/browse-file-policies.json");
const {
  parsePositiveInt,
  readClampedEnvSeconds,
  readClampedEnvCount,
  readClampedNonNegativeEnvNumber,
} = require("./utils/number");

// Portable root directory: --root-dir flag sets ALPHACLAW_ROOT_DIR before require
const kRootDir =
  process.env.ALPHACLAW_ROOT_DIR || path.join(os.homedir(), ".alphaclaw");
const ALPHACLAW_DIR = kRootDir;
const kPackageRoot = path.resolve(__dirname, "..");
const kNpmPackageRoot = path.resolve(kPackageRoot, "..");
const kSetupDir = path.join(kPackageRoot, "setup");

const PORT = parseInt(process.env.PORT || "3000", 10);
const kDefaultGatewayPort = 18789;
const GATEWAY_HOST = "127.0.0.1";
const OPENCLAW_DIR = path.join(kRootDir, ".openclaw");
const GATEWAY_TOKEN = process.env.OPENCLAW_GATEWAY_TOKEN || "";
const ENV_FILE_PATH = path.join(kRootDir, ".env");
const WORKSPACE_DIR = path.join(OPENCLAW_DIR, "workspace");
const kOnboardingMarkerPath = path.join(ALPHACLAW_DIR, "onboarded.json");
const CODEX_PROFILE_ID = "openai:codex-cli";
const CODEX_OAUTH_CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";
const CODEX_OAUTH_AUTHORIZE_URL = "https://auth.openai.com/oauth/authorize";
const CODEX_OAUTH_TOKEN_URL = "https://auth.openai.com/oauth/token";
const CODEX_OAUTH_REDIRECT_URI = "http://localhost:1455/auth/callback";
const CODEX_OAUTH_SCOPE = "openid profile email offline_access";
const CODEX_JWT_CLAIM_PATH = "https://api.openai.com/auth";
const kCodexOauthStateTtlMs = 10 * 60 * 1000;
const kGoogleOauthStateTtlMs = 10 * 60 * 1000;
/** Hygiene cap for the pending Google OAuth flow map (evict oldest live
 * entry past this — start is admin-gated, so this bounds memory, not DoS). */
const kGoogleOauthMaxPendingFlows = 32;

// TRUST_PROXY_HOPS counts only as a whole number. 0 is a real setting
// (nothing in front of AlphaClaw: a bare Docker or VPS install), so it is
// honored rather than falling back to the default 1, which would trust a
// client's own X-Forwarded-For (ALPH-71 L-5, README). Anything else ("yes",
// "-1", "1.5") counts as not set: the default 1, not a declared proxy chain
// for the sign-in limiter (login-client-ip.js), and one warning at boot.
const parseTrustProxyHops = (value) => {
  const text = String(value ?? "").trim();
  const declared = /^\d+$/.test(text);
  return { hops: declared ? Number.parseInt(text, 10) : 1, declared, invalid: text !== "" && !declared };
};
const kTrustProxyHopsSetting = parseTrustProxyHops(process.env.TRUST_PROXY_HOPS);
if (kTrustProxyHopsSetting.invalid) {
  console.warn(
    "[alphaclaw] TRUST_PROXY_HOPS is not a whole number, so it is ignored and the default of one proxy hop is used. Set it to 0 if nothing sits in front of AlphaClaw, or to the number of proxies.",
  );
}
const kTrustProxyHops = kTrustProxyHopsSetting.hops;
// Read with kTrustProxyHops, at the same first require, so the sign-in limiter
// and Express's trust proxy always agree. A TRUST_PROXY_HOPS that only .env
// sets (loaded after this) changes neither.
const kTrustProxyHopsDeclared = kTrustProxyHopsSetting.declared;
const kLoginWindowMs = parsePositiveInt(
  process.env.LOGIN_RATE_WINDOW_MS,
  10 * 60 * 1000,
);
const kLoginMaxAttempts = parsePositiveInt(
  process.env.LOGIN_RATE_MAX_ATTEMPTS,
  5,
);
const kLoginBaseLockMs = parsePositiveInt(
  process.env.LOGIN_RATE_BASE_LOCK_MS,
  60 * 1000,
);
const kLoginMaxLockMs = parsePositiveInt(
  process.env.LOGIN_RATE_MAX_LOCK_MS,
  15 * 60 * 1000,
);
const kLoginGlobalWindowMs = parsePositiveInt(
  process.env.LOGIN_RATE_GLOBAL_WINDOW_MS,
  kLoginWindowMs,
);
const kLoginGlobalMaxAttempts = parsePositiveInt(
  process.env.LOGIN_RATE_GLOBAL_MAX_ATTEMPTS,
  Math.max(kLoginMaxAttempts * 5, 25),
);
const kLoginGlobalBaseLockMs = parsePositiveInt(
  process.env.LOGIN_RATE_GLOBAL_BASE_LOCK_MS,
  kLoginBaseLockMs,
);
const kLoginGlobalMaxLockMs = parsePositiveInt(
  process.env.LOGIN_RATE_GLOBAL_MAX_LOCK_MS,
  kLoginMaxLockMs,
);
const kLoginCleanupIntervalMs = parsePositiveInt(
  process.env.LOGIN_RATE_CLEANUP_INTERVAL_MS,
  60 * 1000,
);
const kLoginStateTtlMs = Math.max(
  parsePositiveInt(
    process.env.LOGIN_RATE_STATE_TTL_MS,
    Math.max(kLoginWindowMs, kLoginMaxLockMs) * 3,
  ),
  kLoginMaxLockMs,
);
// Rescue-link audit-event write caps (routes/rescue-link.js). These gate
// event WRITES only — never the response — so they are flood control for
// watchdog.db, not auth throttles. Single source of truth: the route wiring
// AND its tests import these, so the pinned windows cannot drift apart.
// Global locks are window-length so the documented per-window bound holds
// (a short lock would reset the window and multiply the effective rate).
const kRescueLinkProbeGate = Object.freeze({
  scope: "rescue-probe",
  windowMs: 5 * 60 * 1000, // 1 probe event / 5 min per client IP
  maxAttempts: 1,
  baseLockMs: 5 * 60 * 1000,
  maxLockMs: 5 * 60 * 1000,
  globalWindowMs: 60 * 60 * 1000, // 12 probe events / hour across all IPs
  globalMaxAttempts: 12,
  globalBaseLockMs: 60 * 60 * 1000,
  globalMaxLockMs: 60 * 60 * 1000,
  // Short store TTL: unlocked per-IP entries are garbage minutes after their
  // window; the sweep + the global-first pre-check together bound the store.
  stateTtlMs: 15 * 60 * 1000,
});
const kRescueLinkRedeemGate = Object.freeze({
  scope: "rescue-redeem",
  windowMs: 60 * 1000, // 1 redeemed event / min per client IP
  maxAttempts: 1,
  baseLockMs: 60 * 1000,
  maxLockMs: 60 * 1000,
  globalWindowMs: 60 * 60 * 1000, // 600 redeemed events / hour across all IPs
  globalMaxAttempts: 600,
  globalBaseLockMs: 60 * 60 * 1000,
  globalMaxLockMs: 60 * 60 * 1000,
  stateTtlMs: 5 * 60 * 1000,
});
const kOpenAiCompatApiRateWindowMs = parsePositiveInt(
  process.env.OPENAI_COMPAT_API_RATE_WINDOW_MS,
  kLoginWindowMs,
);
const kOpenAiCompatApiRateMaxAttempts = parsePositiveInt(
  process.env.OPENAI_COMPAT_API_RATE_MAX_ATTEMPTS,
  10,
);
const kOpenAiCompatApiRateBaseLockMs = parsePositiveInt(
  process.env.OPENAI_COMPAT_API_RATE_BASE_LOCK_MS,
  kLoginBaseLockMs,
);
const kOpenAiCompatApiRateMaxLockMs = parsePositiveInt(
  process.env.OPENAI_COMPAT_API_RATE_MAX_LOCK_MS,
  kLoginMaxLockMs,
);
const kOpenAiCompatApiRateGlobalWindowMs = parsePositiveInt(
  process.env.OPENAI_COMPAT_API_RATE_GLOBAL_WINDOW_MS,
  kOpenAiCompatApiRateWindowMs,
);
const kOpenAiCompatApiRateGlobalMaxAttempts = parsePositiveInt(
  process.env.OPENAI_COMPAT_API_RATE_GLOBAL_MAX_ATTEMPTS,
  Math.max(kOpenAiCompatApiRateMaxAttempts * 10, 100),
);
const kOpenAiCompatApiRateGlobalBaseLockMs = parsePositiveInt(
  process.env.OPENAI_COMPAT_API_RATE_GLOBAL_BASE_LOCK_MS,
  kOpenAiCompatApiRateBaseLockMs,
);
const kOpenAiCompatApiRateGlobalMaxLockMs = parsePositiveInt(
  process.env.OPENAI_COMPAT_API_RATE_GLOBAL_MAX_LOCK_MS,
  kOpenAiCompatApiRateMaxLockMs,
);
const kOpenAiCompatApiRateStateTtlMs = Math.max(
  parsePositiveInt(
    process.env.OPENAI_COMPAT_API_RATE_STATE_TTL_MS,
    Math.max(kOpenAiCompatApiRateWindowMs, kOpenAiCompatApiRateMaxLockMs) * 3,
  ),
  kOpenAiCompatApiRateMaxLockMs,
);

const { kOnboardingModelProviders, mergeCatalogModels, kFallbackOnboardingModels } = require("./onboarding-model-defaults");
/** One shared status compute for all SSE clients + /api/status. */
const kStatusSnapshotIntervalMs = 2 * 1000;
/** /api/status serves the cached snapshot when younger than this. */
const kStatusSnapshotFreshnessMs = 2500;
/** Liveness guarantee: at least one status frame per this window even when
 * nothing changed — clients treat longer silence as a hung stream. */
const kStatusSnapshotHeartbeatMs = 10 * 1000;
/** Upper bound on any single gateway lifecycle operation (restart, repair,
 * apply, boot). A holder that never releases is force-released at expiry so
 * the operation queue cannot deadlock. */
const kGatewayLifecycleLeaseMs = 10 * 60 * 1000;
/** Gateway restart readiness budget (seconds via GATEWAY_RESTART_READY_TIMEOUT,
 * stored as ms). Raised from 120s after the 2026-09-01 incident: a loaded box
 * cold-starting 72 plugins took 90-150s and the timeout escalated a healthy
 * boot to a rescue session. The wait loop returns the instant the port
 * answers, so the budget is a backstop, not a delay. Read at module load — an
 * AlphaClaw process restart is required to change it. Clamped to 30..480s so
 * the derived operation budget below stays coherent with the lifecycle lease. */
const kGatewayRestartReadyTimeoutRawSeconds = parsePositiveInt(
  process.env.GATEWAY_RESTART_READY_TIMEOUT,
  300,
);
const kGatewayRestartReadyTimeoutMs =
  Math.min(480, Math.max(30, kGatewayRestartReadyTimeoutRawSeconds)) * 1000;
{
  const rawValue = process.env.GATEWAY_RESTART_READY_TIMEOUT;
  const clamped =
    kGatewayRestartReadyTimeoutRawSeconds * 1000 !== kGatewayRestartReadyTimeoutMs;
  // Junk that fell back to the default warns too: an operator who SET the
  // var mid-incident must not silently get a value they didn't choose.
  const junk =
    rawValue !== undefined &&
    rawValue !== "" &&
    String(kGatewayRestartReadyTimeoutRawSeconds) !== String(rawValue).trim();
  if (clamped || junk) {
    console.warn(
      `[alphaclaw] GATEWAY_RESTART_READY_TIMEOUT=${rawValue} ${clamped ? "clamped" : "not a positive integer — falling back"} to ${kGatewayRestartReadyTimeoutMs / 1000}s (valid range 30-480)`,
    );
  }
}
/** Stop ladder steps (gateway.js stopGatewayLadder). The default ask grace;
 * the CLI's hard 10 s gateway.restart.request ack window and OpenClaw's 15 s
 * post-drain shutdown reserve (GATEWAY_SHUTDOWN_RESERVE_MS +
 * GATEWAY_SUPERVISOR_EXIT_MARGIN_MS, dist/gateway-shutdown-budget-*.mjs) that
 * the ask's wait adds to it; SIGTERM 25 s (2026.10.6 drains a plain stop for
 * up to 20 s, STOP_DRAIN_TIMEOUT_MS); SIGKILL 5 s. */
const kGatewayStopAskGraceMs = 30 * 1000;
const kGatewayStopAskAckMs = 10 * 1000;
const kGatewayStopAskReserveMs = 15 * 1000;
const kGatewayStopAskPostCloseSettleMs = 8 * 1000;
const kGatewayStopTermGraceMs = 25 * 1000;
const kGatewayStopKillGraceMs = 5 * 1000;
/** OpenClaw's own default restart deferral, DEFAULT_RESTART_DEFERRAL_TIMEOUT_MS
 * = 3e5 in dist/restart-budget-*.mjs (2026.10.4 through 2026.10.6): the longest
 * drain AlphaClaw ever asks for (`gateway restart --wait`). The live drain
 * contract test re-reads it from the pin. */
const kOpenclawDefaultRestartDrainMs = 300 * 1000;
/** Ask grace for a ROUTINE restart (the Restart button, Retry upgrade, a
 * channel or team change): how long OpenClaw may finish its active work
 * before AlphaClaw stops it. A watchdog repair keeps kGatewayStopAskGraceMs
 * and the memory mitigation derives its own (gateway-memory/drain-budget.js).
 * ALPHACLAW_GATEWAY_RESTART_GRACE_SECONDS, default 180, clamped 30..300 (the
 * ceiling is OpenClaw's own deferral cap, so the operation budget below
 * already covers it). Deployment env only, read at module load (ALPH-17). */
const kGatewayRoutineRestartGraceRawSeconds = parsePositiveInt(
  process.env.ALPHACLAW_GATEWAY_RESTART_GRACE_SECONDS,
  180,
);
const kGatewayRoutineRestartGraceMs =
  Math.min(kOpenclawDefaultRestartDrainMs / 1000, Math.max(30, kGatewayRoutineRestartGraceRawSeconds)) * 1000;
{
  const rawValue = process.env.ALPHACLAW_GATEWAY_RESTART_GRACE_SECONDS;
  const clamped =
    kGatewayRoutineRestartGraceRawSeconds * 1000 !== kGatewayRoutineRestartGraceMs;
  const junk =
    rawValue !== undefined &&
    rawValue !== "" &&
    String(kGatewayRoutineRestartGraceRawSeconds) !== String(rawValue).trim();
  if (clamped || junk) {
    console.warn(
      `[alphaclaw] ALPHACLAW_GATEWAY_RESTART_GRACE_SECONDS=${rawValue} ${clamped ? "clamped" : "not a positive integer — falling back"} to ${kGatewayRoutineRestartGraceMs / 1000}s (valid range 30-300)`,
    );
  }
}
/** Deferred idle restart quiet window (minutes, default 10, clamped 0..120,
 * preserving explicit 0 for drain-only mode) and unchanged-config cooldown
 * (seconds, default 300, clamped 0..3600, preserving explicit 0 to disable).
 * Deployment env only, read at module load (GST-6700). */
const kDeferredRestartDefaultQuietMinutes = 10;
const kDeferredRestartQuietMinutesMin = 0;
const kDeferredRestartMaxQuietMinutes = 120;
const kDeferredRestartQuietMinutesMax = kDeferredRestartMaxQuietMinutes;
const kRestartCooldownDefaultSeconds = 300;
const kRestartCooldownMaxSeconds = 3600;
const parseDeferredRestartEnv = (env = process.env, { logger = console } = {}) => {
  const quietMinutes = readClampedNonNegativeEnvNumber(
    "ALPHACLAW_DEFERRED_RESTART_QUIET_MINUTES",
    {
      fallback: kDeferredRestartDefaultQuietMinutes,
      min: 0,
      max: kDeferredRestartMaxQuietMinutes,
      unit: "m",
      env,
      logger,
    },
  );
  const cooldownSeconds = readClampedNonNegativeEnvNumber(
    "ALPHACLAW_RESTART_COOLDOWN_SECONDS",
    {
      fallback: kRestartCooldownDefaultSeconds,
      min: 0,
      max: kRestartCooldownMaxSeconds,
      unit: "s",
      env,
      logger,
    },
  );
  return {
    quietMinutes,
    quietMs: quietMinutes * 60 * 1000,
    cooldownSeconds,
    cooldownMs: cooldownSeconds * 1000,
  };
};
const kDeferredRestartConfig = parseDeferredRestartEnv(process.env);
const kDeferredRestartQuietMinutes = kDeferredRestartConfig.quietMinutes;
const kDeferredRestartQuietMs = kDeferredRestartConfig.quietMs;
const kRestartCooldownSeconds = kDeferredRestartConfig.cooldownSeconds;
const kRestartCooldownMs = kDeferredRestartConfig.cooldownMs;

/** Shutdown budget: how long AlphaClaw may take from a platform SIGTERM (a
 * deploy, a container stop) to exit. It is the process's hard shutdown
 * deadline, and the gateway's drain gets all of it except the steps around
 * it (init/server-lifecycle.js). Set it a few seconds below the platform's
 * grace: Render waits 30 s by default (maxShutdownDelaySeconds, up to 300),
 * docker stop 10 s, Railway RAILWAY_DEPLOYMENT_DRAINING_SECONDS (default 0).
 * ALPHACLAW_SHUTDOWN_GRACE_SECONDS, default 25, clamped 10..300. Deployment
 * env only, read at module load. */
const kShutdownGraceRawSeconds = parsePositiveInt(process.env.ALPHACLAW_SHUTDOWN_GRACE_SECONDS, 25);
const kShutdownGraceMs = Math.min(300, Math.max(10, kShutdownGraceRawSeconds)) * 1000;
{
  const rawValue = process.env.ALPHACLAW_SHUTDOWN_GRACE_SECONDS;
  const clamped = kShutdownGraceRawSeconds * 1000 !== kShutdownGraceMs;
  const junk =
    rawValue !== undefined &&
    rawValue !== "" &&
    String(kShutdownGraceRawSeconds) !== String(rawValue).trim();
  if (clamped || junk) {
    console.warn(
      `[alphaclaw] ALPHACLAW_SHUTDOWN_GRACE_SECONDS=${rawValue} ${clamped ? "clamped" : "not a positive integer — falling back"} to ${kShutdownGraceMs / 1000}s (valid range 10-300)`,
    );
  }
}
/** One shared budget for a full gateway restart operation: every restart-class
 * lifecycle-lock hold, the operation record's lifetime, and the watchdog's
 * expected-restart suppression windows derive from THIS number so a configured
 * ready wait or the longest drain can never outlive the lock/record/window that
 * protects it. Derivation: ready wait + 240s plugin preflight worst case (2 x
 * the 120s kPluginRuntimeDepsPreflightTimeoutMs in gateway.js — initial pass +
 * retry) + the longest ask (OpenClaw's 300 s drain + ack window + shutdown
 * reserve) + SIGTERM + SIGKILL + 30 s stop-settle/spawn margin; floored at the
 * default lease. 925 s with the default 300 s ready wait (was 630 s before the
 * memory mitigation could ask for a long drain, ALPH-17). */
const kGatewayRestartOperationBudgetMs = Math.max(
  kGatewayLifecycleLeaseMs,
  kGatewayRestartReadyTimeoutMs + 240_000 +
    kOpenclawDefaultRestartDrainMs + kGatewayStopAskAckMs + kGatewayStopAskReserveMs +
    kGatewayStopTermGraceMs + kGatewayStopKillGraceMs + 30_000,
);
const kGatewayRestartLeaseMs = kGatewayRestartOperationBudgetMs;
/** Terminal restart-operation records are kept this long for the reconnecting UI, then pruned. */
const kRestartOperationRetentionMs = 24 * 60 * 60 * 1000;
/** Event-loop lag p99 above this is logged as a warning — the single-threaded
 * server is blocking on synchronous work and every API call is queuing. */
const kEventLoopLagWarnMs = 200;
/** Minimum spacing between event-loop-lag warnings so a sustained stall
 * doesn't flood the log on every resources poll. */
const kEventLoopLagWarnIntervalMs = 60 * 1000;
/** macOS per-pid `ps` stats are refreshed in the background at most this
 * often — resources polls serve the memo instead of a blocking shell-out. */
const kPsStatsMemoMs = 5 * 1000;
/** A gateway liveness observation older than this cannot honestly back a
 * headline state — the reducer degrades to "unknown" instead of guessing. */
const kGatewayStateStaleMs = 15 * 1000;
/** Always-on gateway TCP watcher cadence: dead-gateway detection (and alert
 * latency) drops from <=120s to ~10s even with no browser tab open. */
const kGatewayTcpWatchIntervalMs = 10 * 1000;
/** Health-probe cadence while at least one status client is connected —
 * catches a wedged-but-TCP-up gateway while someone is actually watching.
 * fast_cadence is suppressed while the degraded retry loop is armed or in
 * flight (the loop owns the cadence then). */
const kWatchdogConnectedHealthCadenceMs = 30 * 1000;
/** Debounce for tcp up/down transition probes (flap absorption). */
const kGatewayTcpTransitionDebounceMs = 1000;
const kVersionCacheTtlMs = 60 * 1000;
/** Backoff before re-spawning `openclaw --version` after a failed probe — a
 * missing/broken binary must not be re-probed on every status tick. */
const kVersionFailureRetryMs = 30 * 1000;
const kLatestVersionCacheTtlMs = 10 * 60 * 1000;
/** `cp` of a full openclaw npm tree into /app/node_modules can exceed 60s on slow volumes. */
const kOpenclawUpdateCopyTimeoutMs = 5 * 60 * 1000;
/** Exit code for INTENTIONAL restarts (self-update, restart requests)
 * on container platforms — 75 = EX_TEMPFAIL ("temporary failure, retry").
 * Contract with supervising wrappers (the templates' start.sh): exit 75 means
 * "relaunch me immediately" and must NOT count toward crash/failure
 * thresholds. Old wrappers that don't know the code treat it like any other
 * nonzero exit — no worse than the exit-1 behavior it replaces. */
const kIntentionalRestartExitCode = 75;
const kAlphaclawRegistryUrl = "https://registry.npmjs.org/@chrysb%2falphaclaw";
const kAlphaclawGithubReleasesBaseUrl =
  "https://api.github.com/repos/garrytan/alphaclaw/releases";

// Managed internals live under <root>/.openclaw/.alphaclaw so they persist on
// the volume but stay out of the user's workspace repo.
const kOpenclawManagedDir = path.join(OPENCLAW_DIR, ".alphaclaw");
const kOpenclawBackupsDir = path.join(kRootDir, "backups", "openclaw");
// Delete Agent's snapshots: outside OpenClaw's state dir (Doctor never copies
// them), git sync and backup retention; nothing prunes them.
const kAgentArchivesDir = path.join(kRootDir, "archives", "agents");
// OpenClaw's own file log (logging.file), off the container's /tmp. Its own
// directory: OpenClaw's daily pruning deletes every openclaw-*.log in it.
const kOpenclawLogDir = path.join(kRootDir, "logs", "openclaw");
// SQLite's temp files for the gateway and the openclaw CLI (SQLITE_TMPDIR),
// on the data volume instead of a small container /tmp. Only used when the
// deployment sets neither TMPDIR nor SQLITE_TMPDIR (gateway-sqlite-tmp.js).
const kGatewaySqliteTmpDir = path.join(kRootDir, "tmp", "gateway-sqlite");
// OpenClaw's session-archive read cache (decompressed copies of .zst session
// archives), linked here from /tmp/openclaw (openclaw-archive-read-cache.js).
const kOpenclawArchiveReadCacheDir = path.join(kRootDir, "tmp", "openclaw-archive-read-cache");
// Local Claude Code rescue session (claude-code-local). The home/ dir holds
// the CLI's full-scope OAuth credential (home/.claude/.credentials.json) — it
// is deliberately NOT the gateway children's HOME (that is kRootDir, so their
// implicit ~/.claude is <kRootDir>/.claude) and any future whole-rootDir
// backup mechanism MUST exclude claude-code-local/home (re-login after
// restore is the documented recovery) AND claude-code-local/state.json —
// state.json persists the live rescue-link capability token (linkToken) plus
// the raw claude.ai session URL, and a restored copy of either is a stale
// secret at best. Today's backups are openclaw-scoped (<root>/backups/…) and
// capture neither. workspace/ is a managed EMPTY cwd so
// unattended spawns never pick up project-level .claude/ settings or hooks
// that other processes may have written under the shared root.
const kClaudeCodeLocalDir = path.join(kRootDir, "claude-code-local");
const kClaudeCodeLocalHomeDir = path.join(kClaudeCodeLocalDir, "home");
const kClaudeCodeLocalWorkspaceDir = path.join(kClaudeCodeLocalDir, "workspace");
const kClaudeCodeLocalStateFile = path.join(kClaudeCodeLocalDir, "state.json");
// Explicit -S socket (never -L: that resolves under TMPDIR, which /tmp
// cleaning would orphan while the session lives on).
const kClaudeCodeLocalSocketPath = path.join(kClaudeCodeLocalDir, "tmux.sock");
const kClaudeCodeLocalLockFile = path.join(kClaudeCodeLocalDir, "lifecycle.lock");
const kClaudeCodeLocalSessionName = "alphaclaw-rescue";
// TUI-parsing fixtures (tests/server/fixtures/claude-code-tui/) are captured
// against this range; the Dockerfile pin and this constant move together.
const kClaudeCodeLocalTestedVersionPattern = /^2\.[12]\./;

// Legacy agent-concurrency ceiling (pre-autotune): the telegram auto-scale
// formula's hard cap, and the value autotune's disable-path clamps back to.
// The subagent budget is always this minus the delta. One home so the two
// consumers (telegram-workspace.js, autotune.js) cannot drift.
const kAgentConcurrencyLegacyCap = 64;
const kSubagentConcurrencyDelta = 2;
// The boot `doctor --fix` for a newly pinned OpenClaw (openclaw-boot-migration.js)
// gets kOpenclawBootMigrationTimeoutMs; it runs under the gateway lifecycle
// lock, whose default 10-min lease would force-release mid-migration and let a
// queued restart launch the gateway against half-migrated DBs. The lease adds
// a 15-min margin for the boot work around the doctor run.
// The 30 min is the floor: doctor-budget.js raises the ceiling from the
// measured state size (ALPH-23), and the lease keeps the same margin over it.
const kOpenclawBootMigrationTimeoutMs = 30 * 60 * 1000;
const kOpenclawBootMigrationLeaseMarginMs = 15 * 60 * 1000;
const kOpenclawBootMigrationLeaseMs = kOpenclawBootMigrationTimeoutMs + kOpenclawBootMigrationLeaseMarginMs;
// Channel account CLIs (`channels add`, `agents bind`, `channels remove`).
// Every state-DB `openclaw` CLI pays OpenClaw's startup integrity checks, and
// while a plugin state migration is pending that alone took ~30 s per CLI on
// OpenClaw 2026.9.5 — so the former hardcoded 30 s always timed out and the
// account add rolled back. Read per call so an operator can raise it without
// a rebuild.
const kChannelCmdTimeoutDefaultMs = 180 * 1000;
const resolveChannelCmdTimeoutMs = (env = process.env) =>
  parsePositiveInt(env.ALPHACLAW_CHANNEL_CMD_TIMEOUT_MS, kChannelCmdTimeoutDefaultMs);
// Every regex branch of the backup classifier looks at the last N non-empty
// output lines — the lease-loss cause sits several lines above the final
// "Backup failed" line.
const kBackupTailClassifyLines = 20;
// Notification outbox: failed deliveries retry with exponential backoff
// (base delay doubling per attempt, capped) until the event ages out at 48h.
// The attempt cap is a belt only — age is the terminator (at a 1h backoff
// ceiling, 48h cannot reach 100 attempts).
const kNotifyOutboxMaxAttempts = 100;
const kNotifyOutboxKeepCount = 100;
const kNotifyOutboxMaxAgeMs = 48 * 60 * 60 * 1000;
const kNotifyOutboxBackoffBaseMs = 60_000;
const kNotifyOutboxBackoffMaxMs = 3600_000;
// ---------------------------------------------------------------------------
const kMaxPayloadBytes = parsePositiveInt(process.env.WEBHOOK_LOG_MAX_BYTES, 50 * 1024);
const kWebhookPruneDays = parsePositiveInt(process.env.WEBHOOK_LOG_RETENTION_DAYS, 30);
/** Watchdog probe cadence (seconds via env, stored as ms). Healthy probes run
 * every kWatchdogCheckIntervalMs; once degraded, retries back off from
 * kWatchdogDegradedCheckIntervalMs, doubling per failure, and hold at
 * kWatchdogDegradedCheckMaxIntervalMs. Read at module load — an AlphaClaw
 * process restart is required to change them. Deployment env only: never
 * honored from the agent-writable .env (see deployment-only-env.js). */
const kWatchdogCheckIntervalMs =
  readClampedEnvSeconds("WATCHDOG_CHECK_INTERVAL", {
    fallback: 120,
    min: 30,
    max: 3600,
  }) * 1000;
const kWatchdogDegradedCheckIntervalMs =
  readClampedEnvSeconds("WATCHDOG_DEGRADED_CHECK_INTERVAL", {
    fallback: 5,
    min: 2,
    max: 120,
  }) * 1000;
const kWatchdogDegradedCheckMaxIntervalMs = (() => {
  const rawCapSeconds = readClampedEnvSeconds(
    "WATCHDOG_DEGRADED_CHECK_MAX_INTERVAL",
    { fallback: 30, min: 5, max: 120 },
  );
  // A cap below the initial interval would make the backoff shrink; the loop
  // goes flat at the initial instead, and says so. Name the side that moved:
  // when the operator only raised the initial, the cap being raised is the
  // untouched default, not something they set.
  const capMs = Math.max(rawCapSeconds * 1000, kWatchdogDegradedCheckIntervalMs);
  if (capMs !== rawCapSeconds * 1000) {
    console.warn(
      `[alphaclaw] WATCHDOG_DEGRADED_CHECK_MAX_INTERVAL=${rawCapSeconds}${String(process.env.WATCHDOG_DEGRADED_CHECK_MAX_INTERVAL ?? "").trim() ? "" : " (default)"} raised to ${capMs / 1000}s to stay >= WATCHDOG_DEGRADED_CHECK_INTERVAL=${kWatchdogDegradedCheckIntervalMs / 1000}`,
    );
  }
  return capMs;
})();
/** Consecutive failed liveness probes of an ESTABLISHED gateway (health was
 * not "unknown") before the watchdog escalates to `doctor --fix` + relaunch.
 * One transient timeout is not an incident: the degraded retry ladder
 * (5s -> 10s -> 20s) re-probes first and only a sustained failure repairs.
 * `1` restores the pre-0.9.75 "repair on the first steady-state failure".
 * Readiness-only degradation never counts. Read at module load; deployment
 * env only — never honored from the agent-writable .env (an agent must not be
 * able to raise the bar to the ceiling and keep its own broken gateway from
 * being repaired; see deployment-only-env.js). Startup probes keep the
 * separate kWatchdogStartupFailureThreshold. */
const kWatchdogDegradedRepairThreshold = readClampedEnvCount(
  "WATCHDOG_DEGRADED_REPAIR_THRESHOLD",
  { fallback: 3, min: 1, max: 20 },
);
const kWatchdogStartupFailureThreshold = parsePositiveInt(
  process.env.WATCHDOG_STARTUP_FAILURE_THRESHOLD,
  3,
);
const kWatchdogMaxRepairAttempts = parsePositiveInt(
  process.env.WATCHDOG_MAX_REPAIR_ATTEMPTS,
  2,
);
const kWatchdogCrashLoopWindowMs =
  parsePositiveInt(process.env.WATCHDOG_CRASH_LOOP_WINDOW, 300) * 1000;
const kWatchdogCrashLoopThreshold = parsePositiveInt(
  process.env.WATCHDOG_CRASH_LOOP_THRESHOLD,
  3,
);
/** Disk-full hold (ENOSPC / EDQUOT in gateway or Doctor output). With less
 * than kWatchdogDiskFullFloorBytes free on the disk the gateway writes to,
 * Doctor and crash relaunches wait instead of spending the repair and
 * crash-loop budgets; free space is measured every kWatchdogDiskFullPollMs and
 * the watchdog relaunches the gateway, with a fresh repair budget, once
 * WATCHDOG_DISK_RESUME_FREE_MB (default 256, clamped 16-102400) more is free
 * than when the hold started. A relaunch is still tried on the backoff below
 * while the disk stays full. Read at process start; deployment env only. */
const kWatchdogDiskFullFloorBytes = 1024 * 1024 * 1024;
const kWatchdogDiskResumeFreeBytes =
  readClampedEnvCount("WATCHDOG_DISK_RESUME_FREE_MB", {
    fallback: 256,
    min: 16,
    max: 102400,
  }) *
  1024 *
  1024;
const kWatchdogDiskFullPollMs = 15_000;
/** /tmp watch (disk-space/temp-dir-watch.js). Every kTmpWatchIntervalMs the
 * watchdog reads how full /tmp is with one statfs (every
 * kTmpWatchDuIntervalMs where it has to size /tmp with du). At
 * ALPHACLAW_TMP_ALERT_MB (default 1400 MiB, about 1.47 GB) it tells the owner once
 * per episode which entries are biggest and which process writes each. At
 * ALPHACLAW_TMP_EVICT_MB (default 1650 MiB, about 1.73 GB) it moves or deletes the
 * oldest large entries no process holds open until /tmp is back under the
 * alert line. Render replaces the whole instance
 * at 2 GB of /tmp (assumed decimal, 2,000,000,000 bytes, so the eviction
 * line sits about 270 MB under it), so ALPHACLAW_TMP_EVICT defaults to on there and off
 * elsewhere (on|off overrides). Both sizes clamp to 16-1048576 MB. Where
 * eviction is on, an alert line set above the eviction line drops to it.
 * Read at process start; deployment env only. */
const kTmpWatchIntervalMs = 2_000;
const kTmpWatchDuIntervalMs = 30_000;
const kTmpAlertBytes =
  readClampedEnvCount("ALPHACLAW_TMP_ALERT_MB", { fallback: 1400, min: 16, max: 1048576 }) * 1024 * 1024;
const kTmpEvictBytes =
  readClampedEnvCount("ALPHACLAW_TMP_EVICT_MB", { fallback: 1650, min: 16, max: 1048576 }) * 1024 * 1024;
const kTmpEvictSetting = String(process.env.ALPHACLAW_TMP_EVICT || "").trim().toLowerCase();
const kWatchdogDiskFullRetryDelaysMs = Object.freeze([60_000, 120_000, 300_000, 600_000, 900_000]);
const kWatchdogLogRetentionDays = parsePositiveInt(
  process.env.WATCHDOG_LOG_RETENTION_DAYS,
  30,
);
const kLogMaxBytes = parsePositiveInt(
  process.env.LOG_MAX_BYTES,
  2 * 1024 * 1024,
);
// Doctor status is rebuilt on a 2s SSE tick; these TTLs keep the expensive
// pieces (workspace hash walk, bootstrap file reads, run queries) off that
// hot path. Snapshots recompute in a background worker thread when stale.
const kDoctorWorkspaceSnapshotTtlMs = 60_000;
const kDoctorBootstrapContextTtlMs = 30_000;
const kDoctorStatusMemoTtlMs = 5_000;

const { kSystemVars, kKnownVars, kKnownKeys } = require("./known-env-vars");

const SCOPE_MAP = {
  "gmail:read": "https://www.googleapis.com/auth/gmail.readonly",
  "gmail:write": "https://www.googleapis.com/auth/gmail.modify",
  "calendar:read": "https://www.googleapis.com/auth/calendar.readonly",
  "calendar:write": "https://www.googleapis.com/auth/calendar",
  "tasks:read": "https://www.googleapis.com/auth/tasks.readonly",
  "tasks:write": "https://www.googleapis.com/auth/tasks",
  "docs:read": "https://www.googleapis.com/auth/documents.readonly",
  "docs:write": "https://www.googleapis.com/auth/documents",
  "meet:read": "https://www.googleapis.com/auth/meetings.space.readonly",
  "meet:write": "https://www.googleapis.com/auth/meetings.space.created",
  "drive:read": "https://www.googleapis.com/auth/drive.readonly",
  "drive:write": "https://www.googleapis.com/auth/drive",
  "contacts:read": "https://www.googleapis.com/auth/contacts.readonly",
  "contacts:write": "https://www.googleapis.com/auth/contacts",
  "sheets:read": "https://www.googleapis.com/auth/spreadsheets.readonly",
  "sheets:write": "https://www.googleapis.com/auth/spreadsheets",
};
const REVERSE_SCOPE_MAP = Object.fromEntries(
  Object.entries(SCOPE_MAP).map(([k, v]) => [v, k]),
);
const BASE_SCOPES = [
  "openid",
  "https://www.googleapis.com/auth/userinfo.email",
];

const GOG_CONFIG_DIR = path.join(OPENCLAW_DIR, "gogcli");
const GOG_CREDENTIALS_PATH = path.join(GOG_CONFIG_DIR, "credentials.json");
const GOG_STATE_PATH = path.join(GOG_CONFIG_DIR, "state.json");
const GOG_KEYRING_PASSWORD = process.env.GOG_KEYRING_PASSWORD || "alphaclaw";
const kMaxGoogleAccounts = 5;
const kGmailServeBasePort = parsePositiveInt(
  process.env.GMAIL_SERVE_BASE_PORT,
  18801,
);
const kGmailWatchRenewalIntervalMs =
  parsePositiveInt(process.env.GMAIL_WATCH_RENEWAL_INTERVAL_SECONDS, 6 * 60 * 60) *
  1000;
const kGmailWatchRenewalThresholdMs =
  parsePositiveInt(process.env.GMAIL_WATCH_RENEWAL_THRESHOLD_SECONDS, 24 * 60 * 60) *
  1000;
const kGmailMaxBodyBytes = parsePositiveInt(
  process.env.GMAIL_WATCH_MAX_BODY_BYTES,
  20000,
);
const gogClientCredentialsPath = (clientName = "default") =>
  clientName === "default"
    ? GOG_CREDENTIALS_PATH
    : path.join(GOG_CONFIG_DIR, `credentials-${clientName}.json`);

const API_TEST_COMMANDS = {
  gmail: "gmail labels list",
  calendar: "calendar calendars",
  tasks: "tasks lists",
  docs: "docs info __api_check__",
  meet: "meet spaces list",
  drive: "drive ls",
  contacts: "contacts list",
  sheets: "sheets metadata __api_check__",
};

const kChannelDefs = {
  telegram: { envKey: "TELEGRAM_BOT_TOKEN" },
  discord: { envKey: "DISCORD_BOT_TOKEN" },
  slack: { envKey: "SLACK_BOT_TOKEN", extraEnvKeys: ["SLACK_APP_TOKEN"] },
  whatsapp: { envKey: "WHATSAPP_OWNER_NUMBER", sync: false },
  clickclack: { envKey: "CLICKCLACK_BOT_TOKEN" },
  // Externally configured (signal-cli link) — no managed env token. The
  // missing envKey keeps syncChannelConfig's add/remove loop away from it;
  // `external` lets getChannelStatus report it without a token (#113).
  signal: { external: true, sync: false },
};
const kProtectedBrowsePaths = new Set([
  ...(Array.isArray(kBrowseFilePolicies?.protectedPaths)
    ? kBrowseFilePolicies.protectedPaths
    : []),
  ".gbrain-context-disabled",
]);
const kLockedBrowsePaths = new Set(
  Array.isArray(kBrowseFilePolicies?.lockedPaths)
    ? kBrowseFilePolicies.lockedPaths
    : [],
);

const SETUP_API_PREFIXES = [
  "/api/status",
  "/api/team",
  "/api/pairings",
  "/api/google",
  "/api/codex",
  "/api/models",
  "/api/browse",
  "/api/chat",
  "/api/gateway",
  "/api/restart-status",
  "/api/onboard",
  "/api/env",
  "/api/auth",
  "/api/openclaw",
  "/api/devices",
  "/api/sync-cron",
  "/api/telegram",
  "/api/webhooks",
  "/api/hook-ingress",
  "/api/gmail",
  "/api/watchdog",
  "/api/usage",
  "/api/cron",
  "/api/agents",
  "/api/agent-deletions",
  "/api/channels",
  "/api/operations",
  "/api/nodes",
  "/api/admin",
  "/api/autotune",
];

module.exports = {
  ALPHACLAW_DIR,
  kRootDir,
  kOpenclawLogDir,
  kGatewaySqliteTmpDir,
  kOpenclawArchiveReadCacheDir,
  kPackageRoot,
  kNpmPackageRoot,
  kSetupDir,
  PORT,
  kDefaultGatewayPort,
  GATEWAY_HOST,
  OPENCLAW_DIR,
  GATEWAY_TOKEN,
  ENV_FILE_PATH,
  WORKSPACE_DIR,
  kOnboardingMarkerPath,
  CODEX_PROFILE_ID,
  CODEX_OAUTH_CLIENT_ID,
  CODEX_OAUTH_AUTHORIZE_URL,
  CODEX_OAUTH_TOKEN_URL,
  CODEX_OAUTH_REDIRECT_URI,
  CODEX_OAUTH_SCOPE,
  CODEX_JWT_CLAIM_PATH,
  kCodexOauthStateTtlMs,
  kGoogleOauthStateTtlMs,
  kGoogleOauthMaxPendingFlows,
  kTrustProxyHops,
  kTrustProxyHopsDeclared,
  kLoginWindowMs,
  kLoginMaxAttempts,
  kLoginBaseLockMs,
  kLoginMaxLockMs,
  kLoginGlobalWindowMs,
  kLoginGlobalMaxAttempts,
  kLoginGlobalBaseLockMs,
  kLoginGlobalMaxLockMs,
  kLoginCleanupIntervalMs,
  kLoginStateTtlMs,
  kRescueLinkProbeGate,
  kRescueLinkRedeemGate,
  kOpenAiCompatApiRateWindowMs,
  kOpenAiCompatApiRateMaxAttempts,
  kOpenAiCompatApiRateBaseLockMs,
  kOpenAiCompatApiRateMaxLockMs,
  kOpenAiCompatApiRateGlobalWindowMs,
  kOpenAiCompatApiRateGlobalMaxAttempts,
  kOpenAiCompatApiRateGlobalBaseLockMs,
  kOpenAiCompatApiRateGlobalMaxLockMs,
  kOpenAiCompatApiRateStateTtlMs,
  kOnboardingModelProviders,
  kFallbackOnboardingModels,
  mergeCatalogModels,
  kGatewayLifecycleLeaseMs,
  kGatewayRestartReadyTimeoutMs,
  kGatewayRestartOperationBudgetMs,
  kGatewayRestartLeaseMs,
  kDeferredRestartDefaultQuietMinutes,
  kDeferredRestartQuietMinutesMin,
  kDeferredRestartMaxQuietMinutes,
  kDeferredRestartQuietMinutesMax,
  kDeferredRestartQuietMinutes,
  kDeferredRestartQuietMs,
  kRestartCooldownDefaultSeconds,
  kRestartCooldownMaxSeconds,
  kRestartCooldownSeconds,
  kRestartCooldownMs,
  parseDeferredRestartEnv,
  kGatewayStopAskGraceMs,
  kGatewayRoutineRestartGraceMs,
  kGatewayStopAskAckMs,
  kGatewayStopAskReserveMs,
  kGatewayStopAskPostCloseSettleMs,
  kGatewayStopTermGraceMs,
  kGatewayStopKillGraceMs,
  kOpenclawDefaultRestartDrainMs,
  kShutdownGraceMs,
  kRestartOperationRetentionMs,
  kEventLoopLagWarnMs,
  kEventLoopLagWarnIntervalMs,
  kPsStatsMemoMs,
  kGatewayStateStaleMs,
  kGatewayTcpWatchIntervalMs,
  kWatchdogConnectedHealthCadenceMs,
  kGatewayTcpTransitionDebounceMs,
  kStatusSnapshotIntervalMs,
  kStatusSnapshotFreshnessMs,
  kStatusSnapshotHeartbeatMs,
  kVersionCacheTtlMs,
  kVersionFailureRetryMs,
  kLatestVersionCacheTtlMs,
  kOpenclawUpdateCopyTimeoutMs,
  kIntentionalRestartExitCode,
  kOpenclawManagedDir,
  kOpenclawBackupsDir,
  kAgentArchivesDir,
  kAgentConcurrencyLegacyCap,
  kSubagentConcurrencyDelta,
  kOpenclawBootMigrationTimeoutMs,
  kChannelCmdTimeoutDefaultMs,
  resolveChannelCmdTimeoutMs,
  kOpenclawBootMigrationLeaseMarginMs,
  kOpenclawBootMigrationLeaseMs,
  kBackupTailClassifyLines,
  kNotifyOutboxMaxAttempts,
  kNotifyOutboxKeepCount,
  kNotifyOutboxMaxAgeMs,
  kNotifyOutboxBackoffBaseMs,
  kNotifyOutboxBackoffMaxMs,
  kAlphaclawRegistryUrl,
  kAlphaclawGithubReleasesBaseUrl,
  kMaxPayloadBytes,
  kWebhookPruneDays,
  kWatchdogCheckIntervalMs,
  kWatchdogDegradedCheckIntervalMs,
  kWatchdogDegradedCheckMaxIntervalMs,
  kWatchdogDegradedRepairThreshold,
  kWatchdogStartupFailureThreshold,
  kWatchdogMaxRepairAttempts,
  kWatchdogCrashLoopWindowMs,
  kWatchdogCrashLoopThreshold,
  kWatchdogDiskFullFloorBytes,
  kWatchdogDiskResumeFreeBytes,
  kTmpWatchIntervalMs,
  kTmpWatchDuIntervalMs,
  kTmpAlertBytes,
  kTmpEvictBytes,
  kTmpEvictSetting,
  kWatchdogDiskFullPollMs,
  kWatchdogDiskFullRetryDelaysMs,
  kWatchdogLogRetentionDays,
  kLogMaxBytes,
  kDoctorWorkspaceSnapshotTtlMs,
  kDoctorBootstrapContextTtlMs,
  kDoctorStatusMemoTtlMs,
  kSystemVars,
  kKnownVars,
  kKnownKeys,
  kClaudeCodeLocalDir,
  kClaudeCodeLocalHomeDir,
  kClaudeCodeLocalWorkspaceDir,
  kClaudeCodeLocalStateFile,
  kClaudeCodeLocalSocketPath,
  kClaudeCodeLocalLockFile,
  kClaudeCodeLocalSessionName,
  kClaudeCodeLocalTestedVersionPattern,
  kProtectedBrowsePaths,
  kLockedBrowsePaths,
  SCOPE_MAP,
  REVERSE_SCOPE_MAP,
  BASE_SCOPES,
  GOG_CONFIG_DIR,
  GOG_CREDENTIALS_PATH,
  GOG_STATE_PATH,
  GOG_KEYRING_PASSWORD,
  kMaxGoogleAccounts,
  kGmailServeBasePort,
  kGmailWatchRenewalIntervalMs,
  kGmailWatchRenewalThresholdMs,
  kGmailMaxBodyBytes,
  gogClientCredentialsPath,
  API_TEST_COMMANDS,
  kChannelDefs,
  SETUP_API_PREFIXES,
};
