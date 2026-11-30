const crypto = require("crypto");
const express = require("express");
const request = require("supertest");
const { createLoginThrottle } = require("../../lib/server/login-throttle");
const {
  kLoginCleanupIntervalMs,
  kLoginGlobalMaxAttempts,
} = require("../../lib/server/constants");
const { getClientKey } = require("../../lib/server/helpers");

const loadAuthRoutes = () => {
  vi.resetModules();
  const modulePath = require.resolve("../../lib/server/routes/auth");
  delete require.cache[modulePath];
  return require(modulePath);
};

const createLoginThrottleMock = () => ({
  getClientKey: vi.fn(() => "client-key"),
  getOrCreateLoginAttemptState: vi.fn(() => ({ attempts: 0 })),
  evaluateLoginThrottle: vi.fn(() => ({ blocked: false, retryAfterSec: 0 })),
  recordLoginFailure: vi.fn(() => ({ lockMs: 0, locked: false })),
  recordLoginSuccess: vi.fn(),
  cleanupLoginAttemptStates: vi.fn(),
});

const getTestIp = (index) =>
  `203.0.${Math.floor(index / 250)}.${(index % 250) + 1}`;

const createTestApp = ({ setupPassword, loginThrottle, trustProxy } = {}) => {
  if (typeof setupPassword === "string") {
    process.env.SETUP_PASSWORD = setupPassword;
  } else {
    delete process.env.SETUP_PASSWORD;
  }

  const { registerAuthRoutes } = loadAuthRoutes();
  const app = express();
  if (trustProxy !== undefined) app.set("trust proxy", trustProxy);
  app.use(express.json());
  const throttle = loginThrottle || createLoginThrottleMock();
  const { requireAuth } = registerAuthRoutes({ app, loginThrottle: throttle });

  // /setup and /api are guarded by registerAuthRoutes' own app.use mounts.
  app.get("/api/protected", (req, res) => res.json({ ok: true }));
  app.get("/setup/protected", (req, res) => res.json({ ok: true }));
  // The Control UI proxies are NOT — registerProxyRoutes wires requireAuth
  // per-route (app.all(/^\/openclaw(?:\/.*)?$/, requireAuth, …)), so mirror
  // that here to exercise the resource-vs-document response rule.
  app.all(/^\/openclaw(?:\/.*)?$/, requireAuth, (req, res) =>
    res.json({ ok: true, url: req.originalUrl }),
  );

  return { app, throttle };
};

// Logs in and returns the "setup_token=…" cookie pair for authenticated cases.
const loginCookie = async (app, password) => {
  const login = await request(app).post("/api/auth/login").send({ password });
  expect(login.status).toBe(200);
  const setCookieHeader = login.headers["set-cookie"]?.[0] || "";
  expect(setCookieHeader).toMatch(/setup_token=[^;]+/);
  return setCookieHeader.split(";")[0];
};

describe("server/routes/auth", () => {
  afterEach(() => {
    delete process.env.SETUP_PASSWORD;
  });

  it("returns 503 when setup password is unset", async () => {
    const { app, throttle } = createTestApp({ setupPassword: "" });

    const login = await request(app).post("/api/auth/login").send({ password: "any" });
    expect(login.status).toBe(503);
    expect(login.body.ok).toBe(false);

    const protectedRes = await request(app).get("/api/protected");
    expect(protectedRes.status).toBe(503);
    expect(throttle.getClientKey).not.toHaveBeenCalled();
  });

  it("returns 429 and retry-after header when throttle blocks", async () => {
    const { app, throttle } = createTestApp({ setupPassword: "secret" });
    throttle.evaluateLoginThrottle.mockReturnValue({
      blocked: true,
      retryAfterSec: 12,
    });

    const res = await request(app).post("/api/auth/login").send({ password: "wrong" });

    expect(res.status).toBe(429);
    expect(res.headers["retry-after"]).toBe("12");
    expect(res.body.ok).toBe(false);
    expect(throttle.recordLoginFailure).not.toHaveBeenCalled();
  });

  it("returns 401 for invalid credentials and records failure", async () => {
    const { app, throttle } = createTestApp({ setupPassword: "secret" });

    const res = await request(app).post("/api/auth/login").send({ password: "wrong" });

    expect(res.status).toBe(401);
    expect(res.body).toEqual({ ok: false, error: "Invalid credentials" });
    expect(throttle.recordLoginFailure).toHaveBeenCalledTimes(1);
  });

  it("applies global throttling when proxy-derived client keys rotate", async () => {
    const { app } = createTestApp({
      setupPassword: "secret",
      trustProxy: 1,
      loginThrottle: { ...createLoginThrottle(), getClientKey },
    });

    for (let i = 0; i < kLoginGlobalMaxAttempts - 1; i += 1) {
      const res = await request(app)
        .post("/api/auth/login")
        .set("X-Forwarded-For", getTestIp(i))
        .send({ password: "wrong" });
      expect(res.status).toBe(401);
    }

    const res = await request(app)
      .post("/api/auth/login")
      .set("X-Forwarded-For", getTestIp(kLoginGlobalMaxAttempts))
      .send({ password: "wrong" });

    expect(res.status).toBe(429);
    expect(res.headers["retry-after"]).toBeTruthy();
  });

  it("sets auth cookie on success and allows protected API by cookie", async () => {
    const { app, throttle } = createTestApp({ setupPassword: "secret" });

    const login = await request(app).post("/api/auth/login").send({ password: "secret" });

    expect(login.status).toBe(200);
    expect(login.body).toEqual({ ok: true });
    expect(throttle.recordLoginSuccess).toHaveBeenCalledTimes(1);

    const setCookieHeader = login.headers["set-cookie"]?.[0] || "";
    const tokenMatch = setCookieHeader.match(/setup_token=([^;]+)/);
    expect(tokenMatch).toBeTruthy();
    const cookie = setCookieHeader.split(";")[0];
    const protectedRes = await request(app).get("/api/protected").set("Cookie", cookie);
    expect(protectedRes.status).toBe(200);
    expect(protectedRes.body).toEqual({ ok: true });
  });

  it("rejects query-string token auth", async () => {
    const { app } = createTestApp({ setupPassword: "secret" });
    const login = await request(app).post("/api/auth/login").send({ password: "secret" });
    const setCookieHeader = login.headers["set-cookie"]?.[0] || "";
    const tokenMatch = setCookieHeader.match(/setup_token=([^;]+)/);
    expect(tokenMatch).toBeTruthy();

    const protectedRes = await request(app).get(`/api/protected?token=${tokenMatch[1]}`);
    expect(protectedRes.status).toBe(401);
    expect(protectedRes.body).toEqual({ error: "Unauthorized" });
  });

  it("refuses wrong-length, same-length, empty and non-string setup passwords", async () => {
    const { app, throttle } = createTestApp({ setupPassword: "secret" });
    for (const password of ["secre", "secret!", "secrex", "", " ", ["secret"]]) {
      const res = await request(app).post("/api/auth/login").send({ password });
      expect(res.status, JSON.stringify(password)).toBe(401);
    }
    expect(throttle.recordLoginFailure).toHaveBeenCalledTimes(6);
    expect((await request(app).post("/api/auth/login").send({ password: "secret" })).status).toBe(200);
  });

  it("refuses a session cookie whose signature is truncated, extended, altered or empty", async () => {
    const { app } = createTestApp({ setupPassword: "secret" });
    const cookie = await loginCookie(app, "secret");
    const [payload, signature] = cookie.replace("setup_token=", "").split(".");
    const flipped = `${signature.slice(0, -1)}${signature.endsWith("A") ? "B" : "A"}`;
    for (const sig of [signature.slice(0, -1), `${signature}A`, flipped, ""]) {
      const res = await request(app)
        .get("/api/protected")
        .set("Cookie", `setup_token=${payload}.${sig}`);
      expect(res.status, sig).toBe(401);
    }
    expect((await request(app).get("/api/protected").set("Cookie", cookie)).status).toBe(200);
  });

  it("rejects a correctly signed token whose payload is not JSON", async () => {
    const { app } = createTestApp({ setupPassword: "secret" });
    const payload = Buffer.from("definitely-not-json").toString("base64url");
    const signature = crypto
      .createHmac("sha256", "secret")
      .update(payload)
      .digest("base64url");

    const res = await request(app)
      .get("/api/protected")
      .set("Cookie", `setup_token=${payload}.${signature}`);

    expect(res.status).toBe(401);
    expect(res.body).toEqual({ error: "Unauthorized" });
  });

  it("answers an /API/ path in any case like /api/: JSON 401 or 503, never the login redirect", async () => {
    const { app } = createTestApp({ setupPassword: "secret" });
    for (const path of ["/API/protected", "/Api/protected"]) {
      const res = await request(app).get(path);
      expect(res.status, path).toBe(401);
      expect(res.body, path).toEqual({ error: "Unauthorized" });
    }
    const { app: unset } = createTestApp({ setupPassword: "" });
    const misconfigured = await request(unset).get("/API/protected");
    expect(misconfigured.status).toBe(503);
    expect(misconfigured.body.error).toContain("SETUP_PASSWORD is missing");
  });

  it("returns 503 text for non-API paths when setup password is unset", async () => {
    const { app } = createTestApp({ setupPassword: "" });

    const res = await request(app).get("/setup/protected");

    expect(res.status).toBe(503);
    expect(res.text).toContain("Setup auth is not configured");
  });

  it("redirects unauthenticated non-API requests to the login page", async () => {
    const { app } = createTestApp({ setupPassword: "secret" });

    const res = await request(app).get("/setup/protected");

    expect(res.status).toBe(302);
    expect(res.headers.location).toBe("/login.html");
  });

  it("sends a signed-out OpenClaw credential prompt link to the login page with a return path", async () => {
    const { app } = createTestApp({ setupPassword: "secret" });
    const id = "ask_" + "0123456789abcdef".repeat(2);
    const res = await request(app).get(`/openclaw/ask/${id}`).set("Sec-Fetch-Dest", "document");
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe(`/login.html?next=${encodeURIComponent(`/openclaw/ask/${id}`)}`);
    const odd = await request(app).get("/openclaw/ask/not-an-id").set("Sec-Fetch-Dest", "document");
    expect(odd.headers.location).toBe("/login.html");
  });

  it("the auth status carries the disk-full notice for the login page, without a session", async () => {
    process.env.SETUP_PASSWORD = "secret";
    const { registerAuthRoutes } = loadAuthRoutes();
    const app = express();
    app.use(express.json());
    const notice = { code: "disk_full", message: "The server's disk is full." };
    registerAuthRoutes({ app, loginThrottle: createLoginThrottleMock(), readDiskFullNotice: () => notice });
    const status = await request(app).get("/api/auth/status");
    expect(status.status).toBe(200);
    expect(status.body.notice).toEqual(notice);
    const { app: plain } = createTestApp({ setupPassword: "secret" });
    expect((await request(plain).get("/api/auth/status")).body.notice).toBeNull();
  });

  it("reports auth status and clears the session cookie on logout", async () => {
    const { app } = createTestApp({ setupPassword: "secret" });

    const status = await request(app).get("/api/auth/status");
    expect(status.status).toBe(200);
    expect(status.body).toEqual(
      expect.objectContaining({
        authEnabled: true,
        team: expect.objectContaining({ enabled: false }),
      }),
    );

    const logout = await request(app).post("/api/auth/logout").send({});
    expect(logout.status).toBe(200);
    expect(logout.body).toEqual({ ok: true });
    expect(logout.headers["set-cookie"]?.[0]).toContain("setup_token=;");

    const disabled = createTestApp({ setupPassword: "" });
    const disabledStatus = await request(disabled.app).get("/api/auth/status");
    expect(disabledStatus.body).toEqual(
      expect.objectContaining({ authEnabled: false }),
    );
  });

  it("cleans up throttle state on the scheduled interval", async () => {
    vi.useFakeTimers();
    try {
      const { throttle } = createTestApp({ setupPassword: "secret" });

      vi.advanceTimersByTime(kLoginCleanupIntervalMs + 1);

      expect(throttle.cleanupLoginAttemptStates).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  describe("Control UI resources: 401 for resources, login redirect for documents", () => {
    // Why (control-ui-mount.js classifier): the pinned Control UI service
    // worker caches ANY `ok` response under the requested URL, and browsers
    // refuse text/html as a stylesheet. A 302 → /login.html (200) for an
    // expired-session font or chunk fetch would therefore be cached forever
    // under the asset URL and trip "Styles failed to load"; a 401 is never
    // `ok`. Documents keep the redirect so a stale tab lands on the login page.
    const kUnauthorized = { error: "Unauthorized" };

    it("answers 401 for an asset-shaped path with no headers at all", async () => {
      const { app } = createTestApp({ setupPassword: "secret" });
      const res = await request(app).get("/openclaw/fonts/x.css");
      expect(res.status).toBe(401);
      expect(res.body).toEqual(kUnauthorized);
      expect(res.headers.location).toBeUndefined();
    });

    it("keeps 401 for an asset-shaped path even when Sec-Fetch-Dest says document", async () => {
      // Rule 2 (asset namespace) beats fetch metadata: /openclaw/assets/* is
      // never a document, so no header can make the redirect correct.
      const { app } = createTestApp({ setupPassword: "secret" });
      const res = await request(app)
        .get("/openclaw/assets/c.js")
        .set("Sec-Fetch-Dest", "document");
      expect(res.status).toBe(401);
      expect(res.body).toEqual(kUnauthorized);
    });

    it("redirects a document-shaped path fetched as a document", async () => {
      const { app } = createTestApp({ setupPassword: "secret" });
      const res = await request(app)
        .get("/openclaw/dashboards")
        .set("Sec-Fetch-Dest", "document");
      expect(res.status).toBe(302);
      expect(res.headers.location).toBe("/login.html");
    });

    it("answers 401 for a document-shaped path fetched as a non-document (fetch/XHR)", async () => {
      const { app } = createTestApp({ setupPassword: "secret" });
      const res = await request(app)
        .get("/openclaw/dashboards")
        .set("Sec-Fetch-Dest", "empty");
      expect(res.status).toBe(401);
      expect(res.body).toEqual(kUnauthorized);
    });

    it("redirects a document-shaped path with no fetch metadata (curl, Node, old browsers)", async () => {
      const { app } = createTestApp({ setupPassword: "secret" });
      const res = await request(app).get("/openclaw/dashboards");
      expect(res.status).toBe(302);
      expect(res.headers.location).toBe("/login.html");
    });

    it("answers 401 when Accept leads with a resource media type and no metadata is present", async () => {
      const { app } = createTestApp({ setupPassword: "secret" });
      const res = await request(app)
        .get("/openclaw/dashboards")
        .set("Accept", "text/css,*/*;q=0.1");
      expect(res.status).toBe(401);
      expect(res.body).toEqual(kUnauthorized);
    });

    it("always redirects HEAD — the UI's stale-chunk recovery probe must reach the login page", async () => {
      // The UI probes its own URL with fetch(href, { method: "HEAD" })
      // (Sec-Fetch-Dest: empty) before reloading; sw.js ignores non-GET, so
      // the redirect can never poison its cache.
      const { app } = createTestApp({ setupPassword: "secret" });
      const res = await request(app)
        .head("/openclaw/")
        .set("Sec-Fetch-Dest", "empty");
      expect(res.status).toBe(302);
      expect(res.headers.location).toBe("/login.html");
    });

    it("leaves paths outside the Control UI namespace on the login redirect", async () => {
      // The classifier only applies under /openclaw* and /assets/*; a
      // resource-looking fetch elsewhere keeps today's behavior.
      const { app } = createTestApp({ setupPassword: "secret" });
      const plain = await request(app).get("/setup/protected");
      expect(plain.status).toBe(302);
      expect(plain.headers.location).toBe("/login.html");

      const styled = await request(app)
        .get("/setup/protected")
        .set("Sec-Fetch-Dest", "style");
      expect(styled.status).toBe(302);
      expect(styled.headers.location).toBe("/login.html");
    });

    it("lets an authenticated session through to the Control UI resource handler", async () => {
      const { app } = createTestApp({ setupPassword: "secret" });
      const cookie = await loginCookie(app, "secret");
      const res = await request(app)
        .get("/openclaw/fonts/x.css")
        .set("Cookie", cookie);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ ok: true, url: "/openclaw/fonts/x.css" });
    });
  });
});

// CSO ALPH-71 L-2: legacy owner sessions are signed with a key derived from a
// random secret in AlphaClaw's state, a session epoch and SETUP_PASSWORD, so a
// cookie is no offline oracle for the password and logout ends it everywhere.
describe("server/routes/auth legacy sessions (ALPH-71 L-2)", () => {
  const fs = require("fs");
  const os = require("os");
  const path = require("path");
  let tmpDir;
  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "auth-legacy-session-"));
  });
  afterEach(() => {
    delete process.env.SETUP_PASSWORD;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const createStatefulApp = (pw, legacySessionStatePath) => {
    process.env.SETUP_PASSWORD = pw;
    const { registerAuthRoutes } = loadAuthRoutes();
    const app = express();
    app.use(express.json());
    registerAuthRoutes({ app, loginThrottle: createLoginThrottleMock(), legacySessionStatePath });
    app.get("/api/protected", (req, res) => res.json({ ok: true }));
    return app;
  };
  const protectedStatus = async (app, cookie) => (await request(app).get("/api/protected").set("Cookie", cookie)).status;

  it("refuses a cookie signed with SETUP_PASSWORD itself, the old offline oracle", async () => {
    const { app } = createTestApp({ setupPassword: "fake-owner-pass" });
    const payload = Buffer.from(JSON.stringify({ iat: Date.now(), exp: Date.now() + 60_000, nonce: "00" })).toString("base64url");
    const signature = crypto.createHmac("sha256", "fake-owner-pass").update(payload).digest("base64url");
    expect(await protectedStatus(app, "setup_token=" + payload + "." + signature)).toBe(401);
    expect(await protectedStatus(app, await loginCookie(app, "fake-owner-pass"))).toBe(200);
  });

  it("logout ends the owner's sessions server-side, on every device", async () => {
    const { app } = createTestApp({ setupPassword: "fake-owner-pass" });
    const laptop = await loginCookie(app, "fake-owner-pass");
    const phone = await loginCookie(app, "fake-owner-pass");
    expect(await protectedStatus(app, laptop)).toBe(200);
    expect((await request(app).post("/api/auth/logout").set("Cookie", laptop).send({})).status).toBe(200);
    expect(await protectedStatus(app, laptop)).toBe(401);
    expect(await protectedStatus(app, phone)).toBe(401);
    expect(await protectedStatus(app, await loginCookie(app, "fake-owner-pass"))).toBe(200);
  });

  it("an unauthenticated logout ends nobody's session", async () => {
    const { app } = createTestApp({ setupPassword: "fake-owner-pass" });
    const cookie = await loginCookie(app, "fake-owner-pass");
    await request(app).post("/api/auth/logout").send({});
    await request(app).post("/api/auth/logout").set("Cookie", "setup_token=forged.value").send({});
    expect(await protectedStatus(app, cookie)).toBe(200);
  });

  it("keeps the secret and epoch in a 0600 state file: a restart keeps sessions, a password change or a logout ends them", async () => {
    const statePath = path.join(tmpDir, "legacy-session.json");
    const first = createStatefulApp("fake-owner-pass", statePath);
    const cookie = await loginCookie(first, "fake-owner-pass");
    expect(fs.statSync(statePath).mode & 0o777).toBe(0o600);
    expect(fs.readFileSync(statePath, "utf8")).not.toContain("fake-owner-pass");
    expect(await protectedStatus(createStatefulApp("fake-owner-pass", statePath), cookie)).toBe(200);
    expect(await protectedStatus(createStatefulApp("fake-changed-pass", statePath), cookie)).toBe(401);
    const restarted = createStatefulApp("fake-owner-pass", statePath);
    await request(restarted).post("/api/auth/logout").set("Cookie", cookie).send({});
    expect(JSON.parse(fs.readFileSync(statePath, "utf8")).epoch).toBe(1);
    expect(await protectedStatus(createStatefulApp("fake-owner-pass", statePath), cookie)).toBe(401);
  });

  // #342 round 4: a logout whose epoch cannot be saved ends the sessions only
  // in this process; after a restart the stored (old) epoch makes them valid
  // again, so the caller is told, not answered 200.
  it("a logout whose epoch cannot be saved clears the cookie, keeps the bump in memory and answers 500", async () => {
    const statePath = path.join(tmpDir, "legacy-session.json");
    const app = createStatefulApp("fake-owner-pass", statePath);
    const laptop = await loginCookie(app, "fake-owner-pass");
    const phone = await loginCookie(app, "fake-owner-pass");
    fs.rmSync(statePath);
    fs.mkdirSync(path.join(statePath, "blocker"), { recursive: true });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const res = await request(app).post("/api/auth/logout").set("Cookie", laptop).send({});
      expect(res.status).toBe(500);
      expect(res.body).toEqual({ ok: false, error: "logout could not be saved; other sessions may survive a restart" });
      expect((res.headers["set-cookie"] || []).some((line) => /^setup_token=;.*Expires=Thu, 01 Jan 1970/.test(line))).toBe(true);
      const lines = warn.mock.calls.map((call) => String(call[0]));
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain("Logout could not save the session epoch");
      expect(lines[0]).toContain("may work again after a restart");
      expect(lines[0]).not.toContain("sessions end when AlphaClaw restarts");
      expect(await protectedStatus(app, phone)).toBe(401);
    } finally {
      warn.mockRestore();
    }
  });
});

