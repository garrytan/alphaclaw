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
const kQrTimeoutMs = 30_000;
const kStartRequestTimeoutMs = 45_000;
// Short long-poll: each browser request stays well inside proxy idle limits.
const kWaitTimeoutMs = 20_000;
const kWaitRequestTimeoutMs = 30_000;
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
  hasSavedCredentials = () => false,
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
    const id = String(accountId || "").trim() || "default";
    if (id !== "default" && !isValidAccountId(id)) {
      throw new WhatsAppLoginError("invalid_account");
    }
    return id;
  };

  const assertGatewayUp = async () => {
    let status = null;
    try {
      status = await getGatewayStatus();
    } catch {
      return;
    }
    if (status?.restartInProgress) throw new WhatsAppLoginError("gateway_restarting");
    if (status?.gatewayRunning === false) throw new WhatsAppLoginError("gateway_starting");
  };

  const callGateway = async (method, params, timeoutMs) => {
    await assertGatewayUp();
    try {
      return await requestGateway(method, params, timeoutMs);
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
          { channel: "whatsapp", accountId, force: force === true, timeoutMs: kQrTimeoutMs },
          kStartRequestTimeoutMs,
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
        accountId,
        timeoutMs: kWaitTimeoutMs,
        ...(typeof sessionKey === "string" && sessionKey.trim() ? { sessionKey: sessionKey.trim() } : {}),
        ...(isEchoableQrDataUrl(currentQrDataUrl) ? { currentQrDataUrl } : {}),
      },
      kWaitRequestTimeoutMs,
    );
    const elapsedMs = now() - startedAt;
    let outcome;
    try {
      outcome = classifyWaitResult(payload, {
        timedOut: elapsedMs >= kWaitTimeoutMs - kWaitTimeoutSlackMs,
      });
    } catch (error) {
      loginStartedAt.delete(accountId);
      log(`[channels] whatsapp login wait account=${accountId} failed code=${error?.code || "error"}`);
      throw error;
    }
    // "No active login" is also what a second tab hears after the first one
    // saw the link complete; the saved credentials settle which it was.
    if (outcome.state === "expired" && outcome.reason === "no_active_login") {
      let linked = false;
      try {
        linked = !!hasSavedCredentials({ accountId });
      } catch {}
      if (linked) outcome = { state: "linked" };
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
  kWaitTimeoutMs,
  kLoginScopes,
};
