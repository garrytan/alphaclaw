const fs = require("fs");
const os = require("os");
const path = require("path");
const express = require("express");
const request = require("supertest");

const { initAuthDb, closeAuthDb, getAuthDb } = require("../../lib/server/db/auth");
const { createMembersStore } = require("../../lib/server/db/auth/members");
const { createSignInsStore, kFailureWritesPerMinute, kMaxListed } = require("../../lib/server/db/auth/sign-ins");
const { createLoginThrottle } = require("../../lib/server/login-throttle");
const { registerAuthRoutes } = require("../../lib/server/routes/auth");

const kMinute = 60_000;
const kDay = 24 * 60 * kMinute;
const kSafari = "Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) AppleWebKit/605.1.15 Version/26.0 Mobile/15E148 Safari/604.1";

describe("the sign-in list", () => {
  let rootDir;
  let clock;
  let store;
  const logger = { warn: vi.fn() };

  beforeEach(() => {
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "alphaclaw-sign-ins-"));
    initAuthDb({ rootDir });
    clock = 1_800_000_000_000;
    logger.warn.mockClear();
    store = createSignInsStore({ getDb: getAuthDb, now: () => clock, logger });
  });

  afterEach(() => {
    closeAuthDb();
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  it("gives every sign-in its own row, newest first", () => {
    store.record({ result: "signed_in", ip: "100.101.102.103", browser: kSafari, actor: "owner" });
    clock += 1000;
    store.record({ result: "signed_in", ip: "100.101.102.103", browser: kSafari, actor: "owner" });
    clock += 1000;
    store.record({ result: "signed_out", ip: "100.101.102.103", browser: kSafari, actor: "owner" });
    const rows = store.list();
    expect(rows.map((row) => [row.result, row.attempts])).toEqual([["signed_out", 1], ["signed_in", 1], ["signed_in", 1]]);
    expect(rows[2]).toMatchObject({ ip: "100.101.102.103", browser: kSafari, actor: "owner", firstAt: 1_800_000_000_000, lastAt: 1_800_000_000_000 });
  });

  it("counts repeated failures in one row for an hour", () => {
    for (let i = 0; i < 5; i += 1) {
      store.record({ result: "failed", ip: "100.64.0.9", browser: "curl/8", actor: "owner" });
      clock += kMinute;
    }
    store.record({ result: "failed", ip: "100.64.0.10", browser: "curl/8", actor: "owner" });
    clock += 2 * 60 * kMinute;
    store.record({ result: "failed", ip: "100.64.0.9", browser: "curl/8", actor: "owner" });
    expect(store.list().map((row) => [row.ip, row.attempts])).toEqual([["100.64.0.9", 1], ["100.64.0.10", 1], ["100.64.0.9", 5]]);
  });

  it("never loses a sign-in to a flood of failures", () => {
    store.record({ result: "signed_in", ip: "100.101.102.103", browser: kSafari, actor: "owner" });
    for (let i = 0; i < 500; i += 1) store.record({ result: "blocked", ip: `203.0.113.${i}`, browser: "bot", actor: "" });
    expect(getAuthDb().prepare("SELECT count(*) AS n FROM sign_ins WHERE kept = 0").get().n).toBe(kFailureWritesPerMinute);
    clock += 2 * kMinute;
    store.record({ result: "blocked", ip: "203.0.113.1", browser: "bot", actor: "" });
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("left out 440"));
    expect(store.list({ limit: 1 }).map((row) => row.result)).toEqual(["blocked", "signed_in"]);
  });

  it("keeps a wrong password on the page visible while the public address is flooded", () => {
    for (let i = 0; i < 500; i += 1) store.record({ result: "blocked", ip: `203.0.113.${i}`, browser: "bot", actor: "" });
    store.record({ result: "failed", ip: "100.64.0.9", browser: kSafari, actor: "owner" });
    clock += kMinute;
    for (let i = 0; i < 60; i += 1) store.record({ result: "blocked", ip: `198.51.100.${i}`, browser: "bot", actor: "" });
    expect(store.list().filter((row) => row.result === "failed")).toMatchObject([{ ip: "100.64.0.9" }]);
  });

  it("counts one stranger once an hour, whatever browser it claims", () => {
    for (let i = 0; i < 50; i += 1) store.record({ result: "blocked", ip: "203.0.113.9", browser: `ua-${i}`, actor: "" });
    expect(store.list()).toMatchObject([{ ip: "203.0.113.9", attempts: 50, browser: "ua-49" }]);
  });

  it("forgets after 180 days and bounds what it returns", () => {
    store.record({ result: "signed_in", ip: "100.64.0.1", browser: "a", actor: "owner" });
    clock += 181 * kDay;
    expect(store.list()).toEqual([]);
    for (let i = 0; i < kMaxListed + 20; i += 1) store.record({ result: "signed_in", ip: "100.64.0.2", browser: "b", actor: "owner" });
    expect(store.list({ limit: 10_000 })).toHaveLength(kMaxListed);
    expect(store.list({ limit: "x" })).toHaveLength(50);
    expect(getAuthDb().prepare("SELECT count(*) AS n FROM sign_ins WHERE ip = '100.64.0.1'").get().n).toBe(0);
  });

  it("cuts control characters and length, ignores unknown results, and never throws", () => {
    store.record({ result: "signed_in", ip: "100.64.0.1\n", browser: `x\u0000\u001b[31m${"y".repeat(9000)}`, actor: "owner" });
    store.record({ result: "nonsense", ip: "100.64.0.1", browser: "x", actor: "owner" });
    const [row, ...rest] = store.list();
    expect(rest).toEqual([]);
    expect(row.browser.length).toBeLessThanOrEqual(256);
    // eslint-disable-next-line no-control-regex
    expect(row.ip + row.browser).not.toMatch(/[\u0000-\u001f]/);
    const broken = createSignInsStore({ getDb: () => { throw new Error("locked"); }, logger });
    expect(() => broken.record({ result: "signed_in", ip: "a", browser: "b" })).not.toThrow();
  });

  it("is readable by the server's own user only", () => {
    store.record({ result: "signed_in", ip: "100.64.0.1", browser: "a", actor: "owner" });
    for (const suffix of ["", "-wal", "-shm"]) {
      const file = path.join(rootDir, "db", `auth.db${suffix}`);
      if (fs.existsSync(file)) expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    }
  });

  describe("GET /api/auth/sign-ins", () => {
    let app;
    let members;
    const cookieOf = (res) => (res.headers["set-cookie"]?.[0] || "").split(";")[0];
    const signIn = (body) => request(app).post("/api/auth/login").set("User-Agent", kSafari).send(body);

    beforeEach(() => {
      process.env.SETUP_PASSWORD = "owner-secret";
      members = createMembersStore({ getDb: getAuthDb });
      app = express();
      app.use(express.json());
      registerAuthRoutes({
        app,
        loginThrottle: { ...createLoginThrottle(), getClientKey: () => "client" },
        membersStore: members,
        readTeamSettings: () => ({ enabled: true, disableLegacyLogin: false }),
        validateAgentToken: (token) => token === "agent-token",
        signIns: store,
        resolveSignInAddress: () => "100.101.102.103",
      });
    });

    afterEach(() => {
      delete process.env.SETUP_PASSWORD;
    });

    it("lists the owner's sign-in, sign-out and a wrong password, and no secret", async () => {
      expect((await signIn({ password: "wrong-guess" })).status).toBe(401);
      clock += 1000;
      const cookie = cookieOf(await signIn({ password: "owner-secret" }));
      clock += 1000;
      const res = await request(app).get("/api/auth/sign-ins").set("Cookie", cookie);
      expect(res.status).toBe(200);
      expect(res.headers["cache-control"]).toBe("no-store");
      expect(res.body.signIns.map((row) => [row.result, row.ip, row.browser])).toEqual([
        ["signed_in", "100.101.102.103", kSafari],
        ["failed", "100.101.102.103", kSafari],
      ]);
      await request(app).post("/api/auth/logout").set("Cookie", cookie);
      expect(store.list()[0].result).toBe("signed_out");
      const stored = JSON.stringify(getAuthDb().prepare("SELECT * FROM sign_ins").all());
      for (const secret of ["wrong-guess", "owner-secret", cookie.split("=")[1]]) expect(stored).not.toContain(secret);
    });

    it("answers only an admin who signed in", async () => {
      members.createMember({ email: "admin@example.com", displayName: "Admin", role: "admin", password: "admin password" });
      members.createMember({ email: "member@example.com", displayName: "Member", password: "member password" });
      const read = (headers) => request(app).get("/api/auth/sign-ins").set(headers);
      const admin = cookieOf(await signIn({ email: "admin@example.com", password: "admin password" }));
      const member = cookieOf(await signIn({ email: "member@example.com", password: "member password" }));
      expect((await read({ Cookie: admin })).status).toBe(200);
      expect((await read({ Cookie: member })).status).toBe(403);
      expect((await read({})).status).toBe(401);
      expect([401, 403]).toContain((await read({ Authorization: "Bearer agent-token" })).status);
      expect(JSON.stringify(store.list())).not.toContain("example.com");
    });
  });
});
