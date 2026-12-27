// Env keys that must come from the REAL deployment environment only — never
// honored from the agent-writable .env file. The loaders share this registry
// with API/admin classification and onboarding import filtering:
//   1. bin/alphaclaw.js section 5 — the BOOT-time .env load into process.env
//      (the only path that matters for module-load-read constants like
//      GATEWAY_RESTART_READY_TIMEOUT).
//   2. lib/server/env.js reloadEnv — the RUNTIME re-apply path.
// This module is a leaf (zero requires) so bin can load it before lib/server.
const kExplicitOriginEnvKeys = Object.freeze([
  "ALPHACLAW_SETUP_URL",
  "ALPHACLAW_BASE_URL",
  "RENDER_EXTERNAL_URL",
  "URL",
]);

// Operator-chosen keys the gateway may read only from the deployment
// environment, such as a plugin's kill switch or mode (for example
// ALPHACLAW_GATEWAY_LOCKED_ENV=WM_GUARDS_DISABLE,WM_GUARDS_MODE). They join
// the deployment-only list, so Envars, env.patch and AlphaClaw's .env loaders
// refuse them, and the gateway child gets the deployment value or "" (OpenClaw's
// own .env loader never overrides a key the process already has). Read once,
// here, from the environment bin/alphaclaw.js starts with, before any .env load.
const parseGatewayLockedEnvKeys = (raw) => [
  ...new Set(
    String(raw || "")
      .split(/[\s,]+/)
      .map((s) => s.trim())
      .filter((s) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(s)),
  ),
];
const kGatewayLockedEnvKeys = Object.freeze(
  parseGatewayLockedEnvKeys(process.env.ALPHACLAW_GATEWAY_LOCKED_ENV),
);

const kManagedServiceEnvKeysVar = "OPENCLAW_SERVICE_MANAGED_ENV_KEYS";
const kSystemdSupervisorHintKeys = Object.freeze([
  "OPENCLAW_SYSTEMD_UNIT",
  "INVOCATION_ID",
  "SYSTEMD_EXEC_PID",
  "JOURNAL_STREAM",
]);

const kDeploymentOnlyEnvKeys = Object.freeze([
  "ALPHACLAW_ALLOW_LEGACY_LOGIN",
  // The pinned OpenClaw package (openclaw-package-override.js): from .env the
  // agent could point the gateway at a build of its own choosing.
  "ALPHACLAW_OPENCLAW_PACKAGES",
  // Required plugins (required-plugins.js): from .env the agent could drop a
  // guard plugin from the list and run without it.
  "ALPHACLAW_REQUIRED_PLUGINS",
  // Sign-in recovery code (routes/auth.js): it lets its holder past the
  // box-wide and per-IP sign-in limits, so the agent must not set it.
  "ALPHACLAW_LOGIN_RECOVERY_CODE",
  // The page only over Tailscale (tailnet-page.js): from .env the agent could
  // open the page to the internet again, or send its links somewhere else.
  "ALPHACLAW_TAILNET_PAGE_URL",
  "ALPHACLAW_TAILNET_PAGE_PORT",
  // The listen address (listen-host.js): from .env the agent could open the
  // page to the network on a host where it answers only locally.
  "ALPHACLAW_BIND_HOST",
  ...kExplicitOriginEnvKeys,
  "RAILWAY_PUBLIC_DOMAIN",
  "RAILWAY_STATIC_URL",
  // Gateway-env allowlist hatches: honoring these from .env would let the
  // agent self-grant broader gateway-child env inheritance.
  "ALPHACLAW_GATEWAY_ENV_UNRESTRICTED",
  "ALPHACLAW_GATEWAY_ENV_PASSTHROUGH",
  // The operator's list of locked gateway keys (below): from .env the agent
  // could empty it and take back the keys it locks.
  "ALPHACLAW_GATEWAY_LOCKED_ENV",
  // Restart-hardening knob: the agent must not be able to shrink the ready
  // budget (forcing every restart on a slow box to fail at the clamp floor).
  "GATEWAY_RESTART_READY_TIMEOUT",
  // Routine restart grace: from .env the agent could shrink it to the floor
  // and get its own turns cut short on every routine restart, or hold every
  // restart at the ceiling.
  "ALPHACLAW_GATEWAY_RESTART_GRACE_SECONDS",
  // Deferred idle restart quiet window and unchanged-config cooldown: from .env
  // an agent could lower the quiet floor to 0 or manipulate dedupe cooldowns.
  "ALPHACLAW_DEFERRED_RESTART_QUIET_MINUTES",
  "ALPHACLAW_RESTART_COOLDOWN_SECONDS",
  // Shutdown budget: from .env the agent could shrink it to the floor and
  // have every deploy cut its turns short, or stretch it past the platform's
  // grace so the platform SIGKILLs the whole box.
  "ALPHACLAW_SHUTDOWN_GRACE_SECONDS",
  // Copy retention (copy-retention.js): from .env the agent could shrink
  // either to 1 and have the sweep delete the operator's backups and
  // OpenClaw's recovery captures.
  "ALPHACLAW_BACKUP_RETENTION_KEEP",
  "ALPHACLAW_BACKUP_RETENTION_DAYS",
  // Watchdog cadence knobs: an agent that can write .env must not be able to
  // slow the watchdog's probes to the clamp ceiling (self-blinding).
  "WATCHDOG_CHECK_INTERVAL",
  "WATCHDOG_DEGRADED_CHECK_INTERVAL",
  "WATCHDOG_DEGRADED_CHECK_MAX_INTERVAL",
  // Sustained-failure gate: from .env the agent could raise the repair
  // threshold to the ceiling and keep its own wedged gateway from being
  // repaired (self-blinding, same class as the cadence knobs).
  "WATCHDOG_DEGRADED_REPAIR_THRESHOLD",
  // Disk-full resume margin: from .env the agent could raise it to the
  // ceiling and keep a gateway that ran out of disk from ever coming back.
  "WATCHDOG_DISK_RESUME_FREE_MB",
  // /tmp watch (disk-space/temp-dir-watch.js): from .env the agent could turn
  // eviction off and let /tmp take the box down, or lower the eviction line
  // and have the watchdog delete files out from under the operator's jobs.
  "ALPHACLAW_TMP_ALERT_MB",
  "ALPHACLAW_TMP_EVICT_MB",
  "ALPHACLAW_TMP_EVICT",
  // Render detection: with ALPHACLAW_TMP_EVICT unset, RENDER or
  // RENDER_SERVICE_ID turns /tmp eviction on. From .env the agent could arm
  // eviction on a box that is not Render. The platform sets both itself.
  "RENDER",
  "RENDER_SERVICE_ID",
  // Where AlphaClaw links OpenClaw's archive read cache from
  // (openclaw-archive-read-cache.js): from .env the agent could have it create
  // a directory and a symlink at any path the box can write.
  "ALPHACLAW_OPENCLAW_TMP_ROOT",
  // Gateway prelaunch hook path: an executable run before every gateway
  // launch — from .env the agent could point it at any file it can write and
  // run arbitrary code with AlphaClaw's privileges on the next restart.
  "ALPHACLAW_GATEWAY_PRELAUNCH_HOOK",
  // Scheduled-health-grants spec path (deploy/scheduled-readonly-grants.js):
  // the operator-dropped file that drives the pre-launch grant graft into
  // openclaw.json. The pre-launch subcommand reads it straight from the
  // deployment env (set by start.sh); keep it out of the gateway child env and
  // off the .env path so an agent cannot aim the applier at a spec of its own.
  "ALPHACLAW_SCHEDULED_GRANTS_SPEC",
  // Telegram group host-consent hook path (telegram-host-consent.js): an
  // executable invoked when a signed-in human grants or revokes Telegram group
  // chat consent — from .env the agent could point it at any file it can write
  // and run arbitrary code with AlphaClaw's privileges.
  "ALPHACLAW_TELEGRAM_HOST_CONSENT_HOOK",
  // Crash-cause ladder kill switch (issue #76 B1 / CEO 1.3): from .env the
  // agent could switch off the structural repair + pause and put the watchdog
  // back on blind relaunches of a binary that cannot read its own database.
  "OPENCLAW_CRASH_CAUSE_LADDER",
  // Control UI mount kill switch (control-ui-mount.js): `legacy` makes boot
  // REMOVE gateway.controlUi.basePath and the proxy strip the /openclaw
  // prefix again. From .env the agent could flip the dashboard back into the
  // broken root-mounted state under a running proxy (self-blinding), and the
  // proxy routes snapshot the mode at module load while reloadEnv would feed
  // the config writer a different value — a split brain by construction.
  "ALPHACLAW_CONTROL_UI_MOUNT",
  // Restart-ladder knobs (bug #137): `ALPHACLAW_GATEWAY_STOP_ASK=0` skips the
  // graceful `openclaw gateway restart --wait` ask and `ALPHACLAW_LSOF_SHIM=0`
  // withholds the lsof shim that ask needs on an image without lsof. From
  // .env the agent could turn every restart of its own gateway into an
  // immediate SIGTERM of a mid-turn agent; the operator decides that.
  "ALPHACLAW_GATEWAY_STOP_ASK",
  "ALPHACLAW_LSOF_SHIM",
  // Git writer lock handoff (issue #140): a wrapper that already holds
  // alphaclaw-writer.lock passes its fd down. The CLI only trusts an fd whose
  // dev+inode is the lock file, so it is never a bypass, but it describes a
  // live process, not configuration, and has no business in .env.
  "ALPHACLAW_GIT_LOCK_FD",
  // Operator box lock (box-lock.js): from .env the agent could switch off
  // the operators' serialization, point AlphaClaw at another lock, or have
  // root create and append to files at paths it chose (the owner record and
  // the lock log).
  "ALPHACLAW_BOX_LOCK_PATH",
  "ALPHACLAW_BOX_LOCK_WAIT_SECONDS",
  "ALPHACLAW_BOX_LOCK_OWNER",
  "ALPHACLAW_BOX_LOCK_OWNER_PATH",
  "ALPHACLAW_BOX_LOCK_LOG_PATH",
  // Container identity marker (tool-inventory.js): from .env the agent could
  // point it at /data, so every rebuild reads as the same container and the
  // owner never hears which tools it lost.
  "ALPHACLAW_CONTAINER_ID_PATH",
  // Operator sidecars registry and post-boot hook (lib/server/sidecars): each
  // runs commands with AlphaClaw's privileges after every boot. From .env the
  // agent could register any command; the operator owns this list.
  "ALPHACLAW_SIDECARS",
  "ALPHACLAW_POST_BOOT_HOOK",
  // Agent Relay (lib/server/relay/config.js kRelayEnvKeys): from .env the
  // agent could switch off its own relay audit trail, lift the caps on the
  // runs other agents can make it do, shorten the retention of messages it
  // was sent, or move its relay identity; or widen who may connect to the
  // public OAuth MCP endpoint and where wakes are posted; or switch off the
  // brain archive of its relay conversations, or point it at another binary;
  // or make any relay connection act for the owner (delegates, GST-1982); or
  // stop the owner hearing what remote agents ask it (narration, GST-2304).
  "ALPHACLAW_RELAY",
  "ALPHACLAW_RELAY_RETENTION_DAYS",
  "ALPHACLAW_RELAY_MAX_CONCURRENT",
  "ALPHACLAW_RELAY_HOURLY_CAP",
  "ALPHACLAW_RELAY_PORT",
  "ALPHACLAW_RELAY_AGENT_NAME",
  "ALPHACLAW_RELAY_REMOTE",
  "ALPHACLAW_RELAY_OAUTH_REDIRECT_URIS",
  "ALPHACLAW_RELAY_WAKE_HOSTS",
  "ALPHACLAW_RELAY_MAX_BINDINGS_PER_CLIENT",
  "ALPHACLAW_RELAY_BRAIN",
  "ALPHACLAW_RELAY_BRAIN_BIN",
  "ALPHACLAW_RELAY_BRAIN_PEER_DAILY_MB",
  "ALPHACLAW_RELAY_BRAIN_PEER_TOTAL_MB",
  "ALPHACLAW_RELAY_DELEGATE_AGENTS",
  "ALPHACLAW_RELAY_DELEGATE_TOOLS",
  "ALPHACLAW_RELAY_NARRATION",
  // Which Capy organization's OIDC tokens the box accepts, and for which
  // audience (relay trust v2 PR3): from .env the agent could trust tokens
  // from an issuer of its choosing.
  "ALPHACLAW_RELAY_CAPY_ORG",
  "ALPHACLAW_RELAY_CAPY_AUDIENCE",
  // The Capy thread owners whose attested threads act for the owner with no
  // confirmations (GST-2323): from .env a delegate could trust itself.
  "ALPHACLAW_RELAY_CAPY_OWNERS",
  // The relay bindings pinned as trusted like the owner's own threads
  // (GST-2323 PR3): from .env a delegate could pin itself.
  "ALPHACLAW_RELAY_TRUSTED_BINDINGS",
  // The liaison keys pinned bindings sign with (GST-2323 PR4): from .env the
  // agent could register a key of its own.
  "ALPHACLAW_RELAY_TRUSTED_BINDING_KEYS",
  // The tailnet route (GST-2368): from .env the agent could open the relay's
  // client paths on the public URL again, join the box to a tailnet of its
  // choosing, or widen which tailnet nodes may call.
  "ALPHACLAW_RELAY_TAILNET",
  "ALPHACLAW_RELAY_TAILNET_AUTHKEY",
  "ALPHACLAW_RELAY_TAILNET_HOSTNAME",
  "ALPHACLAW_RELAY_TAILNET_PORT",
  "ALPHACLAW_RELAY_TAILNET_TAGS",
  "ALPHACLAW_RELAY_TAILNET_LOGIN_SERVER",
  // The /secret command (secret-drop/command-entry.js): from .env the agent
  // could switch off the owner's way to hand over a secret without the chat.
  "ALPHACLAW_SECRET_DROP_COMMAND",
  // Deterministic Telegram subagent-spawn acknowledgment (subagent-ack-entry.js,
  // subagent-spawn-ack.js): from .env the agent could silence the owner's
  // background-task acks.
  "ALPHACLAW_SUBAGENT_ACK",
  // Managed update controls and token (alphaclaw-version.js): from .env the
  // agent could redirect ALPHACLAW_MANAGED_UPDATE_TOKEN to an attacker URL,
  // switch the deployment provider, or repoint template version lookups.
  "ALPHACLAW_MANAGED_UPDATE_TOKEN",
  "ALPHACLAW_MANAGED_UPDATE_URL",
  "ALPHACLAW_TEMPLATE_REPO_URL",
  "ALPHACLAW_TEMPLATE_BRANCH",
  "ALPHACLAW_DEPLOYMENT_PROVIDER",
  // Out-of-band notification webhook (notify-webhook.js): receives boot and
  // operational alerts (including one-time Relay confirmation links when chat
  // admin targets are absent). From .env the agent could hijack alerts or
  // direct webhook POSTs at internal hosts.
  "ALPHACLAW_NOTIFY_WEBHOOK_URL",
  // The AgentRun reporter (agentrun-reporter/, GST-2907): from .env the agent
  // could send the box's turns to an AgentRun of its choosing, swap the
  // reporter's token or turn on contents for a cron job. ALPHACLAW_AGENTRUN_LIVE
  // decides whether runs are started in AgentRun while they run.
  "ALPHACLAW_AGENTRUN_URL",
  "ALPHACLAW_AGENTRUN_OPENCLAW_TOKEN",
  "ALPHACLAW_AGENTRUN_RUNTIME",
  "ALPHACLAW_AGENTRUN_CONTENT_CRON",
  "ALPHACLAW_AGENTRUN_HIDE_CRON_NAMES",
  "ALPHACLAW_AGENTRUN_LIVE",
  // The Google Workspace plugin (google-workspace-entry.js, GST-3848): from
  // .env the agent could switch on the owner's Google tools, widen them or
  // point them at a broker socket of its choosing.
  "ALPHACLAW_GOOGLE_WORKSPACE_ACCOUNTS",
  "ALPHACLAW_GOOGLE_WORKSPACE_TOOLS",
  "ALPHACLAW_GOOGLE_WORKSPACE_SOCKET",
  // Box-local usage ledger backend & GBrain home (lib/server/usage/config.js):
  // from .env the agent could redirect usage spooling/reads or substitute the
  // gbrain binary path.
  "ALPHACLAW_USAGE_BACKEND",
  "GBRAIN_HOME",
  "ALPHACLAW_GBRAIN_BIN",
  // Trace archive state dir, echo HMAC key path, and encryption key:
  // deployment-only so an agent cannot redirect trace state or override keys via .env.
  "GBRAIN_TRACE_STATE_DIR",
  "GBRAIN_TRACE_ECHO_HMAC_KEY_PATH",
  "GBRAIN_TRACE_KEY",
  // Platform deploy credentials the container runtime injects. Nothing in
  // AlphaClaw asks for them in .env, and from .env the agent could plant a
  // credential that every later AlphaClaw-run npm, Railway or Vercel call
  // would use in place of the operator's.
  "RAILWAY_TOKEN",
  "RAILWAY_API_TOKEN",
  "VERCEL_TOKEN",
  "NPM_TOKEN",
  // Cloud and hosting control-plane keys (gateway-env-deny.js). A .env line
  // is a file the agent can read, so these belong in the deployment
  // environment only: a .env value is ignored with a warning saying so.
  "RENDER_API_KEY",
  "UBICLOUD_API_KEY",
  "CLOUDFLARE_API_KEY",
  "HEROKU_API_KEY",
  "DIGITALOCEAN_API_KEY",
  "NETLIFY_AUTH_TOKEN",
  "FLY_API_TOKEN",
  kManagedServiceEnvKeysVar,
  ...kSystemdSupervisorHintKeys,
  ...kGatewayLockedEnvKeys,
]);

// Deployment secrets a supported install may still keep in .env, so they
// cannot be deployment-only without locking those installs out. The
// deployment value wins: a .env line applies only when the deployment
// environment does not set the key at all, at boot and on reload alike.
const kDeploymentWinsEnvKeys = Object.freeze([
  // Setup UI password: the shipped env.template asks for it in .env, and a
  // host install that filled that line in would no longer boot. When the
  // deployment sets it, the agent cannot replace it from .env.
  "SETUP_PASSWORD",
  // gog file-keyring password: the README documents it as "the deployment
  // environment or a hand-edited .env", and a changed value no longer opens
  // the existing keyring. Boot still defaults it to "alphaclaw" when neither
  // sets it (kBootManagedEnvKeys below).
  "GOG_KEYRING_PASSWORD",
]);

// The deployment secrets, for masking (relay/mask.js). Never feed these
// to buildSecretReplacements: boot normalization would rewrite a matching
// openclaw.json value into an env ref the gateway cannot resolve.
const kDeploymentSecretEnvKeys = Object.freeze([
  ...kDeploymentWinsEnvKeys,
  "ALPHACLAW_MANAGED_UPDATE_TOKEN",
  "ALPHACLAW_AGENTRUN_OPENCLAW_TOKEN",
  "RAILWAY_TOKEN",
  "RAILWAY_API_TOKEN",
  "VERCEL_TOKEN",
  "NPM_TOKEN",
  "ALPHACLAW_LOGIN_RECOVERY_CODE",
  "GBRAIN_TRACE_KEY",
]);

// Set by bin/alphaclaw.js after the .env load, from AlphaClaw's own layout
// (root dir, state dir, PATH shims, port flag). A runtime .env reload never
// touches them: the running process keeps what its boot derived.
const kBootManagedEnvKeys = Object.freeze([
  "ALPHACLAW_ROOT_DIR",
  "PORT",
  "PATH",
  "HOME",
  "OPENCLAW_HOME",
  "OPENCLAW_STATE_DIR",
  "OPENCLAW_CONFIG_PATH",
  "XDG_CONFIG_HOME",
  "GOG_KEYRING_PASSWORD",
]);

// The deployment environment exactly as the process received it, recorded
// once at the top of bin/alphaclaw.js before anything (the .env load, the
// managed keys above) changes process.env. A .env reload falls back to it for
// a key whose .env line is empty or gone, so a reload produces what a fresh
// boot would. Values are secrets: never logged, persisted or reported.
let deploymentEnvBaseline = null;
const recordDeploymentEnvBaseline = (env) => {
  if (deploymentEnvBaseline) return;
  deploymentEnvBaseline = Object.freeze({ ...env });
};
const getDeploymentEnvBaseline = () => deploymentEnvBaseline;

// The values a .env file contributes, the one rule boot and reload share:
// entries apply in file order, an empty value contributes nothing (so
// "KEY=a" then "KEY=" leaves "a", and "KEY=" never hides the deployment's
// value), deployment-only keys never apply, and a deployment-wins key applies
// only when the recorded deployment environment does not set it. Keys must be
// normalized.
const resolveEnvFileOverlay = (entries) => {
  const overlay = new Map();
  for (const { key, value } of entries || []) {
    if (!key) continue;
    if (kDeploymentOnlyEnvKeys.includes(key)) {
      if (value) noteIgnoredDeploymentEnvKey(key);
      continue;
    }
    if (kDeploymentWinsEnvKeys.includes(key) && String(deploymentEnvBaseline?.[key] || "").trim() !== "") {
      if (value) noteDeploymentWinsEnvKey(key);
      continue;
    }
    if (value) overlay.set(key, value);
  }
  return overlay;
};

const warnedFileOnlyKeys = new Set();
const noteIgnoredDeploymentEnvKey = (key) => {
  if (
    !kDeploymentOnlyEnvKeys.includes(key) ||
    String(process.env[key] || "").trim() !== "" ||
    warnedFileOnlyKeys.has(key)
  ) return;
  warnedFileOnlyKeys.add(key);
  console.warn(
    `[alphaclaw] Ignoring deployment-only setting ${key} in .env. Configure ${key} in the deployment environment instead; file values are not migrated.`,
  );
};

const notedDeploymentWinsKeys = new Set();
const noteDeploymentWinsEnvKey = (key) => {
  if (notedDeploymentWinsKeys.has(key)) return;
  notedDeploymentWinsKeys.add(key);
  console.warn(
    `[alphaclaw] Ignoring ${key} in .env: the deployment environment sets it, and the deployment value wins.`,
  );
};

module.exports = {
  kBootManagedEnvKeys,
  kDeploymentSecretEnvKeys,
  kDeploymentWinsEnvKeys,
  getDeploymentEnvBaseline,
  recordDeploymentEnvBaseline,
  resolveEnvFileOverlay,
  kDeploymentOnlyEnvKeys,
  kExplicitOriginEnvKeys,
  kGatewayLockedEnvKeys,
  kManagedServiceEnvKeysVar,
  kSystemdSupervisorHintKeys,
  noteIgnoredDeploymentEnvKey,
  parseGatewayLockedEnvKeys,
};
