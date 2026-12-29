const http = require("http");
const net = require("net");
const { normalizeOrigin } = require("./public-origin");
const { hasProxyForwardingHeaders, isDirectLoopbackPeer, isUnsafeGatewayProxyPath } = require("./control-ui-mount");
const { htmlText } = require("./routes/oauth-callback-html");

// The page only over Tailscale (docs/tailscale-only-page.md). Off unless the
// deployment sets ALPHACLAW_TAILNET_PAGE_URL, the address Tailscale Serve gives
// this box.
//
//   Tailscale device -> tailscale serve -> 127.0.0.1:3001 (page listener) -> app
//   internet         -> platform proxy  -> 0.0.0.0:PORT   (public port)   -> gate -> app
//
// Which of the two a request came through is read from the socket it arrived
// on, never from a header, so nothing a stranger sends can claim the page
// listener. On the public port only kPublicRoutes answer. A route missing from
// that list is closed there, so a new one is closed until someone lists it.
const kPageUrlEnvKey = "ALPHACLAW_TAILNET_PAGE_URL";
const kPagePortEnvKey = "ALPHACLAW_TAILNET_PAGE_PORT";
const kDefaultPagePort = 3001;
const kOffValues = new Set(["", "off", "false", "0", "no"]);
const kListenRetryBaseMs = 2_000;
const kListenRetryMaxMs = 60_000;
const kListenNoticeAfterMs = 30_000;

// What outside services call: each checks its own token, signature or
// single-use state. Everything here runs before a sign-in and gives none.
const kPublicRoutes = Object.freeze([
  { pattern: /^\/health(?:\/ready)?\/?$/, methods: ["GET", "HEAD"], why: "platform health checks" },
  { pattern: /^\/hooks\/.+$/, why: "webhook deliveries, each with its token or signature" },
  { pattern: /^\/webhook\/.+$/, why: "webhook deliveries, each with its token or signature" },
  { pattern: /^\/gmail-pubsub\/?$/, methods: ["POST"], why: "Gmail push, with its token" },
  { pattern: /^\/oauth\/mcp\/callback(?:\/complete)?\/?$/, why: "an MCP server's sign-in returning, with its state" },
  { pattern: /^\/oauth\/provider\/callback\/?$/, why: "a model provider's sign-in returning, with its state" },
  { pattern: /^\/oauth\/[^/]+\/?$/, why: "OAuth callback aliases of webhooks" },
  { pattern: /^\/relay\/(?:mcp|key\/call)\/?$/, why: "Agent Relay clients, with their key or token" },
  { pattern: /^\/relay\/oauth\/(?:token|register|revoke)\/?$/, why: "Agent Relay clients getting a token" },
  { pattern: /^\/relay\/provenance-key\/?$/, methods: ["GET", "HEAD"], why: "public key Agent Relay clients check messages with" },
  {
    pattern: /^\/\.well-known\/oauth-(?:authorization-server(?:\/relay\/oauth)?|protected-resource(?:\/relay\/mcp)?)\/?$/,
    methods: ["GET", "HEAD"],
    why: "Agent Relay's OAuth discovery",
  },
]);

// A person's browser is sent here by another service or a link. The public port
// sends it on to the page, with the same path and query, and does nothing else.
const kPageReturnRoutes = Object.freeze([
  { pattern: /^\/auth\/(?:google|codex)\/callback\/?$/, why: "Google or Codex sign-in returning to the page" },
  { pattern: /^\/slack\/oauth\/callback\/?$/, why: "Slack sign-in returning to the page" },
  { pattern: /^\/relay\/oauth\/authorize\/?$/, why: "an app asking the owner to approve it" },
  { pattern: /^\/openclaw(?:\/.*)?$/, why: "OpenClaw's own links, which start with the public address (gateway.publicOrigin)" },
]);

// The box's own processes that call the public port on loopback. Each route
// still checks its internal secret or the agent's token.
const kLocalSecretRoutes = /^\/(?:relay\/internal|internal\/guest-writes)\/[a-z-]+$/;
const kLocalBearerRoutes = /^\/api\/.+$/;
const kNeverLocalRoutes = /^\/api\/auth(?:\/|$)/i;

const kTailnetRanges = new net.BlockList();
kTailnetRanges.addSubnet("100.64.0.0", 10, "ipv4");
kTailnetRanges.addSubnet("fd7a:115c:a1e0::", 48, "ipv6");

const isTailnetAddress = (value) => {
  const address = String(value || "").trim().replace(/^::ffff:/i, "");
  const family = net.isIP(address);
  return family !== 0 && kTailnetRanges.check(address, family === 6 ? "ipv6" : "ipv4");
};

const readTailnetPageConfig = ({ env = process.env, publicPort = null, logger = console } = {}) => {
  const raw = String(env[kPageUrlEnvKey] || "").trim();
  if (kOffValues.has(raw.toLowerCase())) return { enabled: false, pageUrl: "", port: null };
  const origin = normalizeOrigin(raw);
  const pageUrl = origin && new URL(origin).pathname === "/" ? new URL(origin).origin : "";
  if (!pageUrl) {
    logger.warn(
      `[tailnet-page] ${kPageUrlEnvKey} is not an address like https://box.example.ts.net. The page stays closed to the internet, and links to it use the public address until this is fixed.`,
    );
  }
  const rawPort = String(env[kPagePortEnvKey] || "").trim();
  let port = kDefaultPagePort;
  if (rawPort) {
    const parsed = /^\d{1,5}$/.test(rawPort) ? Number(rawPort) : 0;
    if (parsed > 0 && parsed < 65536 && parsed !== Number(publicPort)) port = parsed;
    else logger.warn(`[tailnet-page] ${kPagePortEnvKey} is not a free port number; using ${kDefaultPagePort}.`);
  }
  return { enabled: true, pageUrl, port };
};

const rawPathOf = (req) => String(req.url || "").split("?")[0];

// "public" | "return" | "local-secret" | "local-bearer" | "closed" for a
// request on the public port. Paths are compared as sent: Express also routes
// /API/... and /api/ to /api, so another spelling is closed, not guessed.
const classifyPublicPortRequest = (req) => {
  const target = String(req.url || "");
  if (!target.startsWith("/") || target.startsWith("//") || isUnsafeGatewayProxyPath(target)) return "closed";
  const path = rawPathOf(req);
  const method = String(req.method || "GET").toUpperCase();
  if (kPublicRoutes.some((route) => route.pattern.test(path) && (!route.methods || route.methods.includes(method)))) return "public";
  if (method === "GET" && kPageReturnRoutes.some((route) => route.pattern.test(path))) return "return";
  const local =
    isDirectLoopbackPeer(req.socket?.remoteAddress) &&
    isDirectLoopbackPeer(req.socket?.localAddress) &&
    !hasProxyForwardingHeaders(req.headers);
  if (!local) return "closed";
  if (kLocalSecretRoutes.test(path)) return "local-secret";
  if (kLocalBearerRoutes.test(path) && !kNeverLocalRoutes.test(path) && /^Bearer\s+\S/i.test(String(req.headers?.authorization || ""))) {
    return "local-bearer";
  }
  return "closed";
};

const kClosedMessage = "This AlphaClaw opens only on a device signed in to its owner's Tailscale network.";
const kClosedBody = Object.freeze({ error: kClosedMessage, code: "tailscale_only" });
const kClosedPageCsp = "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";

// What a browser gets on the public address. Strangers see it too: it names
// the page's address, as the kPageReturnRoutes redirects do, and nothing else.
const buildClosedPage = (pageUrl) => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>AlphaClaw has a new address</title>
<style>
:root { color-scheme: light dark; --bg: #f8f9fb; --card: #ffffff; --border: rgba(0, 0, 0, 0.1); --text: #1f2937; --bright: #111827; --muted: #57606a; --accent: #0e7490; }
@media (prefers-color-scheme: dark) {
  :root { --bg: #0d121b; --card: #0f1521; --border: rgba(255, 255, 255, 0.11); --text: #c9d1d9; --bright: #f3f4f6; --muted: #9198a1; --accent: #63ebff; }
}
* { box-sizing: border-box; }
body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 16px; background: var(--bg); color: var(--text); font: 16px/1.5 ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif; }
main { width: 100%; max-width: 520px; padding: 24px; background: var(--card); border: 1px solid var(--border); border-radius: 12px; }
h1 { margin: 0 0 8px; color: var(--bright); font-size: 22px; line-height: 28px; }
p { margin: 0; }
a { display: block; margin: 16px 0; padding: 12px 16px; border: 1px solid var(--accent); border-radius: 8px; color: var(--accent); font-weight: 600; text-align: center; overflow-wrap: anywhere; }
.note { color: var(--muted); font-size: 14px; line-height: 22px; }
</style>
</head>
<body>
<main>
<h1>AlphaClaw has a new address</h1>
<p>It opens only on a device signed in to its owner's Tailscale network:</p>
<a href="${htmlText(pageUrl)}">${htmlText(pageUrl)}</a>
<p class="note">Tailscale has to be on. Another VPN, such as Mullvad, can block it.</p>
</main>
</body>
</html>
`;

const createTailnetPage = ({
  app,
  config,
  notify = () => {},
  onBlockedSignIn = () => {},
  logger = console,
  createServer = http.createServer,
}) => {
  const pageSockets = new WeakSet();
  const state = { server: null, stopped: false, listening: false, retryTimer: null, failures: 0, failingSince: 0, noticed: false, timers: new Set() };

  // True for a request a Tailscale device sent through Serve, or one the box
  // itself sent to the page listener. Serve writes X-Forwarded-For itself, so
  // an address outside Tailscale's range means Funnel or another proxy put the
  // page on the internet: that request gets what the public port gives.
  const isPageRequest = (req) => {
    if (!config.enabled) return true;
    if (!pageSockets.has(req?.socket)) return false;
    const headers = req.headers || {};
    if (headers["tailscale-funnel-request"] !== undefined) return false;
    const forwardedFor = headers["x-forwarded-for"];
    if (forwardedFor === undefined) return !hasProxyForwardingHeaders(headers);
    return String(forwardedFor).split(",").every(isTailnetAddress);
  };

  // The Tailscale address of the device behind a page request, else null.
  const clientAddressOf = (req) =>
    config.enabled && isPageRequest(req) ? String(req.headers["x-forwarded-for"] || "").split(",").pop().trim() || null : null;

  const refuse = (req, res) => {
    res.set("Cache-Control", "no-store");
    res.set("X-Content-Type-Options", "nosniff");
    res.status(403);
    if (!String(req.headers?.accept || "").includes("text/html")) return res.json(kClosedBody);
    if (!config.pageUrl) return res.type("text/plain").send(kClosedMessage + "\n");
    res.set("Content-Security-Policy", kClosedPageCsp);
    res.set("Referrer-Policy", "no-referrer");
    return res.type("html").send(buildClosedPage(config.pageUrl));
  };

  const gate = (req, res, next) => {
    if (isPageRequest(req)) return next();
    const kind = classifyPublicPortRequest(req);
    // Funnel and other proxies on the page listener are never the box itself.
    if (kind === "public" || (kind === "local-secret" && !pageSockets.has(req.socket))) return next();
    if (kind === "local-bearer" && !pageSockets.has(req.socket)) {
      delete req.headers.cookie;
      return next();
    }
    if (kind === "return" && config.pageUrl) {
      res.set("Cache-Control", "no-store");
      res.set("Referrer-Policy", "no-referrer");
      return res.redirect(302, config.pageUrl + req.url);
    }
    if (String(req.method || "").toUpperCase() === "POST" && /^\/api\/auth\/(?:login|accept-invite)\/?$/i.test(rawPathOf(req))) {
      try {
        onBlockedSignIn(req);
      } catch {}
    }
    return refuse(req, res);
  };

  const noteListenFailure = (error) => {
    state.failures += 1;
    state.failingSince = state.failingSince || Date.now();
    const delay = Math.min(kListenRetryMaxMs, kListenRetryBaseMs * 2 ** Math.min(state.failures - 1, 5));
    logger.error(`[tailnet-page] Could not open 127.0.0.1:${config.port} (${error?.code || error?.message || error}); trying again in ${Math.round(delay / 1000)}s`);
    if (!state.noticed && Date.now() - state.failingSince >= kListenNoticeAfterMs) {
      state.noticed = true;
      notify(
        `🔴 AlphaClaw's page can't be opened: port ${config.port} on the server is taken (${error?.code || "error"}). It keeps trying. To open the page without Tailscale, remove \`${kPageUrlEnvKey}\` from the deployment environment and redeploy.`,
        { eventType: "tailnet_page", id: "tailnet-page-listen" },
      );
    }
    state.retryTimer = setTimeout(listen, delay);
    state.retryTimer.unref?.();
  };

  const listen = () => {
    if (state.stopped || !state.server) return;
    state.server.listen(config.port, "127.0.0.1");
  };

  // The upgrade handlers live on the main server (watchdog-terminal-ws.js);
  // the page listener hands its upgrades there.
  const start = ({ mainServer }) => {
    if (!config.enabled || state.server) return;
    const server = createServer(app);
    state.server = server;
    server.on("connection", (socket) => pageSockets.add(socket));
    server.on("upgrade", (req, socket, head) => mainServer.emit("upgrade", req, socket, head));
    server.on("listening", () => {
      state.listening = true;
      state.failures = 0;
      state.failingSince = 0;
      logger.log(`[tailnet-page] Page opens only over Tailscale: listening on 127.0.0.1:${config.port}; the public port answers only outside services`);
    });
    server.on("error", noteListenFailure);
    listen();
  };

  const stop = () => {
    state.stopped = true;
    clearTimeout(state.retryTimer);
    state.server?.close?.(() => {});
    state.server?.closeAllConnections?.();
  };

  return {
    enabled: config.enabled,
    pageUrl: config.pageUrl,
    port: config.port,
    gate,
    clientAddressOf,
    isPageRequest,
    start,
    stop,
    getAddress: () => (state.listening ? state.server.address() : null),
  };
};

module.exports = {
  classifyPublicPortRequest,
  createTailnetPage,
  isTailnetAddress,
  kDefaultPagePort,
  kPagePortEnvKey,
  kPageReturnRoutes,
  kPageUrlEnvKey,
  kPublicRoutes,
  readTailnetPageConfig,
};
