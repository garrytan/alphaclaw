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

// Each step is a list of parts; a one-item array is a label to tap, shown bold.
export const kScanSteps = Object.freeze([
  ["Open ", ["WhatsApp"], " on your phone."],
  ["Go to ", ["Settings"], " on iPhone, or the ", ["⋮"], " menu on Android, then ", ["Linked devices"], "."],
  ["Tap ", ["Link a device"], " and point your phone at this code."],
]);

// Shown under the steps on a narrow screen, where the phone showing this page
// may be the phone being linked.
export const kSamePhoneHint =
  "On the phone you want to link? Open this page on a computer or tablet and scan the code from there.";

// Everything the modal renders for a phase, in one place: the status pill,
// the copy on the QR stage, and which actions are offered. The scan steps show
// only while there is a code on screen to scan.
export const buildLoginView = ({
  phase = kLoginPhase.idle,
  error = null,
  expiresAtMs = null,
  refreshedAtMs = null,
  nowMs = 0,
  reconciling = false,
} = {}) => {
  const remainingMs = Number.isFinite(expiresAtMs) ? Math.max(0, expiresAtMs - nowMs) : null;
  switch (phase) {
    case kLoginPhase.qr: {
      // Time is up but the gateway has not answered yet: a scan in the last
      // second may still link, so wait for its word instead of guessing.
      if (remainingMs === 0) {
        return {
          pill: { tone: "accent", label: "Checking…", busy: false },
          stage: { tone: "accent", busy: true, title: "Checking whether the code was scanned…" },
          body: "The three minutes are up. If your phone scanned the code in time, linking finishes here on its own.",
        };
      }
      const justRefreshed =
        Number.isFinite(refreshedAtMs) && nowMs - refreshedAtMs < kQrRefreshedNoticeMs;
      return {
        pill: justRefreshed
          ? { tone: "accent", label: "QR refreshed", busy: false }
          : { tone: "accent", label: "Waiting for scan…", busy: true },
        showQr: true,
        showSteps: true,
        countdown:
          remainingMs === null
            ? null
            : {
                label: `Time left ${formatCountdownClock(remainingMs)}`,
                urgent: remainingMs <= kExpiringSoonMs,
              },
        note: "The code refreshes on its own. Keep this window open while you scan.",
      };
    }
    case kLoginPhase.linked:
      return {
        pill: { tone: "ok", label: "Linked", busy: false },
        stage: { tone: "ok", title: "WhatsApp linked" },
        body: "AlphaClaw is now a linked device on this WhatsApp account. Messages start arriving as soon as WhatsApp finishes syncing.",
        primary: { action: "close", label: "Done" },
      };
    case kLoginPhase.alreadyLinked:
      return {
        pill: { tone: "ok", label: "Already linked", busy: false },
        stage: { tone: "ok", title: "WhatsApp is linked" },
        body: "This account is already linked to a phone, so there is nothing to scan.",
        secondary: { action: "relink", label: "Link a different phone…" },
        primary: { action: "close", label: "Done" },
      };
    case kLoginPhase.expired:
      return {
        pill: { tone: "warn", label: "QR expired", busy: false },
        stage: { tone: "warn", title: "QR code expired" },
        body: "This code is no longer valid. Codes last three minutes. Get a new one to keep going.",
        primary: { action: "refresh", label: "Refresh QR" },
      };
    case kLoginPhase.failed:
      return {
        pill: { tone: "bad", label: "Login failed", busy: false },
        stage: { tone: "bad", title: "Couldn't get a QR code" },
        primary: { action: "refresh", label: "Try again" },
      };
    case kLoginPhase.waitingForGateway:
      return {
        pill: { tone: "accent", label: "Waiting for gateway…", busy: false },
        stage: {
          tone: "accent",
          busy: true,
          title:
            kGatewayWaitCopy[String(error?.code || "")] ||
            "Waiting for the gateway to finish starting…",
        },
        body: "Nothing to do yet. The QR code appears here on its own, usually within a minute of a restart.",
      };
    case kLoginPhase.starting:
      // The gateway stopped waiting on the code without saying how it ended.
      if (reconciling) {
        return {
          pill: { tone: "accent", label: "Checking…", busy: false },
          stage: { tone: "accent", busy: true, title: "Checking whether the code was scanned…" },
          body: "If your phone scanned the code, linking finishes here on its own. Otherwise a new code appears.",
        };
      }
      return {
        pill: { tone: "accent", label: "Generating QR…", busy: false },
        stage: { tone: "accent", busy: true, title: "Generating QR code…" },
        body: "Asking WhatsApp for a fresh code. This takes a second or two.",
      };
    default:
      return { pill: null };
  }
};
