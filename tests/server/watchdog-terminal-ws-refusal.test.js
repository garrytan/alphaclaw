const crypto = require("crypto");
const { EventEmitter } = require("events");
const http = require("http");
const net = require("net");
const httpProxy = require("http-proxy-3");
const { WebSocket, WebSocketServer } = require("ws");
const {
  numOpenSockets,
} = require("http-proxy-3/dist/lib/http-proxy/passes/ws-incoming");

const {
  createWatchdogTerminalWsBridge,
} = require("../../lib/server/watchdog-terminal-ws");
const { kLogoutEvent } = require("../../lib/server/logout-sockets");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const waitForZeroOpenSockets = async (timeoutMs = 1000) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline && numOpenSockets() > 0) {
    await sleep(10);
  }
  return numOpenSockets();
};

const connectWs = (url, { headers = {}, timeoutMs = 1200 } = {}) =>
  new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers });
    const timer = setTimeout(() => {
      ws.terminate();
      reject(new Error(`WebSocket handshake timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    ws.once("open", () => {
      clearTimeout(timer);
      resolve({ outcome: "open", ws });
    });
    ws.once("unexpected-response", (_req, res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => {
        clearTimeout(timer);
        resolve({
          outcome: "unexpected-response",
          statusCode: res.statusCode,
          statusMessage: res.statusMessage,
          headers: res.headers,
          body: Buffer.concat(chunks).toString("utf8"),
        });
      });
    });
    ws.once("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });

describe("server/watchdog-terminal-ws upstream non-101 refusal forwarding", () => {
  let cleanups;
  let upstreamSockets;
  let proxyErrors;
  let authSessionEvents;
  let frontPort;
  let upstreamHandler;

  beforeEach(async () => {
    cleanups = [];
    upstreamSockets = [];
    proxyErrors = [];
    authSessionEvents = new EventEmitter();

    const upstreamWss = new WebSocketServer({ noServer: true });
    upstreamWss.on("connection", (ws, req) => {
      ws.on("message", (raw) => ws.send(`echo:${raw}:${req.url}`));
    });
    cleanups.push(() => new Promise((resolve) => upstreamWss.close(resolve)));

    upstreamHandler = (req, socket, head) => {
      upstreamWss.handleUpgrade(req, socket, head, (ws) => {
        upstreamWss.emit("connection", ws, req);
      });
    };

    const upstream = http.createServer();
    upstream.on("upgrade", (req, socket, head) => {
      upstreamSockets.push(socket);
      socket.on("error", () => {});
      upstreamHandler(req, socket, head);
    });
    await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    const upstreamPort = upstream.address().port;
    cleanups.push(() => {
      for (const s of upstreamSockets) {
        try {
          s.destroy();
        } catch {}
      }
      upstream.closeAllConnections?.();
      return new Promise((resolve) => upstream.close(resolve));
    });

    const proxy = httpProxy.createProxyServer({ ws: true, changeOrigin: true });
    proxy.on("error", (err, _req, res) => {
      proxyErrors.push(err?.code || err?.message || String(err));
      try {
        res?.destroy?.();
      } catch {}
    });

    const frontSockets = [];
    const front = http.createServer();
    front.on("connection", (sock) => frontSockets.push(sock));
    createWatchdogTerminalWsBridge({
      server: front,
      proxy,
      getGatewayUrl: () => `http://127.0.0.1:${upstreamPort}`,
      isAuthorizedRequest: () => true,
      watchdogTerminal: { createOrReuseSession: () => null, subscribe: () => ({}) },
      resolveRequestIdentity: (req) =>
        req?.headers?.cookie?.includes("session=ok") ? { memberId: "member-1" } : null,
      authSessionEvents,
    });
    await new Promise((resolve) => front.listen(0, "127.0.0.1", resolve));
    frontPort = front.address().port;
    cleanups.push(() => {
      for (const s of frontSockets) {
        try {
          s.destroy();
        } catch {}
      }
      front.closeAllConnections?.();
      return new Promise((resolve) => front.close(resolve));
    });
  });

  afterEach(async () => {
    for (const cleanup of cleanups.reverse()) {
      await cleanup();
    }
  });

  it("forwards upstream 401 immediately on /browser/screencast without leaking headers or body", async () => {
    upstreamHandler = (_req, socket) => {
      socket.end(
        "HTTP/1.1 401 Unauthorized\r\n" +
          "X-Upstream-Secret: sensitive-token\r\n" +
          "Set-Cookie: upstream_session=secret\r\n" +
          "WWW-Authenticate: Bearer realm=\"internal\"\r\n" +
          "Content-Type: application/json\r\n" +
          "Content-Length: 31\r\n" +
          "Connection: close\r\n\r\n" +
          '{"error":"expired-secret-info"}',
      );
    };

    const result = await connectWs(
      `ws://127.0.0.1:${frontPort}/browser/screencast?token=expired`,
    );

    expect(result.outcome).toBe("unexpected-response");
    expect(result.statusCode).toBe(401);
    expect(result.statusMessage).toBe("Unauthorized");
    expect(result.headers).toEqual({
      "content-length": "0",
      connection: "close",
    });
    expect(result.body).toBe("");
    expect(proxyErrors).toEqual([]);
    expect(await waitForZeroOpenSockets()).toBe(0);
  });

  it.each([
    [
      403,
      "Internal Secret Reason",
      "Forbidden",
      { "content-length": "0", connection: "close" },
    ],
    [404, "Not Found", "Not Found", { "content-length": "0", connection: "close" }],
    [
      429,
      "Too Many Requests",
      "Too Many Requests",
      { "content-length": "0", connection: "close" },
    ],
    [
      503,
      "Service Unavailable",
      "Service Unavailable",
      { "content-length": "0", connection: "close" },
    ],
    [204, "No Content", "No Content", { connection: "close" }],
  ])(
    "forwards upstream %i using canonical status text and no upstream headers",
    async (status, upstreamReason, expectedReason, expectedHeaders) => {
      upstreamHandler = (_req, socket) => {
        const body = status === 204 ? "" : "upstream-body";
        const cl = status === 204 ? "" : `Content-Length: ${body.length}\r\n`;
        socket.end(
          `HTTP/1.1 ${status} ${upstreamReason}\r\n` +
            "Retry-After: 45\r\n" +
            "X-Internal-Detail: leak\r\n" +
            cl +
            "Connection: close\r\n\r\n" +
            body,
        );
      };

      const result = await connectWs(
        `ws://127.0.0.1:${frontPort}/desktop/observe?token=bad`,
      );

      expect(result.outcome).toBe("unexpected-response");
      expect(result.statusCode).toBe(status);
      expect(result.statusMessage).toBe(expectedReason);
      expect(result.headers).toEqual(expectedHeaders);
      expect(result.body).toBe("");
      expect(proxyErrors).toEqual([]);
      expect(await waitForZeroOpenSockets()).toBe(0);
    },
  );

  it("fails fast even when the upstream 401 sends a stalled chunked body", async () => {
    upstreamHandler = (_req, socket) => {
      socket.write(
        "HTTP/1.1 401 Unauthorized\r\n" +
          "Transfer-Encoding: chunked\r\n" +
          "X-Leak: secret\r\n\r\n" +
          "5\r\nhello\r\n",
      );
    };

    const result = await connectWs(
      `ws://127.0.0.1:${frontPort}/browser/screencast?token=stalled`,
    );

    expect(result.outcome).toBe("unexpected-response");
    expect(result.statusCode).toBe(401);
    expect(result.body).toBe("");
    expect(result.headers["x-leak"]).toBeUndefined();
    expect(proxyErrors).toEqual([]);
    expect(await waitForZeroOpenSockets()).toBe(0);
  });

  it("forwards upstream 401 on a session-authenticated /openclaw upgrade cleanly", async () => {
    upstreamHandler = (_req, socket) => {
      socket.end(
        "HTTP/1.1 401 Unauthorized\r\nContent-Length: 4\r\nConnection: close\r\n\r\nnope",
      );
    };

    const result = await connectWs(
      `ws://127.0.0.1:${frontPort}/openclaw/ws`,
      { headers: { cookie: "session=ok" } },
    );

    expect(result.outcome).toBe("unexpected-response");
    expect(result.statusCode).toBe(401);
    expect(result.body).toBe("");
    // Firing logout afterwards must not error on any stale tracking state.
    expect(() =>
      authSessionEvents.emit(kLogoutEvent, { kind: "member", memberId: "member-1" }),
    ).not.toThrow();
    expect(await waitForZeroOpenSockets()).toBe(0);
  });

  it("still completes normal 101 WebSocket upgrades on /browser/screencast and /openclaw", async () => {
    for (const pathname of ["/browser/screencast?token=good", "/openclaw/ws"]) {
      const headers = pathname.startsWith("/openclaw") ? { cookie: "session=ok" } : {};
      const connected = await connectWs(`ws://127.0.0.1:${frontPort}${pathname}`, {
        headers,
      });
      expect(connected.outcome).toBe("open");
      const echoed = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("no echo")), 1000);
        connected.ws.once("message", (raw) => {
          clearTimeout(timer);
          resolve(String(raw));
        });
        connected.ws.send("ping");
      });
      expect(echoed).toBe(`echo:ping:${pathname}`);
      await new Promise((resolve) => {
        connected.ws.once("close", resolve);
        connected.ws.close();
      });
    }
    expect(proxyErrors).toEqual([]);
    expect(await waitForZeroOpenSockets()).toBe(0);
  });

  it("delivers clean HTTP/1.1 401 and EOF to raw TCP clients with pipelined bytes", async () => {
    upstreamHandler = (_req, socket) => {
      socket.end(
        "HTTP/1.1 401 Unauthorized\r\nContent-Length: 6\r\nConnection: close\r\n\r\nsecret",
      );
    };

    const responseText = await new Promise((resolve, reject) => {
      const client = net.connect(frontPort, "127.0.0.1");
      const chunks = [];
      const timer = setTimeout(() => {
        client.destroy();
        reject(new Error("raw TCP refusal timed out"));
      }, 1200);
      client.on("data", (chunk) => chunks.push(chunk));
      client.on("end", () => {
        clearTimeout(timer);
        client.destroy();
        resolve(Buffer.concat(chunks).toString("utf8"));
      });
      client.on("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
      client.on("connect", () => {
        client.write(
          "GET /browser/screencast?token=bad HTTP/1.1\r\n" +
            "Host: 127.0.0.1\r\n" +
            "Upgrade: websocket\r\n" +
            "Connection: Upgrade\r\n" +
            `Sec-WebSocket-Key: ${crypto.randomBytes(16).toString("base64")}\r\n` +
            "Sec-WebSocket-Version: 13\r\n\r\n" +
            "PIPELINED_HEAD",
        );
      });
    });

    expect(responseText).toBe(
      "HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
    );
    expect(await waitForZeroOpenSockets()).toBe(0);
  });
});

describe("server/watchdog-terminal-ws non-101 proxyReqWs unit guards", () => {
  const createSyntheticHarness = ({ resolveRequestIdentity = () => null } = {}) => {
    const server = new EventEmitter();
    const proxy = new EventEmitter();
    proxy.ws = vi.fn();
    const authSessionEvents = new EventEmitter();
    createWatchdogTerminalWsBridge({
      server,
      proxy,
      getGatewayUrl: () => "http://127.0.0.1:18789",
      isAuthorizedRequest: () => true,
      watchdogTerminal: { createOrReuseSession: () => null, subscribe: () => ({}) },
      resolveRequestIdentity,
      authSessionEvents,
    });
    return { server, proxy, authSessionEvents };
  };

  const makeProxyRes = (statusCode) => {
    const res = new EventEmitter();
    res.statusCode = statusCode;
    res.resume = vi.fn();
    res.destroy = vi.fn();
    return res;
  };

  it.each([undefined, 101, 999, "bad"])(
    "falls back to 502 Bad Gateway when upstream statusCode is %s",
    (badStatus) => {
      const { proxy } = createSyntheticHarness();
      const proxyReq = new EventEmitter();
      proxyReq.destroy = vi.fn();
      const socket = {
        destroyed: false,
        writable: true,
        end: vi.fn(),
        destroySoon: vi.fn(),
        destroy: vi.fn(),
      };
      proxy.emit("proxyReqWs", proxyReq, { url: "/browser/screencast" }, socket);
      const proxyRes = makeProxyRes(badStatus);
      proxyReq.emit("response", proxyRes);

      expect(socket.end).toHaveBeenCalledWith(
        "HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
      );
      expect(socket.destroySoon).toHaveBeenCalledTimes(1);
      expect(proxyRes.resume).toHaveBeenCalledTimes(1);
      expect(proxyRes.destroy).toHaveBeenCalledTimes(1);
      expect(proxyReq.destroy).toHaveBeenCalledTimes(1);
    },
  );

  it("skips writing to an already-destroyed or non-writable client socket and still cleans up upstream", () => {
    const { proxy } = createSyntheticHarness();
    const proxyReq = new EventEmitter();
    proxyReq.destroy = vi.fn();
    const socket = {
      destroyed: false,
      writable: false,
      end: vi.fn(),
      destroySoon: vi.fn(),
      destroy: vi.fn(),
    };
    proxy.emit("proxyReqWs", proxyReq, { url: "/browser/screencast" }, socket);
    const proxyRes = makeProxyRes(401);
    proxyReq.emit("response", proxyRes);

    expect(socket.end).not.toHaveBeenCalled();
    expect(socket.destroySoon).not.toHaveBeenCalled();
    expect(socket.destroy).toHaveBeenCalledTimes(1);
    expect(proxyRes.resume).toHaveBeenCalledTimes(1);
    expect(proxyRes.destroy).toHaveBeenCalledTimes(1);
    expect(proxyReq.destroy).toHaveBeenCalledTimes(1);
  });

  it("does not write after logout already ended a tracked session socket mid-handshake", () => {
    const { server, proxy, authSessionEvents } = createSyntheticHarness({
      resolveRequestIdentity: () => ({ memberId: "member-42" }),
    });
    const socket = new EventEmitter();
    socket.destroyed = false;
    socket.writable = true;
    socket.end = vi.fn();
    socket.destroySoon = vi.fn();
    socket.destroy = vi.fn();

    server.emit(
      "upgrade",
      { url: "/openclaw/ws", headers: { host: "localhost", cookie: "setup_token=t" } },
      socket,
      Buffer.alloc(0),
    );
    const proxyReq = new EventEmitter();
    proxyReq.destroy = vi.fn();
    proxy.emit("proxyReqWs", proxyReq, { url: "/openclaw/ws" }, socket);

    // Logout fires before upstream responds (mock destroy does not flip destroyed).
    authSessionEvents.emit(kLogoutEvent, { kind: "member", memberId: "member-42" });

    const proxyRes = makeProxyRes(401);
    proxyReq.emit("response", proxyRes);

    expect(socket.end).not.toHaveBeenCalled();
    expect(proxyRes.resume).toHaveBeenCalledTimes(1);
    expect(proxyRes.destroy).toHaveBeenCalledTimes(1);
    expect(proxyReq.destroy).toHaveBeenCalledTimes(1);
  });

  it("handles a synchronous EPIPE from socket.end without throwing and destroys both halves", () => {
    const { proxy } = createSyntheticHarness();
    const proxyReq = new EventEmitter();
    proxyReq.destroy = vi.fn();
    const socket = {
      destroyed: false,
      writable: true,
      end: vi.fn(() => {
        throw Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
      }),
      destroySoon: vi.fn(),
      destroy: vi.fn(),
    };
    proxy.emit("proxyReqWs", proxyReq, { url: "/browser/screencast" }, socket);
    const proxyRes = makeProxyRes(401);

    expect(() => proxyReq.emit("response", proxyRes)).not.toThrow();
    expect(socket.destroySoon).not.toHaveBeenCalled();
    expect(socket.destroy).toHaveBeenCalledTimes(1);
    expect(proxyRes.resume).toHaveBeenCalledTimes(1);
    expect(proxyRes.destroy).toHaveBeenCalledTimes(1);
    expect(proxyReq.destroy).toHaveBeenCalledTimes(1);
  });
});
