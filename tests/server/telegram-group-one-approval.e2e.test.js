const fs = require("fs");
const os = require("os");
const path = require("path");
const { pathToFileURL } = require("url");
const express = require("express");
const request = require("supertest");

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "alphaclaw-tg-one-approval-"));
process.env.ALPHACLAW_ROOT_DIR = tmpRoot;

const { OPENCLAW_DIR, kRootDir } = require("../../lib/server/constants");
const groupGuard = require("../../lib/plugin/group-guard");
const { createTelegramGroups } = require("../../lib/server/telegram-groups");
const { runGroupTest } = require("../../lib/server/telegram-group-test");
const { applyGroupGuardEntry, kGroupGuardPluginPath } = require("../../lib/server/telegram-group-guard-entry");
const { createTelegramJoinWatch } = require("../../lib/server/telegram-join-watch");
const { registerTelegramGroupRoutes } = require("../../lib/server/routes/telegram-groups");

// TG-28393 v3: add a fresh forum group, pick two people by name, approve
// once, and both are answered on a General-topic mention, chat only.
// Synthetic fixtures only. Nothing here reaches Telegram: the client below
// records every call and refuses anything that is not a read.
const kOwner = "10001";
const kPersonA = "20001"; // new to this box: in no room, no rule, no label
const kPersonB = "30002"; // trusted with actions in kOtherRoom
const kBystander = "40003"; // in the fresh forum, never picked
const kBotId = "100000";
const kOldBasicGroup = "-4000000001";
const kFreshForum = "-1009999000001";
const kUnrelatedBlockedGroup = "-1009999000002";
const kOtherRoom = "-1009999000003";
const kGeneralTopic = 1;
const kSyntheticToken = kBotId + ":synthetic-bot-token-do-not-leak";
const kConfigPath = path.join(OPENCLAW_DIR, "openclaw.json");
const kReadMethods = ["getChat", "getChatAdministrators", "getChatMember", "getMe"];
const kNames = {
  [kOwner]: ["Olive", "Owner"],
  [kPersonA]: ["Avery", "Example"],
  [kPersonB]: ["Blake", "Example"],
  [kBystander]: ["Casey", "Example"],
};

const readConfig = () => JSON.parse(fs.readFileSync(kConfigPath, "utf8"));
const readConfigBytes = () => fs.readFileSync(kConfigPath, "utf8");
const user = (id) => ({ id: Number(id), is_bot: false, first_name: kNames[id][0], last_name: kNames[id][1] });

const tslogTelegramLine = (message, date) =>
  JSON.stringify({
    0: JSON.stringify({ subsystem: "channels/telegram" }),
    1: message,
    _meta: { name: JSON.stringify({ subsystem: "channels/telegram" }), date },
  });

const loadOpenClawModules = async () => {
  const distDir = path.resolve(__dirname, "../../node_modules/openclaw/dist");
  const planFile = fs.readdirSync(distDir).find((name) => /^config-reload-plan-.*\.mjs$/.test(name));
  const loaderFile = fs.readdirSync(distDir).find((name) => /^loader-runtime-load-.*\.mjs$/.test(name));
  if (!planFile || !loaderFile) throw new Error("OpenClaw runtime modules not found in node_modules/openclaw/dist");
  const mods = await Promise.all([planFile, loaderFile].map((file) => import(pathToFileURL(path.join(distDir, file)).href)));
  return Object.fromEntries(
    mods.flatMap((mod) => Object.values(mod).filter((value) => typeof value === "function" && value.name).map((fn) => [fn.name, fn])),
  );
};

// A Telegram client that only reads. It records the name of every call and
// throws on anything else, so a send, a leave or a topic write fails the run.
const createRecordingTelegram = () => {
  const calls = [];
  const members = new Set([kOwner, kPersonA, kPersonB, kBystander]);
  const reads = {
    getMe: async () => ({ id: Number(kBotId), is_bot: true, first_name: "Synthetic bot" }),
    getChat: async (chatId) => {
      if (String(chatId) !== kFreshForum) throw Object.assign(new Error("Bad Request: chat not found"), { telegramErrorCode: 400 });
      return { id: Number(kFreshForum), type: "supergroup", title: "Synthetic Launch Forum", is_forum: true };
    },
    getChatAdministrators: async (chatId) => {
      if (String(chatId) !== kFreshForum) throw Object.assign(new Error("Bad Request: chat not found"), { telegramErrorCode: 400 });
      return [
        { status: "creator", user: user(kOwner) },
        { status: "administrator", user: user(kPersonA) },
        { status: "administrator", user: { id: Number(kBotId), is_bot: true, first_name: "Synthetic bot" } },
      ];
    },
    getChatMember: async (chatId, userId) => {
      const id = String(userId);
      if (String(chatId) !== kFreshForum || !members.has(id)) return { status: "left", user: { id: Number(id), is_bot: false, first_name: "" } };
      return { status: id === kOwner ? "creator" : id === kPersonA ? "administrator" : "member", user: user(id) };
    },
  };
  const client = new Proxy(
    {},
    {
      get: (_target, method) => {
        if (typeof method !== "string" || method === "then") return undefined;
        return async (...args) => {
          calls.push(method);
          if (!reads[method]) throw new Error("the synthetic Telegram client refuses " + method);
          return reads[method](...args);
        };
      },
    },
  );
  return { client, calls };
};

// A stand-in for a host's own access policy, the layer after AlphaClaw and
// OpenClaw. Like the real one it trusts only owners until told otherwise:
// a person in a group it has no consent for is dropped as unapproved_group.
// It learns of a consent only through the hook, only from a signed-in
// person, and a consent covers chat in one group: no tools, no private
// data, no direct messages, and nothing carried over from another group.
const createSyntheticHostPolicy = ({ owners, seed = {} }) => {
  const consents = new Map(Object.entries(seed).map(([groupId, people]) => [groupId, new Map(Object.entries(people))]));
  const calls = [];
  let failure = null;
  const hook = async (envelope) => {
    calls.push(structuredClone(envelope));
    if (failure) throw new Error(failure);
    if (envelope?.version !== 1 || envelope?.kind !== "telegram.group.consent") throw new Error("unknown consent envelope");
    if (envelope?.actor?.type !== "human") throw new Error("a consent must come from a signed-in person");
    if (envelope.phase === "revoke") {
      consents.delete(String(envelope.groupId));
      return { ok: true };
    }
    if (envelope.phase !== "grant" || envelope.scope !== "chat-only") throw new Error("only chat-only grants are accepted");
    consents.set(String(envelope.groupId), new Map(envelope.people.map((person) => [String(person.id), { tools: false }])));
    return { ok: true };
  };
  const decide = ({ chatType, groupId, senderId, mentioned }) => {
    if (owners.includes(senderId)) return { reply: chatType === "dm" || mentioned, tools: true, privateData: true, reason: null };
    if (chatType === "dm") return { reply: false, tools: false, privateData: false, reason: "no-DM" };
    const grant = consents.get(String(groupId))?.get(String(senderId));
    if (!grant) return { reply: false, tools: false, privateData: false, reason: "unapproved_group" };
    return { reply: Boolean(mentioned), tools: grant.tools === true, privateData: false, reason: mentioned ? null : "mention-required" };
  };
  return {
    hook,
    decide,
    calls,
    failWith: (message) => {
      failure = message;
    },
    grantsFor: (groupId) => [...(consents.get(String(groupId))?.keys() || [])].sort(),
  };
};

let oc = null;

beforeAll(async () => {
  oc = await loadOpenClawModules();
  const pluginCfg = { channels: { telegram: { enabled: true, botToken: kSyntheticToken } } };
  applyGroupGuardEntry(pluginCfg, { rootDir: kRootDir, pluginPath: kGroupGuardPluginPath });
  oc.loadOpenClawPlugins({ config: pluginCfg, cache: false, activate: true, logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } });
});

afterAll(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

beforeEach(() => {
  fs.rmSync(path.join(kRootDir, "telegram"), { recursive: true, force: true });
  fs.rmSync(OPENCLAW_DIR, { recursive: true, force: true });
});

const buildScenario = async ({ withHostHook = true, validateOk = true } = {}) => {
  const logDir = fs.mkdtempSync(path.join(os.tmpdir(), "alphaclaw-tg-one-approval-log-"));
  const logFile = path.join(logDir, "openclaw-2026-12-20.log");
  const cfg = {
    commands: { ownerAllowFrom: ["telegram:" + kOwner] },
    gateway: { reload: { mode: "hybrid" } },
    logging: { file: logFile },
    plugins: { allow: ["group-guard"] },
    channels: {
      telegram: {
        enabled: true,
        botToken: kSyntheticToken,
        dmPolicy: "allowlist",
        allowFrom: [kOwner],
        groupPolicy: "allowlist",
        groups: { [kUnrelatedBlockedGroup]: { enabled: false }, [kOtherRoom]: { enabled: false } },
      },
    },
  };
  applyGroupGuardEntry(cfg, { rootDir: kRootDir, pluginPath: kGroupGuardPluginPath });
  fs.mkdirSync(OPENCLAW_DIR, { recursive: true });
  fs.writeFileSync(kConfigPath, JSON.stringify(cfg, null, 2));

  // The gateway's committed config. While it is busy, only a change that
  // OpenClaw's own reload plan calls a no-op is committed at once; anything
  // else waits, as it does behind active work on a real gateway.
  let runtimeCfg = readConfig();
  let busy = false;
  const commitIfNoop = () => {
    const disk = readConfig();
    const paths = oc.diffGatewayReloadPaths(runtimeCfg, disk, oc.listConfigReloadRefinementPrefixes());
    if (paths.length && oc.isNoopGatewayReloadPlan(oc.buildGatewayReloadPlan(paths))) runtimeCfg = disk;
  };
  const plugin = { handlers: new Map(), methods: new Map() };
  const loadPlugin = () => {
    plugin.handlers.clear();
    plugin.methods.clear();
    groupGuard.register({
      config: runtimeCfg,
      pluginConfig: { rootDir: kRootDir },
      logger: { info: () => {}, warn: () => {} },
      runtime: { config: { current: () => runtimeCfg } },
      on: (name, fn) => plugin.handlers.set(name, fn),
      registerGatewayMethod: (name, fn, meta) => plugin.methods.set(name, { fn, meta }),
    });
  };
  loadPlugin();
  const readGatewayRpc = async (method, params = {}) => {
    if (busy) commitIfNoop();
    if (method === groupGuard.kRuntimeStateMethod) {
      let payload = null;
      await plugin.methods.get(method).fn({ params, context: { getRuntimeConfig: () => runtimeCfg }, respond: (_ok, body) => (payload = body) });
      return payload;
    }
    if (method === "channels.status") return { channelAccounts: { telegram: [] } };
    if (method === "health") return { configReload: { hotReloadStatus: "enabled" } };
    return {};
  };

  const telegram = createRecordingTelegram();
  const host = createSyntheticHostPolicy({ owners: [kOwner], seed: { [kOtherRoom]: { [kPersonB]: { tools: true } } } });
  const validatePatch = vi.fn(async () => (validateOk ? { ok: true, errors: [] } : { ok: false, errors: ["synthetic validator refusal"] }));
  const groups = createTelegramGroups({
    openclawDir: OPENCLAW_DIR,
    rootDir: kRootDir,
    telegramApi: telegram.client,
    validatePatch: async (...args) => validatePatch(...args),
    readGatewayRpc,
    activationWaitMs: 50,
    activationPollMs: 10,
    sleep: async () => {},
    log: () => {},
    ...(withHostHook ? { hostConsent: host.hook } : {}),
  });

  // Before the journey: one room blocked, and one room where Person B is
  // already trusted with actions. Both must come out untouched. This is
  // set up through a separate service whose Telegram stub may leave, so
  // the journey's own client stays read-only from its first call.
  const setup = createTelegramGroups({
    openclawDir: OPENCLAW_DIR,
    rootDir: kRootDir,
    telegramApi: { leaveChat: async () => true },
    validatePatch: async () => ({ ok: true, errors: [] }),
    log: () => {},
  });
  const rowOf = (groupId) => setup.list().groups.find((group) => group.groupId === groupId);
  await setup.setPolicy({ groupId: kUnrelatedBlockedGroup, body: { mode: "blocked", convert: true }, ifMatch: rowOf(kUnrelatedBlockedGroup).revision });
  await setup.setPolicy({
    groupId: kOtherRoom,
    body: { mode: "trusted", convert: true, trusted: [{ id: kPersonB, scope: "actions" }] },
    ifMatch: rowOf(kOtherRoom).revision,
  });
  host.calls.length = 0;
  telegram.calls.length = 0;
  validatePatch.mockClear();
  runtimeCfg = readConfig();
  loadPlugin();

  // The fresh forum: the bot is added to a basic group, which becomes a
  // supergroup when topics are turned on. The gateway is busy from here on.
  fs.writeFileSync(
    logFile,
    [
      JSON.stringify({ time: "2026-12-20T19:00:00.000Z", channel: "telegram", conversationId: kOldBasicGroup, reason: "member_join", 0: "channel room join introduction settled" }),
      tslogTelegramLine('[telegram] Group migrated: "Synthetic Launch Forum" ' + kOldBasicGroup + " -> " + kFreshForum, "2026-12-20T19:00:05.000Z"),
    ].join("\n") + "\n",
  );
  await createTelegramJoinWatch({ groups, openclawDir: OPENCLAW_DIR, rootDir: kRootDir, log: () => {} }).tick();
  busy = true;

  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    if (req.get("x-synthetic-actor") === "agent") req.alphaclawActor = { type: "agent" };
    next();
  });
  registerTelegramGroupRoutes({ app, telegramApi: telegram.client, telegramGroups: groups });

  // What a General-topic message from this person gets, through every
  // layer: OpenClaw's ingress and tool rules on the gateway's committed
  // config, the group guard, then the host's own policy.
  const heard = async ({ groupId = kFreshForum, senderId, mentioned = true }) => {
    const test = await runGroupTest({ cfg: runtimeCfg, state: groups.readState(), groupId, senderIds: [senderId] });
    const gateway = test.senders.find((sender) => sender.id === senderId);
    const guardDrop = plugin.handlers.get("before_dispatch")(
      { channel: "telegram", senderId },
      { channelId: "telegram", conversationId: groupId, threadId: kGeneralTopic },
    );
    const hostAnswer = host.decide({ chatType: "group", groupId, topicId: kGeneralTopic, senderId, mentioned });
    const gatewayReplies = gateway.reply === "always" || (gateway.reply === "when_mentioned" && mentioned);
    return {
      replies: gatewayReplies && !guardDrop && hostAnswer.reply,
      tools: gateway.actions !== "none" && hostAnswer.tools,
      gateway: gateway.reply,
      gatewayReason: gateway.reason,
      gatewayActions: gateway.actions,
      guardDropped: Boolean(guardDrop),
      host: hostAnswer.reason,
    };
  };

  return {
    app,
    groups,
    host,
    telegram,
    validatePatch,
    heard,
    reload: () => {
      busy = false;
      runtimeCfg = readConfig();
      loadPlugin();
    },
    cleanup: () => fs.rmSync(logDir, { recursive: true, force: true }),
  };
};

// The journey a person makes on the page. People are picked by name from
// what the server offers; the ids travel with the pick and are never typed.
// Where the server offers no people the fixture ids stand in, so the legs
// after the pick still report their own failures.
const approveOnce = async (scenario, { names = ["Avery Example", "Blake Example"] } = {}) => {
  const { app } = scenario;
  const list = await request(app).get("/api/telegram/groups");
  const row = (list.body.groups || []).find((group) => group.groupId === kFreshForum);
  const peopleRes = await request(app).get("/api/telegram/groups/" + kFreshForum + "/people");
  const offered = Array.isArray(peopleRes.body?.people) ? peopleRes.body.people : [];
  const picked = names.map((name) => offered.find((person) => person.name === name)).filter(Boolean);
  const pickedByName = picked.length === names.length;
  const trusted = (pickedByName ? picked.map((person) => String(person.id)) : [kPersonA, kPersonB]).map((id) => ({ id, scope: "conversation" }));
  const approval = await request(app)
    .put("/api/telegram/groups/" + kFreshForum + "/policy")
    .set("If-Match", '"' + (row?.revision || "") + '"')
    .send({ mode: "trusted", trusted });
  return { list, row, peopleRes, pickedByName, approval, writes: 1 };
};

describe("TG-28393 v3: a fresh forum, two people picked by name, one approval", () => {
  let scenario = null;
  afterEach(() => {
    scenario?.cleanup();
    scenario = null;
  });

  it("lists the fresh forum under its supergroup ID and offers its people by name, to signed-in people only", async () => {
    scenario = await buildScenario();
    const list = await request(scenario.app).get("/api/telegram/groups");
    expect(list.status).toBe(200);
    expect(list.body.groups.find((group) => group.groupId === kFreshForum)).toMatchObject({ mode: "waiting" });

    const people = await request(scenario.app).get("/api/telegram/groups/" + kFreshForum + "/people");
    expect.soft(people.status).toBe(200);
    expect.soft(people.headers["cache-control"]).toBe("private, no-store");
    const byName = Object.fromEntries((people.body?.people || []).map((person) => [person.name, String(person.id)]));
    expect.soft(byName["Avery Example"]).toBe(kPersonA);
    expect.soft(byName["Blake Example"]).toBe(kPersonB);
    expect.soft((people.body?.people || []).every((person) => person.verified === true)).toBe(true);
    expect.soft((people.body?.people || []).some((person) => String(person.id) === kBotId)).toBe(false);

    const asAgent = await request(scenario.app).get("/api/telegram/groups/" + kFreshForum + "/people").set("x-synthetic-actor", "agent");
    expect.soft(asAgent.status).toBe(403);
    expect(scenario.telegram.calls.filter((method) => !kReadMethods.includes(method))).toEqual([]);
  });

  it("answers both people on a General-topic mention after one approval, while the gateway is busy and after a reload", async () => {
    scenario = await buildScenario();
    const journey = await approveOnce(scenario);
    expect.soft(journey.pickedByName).toBe(true);
    expect(journey.approval.status).toBe(200);
    expect(journey.writes).toBe(1);
    expect.soft(journey.approval.body.activation).toMatchObject({ state: "verified_active", verified: true });
    expect.soft(journey.approval.body.downstream).toMatchObject({ state: "granted", scope: "chat-only", people: [kPersonA, kPersonB] });

    for (const phase of ["busy", "after reload"]) {
      if (phase === "after reload") scenario.reload();
      for (const senderId of [kPersonA, kPersonB]) {
        const mention = await scenario.heard({ senderId });
        expect.soft({ phase, senderId, replies: mention.replies, tools: mention.tools, gateway: mention.gateway, guardDropped: mention.guardDropped, host: mention.host }).toEqual({
          phase,
          senderId,
          replies: true,
          tools: false,
          gateway: "when_mentioned",
          guardDropped: false,
          host: null,
        });
        expect.soft((await scenario.heard({ senderId, mentioned: false })).replies).toBe(false);
      }
    }
    expect(scenario.telegram.calls.filter((method) => !kReadMethods.includes(method))).toEqual([]);
  });

  it("grants chat only: no tools, no private data, no direct messages, nothing carried over from Person B's other room", async () => {
    scenario = await buildScenario();
    const journey = await approveOnce(scenario);
    expect(journey.approval.status).toBe(200);
    scenario.reload();

    const cfg = readConfig();
    expect(cfg.channels.telegram.dmPolicy).toBe("allowlist");
    expect(cfg.channels.telegram.allowFrom).toEqual([kOwner]);
    const entry = cfg.channels.telegram.groups[kFreshForum];
    expect(entry.allowFrom).toEqual([kOwner, kPersonA, kPersonB]);
    expect(entry.toolsBySender).toEqual({ ["id:" + kOwner]: {}, ["id:" + kPersonA]: { deny: ["*"] }, ["id:" + kPersonB]: { deny: ["*"] }, "*": { deny: ["*"] } });

    for (const senderId of [kPersonA, kPersonB]) {
      expect((await scenario.heard({ senderId })).gatewayActions).toBe("none");
      expect(scenario.host.decide({ chatType: "dm", senderId, mentioned: true })).toMatchObject({ reply: false, reason: "no-DM" });
      expect.soft(scenario.host.decide({ chatType: "group", groupId: kFreshForum, senderId, mentioned: true })).toMatchObject({ reply: true, tools: false, privateData: false });
    }
    // Person B keeps actions in the other room and gets none of them here.
    expect((await scenario.heard({ groupId: kOtherRoom, senderId: kPersonB })).gatewayActions).toBe("all");
    expect(scenario.host.grantsFor(kOtherRoom)).toEqual([kPersonB]);

    const grants = scenario.host.calls.filter((envelope) => envelope.phase === "grant");
    expect.soft(grants).toHaveLength(1);
    expect.soft(grants[0]).toMatchObject({
      version: 1,
      kind: "telegram.group.consent",
      actor: { type: "human" },
      accountId: "default",
      groupId: kFreshForum,
      scope: "chat-only",
      people: [{ id: kPersonA }, { id: kPersonB }],
      grants: { chat: true, tools: false, privateData: false, directMessages: false, inherited: false },
    });
  });

  it("leaves everyone else in the forum and every other room as they were", async () => {
    scenario = await buildScenario();
    const before = readConfig();
    const journey = await approveOnce(scenario);
    expect(journey.approval.status).toBe(200);

    for (const phase of ["busy", "after reload"]) {
      if (phase === "after reload") scenario.reload();
      expect(await scenario.heard({ senderId: kBystander })).toMatchObject({ replies: false, gateway: "never" });
      expect((await scenario.heard({ groupId: kUnrelatedBlockedGroup, senderId: kPersonA })).replies).toBe(false);
      expect((await scenario.heard({ groupId: kUnrelatedBlockedGroup, senderId: kBystander })).replies).toBe(false);
    }
    const after = readConfig();
    expect(after.channels.telegram.groups[kUnrelatedBlockedGroup]).toEqual(before.channels.telegram.groups[kUnrelatedBlockedGroup]);
    expect(after.channels.telegram.groups[kOtherRoom]).toEqual(before.channels.telegram.groups[kOtherRoom]);
    expect(after.plugins).toEqual(before.plugins);
    expect(scenario.groups.readState().groups[kUnrelatedBlockedGroup]?.mode).toBe("blocked");
    expect(scenario.host.grantsFor(kUnrelatedBlockedGroup)).toEqual([]);
    expect(scenario.host.grantsFor(kFreshForum).includes(kBystander)).toBe(false);
  });

  it("grants nothing anywhere when the host refuses the consent, and says so", async () => {
    scenario = await buildScenario();
    scenario.host.failWith("synthetic host policy is down");
    const before = readConfigBytes();
    const journey = await approveOnce(scenario);

    expect.soft(journey.approval.status).toBe(502);
    expect.soft(journey.approval.body).toMatchObject({ code: "host_consent_failed", sideEffects: "none" });
    expect.soft(readConfigBytes()).toBe(before);
    expect.soft(scenario.groups.readState().groups[kFreshForum]?.mode).not.toBe("trusted");
    expect(scenario.host.grantsFor(kFreshForum)).toEqual([]);
    for (const senderId of [kPersonA, kPersonB]) expect.soft((await scenario.heard({ senderId })).gateway).toBe("never");
    const row = (await request(scenario.app).get("/api/telegram/groups")).body.groups.find((group) => group.groupId === kFreshForum);
    expect.soft(row.mode).toBe("waiting");
  });

  it("leaves no host grant behind when OpenClaw refuses the rule", async () => {
    scenario = await buildScenario({ validateOk: false });
    const before = readConfigBytes();
    const journey = await approveOnce(scenario);

    expect(journey.approval.status).toBeGreaterThanOrEqual(400);
    expect(readConfigBytes()).toBe(before);
    expect(scenario.host.grantsFor(kFreshForum)).toEqual([]);
    for (const senderId of [kPersonA, kPersonB]) expect((await scenario.heard({ senderId })).replies).toBe(false);
  });

  it("says a human step remains when no host hook is connected, instead of calling the approval complete", async () => {
    scenario = await buildScenario({ withHostHook: false });
    const journey = await approveOnce(scenario);

    expect(journey.approval.status).toBe(200);
    expect.soft(journey.approval.body.downstream).toMatchObject({ state: "not_connected", authorized: false });
    expect.soft(String(journey.approval.body.downstream?.humanStep || "")).toMatch(/host/i);
    const row = (await request(scenario.app).get("/api/telegram/groups")).body.groups.find((group) => group.groupId === kFreshForum);
    expect.soft(row.downstream).toMatchObject({ state: "not_connected", authorized: false });
    // The host has heard nothing, so it still drops both people.
    for (const senderId of [kPersonA, kPersonB]) expect((await scenario.heard({ senderId })).host).toBe("unapproved_group");
  });

  it("refuses an agent caller before anything is read or granted", async () => {
    scenario = await buildScenario();
    const before = readConfigBytes();
    const res = await request(scenario.app)
      .put("/api/telegram/groups/" + kFreshForum + "/policy")
      .set("x-synthetic-actor", "agent")
      .send({ mode: "trusted", trusted: [{ id: kPersonA, scope: "conversation" }] });
    expect(res.status).toBe(403);
    expect(readConfigBytes()).toBe(before);
    expect(scenario.host.calls).toEqual([]);
    expect(scenario.telegram.calls).toEqual([]);
  });
});
