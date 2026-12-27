const http = require("http");
const { WebSocketServer } = require("ws");
const { applyProxyIdentity, resolveWsClientIp } = require("./proxy-identity");
const { isTrustedProxyPeer } = require("./login-client-ip");
const { kTrustProxyHops } = require("./constants");
const {
  isUnsafeGatewayProxyPath,
  kControlUiBasePath,
  resolveGatewayBrowserOrigin,
  resolveGatewayForwardedHost,
} = require("./control-ui-mount");
const {
  kLogoutEvent,
  isSocketEndedByLogout,
  closeLoggedOutSocket,
} = require("./logout-sockets");
const {
  classifyBrowserOrigin,
  kOriginMismatchBody,
  logOriginRefusal,
} = require("./origin-guard");

const kWatchdogTerminalWsPath = "/api/watchdog/terminal/ws";
const kChatWsPath = "/api/ws/chat";

// The gateway WebSocket paths the catch-all forwards (ALPH-71 L-1); any other
// upgrade is 404 here instead of reaching the gateway unauthenticated.
//   /openclaw, /openclaw/*      the Control UI (cookie-checked above)
//   /                           the gateway root: `openclaw node run`, remote
//                               CLI and app clients (gateway.remote.url)
//   /__openclaw__/*             gateway namespaces: worker ingress, node worker
//                               transfers, plugin node capabilities (cap/*)
//   /node-desktop/attach,       node stream attach (ticketed)
//   /node-portal/attach
//   /desktop/observe,           viewer streams the Control UI's desktop and
//   /desktop/audio,             browser panels open with a minted token
//   /browser/screencast
//   /browser/extension          the OpenClaw Chrome extension relay
// Paths from OpenClaw 2026.10.9 (server-start's upgrade handler,
// gateway-http-route-contracts, plugin-node-capability, node-desktop-stream).
const kGatewayWsExactPaths = new Set([
  "/",
  "/node-desktop/attach",
  "/node-portal/attach",
  "/desktop/observe",
  "/desktop/audio",
  "/browser/screencast",
  "/browser/extension",
]);
const kGatewayWsNamespacePrefix = "/__openclaw__/";
const isForwardedGatewayWsPath = (pathname) =>
  pathname === kControlUiBasePath ||
  pathname.startsWith(`${kControlUiBasePath}/`) ||
  kGatewayWsExactPaths.has(pathname) ||
  pathname.startsWith(kGatewayWsNamespacePrefix);

// The client carries its fitted xterm size on the upgrade URL (#76). Only
// present params are forwarded — an absent param must NOT overwrite the
// service's recorded size with a min-clamped zero. Values are untrusted
// browser input; the service clamps them before any use.
const parseRequestedTerminalSize = (req) => {
  const requestedSize = {};
  try {
    const requestUrl = new URL(
      req?.url || "/",
      `http://${req?.headers?.host || "localhost"}`,
    );
    const colsParam = requestUrl.searchParams.get("cols");
    const rowsParam = requestUrl.searchParams.get("rows");
    if (colsParam !== null) requestedSize.cols = colsParam;
    if (rowsParam !== null) requestedSize.rows = rowsParam;
  } catch {}
  return requestedSize;
};

const createWatchdogTerminalWsBridge = ({
  server,
  proxy,
  getGatewayUrl,
  isAuthorizedRequest,
  // 4.6: the terminal runs host commands — members never get it. Defaults to
  // isAuthorizedRequest for callers predating team mode (legacy = admin).
  isAdminRequest = null,
  watchdogTerminal,
  chatWsService = null,
  resolveProxyIdentity = () => null,
  getTrustedBrowserOrigin = () => "",
  // The upgrading session's identity (routes/auth.js): its memberId is kept
  // per socket so a member's logout closes that member's sockets.
  resolveRequestIdentity = () => null,
  // Emits kLogoutEvent when a logout ends sessions (logout-sockets.js).
  authSessionEvents = null,
  // False for an upgrade that came in on the public port while the page opens
  // only over Tailscale (tailnet-page.js): no socket opens there.
  isPageRequest = () => true,
}) => {
  const watchdogTerminalWss = new WebSocketServer({ noServer: true });
  const socketMemberIds = new WeakMap();
  const endSocketOnLogout = new WeakMap();
  // Gateway upgrades opened by a session: client socket -> { memberId,
  // upstream }. The proxy pipes raw bytes, so a close frame cannot be
  // injected between the gateway's frames; logout destroys both sockets.
  const proxiedSessionSockets = new Map();
  const destroyProxiedPair = (socket, entry) => {
    entry.ended = true;
    try {
      socket.destroy();
    } catch {}
    try {
      entry.upstream?.destroy();
    } catch {}
  };
  authSessionEvents?.on(kLogoutEvent, (event) => {
    for (const socket of watchdogTerminalWss.clients) {
      endSocketOnLogout.get(socket)?.(event);
    }
    for (const [socket, entry] of proxiedSessionSockets) {
      if (isSocketEndedByLogout(event, entry.memberId)) destroyProxiedPair(socket, entry);
    }
  });
  // Forward non-101 upstream HTTP refusals to the client (http-proxy-3's WS
  // pass listens only for upgrade and error, leaving the client hanging on
  // 401/403/etc.), and track the gateway half of session-scoped upgrades when
  // 101 arrives so logout destroys both halves.
  proxy?.on?.("proxyReqWs", (proxyReq, req, socket) => {
    const entry = proxiedSessionSockets.get(socket);
    const onResponse = (proxyRes) => {
      const rawStatus = Number(proxyRes?.statusCode);
      const statusCode =
        Number.isInteger(rawStatus) && rawStatus >= 200 && rawStatus <= 599
          ? rawStatus
          : 502;
      const statusText = http.STATUS_CODES[statusCode] || "Error";
      const contentLength =
        statusCode === 204 || statusCode === 304 ? "" : "Content-Length: 0\r\n";
      const responseHead = `HTTP/1.1 ${statusCode} ${statusText}\r\n${contentLength}Connection: close\r\n\r\n`;
      let wrote = false;
      if (!entry?.ended && socket && !socket.destroyed && socket.writable) {
        try {
          if (typeof socket.end === "function") {
            socket.end(responseHead);
            wrote = true;
          } else if (typeof socket.write === "function") {
            socket.write(responseHead);
          }
        } catch {}
      }
      try {
        if (wrote && typeof socket?.destroySoon === "function") {
          socket.destroySoon();
        } else {
          socket?.destroy?.();
        }
      } catch {}
      try {
        proxyRes?.on?.("error", () => {});
      } catch {}
      try {
        proxyRes?.resume?.();
      } catch {}
      try {
        proxyRes?.destroy?.();
      } catch {}
      try {
        proxyReq?.destroy?.();
      } catch {}
    };
    proxyReq?.once?.("response", onResponse);
    proxyReq?.once?.("upgrade", (proxyRes, proxySocket) => {
      proxyReq?.off?.("response", onResponse);
      if (!entry) return;
      entry.upstream = proxySocket;
      if (entry.ended) destroyProxiedPair(socket, entry);
    });
  });

  watchdogTerminalWss.on("connection", (socket, req) => {
    let closed = false;
    const memberId = socketMemberIds.get(socket) || null;
    endSocketOnLogout.set(socket, (event) => {
      if (!isSocketEndedByLogout(event, memberId)) return;
      closed = true;
      closeLoggedOutSocket(socket);
    });
    const terminalSession = watchdogTerminal.createOrReuseSession(
      parseRequestedTerminalSize(req),
    );
    const sessionId = String(terminalSession?.id || "");
    if (!sessionId) {
      socket.close(1011, "No terminal session");
      return;
    }

    const send = (payload = {}) => {
      if (closed || socket.readyState !== 1) return;
      socket.send(JSON.stringify(payload));
    };

    send({
      type: "session",
      session: terminalSession,
    });

    const subscription = watchdogTerminal.subscribe({
      sessionId,
      replayBuffer: false,
      tailLines: 1,
      onEvent: (event) => {
        if (event?.type === "output") {
          send({ type: "output", data: String(event.data || "") });
          return;
        }
        if (event?.type === "exit") {
          send({
            type: "exit",
            code: event.code ?? null,
            signal: event.signal ?? null,
          });
        }
      },
    });
    if (!subscription.ok) {
      socket.close(1011, "Terminal subscribe failed");
      return;
    }

    socket.on("message", (rawData) => {
      if (closed) return;
      let payload = null;
      try {
        payload = JSON.parse(String(rawData || ""));
      } catch {
        return;
      }
      const messageType = String(payload?.type || "");
      if (messageType !== "input") return;
      const data = String(payload?.data || "");
      if (!data) return;
      watchdogTerminal.writeInput({ sessionId, input: data });
    });

    socket.on("close", () => {
      closed = true;
      subscription.unsubscribe();
    });
    socket.on("error", () => {
      closed = true;
      subscription.unsubscribe();
    });
  });

  // Pre-auth hardening (fix wave F009/F204). This handler runs for EVERY
  // upgrade request before any auth check, so it must never throw: an
  // uncaught exception here is process-wide (uncaughtException →
  // gracefulExit(1)), taking AlphaClaw and the managed gateway down on a
  // single malformed request. Two things could throw: `new URL()` on a
  // malformed Host header or request-target (ERR_INVALID_URL), and a write
  // to a socket the client already reset (EPIPE surfaces as an 'error'
  // event, which is fatal without a listener).
  const rejectUpgrade = (socket, statusLine, body, contentType = "text/plain") => {
    try {
      socket.write(
        `HTTP/1.1 ${statusLine}\r\nContent-Type: ${contentType}\r\nConnection: close\r\n\r\n${body}`,
      );
    } catch {}
    try {
      socket.destroy();
    } catch {}
  };

  const resolveUpgradeSession = (req) => {
    try {
      return resolveRequestIdentity({ headers: req.headers }) || null;
    } catch {
      return null;
    }
  };
  const resolveUpgradeMemberId = (req) => resolveUpgradeSession(req)?.memberId || null;

  server.on("upgrade", (req, socket, head) => {
    if (typeof socket?.on === "function") socket.on("error", () => {});
    if (!isPageRequest(req)) {
      rejectUpgrade(socket, "403 Forbidden", "Forbidden");
      return;
    }
    let requestUrl;
    try {
      requestUrl = new URL(
        req.url || "/",
        `http://${req.headers?.host || "localhost"}`,
      );
    } catch {
      rejectUpgrade(socket, "400 Bad Request", "Bad Request");
      return;
    }
    // Traversal guard on the RAW request-target, for EVERY upgrade: `new URL()`
    // above already collapsed `..` (and turned `\` into `/`) out of
    // `pathname`, which is exactly how a `/openclaw/../x` or `/openclaw\..`
    // upgrade would slip past the /openclaw auth branch below and reach the
    // gateway on another path. No legitimate upgrade target here carries a
    // dot segment or a backslash (/api/watchdog/terminal/ws, /api/ws/chat,
    // /openclaw, the gateway root), so the guard is unconditional rather than
    // prefix-gated — a prefix test on the raw bytes has the same blind spots
    // it is trying to close. Same predicate as routes/proxy.js.
    if (isUnsafeGatewayProxyPath(req.url)) {
      rejectUpgrade(socket, "404 Not Found", "Not Found");
      return;
    }
    if (
      requestUrl.pathname.startsWith("/openclaw") ||
      requestUrl.pathname === kWatchdogTerminalWsPath ||
      requestUrl.pathname === kChatWsPath
    ) {
      const upgradeReq = {
        headers: req.headers,
        path: requestUrl.pathname,
        query: Object.fromEntries(requestUrl.searchParams.entries()),
      };
      if (!isAuthorizedRequest(upgradeReq)) {
        socket.write(
          "HTTP/1.1 401 Unauthorized\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\nUnauthorized",
        );
        socket.destroy();
        return;
      }
    }
    // The terminal and chat sockets ride the session cookie alone (the agent
    // bearer is never admitted on an upgrade), and a browser always sends
    // Origin on one: a page on another site must not open them (L-4).
    if (
      (requestUrl.pathname === kWatchdogTerminalWsPath ||
        requestUrl.pathname === kChatWsPath) &&
      classifyBrowserOrigin({
        headers: req.headers,
        trustedOrigin: getTrustedBrowserOrigin(),
        trustForwardedHost: isTrustedProxyPeer(req),
      }) === "cross"
    ) {
      logOriginRefusal({
        surface: "ws",
        method: "GET",
        path: requestUrl.pathname,
        headers: req.headers,
        actor: "human",
      });
      rejectUpgrade(socket, "403 Forbidden", JSON.stringify(kOriginMismatchBody), "application/json");
      return;
    }
    if (requestUrl.pathname === kWatchdogTerminalWsPath) {
      const adminCheck =
        typeof isAdminRequest === "function"
          ? isAdminRequest
          : isAuthorizedRequest;
      if (
        !adminCheck({
          headers: req.headers,
          path: requestUrl.pathname,
          query: Object.fromEntries(requestUrl.searchParams.entries()),
        })
      ) {
        socket.write(
          "HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\nAdmin access required",
        );
        socket.destroy();
        return;
      }
      const memberId = resolveUpgradeMemberId(req);
      watchdogTerminalWss.handleUpgrade(req, socket, head, (ws) => {
        socketMemberIds.set(ws, memberId);
        watchdogTerminalWss.emit("connection", ws, req);
      });
      return;
    }
    if (requestUrl.pathname === kChatWsPath) {
      const adminCheck =
        typeof isAdminRequest === "function"
          ? isAdminRequest
          : isAuthorizedRequest;
      if (
        !adminCheck({
          headers: req.headers,
          path: requestUrl.pathname,
          query: Object.fromEntries(requestUrl.searchParams.entries()),
        })
      ) {
        socket.write(
          "HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\nAdmin access required",
        );
        socket.destroy();
        return;
      }
      if (!chatWsService || typeof chatWsService.handleUpgrade !== "function") {
        socket.write(
          "HTTP/1.1 503 Service Unavailable\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\nChat websocket unavailable",
        );
        socket.destroy();
        return;
      }
      chatWsService.handleUpgrade(req, socket, head, {
        memberId: resolveUpgradeMemberId(req),
      });
      return;
    }
    if (!isForwardedGatewayWsPath(requestUrl.pathname)) {
      rejectUpgrade(socket, "404 Not Found", "Not Found");
      return;
    }
    // Catch-all WS proxy to the gateway. Same boundary rules as the HTTP
    // proxy: ALWAYS strip inbound identity headers + the setup_token cookie,
    // inject the operator identity only for a resolved operator session.
    let operator = null;
    try {
      operator = resolveProxyIdentity(req);
    } catch {
      operator = null;
    }
    // Raw upgrade requests have no Express req.ip — apply the same trust-proxy
    // hop logic manually so a member's rebuilt X-Forwarded-For carries the
    // real client, not the ingress. Inbound XFF is read here BEFORE the strip.
    const clientIp = resolveWsClientIp({
      remoteAddress: req.socket?.remoteAddress || "",
      xForwardedFor: req.headers?.["x-forwarded-for"] || "",
      trustProxyHops: kTrustProxyHops,
    });
    // A socket a session opened ends with that session, so it is tracked
    // before applyProxyIdentity strips the cookie. An upgrade with no session
    // (a client authenticating to the gateway itself) has none to end.
    const session = resolveUpgradeSession(req);
    if (session) {
      proxiedSessionSockets.set(socket, { memberId: session.memberId || null, upstream: null, ended: false });
      socket.once("close", () => proxiedSessionSockets.delete(socket));
    }
    // Same-origin Control UI connects from any hostname (control-ui-mount.js);
    // read before applyProxyIdentity strips X-Forwarded-Host. Only vouch when
    // AlphaClaw authenticated the upgrade (/openclaw passed isAuthorizedRequest
    // above, or another gateway WS path carries a resolved AlphaClaw session),
    // so unauthenticated sessionless upgrades (/, /__openclaw__/*, etc.) never
    // get canonical Origin/Host rewritten.
    const isControlUiPath =
      requestUrl.pathname === kControlUiBasePath ||
      requestUrl.pathname.startsWith(`${kControlUiBasePath}/`);
    const canVouchBrowserOrigin = isControlUiPath || Boolean(session);
    const gatewayOrigin = canVouchBrowserOrigin
      ? resolveGatewayBrowserOrigin({
          headers: req.headers,
          trustedOrigin: getTrustedBrowserOrigin(),
          trustForwardedHost: isTrustedProxyPeer(req),
        })
      : null;
    const gatewayHost = gatewayOrigin
      ? resolveGatewayForwardedHost({
          gatewayOrigin,
          headers: req.headers,
          remoteAddress: req.socket?.remoteAddress || "",
        })
      : null;
    // A sessionless upgrade (a phone, node or CLI authenticating to the gateway
    // itself) is presented as the remote client it is, so OpenClaw's local
    // exemptions apply only to clients on this host (proxy-identity.js).
    applyProxyIdentity(req, operator, clientIp, { sessionless: !session });
    if (gatewayOrigin) {
      req.headers.origin = gatewayOrigin;
    }
    if (gatewayHost) {
      req.headers.host = gatewayHost;
    }
    proxy.ws(req, socket, head, {
      target: getGatewayUrl(),
      ...(gatewayHost ? { changeOrigin: false } : {}),
    });
  });
};

module.exports = {
  createWatchdogTerminalWsBridge,
  parseRequestedTerminalSize,
};
