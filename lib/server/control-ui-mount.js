// The ONE owner of AlphaClaw's Control UI mount contract. Leaf module (zero
// requires) so bin/, routes/, gateway.js and tests can all load it cheaply.
//
//   Browser ── GET /openclaw/fonts/x.css ──▶ AlphaClaw ── verbatim ──▶ Gateway
//                                            │                          basePath=/openclaw
//                                            └─ unauthenticated?        stamps <html data-…-base-path="/openclaw">
//                                               resource → 401          serves /openclaw/{assets,fonts,themes,sw.js,…}
//                                               document → 302 /login.html
//
// The gateway serves its Control UI under `gateway.controlUi.basePath`, which
// ensureGatewayProxyConfig (gateway.js) pins to kControlUiBasePath. The UI
// resolves every resource URL (fonts, themes, sw.js, bootstrap config,
// avatars) from the base-path attribute the gateway stamps into index.html —
// NOT from the page URL. Stripping the prefix in the proxy (the pre-v0.9.83
// behavior) made the gateway stamp an empty base path, so the UI fetched
// those resources from AlphaClaw's root, 404'd, and showed "Styles failed to
// load". Both sides of the contract therefore live here:
//
//   mount = basepath (default)   config writes basePath=/openclaw, proxy forwards /openclaw* verbatim
//   mount = legacy               config REMOVES AlphaClaw's basePath, proxy strips the prefix (pre-fix)
//
// ALPHACLAW_CONTROL_UI_MOUNT is deployment-env only (deployment-only-env.js):
// an agent that can write .env must not be able to flip the mount under a
// running proxy. It is resolved ONCE per process (kControlUiMount) so the
// proxy routes and the config writer can never disagree.

const kControlUiBasePath = "/openclaw";
const kControlUiMountEnvKey = "ALPHACLAW_CONTROL_UI_MOUNT";
const kControlUiMountModes = ["basepath", "legacy"];
// Bound for operator-supplied config text echoed into a log line.
const kLoggedValueMaxChars = 200;

const isPlainObject = (value) =>
  value !== null && typeof value === "object" && !Array.isArray(value);

// Exact port of OpenClaw's normalizeControlUiBasePath (control-ui-shared.ts):
// "" or "/" → ""; otherwise a leading-slash path without a trailing slash.
// Case is preserved — the gateway compares pathnames case-sensitively.
const normalizeControlUiBasePath = (value) => {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  if (!trimmed || trimmed === "/") return "";
  const withSlash = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
  return withSlash.endsWith("/") ? withSlash.slice(0, -1) : withSlash;
};

const resolveControlUiMount = (env = process.env, { warn = console.warn } = {}) => {
  const raw = String(env?.[kControlUiMountEnvKey] ?? "").trim().toLowerCase();
  if (!raw) return "basepath";
  if (kControlUiMountModes.includes(raw)) return raw;
  warn(
    `[alphaclaw] ${kControlUiMountEnvKey}=${JSON.stringify(raw.slice(0, 40))} is not one of ${kControlUiMountModes.join("|")} — using basepath`,
  );
  return "basepath";
};

// Resolved once at module load: every consumer in this process sees the same
// mode. Tests that need the other mode set the env and re-require the module.
const kControlUiMount = resolveControlUiMount();

const describeLoggedValue = (value) => {
  let text;
  try {
    text = typeof value === "string" ? value : JSON.stringify(value);
  } catch {
    text = String(value);
  }
  text = String(text ?? "");
  return text.length > kLoggedValueMaxChars
    ? `${text.slice(0, kLoggedValueMaxChars)}…`
    : text;
};

// Pure config transform (no fs). ONE equivalence rule in both modes:
//   basepath: the stored value must be the canonical string "/openclaw" — any
//             other raw value ("openclaw/", "/openclaw/", "/dash", 123) is
//             rewritten, so a later legacy removal always matches.
//   legacy:   remove the key when its normalized value IS /openclaw (ours);
//             a hand-set different path is left alone.
// Returns { changed, previous }.
const applyControlUiBasePath = (cfg, { mount = kControlUiMount, log = console.log } = {}) => {
  if (!isPlainObject(cfg)) {
    throw new TypeError("applyControlUiBasePath: cfg must be a plain object");
  }
  if (!isPlainObject(cfg.gateway)) {
    if (cfg.gateway !== undefined) {
      log(
        `[alphaclaw] gateway was ${describeLoggedValue(cfg.gateway)} (not an object) — replaced with {}`,
      );
    }
    cfg.gateway = {};
  }
  const controlUi = cfg.gateway.controlUi;
  const hadObject = isPlainObject(controlUi);
  const previous = hadObject ? controlUi.basePath : undefined;

  if (mount === "legacy") {
    if (!hadObject) {
      if (controlUi === undefined) return { changed: false, previous };
      log(
        `[alphaclaw] gateway.controlUi was ${describeLoggedValue(controlUi)} (not an object) — replaced with {}`,
      );
      cfg.gateway.controlUi = {};
      return { changed: true, previous };
    }
    if (normalizeControlUiBasePath(previous) === kControlUiBasePath) {
      delete controlUi.basePath;
      log(
        `[alphaclaw] control_ui_mount=legacy — removed gateway.controlUi.basePath=${describeLoggedValue(previous)} (the proxy strips the prefix again)`,
      );
      return { changed: true, previous };
    }
    return { changed: false, previous };
  }

  if (!hadObject) {
    if (controlUi !== undefined) {
      log(
        `[alphaclaw] gateway.controlUi was ${describeLoggedValue(controlUi)} (not an object) — replaced with {}`,
      );
    }
    cfg.gateway.controlUi = {};
  }
  if (cfg.gateway.controlUi.basePath === kControlUiBasePath) {
    return { changed: false, previous };
  }
  cfg.gateway.controlUi.basePath = kControlUiBasePath;
  log(
    previous === undefined
      ? `[alphaclaw] Set gateway.controlUi.basePath=${kControlUiBasePath} (AlphaClaw mounts the Control UI there)`
      : `[alphaclaw] Replaced gateway.controlUi.basePath=${describeLoggedValue(previous)} with ${kControlUiBasePath} (AlphaClaw's proxy, dashboard links and WebSocket auth are pinned to it)`,
  );
  return { changed: true, previous };
};

// Postcondition check for the active mode — used after a whole-file config
// restore, where ensureGatewayProxyConfig's boolean cannot tell "already
// correct" from "failed".
const controlUiMountSatisfied = (cfg, mount = kControlUiMount) => {
  const controlUi = cfg?.gateway?.controlUi;
  if (mount === "legacy") {
    return (
      !isPlainObject(controlUi) ||
      normalizeControlUiBasePath(controlUi.basePath) !== kControlUiBasePath
    );
  }
  return isPlainObject(controlUi) && controlUi.basePath === kControlUiBasePath;
};

const kQueryOrFragment = /[?#]/;
const stripQuery = (rawPath) => {
  const text = String(rawPath ?? "");
  const cut = text.search(kQueryOrFragment);
  return cut === -1 ? text : text.slice(0, cut);
};

// The pathname a request-target denotes, for CLASSIFICATION (not for the
// traversal guard, which must see the raw bytes). Node's parser accepts
// absolute-form targets (`GET http://host/openclaw/fonts/x.css`) and Express
// routes them by pathname while `req.originalUrl` keeps the scheme+host —
// classifying that raw string would miss the Control UI scope and hand the
// request the login redirect. WHATWG parsing also collapses dot segments, so
// `/openclaw/../v1/x` classifies as `/v1/x` (outside the scope → redirect),
// which is fine: this only decides 401-vs-302 for unauthenticated requests;
// forwarding of authenticated ones is decided by isUnsafeGatewayProxyPath.
const requestTargetPathname = (rawUrl) => {
  const text = String(rawUrl ?? "");
  try {
    return new URL(text, "http://alphaclaw.invalid").pathname;
  } catch {
    return stripQuery(text);
  }
};

// Traversal guard for the gateway-UI proxies. Express `req.path` is NOT
// normalized, and http-proxy-3's own getPath() runs `new URL(req.url)` and
// forwards pathname+search — so the WHATWG normalization (`..` and `%2e`
// segments collapse, `\` becomes `/`) happens INSIDE this process, at the
// proxy.web / proxy.ws handoff, before the gateway (which parses the same
// way) ever sees the request. So `/openclaw/../v1/models`,
// `/openclaw/%2e%2e/v1/models` and `/openclaw/..\v1/models` would all leave
// the Control UI namespace and reach the gateway's root handlers with only an
// AlphaClaw session cookie. Reject them here, on the RAW request-target's
// path, BEFORE the handoff (query and fragment excluded — `?v=..` is a
// legitimate cache buster nothing normalizes). `%5c` is rejected as defense
// in depth: WHATWG keeps it literal, so it is not a live vector today.
const kEncodedBackslash = /%5c/i;
const kEncodedDot = /%2e/i;
const isUnsafeGatewayProxyPath = (rawUrl) => {
  const pathPart = stripQuery(rawUrl);
  if (
    pathPart.includes("\\") ||
    kEncodedBackslash.test(pathPart) ||
    kEncodedDot.test(pathPart)
  ) {
    return true;
  }
  let decoded;
  try {
    decoded = decodeURIComponent(pathPart);
  } catch {
    return true;
  }
  return decoded
    .split(/[\\/]/)
    .some((segment) => segment === "." || segment === "..");
};

// ── Unauthenticated-response classifier for requireAuth ────────────────────
//
//   method HEAD ────────────────────────────────▶ redirect  (the UI's stale-chunk
//                                                            HEAD probe must still
//                                                            reach the login page;
//                                                            sw.js ignores non-GET)
//   method ≠ GET ───────────────────────────────▶ redirect  (existing behavior)
//   path outside /openclaw* and /assets/* ──────▶ redirect  (existing behavior)
//   asset-shaped path (never a document) ───────▶ unauthorized, header-independent
//   Sec-Fetch-Dest present ─┬─ document/iframe/… ▶ redirect
//                           ├─ the 2026.11.6 worker's re-fetch of a
//                           │  navigation ───────▶ redirect
//                           └─ anything else ────▶ unauthorized
//   no fetch metadata ──────┬─ Accept leads with a resource type ▶ unauthorized
//                           └─ otherwise (curl, */*, text/html) ▶ redirect
//
// Why: this rule was written (v0.9.83) against a Control UI service worker
// that cached any `response.ok` under the requested URL, so a 302 →
// /login.html (200) for an expired-session font or chunk fetch was cached
// forever under that asset URL. Upstream has since narrowed it: 2026.9.8
// skips `redirected` responses, and 2026.10.2's `cacheableResponse()`
// (dist/control-ui/sw.js) also rejects text/html, Set-Cookie,
// WWW-Authenticate, Cache-Control no-store/private and Vary: cookie or
// authorization. The 401 stays: a worker installed by an older pin can still
// control an open tab, a 401 is never `ok` so no worker version caches it,
// and the browser never tries to parse a login page as CSS or a module
// script. Documents keep the login redirect so a stale tab still lands on
// login.
const kControlUiResourcePrefixes = [
  "assets/",
  "fonts/",
  "themes/",
  "app-art/",
  "community-art/",
  "provider-icons/",
  "cloud-provider-icons/",
  "file-icons/",
  "__openclaw/",
  "__openclaw__/",
  "avatar/",
  "api/users/",
  "api/artifacts/",
  "api/chat/media/",
];
const kControlUiResourceFiles = new Set([
  "sw.js",
  "manifest.webmanifest",
  "apple-touch-icon.png",
  "pdf-preview-worker.js",
  "control-ui-config.json",
  "diagram-NOTICE.txt",
  "share/card.png",
  "share/preview-v1.mp4",
  "share/session/card.png",
  "share/session/media",
  "social-card.png",
  "social-preview-v1.mp4",
]);
const kDocumentFetchDests = new Set(["document", "iframe", "frame", "embed", "object"]);
const kResourceAcceptTypes = [
  /^text\/css$/,
  /^text\/javascript$/,
  /^application\/javascript$/,
  /^application\/json$/,
  /^application\/manifest\+json$/,
  /^font\//,
  /^image\//,
  /^video\//,
  /^audio\//,
];

// 2026.11.6's Control UI service worker answers every online navigation in
// its scope by re-fetching it (sw.js fetchNavigation: fetch(event.request)).
// The browser turns the copy's navigate mode into same-origin and drops its
// destination, so the navigation reaches AlphaClaw as a same-origin fetch
// that still carries the navigation's Upgrade-Insecure-Requests: 1 and its
// text/html Accept. Only that whole shape counts as a document: a page's own
// fetch() sends no Upgrade-Insecure-Requests, and an asset path is decided
// before this is asked.
const isServiceWorkerDocumentRefetch = (headers) => {
  const h = headers && typeof headers === "object" ? headers : {};
  const value = (name) => String(h[name] ?? "").trim().toLowerCase();
  return (
    value("sec-fetch-mode") === "same-origin" &&
    value("sec-fetch-dest") === "empty" &&
    value("sec-fetch-site") === "same-origin" &&
    value("upgrade-insecure-requests") === "1" &&
    /^text\/html(?:[,;]|$)/.test(value("accept"))
  );
};

const isControlUiScopedPath = (path) =>
  path === kControlUiBasePath ||
  path.startsWith(`${kControlUiBasePath}/`) ||
  path.startsWith("/assets/");

const isControlUiResourcePath = (rawPath) => {
  const path = stripQuery(rawPath);
  if (path.startsWith("/assets/")) return true;
  if (!path.startsWith(`${kControlUiBasePath}/`)) return false;
  const rel = path.slice(kControlUiBasePath.length + 1);
  if (kControlUiResourcePrefixes.some((prefix) => rel.startsWith(prefix))) return true;
  if (rel.startsWith("favicon")) return true;
  return kControlUiResourceFiles.has(rel);
};

const classifyControlUiAuthResponse = ({ method, path, headers } = {}) => {
  const verb = String(method || "GET").toUpperCase();
  if (verb !== "GET") return "redirect";
  const cleanPath = requestTargetPathname(path);
  if (!isControlUiScopedPath(cleanPath)) return "redirect";
  if (isControlUiResourcePath(cleanPath)) return "unauthorized";
  const h = headers && typeof headers === "object" ? headers : {};
  const dest = String(h["sec-fetch-dest"] ?? "").trim().toLowerCase();
  if (dest) return kDocumentFetchDests.has(dest) || isServiceWorkerDocumentRefetch(h) ? "redirect" : "unauthorized";
  const accept = String(h.accept ?? "")
    .split(",")[0]
    .split(";")[0]
    .trim()
    .toLowerCase();
  if (accept && kResourceAcceptTypes.some((pattern) => pattern.test(accept))) {
    return "unauthorized";
  }
  return "redirect";
};

// ── Same-origin browser Origin → the origin the gateway already trusts ────
//
//   Browser (https://claw.example.com) ── Origin: https://claw.example.com ──▶ AlphaClaw
//        Origin host == requested host? ── yes ─▶ Origin: <canonical origin> ──▶ Gateway
//                                       └─ no ──▶ Origin untouched (gateway allowlist decides)
//
// The gateway refuses a Control UI connect whose Origin is not in
// gateway.controlUi.allowedOrigins ("Browser origin not allowed"). Its
// same-host escape hatch can never match behind AlphaClaw: the proxy rewrites
// Host to the gateway's loopback address (changeOrigin). Boot writes exactly
// ONE public origin into that list (ensureGatewayProxyConfig with
// resolveSetupUrl: ALPHACLAW_SETUP_URL / Railway / Render, else localhost),
// so a Railway or Render custom domain, a second hostname, or a VPS reached
// by name or IP got a UI whose every connect was refused.
//
// A browser cannot forge Origin or Host, so a request whose Origin host is
// the host it was sent to comes from a page AlphaClaw itself served — the
// same-origin proof the gateway's allowlist exists to get. AlphaClaw (which
// has already authenticated the session) vouches for it by presenting the
// canonical origin boot pinned into the allowlist. A cross-origin Origin
// passes through untouched, so the gateway keeps deciding everything
// AlphaClaw cannot vouch for, in every auth mode (team mode included).
// Host is compared with X-Forwarded-Host too when the request arrives from a
// trusted proxy peer (trustForwardedHost) because some edges rewrite Host.
//
// Scheme and port count too (GST-1796): the Origin's own scheme stands, and
// its port has to fit the port the request was sent to. An Origin with an
// explicit port fits only a Host naming that port, so http://box:443 and
// https://box:80 are another origin than https://box. An Origin on its
// scheme's default port fits a Host with no port, or with 80 or 443, because
// Host carries no scheme and proxies that write $host:$server_port send either
// one for the same page. The forwarded scheme can only refuse a downgrade,
// never the box's own page: when any proxy in front says the browser came
// over https (an X-Forwarded-Proto entry, Forwarded proto=https, or
// Cloudflare's CF-Visitor, which an inner proxy that rewrites
// X-Forwarded-Proto to http leaves alone), an http Origin is refused. A
// forwarded "http" refuses nothing, so an https edge whose inner proxy
// reports http still serves its dashboard.
const kBrowserOriginPattern = /^https?:\/\/[^/?#\\@]+\/?$/i;
const kHostHeaderPattern = /^(\[[0-9a-f:.]+\]|[^:[\]]+)(?::(\d{1,5}))?$/;
const kForwardedProtoHttps = /(?:^|[;,])\s*proto\s*=\s*"?https"?\s*(?=[;,]|$)/i;
const firstHeaderValue = (value) =>
  String(Array.isArray(value) ? value[0] : value || "").split(",")[0].trim();

const proxySaysHttps = (h) => {
  const forwardedProto = Array.isArray(h["x-forwarded-proto"])
    ? h["x-forwarded-proto"].join(",")
    : String(h["x-forwarded-proto"] || "");
  if (forwardedProto.toLowerCase().split(",").some((value) => value.trim() === "https")) return true;
  const forwarded = Array.isArray(h.forwarded) ? h.forwarded.join(",") : String(h.forwarded || "");
  if (kForwardedProtoHttps.test(forwarded)) return true;
  try {
    return JSON.parse(String(h["cf-visitor"] || "")).scheme === "https";
  } catch {
    return false;
  }
};

const requestHostFitsOrigin = (value, origin) => {
  const match = kHostHeaderPattern.exec(firstHeaderValue(value).toLowerCase());
  if (!match || match[1] !== origin.hostname) return false;
  const port = match[2] || "";
  if (origin.port) return origin.port === port;
  return port === "" || port === "80" || port === "443";
};

const parseCanonicalOrigin = (trustedOrigin) => {
  try {
    const url = new URL(String(trustedOrigin || ""));
    if (url.origin === "null") return null;
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    return url;
  } catch {
    return null;
  }
};

const stripTrailingDots = (hostname) => String(hostname || "").replace(/\.+$/, "");

const originHostMatchesRequest = (
  h,
  origin,
  { canonicalUrl = null, trustForwardedHost = true } = {},
) => {
  if (!kBrowserOriginPattern.test(origin)) return false;
  let parsed;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  if (!parsed.hostname) return false;
  if (parsed.protocol === "http:" && proxySaysHttps(h)) return false;
  if (
    canonicalUrl &&
    canonicalUrl.protocol === "https:" &&
    parsed.protocol === "http:" &&
    stripTrailingDots(parsed.hostname) === stripTrailingDots(canonicalUrl.hostname)
  ) {
    return false;
  }
  if (requestHostFitsOrigin(h.host, parsed)) return true;
  if (!trustForwardedHost) return false;
  return requestHostFitsOrigin(h["x-forwarded-host"], parsed);
};

const isLoopbackIpv4 = (value) => {
  const parts = String(value || "").split(".");
  if (parts.length !== 4 || parts[0] !== "127") return false;
  return parts.every((part) => /^(?:0|[1-9]\d{0,2})$/.test(part) && Number(part) <= 255);
};

const isLoopbackHostname = (hostname) => {
  const lower = String(hostname || "").toLowerCase();
  return lower === "localhost" || lower === "[::1]" || lower === "::1" || isLoopbackIpv4(lower);
};

const isDirectLoopbackPeer = (remoteAddress) => {
  const raw = String(remoteAddress || "").trim().toLowerCase().replace(/^::ffff:/, "");
  if (!raw) return false;
  return raw === "::1" || raw === "0:0:0:0:0:0:0:1" || isLoopbackIpv4(raw);
};

const hasProxyForwardingHeaders = (headers = {}) =>
  Object.entries(headers || {}).some(([name, value]) => {
    if (value === undefined || value === null) return false;
    const lower = name.toLowerCase();
    return (
      lower === "forwarded" ||
      lower === "x-real-ip" ||
      lower === "cf-visitor" ||
      lower === "cf-connecting-ip" ||
      lower.startsWith("x-forwarded-")
    );
  });

const resolveGatewayForwardedHost = ({
  gatewayOrigin,
  headers,
  remoteAddress = "",
} = {}) => {
  const canonicalUrl = parseCanonicalOrigin(gatewayOrigin);
  if (!canonicalUrl) return null;
  const h = headers && typeof headers === "object" ? headers : {};
  const incomingOrigin = firstHeaderValue(h.origin);
  if (!kBrowserOriginPattern.test(incomingOrigin)) return null;
  let parsedIncoming;
  try {
    parsedIncoming = new URL(incomingOrigin);
  } catch {
    return null;
  }
  if (canonicalUrl.protocol === "https:") {
    return parsedIncoming.protocol === "https:" ? canonicalUrl.host : null;
  }
  if (canonicalUrl.protocol !== "http:" || !isLoopbackHostname(canonicalUrl.hostname)) {
    return null;
  }
  if (hasProxyForwardingHeaders(h) || !isDirectLoopbackPeer(remoteAddress)) return null;
  return parsedIncoming.origin === canonicalUrl.origin ? canonicalUrl.host : null;
};

const resolveGatewayBrowserOrigin = ({ headers, trustedOrigin, trustForwardedHost = true } = {}) => {
  const h = headers && typeof headers === "object" ? headers : {};
  const canonicalUrl = parseCanonicalOrigin(trustedOrigin);
  if (!canonicalUrl) return null;
  const origin = firstHeaderValue(h.origin);
  if (originHostMatchesRequest(h, origin, { canonicalUrl, trustForwardedHost })) {
    return canonicalUrl.origin;
  }
  if (kBrowserOriginPattern.test(origin)) {
    try {
      const parsed = new URL(origin);
      if (parsed.protocol === "http:" && proxySaysHttps(h)) return null;
      if (parsed.origin === canonicalUrl.origin) return canonicalUrl.origin;
    } catch {}
  }
  return null;
};

// ── Is this browser request from the box's own pages? (ALPH-71 L-4) ───────
//
//   Origin absent ──┬─ Sec-Fetch-Site cross-site / same-site ▶ "cross"
//                   └─ otherwise ───────────────────────────▶ "absent"
//   Origin host == Host / X-Forwarded-Host ─────────────────▶ "same"
//   Origin == canonical origin (resolveSetupUrl) ───────────▶ "same"
//   anything else, "null" included ─────────────────────────▶ "cross"
//
// The same-host rule as resolveGatewayBrowserOrigin above, plus the canonical
// origin itself. Browsers attach Origin to every non-GET fetch, form post and
// WebSocket upgrade, so cross-site request forgery always arrives with one; a
// request without Origin (and without cross-site fetch metadata) comes from a
// non-browser client holding the cookie, which a forged request cannot be.
// Callers that only ever serve the Setup UI's own fetches (OAuth start)
// require "same"; cookie-authenticated /api writes and the terminal and chat
// upgrades refuse "cross".
const kCrossSiteFetchSites = new Set(["cross-site", "same-site"]);
const classifyBrowserOrigin = ({ headers, trustedOrigin, trustForwardedHost = true } = {}) => {
  const h = headers && typeof headers === "object" ? headers : {};
  const origin = firstHeaderValue(h.origin);
  if (!origin) {
    const fetchSite = firstHeaderValue(h["sec-fetch-site"]).toLowerCase();
    return kCrossSiteFetchSites.has(fetchSite) ? "cross" : "absent";
  }
  const canonicalUrl = parseCanonicalOrigin(trustedOrigin);
  if (originHostMatchesRequest(h, origin, { canonicalUrl, trustForwardedHost })) return "same";
  if (canonicalUrl && kBrowserOriginPattern.test(origin)) {
    try {
      const parsed = new URL(origin);
      if (parsed.protocol === "http:" && proxySaysHttps(h)) return "cross";
      if (parsed.origin === canonicalUrl.origin) return "same";
    } catch {}
  }
  return "cross";
};

module.exports = {
  kControlUiBasePath,
  kControlUiMount,
  kControlUiMountEnvKey,
  kControlUiMountModes,
  normalizeControlUiBasePath,
  resolveControlUiMount,
  applyControlUiBasePath,
  controlUiMountSatisfied,
  hasProxyForwardingHeaders,
  isDirectLoopbackPeer,
  isUnsafeGatewayProxyPath,
  isControlUiResourcePath,
  isControlUiScopedPath,
  isServiceWorkerDocumentRefetch,
  classifyControlUiAuthResponse,
  requestTargetPathname,
  resolveGatewayBrowserOrigin,
  resolveGatewayForwardedHost,
  classifyBrowserOrigin,
};
