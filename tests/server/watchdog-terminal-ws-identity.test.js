const { EventEmitter } = require("events");

const {
  createWatchdogTerminalWsBridge,
} = require("../../lib/server/watchdog-terminal-ws");
const { kIdentityUserHeader } = require("../../lib/server/proxy-identity");

const createBridge = ({
  resolveProxyIdentity,
  resolveRequestIdentity = () => null,
  isAuthorizedRequest = vi.fn(() => true),
  getTrustedBrowserOrigin = () => "https://myclaw.up.railway.app",
}) => {
  const server = new EventEmitter();
  const proxied = [];
  const proxy = {
    ws: vi.fn((req, _socket, _head, options) => {
      proxied.push({ url: req.url, headers: { ...req.headers }, options: { ...options } });
    }),
  };
  createWatchdogTerminalWsBridge({
    server,
    proxy,
    getGatewayUrl: () => "http://127.0.0.1:18789",
    isAuthorizedRequest,
    watchdogTerminal: { createOrReuseSession: () => null, subscribe: () => ({}) },
    chatWsService: null,
    resolveProxyIdentity,
    resolveRequestIdentity,
    getTrustedBrowserOrigin,
  });
  return { server, proxy, proxied, isAuthorizedRequest };
};

const createSocket = (overrides = {}) => ({
  write: vi.fn(),
  destroy: vi.fn(),
  on: vi.fn(),
  ...overrides,
});

describe("server/watchdog-terminal-ws catch-all proxy identity", () => {
  it("always strips inbound identity headers and the setup_token cookie", () => {
    const { server, proxied } = createBridge({
      resolveProxyIdentity: () => null,
    });
    const req = {
      url: "/",
      headers: {
        host: "localhost",
        [kIdentityUserHeader]: "attacker",
        "x-forwarded-user": "attacker@example.com",
        cookie: "setup_token=abc; theme=dark",
      },
    };
    server.emit("upgrade", req, createSocket(), Buffer.alloc(0));
    expect(proxied).toHaveLength(1);
    expect(proxied[0].headers[kIdentityUserHeader]).toBeUndefined();
    expect(proxied[0].headers["x-forwarded-user"]).toBeUndefined();
    expect(proxied[0].headers.cookie).toBe("theme=dark");
  });

  it("injects the operator identity when the session resolves", () => {
    const { server, proxied } = createBridge({
      resolveProxyIdentity: () => ({ id: "garry" }),
    });
    const req = {
      url: "/openclaw/ws",
      headers: {
        host: "localhost",
        cookie: "setup_token=abc",
        [kIdentityUserHeader]: "attacker",
      },
    };
    server.emit("upgrade", req, createSocket(), Buffer.alloc(0));
    expect(proxied).toHaveLength(1);
    expect(proxied[0].headers[kIdentityUserHeader]).toBe("garry");
    expect(proxied[0].headers.cookie).toBeUndefined();
  });

  it("still proxies when identity resolution throws", () => {
    const { server, proxied } = createBridge({
      resolveProxyIdentity: () => {
        throw new Error("boom");
      },
    });
    server.emit(
      "upgrade",
      { url: "/node-desktop/attach", headers: { host: "localhost" } },
      createSocket(),
      Buffer.alloc(0),
    );
    expect(proxied).toHaveLength(1);
    expect(proxied[0].headers[kIdentityUserHeader]).toBeUndefined();
  });
});

describe("server/watchdog-terminal-ws catch-all client locality", () => {
  const upgradeFrom = (remoteAddress, headers, resolveRequestIdentity = () => null) => {
    const server = new EventEmitter();
    const proxied = [];
    createWatchdogTerminalWsBridge({
      server,
      proxy: { ws: vi.fn((req) => proxied.push({ ...req.headers })) },
      getGatewayUrl: () => "http://127.0.0.1:18789",
      isAuthorizedRequest: () => true,
      watchdogTerminal: { createOrReuseSession: () => null, subscribe: () => ({}) },
      resolveRequestIdentity,
    });
    server.emit("upgrade", { url: "/", socket: { remoteAddress }, headers: { host: "claw.example.com", ...headers } }, createSocket({ once: vi.fn() }), Buffer.alloc(0));
    expect(proxied).toHaveLength(1);
    return proxied[0];
  };

  it("presents a sessionless upgrade from a public address as that remote client", () => {
    expect(upgradeFrom("198.51.100.44", {})["x-forwarded-for"]).toBe("198.51.100.44");
  });

  it("leaves a loopback upgrade with no forwarded headers local", () => {
    expect(upgradeFrom("127.0.0.1", {})["x-forwarded-for"]).toBeUndefined();
  });

  it("leaves a signed-in session's upgrade as it was", () => {
    expect(upgradeFrom("198.51.100.45", {}, () => ({ memberId: null }))["x-forwarded-for"]).toBeUndefined();
  });
});

describe("server/watchdog-terminal-ws catch-all browser Origin", () => {
  const upgrade = (headers, { socket = { remoteAddress: "127.0.0.1" } } = {}) => {
    const { server, proxied } = createBridge({ resolveProxyIdentity: () => null });
    server.emit("upgrade", { url: "/openclaw", socket, headers }, createSocket(), Buffer.alloc(0));
    expect(proxied).toHaveLength(1);
    return proxied[0].headers;
  };

  it("presents a same-origin Control UI connect with the canonical allowlisted origin (any hostname works)", () => {
    expect(upgrade({ host: "claw.example.com", origin: "https://claw.example.com" }).origin).toBe(
      "https://myclaw.up.railway.app",
    );
  });

  it("vouches via X-Forwarded-Host before the forwarded evidence is stripped", () => {
    const headers = upgrade({
      host: "internal-svc:8080",
      "x-forwarded-host": "claw.example.com",
      origin: "https://claw.example.com",
    });
    expect(headers.origin).toBe("https://myclaw.up.railway.app");
    expect(headers["x-forwarded-host"]).toBeUndefined();
  });

  it("forwards a cross-origin Origin untouched for the gateway's allowlist to judge", () => {
    expect(upgrade({ host: "claw.example.com", origin: "https://evil.example" }).origin).toBe(
      "https://evil.example",
    );
  });

  it("preserves the vouched canonical Host with changeOrigin:false so gateway same-host browser auth passes", () => {
    const { server, proxied } = createBridge({ resolveProxyIdentity: () => null });
    server.emit(
      "upgrade",
      {
        url: "/openclaw",
        socket: { remoteAddress: "127.0.0.1" },
        headers: {
          host: "myclaw.up.railway.app",
          origin: "https://myclaw.up.railway.app",
          "x-forwarded-proto": "https",
        },
      },
      createSocket(),
      Buffer.alloc(0),
    );
    expect(proxied).toHaveLength(1);
    expect(proxied[0].headers.origin).toBe("https://myclaw.up.railway.app");
    expect(proxied[0].headers.host).toBe("myclaw.up.railway.app");
    expect(proxied[0].options.changeOrigin).toBe(false);
  });

  it("does not vouch or preserve Host for cross-origin, HTTP downgrade, or untrusted X-Forwarded-Host", () => {
    const cases = [
      {
        label: "cross-origin",
        socket: { remoteAddress: "127.0.0.1" },
        headers: { host: "myclaw.up.railway.app", origin: "https://evil.example" },
        expectedOrigin: "https://evil.example",
      },
      {
        label: "http downgrade of canonical https origin",
        socket: { remoteAddress: "127.0.0.1" },
        headers: { host: "myclaw.up.railway.app", origin: "http://myclaw.up.railway.app" },
        expectedOrigin: "http://myclaw.up.railway.app",
      },
      {
        label: "trailing-dot http downgrade of canonical https origin",
        socket: { remoteAddress: "127.0.0.1" },
        headers: { host: "myclaw.up.railway.app.", origin: "http://myclaw.up.railway.app." },
        expectedOrigin: "http://myclaw.up.railway.app.",
      },
      {
        label: "untrusted public peer spoofing X-Forwarded-Host",
        socket: { remoteAddress: "198.51.100.7" },
        headers: {
          host: "internal-svc:8080",
          "x-forwarded-host": "evil.example",
          origin: "https://evil.example",
        },
        expectedOrigin: "https://evil.example",
      },
      {
        label: "socket-less request spoofing X-Forwarded-Host fails closed",
        socket: undefined,
        headers: {
          host: "internal-svc:8080",
          "x-forwarded-host": "evil.example",
          origin: "https://evil.example",
        },
        expectedOrigin: "https://evil.example",
      },
    ];
    for (const tc of cases) {
      const { server, proxied } = createBridge({ resolveProxyIdentity: () => null });
      server.emit("upgrade", { url: "/openclaw", ...(tc.socket ? { socket: tc.socket } : {}), headers: tc.headers }, createSocket(), Buffer.alloc(0));
      expect(proxied, tc.label).toHaveLength(1);
      expect(proxied[0].headers.origin, tc.label).toBe(tc.expectedOrigin);
      expect(proxied[0].options.changeOrigin, tc.label).toBeUndefined();
      expect(proxied[0].headers["x-forwarded-host"], tc.label).toBeUndefined();
    }
  });

  it("keeps changeOrigin default when remote HTTPS or non-3000 port maps onto http://localhost:3000 fallback", () => {
    const cases = [
      {
        label: "remote HTTPS behind nginx without ALPHACLAW_SETUP_URL",
        headers: {
          host: "localhost:3000",
          "x-forwarded-host": "my-vps.example.com",
          "x-forwarded-proto": "https",
          origin: "https://my-vps.example.com",
        },
        expectedHost: "localhost:3000",
      },
      {
        label: "remote HTTPS preserving Host without ALPHACLAW_SETUP_URL",
        headers: {
          host: "my-vps.example.com",
          "x-forwarded-proto": "https",
          origin: "https://my-vps.example.com",
        },
        expectedHost: "my-vps.example.com",
      },
      {
        label: "local non-3000 port mapped onto localhost:3000 fallback",
        headers: {
          host: "localhost:8080",
          origin: "http://localhost:8080",
        },
        expectedHost: "localhost:8080",
      },
    ];
    for (const tc of cases) {
      const { server, proxied } = createBridge({
        resolveProxyIdentity: () => null,
        getTrustedBrowserOrigin: () => "http://localhost:3000",
      });
      server.emit(
        "upgrade",
        { url: "/openclaw", socket: { remoteAddress: "127.0.0.1" }, headers: tc.headers },
        createSocket(),
        Buffer.alloc(0),
      );
      expect(proxied, tc.label).toHaveLength(1);
      expect(proxied[0].headers.origin, tc.label).toBe("http://localhost:3000");
      expect(proxied[0].headers.host, tc.label).toBe(tc.expectedHost);
      expect(proxied[0].options.changeOrigin, tc.label).toBeUndefined();
    }
  });

  it("preserves Host for direct loopback on exact http://localhost:3000 and CDN-fronted HTTPS PaaS custom domains", () => {
    const local = createBridge({
      resolveProxyIdentity: () => null,
      getTrustedBrowserOrigin: () => "http://localhost:3000",
    });
    local.server.emit(
      "upgrade",
      {
        url: "/openclaw",
        socket: { remoteAddress: "127.0.0.1" },
        headers: { host: "localhost:3000", origin: "http://localhost:3000" },
      },
      createSocket(),
      Buffer.alloc(0),
    );
    expect(local.proxied).toHaveLength(1);
    expect(local.proxied[0].headers.origin).toBe("http://localhost:3000");
    expect(local.proxied[0].headers.host).toBe("localhost:3000");
    expect(local.proxied[0].options.changeOrigin).toBe(false);

    const cdn = createBridge({
      resolveProxyIdentity: () => null,
      getTrustedBrowserOrigin: () => "https://my-app.onrender.com",
    });
    cdn.server.emit(
      "upgrade",
      {
        url: "/openclaw",
        socket: { remoteAddress: "10.0.0.5" },
        headers: {
          host: "my-app.onrender.com",
          "x-forwarded-host": "claw.mycompany.com",
          "x-forwarded-proto": "https",
          origin: "https://claw.mycompany.com",
        },
      },
      createSocket(),
      Buffer.alloc(0),
    );
    expect(cdn.proxied).toHaveLength(1);
    expect(cdn.proxied[0].headers.origin).toBe("https://my-app.onrender.com");
    expect(cdn.proxied[0].headers.host).toBe("my-app.onrender.com");
    expect(cdn.proxied[0].options.changeOrigin).toBe(false);
    expect(cdn.proxied[0].headers["x-forwarded-host"]).toBeUndefined();
  });

  it("does not forward canonical HTTPS Host on plain-HTTP non-canonical /openclaw upgrades", () => {
    const { server, proxied } = createBridge({ resolveProxyIdentity: () => null });
    server.emit(
      "upgrade",
      {
        url: "/openclaw",
        socket: { remoteAddress: "127.0.0.1" },
        headers: {
          host: "203.0.113.9:3000",
          origin: "http://203.0.113.9:3000",
        },
      },
      createSocket(),
      Buffer.alloc(0),
    );
    expect(proxied).toHaveLength(1);
    expect(proxied[0].headers.origin).toBe("https://myclaw.up.railway.app");
    expect(proxied[0].headers.host).toBe("203.0.113.9:3000");
    expect(proxied[0].options.changeOrigin).toBeUndefined();
  });

  it("never rewrites Origin or Host on unauthenticated sessionless non-/openclaw WS upgrades", () => {
    for (const pathname of ["/", "/__openclaw__/ws", "/desktop/observe", "/browser/screencast", "/node-desktop/attach"]) {
      const { server, proxied } = createBridge({
        resolveProxyIdentity: () => null,
        resolveRequestIdentity: () => null,
      });
      server.emit(
        "upgrade",
        {
          url: pathname,
          socket: { remoteAddress: "127.0.0.1" },
          headers: {
            host: "rebind.attacker.example:3000",
            origin: "http://rebind.attacker.example:3000",
          },
        },
        createSocket(),
        Buffer.alloc(0),
      );
      expect(proxied, pathname).toHaveLength(1);
      expect(proxied[0].headers.origin, pathname).toBe("http://rebind.attacker.example:3000");
      expect(proxied[0].headers.host, pathname).toBe("rebind.attacker.example:3000");
      expect(proxied[0].options.changeOrigin, pathname).toBeUndefined();
    }

    // A session-bearing non-/openclaw upgrade over HTTPS still vouches canonical Origin + Host.
    const authed = createBridge({
      resolveProxyIdentity: () => null,
      resolveRequestIdentity: () => ({ memberId: "m1" }),
    });
    authed.server.emit(
      "upgrade",
      {
        url: "/",
        socket: { remoteAddress: "127.0.0.1" },
        headers: {
          host: "claw.example.com",
          origin: "https://claw.example.com",
          "x-forwarded-proto": "https",
        },
      },
      createSocket({ once: vi.fn() }),
      Buffer.alloc(0),
    );
    expect(authed.proxied).toHaveLength(1);
    expect(authed.proxied[0].headers.origin).toBe("https://myclaw.up.railway.app");
    expect(authed.proxied[0].headers.host).toBe("myclaw.up.railway.app");
    expect(authed.proxied[0].options.changeOrigin).toBe(false);
  });
});

// Fix wave F009/F204: the upgrade handler runs pre-auth for every client on
// the network. A malformed Host header or request-target used to throw
// ERR_INVALID_URL out of the 'upgrade' listener — an uncaughtException that
// gracefulExit(1)'d the whole server.
describe("server/watchdog-terminal-ws malformed upgrade requests (pre-auth crash)", () => {
  const malformed = [
    ["Host with a space", { url: "/openclaw/ws", headers: { host: "a b" } }],
    ["unterminated IPv6 Host", { url: "/openclaw/ws", headers: { host: "[::1" } }],
    ["protocol-relative bad request-target", { url: "//[", headers: { host: "localhost" } }],
  ];

  for (const [label, req] of malformed) {
    it(`answers 400 and destroys the socket instead of throwing (${label})`, () => {
      const { server, proxy, isAuthorizedRequest } = createBridge({
        resolveProxyIdentity: () => null,
      });
      const socket = createSocket();
      expect(() => server.emit("upgrade", req, socket, Buffer.alloc(0))).not.toThrow();
      expect(socket.write).toHaveBeenCalledTimes(1);
      expect(String(socket.write.mock.calls[0][0])).toMatch(/^HTTP\/1\.1 400 Bad Request\r\n/);
      expect(socket.destroy).toHaveBeenCalledTimes(1);
      expect(proxy.ws).not.toHaveBeenCalled();
      // Rejected BEFORE any auth work: the auth hook never sees the request.
      expect(isAuthorizedRequest).not.toHaveBeenCalled();
    });
  }

  it("attaches a socket error listener before anything else (EPIPE is no longer fatal)", () => {
    const { server } = createBridge({ resolveProxyIdentity: () => null });
    const socket = createSocket();
    server.emit(
      "upgrade",
      { url: "/openclaw/ws", headers: { host: "localhost" } },
      socket,
      Buffer.alloc(0),
    );
    expect(socket.on).toHaveBeenCalledWith("error", expect.any(Function));
    expect(() => socket.on.mock.calls[0][1](new Error("EPIPE"))).not.toThrow();
  });

  it("does not throw when the 400 write itself fails on a dead socket", () => {
    const { server } = createBridge({ resolveProxyIdentity: () => null });
    const socket = createSocket({
      write: vi.fn(() => {
        throw Object.assign(new Error("EPIPE"), { code: "EPIPE" });
      }),
    });
    expect(() =>
      server.emit("upgrade", { url: "/ws", headers: { host: "a b" } }, socket, Buffer.alloc(0)),
    ).not.toThrow();
    expect(socket.destroy).toHaveBeenCalledTimes(1);
  });

  it("still proxies a well-formed upgrade (control)", () => {
    const { server, proxy } = createBridge({ resolveProxyIdentity: () => null });
    const socket = createSocket();
    server.emit(
      "upgrade",
      { url: "/openclaw/ws", headers: { host: "example.com:3000" } },
      socket,
      Buffer.alloc(0),
    );
    expect(proxy.ws).toHaveBeenCalledTimes(1);
    expect(socket.destroy).not.toHaveBeenCalled();
  });
});
