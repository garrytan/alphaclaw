// Turns what OpenClaw's gateway says about a WhatsApp QR login into the small
// set of states the Setup UI renders. OpenClaw answers `web.login.start` and
// `web.login.wait` with `{ qrDataUrl?, connected?, message, sessionKey? }` and
// no status code, so the fields decide first and the prose only breaks ties.
const kQrDataUrlPrefix = "data:image/png;base64,";
// OpenClaw rejects a longer `currentQrDataUrl` (protocol QrDataUrlSchema).
const kQrDataUrlMaxLength = 16384;
const kDetailMaxLength = 300;

const kLoginErrors = Object.freeze({
  unsupported_provider: {
    status: 400,
    message: "QR login is only available for WhatsApp.",
  },
  invalid_account: {
    status: 400,
    message: "That channel account id is not valid.",
  },
  gateway_restarting: {
    status: 503,
    retryAfterMs: 3000,
    message: "The gateway is restarting.",
    hint: "The QR code appears on its own as soon as the gateway is back.",
  },
  gateway_starting: {
    status: 503,
    retryAfterMs: 3000,
    message: "The gateway is still starting.",
    hint: "The QR code appears on its own as soon as the gateway is ready.",
  },
  whatsapp_loading: {
    status: 503,
    retryAfterMs: 3000,
    message: "WhatsApp is still loading in the gateway.",
    hint: "This can take a minute after a restart. The QR code appears on its own.",
  },
  whatsapp_settling: {
    status: 503,
    retryAfterMs: 2000,
    message: "WhatsApp is still saving its previous session.",
    hint: "The QR code appears on its own in a moment.",
  },
  whatsapp_plugin_missing: {
    status: 409,
    message: "The gateway has no WhatsApp plugin installed.",
  },
  qr_timeout: {
    status: 504,
    message: "WhatsApp did not send a QR code in time.",
    hint: "Check that this box can reach WhatsApp, then try again.",
  },
  gateway_timeout: {
    status: 504,
    message: "The gateway did not answer in time.",
    hint: "Try again. If it keeps happening, check the gateway on the Watchdog tab.",
  },
  gateway_unreachable: {
    status: 503,
    message: "AlphaClaw could not reach the gateway.",
    hint: "Check the gateway on the Watchdog tab, then try again.",
  },
  whatsapp_unreachable: {
    status: 502,
    message: "This server could not reach WhatsApp.",
    hint: "Check its internet connection and DNS, then try again.",
  },
  login_failed: {
    status: 502,
    message: "WhatsApp login failed.",
  },
});

class WhatsAppLoginError extends Error {
  constructor(code, { detail = "", hint = "" } = {}) {
    const spec = kLoginErrors[code] || kLoginErrors.login_failed;
    super(spec.message);
    this.name = "WhatsAppLoginError";
    this.code = kLoginErrors[code] ? code : "login_failed";
    this.status = spec.status;
    this.retryable = Number.isFinite(spec.retryAfterMs);
    this.retryAfterMs = spec.retryAfterMs || null;
    this.hint = hint || spec.hint || "";
    this.detail = detail;
  }
}

// OpenClaw's prose can name the linked number or its jid. That is the
// operator's own contact data, so it never rides an error body or a log line.
const scrubUpstreamText = (value) =>
  String(value || "")
    .replace(/\s+/g, " ")
    .replace(/\+?\d[\d\s().-]{5,}\d(?::\d+)?(?:@[\w.-]+)?/g, "[number]")
    .trim()
    .slice(0, kDetailMaxLength);

const kWhatsAppNetworkPattern = /ENOTFOUND|EAI_AGAIN|ENETUNREACH|ETIMEDOUT|ECONNREFUSED|ECONNRESET/;

// OpenClaw wraps the cause as "Failed to start WhatsApp login: Error: <cause>".
const loginFailure = (message) => {
  const cause = String(message || "")
    .replace(/^Failed to (?:start WhatsApp login|get QR):\s*/i, "")
    .replace(/^Error:\s*/i, "");
  return kWhatsAppNetworkPattern.test(cause)
    ? new WhatsAppLoginError("whatsapp_unreachable")
    : new WhatsAppLoginError("login_failed", { detail: scrubUpstreamText(cause) });
};

const isQrDataUrl = (value) =>
  typeof value === "string" &&
  value.startsWith(kQrDataUrlPrefix) &&
  value.length > kQrDataUrlPrefix.length;

// Safe to echo back to OpenClaw as `currentQrDataUrl`.
const isEchoableQrDataUrl = (value) =>
  isQrDataUrl(value) && value.length <= kQrDataUrlMaxLength;

const classifyStartResult = (payload) => {
  const result = payload && typeof payload === "object" ? payload : {};
  const message = String(result.message || "");
  if (isQrDataUrl(result.qrDataUrl)) {
    return {
      state: "qr",
      qrDataUrl: result.qrDataUrl,
      sessionKey: typeof result.sessionKey === "string" ? result.sessionKey : "",
      reused: /already active/i.test(message),
    };
  }
  if (result.connected === true) return { state: "linked" };
  if (/already linked/i.test(message)) return { state: "already_linked" };
  if (result.code || /stabiliz/i.test(message)) {
    throw new WhatsAppLoginError("whatsapp_settling");
  }
  if (/timed out waiting for whatsapp qr/i.test(message)) {
    throw new WhatsAppLoginError("qr_timeout");
  }
  throw loginFailure(message);
};

const classifyWaitResult = (payload, { timedOut = false } = {}) => {
  const result = payload && typeof payload === "object" ? payload : {};
  const message = String(result.message || "");
  if (result.connected === true) return { state: "linked" };
  if (isQrDataUrl(result.qrDataUrl)) return { state: "qr", qrDataUrl: result.qrDataUrl };
  // What the gateway said outright comes first; elapsed time only settles an
  // answer with no recognizable wording.
  if (/no active .*login/i.test(message)) return { state: "expired", reason: "no_active_login" };
  if (/expired/i.test(message)) return { state: "expired", reason: "expired" };
  if (/still waiting/i.test(message)) return { state: "waiting" };
  // The plugin's three terminal failure messages, word for word.
  if (/login failed|ended without a connection|logged out/i.test(message)) throw loginFailure(message);
  if (timedOut) return { state: "waiting" };
  throw loginFailure(message);
};

const kConnectionDownPattern =
  /ECONNREFUSED|ECONNRESET|EPIPE|EHOSTUNREACH|socket hang up|backing off|disconnected|not connected|websocket failed|bridge closed|connect timed out/i;

// A thrown gateway call: either the gateway answered with an error envelope
// (`gatewayResponded`), or the socket never got that far.
const classifyGatewayError = (error) => {
  if (error instanceof WhatsAppLoginError) return error;
  const message = String(error?.message || "");
  if (error?.gatewayResponded) {
    if (/web login provider is not available/i.test(message)) {
      const upstreamHint = message.replace(/^.*?web login provider is not available\.?\s*/i, "");
      return upstreamHint
        ? new WhatsAppLoginError("whatsapp_plugin_missing", { hint: scrubUpstreamText(upstreamHint) })
        : new WhatsAppLoginError("whatsapp_loading");
    }
    if (/changed during login/i.test(message) || error.gatewayRetryable === true) {
      return new WhatsAppLoginError("whatsapp_loading");
    }
    return new WhatsAppLoginError("login_failed", { detail: scrubUpstreamText(message) });
  }
  if (kConnectionDownPattern.test(message)) return new WhatsAppLoginError("gateway_starting");
  if (/request timed out|timed out/i.test(message)) return new WhatsAppLoginError("gateway_timeout");
  return new WhatsAppLoginError("gateway_unreachable", { detail: scrubUpstreamText(message) });
};

module.exports = {
  WhatsAppLoginError,
  kLoginErrors,
  kQrDataUrlMaxLength,
  classifyStartResult,
  classifyWaitResult,
  classifyGatewayError,
  isEchoableQrDataUrl,
  scrubUpstreamText,
};
