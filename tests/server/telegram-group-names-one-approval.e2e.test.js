const fs = require("fs");
const os = require("os");
const path = require("path");
const express = require("express");
const request = require("supertest");

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "alphaclaw-tg-names-approval-"));
process.env.ALPHACLAW_ROOT_DIR = tmpRoot;

const { OPENCLAW_DIR, kRootDir } = require("../../lib/server/constants");
const { createTelegramGroups, resolveStatePaths } = require("../../lib/server/telegram-groups");
const { runGroupTest } = require("../../lib/server/telegram-group-test");
const { registerTelegramGroupRoutes } = require("../../lib/server/routes/telegram-groups");
const { resolveStrictAccountTelegramApi } = require("../../lib/server/routes/telegram");
const { createTelegramDisplayNames } = require("../../lib/server/telegram-display-names");
const { createNamesFetcherResolver } = require("../../lib/server/telegram-names-fetcher");

// Group names (v0.10.420) and one approval with people picked by name
// (v0.10.421) on the same box, wired the way lib/server.js wires them: the
// names code gets its own read-only fetcher, the picker gets the account's
// Telegram client, and both find the bot the same strict way. A name, from
// Telegram or from an imported file, is something to read. It never approves
// a group, is never saved with a rule, and never makes a save look finished.
// Every token, ID and name here is synthetic and nothing reaches Telegram.
const kOwner = "10001";
const kPersonA = "20001";
const kPersonB = "30002";
const kBystander = "40003";
const kDefaultBotId = "100000";
const kOpsBotId = "200000";
const kDefaultToken = kDefaultBotId + ":synthetic-default-token-do-not-leak";
const kOpsToken = kOpsBotId + ":synthetic-ops-token-do-not-leak";
const kFreshForum = "-1009999000001";
const kDefaultRoom = "-1009999000002";
const kOpsRoom = "-1009999000003";
const kTelegramName = "Synthetic Launch Forum";
const kOpsOnlyName = "Name Only The Ops Bot Sees";
const kStoredTitle = "Title Stored Earlier";
const kTypedTitle = "Title Typed By A Stale Page";
const kImportedTitle = "Imported Reference Name";
const kConfigPath = path.join(OPENCLAW_DIR, "openclaw.json");
const kRulesPath = resolveStatePaths(kRootDir).statePath;
const kPeople = { [kOwner]: ["Olive", "Owner"], [kPersonA]: ["Avery", "Example"], [kPersonB]: ["Blake", "Example"], [kBystander]: ["Casey", "Example"] };
const kFixture = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "fixtures", "telegram-discovery.v1.synthetic.json"), "utf8"));

const readConfig = () => JSON.parse(fs.readFileSync(kConfigPath, "utf8"));
const readConfigBytes = () => fs.readFileSync(kConfigPath, "utf8");
const readRulesBytes = () => (fs.existsSync(kRulesPath) ? fs.readFileSync(kRulesPath, "utf8") : "");
const account = (botToken, room) => ({ botToken, dmPolicy: "allowlist", allowFrom: [kOwner], groupPolicy: "allowlist", groups: { [room]: { enabled: false } } });
const user = (id) => ({ id: Number(id), is_bot: false, first_name: kPeople[id][0], last_name: kPeople[id][1] });

const buildBox = async ({ twoBots = false, hostHook = true, namesAnswer = null } = {}) => {
  fs.rmSync(path.join(kRootDir, "telegram"), { recursive: true, force: true });
  fs.rmSync(OPENCLAW_DIR, { recursive: true, force: true });
  fs.mkdirSync(OPENCLAW_DIR, { recursive: true });
  const telegram = twoBots
    ? { enabled: true, groupPolicy: "allowlist", accounts: { default: account(kDefaultToken, kDefaultRoom), ops: account(kOpsToken, kOpsRoom) } }
    : { enabled: true, ...account(kDefaultToken, kDefaultRoom) };
  fs.writeFileSync(kConfigPath, JSON.stringify({ commands: { ownerAllowFrom: ["telegram:" + kOwner] }, gateway: { reload: { mode: "hybrid" } }, channels: { telegram } }, null, 2));

  // The picker's Telegram clients, one per bot. Each records its calls and
  // refuses anything that is not a read.
  const pickerCalls = [];
  const clientOf = (botId) =>
    new Proxy({}, {
      get: (_target, method) => {
        if (typeof method !== "string" || method === "then") return undefined;
        return async (chatId, userId) => {
          pickerCalls.push({ bot: botId, method });
          if (method === "getMe") return { id: Number(botId), is_bot: true, first_name: "Synthetic bot" };
          if (method === "getChatAdministrators") {
            if (String(chatId) !== kFreshForum) throw Object.assign(new Error("Bad Request: chat not found"), { telegramErrorCode: 400 });
            return [{ status: "creator", user: user(kOwner) }, { status: "administrator", user: user(kPersonA) }, { status: "administrator", user: user(kPersonB) }, { status: "administrator", user: { id: Number(botId), is_bot: true, first_name: "Synthetic bot" } }];
          }
          if (method === "getChatMember") return kPeople[String(userId)] && String(chatId) === kFreshForum ? { status: "member", user: user(String(userId)) } : { status: "left", user: { id: Number(userId), is_bot: false, first_name: "" } };
          throw new Error("the synthetic Telegram client refuses " + method);
        };
      },
    });
  const clients = { [kDefaultBotId]: clientOf(kDefaultBotId), [kOpsBotId]: clientOf(kOpsBotId) };
  const resolveTelegramApi = (accountId, { cfg } = {}) =>
    resolveStrictAccountTelegramApi(accountId, clients[kDefaultBotId], { readConfig: () => cfg ?? readConfig(), env: {}, createApi: (getToken) => clients[String(getToken()).split(":")[0]] });

  // The names fetcher's Telegram. The bot that asked is read from the URL the
  // real fetcher builds, so a lookup made with the wrong bot is seen here.
  const nameCalls = [];
  const fetchImpl = async (url, init) => {
    const [, bot, method] = /\/bot(\d+):[^/]+\/(\w+)$/.exec(String(url));
    const chatId = String(JSON.parse(init.body).chat_id);
    nameCalls.push({ bot, method, chatId });
    if (namesAnswer) return namesAnswer;
    const title = chatId !== kFreshForum ? null : bot === kOpsBotId ? kOpsOnlyName : kTelegramName;
    return title ? { status: 200, json: async () => ({ ok: true, result: { id: Number(chatId), type: "supergroup", is_forum: true, title } }) } : { status: 403, json: async () => ({ ok: false, error_code: 403 }) };
  };
  const names = createTelegramDisplayNames({ resolveFetcher: createNamesFetcherResolver({ getDefaultToken: () => kDefaultToken, readConfig, env: {}, fetchImpl, timeoutMs: 200 }) });

  const hostCalls = [];
  let hostFailure = null;
  const host = async (envelope) => {
    hostCalls.push(structuredClone(envelope));
    if (hostFailure) throw new Error(hostFailure);
    return { ok: true };
  };
  const groups = createTelegramGroups({
    openclawDir: OPENCLAW_DIR,
    rootDir: kRootDir,
    telegramApi: clients[kDefaultBotId],
    resolveTelegramApi,
    validatePatch: async () => ({ ok: true, errors: [] }),
    log: () => {},
    ...(hostHook ? { hostConsent: host } : {}),
  });
  await groups.noteSeen(kFreshForum, { title: kStoredTitle, at: "2026-12-20T19:00:00.000Z" });

  const app = express();
  app.use(express.json({ limit: "2mb" }));
  registerTelegramGroupRoutes({ app, telegramApi: clients[kDefaultBotId], telegramGroups: groups, telegramDisplayNames: names, hostConsent: null, log: () => {} });

  const query = (accountId) => (accountId ? "?accountId=" + accountId : "");
  const rowOf = async (accountId = "", groupId = kFreshForum) => {
    const list = await request(app).get("/api/telegram/groups" + query(accountId));
    return { list: list.body, row: (list.body.groups || []).find((group) => group.groupId === groupId) };
  };
  const refreshNames = (accountId = "") => request(app).post("/api/telegram/groups/names/refresh" + query(accountId)).send({ manual: true });
  // The page's journey: the people are picked by name from what the server
  // offers, then one PUT goes out. A stale page may still send a title.
  const approveOnce = async ({ accountId = "", title = undefined } = {}) => {
    const { row } = await rowOf(accountId);
    const people = await request(app).get("/api/telegram/groups/" + kFreshForum + "/people" + query(accountId));
    const picked = ["Avery Example", "Blake Example"].map((name) => (people.body.people || []).find((person) => person.name === name));
    const approval = await request(app)
      .put("/api/telegram/groups/" + kFreshForum + "/policy" + query(accountId))
      .set("If-Match", '"' + row.revision + '"')
      .send({ mode: "trusted", trusted: picked.map((person) => ({ id: String(person?.id), scope: "conversation" })), ...(title ? { title } : {}) });
    return { people, approval };
  };
  const heard = async (senderId) => (await runGroupTest({ cfg: readConfig(), state: groups.readState(), groupId: kFreshForum, senderIds: [senderId] })).senders.find((sender) => sender.id === senderId);

  return { app, groups, hostCalls, pickerCalls, nameCalls, rowOf, refreshNames, approveOnce, heard, failHost: (message) => (hostFailure = message) };
};

afterAll(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe("group names and one approval with picked people on the same box", () => {
  it("a name looked up from Telegram and a name from an imported file approve nothing and write nothing", async () => {
    const box = await buildBox();
    const configBefore = readConfigBytes();
    const rulesBefore = readRulesBytes();

    const refresh = await box.refreshNames();
    expect(refresh.body).toMatchObject({ ok: true, outcome: "ok" });
    expect(refresh.body.results).toContainEqual({ groupId: kFreshForum, status: "ok" });
    const snapshot = { ...kFixture, groups: [...kFixture.groups, { ...kFixture.groups[0], chatId: kFreshForum, title: kImportedTitle }] };
    const imported = await request(box.app).post("/api/telegram/groups/discovery-import").send(snapshot);
    expect(imported.status).toBe(200);
    const importList = await request(box.app).get("/api/telegram/groups/discovery-import?q=" + encodeURIComponent(kImportedTitle));
    expect(JSON.stringify(importList.body)).toContain(kImportedTitle);

    const { list, row } = await box.rowOf();
    expect(row).toMatchObject({ mode: "waiting", display: { status: "ok", title: kTelegramName, source: "telegram" } });
    expect(row.downstream ?? null).toBeNull();
    expect(JSON.stringify(list)).not.toContain(kImportedTitle);
    expect(readConfigBytes()).toBe(configBefore);
    expect(readRulesBytes()).toBe(rulesBefore);
    expect(box.hostCalls).toEqual([]);
    expect(box.pickerCalls).toEqual([]);
    expect(new Set(box.nameCalls.map((call) => call.method))).toEqual(new Set(["getChat"]));
    for (const senderId of [kPersonA, kPersonB]) expect(await box.heard(senderId)).toMatchObject({ reply: "never", actions: "none" });
  });

  it("with names shown, one approval is still one save and one host grant, and no name is saved with the rule", async () => {
    const box = await buildBox();
    await box.refreshNames();
    const lookups = box.nameCalls.length;
    const { people, approval } = await box.approveOnce({ title: kTypedTitle });

    expect(people.body.people.map((person) => person.name)).toEqual(expect.arrayContaining(["Avery Example", "Blake Example"]));
    expect(approval.status).toBe(200);
    expect(approval.body.downstream).toMatchObject({ state: "granted", scope: "chat-only", people: [kPersonA, kPersonB] });
    expect(box.hostCalls).toHaveLength(1);
    expect(box.hostCalls[0]).toMatchObject({ phase: "grant", accountId: "default", groupId: kFreshForum, scope: "chat-only", people: [{ id: kPersonA }, { id: kPersonB }] });
    expect(JSON.stringify(box.hostCalls)).not.toContain(kTelegramName);
    expect(box.nameCalls).toHaveLength(lookups);

    const { row } = await box.rowOf();
    expect(row).toMatchObject({ mode: "trusted", display: { status: "ok", title: kTelegramName }, downstream: { state: "granted" } });
    for (const saved of [readConfigBytes(), readRulesBytes()]) {
      expect(saved).not.toContain(kTelegramName);
      expect(saved).not.toContain(kTypedTitle);
    }
    for (const senderId of [kPersonA, kPersonB]) expect(await box.heard(senderId)).toMatchObject({ reply: "when_mentioned", actions: "none" });
    expect(await box.heard(kBystander)).toMatchObject({ reply: "never" });
  });

  it("a name beside the row never stands in for the host: not connected and refused read as what they are", async () => {
    const unconnected = await buildBox({ hostHook: false });
    await unconnected.refreshNames();
    const saved = await unconnected.approveOnce();
    expect(saved.approval.status).toBe(200);
    expect(saved.approval.body.downstream).toMatchObject({ state: "not_connected", authorized: false });
    expect(String(saved.approval.body.downstream.humanStep || "")).toMatch(/host/i);
    expect((await unconnected.rowOf()).row).toMatchObject({ display: { status: "ok", title: kTelegramName }, downstream: { state: "not_connected", authorized: false } });

    const refused = await buildBox();
    await refused.refreshNames();
    refused.failHost("synthetic host policy is down");
    const configBefore = readConfigBytes();
    const failed = await refused.approveOnce();
    expect(failed.approval.status).toBe(502);
    expect(failed.approval.body).toMatchObject({ code: "host_consent_failed", sideEffects: "none" });
    expect(readConfigBytes()).toBe(configBefore);
    const { row } = await refused.rowOf();
    expect(row).toMatchObject({ mode: "waiting", display: { status: "ok", title: kTelegramName } });
    expect(row.downstream ?? null).toBeNull();
    for (const senderId of [kPersonA, kPersonB]) expect(await refused.heard(senderId)).toMatchObject({ reply: "never" });
  });

  it("an approval does not lean on the name lookup: with Telegram refusing every name the grant is reported as it happened", async () => {
    const box = await buildBox({ namesAnswer: { status: 401, json: async () => ({ ok: false, error_code: 401 }) } });
    const refresh = await box.refreshNames();
    expect(refresh.status).toBe(200);
    expect(refresh.body.outcome).toBe("token_rejected");
    const { approval } = await box.approveOnce();
    expect(approval.status).toBe(200);
    expect(approval.body.downstream).toMatchObject({ state: "granted", people: [kPersonA, kPersonB] });
    const { row } = await box.rowOf();
    expect(row).toMatchObject({ mode: "trusted", downstream: { state: "granted" } });
    expect(row.display.title).toBeNull();
    expect(row.display.status).not.toBe("ok");
  });

  it("with two bot accounts, the names, the people and the host grant stay with the account that was asked", async () => {
    const box = await buildBox({ twoBots: true });
    const defaultAccountBefore = structuredClone(readConfig().channels.telegram.accounts.default);

    const waiting = await box.rowOf("ops");
    expect(waiting.list.display).toMatchObject({ accountId: "ops", accounts: ["default", "ops"], multiAccount: true });
    expect(waiting.row).toMatchObject({ mode: "waiting", display: { status: "not_attributed", title: null } });
    expect((await box.refreshNames("ops")).body.results).toContainEqual({ groupId: kFreshForum, status: "not_attributed" });
    expect(box.nameCalls.filter((call) => call.chatId === kFreshForum)).toEqual([]);

    const { people, approval } = await box.approveOnce({ accountId: "ops" });
    expect(people.body.accountId).toBe("ops");
    expect(approval.status).toBe(200);
    expect(approval.body.downstream).toMatchObject({ state: "granted", people: [kPersonA, kPersonB] });
    expect(box.hostCalls).toHaveLength(1);
    expect(box.hostCalls[0]).toMatchObject({ phase: "grant", accountId: "ops", groupId: kFreshForum });

    expect((await box.refreshNames("ops")).body.results).toContainEqual({ groupId: kFreshForum, status: "ok" });
    expect((await box.rowOf("ops")).row).toMatchObject({ mode: "trusted", display: { status: "ok", title: kOpsOnlyName }, downstream: { state: "granted" } });

    // The default account was never asked: it has no rule, no grant and no
    // name for this group, and neither of its Telegram clients was used.
    expect((await box.refreshNames()).body.results).toContainEqual({ groupId: kFreshForum, status: "not_attributed" });
    const other = await box.rowOf();
    expect(other.row).toMatchObject({ mode: "waiting", display: { status: "not_attributed", title: null } });
    expect(other.row.downstream ?? null).toBeNull();
    expect(JSON.stringify(other.list)).not.toContain(kOpsOnlyName);
    expect(box.pickerCalls.length).toBeGreaterThan(0);
    expect(box.pickerCalls.filter((call) => call.bot !== kOpsBotId)).toEqual([]);
    expect(box.nameCalls.filter((call) => call.chatId === kFreshForum).map((call) => call.bot)).toEqual([kOpsBotId]);
    expect(box.nameCalls.filter((call) => call.bot === kDefaultBotId).map((call) => call.chatId)).toEqual([kDefaultRoom]);
    const after = readConfig().channels.telegram;
    expect(after.accounts.default).toEqual(defaultAccountBefore);
    expect(after.accounts.ops.groups[kFreshForum].allowFrom).toEqual([kOwner, kPersonA, kPersonB]);
  });
});
