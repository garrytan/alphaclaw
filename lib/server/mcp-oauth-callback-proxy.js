const crypto = require("crypto");
const http = require("http");
const https = require("https");
const { URL } = require("url");
const {
  kForwardedEvidenceHeaders,
  resolveGatewayClientAddress,
  sanitizeProxyHeaders,
} = require("./proxy-identity");
const { isTrustedProxyPeer } = require("./login-client-ip");
const { shouldForwardResponseHeader } = require("./routes/response-header-policy");
const { timingSafeStringEqual } = require("./utils/timing-safe");

// Edge Post/Redirect/Get (PRG) wrapper for OpenClaw's shared MCP OAuth callback
// (OAUTH-28475 / GST-7058).
//
// OpenClaw 2026.12.4 handleMcpOAuthCallback returns HTTP 200 directly on
// /oauth/mcp/callback?code=<used>&state=<used> with Cache-Control: no-store
// after consuming the one-time pending state. On mobile Safari / iOS in-app
// browsers, any reload, tab restore, or navigation re-requests that same URL
// and receives 404 "Sign-in link expired" even though the token exchange
// already succeeded once.
//
// This module holds ZERO OAuth state, tokens, or product logic (#282682):
//   - Every GET /oauth/mcp/callback forwards to OpenClaw unchanged (stripping
//     all cookies and forwarded-evidence headers).
//   - ONLY a positively identified upstream 200 text/html "Account connected"
//     response (on a request carrying both code and state) is rewritten to
//     303 See Other -> /oauth/mcp/callback/complete with a short-lived
//     HMAC-signed HttpOnly SameSite=Lax proof cookie scoped strictly to
//     Path=/oauth/mcp/callback/complete. Cookie payload holds ONLY expiry
//     timestamp (zero code/state/iss propagation).
//   - GET /oauth/mcp/callback/complete renders "Account connected" ONLY with
//     a valid unexpired proof cookie and zero query string; bare direct visits,
//     expired/tampered cookies, or any query string fail closed with 404
//     neutral non-assertive HTML ("Confirmation unavailable").
const kMcpOAuthCallbackPath = "/oauth/mcp/callback";
const kMcpOAuthCompletePath = "/oauth/mcp/callback/complete";
const kCompleteProofCookieName = "alphaclaw_mcp_oauth_complete";
const kCompleteProofTtlSec = 300;
const kMaxConnectedHtmlBytes = 64 * 1024;
const kDefaultCallbackProxyTimeoutMs = 30 * 1000;

const kProcessProofSecret = crypto.randomBytes(32);
const kForwardedProtoHttpsPattern = /(?:^|[;,])\s*proto\s*=\s*"?https"?\s*(?=[;,]|$)/i;

const kCompletePageLogoSvg =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 120" fill="none" aria-hidden="true">' +
  '<defs><linearGradient id="lobster-gradient" x1="0%" y1="0%" x2="100%" y2="100%">' +
  '<stop offset="0%" stop-color="#ff4d4d"/><stop offset="100%" stop-color="#991b1b"/>' +
  "</linearGradient></defs>" +
  '<path fill="url(#lobster-gradient)" d="M60 10 C30 10 15 35 15 55 C15 75 30 95 45 100 L45 110 L55 110 L55 100 C55 100 60 102 65 100 L65 110 L75 110 L75 100 C90 95 105 75 105 55 C105 35 90 10 60 10Z"/>' +
  '<path fill="url(#lobster-gradient)" d="M20 45 C5 40 0 50 5 60 C10 70 20 65 25 55 C28 48 25 45 20 45Z"/>' +
  '<path fill="url(#lobster-gradient)" d="M100 45 C115 40 120 50 115 60 C110 70 100 65 95 55 C92 48 95 45 100 45Z"/>' +
  '<path stroke="#ff4d4d" stroke-width="3" stroke-linecap="round" d="M45 15 Q35 5 30 8"/>' +
  '<path stroke="#ff4d4d" stroke-width="3" stroke-linecap="round" d="M75 15 Q85 5 90 8"/>' +
  '<circle cx="45" cy="35" r="6" fill="#050810"/>' +
  '<circle cx="75" cy="35" r="6" fill="#050810"/>' +
  '<circle cx="46" cy="34" r="2.5" fill="#00e5cc"/>' +
  '<circle cx="76" cy="34" r="2.5" fill="#00e5cc"/>' +
  "</svg>";

const kCompletePageStyles = `
    :root {
      color-scheme: light dark;
      --text: #191b20;
      --text-dim: #60646d;
      --page-bg: #f5f6f8;
      --surface: #ffffff;
      --shadow: 0 16px 52px rgb(24 30 42 / 0.07);
      font-family: ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      font-synthesis: none;
      -webkit-font-smoothing: antialiased;
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --text: #f2f3f5;
        --text-dim: #a9afb9;
        --page-bg: #0f1012;
        --surface: #181a1e;
        --shadow: 0 16px 52px rgb(0 0 0 / 0.18);
      }
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100vh;
      min-height: 100svh;
      display: grid;
      place-items: center;
      padding: 24px;
      background: var(--page-bg);
      color: var(--text);
      text-align: center;
    }
    main {
      width: min(100%, 480px);
      padding: clamp(28px, 6vw, 44px) clamp(24px, 5vw, 40px);
      border-radius: 24px;
      background: var(--surface);
      box-shadow: var(--shadow);
      overflow-wrap: anywhere;
    }
    .logo {
      width: 56px;
      height: 56px;
      margin: 0 auto 24px;
    }
    .logo svg { display: block; width: 100%; height: 100%; }
    h1 {
      margin: 0 0 12px;
      font-size: clamp(23px, 5vw, 28px);
      line-height: 1.2;
      font-weight: 650;
      letter-spacing: -0.035em;
      text-wrap: balance;
    }
    p {
      margin: 0;
      color: var(--text-dim);
      font-size: 15px;
      line-height: 1.65;
    }
`;

const kCompletePageCsp = `default-src 'none'; style-src 'sha256-${crypto
  .createHash("sha256")
  .update(kCompletePageStyles)
  .digest("base64")}'; frame-ancestors 'none'`;

const renderStatusPage = ({ title, heading, message }) => `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="color-scheme" content="light dark" />
  <title>${title}</title>
  <style>${kCompletePageStyles}</style>
</head>
<body>
  <main>
    <div class="logo">${kCompletePageLogoSvg}</div>
    <h1>${heading}</h1>
    <p>${message}</p>
  </main>
</body>
</html>`;

const kCompletePageHtml = renderStatusPage({
  title: "Account connected",
  heading: "You&#39;re connected.",
  message: "Return to the chat.",
});

const kUnavailableCompletePageHtml = renderStatusPage({
  title: "Confirmation unavailable",
  heading: "This confirmation page is no longer available.",
  message: "Return to the chat or start sign-in again if needed.",
});

const hasQueryString = (rawUrl) => String(rawUrl || "").includes("?");

const hasOAuthCallbackCodeAndState = (rawUrl) => {
  try {
    const parsed = new URL(String(rawUrl || "/"), "http://alphaclaw.invalid");
    if (parsed.searchParams.has("error")) return false;
    const code = String(parsed.searchParams.get("code") || "").trim();
    const state = String(parsed.searchParams.get("state") || "").trim();
    return Boolean(code && state);
  } catch {
    return false;
  }
};

const isHtmlContentType = (value) => /^text\/html(?:\s*;|$)/i.test(String(value || "").trim());

const isMcpOAuthConnectedHtml = (bodyText) => {
  const html = String(bodyText || "");
  if (!html) return false;
  if (html.includes("data-openclaw-control-ui") || html.includes("<openclaw-app")) {
    return false;
  }
  const hasTitle = /<title>\s*Account connected\s*<\/title>/i.test(html);
  const hasHeading = /You(?:&#39;|&#x27;|'|&apos;|&rsquo;|&#8217;|\u2019)re connected\.?\s*<\/h1>/i.test(html);
  return hasTitle && hasHeading;
};

const isUnavailableCompleteHtml = (bodyText) => {
  const html = String(bodyText || "");
  if (!html) return false;
  if (isMcpOAuthConnectedHtml(html)) return false;
  return (
    /<title>\s*Confirmation unavailable\s*<\/title>/i.test(html) &&
    /This confirmation page is no longer available\./i.test(html)
  );
};

const signCompleteProof = ({
  nowMs = Date.now(),
  ttlSec = kCompleteProofTtlSec,
  secret = kProcessProofSecret,
} = {}) => {
  const expSec = Math.floor(nowMs / 1000) + Math.max(1, Math.floor(ttlSec));
  const payload = String(expSec);
  const mac = crypto
    .createHmac("sha256", secret)
    .update(payload)
    .digest("base64url");
  return `${payload}.${mac}`;
};

const verifyCompleteProof = (
  cookieValue,
  { nowMs = Date.now(), ttlSec = kCompleteProofTtlSec, secret = kProcessProofSecret } = {},
) => {
  const raw = String(cookieValue || "").trim();
  const dotIdx = raw.indexOf(".");
  if (dotIdx <= 0 || dotIdx !== raw.lastIndexOf(".")) return false;
  const expPart = raw.slice(0, dotIdx);
  const sigPart = raw.slice(dotIdx + 1);
  if (!/^\d{9,13}$/.test(expPart) || !sigPart) return false;
  const expSec = Number.parseInt(expPart, 10);
  const nowSec = Math.floor(nowMs / 1000);
  if (!Number.isFinite(expSec) || expSec <= nowSec) return false;
  if (expSec > nowSec + Math.max(1, Math.floor(ttlSec)) + 30) return false;
  const expectedMac = crypto
    .createHmac("sha256", secret)
    .update(expPart)
    .digest("base64url");
  return timingSafeStringEqual(sigPart, expectedMac);
};

const extractCookieValue = (cookieHeader, name) => {
  const raw = String(cookieHeader || "");
  if (!raw) return "";
  const prefix = `${name}=`;
  for (const part of raw.split(";")) {
    const trimmed = part.trim();
    if (trimmed.startsWith(prefix)) {
      return trimmed.slice(prefix.length).trim();
    }
  }
  return "";
};

const isHttpsRequest = (req) => {
  if (!req) return false;
  if (req.secure === true || req.socket?.encrypted === true) return true;
  if (!isTrustedProxyPeer(req)) return false;
  const xfp = String(
    Array.isArray(req.headers?.["x-forwarded-proto"])
      ? req.headers["x-forwarded-proto"].join(",")
      : req.headers?.["x-forwarded-proto"] || "",
  );
  if (
    xfp
      .toLowerCase()
      .split(",")
      .some((part) => part.trim() === "https")
  ) {
    return true;
  }
  const forwarded = String(
    Array.isArray(req.headers?.forwarded)
      ? req.headers.forwarded.join(",")
      : req.headers?.forwarded || "",
  );
  return kForwardedProtoHttpsPattern.test(forwarded);
};

const buildCompleteProofSetCookie = ({
  req,
  nowMs = Date.now(),
  ttlSec = kCompleteProofTtlSec,
  secret = kProcessProofSecret,
} = {}) => {
  const token = signCompleteProof({ nowMs, ttlSec, secret });
  const parts = [
    `${kCompleteProofCookieName}=${token}`,
    `Path=${kMcpOAuthCompletePath}`,
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${Math.max(1, Math.floor(ttlSec))}`,
  ];
  if (isHttpsRequest(req)) parts.push("Secure");
  return parts.join("; ");
};

const createMcpOAuthCallbackProxyHeaders = ({ reqHeaders, clientAddress = "" }) => {
  const headers = sanitizeProxyHeaders(reqHeaders || {});
  for (const evidenceHeader of kForwardedEvidenceHeaders) {
    delete headers[evidenceHeader];
  }
  delete headers.host;
  delete headers.connection;
  delete headers["content-length"];
  delete headers["transfer-encoding"];
  delete headers["accept-encoding"];
  // Strip all cookies before forwarding to OpenClaw's /oauth/mcp/callback
  // (handleMcpOAuthCallback does not consume browser cookies).
  delete headers.cookie;
  if (clientAddress) headers["x-forwarded-for"] = clientAddress;
  return headers;
};

const handleMcpOAuthCompletePage = (
  req,
  res,
  { nowMs = Date.now(), ttlSec = kCompleteProofTtlSec, secret = kProcessProofSecret } = {},
) => {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Robots-Tag", "noindex, nofollow");

  if (req.method !== "GET" && req.method !== "HEAD") {
    return res.status(404).json({ error: "Not found" });
  }

  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.setHeader("Content-Security-Policy", kCompletePageCsp);

  const rawUrl = req.originalUrl || req.url || kMcpOAuthCompletePath;
  const proofToken = extractCookieValue(req.headers?.cookie, kCompleteProofCookieName);
  const validProof =
    !hasQueryString(rawUrl) &&
    verifyCompleteProof(proofToken, { nowMs, ttlSec, secret });

  if (!validProof) {
    res.statusCode = 404;
    if (req.method === "HEAD") return res.end();
    return res.end(kUnavailableCompletePageHtml);
  }

  res.statusCode = 200;
  if (req.method === "HEAD") return res.end();
  return res.end(kCompletePageHtml);
};

const copySafeUpstreamHeaders = (proxyRes, res, copiedHeaderNames) => {
  for (const [key, value] of Object.entries(proxyRes.headers || {})) {
    if (value == null) continue;
    if (!shouldForwardResponseHeader(key)) continue;
    res.setHeader(key, value);
    copiedHeaderNames.push(key);
  }
};

const proxyMcpOAuthCallbackRequest = ({
  req,
  res,
  getGatewayUrl,
  timeoutMs = kDefaultCallbackProxyTimeoutMs,
  maxConnectedHtmlBytes = kMaxConnectedHtmlBytes,
  proofSecret = kProcessProofSecret,
  proofTtlSec = kCompleteProofTtlSec,
  nowFn = Date.now,
}) => {
  let gateway;
  try {
    gateway = new URL(getGatewayUrl());
  } catch {
    return res.status(502).json({ error: "Gateway unavailable" });
  }

  const rawUrl = req.originalUrl || req.url || kMcpOAuthCallbackPath;
  const protocolClient = gateway.protocol === "https:" ? https : http;
  const clientAddress = resolveGatewayClientAddress({
    remoteAddress: req.socket?.remoteAddress,
    headers: req.headers,
    clientIp: req.ip,
  });
  const headers = createMcpOAuthCallbackProxyHeaders({
    reqHeaders: req.headers,
    clientAddress,
  });

  if (res.destroyed || res.writableEnded || req.socket?.destroyed) return;

  const canRewriteToPrg = hasOAuthCallbackCodeAndState(rawUrl);
  let clientClosed = false;
  let timedOut = false;
  let upstreamRes = null;
  const copiedResponseHeaders = [];
  const clearCopiedResponseHeaders = () => {
    for (const name of copiedResponseHeaders) {
      res.removeHeader?.(name);
    }
    copiedResponseHeaders.length = 0;
  };

  const proxyReq = protocolClient.request(
    {
      protocol: gateway.protocol,
      hostname: gateway.hostname,
      port: gateway.port,
      method: "GET",
      path: rawUrl,
      headers,
    },
    (proxyRes) => {
      upstreamRes = proxyRes;
      if (clientClosed || res.destroyed || res.writableEnded) {
        proxyRes.destroy();
        return;
      }

      const statusCode = proxyRes.statusCode || 502;
      const shouldInspectForPrg =
        canRewriteToPrg &&
        statusCode === 200 &&
        isHtmlContentType(proxyRes.headers?.["content-type"]);

      if (!shouldInspectForPrg) {
        res.statusCode = statusCode;
        copySafeUpstreamHeaders(proxyRes, res, copiedResponseHeaders);
        res.flushHeaders?.();
        proxyRes.on("error", () => {
          if (!res.destroyed && !res.writableEnded) res.destroy?.();
        });
        proxyRes.pipe(res);
        return;
      }

      const chunks = [];
      let totalBytes = 0;
      let streamingThrough = false;

      const startStreamingThrough = () => {
        if (streamingThrough) return;
        streamingThrough = true;
        res.statusCode = statusCode;
        copySafeUpstreamHeaders(proxyRes, res, copiedResponseHeaders);
        res.flushHeaders?.();
        for (const buffered of chunks) {
          if (!res.destroyed && !res.writableEnded) res.write(buffered);
        }
        chunks.length = 0;
      };

      proxyRes.on("data", (chunk) => {
        if (clientClosed || res.destroyed || res.writableEnded) {
          proxyRes.destroy();
          return;
        }
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        if (streamingThrough) {
          res.write(buf);
          return;
        }
        totalBytes += buf.length;
        chunks.push(buf);
        if (totalBytes > maxConnectedHtmlBytes) {
          startStreamingThrough();
        }
      });

      proxyRes.on("end", () => {
        if (clientClosed || res.destroyed || res.writableEnded) return;
        if (streamingThrough) {
          res.end();
          return;
        }
        const bodyBuffer = Buffer.concat(chunks);
        const bodyText = bodyBuffer.toString("utf8");
        if (isMcpOAuthConnectedHtml(bodyText)) {
          res.statusCode = 303;
          res.setHeader("Location", kMcpOAuthCompletePath);
          res.setHeader(
            "Set-Cookie",
            buildCompleteProofSetCookie({
              req,
              nowMs: nowFn(),
              ttlSec: proofTtlSec,
              secret: proofSecret,
            }),
          );
          res.setHeader("Cache-Control", "no-store");
          res.setHeader("Referrer-Policy", "no-referrer");
          res.setHeader("X-Content-Type-Options", "nosniff");
          res.end();
          return;
        }
        res.statusCode = statusCode;
        copySafeUpstreamHeaders(proxyRes, res, copiedResponseHeaders);
        res.end(bodyBuffer);
      });

      proxyRes.on("error", () => {
        if (clientClosed || res.destroyed || res.writableEnded) return;
        if (!res.headersSent) {
          clearCopiedResponseHeaders();
          res.status(502).json({ error: "Gateway unavailable" });
        } else {
          res.destroy?.();
        }
      });
    },
  );

  if (Number.isFinite(timeoutMs) && timeoutMs > 0 && typeof proxyReq.setTimeout === "function") {
    proxyReq.setTimeout(timeoutMs, () => {
      timedOut = true;
      proxyReq.destroy?.();
      upstreamRes?.destroy?.();
      if (!res.destroyed && !res.writableEnded) {
        if (!res.headersSent) {
          clearCopiedResponseHeaders();
          res.status(504).json({ error: "Gateway timed out" });
        } else {
          res.destroy?.();
        }
      }
    });
  }

  res.on?.("close", () => {
    if (!res.writableEnded) {
      clientClosed = true;
      proxyReq.destroy?.();
      upstreamRes?.destroy?.();
    }
  });

  proxyReq.on("error", (err) => {
    upstreamRes?.unpipe?.(res);
    upstreamRes?.destroy?.();
    if (clientClosed || res.destroyed || res.writableEnded) return;
    if (!res.headersSent) {
      clearCopiedResponseHeaders();
      const isTimeout = timedOut || err?.code === "ETIMEDOUT";
      res.status(isTimeout ? 504 : 502).json({
        error: isTimeout ? "Gateway timed out" : "Gateway unavailable",
      });
    } else if (timedOut || upstreamRes) {
      res.destroy?.();
    } else {
      res.end?.();
    }
  });

  proxyReq.end();
};

module.exports = {
  kMcpOAuthCallbackPath,
  kMcpOAuthCompletePath,
  kCompleteProofCookieName,
  kCompleteProofTtlSec,
  kMaxConnectedHtmlBytes,
  kDefaultCallbackProxyTimeoutMs,
  kCompletePageCsp,
  kCompletePageHtml,
  kUnavailableCompletePageHtml,
  hasQueryString,
  hasOAuthCallbackCodeAndState,
  isHtmlContentType,
  isMcpOAuthConnectedHtml,
  isUnavailableCompleteHtml,
  signCompleteProof,
  verifyCompleteProof,
  extractCookieValue,
  isHttpsRequest,
  buildCompleteProofSetCookie,
  createMcpOAuthCallbackProxyHeaders,
  handleMcpOAuthCompletePage,
  proxyMcpOAuthCallbackRequest,
};
