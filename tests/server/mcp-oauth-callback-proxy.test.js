const crypto = require("crypto");
const fs = require("fs");
const http = require("http");
const path = require("path");
const express = require("express");
const compression = require("compression");
const httpProxy = require("http-proxy-3");

const { shouldCompress } = require("../../lib/server/compression-filter");
const { setupUiSecurityHeaders } = require("../../lib/server/setup-ui-headers");
const { stripSessionCookie } = require("../../lib/server/proxy-identity");
const {
  registerProxyRoutes,
  createIsProxiedPath,
  kGatewayMcpOAuthCompletePath,
} = require("../../lib/server/routes/proxy");
const {
  kMcpOAuthCallbackPath,
  kMcpOAuthCompletePath,
  kCompleteProofCookieName,
  kCompleteProofTtlSec,
  kCompletePageCsp,
  hasQueryString,
  hasOAuthCallbackCodeAndState,
  isMcpOAuthConnectedHtml,
  isUnavailableCompleteHtml,
  signCompleteProof,
  verifyCompleteProof,
} = require("../../lib/server/mcp-oauth-callback-proxy");

// Isolated synthetic regression suite for OAUTH-28475 / GST-7058:
// Zero live credentials, zero real OAuth providers, zero prod/network access.
// Drives real AlphaClaw Express + compression + setupUiSecurityHeaders +
// registerProxyRoutes against an isolated synthetic OAuth token endpoint and a
// faithful gateway callback fixture using pinned openclaw@2026.12.21 HTML/CSP.

const listen = (server) =>
  new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve(server.address().port));
  });

const close = (server) =>
  new Promise((resolve, reject) => {
    server.closeAllConnections?.();
    server.close((err) => (err ? reject(err) : resolve()));
  });

const kMobileSafariHeaders = Object.freeze({
  "User-Agent":
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1",
  Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  "X-Forwarded-Proto": "https",
  "X-Forwarded-Host": "box.example.test",
  "X-Forwarded-For": "203.0.113.25",
});

const extractCookiePair = (setCookieHeader) =>
  String(setCookieHeader || "").split(";")[0].trim();

// The pages OpenClaw's own callback handler answers with, titles and all.
const readPinnedOpenclawCallbackPages = () => {
  const dist = path.join(__dirname, "../../node_modules/openclaw/dist");
  const source = fs
    .readdirSync(dist)
    .filter((name) => /^mcp-oauth-callback-.*\.mjs$/.test(name))
    .map((name) => fs.readFileSync(path.join(dist, name), "utf8"))
    .find((text) => text.includes("CONNECTED_HTML=renderOAuthPage("));
  const page = (name) => {
    const [, args] = source.match(new RegExp(name + "=renderOAuthPage\\(\\{(.*?)\\}\\)"));
    return Object.fromEntries([...args.matchAll(/(\w+):`([^`]*)`/g)].map(([, key, value]) => [key, value]));
  };
  return { connected: page("CONNECTED_HTML"), retry: page("RETRY_HTML"), expired: page("EXPIRED_HTML") };
};

const loadPinnedOpenclawOAuthTemplates = async () => {
  const { i: renderOAuthPage } = await import(
    "../../node_modules/openclaw/dist/oauth-page-D2w70qYo.mjs"
  );
  const { t: oauthPageCsp } = await import(
    "../../node_modules/openclaw/dist/oauth-page-csp-bPNv9Wyc.mjs"
  );
  const pages = readPinnedOpenclawCallbackPages();
  return {
    connectedHtml: renderOAuthPage(pages.connected),
    retryHtml: renderOAuthPage(pages.retry),
    expiredHtml: renderOAuthPage(pages.expired),
    oauthPageCsp,
  };
};

describe("server/mcp-oauth-callback-proxy (unit helpers & proof cookie)", () => {
  it("detects valid code+state callbacks and rejects missing/error params", () => {
    expect(hasOAuthCallbackCodeAndState("/oauth/mcp/callback?code=abc&state=xyz")).toBe(true);
    expect(
      hasOAuthCallbackCodeAndState(
        "/oauth/mcp/callback?code=abc&state=xyz&iss=https%3A%2F%2Fauth.example.test%2Foauth",
      ),
    ).toBe(true);
    expect(hasOAuthCallbackCodeAndState("/oauth/mcp/callback?state=xyz")).toBe(false);
    expect(hasOAuthCallbackCodeAndState("/oauth/mcp/callback?code=abc")).toBe(false);
    expect(hasOAuthCallbackCodeAndState("/oauth/mcp/callback?code=&state=xyz")).toBe(false);
    expect(hasOAuthCallbackCodeAndState("/oauth/mcp/callback?code=abc&state=xyz&error=denied")).toBe(false);
    expect(hasOAuthCallbackCodeAndState("/oauth/mcp/callback")).toBe(false);
  });

  it("recognises the connected page of OpenClaw 2026.12.4 and of the pinned one", () => {
    const page = (heading) => "<html><head><title>Account connected</title></head><body><h1>" + heading + "</h1></body></html>";
    expect(readPinnedOpenclawCallbackPages().connected.heading).toBe("You\u2019re connected");
    for (const heading of ["You&#39;re connected.", "You\u2019re connected"]) expect(isMcpOAuthConnectedHtml(page(heading)), heading).toBe(true);
    expect(isMcpOAuthConnectedHtml(page("Sign-in didn\u2019t complete"))).toBe(false);
  });

  it("detects any query string strictly", () => {
    expect(hasQueryString("/oauth/mcp/callback/complete")).toBe(false);
    expect(hasQueryString("/oauth/mcp/callback/complete?")).toBe(true);
    expect(hasQueryString("/oauth/mcp/callback/complete?state=abc")).toBe(true);
    expect(hasQueryString("/oauth/mcp/callback/complete?foo=1")).toBe(true);
  });

  it("verifies OpenClaw connected HTML markers and rejects Control UI or arbitrary 200 HTML", async () => {
    const { connectedHtml, expiredHtml, retryHtml } = await loadPinnedOpenclawOAuthTemplates();
    expect(isMcpOAuthConnectedHtml(connectedHtml)).toBe(true);
    expect(isMcpOAuthConnectedHtml(expiredHtml)).toBe(false);
    expect(isMcpOAuthConnectedHtml(retryHtml)).toBe(false);
    expect(
      isMcpOAuthConnectedHtml(
        "<!doctype html><html><head><title>Error</title></head><body><h1>Something broke</h1></body></html>",
      ),
    ).toBe(false);
    expect(
      isMcpOAuthConnectedHtml(
        '<!doctype html><html data-openclaw-control-ui-base-path="/openclaw"><head><title>Account connected</title></head><body><h1>You&#39;re connected.</h1><openclaw-app></openclaw-app></body></html>',
      ),
    ).toBe(false);
  });

  it("signs and verifies short-lived HMAC proof tokens with expiry-only payload and fails closed on expiry, tampering, or wrong secret", () => {
    const secret = Buffer.from("0123456789abcdef0123456789abcdef", "utf8");
    const otherSecret = Buffer.from("fedcba9876543210fedcba9876543210", "utf8");
    const t0 = Date.parse("2026-12-21T22:00:00Z");

    const token = signCompleteProof({ nowMs: t0, ttlSec: 300, secret });
    expect(token).toMatch(/^\d{10}\.[A-Za-z0-9_-]+$/);
    expect(verifyCompleteProof(token, { nowMs: t0 + 1000, ttlSec: 300, secret })).toBe(true);
    expect(verifyCompleteProof(token, { nowMs: t0 + 299_000, ttlSec: 300, secret })).toBe(true);
    // Expired
    expect(verifyCompleteProof(token, { nowMs: t0 + 301_000, ttlSec: 300, secret })).toBe(false);
    // Wrong secret
    expect(verifyCompleteProof(token, { nowMs: t0 + 1000, ttlSec: 300, secret: otherSecret })).toBe(false);
    // Tampered payload or signature
    const [exp, sig] = token.split(".");
    expect(verifyCompleteProof(`${Number(exp) + 1}.${sig}`, { nowMs: t0 + 1000, ttlSec: 300, secret })).toBe(false);
    expect(verifyCompleteProof(`${exp}.${sig.slice(0, -1)}A`, { nowMs: t0 + 1000, ttlSec: 300, secret })).toBe(false);
    expect(verifyCompleteProof("", { nowMs: t0 + 1000, ttlSec: 300, secret })).toBe(false);
    // Defense-in-depth cookie strip in proxy-identity.js
    expect(
      stripSessionCookie(`foo=1; ${kCompleteProofCookieName}=${token}; setup_token=s; bar=2`),
    ).toBe("foo=1; bar=2");
  });
});

describe("server/mcp-oauth-callback-proxy (isolated synthetic provider + Express proxy)", () => {
  let providerServer;
  let gatewayServer;
  let proxyServer;
  let proxy;
  let proxyPort;
  let templates;
  let tokenExchanges;
  let gatewaySeenHeaders;
  let pendingStates;
  let customGatewayHandler;

  beforeAll(async () => {
    templates = await loadPinnedOpenclawOAuthTemplates();
  });

  beforeEach(async () => {
    tokenExchanges = [];
    gatewaySeenHeaders = [];
    pendingStates = new Map();
    customGatewayHandler = null;

    providerServer = http.createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        if (req.method === "POST" && req.url === "/oauth/token") {
          tokenExchanges.push({ body });
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              access_token: "synthetic-token-" + tokenExchanges.length,
              token_type: "Bearer",
              expires_in: 3600,
            }),
          );
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });
    const providerPort = await listen(providerServer);

    const respondHtml = (res, status, html) => {
      res.statusCode = status;
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("Referrer-Policy", "no-referrer");
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.setHeader("Content-Security-Policy", templates.oauthPageCsp);
      res.end(html);
    };

    gatewayServer = http.createServer(async (req, res) => {
      gatewaySeenHeaders.push({ url: req.url, headers: { ...req.headers } });
      if (typeof customGatewayHandler === "function") {
        const handled = await customGatewayHandler(req, res, respondHtml);
        if (handled) return;
      }
      const u = new URL(req.url, "http://127.0.0.1");
      if (req.method !== "GET" || u.pathname !== kMcpOAuthCallbackPath) {
        res.writeHead(404, { "Content-Type": "text/plain" });
        res.end("Not Found");
        return;
      }
      const state = u.searchParams.get("state")?.trim();
      const entry = state ? pendingStates.get(state) : undefined;
      if (!state || !entry || entry.consumed) {
        respondHtml(res, 404, templates.expiredHtml);
        return;
      }
      if (u.searchParams.has("error")) {
        respondHtml(res, 400, templates.retryHtml);
        return;
      }
      const code = u.searchParams.get("code")?.trim();
      if (!code || u.searchParams.getAll("iss").length > 1) {
        respondHtml(res, 400, templates.retryHtml);
        return;
      }
      entry.consumed = true;
      pendingStates.delete(state);
      const tokRes = await fetch(`http://127.0.0.1:${providerPort}/oauth/token`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: `grant_type=authorization_code&code=${encodeURIComponent(code)}`,
      });
      if (!tokRes.ok) {
        respondHtml(res, 400, templates.retryHtml);
        return;
      }
      await tokRes.json();
      respondHtml(res, 200, templates.connectedHtml);
    });
    const gwPort = await listen(gatewayServer);

    const app = express();
    app.set("trust proxy", 1);
    app.use(compression({ filter: shouldCompress }));
    app.use(setupUiSecurityHeaders);
    const isProxied = createIsProxiedPath([]);
    app.use((req, res, next) => (isProxied(req) ? next() : express.json()(req, res, next)));
    proxy = httpProxy.createProxyServer({
      target: `http://127.0.0.1:${gwPort}`,
      changeOrigin: true,
      proxyTimeout: 3000,
    });
    registerProxyRoutes({
      app,
      proxy,
      getGatewayUrl: () => `http://127.0.0.1:${gwPort}`,
      getGatewayToken: () => "synthetic-gw-token",
      isOpenAiCompatApiEnabled: () => false,
      SETUP_API_PREFIXES: [],
      requireAuth: (_req, res) => res.redirect(302, "/login.html"),
      oauthCallbackMiddleware: (_req, res) => res.status(404).json({ error: "local_oauth_404" }),
      webhookMiddleware: (_req, res) => res.status(404).end(),
      oauthCallbackProxyTimeoutMs: 400,
    });
    proxyServer = http.createServer(app);
    proxyPort = await listen(proxyServer);
  });

  afterEach(async () => {
    if (proxy) {
      proxy.close();
      proxy = null;
    }
    if (proxyServer) await close(proxyServer);
    if (gatewayServer) await close(gatewayServer);
    if (providerServer) await close(providerServer);
  });

  const getNoFollow = (reqPath, headers = kMobileSafariHeaders) =>
    fetch(`http://127.0.0.1:${proxyPort}${reqPath}`, {
      method: "GET",
      headers,
      redirect: "manual",
    });

  it("refuses bare direct visits to /oauth/mcp/callback/complete with 404 neutral HTML (never asserts Account connected)", async () => {
    const bare = await getNoFollow(kMcpOAuthCompletePath);
    expect(bare.status).toBe(404);
    expect(bare.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(bare.headers.get("cache-control")).toBe("no-store");
    expect(bare.headers.get("referrer-policy")).toBe("no-referrer");
    expect(bare.headers.get("x-content-type-options")).toBe("nosniff");
    expect(bare.headers.get("content-security-policy")).toBe(kCompletePageCsp);
    const body = await bare.text();
    expect(isUnavailableCompleteHtml(body)).toBe(true);
    expect(isMcpOAuthConnectedHtml(body)).toBe(false);
    expect(body).not.toContain("Account connected");
    expect(body).not.toContain("connected.");
    expect(tokenExchanges).toHaveLength(0);
    expect(gatewaySeenHeaders).toHaveLength(0);
  });

  it("redirects genuine mobile callback success via 303 + HMAC proof cookie to /complete, keeps refresh clean with one exchange, strips cookies to gateway, and rejects replayed callback", async () => {
    const validState = "syn-state-" + crypto.randomBytes(8).toString("hex");
    const validCode = "syn-auth-code";
    const iss = "https://issuer.example.test/oauth";
    pendingStates.set(validState, { consumed: false });
    const callbackPath = `/oauth/mcp/callback?code=${validCode}&state=${validState}&iss=${encodeURIComponent(iss)}`;

    // 1. First genuine callback return (mobile Safari over HTTPS): 303 PRG + scoped proof cookie, single exchange, inbound cookies stripped before gateway.
    const first = await getNoFollow(callbackPath, {
      ...kMobileSafariHeaders,
      Cookie: "setup_token=secret-session; other_cookie=drop-me",
    });
    expect(first.status).toBe(303);
    expect(first.headers.get("location")).toBe(kMcpOAuthCompletePath);
    expect(first.headers.get("cache-control")).toBe("no-store");
    expect(first.headers.get("referrer-policy")).toBe("no-referrer");
    expect(first.headers.get("x-content-type-options")).toBe("nosniff");
    expect(await first.text()).toBe("");
    expect(tokenExchanges).toHaveLength(1);
    // Gateway never saw inbound browser cookies.
    expect(gatewaySeenHeaders[0].headers.cookie).toBeUndefined();

    // Proof cookie carries ONLY timestamp+HMAC (zero code/state/iss), scoped strictly to /oauth/mcp/callback/complete.
    const setCookie = first.headers.get("set-cookie");
    expect(setCookie).toBeTruthy();
    expect(setCookie).toContain(`${kCompleteProofCookieName}=`);
    expect(setCookie).toContain(`Path=${kMcpOAuthCompletePath}`);
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("SameSite=Lax");
    expect(setCookie).toContain(`Max-Age=${kCompleteProofTtlSec}`);
    expect(setCookie).toContain("Secure");
    expect(setCookie).not.toContain(validState);
    expect(setCookie).not.toContain(validCode);
    expect(setCookie).not.toContain("issuer.example.test");
    const proofCookie = extractCookiePair(setCookie);

    // 2. Browser follows Location WITH proof cookie -> 200 Account connected (mobile-safe, credential-free).
    const landing = await getNoFollow(first.headers.get("location"), {
      ...kMobileSafariHeaders,
      Cookie: proofCookie,
    });
    expect(landing.status).toBe(200);
    expect(landing.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(landing.headers.get("cache-control")).toBe("no-store");
    expect(landing.headers.get("referrer-policy")).toBe("no-referrer");
    expect(landing.headers.get("x-content-type-options")).toBe("nosniff");
    expect(landing.headers.get("content-security-policy")).toBe(kCompletePageCsp);
    const landingHtml = await landing.text();
    expect(landingHtml).toContain('<meta name="viewport" content="width=device-width, initial-scale=1" />');
    expect(landingHtml).toContain("<title>Account connected</title>");
    expect(landingHtml).toContain("You&#39;re connected.");
    expect(landingHtml).toContain("Return to the chat.");
    expect(landingHtml).not.toContain(validState);
    expect(landingHtml).not.toContain(validCode);
    expect(tokenExchanges).toHaveLength(1);

    // 3. Repeated mobile Safari reloads on /complete with proof cookie stay 200 and NEVER repeat token exchange.
    for (let i = 0; i < 3; i += 1) {
      const refresh = await getNoFollow(kMcpOAuthCompletePath, {
        "User-Agent": kMobileSafariHeaders["User-Agent"],
        Accept: "text/html",
        Cookie: proofCookie,
      });
      expect(refresh.status).toBe(200);
      expect(await refresh.text()).toContain("Account connected");
    }
    expect(tokenExchanges).toHaveLength(1);

    // 4. Even WITH a valid proof cookie, ANY query string on /complete fails closed with 404 neutral HTML.
    for (const badPath of [
      "/oauth/mcp/callback/complete?state=abc&code=123",
      "/oauth/mcp/callback/complete?foo=bar",
      "/oauth/mcp/callback/complete?",
    ]) {
      const badRes = await getNoFollow(badPath, {
        ...kMobileSafariHeaders,
        Cookie: proofCookie,
      });
      expect(badRes.status, badPath).toBe(404);
      const badBody = await badRes.text();
      expect(badBody, badPath).not.toContain("Account connected");
    }

    // 5. Tampered cookie on /complete fails closed with 404 neutral HTML.
    const tampered = await getNoFollow(kMcpOAuthCompletePath, {
      ...kMobileSafariHeaders,
      Cookie: `${kCompleteProofCookieName}=9999999999.forgedsig`,
    });
    expect(tampered.status).toBe(404);
    expect(await tampered.text()).not.toContain("Account connected");

    // 6. Replaying the original /oauth/mcp/callback?code=...&state=<used> still fails closed with 404 expired HTML.
    const replay = await getNoFollow(callbackPath);
    expect(replay.status).toBe(404);
    expect(replay.headers.get("location")).toBeNull();
    expect(replay.headers.get("set-cookie")).toBeNull();
    expect(replay.headers.get("cache-control")).toBe("no-store");
    const replayHtml = await replay.text();
    expect(replayHtml).toContain("<title>Sign-in link expired</title>");
    expect(replayHtml).toContain("This sign-in link expired or was already used");
    expect(tokenExchanges).toHaveLength(1);
  });

  it("keeps unknown, missing, expired, and OAuth-error states fail-closed with zero token exchange and zero Set-Cookie", async () => {
    const validState = "syn-err-" + crypto.randomBytes(6).toString("hex");
    pendingStates.set(validState, { consumed: false });

    const cases = [
      { path: "/oauth/mcp/callback", expectedStatus: 404, expectedTitle: "Sign-in link expired" },
      { path: "/oauth/mcp/callback?code=abc&state=never-issued", expectedStatus: 404, expectedTitle: "Sign-in link expired" },
      { path: `/oauth/mcp/callback?error=access_denied&state=${validState}`, expectedStatus: 400, expectedTitle: "Sign-in incomplete" },
      { path: `/oauth/mcp/callback?state=${validState}`, expectedStatus: 400, expectedTitle: "Sign-in incomplete" },
    ];

    for (const tc of cases) {
      const res = await getNoFollow(tc.path);
      expect(res.status, tc.path).toBe(tc.expectedStatus);
      expect(res.headers.get("location"), tc.path).toBeNull();
      expect(res.headers.get("set-cookie"), tc.path).toBeNull();
      const body = await res.text();
      expect(body, tc.path).toContain(`<title>${tc.expectedTitle}</title>`);
    }
    expect(tokenExchanges).toHaveLength(0);
  });

  it("handles HEAD and rejects POST on /oauth/mcp/callback/complete", async () => {
    expect(kGatewayMcpOAuthCompletePath).toBe(kMcpOAuthCompletePath);
    const bareHead = await fetch(`http://127.0.0.1:${proxyPort}${kMcpOAuthCompletePath}`, {
      method: "HEAD",
      redirect: "manual",
    });
    expect(bareHead.status).toBe(404);
    expect(await bareHead.text()).toBe("");

    const postRes = await fetch(`http://127.0.0.1:${proxyPort}${kMcpOAuthCompletePath}`, {
      method: "POST",
      redirect: "manual",
    });
    expect(postRes.status).toBe(404);
  });

  it("does NOT rewrite unexpected 200 HTML (missing connected markers) or oversized 200 HTML into 303 /complete", async () => {
    customGatewayHandler = (_req, res) => {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      res.end("<!doctype html><html><head><title>Unexpected interstitial</title></head><body><h1>Hold on</h1></body></html>");
      return true;
    };
    const interstitial = await getNoFollow("/oauth/mcp/callback?code=c1&state=s1");
    expect(interstitial.status).toBe(200);
    expect(interstitial.headers.get("location")).toBeNull();
    expect(interstitial.headers.get("set-cookie")).toBeNull();
    expect(await interstitial.text()).toContain("Unexpected interstitial");

    customGatewayHandler = (_req, res) => {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><html><head><title>Account connected</title></head><body><h1>You&#39;re connected.</h1><p>${"x".repeat(70 * 1024)}</p></body></html>`);
      return true;
    };
    const oversized = await getNoFollow("/oauth/mcp/callback?code=c2&state=s2");
    expect(oversized.status).toBe(200);
    expect(oversized.headers.get("location")).toBeNull();
    expect(oversized.headers.get("set-cookie")).toBeNull();
  });

  it("passes upstream native 303 PRG redirect through verbatim while stripping upstream Set-Cookie", async () => {
    customGatewayHandler = (_req, res) => {
      res.writeHead(303, {
        Location: "/oauth/mcp/callback/complete",
        "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer",
        "Set-Cookie": "should-be-stripped=1; Path=/",
      });
      res.end();
      return true;
    };
    const res = await getNoFollow("/oauth/mcp/callback?code=c1&state=s1");
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("/oauth/mcp/callback/complete");
    expect(res.headers.get("set-cookie")).toBeNull();
  });

  it("reproduces crawler-first consumption (synthetic credential-free): crawler consumes one-time state first, browser then gets 404 expired with zero UA gating (upstream OpenClaw disposition)", async () => {
    const validState = "syn-crawl-" + crypto.randomBytes(8).toString("hex");
    const validCode = "syn-crawl-code";
    const iss = "https://issuer.example.test/oauth";
    pendingStates.set(validState, { consumed: false });
    const callbackPath = `/oauth/mcp/callback?code=${validCode}&state=${validState}&iss=${encodeURIComponent(iss)}`;

    // 1. Crawler/unfurler arrives first on GET /oauth/mcp/callback?code=&state= (no UA blocking in AlphaClaw).
    const crawlerRes = await getNoFollow(callbackPath, {
      "User-Agent": "TelegramBot (like TwitterBot)",
      Accept: "*/*",
      "X-Forwarded-Proto": "https",
      "X-Forwarded-Host": "box.example.test",
      "X-Forwarded-For": "198.51.100.77",
    });
    expect(crawlerRes.status).toBe(303);
    expect(crawlerRes.headers.get("location")).toBe(kMcpOAuthCompletePath);
    expect(tokenExchanges).toHaveLength(1);

    // 2. Real browser arrives subsequently without crawler's proof cookie -> gateway rejects consumed state with 404 expired (+0 exchanges).
    const browserRes = await getNoFollow(callbackPath, kMobileSafariHeaders);
    expect(browserRes.status).toBe(404);
    expect(browserRes.headers.get("location")).toBeNull();
    expect(browserRes.headers.get("set-cookie")).toBeNull();
    const browserHtml = await browserRes.text();
    expect(browserHtml).toContain("<title>Sign-in link expired</title>");
    expect(browserHtml).toContain("This sign-in link expired or was already used");
    expect(browserHtml).not.toContain(validState);
    expect(browserHtml).not.toContain(validCode);
    expect(tokenExchanges).toHaveLength(1);

    // 3. Direct browser visit to /complete without a valid proof cookie stays 404 non-assertive.
    const bareComplete = await getNoFollow(kMcpOAuthCompletePath, kMobileSafariHeaders);
    expect(bareComplete.status).toBe(404);
    expect(await bareComplete.text()).not.toContain("Account connected");
  });

  it("does not depend on User-Agent matching as a security boundary in mcp-oauth-callback-proxy.js", () => {
    const fs = require("fs");
    const path = require("path");
    const src = fs.readFileSync(
      path.resolve(__dirname, "../../lib/server/mcp-oauth-callback-proxy.js"),
      "utf8",
    );
    expect(src).not.toMatch(/user-agent|TelegramBot|bot\b/i);
  });

  it("returns 504 on a hung gateway callback within the bounded timeout", async () => {
    customGatewayHandler = () => true; // never responds
    const res = await getNoFollow("/oauth/mcp/callback?code=c1&state=s1");
    expect(res.status).toBe(504);
    expect(await res.json()).toEqual({ error: "Gateway timed out" });
  });
});
