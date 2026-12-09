import { formatCountdownClock } from "../../lib/format.js";

// WhatsApp QR pairing, as the modal sees it. The server answers each call
// with one `state` (qr, waiting, linked, already_linked, expired) or an error
// `code`; these phases add the client-side steps around them.
export const kLoginPhase = Object.freeze({
  idle: "idle",
  starting: "starting",
  waitingForGateway: "waiting_for_gateway",
  qr: "qr",
  linked: "linked",
  alreadyLinked: "already_linked",
  expired: "expired",
  failed: "failed",
});

// The gateway is restarting, still booting, or still loading WhatsApp: the
// modal waits and asks again on its own instead of showing an error.
const kGatewayWaitCodes = new Set([
  "gateway_restarting",
  "gateway_starting",
  "whatsapp_loading",
  "whatsapp_settling",
]);

export const kGatewayWaitRetryMs = 3000;
export const kGatewayWaitLimitMs = 4 * 60 * 1000;
export const kQrRefreshedNoticeMs = 4000;
export const kExpiringSoonMs = 30 * 1000;

export const isGatewayWaitError = (error) =>
  kGatewayWaitCodes.has(String(error?.code || ""));

const kGatewayWaitCopy = {
  gateway_restarting: "Waiting for the gateway to restart…",
  gateway_starting: "Waiting for the gateway to finish starting…",
  whatsapp_loading: "Waiting for WhatsApp to load in the gateway…",
  whatsapp_settling: "Waiting for WhatsApp to finish saving…",
};

export const kScanSteps = Object.freeze([
  "Open WhatsApp on your phone.",
  "Go to Settings on iPhone, or the ⋮ menu on Android, then Linked devices.",
  "Tap Link a device and point your phone at this code.",
]);

// Everything the modal renders for a phase, in one place: the status pill,
// the copy on the QR stage, and which actions are offered.
export const buildLoginView = ({
  phase = kLoginPhase.idle,
  error = null,
  expiresAtMs = null,
  refreshedAtMs = null,
  nowMs = 0,
} = {}) => {
  const remainingMs = Number.isFinite(expiresAtMs) ? Math.max(0, expiresAtMs - nowMs) : null;
  switch (phase) {
    case kLoginPhase.qr: {
      const justRefreshed =
        Number.isFinite(refreshedAtMs) && nowMs - refreshedAtMs < kQrRefreshedNoticeMs;
      return {
        pill: justRefreshed
          ? { tone: "accent", label: "QR refreshed", busy: false }
          : { tone: "accent", label: "Waiting for scan…", busy: true },
        showQr: true,
        countdown:
          remainingMs === null
            ? null
            : {
                label: `Expires in ${formatCountdownClock(remainingMs)}`,
                urgent: remainingMs <= kExpiringSoonMs,
              },
        note: "The code refreshes on its own. Keep this window open while you scan.",
      };
    }
    case kLoginPhase.linked:
      return {
        pill: { tone: "ok", label: "Linked", busy: false },
        stage: {
          tone: "ok",
          title: "WhatsApp linked",
          body: "This box is now a linked device. Messages start arriving as soon as WhatsApp finishes syncing.",
        },
        primary: { action: "close", label: "Done" },
      };
    case kLoginPhase.alreadyLinked:
      return {
        pill: { tone: "ok", label: "Already linked", busy: false },
        stage: {
          tone: "ok",
          title: "WhatsApp is linked",
          body: "This account already has a working WhatsApp session, so there is nothing to scan.",
        },
        secondary: { action: "relink", label: "Link a different phone…" },
        primary: { action: "close", label: "Done" },
      };
    case kLoginPhase.expired:
      return {
        pill: { tone: "warn", label: "QR expired", busy: false },
        showQr: true,
        qrStale: true,
        stage: {
          tone: "warn",
          title: "QR code expired",
          body: "This pairing session ran out after three minutes. Get a new code to keep going.",
        },
        primary: { action: "refresh", label: "Refresh QR" },
      };
    case kLoginPhase.failed:
      return {
        pill: { tone: "bad", label: "Login failed", busy: false },
        stage: {
          tone: "bad",
          title: "No QR code yet",
        },
        primary: { action: "refresh", label: "Try again" },
      };
    case kLoginPhase.waitingForGateway:
      return {
        pill: { tone: "accent", label: "Waiting for gateway…", busy: true },
        stage: {
          tone: "accent",
          busy: true,
          title:
            kGatewayWaitCopy[String(error?.code || "")] ||
            "Waiting for the gateway to finish starting…",
          body: "The QR code appears here on its own. This can take a minute after a restart.",
        },
      };
    case kLoginPhase.starting:
      return {
        pill: { tone: "accent", label: "Generating QR…", busy: true },
        stage: {
          tone: "accent",
          busy: true,
          title: "Generating QR code…",
          body: "Asking WhatsApp for a fresh code.",
        },
      };
    default:
      return { pill: null };
  }
};
