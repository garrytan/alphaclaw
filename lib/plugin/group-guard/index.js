const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");

// AlphaClaw's group guard (GST-1975 PR 1): an OpenClaw plugin whose
// before_dispatch hook drops Telegram turns from people and groups the owner
// blocked on the Groups page. OpenClaw has no sender block list, and an
// Approved group is open to every member, so this is the layer that keeps a
// blocked person silent there. A dropped turn answers {handled: true} with no
// text, so OpenClaw sends nothing and runs no agent. The owners listed in the
// file (AlphaClaw rewrites them from openclaw.json on every write and at
// startup) are never dropped. The block list is
// <rootDir>/telegram/group-rules.json, written by AlphaClaw and re-read when
// its mtime changes. A missing file blocks nobody. A file that cannot be read
// as a JSON object keeps the last rules read from it. With none (a gateway
// that started over a damaged or unreadable file) the guard falls back to
// group-rules.last-good.json, the copy AlphaClaw writes beside it on every
// save, and enforces the blocks in that copy. It drops only turns it can
// prove were blocked: with no readable copy either it blocks nobody, so a
// damaged file never silences the owner's DMs or an approved group. The
// owners in OpenClaw's own config (commands.ownerAllowFrom, else every
// Telegram account's allowFrom) are never dropped by the copy's blocks. A
// rule matches only the exact chat id.
//
// It also marks an owner's turn (GST-3049): one "owner inbound chat=<hash>"
// line per Telegram turn an owner sends, the hash a short sha256 of the
// session key, with no content, sender or chat id. The hash is unsalted, so it
// keeps the id out of the log text but anyone who already knows a chat id can
// match it; it is not a secret. AlphaClaw's queued-message
// notice reads it to tell an owner's queued message from anyone else's,
// because OpenClaw's follow-up-queue line names no sender.
const kPluginId = "group-guard";
const kMarker = "[group-guard]";
const kOwnerInboundLine = "owner inbound chat=";
const kRuntimeStateMethod = "group-guard.telegramGroupsState";
const kTelegramGroupNoopReloadPrefixes = Object.freeze([
  "channels.telegram.groups",
  "channels.telegram.accounts.*.groups",
]);
const kOwnedGroupKeys = Object.freeze(["enabled", "groupPolicy", "allowFrom", "tools", "toolsBySender"]);
const kTopicOverrideKeys = Object.freeze(["enabled", "groupPolicy", "allowFrom"]);

const ownerInboundKey = (sessionKey) =>
  crypto.createHash("sha256").update(String(sessionKey ?? "").trim().toLowerCase()).digest("hex").slice(0, 16);
const kMaxLoggedDrops = 2000;

const stableStringify = (value) => {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(stableStringify).join(",") + "]";
  return (
    "{" +
    Object.keys(value)
      .sort()
      .filter((key) => value[key] !== undefined)
      .map((key) => JSON.stringify(key) + ":" + stableStringify(value[key]))
      .join(",") +
    "}"
  );
};

const shortHash = (value) =>
  crypto.createHash("sha256").update(stableStringify(value)).digest("hex").slice(0, 16);

const pickOwnedGroupKeys = (entry) => {
  const owned = {};
  if (!isPlainObject(entry)) return owned;
  for (const key of kOwnedGroupKeys) {
    if (entry[key] !== undefined) owned[key] = entry[key];
  }
  return owned;
};

const pickTopicOverrideKeys = (entry) => {
  if (!isPlainObject(entry?.topics)) return {};
  const overrides = {};
  for (const [threadId, topic] of Object.entries(entry.topics)) {
    if (!isPlainObject(topic)) continue;
    const picked = {};
    let hasOverride = false;
    for (const key of kTopicOverrideKeys) {
      if (topic[key] !== undefined) {
        picked[key] = topic[key];
        hasOverride = true;
      }
    }
    if (hasOverride) overrides[threadId] = picked;
  }
  return overrides;
};

const hashTelegramGroupRule = (entry) => {
  const fingerprint = pickOwnedGroupKeys(entry);
  const topicOverrides = pickTopicOverrideKeys(entry);
  if (Object.keys(topicOverrides).length > 0) fingerprint.topicOverrides = topicOverrides;
  return shortHash(fingerprint);
};

// One fingerprint of every setting that decides who a Telegram bot listens to
// in groups, for all bot accounts at once: each bot's own rules, the shared
// ones, groups["*"], sender lists, access groups, policies, and who may run
// commands (OpenClaw lets them past an allowlist). AlphaClaw compares it with
// openclaw.json before it lifts a block, which covers every bot. OpenClaw fills
// in a missing channels.telegram.groupPolicy with "allowlist" when it loads.
const hashTelegramAccess = (cfg) => {
  const mapValues = (value, fn) =>
    isPlainObject(value) ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, fn(item)])) : undefined;
  const pick = (container) => ({
    enabled: container?.enabled,
    groupPolicy: container?.groupPolicy,
    groupAllowFrom: container?.groupAllowFrom,
    allowFrom: container?.allowFrom,
    groups: mapValues(container?.groups, hashTelegramGroupRule),
  });
  const telegram = cfg?.channels?.telegram;
  return shortHash({
    accessGroups: cfg?.accessGroups,
    commandSenders: cfg?.commands?.allowFrom,
    owners: cfg?.commands?.ownerAllowFrom,
    defaultPolicy: cfg?.channels?.defaults?.groupPolicy,
    shared: { ...pick(telegram), groupPolicy: telegram?.groupPolicy ?? "allowlist" },
    accounts: mapValues(telegram?.accounts, pick),
  });
};

const normalizeAccountId = (value) => {
  const cleaned = String(value ?? "").trim();
  return cleaned || "default";
};

const summarizeRuntimeTelegramGroups = (cfg, accountId) => {
  const normalizedAccountId = normalizeAccountId(accountId);
  const telegram = isPlainObject(cfg?.channels?.telegram) ? cfg.channels.telegram : null;
  const accounts = isPlainObject(telegram?.accounts) ? telegram.accounts : null;
  const hasAccounts = Boolean(accounts && Object.keys(accounts).length > 0);
  const accountConfig = hasAccounts
    ? (isPlainObject(accounts[normalizedAccountId]) ? accounts[normalizedAccountId] : {})
    : (telegram || {});
  const groupsMap = isPlainObject(accountConfig?.groups) ? accountConfig.groups : {};
  const groupPolicy =
    accountConfig?.groupPolicy ??
    (hasAccounts ? telegram?.groupPolicy : undefined) ??
    cfg?.channels?.defaults?.groupPolicy ??
    null;
  const groups = {};
  for (const [groupId, entry] of Object.entries(groupsMap)) {
    if (groupId === "*" || !isPlainObject(entry)) continue;
    const owned = pickOwnedGroupKeys(entry);
    groups[groupId] = {
      hash: hashTelegramGroupRule(entry),
      enabled: entry.enabled !== false,
      groupPolicy: typeof entry.groupPolicy === "string" ? entry.groupPolicy : null,
      owned,
    };
  }
  return {
    ok: true,
    pluginId: kPluginId,
    configured: Boolean(telegram),
    accountId: normalizedAccountId,
    groupPolicy,
    reloadMode: cfg?.gateway?.reload?.mode ?? "hybrid",
    noopReloadPrefixes: [...kTelegramGroupNoopReloadPrefixes],
    groups,
    accessHash: hashTelegramAccess(cfg),
  };
};

const parseUserId = (value) => {
  const match = /^(?:(?:telegram|tg):)?(\d{1,20})$/i.exec(String(value ?? "").trim());
  return match ? match[1] : "";
};

// Telegram conversation ids and session keys carry the chat id; a group
// chat id is negative.
const parseGroupId = (...values) => {
  for (const value of values) {
    const match = /(?:^|[^\d])(-\d{5,20})(?!\d)/.exec(String(value ?? ""));
    if (match) return match[1];
  }
  return "";
};

const emptyRules = () => ({ senders: new Set(), groups: new Set(), owners: new Set() });

// The owners in OpenClaw's own config, read the way AlphaClaw reads them.
const configOwners = (cfg) => {
  const ids = (values) => (Array.isArray(values) ? values : []).map(parseUserId).filter(Boolean);
  const fromCommands = ids(cfg?.commands?.ownerAllowFrom);
  if (fromCommands.length) return new Set(fromCommands);
  const telegram = cfg?.channels?.telegram;
  const accounts = telegram?.accounts && typeof telegram.accounts === "object" ? Object.values(telegram.accounts) : [];
  return new Set([telegram?.allowFrom, ...accounts.map((account) => account?.allowFrom)].flatMap(ids));
};
const isPlainObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);

// Returns { rules } ({ rules: <none>, missing: true } for a missing file) or,
// for a file that is not a readable JSON object,
// { rules: <last good rules, or null when none were read>, error }.
const createRulesReader = ({ file, fsModule = fs }) => {
  let cache = { key: "", rules: null };
  return () => {
    let stat;
    try {
      stat = fsModule.statSync(file);
    } catch (error) {
      if (error?.code !== "ENOENT") return { rules: cache.rules, error };
      cache = { key: "", rules: emptyRules() };
      return { rules: cache.rules, missing: true };
    }
    const key = stat.mtimeMs + ":" + stat.size;
    if (key === cache.key && cache.rules) return { rules: cache.rules };
    let parsed;
    try {
      parsed = JSON.parse(fsModule.readFileSync(file, "utf8"));
      if (!isPlainObject(parsed)) throw new Error("not a JSON object");
      if (parsed.groups !== undefined && !isPlainObject(parsed.groups)) throw new Error("groups is not an object");
      if (parsed.blockedSenders !== undefined && !Array.isArray(parsed.blockedSenders)) throw new Error("blockedSenders is not a list");
    } catch (error) {
      return { rules: cache.rules, error };
    }
    const senders = new Set((parsed.blockedSenders || []).map((entry) => parseUserId(entry?.id)).filter(Boolean));
    const groups = new Set();
    for (const [groupId, record] of Object.entries(parsed.groups || {})) {
      if (record?.mode === "blocked" || record?.pendingBlockAt) groups.add(groupId);
    }
    const owners = new Set((Array.isArray(parsed.owners) ? parsed.owners : []).map(parseUserId).filter(Boolean));
    cache = { key, rules: { senders, groups, owners } };
    return { rules: cache.rules };
  };
};

const createGroupGuardPlugin = () => ({
  id: kPluginId,
  name: "AlphaClaw Group Guard",
  description: "Drops Telegram turns from people and groups blocked in AlphaClaw's Telegram group rules, with no reply",
  reload: {
    noopPrefixes: [...kTelegramGroupNoopReloadPrefixes],
  },
  register: (api) => {
    const logger = api?.logger;
    const pluginConfig = api?.pluginConfig && typeof api.pluginConfig === "object" ? api.pluginConfig : {};
    const rootDir = String(pluginConfig.rootDir || process.env.ALPHACLAW_ROOT_DIR || path.join(os.homedir(), ".alphaclaw"));
    const readRules = createRulesReader({ file: path.join(rootDir, "telegram", "group-rules.json") });
    const readLastGood = createRulesReader({ file: path.join(rootDir, "telegram", "group-rules.last-good.json") });
    const logged = new Set();
    const logDrop = (reason, who) => {
      const key = reason + "|" + who;
      if (logged.has(key)) return;
      if (logged.size >= kMaxLoggedDrops) logged.clear();
      logged.add(key);
      logger?.info?.(kMarker + " dropped a turn reason=" + reason + " " + who);
    };
    const currentConfig = () => {
      try {
        return api?.runtime?.config?.current?.() || api?.config || {};
      } catch {
        return api?.config || {};
      }
    };
    let warnedUnreadable = "";
    api.on("before_dispatch", (event, ctx) => {
      const channel = String(event?.channel || ctx?.channelId || "").toLowerCase();
      if (channel !== "telegram") return undefined;
      const read = readRules();
      let { rules } = read;
      let fallback = "";
      if (!rules) {
        const lastGood = readLastGood();
        const saved = lastGood.missing ? null : lastGood.rules;
        rules = saved || emptyRules();
        fallback = saved ? "last_good" : "none";
      }
      const warning = read.error ? fallback || "cached" : "";
      if (warning && warning !== warnedUnreadable) {
        const detail = String(read.error?.message || read.error).slice(0, 200);
        const effect = {
          cached: "keeping the last rules read: ",
          last_good: "no rules were read yet, so the blocks in the last copy AlphaClaw saved are enforced until it is fixed: ",
          none: "no rules were read yet and no saved copy reads, so no block is enforced until it is fixed: ",
        }[warning];
        logger?.warn?.(kMarker + " cannot read the block list; " + effect + detail);
      }
      warnedUnreadable = warning;
      const senderId = parseUserId(event?.senderId ?? ctx?.senderId);
      const sessionKey = event?.sessionKey ?? ctx?.sessionKey;
      if (senderId && sessionKey && (rules.owners.has(senderId) || configOwners(currentConfig()).has(senderId))) {
        logger?.info?.(kMarker + " " + kOwnerInboundLine + ownerInboundKey(sessionKey));
      }
      if (senderId && rules.owners.has(senderId)) return undefined;
      if (fallback && senderId && configOwners(currentConfig()).has(senderId)) return undefined;
      if (senderId && rules.senders.has(senderId)) {
        logDrop("blocked_sender", "sender=" + senderId);
        return { handled: true };
      }
      const groupId = parseGroupId(ctx?.conversationId, event?.sessionKey, ctx?.sessionKey);
      if (groupId && rules.groups.has(groupId)) {
        logDrop("blocked_group", "group=" + groupId);
        return { handled: true };
      }
      return undefined;
    });
    api.registerGatewayMethod?.(
      kRuntimeStateMethod,
      ({ params, respond, context }) => {
        try {
          const runtimeCfg =
            typeof context?.getRuntimeConfig === "function"
              ? context.getRuntimeConfig()
              : currentConfig();
          const summary = summarizeRuntimeTelegramGroups(runtimeCfg || {}, params?.accountId);
          respond(true, summary);
        } catch (error) {
          respond(false, undefined, {
            code: "INTERNAL_ERROR",
            message: String(error?.message || error || "Failed to read live Telegram group state").slice(0, 200),
          });
        }
      },
      {
        scope: "operator.read",
        profileAccess: "independent",
      },
    );
    logger?.info?.(kMarker + " active: drops Telegram turns from blocked people and groups");
  },
});

const plugin = createGroupGuardPlugin();
module.exports = plugin;
module.exports.default = plugin;
module.exports.createGroupGuardPlugin = createGroupGuardPlugin;
module.exports.kGroupGuardPluginId = kPluginId;
module.exports.kRuntimeStateMethod = kRuntimeStateMethod;
module.exports.kTelegramGroupNoopReloadPrefixes = kTelegramGroupNoopReloadPrefixes;
module.exports.summarizeRuntimeTelegramGroups = summarizeRuntimeTelegramGroups;
module.exports.hashTelegramGroupRule = hashTelegramGroupRule;
module.exports.hashTelegramAccess = hashTelegramAccess;
module.exports.parseGroupId = parseGroupId;
module.exports.ownerInboundKey = ownerInboundKey;
module.exports.kOwnerInboundLine = kOwnerInboundLine;
