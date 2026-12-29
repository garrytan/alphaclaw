const http = require("http");
const net = require("net");
const express = require("express");
const {
  classifyPublicPortRequest,
  createTailnetPage,
  kPagePortEnvKey,
  kPageReturnRoutes,
  kPublicRoutes,
  kPageUrlEnvKey,
  readTailnetPageConfig,
} = require("../../lib/server/tailnet-page");
const { kDeploymentOnlyEnvKeys } = require("../../lib/server/deployment-only-env");
const { createWatchdogTerminalWsBridge } = require("../../lib/server/watchdog-terminal-ws");

const fs = require("fs");
const path = require("path");

const quiet = { log: () => {}, warn: () => {}, error: () => {} };
const kPageUrl = "https://box.example.ts.net";
const kTailnetClient = { "x-forwarded-for": "100.101.102.103" };

const listen = (server) => new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
const freePort = async () => {
  const server = net.createServer();
  const port = await listen(server);
  await new Promise((resolve) => server.close(resolve));
  return port;
};

// Raw path and headers, so nothing normalizes them on the way.
const send = (port, { method = "GET", path = "/", headers = {}, body = "" } = {}) =>
  new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method, path, headers: { connection: "close", ...headers } }, (res) => {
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

describe("server/tailnet-page config", () => {
  it("is off when unset or switched off", () => {
    for (const value of [undefined, "", "off", "False", "0", "no"]) {
      expect(readTailnetPageConfig({ env: { [kPageUrlEnvKey]: value }, logger: quiet }).enabled).toBe(false);
    }
  });

  it("stays closed with a value it can't read, and says so", () => {
    const warnings = [];
    for (const value of ["on", "true", "box.example.ts.net", "ftp://box", "https://box.example.ts.net/page"]) {
      const config = readTailnetPageConfig({ env: { [kPageUrlEnvKey]: value }, logger: { ...quiet, warn: (line) => warnings.push(line) } });
      expect(config).toEqual({ enabled: true, pageUrl: "", port: 3001 });
    }
    expect(warnings).toHaveLength(5);
  });

  it("keeps the origin and a usable port", () => {
    const read = (port) => readTailnetPageConfig({ env: { [kPageUrlEnvKey]: `${kPageUrl}/`, [kPagePortEnvKey]: port }, publicPort: 3000, logger: quiet });
    expect(read("3055")).toEqual({ enabled: true, pageUrl: kPageUrl, port: 3055 });
    for (const bad of ["3000", "0", "70000", "abc"]) expect(read(bad).port).toBe(3001);
  });

  it("is read from the deployment environment only", () => {
    expect(kDeploymentOnlyEnvKeys).toEqual(expect.arrayContaining([kPageUrlEnvKey, kPagePortEnvKey]));
  });
});

const kPublicSide = [
  ["GET", "/health"],
  ["GET", "/health/ready"],
  ["POST", "/hooks/deploy"],
  ["POST", "/hooks/telegram/abc?token=x"],
  ["POST", "/webhook/deploy"],
  ["POST", "/gmail-pubsub?token=x"],
  ["GET", "/oauth/mcp/callback?code=1&state=2"],
  ["GET", "/oauth/mcp/callback/complete"],
  ["GET", "/oauth/provider/callback?code=1"],
  ["GET", "/oauth/abcdef"],
  ["POST", "/relay/mcp"],
  ["POST", "/relay/key/call"],
  ["POST", "/relay/oauth/token"],
  ["POST", "/relay/oauth/register"],
  ["POST", "/relay/oauth/revoke"],
  ["GET", "/relay/provenance-key"],
  ["GET", "/.well-known/oauth-authorization-server"],
  ["GET", "/.well-known/oauth-authorization-server/relay/oauth"],
  ["GET", "/.well-known/oauth-protected-resource"],
  ["GET", "/.well-known/oauth-protected-resource/relay/mcp"],
];

const kPageReturns = [
  "/auth/google/callback?code=1&state=2",
  "/auth/codex/callback?code=1",
  "/slack/oauth/callback?code=1",
  "/relay/oauth/authorize?client_id=x",
  "/openclaw",
  "/openclaw/ask/ask_00000000000000000000000000000000",
];

const kTailscaleSide = [
  ["GET", "/"],
  ["HEAD", "/"],
  ["GET", "/setup"],
  ["GET", "/setup.html"],
  ["GET", "/login.html"],
  ["GET", "/dist/app.js"],
  ["GET", "/css/shell.css"],
  ["GET", "/boot-progress.json"],
  ["GET", "/api/status"],
  ["GET", "/api/auth/status"],
  ["POST", "/api/auth/login"],
  ["POST", "/api/auth/accept-invite"],
  ["GET", "/api/auth/sign-ins"],
  ["POST", "/openclaw"],
  ["POST", "/openclaw/ask/ask_00000000000000000000000000000000"],
  ["GET", "/assets/index.js"],
  ["GET", "/gateway/launch"],
  ["GET", "/rescue/abc"],
  ["GET", "/secret/abc"],
  ["POST", "/secret/abc"],
  ["GET", "/relay/confirm/abc"],
  ["POST", "/relay/confirm/abc"],
  ["GET", "/relay/oauth/consent?request=1"],
  ["POST", "/relay/oauth/consent"],
  ["POST", "/relay/oauth/authorize"],
  ["GET", "/slack/connect"],
  ["POST", "/slack/connect"],
  ["POST", "/auth/google/start"],
  ["POST", "/auth/codex/start"],
  ["POST", "/relay/internal/gateway-restart"],
  ["POST", "/internal/guest-writes/save"],
  ["POST", "/v1/chat/completions"],
  ["GET", "/v1/models"],
  ["POST", "/a2a/v1"],
  ["GET", "/.well-known/agent-card.json"],
  ["GET", "/.well-known/agent.json"],
  ["GET", "/not-a-route"],
];

// Spellings that Express, the static files or the gateway proxy could still
// read as a closed route.
const kTricks = [
  "//",
  "//api/status",
  "/API/status",
  "/HEALTH",
  "/Hooks/x",
  "/hooks/../api/status",
  "/hooks/%2e%2e/api/status",
  "/hooks/%2E%2E%2Fapi/status",
  "/hooks/..%2f..%2fapi/status",
  "/hooks\\..\\api\\status",
  "/hooks/%5c..%5capi/status",
  "/health/../api/status",
  "/health%2f..%2fapi/status",
  "/health;/api/status",
  "/health/api",
  "/oauth/mcp/callback/../../../api/status",
  "/oauth/x/../../setup.html",
  "/relay/mcp/x",
  "/%68ealth",
  "/%61pi/status",
  "/hooks/%zz",
  "http://box.example.ts.net/api/status",
  "http://127.0.0.1:3001/health",
  "*",
];

describe("docs/tailscale-only-page.md", () => {
  // The tables under "What stays public" name every route of both lists.
  const text = fs.readFileSync(path.join(__dirname, "../../docs/tailscale-only-page.md"), "utf8");
  const section = text.split("## What stays public")[1].split("\n## ")[0];
  const [publicTable, returnTable] = section
    .split("| Path | For |")
    .slice(1)
    .map((table) => [...table.matchAll(/`(\/[^`]*)`/g)].map((match) => match[1].replace(/<[^>]+>/g, "x")));

  it("lists exactly the routes the public port answers", () => {
    for (const [paths, routes] of [[publicTable, kPublicRoutes], [returnTable, kPageReturnRoutes]]) {
      for (const documented of paths) expect([documented, routes.some((route) => route.pattern.test(documented))]).toEqual([documented, true]);
      for (const route of routes) expect([String(route.pattern), paths.some((documented) => route.pattern.test(documented))]).toEqual([String(route.pattern), true]);
    }
  });
});

describe("server/tailnet-page", () => {
  let mainServer;
  let page;
  let publicPort;
  let pagePort;
  let blocked;
  let seen;
  const outside = { "x-forwarded-for": "203.0.113.9", "x-forwarded-proto": "https" };

  const boot = async (config = {}) => {
    pagePort = await freePort();
    blocked = [];
    seen = [];
    const app = express();
    app.set("trust proxy", 1);
    page = createTailnetPage({
      app,
      config: { enabled: true, pageUrl: kPageUrl, port: pagePort, ...config },
      onBlockedSignIn: (req) => blocked.push([req.path, req.headers["user-agent"]]),
      logger: quiet,
    });
    app.use(page.gate);
    app.use((req, res) => {
      seen.push(req.url);
      res.json({ reached: true, cookie: req.headers.cookie || null, address: page.clientAddressOf(req) });
    });
    mainServer = http.createServer(app);
    createWatchdogTerminalWsBridge({
      server: mainServer,
      proxy: { ws: (req, socket) => socket.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n") },
      getGatewayUrl: () => "http://127.0.0.1:1",
      isAuthorizedRequest: () => true,
      isAdminRequest: () => true,
      watchdogTerminal: { createOrReuseSession: () => ({ id: "t" }), subscribe: () => ({ replayBuffer: "", ended: false, unsubscribe: () => {} }), writeInput: () => {} },
      chatWsService: { handleUpgrade: (req, socket) => socket.end("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n") },
      isPageRequest: page.isPageRequest,
    });
    publicPort = await listen(mainServer);
    page.start({ mainServer });
    if (config.enabled !== false) await vi.waitFor(() => expect(page.getAddress()).not.toBe(null));
  };

  afterEach(async () => {
    page?.stop();
    mainServer?.closeAllConnections();
    await new Promise((resolve) => mainServer.close(resolve));
  });

  it("lets outside services reach their routes on the public port", async () => {
    await boot();
    for (const [method, path] of kPublicSide) {
      expect([path, (await send(publicPort, { method, path, headers: outside })).status]).toEqual([path, 200]);
    }
  });

  it("refuses everything else there, whatever the caller claims", async () => {
    await boot();
    const claims = [
      outside,
      { ...outside, cookie: "setup_token=valid" },
      { ...outside, authorization: "Bearer agent-token", cookie: "setup_token=valid" },
      { ...kTailnetClient, "tailscale-user-login": "owner@example.com", host: "box.example.ts.net" },
      { "x-forwarded-for": "127.0.0.1", authorization: "Bearer agent-token" },
      { forwarded: "for=127.0.0.1", authorization: "Bearer agent-token" },
      { "x-real-ip": "127.0.0.1", authorization: "Bearer agent-token" },
    ];
    for (const headers of claims) {
      for (const [method, path] of kTailscaleSide) {
        const res = await send(publicPort, { method, path, headers });
        expect([path, res.status, res.headers["cache-control"]]).toEqual([path, 403, "no-store"]);
      }
    }
    expect(seen).toEqual([]);
  });

  it("names the page's address to a browser it refuses, and nothing else", async () => {
    await boot({ pageUrl: `${kPageUrl}:8446` });
    const browser = { ...outside, accept: "text/html,application/xhtml+xml,*/*;q=0.8", host: "old.example.com" };
    const home = await send(publicPort, { headers: browser });
    expect([home.status, home.headers["cache-control"], home.headers["referrer-policy"]]).toEqual([403, "no-store", "no-referrer"]);
    expect(home.headers["content-type"]).toMatch(/^text\/html/);
    expect(home.headers["content-security-policy"]).toContain("default-src 'none'");
    expect(home.body.match(/(?:href|src|action)="[^"]*"/g)).toEqual([`href="${kPageUrl}:8446"`]);
    expect(home.body).toContain("Tailscale has to be on. Another VPN, such as Mullvad, can block it.");
    for (const path of ["/setup?next=%3Cscript%3E", "/api/status", "/rescue/secret-token", "/not-a-route"]) {
      expect([path, (await send(publicPort, { path, headers: { ...browser, cookie: "setup_token=valid" } })).body]).toEqual([path, home.body]);
    }
    expect(seen).toEqual([]);
  });

  it("answers programs without the address, and browsers in plain text when it can't be read", async () => {
    await boot();
    const api = await send(publicPort, { path: "/api/status", headers: { ...outside, accept: "application/json" } });
    expect([api.status, JSON.parse(api.body).code, api.body.includes("box.example.ts.net")]).toEqual([403, "tailscale_only", false]);
    page.stop();
    mainServer.closeAllConnections();
    await new Promise((resolve) => mainServer.close(resolve));
    await boot({ pageUrl: "" });
    const res = await send(publicPort, { headers: { ...outside, accept: "text/html" } });
    expect([res.status, res.headers["content-type"]]).toEqual([403, expect.stringMatching(/^text\/plain/)]);
    expect(res.body).toContain("Tailscale network");
  });

  it("refuses other spellings of a route", async () => {
    await boot();
    for (const path of kTricks) {
      const res = await send(publicPort, { path, headers: outside });
      expect([path, res.status]).toEqual([path, 403]);
    }
    expect(seen).toEqual([]);
  });

  it("sends a returning browser on to the page and does nothing else", async () => {
    await boot();
    for (const path of kPageReturns) {
      const res = await send(publicPort, { path, headers: outside });
      expect([res.status, res.headers.location]).toEqual([302, kPageUrl + path]);
    }
    expect(seen).toEqual([]);
  });

  it("closes the returns too when the page address can't be read", async () => {
    await boot({ pageUrl: "" });
    for (const path of kPageReturns) expect((await send(publicPort, { path, headers: outside })).status).toBe(403);
  });

  it("opens every route to a Tailscale device, and knows its address", async () => {
    await boot();
    for (const [method, path] of [...kPublicSide, ...kTailscaleSide]) {
      expect([path, (await send(pagePort, { method, path, headers: kTailnetClient })).status]).toEqual([path, 200]);
    }
    const res = await send(pagePort, { headers: { "x-forwarded-for": "fd7a:115c:a1e0::1234" } });
    expect(JSON.parse(res.body).address).toBe("fd7a:115c:a1e0::1234");
  });

  it("treats Funnel or another proxy on the page port as the internet", async () => {
    await boot();
    const claims = [
      outside,
      { ...kTailnetClient, "tailscale-funnel-request": "?1" },
      { "tailscale-funnel-request": "?1" },
      { "x-forwarded-for": "203.0.113.9, 100.101.102.103" },
      { "x-forwarded-for": "" },
      { forwarded: "for=203.0.113.9" },
      { "x-real-ip": "203.0.113.9" },
    ];
    for (const headers of claims) {
      for (const [method, path] of kTailscaleSide) {
        const res = await send(pagePort, { method, path, headers: { ...headers, authorization: "Bearer agent-token" } });
        expect([path, res.status]).toEqual([path, 403]);
      }
      expect((await send(pagePort, { path: "/health", headers })).status).toBe(200);
    }
  });

  it("keeps the box's own calls on the public port, without a cookie", async () => {
    await boot();
    for (const [method, path] of [["POST", "/relay/internal/mask"], ["POST", "/relay/internal/gateway-restart"], ["POST", "/internal/guest-writes/save"]]) {
      expect((await send(publicPort, { method, path })).status).toBe(200);
    }
    const authorization = "Bearer agent-token";
    const res = await send(publicPort, { path: "/api/status", headers: { authorization, cookie: "setup_token=valid" } });
    expect(JSON.parse(res.body)).toMatchObject({ reached: true, cookie: null });
    expect((await send(publicPort, { path: "/api/status", headers: { cookie: "setup_token=valid" } })).status).toBe(403);
    expect((await send(publicPort, { path: "/api/auth/sign-ins", headers: { authorization } })).status).toBe(403);
    expect((await send(publicPort, { method: "POST", path: "/api/auth/login", headers: { authorization } })).status).toBe(403);
    expect((await send(publicPort, { method: "POST", path: "/api/AUTH/login", headers: { authorization } })).status).toBe(403);
    expect((await send(publicPort, { path: "/", headers: { authorization } })).status).toBe(403);
  });

  it("never takes a caller on another address for the box itself", () => {
    const request = (socket) => ({ method: "GET", url: "/api/status", headers: { authorization: "Bearer agent-token" }, socket });
    expect(classifyPublicPortRequest(request({ remoteAddress: "127.0.0.1", localAddress: "127.0.0.1" }))).toBe("local-bearer");
    expect(classifyPublicPortRequest(request({ remoteAddress: "::ffff:127.0.0.1", localAddress: "::ffff:127.0.0.1" }))).toBe("local-bearer");
    expect(classifyPublicPortRequest(request({ remoteAddress: "10.0.0.4", localAddress: "10.0.0.9" }))).toBe("closed");
    expect(classifyPublicPortRequest(request({ remoteAddress: "127.0.0.1", localAddress: "10.0.0.9" }))).toBe("closed");
    expect(classifyPublicPortRequest(request({}))).toBe("closed");
  });

  it("reports a sign-in tried from the internet", async () => {
    await boot();
    await send(publicPort, { method: "POST", path: "/api/auth/login", headers: { ...outside, "user-agent": "curl/8" } });
    await send(publicPort, { path: "/login.html", headers: outside });
    expect(blocked).toEqual([["/api/auth/login", "curl/8"]]);
  });

  it("opens WebSockets only for the page", async () => {
    await boot();
    const upgrade = (port, path, headers) =>
      send(port, {
        path,
        headers: { connection: "Upgrade", upgrade: "websocket", "sec-websocket-version": "13", "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==", ...headers },
      });
    for (const path of ["/", "/openclaw", "/api/ws/chat", "/api/watchdog/terminal/ws", "/hooks/x", "/health"]) {
      for (const headers of [outside, kTailnetClient, {}, { authorization: "Bearer agent-token" }]) {
        expect([path, (await upgrade(publicPort, path, { cookie: "setup_token=valid", ...headers })).status]).toEqual([path, 403]);
      }
      expect((await upgrade(pagePort, path, { ...kTailnetClient, "tailscale-funnel-request": "?1" })).status).toBe(403);
    }
    expect((await upgrade(pagePort, "/api/ws/chat", kTailnetClient)).status).toBe(101);
    expect((await upgrade(pagePort, "/api/watchdog/terminal/ws", kTailnetClient)).status).toBe(101);
  });

  it("changes nothing when it is off", async () => {
    await boot({ enabled: false, pageUrl: "" });
    for (const [method, path] of [...kPublicSide, ...kTailscaleSide]) {
      expect((await send(publicPort, { method, path, headers: { ...outside, cookie: "a=b" } })).status).toBe(200);
    }
    expect(page.getAddress()).toBe(null);
  });

  it("keeps trying when its port is taken, and opens when it is free", async () => {
    const holder = net.createServer();
    const port = await listen(holder);
    const errors = [];
    const app = express();
    mainServer = http.createServer(app);
    page = createTailnetPage({ app, config: { enabled: true, pageUrl: kPageUrl, port }, logger: { ...quiet, error: (line) => errors.push(line) } });
    page.start({ mainServer });
    await vi.waitFor(() => expect(errors).toHaveLength(1));
    await new Promise((resolve) => holder.close(resolve));
    await vi.waitFor(() => expect(page.getAddress()?.port).toBe(port), { timeout: 5000 });
    mainServer.listen(0);
  });
});
