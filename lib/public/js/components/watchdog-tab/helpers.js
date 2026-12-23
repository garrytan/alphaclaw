import {
  formatDurationLongMs,
  formatRelativeTime,
} from "../../lib/format.js";
import { buildRecoveryNarrative } from "./recovery-narrative.js";

// Copy shared by the overseer card and the incidents row action: the two
// review buttons share one in-flight model, so they share one vocabulary.
export const kOverseerSharedCopy = {
  persistFailed: "Report displayed but not saved (database write failed).",
  waitingForClaude: "Waiting for claude availability",
  reviewRunning: "A review is already running",
  reviewFinished: "Review finished",
};

export const kWatchdogConsoleTabLogs = "logs";
export const kWatchdogConsoleTabTerminal = "terminal";
export const kWatchdogConsoleTabUiSettingKey = "watchdogConsoleTab";
export const kWatchdogLogsPanelHeightUiSettingKey = "watchdogLogsPanelHeightPx";
export const kWatchdogLogsPanelDefaultHeightPx = 320;
export const kWatchdogLogsPanelMinHeightPx = 160;
export const kXtermCssUrl = "/css/vendor/xterm.css";
export const kWatchdogTerminalWsPath = "/api/watchdog/terminal/ws";

let xtermModulesPromise = null;

export const loadXtermModules = () => {
  if (!xtermModulesPromise) {
    xtermModulesPromise = Promise.all([import("@xterm/xterm"), import("@xterm/addon-fit")]).then(
      ([xtermModule, fitAddonModule]) => {
        const Terminal =
          xtermModule?.Terminal || xtermModule?.default?.Terminal || null;
        const FitAddon =
          fitAddonModule?.FitAddon || fitAddonModule?.default?.FitAddon || null;
        if (typeof Terminal !== "function") {
          throw new Error("Xterm Terminal export not found");
        }
        if (typeof FitAddon !== "function") {
          throw new Error("Xterm FitAddon export not found");
        }
        return { Terminal, FitAddon };
      },
    );
  }
  return xtermModulesPromise;
};

export const ensureXtermStylesheet = () => {
  if (typeof document === "undefined") return;
  if (document.getElementById("ac-xterm-css")) return;
  const link = document.createElement("link");
  link.id = "ac-xterm-css";
  link.rel = "stylesheet";
  link.href = kXtermCssUrl;
  document.head.appendChild(link);
};

export const fitTerminalWhenVisible = ({
  panel = null,
  fitAddon = null,
  minWidthPx = 120,
  minHeightPx = 80,
} = {}) => {
  if (!panel || !fitAddon) return false;
  const panelWidth = Number(panel.clientWidth || 0);
  const panelHeight = Number(panel.clientHeight || 0);
  if (panelWidth < minWidthPx || panelHeight < minHeightPx) return false;
  fitAddon.fit();
  return true;
};

export const normalizeWatchdogConsoleTab = (value) =>
  value === kWatchdogConsoleTabTerminal
    ? kWatchdogConsoleTabTerminal
    : kWatchdogConsoleTabLogs;

export const clampWatchdogLogsPanelHeight = (value) => {
  const parsed = Number(value);
  const normalized = Number.isFinite(parsed)
    ? Math.round(parsed)
    : kWatchdogLogsPanelDefaultHeightPx;
  return Math.max(kWatchdogLogsPanelMinHeightPx, normalized);
};

export const readCssHeightPx = (element) => {
  if (!element) return 0;
  const computedHeight = Number.parseFloat(
    window.getComputedStyle(element).height || "0",
  );
  return Number.isFinite(computedHeight) ? computedHeight : 0;
};

// Display labels for machine-profile tiers, shared by the Resources capacity
// header and the autotune card copy — raw tier tokens are lowercase machine
// values, never display strings.
export const kTierLabels = {
  micro: "Micro",
  small: "Small",
  medium: "Medium",
  large: "Large",
  xl: "XL",
};

// Deliberately NOT lib/format.js formatBytes: this tab's display policy is
// whole-number units ("3 MB") and an em dash for missing values, where the
// shared helper renders adaptive precision ("3.00 MB") and "0 B".
export const formatBytes = (bytes) => {
  if (bytes == null) return "—";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  if (bytes < 1024 * 1024 * 1024)
    return `${(bytes / (1024 * 1024)).toFixed(0)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
};

// Hardcoded display thresholds for resource bars (warn ≥80%, crit ≥90%).
// Display-only: the watchdog never acts on resource levels.
export const resourceLevel = (percent) => {
  if (percent == null || percent === "") return "unknown";
  const value = Number(percent);
  if (!Number.isFinite(value)) return "unknown";
  if (value >= 90) return "crit";
  if (value >= 80) return "warn";
  return "ok";
};

export const crashWindowLabel = (status = {}) => {
  const count = Number(status?.crashCountInWindow);
  const threshold = Number(status?.crashLoopThreshold);
  if (!Number.isFinite(count) || !Number.isFinite(threshold) || threshold <= 0)
    return null;
  const windowMs = Number(status?.crashLoopWindowMs);
  const windowLabel =
    Number.isFinite(windowMs) && windowMs > 0
      ? ` (${Math.round(windowMs / 60000)}-min window)`
      : "";
  return `${count} of ${threshold}${windowLabel}`;
};

// Phase → operator copy. Keys MUST stay in sync with kWatchdogPhases in
// lib/server/watchdog-phase.js (no shared constants module exists between
// lib/server CJS and this browser ESM bundle) — the sync test in
// tests/frontend/watchdog-narrative.test.js pins the two together.
export const kWatchdogPhaseCopy = {
  healthy: {
    tone: "success",
    emoji: "🟢",
    headline: "Gateway healthy",
  },
  unknown_bootstrap: {
    tone: "info",
    emoji: "⏳",
    headline: "Checking gateway health",
    detail: "Watchdog is establishing first contact (checks every 5s).",
  },
  startup_grace: {
    tone: "info",
    emoji: "⏳",
    headline: "Gateway starting up",
    detail: "Probe failures are expected during the startup grace window.",
  },
  expected_restart: {
    tone: "info",
    emoji: "🔄",
    headline: "Gateway restarting (planned)",
    detail: "A deliberate restart is in progress; health probes are paused.",
  },
  safe_mode: {
    tone: "warning",
    emoji: "🟡",
    headline: "Gateway in safe mode",
    detail:
      "Channel autostart was suppressed by the gateway's crash-loop breaker. Use Resume channels when the cause is fixed.",
  },
  degraded_retrying: {
    tone: "warning",
    emoji: "🟡",
    headline: "Gateway degraded",
    detail: "Health probes are failing. Retrying with exponential backoff.",
  },
  degraded_repairing: {
    tone: "warning",
    emoji: "🛠️",
    headline: "Repair in progress",
    detail: "Running OpenClaw doctor repair, then relaunching the gateway.",
  },
  awaiting_repair_recovery: {
    tone: "danger",
    emoji: "🔴",
    headline: "Auto-repair paused",
    detail:
      "Repairs ran but health has not recovered. Manual action required — the Repair button forces another attempt.",
  },
  crash_backoff: {
    tone: "danger",
    emoji: "🔴",
    headline: "Gateway crashed",
    detail: "Relaunching with exponential backoff.",
  },
  crash_loop_repair_ladder: {
    tone: "danger",
    emoji: "🔴",
    headline: "Crash loop detected",
    detail: "Repeated crashes in the window; running doctor repair.",
  },
  config_error_latched: {
    tone: "danger",
    emoji: "⛔",
    headline: "Configuration error — automation paused",
    detail:
      "OpenClaw exited with EX_CONFIG (exit 78). Automatic recovery is paused until you fix the configuration or force a repair.",
  },
  stopped: {
    tone: "neutral",
    emoji: "⚪",
    headline: "Watchdog stopped",
    detail: "Gateway monitoring is not running.",
  },
};

// A launch the ALPHACLAW_GATEWAY_PRELAUNCH_HOOK refused/failed leaves the
// watchdog in phase `stopped` (lifecycle "stopped", degradedReason
// "prelaunch_hook_failed") — but "Gateway monitoring is not running" is
// false there: the watchdog is up, the GATEWAY never started. The status
// carries `prelaunchHook: { status, code, site, message }` for exactly this
// narration; a later probe may overwrite degradedReason, so the narrator
// reads the object, never the reason string.
export const kPrelaunchHookAbortedCopy = {
  tone: "danger",
  emoji: "⛔",
  headline: "Gateway launch aborted by the prelaunch hook",
};

const readPrelaunchHookAbort = (status) => {
  const hook = status?.prelaunchHook;
  if (!hook || typeof hook !== "object") return null;
  if (hook.status !== "refused" && hook.status !== "failed") return null;
  return hook;
};

// The required-plugins guard reports its hold through the same prelaunch
// channel (step "required_plugins"); it is not the hook, so it gets its own
// headline and detail.
export const kRequiredPluginsHeldCopy = {
  tone: "danger",
  emoji: "⛔",
  headline: "Gateway held: a required plugin is not loaded",
};

export const formatRequiredPluginsDetail = (hook) => {
  const ids = Array.isArray(hook?.ids) ? hook.ids.filter(Boolean).map(String) : [];
  const named = ids.length ? ` (${ids.join(", ")})` : "";
  const message = hook?.message ? ` ${String(hook.message)}` : "";
  return `The gateway is not serving because a plugin listed in ALPHACLAW_REQUIRED_PLUGINS is not loaded${named}, so no Telegram or webhook turn runs without it.${message} AlphaClaw stays up. Fix the plugin's files or its openclaw.json entry and AlphaClaw retries by itself, or use Retry below.`;
};

export const formatPrelaunchHookDetail = (hook) => {
  if (hook?.step === "required_plugins") return formatRequiredPluginsDetail(hook);
  const where = [
    hook.code ? String(hook.code) : null,
    hook.site ? `at ${String(hook.site)}` : null,
  ].filter(Boolean);
  const whereLabel = where.length ? ` (${where.join(", ")})` : "";
  const message = hook.message ? `: ${String(hook.message)}` : "";
  return `The ALPHACLAW_GATEWAY_PRELAUNCH_HOOK ${hook.status} the launch${whereLabel}${message}. Fix or unset the hook, then restart the gateway.`;
};

// Deterministic narrator: turns the SSE watchdogStatus into "what is going on
// right now / why / what happens next / what you can do". Pure — `nowMs` is
// the caller's current SERVER-time estimate (client clock + serverNow offset),
// so countdowns stay correct under clock skew in both directions.

// degradedReason is EITHER free-text probe prose (an HTTP status, a timeout
// message) OR one of the watchdog's internal enums from the v0.9.75 repair
// contract. Internal enum names never render (gateway-state.js header): map
// them to operator copy, and put the actual readiness components (status.
// readinessReason) where "readiness_failing" would otherwise appear.
// /readyz names components in code case ("eventLoop"); operators read words.
export const humanizeReadinessComponents = (value) =>
  String(value)
    .split(/,\s*/)
    .filter(Boolean)
    .map((part) =>
      part
        .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
        .replace(/[_-]+/g, " ")
        .toLowerCase(),
    )
    .join(", ");
// Keys mirror lib/server/watchdog.js kDegradedReasons (drift-pinned by
// tests/frontend/watchdog-narrative.test.js).
export const kDegradedReasonCopy = {
  readiness_failing: (status) =>
    `Readiness checks are failing${
      status.readinessReason
        ? ` (${humanizeReadinessComponents(status.readinessReason)})`
        : ""
    }; the port answers and /health is green.`,
  gateway_conflict_unhealthy: () =>
    "Another gateway holds the state directory but is not healthy; a repair will replace it once its startup time limit passes.",
  state_writer_conflict: () =>
    "Another OpenClaw process holds the state directory; the gateway is relaunched with backoff once it releases.",
  owner_lease_held: (status) => {
    const lapseAt = status?.incumbentConflict?.heartbeatLapseAtMs;
    if (Number.isFinite(lapseAt)) {
      const lapseInMs = lapseAt - Date.now();
      const lapseWhen = lapseInMs > 0 ? ` (about ${Math.ceil(lapseInMs / 1000)}s)` : "";
      return `The previous gateway, in another container or PID namespace, still holds OpenClaw's state ownership; OpenClaw accepts a new gateway 90 s after its last heartbeat and the gateway is relaunched then${lapseWhen}.`;
    }
    const expiresAt = status?.incumbentConflict?.lease?.expiresAt;
    const remainingMs = Number.isFinite(expiresAt) ? expiresAt - Date.now() : NaN;
    const when =
      Number.isFinite(remainingMs) && remainingMs > 0
        ? ` (about ${Math.ceil(remainingMs / 1000)}s)`
        : "";
    return `The previous gateway's owner lease is still recorded in the state directory; OpenClaw leases lapse five minutes after their last heartbeat and the gateway is relaunched when this one does${when}.`;
  },
  incumbent_unhealthy: () =>
    "The gateway answering the port is not healthy; the watchdog keeps probing and repairs it if that holds.",
  replacement_not_ready: () =>
    "The relaunched gateway never became ready within its startup time limit.",
  prelaunch_hook_failed: () =>
    "The last launch was aborted by the prelaunch hook; see the hook detail.",
  openclaw_package_refused: (status) => {
    const hook = status?.prelaunchHook;
    const why = hook?.message ? ` (${hook.message})` : "";
    const file = hook?.packageFile ? ` ${hook.packageFile}` : "";
    return `The gateway was not started because the pinned OpenClaw package${file} was refused${why}. AlphaClaw stays up. Put the right package file back (AlphaClaw restarts itself once it verifies), or remove ALPHACLAW_OPENCLAW_PACKAGES from the deployment env to run the stock OpenClaw.`;
  },
  required_plugins_held: (status) => {
    const ids = Array.isArray(status?.prelaunchHook?.ids) ? status.prelaunchHook.ids.filter(Boolean) : [];
    const named = ids.length ? ` (${ids.join(", ")})` : "";
    return `A required plugin is not loaded${named}, so the gateway is held and no Telegram or webhook turn runs without it.`;
  },
  version_mismatch: (status) => {
    const vm = status?.versionMismatch;
    const versions =
      vm && (vm.running || vm.expected)
        ? ` (running ${vm.running || "unknown"}, expected ${vm.expected || "unknown"})`
        : "";
    return `The installed OpenClaw build is not the version AlphaClaw pins${versions}; the gateway crashed on files this build cannot use. Reinstall AlphaClaw so the pinned OpenClaw version is restored.`;
  },
};
export const describeDegradedReason = (status) => {
  const reason = String(status?.degradedReason || "");
  const copy = kDegradedReasonCopy[reason];
  return copy ? copy(status) : `Probe said: ${reason}.`;
};

export const buildWatchdogNarrative = (status = null, nowMs = Date.now()) => {
  if (!status || typeof status !== "object" || !status.phase) return null;
  const recovery = buildRecoveryNarrative(status, nowMs);
  if (recovery) return recovery;
  const hookAbort = readPrelaunchHookAbort(status);
  // Phase `stopped` + a hook abort: the phase copy would say monitoring is
  // off — replace it wholesale (tone, headline AND detail). Any other phase
  // keeps its own copy and appends the hook detail below, so the abort stays
  // legible even after a probe overwrites degradedReason.
  let copy =
    hookAbort && status.phase === "stopped"
      ? {
          ...(hookAbort.step === "required_plugins" ? kRequiredPluginsHeldCopy : kPrelaunchHookAbortedCopy),
          detail: formatPrelaunchHookDetail(hookAbort),
        }
      : kWatchdogPhaseCopy[status.phase] || {
          tone: "neutral",
          emoji: "❔",
          headline: `Watchdog: ${String(status.phase)}`,
        };
  // A state-writer conflict that exhausted its relaunch window sits in
  // lifecycle crash_loop, but nothing is "running doctor repair" there — the
  // watchdog refuses repair under that conflict by design. Name the real
  // situation (the server's incumbentConflict carries kind, role and pid).
  const conflict =
    status.incumbentConflict && typeof status.incumbentConflict === "object"
      ? status.incumbentConflict
      : null;
  if (status.phase === "crash_loop_repair_ladder" && conflict?.kind === "owner_lease_held") {
    const who = [
      conflict.lease?.host ? `host ${String(conflict.lease.host)}` : null,
      conflict.lease?.pid != null ? `pid ${conflict.lease.pid}` : null,
    ].filter(Boolean);
    copy = {
      ...copy,
      headline: "Blocked by a gateway owner lease that keeps renewing",
      detail: `A gateway owner lease${who.length ? ` (${who.join(", ")})` : ""} in the state directory was renewed across every relaunch wait, so another gateway is running against this state directory — a second container on the same volume, for example. Stop it, then restart the gateway.`,
    };
  }
  if (
    status.phase === "crash_loop_repair_ladder" &&
    conflict?.kind === "state_writer_conflict"
  ) {
    const who = [
      conflict.holderRole ? String(conflict.holderRole) : null,
      conflict.holderPid != null ? `pid ${conflict.holderPid}` : null,
    ].filter(Boolean);
    copy = {
      ...copy,
      headline: "Blocked by another OpenClaw process",
      detail: `Another OpenClaw process${who.length ? ` (${who.join(", ")})` : ""} holds the state directory and relaunch retries are exhausted. Stop that process or wait for it to release, then restart the gateway.`,
    };
  }
  const detailParts = [];
  const countdowns = [];
  const chips = [];
  const budgets = [];

  if (
    status.phase === "degraded_retrying" ||
    status.phase === "degraded_repairing"
  ) {
    if (status.degradedSince) {
      const sinceMs = Date.parse(status.degradedSince);
      if (Number.isFinite(sinceMs)) {
        detailParts.push(
          `Degraded for ${formatDurationLongMs(Math.max(0, nowMs - sinceMs))}.`,
        );
      }
    }
    if (status.degradedReason) {
      detailParts.push(describeDegradedReason(status));
    }
  }
  if (status.phase === "degraded_repairing") {
    const limit = Number(status.repairAttemptLimit) || 0;
    const attempt = Math.min(Number(status.repairAttempts) + 1, limit || 99);
    detailParts.push(
      limit ? `Attempt ${attempt} of ${limit}.` : `Attempt ${attempt}.`,
    );
  }
  if (status.phase === "crash_backoff" && status.lastExit) {
    const exitLabel =
      status.lastExit.code != null
        ? `exit code ${status.lastExit.code}`
        : status.lastExit.signal
          ? `signal ${status.lastExit.signal}`
          : null;
    if (exitLabel) detailParts.push(`Last exit: ${exitLabel}.`);
    if (status.backoff?.attempt) {
      detailParts.push(`Relaunch attempt ${status.backoff.attempt}.`);
    }
  }
  if (status.phase === "safe_mode" && status.suppressedChannels?.length) {
    detailParts.push(`Suppressed: ${status.suppressedChannels.join(", ")}.`);
  }
  if (copy.detail) detailParts.push(copy.detail);
  if (hookAbort && status.phase !== "stopped") {
    detailParts.push(formatPrelaunchHookDetail(hookAbort));
  }

  if (status.phase === "startup_grace" && status.startupGraceUntil) {
    countdowns.push({
      key: "startup_grace",
      label: "Grace window ends",
      endsAt: status.startupGraceUntil,
    });
  }
  if (status.phase === "expected_restart" && status.expectedRestartUntil) {
    countdowns.push({
      key: "expected_restart",
      label: "Restart window ends",
      endsAt: status.expectedRestartUntil,
    });
  }
  if (status.phase === "crash_backoff" && status.backoff?.active) {
    countdowns.push({
      key: "backoff",
      label: "Next relaunch",
      endsAt: new Date(Number(status.backoff.untilMs)).toISOString(),
    });
  }
  const inDegradedPhase = status.phase === "degraded_retrying";
  // Degraded retries back off (WATCHDOG_DEGRADED_CHECK_INTERVAL →
  // _MAX_INTERVAL), so the copy above promises no cadence — this countdown is
  // the operator's only "when" signal. While a probe is in flight the timer
  // has already fired, so dueAt is always in the past and a live countdown
  // would read "imminent" for the whole probe — which can run tens of
  // seconds. Override the VALUE rather than swapping the row for a chip: the
  // row keeps its key/label/shape (no unmount/remount shifting the card) and
  // the chips row's warning styling stays reserved for high-stakes state.
  // dueAt can be null mid-flight (cleared between tick and probe completion);
  // the renderer skips formatCountdownRemaining whenever `value` is present.
  if (inDegradedPhase && status.degradedRetry) {
    const dueAt = status.degradedRetry.dueAt;
    const dueAtIsFinite = !!dueAt && Number.isFinite(Date.parse(dueAt));
    if (status.degradedRetry.inFlight) {
      countdowns.push({
        key: "degraded_retry",
        label: "Next retry",
        endsAt: dueAtIsFinite ? dueAt : null,
        value: "probing…",
      });
    } else if (dueAtIsFinite) {
      countdowns.push({
        key: "degraded_retry",
        label: "Next retry",
        endsAt: dueAt,
      });
    }
  }

  const crashes = Number(status.crashCountInWindow) || 0;
  const crashLimit = Number(status.crashLoopThreshold) || 0;
  if (crashes > 0 && crashLimit > 0) {
    budgets.push({ key: "crashes", label: `${crashes}/${crashLimit} crashes` });
  }
  const repairs = Number(status.repairAttempts) || 0;
  const repairLimit = Number(status.repairAttemptLimit) || 0;
  if (repairs > 0 && repairLimit > 0) {
    budgets.push({ key: "repairs", label: `${repairs}/${repairLimit} repairs` });
  }

  return {
    phase: status.phase,
    tone: copy.tone,
    emoji: copy.emoji,
    headline: copy.headline,
    detail: detailParts.join(" "),
    countdowns,
    chips,
    budgets,
  };
};

// Countdown remaining time, clamped: a deadline in the past (clock skew or a
// window that just closed) renders as "imminent", never a negative duration.
export const formatCountdownRemaining = (endsAt, nowMs = Date.now()) => {
  const endsMs = Date.parse(endsAt);
  if (!Number.isFinite(endsMs)) return null;
  const remaining = endsMs - nowMs;
  if (remaining <= 0) return "imminent";
  return formatDurationLongMs(remaining);
};

// Pure builder for the status-detail row under the Gateway card. Every value
// here is already present in the SSE watchdogStatus payload — this renders
// fields the tab previously fetched and dropped.
export const buildWatchdogStatusDetails = (status = null, nowMs = Date.now()) => {
  if (!status || typeof status !== "object") return [];
  const details = [];
  if (status.degradedSince) {
    const sinceMs = Date.parse(status.degradedSince);
    if (Number.isFinite(sinceMs)) {
      details.push({
        key: "degraded",
        label: `Degraded for ${formatDurationLongMs(Math.max(0, nowMs - sinceMs))}`,
        tone: "warning",
      });
    }
  }
  if (status.lastHealthCheckAt) {
    details.push({
      key: "lastProbe",
      label: `Last probe ${formatRelativeTime(status.lastHealthCheckAt, { nowMs })}`,
      tone: "muted",
    });
  }
  const crashes = crashWindowLabel(status);
  if (crashes && Number(status.crashCountInWindow) > 0) {
    details.push({ key: "crashes", label: `Crashes: ${crashes}`, tone: "warning" });
  }
  if (Number(status.repairAttempts) > 0) {
    details.push({
      key: "repairs",
      label: `Repair attempts: ${status.repairAttempts}`,
      tone: "warning",
    });
  }
  if (status.operationInProgress) {
    details.push({ key: "operation", label: "Operation in progress", tone: "info" });
  }
  // Serving pid first: an adopted gateway has no launch pid (gatewayPid null)
  // but a discovered serving identity — the same rule the gateway card uses.
  const pid = status.servingPid ?? status.gatewayPid ?? null;
  if (pid != null) {
    const adopted = status.supervisionMode === "adopted";
    details.push({
      key: "pid",
      label: `PID ${pid}${adopted ? " (adopted)" : ""}`,
      tone: "muted",
    });
  }
  return details;
};

// OpenClaw 2026.7.1+ can boot into control-plane-safe mode after its
// crash-loop breaker trips: the gateway reports healthy while channel
// autostart stays suppressed. Returns null when no banner should render.
export const buildSafeModeBannerModel = (watchdogStatus = null) => {
  if (!watchdogStatus?.safeMode) return null;
  const channels = Array.isArray(watchdogStatus.suppressedChannels)
    ? watchdogStatus.suppressedChannels
        .map((entry) => String(entry || "").trim())
        .filter(Boolean)
    : [];
  return {
    title: "Gateway is in safe mode",
    body:
      channels.length > 0
        ? `Channel autostart was suppressed by the gateway's crash-loop breaker. Suppressed: ${channels.join(", ")}. These channels are not delivering messages.`
        : "Channel autostart was suppressed by the gateway's crash-loop breaker.",
    channels,
  };
};

const kRequiredPluginReasonCopy = {
  entry_file_missing: "has no entry file on disk",
  workspace_copy: "is replaced by a copy in an agent workspace's .openclaw/extensions folder",
  malformed_id: "is not a valid plugin id",
  plugins_disabled: "cannot load because plugins are turned off in openclaw.json",
  denied: "is on the plugins deny list in openclaw.json",
  entry_disabled: "is disabled in openclaw.json",
  not_allowed: "is missing from the plugins allow list in openclaw.json",
  not_loaded: "did not load when the gateway started",
  "service-failed": "loaded but its service failed",
  hooks_blocked: "loaded but OpenClaw blocked its hooks (check plugins.entries.<id>.hooks and conversation-access approval)",
  diagnostic_error: "loaded but reported an error (check gateway logs)",
  disabled: "is disabled in the running gateway",
  unloaded: "is not loaded in the running gateway",
  absent: "is not known to the running gateway",
  unknown: "has an unknown state in the running gateway",
  missing: "is not loaded",
};

// The required-plugins hold, override or unverified state, from
// GET /api/required-plugins/status. Returns null when nothing should render.
export const buildRequiredPluginsBannerModel = (status = null) => {
  if (!status?.configured) return null;
  if (status.state === "held" && status.hold) {
    const missing = Array.isArray(status.hold.missing) ? status.hold.missing : [];
    const names = missing.map((row) => String(row?.id || "")).filter(Boolean);
    const reasons = missing
      .map((row) => {
        if (!row?.id) return null;
        const key = String(row.reason || row.state || "");
        const words = kRequiredPluginReasonCopy[key] || "not loaded";
        return `${row.id} ${words}`;
      })
      .filter(Boolean);
    return {
      kind: "held",
      tone: "danger",
      title: `Gateway held: required plugin${names.length === 1 ? "" : "s"} ${names.join(", ") || "not loaded"}`,
      body: [
        status.hold.stopFailed
          ? "AlphaClaw could not stop the gateway, so it is still serving without this plugin. AlphaClaw tries to stop it again every minute and refuses webhooks meanwhile."
          : "The gateway is stopped so that no Telegram or webhook turn runs without this plugin. AlphaClaw, this page and the rescue session stay up.",
        reasons.length ? `${reasons.join("; ")}.` : status.hold.message ? String(status.hold.message) : null,
        status.hold.inputsChanged
          ? "The plugin's files or config changed since the hold; AlphaClaw retries on its own, or press Retry now."
          : "Fix the plugin's files or its openclaw.json entry and AlphaClaw retries on its own. Retry checks again now, even if nothing changed.",
        "Run without it starts the gateway WITHOUT the plugin until the next gateway restart; it then has to load again.",
      ]
        .filter(Boolean)
        .join(" "),
      nextAutoRetryAt: status.hold.nextAutoRetryAt || null,
      canRetry: !status.attemptInFlight,
      canOverride: !status.attemptInFlight,
    };
  }
  if (status.state === "overridden" && status.override) {
    const ids = Array.isArray(status.override.ids) ? status.override.ids : [];
    return {
      kind: "overridden",
      tone: "warning",
      title: "Running without a required plugin",
      body: `A person chose to run the gateway without ${ids.join(", ") || "a required plugin"}. This lasts until the next gateway restart, which checks the plugin again.`,
      canRetry: false,
      canOverride: false,
    };
  }
  if (status.state === "unverified") {
    return {
      kind: "unverified",
      tone: "warning",
      title: "Required plugins not yet confirmed",
      body: "AlphaClaw could not yet confirm that the required plugins are loaded in the running gateway, so webhooks answer 503 until it does. Telegram keeps running.",
      canRetry: false,
      canOverride: false,
    };
  }
  return null;
};

// Leading server ISO stamp — the log-writer guarantees every ALPHACLAW line
// starts with a Z-suffixed UTC stamp, but child-process lines matching
// `^\d{4}-\d{2}-\d{2}T` pass through UNNORMALIZED (lib/server/log-writer.js),
// so the pane can see offset-bearing ("+02:00") and naive (no designator)
// stamps too. The zone designator is REQUIRED and part of the match: without
// it, a "+02:00" stamp would partially match, parse as browser-local, and
// render a garbled double offset; naive stamps are ambiguous and pass through
// unchanged like mid-line ISO strings. Anchored and non-backtracking
// (fixed-width digit runs only), so pathological input can't blow up the
// render path.
const kLeadingIsoStampPattern =
  /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2}))/;

const padTwo = (value) => String(value).padStart(2, "0");

// Local fixed-width console stamp: "YYYY-MM-DD HH:mm:ss ±HH:MM". The numeric
// UTC offset survives copy/paste and disambiguates DST-fold duplicate times.
const formatLocalLogStamp = (date) => {
  // getTimezoneOffset() is minutes BEHIND UTC (PDT → 420), so the printed
  // sign inverts: 420 → "-07:00".
  const offsetMinutes = date.getTimezoneOffset();
  const sign = offsetMinutes > 0 ? "-" : "+";
  const absMinutes = Math.abs(offsetMinutes);
  const offset = `${sign}${padTwo(Math.floor(absMinutes / 60))}:${padTwo(absMinutes % 60)}`;
  const day = `${String(date.getFullYear()).padStart(4, "0")}-${padTwo(date.getMonth() + 1)}-${padTwo(date.getDate())}`;
  const time = `${padTwo(date.getHours())}:${padTwo(date.getMinutes())}:${padTwo(date.getSeconds())}`;
  return `${day} ${time} ${offset}`;
};

// Display-only rewrite for the log pane: each line's LEADING ISO stamp becomes
// browser-local fixed-width "YYYY-MM-DD HH:mm:ss ±HH:MM". ISO milliseconds are
// deliberately dropped — ordering in the pane is positional; seconds-level
// scanability wins. Only the leading stamp is rewritten: ISO strings inside
// line bodies stay UTC on purpose (machine-facing payload fragments). Lines
// with no leading match — and stamps that parse to NaN — pass through
// byte-for-byte unchanged.
export const localizeLogTimestamps = (text) =>
  String(text ?? "")
    .split("\n")
    .map((line) => {
      const match = kLeadingIsoStampPattern.exec(line);
      if (!match) return line;
      const parsed = new Date(match[1]);
      if (Number.isNaN(parsed.getTime())) return line;
      return formatLocalLogStamp(parsed) + line.slice(match[1].length);
    })
    .join("\n");

export const formatWatchdogCopyAllText = ({
  logs = "",
  generatedAt = null,
  // One-paste debugging handoff: the live status snapshot and the most
  // recent incident rollups travel with the logs.
  status = null,
  incidents = [],
} = {}) => {
  const sections = [];
  // Machine-facing escalation artifact: "Generated at" deliberately stays UTC ISO.
  const generatedAtLabel =
    generatedAt instanceof Date && !Number.isNaN(generatedAt.getTime())
      ? generatedAt.toISOString()
      : new Date().toISOString();

  sections.push(`# AlphaClaw Watchdog Export`);
  sections.push(`Generated at: ${generatedAtLabel}`);

  if (status && typeof status === "object") {
    sections.push(`## Watchdog Status`);
    sections.push(JSON.stringify(status, null, 2));
  }

  const recentIncidents = Array.isArray(incidents) ? incidents.slice(0, 5) : [];
  if (recentIncidents.length) {
    sections.push(`## Recent Incidents`);
    sections.push(
      recentIncidents
        .map((incident) => {
          const summary =
            incident?.summary && typeof incident.summary === "object"
              ? incident.summary
              : {};
          const duration = Number.isFinite(summary.durationMs)
            ? ` · ${Math.round(summary.durationMs / 1000)}s`
            : "";
          // Machine-facing escalation artifact: "opened <ISO>" deliberately stays UTC ISO.
          return `- #${incident?.id} ${summary.trigger || incident?.incidentKey || "incident"} · ${summary.severity || "warning"} · ${incident?.status}${duration} · opened ${incident?.openedAt}`;
        })
        .join("\n"),
    );
  }

  sections.push(`## Gateway Logs`);
  sections.push(String(logs || "").trim() || "No logs yet.");

  return sections.join("\n\n").trim();
};
