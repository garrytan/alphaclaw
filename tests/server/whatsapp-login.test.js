const {
  WhatsAppLoginError,
  classifyStartResult,
  classifyWaitResult,
  classifyGatewayError,
  isEchoableQrDataUrl,
  kQrDataUrlMaxLength,
  scrubUpstreamText,
} = require("../../lib/server/whatsapp-login/outcomes");
const {
  createWhatsAppLoginService,
  createGatewayRequester,
  toLoginErrorBody,
  kLoginTtlMs,
  kLoginCallBudget,
  kLoginScopes,
} = require("../../lib/server/whatsapp-login");

const kQr = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGBgAAAABQABh6FO1AAAAABJRU5ErkJggg==";
const kQr2 = `${kQr}AA`;
// The shapes below are OpenClaw 2026.12.4's own answers
// (@openclaw/whatsapp login-qr + gateway server-methods/web).
const kStartQr = { qrDataUrl: kQr, message: "Scan this QR in WhatsApp → Linked Devices." };
const kStartReused = { qrDataUrl: kQr, message: "QR already active. Scan it in WhatsApp → Linked Devices." };
const kAlreadyLinked = { message: "WhatsApp is already linked (+10000000000). Say “relink” if you want a fresh QR." };
const kStillWaiting = { connected: false, message: "Still waiting for the QR scan. Let me know when you’ve scanned it." };

const gatewayAnswered = (message, extra = {}) =>
  Object.assign(new Error(message), { gatewayResponded: true, ...extra });

const buildService = ({ answers = [], status = {} } = {}) => {
  let clock = 1_000_000;
  const logs = [];
  const requestGateway = vi.fn(async () => {
    const next = answers.shift();
    if (next instanceof Error) throw next;
    if (typeof next === "function") return next({ advance: (ms) => { clock += ms; } });
    return next;
  });
  const service = createWhatsAppLoginService({
    requestGateway,
    getGatewayStatus: async () => status,
    now: () => clock,
    log: (line) => logs.push(line),
  });
  return { service, requestGateway, logs, advance: (ms) => { clock += ms; } };
};

describe("server/whatsapp-login outcomes", () => {
  it("reads a start answer by its fields: QR, linked, already linked", () => {
    expect(classifyStartResult(kStartQr)).toEqual({ state: "qr", qrDataUrl: kQr, sessionKey: "", reused: false });
    expect(classifyStartResult({ ...kStartReused, sessionKey: "s1" })).toEqual({ state: "qr", qrDataUrl: kQr, sessionKey: "s1", reused: true });
    expect(classifyStartResult({ connected: true, message: "WhatsApp recovered the existing linked session (+10000000000)." })).toEqual({ state: "linked" });
    expect(classifyStartResult(kAlreadyLinked)).toEqual({ state: "already_linked" });
  });

  it("turns a start answer without a QR into a coded error", () => {
    const codeOf = (payload) => {
      try {
        classifyStartResult(payload);
        return "none";
      } catch (error) {
        return error.code;
      }
    };
    expect(codeOf({ code: "WHATSAPP_AUTH_UNSTABLE", message: "WhatsApp auth state is still stabilizing. Retry login in a moment." })).toBe("whatsapp_settling");
    expect(codeOf({ message: "Failed to get QR: Error: Timed out waiting for WhatsApp QR" })).toBe("qr_timeout");
    expect(codeOf({ message: "Failed to start WhatsApp login: Error: boom" })).toBe("login_failed");
    expect(codeOf({ message: "Failed to start WhatsApp login: Error: getaddrinfo ENOTFOUND web.whatsapp.com" })).toBe("whatsapp_unreachable");
    expect(codeOf(null)).toBe("login_failed");
    expect(codeOf({ qrDataUrl: "javascript:alert(1)", message: "x" })).toBe("login_failed");
  });

  it("reads a wait answer: linked, rotated QR, still waiting, expired", () => {
    expect(classifyWaitResult({ connected: true, message: "✅ Linked! WhatsApp is ready." })).toEqual({ state: "linked" });
    expect(classifyWaitResult({ connected: false, qrDataUrl: kQr2, message: "QR refreshed." })).toEqual({ state: "qr", qrDataUrl: kQr2 });
    expect(classifyWaitResult(kStillWaiting)).toEqual({ state: "waiting" });
    // A reworded upstream timeout still reads as waiting when the poll ran its full length.
    expect(classifyWaitResult({ connected: false, message: "Nothing yet." }, { timedOut: true })).toEqual({ state: "waiting" });
    expect(classifyWaitResult({ connected: false, message: "The login QR expired. Ask me to generate a new one." })).toEqual({ state: "expired", reason: "expired" });
    expect(classifyWaitResult({ connected: false, message: "No active WhatsApp login in progress." })).toEqual({ state: "expired", reason: "no_active_login" });
    expect(() => classifyWaitResult({ connected: false, message: "Login ended without a connection." })).toThrow(WhatsAppLoginError);
  });

  it("maps a gateway that is down, restarting or still loading WhatsApp to retryable codes", () => {
    const code = (error) => classifyGatewayError(error).code;
    expect(code(new Error("connect ECONNREFUSED 127.0.0.1:18789"))).toBe("gateway_starting");
    expect(code(new Error("OpenClaw gateway connect backing off after 2 failure(s) — retrying in 2s"))).toBe("gateway_starting");
    expect(code(new Error("Gateway disconnected (code 1012)"))).toBe("gateway_starting");
    expect(code(new Error("OpenClaw client connect timed out after 8000ms"))).toBe("gateway_starting");
    // Observed on a live 2026.12.4 gateway seconds after boot.
    expect(code(gatewayAnswered("web login provider is not available", { gatewayCode: "INVALID_REQUEST" }))).toBe("whatsapp_loading");
    expect(code(gatewayAnswered("Error: Channel whatsapp changed during login; start a new QR login.", { gatewayCode: "UNAVAILABLE" }))).toBe("whatsapp_loading");
    expect(code(gatewayAnswered("busy", { gatewayRetryable: true }))).toBe("whatsapp_loading");
    for (const retryable of ["gateway_starting", "gateway_restarting", "whatsapp_loading", "whatsapp_settling"]) {
      expect(new WhatsAppLoginError(retryable)).toMatchObject({ status: 503, retryable: true });
    }
  });

  it("maps everything else to a non-retryable error with a readable message", () => {
    const missing = classifyGatewayError(
      gatewayAnswered("web login provider is not available. Install the WhatsApp plugin with: openclaw plugins install @openclaw/whatsapp"),
    );
    expect(missing).toMatchObject({ code: "whatsapp_plugin_missing", status: 409, retryable: false });
    expect(missing.hint).toContain("openclaw plugins install @openclaw/whatsapp");
    expect(classifyGatewayError(new Error("OpenClaw web.login.start request timed out after 45000ms"))).toMatchObject({ code: "gateway_timeout", status: 504 });
    expect(classifyGatewayError(gatewayAnswered("accountId is required for whatsapp; choose one of: a, b."))).toMatchObject({ code: "login_failed", status: 502 });
    expect(classifyGatewayError(new Error("unauthorized: token mismatch"))).toMatchObject({ code: "gateway_unreachable", retryable: false });
  });

  it("never forwards the linked number or jid in upstream text", () => {
    expect(scrubUpstreamText("WhatsApp is already linked (+10000000000).")).toBe("WhatsApp is already linked ([number]).");
    expect(scrubUpstreamText("session 10000000000:12@s.whatsapp.net dropped")).toBe("session [number] dropped");
    expect(scrubUpstreamText("status=408 Request Time-out")).toBe("status=408 Request Time-out");
    expect(scrubUpstreamText("x".repeat(900))).toHaveLength(300);
  });

  it("only echoes a QR back to OpenClaw when it fits OpenClaw's schema", () => {
    expect(isEchoableQrDataUrl(kQr)).toBe(true);
    expect(isEchoableQrDataUrl("data:image/png;base64,")).toBe(false);
    expect(isEchoableQrDataUrl("data:text/html;base64,AAAA")).toBe(false);
    expect(isEchoableQrDataUrl(`data:image/png;base64,${"A".repeat(kQrDataUrlMaxLength)}`)).toBe(false);
    expect(isEchoableQrDataUrl(undefined)).toBe(false);
  });
});

describe("server/whatsapp-login service", () => {
  it("starts the login through the gateway's web.login.start RPC and returns the PNG QR", async () => {
    const { service, requestGateway } = buildService({ answers: [kStartQr] });

    const result = await service.start({ provider: "whatsapp" });

    expect(requestGateway).toHaveBeenCalledTimes(1);
    expect(requestGateway).toHaveBeenCalledWith(
      "web.login.start",
      { channel: "whatsapp", force: false, timeoutMs: 15000 },
      18000,
    );
    expect(result).toEqual({
      state: "qr",
      provider: "whatsapp",
      accountId: "default",
      qrDataUrl: kQr,
      sessionKey: "",
      expiresInMs: kLoginTtlMs,
    });
  });

  it("passes force only when it is exactly true", async () => {
    const { service, requestGateway } = buildService({ answers: [kStartQr, kStartQr] });
    await service.start({ provider: "whatsapp", accountId: "work-2", force: "yes" });
    await service.start({ provider: "whatsapp", accountId: "work-2", force: true });
    expect(requestGateway.mock.calls[0][1]).toMatchObject({ accountId: "work-2", force: false });
    expect(requestGateway.mock.calls[1][1]).toMatchObject({ accountId: "work-2", force: true });
  });

  it("answers gateway_restarting or gateway_starting without touching the gateway", async () => {
    const restarting = buildService({ answers: [kStartQr], status: { restartInProgress: true, gatewayRunning: true } });
    await expect(restarting.service.start({ provider: "whatsapp" })).rejects.toMatchObject({ code: "gateway_restarting", status: 503, retryable: true });
    expect(restarting.requestGateway).not.toHaveBeenCalled();

    const booting = buildService({ answers: [kStartQr], status: { restartInProgress: false, gatewayRunning: false } });
    await expect(booting.service.wait({ provider: "whatsapp" })).rejects.toMatchObject({ code: "gateway_starting", status: 503, retryable: true });
    expect(booting.requestGateway).not.toHaveBeenCalled();
  });

  it("still asks the gateway when the restart state cannot be read", async () => {
    const requestGateway = vi.fn(async () => kStartQr);
    const service = createWhatsAppLoginService({
      requestGateway,
      getGatewayStatus: async () => {
        throw new Error("state unreadable");
      },
      log: () => {},
    });
    await expect(service.start({ provider: "whatsapp" })).resolves.toMatchObject({ state: "qr" });
  });

  it("classifies a refused connection during a cold boot as gateway_starting", async () => {
    const { service } = buildService({ answers: [new Error("connect ECONNREFUSED 127.0.0.1:18789")] });
    await expect(service.start({ provider: "whatsapp" })).rejects.toMatchObject({ code: "gateway_starting", retryable: true });
  });

  it("rejects channel login for non-whatsapp providers", async () => {
    const { service, requestGateway } = buildService({ answers: [kStartQr] });
    await expect(service.start({ provider: "telegram", accountId: "default" })).rejects.toMatchObject({ code: "unsupported_provider", status: 400 });
    await expect(service.wait({ provider: "" })).rejects.toMatchObject({ code: "unsupported_provider" });
    expect(requestGateway).not.toHaveBeenCalled();
  });

  // H5: the account id reaches the gateway, which joins it into a credentials
  // path, so a traversal shape never leaves AlphaClaw.
  it("rejects a traversing accountId on whatsapp login (H5)", async () => {
    const { service, requestGateway } = buildService({ answers: [kStartQr] });
    for (const accountId of ["../../../../etc/shadow", "a/b", "__proto__x/..", "UPPER", "x".repeat(65)]) {
      await expect(service.start({ provider: "whatsapp", accountId })).rejects.toMatchObject({ code: "invalid_account", status: 400 });
      await expect(service.wait({ provider: "whatsapp", accountId })).rejects.toMatchObject({ code: "invalid_account" });
    }
    expect(requestGateway).not.toHaveBeenCalled();
  });

  it("counts the QR down from OpenClaw's 3-minute login window and keeps it across a reused QR", async () => {
    const { service, advance } = buildService({ answers: [kStartQr, kStartReused, kStillWaiting] });

    expect((await service.start({ provider: "whatsapp" })).expiresInMs).toBe(180_000);
    advance(50_000);
    expect((await service.start({ provider: "whatsapp" })).expiresInMs).toBe(130_000);
    advance(10_000);
    expect(await service.wait({ provider: "whatsapp" })).toMatchObject({ state: "waiting", expiresInMs: 120_000 });
  });

  it("shows no countdown for a reused QR it did not see start", async () => {
    const { service } = buildService({ answers: [kStartReused] });
    expect((await service.start({ provider: "whatsapp" })).expiresInMs).toBeNull();
  });

  it("long-polls web.login.wait with the QR on screen and reports a rotated code", async () => {
    const { service, requestGateway } = buildService({
      answers: [{ connected: false, qrDataUrl: kQr2, message: "QR refreshed. Scan the latest code in WhatsApp → Linked Devices." }],
    });

    const result = await service.wait({ provider: "whatsapp", accountId: "default", sessionKey: " s1 ", currentQrDataUrl: kQr });

    expect(requestGateway).toHaveBeenCalledWith(
      "web.login.wait",
      { channel: "whatsapp", accountId: "default", timeoutMs: 15000, sessionKey: "s1", currentQrDataUrl: kQr },
      18000,
    );
    expect(result).toMatchObject({ state: "qr", qrDataUrl: kQr2 });
  });

  it("drops a currentQrDataUrl OpenClaw would reject instead of failing the poll", async () => {
    const { service, requestGateway } = buildService({ answers: [kStillWaiting, kStillWaiting] });
    await service.wait({ provider: "whatsapp", currentQrDataUrl: "not-a-data-url", sessionKey: 42 });
    await service.wait({ provider: "whatsapp", currentQrDataUrl: `data:image/png;base64,${"A".repeat(kQrDataUrlMaxLength)}` });
    for (const call of requestGateway.mock.calls) {
      expect(call[1]).toEqual({ channel: "whatsapp", timeoutMs: 15000 });
    }
  });

  it("reports linked when the phone finishes, and needs no gateway restart call", async () => {
    const { service, requestGateway, logs } = buildService({ answers: [kStartQr, { connected: true, message: "✅ Linked! WhatsApp is ready." }] });
    await service.start({ provider: "whatsapp" });

    expect(await service.wait({ provider: "whatsapp" })).toEqual({ state: "linked", provider: "whatsapp", accountId: "default" });
    expect(requestGateway.mock.calls.map((call) => call[0])).toEqual(["web.login.start", "web.login.wait"]);
    expect(logs.at(-1)).toBe("[channels] whatsapp login wait account=default state=linked");
  });

  it("reads 'no active login' as expired, never as linked", async () => {
    const { service } = buildService({ answers: [{ connected: false, message: "No active WhatsApp login in progress." }] });
    expect(await service.wait({ provider: "whatsapp" })).toEqual({ state: "expired", provider: "whatsapp", accountId: "default", reason: "no_active_login" });
  });

  it("tells a code that ran out from a pairing that ended unheard", async () => {
    const { service } = buildService({
      answers: [
        { connected: false, message: "The login QR expired. Ask me to generate a new one." },
        { connected: false, message: "No active WhatsApp login in progress." },
      ],
    });
    expect((await service.wait({ provider: "whatsapp" })).reason).toBe("expired");
    expect((await service.wait({ provider: "whatsapp" })).reason).toBe("no_active_login");
  });

  it("believes an expired or failed answer even when it arrives at the end of a full-length poll", async () => {
    const atFullLength = (message) => ({ advance }) => {
      advance(15_000);
      return { connected: false, message };
    };
    const { service } = buildService({
      answers: [
        atFullLength("The login QR expired. Ask me to generate a new one."),
        atFullLength("No active WhatsApp login in progress."),
        atFullLength("WhatsApp login failed: status=515 Unknown Stream Errored"),
        atFullLength("Login ended without a connection."),
        atFullLength("WhatsApp reported the session is logged out. Cleared cached web session; please scan a new QR."),
      ],
    });
    expect(await service.wait({ provider: "whatsapp" })).toMatchObject({ state: "expired" });
    expect(await service.wait({ provider: "whatsapp" })).toMatchObject({ state: "expired" });
    await expect(service.wait({ provider: "whatsapp" })).rejects.toMatchObject({ code: "login_failed" });
    await expect(service.wait({ provider: "whatsapp" })).rejects.toMatchObject({ code: "login_failed" });
    await expect(service.wait({ provider: "whatsapp" })).rejects.toMatchObject({ code: "login_failed" });
  });

  it("keeps waiting on a full-length poll whose wording only mentions an error in passing", async () => {
    const { service } = buildService({
      answers: [({ advance }) => {
        advance(15_000);
        return { connected: false, message: "No error so far; the phone has not scanned yet." };
      }],
    });
    expect(await service.wait({ provider: "whatsapp" })).toMatchObject({ state: "waiting" });
  });

  it("refuses a malformed or blank accountId instead of falling back to the default account", async () => {
    const { service, requestGateway } = buildService({ answers: [kStartQr] });
    for (const accountId of [null, [], ["work"], {}, 7, true, "", "   "]) {
      await expect(service.start({ provider: "whatsapp", accountId, force: true })).rejects.toMatchObject({ code: "invalid_account", status: 400 });
      await expect(service.wait({ provider: "whatsapp", accountId })).rejects.toMatchObject({ code: "invalid_account" });
    }
    expect(requestGateway).not.toHaveBeenCalled();
  });

  it("passes a named account as given, default included, and lets the gateway choose only when none is named", async () => {
    const waiting = { connected: false, message: "Still waiting for the QR scan." };
    const { service, requestGateway } = buildService({ answers: [kStartQr, waiting, kStartQr, waiting, kStartQr, waiting] });
    expect(await service.start({ provider: "whatsapp" })).toMatchObject({ state: "qr", accountId: "default" });
    await service.wait({ provider: "whatsapp" });
    expect(await service.start({ provider: "whatsapp", accountId: "default" })).toMatchObject({ accountId: "default" });
    await service.wait({ provider: "whatsapp", accountId: "default" });
    expect(await service.start({ provider: "whatsapp", accountId: "work" })).toMatchObject({ accountId: "work" });
    await service.wait({ provider: "whatsapp", accountId: "work" });
    const sent = requestGateway.mock.calls.map((call) => call[1]);
    expect("accountId" in sent[0]).toBe(false);
    expect("accountId" in sent[1]).toBe(false);
    expect(sent.slice(2).map((params) => params.accountId)).toEqual(["default", "default", "work", "work"]);
  });

  it("hands back the gateway's own request to pick an account when several are configured", async () => {
    const { service } = buildService({ answers: [gatewayAnswered("accountId is required for whatsapp; choose one of: home, work.")] });
    const error = await service.start({ provider: "whatsapp" }).catch((caught) => caught);
    expect(toLoginErrorBody(error).body).toMatchObject({
      code: "login_failed",
      hint: "The gateway reported: accountId is required for whatsapp; choose one of: home, work.",
    });
  });

  it("keeps every gateway call inside the 30 seconds the admin CLI allows a request", async () => {
    const { service, requestGateway } = buildService({ answers: [kStartQr, { connected: false, message: "Still waiting for the QR scan." }] });
    await service.start({ provider: "whatsapp" });
    await service.wait({ provider: "whatsapp" });
    const [startCall, waitCall] = requestGateway.mock.calls;
    // Worst case: the status check, the gateway socket handshake, then the RPC.
    const { statusMs, handshakeMs, requestMs } = kLoginCallBudget;
    expect(statusMs + handshakeMs + requestMs).toBeLessThan(30_000);
    for (const call of [startCall, waitCall]) {
      expect(call[2]).toBe(requestMs);
      expect(call[1].timeoutMs).toBeLessThan(requestMs);
    }
    // The handshake allowance is the gateway client's own connect timeout.
    const clientSource = require("fs").readFileSync(require.resolve("../../lib/server/chat/gateway-client.js"), "utf8");
    expect(clientSource).toContain(`const kConnectTimeoutMs = ${handshakeMs};`);
  });

  it("does not wait on a status check that hangs: the gateway call goes out after two seconds", async () => {
    vi.useFakeTimers();
    try {
      const requestGateway = vi.fn(async () => kStartQr);
      const service = createWhatsAppLoginService({ requestGateway, getGatewayStatus: () => new Promise(() => {}), log: () => {} });
      const pending = service.start({ provider: "whatsapp" });
      await vi.advanceTimersByTimeAsync(kLoginCallBudget.statusMs - 1);
      expect(requestGateway).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(await pending).toMatchObject({ state: "qr" });
      expect(requestGateway).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("treats a full-length poll with unfamiliar prose as still waiting", async () => {
    const { service } = buildService({
      answers: [({ advance }) => {
        advance(15_000);
        return { connected: false, message: "Nothing yet." };
      }],
    });
    expect(await service.wait({ provider: "whatsapp" })).toMatchObject({ state: "waiting" });
  });

  it("reports an already-linked account without its number, in the answer or the log", async () => {
    const { service, logs } = buildService({ answers: [kAlreadyLinked] });

    const result = await service.start({ provider: "whatsapp" });

    expect(result).toEqual({ state: "already_linked", provider: "whatsapp", accountId: "default" });
    expect(JSON.stringify(result)).not.toContain("10000000000");
    expect(logs.join("\n")).not.toContain("10000000000");
    expect(logs[0]).toMatch(/^\[channels\] whatsapp login start account=default state=already_linked elapsedMs=\d+$/);
  });

  it("answers a failed start with a readable error body, never raw CLI output", async () => {
    const { service } = buildService({ answers: [{ message: "Failed to start WhatsApp login: Error: socket closed for +10000000000" }] });
    const error = await service.start({ provider: "whatsapp" }).catch((caught) => caught);

    expect(toLoginErrorBody(error)).toEqual({
      status: 502,
      body: {
        ok: false,
        code: "login_failed",
        error: "WhatsApp login failed.",
        hint: "The gateway reported: socket closed for [number]",
        retryable: false,
      },
    });
    expect(toLoginErrorBody(new WhatsAppLoginError("gateway_starting")).body).toEqual({
      ok: false,
      code: "gateway_starting",
      error: "The gateway is still starting.",
      hint: "The QR code appears on its own as soon as the gateway is ready.",
      retryable: true,
      retryAfterMs: 3000,
    });
    expect(toLoginErrorBody(new TypeError("x is not a function"))).toEqual({
      status: 500,
      body: { ok: false, code: "login_failed", error: "WhatsApp login failed.", retryable: false },
    });
  });
});

describe("server/whatsapp-login gateway requester", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("opens one admin-scoped gateway socket lazily, reuses it, and closes it once pairing goes quiet", async () => {
    vi.useFakeTimers();
    const clients = [];
    const createGatewayClient = vi.fn((options) => {
      const client = { options, requestGateway: vi.fn(async () => kStartQr), close: vi.fn() };
      clients.push(client);
      return client;
    });
    const requester = createGatewayRequester({
      fs: {},
      openclawDir: "/scratch/.openclaw",
      getGatewayPort: () => 18789,
      createGatewayClient,
      WebSocketImpl: class {},
      idleCloseMs: 1000,
    });
    expect(createGatewayClient).not.toHaveBeenCalled();

    await requester.request("web.login.start", { channel: "whatsapp" }, 45000);
    await requester.request("web.login.wait", { channel: "whatsapp" }, 30000);

    expect(createGatewayClient).toHaveBeenCalledTimes(1);
    expect(clients[0].options.scopes).toEqual(["operator.admin"]);
    expect(kLoginScopes).toEqual(["operator.admin"]);
    expect(clients[0].requestGateway).toHaveBeenCalledWith("web.login.wait", { channel: "whatsapp" }, 30000);

    vi.advanceTimersByTime(999);
    expect(clients[0].close).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(clients[0].close).toHaveBeenCalledTimes(1);

    await requester.request("web.login.start", {}, 1);
    expect(createGatewayClient).toHaveBeenCalledTimes(2);
    requester.close();
    expect(clients[1].close).toHaveBeenCalledTimes(1);
  });

  it("keeps the socket open while a long-poll is still in flight", async () => {
    vi.useFakeTimers();
    let release;
    const client = {
      requestGateway: vi.fn(() => new Promise((resolve) => { release = resolve; })),
      close: vi.fn(),
    };
    const requester = createGatewayRequester({ createGatewayClient: () => client, idleCloseMs: 1000 });

    const pending = requester.request("web.login.wait", {}, 30000);
    vi.advanceTimersByTime(5000);
    expect(client.close).not.toHaveBeenCalled();
    release(kStillWaiting);
    await pending;
    vi.advanceTimersByTime(1000);
    expect(client.close).toHaveBeenCalledTimes(1);
  });
});

describe("server/whatsapp-login never shells out", () => {
  it("has no openclaw CLI login left in the server", () => {
    const fs = require("fs");
    const path = require("path");
    const root = path.resolve(__dirname, "../../lib/server");
    const offenders = [];
    const walk = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.name.endsWith(".js") && /["'`]channels login/.test(fs.readFileSync(full, "utf8"))) offenders.push(path.relative(root, full));
      }
    };
    walk(root);
    expect(offenders).toEqual([]);
  });
});
