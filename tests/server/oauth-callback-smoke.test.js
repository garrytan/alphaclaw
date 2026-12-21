const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");
const express = require("express");
const httpProxy = require("http-proxy-3");

const {
  kStateFileName,
  kSmokeProbeState,
  hasConfiguredMcpOAuth,
  classifyCallbackProbeResponse,
  classifyCompleteProbeResponse,
  createOauthCallbackSmoke,
} = require("../../lib/server/oauth-callback-smoke");
const { registerProxyRoutes, createIsProxiedPath } = require("../../lib/server/routes/proxy");
const { setupUiSecurityHeaders } = require("../../lib/server/setup-ui-headers");

// Isolated synthetic regression suite for OAUTH-28475 / GST-7058 post-restart
// public-route smoke check: cold boot + warm restart deduplication,
// post-readiness periodic 502 detection, all failure modes (wrong HTML,
// proxy 404, bare 404, login redirect, unverified /complete success assertion,
// state reflection, 502, timeout), alert deduplication + recovery,
// lib/server.js single registration wiring, and fixProbes socket-free guard.

const listen = (server) =>
  new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve(server.address().port));
  });

const close = (server) =>
  new Promise((resolve, reject) => {
    server.closeAllConnections?.();
    server.close((err) => (err ? reject(err) : resolve()));
  });

const tempRoot = () => fs.mkdtempSync(path.join(os.tmpdir(), "oauth-callback-smoke-"));

const kExpiredHtml =
  '<!doctype html><html lang="en"><head><title>Sign-in link expired</title></head><body><h1>This sign-in link expired or was already used.</h1><p>Ask the bot to connect again.</p></body></html>';

describe("server/oauth-callback-smoke (pure classifiers)", () => {
  it("detects configured OAuth MCP servers in openclaw.json", () => {
    expect(hasConfiguredMcpOAuth(null)).toBe(false);
    expect(hasConfiguredMcpOAuth({ mcp: { servers: { plain: { url: "https://x.test", auth: "none" } } } })).toBe(false);
    expect(
      hasConfiguredMcpOAuth({
        mcp: { servers: { disabled: { url: "https://x.test", auth: "oauth", enabled: false } } },
      }),
    ).toBe(false);
    expect(
      hasConfiguredMcpOAuth({
        mcp: { servers: { gbrain: { url: "https://x.test", auth: "oauth" } } },
      }),
    ).toBe(true);
  });

  it("rejects login redirects, proxy JSON 404, bare 404 when expected, wrong HTML, 502, 200 false green, and state reflection", () => {
    expect(
      classifyCallbackProbeResponse({
        status: 302,
        headers: { location: "/login.html" },
        body: "",
        expectCallbackHtml: true,
      }),
    ).toMatchObject({ ok: false, code: "login_redirect" });

    expect(
      classifyCallbackProbeResponse({
        status: 502,
        headers: { "content-type": "text/html" },
        body: "<html>Bad Gateway</html>",
        expectCallbackHtml: true,
      }),
    ).toMatchObject({ ok: false, code: "gateway_unavailable", status: 502 });

    expect(
      classifyCallbackProbeResponse({
        status: 404,
        headers: { "content-type": "application/json" },
        body: '{"error":"Not found"}',
        expectCallbackHtml: false,
      }),
    ).toMatchObject({ ok: false, code: "proxy_404" });

    expect(
      classifyCallbackProbeResponse({
        status: 404,
        headers: { "content-type": "text/plain", "x-content-type-options": "nosniff" },
        body: "Not Found",
        expectCallbackHtml: true,
      }),
    ).toMatchObject({ ok: false, code: "bare_404" });

    expect(
      classifyCallbackProbeResponse({
        status: 404,
        headers: { "content-type": "text/html", "cache-control": "no-store", "referrer-policy": "no-referrer" },
        body: "<html><title>Some other 404</title></html>",
        expectCallbackHtml: false,
      }),
    ).toMatchObject({ ok: false, code: "wrong_html" });

    expect(
      classifyCallbackProbeResponse({
        status: 200,
        headers: { "content-type": "text/html" },
        body: "<html><title>Ready</title></html>",
        expectCallbackHtml: true,
      }),
    ).toMatchObject({ ok: false, code: "wrong_status" });

    expect(
      classifyCallbackProbeResponse({
        status: 404,
        headers: { "content-type": "text/html", "cache-control": "no-store", "referrer-policy": "no-referrer" },
        body: `<title>Sign-in link expired</title>This sign-in link expired or was already used. ${kSmokeProbeState}`,
        expectCallbackHtml: true,
      }),
    ).toMatchObject({ ok: false, code: "state_reflected" });

    expect(
      classifyCallbackProbeResponse({
        status: 404,
        headers: {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
          "referrer-policy": "no-referrer",
        },
        body: kExpiredHtml,
        expectCallbackHtml: true,
      }),
    ).toMatchObject({ ok: true, code: "ok", observedCallbackHtml: true });
  });

  it("enforces bare cookieless /complete returns 404 neutral HTML and FAILS on 200 Account connected or 502 or login redirect", () => {
    expect(
      classifyCompleteProbeResponse({
        status: 200,
        headers: {
          "content-type": "text/html",
          "cache-control": "no-store",
          "referrer-policy": "no-referrer",
          "content-security-policy": "default-src 'none'",
        },
        body: "<html><title>Account connected</title><h1>You&#39;re connected.</h1></html>",
      }),
    ).toMatchObject({ ok: false, code: "unverified_success_assertion", status: 200 });

    expect(
      classifyCompleteProbeResponse({
        status: 502,
        headers: { "content-type": "text/html" },
        body: "<html>Bad Gateway</html>",
      }),
    ).toMatchObject({ ok: false, code: "gateway_unavailable", status: 502 });

    expect(
      classifyCompleteProbeResponse({
        status: 302,
        headers: { location: "/login.html" },
        body: "",
      }),
    ).toMatchObject({ ok: false, code: "login_redirect" });

    expect(
      classifyCompleteProbeResponse({
        status: 404,
        headers: { "content-type": "application/json" },
        body: '{"error":"Not found"}',
      }),
    ).toMatchObject({ ok: false, code: "proxy_404" });
  });
});

describe("server/oauth-callback-smoke (end-to-end front-door Express listener, lifecycle, post-readiness 502 & alert dedupe)", () => {
  let gatewayServer;
  let frontDoorServer;
  let proxy;
  let frontDoorBaseUrl;
  let gatewayHandler;
  let frontDoorIntercept;
  let openclawDir;

  beforeEach(async () => {
    openclawDir = tempRoot();
    gatewayHandler = null;
    frontDoorIntercept = null;

    gatewayServer = http.createServer((req, res) => {
      if (typeof gatewayHandler === "function") {
        gatewayHandler(req, res);
        return;
      }
      res.writeHead(404, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer",
        "X-Content-Type-Options": "nosniff",
      });
      res.end(kExpiredHtml);
    });
    const gwPort = await listen(gatewayServer);

    const app = express();
    app.set("trust proxy", 1);
    app.use((req, res, next) => {
      if (typeof frontDoorIntercept === "function") {
        const handled = frontDoorIntercept(req, res);
        if (handled) return;
      }
      return next();
    });
    app.use(setupUiSecurityHeaders);
    const isProxied = createIsProxiedPath([]);
    app.use((req, res, next) => (isProxied(req) ? next() : express.json()(req, res, next)));
    proxy = httpProxy.createProxyServer({ target: `http://127.0.0.1:${gwPort}`, changeOrigin: true });
    registerProxyRoutes({
      app,
      proxy,
      getGatewayUrl: () => `http://127.0.0.1:${gwPort}`,
      getGatewayToken: () => "tok",
      isOpenAiCompatApiEnabled: () => false,
      SETUP_API_PREFIXES: [],
      requireAuth: (_req, res) => res.redirect(302, "/login.html"),
      oauthCallbackMiddleware: (_req, res) => res.status(404).json({ error: "local" }),
      webhookMiddleware: (_req, res) => res.status(404).end(),
    });
    frontDoorServer = http.createServer(app);
    const frontPort = await listen(frontDoorServer);
    frontDoorBaseUrl = `http://127.0.0.1:${frontPort}`;
  });

  afterEach(async () => {
    if (proxy) {
      proxy.close();
      proxy = null;
    }
    if (frontDoorServer) await close(frontDoorServer);
    if (gatewayServer) await close(gatewayServer);
    fs.rmSync(openclawDir, { recursive: true, force: true });
  });

  it("runs exactly once on cold boot (onGatewayReady + duplicate onGatewayLaunch) and once per warm restart after /readyz turns ready", async () => {
    let gatewayHits = 0;
    gatewayHandler = (_req, res) => {
      gatewayHits += 1;
      res.writeHead(404, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer",
      });
      res.end(kExpiredHtml);
    };

    let currentGen = 1;
    let readyCalls = 0;
    const probeReadiness = vi.fn(async () => {
      readyCalls += 1;
      if (currentGen === 2 && readyCalls === 1) {
        return { ok: true, kind: "not_ready", ready: false };
      }
      return { ok: true, kind: "ready", ready: true };
    });
    const notify = vi.fn(async () => ({ ok: true }));
    const insertEvent = vi.fn();

    const smoke = createOauthCallbackSmoke({
      openclawDir,
      readOpenclawConfig: () => ({ mcp: { servers: { syn: { url: "https://syn.test", auth: "oauth" } } } }),
      getFrontDoorBaseUrl: () => frontDoorBaseUrl,
      getPublicOrigin: () => "https://box.example.test",
      getGatewayGeneration: () => currentGen,
      resolveReadyzUrl: () => "http://127.0.0.1:18789/readyz",
      probeReadiness,
      notify,
      insertEvent,
      readyPollMs: 10,
      periodicIntervalMs: 0,
      logger: { log() {}, warn() {} },
    });

    // Cold boot: launch (listening) + sidecar onGatewayReady + second launch notify for gen=1 -> ONE run.
    const p1 = smoke.onGatewayLaunch({ generation: 1, rootPid: 100 });
    const p2 = smoke.onGatewayReady({ readyAt: new Date().toISOString() });
    const p3 = smoke.onGatewayLaunch({ generation: 1, rootPid: 100 });
    expect(p2).toBe(p1);
    const [r1] = await Promise.all([p1, p2, p3]);
    expect(r1).toMatchObject({ ok: true, code: "ok" });
    expect(gatewayHits).toBe(1);
    expect(notify).not.toHaveBeenCalled();

    // Warm restart #1 (gen=2): emitted twice (listening + ready), must wait for /readyz ready and run ONCE.
    currentGen = 2;
    readyCalls = 0;
    const w1 = smoke.onGatewayLaunch({ generation: 2, rootPid: 200 });
    const w2 = smoke.onGatewayLaunch({ generation: 2, rootPid: 200 });
    expect(w2).toBe(w1);
    const warmRes = await w1;
    expect(warmRes).toMatchObject({ ok: true, code: "ok" });
    expect(probeReadiness.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(gatewayHits).toBe(2);

    // Warm restart #2 (gen=3): runs once more cleanly.
    currentGen = 3;
    const w3 = await smoke.onGatewayLaunch({ generation: 3, rootPid: 300 });
    expect(w3).toMatchObject({ ok: true, code: "ok" });
    expect(gatewayHits).toBe(3);

    const persisted = JSON.parse(
      fs.readFileSync(path.join(openclawDir, ".alphaclaw", kStateFileName), "utf8"),
    );
    expect(persisted.observedCallbackHtml).toBe(true);
    expect(persisted.activeFailureKey).toBeNull();
    smoke.stop();
  });

  it("detects post-readiness 502 regression AFTER a green startup pass via bounded periodic re-check, dedupes repeats, and alerts on recovery", async () => {
    let return502 = false;
    frontDoorIntercept = (req, res) => {
      if (return502 && req.path === "/oauth/mcp/callback") {
        res.status(502).type("text/html").send("<html><body>502 Bad Gateway</body></html>");
        return true;
      }
      return false;
    };

    const notify = vi.fn(async () => ({ ok: true }));
    const events = [];
    const smoke = createOauthCallbackSmoke({
      openclawDir,
      readOpenclawConfig: () => ({ mcp: { servers: { syn: { url: "https://syn.test", auth: "oauth" } } } }),
      getFrontDoorBaseUrl: () => frontDoorBaseUrl,
      getPublicOrigin: () => "https://box.example.test",
      getGatewayGeneration: () => 1,
      resolveReadyzUrl: () => "http://127.0.0.1:18789/readyz",
      probeReadiness: async () => ({ ok: true, kind: "ready", ready: true }),
      notify,
      insertEvent: (e) => events.push(e),
      periodicIntervalMs: 30,
      logger: { log() {}, warn() {} },
    });

    // Startup passes green.
    const boot = await smoke.onGatewayReady({ readyAt: new Date().toISOString() });
    expect(boot).toMatchObject({ ok: true, code: "ok" });
    expect(notify).not.toHaveBeenCalled();

    // Inject post-readiness 502 while /readyz still reports ready!
    return502 = true;
    await vi.waitFor(
      () => {
        expect(
          events.some(
            (e) =>
              e.details?.trigger === "post_ready_periodic" &&
              e.status === "failed" &&
              e.details?.code === "gateway_unavailable" &&
              e.details?.status === 502,
          ),
        ).toBe(true);
      },
      { timeout: 2000 },
    );
    // Let at least one more periodic tick fire to prove dedupe on repeated 502s.
    await new Promise((r) => setTimeout(r, 80));
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls[0][0]).toContain("gateway_unavailable");
    expect(notify.mock.calls[0][0]).toContain("HTTP 502");

    // Recover and verify ONE verbose recovery notice.
    return502 = false;
    await vi.waitFor(
      () => {
        expect(notify).toHaveBeenCalledTimes(2);
      },
      { timeout: 2000 },
    );
    expect(notify.mock.calls[1][1]).toMatchObject({ verbose: true });
    smoke.stop();
  });

  it("deduplicates adopted cold boot (generation null) across onGatewayReady + onGatewayLaunch, and runs fresh if adopted PID changes", async () => {
    let hits = 0;
    gatewayHandler = (_req, res) => {
      hits += 1;
      res.writeHead(404, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer",
      });
      res.end(kExpiredHtml);
    };
    const smoke = createOauthCallbackSmoke({
      openclawDir,
      readOpenclawConfig: () => ({ mcp: { servers: { syn: { url: "https://syn.test", auth: "oauth" } } } }),
      getFrontDoorBaseUrl: () => frontDoorBaseUrl,
      getGatewayGeneration: () => 0,
      resolveReadyzUrl: () => "http://127.0.0.1:18789/readyz",
      probeReadiness: async () => ({ ok: true, kind: "ready", ready: true }),
      periodicIntervalMs: 0,
      logger: { log() {}, warn() {} },
    });

    await smoke.onGatewayReady({ readyAt: new Date().toISOString() });
    await smoke.onGatewayLaunch({ generation: null, rootPid: 500 });
    expect(hits).toBe(1);

    await smoke.onGatewayLaunch({ generation: null, rootPid: 777 });
    expect(hits).toBe(2);
    smoke.stop();
  });

  it("fails on login redirect, proxy 404, bare 404, wrong HTML, 502, and timeout — dedupes repeated alerts and emits one verbose recovery notice", async () => {
    const notify = vi.fn(async () => ({ ok: true }));
    const insertEvent = vi.fn();
    const smoke = createOauthCallbackSmoke({
      openclawDir,
      readOpenclawConfig: () => ({ mcp: { servers: { syn: { url: "https://syn.test", auth: "oauth" } } } }),
      getFrontDoorBaseUrl: () => frontDoorBaseUrl,
      getPublicOrigin: () => "https://box.example.test",
      getGatewayGeneration: () => 1,
      resolveReadyzUrl: () => "http://127.0.0.1:18789/readyz",
      probeReadiness: async () => ({ ok: true, kind: "ready", ready: true }),
      notify,
      insertEvent,
      timeoutMs: 120,
      periodicIntervalMs: 0,
      logger: { log() {}, warn() {} },
    });

    // 1. Login redirect -> alerts ONCE (important, no verbose flag).
    frontDoorIntercept = (req, res) => {
      if (req.path === "/oauth/mcp/callback") {
        res.redirect(302, "/login.html");
        return true;
      }
      return false;
    };
    const fail1 = await smoke.runNow({ trigger: "test", generation: 1 });
    expect(fail1).toMatchObject({ ok: false, code: "login_redirect", route: "callback", status: 302, alerted: true });
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls[0][1]).not.toHaveProperty("verbose");

    // 2. Identical failure on next restart -> DEDUPED.
    const fail1Repeat = await smoke.runNow({ trigger: "test", generation: 2 });
    expect(fail1Repeat).toMatchObject({ ok: false, code: "login_redirect", alerted: false });
    expect(notify).toHaveBeenCalledTimes(1);

    // 3. Proxy JSON 404 -> alerts once for new cause.
    frontDoorIntercept = (req, res) => {
      if (req.path === "/oauth/mcp/callback") {
        res.status(404).json({ error: "Not found" });
        return true;
      }
      return false;
    };
    const failProxy404 = await smoke.runNow({ trigger: "test", generation: 3 });
    expect(failProxy404).toMatchObject({ ok: false, code: "proxy_404", alerted: true });
    expect(notify).toHaveBeenCalledTimes(2);

    // 4. Bare gateway text/plain 404 when OAuth MCP is configured -> fails as bare_404 (no false green!).
    frontDoorIntercept = null;
    gatewayHandler = (_req, res) => {
      res.writeHead(404, { "Content-Type": "text/plain", "X-Content-Type-Options": "nosniff" });
      res.end("Not Found");
    };
    const failBare404 = await smoke.runNow({ trigger: "test", generation: 4 });
    expect(failBare404).toMatchObject({ ok: false, code: "bare_404", alerted: true });
    expect(notify).toHaveBeenCalledTimes(3);

    // 5. Wrong HTML on gateway 404 -> fails as wrong_html.
    gatewayHandler = (_req, res) => {
      res.writeHead(404, {
        "Content-Type": "text/html",
        "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer",
      });
      res.end("<html><title>Wrong Page</title></html>");
    };
    const failWrongHtml = await smoke.runNow({ trigger: "test", generation: 5 });
    expect(failWrongHtml).toMatchObject({ ok: false, code: "wrong_html", alerted: true });
    expect(notify).toHaveBeenCalledTimes(4);

    // 6. 502 Bad Gateway -> fails as gateway_unavailable.
    gatewayHandler = (_req, res) => {
      res.writeHead(502, { "Content-Type": "text/html" });
      res.end("<html>502 Bad Gateway</html>");
    };
    const fail502 = await smoke.runNow({ trigger: "test", generation: 6 });
    expect(fail502).toMatchObject({ ok: false, code: "gateway_unavailable", status: 502, alerted: true });
    expect(notify).toHaveBeenCalledTimes(5);

    // 7. Timeout on hung gateway -> fails as timeout within bounded budget.
    gatewayHandler = () => {}; // never answers
    const failTimeout = await smoke.runNow({ trigger: "test", generation: 7 });
    expect(failTimeout).toMatchObject({ ok: false, code: "timeout", alerted: true });
    expect(notify).toHaveBeenCalledTimes(6);

    // 8. Recovery -> emits ONE verbose recovery notice; subsequent pass stays silent.
    gatewayHandler = (_req, res) => {
      res.writeHead(404, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer",
      });
      res.end(kExpiredHtml);
    };
    const pass1 = await smoke.runNow({ trigger: "test", generation: 8 });
    expect(pass1).toMatchObject({ ok: true, code: "ok", recovered: true });
    expect(notify).toHaveBeenCalledTimes(7);
    expect(notify.mock.calls[6][1]).toMatchObject({ verbose: true });

    const pass2 = await smoke.runNow({ trigger: "test", generation: 9 });
    expect(pass2).toMatchObject({ ok: true, code: "ok", recovered: false });
    expect(notify).toHaveBeenCalledTimes(7);

    // Criterion #6: zero probe state, query strings, code/state/iss, or auth URLs in alerts, watchdog events, or persisted state.
    const serializedTelemetry = JSON.stringify({
      alerts: notify.mock.calls,
      events: insertEvent.mock.calls,
      persisted: fs.readFileSync(path.join(openclawDir, ".alphaclaw", kStateFileName), "utf8"),
    });
    expect(serializedTelemetry).not.toContain(kSmokeProbeState);
    expect(serializedTelemetry).not.toMatch(/[?&](?:code|state|iss)=/i);

    smoke.stop();
  });

  it("allocates unique persisted episode IDs across recurring outages and restarts while keeping retry IDs stable within one episode", async () => {
    // Simulate notify-outbox deduplication by retaining every delivered ID across restarts.
    const deliveredOutboxIds = new Set();
    let failNextDelivery = false;
    const notify = vi.fn(async (_msg, opts) => {
      if (failNextDelivery) {
        failNextDelivery = false;
        return { ok: false, reason: "transient_network" };
      }
      if (deliveredOutboxIds.has(opts.id)) {
        return { ok: true, deduplicated: true };
      }
      deliveredOutboxIds.add(opts.id);
      return { ok: true, delivered: true };
    });

    const makeSmoke = () =>
      createOauthCallbackSmoke({
        openclawDir,
        readOpenclawConfig: () => ({ mcp: { servers: { syn: { url: "https://syn.test", auth: "oauth" } } } }),
        getFrontDoorBaseUrl: () => frontDoorBaseUrl,
        getPublicOrigin: () => "https://box.example.test",
        getGatewayGeneration: () => 1,
        resolveReadyzUrl: () => "http://127.0.0.1:18789/readyz",
        probeReadiness: async () => ({ ok: true, kind: "ready", ready: true }),
        notify,
        periodicIntervalMs: 0,
        logger: { log() {}, warn() {} },
      });

    const set502 = () => {
      gatewayHandler = (_req, res) => {
        res.writeHead(502, { "Content-Type": "text/html" });
        res.end("<html>502</html>");
      };
    };
    const setHealthy = () => {
      gatewayHandler = (_req, res) => {
        res.writeHead(404, {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
          "Referrer-Policy": "no-referrer",
        });
        res.end(kExpiredHtml);
      };
    };

    const smoke1 = makeSmoke();

    // Episode 1: first delivery attempt fails transiently, retry MUST reuse exact same episode ID.
    set502();
    failNextDelivery = true;
    const ep1Try1 = await smoke1.runNow({ trigger: "test", generation: 1 });
    expect(ep1Try1).toMatchObject({ ok: false, alerted: false });
    const ep1Try2 = await smoke1.runNow({ trigger: "test", generation: 1 });
    expect(ep1Try2).toMatchObject({ ok: false, alerted: true });
    const ep1FailId1 = notify.mock.calls[0][1].id;
    const ep1FailId2 = notify.mock.calls[1][1].id;
    expect(ep1FailId2).toBe(ep1FailId1);

    // Episode 1 recovers -> unique recovery ID.
    setHealthy();
    const ep1Rec = await smoke1.runNow({ trigger: "test", generation: 1 });
    expect(ep1Rec).toMatchObject({ ok: true, recovered: true });
    const ep1RecId = notify.mock.calls[2][1].id;
    smoke1.stop();

    // Simulate process restart with fresh instance reading persisted state.
    const smoke2 = makeSmoke();

    // Episode 2: same 502 outage recurs on same generation -> MUST get a fresh episode ID (never suppressed by outbox!).
    set502();
    const ep2Fail = await smoke2.runNow({ trigger: "test", generation: 1 });
    expect(ep2Fail).toMatchObject({ ok: false, alerted: true });
    const ep2FailId = notify.mock.calls[3][1].id;
    expect(ep2FailId).not.toBe(ep1FailId1);
    expect(deliveredOutboxIds.has(ep2FailId)).toBe(true);

    // Episode 2 recovers -> fresh recovery ID distinct from Episode 1.
    setHealthy();
    const ep2Rec = await smoke2.runNow({ trigger: "test", generation: 1 });
    expect(ep2Rec).toMatchObject({ ok: true, recovered: true });
    const ep2RecId = notify.mock.calls[4][1].id;
    expect(ep2RecId).not.toBe(ep1RecId);
    expect(deliveredOutboxIds.has(ep2RecId)).toBe(true);

    smoke2.stop();
  });
});

describe("server/oauth-callback-smoke wiring & fixProbes no-socket invariant", () => {
  const repoRoot = path.resolve(__dirname, "..", "..");

  it("registers ONE setGatewayLaunchHandler in lib/server.js and wires both onGatewayReady and onGatewayLaunch without duplication", () => {
    const serverSource = fs.readFileSync(path.join(repoRoot, "lib", "server.js"), "utf8");
    const launchRegistrations = serverSource.match(/setGatewayLaunchHandler\(/g) || [];
    expect(launchRegistrations).toHaveLength(1);
    expect(serverSource).toContain("void oauthCallbackSmoke.onGatewayReady(payload);");
    expect(serverSource).toContain("void oauthCallbackSmoke.onGatewayLaunch(payload);");
    expect(serverSource).toContain('registerDisposable("oauthCallbackSmoke", () => oauthCallbackSmoke.stop());');
  });

  it("keeps every file under lib/server/fix-probes strictly socket-free", () => {
    const fixProbesDir = path.join(repoRoot, "lib", "server", "fix-probes");
    const files = fs
      .readdirSync(fixProbesDir)
      .filter((name) => name.endsWith(".js"));
    expect(files.length).toBeGreaterThanOrEqual(2);
    for (const file of files) {
      const content = fs.readFileSync(path.join(fixProbesDir, file), "utf8");
      expect(content, file).not.toMatch(/require\(\s*["'](?:node:)?(?:http|https|net|tls|dgram|dns)["']\s*\)/);
      expect(content, file).not.toMatch(/\bfetch\s*\(/);
    }
  });
});
