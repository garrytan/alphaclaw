const fs = require("fs");
const os = require("os");
const path = require("path");
const { pathToFileURL } = require("url");

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "alphaclaw-tg-offline-shapes-"));
process.env.ALPHACLAW_ROOT_DIR = tmpRoot;

const { OPENCLAW_DIR, kRootDir } = require("../../lib/server/constants");
const { createTelegramGroups } = require("../../lib/server/telegram-groups");
const { hashTelegramAccess } = require("../../lib/plugin/group-guard");

const kOwner = "11001";
const kAnn = "22001";
const kBob = "33002";
const kCal = "44003";
const kStranger = "55004";
const kPeople = { [kAnn]: "ann", [kBob]: "bob", [kCal]: "cal", [kStranger]: "stranger" };
const kGroup = "-1008888000001";
const kOldGroup = "-888800001";
const kTopics = [undefined, 5, 7, 99];
const kConfigPath = path.join(OPENCLAW_DIR, "openclaw.json");
const kStatePath = path.join(kRootDir, "telegram", "group-rules.json");
const kDenied = { deny: ["*"] };

const actions = (id) => ({ id, scope: "actions" });
const talks = (id) => ({ id, scope: "conversation" });
const kNewRules = {
  "Approved": { mode: "approved", trusted: [] },
  "Approved, Bob with Actions": { mode: "approved", trusted: [actions(kBob)] },
  "Trusted, nobody": { mode: "trusted", trusted: [] },
  "Trusted, Ann": { mode: "trusted", trusted: [talks(kAnn)] },
  "Trusted, Ann with Actions and Cal": { mode: "trusted", trusted: [actions(kAnn), talks(kCal)] },
  "Silent": { mode: "silent" },
  "Blocked": { mode: "blocked" },
};

// What OpenClaw itself does with a config: 0 not heard, 1 conversation, 2 some
// tools, 3 every tool.
const kOpenClawFunctions = [
  "mergeTelegramAccountConfig",
  "resolveTelegramScopedGroupConfig",
  "resolveTelegramGroupAllowFromContext",
  "evaluateTelegramGroupBaseAccess",
  "evaluateTelegramGroupPolicyAccess",
  "resolveChannelGroupPolicy",
  "resolveChannelGroupToolsPolicy",
];
let openclaw = null;
beforeAll(async () => {
  const distDir = path.resolve(__dirname, "../../node_modules/openclaw/dist");
  const files = fs
    .readdirSync(distDir)
    .filter((name) => /^(account-config|account-selection|group-config-helpers|group-policy|helpers|send|text-chunk-limit)-.*\.mjs$/.test(name))
    .filter((name) => {
      const source = fs.readFileSync(path.join(distDir, name), "utf8");
      return kOpenClawFunctions.some((fn) => source.includes("function " + fn + "(") || source.includes("const " + fn + "="));
    });
  const modules = await Promise.all(files.map((name) => import(pathToFileURL(path.join(distDir, name)).href)));
  openclaw = Object.fromEntries(modules.flatMap((mod) => Object.values(mod)).filter((value) => typeof value === "function").map((fn) => [fn.name, fn]));
  for (const fn of kOpenClawFunctions) expect(openclaw[fn], fn + " in the pinned OpenClaw").toBeTypeOf("function");
}, 120000);
afterAll(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

const accessOf = async (cfg, { accountId, groupId, senderId, topicId }) => {
  const telegramCfg = openclaw.mergeTelegramAccountConfig(cfg, accountId);
  const context = await openclaw.resolveTelegramGroupAllowFromContext({
    cfg,
    chatId: groupId,
    accountId,
    senderId,
    isGroup: true,
    threadSpec: topicId === undefined ? { scope: "none" } : { scope: "forum", id: topicId },
    allowFrom: telegramCfg.allowFrom,
    groupAllowFrom: telegramCfg.groupAllowFrom ?? telegramCfg.allowFrom,
    resolveTelegramGroupConfig: (chatId, threadId) => openclaw.resolveTelegramScopedGroupConfig(telegramCfg, chatId, threadId),
  });
  const { groupConfig, topicConfig, effectiveGroupAllow, hasGroupAllowOverride } = context;
  const base = openclaw.evaluateTelegramGroupBaseAccess({
    isGroup: true,
    groupConfig,
    topicConfig,
    hasGroupAllowOverride,
    effectiveGroupAllow,
    senderId,
    enforceAllowOverride: true,
    requireSenderForAllowOverride: true,
  });
  const policy = openclaw.evaluateTelegramGroupPolicyAccess({
    isGroup: true,
    chatId: groupId,
    cfg,
    telegramCfg,
    groupConfig,
    topicConfig,
    effectiveGroupAllow,
    senderId,
    resolveGroupPolicy: (chatId) => openclaw.resolveChannelGroupPolicy({ cfg, channel: "telegram", accountId, groupId: String(chatId) }),
    enforceAllowlistAuthorization: true,
    allowEmptyAllowlistEntries: false,
  });
  if (!base.allowed || !policy.allowed) return 0;
  const tools = openclaw.resolveChannelGroupToolsPolicy({
    cfg,
    channel: "telegram",
    accountId,
    groupId,
    senderId,
    senderUsername: kPeople[senderId],
    messageProvider: "telegram",
  });
  if (tools?.deny?.includes("*")) return 1;
  return tools?.allow?.length || tools?.deny?.length ? 2 : 3;
};
const readAccess = async (cfg, { accountId = "default", groupId = kGroup } = {}) => {
  const access = {};
  for (const senderId of Object.keys(kPeople)) {
    for (const topicId of kTopics) access[kPeople[senderId] + (topicId ? " in topic " + topicId : "")] = await accessOf(cfg, { accountId, groupId, senderId, topicId });
  }
  return access;
};

const kList = [kOwner, kAnn, kBob];
const own = (entry, telegram = {}) => ({ telegram: { groups: { [kGroup]: entry }, ...telegram } });
const wildcard = (entry, telegram = {}) => ({ telegram: { groups: { "*": entry }, ...telegram } });
const twoBots = (first, shared = {}) => ({
  accountId: "bot-a",
  telegram: { ...shared, accounts: { "bot-a": { groupPolicy: "allowlist", ...first }, "bot-b": { groupPolicy: "allowlist", groups: {} } } },
});
const written = (...rules) => ({ telegram: {}, rules });
const kTopicRules = {
  "*": { allowFrom: [kOwner, kBob] },
  5: { groupPolicy: "open" },
  7: { enabled: false },
};

// Every place a group's access can come from. uncertain: the config names
// people in a way that does not give their Telegram id.
const kShapes = {
  "AlphaClaw's Approved": written({ mode: "approved", trusted: [actions(kAnn)] }),
  "AlphaClaw's Trusted people": written({ mode: "trusted", trusted: [actions(kAnn), talks(kBob)] }),
  "AlphaClaw's Silent": written({ mode: "silent" }),
  "AlphaClaw's Blocked": written({ mode: "blocked" }),
  "AlphaClaw's Trusted people with topics": { ...written({ mode: "trusted", trusted: [actions(kAnn), talks(kBob)] }), topics: kTopicRules },
  "AlphaClaw's Approved with topics": { ...written({ mode: "approved", trusted: [actions(kAnn)] }), topics: kTopicRules },
  "own entry: a list": own({ groupPolicy: "allowlist", allowFrom: kList }),
  "own entry: an empty list": own({ groupPolicy: "allowlist", allowFrom: [] }),
  "own entry: a list of everyone": own({ groupPolicy: "allowlist", allowFrom: ["*"] }),
  "own entry: open": own({ groupPolicy: "open" }),
  "own entry: open with a list": own({ groupPolicy: "open", allowFrom: kList }),
  "own entry: disabled": own({ groupPolicy: "disabled" }),
  "own entry: turned off": own({ enabled: false, groupPolicy: "open" }),
  "own entry: only the account's list": own({ requireMention: true }, { groupAllowFrom: kList }),
  "own entry: an empty account list, which hears everyone": own({ requireMention: true }, { allowFrom: [] }),
  "own entry: tg: prefixes and usernames": own({ allowFrom: ["tg:" + kAnn, "@bob", "telegram:" + kCal] }),
  "own entry: some tools for everyone": own({ groupPolicy: "open", tools: { allow: ["web_search"] } }),
  "own entry: tools by id and by channel": own({ groupPolicy: "open", toolsBySender: { ["id:" + kAnn]: { allow: ["web_search"] }, ["channel:telegram:" + kBob]: {}, "*": kDenied } }),
  "own entry: tools from groups[\"*\"]": { telegram: { groups: { "*": { toolsBySender: { ["id:" + kAnn]: {}, "*": kDenied } }, [kGroup]: { groupPolicy: "open" } } } },
  "own entry: tools by username": { ...own({ groupPolicy: "open", toolsBySender: { "username:ann": {}, "*": kDenied } }), uncertain: true },
  "own entry: an access group": { ...own({ groupPolicy: "allowlist", allowFrom: ["accessGroup:friends"] }), uncertain: true },
  "own entry: topics": own({ groupPolicy: "allowlist", allowFrom: [kOwner, kAnn], topics: kTopicRules }),
  "own entry: topics[\"*\"] turned off, one topic on": own({ groupPolicy: "open", topics: { "*": { enabled: false }, 5: { enabled: true } } }),
  "own entry: topics[\"*\"] disabled, one topic with a list": own({ groupPolicy: "open", topics: { "*": { groupPolicy: "disabled" }, 5: { groupPolicy: "allowlist", allowFrom: [kBob] } } }),
  "own entry: a topic on the account's list": own({ groupPolicy: "open", topics: { 5: { groupPolicy: "allowlist" } } }, { groupAllowFrom: kList }),
  "own entry: a topic on an account list of everyone and Ann": own({ groupPolicy: "open", topics: { 5: { groupPolicy: "allowlist" } } }, { allowFrom: ["*", kAnn] }),
  "no entry anywhere": { telegram: { groups: {} } },
  "no groups at all": { telegram: {} },
  "only groups[\"*\"]: OpenClaw's own default and the account's list": wildcard({ requireMention: true }, { groupAllowFrom: kList }),
  "only groups[\"*\"]: an empty account list": wildcard({ requireMention: true }, { allowFrom: [] }),
  "only groups[\"*\"]: open": wildcard({ groupPolicy: "open" }),
  "only groups[\"*\"]: a list": wildcard({ groupPolicy: "allowlist", allowFrom: kList }),
  "only groups[\"*\"]: turned off": wildcard({ enabled: false, groupPolicy: "open" }),
  "only groups[\"*\"]: tools by id": wildcard({ groupPolicy: "open", toolsBySender: { ["id:" + kAnn]: {}, "*": kDenied } }),
  "only groups[\"*\"]: topics": wildcard({ groupPolicy: "allowlist", allowFrom: [kOwner, kAnn], topics: kTopicRules }),
  "a bot account's own entry": twoBots({ groups: { [kGroup]: { groupPolicy: "allowlist", allowFrom: kList } } }),
  "a bot account's groups[\"*\"]": twoBots({ groups: { "*": { groupPolicy: "open" } } }),
  "a bot account without groups, using the shared entry": twoBots({}, { groups: { [kGroup]: { groupPolicy: "allowlist", allowFrom: kList } } }),
  "a bot account without groups, using the shared groups[\"*\"]": twoBots({}, { groups: { "*": { groupPolicy: "open" } } }),
  "one of two bot accounts with empty groups, not using the shared ones": twoBots({ groups: {} }, { groups: { "*": { groupPolicy: "open" } } }),
  "the only bot account with empty groups, using the shared ones": {
    accountId: "bot-a",
    telegram: { groups: { "*": { groupPolicy: "open" } }, accounts: { "bot-a": { groupPolicy: "allowlist", groups: {} } } },
  },
  "a bot account's * list over a stricter shared list": twoBots({ allowFrom: ["*"], groups: { "*": {} } }, { allowFrom: kList }),
  "a bot account's own sender list": twoBots({ groupAllowFrom: kList, groups: { "*": {} } }, { groupAllowFrom: [kOwner, kCal] }),
};

const readConfig = () => JSON.parse(fs.readFileSync(kConfigPath, "utf8"));
const writeConfig = (cfg) => {
  fs.mkdirSync(OPENCLAW_DIR, { recursive: true });
  fs.writeFileSync(kConfigPath, JSON.stringify(cfg));
};
const make = (options = {}) =>
  createTelegramGroups({
    openclawDir: OPENCLAW_DIR,
    rootDir: kRootDir,
    validatePatch: async () => ({ ok: true, errors: [] }),
    telegramApi: { leaveChat: async () => true },
    activationWaitMs: 0,
    activationPollMs: 1,
    sleep: async () => {},
    log: () => {},
    ...options,
  });
const planOf = (groups, body, accountId) => groups.plan({ accountId, groupId: kGroup, body });
const save = (groups, body, accountId = "default") =>
  groups.setPolicy({ accountId, groupId: kGroup, body, ifMatch: planOf(groups, body, accountId).revision }).then(
    () => "saved",
    (error) => error.code,
  );
const brokenRulesFs = () =>
  new Proxy(fs, {
    get(target, prop) {
      if (prop === "renameSync") {
        return (from, to) => {
          if (String(to) === kStatePath) throw Object.assign(new Error("EIO synthetic"), { code: "EIO" });
          return target.renameSync(from, to);
        };
      }
      const value = target[prop];
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
const kFailures = {
  "the gateway is offline": () => ({
    readGatewayRpc: async () => {
      throw new Error("gateway socket closed");
    },
  }),
  "the rules file cannot be written": () => ({ fsModule: brokenRulesFs() }),
};

const makeHost = () => {
  const grants = new Map();
  return {
    hook: async ({ phase, groupId, people }) => {
      if (phase === "revoke") grants.delete(groupId);
      else grants.set(groupId, people.map((person) => person.id));
      return { ok: true };
    },
    people: () => grants.get(kGroup) || [],
  };
};

const seed = async (shape, options = {}) => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  writeConfig({
    commands: { ownerAllowFrom: ["telegram:" + kOwner] },
    accessGroups: { friends: { type: "message.senders", members: { telegram: [kAnn, kBob] } } },
    channels: { telegram: { groupPolicy: "allowlist", allowFrom: [kOwner], ...structuredClone(shape.telegram) } },
  });
  for (const rule of shape.rules || []) expect(await save(make(options), rule)).toBe("saved");
  if (shape.topics) {
    const cfg = readConfig();
    cfg.channels.telegram.groups[kGroup].topics = shape.topics;
    writeConfig(cfg);
  }
};
const withEntry = (cfg, accountId, entry) => {
  const next = structuredClone(cfg);
  const container = accountId === "default" ? next.channels.telegram : next.channels.telegram.accounts[accountId];
  container.groups = { ...container.groups, [kGroup]: entry };
  return next;
};

describe.each(Object.entries(kFailures))("when %s, a failed save leaves everyone with the lower of their old and new access", (failure, options) => {
  it.each(Object.entries(kShapes))("%s", async (_name, shape) => {
    const accountId = shape.accountId || "default";
    for (const [ruleName, rule] of Object.entries(kNewRules)) {
      if (rule.mode === "blocked" && failure !== "the gateway is offline") continue;
      await seed(shape);
      const body = { ...rule, convert: true, normalizeTopics: true };
      const before = await readAccess(readConfig(), { accountId });
      const chosen = await readAccess(withEntry(readConfig(), accountId, planOf(make(), body, accountId).nextEntry), { accountId });
      const result = await save(make(options()), body, accountId);
      const after = await readAccess(readConfig(), { accountId });
      const wanted = {};
      for (const who of Object.keys(before)) {
        const lower = Math.min(before[who], chosen[who]);
        const [person, topic] = who.split(" in topic ");
        const onlyInTopic = Boolean(topic) && Math.min(before[person], chosen[person]) === 0;
        const mayBeLess = shape.uncertain || (lower === 2 && after[who] === 1) || (onlyInTopic && lower > 1 && after[who] === 1);
        wanted[who] = mayBeLess ? Math.min(after[who], lower) : lower;
      }
      expect({ result, access: after }, ruleName).toEqual({ result, access: wanted });
      const kept = JSON.stringify(after) === JSON.stringify(chosen);
      if (result === "saved") expect(kept, ruleName + " answered as saved").toBe(true);
      if (result === "activation_failed") expect(after, ruleName + " answered as not saved").toEqual(before);
    }
  });
});

describe.each(Object.entries(kFailures))("when %s, the host's list follows the same rule", (_failure, options) => {
  it.each(Object.entries(kShapes))("%s", async (_name, shape) => {
    const accountId = shape.accountId || "default";
    for (const ruleName of ["Approved", "Trusted, Ann", "Trusted, Ann with Actions and Cal"]) {
      const rule = kNewRules[ruleName];
      const host = makeHost();
      await seed(shape, { hostConsent: host.hook });
      const body = { ...rule, convert: true, normalizeTopics: true };
      const before = await readAccess(readConfig(), { accountId });
      const toldBefore = host.people();
      const chosen = await readAccess(withEntry(readConfig(), accountId, planOf(make(), body, accountId).nextEntry), { accountId });
      await save(make({ ...options(), hostConsent: host.hook }), body, accountId);
      const after = await readAccess(readConfig(), { accountId });
      for (const who of Object.keys(after)) expect(after[who], ruleName + " / " + who).toBeLessThanOrEqual(Math.min(before[who], chosen[who]));
      const records = fs.existsSync(kStatePath) ? JSON.parse(fs.readFileSync(kStatePath, "utf8")).groups : {};
      const recorded = records[kGroup]?.accounts?.[accountId]?.downstream?.people || [];
      for (const id of host.people()) {
        expect(rule.mode === "trusted" && rule.trusted.map((person) => person.id), ruleName + " / the host was told about someone not chosen").toContain(id);
        expect(toldBefore.includes(id) || before[kPeople[id]] > 0, ruleName + " / the host was told about someone new: " + id).toBe(true);
        expect(recorded, ruleName + " / no record names who the host was told about").toContain(id);
      }
    }
  });
});

it("keeps a removal for a group upgraded to a supergroup, whose old entry OpenClaw copies over at the next start", async () => {
  for (const wildcardEntry of [undefined, { groupPolicy: "open" }]) {
    for (const [ruleName, rule] of Object.entries(kNewRules)) {
      await seed({ telegram: { groups: { ...(wildcardEntry ? { "*": wildcardEntry } : {}), [kOldGroup]: { groupPolicy: "allowlist", allowFrom: kList } } } });
      fs.mkdirSync(path.dirname(kStatePath), { recursive: true });
      fs.writeFileSync(kStatePath, JSON.stringify({ version: 1, groups: {}, migrations: { [kOldGroup]: { to: kGroup } } }));
      const chosen = await readAccess(withEntry(readConfig(), "default", planOf(make(), rule, "default").nextEntry));
      await save(make(kFailures["the gateway is offline"]()), rule);
      const cfg = readConfig();
      const { groups } = cfg.channels.telegram;
      if (!groups[kGroup] && groups[kOldGroup]) groups[kGroup] = groups[kOldGroup];
      const after = await readAccess(cfg);
      for (const who of Object.keys(after)) expect(after[who], ruleName + " / " + who).toBeLessThanOrEqual(chosen[who]);
    }
  }
});

describe("the fingerprint a block waits for", () => {
  const kToken = "123456:" + "A".repeat(35);
  const kRule = { groupPolicy: "allowlist", allowFrom: [kOwner, Number(kAnn), "tg:" + kBob], toolsBySender: { "*": kDenied } };
  const kConfigs = {
    "one bot": { telegram: { groupPolicy: "allowlist", allowFrom: [kOwner], groups: { [kGroup]: kRule } } },
    "one bot with no policy or groups": { telegram: {} },
    "a default policy for every channel": { defaults: { groupPolicy: "open" }, telegram: { groups: { "*": { requireMention: true } } } },
    "topics and number ids": { telegram: { groupAllowFrom: [Number(kOwner)], groups: { [kGroup]: { topics: { 5: { allowFrom: [Number(kAnn)] }, "*": { enabled: false } } } } } },
    "several bots, shared rules": { telegram: { groups: { "*": kRule, [kGroup]: { enabled: false } }, accounts: { "bot-a": {}, "bot-b": { groups: {} }, "bot-c": { enabled: false, groups: { [kGroup]: kRule } } } } },
  };

  it.each(Object.entries(kConfigs))("is the same for openclaw.json and for what OpenClaw loads from it: %s", async (_name, channels) => {
    const { clearConfigCache, clearRuntimeConfigSnapshot, getRuntimeConfig } = await import(
      pathToFileURL(path.resolve(__dirname, "../../node_modules/openclaw/dist/plugin-sdk/runtime-config-snapshot.js")).href
    );
    const commands = { ownerAllowFrom: ["telegram:" + kOwner, Number(kOwner)], allowFrom: { telegram: [kOwner, Number(kAnn)], "*": [kBob] } };
    const accessGroups = { team: { type: "message.senders", members: { telegram: [kOwner] } } };
    const cfg = structuredClone({ gateway: { mode: "local" }, accessGroups, commands, channels });
    cfg.channels.telegram.botToken = kToken;
    for (const account of Object.values(cfg.channels.telegram.accounts || {})) account.botToken = kToken;
    fs.mkdirSync(OPENCLAW_DIR, { recursive: true });
    fs.writeFileSync(kConfigPath, JSON.stringify(cfg));
    vi.stubEnv("OPENCLAW_STATE_DIR", OPENCLAW_DIR);
    vi.stubEnv("OPENCLAW_CONFIG_PATH", kConfigPath);
    try {
      clearConfigCache();
      clearRuntimeConfigSnapshot();
      const loaded = getRuntimeConfig();
      expect(loaded.channels.telegram.botToken).toBe(kToken);
      expect(hashTelegramAccess(loaded)).toBe(hashTelegramAccess(cfg));
    } finally {
      clearRuntimeConfigSnapshot();
      clearConfigCache();
      vi.unstubAllEnvs();
    }
  });
});
