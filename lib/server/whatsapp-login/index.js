// WhatsApp QR pairing through the running gateway.
//
// AlphaClaw used to shell out to `openclaw channels login` and show the
// terminal output. On OpenClaw 2026.12.4 that CLI runs a state-store preflight
// that needs either a gateway that answers or a systemd/launchd service to
// inspect; in a container with the gateway still booting it has neither, so it
// printed "Installed Gateway service state and config paths could not be
// verified" and no QR. The gateway's own `web.login.start` / `web.login.wait`
// RPCs do the pairing inside the gateway process instead: one WhatsApp socket,
// a PNG QR, live rotation, and the channel starts on success with no restart.
const {
  WhatsAppLoginError,
  classifyStartResult,
  classifyWaitResult,
  classifyGatewayError,
  isEchoableQrDataUrl,
} = require("./outcomes");

// OpenClaw drops a QR login 3 minutes after it starts (ACTIVE_LOGIN_TTL_MS in
// the WhatsApp plugin's login-qr module).
const kLoginTtlMs = 180_000;
// One call is, at worst, the status check, the gateway socket handshake (8 s
// in the gateway client) and then the RPC. Together they stay inside the 30 s
// the `alphaclaw admin` CLI gives a request, so an agent gets the QR or a
// coded error, never a bare timeout with a login still running behind it.
const kLoginCallBudget = Object.freeze({
  statusMs: 2_000,
  handshakeMs: 8_000,
  requestMs: 18_000,
});
// How long the gateway is asked to wait before answering: for the QR to
// appear on start, for news on a long-poll.
const kGatewayWaitMs = 15_000;
const kWaitTimeoutSlackMs = 1500;
const kGatewayIdleCloseMs = 60_000;
const kLoginScopes = Object.freeze(["operator.admin"]);

const kAccountIdPattern = /^[a-z0-9][a-z0-9_-]{0,63}$/;

// One lazily-opened admin socket to the gateway, closed again once pairing
// goes quiet. The client keeps its own connect backoff between calls.
const createGatewayRequester = ({
  fs,
  openclawDir,
  getGatewayPort,
  createGatewayClient,
  WebSocketImpl,
  idleCloseMs = kGatewayIdleCloseMs,
}) => {
  let client = null;
  let idleTimer = null;
  let inFlight = 0;
  const close = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = null;
    const current = client;
    client = null;
    try {
      current?.close();
    } catch {}
  };
  const request = async (method, params, timeoutMs) => {
    if (!client) {
      client = createGatewayClient({
        fs,
        openclawDir,
        getGatewayPort,
        WebSocketImpl,
        scopes: [...kLoginScopes],
      });
    }
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = null;
    inFlight += 1;
    try {
      return await client.requestGateway(method, params, timeoutMs);
    } finally {
      inFlight -= 1;
      if (inFlight === 0 && client) {
        idleTimer = setTimeout(close, idleCloseMs);
        idleTimer.unref?.();
      }
    }
  };
  return { request, close };
};

const createWhatsAppLoginService = ({
  requestGateway,
  getGatewayStatus = async () => ({}),
  isValidAccountId = (value) => kAccountIdPattern.test(value),
  now = () => Date.now(),
  log = (line) => console.log(line),
}) => {
  // When each account's current QR login began, to tell the UI how long the
  // code stays valid. Lost on an AlphaClaw restart: the UI then shows no
  // countdown rather than a made-up one.
  const loginStartedAt = new Map();

  const resolveAccount = ({ provider, accountId } = {}) => {
    if (String(provider || "").trim().toLowerCase() !== "whatsapp") {
      throw new WhatsAppLoginError("unsupported_provider");
    }
    // Only a left-out id means the default account: null or a malformed one
    // must never fall through to it (a forced relink would sign the wrong
    // phone out).
    if (accountId === undefined) return "default";
    const id = typeof accountId === "string" ? accountId.trim() : "";
    if (!id || (id !== "default" && !isValidAccountId(id))) {
      throw new WhatsAppLoginError("invalid_account");
    }
    return id;
  };

  // A named account, "default" included, goes to the gateway as given. Only a
  // left-out id is left out there too: the gateway then picks its own default
  // WhatsApp account, or names the accounts to choose from when there are
  // several, instead of AlphaClaw guessing one.
  const accountParam = (rawAccountId, accountId) => (rawAccountId === undefined ? {} : { accountId });

  const assertGatewayUp = async () => {
    let status = null;
    let timer = null;
    try {
      // A slow status read is skipped: the gateway call reports its own state.
      status = await Promise.race([
        getGatewayStatus(),
        new Promise((resolve) => {
          timer = setTimeout(resolve, kLoginCallBudget.statusMs, null);
          timer.unref?.();
        }),
      ]);
    } catch {
      return;
    } finally {
      clearTimeout(timer);
    }
    if (status?.restartInProgress) throw new WhatsAppLoginError("gateway_restarting");
    if (status?.gatewayRunning === false) throw new WhatsAppLoginError("gateway_starting");
  };

  const callGateway = async (method, params) => {
    await assertGatewayUp();
    try {
      return await requestGateway(method, params, kLoginCallBudget.requestMs);
    } catch (error) {
      throw classifyGatewayError(error);
    }
  };

  const expiresInMs = (accountId) => {
    const startedAt = loginStartedAt.get(accountId);
    if (!Number.isFinite(startedAt)) return null;
    return Math.max(0, startedAt + kLoginTtlMs - now());
  };

  const start = async ({ provider, accountId: rawAccountId, force = false } = {}) => {
    const accountId = resolveAccount({ provider, accountId: rawAccountId });
    const startedAt = now();
    let outcome;
    try {
      outcome = classifyStartResult(
        await callGateway(
          "web.login.start",
          { channel: "whatsapp", ...accountParam(rawAccountId, accountId), force: force === true, timeoutMs: kGatewayWaitMs },
        ),
      );
    } catch (error) {
      log(`[channels] whatsapp login start account=${accountId} failed code=${error?.code || "error"} elapsedMs=${now() - startedAt}`);
      throw error;
    }
    log(`[channels] whatsapp login start account=${accountId} state=${outcome.state} elapsedMs=${now() - startedAt}`);
    if (outcome.state !== "qr") {
      loginStartedAt.delete(accountId);
      return { state: outcome.state, provider: "whatsapp", accountId };
    }
    if (!outcome.reused) loginStartedAt.set(accountId, now());
    else if ((expiresInMs(accountId) ?? 0) <= 0) loginStartedAt.delete(accountId);
    const { qrDataUrl, sessionKey } = outcome;
    return {
      state: "qr",
      provider: "whatsapp",
      accountId,
      qrDataUrl,
      sessionKey,
      expiresInMs: expiresInMs(accountId),
    };
  };

  const wait = async ({
    provider,
    accountId: rawAccountId,
    sessionKey = "",
    currentQrDataUrl = "",
  } = {}) => {
    const accountId = resolveAccount({ provider, accountId: rawAccountId });
    const startedAt = now();
    const payload = await callGateway(
      "web.login.wait",
      {
        channel: "whatsapp",
        ...accountParam(rawAccountId, accountId),
        timeoutMs: kGatewayWaitMs,
        ...(typeof sessionKey === "string" && sessionKey.trim() ? { sessionKey: sessionKey.trim() } : {}),
        ...(isEchoableQrDataUrl(currentQrDataUrl) ? { currentQrDataUrl } : {}),
      },
    );
    const elapsedMs = now() - startedAt;
    let outcome;
    try {
      outcome = classifyWaitResult(payload, {
        timedOut: elapsedMs >= kGatewayWaitMs - kWaitTimeoutSlackMs,
      });
    } catch (error) {
      loginStartedAt.delete(accountId);
      log(`[channels] whatsapp login wait account=${accountId} failed code=${error?.code || "error"}`);
      throw error;
    }
    if (outcome.state === "linked" || outcome.state === "expired") {
      loginStartedAt.delete(accountId);
      log(`[channels] whatsapp login wait account=${accountId} state=${outcome.state}`);
    }
    return {
      state: outcome.state,
      provider: "whatsapp",
      accountId,
      ...(outcome.state === "qr" ? { qrDataUrl: outcome.qrDataUrl } : {}),
      // "no_active_login" is not proof the code ran out: the scan may have
      // completed and its answer gone to another caller. A new start settles it.
      ...(outcome.state === "expired" ? { reason: outcome.reason } : {}),
      ...(outcome.state === "qr" || outcome.state === "waiting"
        ? { expiresInMs: expiresInMs(accountId) }
        : {}),
    };
  };

  return { start, wait };
};

const toLoginErrorBody = (error) => {
  const expected = error instanceof WhatsAppLoginError;
  const known = expected ? error : new WhatsAppLoginError("login_failed");
  return {
    status: expected ? known.status : 500,
    body: {
      ok: false,
      code: known.code,
      error: known.message,
      ...(known.hint || known.detail
        ? { hint: known.hint || `The gateway reported: ${known.detail}` }
        : {}),
      retryable: known.retryable,
      ...(known.retryable ? { retryAfterMs: known.retryAfterMs } : {}),
    },
  };
};

module.exports = {
  createWhatsAppLoginService,
  createGatewayRequester,
  toLoginErrorBody,
  kLoginTtlMs,
  kGatewayWaitMs,
  kLoginCallBudget,
  kLoginScopes,
};
