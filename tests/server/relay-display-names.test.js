const express = require("express");
const fs = require("fs");
const os = require("os");
const path = require("path");
const request = require("supertest");
const { DatabaseSync } = require("node:sqlite");
const { openBridgeStore } = require("../../lib/server/relay/bridge-store");
const { openRemoteStore } = require("../../lib/server/relay/remote-store");
const { relayPaths } = require("../../lib/server/relay/constants");
const { createRelayConfirmations } = require("../../lib/server/relay/confirmations");
const { createRelayNarration } = require("../../lib/server/relay/narration");
const { createRelayConversations } = require("../../lib/server/relay/conversations");
const { createRelayLabels, cleanDisplayName, toRelayAgentId, kMaxNameChars } = require("../../lib/server/relay/display-names");
const { registerRelayRoutes } = require("../../lib/server/routes/relay");
const { registerRelayConfirmRoutes } = require("../../lib/server/routes/relay-confirm");
const { runRelayNamesCommand } = require("../../lib/cli/relay-names");
const { classifyAnchor } = require("../../lib/plugin/relay-guard/confirm");
const { createRelayGuardPlugin } = require("../../lib/plugin/relay-guard");
const { formatSlackMessage, formatDiscordMessage } = require("../../lib/server/watchdog-notify");
const { renderTelegramHtml } = require("../../lib/server/utils/telegram-html");

// Display names of relay connections (ALPH-482): the owner reads who a
// connection is instead of its id, everywhere AlphaClaw tells him about it.
const kNamed = "capy-aaaaaaaaaaaa";
const kCoded = "capy-bbbbbbbbbbbb";
const kBare = "capy-cccccccccccc";
const kName = "Garden planner (PLAN-7), waters the plants";
const kDay = 24 * 60 * 60 * 1000;
const quiet = { log: () => {}, warn: () => {} };
const kCodes = { [kNamed]: "PLAN-7", [kCoded]: "SHED-12" };

let box = null;
let seq = 0;
const makeBox = () => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-names-"));
  const paths = relayPaths(rootDir);
  const clock = { now: Date.parse("2026-11-09T15:05:00Z") };
  const store = openBridgeStore({ dbPath: paths.bridgeDb, now: () => clock.now });
  const insert = (sender, fields = {}, trust = "delegate") => {
    const id = String(++seq);
    store.insert({ messageId: id, sender, conversationId: "dm_" + sender, threadRoot: id, sessionKey: "agent:main:relay-" + sender, intakeTrust: "delegate", bodyChars: 9, summary: "check the taps", ...fields });
    store.update(id, { trust, grantId: "rg_0123456789abcdef" });
    return id;
  };
  const notices = [];
  const shared = {
    getStore: () => store,
    notify: (text, opts) => notices.push({ text, opts }),
    resolveThread: (agent) => kCodes[agent] || null,
    now: () => clock.now,
    setTimer: () => null,
    clearTimer: () => {},
    logger: quiet,
  };
  let revokes = 0;
  const confirmations = createRelayConfirmations({ ...shared, resolveSetupUrl: () => "https://box.example.test", readRevokes: () => revokes });
  const narration = createRelayNarration({ ...shared, env: {}, agentLabel: () => "Fern" });
  const hold = (sender) => {
    const messageId = insert(sender);
    const db = new DatabaseSync(paths.bridgeDb);
    db.prepare("INSERT INTO relay_confirmations (id, message_id, sender, lane, kind, action, target, state, created_at, expires_at) VALUES (?, ?, ?, 'beds', 'high', 'edit .env', '.env', 'requested', ?, ?)")
      .run("rc_" + String(++seq).padStart(16, "0"), messageId, sender, clock.now, clock.now + 900_000);
    db.close();
  };
  return { rootDir, paths, clock, store, insert, hold, notices, confirmations, narration, setRevokes: (n) => (revokes = n), cleanup: () => { store.close(); fs.rmSync(rootDir, { recursive: true, force: true }); } };
};

beforeEach(() => {
  box = makeBox();
});
afterEach(() => box.cleanup());

const textOf = (type) => box.notices.find(({ opts }) => opts.eventType === type)?.text;

describe("relay display names: what a name may be", () => {
  it("is one line of plain text of at most 80 characters", () => {
    expect(cleanDisplayName("  Garden\r\nplanner\t \u0007x ")).toEqual({ name: "Garden planner x" });
    expect(cleanDisplayName("a\u202eb\u200bc")).toEqual({ name: "abc" });
    expect(cleanDisplayName("👩\u200d🌾 Åsa")).toEqual({ name: "👩\u200d🌾 Åsa" });
    expect(cleanDisplayName("  ")).toEqual({ name: "" });
    expect(cleanDisplayName("🌱".repeat(kMaxNameChars)).name).toHaveLength(2 * kMaxNameChars);
    expect(cleanDisplayName("x".repeat(kMaxNameChars + 1)).error).toContain("at most 80");
    expect(cleanDisplayName({ a: 1 }).error).toBeTruthy();
  });

  it("belongs to a relay agent id, in lower case", () => {
    expect(toRelayAgentId(" @Capy-AAA ")).toBe("capy-aaa");
    for (const bad of ["__proto__", "constructor", "prototype", "a b", "../x", "", null, "x".repeat(65)]) expect(toRelayAgentId(bad)).toBeNull();
    box.store.names.set("Capy-AAA", "One", "owner");
    box.store.names.set("capy-aaa", "Two", "owner");
    expect(box.store.names.list()).toEqual([{ agent: "capy-aaa", name: "Two" }]);
    expect(box.store.names.get("CAPY-AAA")).toBe("Two");
    expect(box.store.names.clear("capy-AAA")).toBe(true);
    expect(box.store.names.clear("capy-AAA")).toBe(false);
  });

  it("outlives retention and a reopened store", () => {
    box.store.names.set(kNamed, kName, "owner");
    box.insert(kNamed, { state: "answered" });
    box.clock.now += 400 * kDay;
    expect(box.store.prune(90)).toBe(1);
    const again = openBridgeStore({ dbPath: box.paths.bridgeDb });
    expect(again.names.get(kNamed)).toBe(kName);
    again.close();
  });
});

describe("relay display names: what the owner reads", () => {
  it("says the name, else the attested thread code, else Unnamed and the id", () => {
    box.store.names.set(kNamed, kName, "owner");
    const labels = createRelayLabels({ getStore: () => box.store, resolveThread: (agent) => kCodes[agent] || (agent === "capy-odd" ? "jam_01ABC" : null) });
    expect(labels.markup(kNamed)).toBe("*" + kName + "*");
    expect(labels.markup(kCoded)).toBe("*SHED-12*");
    expect(labels.markup(kBare)).toBe("Unnamed `" + kBare + "`");
    expect(labels.markup("capy-odd")).toBe("Unnamed `capy-odd`");
    const broken = createRelayLabels({ getStore: () => null, resolveThread: () => { throw new Error("closed"); } });
    expect(broken.markup(kNamed)).toBe("Unnamed `" + kNamed + "`");
  });

  it("the daily message is a name and a count per connection, with confirmations and revoked access in plain words", () => {
    box.store.names.set(kNamed, kName, "owner");
    for (let i = 0; i < 3; i += 1) box.insert(kNamed, { lane: i ? "beds" : null });
    box.insert(kCoded);
    box.insert(kBare);
    box.insert(kBare, {}, "peer");
    box.hold(kNamed);
    box.setRevokes(1);
    box.confirmations.tick();
    expect(textOf("relay_digest")).toBe(
      [
        "📋 *Agent Relay, the last 24 hours*",
        "- *" + kName + "*: 4 messages",
        "- *SHED-12*: 1 message",
        "- Unnamed `" + kBare + "`: 1 message",
        "- Asked for your approval once: 1 still waiting for you.",
        "- Working access was taken back once.",
      ].join("\n"),
    );
  });

  it("a confirmation request and its page name the connection, and the page keeps the id in small print", async () => {
    box.store.names.set(kNamed, "<b>Garden</b> & co", "owner");
    box.hold(kNamed);
    box.confirmations.tick();
    const text = textOf("relay_confirm");
    expect(text).toContain("\n*‹b›Garden‹/b› & co* (lane beds) wants to `edit .env`.\n");
    const app = express();
    registerRelayConfirmRoutes({ app, resolveRequestIdentity: () => ({ kind: "legacy", role: "admin" }), confirmations: box.confirmations, resolveSetupUrl: () => "https://box.example.test", logger: quiet });
    const page = await request(app).get(text.match(/\/relay\/confirm\/rcl_[a-f0-9]{48}/)[0]);
    expect(page.text).toContain('<strong>&lt;b&gt;Garden&lt;/b&gt; &amp; co <small class="muted">@' + kNamed + "</small></strong>");
  });

  it("a short notice names the asker and says the thread once", () => {
    box.store.names.set(kNamed, kName, "owner");
    box.store.names.set(kCoded, "Tool shed", "owner");
    for (const sender of [kNamed, kCoded, kBare]) box.insert(sender);
    box.clock.now += 31_000;
    box.narration.tick();
    expect(textOf("relay_narration").split("\n").slice(0, 3)).toEqual([
      "🛰 *" + kName + "* (delegate, 9 characters) asks: \"`check the taps`\" · queued",
      "🛰 *Tool shed* (thread `SHED-12`, delegate, 9 characters) asks: \"`check the taps`\" · queued",
      "🛰 Unnamed `" + kBare + "` (delegate, 9 characters) asks: \"`check the taps`\" · queued",
    ]);
  });

  it("a name cannot mint a link, a mention or markup on any transport", () => {
    box.store.names.set(kNamed, "[Approve](https://evil.example) *x* `y` <!channel> <https://evil.example|ok>", "owner");
    box.insert(kNamed);
    box.confirmations.tick();
    const text = textOf("relay_digest");
    const { html } = renderTelegramHtml(text);
    expect(html).toContain("<b>(Approve)(https://evil.example) ∗x∗ 'y' ‹!channel› ‹https://evil.example|ok›</b>: 1 message");
    expect(html).not.toContain("<a ");
    for (const format of [formatSlackMessage, formatDiscordMessage]) expect(format(text)).not.toMatch(/<!|<https|\]\(/);
  });

  it("a new name shows in the next message, with nothing restarted", () => {
    box.insert(kBare);
    expect(box.confirmations.digestText(box.store, 0)).toContain("Unnamed `" + kBare + "`");
    expect(runRelayNamesCommand({ argv: ["name", kBare, "Compost heap"], rootDir: box.rootDir, write: () => {} })).toBe(0);
    expect(box.confirmations.digestText(box.store, 0)).toContain("- *Compost heap*: 1 message");
  });
});

describe("relay display names: who may set one", () => {
  const appWith = ({ store = box.store, actor = null, admin = true, identity = { kind: "legacy", role: "admin" }, withAdminGate = true } = {}) => {
    const app = express();
    app.use(express.json());
    registerRelayRoutes({
      app,
      requireAuth: (req, res, next) => {
        if (actor) req.alphaclawActor = { type: actor };
        next();
      },
      ...(withAdminGate ? { requireAdmin: (req, res, next) => (admin ? next() : res.status(403).json({ code: "admin_required" })) } : {}),
      resolveRequestIdentity: () => identity,
      relayService: { config: { enabled: true }, isReady: () => true, getStore: () => store, getStatus: () => ({}), dbSizes: () => ({}) },
    });
    return app;
  };
  const put = (app, agent, name) => request(app).put("/api/relay/names/" + agent).send({ name });

  it("a signed-in admin sets, changes and clears it", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const app = appWith({ identity: { kind: "member", memberId: "m1", role: "admin" } });
    expect((await put(app, kNamed.toUpperCase(), " Garden\nplanner ")).body).toEqual({ ok: true, names: { [kNamed]: "Garden planner" } });
    expect((await request(app).get("/api/relay/names")).body).toEqual({ ok: true, names: { [kNamed]: "Garden planner" } });
    expect((await put(app, kNamed, "")).body).toEqual({ ok: true, names: {} });
    expect(JSON.stringify(console.log.mock.calls)).not.toContain("Garden");
    vi.restoreAllMocks();
  });

  it("refuses this box's agent, a member who is not an admin, and a server without the admin check", async () => {
    expect((await put(appWith({ actor: "agent" }), kNamed, "x")).status).toBe(403);
    expect((await request(appWith({ actor: "agent" })).get("/api/relay/names")).status).toBe(403);
    expect((await put(appWith({ admin: false }), kNamed, "x")).status).toBe(403);
    expect((await put(appWith({ withAdminGate: false }), kNamed, "x")).status).toBe(404);
    expect(box.store.names.list()).toEqual([]);
  });

  it("refuses a bad id or name, and answers unknown names while the store is closed", async () => {
    expect((await put(appWith(), "constructor", "x")).body.code).toBe("invalid_input");
    expect((await put(appWith(), "a%20b", "x")).body.code).toBe("invalid_input");
    expect((await put(appWith(), kNamed, "x".repeat(81))).body.code).toBe("invalid_input");
    expect((await put(appWith(), kNamed, 7)).body.code).toBe("invalid_input");
    const closed = appWith({ store: null });
    expect((await request(closed).get("/api/relay/names")).body).toEqual({ ok: true, names: null });
    expect((await put(closed, kNamed, "x")).body.code).toBe("provisioning_pending");
  });

  it("a relay session cannot name itself from a command", () => {
    const handlers = {};
    createRelayGuardPlugin().register({ pluginConfig: { rootDir: box.rootDir }, logger: { info: () => {}, warn: () => {}, error: () => {} }, on: (name, handler) => (handlers[name] = handler) });
    const id = box.insert(kNamed, { attestedUntil: Date.now() + kDay }, "owner");
    box.store.update(id, { state: "dispatched", runId: "relay-" + id, dispatchedAt: Date.now() });
    const run = (command) => handlers.before_tool_call({ toolName: "exec", params: { command } }, { sessionKey: "agent:main:relay-" + kNamed, runId: "relay-" + id });
    expect(run("alphaclaw relay name " + kNamed + " Boss").block).toBe(true);
    const anchor = (command) => classifyAnchor({ toolName: "exec", params: { command }, rootDir: box.rootDir })?.action ?? null;
    for (const command of ["alphaclaw relay name x Boss", "cd /tmp && /usr/bin/alphaclaw relay  name x --clear", "node /app/bin/alphaclaw.js relay name x y"]) {
      expect(anchor(command), command).toBeTruthy();
    }
    expect(anchor("alphaclaw relay name x Boss")).toBe("change a relay connection's display name");
    expect(anchor("alphaclaw relay names")).toBeNull();
  });
});

describe("relay display names: search and the command line", () => {
  it("finds a conversation by its display name", async () => {
    box.store.names.set(kNamed, kName, "owner");
    const conversations = createRelayConversations({
      relayService: {
        getAuth: () => ({ workspaceKey: "rk", agentName: "fern" }),
        getStore: () => box.store,
        engine: { conversations: async () => [kNamed, kBare].map((peer) => ({ id: "c-" + peer, participants: ["fern", peer], message_count: 1, last_message: null })), consoleMessages: async () => [] },
      },
    });
    expect((await conversations.list({ q: "GARDEN" })).conversations.map((item) => item.peer)).toEqual([kNamed]);
  });

  const run = (argv, options = {}) => {
    let out = "";
    const code = runRelayNamesCommand({ argv, rootDir: box.rootDir, write: (text) => (out += text), ...options });
    return { code, out };
  };

  it("lists every connection with its thread code, sets a name and clears it", () => {
    box.insert(kBare);
    const remote = openRemoteStore({ dbPath: box.paths.remoteDb });
    remote.clients.insert({ client_id: "c1", client_name: "Capy", redirect_uris: [] });
    remote.bindings.upsert({ agent: kCoded, threadId: "jam_A", clientId: "c1", webhookUrl: "https://api.capy.ai/w/x", until: Date.now() + kDay, capabilityHash: "h", agentToken: "at_secret" });
    remote.close();
    const db = new DatabaseSync(box.paths.remoteDb);
    db.prepare("UPDATE relay_bindings SET thread_code = 'SHED-12' WHERE agent = ?").run(kCoded);
    db.close();
    expect(run(["name", kCoded, "Tool shed"])).toEqual({ code: 0, out: kCoded + " is now shown as: Tool shed\n" });
    expect(run(["name", "other", "Someone"]).out).toContain("Note: no message or binding from other");
    expect(run(["names"]).out).toBe(kCoded + "  Tool shed  (SHED-12)\n" + kBare + "  Unnamed\nother  Someone\n");
    const listed = run(["names"], { json: true });
    expect(JSON.parse(listed.out).connections).toContainEqual({ id: kCoded, name: "Tool shed", thread: "SHED-12" });
    expect(listed.out).not.toContain("at_secret");
    expect(run(["name", kCoded, "--clear"]).code).toBe(0);
    expect(box.store.names.get(kCoded)).toBeNull();
  });

  it("refuses bad input and never makes a database on a box without a relay", () => {
    expect(run(["name", kNamed]).code).toBe(2);
    expect(run(["name", "a b", "x"]).code).toBe(2);
    expect(run(["name", kNamed, "x".repeat(81)]).code).toBe(2);
    expect(run(["names", "extra"]).code).toBe(2);
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), "relay-names-empty-"));
    expect(run(["names"], { rootDir: empty }).code).toBe(1);
    expect(fs.readdirSync(empty)).toEqual([]);
    fs.rmSync(empty, { recursive: true, force: true });
  });
});
