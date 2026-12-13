import { h } from 'preact';
import { useState, useEffect } from 'preact/hooks';
import { createPortal } from 'preact/compat';
import htm from 'htm';
const html = htm.bind(h);

let toastId = 0;
let addToastFn = null;

const kToastClassByType = {
  success: "bg-status-success-bg border border-status-success-border text-status-success",
  error: "bg-status-error-bg border border-status-error-border text-status-error",
  warning: "bg-status-warning-bg border border-status-warning-border text-status-warning",
  info: "bg-status-info-bg border border-status-info-border text-status-info",
};

const normalizeToastType = (type) => {
  const normalized = String(type || "")
    .trim()
    .toLowerCase();
  return Object.hasOwn(kToastClassByType, normalized) ? normalized : "info";
};

const kDefaultToastDurationMs = 4000;

export const computeToastDurationMs = (text, requestedMs = null) => {
  const words = String(text || "").trim().split(/\s+/).filter(Boolean).length;
  const readableMs = Math.max(kDefaultToastDurationMs, words * 400 + 2000);
  const explicit = Number(requestedMs);
  return Number.isFinite(explicit) && explicit > 0 ? Math.max(explicit, readableMs) : readableMs;
};

export function showToast(text, type = "info", { durationMs = null } = {}) {
  if (addToastFn) {
    addToastFn({
      id: ++toastId,
      text,
      type: normalizeToastType(type),
      durationMs: computeToastDurationMs(text, durationMs),
    });
  }
}

export function ToastContainer({
  className = "fixed bottom-4 right-4 z-50 space-y-2",
}) {
  const [toasts, setToasts] = useState([]);

  useEffect(() => {
    addToastFn = (t) => {
      setToasts(prev => [...prev, t]);
      setTimeout(
        () => setToasts(prev => prev.filter(x => x.id !== t.id)),
        Number(t.durationMs) > 0 ? Number(t.durationMs) : kDefaultToastDurationMs,
      );
    };
    return () => { addToastFn = null; };
  }, []);

  if (toasts.length === 0) return null;

  return createPortal(
    html`<div class=${className} style=${{ zIndex: 70 }}>
      ${toasts.map(t => html`
        <div key=${t.id} class="${kToastClassByType[normalizeToastType(t.type)]} px-4 py-2 rounded-lg text-sm">
          ${t.text}
        </div>
      `)}
    </div>`,
    document.body,
  );
}
