const http = require("http");
const net = require("net");
const httpProxy = require("http-proxy-3");

const { kLiveEnabled, openclawCliUsable, waitFor } = require("./live-helpers");
const {
  kBootTimeoutMs,
  listen,
  startControlUiInstall,
  launchChromium,
  loginInPage,
  chatRoundTrip,
} = require("./control-ui-live");

// LIVE tier, REAL browser: with ALPHACLAW_TAILNET_PAGE_URL set, the page, its
// terminal and the Control UI's chat work through the page listener, and the
// public port gives a stranger nothing, a valid session included.
//
//   Chromium ── http://box.example.test:<serve> ──▶ "serve"  ──▶ page listener ─┐
//   fetch    ── http://pub.example.test:<edge>  ──▶ "edge"   ──▶ public port ───┴▶ AlphaClaw ──▶ gateway
//
// "serve" sets the headers `tailscale serve` sets; "edge" those of a platform
// proxy. Run: OPENCLAW_LIVE_E2E=1 npx vitest run tests/live/tailnet-page.e2e.test.js
const describeLive = kLiveEnabled ? describe : describe.skip;

const kTestTimeoutMs = 4 * 60 * 1000;
const kSetupPassword = "live-tailnet-page-pass";
const kGatewayToken = `live-tailnet-page-${Date.now().toString(36)}-token`;
const kPageHost = "box.example.test";
const kPublicHost = "pub.example.test";
const kDeviceAddress = "100.101.102.103";
const kStrangerAddress = "203.0.113.9";

const freePort = async () => {
  const server = net.createServer();
  const port = await listen(server);
  await new Promise((resolve) => server.close(resolve));
  return port;
};

const startProxy = async (targetPort, headers, { changeHost = null } = {}) => {
  const proxy = httpProxy.createProxyServer({ target: `http://127.0.0.1:${targetPort}`, ws: true });
  const stamp = (proxyReq, req) => {
    for (const name of ["x-forwarded-for", "x-forwarded-proto", "x-forwarded-host"]) proxyReq.removeHeader(name);
    proxyReq.setHeader("x-forwarded-host", req.headers.host);
    for (const [name, value] of Object.entries(headers)) proxyReq.setHeader(name, value);
    if (changeHost) proxyReq.setHeader("host", changeHost);
  };
  proxy.on("proxyReq", stamp);
  proxy.on("proxyReqWs", stamp);
  proxy.on("error", (_err, _req, res) => res.destroy?.());
  const server = http.createServer((req, res) => proxy.web(req, res));
  server.on("upgrade", (req, socket, head) => proxy.ws(req, socket, head));
  const port = await listen(server);
  return { port, close: () => { proxy.close(); server.close(); server.closeAllConnections(); } };
};

const send = (port, { method = "GET", path = "/", headers = {}, body = "" } = {}) =>
  new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method, path, headers }, (res) => {
      let text = "";
      res.on("data", (chunk) => (text += chunk));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: text }));
    });
    req.on("upgrade", (res, socket) => {
      socket.destroy();
      resolve({ status: res.statusCode, headers: res.headers, body: "" });
    });
    req.on("error", reject);
    req.end(body);
  });

describeLive("live: the page only over Tailscale (real gateway, real browser)", () => {
  const cliUsable = openclawCliUsable();
  const itLive = cliUsable ? it : it.skip;
  let install;
  let serve;
  let edge;
  let pagePort;
  let browser = null;
  let browserSkipReason = null;

  beforeAll(async () => {
    if (!cliUsable) return;
    pagePort = await freePort();
    // The page address must be known at start, so the proxy comes first.
    serve = await startProxy(pagePort, {
      "x-forwarded-for": kDeviceAddress,
      "tailscale-user-login": "owner@example.com",
      "tailscale-user-name": "Owner",
      "tailscale-headers-info": "https://tailscale.com/s/serve-headers",
    });
    install = await startControlUiInstall({
      label: "tailnet-page",
      setupPassword: kSetupPassword,
      gatewayToken: kGatewayToken,
      extraEnv: () => ({
        ALPHACLAW_SETUP_URL: `https://${kPublicHost}`,
        ALPHACLAW_TAILNET_PAGE_URL: `http://${kPageHost}:${serve.port}`,
        ALPHACLAW_TAILNET_PAGE_PORT: String(pagePort),
      }),
    });
    edge = await startProxy(install.port, { "x-forwarded-for": kStrangerAddress, "x-forwarded-proto": "https" }, { changeHost: "internal-svc:8080" });
    ({ browser = null, skipReason: browserSkipReason = null } = await launchChromium({
      label: "tailnet-page",
      args: [`--host-resolver-rules=MAP ${kPageHost} 127.0.0.1`],
    }));
  }, kBootTimeoutMs + 120_000);

  afterAll(async () => {
    await browser?.close().catch(() => {});
    serve?.close();
    edge?.close();
    await install?.stop();
  }, 90_000);

  const signIn = async () => {
    const res = await send(serve.port, {
      method: "POST",
      path: "/api/auth/login",
      headers: { host: `${kPageHost}:${serve.port}`, "content-type": "application/json", "user-agent": "live-test" },
      body: JSON.stringify({ password: kSetupPassword }),
    });
    expect([res.status, res.body]).toEqual([200, expect.any(String)]);
    return res.headers["set-cookie"].map((line) => line.split(";")[0]).join("; ");
  };

  itLive("gives a stranger nothing, with a valid session or without", async () => {
    const cookie = await signIn();
    expect((await send(serve.port, { path: "/api/auth/sign-ins", headers: { cookie } })).status).toBe(200);
    for (const headers of [{}, { cookie }, { cookie, "x-forwarded-for": kDeviceAddress, "tailscale-user-login": "owner@example.com" }, { authorization: `Bearer ${kGatewayToken}` }]) {
      for (const path of ["/", "/setup", "/login.html", "/api/status", "/api/auth/sign-ins", "/gateway/launch", "/v1/models", "/a2a/v1", "/assets/index.js"]) {
        const res = await send(edge.port, { path, headers });
        expect([path, res.status, JSON.parse(res.body).code]).toEqual([path, 403, "tailscale_only"]);
      }
      for (const path of ["/", "/openclaw", "/api/ws/chat", "/api/watchdog/terminal/ws"]) {
        const res = await send(install.port, {
          path,
          headers: { "x-forwarded-for": kStrangerAddress, ...headers, connection: "Upgrade", upgrade: "websocket", "sec-websocket-version": "13", "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==" },
        });
        expect([path, res.status]).toEqual([path, 403]);
      }
    }
    const login = await send(edge.port, {
      method: "POST",
      path: "/api/auth/login",
      headers: { "content-type": "application/json", "user-agent": "stranger" },
      body: JSON.stringify({ password: kSetupPassword }),
    });
    expect([login.status, login.headers["set-cookie"]]).toEqual([403, undefined]);
  }, kTestTimeoutMs);

  itLive("still answers outside services on the public port", async () => {
    expect((await send(edge.port, { path: "/health" })).status).toBe(200);
    // No such webhook, no token: whatever answers, it is not the page's gate.
    expect((await send(edge.port, { method: "POST", path: "/hooks/none" })).body).not.toContain("tailscale_only");
    for (const path of ["/auth/google/callback?code=c&state=s", "/openclaw/chat"]) {
      const back = await send(edge.port, { path });
      expect([back.status, back.headers.location, back.body.includes("<script")]).toEqual([302, `http://${kPageHost}:${serve.port}${path}`, false]);
    }
  }, kTestTimeoutMs);

  itLive("lists the sign-ins with address and browser", async () => {
    const cookie = await signIn();
    const { signIns } = JSON.parse((await send(serve.port, { path: "/api/auth/sign-ins", headers: { cookie } })).body);
    expect(signIns[0]).toMatchObject({ result: "signed_in", ip: kDeviceAddress, browser: "live-test", actor: "owner" });
    expect(signIns).toContainEqual(expect.objectContaining({ result: "blocked", ip: kStrangerAddress, browser: "stranger" }));
  }, kTestTimeoutMs);

  itLive("opens Home, a save and the Control UI's chat on the page address", async (ctx) => {
    if (!browser) return ctx.skip(`browser unavailable: ${browserSkipReason || "not launched"}`);
    const base = `http://${kPageHost}:${serve.port}`;
    const context = await browser.newContext({ viewport: { width: 1280, height: 1600 } });
    try {
      const page = await context.newPage();
      const refused = [];
      const frames = [];
      page.on("websocket", (ws) => ws.on("framereceived", ({ payload }) => frames.push(String(payload))));
      page.on("response", (res) => res.status() === 403 && refused.push(res.url()));
      expect(await loginInPage(page, base, kSetupPassword)).toBe(200);
      await page.goto(`${base}/`, { waitUntil: "load" });
      const card = page.locator(".home-slot--sign-ins");
      await card.getByText(kDeviceAddress).first().waitFor({ timeout: 60_000 });
      if (process.env.TAILNET_PAGE_SHOTS) {
        for (const theme of ["light", "dark"]) {
          await page.evaluate((name) => localStorage.setItem("alphaclaw.ui.theme", name), theme);
          await page.reload({ waitUntil: "load" });
          await card.getByText(kDeviceAddress).first().waitFor({ timeout: 60_000 });
          await page.waitForTimeout(1000);
          await page.screenshot({ path: `${process.env.TAILNET_PAGE_SHOTS}/home-${theme}.png`, fullPage: true });
          await card.screenshot({ path: `${process.env.TAILNET_PAGE_SHOTS}/card-${theme}.png` });
        }
      }
      // A cookie-authenticated write passes the same-origin check.
      expect(await page.evaluate(async () => (await fetch("/api/auth/logout-check-none", { method: "POST" })).status)).toBe(404);
      const terminal = await page.evaluate(
        () =>
          new Promise((resolve) => {
            const ws = new WebSocket(`ws://${location.host}/api/watchdog/terminal/ws`);
            ws.onopen = () => {
              ws.close();
              resolve("open");
            };
            ws.onerror = () => resolve("error");
          }),
      );
      expect(terminal).toBe("open");
      await page.goto(`${base}/gateway/launch`, { waitUntil: "load" });
      await waitFor(() => frames.some((frame) => frame.includes("hello-ok")), 60_000, `the Control UI's connect answer (at ${page.url()}, ${frames.length} frames, log tail: ${install.logTail()})`);
      await page.goto(`${base}/openclaw/chat`, { waitUntil: "load" });
      await chatRoundTrip(page);
      expect(refused).toEqual([]);
    } finally {
      await context.close().catch(() => {});
    }
  }, kTestTimeoutMs);
});
