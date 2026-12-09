import { h } from "preact";
import { useEffect, useRef } from "preact/hooks";
import htm from "htm";
import { ActionButton } from "../../action-button.js";
import { CheckLineIcon, CloseIcon } from "../../icons.js";
import { InlineErrorChip } from "../../inline-error-chip.js";
import { LoadingSpinner } from "../../loading-spinner.js";
import { useNowMs } from "../../../hooks/use-now-ms.js";
import { formatDurationCompactMs } from "../../../lib/format.js";
import { buildChannelCreateView, describeChannelCreateSummary, kChannelCreateStatus } from "./model.js";
import { retainChannelCreateViewer } from "./store.js";

const html = htm.bind(h);

const kHealthHash = "/health";
const kChannelsHash = "/channels";
const kStateWords = {
  done: "Done",
  active: "In progress",
  pending: "Not started",
  failed: "Failed",
  unknown: "Unknown",
};
const kTitleClassByState = {
  done: "text-body",
  active: "text-bright font-medium",
  pending: "text-fg-muted",
  failed: "text-bright font-medium",
  unknown: "text-body",
};
const kStatusLineClassByStatus = {
  [kChannelCreateStatus.SUCCEEDED]: "text-tone-ok font-medium",
};

const formatElapsed = (ms) => (ms < 1000 ? "<1s" : formatDurationCompactMs(ms));
const goTo = (hash) => {
  if (typeof window !== "undefined") window.location.hash = hash;
};

const StepGlyph = ({ state }) => html`
  <span class=${`ac-step-glyph ac-step-glyph--${state}`} aria-hidden="true">
    ${state === "done"
      ? html`<${CheckLineIcon} className="h-3 w-3" />`
      : state === "active"
        ? html`<${LoadingSpinner} className="h-5 w-5" />`
        : state === "failed"
          ? html`<${CloseIcon} className="h-3 w-3" />`
          : state === "unknown"
            ? "?"
            : null}
  </span>
`;

const StepRow = ({ row }) => html`
  <li class="ac-step" data-step=${row.id} data-state=${row.state}>
    <span class="ac-step-rail">
      <${StepGlyph} state=${row.state} />
      <span class="ac-step-line" aria-hidden="true"></span>
    </span>
    <div class="ac-step-body">
      <div class="flex items-baseline justify-between gap-3">
        <span class=${`text-sm ${kTitleClassByState[row.state] || "text-body"}`}>
          ${row.title}
          <span class="sr-only">: ${kStateWords[row.state] || row.state}</span>
        </span>
        ${row.elapsedMs != null
          ? html`<span
              class=${`font-mono text-xs tabular-nums shrink-0 ${row.state === "active" ? "text-body" : "text-fg-muted"}`}
              aria-hidden=${row.state === "active" ? "true" : null}
              >${formatElapsed(row.elapsedMs)}</span
            >`
          : null}
      </div>
      ${row.detail ? html`<p class="text-xs text-fg-muted mt-0.5">${row.detail}</p>` : null}
    </div>
  </li>
`;

// The live progress panel that replaces the Add channel form while the
// server works. Presentational: every string and state comes from
// buildChannelCreateView, which is driven by the server's own events.
export const ChannelCreateProgress = ({
  operation = null,
  onClose = () => {},
  onBackToForm = null,
  onLinkAccount = null,
  onRestartGateway = null,
}) => {
  const running = operation?.status === kChannelCreateStatus.RUNNING;
  const nowMs = useNowMs(1000, { enabled: running });
  const rootRef = useRef(null);
  const status = operation?.status || "";
  useEffect(() => retainChannelCreateViewer(), []);
  // The form's Create button (and later Hide) leaves the page when the panel
  // changes state; focus moves to the panel so it is never lost to the body.
  useEffect(() => {
    if (status) rootRef.current?.focus?.({ preventScroll: true });
  }, [status]);
  const view = buildChannelCreateView(operation, running ? nowMs : operation?.finishedAt ?? nowMs);
  if (!view) return null;

  const succeeded = view.status === kChannelCreateStatus.SUCCEEDED;
  const failure = view.failure;
  const leave = (hash) => {
    onClose();
    goTo(hash);
  };
  // A link out of the window is only offered once the window may be left
  // (canHide): before the channel is saved, a failed add is still undone.
  const logsLink = html`<a class="ac-tip-link text-xs" href=${`#${kHealthHash}`}>View logs</a>`;
  const button = (label, onClick, tone = "secondary", disabled = false) =>
    html`<${ActionButton} onClick=${onClick} tone=${tone} size="md" idleLabel=${label} disabled=${disabled} />`;

  const canLink = succeeded && view.nextStep?.kind === "link" && typeof onLinkAccount === "function";
  const linkElsewhere = succeeded && view.nextStep?.kind === "link" && !canLink;
  const nextStepText = linkElsewhere ? view.nextStep.elsewhereText : view.nextStep?.text;

  let actions;
  if (running) {
    actions = button("Hide", onClose, "secondary", !view.canHide);
  } else if (succeeded) {
    actions = html`
      ${button("Done", onClose, canLink || linkElsewhere ? "secondary" : "primary")}
      ${canLink ? button(view.nextStep.actionLabel, onLinkAccount, "primary") : null}
      ${linkElsewhere ? button(view.nextStep.elsewhereActionLabel, () => leave(kChannelsHash), "primary") : null}
    `;
  } else if (failure.action === "refresh") {
    actions = button("Refresh channels", onClose, "primary");
  } else if (failure.action === "channels") {
    actions = button("Check channels", () => leave(kChannelsHash), "primary");
  } else if (failure.action === "form") {
    actions = html`
      ${button("Close", onClose)}
      ${typeof onBackToForm === "function" ? button("Back to form", onBackToForm, "primary") : null}
    `;
  } else {
    const restartHere = failure.action === "restart" && typeof onRestartGateway === "function";
    actions = html`
      ${button("Close", onClose)}
      ${restartHere
        ? button("Restart gateway", onRestartGateway, "primary")
        : button("Check gateway status", () => leave(kHealthHash), "primary")}
    `;
  }

  return html`
    <div class="space-y-3 outline-none" data-channel-create=${view.status} tabindex="-1" ref=${rootRef}>
      <div class="flex items-baseline justify-between gap-3">
        <p
          class=${`text-sm min-w-0 ${kStatusLineClassByStatus[view.status] || "text-body"}`}
          role="status"
          aria-live="polite"
        >
          ${view.statusLine}
        </p>
        <span class="text-xs text-fg-muted shrink-0" title="Time since you pressed Create channel">
          Total${" "}<span class="font-mono tabular-nums">${formatElapsed(view.totalElapsedMs)}</span>
        </span>
      </div>
      ${failure
        ? html`<${InlineErrorChip}
            headline=${failure.headline}
            error=${{ message: failure.message, hint: failure.hint }}
          />`
        : null}
      <ol class="ac-steps ac-surface-inset px-4 py-3" aria-label="Progress">
        ${view.rows.map((row) => html`<${StepRow} key=${row.id} row=${row} />`)}
      </ol>
      ${view.overdueNote
        ? html`<p class="text-xs text-body" role="status" data-channel-create-overdue>
            <span class="text-tone-warn font-medium">Taking longer than usual.</span>${" "}${view.overdueNote}
          </p>`
        : null}
      ${view.reconnecting
        ? html`<p class="text-xs text-body" role="status">
            <span class="text-tone-warn font-medium">Reconnecting to AlphaClaw.</span>${" "}The add keeps running on
            the server.
          </p>`
        : null}
      ${running
        ? html`<p class="text-xs text-fg-muted">
            ${view.overdueNote
              ? "Agents pause until the gateway is ready."
              : "A gateway restart usually takes 30 to 90 seconds, and agents pause until it is ready."}${" "}${view.canHide
              ? "You can hide this window; the add keeps going and the page shows its progress."
              : "You can hide this window once the channel is saved."}
          </p>`
        : null}
      ${nextStepText ? html`<p class="text-sm text-body">${nextStepText}</p>` : null}
      <div class="flex items-center justify-between gap-2 pt-1">
        <div class="min-w-0">${failure || (view.overdueNote && view.canHide) ? logsLink : null}</div>
        <div class="flex justify-end gap-2">${actions}</div>
      </div>
    </div>
  `;
};

// The add's one-line stand-in on the page while its window is hidden, so a
// running or unacknowledged add is never invisible.
export const ChannelCreateNotice = ({ operation = null, onShow = () => {} }) => {
  const summary = describeChannelCreateSummary(operation);
  if (!summary) return null;
  return html`
    <div
      class="ac-surface-inset rounded-lg px-3 py-2 flex items-center justify-between gap-3"
      role="status"
      data-channel-create-notice=${operation.status}
    >
      <div class="flex items-center gap-3 min-w-0">
        <${StepGlyph} state=${summary.state} />
        <div class="min-w-0">
          <p class="text-sm text-body">
            ${summary.title}<span class="sr-only">: ${kStateWords[summary.state] || summary.state}</span>
          </p>
          <p class="text-xs text-fg-muted">${summary.detail}</p>
        </div>
      </div>
      <${ActionButton} onClick=${onShow} tone="secondary" size="sm" idleLabel=${summary.actionLabel} />
    </div>
  `;
};
