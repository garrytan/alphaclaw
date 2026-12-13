import { h } from "preact";
import { useState } from "preact/hooks";
import htm from "htm";
import { useNowMs } from "../hooks/use-now-ms.js";
import {
  formatDurationLongMs,
  formatLocaleDateTimeWithTodayTime,
  formatLocaleDateTimeWithZone,
  formatRelativeTime,
} from "../lib/format.js";
import { ActionButton } from "./action-button.js";
import { Badge } from "./badge.js";
import { ConfirmDialog } from "./confirm-dialog.js";
import { InlineErrorChip } from "./inline-error-chip.js";
import { CloseIcon } from "./icons.js";
import {
  describeRestartPhase,
  isUnfinishedUpgrade,
  isUpgradeOperation,
  useGatewayShell,
} from "./restart-progress-card.js";

const html = htm.bind(h);

export const kReconnectingBannerText = "Reconnecting to AlphaClaw…";
export const kAlphaclawRestartingBannerText =
  "AlphaClaw is restarting — reconnecting automatically";
export const kUnreachableBannerText =
  "Still can't reach AlphaClaw — check that the process is running. If this persists, restart AlphaClaw from your host's dashboard (Render/Railway).";
export const kStalledBannerText =
  "AlphaClaw answers, but its startup hasn't made progress for a while. Check the logs on the Health page, or run alphaclaw diagnose on the host.";
export const kStuckBannerText =
  "AlphaClaw has been starting for a long time without finishing. Check the logs; if this persists, restart AlphaClaw from your host's dashboard (Render/Railway).";
export const buildRestartLoopBannerText = (count) =>
  `AlphaClaw keeps restarting — it started ${count} times in the last 10 minutes. Check the logs on the Health page or run alphaclaw diagnose on the host. If it continues, restart AlphaClaw from your host's dashboard (Render/Railway).`;
// "AlphaClaw is restarting — Preparing" / "Updating AlphaClaw — Starting the gateway".
export const buildBootReconnectText = (reconnect = {}) => {
  const label = reconnect?.label === "Updating AlphaClaw" ? "AlphaClaw is updating"
    : reconnect?.label && reconnect.label !== "Restarting" ? reconnect.label
      : "AlphaClaw is restarting";
  return reconnect?.stageLabel ? `${label} — ${reconnect.stageLabel}` : `${label} — reconnecting automatically`;
};
// The passive boot row: "Upgrading OpenClaw data" during the data upgrade,
// else "<kind headline> — <stage>". Elapsed time is rendered beside it,
// outside the announced text.
export const buildBootBannerText = (bootProgress) => {
  if (!bootProgress?.stageLabel) return null;
  return bootProgress.stage === "upgrading"
    ? bootProgress.stageLabel
    : `${bootProgress.headline || bootProgress.label || "AlphaClaw is restarting"} — ${bootProgress.stageLabel}`;
};
export const kRestartRequiredBannerText =
  "Gateway restart required to apply pending configuration changes.";
export const kDefaultScheduleTime = "03:00";

const kBlockerLabels = {
  active_work: "Active work in progress",
  active_chat_bridge: "Active browser chat run",
  recent_human_activity: "Recent conversation activity",
  activity_truncated: "Activity list truncated (waiting safely)",
  preflight_unavailable: "Activity checks unavailable",
  sessions_unavailable: "Activity checks unavailable",
  probe_unavailable: "Activity checks unavailable",
  probe_timeout: "Activity checks timed out",
  probe_stale: "Activity check stale — rechecking",
  gateway_presence_unverified: "Gateway status unverified",
  box_locked: "Operator box lock held",
  lifecycle_locked: "Another gateway operation is running",
  watchdog_recovering: "Watchdog recovery in progress",
  graceful_ask_unavailable: "Graceful drain unavailable",
  prelaunch_refused: "Prelaunch check paused restart",
};

export const describeDeferredBlocker = (deferred = null) => {
  if (!deferred || typeof deferred !== "object") return null;
  const check = deferred.lastCheck || null;
  const blockedBy = Array.isArray(deferred.blockedBy) && deferred.blockedBy.length
    ? deferred.blockedBy
    : Array.isArray(check?.blockedBy)
      ? check.blockedBy
      : [];
  if (check && check.available === false) {
    return blockedBy[0] && kBlockerLabels[blockedBy[0]]
      ? kBlockerLabels[blockedBy[0]]
      : "Activity checks unavailable";
  }
  if (blockedBy.length > 0) {
    return blockedBy
      .slice(0, 2)
      .map((code) => kBlockerLabels[code] || code)
      .join(" · ");
  }
  if (check && check.available === true) {
    const activeTotal =
      (Number(check.preflightActiveWorkCount) || 0) +
      (Number(check.sessionActiveRunCount) || 0) +
      (Number(check.chatBridgeLiveCount) || 0);
    if (activeTotal === 0) return "0 active runs — ready on next check";
    return `${activeTotal} active run${activeTotal === 1 ? "" : "s"}`;
  }
  return "Waiting for first activity check";
};

export const formatDeferredHeadline = (deferred, nowMs = Date.now()) => {
  if (!deferred || typeof deferred !== "object") return "";
  if (deferred.state === "checking") {
    return "Checking if gateway is quiet before restarting…";
  }
  if (deferred.state === "suspended_failed") {
    return deferred.failure?.message || "Queued gateway restart failed — review logs before retrying";
  }
  if (deferred.state === "prelaunch_refused") {
    return deferred.failure?.message || "Queued gateway restart paused by prelaunch check";
  }
  const quietMin = Math.max(0, Math.round(Number(deferred.quietMs || 0) / 60000));
  const quietPhrase = quietMin > 0 ? `Waiting for ${quietMin} quiet minute${quietMin === 1 ? "" : "s"}` : "Waiting for active work to finish";
  const queuedAgo = deferred.queuedAt ? formatRelativeTime(deferred.queuedAt, { nowMs }) : null;
  return queuedAgo ? `${quietPhrase} · queued ${queuedAgo}` : quietPhrase;
};

// "HH:MM" → the next time the local clock shows it (today, else tomorrow),
// as epoch ms; null for anything else.
export const nextLocalOccurrence = (timeValue, nowMs = Date.now()) => {
  const match = /^(\d{2}):(\d{2})$/.exec(String(timeValue || ""));
  if (!match || Number(match[1]) > 23 || Number(match[2]) > 59) return null;
  const candidate = new Date(nowMs);
  candidate.setHours(Number(match[1]), Number(match[2]), 0, 0);
  if (candidate.getTime() <= nowMs) candidate.setDate(candidate.getDate() + 1);
  return candidate.getTime();
};

// The banner announces and deep-links; the Gateway card owns restart actions
// and progress. The one action here is scheduling the restart for later
// (never restarting now). Connectivity outages supersede the restart slot.
export const buildGlobalBannerModel = ({ shell = {}, visible = false } = {}) => {
  const mode = shell.connectivityMode || "online";
  if (mode === "restart_loop") {
    return { kind: "restart-loop", text: buildRestartLoopBannerText(shell.bootReconnect?.count || 4), showLogs: true };
  }
  if (mode === "alphaclaw_stuck") {
    return { kind: "stuck", text: kStuckBannerText, showRetry: true };
  }
  if (mode === "alphaclaw_stalled") {
    return { kind: "stalled", text: kStalledBannerText, showRetry: true };
  }
  if (mode === "alphaclaw_booting") {
    return { kind: "alphaclaw-restarting", text: buildBootReconnectText(shell.bootReconnect) };
  }
  if (mode === "unreachable") {
    return { kind: "unreachable", text: kUnreachableBannerText, showRetry: true };
  }
  if (mode === "reconnecting") {
    return { kind: "reconnecting", text: kReconnectingBannerText };
  }
  if (mode === "alphaclaw_restarting") {
    return { kind: "alphaclaw-restarting", text: kAlphaclawRestartingBannerText };
  }
  const operation = shell.restartOperation || null;
  if (operation?.phase === "running") {
    // The same phase sentence the Gateway card shows — never a step count.
    const phase = describeRestartPhase(operation.steps);
    const upgrade = isUpgradeOperation(operation);
    return {
      kind: "operation",
      text: phase
        ? `${upgrade ? "Upgrading OpenClaw data" : "Restarting"}: ${phase}`
        : upgrade
          ? "OpenClaw data upgrade in progress"
          : "Restart in progress",
      showView: true,
    };
  }
  // The boot timeline row: below connectivity and a running operation,
  // above stale/failed/restart-required. Passive (the Gateway card owns
  // every action).
  const boot = shell.bootProgress;
  if (boot && boot.outcome === null && buildBootBannerText(boot)) {
    return { kind: "boot", text: buildBootBannerText(boot), showView: true, elapsedFrom: Number(boot.startedAt) || null };
  }
  if (shell.statusFreshness?.mode === "stale") {
    return { kind: "stale-status", text: "Last known — status updates unavailable", showRetry: true };
  }
  if (operation?.phase === "failed") {
    return {
      kind: "failure",
      text: isUpgradeOperation(operation) ? "OpenClaw's data upgrade retry failed" : "Gateway restart failed",
      showView: true,
    };
  }
  if (isUnfinishedUpgrade(operation)) {
    return { kind: "failure", text: "The gateway is running again, but OpenClaw's data upgrade didn't finish", showView: true };
  }
  const deferred = shell.deferredRestart;
  const canControl =
    typeof shell.canControlRestarts === "boolean"
      ? shell.canControlRestarts
      : shell.identityRole !== "member";
  if (deferred?.active && deferred.mode === "idle") {
    const reasons = Array.isArray(shell.restartReasons) ? shell.restartReasons : [];
    const tone =
      deferred.state === "suspended_failed" || deferred.state === "prelaunch_refused"
        ? "error"
        : deferred.state === "checking"
          ? "cyan"
          : deferred.longWaitWarning
            ? "warning"
            : "neutral";
    return {
      kind: "deferred",
      deferred,
      tone,
      text: formatDeferredHeadline(deferred),
      showView: true,
      dismissible: false,
      reasons,
      canControl,
    };
  }
  if (shell.restartRequired || visible || Boolean(shell.restartSchedule)) {
    const reasons = Array.isArray(shell.restartReasons) ? shell.restartReasons : [];
    return {
      kind: "required",
      text: kRestartRequiredBannerText,
      showView: true,
      dismissible: true,
      reasons,
      schedule: shell.restartSchedule || null,
      // Only server-side reasons can be scheduled, and only by an admin.
      canSchedule: reasons.length > 0 && canControl,
      canControl,
    };
  }
  // Lowest precedence, passive: the upgrade alert lives under the Gateway
  // card; the banner only points there (never the admin-only notice).
  const alert = shell.upgradeAlert;
  if (alert && alert.kind !== "snapshotless" && alert.headline) {
    return { kind: "upgrade", text: alert.headline, showView: true };
  }
  return null;
};

export const GlobalRestartBanner = ({
  visible = false,
  onDismiss = () => {},
}) => {
  const shell = useGatewayShell();
  const model = buildGlobalBannerModel({ shell, visible });
  const [picking, setPicking] = useState(false);
  const [timeValue, setTimeValue] = useState(kDefaultScheduleTime);
  const [saving, setSaving] = useState(false);
  const [queueingIdle, setQueueingIdle] = useState(false);
  const [cancellingDeferred, setCancellingDeferred] = useState(false);
  const [confirmOverride, setConfirmOverride] = useState(false);
  const nowMs = useNowMs(model?.elapsedFrom ? 1000 : 30000, {
    enabled: !!model?.elapsedFrom || model?.kind === "required" || model?.kind === "deferred",
  });
  if (!model) return null;
  // Server-anchored elapsed (the frame's compute time vs its receipt).
  const offsetMs = shell.statusFreshness?.observedAtMs && shell.statusFreshness?.receivedAtMs
    ? shell.statusFreshness.observedAtMs - shell.statusFreshness.receivedAtMs
    : 0;
  const elapsed = model.elapsedFrom ? formatDurationLongMs(Math.max(0, nowMs + offsetMs - model.elapsedFrom)) : null;
  const shellActions = shell.actions || {};
  const handleRetry = shellActions.retryConnect || null;
  const handleDismiss = shellActions.dismissRestartBanner || onDismiss;
  const reasons = model.reasons || [];
  const schedule = model.schedule;
  const showPicker = model.canSchedule && !schedule && picking;
  const handleSchedule = async () => {
    const at = nextLocalOccurrence(timeValue, Date.now());
    if (!at || !shellActions.scheduleRestart) return;
    setSaving(true);
    const saved = await shellActions.scheduleRestart(new Date(at).toISOString());
    setSaving(false);
    if (saved) setPicking(false);
  };
  const timeTag = (value, text) => html`<time
    datetime=${new Date(value).toISOString()}
    title=${formatLocaleDateTimeWithZone(value, { valueIsEpochMs: true })}
  >${text}</time>`;

  const deferred = model.kind === "deferred" ? model.deferred : null;
  const deferredToneClass =
    model.tone === "error"
      ? "border-status-error-border bg-status-error-bg"
      : model.tone === "warning"
        ? "border-status-warning-border bg-status-warning-bg"
        : model.tone === "cyan"
          ? "border-accent/40 bg-surface"
          : "";
  const deferredBadgeTone =
    model.tone === "error"
      ? "danger"
      : model.tone === "warning"
        ? "warning"
        : model.tone === "cyan"
          ? "cyan"
          : "neutral";
  const deferredBadgeLabel =
    deferred?.state === "checking"
      ? "Checking idle"
      : deferred?.state === "suspended_failed"
        ? "Restart failed"
        : deferred?.state === "prelaunch_refused"
          ? "Prelaunch paused"
          : deferred?.longWaitWarning
            ? "Waiting 6h+"
            : "Queued for idle";
  const deferredHeadline = deferred ? formatDeferredHeadline(deferred, nowMs) : model.text;
  const deferredBlocker = deferred ? describeDeferredBlocker(deferred) : null;
  const checkedAt = Number(deferred?.lastCheck?.checkedAt) || 0;
  const handleQueueIdle = async () => {
    if (!shellActions.queueIdleRestart) return;
    setQueueingIdle(true);
    try {
      await shellActions.queueIdleRestart();
    } finally {
      setQueueingIdle(false);
    }
  };
  const handleCancelDeferred = async () => {
    if (!shellActions.cancelDeferredRestart) return;
    setCancellingDeferred(true);
    try {
      await shellActions.cancelDeferredRestart(deferred?.queueId || null);
    } finally {
      setCancellingDeferred(false);
    }
  };

  return html`
    <div class=${`global-restart-banner ${deferredToneClass}`.trim()} role="status">
      <div class="global-restart-banner__content flex-wrap gap-2">
        <div class="global-restart-banner__body min-w-0">
          <p class="global-restart-banner__text tabular-nums break-words" aria-live="polite">
            ${deferred
              ? html`<${Badge} tone=${deferredBadgeTone}>${deferredBadgeLabel}</${Badge}>${" "}`
              : null}${deferredHeadline}${elapsed
              ? html` <span aria-hidden="true">· ${elapsed}</span>`
              : null}${model.showLogs
              ? html` <span aria-hidden="true">·</span>${" "}
                  <a class="ac-tip-link" href="#/health">View logs</a>`
              : null}${model.showView
              ? html` <span aria-hidden="true">·</span>${" "}
                  <a class="ac-tip-link" href="#/home">view</a>`
              : null}
          </p>
          ${deferred?.longWaitWarning && deferred.state === "waiting"
            ? html`<p class="text-xs text-status-warning mt-1">
                Still waiting — review blockers below or override only when ready.
              </p>`
            : null}
          ${deferred && (deferred.state === "waiting" || deferred.state === "checking")
            ? html`<p class="text-xs text-fg-muted mt-1 break-words tabular-nums">
                ${deferredBlocker}${checkedAt > 0
                  ? html` · last checked ${timeTag(checkedAt, formatRelativeTime(checkedAt, { nowMs }))}`
                  : null}
              </p>`
            : null}
          ${deferred?.failure?.hint
            ? html`<p class="text-xs text-body mt-1 break-words">${deferred.failure.hint}</p>`
            : null}
          ${deferred && reasons.length > 0
            ? html`<details class="mt-1.5 text-xs text-fg-muted">
                <summary class="cursor-pointer hover:text-body">
                  Pending changes (${reasons.length})
                </summary>
                <ul class="global-restart-banner__reasons mt-1">
                  ${reasons.map((reason) => {
                    const since = Number(reason.since || reason.addedAt) || 0;
                    return html`<li key=${reason.code} class="break-words">
                      ${reason.label || reason.code}${since > 0
                        ? html` · pending since ${timeTag(since, formatRelativeTime(since, { nowMs }))}`
                        : null}
                    </li>`;
                  })}
                </ul>
              </details>`
            : reasons.length
              ? html`<ul class="global-restart-banner__reasons">
                  ${reasons.map((reason) => {
                    const since = Number(reason.since || reason.addedAt) || 0;
                    return html`<li key=${reason.code} class="break-words">
                      ${reason.label || reason.code}${since > 0
                        ? html` · pending since ${timeTag(since, formatRelativeTime(since, { nowMs }))}`
                        : null}
                    </li>`;
                  })}
                </ul>`
              : null}
          ${schedule
            ? html`<p class="global-restart-banner__text">
                Restart scheduled for ${timeTag(
                  schedule.at,
                  formatLocaleDateTimeWithTodayTime(schedule.at, { valueIsEpochMs: true }),
                )} (${formatRelativeTime(schedule.at, { nowMs, allowFuture: true })})
              </p>`
            : null}
          ${deferred && shell.cancelDeferredError
            ? html`<div class="mt-1.5">
                <${InlineErrorChip}
                  error=${shell.cancelDeferredError}
                  headline="Couldn't cancel queued restart."
                />
              </div>`
            : null}
        </div>
        ${model.showRetry || model.dismissible || (deferred && model.canControl)
          ? html`
              <div class="global-restart-banner__actions flex flex-wrap items-center gap-2">
                ${model.showRetry && handleRetry
                  ? html`<${ActionButton}
                      onClick=${handleRetry}
                      tone="secondary"
                      size="sm"
                      idleLabel="Retry"
                      className="ac-touch"
                    />`
                  : null}
                ${deferred && model.canControl && deferred.state !== "committed"
                  ? html`<${ActionButton}
                      onClick=${handleCancelDeferred}
                      tone="secondary"
                      size="sm"
                      idleLabel="Cancel queued restart"
                      loading=${cancellingDeferred}
                      loadingLabel="Cancelling…"
                      className="ac-touch"
                    />`
                  : null}
                ${deferred && model.canControl
                  ? html`<${ActionButton}
                      onClick=${() => setConfirmOverride(true)}
                      tone="danger"
                      size="sm"
                      idleLabel="Override wait & restart now"
                      className="ac-touch"
                    />`
                  : null}
                ${model.kind === "required" && model.canControl && !schedule && !picking && shellActions.queueIdleRestart
                  ? html`<${ActionButton}
                      onClick=${handleQueueIdle}
                      tone="secondary"
                      size="sm"
                      idleLabel="Restart when idle"
                      loading=${queueingIdle}
                      loadingLabel="Queueing…"
                      className="ac-touch"
                    />`
                  : null}
                ${model.canSchedule && schedule
                  ? html`<${ActionButton}
                      onClick=${shellActions.cancelScheduledRestart}
                      tone="secondary"
                      size="sm"
                      idleLabel="Cancel schedule"
                      className="ac-touch"
                    />`
                  : null}
                ${model.canSchedule && !schedule && !picking
                  ? html`<${ActionButton}
                      onClick=${() => setPicking(true)}
                      tone="secondary"
                      size="sm"
                      idleLabel="Schedule…"
                      className="ac-touch"
                    />`
                  : null}
                ${showPicker
                  ? html`
                      <input
                        type="time"
                        class="global-restart-banner__time"
                        aria-label="Restart time (your local time)"
                        value=${timeValue}
                        onInput=${(event) => setTimeValue(event.currentTarget.value)}
                      />
                      <${ActionButton}
                        onClick=${handleSchedule}
                        tone="secondary"
                        size="sm"
                        idleLabel="Schedule"
                        loading=${saving}
                        loadingLabel="Saving…"
                        disabled=${!nextLocalOccurrence(timeValue)}
                        className="ac-touch"
                      />
                      <${ActionButton}
                        onClick=${() => setPicking(false)}
                        tone="ghost"
                        size="sm"
                        idleLabel="Cancel"
                        className="ac-touch"
                      />
                    `
                  : null}
                ${model.dismissible
                  ? html`
                      <button
                        type="button"
                        onclick=${handleDismiss}
                        class="global-restart-banner__dismiss ac-btn-ghost ac-touch"
                        aria-label="Dismiss restart banner"
                        title="Dismiss banner"
                      >
                        <${CloseIcon} className="h-3.5 w-3.5" />
                      </button>
                    `
                  : null}
              </div>
            `
          : null}
      </div>
      ${confirmOverride
        ? html`<${ConfirmDialog}
            visible=${true}
            title="Override wait & restart now?"
            message="May interrupt active work. This overrides the idle quiet window and restarts the gateway immediately."
            confirmLabel="Override & restart now"
            confirmTone="danger"
            onConfirm=${() => {
              setConfirmOverride(false);
              shellActions.overrideDeferredRestart?.();
            }}
            onCancel=${() => setConfirmOverride(false)}
          />`
        : null}
    </div>
  `;
};
