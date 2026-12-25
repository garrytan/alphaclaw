const http = require("http");
const fs = require("fs");
const os = require("os");
const path = require("path");
const {
  kStateFileName,
  kSmokeProbeState,
  hasConfiguredMcpOAuth,
  resolveTrustedPublicHttpsOrigin,
  classifyCallbackProbeResponse,
  classifyCompleteProbeResponse,
  createOauthCallbackSmoke,
} = require("../../lib/server/oauth-callback-smoke");
const {
  kUnavailableCompletePageHtml,
  kCompletePageHtml,
} = require("../../lib/server/mcp-oauth-callback-proxy");

const kExpiredCallbackHtml = [
  "<!doctype html>",
  '<html lang="en"><head><title>Sign-in link expired</title></head>',
  "<body><h1>Sign-in link expired</h1><p>This sign-in link expired or was already used.</p></body></html>",
].join("");

// The heading the pinned OpenClaw's own callback handler uses on that page.
const readPinnedExpiredHeading = () => {
  const dist = path.join(__dirname, "../../node_modules/openclaw/dist");
  const source = fs
    .readdirSync(dist)
    .filter((name) => /^mcp-oauth-callback-.*\.mjs$/.test(name))
    .map((name) => fs.readFileSync(path.join(dist, name), "utf8"))
    .find((text) => text.includes("EXPIRED_HTML=renderOAuthPage("));
  return source.match(/EXPIRED_HTML=renderOAuthPage\(\{title:`Sign-in link expired`,heading:`([^`]+)`/)[1];
};

const kExpiredHeaders = {
  "content-type": "text/html; charset=utf-8",
  "cache-control": "no-store",
  "referrer-policy": "no-referrer",
};

const kUnavailableHeaders = {
  "content-type": "text/html; charset=utf-8",
  "cache-control": "no-store",
  "referrer-policy": "no-referrer",
  "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
};

const listenServer = (handler) =>
  new Promise((resolve, reject) => {
    const server = http.createServer(handler);
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      resolve({ server, baseUrl: `http://127.0.0.1:${server.address().port}` });
    });
  });

const closeServer = (server) =>
  new Promise((resolve) => {
    try {
      server.close(() => resolve());
    } catch {
      resolve();
    }
  });

const makeTempDir = () => fs.mkdtempSync(path.join(os.tmpdir(), "alphaclaw-oauth-smoke-"));

describe("oauth-callback-smoke classification & origin validation", () => {
  it("recognizes callback-mounted OAuth MCP servers and excludes oauth.authProfileId and stdio servers", () => {
    expect(hasConfiguredMcpOAuth(null)).toBe(false);
    expect(hasConfiguredMcpOAuth({ mcp: { servers: {} } })).toBe(false);
    expect(
      hasConfiguredMcpOAuth({
        mcp: {
          servers: {
            disabled: { url: "https://a.example/mcp", auth: "oauth", enabled: false },
            stdioOnly: { command: "npx", args: ["-y", "foo"], auth: "oauth" },
            profileBacked: {
              url: "https://a.example/mcp",
              auth: "oauth",
              oauth: { authProfileId: "mcp-profile-1" },
            },
            oauthObjectWithoutAuthMode: {
              url: "https://a.example/mcp",
              oauth: { clientId: "stale-config-only" },
            },
          },
        },
      }),
    ).toBe(false);
    expect(
      hasConfiguredMcpOAuth({
        mcp: { servers: { gbrain: { url: "https://g.example/mcp", auth: "oauth" } } },
      }),
    ).toBe(true);
    expect(
      hasConfiguredMcpOAuth({
        mcp: {
          servers: {
            perReqWithProfile: {
              url: "https://g.example/mcp",
              auth: "oauth",
              oauth: { identity: "per-requester", authProfileId: "ignored-for-per-requester" },
            },
          },
        },
      }),
    ).toBe(true);
  });

  it("validates only trusted canonical https:// non-loopback public origins fail-closed", () => {
    expect(resolveTrustedPublicHttpsOrigin("https://box.example.test")).toBe("https://box.example.test");
    expect(resolveTrustedPublicHttpsOrigin("https://box.example.test/")).toBe("https://box.example.test");
    expect(resolveTrustedPublicHttpsOrigin("https://box.example.test:8443/sub/")).toBe("https://box.example.test:8443/sub");
    // Fail-closed rejections:
    expect(resolveTrustedPublicHttpsOrigin("")).toBe("");
    expect(resolveTrustedPublicHttpsOrigin("http://box.example.test")).toBe("");
    expect(resolveTrustedPublicHttpsOrigin("https://localhost:3000")).toBe("");
    expect(resolveTrustedPublicHttpsOrigin("https://127.0.0.1:3000")).toBe("");
    expect(resolveTrustedPublicHttpsOrigin("https://[::1]:3000")).toBe("");
    expect(resolveTrustedPublicHttpsOrigin("https://user:pass@box.example.test")).toBe("");
    expect(resolveTrustedPublicHttpsOrigin("https://box.example.test?foo=1")).toBe("");
    expect(resolveTrustedPublicHttpsOrigin("https://box.example.test#frag")).toBe("");
    expect(resolveTrustedPublicHttpsOrigin("javascript:alert(1)")).toBe("");
    expect(resolveTrustedPublicHttpsOrigin("not-a-url")).toBe("");
  });

  it("accepts the expired-link page as the pinned OpenClaw words it", () => {
    expect(
      classifyCallbackProbeResponse({
        status: 404,
        headers: kExpiredHeaders,
        body: `<html><head><title>Sign-in link expired</title></head><body><h1>${readPinnedExpiredHeading()}</h1></body></html>`,
      }),
    ).toMatchObject({ ok: true, code: "ok" });
  });

  it("classifies valid expired-link HTML, bare 404, 502, login redirect, auth rejection, and reflected state", () => {
    expect(
      classifyCallbackProbeResponse({
        status: 404,
        headers: kExpiredHeaders,
        body: kExpiredCallbackHtml,
        expectCallbackHtml: true,
      }),
    ).toMatchObject({ ok: true, code: "ok", observedCallbackHtml: true });

    expect(
      classifyCallbackProbeResponse({
        status: 404,
        headers: { "content-type": "text/plain; charset=utf-8", "x-content-type-options": "nosniff" },
        body: "Not Found",
        expectCallbackHtml: false,
      }),
    ).toMatchObject({ ok: true, code: "ok_no_oauth_mcp" });

    expect(
      classifyCallbackProbeResponse({
        status: 404,
        headers: { "content-type": "text/plain; charset=utf-8", "x-content-type-options": "nosniff" },
        body: "Not Found",
        expectCallbackHtml: true,
      }),
    ).toMatchObject({ ok: false, code: "bare_404" });

    expect(
      classifyCallbackProbeResponse({
        status: 502,
        headers: { "content-type": "text/html" },
        body: "<html>Bad Gateway</html>",
      }),
    ).toMatchObject({ ok: false, code: "gateway_unavailable", status: 502 });

    expect(
      classifyCallbackProbeResponse({
        status: 302,
        headers: { location: "/login.html" },
        body: "",
      }),
    ).toMatchObject({ ok: false, code: "login_redirect" });

    expect(
      classifyCallbackProbeResponse({
        status: 403,
        headers: { "content-type": "text/plain" },
        body: "proxy_attribution_required",
      }),
    ).toMatchObject({ ok: false, code: "auth_rejected", status: 403 });

    expect(
      classifyCallbackProbeResponse({
        status: 404,
        headers: kExpiredHeaders,
        body: `${kExpiredCallbackHtml}<!-- ${kSmokeProbeState} -->`,
      }),
    ).toMatchObject({ ok: false, code: "state_reflected" });
  });

  it("requires bare /oauth/mcp/callback/complete to fail closed with 404 neutral HTML", () => {
    expect(
      classifyCompleteProbeResponse({
        status: 404,
        headers: kUnavailableHeaders,
        body: kUnavailableCompletePageHtml,
      }),
    ).toMatchObject({ ok: true, code: "ok", route: "complete", status: 404 });

    expect(
      classifyCompleteProbeResponse({
        status: 200,
        headers: kUnavailableHeaders,
        body: kCompletePageHtml,
      }),
    ).toMatchObject({ ok: false, code: "unverified_success_assertion", route: "complete" });
  });
});

describe("createOauthCallbackSmoke lifecycle, public_edge vs loopback separation & hygiene", () => {
  const servers = [];
  const tempDirs = [];

  afterEach(async () => {
    while (servers.length) {
      await closeServer(servers.pop());
    }
    while (tempDirs.length) {
      fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
    }
  });

  const healthyHandler = (receivedHeaders) => (req, res) => {
    if (receivedHeaders) receivedHeaders.push({ url: req.url, headers: { ...req.headers } });
    if (req.url.startsWith("/oauth/mcp/callback/complete")) {
      res.writeHead(404, kUnavailableHeaders);
      res.end(kUnavailableCompletePageHtml);
      return;
    }
    if (req.url.startsWith("/oauth/mcp/callback?")) {
      res.writeHead(404, kExpiredHeaders);
      res.end(kExpiredCallbackHtml);
      return;
    }
    res.writeHead(404);
    res.end("not found");
  };

  it("sends clean loopback headers (no X-Forwarded-Proto or spoofed Host) and marks publicEdge skipped_unconfigured when no HTTPS origin is set", async () => {
    const dir = makeTempDir();
    tempDirs.push(dir);
    const seen = [];
    const srv = await listenServer(healthyHandler(seen));
    servers.push(srv.server);

    const events = [];
    const smoke = createOauthCallbackSmoke({
      openclawDir: dir,
      readOpenclawConfig: () => ({
        mcp: { servers: { gbrain: { url: "https://g.example/mcp", auth: "oauth" } } },
      }),
      getFrontDoorBaseUrl: () => srv.baseUrl,
      getPublicOrigin: () => "",
      insertEvent: (e) => events.push(e),
      periodicIntervalMs: 0,
    });

    const result = await smoke.onGatewayReady({ generation: 1 });
    expect(result).toMatchObject({
      ok: true,
      scope: "loopback",
      code: "ok",
      loopback: { ok: true, status: "ok", code: "ok" },
      publicEdge: { ok: null, status: "skipped_unconfigured", code: "skipped_unconfigured" },
    });
    expect(seen).toHaveLength(2);
    for (const hit of seen) {
      expect(hit.headers["x-forwarded-proto"]).toBeUndefined();
      expect(hit.headers["x-forwarded-for"]).toBeUndefined();
      expect(hit.headers["x-forwarded-host"]).toBeUndefined();
      expect(hit.headers.cookie).toBeUndefined();
      expect(hit.headers.authorization).toBeUndefined();
    }
    expect(events).toHaveLength(1);
    expect(events[0].details.publicEdge.status).toBe("skipped_unconfigured");
  });

  it("isolated regression: when loopback stays 100% healthy while only the external/public edge returns 502, public_edge smoke FAILS and alerts with scope=public_edge", async () => {
    const dir = makeTempDir();
    tempDirs.push(dir);
    const loopbackSrv = await listenServer(healthyHandler());
    servers.push(loopbackSrv.server);

    let edgeStatus = 502;
    const edgeSeen = [];
    const mockExternalEdgeSrv = await listenServer((req, res) => {
      edgeSeen.push({ url: req.url, headers: { ...req.headers } });
      if (edgeStatus === 502) {
        res.writeHead(502, { "content-type": "text/html" });
        res.end("<html>Render Edge 502 Bad Gateway</html>");
        return;
      }
      healthyHandler()(req, res);
    });
    servers.push(mockExternalEdgeSrv.server);

    // Route trusted canonical https://box.example.test to our isolated local mock external edge
    // (zero real network calls) while keeping real loopback traffic on loopbackSrv.
    const routedEdgeFetch = (url, init) => {
      const parsed = new URL(String(url));
      expect(parsed.origin).toBe("https://box.example.test");
      return fetch(`${mockExternalEdgeSrv.baseUrl}${parsed.pathname}${parsed.search}`, init);
    };

    const alerts = [];
    const events = [];
    const smoke = createOauthCallbackSmoke({
      openclawDir: dir,
      readOpenclawConfig: () => ({
        mcp: { servers: { gbrain: { url: "https://g.example/mcp", auth: "oauth" } } },
      }),
      getFrontDoorBaseUrl: () => loopbackSrv.baseUrl,
      getPublicOrigin: () => "https://box.example.test",
      publicEdgeFetchImpl: routedEdgeFetch,
      notify: async (message, meta) => {
        alerts.push({ message, meta });
        return { ok: true };
      },
      insertEvent: (e) => events.push(e),
      periodicIntervalMs: 0,
    });

    const failRes = await smoke.onGatewayReady({ generation: 1 });
    expect(failRes).toMatchObject({
      ok: false,
      scope: "public_edge",
      code: "gateway_unavailable",
      status: 502,
      alerted: true,
      loopback: { ok: true, status: "ok", code: "ok" },
      publicEdge: { ok: false, status: "failed", code: "gateway_unavailable", httpStatus: 502 },
    });
    expect(edgeSeen.length).toBeGreaterThanOrEqual(1);
    expect(edgeSeen[0].headers.cookie).toBeUndefined();
    expect(edgeSeen[0].headers.authorization).toBeUndefined();
    expect(alerts).toHaveLength(1);
    expect(alerts[0].message).toContain("public_edge (loopback healthy)");
    expect(alerts[0].message).toContain("gateway_unavailable");
    expect(alerts[0].message).toContain("HTTP 502");
    expect(alerts[0].meta.id).toContain("oauth-callback-smoke-fail-e1-public_edge");

    // Once external edge recovers, next run reports healthy and sends recovery notice.
    edgeStatus = 200;
    const recoverRes = await smoke.runNow({ trigger: "post_ready_periodic", generation: 1 });
    expect(recoverRes).toMatchObject({
      ok: true,
      scope: "public_edge",
      recovered: true,
      loopback: { ok: true, status: "ok" },
      publicEdge: { ok: true, status: "ok", code: "ok" },
    });
    expect(alerts).toHaveLength(2);
    expect(alerts[1].message).toContain("Scope: `public_edge`");
    expect(alerts[1].meta).toEqual({
      eventType: "health",
      id: "oauth-callback-smoke-ok-e1",
      verbose: true,
    });
  });

  it("refuses non-HTTPS, loopback, or credentialed origins fail-closed without issuing any public-edge fetch", async () => {
    const dir = makeTempDir();
    tempDirs.push(dir);
    const loopbackSrv = await listenServer(healthyHandler());
    servers.push(loopbackSrv.server);

    const edgeFetchCalls = [];
    for (const badOrigin of [
      "http://box.example.test",
      "https://localhost:3000",
      "https://127.0.0.1:8443",
      "https://user:secret@box.example.test",
    ]) {
      const smoke = createOauthCallbackSmoke({
        openclawDir: dir,
        readOpenclawConfig: () => ({
          mcp: { servers: { gbrain: { url: "https://g.example/mcp", auth: "oauth" } } },
        }),
        getFrontDoorBaseUrl: () => loopbackSrv.baseUrl,
        getPublicOrigin: () => badOrigin,
        publicEdgeFetchImpl: async (url) => {
          edgeFetchCalls.push(url);
          throw new Error("should not call edge fetch for invalid origin");
        },
        periodicIntervalMs: 0,
      });
      const res = await smoke.runNow({ trigger: "manual" });
      expect(res.ok).toBe(true);
      expect(res.publicEdge.status).toBe("skipped_unconfigured");
    }
    expect(edgeFetchCalls).toEqual([]);
  });

  it("does not stick in bare_404 on boxes with default plugins enabled when last OAuth MCP server is removed, replaced by oauth.authProfileId, or has oauth object without auth=oauth", async () => {
    const dir = makeTempDir();
    tempDirs.push(dir);
    let returnCallbackHtml = true;
    const srv = await listenServer((req, res) => {
      if (req.url.startsWith("/oauth/mcp/callback/complete")) {
        res.writeHead(404, kUnavailableHeaders);
        res.end(kUnavailableCompletePageHtml);
        return;
      }
      if (returnCallbackHtml) {
        res.writeHead(404, kExpiredHeaders);
        res.end(kExpiredCallbackHtml);
      } else {
        res.writeHead(404, {
          "content-type": "text/plain; charset=utf-8",
          "x-content-type-options": "nosniff",
        });
        res.end("Not Found");
      }
    });
    servers.push(srv.server);

    const defaultPlugins = {
      entries: {
        anthropic: { enabled: true },
        codex: { enabled: true },
        "usage-tracker": { enabled: true },
        "secret-drop": { enabled: true },
      },
    };
    let cfg = {
      plugins: defaultPlugins,
      mcp: { servers: { gbrain: { url: "https://g.example/mcp", auth: "oauth" } } },
    };
    const smoke = createOauthCallbackSmoke({
      openclawDir: dir,
      readOpenclawConfig: () => cfg,
      getFrontDoorBaseUrl: () => srv.baseUrl,
      periodicIntervalMs: 0,
    });

    const first = await smoke.runNow({ trigger: "cold_boot_ready" });
    expect(first).toMatchObject({ ok: true, code: "ok" });

    // Now operator replaces server with authProfileId-backed OAuth MCP (or removes it);
    // OpenClaw unmounts /oauth/mcp/callback and returns bare text/plain 404.
    cfg = {
      plugins: defaultPlugins,
      mcp: {
        servers: {
          profileOnly: {
            url: "https://g.example/mcp",
            auth: "oauth",
            oauth: { authProfileId: "mcp-profile-1" },
          },
        },
      },
    };
    returnCallbackHtml = false;
    const second = await smoke.runNow({ trigger: "gateway_launch" });
    expect(second).toMatchObject({ ok: true, code: "ok_no_oauth_mcp" });
    expect(smoke.getStatus().observedCallbackHtml).toBe(false);

    // Removing all MCP servers on a box with default plugins enabled stays green (never sticky bare_404).
    cfg = { plugins: defaultPlugins, mcp: { servers: {} } };
    const third = await smoke.runNow({ trigger: "gateway_launch" });
    expect(third).toMatchObject({ ok: true, code: "ok_no_oauth_mcp" });

    // Server with oauth object but missing auth: "oauth" stays green on first boot too.
    cfg = {
      plugins: defaultPlugins,
      mcp: {
        servers: {
          oauthNoAuthMode: { url: "https://g.example/mcp", oauth: { clientId: "c1" } },
        },
      },
    };
    const fourth = await smoke.runNow({ trigger: "cold_boot_ready" });
    expect(fourth).toMatchObject({ ok: true, code: "ok_no_oauth_mcp" });
  });

  it("emits watchdog events only on boot/restart, failures, and failure -> ok transitions (not repeated healthy periodic ticks)", async () => {
    const dir = makeTempDir();
    tempDirs.push(dir);
    let mode = "ok";
    const srv = await listenServer((req, res) => {
      if (mode === "502") {
        res.writeHead(502, { "content-type": "text/html" });
        res.end("<html>Bad Gateway</html>");
        return;
      }
      healthyHandler()(req, res);
    });
    servers.push(srv.server);

    const events = [];
    const smoke = createOauthCallbackSmoke({
      openclawDir: dir,
      readOpenclawConfig: () => ({
        mcp: { servers: { gbrain: { url: "https://g.example/mcp", auth: "oauth" } } },
      }),
      getFrontDoorBaseUrl: () => srv.baseUrl,
      insertEvent: (e) => events.push(e),
      periodicIntervalMs: 0,
    });

    // 1. Initial boot -> records 1 event.
    await smoke.onGatewayReady({ generation: 1 });
    expect(events).toHaveLength(1);
    expect(events[0].status).toBe("ok");

    // 2. Repeated healthy periodic ticks -> ZERO additional watchdog events!
    await smoke.runNow({ trigger: "post_ready_periodic", generation: 1 });
    await smoke.runNow({ trigger: "post_ready_periodic", generation: 1 });
    await smoke.runNow({ trigger: "post_ready_periodic", generation: 1 });
    expect(events).toHaveLength(1);

    // 3. Failure start on periodic tick -> records failure event once.
    mode = "502";
    await smoke.runNow({ trigger: "post_ready_periodic", generation: 1 });
    expect(events).toHaveLength(2);
    expect(events[1].status).toBe("failed");

    // 3b. Continuing unchanged failure on periodic ticks -> ZERO extra watchdog events!
    await smoke.runNow({ trigger: "post_ready_periodic", generation: 1 });
    await smoke.runNow({ trigger: "post_ready_periodic", generation: 1 });
    expect(events).toHaveLength(2);

    // 4. Recovery on periodic tick -> records recovery event.
    mode = "ok";
    await smoke.runNow({ trigger: "post_ready_periodic", generation: 1 });
    expect(events).toHaveLength(3);
    expect(events[2].status).toBe("ok");

    // 5. Subsequent healthy periodic ticks stay silent again.
    await smoke.runNow({ trigger: "post_ready_periodic", generation: 1 });
    expect(events).toHaveLength(3);
  });

  it("allocates distinct persisted episode outbox IDs across recurring outages and deduplicates warm restart by generation", async () => {
    const dir = makeTempDir();
    tempDirs.push(dir);
    let mode = "502";
    const srv = await listenServer((req, res) => {
      if (mode === "502") {
        res.writeHead(502, { "content-type": "text/html" });
        res.end("<html>Bad Gateway</html>");
        return;
      }
      healthyHandler()(req, res);
    });
    servers.push(srv.server);

    const outboxDeliveredIds = new Set();
    const alerts = [];
    let readyCalls = 0;
    const smoke = createOauthCallbackSmoke({
      openclawDir: dir,
      readOpenclawConfig: () => ({
        mcp: { servers: { gbrain: { url: "https://g.example/mcp", auth: "oauth" } } },
      }),
      getFrontDoorBaseUrl: () => srv.baseUrl,
      resolveReadyzUrl: () => "http://127.0.0.1:1/readyz",
      probeReadiness: async () => {
        readyCalls += 1;
        return readyCalls >= 2 ? { ok: true, kind: "ready" } : { ok: false, kind: "starting" };
      },
      readyPollMs: 10,
      periodicIntervalMs: 0,
      notify: async (message, meta) => {
        if (outboxDeliveredIds.has(meta.id)) return { ok: true, skipped: true };
        outboxDeliveredIds.add(meta.id);
        alerts.push({ message, meta });
        return { ok: true };
      },
    });

    // Episode 1 fail on warm restart (waits for /readyz)
    const r1 = await smoke.onGatewayLaunch({ generation: 2 });
    expect(r1).toMatchObject({ ok: false, alerted: true });
    expect(readyCalls).toBe(2);
    // Duplicate launch for same generation is ignored
    expect(smoke.onGatewayLaunch({ generation: 2 })).toBeNull();

    // Episode 1 recover (no public origin configured -> honestly names Scope: loopback)
    mode = "ok";
    const r2 = await smoke.onGatewayLaunch({ generation: 3 });
    expect(r2).toMatchObject({ ok: true, recovered: true });
    expect(alerts[1].message).toContain("Scope: `loopback`");

    // Episode 2 recurring same failure (502) gets fresh episode id e2!
    mode = "502";
    const r3 = await smoke.onGatewayLaunch({ generation: 4 });
    expect(r3).toMatchObject({ ok: false, alerted: true });
    expect(alerts.map((a) => a.meta.id)).toEqual([
      "oauth-callback-smoke-fail-e1-loopback-callback-gateway_unavailable-502",
      "oauth-callback-smoke-ok-e1",
      "oauth-callback-smoke-fail-e2-loopback-callback-gateway_unavailable-502",
    ]);

    const persisted = JSON.parse(
      fs.readFileSync(path.join(dir, ".alphaclaw", kStateFileName), "utf8"),
    );
    expect(persisted.episodeSeq).toBe(2);
    expect(persisted.activeEpisodeId).toBe(2);
  });

  it("caps response body reads at 64 KB and times out hung routes cleanly", async () => {
    const dir = makeTempDir();
    tempDirs.push(dir);
    let mode = "huge";
    const srv = await listenServer((req, res) => {
      if (mode === "huge") {
        res.writeHead(404, kExpiredHeaders);
        res.end("x".repeat(256 * 1024));
        return;
      }
      // hung
    });
    servers.push(srv.server);

    const smoke = createOauthCallbackSmoke({
      openclawDir: dir,
      readOpenclawConfig: () => ({
        mcp: { servers: { gbrain: { url: "https://g.example/mcp", auth: "oauth" } } },
      }),
      getFrontDoorBaseUrl: () => srv.baseUrl,
      timeoutMs: 120,
      periodicIntervalMs: 0,
    });

    const huge = await smoke.runNow({ trigger: "manual" });
    expect(huge).toMatchObject({ ok: false, code: "wrong_html" });

    mode = "hang";
    const hung = await smoke.runNow({ trigger: "manual" });
    expect(hung).toMatchObject({ ok: false, code: "timeout" });
    smoke.stop();
  });

  it("wires a single setGatewayLaunchHandler in lib/server.js and keeps lib/server/fix-probes/ socket-free", () => {
    const serverSrc = fs.readFileSync(
      path.join(__dirname, "../../lib/server.js"),
      "utf8",
    );
    const launchRegistrations = serverSrc.match(/setGatewayLaunchHandler\(/g) || [];
    expect(launchRegistrations).toHaveLength(1);
    expect(serverSrc).toContain("oauthCallbackSmoke.onGatewayLaunch");

    const fixProbesDir = path.join(__dirname, "../../lib/server/fix-probes");
    for (const file of fs.readdirSync(fixProbesDir).filter((f) => f.endsWith(".js"))) {
      const src = fs.readFileSync(path.join(fixProbesDir, file), "utf8");
      expect(src).not.toContain("oauth-callback-smoke");
      expect(src).not.toMatch(/\b(?:fetch\(|http\.request|https\.request|net\.connect)\b/);
    }
  });
});
