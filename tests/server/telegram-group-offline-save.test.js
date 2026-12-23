const fs = require("fs");
const os = require("os");
const path = require("path");
const express = require("express");
const request = require("supertest");

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "alphaclaw-tg-offline-save-"));
process.env.ALPHACLAW_ROOT_DIR = tmpRoot;

const { OPENCLAW_DIR, kRootDir } = require("../../lib/server/constants");
const { createTelegramGroups, isBlockedGroupRecord } = require("../../lib/server/telegram-groups");
const { kRuntimeStateMethod, summarizeRuntimeTelegramGroups } = require("../../lib/plugin/group-guard");
const { createTelegramJoinWatch } = require("../../lib/server/telegram-join-watch");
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

// What the gateway's own group-guard plugin answers when OpenClaw runs
// openclaw.json, except for the rules in `loaded` (by bot account).
const guardAnswer = (params, loaded = {}, edit = () => {}) => {
  const cfg = readConfig();
  for (const [accountId, entry] of Object.entries(loaded)) {
    const container = cfg.channels.telegram.accounts?.[accountId] || cfg.channels.telegram;
    if (entry) container.groups = { ...container.groups, [kGroup]: entry };
    else delete container.groups?.[kGroup];
  }
  edit(cfg);
  return summarizeRuntimeTelegramGroups(cfg, params?.accountId);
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

  it("does not take a bot account's own * as access when the shared list is stricter", async () => {
    const cfg = readConfig();
    const { groups: _groups, ...account } = cfg.channels.telegram;
    cfg.channels.telegram = { ...account, allowFrom: [kOwner, kAnn], accounts: { "bot-a": { ...account, allowFrom: ["*"], groups: {} } } };
    fs.writeFileSync(kConfigPath, JSON.stringify(cfg));
    await save(make(), approved(), "bot-a");
    const edited = readConfig();
    edited.channels.telegram.accounts["bot-a"].groups[kGroup].topics = { 5: { groupPolicy: "allowlist" } };
    fs.writeFileSync(kConfigPath, JSON.stringify(edited));
    expectPartly(await fail(save(make(offline), { ...trusted(talks(kAnn), talks(kBob)), normalizeTopics: true }, "bot-a")));
    expect(readConfig().channels.telegram.accounts["bot-a"].groups[kGroup].topics[5].allowFrom).toEqual([kOwner, kAnn]);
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
    expect(error.message).toMatch(/could not finish undoing the new access/);
    expect(error.message).not.toMatch(/Only the removed access was saved/);
    expect(rowOf(make())).toMatchObject({ mode: "trusted", trusted: [talks(kBob), talks(kCal)] });
    await save(make(offline), trusted(talks(kBob)));
    expect(entryOf().allowFrom).toEqual([kOwner, kBob]);
  });

  it("keeps the saved record matching openclaw.json when openclaw.json cannot be written again", async () => {
    await save(make(), trusted(talks(kAnn), talks(kBob)));
    let configWrites = 0;
    const fsModule = failWrites((to) => to === kConfigPath && (configWrites += 1) === 2);
    await fail(save(make({ ...offline, fsModule }), trusted(talks(kBob), talks(kCal))));
    expect(configWrites).toBe(2);
    expect(entryOf().allowFrom).toEqual([kOwner, kBob, kCal]);
    expect(rowOf(make())).toMatchObject({ mode: "trusted", trusted: [talks(kBob), talks(kCal)] });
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

describe("every old rule replaced by every new rule, while OpenClaw has not loaded the new one", () => {
  const kAccount = "bot-a";
  const kPeople = [kAnn, kBob, kCal, "55004"];
  const kOldRules = {
    Custom: { groupPolicy: "allowlist", allowFrom: [kOwner, kAnn, kBob] },
    Approved: approved(actions(kAnn)),
    Trusted: trusted(actions(kAnn), talks(kBob)),
    Silent: { mode: "silent" },
    Blocked: { mode: "blocked" },
  };
  const kNewRules = {
    Approved: approved(actions(kBob)),
    Trusted: trusted(talks(kBob), actions(kCal)),
    Silent: { mode: "silent" },
    Blocked: { mode: "blocked" },
  };
  const kOpenRule = { groupPolicy: "open" };
  const reach = (entry, id) => {
    if (!entry || entry.enabled === false) return 0;
    if (entry.groupPolicy !== "open" && !entry.allowFrom?.includes(id)) return 0;
    const tools = entry.toolsBySender?.["id:" + id] ?? entry.toolsBySender?.["*"];
    return tools?.deny?.includes("*") ? 1 : 2;
  };
  const diskEntry = (accountId = kAccount) => readConfig().channels.telegram.accounts[accountId].groups[kGroup];
  const guardBlocks = () => fs.existsSync(kStatePath) && isBlockedGroupRecord(readRules().groups[kGroup]);
  const reached = (entry) => Object.fromEntries(kPeople.map((id) => [id, guardBlocks() ? 0 : reach(entry, id)]));

  const seed = async (oldRule, block) => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    writeConfig();
    const cfg = readConfig();
    const { groups: _groups, ...account } = cfg.channels.telegram;
    cfg.channels.telegram = { ...account, accounts: { [kAccount]: { ...account, groups: {} }, "bot-b": { ...account, groups: {} } } };
    if (oldRule === "Custom") cfg.channels.telegram.accounts[kAccount].groups[kGroup] = kOldRules.Custom;
    fs.writeFileSync(kConfigPath, JSON.stringify(cfg));
    if (oldRule !== "Custom") await save(make(), kOldRules[oldRule], kAccount);
    if (block === "another bot") await save(make(), { mode: "blocked" }, "bot-b");
    if (block === "unfinished") {
      const rules = fs.existsSync(kStatePath) ? readRules() : { version: 1, groups: {} };
      rules.groups[kGroup] = { ...rules.groups[kGroup], pendingBlockAt: "2026-12-22T00:00:00.000Z" };
      fs.mkdirSync(path.dirname(kStatePath), { recursive: true });
      fs.writeFileSync(kStatePath, JSON.stringify(rules));
    }
  };
  const gateway = (kind) => {
    const state = { kind, loaded: null };
    state.rpc = async (method, params) => {
      if (state.kind === "stopped") throw new Error("gateway socket closed");
      if (method !== kRuntimeStateMethod) return {};
      return guardAnswer(params, state.kind === "current" ? {} : { [kAccount]: state.loaded }, (cfg) => {
        if (state.kind === "reload off") cfg.gateway = { reload: { mode: "off" } };
      });
    };
    return state;
  };

  const cases = [];
  for (const oldRule of Object.keys(kOldRules)) {
    for (const block of ["none", "another bot", "unfinished"]) {
      for (const kind of ["stopped", "reload off", "still loading", "current"]) cases.push([oldRule, block, kind]);
    }
  }
  it.each(cases)("old rule %s, guard block %s, gateway %s: nobody unchosen is heard or can act", async (oldRule, block, kind) => {
    for (const [newRule, body] of Object.entries(kNewRules)) {
      for (const runsOpenRule of [false, true]) {
        await seed(oldRule, block);
        const at = [oldRule, block, kind, newRule, runsOpenRule].join(" / ");
        const oldEntry = diskEntry();
        const live = gateway(kind);
        live.loaded = runsOpenRule ? kOpenRule : oldEntry;
        const liveBefore = reached(live.loaded);
        const startBefore = reached(oldEntry);
        const groups = make({ readGatewayRpc: live.rpc });
        const result = await save(groups, { ...body, convert: true }, kAccount).then(
          () => "saved",
          (error) => error.code,
        );
        expect(["saved", "activation_failed", "activation_partly_saved"], at).toContain(result);
        const chosen = Object.fromEntries(
          kPeople.map((id) => [id, body.mode === "approved" ? (id === kBob ? 2 : 1) : body.mode === "trusted" ? { [kBob]: 1, [kCal]: 2 }[id] || 0 : 0]),
        );

        const liveAfter = reached(kind === "current" ? diskEntry() : live.loaded);
        if (kind === "current") expect(liveAfter, at).toEqual(chosen);
        else for (const id of kPeople) expect(liveAfter[id], at + " / running now / " + id).toBeLessThanOrEqual(liveBefore[id]);

        live.kind = "current";
        await groups.releaseActivatedBlocks();
        const startAfter = reached(diskEntry());
        if (result === "saved") expect(startAfter, at + " / next start").toEqual(chosen);
        for (const id of kPeople) {
          if (result === "saved") continue;
          expect(startAfter[id], at + " / next start / " + id).toBeLessThanOrEqual(startBefore[id]);
          if (result === "activation_partly_saved") expect(startAfter[id], at + " / kept removal / " + id).toBeLessThanOrEqual(chosen[id]);
          else expect(startBefore[id], at + " / nothing to remove / " + id).toBeLessThanOrEqual(chosen[id]);
        }
      }
    }
  });
});

it("keeps a block until the join watcher sees OpenClaw running the saved rule, and does not leave the group meanwhile", async () => {
  await save(make(), { mode: "blocked" });
  let loaded = { groupPolicy: "open" };
  const left = [];
  const groups = make({
    telegramApi: { leaveChat: async (id) => left.push(id) },
    readGatewayRpc: async (method, params) =>
      method === kRuntimeStateMethod ? guardAnswer(params, { default: loaded }) : {},
  });
  const result = await save(groups, trusted(talks(kAnn)));
  expect(result.activation.state).toBe("pending_activation");
  expect(isBlockedGroupRecord(readRules().groups[kGroup])).toBe(true);
  expect(rowOf(groups)).toMatchObject({ mode: "trusted", blockHeldForAccount: "default" });

  const logFile = path.join(tmpRoot, "gateway.log");
  const cfg = readConfig();
  fs.writeFileSync(kConfigPath, JSON.stringify({ ...cfg, logging: { file: logFile } }));
  const join = { channel: "telegram", accountId: "default", conversationId: kGroup, kind: "skipped", reason: "room-not-allowed" };
  fs.writeFileSync(logFile, JSON.stringify({ 0: "channel room join introduction settled", 1: join, time: "2026-12-22T09:00:00.000Z" }) + "\n");

  const watch = createTelegramJoinWatch({ openclawDir: OPENCLAW_DIR, rootDir: kRootDir, groups, notify: async () => {}, log: () => {} });
  expect((await watch.tick()).outcomes).toEqual([{ groupId: kGroup, action: "recorded" }]);
  expect(isBlockedGroupRecord(readRules().groups[kGroup])).toBe(true);
  loaded = entryOf();
  await watch.tick();
  expect(isBlockedGroupRecord(readRules().groups[kGroup])).toBe(false);
  expect(rowOf(groups)).toMatchObject({ mode: "trusted", trusted: [talks(kAnn)], pendingBlockAt: null, blockHeldForAccount: null });
  expect(left).toEqual([]);
});

it("keeps a block while OpenClaw still runs another bot account's older rule", async () => {
  const cfg = readConfig();
  const { groups: _groups, ...account } = cfg.channels.telegram;
  cfg.channels.telegram = { ...account, accounts: { "bot-a": { ...account, groups: {} }, "bot-b": { ...account, groups: {} } } };
  fs.writeFileSync(kConfigPath, JSON.stringify(cfg));
  await save(make(), trusted(talks(kAnn)), "bot-a");
  await save(make(), { mode: "blocked" }, "bot-b");
  const onDisk = (accountId) => readConfig().channels.telegram.accounts[accountId].groups[kGroup];
  const loaded = { "bot-b": { groupPolicy: "open" } };
  const groups = make({
    readGatewayRpc: async (method, params) =>
      method === kRuntimeStateMethod ? guardAnswer(params, loaded) : {},
  });
  const result = await save(groups, trusted({ ...talks(kAnn), label: "Ann" }), "bot-a");
  expect(result.activation.state).toBe("verified_active");
  await groups.releaseActivatedBlocks();
  expect(isBlockedGroupRecord(readRules().groups[kGroup])).toBe(true);
  delete loaded["bot-b"];
  await groups.releaseActivatedBlocks();
  expect(isBlockedGroupRecord(readRules().groups[kGroup])).toBe(false);
});

it("does not lift a newer block with a check that started before it", async () => {
  const cfg = readConfig();
  const { groups: _groups, ...account } = cfg.channels.telegram;
  cfg.channels.telegram = { ...account, accounts: { "bot-a": { ...account, groups: {} }, "bot-b": { ...account, groups: {} } } };
  fs.writeFileSync(kConfigPath, JSON.stringify(cfg));
  const onDisk = (accountId) => readConfig().channels.telegram.accounts[accountId].groups[kGroup];
  await save(make(), approved(), "bot-b");
  const liveB = onDisk("bot-b");
  await save(make(), { mode: "blocked" }, "bot-a");
  let holdProbe = null;
  let reachable = false;
  const groups = make({
    readGatewayRpc: async (method, params) => {
      if (!reachable) throw new Error("gateway socket closed");
      if (method !== kRuntimeStateMethod) return {};
      const answer = guardAnswer(params, { "bot-b": liveB });
      if (holdProbe) await holdProbe;
      return answer;
    },
  });
  const rules = readRules();
  await save(make(), trusted(talks(kAnn)), "bot-a");
  const held = readRules();
  held.groups[kGroup] = { ...held.groups[kGroup], pendingBlockAt: rules.groups[kGroup].blockedAt, blockHeldForAccount: "bot-a" };
  fs.writeFileSync(kStatePath, JSON.stringify(held));

  reachable = true;
  let answerNow;
  holdProbe = new Promise((resolve) => {
    answerNow = resolve;
  });
  const olderCheck = groups.listWithActivation({ accountId: "bot-a" });
  await new Promise((resolve) => setImmediate(resolve));
  holdProbe = null;
  await save(groups, trusted(talks(kAnn)), "bot-b");
  expect(readRules().groups[kGroup].blockHeldForAccount).toBe("bot-b");
  answerNow();
  await olderCheck;
  expect(isBlockedGroupRecord(readRules().groups[kGroup])).toBe(true);
});

it("does not lift a newer block of the same bot account with a check that started before it", async () => {
  let live = null;
  let holdProbe = null;
  const groups = make({
    readGatewayRpc: async (method, params) => {
      if (method !== kRuntimeStateMethod) return {};
      const answer = guardAnswer(params, live ? { default: live } : {});
      if (holdProbe) await holdProbe;
      return answer;
    },
  });
  await save(make(), { mode: "blocked" });
  live = { groupPolicy: "open" };
  await save(groups, { mode: "silent" });
  expect(readRules().groups[kGroup].blockHeldForAccount).toBe("default");
  live = null;
  let answerNow;
  holdProbe = new Promise((resolve) => {
    answerNow = resolve;
  });
  const olderCheck = groups.listWithActivation();
  await new Promise((resolve) => setImmediate(resolve));
  holdProbe = null;
  await save(groups, approved());
  live = entryOf();
  await save(groups, { mode: "blocked" });
  await save(groups, { mode: "silent" });
  answerNow();
  await olderCheck;
  expect(live.groupPolicy).toBe("open");
  expect(isBlockedGroupRecord(readRules().groups[kGroup])).toBe(true);
});

it("does not lift a newer block of the same bot account when the server clock gives both the same time", async () => {
  let live = null;
  let holdProbe = null;
  const now = () => Date.parse("2026-12-22T00:00:00.000Z");
  const groups = make({
    now,
    readGatewayRpc: async (method, params) => {
      if (method !== kRuntimeStateMethod) return {};
      const answer = guardAnswer(params, live ? { default: live } : {});
      if (holdProbe) await holdProbe;
      return answer;
    },
  });
  await save(make({ now }), { mode: "blocked" });
  live = { groupPolicy: "open" };
  await save(groups, { mode: "silent" });
  expect(readRules().groups[kGroup].blockHeldForAccount).toBe("default");
  live = null;
  let answerNow;
  holdProbe = new Promise((resolve) => {
    answerNow = resolve;
  });
  const olderCheck = groups.listWithActivation();
  await new Promise((resolve) => setImmediate(resolve));
  holdProbe = null;
  await save(groups, approved());
  live = entryOf();
  await save(groups, { mode: "blocked" });
  await save(groups, { mode: "silent" });
  answerNow();
  await olderCheck;
  expect(live.groupPolicy).toBe("open");
  expect(isBlockedGroupRecord(readRules().groups[kGroup])).toBe(true);
});

it.each([
  ["after OpenClaw loaded it", {}],
  ["because the rules file could not be written", { fsModule: "broken rules" }],
])("does not lift a block with a check that started before a save that was rolled back %s", async (_name, options) => {
  let live = null;
  let stalled = false;
  let holdProbe = null;
  let brokenWrites = false;
  const fsModule = new Proxy(fs, {
    get(target, prop) {
      const value = target[prop];
      if (prop !== "renameSync") return typeof value === "function" ? value.bind(target) : value;
      return (from, to) => {
        if (String(to) === kConfigPath && live === null && brokenWrites) live = JSON.parse(fs.readFileSync(from, "utf8")).channels.telegram.groups[kGroup];
        if (String(to) === kStatePath && brokenWrites) {
          brokenWrites = false;
          throw Object.assign(new Error("EIO"), { code: "EIO" });
        }
        return target.renameSync(from, to);
      };
    },
  });
  const groups = make({
    fsModule,
    readGatewayRpc: async (method, params) => {
      if (stalled) {
        live = entryOf();
        throw new Error("gateway socket closed");
      }
      if (method !== kRuntimeStateMethod) return {};
      const answer = guardAnswer(params, live ? { default: live } : {});
      if (holdProbe) await holdProbe;
      return answer;
    },
  });
  await save(make(), { mode: "blocked" });
  live = { groupPolicy: "open" };
  await save(groups, { mode: "silent" });
  expect(readRules().groups[kGroup].blockHeldForAccount).toBe("default");
  live = null;
  let answerNow;
  holdProbe = new Promise((resolve) => {
    answerNow = resolve;
  });
  const olderCheck = groups.listWithActivation();
  await new Promise((resolve) => setImmediate(resolve));
  holdProbe = null;
  if (options.fsModule) brokenWrites = true;
  else stalled = true;
  await fail(save(groups, approved()));
  stalled = false;
  expect(entryOf()).toEqual({ enabled: false });
  expect(live.groupPolicy).toBe("open");
  answerNow();
  await olderCheck;
  expect(isBlockedGroupRecord(readRules().groups[kGroup])).toBe(true);
  live = null;
  await groups.releaseActivatedBlocks();
  expect(isBlockedGroupRecord(readRules().groups[kGroup])).toBe(false);
});

describe("a block is not lifted by a check when openclaw.json is changed outside the Groups page meanwhile", () => {
  const kOpen = { groupPolicy: "open" };
  const editFile = (edit) => {
    const cfg = readConfig();
    edit(cfg.channels.telegram);
    fs.writeFileSync(kConfigPath, JSON.stringify(cfg));
  };
  const replaceFile = (edit) => {
    const cfg = readConfig();
    edit(cfg.channels.telegram);
    fs.writeFileSync(kConfigPath + ".new", JSON.stringify(cfg));
    fs.renameSync(kConfigPath + ".new", kConfigPath);
  };
  // Each change returns what OpenClaw may be running once it has loaded it.
  const kOutsideChanges = {
    "the Telegram reset removes the groups": () => editFile((telegram) => delete telegram.groups),
    "the group's rule is removed and groups[\"*\"] is open": () => editFile((telegram) => (telegram.groups = { "*": kOpen })),
    "the group's rule is opened": () => editFile((telegram) => (telegram.groups[kGroup] = kOpen)),
    "the group's rule is opened and put back": () => {
      const text = fs.readFileSync(kConfigPath);
      editFile((telegram) => (telegram.groups[kGroup] = kOpen));
      fs.writeFileSync(kConfigPath, text);
      return kOpen;
    },
    "the file is replaced and put back": () => {
      const text = fs.readFileSync(kConfigPath);
      replaceFile((telegram) => (telegram.groups[kGroup] = kOpen));
      fs.writeFileSync(kConfigPath + ".old", text);
      fs.renameSync(kConfigPath + ".old", kConfigPath);
      return kOpen;
    },
    "the file is removed": () => fs.unlinkSync(kConfigPath),
  };
  const gateway = () => {
    const state = { live: null, whileAnswering: null };
    state.rpc = async (method, params) => {
      if (method !== kRuntimeStateMethod) return {};
      const answer = guardAnswer(params, state.live ? { default: state.live } : {});
      const change = state.whileAnswering;
      state.whileAnswering = null;
      if (change) state.live = change() || null;
      return answer;
    };
    return state;
  };
  const holdSilent = async (state, groups) => {
    await save(make(), { mode: "blocked" });
    state.live = kOpen;
    await save(groups, { mode: "silent" });
    state.live = null;
    expect(readRules().groups[kGroup].blockHeldForAccount).toBe("default");
  };

  it.each(Object.entries(kOutsideChanges))("a background check, while %s", async (_name, change) => {
    const state = gateway();
    const groups = make({ readGatewayRpc: state.rpc });
    await holdSilent(state, groups);
    const text = fs.readFileSync(kConfigPath);
    state.whileAnswering = change;
    await groups.releaseActivatedBlocks();
    expect(guarded()).toBe(true);
    fs.writeFileSync(kConfigPath, text);
    state.live = null;
    await groups.releaseActivatedBlocks();
    expect(guarded()).toBe(false);
  });

  it.each(Object.entries(kOutsideChanges).filter(([name]) => name !== "the file is removed"))("the save's own check, while %s", async (_name, change) => {
    const state = gateway();
    const groups = make({ readGatewayRpc: state.rpc });
    await save(make(), { mode: "blocked" });
    state.whileAnswering = change;
    await save(groups, { mode: "silent" });
    expect(guarded()).toBe(true);
  });

  it("still lifts it when nothing changed", async () => {
    const state = gateway();
    const groups = make({ readGatewayRpc: state.rpc });
    await holdSilent(state, groups);
    await groups.releaseActivatedBlocks();
    expect(guarded()).toBe(false);
  });
});

const failWrites = (shouldFail) =>
  new Proxy(fs, {
    get(target, prop) {
      const value = target[prop];
      if (prop !== "renameSync") return typeof value === "function" ? value.bind(target) : value;
      return (from, to) => {
        if (shouldFail(String(to))) throw Object.assign(new Error("EIO"), { code: "EIO" });
        return target.renameSync(from, to);
      };
    },
  });
const editConfigGroup = (entry) => {
  const cfg = readConfig();
  cfg.channels.telegram.groups[kGroup] = entry;
  fs.writeFileSync(kConfigPath, JSON.stringify(cfg));
};
const guarded = () => isBlockedGroupRecord(readRules().groups[kGroup]);
const runningDisk = (state = { reachable: true }) => ({
  readGatewayRpc: async (method, params) => {
    if (!state.reachable) throw new Error("gateway socket closed");
    if (method !== kRuntimeStateMethod) return {};
    return guardAnswer(params);
  },
});
const useTwoBots = () => {
  const cfg = readConfig();
  const { groups: _groups, ...account } = cfg.channels.telegram;
  cfg.channels.telegram = { ...account, accounts: { "bot-a": { ...account, groups: {} }, "bot-b": { ...account, groups: {} } } };
  fs.writeFileSync(kConfigPath, JSON.stringify(cfg));
};
const failBlock = async (accountId = "default", extra = {}) => {
  const groups = make({ fsModule: failWrites((to) => to === kConfigPath) });
  const error = await fail(save(groups, { mode: "blocked", ...extra }, accountId));
  expect(error.sideEffects).toBe("partial");
  expect(guarded()).toBe(true);
};

describe("a block that was not fully saved", () => {
  it.each([
    ["an Approved group, gateway running", null, approved(), true],
    ["a Custom group, gateway stopped", { groupPolicy: "open" }, { ...approved(), convert: true }, false],
  ])("is not lifted by a page read before it: %s", async (_name, custom, body, reachable) => {
    const gatewayState = { reachable };
    const groups = make(runningDisk(gatewayState));
    if (custom) editConfigGroup(custom);
    else await save(make(), body);
    const before = groups.plan({ accountId: "default", groupId: kGroup, body }).revision;
    await failBlock("default", custom ? { convert: true } : {});

    const put = (ifMatch) => groups.setPolicy({ accountId: "default", groupId: kGroup, body, ifMatch });
    expect(await fail(put(before))).toMatchObject({ code: "revision_mismatch", status: 412 });
    gatewayState.reachable = true;
    await groups.releaseActivatedBlocks();
    expect(guarded()).toBe(true);

    await put(rowOf(groups).revision);
    expect(guarded()).toBe(false);
  });

  it.each([
    ["an Approved group, gateway running", null, approved(), true],
    ["a Custom group, gateway stopped", { groupPolicy: "open" }, { ...approved(), convert: true }, false],
  ])("still blocks the group after a save from a page read before it: %s", async (_name, custom, body, reachable) => {
    const gatewayState = { reachable };
    const groups = make(runningDisk(gatewayState));
    if (custom) editConfigGroup(custom);
    else await save(make(), body);
    const { revision } = groups.plan({ accountId: "default", groupId: kGroup, body });
    await failBlock("default", custom ? { convert: true } : {});

    await Promise.allSettled([groups.setPolicy({ accountId: "default", groupId: kGroup, body, ifMatch: revision })]);
    gatewayState.reachable = true;
    await groups.releaseActivatedBlocks();
    expect(guarded()).toBe(true);
  });

  it("can be finished from a page read before it", async () => {
    await save(make(), approved());
    const { revision } = rowOf(make());
    await failBlock();
    await make().setPolicy({ accountId: "default", groupId: kGroup, body: { mode: "blocked" }, ifMatch: revision });
    expect(entryOf().enabled).toBe(false);
    expect(readRules().groups[kGroup].pendingBlockAt).toBeUndefined();
  });

  it.each([["silent"], ["blocked"]])("stays until its own bot account finishes it when another one saves %s", async (mode) => {
    useTwoBots();
    await save(make(), approved(), "bot-a");
    await save(make(), approved(), "bot-b");
    await failBlock("bot-b");
    const groups = make(runningDisk());
    expect(rowOf(groups, "bot-a").warnings.map((warning) => warning.code)).toContain("block_unfinished_other_account");
    expect(rowOf(groups, "bot-a").pendingBlockAt).toBeNull();
    expect(rowOf(groups, "bot-b").pendingBlockAt).toEqual(expect.any(String));

    await save(groups, { mode }, "bot-a");
    await save(groups, approved(), "bot-a");
    await groups.releaseActivatedBlocks();
    expect(guarded()).toBe(true);
    expect(rowOf(groups, "bot-b").pendingBlockAt).toEqual(expect.any(String));

    await save(groups, { mode: "blocked" }, "bot-b");
    await save(groups, trusted(talks(kAnn)), "bot-a");
    expect(guarded()).toBe(false);
    expect(readConfig().channels.telegram.accounts["bot-b"].groups[kGroup].enabled).toBe(false);
  });

  it.each([["silent"], ["blocked"]])("still blocks the group for its own bot account after another one saves %s", async (mode) => {
    useTwoBots();
    await save(make(), approved(), "bot-a");
    await save(make(), approved(), "bot-b");
    await failBlock("bot-b");
    const groups = make(runningDisk());

    await save(groups, { mode }, "bot-a");
    await save(groups, approved(), "bot-a");
    await groups.releaseActivatedBlocks();
    expect(readConfig().channels.telegram.accounts["bot-b"].groups[kGroup].enabled).not.toBe(false);
    expect(guarded()).toBe(true);
  });
});

it.each([
  ["openclaw.json", (to) => to === kConfigPath],
  ["openclaw.json and the rules file", () => true],
])("keeps a block when a failed save could not be undone in %s", async (_name, breaks) => {
  useTwoBots();
  await save(make(), trusted(talks(kAnn)), "bot-a");
  await save(make(), { mode: "blocked" }, "bot-b");
  const gatewayState = { reachable: false };
  let configWrites = 0;
  let broken = false;
  const fsModule = failWrites((to) => {
    if (to === kConfigPath) configWrites += 1;
    broken ||= configWrites === 2;
    return broken && breaks(to);
  });
  const error = await fail(save(make({ ...runningDisk(gatewayState), fsModule }), trusted(actions(kBob)), "bot-a"));
  expect(error).toMatchObject({ code: "activation_undo_incomplete", sideEffects: "partial" });
  expect(readConfig().channels.telegram.accounts["bot-a"].groups[kGroup].allowFrom).toContain(kBob);

  gatewayState.reachable = true;
  const groups = make(runningDisk(gatewayState));
  await groups.releaseActivatedBlocks();
  expect(guarded()).toBe(true);
  await save(groups, trusted(talks(kAnn)), "bot-a");
  expect(guarded()).toBe(false);
});

it.each([
  ["disabled", { groupPolicy: "disabled" }],
  ["turned off", { enabled: false }],
])("opens no topic that topics[\"*\"] keeps %s after a partly saved change", async (_name, wildcard) => {
  await save(make(), trusted(talks(kAnn), talks(kBob)));
  editEntry((entry) => {
    entry.topics = { "*": wildcard, 5: { allowFrom: [kBob] } };
  });
  const before = entryOf().topics;
  const error = await fail(save(make(offline), { ...trusted(talks(kBob), talks(kCal)), normalizeTopics: true }));
  expect(error.code).toBe("activation_partly_saved");
  expect(entryOf().allowFrom).toEqual([kOwner, kBob]);
  const topic = { ...entryOf().topics["*"], ...entryOf().topics[5] };
  expect(topic.groupPolicy === "disabled" || topic.enabled === false).toBe(true);
  if (wildcard.groupPolicy) expect(entryOf().topics).toEqual(before);
});

it("keeps the people topics[\"*\"] lets a topic hear when a change is partly saved", async () => {
  await save(make(), trusted(talks(kAnn), talks(kBob)));
  editEntry((entry) => {
    entry.topics = { "*": { allowFrom: [kBob] }, 5: { groupPolicy: "allowlist" } };
  });
  await fail(save(make(offline), { ...trusted(talks(kBob), talks(kCal)), normalizeTopics: true }));
  expect(entryOf().topics[5].allowFrom).toEqual([kOwner, kBob]);
  expect(entryOf().topics["*"].allowFrom).toEqual([kOwner, kBob]);
});

it("leaves nobody on the host's list that no record names after Custom rules are replaced", async () => {
  const host = makeHost();
  editConfigGroup({ groupPolicy: "open" });
  await fail(save(make({ fsModule: brokenRulesFs(), hostConsent: host.hook }), { ...trusted(talks(kAnn)), convert: true }));
  expect(entryOf().allowFrom).toEqual([kOwner, kAnn]);
  expect(host.people()).toEqual([]);
  await save(make({ hostConsent: host.hook }), { ...trusted(talks(kAnn)), convert: true });
  expect(host.people()).toEqual([kAnn]);
  await save(make({ hostConsent: host.hook }), { mode: "silent" });
  expect(host.people()).toEqual([]);
});

it("tells the host about a person again after only the openclaw.json undo failed", async () => {
  const host = makeHost();
  await save(make({ hostConsent: host.hook }), trusted(talks(kAnn), talks(kBob)));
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
  await fail(save(make({ ...offline, fsModule, hostConsent: host.hook }), trusted(talks(kBob), talks(kCal))));
  expect(host.people()).toEqual([kBob]);
  expect(rowOf(make({ hostConsent: host.hook })).downstream.state).toBe("not_connected");
  await save(make({ hostConsent: host.hook }), trusted(talks(kBob), talks(kCal)));
  expect(host.people()).toEqual([kBob, kCal]);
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

describe("a block covers every bot, so it stays until OpenClaw runs the saved rules of all of them", () => {
  const kOpen = { groupPolicy: "open" };
  const kOwnerOnly = { groupPolicy: "allowlist", allowFrom: [kOwner] };
  // Each case: what openclaw.json says about the second bot, and the older
  // settings OpenClaw still runs for it.
  const kCases = {
    "its own rule for the group": [(t) => (t.accounts["bot-b"].groups = { [kGroup]: kOwnerOnly }), (t) => (t.accounts["bot-b"].groups = { [kGroup]: kOpen })],
    "the shared rule for the group": [
      (t) => {
        t.groups = { [kGroup]: kOwnerOnly };
        delete t.accounts["bot-b"].groups;
      },
      (t) => (t.groups = { [kGroup]: kOpen }),
    ],
    'its own groups["*"]': [(t) => (t.accounts["bot-b"].groups = { "*": kOwnerOnly }), (t) => (t.accounts["bot-b"].groups = { "*": kOpen })],
    'the shared groups["*"]': [
      (t) => {
        t.groups = { "*": kOwnerOnly };
        delete t.accounts["bot-b"].groups;
      },
      (t) => (t.groups = { "*": kOpen }),
    ],
    "a rule that is no longer in the file": [() => {}, (t) => (t.accounts["bot-b"].groups = { [kGroup]: kOpen })],
    "its own group policy": [(t) => (t.accounts["bot-b"].groupPolicy = "disabled"), (t) => (t.accounts["bot-b"].groupPolicy = "open")],
    "its own sender list": [() => {}, (t) => (t.accounts["bot-b"].groupAllowFrom = [kOwner, kBob])],
    "the shared sender list": [(t) => delete t.accounts["bot-b"].allowFrom, (t) => (t.allowFrom = [kOwner, kBob])],
    "an access group its sender list names": [
      (t, cfg) => {
        t.accounts["bot-b"].groupAllowFrom = ["accessGroup:team"];
        cfg.accessGroups = { team: { type: "message.senders", members: { telegram: [kOwner] } } };
      },
      (_t, cfg) => cfg.accessGroups.team.members.telegram.push(kBob),
    ],
    "who may run commands": [
      (_t, cfg) => (cfg.commands.allowFrom = { telegram: [kOwner] }),
      (_t, cfg) => cfg.commands.allowFrom.telegram.push(kBob),
    ],
    "who the owners are": [() => {}, (_t, cfg) => cfg.commands.ownerAllowFrom.push("telegram:" + kBob)],
    "a topic rule": [
      (t) => (t.accounts["bot-b"].groups = { [kGroup]: { ...kOwnerOnly, topics: { 5: { enabled: false } } } }),
      (t) => (t.accounts["bot-b"].groups = { [kGroup]: { ...kOwnerOnly, topics: { 5: kOpen } } }),
    ],
    "the default bot beside the named ones": [(t) => (t.groups = { [kGroup]: kOwnerOnly }), (t) => (t.groups = { [kGroup]: kOpen })],
    "a bot turned off in the file": [(t) => (t.accounts["bot-b"].enabled = false), (t) => delete t.accounts["bot-b"].enabled],
    "a bot removed from the file": [(t) => delete t.accounts["bot-b"], (t) => (t.accounts["bot-b"] = { groupPolicy: "open" })],
  };
  const start = async (saved) => {
    useTwoBots();
    const cfg = readConfig();
    saved(cfg.channels.telegram, cfg);
    fs.writeFileSync(kConfigPath, JSON.stringify(cfg));
    await save(make(), { mode: "blocked" }, "bot-a");
  };
  const gateway = (older = null) => {
    const state = { older, reachable: true, status: {} };
    state.rpc = async (method, params) => {
      if (!state.reachable) throw new Error("gateway socket closed");
      if (method === "channels.status") return state.status;
      return method === kRuntimeStateMethod ? guardAnswer(params, {}, (cfg) => state.older?.(cfg.channels.telegram, cfg)) : {};
    };
    return state;
  };

  for (const [name, [saved, older]] of Object.entries(kCases)) {
    it("the second bot runs an older version of " + name, async () => {
      await start(saved);
      const live = gateway(older);
      const groups = make({ readGatewayRpc: live.rpc });
      const result = await save(groups, { mode: "silent" }, "bot-a");
      expect(result.activation.state).toBe("verified_active");
      expect(guarded()).toBe(true);
      await groups.releaseActivatedBlocks();
      expect(guarded()).toBe(true);
      live.older = null;
      await groups.releaseActivatedBlocks();
      expect(guarded()).toBe(false);
    });
  }

  it("lifts at once when OpenClaw already runs all of them", async () => {
    await start(kCases["the shared rule for the group"][0]);
    await save(make({ readGatewayRpc: gateway().rpc }), { mode: "silent" }, "bot-a");
    expect(guarded()).toBe(false);
  });

  it.each(["Telegram channel paused for reload", "Telegram reload deferred"])("stays while the second bot reports: %s", async (message) => {
    await start(() => {});
    const live = gateway();
    live.status = { channelAccounts: { telegram: [{ accountId: "bot-b", statusIssues: [{ message }] }] } };
    const groups = make({ readGatewayRpc: live.rpc });
    await save(groups, { mode: "silent" }, "bot-a");
    expect(guarded()).toBe(true);
    live.status = {};
    await groups.releaseActivatedBlocks();
    expect(guarded()).toBe(false);
  });

  it("stays when the running group-guard is too old to answer for every bot", async () => {
    await start(() => {});
    const { rpc } = gateway();
    const groups = make({
      readGatewayRpc: async (method, params) => {
        const { accessHash: _accessHash, ...answer } = await rpc(method, params);
        return answer;
      },
    });
    await save(groups, { mode: "silent" }, "bot-a");
    await groups.releaseActivatedBlocks();
    expect(guarded()).toBe(true);
  });
});
