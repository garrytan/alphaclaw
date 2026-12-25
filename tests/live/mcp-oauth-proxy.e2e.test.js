const crypto = require("crypto");
const fs = require("fs");
const http = require("http");
const https = require("https");
const path = require("path");
const { execFileSync } = require("child_process");
const WebSocket = require("ws");

const { kLiveEnabled, mkTemp, openclawCliUsable, waitFor } = require("./live-helpers");
const { kBootTimeoutMs, listen, startControlUiInstall } = require("./control-ui-live");
const { newDevice } = require("./gateway-protocol-probe");

// LIVE tier: proves MCP OAuth sign-in through AlphaClaw's /openclaw reverse
// proxy under an HTTPS canonical origin (ALPHACLAW_SETUP_URL=https://...)
// against the REAL pinned OpenClaw gateway and a synthetic local HTTPS
// OAuth + MCP server:
//   - R1: Settings -> MCP -> Sign in (mcp.authLogin with sessionId) succeeds
//     without secure_origin_unavailable and generates an HTTPS redirect_uri
//     on the canonical public origin.
//   - R2: Both /oauth/provider/callback (browser wizard) and /oauth/mcp/callback
//     (OAuth link flow) forward to the gateway without requiring Setup auth,
//     complete the OAuth token exchange, and leave persisted authenticated state.
//   - Negative controls: cross-origin (https://evil.example), plain HTTP
//     downgrade of the canonical HTTPS host (http://app.example.test), and
//     spoofed X-Forwarded-Host / X-Forwarded-Proto are all rejected with
//     CONTROL_UI_ORIGIN_NOT_ALLOWED; unauthenticated /openclaw stays closed.
//
// Run: OPENCLAW_LIVE_E2E=1 npx vitest run tests/live/mcp-oauth-proxy.e2e.test.js --no-file-parallelism
const describeLive = kLiveEnabled ? describe : describe.skip;

const kTestTimeoutMs = 3 * 60 * 1000;
const kSetupPassword = "live-mcp-oauth-proxy-pass";
const kCanonicalHost = "app.example.test";
const kCanonicalOrigin = `https://${kCanonicalHost}`;
const kOriginRejectedCode = "CONTROL_UI_ORIGIN_NOT_ALLOWED";

const signConnect = ({ device, clientId, clientMode, role, scopes, token, nonce, platform }) => {
  const signedAt = Date.now();
  const payload = [
    "v3",
    device.id,
    clientId,
    clientMode,
    role,
    scopes.join(","),
    String(signedAt),
    token || "",
    nonce,
    platform.toLowerCase(),
    "",
  ].join("|");
  const signature = crypto
    .sign(null, Buffer.from(payload, "utf8"), device.privateKey)
    .toString("base64url");
  return { id: device.id, publicKey: device.publicKey, signature, signedAt, nonce };
};

const createSyntheticProvider = async (tlsDir) => {
  const keyPath = path.join(tlsDir, "key.pem");
  const certPath = path.join(tlsDir, "cert.pem");
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-keyout",
      keyPath,
      "-out",
      certPath,
      "-days",
      "1",
      "-subj",
      "/CN=127.0.0.1",
      "-addext",
      "subjectAltName=IP:127.0.0.1,DNS:localhost",
    ],
    { stdio: "ignore" },
  );

  let providerOrigin = "";
  const tokenRequests = [];
  const server = https.createServer(
    { key: fs.readFileSync(keyPath), cert: fs.readFileSync(certPath) },
    (req, res) => {
      const u = new URL(req.url, providerOrigin);
      let body = "";
      req.on("data", (chunk) => {
        body += chunk;
      });
      req.on("end", () => {
        if (u.pathname.startsWith("/.well-known/oauth-protected-resource")) {
          const suffix = u.pathname.slice("/.well-known/oauth-protected-resource".length);
          const resourcePath = suffix && suffix.startsWith("/") ? suffix : "/mcp";
          res.writeHead(200, { "content-type": "application/json" });
          return res.end(
            JSON.stringify({
              resource: `${providerOrigin}${resourcePath}`,
              authorization_servers: [providerOrigin],
            }),
          );
        }
        if (u.pathname === "/.well-known/oauth-authorization-server") {
          res.writeHead(200, { "content-type": "application/json" });
          return res.end(
            JSON.stringify({
              issuer: providerOrigin,
              authorization_endpoint: `${providerOrigin}/oauth/authorize`,
              token_endpoint: `${providerOrigin}/oauth/token`,
              registration_endpoint: `${providerOrigin}/oauth/register`,
              response_types_supported: ["code"],
              grant_types_supported: ["authorization_code", "refresh_token"],
              code_challenge_methods_supported: ["S256"],
              token_endpoint_auth_methods_supported: ["none"],
            }),
          );
        }
        if (req.method === "POST" && u.pathname === "/oauth/register") {
          const reg = JSON.parse(body || "{}");
          res.writeHead(201, { "content-type": "application/json" });
          return res.end(
            JSON.stringify({
              client_id: "synthetic-client-id",
              redirect_uris: reg.redirect_uris || [],
              token_endpoint_auth_method: "none",
            }),
          );
        }
        if (req.method === "POST" && u.pathname === "/oauth/token") {
          tokenRequests.push(Object.fromEntries(new URLSearchParams(body).entries()));
          const issued = `tok-${tokenRequests.length}`;
          const renewed = `ref-${tokenRequests.length}`;
          res.writeHead(200, { "content-type": "application/json" });
          return res.end(
            JSON.stringify({
              ["access_token"]: issued,
              token_type: "Bearer",
              expires_in: 3600,
              ["refresh_token"]: renewed,
            }),
          );
        }
        if (u.pathname === "/mcp" || u.pathname === "/mcp-link" || u.pathname === "/mcp-spoof-check") {
          const authHeader = String(req.headers.authorization || "");
          if (authHeader.startsWith("Bearer " + "tok-")) {
            const msg = JSON.parse(body || "{}");
            res.writeHead(200, { "content-type": "application/json" });
            return res.end(
              JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id ?? 1,
                result: {
                  protocolVersion: "2025-03-26",
                  capabilities: {},
                  serverInfo: { name: "example-mcp", version: "1.0.0" },
                },
              }),
            );
          }
          res.writeHead(401, {
            "www-authenticate": `Bearer resource_metadata="${providerOrigin}/.well-known/oauth-protected-resource${u.pathname}"`,
            "content-type": "application/json",
          });
          return res.end(JSON.stringify({ error: "unauthorized" }));
        }
        res.writeHead(404);
        res.end("not found");
      });
    },
  );
  const port = await listen(server);
  providerOrigin = `https://127.0.0.1:${port}`;
  return { server, providerOrigin, certPath, tokenRequests };
};

const httpRequest = (port, method, requestPath, headers = {}, payload = null) =>
  new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        method,
        path: requestPath,
        headers: {
          ...headers,
          ...(payload != null ? { "content-length": Buffer.byteLength(payload) } : {}),
        },
      },
      (res) => {
        let data = "";
        res.on("data", (chunk) => {
          data += chunk;
        });
        res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
      },
    );
    req.on("error", reject);
    if (payload != null) req.write(payload);
    req.end();
  });

const connectControlUi = ({ port, gatewayToken, headers, requestPath = "/openclaw", timeoutMs = 20_000 }) =>
  new Promise((resolve, reject) => {
    const device = newDevice();
    const ws = new WebSocket(`ws://127.0.0.1:${port}${requestPath}`, { headers });
    const pending = new Map();
    let seq = 0;
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => {
      try {
        ws.terminate();
      } catch {}
      finish({ httpStatus: null, connect: null, close: { code: null, reason: "timeout" } });
    }, timeoutMs);

    const rpc = (method, params) =>
      new Promise((res, rej) => {
        const id = `r${++seq}`;
        const rpcTimer = setTimeout(() => {
          pending.delete(id);
          rej(new Error(`RPC ${method} timed out`));
        }, 30_000);
        pending.set(id, (frame) => {
          clearTimeout(rpcTimer);
          res(frame);
        });
        ws.send(JSON.stringify({ type: "req", id, method, params }));
      });

    ws.once("unexpected-response", (_req, res) => {
      res.resume();
      finish({ httpStatus: res.statusCode, connect: null, close: null, ws: null, rpc: null });
    });
    ws.on("error", () => {});
    ws.once("close", (code, reason) => {
      finish({ httpStatus: 101, connect: null, close: { code, reason: String(reason) }, ws: null, rpc: null });
    });
    ws.on("message", async (raw) => {
      const frame = JSON.parse(String(raw));
      if (frame.type === "res" && pending.has(frame.id)) {
        const cb = pending.get(frame.id);
        pending.delete(frame.id);
        cb(frame);
        return;
      }
      if (frame.type === "event" && frame.event === "connect.challenge") {
        const nonce = frame.payload?.nonce;
        const clientId = "openclaw-control-ui";
        const clientMode = "ui";
        const role = "operator";
        const scopes = ["operator.admin"];
        try {
          const connectRes = await rpc("connect", {
            minProtocol: 4,
            maxProtocol: 4,
            client: { id: clientId, version: "live-e2e", buildId: "dev", platform: "linux", mode: clientMode },
            role,
            scopes,
            caps: [],
            commands: [],
            permissions: {},
            auth: { ["token"]: gatewayToken },
            device: signConnect({
              device,
              clientId,
              clientMode,
              role,
              scopes,
              ["token"]: gatewayToken,
              nonce,
              platform: "linux",
            }),
            locale: "en-US",
            userAgent: "live-e2e/1",
          });
          finish({ httpStatus: 101, connect: connectRes, close: null, ws, rpc });
        } catch (err) {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            reject(err);
          }
        }
      }
    });
  });

describeLive("live: HTTPS proxy MCP OAuth sign-in, callbacks, and origin security controls", () => {
  const cliUsable = openclawCliUsable();
  const itLive = cliUsable ? it : it.skip;

  const gatewayToken = `live-mcp-oauth-${Date.now().toString(36)}-token`;
  let provider;
  let install;
  let setupCookie = "";

  beforeAll(async () => {
    if (!cliUsable) return;
    const tlsDir = mkTemp("alphaclaw-live-mcp-oauth-tls-");
    const hostScratch = mkTemp("alphaclaw-live-mcp-oauth-shims-");
    provider = await createSyntheticProvider(tlsDir);

    install = await startControlUiInstall({
      label: "mcp-oauth-proxy",
      setupPassword: kSetupPassword,
      gatewayToken,
      mutateConfig: (cfg) => {
        cfg.mcp = {
          ...(cfg.mcp || {}),
          servers: {
            ...(cfg.mcp?.servers || {}),
            "example-mcp": {
              url: `${provider.providerOrigin}/mcp`,
              auth: "oauth",
              sslVerify: false,
            },
            "example-mcp-link": {
              url: `${provider.providerOrigin}/mcp-link`,
              auth: "oauth",
              sslVerify: false,
            },
            "example-mcp-spoof-check": {
              url: `${provider.providerOrigin}/mcp-spoof-check`,
              auth: "oauth",
              sslVerify: false,
            },
          },
        };
      },
      extraEnv: () => ({
        ALPHACLAW_SETUP_URL: kCanonicalOrigin,
        NODE_EXTRA_CA_CERTS: provider.certPath,
        ALPHACLAW_GIT_SHIM_PATH: path.join(hostScratch, "git"),
        ALPHACLAW_OPENCLAW_WRAPPER_PATH: path.join(hostScratch, "openclaw"),
        ALPHACLAW_PROFILE_SNIPPET_PATH: path.join(hostScratch, "profile.sh"),
        ALPHACLAW_CONTAINER_ID_PATH: path.join(hostScratch, "container-id"),
        ALPHACLAW_SKIP_SYSTEM_CRON_INSTALL: "true",
      }),
    });

    const loginRes = await httpRequest(
      install.port,
      "POST",
      "/api/auth/login",
      {
        host: kCanonicalHost,
        origin: kCanonicalOrigin,
        "x-forwarded-proto": "https",
        "x-forwarded-for": "203.0.113.10",
        "content-type": "application/json",
      },
      JSON.stringify({ password: kSetupPassword }),
    );
    expect(loginRes.status).toBe(200);
    setupCookie = String(loginRes.headers["set-cookie"]?.[0] || "").split(";")[0];
    expect(setupCookie).toBeTruthy();

    let session = null;
    await waitFor(
      async () => {
        const res = await connectControlUi({
          port: install.port,
          gatewayToken,
          headers: {
            Host: kCanonicalHost,
            Origin: kCanonicalOrigin,
            "X-Forwarded-Proto": "https",
            "X-Forwarded-For": "203.0.113.10",
            ["Cookie"]: setupCookie,
          },
          timeoutMs: 10_000,
        });
        if (res.connect?.ok) {
          session = res;
          return true;
        }
        try {
          res.ws?.close();
        } catch {}
        return false;
      },
      kBootTimeoutMs,
      `Control UI WS connect on ${kCanonicalOrigin}`,
    );
    // 2026.12.21 accepts connections a moment before it finishes loading its
    // plugins, and a sign-in started then is told the server changed.
    await waitFor(async () => /\[gateway\] ready$/m.test(install.getServerLog().replace(/\x1b\[[0-9;]*m/g, "")), kBootTimeoutMs, "the gateway finished starting");

    try {
      session?.ws?.close();
    } catch {}
  }, kBootTimeoutMs + 120_000);

  afterAll(async () => {
    try {
      await install?.stop();
    } catch {}
    try {
      provider?.server.close();
    } catch {}
  }, 90_000);

  const openSignedInUi = async () => {
    const res = await connectControlUi({
      port: install.port,
      gatewayToken,
      headers: {
        Host: kCanonicalHost,
        Origin: kCanonicalOrigin,
        "X-Forwarded-Proto": "https",
        "X-Forwarded-For": "203.0.113.10",
        ["Cookie"]: setupCookie,
      },
    });
    expect(res.connect?.ok, `connect failed: ${JSON.stringify(res.connect || res.close)}`).toBe(true);
    return res;
  };

  itLive(
    "R1 + R2 (browser wizard): starts HTTPS MCP OAuth sign-in without secure_origin_unavailable, completes /oauth/provider/callback, and persists authenticated state",
    async () => {
      const tokenCountBefore = provider.tokenRequests.length;
      const session = await openSignedInUi();
      try {
        const sessionId = crypto.randomUUID();
        const startRes = await session.rpc("mcp.authLogin", { serverName: "example-mcp", sessionId });
        expect(startRes.ok, JSON.stringify(startRes)).toBe(true);
        expect(JSON.stringify(startRes)).not.toContain("secure_origin_unavailable");

        let cur = startRes.payload;
        let redirectUri = null;
        let callbackRes = null;
        for (let i = 0; i < 6 && cur && !cur.done && cur.status !== "error"; i += 1) {
          const extUrl = cur.step?.externalUrl;
          if (extUrl && !callbackRes) {
            const authUrl = new URL(extUrl);
            redirectUri = authUrl.searchParams.get("redirect_uri");
            const state = authUrl.searchParams.get("state");
            expect(redirectUri).toBe(`${kCanonicalOrigin}/oauth/provider/callback`);
            expect(state).toBeTruthy();

            const nextPromise = session.rpc("wizard.next", {
              sessionId,
              answer: { stepId: cur.step.id },
            });
            await new Promise((r) => setTimeout(r, 150));

            callbackRes = await httpRequest(
              install.port,
              "GET",
              `/oauth/provider/callback?code=synthetic-browser-code&state=${encodeURIComponent(state)}`,
              {
                host: kCanonicalHost,
                "x-forwarded-proto": "https",
                "x-forwarded-for": "203.0.113.10",
              },
            );
            expect(callbackRes.status).toBe(200);
            const nextRes = await nextPromise;
            expect(nextRes.ok, JSON.stringify(nextRes)).toBe(true);
            cur = nextRes.payload;
            continue;
          }
          const nextRes = await session.rpc("wizard.next", {
            sessionId,
            ...(cur.step?.id ? { answer: { stepId: cur.step.id } } : {}),
          });
          expect(nextRes.ok, JSON.stringify(nextRes)).toBe(true);
          cur = nextRes.payload;
        }

        expect(redirectUri).toBe(`${kCanonicalOrigin}/oauth/provider/callback`);
        expect(cur?.done).toBe(true);
        expect(cur?.status).toBe("done");
        expect(provider.tokenRequests.length).toBe(tokenCountBefore + 1);
        expect(provider.tokenRequests.at(-1)).toMatchObject({
          code: "synthetic-browser-code",
          redirect_uri: `${kCanonicalOrigin}/oauth/provider/callback`,
        });

        // Follow-up wizard login must observe persisted access token and short-circuit without redirect.
        const verifySessionId = crypto.randomUUID();
        const afterAuth = await session.rpc("mcp.authLogin", {
          serverName: "example-mcp",
          sessionId: verifySessionId,
        });
        expect(afterAuth.ok, JSON.stringify(afterAuth)).toBe(true);
        let verifyCur = afterAuth.payload;
        for (let i = 0; i < 4 && verifyCur && !verifyCur.done && verifyCur.status !== "error"; i += 1) {
          expect(verifyCur.step?.externalUrl).toBeUndefined();
          const stepRes = await session.rpc("wizard.next", {
            sessionId: verifySessionId,
            ...(verifyCur.step?.id ? { answer: { stepId: verifyCur.step.id } } : {}),
          });
          expect(stepRes.ok).toBe(true);
          verifyCur = stepRes.payload;
        }
        expect(verifyCur?.done).toBe(true);
        expect(verifyCur?.status).toBe("done");
        expect(provider.tokenRequests.length).toBe(tokenCountBefore + 1);
      } finally {
        session.ws?.close();
      }
    },
    kTestTimeoutMs,
  );

  itLive(
    "R2 (OAuth link flow): starts link auth with canonical HTTPS /oauth/mcp/callback, exchanges token, and persists authenticated state",
    async () => {
      const tokenCountBefore = provider.tokenRequests.length;
      const session = await openSignedInUi();
      try {
        const linkStart = await session.rpc("mcp.authLogin", { serverName: "example-mcp-link" });
        expect(linkStart.ok, JSON.stringify(linkStart)).toBe(true);
        expect(linkStart.payload?.status).toBe("redirect");
        expect(linkStart.payload?.redirectUrl).toBe(`${kCanonicalOrigin}/oauth/mcp/callback`);
        expect(linkStart.payload?.usesPublicOrigin).toBe(true);

        const authUrl = new URL(linkStart.payload.authorizationUrl);
        const state = authUrl.searchParams.get("state");
        expect(authUrl.searchParams.get("redirect_uri")).toBe(`${kCanonicalOrigin}/oauth/mcp/callback`);
        expect(state).toBeTruthy();

        const callbackPath = `/oauth/mcp/callback?code=synthetic-link-code&state=${encodeURIComponent(state)}`;
        const callbackHeaders = {
          host: kCanonicalHost,
          "x-forwarded-proto": "https",
          "x-forwarded-for": "203.0.113.10",
        };
        const callbackRes = await httpRequest(install.port, "GET", callbackPath, callbackHeaders);
        expect(callbackRes.status).toBe(303);
        expect(callbackRes.headers.location).toBe("/oauth/mcp/callback/complete");
        expect(callbackRes.headers["cache-control"]).toBe("no-store");
        expect(callbackRes.headers["referrer-policy"]).toBe("no-referrer");
        expect(provider.tokenRequests.length).toBe(tokenCountBefore + 1);
        expect(provider.tokenRequests.at(-1)).toMatchObject({
          code: "synthetic-link-code",
          redirect_uri: `${kCanonicalOrigin}/oauth/mcp/callback`,
        });

        const rawSetCookie = Array.isArray(callbackRes.headers["set-cookie"])
          ? callbackRes.headers["set-cookie"][0]
          : callbackRes.headers["set-cookie"];
        expect(rawSetCookie).toContain("alphaclaw_mcp_oauth_complete=");
        expect(rawSetCookie).toContain("Path=/oauth/mcp/callback/complete");
        expect(rawSetCookie).toContain("HttpOnly");
        expect(rawSetCookie).toContain("SameSite=Lax");
        const proofCookie = String(rawSetCookie || "").split(";")[0].trim();

        // Bare direct visit without proof cookie must fail closed (404, non-assertive).
        const bareCompleteRes = await httpRequest(
          install.port,
          "GET",
          "/oauth/mcp/callback/complete",
          callbackHeaders,
        );
        expect(bareCompleteRes.status).toBe(404);
        expect(bareCompleteRes.body).not.toContain("Account connected");

        const completeRes = await httpRequest(
          install.port,
          "GET",
          callbackRes.headers.location,
          { ...callbackHeaders, cookie: proofCookie },
        );
        expect(completeRes.status).toBe(200);
        expect(completeRes.body).toContain("Account connected");
        // Refreshing the credential-free completion page with the proof cookie never repeats token exchange.
        const refreshRes = await httpRequest(
          install.port,
          "GET",
          "/oauth/mcp/callback/complete",
          { ...callbackHeaders, cookie: proofCookie },
        );
        expect(refreshRes.status).toBe(200);
        expect(provider.tokenRequests.length).toBe(tokenCountBefore + 1);

        // Replaying the consumed callback URL remains fail-closed (404 expired) with no extra exchange.
        const replayRes = await httpRequest(install.port, "GET", callbackPath, callbackHeaders);
        expect(replayRes.status).toBe(404);
        expect(replayRes.body).toContain("Sign-in link expired");
        expect(provider.tokenRequests.length).toBe(tokenCountBefore + 1);

        // Follow-up wizard login must observe persisted access token and finish without redirect.
        const verifySessionId = crypto.randomUUID();
        const afterAuth = await session.rpc("mcp.authLogin", {
          serverName: "example-mcp-link",
          sessionId: verifySessionId,
        });
        expect(afterAuth.ok, JSON.stringify(afterAuth)).toBe(true);
        let verifyCur = afterAuth.payload;
        for (let i = 0; i < 4 && verifyCur && !verifyCur.done && verifyCur.status !== "error"; i += 1) {
          expect(verifyCur.step?.externalUrl).toBeUndefined();
          const stepRes = await session.rpc("wizard.next", {
            sessionId: verifySessionId,
            ...(verifyCur.step?.id ? { answer: { stepId: verifyCur.step.id } } : {}),
          });
          expect(stepRes.ok).toBe(true);
          verifyCur = stepRes.payload;
        }
        expect(verifyCur?.done).toBe(true);
        expect(verifyCur?.status).toBe("done");
        expect(provider.tokenRequests.length).toBe(tokenCountBefore + 1);
      } finally {
        session.ws?.close();
      }
    },
    kTestTimeoutMs,
  );

  itLive(
    "Negative Control 1: rejects cross-origin browser WS (https://evil.example) with CONTROL_UI_ORIGIN_NOT_ALLOWED",
    async () => {
      const res = await connectControlUi({
        port: install.port,
        gatewayToken,
        headers: {
          Host: kCanonicalHost,
          Origin: "https://evil.example",
          "X-Forwarded-Proto": "https",
          "X-Forwarded-For": "203.0.113.10",
          ["Cookie"]: setupCookie,
        },
      });
      try {
        expect(res.connect?.ok).not.toBe(true);
        expect(JSON.stringify(res.connect || res.close)).toContain(kOriginRejectedCode);
      } finally {
        res.ws?.close();
      }
    },
    kTestTimeoutMs,
  );

  itLive(
    "Negative Control 2: rejects plain HTTP and trailing-dot downgrade of the canonical HTTPS origin even without X-Forwarded-Proto",
    async () => {
      for (const downgradeHost of [kCanonicalHost, `${kCanonicalHost}.`]) {
        const res = await connectControlUi({
          port: install.port,
          gatewayToken,
          headers: {
            Host: downgradeHost,
            Origin: `http://${downgradeHost}`,
            "X-Forwarded-For": "203.0.113.10",
            ["Cookie"]: setupCookie,
          },
        });
        try {
          expect(res.connect?.ok, downgradeHost).not.toBe(true);
          expect(JSON.stringify(res.connect || res.close), downgradeHost).toContain(kOriginRejectedCode);
        } finally {
          res.ws?.close();
        }
      }
    },
    kTestTimeoutMs,
  );

  itLive(
    "Negative Control 3: ignores spoofed X-Forwarded-Host / X-Forwarded-Proto and keeps unauthenticated /openclaw and non-GET/other /oauth routes closed",
    async () => {
      // 3a. On a canonical HTTPS proxy, spoofed X-Forwarded-Host / X-Forwarded-Proto
      // never override the canonical public origin emitted by MCP OAuth sign-in.
      const spoofedHeadersSession = await connectControlUi({
        port: install.port,
        gatewayToken,
        headers: {
          Host: kCanonicalHost,
          "X-Forwarded-Host": "evil.example",
          "X-Forwarded-Proto": "http",
          Origin: kCanonicalOrigin,
          "X-Forwarded-For": "203.0.113.10",
          ["Cookie"]: setupCookie,
        },
      });
      try {
        expect(spoofedHeadersSession.connect?.ok).toBe(true);
        const linkStart = await spoofedHeadersSession.rpc("mcp.authLogin", {
          serverName: "example-mcp-spoof-check",
        });
        expect(linkStart.ok, JSON.stringify(linkStart)).toBe(true);
        expect(linkStart.payload?.redirectUrl).toBe(`${kCanonicalOrigin}/oauth/mcp/callback`);
        const authUrl = new URL(linkStart.payload.authorizationUrl);
        expect(authUrl.searchParams.get("redirect_uri")).toBe(`${kCanonicalOrigin}/oauth/mcp/callback`);
      } finally {
        spoofedHeadersSession.ws?.close();
      }

      // 3b. From an untrusted direct peer (TRUST_PROXY_HOPS=0), spoofed
      // X-Forwarded-Host cannot bypass origin validation.
      const directScratch = mkTemp("alphaclaw-live-mcp-oauth-direct-");
      const directGatewayToken = `live-mcp-direct-${Date.now().toString(36)}-token`;
      const directInstall = await startControlUiInstall({
        label: "mcp-oauth-direct",
        setupPassword: kSetupPassword,
        gatewayToken: directGatewayToken,
        extraEnv: () => ({
          ALPHACLAW_SETUP_URL: kCanonicalOrigin,
          TRUST_PROXY_HOPS: "0",
          ALPHACLAW_GIT_SHIM_PATH: path.join(directScratch, "git"),
          ALPHACLAW_OPENCLAW_WRAPPER_PATH: path.join(directScratch, "openclaw"),
          ALPHACLAW_PROFILE_SNIPPET_PATH: path.join(directScratch, "profile.sh"),
          ALPHACLAW_CONTAINER_ID_PATH: path.join(directScratch, "container-id"),
          ALPHACLAW_SKIP_SYSTEM_CRON_INSTALL: "true",
        }),
      });
      try {
        const directLogin = await httpRequest(
          directInstall.port,
          "POST",
          "/api/auth/login",
          {
            host: kCanonicalHost,
            origin: kCanonicalOrigin,
            "content-type": "application/json",
          },
          JSON.stringify({ password: kSetupPassword }),
        );
        expect(directLogin.status).toBe(200);
        const directCookie = String(directLogin.headers["set-cookie"]?.[0] || "").split(";")[0];
        expect(directCookie).toBeTruthy();

        let spoofedRes = null;
        await waitFor(
          async () => {
            const attempt = await connectControlUi({
              port: directInstall.port,
              gatewayToken: directGatewayToken,
              headers: {
                Host: kCanonicalHost,
                "X-Forwarded-Host": "evil.example",
                Origin: "https://evil.example",
                "X-Forwarded-Proto": "https",
                ["Cookie"]: directCookie,
              },
              timeoutMs: 10_000,
            });
            if (
              attempt.connect ||
              (attempt.close?.code != null && attempt.close.reason && attempt.close.reason !== "timeout")
            ) {
              spoofedRes = attempt;
              return true;
            }
            try {
              attempt.ws?.close();
            } catch {}
            return false;
          },
          kBootTimeoutMs,
          "untrusted peer spoofed X-Forwarded-Host rejection",
        );
        try {
          expect(spoofedRes.connect?.ok).not.toBe(true);
          expect(JSON.stringify(spoofedRes.connect || spoofedRes.close)).toContain(kOriginRejectedCode);
        } finally {
          spoofedRes?.ws?.close();
        }
      } finally {
        await directInstall.stop();
      }

      const spoofedProtoDowngrade = await connectControlUi({
        port: install.port,
        gatewayToken,
        headers: {
          Host: kCanonicalHost,
          Origin: `http://${kCanonicalHost}`,
          "X-Forwarded-Proto": "http",
          "X-Forwarded-For": "203.0.113.10",
          ["Cookie"]: setupCookie,
        },
      });
      try {
        expect(spoofedProtoDowngrade.connect?.ok).not.toBe(true);
        expect(JSON.stringify(spoofedProtoDowngrade.connect || spoofedProtoDowngrade.close)).toContain(
          kOriginRejectedCode,
        );
      } finally {
        spoofedProtoDowngrade.ws?.close();
      }

      const unauthAsset = await httpRequest(install.port, "GET", "/openclaw/assets/index.js", {
        host: kCanonicalHost,
        "x-forwarded-proto": "https",
      });
      expect(unauthAsset.status).toBe(401);

      const unauthWs = await connectControlUi({
        port: install.port,
        gatewayToken,
        headers: {
          Host: kCanonicalHost,
          Origin: kCanonicalOrigin,
          "X-Forwarded-Proto": "https",
          "X-Forwarded-For": "203.0.113.10",
        },
      });
      expect(unauthWs.httpStatus).toBe(401);

      const postCallback = await httpRequest(
        install.port,
        "POST",
        "/oauth/provider/callback",
        {
          host: kCanonicalHost,
          "x-forwarded-proto": "https",
          "content-type": "application/json",
        },
        "{}",
      );
      expect(postCallback.status).toBe(404);

      const otherOauth = await httpRequest(install.port, "GET", "/oauth/other/callback?state=probe", {
        host: kCanonicalHost,
        "x-forwarded-proto": "https",
      });
      expect(otherOauth.status).toBe(404);
    },
    kBootTimeoutMs + 120_000,
  );

  itLive(
    "Smoke check: real booted https:// server records loopback verdict ok (not 403 proxy_attribution_required) while keeping publicEdge separate",
    async () => {
      const smokeStatePath = path.join(
        install.rootDir,
        ".openclaw",
        ".alphaclaw",
        "oauth-callback-smoke.json",
      );
      let smokeState = null;
      await waitFor(
        async () => {
          try {
            const parsed = JSON.parse(fs.readFileSync(smokeStatePath, "utf8"));
            if (parsed?.lastVerdict?.loopback) {
              smokeState = parsed;
              return true;
            }
          } catch {}
          return false;
        },
        30_000,
        "oauth-callback-smoke.json loopback verdict",
      );
      expect(smokeState.lastVerdict.loopback).toMatchObject({
        ok: true,
        status: "ok",
        code: "ok",
        callbackCode: "ok",
        completeCode: "ok",
      });
      expect(smokeState.observedCallbackHtml).toBe(true);
      // Since ALPHACLAW_SETUP_URL is non-routable https://app.example.test,
      // publicEdge must honestly fail separately and never inherit loopback ok.
      expect(smokeState.lastVerdict.publicEdge).toMatchObject({
        ok: false,
        status: "failed",
      });
      expect(["network_error", "timeout"]).toContain(smokeState.lastVerdict.publicEdge.code);
      expect(install.getServerLog()).not.toContain("scope=loopback, route=callback, code=auth_rejected");
    },
    60_000,
  );

  itLive(
    "Negative Control 4: unauthenticated sessionless non-/openclaw WS upgrade never receives canonical HTTPS Origin/Host rewriting",
    async () => {
      for (const origin of ["http://rebind.example.test", "https://rebind.example.test"]) {
        const res = await connectControlUi({
          port: install.port,
          gatewayToken,
          requestPath: "/",
          headers: {
            Host: "rebind.example.test",
            Origin: origin,
            "X-Forwarded-For": "203.0.113.10",
          },
        });
        try {
          expect(res.connect?.ok, origin).not.toBe(true);
          expect(JSON.stringify(res.connect || res.close), origin).toContain(kOriginRejectedCode);
        } finally {
          res.ws?.close();
        }
      }
    },
    kTestTimeoutMs,
  );
});
