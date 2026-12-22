const fs = require("fs");
const os = require("os");
const path = require("path");
const express = require("express");
const request = require("supertest");

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "alphaclaw-tg-offline-save-"));
process.env.ALPHACLAW_ROOT_DIR = tmpRoot;

const { OPENCLAW_DIR, kRootDir } = require("../../lib/server/constants");
const { createTelegramGroups, isBlockedGroupRecord } = require("../../lib/server/telegram-groups");
const { registerTelegramGroupRoutes } = require("../../lib/server/routes/telegram-groups");

const kOwner = "11001";
const kAnn = "22001";
const kBob = "33002";
const kCal = "44003";
const kGroup = "-1008888000001";
const kConfigPath = path.join(OPENCLAW_DIR, "openclaw.json");
const kStatePath = path.join(kRootDir, "telegram", "group-rules.json");
const kDenied = { deny: ["*"] };

const writeConfig = () => {
  fs.mkdirSync(OPENCLAW_DIR, { recursive: true });
  fs.writeFileSync(
    kConfigPath,
    JSON.stringify({
      commands: { ownerAllowFrom: ["telegram:" + kOwner] },
      channels: { telegram: { groupPolicy: "allowlist", allowFrom: [kOwner], groups: {} } },
    }),
  );
};
const readConfig = () => JSON.parse(fs.readFileSync(kConfigPath, "utf8"));
const readRules = () => JSON.parse(fs.readFileSync(kStatePath, "utf8"));
const entryOf = () => readConfig().channels.telegram.groups[kGroup];
const editEntry = (edit) => {
  const cfg = readConfig();
  edit(cfg.channels.telegram.groups[kGroup]);
  fs.writeFileSync(kConfigPath, JSON.stringify(cfg));
};

const offline = {
  readGatewayRpc: async () => {
    throw new Error("gateway socket closed");
  },
};
const make = (options = {}) =>
  createTelegramGroups({
    openclawDir: OPENCLAW_DIR,
    rootDir: kRootDir,
    validatePatch: async () => ({ ok: true, errors: [] }),
    telegramApi: { leaveChat: async () => true },
    activationWaitMs: 20,
    activationPollMs: 5,
    sleep: async () => {},
    log: () => {},
    ...options,
  });
const makeHost = () => {
  const grants = new Map();
  let refuse = null;
  return {
    hook: async (envelope) => {
      if (refuse?.(envelope)) throw new Error("synthetic host failure");
      if (envelope.phase === "revoke") grants.delete(envelope.groupId);
      else grants.set(envelope.groupId, envelope.people.map((person) => person.id));
      return { ok: true };
    },
    people: () => grants.get(kGroup) || [],
    refuseWhen: (predicate) => {
      refuse = predicate;
    },
  };
};
const rowOf = (groups, accountId = "default") => groups.list({ accountId }).groups.find((group) => group.groupId === kGroup);
const save = (groups, body, accountId = "default") =>
  groups.setPolicy({ accountId, groupId: kGroup, body, ifMatch: groups.plan({ accountId, groupId: kGroup, body }).revision });
const fail = (promise) =>
  promise.then(
    () => {
      throw new Error("expected the save to fail");
    },
    (error) => error,
  );
const actions = (id) => ({ id, scope: "actions" });
const talks = (id) => ({ id, scope: "conversation" });
const trusted = (...people) => ({ mode: "trusted", trusted: people });
const approved = (...people) => ({ mode: "approved", trusted: people });

beforeEach(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  writeConfig();
});
afterAll(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

describe("a save that only takes access away, while the gateway is offline", () => {
  const expectKept = (result) => {
    expect(result).toMatchObject({ changed: true, activation: { state: "failed", verified: false, reason: "gateway_unreachable" } });
    expect(result.activation.action).toMatch(/not confirmed active; it takes effect the next time the gateway starts/);
  };

  it("keeps Actions to Conversation", async () => {
    await save(make(), trusted(actions(kAnn), talks(kBob)));
    const groups = make(offline);
    expectKept(await save(groups, trusted(talks(kAnn), talks(kBob))));
    expect(entryOf().toolsBySender["id:" + kAnn]).toEqual(kDenied);
    expect(rowOf(groups)).toMatchObject({ mode: "trusted", trusted: [talks(kAnn), talks(kBob)] });
  });

  it("keeps the removal of one of two Trusted people", async () => {
    await save(make(), trusted(actions(kAnn), talks(kBob)));
    const groups = make(offline);
    expectKept(await save(groups, trusted(talks(kBob))));
    expect(entryOf().allowFrom).toEqual([kOwner, kBob]);
    expect(entryOf().toolsBySender).toEqual({ ["id:" + kOwner]: {}, ["id:" + kBob]: kDenied, "*": kDenied });
    expect(rowOf(groups)).toMatchObject({ mode: "trusted", trusted: [talks(kBob)] });
  });

  it("keeps Approved to Trusted, and Actions taken from someone in an Approved group", async () => {
    await save(make(), approved(actions(kAnn), actions(kBob)));
    const groups = make(offline);
    expectKept(await save(groups, approved(actions(kAnn))));
    expect(entryOf().toolsBySender["id:" + kBob]).toBeUndefined();
    expectKept(await save(groups, trusted(talks(kAnn), talks(kCal))));
    expect(entryOf()).toMatchObject({ groupPolicy: "allowlist", allowFrom: [kOwner, kAnn, kCal] });
  });

  it("keeps it when hot reload is off and when the check itself fails", async () => {
    await save(make(), trusted(actions(kAnn), actions(kBob)));
    const checkBroken = make({
      readGatewayRpc: async (method) =>
        method === "group-guard.telegramGroupsState" ? { ok: true, reloadMode: "hybrid", groupPolicy: "allowlist", groups: {} } : {},
      sleep: async () => {
        throw new Error("synthetic wait failure");
      },
    });
    const unchecked = await save(checkBroken, trusted(actions(kAnn)));
    expect(unchecked.activation).toMatchObject({ state: "failed", verified: false, reason: "activation_check_failed" });
    expect(unchecked.activation.detail).toContain("synthetic wait failure");
    expect(entryOf().allowFrom).toEqual([kOwner, kAnn]);
    expect((await save(checkBroken, { mode: "silent" })).mode).toBe("silent");
    expect(entryOf().enabled).toBe(false);

    writeConfig();
    fs.rmSync(kStatePath);
    await save(make(), trusted(actions(kAnn), actions(kBob)));
    fs.writeFileSync(kConfigPath, JSON.stringify({ ...readConfig(), gateway: { reload: { mode: "off" } } }));
    const reloadOff = await save(make(), trusted(actions(kAnn)));
    expect(reloadOff.activation).toMatchObject({ state: "failed", verified: false, reason: "hot_reload_disabled" });
    expect(reloadOff.activation.action).toMatch(/takes effect the next time the gateway starts/);
    expect(entryOf().allowFrom).toEqual([kOwner, kAnn]);
  });

  it("keeps the rule that replaces a Custom one, so a person only Custom let in loses access", async () => {
    const cfg = readConfig();
    cfg.channels.telegram.groups[kGroup] = { groupPolicy: "allowlist", allowFrom: [kOwner, kAnn, kBob], systemPrompt: "keep" };
    fs.writeFileSync(kConfigPath, JSON.stringify(cfg));
    const host = makeHost();
    const groups = make({ ...offline, hostConsent: host.hook });
    expect(rowOf(groups).mode).toBe("custom");
    expectKept(await save(groups, { ...trusted(talks(kBob)), convert: true }));
    expect(entryOf()).toEqual({
      enabled: true,
      groupPolicy: "allowlist",
      allowFrom: [kOwner, kBob],
      toolsBySender: { ["id:" + kOwner]: {}, ["id:" + kBob]: kDenied, "*": kDenied },
      systemPrompt: "keep",
    });
    expect(rowOf(groups)).toMatchObject({ mode: "trusted", trusted: [talks(kBob)] });
    expect(host.people()).toEqual([kBob]);
  });

  it("still saves Silent, a blocked group and a blocked person", async () => {
    await save(make(), trusted(actions(kAnn)));
    const groups = make(offline);
    expect(groups.setBlockedSenders({ senders: [{ id: kAnn }] })).toMatchObject({ changed: true });
    expectKept(await save(groups, { mode: "silent" }));
    expect(entryOf()).toEqual({ enabled: false });
    expectKept(await save(groups, { mode: "blocked" }));
    expect(rowOf(groups).mode).toBe("blocked");
    expect(readRules().blockedSenders.map((person) => person.id)).toEqual([kAnn]);
  });

  it("tells the host about the removal and never grants the removed person again", async () => {
    const host = makeHost();
    await save(make({ hostConsent: host.hook }), trusted(talks(kAnn), talks(kBob)));
    const groups = make({ ...offline, hostConsent: host.hook });
    expectKept(await save(groups, trusted(talks(kBob))));
    expect(host.people()).toEqual([kBob]);
    expect(rowOf(groups).downstream).toMatchObject({ state: "granted", people: [kBob] });
  });
});

describe("a save that only adds access, while the gateway is offline", () => {
  it.each([
    ["a new Trusted person", trusted(talks(kAnn)), trusted(talks(kAnn), talks(kBob))],
    ["Conversation to Actions", trusted(talks(kAnn)), trusted(actions(kAnn))],
    ["Trusted to Approved", trusted(talks(kAnn)), approved()],
    ["Silent to Trusted", { mode: "silent" }, trusted(talks(kAnn))],
    ["Actions for someone in an Approved group", approved(), approved(actions(kAnn))],
  ])("rolls back %s", async (_name, from, to) => {
    await save(make(), from);
    const before = [readConfig(), readRules().groups];
    const error = await fail(save(make(offline), to));
    expect(error).toMatchObject({ code: "activation_failed", sideEffects: "none" });
    expect(JSON.stringify(error.extra)).not.toMatch(/takes effect the next time/);
    expect([readConfig(), readRules().groups]).toEqual(before);
  });

  it("rolls back a removed topic override that was keeping people out", async () => {
    await save(make(), approved());
    editEntry((entry) => {
      entry.topics = { 7: { enabled: false } };
    });
    const before = readConfig();
    const error = await fail(save(make(offline), { ...approved(), normalizeTopics: true }));
    expect(error.code).toBe("activation_failed");
    expect(readConfig()).toEqual(before);
  });
});

describe("a save that both adds and takes away access, while the gateway is offline", () => {
  const expectPartly = (error) => {
    expect(error).toMatchObject({ code: "activation_partly_saved", status: 502, sideEffects: "partial" });
    expect(error.message).toMatch(/^Only the removed access was saved, because AlphaClaw could not reach/);
  };

  it("removes one person without letting the other in", async () => {
    await save(make(), trusted(actions(kAnn), { ...actions(kBob), label: "Bob" }));
    const groups = make(offline);
    expectPartly(await fail(save(groups, trusted({ ...actions(kBob), label: "Bob" }, actions(kCal)))));
    expect(entryOf().allowFrom).toEqual([kOwner, kBob]);
    expect(entryOf().toolsBySender).toEqual({ ["id:" + kOwner]: {}, ["id:" + kBob]: {}, "*": kDenied });
    expect(rowOf(groups)).toMatchObject({ mode: "trusted", trusted: [{ ...actions(kBob), label: "Bob" }] });
    await save(make(), trusted(actions(kBob), actions(kCal)));
    expect(entryOf().allowFrom).toEqual([kOwner, kBob, kCal]);
  });

  it("swaps Actions between two people by leaving both on Conversation", async () => {
    await save(make(), trusted(actions(kAnn), talks(kBob)));
    expectPartly(await fail(save(make(offline), trusted(talks(kAnn), actions(kBob)))));
    expect(rowOf(make())).toMatchObject({ mode: "trusted", trusted: [talks(kAnn), talks(kBob)] });
  });

  it("uses the stricter mode in both directions", async () => {
    await save(make(), approved(actions(kAnn)));
    expectPartly(await fail(save(make(offline), trusted(actions(kBob)))));
    expect(rowOf(make())).toMatchObject({ mode: "trusted", trusted: [talks(kBob)] });

    await save(make(), trusted(actions(kAnn), actions(kBob)));
    expectPartly(await fail(save(make(offline), approved(actions(kBob)))));
    expect(rowOf(make())).toMatchObject({ mode: "trusted", trusted: [talks(kAnn), actions(kBob)] });

    await save(make(), approved(actions(kAnn), actions(kBob)));
    expectPartly(await fail(save(make(offline), approved(actions(kBob), actions(kCal)))));
    expect(rowOf(make())).toMatchObject({ mode: "approved", trusted: [actions(kBob)] });
  });

  it("keeps topic overrides, minus the removed person", async () => {
    await save(make(), trusted(talks(kAnn), talks(kBob)));
    editEntry((entry) => {
      entry.topics = { 5: { allowFrom: [kAnn], systemPrompt: "keep" }, 6: { groupPolicy: "open" }, 7: { enabled: false }, 8: { requireMention: false } };
    });
    expectPartly(await fail(save(make(offline), { ...trusted(talks(kBob)), normalizeTopics: true })));
    expect(entryOf().allowFrom).toEqual([kOwner, kBob]);
    expect(entryOf().topics).toEqual({
      5: { groupPolicy: "allowlist", allowFrom: [kOwner], systemPrompt: "keep" },
      6: { groupPolicy: "allowlist", allowFrom: [kOwner, kBob] },
      7: { enabled: false },
      8: { requireMention: false },
    });
  });

  it("keeps a person heard only in one topic heard there, and nowhere else", async () => {
    await save(make(), trusted(talks(kAnn), talks(kBob)));
    editEntry((entry) => {
      entry.topics = { 5: { allowFrom: ["tg:" + kCal] } };
    });
    expectPartly(await fail(save(make(offline), { ...trusted(talks(kBob), talks(kCal)), normalizeTopics: true })));
    expect(entryOf().allowFrom).toEqual([kOwner, kBob]);
    expect(entryOf().topics).toEqual({ 5: { groupPolicy: "allowlist", allowFrom: [kOwner, kCal] } });
  });

  it("keeps who a topic hears through the account's list or a wildcard", async () => {
    await save(make(), approved());
    const cfg = readConfig();
    cfg.channels.telegram.groupAllowFrom = [kOwner, kBob];
    cfg.channels.telegram.groups[kGroup].topics = { 5: { groupPolicy: "allowlist" } };
    fs.writeFileSync(kConfigPath, JSON.stringify(cfg));
    await save(make(offline), { ...trusted(talks(kBob)), normalizeTopics: true });
    expect(entryOf()).toMatchObject({ allowFrom: [kOwner, kBob], topics: { 5: {} } });

    writeConfig();
    fs.rmSync(kStatePath);
    await save(make(), trusted(actions(kAnn)));
    editEntry((entry) => {
      entry.topics = { 5: { allowFrom: ["*"] } };
    });
    expectPartly(await fail(save(make(offline), { ...approved(), normalizeTopics: true })));
    expect(entryOf().topics[5].allowFrom).toContain("*");
  });

  it("says the undo is incomplete, and keeps the row readable, when openclaw.json cannot be written again", async () => {
    await save(make(), trusted(talks(kAnn), talks(kBob)));
    let writes = 0;
    const fsModule = new Proxy(fs, {
      get(target, prop) {
        if (prop === "renameSync") {
          return (from, to) => {
            if (String(to) === kConfigPath && (writes += 1) === 2) throw Object.assign(new Error("EIO"), { code: "EIO" });
            return target.renameSync(from, to);
          };
        }
        const value = target[prop];
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const error = await fail(save(make({ ...offline, fsModule }), trusted(talks(kBob), talks(kCal))));
    expect(error).toMatchObject({ code: "activation_undo_incomplete", sideEffects: "partial" });
    expect(rowOf(make())).toMatchObject({ mode: "trusted", trusted: [talks(kBob), talks(kCal)] });
    await save(make(offline), trusted(talks(kBob)));
    expect(entryOf().allowFrom).toEqual([kOwner, kBob]);
  });

  it("keeps the guard's block when a Custom rule is replaced, so a gateway still holding Custom hears nobody", async () => {
    const custom = { groupPolicy: "allowlist", allowFrom: [kOwner, kAnn, kBob] };
    const cfg = readConfig();
    cfg.channels.telegram.groups[kGroup] = custom;
    fs.writeFileSync(kConfigPath, JSON.stringify(cfg));
    fs.mkdirSync(path.dirname(kStatePath), { recursive: true });
    fs.writeFileSync(kStatePath, JSON.stringify({ version: 1, groups: { [kGroup]: { pendingBlockAt: "2026-12-22T00:00:00.000Z" } } }));
    const host = makeHost();
    const groups = make({ ...offline, hostConsent: host.hook });
    expectPartly(await fail(save(groups, { ...trusted(talks(kBob)), convert: true })));
    expect(isBlockedGroupRecord(readRules().groups[kGroup])).toBe(true);
    expect(entryOf().allowFrom).toEqual([kOwner, kBob]);
    expect(rowOf(groups)).toMatchObject({ mode: "trusted", trusted: [talks(kBob)] });
    expect(host.people()).toEqual([]);

    const { groups: _groups, ...account } = cfg.channels.telegram;
    cfg.channels.telegram = { ...account, accounts: { "bot-a": { ...account, groups: { [kGroup]: custom } }, "bot-b": { ...account, groups: {} } } };
    fs.writeFileSync(kConfigPath, JSON.stringify(cfg));
    fs.rmSync(kStatePath);
    await save(make(), { mode: "blocked" }, "bot-b");
    expectPartly(await fail(save(make(offline), { ...trusted(talks(kBob)), convert: true }, "bot-a")));
    expect(readRules().groups[kGroup].mode).toBe("blocked");
    expect(readRules().groups[kGroup].accounts["bot-a"]).toMatchObject({ mode: "trusted", trusted: [talks(kBob)] });
    expect(readConfig().channels.telegram.accounts["bot-a"].groups[kGroup].allowFrom).toEqual([kOwner, kBob]);
  });

  it("does not lift another bot account's block", async () => {
    const cfg = readConfig();
    const { groups: _groups, ...account } = cfg.channels.telegram;
    cfg.channels.telegram = { ...account, accounts: { "bot-a": { ...account, groups: {} }, "bot-b": { ...account, groups: {} } } };
    fs.writeFileSync(kConfigPath, JSON.stringify(cfg));
    await save(make(), trusted(talks(kAnn), talks(kBob)), "bot-a");
    await save(make(), { mode: "blocked" }, "bot-b");
    expect(readRules().groups[kGroup].mode).toBe("blocked");
    expectPartly(await fail(save(make(offline), trusted(talks(kBob)), "bot-a")));
    expect(readRules().groups[kGroup].mode).toBe("blocked");
    expect(rowOf(make(), "bot-a")).toMatchObject({ mode: "trusted", trusted: [talks(kBob)] });
    expect(readConfig().channels.telegram.accounts["bot-a"].groups[kGroup].allowFrom).toEqual([kOwner, kBob]);
  });

  it("leaves the host with only the people in both lists", async () => {
    const host = makeHost();
    await save(make({ hostConsent: host.hook }), trusted(talks(kAnn), talks(kBob)));
    const groups = make({ ...offline, hostConsent: host.hook });
    expectPartly(await fail(save(groups, trusted(talks(kBob), talks(kCal)))));
    expect(host.people()).toEqual([kBob]);
    expect(rowOf(groups).downstream).toMatchObject({ state: "granted", people: [kBob] });
  });

  it("never grants host consent back when a Trusted group could not become Approved", async () => {
    const host = makeHost();
    await save(make({ hostConsent: host.hook }), trusted(talks(kAnn)));
    const before = readConfig();
    const groups = make({ ...offline, hostConsent: host.hook });
    expectPartly(await fail(save(groups, approved())));
    expect(readConfig()).toEqual(before);
    expect(host.people()).toEqual([]);
    expect(rowOf(groups)).toMatchObject({ mode: "trusted", trusted: [talks(kAnn)], downstream: { state: "not_connected", authorized: false } });
  });

  it("takes back a first host grant when an Approved group could not become Trusted", async () => {
    const host = makeHost();
    await save(make({ hostConsent: host.hook }), approved());
    const groups = make({ ...offline, hostConsent: host.hook });
    expectPartly(await fail(save(groups, trusted(talks(kAnn)))));
    expect(host.people()).toEqual([]);
    expect(rowOf(groups)).toMatchObject({ mode: "trusted", trusted: [talks(kAnn)], downstream: { state: "not_connected" } });
  });

  it("records what the host still holds when it refuses the undo, so the next save corrects it", async () => {
    const host = makeHost();
    await save(make({ hostConsent: host.hook }), trusted(talks(kAnn), talks(kBob)));
    const groups = make({ ...offline, hostConsent: host.hook });
    host.refuseWhen((envelope) => !envelope.people.some((person) => person.id === kCal));
    const error = await fail(save(groups, trusted(talks(kBob), talks(kCal))));
    expect(error).toMatchObject({ code: "activation_undo_incomplete", sideEffects: "partial" });
    expect(entryOf().allowFrom).toEqual([kOwner, kBob]);
    expect(rowOf(groups).downstream.state).toBe("not_connected");
    host.refuseWhen(null);
    await save(groups, { mode: "silent" });
    expect(host.people()).toEqual([]);
  });
});

const brokenRulesFs = () => {
  let failing = true;
  return new Proxy(fs, {
    get(target, prop) {
      if (prop === "renameSync") {
        return (from, to) => {
          if (failing && String(to) === kStatePath) {
            failing = false;
            throw Object.assign(new Error("EIO synthetic rules write failure"), { code: "EIO" });
          }
          return target.renameSync(from, to);
        };
      }
      const value = target[prop];
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
};

describe("a save whose rules file write fails after openclaw.json was written", () => {
  it.each([
    ["removing a person", trusted(talks(kBob)), [kOwner, kBob]],
    ["Silent", { mode: "silent" }, undefined],
  ])("does not put access back after %s", async (_name, body, allowFrom) => {
    await save(make(), trusted(actions(kAnn), talks(kBob)));
    const error = await fail(save(make({ fsModule: brokenRulesFs() }), body));
    expect(error).toMatchObject({ code: "internal_error", sideEffects: "partial" });
    expect(entryOf().allowFrom).toEqual(allowFrom);
    expect(entryOf().enabled).toBe(body.mode !== "silent");
  });

  it("leaves a mixed change with the removal only", async () => {
    const host = makeHost();
    await save(make({ hostConsent: host.hook }), trusted(actions(kAnn), talks(kBob)));
    const groups = make({ fsModule: brokenRulesFs(), hostConsent: host.hook });
    expect(await fail(save(groups, trusted(talks(kBob), talks(kCal))))).toMatchObject({ code: "internal_error", sideEffects: "partial" });
    expect(entryOf().allowFrom).toEqual([kOwner, kBob]);
    expect(host.people()).toEqual([kBob]);
    expect(rowOf(groups)).toMatchObject({ mode: "trusted", trusted: [talks(kBob)], downstream: { state: "granted", people: [kBob] } });
  });
});

it("never puts a person back on the host's list when retrying their removal fails", async () => {
  const host = makeHost();
  await save(make({ hostConsent: host.hook }), trusted(talks(kAnn), talks(kBob)));
  host.refuseWhen((envelope) => !envelope.people.some((person) => person.id === kCal));
  await fail(save(make({ ...offline, hostConsent: host.hook }), trusted(talks(kBob), talks(kCal))));
  host.refuseWhen(null);
  expect(host.people()).toEqual([kBob, kCal]);
  const error = await fail(save(make({ fsModule: brokenRulesFs(), hostConsent: host.hook }), trusted(talks(kBob))));
  expect(error).toMatchObject({ code: "internal_error", sideEffects: "partial" });
  expect(host.people()).toEqual([kBob]);
});

it("answers the page with 200 for a removal and a problem body for a mixed change", async () => {
  await save(make(), trusted(actions(kAnn), talks(kBob)));
  const app = express();
  app.use(express.json());
  const groups = make(offline);
  registerTelegramGroupRoutes({ app, telegramGroups: groups });
  const put = (body) => request(app).put("/api/telegram/groups/" + kGroup + "/policy").set("If-Match", rowOf(groups).revision).send(body);

  const removed = await put(trusted(actions(kAnn)));
  expect(removed.status).toBe(200);
  expect(removed.body.activation).toMatchObject({ state: "failed", verified: false });

  const mixed = await put(trusted(talks(kAnn), talks(kCal)));
  expect(mixed.status).toBe(502);
  expect(mixed.body).toMatchObject({ code: "activation_partly_saved", sideEffects: "partial" });
  expect(mixed.body.fix).toMatch(/Nobody was given new access.*next time the gateway starts/);
});
