// Real-process e2e for the gateway proxy path (http-proxy-3 swap).
//
// Spawns the REAL lib/server.js (the proven harness boot contract: node -e
// require(server.js) with SETUP_PASSWORD/PORT/ALPHACLAW_ROOT_DIR) against a
// REAL in-test fake gateway whose port is declared via
// <ALPHACLAW_ROOT_DIR>/.openclaw/openclaw.json before boot. This executes the
// production proxy wiring that the routes-proxy.test.js replica cannot:
// server.js's parser-skip middleware ordering, the real createProxyServer
// (ws:true, env-read proxyTimeout), the proxyReq timeout/response hooks
// (__gatewayTimedOut marker + post-header idle relaxation), and the
// crash-proof error handler running inside a real process.
//
// ALPHACLAW_PROXY_TIMEOUT_MS=800 exists exactly so this suite can prove the
// hung-gateway 504 path without waiting out the 30s default.
//
// The fake gateway also speaks the Control UI contract (control-ui-mount.js):
// it answers /openclaw/{,assets,fonts,themes,sw.js,__openclaw,avatar,
// dashboards} the way a gateway with gateway.controlUi.basePath=/openclaw
// does, so the suite can prove AlphaClaw forwards those paths VERBATIM and
// passes status, content-type, content-encoding and CSP through untouched.
// The harness never onboards, so ensureGatewayProxyConfig short-circuits —
// these cases prove transport and routing selection, not the config
// migration (gateway.test.js, control-ui-mount.test.js and the live tier do).

const { spawn } = require("child_process");
const crypto = require("crypto");
const fs = require("fs");
const http = require("http");
const net = require("net");
const os = require("os");
const path = require("path");
const zlib = require("zlib");
const WebSocket = require("ws");
const { WebSocketServer } = WebSocket;

const kRepoRoot = path.resolve(__dirname, "..", "..");
const kServerPath = path.join(kRepoRoot, "lib", "server.js");
const kPassword = "e2e-proxy-pass";
const kProxyTimeoutMs = 800;

const kProxiedBodyCapBytes = 50 * 1024 * 1024;
const kChunkBytes = 1024 * 1024;

// ── Control UI fixtures served by the fake gateway ──────────────────────────
//
// The document is what a basePath=/openclaw gateway stamps; the test asserts
// the attribute survives the proxy byte-for-byte (nothing rewrites HTML).
const kControlUiHtml =
  '<!doctype html><html data-openclaw-control-ui-base-path="/openclaw" data-openclaw-control-ui-build-id="b1"><head></head><body><openclaw-app></openclaw-app></body></html>';
const kControlUiCsp = "default-src 'self'; style-src 'self' 'unsafe-inline'";
// The stylesheet starts with the sentinel the UI's banner detector reads,
// then carries hash-salted rules. Two sizes matter: the IDENTITY body must
// exceed compression's 1 KB threshold so the gzip case really compresses, and
// the BROTLI body must exceed it too — a repeated string would brotli down to
// a few dozen bytes and the middleware would skip it for "size below
// threshold", never reaching the "already encoded" rule this suite pins.
const kCssSource = [":root{--openclaw-css-ok:1}"]
  .concat(
    Array.from({ length: 150 }, (_, i) => {
      const digest = crypto
        .createHash("sha256")
        .update(`css-${i}`)
        .digest("hex");
      return `.ac-${digest.slice(0, 16)}{--openclaw-css-ok:1;--h:${digest.slice(16, 48)}}`;
    }),
  )
  .join("\n");
const kCssBrotli = zlib.brotliCompressSync(Buffer.from(kCssSource, "utf8"));
const kImmutableCacheControl = "public, max-age=31536000, immutable";

const acquirePort = () =>
  new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });

const httpRequest = (port, options = {}, body = null) =>
  new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path: options.path || "/",
        method: options.method || "GET",
        headers: options.headers || {},
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () =>
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks),
          }),
        );
      },
    );
    req.on("error", reject);
    if (body != null) req.write(body);
    req.end();
  });

// Writes request bytes over a bare TCP socket and returns the full response
// text. Used where the request-target must reach the server UNMODIFIED:
// browsers, the ws client (`new URL(address)`) and most HTTP clients collapse
// `..` (and `\`) out of a URL before sending — exactly what a traversal probe
// must not do. Every request carries `Connection: close`, so the server's FIN
// ends the read.
const rawRequest = (port, requestText) =>
  new Promise((resolve, reject) => {
    const socket = net.connect(port, "127.0.0.1");
    const chunks = [];
    const guard = setTimeout(() => {
      socket.destroy();
      reject(new Error("no raw response within 10s"));
    }, 10000);
    const finish = () => {
      clearTimeout(guard);
      resolve(Buffer.concat(chunks).toString("utf8"));
    };
    socket.on("data", (chunk) => chunks.push(chunk));
    socket.on("close", finish);
    socket.on("error", (err) => {
      // A reset after the status line already arrived is still a readable
      // answer; only a reset with nothing received is a failure.
      if (chunks.length) return;
      clearTimeout(guard);
      reject(err);
    });
    socket.on("connect", () => socket.write(requestText));
  });

const statusLineOf = (responseText) => responseText.split("\r\n")[0];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ── Fake gateway (shared by every server child in this file) ───────────────
//
// Lives at file scope because the legacy-mount describe below boots a SECOND
// AlphaClaw child against the SAME gateway port: the mount mode decides what
// path the gateway sees, so both children must talk to one recorder.
let gatewayServer = null;
let gatewayPort = 0;

// Per-request recording so tests can assert what the gateway actually saw.
const gatewayState = {
  requests: [],
  sink: { bytes: 0, ended: false },
  wsConnections: 0,
  wsMessages: [],
  wsSockets: [],
  wsUpgradeHeaders: [],
};
const resetGatewayState = () => {
  gatewayState.requests = [];
  gatewayState.sink = { bytes: 0, ended: false };
  gatewayState.wsConnections = 0;
  gatewayState.wsMessages = [];
  gatewayState.wsSockets = [];
  gatewayState.wsUpgradeHeaders = [];
};

const pathnameOf = (url) => String(url).split(/[?#]/)[0];

// Control UI contract of a gateway running with basePath=/openclaw. Matched on
// the pathname (query stripped) but recorded with the FULL url so tests can
// pin that `?v=b1` cache busters survive the proxy. Returns false when the
// path is not a Control UI resource (the default echo route answers then).
const serveControlUi = (req, res) => {
  const pathname = pathnameOf(req.url);
  const record = () =>
    gatewayState.requests.push({
      url: req.url,
      method: req.method,
      headers: req.headers,
      body: Buffer.alloc(0),
    });
  const send = (headers, body) => {
    record();
    res.writeHead(200, { "x-fake-gateway": "yes", ...headers });
    // Node drops the body of a HEAD response itself; being explicit keeps the
    // fixture honest about what a real gateway writes.
    res.end(req.method === "HEAD" ? undefined : body);
  };
  if (pathname === "/openclaw/" || pathname === "/openclaw/dashboards") {
    if (req.method !== "GET" && req.method !== "HEAD") return false;
    send(
      {
        "content-type": "text/html; charset=utf-8",
        "content-length": String(Buffer.byteLength(kControlUiHtml)),
        "content-security-policy": kControlUiCsp,
        "cache-control": "no-cache",
      },
      kControlUiHtml,
    );
    return true;
  }
  if (req.method !== "GET") return false;
  if (pathname === "/openclaw/assets/index-abc.css") {
    send(
      {
        "content-type": "text/css; charset=utf-8",
        "content-encoding": "br",
        "content-length": String(kCssBrotli.length),
        "cache-control": kImmutableCacheControl,
      },
      kCssBrotli,
    );
    return true;
  }
  if (
    pathname === "/openclaw/fonts/jetbrains-mono.css" ||
    pathname === "/openclaw/themes/dash.css"
  ) {
    send({ "content-type": "text/css; charset=utf-8" }, kCssSource);
    return true;
  }
  if (pathname === "/openclaw/sw.js") {
    send(
      { "content-type": "text/javascript; charset=utf-8" },
      "self.addEventListener('fetch', () => {});",
    );
    return true;
  }
  if (pathname === "/openclaw/__openclaw/control-ui-config.json") {
    send(
      { "content-type": "application/json; charset=utf-8" },
      JSON.stringify({ basePath: "/openclaw" }),
    );
    return true;
  }
  if (pathname === "/openclaw/avatar/main") {
    send(
      { "content-type": "image/svg+xml" },
      '<svg xmlns="http://www.w3.org/2000/svg"></svg>',
    );
    return true;
  }
  if (
    pathname === "/openclaw/community-art/community-invite-light.webp" ||
    pathname === "/openclaw/app-art/macos.webp"
  ) {
    send(
      { "content-type": "image/webp" },
      Buffer.from("RIFF\x14\x00\x00\x00WEBPVP8 \x08\x00\x00\x00\x00\x00\x00\x00", "binary"),
    );
    return true;
  }
  if (pathname === "/openclaw/control-ui-config.json") {
    send(
      { "content-type": "application/json; charset=utf-8" },
      JSON.stringify({ basePath: "/openclaw" }),
    );
    return true;
  }
  return false;
};

const startFakeGateway = () =>
  new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      res.on("error", () => {});
      req.on("error", () => {});
      // Hung gateway: accept the connection, never respond.
      if (req.url.endsWith("/hang")) return;
      // Post-header slow stream: headers + first chunk, pause 2x the
      // pre-header proxy timeout, then finish.
      if (req.url.endsWith("/slow-stream")) {
        res.writeHead(200, { "content-type": "text/plain" });
        res.write("first-chunk|");
        setTimeout(() => res.end("second-chunk"), kProxyTimeoutMs * 2);
        return;
      }
      // Over-cap sink: count bytes, record whether the body ever completed.
      if (req.url.endsWith("/big-sink") || req.url === "/a2a/v1?body-cap") {
        const sink = gatewayState.sink;
        sink.request = req;
        sink.closed = new Promise((resolve) => req.once("close", resolve));
        req.on("data", (chunk) => {
          sink.bytes += chunk.length;
          if (sink.bytes === kProxiedBodyCapBytes) sink.onCapReached?.();
        });
        req.on("end", () => {
          sink.ended = true;
          res.writeHead(200);
          res.end("sunk");
        });
        return;
      }
      if (serveControlUi(req, res)) return;
      // Default echo: record the exact bytes + headers received.
      const chunks = [];
      req.on("data", (chunk) => chunks.push(chunk));
      req.on("end", () => {
        const body = Buffer.concat(chunks);
        gatewayState.requests.push({
          url: req.url,
          method: req.method,
          headers: req.headers,
          body,
        });
        res.writeHead(200, {
          "content-type": "application/json",
          "x-fake-gateway": "yes",
        });
        res.end(
          JSON.stringify({
            path: req.url,
            length: body.length,
            sha256: crypto.createHash("sha256").update(body).digest("hex"),
          }),
        );
      });
    });
    const wss = new WebSocketServer({ noServer: true });
    server.on("upgrade", (req, socket, head) => {
      if (req.url === "/browser/screencast?token=expired") {
        socket.end(
          "HTTP/1.1 401 Unauthorized\r\nX-Upstream-Secret: leaked\r\nContent-Type: text/plain\r\nContent-Length: 13\r\nConnection: close\r\n\r\nexpired token",
        );
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        wss.emit("connection", ws, req);
      });
    });
    wss.on("connection", (socket, req) => {
      // Counted so the traversal case can prove the upgrade never arrived —
      // a rejected handshake and "no connection" are different facts.
      gatewayState.wsConnections += 1;
      gatewayState.wsUpgradeHeaders.push(req.headers);
      const record = { url: req.url, closed: false };
      gatewayState.wsSockets.push(record);
      socket.on("close", () => {
        record.closed = true;
      });
      socket.on("error", () => {});
      socket.on("message", (message) => {
        gatewayState.wsMessages.push(String(message));
        socket.send(`echo:${message}:path=${req.url}`);
      });
    });
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve(server));
  });

// ── AlphaClaw child lifecycle (shared by both describes) ───────────────────

// Fresh <tmp>/root with .openclaw/openclaw.json declaring the fake gateway as
// the proxy target — written BEFORE boot because getGatewayUrl() reads it.
const createServerRoot = (prefix) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const rootDir = path.join(tmpDir, "root");
  const openclawDir = path.join(rootDir, ".openclaw");
  fs.mkdirSync(path.join(openclawDir, "workspace"), { recursive: true });
  const openclawConfigPath = path.join(openclawDir, "openclaw.json");
  fs.writeFileSync(
    openclawConfigPath,
    JSON.stringify({ gateway: { port: gatewayPort } }),
  );
  return { tmpDir, rootDir, openclawConfigPath };
};

const spawnServerChild = ({ rootDir, port, env: extraEnv = {} }) => {
  const env = {
    ...process.env,
    SETUP_PASSWORD: kPassword,
    PORT: String(port),
    ALPHACLAW_ROOT_DIR: rootDir,
    ALPHACLAW_PROXY_TIMEOUT_MS: String(kProxyTimeoutMs),
  };
  // The default-mount child must exercise the DEFAULT: an operator shell
  // that happens to export the kill switch would otherwise turn the whole
  // basepath describe into a second legacy run.
  delete env.ALPHACLAW_CONTROL_UI_MOUNT;
  Object.assign(env, extraEnv);
  const child = spawn(
    process.execPath,
    ["-e", `require(${JSON.stringify(kServerPath)})`],
    { env, stdio: ["ignore", "pipe", "pipe"] },
  );
  const handle = { child, output: "", exit: null };
  child.stdout.on("data", (data) => {
    handle.output += data;
  });
  child.stderr.on("data", (data) => {
    handle.output += data;
  });
  handle.exit = new Promise((resolve) =>
    child.on("exit", (code, signal) => resolve({ code, signal })),
  );
  return handle;
};

const waitForHealthy = async (port, handle) => {
  let healthy = false;
  for (let i = 0; i < 100 && !healthy; i += 1) {
    try {
      const res = await httpRequest(port, { path: "/health" });
      healthy = res.status === 200;
    } catch {
      await sleep(100);
    }
  }
  if (!healthy) {
    throw new Error(`server never became healthy. Output:\n${handle.output}`);
  }
};

const loginForCookie = async (port) => {
  const login = await httpRequest(
    port,
    {
      path: "/api/auth/login",
      method: "POST",
      headers: { "content-type": "application/json" },
    },
    JSON.stringify({ password: kPassword }),
  );
  expect(login.status).toBe(200);
  const setCookie = String(login.headers["set-cookie"] || "");
  const cookie = setCookie.split(";")[0];
  expect(cookie).toMatch(/^setup_token=/);
  return cookie;
};

// SIGTERM, wait up to 10s, SIGKILL fallback. Returns the exit result (or
// "timeout") so the caller can pin the graceful-drain contract.
const stopServerChild = async (handle) => {
  if (!handle || handle.child.exitCode !== null) return null;
  handle.child.kill("SIGTERM");
  const exitResult = await Promise.race([
    handle.exit,
    sleep(10000).then(() => "timeout"),
  ]);
  if (exitResult === "timeout") {
    handle.child.kill("SIGKILL");
    await handle.exit;
  }
  return exitResult;
};

const removeTmpDir = async (tmpDir) => {
  if (!tmpDir) return;
  // The real gateway grandchild can outlive the server's SIGTERM by a
  // beat, still flushing its V8 compile cache into tmpDir (observed as
  // ENOTEMPTY on CI). Retry, then tolerate a leaked temp dir rather than
  // failing the whole suite on teardown.
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      fs.rmSync(tmpDir, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 200,
      });
      break;
    } catch {
      await sleep(300);
    }
  }
};

beforeAll(async () => {
  gatewayServer = await startFakeGateway();
  gatewayPort = gatewayServer.address().port;
});

afterAll(async () => {
  if (gatewayServer) {
    gatewayServer.closeAllConnections?.();
    await new Promise((resolve) => gatewayServer.close(resolve));
  }
});

beforeEach(() => {
  resetGatewayState();
});

describe("gateway proxy real-process e2e", () => {
  let tmpDir = null;
  let server = null;
  let serverPort = 0;
  let deadPort = 0;
  let cookie = "";
  let openclawConfigPath = "";

  beforeAll(async () => {
    const root = createServerRoot("ac-proxy-e2e-");
    tmpDir = root.tmpDir;
    openclawConfigPath = root.openclawConfigPath;
    deadPort = await acquirePort();
    serverPort = await acquirePort();
    server = spawnServerChild({ rootDir: root.rootDir, port: serverPort });
    await waitForHealthy(serverPort, server);
    cookie = await loginForCookie(serverPort);
  }, 25000);

  afterAll(async () => {
    const exitResult = await stopServerChild(server);
    await removeTmpDir(tmpDir);
    // The graceful drain contract: SIGTERM exits 0 inside the 10s deadline
    // even after this file exercised every proxy failure mode.
    if (exitResult && exitResult !== "timeout") {
      expect(exitResult.code).toBe(0);
    }
  }, 20000);

  it("forwards an authenticated JSON POST to the gateway byte-identical and relays the response", async () => {
    const payload = JSON.stringify({ hello: "world", nested: { n: 42 } });

    // Unauthenticated first: the proxied path must 401 without touching the
    // gateway.
    const unauthed = await httpRequest(
      serverPort,
      {
        path: "/api/proxy-e2e/echo",
        method: "POST",
        headers: { "content-type": "application/json" },
      },
      payload,
    );
    expect(unauthed.status).toBe(401);
    expect(gatewayState.requests).toHaveLength(0);

    const res = await httpRequest(
      serverPort,
      {
        path: "/api/proxy-e2e/echo",
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": String(Buffer.byteLength(payload)),
          cookie,
        },
      },
      payload,
    );
    expect(res.status).toBe(200);
    expect(res.headers["x-fake-gateway"]).toBe("yes");
    expect(JSON.parse(res.body.toString("utf8"))).toEqual({
      path: "/api/proxy-e2e/echo",
      length: Buffer.byteLength(payload),
      sha256: crypto.createHash("sha256").update(payload).digest("hex"),
    });

    // The body reached the gateway byte-identical (parser skipped, stream
    // intact) with the correct content-length — the original hang regression.
    expect(gatewayState.requests).toHaveLength(1);
    const seen = gatewayState.requests[0];
    expect(seen.method).toBe("POST");
    expect(seen.body.toString("utf8")).toBe(payload);
    expect(seen.headers["content-length"]).toBe(
      String(Buffer.byteLength(payload)),
    );
    // Identity boundary: the AlphaClaw session cookie never crosses to the
    // gateway.
    expect(seen.headers.cookie).toBeUndefined();
  });

  it("streams a 6MB body through intact (parser skipped on proxied paths)", async () => {
    const big = Buffer.alloc(6 * 1024 * 1024);
    for (let i = 0; i < big.length; i += 4096) big.writeUInt32LE(i, i);
    const expectedSha = crypto.createHash("sha256").update(big).digest("hex");

    const res = await httpRequest(
      serverPort,
      {
        path: "/openclaw/upload/blob",
        method: "POST",
        headers: {
          "content-type": "application/octet-stream",
          "content-length": String(big.length),
          cookie,
        },
      },
      big,
    );
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body.toString("utf8"))).toEqual({
      path: "/openclaw/upload/blob",
      length: big.length,
      sha256: expectedSha,
    });
    expect(gatewayState.requests).toHaveLength(1);
    expect(gatewayState.requests[0].body.equals(big)).toBe(true);
  });

  it("keeps late sink data and completion attached to the original request", async () => {
    const originalSink = gatewayState.sink;
    const req = http.request({
      host: "127.0.0.1",
      port: gatewayPort,
      path: "/api/proxy-e2e/big-sink",
      method: "POST",
    });
    req.setTimeout(5000, () => req.destroy(new Error("sink response timed out")));
    const response = new Promise((resolve, reject) => {
      req.once("error", reject);
      req.once("response", (res) => {
        res.resume();
        res.once("end", resolve);
        res.once("error", reject);
      });
    });
    try {
      req.write("a");
      const deadline = Date.now() + 5000;
      while (originalSink.bytes < 1 && Date.now() < deadline) await sleep(5);
      expect(originalSink.bytes).toBe(1);
      resetGatewayState();
      req.end("bc");
      await response;
      expect(originalSink.bytes).toBe(3);
      expect(originalSink.ended).toBe(true);
      expect(gatewayState.sink.bytes).toBe(0);
      expect(gatewayState.sink.ended).toBe(false);
    } finally {
      req.destroy();
      await response.catch(() => {});
    }
  });

  it.each(["/api/proxy-e2e/big-sink", "/a2a/v1?body-cap"])("413s a chunked body over the 50MB streamed cap at %s; the gateway never receives the complete payload", async (requestPath) => {
    const frameChunk = (chunk) =>
      Buffer.concat([
        Buffer.from(`${chunk.length.toString(16)}\r\n`),
        chunk,
        Buffer.from("\r\n"),
      ]);
    const sink = gatewayState.sink;
    const socket = net.createConnection(serverPort, "127.0.0.1");
    const clientClosed = new Promise((resolve) => socket.once("close", resolve));
    let guard;
    let closeGuard;
    let pendingWrite;
    let done = false;
    let sentBytes = 0;
    let deliveredBeforeOverflow = null;
    try {
      const result = await new Promise((resolve, reject) => {
        let response = "";
        const finish = (error) => {
          if (done) return;
          done = true;
          clearTimeout(guard);
          clearImmediate(pendingWrite);
          delete sink.onCapReached;
          socket.removeListener("drain", writeNext);
          if (error) reject(error);
          else resolve({ response, sentBytes });
        };
        const framedBig = frameChunk(Buffer.alloc(kChunkBytes, 0x61));
        const writeNext = () => {
          if (done || sentBytes >= kProxiedBodyCapBytes) return;
          sentBytes += kChunkBytes;
          try {
            if (socket.write(framedBig)) pendingWrite = setImmediate(writeNext);
            else socket.once("drain", writeNext);
          } catch (error) {
            finish(error);
          }
        };
        sink.onCapReached = () => {
          if (done) return;
          delete sink.onCapReached;
          deliveredBeforeOverflow = sink.bytes;
          sentBytes += 1;
          try {
            socket.write(frameChunk(Buffer.from("b")));
          } catch (error) {
            finish(error);
          }
        };
        guard = setTimeout(() => finish(new Error("no 413 within 20s")), 20000);
        socket.on("data", (data) => {
          response += data;
          if (response.includes("Request body too large")) finish();
        });
        socket.on("error", finish);
        socket.once("close", () => finish(new Error("socket closed before the 413 response")));
        socket.once("connect", () => {
          if (done) return;
          socket.write(
            `POST ${requestPath} HTTP/1.1\r\n` +
              `Host: 127.0.0.1:${serverPort}\r\n` +
              (requestPath.startsWith("/api/") ? `Cookie: ${cookie}\r\n` : "") +
              `Content-Type: application/octet-stream\r\n` +
              `Transfer-Encoding: chunked\r\n\r\n`,
          );
          writeNext();
        });
      });

      expect(result.response).toMatch(/^HTTP\/1\.1 413 /);
      expect(result.response).toContain("Request body too large");
      expect(deliveredBeforeOverflow).toBe(kProxiedBodyCapBytes);
      expect(result.sentBytes).toBeGreaterThan(kProxiedBodyCapBytes);
      expect(result.sentBytes).toBe(kProxiedBodyCapBytes + 1);
      await Promise.race([
        sink.closed,
        new Promise((_, reject) => {
          closeGuard = setTimeout(() => reject(new Error("gateway sink did not close after 413")), 5000);
        }),
      ]);
      expect(sink.ended).toBe(false);
      expect(sink.bytes).toBeGreaterThanOrEqual(kProxiedBodyCapBytes);
      expect(sink.bytes).toBeLessThanOrEqual(result.sentBytes);
    } finally {
      done = true;
      clearTimeout(guard);
      clearTimeout(closeGuard);
      clearImmediate(pendingWrite);
      delete sink.onCapReached;
      socket.destroy();
      sink.request?.destroy();
      await clientClosed;
      await sink.closed;
    }
  });

  it("fails fast with 502 when the gateway is down, and the process survives", async () => {
    // getGatewayUrl() re-reads openclaw.json per request, so pointing it at a
    // dead port simulates a stopped gateway without rebooting the server.
    fs.writeFileSync(
      openclawConfigPath,
      JSON.stringify({ gateway: { port: deadPort } }),
    );
    try {
      const startedAt = Date.now();
      const res = await httpRequest(
        serverPort,
        {
          path: "/api/proxy-e2e/echo",
          method: "POST",
          headers: {
            "content-type": "application/json",
            "content-length": "2",
            cookie,
          },
        },
        "{}",
      );
      const elapsedMs = Date.now() - startedAt;
      expect(res.status).toBe(502);
      expect(JSON.parse(res.body.toString("utf8"))).toEqual({
        error: "Gateway unavailable",
      });
      expect(elapsedMs).toBeLessThan(5000);
    } finally {
      fs.writeFileSync(
        openclawConfigPath,
        JSON.stringify({ gateway: { port: gatewayPort } }),
      );
    }

    // Headline property of the crash-proof error handler: the proxy error did
    // not kill the process.
    const health = await httpRequest(serverPort, { path: "/health" });
    expect(health.status).toBe(200);
  });

  it("maps a hung gateway (accepts, never responds) to 504 Gateway timed out in ~ALPHACLAW_PROXY_TIMEOUT_MS", async () => {
    const startedAt = Date.now();
    const res = await httpRequest(serverPort, {
      path: "/api/proxy-e2e/hang",
      headers: { cookie },
    });
    const elapsedMs = Date.now() - startedAt;
    // 504 (not 502) proves the proxyReq timeout listener armed the
    // __gatewayTimedOut marker through the real http-proxy-3 hook: the
    // timeout destroy carries no error code, so without the marker this
    // would surface as 502.
    expect(res.status).toBe(504);
    expect(JSON.parse(res.body.toString("utf8"))).toEqual({
      error: "Gateway timed out",
    });
    expect(elapsedMs).toBeGreaterThanOrEqual(600);
    expect(elapsedMs).toBeLessThan(5000);

    const health = await httpRequest(serverPort, { path: "/health" });
    expect(health.status).toBe(200);
  });

  it("relaxes the idle timeout once headers arrive: a stream pausing 2x the proxy timeout completes", async () => {
    const startedAt = Date.now();
    const res = await httpRequest(serverPort, {
      path: "/api/proxy-e2e/slow-stream",
      headers: { cookie },
    });
    const elapsedMs = Date.now() - startedAt;
    // The gateway paused kProxyTimeoutMs*2 between chunks. Without the
    // post-header setTimeout relaxation the 800ms idle timeout would destroy
    // the exchange mid-stream and the second chunk would never arrive.
    expect(res.status).toBe(200);
    expect(res.body.toString("utf8")).toBe("first-chunk|second-chunk");
    expect(elapsedMs).toBeGreaterThanOrEqual(kProxyTimeoutMs * 2 - 100);
  });

  it.each(["/.well-known/agent-card.json", "/.well-known/agent.json"])(
    "forwards public discovery %s without a setup session",
    async (requestPath) => {
      const res = await httpRequest(serverPort, { path: requestPath });
      expect(res.status).toBe(200);
      expect(res.headers["x-fake-gateway"]).toBe("yes");
      expect(gatewayState.requests).toHaveLength(1);
      expect(gatewayState.requests[0].url).toBe(requestPath);
    },
  );

  it.each(["declared", "chunked", "gzip", "invalid-json"])(
    "bypasses production parsers for a %s A2A body and preserves peer headers",
    async (encoding) => {
      const json = '{ "jsonrpc": "2.0", "id": "peer-雪", "method": "GetTask", "params": { "id": "task" } }\n';
      const payload = encoding === "gzip"
        ? zlib.gzipSync(json)
        : Buffer.from(encoding === "invalid-json" ? "{invalid JSON" : json);
      const headers = {
        "content-type": "application/json",
        authorization: "Bearer peer-credential",
        cookie: `${cookie}; preference=dark`,
        "x-alphaclaw-user": "forged-owner@example.test",
        "x-openclaw-scopes": "operator.admin",
        "x-forwarded-for": "203.0.113.1",
        "x-forwarded-host": "forged.example.test",
        "x-forwarded-proto": "https",
      };
      if (encoding !== "chunked") headers["content-length"] = String(payload.length);
      if (encoding === "gzip") headers["content-encoding"] = "gzip";
      const res = await httpRequest(serverPort, {
        path: "/a2a/v1?trace=exact%20body",
        method: "POST",
        headers,
      }, payload);
      expect(res.status).toBe(200);
      expect(gatewayState.requests).toHaveLength(1);
      const seen = gatewayState.requests[0];
      expect(seen.url).toBe("/a2a/v1?trace=exact%20body");
      expect(seen.body.equals(payload)).toBe(true);
      expect(seen.headers.authorization).toBe("Bearer peer-credential");
      expect(seen.headers.cookie).toBe("preference=dark");
      expect(seen.headers["content-encoding"]).toBe(headers["content-encoding"]);
      for (const name of ["x-alphaclaw-user", "x-openclaw-scopes", "x-forwarded-host", "x-forwarded-proto"]) {
        expect(seen.headers[name], name).toBeUndefined();
      }
      // A loopback peer that sends X-Forwarded-For is a proxy hop on this
      // host, so the gateway gets the one client address it named and treats
      // the peer as remote instead of as a local client (proxy-identity.js).
      expect(seen.headers["x-forwarded-for"]).toBe("203.0.113.1");
    },
  );

  it("rejects an oversized declared A2A body before forwarding", async () => {
    const res = await rawRequest(serverPort,
      "POST /a2a/v1 HTTP/1.1\r\n" +
      `Host: 127.0.0.1:${serverPort}\r\n` +
      `Content-Length: ${kProxiedBodyCapBytes + 1}\r\n` +
      "Content-Type: application/json\r\nConnection: close\r\n\r\n",
    );
    expect(statusLineOf(res)).toMatch(/^HTTP\/1\.1 413 /);
    expect(gatewayState.requests).toEqual([]);
  });

  it.each([
    "/a2a", "/a2a/v1/", "/a2a/v1/tasks", "/a2a/v2", "/a2away/v1",
    "/.well-known/openid-configuration", "/.well-known/agent-card.json.bak",
    "/a2a/v1/../../v1/models", "/a2a/%2e%2e/v1/models",
    "/a2a/v1/..%5c..%5cv1/models", "/a2a/v1/%", "/a2a/v1/%252e%252e/v1/models",
    "/.well-known/agent-card.json/../../v1/models",
  ])("does not forward raw unrelated or unsafe A2A target %s", async (target) => {
    const res = await rawRequest(serverPort,
      `POST ${target} HTTP/1.1\r\n` +
      `Host: 127.0.0.1:${serverPort}\r\n` +
      "Content-Length: 0\r\nConnection: close\r\n\r\n",
    );
    expect(statusLineOf(res)).toMatch(/^HTTP\/1\.1 404 /);
    expect(gatewayState.requests).toEqual([]);
  });

  // ── Control UI transport contract (basepath mount, the default) ─────────
  //
  // The UI resolves fonts, themes, sw.js, its bootstrap config and avatars
  // from the base path the gateway stamps into the document, so every one of
  // these must reach the gateway with the /openclaw prefix intact AND the
  // query untouched (`?v=b1` is the UI's cache buster; `/openclaw/?x=1` used
  // to lose its query to the exact-match handler).
  const kControlUiTransportCases = [
    { path: "/openclaw/", contentType: "text/html; charset=utf-8" },
    { path: "/openclaw/?x=1", contentType: "text/html; charset=utf-8" },
    {
      path: "/openclaw/assets/index-abc.css",
      contentType: "text/css; charset=utf-8",
    },
    {
      path: "/openclaw/fonts/jetbrains-mono.css?v=b1",
      contentType: "text/css; charset=utf-8",
    },
    {
      path: "/openclaw/themes/dash.css?v=b1",
      contentType: "text/css; charset=utf-8",
    },
    { path: "/openclaw/sw.js", contentType: "text/javascript; charset=utf-8" },
    {
      path: "/openclaw/__openclaw/control-ui-config.json",
      contentType: "application/json; charset=utf-8",
    },
    { path: "/openclaw/avatar/main", contentType: "image/svg+xml" },
    {
      path: "/openclaw/community-art/community-invite-light.webp?v=b1",
      contentType: "image/webp",
    },
    {
      path: "/openclaw/app-art/macos.webp?v=b1",
      contentType: "image/webp",
    },
    {
      path: "/openclaw/control-ui-config.json",
      contentType: "application/json; charset=utf-8",
    },
    { path: "/openclaw/dashboards", contentType: "text/html; charset=utf-8" },
  ];
  for (const { path: requestPath, contentType } of kControlUiTransportCases) {
    it(`forwards GET ${requestPath} to the gateway verbatim and passes status + content-type through`, async () => {
      const res = await httpRequest(serverPort, {
        path: requestPath,
        headers: { cookie },
      });
      expect(res.status).toBe(200);
      expect(res.headers["x-fake-gateway"]).toBe("yes");
      expect(res.headers["content-type"]).toBe(contentType);
      expect(gatewayState.requests).toHaveLength(1);
      const seen = gatewayState.requests[0];
      expect(seen.method).toBe("GET");
      expect(seen.url).toBe(requestPath);
      expect(seen.headers.cookie).toBeUndefined();
    });
  }

  it("forwards HEAD /openclaw/ as HEAD and relays a 200 with an empty body", async () => {
    // The UI's stale-chunk recovery probes the current URL with HEAD before
    // deciding to reload; the probe must see the gateway's answer, not a
    // synthesized one.
    const res = await httpRequest(serverPort, {
      path: "/openclaw/",
      method: "HEAD",
      headers: { cookie },
    });
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toBe("text/html; charset=utf-8");
    expect(res.body).toHaveLength(0);
    expect(gatewayState.requests).toHaveLength(1);
    expect(gatewayState.requests[0].method).toBe("HEAD");
    expect(gatewayState.requests[0].url).toBe("/openclaw/");
  });

  it("relays an already-brotli CSS response byte-identical with content-encoding, content-length and cache-control intact", async () => {
    // accept-encoding: br is what a browser sends; compression must leave an
    // already-encoded body alone (compression@1.8.1 nocompress "already
    // encoded") instead of wrapping brotli in brotli. The fixture is larger
    // than the 1 KB threshold so that rule — not the size check — is what
    // keeps the body untouched.
    expect(kCssBrotli.length).toBeGreaterThan(1500);
    const res = await httpRequest(serverPort, {
      path: "/openclaw/assets/index-abc.css",
      headers: { cookie, "accept-encoding": "br" },
    });
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toBe("text/css; charset=utf-8");
    expect(res.headers["content-encoding"]).toBe("br");
    expect(res.headers["content-length"]).toBe(String(kCssBrotli.length));
    expect(res.headers["cache-control"]).toBe(kImmutableCacheControl);
    expect(res.body.equals(kCssBrotli)).toBe(true);
    expect(zlib.brotliDecompressSync(res.body).toString("utf8")).toBe(
      kCssSource,
    );
  });

  it("may gzip an identity CSS body for a gzip-accepting client, decoding back to the source", async () => {
    // Compressing the gateway's identity responses is AlphaClaw's call (the
    // middleware runs on proxied responses too); the contract is only that
    // what arrives decodes to the bytes the gateway sent.
    expect(Buffer.byteLength(kCssSource)).toBeGreaterThan(1500);
    const res = await httpRequest(serverPort, {
      path: "/openclaw/fonts/jetbrains-mono.css?v=b1",
      headers: { cookie, "accept-encoding": "gzip" },
    });
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toBe("text/css; charset=utf-8");
    const decoded =
      res.headers["content-encoding"] === "gzip"
        ? zlib.gunzipSync(res.body)
        : res.body;
    expect(decoded.toString("utf8")).toBe(kCssSource);
    expect(gatewayState.requests).toHaveLength(1);
    expect(gatewayState.requests[0].url).toBe(
      "/openclaw/fonts/jetbrains-mono.css?v=b1",
    );
  });

  it("relays the Control UI document with its CSP header and stamped base path untouched", async () => {
    // The base-path attribute is the gateway's, and it is what the UI reads
    // to build every resource URL — nothing in AlphaClaw may rewrite HTML.
    const res = await httpRequest(serverPort, {
      path: "/openclaw/",
      headers: { cookie },
    });
    expect(res.status).toBe(200);
    expect(res.headers["content-security-policy"]).toBe(kControlUiCsp);
    expect(res.headers["cache-control"]).toBe("no-cache");
    const html = res.body.toString("utf8");
    expect(html).toBe(kControlUiHtml);
    expect(html).toContain('data-openclaw-control-ui-base-path="/openclaw"');
  });

  // ── Unauthenticated Control UI requests (routes/auth.js rule table) ──────
  //
  // Resources get 401 JSON: a text/html login redirect is what the browser
  // rejects as a stylesheet, and the Control UI service worker caches any
  // `ok` response under the asset URL. Documents and the HEAD probe keep the
  // login redirect so a stale tab still lands on the login page.
  it("401s an unauthenticated DOCUMENT-shaped Control UI path when fetch metadata says subresource (Sec-Fetch-Dest: empty)", async () => {
    // Rule 3 in the real process: /openclaw/dashboards is not asset-shaped,
    // so only the fetch metadata can turn the redirect into a 401 — the
    // UI's own fetch() calls (bootstrap config, lazy route data) carry
    // Sec-Fetch-Dest: empty and must never be handed a login page.
    const res = await httpRequest(serverPort, {
      path: "/openclaw/dashboards",
      headers: { "sec-fetch-dest": "empty" },
    });
    expect(res.status).toBe(401);
    expect(JSON.parse(res.body.toString("utf8"))).toEqual({
      error: "Unauthorized",
    });
    expect(gatewayState.requests).toHaveLength(0);
  });

  it("401s an unauthenticated asset-shaped Control UI path with no fetch metadata at all", async () => {
    // Asset namespaces are header-independent: curl, Node and old browsers
    // send no Sec-Fetch-Dest, and a redirect is never right for a font or image.
    for (const assetPath of [
      "/openclaw/fonts/jetbrains-mono.css",
      "/openclaw/community-art/community-invite-light.webp?v=b1",
      "/openclaw/app-art/macos.webp?v=b1",
      "/openclaw/control-ui-config.json",
    ]) {
      const res = await httpRequest(serverPort, { path: assetPath });
      expect(res.status).toBe(401);
      expect(JSON.parse(res.body.toString("utf8"))).toEqual({
        error: "Unauthorized",
      });
    }
    expect(gatewayState.requests).toHaveLength(0);
  });

  it("advertises a 125s Keep-Alive timeout on real server responses", async () => {
    const agent = new http.Agent({ keepAlive: true });
    try {
      const res = await new Promise((resolve, reject) => {
        const req = http.get(
          { host: "127.0.0.1", port: serverPort, path: "/health", agent },
          (response) => {
            response.resume();
            response.on("end", () =>
              resolve({ status: response.statusCode, headers: response.headers }),
            );
          },
        );
        req.on("error", reject);
      });
      expect(res.status).toBe(200);
      expect(res.headers.connection).toBe("keep-alive");
      expect(res.headers["keep-alive"]).toBe("timeout=125");
    } finally {
      agent.destroy();
    }
  });

  it("redirects an unauthenticated Control UI document navigation to the login page", async () => {
    const res = await httpRequest(serverPort, {
      path: "/openclaw/dashboards",
      headers: { "sec-fetch-dest": "document" },
    });
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe("/login.html");
    expect(gatewayState.requests).toHaveLength(0);
  });

  it("redirects an unauthenticated HEAD probe on /openclaw/ to the login page", async () => {
    // The UI's stale-chunk recovery HEAD-probes the current URL with
    // Sec-Fetch-Dest: empty; following the redirect to a 200 login page is
    // what makes it reload into the login screen instead of a dead banner.
    const res = await httpRequest(serverPort, {
      path: "/openclaw/",
      method: "HEAD",
      headers: { "sec-fetch-dest": "empty" },
    });
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe("/login.html");
    expect(gatewayState.requests).toHaveLength(0);
  });

  // ── Traversal guard on the gateway-UI proxies ────────────────────────────
  //
  // http-proxy-3's getPath() runs new URL(req.url) before forwarding (and the
  // gateway parses the same way), collapsing `..` AND turning `\` into `/`,
  // so any of these would leave the Control UI namespace and reach the
  // gateway's root /v1 handlers with only an AlphaClaw session cookie. Sent over a bare socket because every HTTP
  // client normalizes the attack away. Node's own parser hands all four
  // request-targets to Express unmodified (verified: a bare http.Server
  // answers 200 and echoes them), so the 404 has to come from AlphaClaw's
  // guard — a 400 here would mean Node rejected it first, which it does not.
  const kTraversalTargets = [
    "/openclaw/..\\v1/models",
    "/openclaw/../v1/models",
    "/openclaw/%2e%2e/v1/models",
    "/assets/../v1/models",
  ];
  for (const target of kTraversalTargets) {
    it(`404s an authenticated traversal request-target ${JSON.stringify(target)} and never forwards it`, async () => {
      const response = await rawRequest(
        serverPort,
        `GET ${target} HTTP/1.1\r\n` +
          `Host: 127.0.0.1\r\n` +
          `Cookie: ${cookie}\r\n` +
          `Connection: close\r\n\r\n`,
      );
      expect(statusLineOf(response)).toMatch(/^HTTP\/1\.1 404 /);
      expect(response).toContain('{"error":"Not found"}');
      await sleep(200);
      expect(gatewayState.requests).toHaveLength(0);
    });
  }

  // The /api gateway catch-all and the /v1 compat proxy forward without the
  // Control UI's namespace check, so a traversal there collapsed onto the
  // gateway's own /hooks, /v1 and /tools handlers, past AlphaClaw's hook
  // ingress checks and the /v1 gate, for any signed-in session. A signed-in
  // caller now gets the guard's 404; a caller with no session still stops at
  // requireAuth's 401 on /api. Neither request reaches the gateway.
  const kGatewayTraversalTargets = [
    "/api/x/%2e%2e/%2e%2e/hooks/agent",
    "/api/x/%2e%2e/%2e%2e/hooks/wake",
    "/api/x/%2e%2e/%2e%2e/v1/chat/completions",
    "/api/x/%2e%2e/%2e%2e/tools/invoke",
    "/api/x/%2e./%2e./hooks/agent",
    "/api/x/../../hooks/agent",
    "/api/x/..\\..\\hooks/agent",
    "/v1/%2e%2e/hooks/agent",
    "/v1/models/%2e%2e",
    "/v1/models/..\\hooks",
  ];
  for (const target of kGatewayTraversalTargets) {
    for (const signedIn of [false, true]) {
      it(`404s a ${signedIn ? "signed-in" : "sessionless"} gateway traversal request-target ${JSON.stringify(target)} and never forwards it`, async () => {
        const response = await rawRequest(
          serverPort,
          `POST ${target} HTTP/1.1\r\n` +
            `Host: 127.0.0.1\r\n` +
            (signedIn ? `Cookie: ${cookie}\r\n` : "") +
            "Content-Type: application/json\r\nContent-Length: 2\r\n" +
            `Connection: close\r\n\r\n{}`,
        );
        const refusal = !signedIn && target.startsWith("/api/") ? 401 : 404;
        expect(statusLineOf(response)).toMatch(new RegExp(`^HTTP/1\\.1 ${refusal} `));
        await sleep(200);
        expect(gatewayState.requests).toHaveLength(0);
      });
    }
  }

  it("proxies a WebSocket upgrade on an /openclaw path to the gateway and echoes frames", async () => {
    const echoed = await new Promise((resolve, reject) => {
      const ws = new WebSocket(
        `ws://127.0.0.1:${serverPort}/openclaw/ws-echo`,
        { headers: { cookie } },
      );
      const guard = setTimeout(
        () => reject(new Error("no ws echo within 10s")),
        10000,
      );
      ws.on("open", () => ws.send("hello-ws"));
      ws.on("message", (message) => {
        clearTimeout(guard);
        resolve(String(message));
        ws.close();
      });
      ws.on("error", (err) => {
        clearTimeout(guard);
        reject(err);
      });
    });
    // Round-trip through the real server upgrade handler + http-proxy-3
    // ws:true — the biggest behavioral risk of the library swap.
    expect(echoed).toBe("echo:hello-ws:path=/openclaw/ws-echo");
    // Also proves the connection counter the traversal case relies on.
    expect(gatewayState.wsConnections).toBe(1);
  });

  it("forwards an upstream 401 on /browser/screencast immediately without leaking headers or body", async () => {
    const refusal = await new Promise((resolve, reject) => {
      const ws = new WebSocket(
        `ws://127.0.0.1:${serverPort}/browser/screencast?token=expired`,
      );
      const guard = setTimeout(() => {
        ws.terminate();
        reject(new Error("proxied ws refusal hung past 3s"));
      }, 3000);
      ws.once("open", () => {
        clearTimeout(guard);
        ws.close();
        reject(new Error("expected 401 refusal, got open"));
      });
      ws.once("unexpected-response", (_req, res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          clearTimeout(guard);
          resolve({
            statusCode: res.statusCode,
            statusMessage: res.statusMessage,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      });
      ws.once("error", (err) => {
        clearTimeout(guard);
        reject(err);
      });
    });
    expect(refusal.statusCode).toBe(401);
    expect(refusal.statusMessage).toBe("Unauthorized");
    expect(refusal.headers).toEqual({
      "content-length": "0",
      connection: "close",
    });
    expect(refusal.body).toBe("");
    expect(gatewayState.wsConnections).toBe(0);
  });

  // OpenClaw counts a loopback socket with no forwarded headers as a local
  // client (pairing, scope and rate-limit exemptions). AlphaClaw reaches the
  // gateway from loopback, so a forward no session opened carries the client's
  // address in X-Forwarded-For; only a client on this host stays local.
  describe("sessionless forwards carry the client's address to the gateway", () => {
    const upgradeHeadersFor = async (url, headers = {}, localAddress = undefined) => {
      await new Promise((resolve, reject) => {
        const ws = new WebSocket(url, { headers, ...(localAddress ? { localAddress } : {}) });
        const guard = setTimeout(() => reject(new Error("no ws open within 10s")), 10000);
        ws.on("open", () => {
          clearTimeout(guard);
          ws.close();
          resolve();
        });
        ws.on("unexpected-response", (_req, res) => {
          clearTimeout(guard);
          reject(new Error(`upgrade answered ${res.statusCode}`));
        });
        ws.on("error", (err) => {
          clearTimeout(guard);
          reject(err);
        });
      });
      for (let i = 0; i < 100 && gatewayState.wsUpgradeHeaders.length === 0; i += 1) await sleep(20);
      expect(gatewayState.wsUpgradeHeaders).toHaveLength(1);
      return gatewayState.wsUpgradeHeaders[0];
    };
    const kPublicInterfaceAddress =
      Object.values(os.networkInterfaces())
        .flat()
        .find((entry) => entry && entry.family === "IPv4" && !entry.internal)?.address || "";

    it("leaves a loopback client with no forwarded headers local", async () => {
      const seen = await upgradeHeadersFor(`ws://127.0.0.1:${serverPort}/`);
      expect(seen["x-forwarded-for"]).toBeUndefined();
    });

    it("presents a client behind a proxy on this host by the address the proxy named", async () => {
      const seen = await upgradeHeadersFor(`ws://127.0.0.1:${serverPort}/`, {
        "x-forwarded-for": "203.0.113.60",
        "x-forwarded-proto": "https",
      });
      expect(seen["x-forwarded-for"]).toBe("203.0.113.60");
      expect(seen["x-forwarded-proto"]).toBeUndefined();
    });

    it.skipIf(!kPublicInterfaceAddress)("presents a client on another address as that address", async () => {
      const seen = await upgradeHeadersFor(
        `ws://${kPublicInterfaceAddress}:${serverPort}/__openclaw__/probe`,
        {},
        kPublicInterfaceAddress,
      );
      expect(seen["x-forwarded-for"]).toBe(kPublicInterfaceAddress);
    });

    it("keeps a signed-in session's upgrade local, as the Control UI needs", async () => {
      const seen = await upgradeHeadersFor(`ws://127.0.0.1:${serverPort}/openclaw/ws-echo`, {
        cookie,
        "x-forwarded-for": "203.0.113.61",
      });
      expect(seen["x-forwarded-for"]).toBeUndefined();
    });

    it("does the same for a sessionless HTTP forward and leaves a session's alone", async () => {
      const a2a = (headers) =>
        httpRequest(serverPort, { path: "/a2a/v1", method: "POST", headers: { "content-type": "application/json", ...headers } }, "{}");
      expect((await a2a({ "x-forwarded-for": "203.0.113.62" })).status).toBe(200);
      expect((await a2a({})).status).toBe(200);
      const withSession = await httpRequest(serverPort, {
        path: "/api/proxy-e2e/echo",
        headers: { cookie, "x-forwarded-for": "203.0.113.63" },
      });
      expect(withSession.status).toBe(200);
      expect(gatewayState.requests.map((entry) => entry.headers["x-forwarded-for"])).toEqual([
        "203.0.113.62",
        undefined,
        undefined,
      ]);
    });
  });

  it("rejects an unauthenticated WebSocket upgrade on /openclaw paths without touching the gateway", async () => {
    const outcome = await new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${serverPort}/openclaw/ws-echo`);
      const guard = setTimeout(
        () => reject(new Error("no ws rejection within 10s")),
        10000,
      );
      ws.on("open", () => {
        clearTimeout(guard);
        resolve("open");
      });
      ws.on("unexpected-response", (req, res) => {
        clearTimeout(guard);
        resolve(`status:${res.statusCode}`);
        req.destroy();
      });
      ws.on("error", (err) => {
        clearTimeout(guard);
        resolve(`error:${err.message}`);
      });
    });
    expect(outcome).toBe("status:401");
    expect(gatewayState.wsConnections).toBe(0);
  });

  it.each([
    // Backslash right after the prefix: a prefix-gated raw check would miss
    // it, and new URL() turns the backslash into "/" then collapses "..".
    ["/openclaw\\../ws-echo"],
    // Absolute-form request-target (Node's parser accepts it; new URL() would
    // route it by pathname and skip the /openclaw auth branch).
    ["http://127.0.0.1/openclaw/../ws-echo"],
  ])(
    "404s an authenticated WebSocket upgrade to %s (guard runs on every raw target)",
    async (target) => {
      const response = await rawRequest(
        serverPort,
        `GET ${target} HTTP/1.1\r\n` +
          `Host: 127.0.0.1:${serverPort}\r\n` +
          `Upgrade: websocket\r\n` +
          `Connection: Upgrade\r\n` +
          `Sec-WebSocket-Key: ${crypto.randomBytes(16).toString("base64")}\r\n` +
          `Sec-WebSocket-Version: 13\r\n` +
          `Cookie: ${cookie}\r\n\r\n`,
      );
      expect(statusLineOf(response)).toBe("HTTP/1.1 404 Not Found");
      await sleep(200);
      expect(gatewayState.wsConnections).toBe(0);
      expect(gatewayState.requests).toHaveLength(0);
    },
  );

  it("404s an authenticated WebSocket upgrade to /openclaw/../ws-echo before it reaches the gateway", async () => {
    // The ws client runs the address through `new URL()`, which would turn
    // this into a clean /ws-echo upgrade and never exercise the guard — so
    // the handshake is written by hand over a bare socket. The upgrade
    // handler checks the RAW request-target (its own `new URL()` has already
    // collapsed the `..` out of pathname) and answers 404 without proxying.
    const response = await rawRequest(
      serverPort,
      `GET /openclaw/../ws-echo HTTP/1.1\r\n` +
        `Host: 127.0.0.1:${serverPort}\r\n` +
        `Upgrade: websocket\r\n` +
        `Connection: Upgrade\r\n` +
        `Sec-WebSocket-Key: ${crypto.randomBytes(16).toString("base64")}\r\n` +
        `Sec-WebSocket-Version: 13\r\n` +
        `Cookie: ${cookie}\r\n\r\n`,
    );
    expect(statusLineOf(response)).toBe("HTTP/1.1 404 Not Found");
    await sleep(200);
    expect(gatewayState.wsConnections).toBe(0);
    expect(gatewayState.requests).toHaveLength(0);
  });

  // /gateway/launch rides the non-/api auth path on purpose: expired sessions
  // get the login PAGE redirect (not 401 JSON) and the agent bearer physically
  // cannot reach it (allowBearer only applies under /api/). These three cases
  // pin that contract in the real process — the reason the route needs no
  // admin-manifest entry.
  it("redirects an unauthenticated /gateway/launch to the login page", async () => {
    const res = await httpRequest(serverPort, {
      path: "/gateway/launch?to=dashboards",
    });
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe("/login.html");
  });

  it("redirects a bearer-only /gateway/launch to the login page (bearer never works off /api)", async () => {
    const res = await httpRequest(serverPort, {
      path: "/gateway/launch?to=dashboards",
      headers: { authorization: "Bearer some-agent-token" },
    });
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe("/login.html");
  });

  it("302s a session-cookie /gateway/launch to the dashboards sub-path with an empty body", async () => {
    const res = await httpRequest(serverPort, {
      path: "/gateway/launch?to=dashboards",
      headers: { cookie },
    });
    expect(res.status).toBe(302);
    // This harness never onboards, so the launcher takes the tokenless branch
    // deterministically (and never spawns the CLI); the tokened branches are
    // pinned by routes-dashboard-launch.test.js.
    expect(res.headers.location).toBe("/openclaw/dashboards");
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.body.toString("utf8")).toBe("");
  });
});

// ALPHACLAW_CONTROL_UI_MOUNT=legacy is the rollback switch: it must select the
// pre-basePath routing (strip the /openclaw prefix, mount the gateway's ROOT
// UI) in a process that reads the mode once at module load. A second child
// against the SAME fake gateway proves the switch picks the legacy route
// table; the migration/rollback transition itself is the live tier's job.
describe("gateway proxy real-process e2e (ALPHACLAW_CONTROL_UI_MOUNT=legacy)", () => {
  let tmpDir = null;
  let server = null;
  let serverPort = 0;
  let cookie = "";

  beforeAll(async () => {
    const root = createServerRoot("ac-proxy-e2e-legacy-");
    tmpDir = root.tmpDir;
    serverPort = await acquirePort();
    server = spawnServerChild({
      rootDir: root.rootDir,
      port: serverPort,
      env: { ALPHACLAW_CONTROL_UI_MOUNT: "legacy" },
    });
    await waitForHealthy(serverPort, server);
    cookie = await loginForCookie(serverPort);
  }, 25000);

  afterAll(async () => {
    const exitResult = await stopServerChild(server);
    await removeTmpDir(tmpDir);
    if (exitResult && exitResult !== "timeout") {
      expect(exitResult.code).toBe(0);
    }
  }, 20000);

  // Legacy paths land on the fake gateway's default echo route, which reports
  // the url it received.
  const kLegacyStripCases = [
    { requested: "/openclaw/fonts/x.css", forwarded: "/fonts/x.css" },
    { requested: "/openclaw", forwarded: "/" },
    { requested: "/openclaw/chat?tab=1", forwarded: "/chat?tab=1" },
  ];
  for (const { requested, forwarded } of kLegacyStripCases) {
    it(`strips the prefix: GET ${requested} reaches the gateway as ${forwarded}`, async () => {
      const res = await httpRequest(serverPort, {
        path: requested,
        headers: { cookie },
      });
      expect(res.status).toBe(200);
      expect(res.headers["x-fake-gateway"]).toBe("yes");
      expect(JSON.parse(res.body.toString("utf8")).path).toBe(forwarded);
      expect(gatewayState.requests).toHaveLength(1);
      expect(gatewayState.requests[0].url).toBe(forwarded);
      expect(gatewayState.requests[0].headers.cookie).toBeUndefined();
    });
  }
});

// Logout closes the sockets the session opened (ALPH-73 round 5). The
// terminal and chat sockets are authorized only at upgrade; this proves
// lib/server.js wires logout to both socket servers, against a real shell:
// input the terminal forwards before logout runs, and input sent after
// logout never reaches it. Its own child, because logout ends every owner
// session and the other describes share one cookie.
describe("logout closes open sockets (real process)", () => {
  let tmpDir = null;
  let server = null;
  let serverPort = 0;
  let cookie = "";

  beforeAll(async () => {
    const root = createServerRoot("ac-logout-sockets-e2e-");
    tmpDir = root.tmpDir;
    serverPort = await acquirePort();
    server = spawnServerChild({ rootDir: root.rootDir, port: serverPort });
    await waitForHealthy(serverPort, server);
    cookie = await loginForCookie(serverPort);
  }, 25000);

  afterAll(async () => {
    const exitResult = await stopServerChild(server);
    await removeTmpDir(tmpDir);
    if (exitResult && exitResult !== "timeout") {
      expect(exitResult.code).toBe(0);
    }
  }, 20000);

  const openSocket = (pathname, firstType) =>
    new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${serverPort}${pathname}`, { headers: { cookie } });
      const guard = setTimeout(() => reject(new Error(`no ${firstType} on ${pathname} within 10s`)), 10000);
      const socket = { ws };
      socket.closed = new Promise((resolveClose) => {
        ws.on("close", (code, reason) => resolveClose({ code, reason: String(reason) }));
      });
      ws.on("message", (raw) => {
        if (JSON.parse(String(raw)).type !== firstType) return;
        clearTimeout(guard);
        resolve(socket);
      });
      ws.on("error", (err) => {
        clearTimeout(guard);
        reject(err);
      });
    });

  const closedWithin = (socket, ms = 5000) =>
    Promise.race([socket.closed, sleep(ms).then(() => "still open")]);

  it("closes the terminal and chat sockets on logout, and terminal input sent after it never runs", async () => {
    const beforeMarker = path.join(tmpDir, "terminal-before-logout");
    const afterMarker = path.join(tmpDir, "terminal-after-logout");
    const terminal = await openSocket("/api/watchdog/terminal/ws", "session");
    const chat = await openSocket("/api/ws/chat", "hello");

    terminal.ws.send(JSON.stringify({ type: "input", data: `touch '${beforeMarker}'\n` }));
    for (let i = 0; i < 100 && !fs.existsSync(beforeMarker); i += 1) await sleep(100);
    expect(fs.existsSync(beforeMarker)).toBe(true);

    // Paused, the client does not read the server's close frame, so it still
    // sends: the input reaches a socket the server is already closing.
    terminal.ws.pause();
    const logout = await httpRequest(serverPort, {
      path: "/api/auth/logout",
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
    }, "{}");
    expect(logout.status).toBe(200);
    terminal.ws.send(JSON.stringify({ type: "input", data: `touch '${afterMarker}'\n` }));
    await sleep(200);
    terminal.ws.resume();

    expect(await closedWithin(terminal)).toEqual({ code: 1000, reason: "Logged out" });
    expect(await closedWithin(chat)).toEqual({ code: 1000, reason: "Logged out" });
    await sleep(1000);
    expect(fs.existsSync(afterMarker)).toBe(false);
  }, 30000);

  // GST-1806: an open Control UI tunnel is a socket the session opened too.
  // The proxy pipes raw frames, so logout destroys the pair (no close frame).
  it("closes a proxied /openclaw socket on logout, and a frame sent after it never reaches the gateway", async () => {
    resetGatewayState();
    cookie = await loginForCookie(serverPort);
    const ws = new WebSocket(`ws://127.0.0.1:${serverPort}/openclaw/ws-echo`, { headers: { cookie } });
    const closed = new Promise((resolve) => ws.on("close", (code) => resolve({ code })));
    const echoes = [];
    ws.on("message", (raw) => echoes.push(String(raw)));
    ws.on("error", () => {});
    await new Promise((resolve, reject) => {
      ws.once("open", resolve);
      ws.once("unexpected-response", (req, res) => reject(new Error(`upgrade answered ${res.statusCode}`)));
    });
    ws.send("before-logout");
    for (let i = 0; i < 100 && echoes.length === 0; i += 1) await sleep(50);
    expect(echoes).toEqual(["echo:before-logout:path=/openclaw/ws-echo"]);

    // Paused, the client does not see the server end the socket, so it still
    // sends: the frame reaches a socket logout already destroyed.
    ws.pause();
    const logout = await httpRequest(serverPort, {
      path: "/api/auth/logout",
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
    }, "{}");
    expect(logout.status).toBe(200);
    ws.send("after-logout");
    await sleep(200);
    ws.resume();

    expect(await Promise.race([closed, sleep(5000).then(() => "still open")])).toEqual({ code: 1006 });
    for (let i = 0; i < 100 && !gatewayState.wsSockets[0]?.closed; i += 1) await sleep(50);
    expect(gatewayState.wsSockets).toEqual([{ url: "/openclaw/ws-echo", closed: true }]);
    expect(gatewayState.wsMessages).toEqual(["before-logout"]);
  }, 30000);
});

describe("e2e: HTTPS canonical origin WS host/origin forwarding and gateway OAuth callbacks", () => {
  const kCanonicalOrigin = "https://app.example.test";
  const kCanonicalHost = "app.example.test";
  let serverPort = 0;
  let server = null;
  let tmpDir = null;
  let cookie = "";

  beforeAll(async () => {
    const root = createServerRoot("ac-https-oauth-e2e-");
    tmpDir = root.tmpDir;
    serverPort = await acquirePort();
    server = spawnServerChild({
      rootDir: root.rootDir,
      port: serverPort,
      env: {
        ALPHACLAW_SETUP_URL: kCanonicalOrigin,
      },
    });
    await waitForHealthy(serverPort, server);
    cookie = await loginForCookie(serverPort);
  }, 25000);

  afterAll(async () => {
    const exitResult = await stopServerChild(server);
    await removeTmpDir(tmpDir);
    if (exitResult && exitResult !== "timeout") {
      expect(exitResult.code).toBe(0);
    }
  }, 20000);

  const openWsWithHeaders = (pathname, headers, port = serverPort) =>
    new Promise((resolve, reject) => {
      const ws = new WebSocket("ws://127.0.0.1:" + port + pathname, { headers });
      ws.once("open", () => {
        ws.close();
        resolve({ status: 101 });
      });
      ws.once("unexpected-response", (_req, res) => {
        res.resume();
        resolve({ status: res.statusCode });
      });
      ws.once("error", (err) => reject(err));
    });

  it("preserves canonical HTTPS Origin and matching Host on authenticated /openclaw WS upgrades", async () => {
    resetGatewayState();
    const res = await openWsWithHeaders("/openclaw", {
      cookie,
      host: kCanonicalHost,
      origin: kCanonicalOrigin,
      "x-forwarded-proto": "https",
    });
    expect(res.status).toBe(101);
    expect(gatewayState.wsUpgradeHeaders).toHaveLength(1);
    expect(gatewayState.wsUpgradeHeaders[0].origin).toBe(kCanonicalOrigin);
    expect(gatewayState.wsUpgradeHeaders[0].host).toBe(kCanonicalHost);
  });

  it("refuses vouching for cross-origin, HTTP/trailing-dot downgrade, and sessionless non-/openclaw WS while keeping canonical and trusted CDN sessions working", async () => {
    resetGatewayState();
    const evilOrigin = await openWsWithHeaders("/openclaw", {
      cookie,
      host: kCanonicalHost,
      origin: "https://evil.example",
      "x-forwarded-proto": "https",
    });
    expect(evilOrigin.status).toBe(101);

    const httpDowngrade = await openWsWithHeaders("/openclaw", {
      cookie,
      host: kCanonicalHost,
      origin: "http://" + kCanonicalHost,
    });
    expect(httpDowngrade.status).toBe(101);

    const trailingDotDowngrade = await openWsWithHeaders("/openclaw", {
      cookie,
      host: kCanonicalHost + ".",
      origin: "http://" + kCanonicalHost + ".",
    });
    expect(trailingDotDowngrade.status).toBe(101);

    const sessionlessRoot = await openWsWithHeaders("/", {
      host: "rebind.example.test",
      origin: "https://rebind.example.test",
    });
    expect(sessionlessRoot.status).toBe(101);

    const spoofedForwardedHeaders = await openWsWithHeaders("/openclaw", {
      cookie,
      host: kCanonicalHost,
      "x-forwarded-host": "evil.example",
      "x-forwarded-proto": "http",
      origin: kCanonicalOrigin,
    });
    expect(spoofedForwardedHeaders.status).toBe(101);

    const cdnCustomDomain = await openWsWithHeaders("/openclaw", {
      cookie,
      host: kCanonicalHost,
      "x-forwarded-host": "custom.example.test",
      "x-forwarded-proto": "https",
      origin: "https://custom.example.test",
    });
    expect(cdnCustomDomain.status).toBe(101);

    expect(gatewayState.wsUpgradeHeaders).toHaveLength(6);
    expect(gatewayState.wsUpgradeHeaders[0].origin).toBe("https://evil.example");
    expect(gatewayState.wsUpgradeHeaders[0].host).toBe("127.0.0.1:" + gatewayPort);
    expect(gatewayState.wsUpgradeHeaders[1].origin).toBe("http://" + kCanonicalHost);
    expect(gatewayState.wsUpgradeHeaders[1].host).toBe("127.0.0.1:" + gatewayPort);
    expect(gatewayState.wsUpgradeHeaders[2].origin).toBe("http://" + kCanonicalHost + ".");
    expect(gatewayState.wsUpgradeHeaders[2].host).toBe("127.0.0.1:" + gatewayPort);
    // Unauthenticated sessionless non-/openclaw WS upgrade never gets canonical Origin or Host.
    expect(gatewayState.wsUpgradeHeaders[3].origin).toBe("https://rebind.example.test");
    expect(gatewayState.wsUpgradeHeaders[3].host).toBe("127.0.0.1:" + gatewayPort);
    // Forwarded headers on a canonical session are stripped and never override canonical origin/host.
    expect(gatewayState.wsUpgradeHeaders[4].origin).toBe(kCanonicalOrigin);
    expect(gatewayState.wsUpgradeHeaders[4].host).toBe(kCanonicalHost);
    expect(gatewayState.wsUpgradeHeaders[4]["x-forwarded-host"]).toBeUndefined();
    expect(gatewayState.wsUpgradeHeaders[4]["x-forwarded-proto"]).toBeUndefined();
    // Trusted proxy CDN custom domain vouches to the canonical HTTPS origin and host.
    expect(gatewayState.wsUpgradeHeaders[5].origin).toBe(kCanonicalOrigin);
    expect(gatewayState.wsUpgradeHeaders[5].host).toBe(kCanonicalHost);
    expect(gatewayState.wsUpgradeHeaders[5]["x-forwarded-host"]).toBeUndefined();
  });

  it("does not vouch spoofed X-Forwarded-Host when TRUST_PROXY_HOPS=0", async () => {
    const directRoot = createServerRoot("ac-https-oauth-direct-");
    const directPort = await acquirePort();
    const directServer = spawnServerChild({
      rootDir: directRoot.rootDir,
      port: directPort,
      env: {
        ALPHACLAW_SETUP_URL: kCanonicalOrigin,
        TRUST_PROXY_HOPS: "0",
      },
    });
    try {
      await waitForHealthy(directPort, directServer);
      const session = await loginForCookie(directPort);
      resetGatewayState();
      const wsRes = await openWsWithHeaders(
        "/openclaw",
        {
          cookie: session,
          host: kCanonicalHost,
          "x-forwarded-host": "evil.example",
          "x-forwarded-proto": "https",
          origin: "https://evil.example",
        },
        directPort,
      );
      expect(wsRes.status).toBe(101);
      expect(gatewayState.wsUpgradeHeaders).toHaveLength(1);
      expect(gatewayState.wsUpgradeHeaders[0].origin).toBe("https://evil.example");
      expect(gatewayState.wsUpgradeHeaders[0].host).toBe("127.0.0.1:" + gatewayPort);
      expect(gatewayState.wsUpgradeHeaders[0]["x-forwarded-host"]).toBeUndefined();
    } finally {
      await stopServerChild(directServer);
      await removeTmpDir(directRoot.tmpDir);
    }
  }, 25000);

  it("keeps unauthenticated /openclaw document, asset/subresource, and WS upgrades closed without reaching gateway", async () => {
    resetGatewayState();
    const docRes = await httpRequest(serverPort, {
      path: "/openclaw",
      method: "GET",
      headers: { host: kCanonicalHost, "x-forwarded-proto": "https" },
    });
    expect(docRes.status).toBe(302);
    expect(docRes.headers.location).toContain("/login");

    const assetRes = await httpRequest(serverPort, {
      path: "/openclaw/assets/index-abc.css",
      method: "GET",
      headers: { host: kCanonicalHost, "x-forwarded-proto": "https" },
    });
    expect(assetRes.status).toBe(401);

    const subresourceRes = await httpRequest(serverPort, {
      path: "/openclaw",
      method: "GET",
      headers: {
        host: kCanonicalHost,
        "x-forwarded-proto": "https",
        "sec-fetch-dest": "empty",
      },
    });
    expect(subresourceRes.status).toBe(401);

    const wsRes = await openWsWithHeaders("/openclaw", {
      host: kCanonicalHost,
      origin: kCanonicalOrigin,
      "x-forwarded-proto": "https",
    });
    expect(wsRes.status).toBe(401);
    expect(gatewayState.requests).toHaveLength(0);
    expect(gatewayState.wsUpgradeHeaders).toHaveLength(0);
  });

  it("forwards GET /oauth/provider/callback and /oauth/mcp/callback to gateway without setup auth, and blocks POST/other /oauth paths", async () => {
    resetGatewayState();
    const providerRes = await httpRequest(serverPort, {
      path: "/oauth/provider/callback?code=c1&state=s1",
      method: "GET",
      headers: {
        host: kCanonicalHost,
        "x-forwarded-proto": "https",
        "x-forwarded-for": "203.0.113.42",
      },
    });
    expect(providerRes.status).toBe(200);

    const mcpRes = await httpRequest(serverPort, {
      path: "/oauth/mcp/callback?code=c2&state=s2",
      method: "GET",
      headers: {
        host: kCanonicalHost,
        "x-forwarded-proto": "https",
        "x-forwarded-for": "203.0.113.43",
      },
    });
    expect(mcpRes.status).toBe(200);

    const postProvider = await httpRequest(
      serverPort,
      {
        path: "/oauth/provider/callback",
        method: "POST",
        headers: {
          host: kCanonicalHost,
          "content-type": "application/json",
          "x-forwarded-for": "203.0.113.44",
        },
      },
      "{}",
    );
    expect(postProvider.status).toBe(404);

    const otherOauth = await httpRequest(serverPort, {
      path: "/oauth/other/callback?code=c3&state=s3",
      method: "GET",
      headers: {
        host: kCanonicalHost,
        "x-forwarded-for": "203.0.113.45",
      },
    });
    expect(otherOauth.status).toBe(404);

    expect(gatewayState.requests.map((r) => ({ method: r.method, url: r.url, xff: r.headers["x-forwarded-for"] }))).toEqual([
      { method: "GET", url: "/oauth/provider/callback?code=c1&state=s1", xff: "203.0.113.42" },
      { method: "GET", url: "/oauth/mcp/callback?code=c2&state=s2", xff: "203.0.113.43" },
    ]);
  });
});
