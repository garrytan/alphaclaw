const express = require("express");
const http = require("http");
const zlib = require("zlib");
const { EventEmitter } = require("events");
const httpProxy = require("http-proxy-3");
const request = require("supertest");

const { createLoginThrottle } = require("../../lib/server/login-throttle");
const {
  createIsProxiedPath,
  registerProxyRoutes,
  __testing,
} = require("../../lib/server/routes/proxy");

const listen = (server) =>
  new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve(server.address().port);
    });
  });

const close = (server) =>
  new Promise((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  });

const createApp = ({
  gatewayUrl,
  gatewayToken = "gateway-token",
  openAiJsonLimit = "50mb",
  globalJsonLimit = "5mb",
  openAiCompatApiEnabled = true,
  openAiCompatApiThrottle = null,
  trustedProxyGateway = false,
  openAiCompatProxyIdleTimeoutMs,
}) => {
  const app = express();
  const openAiParser = express.json({ limit: openAiJsonLimit });
  app.use("/v1", (req, res, next) => {
    if (!openAiCompatApiEnabled) {
      return res.status(404).json({ error: "Not found" });
    }
    return openAiParser(req, res, next);
  });
  app.use(express.json({ limit: globalJsonLimit }));
  registerProxyRoutes({
    app,
    proxy: {
      web: vi.fn((_req, res) => res.status(502).json({ error: "Unexpected proxy" })),
    },
    getGatewayUrl: () => gatewayUrl,
    getGatewayToken: () => gatewayToken,
    isOpenAiCompatApiEnabled: () => openAiCompatApiEnabled,
    openAiCompatApiThrottle,
    SETUP_API_PREFIXES: [],
    requireAuth: (_req, _res, next) => next(),
    oauthCallbackMiddleware: (_req, res) => res.status(204).end(),
    webhookMiddleware: (_req, res) => res.status(204).end(),
    isTrustedProxyGateway: () => trustedProxyGateway,
    ...(openAiCompatProxyIdleTimeoutMs !== undefined
      ? { openAiCompatProxyIdleTimeoutMs }
      : {}),
  });
  return app;
};

const createApiAuthThrottle = ({
  clientKey = "test-client",
  maxAttempts = 2,
} = {}) => ({
  ...createLoginThrottle({
    scope: `test-openai-api-${clientKey}`,
    windowMs: 60_000,
    maxAttempts,
    baseLockMs: 60_000,
    maxLockMs: 60_000,
    globalWindowMs: 60_000,
    globalMaxAttempts: 100,
    globalBaseLockMs: 60_000,
    globalMaxLockMs: 60_000,
    stateTtlMs: 180_000,
  }),
  getClientKey: () => clientKey,
});

describe("server/routes/proxy OpenAI compatibility", () => {
  let upstream;

  afterEach(async () => {
    if (upstream) {
      await close(upstream);
      upstream = null;
    }
  });

  it("requires bearer auth before proxying /v1 requests", async () => {
    let upstreamCalls = 0;
    upstream = http.createServer((_req, res) => {
      upstreamCalls += 1;
      res.statusCode = 200;
      res.end("{}");
    });
    const port = await listen(upstream);
    const app = createApp({ gatewayUrl: `http://127.0.0.1:${port}` });

    const res = await request(app).post("/v1/chat/completions").send({
      model: "openclaw/default",
      stream: true,
    });

    expect(res.status).toBe(401);
    expect(res.body).toEqual({ error: "Unauthorized" });
    expect(upstreamCalls).toBe(0);
  });

  it("rejects bearer tokens that do not match the configured gateway token", async () => {
    let upstreamCalls = 0;
    upstream = http.createServer((_req, res) => {
      upstreamCalls += 1;
      res.statusCode = 200;
      res.end("{}");
    });
    const port = await listen(upstream);
    const app = createApp({ gatewayUrl: `http://127.0.0.1:${port}` });

    const res = await request(app)
      .post("/v1/chat/completions")
      .set("Authorization", "Bearer wrong-token")
      .send({
        model: "openclaw/default",
        stream: true,
      });

    expect(res.status).toBe(401);
    expect(res.body).toEqual({ error: "Unauthorized" });
    expect(upstreamCalls).toBe(0);
  });

  it("rate limits repeated /v1 bearer auth failures", async () => {
    let upstreamCalls = 0;
    upstream = http.createServer((_req, res) => {
      upstreamCalls += 1;
      res.statusCode = 200;
      res.end("{}");
    });
    const port = await listen(upstream);
    const app = createApp({
      gatewayUrl: `http://127.0.0.1:${port}`,
      openAiCompatApiThrottle: createApiAuthThrottle(),
    });

    const first = await request(app)
      .post("/v1/chat/completions")
      .set("Authorization", "Bearer wrong-token")
      .send({ model: "openclaw/default", stream: true });
    const second = await request(app)
      .post("/v1/chat/completions")
      .set("Authorization", "Bearer still-wrong")
      .send({ model: "openclaw/default", stream: true });

    expect(first.status).toBe(401);
    expect(second.status).toBe(429);
    expect(second.headers["retry-after"]).toBeDefined();
    expect(second.body).toEqual(
      expect.objectContaining({
        error: "Too many attempts. Try again shortly.",
        retryAfterSec: expect.any(Number),
      }),
    );
    expect(upstreamCalls).toBe(0);
  });

  it("refuses wrong-length and same-length wrong bearers without reaching the gateway", async () => {
    let upstreamCalls = 0;
    upstream = http.createServer((_req, res) => {
      upstreamCalls += 1;
      res.statusCode = 200;
      res.end("{}");
    });
    const port = await listen(upstream);
    const app = createApp({ gatewayUrl: `http://127.0.0.1:${port}` });

    for (const bearer of ["gateway", "gateway-token-extra", "gateway-tokem"]) {
      const res = await request(app)
        .post("/v1/chat/completions")
        .set("Authorization", `Bearer ${bearer}`)
        .send({ model: "openclaw/default", stream: true });
      expect(res.status, bearer).toBe(401);
      expect(res.body).toEqual({ error: "Unauthorized" });
    }
    expect(upstreamCalls).toBe(0);
  });

  it("rejects /v1 requests when no gateway token is configured", async () => {
    let upstreamCalls = 0;
    upstream = http.createServer((_req, res) => {
      upstreamCalls += 1;
      res.statusCode = 200;
      res.end("{}");
    });
    const port = await listen(upstream);
    const app = createApp({
      gatewayUrl: `http://127.0.0.1:${port}`,
      gatewayToken: "",
    });

    const res = await request(app)
      .post("/v1/chat/completions")
      .set("Authorization", "Bearer gateway-token")
      .send({
        model: "openclaw/default",
        stream: true,
      });

    expect(res.status).toBe(401);
    expect(res.body).toEqual({ error: "Unauthorized" });
    expect(upstreamCalls).toBe(0);
  });

  it("returns 404 for /v1 requests when the API feature is disabled", async () => {
    let upstreamCalls = 0;
    upstream = http.createServer((_req, res) => {
      upstreamCalls += 1;
      res.statusCode = 200;
      res.end("{}");
    });
    const port = await listen(upstream);
    const app = createApp({
      gatewayUrl: `http://127.0.0.1:${port}`,
      openAiCompatApiEnabled: false,
    });

    const res = await request(app)
      .post("/v1/chat/completions")
      .set("Authorization", "Bearer gateway-token")
      .send({
        model: "openclaw/default",
        stream: true,
      });

    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: "Not found" });
    expect(upstreamCalls).toBe(0);
  });

  it("forwards /v1 chat requests with parsed JSON bodies and streams gateway responses", async () => {
    const seen = {};
    upstream = http.createServer((req, res) => {
      const chunks = [];
      req.on("data", (chunk) => chunks.push(chunk));
      req.on("end", () => {
        seen.method = req.method;
        seen.url = req.url;
        seen.authorization = req.headers.authorization;
        seen.cookie = req.headers.cookie;
        seen.contentType = req.headers["content-type"];
        seen.body = Buffer.concat(chunks).toString("utf8");
        res.writeHead(200, {
          "keep-alive": "timeout=5",
          "proxy-authenticate": "Basic realm=test",
          "content-type": "text/event-stream",
          upgrade: "websocket",
        });
        res.write('data: {"choices":[{"delta":{"content":"ok"}}]}\n\n');
        res.end("data: [DONE]\n\n");
      });
    });
    const port = await listen(upstream);
    const app = createApp({ gatewayUrl: `http://127.0.0.1:${port}` });

    const res = await request(app)
      .post("/v1/chat/completions?trace=1")
      .set("Authorization", "Bearer gateway-token")
      .set("Cookie", "setup_token=private")
      .send({
        model: "openclaw/default",
        stream: true,
      });

    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toContain("text/event-stream");
    expect(res.headers["proxy-authenticate"]).toBeUndefined();
    expect(res.headers.upgrade).toBeUndefined();
    expect(res.text).toContain("data: [DONE]");
    expect(seen).toEqual({
      method: "POST",
      url: "/v1/chat/completions?trace=1",
      authorization: "Bearer gateway-token",
      cookie: undefined,
      contentType: expect.stringContaining("application/json"),
      body: JSON.stringify({
        model: "openclaw/default",
        stream: true,
      }),
    });
  });

  it("uses the /v1 JSON parser limit before the smaller global JSON limit", async () => {
    const seen = {};
    upstream = http.createServer((req, res) => {
      const chunks = [];
      req.on("data", (chunk) => chunks.push(chunk));
      req.on("end", () => {
        seen.bodyLength = Buffer.concat(chunks).length;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      });
    });
    const port = await listen(upstream);
    const app = createApp({
      gatewayUrl: `http://127.0.0.1:${port}`,
      openAiJsonLimit: "10kb",
      globalJsonLimit: "1kb",
    });
    const payload = {
      model: "openclaw/default",
      messages: [{ role: "user", content: "x".repeat(2048) }],
    };

    const res = await request(app)
      .post("/v1/chat/completions")
      .set("Authorization", "Bearer gateway-token")
      .send(payload);

    expect(res.status).toBe(200);
    expect(seen.bodyLength).toBe(Buffer.byteLength(JSON.stringify(payload)));
  });

  describe("createGatewayProxyHeaders (unit)", () => {
    const { __testing } = require("../../lib/server/routes/proxy");
    const { createGatewayProxyHeaders } = __testing;

    it("strips Content-Encoding because Express has already inflated the body", () => {
      const headers = createGatewayProxyHeaders({
        reqHeaders: {
          host: "alphaclaw.example.com",
          "content-type": "application/json",
          "content-encoding": "gzip",
          "content-length": "1234",
          authorization: "Bearer abc",
        },
        bodyBuffer: Buffer.from(JSON.stringify({ model: "openclaw/default" })),
      });
      expect(headers["content-encoding"]).toBeUndefined();
      expect(headers["content-length"]).toBe(String(
        Buffer.from(JSON.stringify({ model: "openclaw/default" })).length,
      ));
      expect(headers.authorization).toBe("Bearer abc");
    });

    it("sets X-Forwarded-For to the resolved client address alone, and only when there is one", () => {
      const reqHeaders = { "x-forwarded-for": "198.51.100.1, 10.0.0.2", "x-real-ip": "198.51.100.1" };
      const remote = createGatewayProxyHeaders({ reqHeaders, bodyBuffer: Buffer.alloc(0), clientAddress: "203.0.113.5" });
      expect(remote["x-forwarded-for"]).toBe("203.0.113.5");
      expect(remote["x-real-ip"]).toBeUndefined();
      const local = createGatewayProxyHeaders({ reqHeaders, bodyBuffer: Buffer.alloc(0) });
      expect(local["x-forwarded-for"]).toBeUndefined();
    });

    it("strips hop-by-hop request headers", () => {
      const headers = createGatewayProxyHeaders({
        reqHeaders: {
          host: "alphaclaw.example.com",
          connection: "keep-alive",
          "transfer-encoding": "chunked",
          cookie: "setup_token=leak",
          "content-type": "application/json",
          authorization: "Bearer abc",
        },
        bodyBuffer: Buffer.from("{}"),
      });
      expect(headers.host).toBeUndefined();
      expect(headers.connection).toBeUndefined();
      expect(headers["transfer-encoding"]).toBeUndefined();
      expect(headers.cookie).toBeUndefined();
    });

    it("defaults missing Content-Type to application/json when body present", () => {
      const headers = createGatewayProxyHeaders({
        reqHeaders: { authorization: "Bearer abc" },
        bodyBuffer: Buffer.from('{"x":1}'),
      });
      expect(headers["content-type"]).toBe("application/json");
    });

    it("does not set Content-Type when body is empty", () => {
      const headers = createGatewayProxyHeaders({
        reqHeaders: { authorization: "Bearer abc" },
        bodyBuffer: Buffer.alloc(0),
      });
      expect(headers["content-type"]).toBeUndefined();
      expect(headers["content-length"]).toBeUndefined();
    });
  });

  it("strips Set-Cookie from upstream responses", async () => {
    upstream = http.createServer((_req, res) => {
      res.writeHead(200, {
        "content-type": "application/json",
        "set-cookie": "session=leaked-from-gateway; Path=/",
      });
      res.end(JSON.stringify({ ok: true }));
    });
    const port = await listen(upstream);
    const app = createApp({ gatewayUrl: `http://127.0.0.1:${port}` });

    const res = await request(app)
      .post("/v1/chat/completions")
      .set("Authorization", "Bearer gateway-token")
      .send({ model: "openclaw/default", messages: [{ role: "user", content: "hi" }] });

    expect(res.status).toBe(200);
    expect(res.headers["set-cookie"]).toBeUndefined();
  });

  it("forwards OpenAI-compatible model list paths", async () => {
    const seenUrls = [];
    upstream = http.createServer((req, res) => {
      seenUrls.push(req.url);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [] }));
    });
    const port = await listen(upstream);
    const app = createApp({ gatewayUrl: `http://127.0.0.1:${port}` });

    const res = await request(app)
      .get("/v1/models/openclaw%2Fdefault")
      .set("Authorization", "Bearer gateway-token");

    expect(res.status).toBe(200);
    expect(seenUrls).toEqual(["/v1/models/openclaw%2Fdefault"]);
  });

  it.each(["/v1/models/%2e%2e", "/v1/models/%2E.", "/v1/models/..%5Chooks"])(
    "404s the traversal target %s with a valid bearer and never forwards it",
    async (target) => {
      let upstreamCalls = 0;
      upstream = http.createServer((_req, res) => {
        upstreamCalls += 1;
        res.end("{}");
      });
      const port = await listen(upstream);
      const appServer = http.createServer(createApp({ gatewayUrl: `http://127.0.0.1:${port}` }));
      const appPort = await listen(appServer);

      // A raw request-target: supertest resolves the URL first and would
      // collapse the dot segments before AlphaClaw ever saw them.
      const res = await new Promise((resolve, reject) => {
        const req = http.request(
          { host: "127.0.0.1", port: appPort, path: target, headers: { authorization: "Bearer gateway-token" } },
          (response) => {
            let body = "";
            response.on("data", (chunk) => (body += chunk));
            response.on("end", () => resolve({ status: response.statusCode, body }));
          },
        );
        req.on("error", reject);
        req.end();
      });
      await close(appServer);

      expect(res.status).toBe(404);
      expect(JSON.parse(res.body)).toEqual({ error: "Not found" });
      expect(upstreamCalls).toBe(0);
    },
  );

  it("presents a /v1 client that is not on this host to the gateway as remote, and leaves a local one local", async () => {
    const seen = [];
    upstream = http.createServer((req, res) => {
      seen.push(req.headers);
      res.end("{}");
    });
    const port = await listen(upstream);
    const app = createApp({ gatewayUrl: `http://127.0.0.1:${port}` });
    const send = (headers = {}) =>
      request(app).post("/v1/chat/completions").set("Authorization", "Bearer gateway-token").set(headers).send({ model: "openclaw/default" });

    expect((await send({ "x-forwarded-for": "203.0.113.9", "x-real-ip": "203.0.113.9", forwarded: "for=203.0.113.9" })).status).toBe(200);
    expect((await send()).status).toBe(200);

    expect(seen[0]["x-forwarded-for"]).toBe("203.0.113.9");
    expect(seen[0]["x-real-ip"]).toBeUndefined();
    expect(seen[0].forwarded).toBeUndefined();
    expect(seen[1]["x-forwarded-for"]).toBeUndefined();
  });

  it("keeps a /v1 forward local on a trusted-proxy gateway, whose password fallback takes only local requests", async () => {
    const seen = [];
    upstream = http.createServer((req, res) => {
      seen.push(req.headers);
      res.end("{}");
    });
    const port = await listen(upstream);
    const app = createApp({ gatewayUrl: `http://127.0.0.1:${port}`, trustedProxyGateway: true });

    const res = await request(app)
      .post("/v1/chat/completions")
      .set("Authorization", "Bearer gateway-token")
      .set("x-forwarded-for", "203.0.113.9")
      .send({ model: "openclaw/default" });

    expect(res.status).toBe(200);
    expect(seen[0]["x-forwarded-for"]).toBeUndefined();
  });
});

describe("server/routes/proxy createIsProxiedPath", () => {
  const isProxied = createIsProxiedPath(["/api/status", "/api/setup"]);
  const req = (path) => ({ path });

  it("proxies /openclaw, /openclaw/*, /assets/*, and non-setup /api/*", () => {
    expect(isProxied(req("/openclaw"))).toBe(true);
    // Trailing-slash form: Express matches "/openclaw" for both, so the JSON
    // parser must skip it like every other proxied path.
    expect(isProxied(req("/openclaw/"))).toBe(true);
    expect(isProxied(req("/openclaw/session"))).toBe(true);
    expect(isProxied(req("/assets/app.js"))).toBe(true);
    expect(isProxied(req("/api/foo"))).toBe(true);
    expect(isProxied(req("/api/agents/main"))).toBe(true);
  });

  it("excludes setup API prefixes from proxying (segment-aware)", () => {
    expect(isProxied(req("/api/status"))).toBe(false);
    expect(isProxied(req("/api/setup/env"))).toBe(false);
    // Matching is segment-aware: a path merely sharing a prefix's first
    // characters is NOT a local route and still proxies unparsed.
    expect(isProxied(req("/api/statusish"))).toBe(true);
    expect(isProxied(req("/api/stat"))).toBe(true);
  });

  it("treats local-only API namespaces as non-proxied", () => {
    // kLocalOnlyApiPrefixes: locally-registered routes that need parsed
    // bodies even though they are not in SETUP_API_PREFIXES.
    expect(isProxied(req("/api/doctor"))).toBe(false);
    expect(isProxied(req("/api/doctor/report"))).toBe(false);
    expect(isProxied(req("/api/gateway-status"))).toBe(false);
    expect(isProxied(req("/api/events/stream"))).toBe(false);
    // Segment-aware here too.
    expect(isProxied(req("/api/doctors"))).toBe(true);
  });

  it("matches /api paths in any case, as Express routing and isLocalApiPath do", () => {
    expect(isProxied(req("/API/foo"))).toBe(true);
    expect(isProxied(req("/Api/Status"))).toBe(false);
    expect(isProxied(req("/API/DOCTOR/report"))).toBe(false);
    expect(isProxied(req("/API/setup/env"))).toBe(false);
  });

  it("never proxies /v1 compat paths — their proxy needs the JSON parser", () => {
    expect(isProxied(req("/v1/chat/completions"))).toBe(false);
    expect(isProxied(req("/v1/models"))).toBe(false);
    expect(isProxied(req("/v1/responses"))).toBe(false);
  });

  it("does not proxy unrelated or prefix-lookalike paths", () => {
    expect(isProxied(req("/"))).toBe(false);
    expect(isProxied(req("/openclawx"))).toBe(false);
    expect(isProxied(req("/assets"))).toBe(false);
    expect(isProxied(req("/api/"))).toBe(false);
    expect(isProxied(req("/apifoo"))).toBe(false);
    expect(isProxied(req(""))).toBe(false);
    expect(isProxied({})).toBe(false);
  });
});

// The proxy error handler from lib/server.js (proxy.on("error", ...)):
// `res` may be a ServerResponse, an already-flushed ServerResponse, or a raw
// net.Socket from a failed WS upgrade. Replicated verbatim so its behavior is
// unit-testable without booting the whole server.
const createServerJsProxyErrorHandler = () => (err, req, res) => {
  if (!res) return;
  if (typeof res.writeHead !== "function") {
    try {
      res.destroy();
    } catch {}
    return;
  }
  if (res.headersSent || res.writableEnded) {
    try {
      res.destroy();
    } catch {}
    return;
  }
  const status =
    err?.code === "ETIMEDOUT" || req?.__gatewayTimedOut ? 504 : 502;
  try {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        error: status === 504 ? "Gateway timed out" : "Gateway unavailable",
      }),
    );
  } catch {
    try {
      res.destroy();
    } catch {}
  }
};

describe("server/routes/proxy gateway passthrough body handling", () => {
  let upstream;
  let appServer;
  let proxy;

  // Same wiring as lib/server.js: the /v1 parser, then a global JSON parser
  // that SKIPS proxied paths (their raw stream is piped to the gateway), then
  // the proxy routes with a real http-proxy instance.
  const createWiredApp = ({ gatewayUrl, setupApiPrefixes = [], trustedBrowserOrigin = "" }) => {
    const app = express();
    proxy = httpProxy.createProxyServer({
      target: gatewayUrl,
      changeOrigin: true,
      proxyTimeout: 30000,
    });
    proxy.on("error", createServerJsProxyErrorHandler());
    const openAiParser = express.json({ limit: "50mb" });
    app.use("/v1", (req, res, next) => openAiParser(req, res, next));
    const isProxiedPath = createIsProxiedPath(setupApiPrefixes);
    const localJsonParser = express.json({ limit: "5mb" });
    app.use((req, res, next) => {
      if (isProxiedPath(req)) return next();
      return localJsonParser(req, res, next);
    });
    registerProxyRoutes({
      app,
      proxy,
      getGatewayUrl: () => gatewayUrl,
      getGatewayToken: () => "gateway-token",
      isOpenAiCompatApiEnabled: () => true,
      openAiCompatApiThrottle: null,
      SETUP_API_PREFIXES: setupApiPrefixes,
      requireAuth: (_req, _res, next) => next(),
      oauthCallbackMiddleware: (_req, res) => res.status(204).end(),
      webhookMiddleware: (_req, res) => res.status(204).end(),
      getTrustedBrowserOrigin: () => trustedBrowserOrigin,
    });
    return app;
  };

  const createEchoGateway = () => {
    const seen = { requests: 0 };
    const server = http.createServer((req, res) => {
      seen.requests += 1;
      const chunks = [];
      req.on("data", (chunk) => chunks.push(chunk));
      req.on("end", () => {
        const body = Buffer.concat(chunks);
        seen.url = req.url;
        seen.contentLength = req.headers["content-length"];
        seen.receivedBytes = body.length;
        seen.bodyText = body.toString("utf8");
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, receivedBytes: body.length }));
      });
    });
    return { server, seen };
  };

  afterEach(async () => {
    if (proxy) {
      proxy.close();
      proxy = null;
    }
    if (upstream) {
      await close(upstream);
      upstream = null;
    }
    if (appServer) {
      await close(appServer);
      appServer = null;
    }
  });

  it("delivers a proxied JSON POST to the gateway with intact body and content-length", async () => {
    const gateway = createEchoGateway();
    upstream = gateway.server;
    const port = await listen(upstream);
    const app = createWiredApp({ gatewayUrl: `http://127.0.0.1:${port}` });
    const payload = JSON.stringify({ hello: "world", nested: { n: 42 } });

    const res = await request(app)
      .post("/api/foo")
      .set("Content-Type", "application/json")
      .send(payload);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      ok: true,
      receivedBytes: Buffer.byteLength(payload),
    });
    expect(gateway.seen.url).toBe("/api/foo");
    expect(gateway.seen.bodyText).toBe(payload);
    expect(gateway.seen.contentLength).toBe(String(Buffer.byteLength(payload)));
  });

  it("presents a same-origin Control UI request with the canonical allowlisted origin; a cross-origin one untouched", async () => {
    const seenOrigins = [];
    upstream = http.createServer((req, res) => {
      seenOrigins.push({ origin: req.headers.origin, host: req.headers.host });
      req.resume();
      req.on("end", () => res.end("{}"));
    });
    const port = await listen(upstream);
    const gatewayUrl = `http://127.0.0.1:${port}`;
    const app = createWiredApp({ gatewayUrl, trustedBrowserOrigin: "https://myclaw.up.railway.app/" });

    await request(app)
      .post("/openclaw/api/thing")
      .set("Host", "claw.example.com")
      .set("Origin", "https://claw.example.com")
      .send("{}");
    await request(app)
      .post("/openclaw/api/thing")
      .set("Host", "claw.example.com")
      .set("Origin", "https://evil.example")
      .send("{}");

    expect(seenOrigins).toEqual([
      { origin: "https://myclaw.up.railway.app", host: `127.0.0.1:${port}` },
      { origin: "https://evil.example", host: `127.0.0.1:${port}` },
    ]);
  });

  it("passes >5MB JSON bodies through untouched (global parser limit skipped)", async () => {
    const gateway = createEchoGateway();
    upstream = gateway.server;
    const port = await listen(upstream);
    const app = createWiredApp({ gatewayUrl: `http://127.0.0.1:${port}` });
    // Bigger than the 5mb global express.json limit: a parsed path would 413.
    const payload = JSON.stringify({ blob: "x".repeat(6 * 1024 * 1024) });

    const res = await request(app)
      .post("/api/big-import")
      .set("Content-Type", "application/json")
      .send(payload);

    expect(res.status).toBe(200);
    expect(gateway.seen.receivedBytes).toBe(Buffer.byteLength(payload));
    expect(gateway.seen.bodyText.length).toBe(payload.length);
    expect(gateway.seen.bodyText.startsWith('{"blob":"xxx')).toBe(true);
  });

  it("rejects a declared Content-Length above 50MB with 413 before the gateway sees it", async () => {
    const gateway = createEchoGateway();
    upstream = gateway.server;
    const gatewayPort = await listen(upstream);
    const app = createWiredApp({
      gatewayUrl: `http://127.0.0.1:${gatewayPort}`,
    });
    appServer = http.createServer(app);
    const appPort = await listen(appServer);

    const result = await new Promise((resolve, reject) => {
      const clientReq = http.request(
        {
          host: "127.0.0.1",
          port: appPort,
          path: "/api/foo",
          method: "POST",
          headers: {
            "content-type": "application/json",
            "content-length": String(51 * 1024 * 1024),
          },
        },
        (response) => {
          const chunks = [];
          response.on("data", (chunk) => chunks.push(chunk));
          response.on("end", () => {
            resolve({
              status: response.statusCode,
              body: Buffer.concat(chunks).toString("utf8"),
            });
            clientReq.destroy();
          });
        },
      );
      clientReq.on("error", reject);
      // Send only the headers: the server must reject on Content-Length alone
      // without waiting for (or receiving) 51MB of body.
      clientReq.flushHeaders();
    });

    expect(result.status).toBe(413);
    expect(JSON.parse(result.body)).toEqual({ error: "Request body too large" });
    expect(gateway.seen.requests).toBe(0);
  });

  describe("enforceProxiedBodyLimit (unit)", () => {
    const { enforceProxiedBodyLimit } = __testing;

    const createFakeReq = (headers = {}) => {
      const req = new EventEmitter();
      req.headers = headers;
      req.destroy = vi.fn();
      return req;
    };

    const createFakeRes = () => {
      const res = new EventEmitter();
      res.headersSent = false;
      res.status = vi.fn(() => res);
      res.json = vi.fn(() => res);
      return res;
    };

    it("413s immediately when the declared Content-Length exceeds the cap", () => {
      const req = createFakeReq({ "content-length": "11" });
      const res = createFakeRes();

      expect(enforceProxiedBodyLimit(req, res, 10)).toBe(false);
      expect(res.status).toHaveBeenCalledWith(413);
      expect(res.json).toHaveBeenCalledWith({ error: "Request body too large" });
      expect(req.destroy).not.toHaveBeenCalled();
    });

    it("413s and destroys a chunked request once streamed bytes pass the cap", () => {
      // No Content-Length header — chunked encoding bypasses the header check,
      // so the streamed byte count is the enforcement point.
      const req = createFakeReq({});
      const res = createFakeRes();

      expect(enforceProxiedBodyLimit(req, res, 10)).toBe(true);

      req.emit("data", Buffer.alloc(8));
      expect(res.status).not.toHaveBeenCalled();
      expect(req.destroy).not.toHaveBeenCalled();

      req.emit("data", Buffer.alloc(8)); // 16 > 10
      expect(res.status).toHaveBeenCalledWith(413);
      expect(res.json).toHaveBeenCalledWith({ error: "Request body too large" });
      // The request socket is torn down only AFTER the 413 flushes — an
      // immediate destroy would turn the response into a connection reset.
      expect(req.destroy).not.toHaveBeenCalled();
      res.emit("finish");
      expect(req.destroy).toHaveBeenCalledTimes(1);

      // The data listener was removed: further chunks cannot double-respond.
      req.emit("data", Buffer.alloc(64));
      expect(res.status).toHaveBeenCalledTimes(1);
      expect(req.destroy).toHaveBeenCalledTimes(1);
    });

    it("still destroys past the cap without re-sending when headers already went out", () => {
      const req = createFakeReq({});
      const res = createFakeRes();
      res.headersSent = true;

      expect(enforceProxiedBodyLimit(req, res, 10)).toBe(true);
      req.emit("data", Buffer.alloc(16));

      expect(res.status).not.toHaveBeenCalled();
      expect(req.destroy).toHaveBeenCalledTimes(1);
    });

    it("permits bodies at or under the cap", () => {
      const req = createFakeReq({ "content-length": "10" });
      const res = createFakeRes();

      expect(enforceProxiedBodyLimit(req, res, 10)).toBe(true);
      req.emit("data", Buffer.alloc(10));

      expect(res.status).not.toHaveBeenCalled();
      expect(req.destroy).not.toHaveBeenCalled();
    });
  });

  describe("proxy error handler (server.js shape)", () => {
    it("answers 502 fast when the gateway is down", async () => {
      // Reserve an ephemeral port, then free it: guaranteed-dead gateway.
      const placeholder = http.createServer(() => {});
      const deadPort = await listen(placeholder);
      await close(placeholder);
      const app = createWiredApp({ gatewayUrl: `http://127.0.0.1:${deadPort}` });

      const startedAt = Date.now();
      const res = await request(app)
        .post("/api/foo")
        .set("Content-Type", "application/json")
        .send({ probe: true });

      expect(res.status).toBe(502);
      expect(res.body).toEqual({ error: "Gateway unavailable" });
      expect(Date.now() - startedAt).toBeLessThan(5000);
    });

    it("maps ETIMEDOUT to a 504 JSON response", () => {
      const handler = createServerJsProxyErrorHandler();
      const res = {
        headersSent: false,
        writableEnded: false,
        writeHead: vi.fn(),
        end: vi.fn(),
        destroy: vi.fn(),
      };

      const timeoutError = new Error("socket hang up");
      timeoutError.code = "ETIMEDOUT";
      handler(timeoutError, {}, res);

      expect(res.writeHead).toHaveBeenCalledWith(504, {
        "Content-Type": "application/json",
      });
      expect(res.end).toHaveBeenCalledWith(
        JSON.stringify({ error: "Gateway timed out" }),
      );
      expect(res.destroy).not.toHaveBeenCalled();
    });

    it("maps a proxyTimeout destroy (no error code) to 504 via the request marker", () => {
      // http-proxy-3's timeout handler destroys proxyReq with NO error, so
      // the handler sees a bare ECONNRESET-ish error — the __gatewayTimedOut
      // marker set by the proxyReq timeout listener is what preserves 504.
      const handler = createServerJsProxyErrorHandler();
      const res = {
        headersSent: false,
        writableEnded: false,
        writeHead: vi.fn(),
        end: vi.fn(),
        destroy: vi.fn(),
      };

      const resetError = new Error("socket hang up");
      resetError.code = "ECONNRESET";
      handler(resetError, { __gatewayTimedOut: true }, res);

      expect(res.writeHead).toHaveBeenCalledWith(504, {
        "Content-Type": "application/json",
      });
      expect(res.end).toHaveBeenCalledWith(
        JSON.stringify({ error: "Gateway timed out" }),
      );
    });

    it("destroys a socket-shaped res (failed WS upgrade) without throwing", () => {
      const handler = createServerJsProxyErrorHandler();
      const socket = { destroy: vi.fn() };

      expect(() =>
        handler(new Error("ECONNREFUSED"), {}, socket),
      ).not.toThrow();
      expect(socket.destroy).toHaveBeenCalledTimes(1);
    });

    it("destroys instead of writing when headers were already sent", () => {
      const handler = createServerJsProxyErrorHandler();
      const res = {
        headersSent: true,
        writableEnded: false,
        writeHead: vi.fn(),
        end: vi.fn(),
        destroy: vi.fn(),
      };

      handler(new Error("ECONNRESET"), {}, res);

      expect(res.writeHead).not.toHaveBeenCalled();
      expect(res.destroy).toHaveBeenCalledTimes(1);
    });

    it("is a no-op without a res and swallows destroy failures", () => {
      const handler = createServerJsProxyErrorHandler();

      expect(() => handler(new Error("boom"), {}, undefined)).not.toThrow();
      expect(() =>
        handler(new Error("boom"), {}, {
          destroy: () => {
            throw new Error("already gone");
          },
        }),
      ).not.toThrow();
    });
  });

  describe("/v1/* disconnect abort and idle timeout", () => {
    let upstream;
    let proxyServer;

    afterEach(async () => {
      if (proxyServer) {
        await close(proxyServer);
        proxyServer = null;
      }
      if (upstream) {
        await close(upstream);
        upstream = null;
      }
    });

    it("destroys the upstream /v1 request immediately when the client disconnects mid-stream", async () => {
      let upstreamClosedResolve;
      const upstreamClosed = new Promise((resolve) => {
        upstreamClosedResolve = resolve;
      });
      upstream = http.createServer((req, res) => {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write("data: hello\n\n");
        req.on("close", () => upstreamClosedResolve(true));
        res.on("close", () => upstreamClosedResolve(true));
      });
      const upstreamPort = await listen(upstream);
      const app = createApp({ gatewayUrl: `http://127.0.0.1:${upstreamPort}` });
      proxyServer = http.createServer(app);
      const proxyPort = await listen(proxyServer);

      await new Promise((resolve) => {
        const clientReq = http.request(
          {
            hostname: "127.0.0.1",
            port: proxyPort,
            path: "/v1/chat/completions",
            method: "POST",
            headers: {
              Authorization: "Bearer gateway-token",
              "Content-Type": "application/json",
            },
          },
          (clientRes) => {
            clientRes.once("data", () => {
              clientReq.destroy();
              resolve();
            });
          },
        );
        clientReq.on("error", () => {});
        clientReq.end(JSON.stringify({ model: "openclaw/default", stream: true }));
      });

      const closed = await Promise.race([
        upstreamClosed,
        new Promise((resolve) => setTimeout(() => resolve(false), 1500)),
      ]);
      expect(closed).toBe(true);
    });

    it("returns 504 when a hung /v1 upstream exceeds the idle timeout before sending headers", async () => {
      const openSockets = new Set();
      upstream = http.createServer((_req, res) => {
        openSockets.add(res.socket);
      });
      const upstreamPort = await listen(upstream);
      const app = createApp({
        gatewayUrl: `http://127.0.0.1:${upstreamPort}`,
        openAiCompatProxyIdleTimeoutMs: 80,
      });

      const res = await request(app)
        .post("/v1/chat/completions")
        .set("Authorization", "Bearer gateway-token")
        .send({ model: "openclaw/default" });

      expect(res.status).toBe(504);
      expect(res.body).toEqual({ error: "Gateway timed out" });
      for (const sock of openSockets) sock.destroy();
    });

    it("tears down a stalled /v1 stream after headers when the idle timeout elapses", async () => {
      const openSockets = new Set();
      upstream = http.createServer((_req, res) => {
        openSockets.add(res.socket);
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write("data: chunk-1\n\n");
      });
      const upstreamPort = await listen(upstream);
      const app = createApp({
        gatewayUrl: `http://127.0.0.1:${upstreamPort}`,
        openAiCompatProxyIdleTimeoutMs: 80,
      });
      proxyServer = http.createServer(app);
      const proxyPort = await listen(proxyServer);

      const outcome = await new Promise((resolve) => {
        let received = "";
        const clientReq = http.request(
          {
            hostname: "127.0.0.1",
            port: proxyPort,
            path: "/v1/chat/completions",
            method: "POST",
            headers: {
              Authorization: "Bearer gateway-token",
              "Content-Type": "application/json",
            },
          },
          (clientRes) => {
            clientRes.on("data", (chunk) => {
              received += chunk.toString("utf8");
            });
            clientRes.on("aborted", () => resolve({ closed: true, received }));
            clientRes.on("close", () => resolve({ closed: true, received }));
            clientRes.on("error", () => resolve({ closed: true, received }));
          },
        );
        clientReq.on("error", () => resolve({ closed: true, received }));
        clientReq.end(JSON.stringify({ model: "openclaw/default", stream: true }));
      });

      expect(outcome.closed).toBe(true);
      expect(outcome.received).toContain("data: chunk-1");
      for (const sock of openSockets) sock.destroy();
    });

    it("flushes streaming response headers immediately so a stalled headers-only upstream does not send 504 JSON under text/event-stream", async () => {
      const openSockets = new Set();
      upstream = http.createServer((_req, res) => {
        openSockets.add(res.socket);
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.flushHeaders();
      });
      const upstreamPort = await listen(upstream);
      const app = createApp({
        gatewayUrl: `http://127.0.0.1:${upstreamPort}`,
        openAiCompatProxyIdleTimeoutMs: 80,
      });
      proxyServer = http.createServer(app);
      const proxyPort = await listen(proxyServer);

      const outcome = await new Promise((resolve) => {
        let status = null;
        let contentType = null;
        let received = "";
        const clientReq = http.request(
          {
            hostname: "127.0.0.1",
            port: proxyPort,
            path: "/v1/chat/completions",
            method: "POST",
            headers: {
              Authorization: "Bearer gateway-token",
              "Content-Type": "application/json",
            },
          },
          (clientRes) => {
            status = clientRes.statusCode;
            contentType = clientRes.headers["content-type"];
            clientRes.on("data", (chunk) => {
              received += chunk.toString("utf8");
            });
            clientRes.on("aborted", () => resolve({ closed: true, status, contentType, received }));
            clientRes.on("close", () => resolve({ closed: true, status, contentType, received }));
            clientRes.on("error", () => resolve({ closed: true, status, contentType, received }));
          },
        );
        clientReq.on("error", () => resolve({ closed: true, status, contentType, received }));
        clientReq.end(JSON.stringify({ model: "openclaw/default", stream: true }));
      });

      expect(outcome.closed).toBe(true);
      expect(outcome.status).toBe(200);
      expect(outcome.contentType).toContain("text/event-stream");
      expect(outcome.received).not.toContain("Gateway timed out");
      for (const sock of openSockets) sock.destroy();
    });

    it("unpipes and destroys upstream/response cleanly without ERR_STREAM_WRITE_AFTER_END when upstream sends malformed chunks after headers", async () => {
      const net = require("net");
      const rawUpstream = net.createServer((socket) => {
        socket.once("data", () => {
          socket.end(
            "HTTP/1.1 200 OK\r\n" +
              "Content-Type: text/event-stream\r\n" +
              "Transfer-Encoding: chunked\r\n\r\n" +
              "5\r\nhello\r\nZZZZ\r\n",
          );
        });
      });
      await new Promise((resolve) => rawUpstream.listen(0, "127.0.0.1", resolve));
      const rawPort = rawUpstream.address().port;
      const app = createApp({ gatewayUrl: `http://127.0.0.1:${rawPort}` });
      proxyServer = http.createServer(app);
      const proxyPort = await listen(proxyServer);

      const uncaught = [];
      const onUncaught = (err) => uncaught.push(err);
      process.on("uncaughtException", onUncaught);
      try {
        const result = await new Promise((resolve) => {
          const clientReq = http.request(
            {
              hostname: "127.0.0.1",
              port: proxyPort,
              path: "/v1/chat/completions",
              method: "POST",
              headers: {
                Authorization: "Bearer gateway-token",
                "Content-Type": "application/json",
              },
            },
            (clientRes) => {
              let errored = false;
              let aborted = false;
              clientRes.on("data", () => {});
              clientRes.on("aborted", () => {
                aborted = true;
              });
              clientRes.on("error", () => {
                errored = true;
              });
              clientRes.on("close", () =>
                resolve({
                  complete: clientRes.complete,
                  aborted,
                  errored,
                }),
              );
            },
          );
          clientReq.on("error", () => resolve({ complete: false, aborted: true, errored: true }));
          clientReq.end(JSON.stringify({ model: "openclaw/default", stream: true }));
        });
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(uncaught).toEqual([]);
        expect(result.complete).toBe(false);
      } finally {
        process.off("uncaughtException", onUncaught);
        await new Promise((resolve) => rawUpstream.close(resolve));
      }
    });

    it("does not invoke upstream /v1 request when client response is already destroyed before dispatch", () => {
      const requestSpy = vi.spyOn(http, "request").mockImplementation(() => {
        throw new Error("should not call upstream");
      });
      try {
        const routes = [];
        const fakeApp = {
          all: (p, ...handlers) => routes.push({ p, handler: handlers.at(-1) }),
          use: () => {},
          get: () => {},
          post: () => {},
        };
        registerProxyRoutes({
          app: fakeApp,
          proxy: { web: vi.fn() },
          getGatewayUrl: () => "http://127.0.0.1:18789",
          getGatewayToken: () => "gateway-token",
          isOpenAiCompatApiEnabled: () => true,
          SETUP_API_PREFIXES: [],
          requireAuth: (_req, _res, next) => next(),
          oauthCallbackMiddleware: () => {},
          webhookMiddleware: () => {},
        });
        const v1Route = routes.find(
          (r) => r.p instanceof RegExp && r.p.test("/v1/chat/completions"),
        );
        expect(v1Route).toBeTruthy();
        const req = {
          method: "POST",
          url: "/v1/chat/completions",
          originalUrl: "/v1/chat/completions",
          headers: { authorization: "Bearer gateway-token" },
          body: { model: "openclaw/default" },
          destroyed: false,
          socket: { remoteAddress: "127.0.0.1" },
        };
        const res = {
          destroyed: true,
          writableEnded: false,
          status: vi.fn(() => res),
          json: vi.fn(),
          on: vi.fn(),
        };
        v1Route.handler(req, res);
        expect(requestSpy).not.toHaveBeenCalled();
      } finally {
        requestSpy.mockRestore();
      }
    });

    it.each([
      ["gzip", (buf) => zlib.gzipSync(buf)],
      ["deflate", (buf) => zlib.deflateSync(buf)],
    ])("forwards %s-compressed JSON POST /v1/chat/completions after express.json() drains req", async (encoding, compress) => {
      let receivedBody = null;
      const upstream = http.createServer((req, res) => {
        const chunks = [];
        req.on("data", (chunk) => chunks.push(chunk));
        req.on("end", () => {
          receivedBody = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, echoed: receivedBody.model }));
        });
      });
      const upstreamPort = await listen(upstream);
      try {
        const app = createApp({ gatewayUrl: `http://127.0.0.1:${upstreamPort}` });
        proxyServer = http.createServer(app);
        const proxyPort = await listen(proxyServer);

        const payload = compress(Buffer.from(JSON.stringify({ model: "openclaw/default", messages: [] }), "utf8"));
        const response = await new Promise((resolve, reject) => {
          const clientReq = http.request(
            {
              hostname: "127.0.0.1",
              port: proxyPort,
              path: "/v1/chat/completions",
              method: "POST",
              headers: {
                Authorization: "Bearer gateway-token",
                "Content-Type": "application/json",
                "Content-Encoding": encoding,
                "Content-Length": payload.length,
              },
            },
            (clientRes) => {
              const chunks = [];
              clientRes.on("data", (chunk) => chunks.push(chunk));
              clientRes.on("end", () =>
                resolve({
                  status: clientRes.statusCode,
                  body: JSON.parse(Buffer.concat(chunks).toString("utf8")),
                }),
              );
            },
          );
          clientReq.setTimeout(5000, () => {
            clientReq.destroy(new Error("Request hung"));
          });
          clientReq.on("error", reject);
          clientReq.end(payload);
        });

        expect(response.status).toBe(200);
        expect(response.body).toEqual({ ok: true, echoed: "openclaw/default" });
        expect(receivedBody).toEqual({ model: "openclaw/default", messages: [] });
      } finally {
        await close(upstream);
      }
    });
  });

  describe("gateway OAuth callback forwarding", () => {
    let upstream;
    let proxy;

    afterEach(async () => {
      if (proxy) {
        proxy.close();
        proxy = null;
      }
      if (upstream) {
        await close(upstream);
        upstream = null;
      }
    });

    it("createIsProxiedPath matches exact gateway OAuth callback routes only", () => {
      const isProxied = createIsProxiedPath([]);
      expect(isProxied({ path: "/oauth/provider/callback" })).toBe(true);
      expect(isProxied({ path: "/oauth/mcp/callback" })).toBe(true);
      expect(isProxied({ path: "/oauth/provider/callback/extra" })).toBe(false);
      expect(isProxied({ path: "/oauth/mcp/callback/extra" })).toBe(false);
      expect(isProxied({ path: "/oauth/other/callback" })).toBe(false);
      expect(isProxied({ path: "/oauth/google/callback" })).toBe(false);
      expect(isProxied({ path: "/oauth/provider/callback/.." })).toBe(false);
    });

    it("proxies GET /oauth/provider/callback and /oauth/mcp/callback verbatim to gateway with client IP, without setup auth, and rejects POST/non-exact paths", async () => {
      const seen = [];
      upstream = http.createServer((req, res) => {
        seen.push({
          method: req.method,
          url: req.url,
          xff: req.headers["x-forwarded-for"] || null,
          reqCookie: req.headers.cookie || null,
        });
        res.writeHead(200, { "Content-Type": "text/plain" });
        res.end("ok:" + req.url);
      });
      const upstreamPort = await listen(upstream);
      proxy = httpProxy.createProxyServer({ changeOrigin: true, ws: true });
      const app = express();
      app.set("trust proxy", 1);
      registerProxyRoutes({
        app,
        proxy,
        getGatewayUrl: () => "http://127.0.0.1:" + upstreamPort,
        getGatewayToken: () => "gateway-token",
        isOpenAiCompatApiEnabled: () => false,
        SETUP_API_PREFIXES: [],
        requireAuth: (_req, res) => res.status(401).json({ error: "Unauthorized" }),
        isAuthorizedRequest: () => false,
        oauthCallbackMiddleware: (_req, res) => res.status(204).end(),
        webhookMiddleware: (_req, res) => res.status(204).end(),
      });

      const providerRes = await request(app)
        .get("/oauth/provider/callback?code=synthetic-1&state=state-1")
        .set("X-Forwarded-For", "203.0.113.10");
      expect(providerRes.status).toBe(200);
      expect(providerRes.text).toBe("ok:/oauth/provider/callback?code=synthetic-1&state=state-1");

      const mcpRes = await request(app)
        .get("/oauth/mcp/callback?code=synthetic-2&state=state-2")
        .set("X-Forwarded-For", "203.0.113.11");
      expect(mcpRes.status).toBe(200);
      expect(mcpRes.text).toBe("ok:/oauth/mcp/callback?code=synthetic-2&state=state-2");

      expect(seen).toEqual([
        {
          method: "GET",
          url: "/oauth/provider/callback?code=synthetic-1&state=state-1",
          xff: "203.0.113.10",
          reqCookie: null,
        },
        {
          method: "GET",
          url: "/oauth/mcp/callback?code=synthetic-2&state=state-2",
          xff: "203.0.113.11",
          reqCookie: null,
        },
      ]);

      const postProvider = await request(app).post("/oauth/provider/callback").send({ code: "x" });
      expect(postProvider.status).toBe(404);
      const postMcp = await request(app).post("/oauth/mcp/callback").send({ code: "x" });
      expect(postMcp.status).toBe(404);
      const extraPath = await request(app).get("/oauth/provider/callback/extra");
      expect(extraPath.status).toBe(404);
      const otherOauth = await request(app).get("/oauth/other/callback");
      expect(otherOauth.status).toBe(404);
      const traversal = await request(app).get("/oauth/provider/callback%2f..%2fsecret");
      expect([400, 404]).toContain(traversal.status);
      const unauthControlUi = await request(app).get("/openclaw");
      expect(unauthControlUi.status).toBe(401);
      expect(seen).toHaveLength(2);
    });
  });
});
