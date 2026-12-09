import { h } from "preact";
import htm from "htm";
import { ActionButton } from "./action-button.js";
import { Badge } from "./badge.js";
import { CheckLineIcon, CloseIcon, ErrorWarningLineIcon } from "./icons.js";
import { InlineErrorChip } from "./inline-error-chip.js";
import { LoadingSpinner } from "./loading-spinner.js";
import { ModalShell } from "./modal-shell.js";
import { PageHeader } from "./page-header.js";
import { useNowMs } from "../hooks/use-now-ms.js";
import {
  buildLoginView,
  kLoginPhase,
  kScanSteps,
} from "./channels/channel-login-model.js";

const html = htm.bind(h);

const kStageToneClass = {
  ok: "text-tone-ok",
  warn: "text-tone-warn",
  bad: "text-tone-bad",
  accent: "text-tone-accent",
};

// The QR sits on a white card in both themes: phone cameras need the light
// quiet zone, and the PNG from the gateway is black on white.
const QrStage = ({ view, qrDataUrl }) => {
  const stage = view.stage || {};
  const toneClass = kStageToneClass[stage.tone] || "text-fg-muted";
  if (view.showQr && qrDataUrl) {
    return html`
      <div class="relative shrink-0 w-72 h-72 rounded-xl bg-white p-3 border border-border">
        <img
          src=${qrDataUrl}
          alt="WhatsApp QR code to scan with your phone"
          width="264"
          height="264"
          class=${`block w-full h-full ${view.qrStale ? "opacity-10" : ""}`}
        />
        ${view.qrStale
          ? html`
              <div class="absolute inset-0 flex flex-col items-center justify-center gap-2 text-center px-4">
                <${ErrorWarningLineIcon} className="w-6 h-6 ac-qr-stale-ink" />
                <p class="text-sm font-semibold ac-qr-stale-ink">${stage.title}</p>
              </div>
            `
          : null}
      </div>
    `;
  }
  return html`
    <div
      class="shrink-0 w-72 h-72 rounded-xl ac-surface-inset flex flex-col items-center justify-center gap-3 text-center px-6"
    >
      ${stage.busy
        ? html`<${LoadingSpinner} className=${`h-6 w-6 ${toneClass}`} />`
        : stage.tone === "ok"
          ? html`
              <span class="inline-flex items-center justify-center h-12 w-12 rounded-full bg-tone-ok-bg">
                <${CheckLineIcon} className="w-6 h-6 text-tone-ok" />
              </span>
            `
          : html`<${ErrorWarningLineIcon} className=${`w-6 h-6 ${toneClass}`} />`}
      <p class="text-sm font-medium text-body">${stage.title || ""}</p>
    </div>
  `;
};

const StatusRow = ({ view }) => {
  if (!view.pill) return null;
  return html`
    <div class="flex flex-wrap items-center justify-between gap-2 min-h-6" role="status" aria-live="polite">
      <${Badge} tone=${view.pill.tone}>
        <span class="inline-flex items-center gap-1.5">
          ${view.pill.busy ? html`<${LoadingSpinner} className="h-3 w-3" />` : null}
          ${view.pill.label}
        </span>
      </${Badge}>
      ${view.countdown
        ? html`
            <span
              class=${`text-xs font-mono tabular-nums ${view.countdown.urgent ? "text-tone-warn" : "text-fg-muted"}`}
            >
              ${view.countdown.label}
            </span>
          `
        : null}
    </div>
  `;
};

const ScanSteps = ({ dimmed = false }) => html`
  <ol class="space-y-2">
    ${kScanSteps.map(
      (step, index) => html`
        <li class="flex items-start gap-3">
          <span
            class="shrink-0 inline-flex items-center justify-center h-5 w-5 rounded-full bg-tone-neutral-bg text-tone-neutral text-xs font-medium tabular-nums"
            aria-hidden="true"
          >
            ${index + 1}
          </span>
          <span class=${`text-sm ${dimmed ? "text-fg-muted" : "text-body"}`}>${step}</span>
        </li>
      `,
    )}
  </ol>
`;

const RelinkConfirm = () => html`
  <div class="ac-surface-inset border border-tone-warn-border rounded-lg px-3 py-2 space-y-1">
    <p class="text-sm font-medium text-tone-warn">Sign this box out of WhatsApp?</p>
    <p class="text-xs text-fg-muted">
      Linking a different phone signs out the current session first. Messages stop until the new
      code is scanned.
    </p>
  </div>
`;

export const ChannelLoginModal = ({ login = null, actions = {} }) => {
  const phase = login?.phase || kLoginPhase.idle;
  const visible = !!login?.account;
  const nowMs = useNowMs(1000, { enabled: visible && phase === kLoginPhase.qr });
  if (!visible) return null;
  const view = buildLoginView({
    phase,
    error: login.error,
    expiresAtMs: login.expiresAtMs,
    refreshedAtMs: login.refreshedAtMs,
    nowMs,
  });
  const accountName = String(login.account?.name || "WhatsApp").trim();
  const settled = phase === kLoginPhase.linked || phase === kLoginPhase.alreadyLinked;
  const confirmingRelink = phase === kLoginPhase.alreadyLinked && login.confirmingRelink;
  const runAction = (action) => {
    if (action === "close") return actions.close?.();
    if (action === "refresh") return actions.refresh?.();
    if (action === "relink") return actions.askRelink?.();
    return undefined;
  };
  return html`
    <${ModalShell}
      visible=${visible}
      onClose=${actions.close}
      panelClassName="bg-modal border border-border rounded-xl p-6 max-w-2xl w-full space-y-5"
    >
      <${PageHeader}
        title=${`Link ${accountName} via QR`}
        actions=${html`
          <button
            type="button"
            onclick=${actions.close}
            class="h-8 w-8 inline-flex items-center justify-center rounded-lg ac-btn-secondary"
            aria-label="Close"
          >
            <${CloseIcon} className="w-3.5 h-3.5" />
          </button>
        `}
      />
      <div class="flex flex-col sm:flex-row items-center sm:items-start gap-6">
        <${QrStage} view=${view} qrDataUrl=${login.qrDataUrl} />
        <div class="min-w-0 flex-1 w-full space-y-4">
          <${StatusRow} view=${view} />
          ${settled
            ? html`<p class="text-sm text-body">${view.stage?.body}</p>`
            : html`<${ScanSteps} dimmed=${!view.showQr || !!view.qrStale} />`}
          ${confirmingRelink ? html`<${RelinkConfirm} />` : null}
          ${phase === kLoginPhase.failed
            ? html`
                <${InlineErrorChip} error=${login.error} />
              `
            : null}
          ${!settled && phase !== kLoginPhase.failed
            ? html`<p class="text-xs text-fg-muted">${view.note || view.stage?.body || ""}</p>`
            : null}
        </div>
      </div>
      <div class="flex flex-wrap justify-end gap-2">
        ${confirmingRelink
          ? html`
              <${ActionButton}
                onClick=${actions.cancelRelink}
                tone="secondary"
                size="sm"
                idleLabel="Keep current phone"
              />
              <${ActionButton}
                onClick=${actions.confirmRelink}
                tone="danger"
                size="sm"
                idleLabel="Sign out and show QR"
              />
            `
          : html`
              ${view.secondary
                ? html`
                    <${ActionButton}
                      onClick=${() => runAction(view.secondary.action)}
                      tone="secondary"
                      size="sm"
                      idleLabel=${view.secondary.label}
                    />
                  `
                : null}
              ${view.primary?.action === "close"
                ? null
                : html`
                    <${ActionButton}
                      onClick=${actions.close}
                      tone="secondary"
                      size="sm"
                      idleLabel="Close"
                    />
                  `}
              ${view.primary
                ? html`
                    <${ActionButton}
                      onClick=${() => runAction(view.primary.action)}
                      tone="primary"
                      size="sm"
                      idleLabel=${view.primary.label}
                    />
                  `
                : null}
            `}
      </div>
    </${ModalShell}>
  `;
};
