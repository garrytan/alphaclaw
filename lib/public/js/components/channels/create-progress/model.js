import { describeRestartPhase } from "../../restart-progress-card.js";
import { getChannelMeta } from "../../../lib/channel-registry.js";
import { formatDurationCompactMs } from "../../../lib/format.js";

// Adding a channel is five pieces of real work on the server. Each row below
// is driven by the server's own events on the channel-add operation stream:
// `phase` events for the channel's own work and `step` events for the
// gateway cold start. Nothing here is a guess or a timer-driven animation.
export const kChannelCreateRowIds = Object.freeze(["save", "register", "stop", "start", "ready"]);

const kRowOfPhase = Object.freeze({
  saving: 0,
  installing: 1,
  configuring: 1,
  binding: 1,
  restarting: 2,
});
const kRowOfStep = Object.freeze({
  waiting_for_lock: 2,
  box_lock: 2,
  preparing_plugins: 2,
  stopping: 2,
  upgrading_data: 2,
  converging: 2,
  launching: 3,
  waiting_ready: 4,
  ready: 4,
});

// How long a row may run before the panel says it is slower than usual. The
// stop and ready rows use the server's own deadline when the event carries one.
const kSlowAfterMs = Object.freeze([20_000, 75_000, 60_000, 20_000, 120_000]);
const kAskSlowAfterMs = 45_000;

export const kChannelCreateStatus = Object.freeze({
  RUNNING: "running",
  SUCCEEDED: "succeeded",
  // The channel is saved; the gateway restart did not finish.
  RESTART_FAILED: "restart_failed",
  // The add failed and the server undid it.
  FAILED: "failed",
  // The progress stream was lost; the outcome is unknown.
  DISCONNECTED: "disconnected",
});

const finite = (value) => {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : null;
};

const sentence = (text) => {
  const trimmed = String(text || "").trim().replace(/[.…]+$/, "");
  return trimmed ? `${trimmed.charAt(0).toUpperCase()}${trimmed.slice(1)}.` : "";
};

const formatBudget = (ms) => {
  const value = finite(ms);
  if (!value) return "";
  const totalSeconds = Math.round(value / 1000);
  if (totalSeconds >= 60 && totalSeconds % 60 === 0) return `${totalSeconds / 60} min`;
  return formatDurationCompactMs(value);
};

export const createChannelCreateOperation = ({ provider = "", name = "", startedAt = Date.now() } = {}) => ({
  provider: String(provider || "").trim(),
  name: String(name || "").trim(),
  status: kChannelCreateStatus.RUNNING,
  startedAt,
  // Normalised server events in arrival order:
  // { kind, name, row, at, status?, detail?, budgetMs?, pluginInstalled? }
  signals: [],
  // Server clock minus this browser's clock, from the freshest event seen, so
  // a row's live timer is right even when the two clocks disagree.
  clockOffsetMs: null,
  connection: "live",
  finishedAt: null,
  result: null,
  error: null,
});

export const applyChannelCreateEvent = (operation, entry, nowMs = Date.now()) => {
  if (!operation || operation.status !== kChannelCreateStatus.RUNNING) return operation;
  const event = String(entry?.event || "");
  const data = entry?.data && typeof entry.data === "object" ? entry.data : {};
  if (event === "connection") {
    const connection = data.state === "reconnecting" ? "reconnecting" : "live";
    return connection === operation.connection ? operation : { ...operation, connection };
  }
  const name = String((event === "phase" ? data.phase : data.name) || "").trim();
  const row = event === "phase" ? kRowOfPhase[name] : event === "step" ? kRowOfStep[name] : undefined;
  if (row === undefined) return operation;
  const at = finite(data.at) ?? nowMs;
  const offset = at - nowMs;
  const signal = {
    kind: event,
    name,
    row,
    at,
    ...(event === "step" ? { status: String(data.status || "running") } : {}),
    ...(data.detail && typeof data.detail === "object" ? { detail: data.detail } : {}),
    ...(finite(data.budgetMs) ? { budgetMs: finite(data.budgetMs) } : {}),
    ...(data.pluginInstalled === true ? { pluginInstalled: true } : {}),
  };
  return {
    ...operation,
    signals: [...operation.signals, signal],
    // A replayed event arrives late, which only ever makes the offset smaller
    // than the truth: the largest one seen is the closest to the real skew.
    clockOffsetMs: operation.clockOffsetMs == null ? offset : Math.max(operation.clockOffsetMs, offset),
    connection: "live",
  };
};

// Until the settings are saved and the restart begins, a failed add is undone
// by putting the earlier channel settings and env file back. The window stays
// open for that stretch, as it did before it showed progress, so nothing else
// on the page is saved in between and then reverted by that undo.
export const canHideChannelCreate = (operation) =>
  !!operation &&
  (operation.status !== kChannelCreateStatus.RUNNING || operation.signals.some((signal) => signal.row >= 2));

export const settleChannelCreateSuccess = (operation, result = {}, nowMs = Date.now()) => {
  if (!operation) return operation;
  return {
    ...operation,
    status: result?.gatewayRestartFailed === true ? kChannelCreateStatus.RESTART_FAILED : kChannelCreateStatus.SUCCEEDED,
    finishedAt: nowMs,
    connection: "live",
    result: result && typeof result === "object" ? result : {},
  };
};

export const settleChannelCreateFailure = (operation, error = null, nowMs = Date.now()) => {
  if (!operation) return operation;
  return {
    ...operation,
    status: error?.code === "stream_lost" ? kChannelCreateStatus.DISCONNECTED : kChannelCreateStatus.FAILED,
    finishedAt: nowMs,
    connection: "live",
    error: {
      message: String(error?.message || "Could not add the channel").slice(0, 600),
      ...(error?.code ? { code: String(error.code) } : {}),
      ...(error?.hint ? { hint: String(error.hint) } : {}),
      ...(error?.rollback ? { rollback: String(error.rollback) } : {}),
    },
  };
};

// What a restart that did not finish needs from the operator.
// "restart": the stop was refused or cancelled, so trying again is the remedy.
// "blocked": something has to be fixed or finish first (a package or plugin
// check, an upgrade, a held gateway); restarting now would fail the same way.
// "starting" / "recovering": the gateway is coming up or automatic recovery
// owns it, so the next step is to watch it, not to restart it again.
const kRestartAgainCodes = new Set(["stop_refused", "aborted"]);
const kRestartBlockedCodes = new Set(["openclaw_package_refused", "required_plugins_refused"]);

export const classifyRestartOutcome = (result) => {
  const code = String(result?.restartFailure?.code || "");
  if (result?.restartDeferred === true || kRestartBlockedCodes.has(code)) return "blocked";
  if (kRestartAgainCodes.has(code)) return "restart";
  return code === "ready_timeout" ? "starting" : "recovering";
};

const kRestartFailedTitleSuffix = Object.freeze({
  restart: "restart needed",
  blocked: "restart blocked",
  starting: "gateway not ready yet",
  recovering: "gateway not running yet",
});

const describeRestartFailedTitle = (operation, label) =>
  `${label} channel saved, ${kRestartFailedTitleSuffix[classifyRestartOutcome(operation?.result)]}`;

const kTitleByStatus = Object.freeze({
  [kChannelCreateStatus.RUNNING]: (label) => `Adding ${label} channel`,
  [kChannelCreateStatus.SUCCEEDED]: (label) => `${label} channel added`,
  [kChannelCreateStatus.RESTART_FAILED]: (label, operation) => describeRestartFailedTitle(operation, label),
  [kChannelCreateStatus.DISCONNECTED]: () => "Lost the live connection",
  [kChannelCreateStatus.FAILED]: (label) => `Couldn't add ${label} channel`,
});

export const describeChannelCreateTitle = (operation) => {
  const label = getChannelMeta(operation?.provider).label || "Channel";
  return (kTitleByStatus[operation?.status] || kTitleByStatus[kChannelCreateStatus.RUNNING])(label, operation);
};

const rowTitles = (label) => [
  "Save channel settings",
  `Add ${label} to OpenClaw`,
  "Stop gateway",
  "Start gateway",
  "Verify gateway is ready",
];

const failedRowHeadlines = (label) => [
  "Couldn't save the channel settings.",
  `Couldn't add ${label} to OpenClaw.`,
  "Couldn't stop the gateway.",
  "Couldn't start the gateway.",
  "The gateway didn't become ready in time.",
];

const stoppedOnItsOwn = (signal) =>
  signal?.name === "stopping" && signal.detail?.phase === "terminating" && signal.detail?.reason === "closed_not_exited";
const isAsking = (signal) =>
  signal?.name === "stopping" && signal.detail?.phase === "asking" && signal.detail?.status !== "skipped";
const isWaitingForOthers = (signal) =>
  (signal?.name === "waiting_for_lock" || signal?.name === "box_lock") && signal.status === "running";

const describeActiveRow = ({ row, signals, label, elapsedMs }) => {
  const mine = signals.filter((signal) => signal.row === row);
  const last = mine.at(-1) || null;
  if (row === 0) return "Saving your channel settings and enabling the plugin.";
  if (row === 1) {
    if (last?.name === "binding") return "Binding the channel to the agent.";
    if (last?.name === "configuring") return "Writing the channel config.";
    return `OpenClaw is registering the channel. The first time, it also downloads the ${label} plugin, which can take a minute.`;
  }
  if (row === 2) {
    if (stoppedOnItsOwn(last)) {
      return "The gateway stopped accepting connections but has not exited. AlphaClaw is stopping it now.";
    }
    if (last?.name === "waiting_for_lock" && last.status === "running") {
      return "Another gateway operation is running. This restart starts when it finishes.";
    }
    if (isAsking(last) && elapsedMs >= kAskSlowAfterMs) {
      const grace = formatBudget(Number(last.detail?.graceSeconds) * 1000);
      return grace
        ? `OpenClaw is still finishing work in progress. AlphaClaw waits up to ${grace}, then stops it.`
        : "OpenClaw is still finishing work in progress. AlphaClaw stops it if it does not finish.";
    }
    const steps = mine.filter((signal) => signal.kind === "step");
    return sentence(describeRestartPhase(steps)) || "Requesting a gateway restart.";
  }
  if (row === 3) return "Starting a fresh OpenClaw process.";
  if (last?.detail?.phase === "lock_wait") return sentence(describeRestartPhase([last]));
  return "OpenClaw is loading plugins and connecting channels.";
};

// Only a step that has outrun what is normal gets this note. A stop that is
// still inside OpenClaw's own grace period is not overdue: its row says so.
const describeOverdueRow = ({ row, signals, elapsedMs }) => {
  const last = signals.filter((signal) => signal.row === row).at(-1) || null;
  if (row === 2 && isAsking(last)) return null;
  if (elapsedMs < kSlowAfterMs[row]) return null;
  if (row === 0) return "Saving normally takes a second or two.";
  if (row === 1) {
    const budget = formatBudget(signals.filter((signal) => signal.row === 1 && signal.budgetMs).at(-1)?.budgetMs);
    return budget
      ? `OpenClaw gets up to ${budget} for this step. If it runs out, AlphaClaw tries to restore your previous settings and tells you why.`
      : "If OpenClaw does not finish, AlphaClaw tries to restore your previous settings and tells you why.";
  }
  if (row === 2) {
    return isWaitingForOthers(last)
      ? "Another gateway operation is still running. This restart starts when it finishes."
      : "AlphaClaw forces the stop if OpenClaw does not exit.";
  }
  if (row === 3) return "AlphaClaw reports what went wrong if OpenClaw does not start.";
  const budget = formatBudget(last?.budgetMs);
  return budget
    ? `AlphaClaw waits up to ${budget} for the health check, then reports what went wrong.`
    : "AlphaClaw reports what went wrong if the health check never passes.";
};

const kPairingProviders = new Set(["telegram", "discord", "slack"]);

// What the operator does next. WhatsApp has to be linked to a phone; the
// page that can open the QR dialog passes canLink, any other page points at
// Channels. Bot channels pair over a direct message.
const describeNextStep = ({ provider, label }) => {
  if (provider === "whatsapp") {
    return {
      kind: "link",
      text: "Link your phone to start using WhatsApp. Select Link WhatsApp to show a QR code, then scan it in WhatsApp on your phone (Settings, then Linked devices).",
      actionLabel: "Link WhatsApp",
      elsewhereText:
        "Link your phone to start using WhatsApp. Open Channels, then choose Link WhatsApp (QR) in the WhatsApp row's menu.",
      elsewhereActionLabel: "Open Channels",
    };
  }
  if (kPairingProviders.has(provider)) {
    return {
      kind: "pair",
      text: `Next, send your ${label} bot a direct message, then approve the pairing request on the Channels page.`,
      actionLabel: null,
    };
  }
  return null;
};

const describeUndo = (error) => {
  if (error?.hint) return String(error.hint);
  if (error?.rollback === "restored") return "Your previous settings were restored, so you can try again.";
  if (error?.rollback === "incomplete") {
    return "AlphaClaw could not undo every part of this change. Check the Channels list before you try again.";
  }
  return "";
};

// The whole panel as plain data: the component only lays it out.
export const buildChannelCreateView = (operation, nowMs = Date.now()) => {
  if (!operation) return null;
  const { status, signals } = operation;
  const running = status === kChannelCreateStatus.RUNNING;
  const label = getChannelMeta(operation.provider).label || "Channel";
  const titles = rowTitles(label);
  const clockNow = nowMs + (operation.clockOffsetMs ?? 0);
  const endAt = running ? clockNow : (operation.finishedAt ?? nowMs) + (operation.clockOffsetMs ?? 0);

  const starts = titles.map(() => null);
  for (const signal of signals) {
    if (starts[signal.row] == null) starts[signal.row] = signal.at;
  }
  const reached = signals.length ? Math.max(...signals.map((signal) => signal.row)) : 0;
  const startOf = (row) => starts[row] ?? (row === 0 ? operation.startedAt + (operation.clockOffsetMs ?? 0) : null);
  const nextStartAfter = (row) => {
    for (let index = row + 1; index < starts.length; index += 1) {
      if (starts[index] != null) return starts[index];
    }
    return null;
  };

  const succeeded = status === kChannelCreateStatus.SUCCEEDED;
  // A failed restart is pinned on the restart row it reached; with no restart
  // event at all (a refused restart) that is the stop row.
  const failedRow =
    status === kChannelCreateStatus.RESTART_FAILED
      ? Math.max(reached, 2)
      : status === kChannelCreateStatus.FAILED || status === kChannelCreateStatus.DISCONNECTED
        ? reached
        : -1;

  const frontier = Math.max(reached, failedRow);
  const rows = titles.map((title, row) => {
    const startedAt = startOf(row);
    let state = "pending";
    if (succeeded || row < frontier) state = "done";
    else if (row === failedRow) state = status === kChannelCreateStatus.DISCONNECTED ? "unknown" : "failed";
    else if (running && row === reached) state = "active";
    // A row ends when the next one starts; the last row reached ends with
    // the operation, so a failed step still shows how long it ran.
    const finishedAt =
      state === "done" ? nextStartAfter(row) ?? (succeeded ? endAt : null) : state === "failed" ? endAt : null;
    const elapsedMs =
      state === "active" && startedAt != null
        ? Math.max(0, clockNow - startedAt)
        : startedAt != null && finishedAt != null
          ? Math.max(0, finishedAt - startedAt)
          : null;
    const pluginInstalled = row === 1 && signals.some((signal) => signal.pluginInstalled);
    const detail =
      state === "active"
        ? describeActiveRow({ row, signals, label, elapsedMs: elapsedMs ?? 0 })
        : state === "done" && pluginInstalled
          ? `${label} plugin installed.`
          : null;
    return { id: kChannelCreateRowIds[row], title, state, detail, elapsedMs };
  });

  const activeRow = running ? rows[reached] : null;
  const totalElapsedMs = Math.max(0, (running ? nowMs : operation.finishedAt ?? nowMs) - operation.startedAt);
  const stepOf = (row) => `step ${row + 1} of ${rows.length}`;
  const base = {
    status,
    title: describeChannelCreateTitle(operation),
    provider: operation.provider,
    providerLabel: label,
    rows,
    totalElapsedMs,
    reconnecting: running && operation.connection === "reconnecting",
    overdueNote: null,
    failure: null,
    nextStep: null,
  };

  if (running) {
    return {
      ...base,
      canHide: canHideChannelCreate(operation),
      statusLine: `Step ${reached + 1} of ${rows.length}`,
      activeTitle: activeRow.title,
      overdueNote: describeOverdueRow({ row: reached, signals, elapsedMs: activeRow.elapsedMs ?? 0 }),
    };
  }
  if (succeeded) {
    return {
      ...base,
      statusLine: "Gateway ready.",
      nextStep: describeNextStep({ provider: operation.provider, label }),
    };
  }
  if (status === kChannelCreateStatus.RESTART_FAILED) {
    const failure = operation.result?.restartFailure || {};
    const outcome = classifyRestartOutcome(operation.result);
    return {
      ...base,
      statusLine: `Restart stopped at ${stepOf(failedRow)}.`,
      failure: {
        headline:
          outcome === "blocked"
            ? "The channel is saved, but the gateway restart could not start."
            : "The channel is saved, so you don't need to add it again. The gateway restart did not finish.",
        message: String(failure.error || "The gateway did not restart."),
        hint: failure.hint ? String(failure.hint) : "",
        action: outcome === "restart" ? "restart" : "status",
      },
    };
  }
  if (status === kChannelCreateStatus.DISCONNECTED) {
    return {
      ...base,
      statusLine: `Connection lost at ${stepOf(failedRow)}.`,
      failure: {
        headline: "AlphaClaw stopped sending progress for this channel.",
        message: "The add may still be running on the server. Refresh to see whether the channel was added.",
        hint: "",
        action: "refresh",
      },
    };
  }
  return {
    ...base,
    statusLine: `Failed at ${stepOf(failedRow)}.`,
    failure: {
      headline: failedRowHeadlines(label)[failedRow] || "Couldn't add the channel.",
      message: String(operation.error?.message || "Could not add the channel"),
      hint: describeUndo(operation.error),
      // After an undo that did not finish, the list is the thing to look at,
      // not the form.
      action: operation.error?.rollback === "incomplete" ? "channels" : "form",
    },
  };
};

// One line for the page while the modal is hidden: what is happening, or how
// it ended, so the add is never invisible.
export const describeChannelCreateSummary = (operation) => {
  const view = buildChannelCreateView(operation, operation?.finishedAt ?? Date.now());
  if (!view) return null;
  if (view.status === kChannelCreateStatus.RUNNING) {
    return {
      state: "active",
      title: view.title,
      detail: `${view.statusLine}: ${view.activeTitle.charAt(0).toLowerCase()}${view.activeTitle.slice(1)}`,
      actionLabel: "Show progress",
    };
  }
  if (view.status === kChannelCreateStatus.SUCCEEDED) {
    return { state: "done", title: view.title, detail: view.statusLine, actionLabel: "View details" };
  }
  return {
    state: view.status === kChannelCreateStatus.DISCONNECTED ? "unknown" : "failed",
    title: view.title,
    detail: view.failure.headline,
    actionLabel: "View details",
  };
};
