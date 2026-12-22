const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { readOpenclawConfigForWrite, resolveOpenclawConfigPath, updateOpenclawConfig } = require("./openclaw-config");
const { writeFileAtomic, withFileLockSync } = require("./utils/safe-file");
const { createAsyncMutex } = require("./utils/async-mutex");
const { normalizeAccountId } = require("./utils/channels");
const { resolveTelegramAccountConfig } = require("./telegram-workspace");
const { TelegramGroupsError, toTelegramGroupsError } = require("./telegram-groups-errors");
const { describeGroupGuard } = require("./telegram-group-guard-entry");
const { listTelegramGroupPeople } = require("./telegram-group-people");
const {
  kNoHostHookHumanStep,
  kHostConsentPendingHumanStep,
  kHostApprovedNotToldHumanStep,
  kHostRevokePendingHumanStep,
  buildHostConsentEnvelope,
  assertValidConsentEnvelope,
  buildGrantedDownstream,
  buildNotConnectedDownstream,
} = require("./telegram-host-consent");
const { redactSecretText } = require("./utils/redact");
const {
  parseTelegramUserId,
  resolveTelegramGroupRules,
  compareTelegramGroupAccess,
  keepRemovedTelegramGroupAccess,
} = require("./telegram-group-access");
const {
  kNextStartNote,
  kDefaultActivationWaitMs,
  kDefaultActivationPollMs,
  kDefaultStallAfterMs,
  probeGatewayTelegramActivation,
  evaluateGroupActivation,
  summarizeRuntimeActivation,
  waitForGroupActivation,
  describeActivationCheckFailure,
} = require("./telegram-group-activation");

// Telegram group rules (GST-1975 PR 1). This module owns five keys on each
// channels.telegram[.accounts.<id>].groups.<groupId> entry: enabled,
// groupPolicy, allowFrom, tools and toolsBySender. A mode change clears all
// five and writes the mode's shape; every other key (requireMention, topics,
// systemPrompt...) is the operator's and is kept. OpenClaw enforces the shape
// at ingress and at tool policy, before any plugin runs:
//   approved  enabled, groupPolicy "open", owners and trusted people by
//             typed id, "*" denied every tool (members talk, only the owner
//             and people trusted with actions act)
//   trusted   enabled, groupPolicy "allowlist", allowFrom = owners + trusted
//             people (a per-group allowFrom replaces groupAllowFrom, so the
//             owners are always written into it), same toolsBySender
//   silent    enabled:false, entry kept (an empty groups map under an
//             allowlist admits any group an allowed sender posts in)
//   blocked   silent, plus the group-guard plugin drops its turns and the
//             bot leaves it (state first, then config, then leaveChat)
// Entries the page did not write read as "custom" until converted, so a
// click never rewrites rules nobody has looked at.
const kModes = Object.freeze(["approved", "trusted", "silent", "blocked"]);
const kOwnedKeys = Object.freeze(["enabled", "groupPolicy", "allowFrom", "tools", "toolsBySender"]);
const kTopicOverrideKeys = Object.freeze(["enabled", "groupPolicy", "allowFrom"]);
const kScopes = Object.freeze(["actions", "conversation"]);
const kGroupIdPattern = /^-\d{5,20}$/;
const kRevokePendingState = "revoke_pending";
const kSavedButDetailPattern = /^Saved to openclaw\.json(?: \([^)]*\))?, but /;
const kUserIdPattern = /^\d{1,20}$/;
const kMaxTrusted = 200;
const kMaxBlockedSenders = 2000;
const kMaxLabelChars = 120;
const kMaxBackups = 100;
const kLeaveAttempts = 3;
const kStateVersion = 1;
// Telegram's GroupAnonymousBot: an admin posting anonymously (as the group)
// reaches the bot with this sender id, never their own.
const kAnonymousAdminId = "1087968824";

const isValidTelegramGroupId = (value) => typeof value === "string" && kGroupIdPattern.test(value);
const isValidTelegramUserId = (value) => typeof value === "string" && kUserIdPattern.test(value);

const resolveStatePaths = (rootDir) => {
  const dir = path.join(rootDir, "telegram");
  return { dir, statePath: path.join(dir, "group-rules.json"), lastGoodPath: path.join(dir, "group-rules.last-good.json"), backupsDir: path.join(dir, "group-rules-backups") };
};

const stableStringify = (value) => {
  if (Array.isArray(value)) return "[" + value.map(stableStringify).join(",") + "]";
  if (value && typeof value === "object") {
    return "{" + Object.keys(value).sort().filter((key) => value[key] !== undefined).map((key) => JSON.stringify(key) + ":" + stableStringify(value[key])).join(",") + "}";
  }
  return JSON.stringify(value ?? null);
};
const shortHash = (value) => crypto.createHash("sha256").update(stableStringify(value)).digest("hex").slice(0, 16);

const cleanLabel = (value) => String(value ?? "").replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, kMaxLabelChars);

const emptyState = () => ({ version: kStateVersion, owners: [], groups: {}, blockedSenders: [], seen: {}, migrations: {} });

const isPlainObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);

const resolveMigratedGroupId = (migrations, groupId) => {
  let current = String(groupId ?? "").trim();
  if (!isPlainObject(migrations) || !current) return current;
  const visited = new Set([current]);
  for (let hop = 0; hop < 8; hop += 1) {
    const next = String(migrations[current]?.to ?? "").trim();
    if (!next || !isValidTelegramGroupId(next) || visited.has(next)) break;
    visited.add(next);
    current = next;
  }
  return current;
};

const migratedOriginsFor = (migrations, targetGroupId) => {
  if (!isPlainObject(migrations)) return [];
  const target = String(targetGroupId ?? "").trim();
  const origins = [];
  for (const oldId of Object.keys(migrations)) {
    if (!isValidTelegramGroupId(oldId) || oldId === target) continue;
    if (resolveMigratedGroupId(migrations, oldId) === target) origins.push(oldId);
  }
  return origins.sort();
};

const earliestIso = (a, b) => {
  if (!a) return b || null;
  if (!b) return a;
  return Date.parse(a) <= Date.parse(b) ? a : b;
};

const latestIso = (a, b) => {
  if (!a) return b || null;
  if (!b) return a;
  return Date.parse(a) >= Date.parse(b) ? a : b;
};

// Only a missing file is an empty rule set. A file that is not a JSON object
// (or whose groups or block list has the wrong shape) is refused, so no read
// treats it as empty and no write replaces the block list it may hold.
const readState = ({ fsModule = fs, rootDir }) => {
  const { statePath } = resolveStatePaths(rootDir);
  let parsed;
  try {
    parsed = JSON.parse(fsModule.readFileSync(statePath, "utf8"));
  } catch (error) {
    if (error?.code === "ENOENT") return emptyState();
    throw new TelegramGroupsError("rules_unreadable", "Cannot read " + statePath + ": " + error.message);
  }
  if (!isPlainObject(parsed)) throw new TelegramGroupsError("rules_unreadable", statePath + " is not a JSON object");
  if (parsed.groups !== undefined && !isPlainObject(parsed.groups)) throw new TelegramGroupsError("rules_unreadable", statePath + ": groups is not an object");
  if (parsed.blockedSenders !== undefined && !Array.isArray(parsed.blockedSenders)) throw new TelegramGroupsError("rules_unreadable", statePath + ": blockedSenders is not a list");
  if (parsed.migrations !== undefined && !isPlainObject(parsed.migrations)) throw new TelegramGroupsError("rules_unreadable", statePath + ": migrations is not an object");
  const migrations = {};
  for (const [oldId, item] of Object.entries(parsed.migrations || {})) {
    const target = String(item?.to ?? "").trim();
    if (!isValidTelegramGroupId(oldId) || !isValidTelegramGroupId(target) || oldId === target) continue;
    migrations[oldId] = {
      to: target,
      ...(item?.title ? { title: cleanLabel(item.title) } : {}),
      ...(item?.at ? { at: String(item.at) } : {}),
    };
  }
  return {
    version: kStateVersion,
    owners: Array.isArray(parsed.owners) ? parsed.owners.map(String) : [],
    groups: parsed.groups || {},
    blockedSenders: (parsed.blockedSenders || []).filter((entry) => isValidTelegramUserId(String(entry?.id ?? ""))),
    seen: parsed.seen && typeof parsed.seen === "object" && !Array.isArray(parsed.seen) ? parsed.seen : {},
    migrations,
  };
};

// The guard plugin falls back to the last-good copy when a gateway starts
// over a rules file it cannot read, so a damaged file still keeps the blocks
// it held.
// The copy is best-effort: a save whose rules file landed is not failed by
// it, and the startup and join-watch owner sync rewrite a copy that differs.
const writeState = ({ fsModule = fs, rootDir, state, log = () => {} }) => {
  const { dir, statePath, lastGoodPath } = resolveStatePaths(rootDir);
  fsModule.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const text = JSON.stringify(state, null, 2) + "\n";
  writeFileAtomic(statePath, text, { fsModule });
  writeLastGood({ fsModule, lastGoodPath, text, log });
};

const writeLastGood = ({ fsModule, lastGoodPath, text, log }) => {
  try {
    writeFileAtomic(lastGoodPath, text, { fsModule });
  } catch (error) {
    log("[alphaclaw] telegram groups: could not write the last-good copy of the rules; the rules were saved and the copy is written again at the next check: " + String(error?.message || error).slice(0, 200));
  }
};

// The block list's revision: what a save sends back as If-Match, so a list
// changed meanwhile (another tab) is refused instead of overwritten.
const blockedSendersRevision = (blockedSenders = []) => shortHash(blockedSenders.map((entry) => ({ id: String(entry.id), label: entry.label ?? null })));

// The owners: OpenClaw's own command-owner list, else the bot's DM
// allowlist. These ids are written into every group shape with every tool.
const resolveOwnerIds = ({ cfg, accountConfig }) => {
  const fromCommands = (Array.isArray(cfg?.commands?.ownerAllowFrom) ? cfg.commands.ownerAllowFrom : []).map(parseTelegramUserId).filter(Boolean);
  const source = fromCommands.length ? fromCommands : (Array.isArray(accountConfig?.allowFrom) ? accountConfig.allowFrom : []).map(parseTelegramUserId).filter(Boolean);
  return [...new Set(source)];
};

// Every owner on the box: commands.ownerAllowFrom, else the DM allowFrom of
// every Telegram account (the top-level one included). The block list and
// the guard plugin's exemption are box-wide, so no account's owner can be
// blocked from any account.
const resolveAllOwnerIds = (cfg) => {
  const ids = (values) => (Array.isArray(values) ? values : []).map(parseTelegramUserId).filter(Boolean);
  const fromCommands = ids(cfg?.commands?.ownerAllowFrom);
  if (fromCommands.length) return [...new Set(fromCommands)];
  const telegram = cfg?.channels?.telegram;
  const accounts = telegram?.accounts && typeof telegram.accounts === "object" && !Array.isArray(telegram.accounts) ? Object.values(telegram.accounts) : [];
  return [...new Set([telegram?.allowFrom, ...accounts.map((account) => account?.allowFrom)].flatMap(ids))];
};

// Things the owner should know about a group's mode that are not errors.
const groupWarnings = (mode) =>
  mode === "trusted"
    ? [
        {
          code: "anonymous_admins",
          title: "Anonymous admins are not heard here",
          detail: "An admin who posts anonymously (as the group) reaches your agent as Telegram's GroupAnonymousBot (" + kAnonymousAdminId + "), not as themselves, so in Trusted people mode they are not heard, you included. Post as yourself in this group.",
        },
      ]
    : [];

const kBlockedByOtherAccountWarning = {
  code: "blocked_by_other_account",
  title: "Blocked by another bot account",
  detail:
    "Another bot account on this server blocked this group. While AlphaClaw's group guard is running, it ignores the group for every bot. This bot's own rule and people are still saved, as shown here. Saving a change to this row's rule (other than Blocked) lifts the guard's block; the other bot stays blocked by its own rule.",
};

const isBlockedByOtherAccount = (record, accountId = "default") =>
  record?.mode === "blocked" &&
  isPlainObject(record.accounts) &&
  record.accounts[normalizeAccountId(accountId)]?.mode !== "blocked";

const resolveTarget = (cfg, accountId) => {
  const telegramConfig = cfg?.channels?.telegram;
  if (!telegramConfig || typeof telegramConfig !== "object") return null;
  const resolved = resolveTelegramAccountConfig({ telegramConfig, accountId });
  return { telegramConfig, ...resolved };
};

// The account's effective group policy, read the way OpenClaw reads it.
const resolveAccountGroupPolicy = ({ cfg, telegramConfig, accountConfig, hasAccounts }) =>
  accountConfig?.groupPolicy ?? (hasAccounts ? telegramConfig?.groupPolicy : undefined) ?? cfg?.channels?.defaults?.groupPolicy;

const pickOwned = (entry) => {
  const owned = {};
  for (const key of kOwnedKeys) if (entry && entry[key] !== undefined) owned[key] = entry[key];
  return owned;
};

const listTopicOverrides = (entry) => {
  const topics = entry?.topics && typeof entry.topics === "object" ? entry.topics : {};
  const overrides = [];
  for (const [threadId, topic] of Object.entries(topics)) {
    const keys = kTopicOverrideKeys.filter((key) => topic && topic[key] !== undefined);
    if (keys.length) overrides.push({ threadId, keys, ...Object.fromEntries(keys.map((key) => [key, topic[key]])) });
  }
  return overrides;
};

const normalizeTrusted = (raw, owners) => {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new TelegramGroupsError("invalid_input", "trusted must be an array of {id, scope, label}");
  if (raw.length > kMaxTrusted) throw new TelegramGroupsError("invalid_input", "trusted holds at most " + kMaxTrusted + " people");
  const byId = new Map();
  for (const item of raw) {
    const id = String(item?.id ?? "").trim();
    if (!isValidTelegramUserId(id)) throw new TelegramGroupsError("invalid_input", "trusted[].id must be a numeric Telegram user id");
    const scope = item?.scope === undefined ? "conversation" : item.scope;
    if (!kScopes.includes(scope)) throw new TelegramGroupsError("invalid_input", "trusted[].scope must be actions or conversation");
    if (owners.includes(id)) continue;
    byId.set(id, { id, scope, ...(item?.label ? { label: cleanLabel(item.label) } : {}) });
  }
  return [...byId.values()].sort((a, b) => a.id.localeCompare(b.id));
};

// The five owned keys for a mode. Owners always get every tool and always
// sit in a per-group allowFrom; the wildcard is deny-all, so a member who is
// neither owner nor trusted with actions gets conversation and no tool.
const buildOwnedKeys = ({ mode, owners, trusted }) => {
  if (mode === "silent" || mode === "blocked") return { enabled: false };
  const toolsBySender = {};
  for (const id of owners) toolsBySender["id:" + id] = {};
  for (const person of trusted) toolsBySender["id:" + person.id] = person.scope === "actions" ? {} : { deny: ["*"] };
  toolsBySender["*"] = { deny: ["*"] };
  if (mode === "approved") return { enabled: true, groupPolicy: "open", toolsBySender };
  return { enabled: true, groupPolicy: "allowlist", allowFrom: [...owners, ...trusted.map((person) => person.id)], toolsBySender };
};

const derivedMode = ({ entry, record }) => {
  if (!entry) return record?.mode === "blocked" ? "blocked" : "waiting";
  if (record && kModes.includes(record.mode) && record.hash === shortHash(pickOwned(entry))) return record.mode;
  return "custom";
};

// A block that reached the guard but not openclaw.json, and the bot accounts
// it was started through. A block kept for a saved rule is not one of these.
const isUnfinishedBlock = (record) => Boolean(record?.pendingBlockAt) && !record.blockHeldForAccount;
const unfinishedBlockAccounts = (record) => (isUnfinishedBlock(record) && record.pendingBlockAccounts) || [];
const readUnfinishedBlockAt = (...records) => records.find(isUnfinishedBlock)?.pendingBlockAt || null;
const startBlock = ({ record, accountId, at }) => ({
  pendingBlockAt: at,
  pendingBlockAccounts: [...new Set([...unfinishedBlockAccounts(record), accountId])],
  blockHeldForAccount: undefined,
});
// What is left of an unfinished block once accountId saved a rule: the part
// other bot accounts still have to finish, or nothing.
const keepOtherUnfinishedBlocks = (record, accountId) => {
  const others = unfinishedBlockAccounts(record).filter((id) => id !== accountId);
  return {
    pendingBlockAt: others.length ? record.pendingBlockAt : undefined,
    pendingBlockAccounts: others.length ? others : undefined,
    blockHeldForAccount: undefined,
  };
};

const groupRevision = ({ entry, accountPolicy, record, staleMigratedIds = [], blockedByOtherAccount = false, unfinishedBlockAt = null }) => {
  const payload = {
    entry: entry ? pickOwned(entry) : null,
    topics: listTopicOverrides(entry),
    accountPolicy: accountPolicy ?? null,
    mode: record?.mode ?? null,
    trusted: record?.trusted ?? [],
  };
  if (staleMigratedIds.length) payload.staleMigratedIds = staleMigratedIds;
  if (blockedByOtherAccount) payload.blockedByOtherAccount = true;
  if (unfinishedBlockAt) payload.unfinishedBlockAt = unfinishedBlockAt;
  return shortHash(payload);
};

const readAccountDownstream = (record, accountId = "default", groupId = "") => {
  if (!isPlainObject(record)) return null;
  const normalizedAccountId = normalizeAccountId(accountId);
  if (isPlainObject(record.accounts)) {
    const acctDownstream = record.accounts[normalizedAccountId]?.downstream;
    if (!isPlainObject(acctDownstream)) return null;
    return acctDownstream.groupId === String(groupId) ? acctDownstream : null;
  }
  return null;
};

const hostGrantIds = (downstream) => {
  if (downstream?.state === "granted") return [downstream.groupId];
  if (downstream?.state === kRevokePendingState && Array.isArray(downstream.groupIds)) {
    return downstream.groupIds.filter(isValidTelegramGroupId);
  }
  return [];
};

const mergeAccountRecords = (...sources) => {
  const merged = {};
  for (const source of sources) {
    if (!isPlainObject(source)) continue;
    for (const [acctKey, acctVal] of Object.entries(source)) {
      if (isPlainObject(acctVal)) merged[acctKey] = structuredClone(acctVal);
    }
  }
  return merged;
};

const resolveAccountGroupRecord = (record, accountId = "default") => {
  if (!isPlainObject(record)) return record;
  const normalizedAccountId = normalizeAccountId(accountId);
  const { downstream: _legacyDownstream, ...base } = record;
  const accounts = isPlainObject(record.accounts) ? record.accounts : null;
  if (!accounts) return base;
  const acct = isPlainObject(accounts[normalizedAccountId]) ? accounts[normalizedAccountId] : null;
  if (!acct) {
    return {
      ...(record.title ? { title: record.title } : {}),
      ...(record.migratedFrom ? { migratedFrom: record.migratedFrom } : {}),
      ...(isBlockedGroupRecord(record)
        ? {
            ...(record.mode === "blocked" ? { mode: record.mode } : {}),
            ...(record.blockedAt ? { blockedAt: record.blockedAt } : {}),
            ...(record.pendingBlockAt ? { pendingBlockAt: record.pendingBlockAt } : {}),
            ...(record.pendingBlockAccounts ? { pendingBlockAccounts: record.pendingBlockAccounts } : {}),
            ...(record.blockHeldForAccount ? { blockHeldForAccount: record.blockHeldForAccount } : {}),
            ...(record.lastLeftAt ? { lastLeftAt: record.lastLeftAt } : {}),
            ...(record.leaveError ? { leaveError: record.leaveError } : {}),
          }
        : {}),
    };
  }
  return {
    ...base,
    mode: acct.mode,
    trusted: Array.isArray(acct.trusted) ? acct.trusted : [],
    hash: acct.hash,
    updatedAt: acct.updatedAt || record.updatedAt,
  };
};

const resolveEffectiveGroupRecord = ({ state, groupId, entry, migratedFrom = [], accountId = "default" }) => {
  const own = resolveAccountGroupRecord(state.groups[groupId], accountId);
  if (own?.mode) return own;
  for (const oldId of migratedFrom) {
    const originRecord = resolveAccountGroupRecord(state.groups[oldId], accountId);
    if (!originRecord) continue;
    if (
      isBlockedGroupRecord(originRecord) ||
      (entry && originRecord.hash && shortHash(pickOwned(entry)) === originRecord.hash)
    ) {
      return { ...originRecord, migratedFrom: oldId, ...(own || {}) };
    }
  }
  return own;
};

const collectTelegramGroupMaps = (cfg) => {
  const telegram = cfg?.channels?.telegram;
  if (!isPlainObject(telegram)) return [];
  const accountValues = isPlainObject(telegram.accounts) ? Object.values(telegram.accounts) : [];
  if (accountValues.length > 0) {
    const maps = [];
    for (const account of accountValues) {
      if (isPlainObject(account?.groups)) maps.push(account.groups);
    }
    return maps;
  }
  return isPlainObject(telegram.groups) ? [telegram.groups] : [];
};

const hasMatchingGroupHash = (maps, groupId, hash) => {
  if (!hash) return false;
  for (const map of maps) {
    if (map[groupId] && shortHash(pickOwned(map[groupId])) === hash) return true;
  }
  return false;
};

const hasMatchingRecordHash = (maps, groupId, record) => {
  if (!isPlainObject(record)) return false;
  if (record.hash && hasMatchingGroupHash(maps, groupId, record.hash)) return true;
  if (isPlainObject(record.accounts)) {
    for (const acct of Object.values(record.accounts)) {
      if (acct?.hash && hasMatchingGroupHash(maps, groupId, acct.hash)) return true;
    }
  }
  return false;
};

// The two shapes that would admit groups nobody chose: an allowlist account
// with no group entries admits any group an allowed sender posts in
// (OpenClaw's senderFilterBypass), and any other account policy admits
// groups that are not listed. Checked on every write, against the groups the
// write would leave behind.
const assertSafeGroups = ({ groups, accountPolicy }) => {
  if (accountPolicy !== "allowlist") throw new TelegramGroupsError("account_policy", "The account's groupPolicy is " + JSON.stringify(accountPolicy ?? null));
  const ids = Object.keys(groups && typeof groups === "object" ? groups : {}).filter((id) => id !== "*");
  if (!ids.length) throw new TelegramGroupsError("empty_groups");
};

const resolveVisibleReplies = (cfg) => cfg?.messages?.groupChat?.visibleReplies ?? cfg?.messages?.visibleReplies ?? "automatic";

// A group is dropped by the group guard once its block is saved, and from
// the moment a block starts saving (pendingBlockAt), so a block whose config
// write fails still holds.
const isBlockedGroupRecord = (record) => record?.mode === "blocked" || Boolean(record?.pendingBlockAt);

// Builds the projection the plugin, the test button and the GET share.
const describeAccount = ({ cfg, state, accountId = "default" }) => {
  const target = resolveTarget(cfg, accountId);
  const accountConfig = target?.accountConfig || {};
  const owners = resolveOwnerIds({ cfg, accountConfig });
  const accountPolicy = target ? resolveAccountGroupPolicy({ cfg, ...target }) : undefined;
  const groupsMap = accountConfig.groups && typeof accountConfig.groups === "object" ? accountConfig.groups : {};
  return { target, accountConfig, owners, accountPolicy, groupsMap };
};

const createTelegramGroups = ({
  fsModule = fs,
  openclawDir,
  rootDir,
  telegramApi = null,
  resolveTelegramApi = null,
  validatePatch = null,
  readGatewayRpc = null,
  hostConsent = null,
  activationWaitMs = kDefaultActivationWaitMs,
  activationPollMs = kDefaultActivationPollMs,
  activationStallAfterMs = kDefaultStallAfterMs,
  rpcTimeoutMs = 2500,
  now = () => Date.now(),
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  log = (line) => console.log(line),
  notify = null,
  mutationLock = createAsyncMutex(),
} = {}) => {
  const hasHostConsent = typeof hostConsent === "function";
  const readCfg = () => readOpenclawConfigForWrite({ fsModule, openclawDir });
  const loadState = () => readState({ fsModule, rootDir });
  // What a check read before it asked OpenClaw what it runs. A block is lifted
  // only if none of it was touched since, even when it reads the same again: a
  // save can be rolled back, a file can be edited and put back, and the clock
  // can give two saves the same time. `changes` counts the rule changes made
  // here; the file's identity, change time and content show any other writer.
  let changes = 0;
  const changeRules = (fn) =>
    mutationLock.runExclusive(async () => {
      try {
        return await fn();
      } finally {
        changes += 1;
      }
    });
  const readConfigVersion = () => {
    const configPath = resolveOpenclawConfigPath({ openclawDir });
    try {
      const { dev, ino, ctimeNs, mtimeNs } = fsModule.statSync(configPath, { bigint: true });
      return [dev, ino, ctimeNs, mtimeNs, shortHash(fsModule.readFileSync(configPath, "utf8"))].join(":");
    } catch {
      return null;
    }
  };
  const resolveRowDownstream = ({ mode, trusted = [], record = null, accountId = "default", groupId = "" }) => {
    if (mode === "trusted" && Array.isArray(trusted) && trusted.length > 0) {
      const expectedIds = trusted.map((person) => String(person.id)).sort((a, b) => a.localeCompare(b));
      const saved = readAccountDownstream(record, accountId, groupId);
      if (
        saved?.state === "granted" &&
        Array.isArray(saved.people) &&
        stableStringify([...saved.people].map(String).sort((a, b) => a.localeCompare(b))) === stableStringify(expectedIds)
      ) {
        return buildGrantedDownstream(expectedIds);
      }
      return buildNotConnectedDownstream(
        hasHostConsent ? kHostConsentPendingHumanStep : kNoHostHookHumanStep,
      );
    }
    if (mode === "approved") {
      return buildNotConnectedDownstream(hasHostConsent ? kHostApprovedNotToldHumanStep : kNoHostHookHumanStep);
    }
    if (
      mode === "blocked" &&
      hasHostConsent &&
      readAccountDownstream(record, accountId, groupId)?.state === kRevokePendingState
    ) {
      return buildNotConnectedDownstream(kHostRevokePendingHumanStep);
    }
    return null;
  };
  const invokeHostConsent = async ({ envelope, actor }) => {
    if (!hasHostConsent) return null;
    if (actor?.type !== "human") {
      throw new TelegramGroupsError("humans_only");
    }
    assertValidConsentEnvelope(envelope);
    let response;
    try {
      response = await hostConsent(envelope);
    } catch (error) {
      const detail = redactSecretText(String(error?.message || error || "Host consent hook failed"))
        .replace(/[\r\n]+/g, " ")
        .trim()
        .slice(0, 300);
      throw new TelegramGroupsError("host_consent_failed", detail, { sideEffects: "none" });
    }
    if (isPlainObject(response) && response.ok === false) {
      const detail = redactSecretText(String(response.error || response.reason || "Host consent hook refused"))
        .replace(/[\r\n]+/g, " ")
        .trim()
        .slice(0, 300);
      throw new TelegramGroupsError("host_consent_failed", detail, { sideEffects: "none" });
    }
    return response || { ok: true };
  };
  const withStateLock = (fn) => {
    const { dir, statePath } = resolveStatePaths(rootDir);
    fsModule.mkdirSync(dir, { recursive: true, mode: 0o700 });
    return withFileLockSync(statePath, fn, { fsModule });
  };
  const emitOwnerUnblockedNotices = (removed) => {
    for (const entry of removed) {
      const who = String(entry.id) + (entry.label ? " (" + cleanLabel(entry.label) + ")" : "");
      log("[alphaclaw] telegram groups: took " + entry.id + " off the block list because they are now an owner");
      if (typeof notify !== "function") continue;
      Promise.resolve()
        .then(() => notify("Telegram user " + who + " is now one of your agent's owners, so AlphaClaw took them off the block list. Owners can't be blocked; they stay unblocked even if they stop being an owner.", { eventType: "telegram_owner_unblocked", id: "telegram-owner-unblocked-" + entry.id }))
        .catch(() => {});
    }
  };
  // Every rules write takes group-rules.json.lock (never nested with
  // openclaw.json.lock), stores the current owners of every account (the only
  // owners the guard plugin trusts), and takes an owner off the block list
  // with one log line and one owner notice per person it takes off.
  // The join watcher's records (noteSeen) change neither, so they pass
  // syncOwners: false and still save while openclaw.json is not plain JSON.
  const updateState = (mutator, { syncOwners: sync = true } = {}) => {
    let removed = [];
    const result = withStateLock(() => {
      const state = loadState();
      const outcome = mutator(state);
      if (outcome?.write === false) {
        return outcome.value;
      }
      if (sync) {
        const owners = outcome?.owners ?? resolveAllOwnerIds(readCfg());
        state.owners = owners;
        removed = state.blockedSenders.filter((entry) => owners.includes(String(entry.id)));
        state.blockedSenders = state.blockedSenders.filter((entry) => !owners.includes(String(entry.id)));
      }
      writeState({ fsModule, rootDir, state, log });
      return outcome?.value;
    });
    emitOwnerUnblockedNotices(removed);
    return result;
  };

  const list = ({ accountId = "default" } = {}) => {
    const normalizedAccountId = normalizeAccountId(accountId);
    const cfg = readCfg();
    const state = loadState();
    const migrations = state.migrations || {};
    const { target, owners, accountPolicy, groupsMap } = describeAccount({ cfg, state, accountId: normalizedAccountId });
    const ids = new Set([...Object.keys(groupsMap).filter((id) => id !== "*"), ...Object.keys(state.groups), ...Object.keys(state.seen)]);
    for (const id of [...ids]) {
      const resolved = resolveMigratedGroupId(migrations, id);
      if (resolved && resolved !== id && isValidTelegramGroupId(resolved)) ids.add(resolved);
    }
    const groups = [...ids]
      .filter(isValidTelegramGroupId)
      .filter((groupId) => {
        const migratedTarget = resolveMigratedGroupId(migrations, groupId);
        return migratedTarget === groupId || Boolean(groupsMap[groupId]);
      })
      .sort()
      .map((groupId) => {
        const entry = groupsMap[groupId];
        const migratedTarget = resolveMigratedGroupId(migrations, groupId);
        const migratedTo = migratedTarget !== groupId ? migratedTarget : null;
        const migratedFrom = migratedOriginsFor(migrations, groupId);
        const record = resolveEffectiveGroupRecord({ state, groupId, entry, migratedFrom, accountId: normalizedAccountId });
        const seen = state.seen[groupId] || null;
        const mode = derivedMode({ entry, record });
        const staleMigratedIds = migratedFrom.filter((oldId) => Boolean(groupsMap[oldId]));
        const blockedByOtherAccount = mode !== "blocked" && isBlockedByOtherAccount(state.groups[groupId], normalizedAccountId);
        const warnings = [...groupWarnings(mode)];
        if (blockedByOtherAccount) warnings.push({ ...kBlockedByOtherAccountWarning });
        const unfinishedBlockAt = readUnfinishedBlockAt(state.groups[groupId], record);
        const unfinishedOn = unfinishedBlockAccounts(state.groups[groupId]);
        const unfinishedElsewhere = unfinishedOn.length > 0 && !unfinishedOn.includes(normalizedAccountId);
        if (unfinishedElsewhere) {
          warnings.push({
            code: "block_unfinished_other_account",
            title: "A block through another bot account was not fully saved",
            detail:
              "AlphaClaw's group guard ignores this group for every bot account until the block is finished, or another rule is saved, through " +
              unfinishedOn.join(", ") +
              ".",
          });
        }
        if (migratedTo) {
          warnings.push({
            code: "migrated_supergroup",
            title: "Migrated to supergroup " + migratedTo,
            detail:
              "Telegram upgraded this basic group to supergroup " +
              migratedTo +
              ". Manage rules on " +
              migratedTo +
              " instead; saving a rule there removes this stale entry automatically.",
          });
        }
        const trusted = mode === "approved" || mode === "trusted" ? record?.trusted || [] : [];
        const downstream = resolveRowDownstream({ mode, trusted, record, accountId: normalizedAccountId, groupId });
        return {
          groupId,
          title: record?.title || seen?.title || migrations[groupId]?.title || null,
          mode,
          readOnly: mode === "custom" || Boolean(migratedTo),
          inConfig: Boolean(entry),
          rules: entry ? pickOwned(entry) : null,
          requireMention: typeof entry?.requireMention === "boolean" ? entry.requireMention : null,
          trusted,
          downstream,
          warnings,
          topicOverrides: listTopicOverrides(entry),
          revision: groupRevision({ entry, accountPolicy, record, staleMigratedIds, blockedByOtherAccount, unfinishedBlockAt }),
          updatedAt: record?.updatedAt || null,
          seen,
          lastLeftAt: record?.lastLeftAt || null,
          leaveError: record?.leaveError || null,
          pendingBlockAt: (!unfinishedElsewhere && record?.pendingBlockAt) || null,
          blockHeldForAccount: record?.blockHeldForAccount || null,
          ...(migratedTo ? { migratedTo } : {}),
          ...(migratedFrom.length ? { migratedFrom } : {}),
          ...(staleMigratedIds.length ? { staleMigratedIds } : {}),
        };
      });
    return {
      configured: Boolean(target),
      accountId: normalizeAccountId(accountId),
      owners,
      accountPolicy: accountPolicy ?? null,
      visibleReplies: resolveVisibleReplies(cfg),
      blockedSenders: state.blockedSenders,
      blockedSendersRevision: blockedSendersRevision(state.blockedSenders),
      groupGuard: describeGroupGuard(cfg),
      groups,
    };
  };

  // The guard's block covers every bot account, so it is lifted only when
  // OpenClaw also runs the saved rule of each other account in the group.
  const otherAccountsActive = async ({ cfg, groupId, accountId }) => {
    const accounts = Object.entries(cfg?.channels?.telegram?.accounts || {})
      .filter(([, account]) => account?.groups?.[groupId])
      .map(([id]) => normalizeAccountId(id));
    for (const otherId of accounts) {
      if (otherId === accountId) continue;
      const { accountPolicy, groupsMap } = describeAccount({ cfg, state: loadState(), accountId: otherId });
      const probe = await probeGatewayTelegramActivation({ readGatewayRpc, accountId: otherId, cfg, rpcTimeoutMs, now });
      const activation = evaluateGroupActivation({ group: { groupId, inConfig: true }, diskEntry: groupsMap[groupId], accountPolicy, probe, cfg, nowMs: now() });
      if (!activation?.verified) return false;
    }
    return true;
  };

  // The only place a check lifts a block, kept for a rule OpenClaw had not
  // loaded yet. `checked`, `hash` and `configVersion` are what was read before
  // OpenClaw was asked what it runs; openclaw.json is read again here.
  const releaseHeldBlock = ({ groupId, checked, hash, configVersion }) => {
    try {
      return updateState((state) => {
        if (!configVersion || readConfigVersion() !== configVersion) return { write: false, value: false };
        const record = state.groups[groupId];
        const held = record?.blockHeldForAccount;
        if (!held || record.mode === "blocked" || record.accounts?.[held]?.hash !== hash || stableStringify(record) !== stableStringify(checked)) {
          return { write: false, value: false };
        }
        const { pendingBlockAt: _pendingBlockAt, pendingBlockAccounts: _accounts, blockHeldForAccount: _held, ...released } = record;
        state.groups[groupId] = released;
        return { write: true, value: true };
      }, { syncOwners: false });
    } catch (error) {
      log("[alphaclaw] telegram groups: could not lift the held block for group=" + groupId + "; the next check retries: " + String(error?.message || error).slice(0, 200));
      return false;
    }
  };

  // Marks the block to lift once OpenClaw runs the rule accountId just saved.
  // Only an accepted save gets here, so a failed one never lifts a block. A
  // block that another bot account still has to finish is left as it is.
  const keepBlockForRule = ({ groupId, accountId }) => {
    try {
      return updateState((state) => {
        const record = state.groups[groupId];
        if (!isUnfinishedBlock(record)) return { write: false, value: null };
        const others = unfinishedBlockAccounts(record).filter((id) => id !== accountId);
        state.groups[groupId] = others.length
          ? { ...record, pendingBlockAccounts: others }
          : { ...record, pendingBlockAccounts: undefined, blockHeldForAccount: accountId };
        return { write: true, value: others.length ? null : state.groups[groupId] };
      }, { syncOwners: false });
    } catch (error) {
      log("[alphaclaw] telegram groups: the block stays until a rule is saved again for group=" + groupId + ": " + String(error?.message || error).slice(0, 200));
      return null;
    }
  };

  // Run by the join watcher, so a held block is lifted after the gateway loads
  // the saved rule even when nobody opens the Groups page. The watcher's own
  // checks already report a rules file that cannot be read.
  const releaseActivatedBlocks = async () => {
    let state;
    try {
      state = loadState();
    } catch {
      return;
    }
    const accounts = new Set(Object.values(state.groups).map((record) => record?.blockHeldForAccount).filter(Boolean));
    for (const accountId of accounts) await listWithActivation({ accountId });
  };

  const listWithActivation = async ({ accountId = "default" } = {}) => {
    const changesBefore = changes;
    const configVersion = readConfigVersion();
    const base = list({ accountId });
    if (!base.configured) {
      return {
        ...base,
        runtimeActivation: summarizeRuntimeActivation({ probe: null, groups: [] }),
      };
    }
    const cfg = readCfg();
    const state = loadState();
    const { accountPolicy, groupsMap } = describeAccount({ cfg, state, accountId: base.accountId });
    const probe = await probeGatewayTelegramActivation({
      readGatewayRpc,
      accountId: base.accountId,
      cfg,
      rpcTimeoutMs,
      now,
    });
    const nowMs = now();
    const groups = base.groups.map((group) => ({
      ...group,
      activation: evaluateGroupActivation({
        group,
        diskEntry: groupsMap[group.groupId] || null,
        accountPolicy,
        probe,
        cfg,
        nowMs,
        stallAfterMs: activationStallAfterMs,
      }),
    }));
    for (const group of groups) {
      if (group.blockHeldForAccount !== base.accountId || !group.activation?.verified) continue;
      if (!(await otherAccountsActive({ cfg, groupId: group.groupId, accountId: base.accountId }))) continue;
      const released = await mutationLock.runExclusive(async () =>
        changes === changesBefore &&
        releaseHeldBlock({ groupId: group.groupId, checked: state.groups[group.groupId], hash: shortHash(pickOwned(groupsMap[group.groupId])), configVersion }),
      );
      if (released) Object.assign(group, { pendingBlockAt: null, blockHeldForAccount: null });
    }
    const runtimeActivation = summarizeRuntimeActivation({ probe, groups });
    return {
      ...base,
      groups,
      runtimeActivation,
    };
  };

  // Plans a mode change without writing: the before/after of the group's
  // owned keys, every refusal check, and the patch OpenClaw validates.
  const plan = ({ cfg, state, accountId, groupId, body }) => {
    if (!isValidTelegramGroupId(groupId)) throw new TelegramGroupsError("invalid_group_id", "Group id " + JSON.stringify(String(groupId).slice(0, 40)) + " is not a Telegram group id");
    const mode = body?.mode;
    if (!kModes.includes(mode)) throw new TelegramGroupsError("invalid_input", "mode must be one of " + kModes.join(", "));
    const migratedTarget = resolveMigratedGroupId(state.migrations, groupId);
    if (migratedTarget !== groupId) {
      throw new TelegramGroupsError(
        "group_migrated",
        "Group " + groupId + " migrated to supergroup " + migratedTarget + ". Apply the rule to " + migratedTarget + " instead.",
        { extra: { migratedTo: migratedTarget } },
      );
    }
    const { target, owners, accountPolicy, groupsMap } = describeAccount({ cfg, state, accountId });
    if (!target) throw new TelegramGroupsError("telegram_not_configured");
    if (!owners.length) throw new TelegramGroupsError("owner_required", "No owner Telegram id is configured (commands.ownerAllowFrom or the bot's DM allowFrom)");
    if (accountPolicy !== "allowlist") throw new TelegramGroupsError("account_policy", "The account's groupPolicy is " + JSON.stringify(accountPolicy ?? null));
    const trusted = mode === "approved" || mode === "trusted" ? normalizeTrusted(body?.trusted, owners) : [];
    const normalizedAccountId = normalizeAccountId(accountId);
    const entry = groupsMap[groupId];
    const migratedFrom = migratedOriginsFor(state.migrations, groupId);
    const record = resolveEffectiveGroupRecord({ state, groupId, entry, migratedFrom, accountId: normalizedAccountId });
    const staleMigratedIds = migratedFrom.filter((oldId) => Boolean(groupsMap[oldId]));
    const currentMode = derivedMode({ entry, record });
    if (currentMode === "custom" && body?.convert !== true) {
      throw new TelegramGroupsError("custom_config", "Group " + groupId + " has rules AlphaClaw did not write", { extra: { current: pickOwned(entry) } });
    }
    const overrides = listTopicOverrides(entry);
    const loosening = mode === "approved" || mode === "trusted";
    if (loosening && overrides.length && body?.normalizeTopics !== true) {
      throw new TelegramGroupsError("topic_override", "Topics " + overrides.map((item) => item.threadId).join(", ") + " override the group's rules", { extra: { topicOverrides: overrides } });
    }
    if (mode === "approved" && resolveVisibleReplies(cfg) === "message_tool" && cfg?.tools?.message?.crossContext?.allowWithinProvider !== false) {
      throw new TelegramGroupsError("message_tool_replies");
    }
    const owned = buildOwnedKeys({ mode, owners, trusted });
    const nextEntry = { ...(entry || {}) };
    for (const key of kOwnedKeys) delete nextEntry[key];
    Object.assign(nextEntry, owned);
    if (loosening && overrides.length && nextEntry.topics) {
      const topics = {};
      for (const [threadId, topic] of Object.entries(nextEntry.topics)) {
        const kept = { ...topic };
        for (const key of kTopicOverrideKeys) delete kept[key];
        topics[threadId] = kept;
      }
      nextEntry.topics = topics;
    }
    if (nextEntry.enabled !== false) {
      for (const owner of owners) {
        if (nextEntry.toolsBySender?.["id:" + owner] === undefined || (nextEntry.groupPolicy === "allowlist" && !nextEntry.allowFrom?.includes(owner))) {
          throw new TelegramGroupsError("owner_required", "The new rules would leave owner " + owner + " out");
        }
      }
    }
    const nextGroupsMap = { ...groupsMap, [groupId]: nextEntry };
    for (const oldId of staleMigratedIds) delete nextGroupsMap[oldId];
    assertSafeGroups({ groups: nextGroupsMap, accountPolicy });
    const ownRecord = resolveAccountGroupRecord(state.groups[groupId], normalizedAccountId);
    const unchanged =
      staleMigratedIds.length === 0 &&
      Boolean(ownRecord?.mode) &&
      !record?.pendingBlockAt &&
      Boolean(entry) &&
      stableStringify(entry) === stableStringify(nextEntry) &&
      record?.mode === mode &&
      stableStringify(record?.trusted || []) === stableStringify(trusted);
    const groupsPath = target.hasAccounts
      ? "channels.telegram.accounts[" + JSON.stringify(target.normalizedAccountId) + "].groups[" + JSON.stringify(groupId) + "]"
      : "channels.telegram.groups[" + JSON.stringify(groupId) + "]";
    const groupsPatch = { [groupId]: nextEntry };
    for (const oldId of staleMigratedIds) groupsPatch[oldId] = null;
    const patch = target.hasAccounts
      ? { channels: { telegram: { accounts: { [target.normalizedAccountId]: { groups: groupsPatch } } } } }
      : { channels: { telegram: { groups: groupsPatch } } };
    const revisionInput = {
      entry,
      accountPolicy,
      record,
      staleMigratedIds,
      blockedByOtherAccount: currentMode !== "blocked" && isBlockedByOtherAccount(state.groups[groupId], normalizedAccountId),
    };
    return {
      mode,
      currentMode,
      owners,
      trusted,
      entry: entry || null,
      record: record || null,
      nextEntry,
      staleMigratedIds,
      unchanged,
      revision: groupRevision({ ...revisionInput, unfinishedBlockAt: readUnfinishedBlockAt(state.groups[groupId], record) }),
      ruleRevision: groupRevision(revisionInput),
      validation: { patch, replacePaths: [groupsPath] },
      preview: {
        before: entry ? pickOwned(entry) : null,
        after: pickOwned(nextEntry),
        topicsNormalized: loosening && overrides.length > 0,
        ...(staleMigratedIds.length ? { cleanedMigratedIds: staleMigratedIds } : {}),
      },
      warnings: groupWarnings(mode),
    };
  };

  const backup = ({ groupId, accountId, entry, record, staleMigratedEntries = null }) => {
    const { backupsDir } = resolveStatePaths(rootDir);
    fsModule.mkdirSync(backupsDir, { recursive: true, mode: 0o700 });
    const stamp = new Date(now()).toISOString().replace(/[:.]/g, "-");
    const file = path.join(backupsDir, stamp + "_" + groupId + ".json");
    const payload = { at: new Date(now()).toISOString(), accountId, groupId, entry: entry ?? null, record: record ?? null };
    if (staleMigratedEntries && Object.keys(staleMigratedEntries).length) payload.staleMigratedEntries = staleMigratedEntries;
    writeFileAtomic(file, JSON.stringify(payload, null, 2) + "\n", { fsModule });
    const names = fsModule.readdirSync(backupsDir).filter((name) => name.endsWith(".json")).sort();
    for (const name of names.slice(0, Math.max(0, names.length - kMaxBackups))) {
      try {
        fsModule.unlinkSync(path.join(backupsDir, name));
      } catch {}
    }
    return file;
  };

  const leaveGroup = async (groupId, { allowMigrationHop = true } = {}) => {
    if (!telegramApi?.leaveChat) return { ok: false, error: "No Telegram API to leave with" };
    let lastError = "";
    for (let attempt = 1; attempt <= kLeaveAttempts; attempt += 1) {
      try {
        await telegramApi.leaveChat(groupId);
        return { ok: true };
      } catch (error) {
        const message = String(error?.message || error);
        const migratedTo =
          error?.parameters?.migrate_to_chat_id != null ? String(error.parameters.migrate_to_chat_id) : "";
        if (allowMigrationHop && isValidTelegramGroupId(migratedTo) && migratedTo !== groupId) {
          try {
            noteMigration({ oldGroupId: groupId, newGroupId: migratedTo });
          } catch {}
          const canonicalLeave = await leaveGroup(migratedTo, { allowMigrationHop: false });
          return { ...canonicalLeave, migratedTo };
        }
        if (/not a member|chat not found|kicked|bot is not a participant|PEER_ID_INVALID/i.test(message)) {
          return { ok: true, alreadyGone: true };
        }
        lastError = message.slice(0, 200);
        if (attempt < kLeaveAttempts) await sleep(500 * attempt);
      }
    }
    return { ok: false, error: lastError };
  };

  const patchRecord = (groupId, patch) =>
    updateState((state) => {
      state.groups[groupId] = { ...(state.groups[groupId] || {}), ...patch };
      return { write: true, value: state.groups[groupId] };
    });

  const setPolicy = async ({
    accountId = "default",
    groupId,
    body = {},
    ifMatch = "",
    dryRun = false,
    actor = { type: "human" },
  } = {}) => {
    if (actor && actor.type !== "human") {
      throw new TelegramGroupsError("humans_only");
    }
    const effectiveActor = { type: "human" };
    if (dryRun) {
      const cfg = readCfg();
      const state = loadState();
      const planned = plan({ cfg, state, accountId, groupId, body });
      if (typeof validatePatch !== "function") throw new TelegramGroupsError("validator_unavailable", "No OpenClaw config check is wired");
      const verdict = await validatePatch(planned.validation);
      if (!verdict?.ok) throw new TelegramGroupsError("config_invalid", (verdict?.errors || []).join("; ").slice(0, 800) || "OpenClaw rejected the change");
      return { changed: false, dryRun: true, mode: planned.mode, preview: planned.preview, revision: planned.revision, owners: planned.owners, warnings: planned.warnings };
    }

    const normalizedAccountId = normalizeAccountId(accountId);
    const {
      planned,
      blocking,
      changed,
      backupPath,
      cleanedMigratedIds,
      priorHostMayHoldGrant,
      priorPendingRevokeIds,
      nonBlockingAfter,
      nonBlockingActivation,
    } = await changeRules(async () => {
      const cfg = readCfg();
      const state = loadState();
      const planned = plan({ cfg, state, accountId, groupId, body });
      const blocking = planned.mode === "blocked";
      const loosening = planned.mode === "trusted" || planned.mode === "approved";
      const consentPeopleIds =
        planned.mode === "trusted" ? planned.trusted.map((person) => String(person.id)) : [];
      const priorDownstream = readAccountDownstream(planned.record, normalizedAccountId, groupId);
      const priorGrantedIds =
        priorDownstream?.state === "granted" && Array.isArray(priorDownstream.people)
          ? [...priorDownstream.people].map(String).sort((a, b) => a.localeCompare(b))
          : [];
      const priorHadHostGrant = priorDownstream?.state === "granted";
      const priorRevokePending = priorDownstream?.state === kRevokePendingState;
      const priorPendingRevokeIds =
        priorRevokePending && Array.isArray(priorDownstream.groupIds)
          ? priorDownstream.groupIds.filter(isValidTelegramGroupId)
          : [];
      const priorHostMayHoldGrant = priorHadHostGrant || priorRevokePending;
      const wantsGrant = planned.mode === "trusted" && consentPeopleIds.length > 0;
      const alreadyGrantedSamePeople =
        priorHadHostGrant &&
        stableStringify(priorGrantedIds) === stableStringify([...consentPeopleIds].sort((a, b) => a.localeCompare(b)));
      const needsHostGrant = hasHostConsent && wantsGrant && !alreadyGrantedSamePeople;
      const needsHostRevoke = hasHostConsent && !wantsGrant && priorHostMayHoldGrant;
      const needsWrite = !planned.unchanged || needsHostGrant || (needsHostRevoke && !blocking);

      // A block may be retried from a page read before it started; any other
      // save from that page would undo a block its owner has not seen.
      const revisionKey = (planResult) => (blocking ? planResult.ruleRevision : planResult.revision);
      const wanted = String(ifMatch || "").replace(/^W\//, "").replace(/"/g, "").trim();
      if (needsWrite) {
        if (!wanted) throw new TelegramGroupsError("revision_required", "", { extra: { revision: planned.revision } });
        if (wanted !== planned.revision && wanted !== revisionKey(planned)) throw new TelegramGroupsError("revision_mismatch", "Revision " + wanted + " is not the current " + planned.revision, { extra: { revision: planned.revision } });
      }
      if (typeof validatePatch !== "function") throw new TelegramGroupsError("validator_unavailable", "No OpenClaw config check is wired");
      const verdict = await validatePatch(planned.validation);
      if (!verdict?.ok) throw new TelegramGroupsError("config_invalid", (verdict?.errors || []).join("; ").slice(0, 800) || "OpenClaw rejected the change");

      const latestCfg = readCfg();
      const latestState = loadState();
      const postValidateMigrated = resolveMigratedGroupId(latestState.migrations, groupId);
      if (postValidateMigrated !== groupId) {
        throw new TelegramGroupsError(
          "group_migrated",
          "Group " + groupId + " migrated to supergroup " + postValidateMigrated + ". Apply the rule to " + postValidateMigrated + " instead.",
          { extra: { migratedTo: postValidateMigrated } },
        );
      }
      const postValidatePlan = plan({ cfg: latestCfg, state: latestState, accountId, groupId, body });
      if (needsWrite && postValidatePlan.revision !== planned.revision) {
        throw new TelegramGroupsError("revision_mismatch", "The group changed while saving", {
          extra: { revision: postValidatePlan.revision },
        });
      }

      // A title in the request is ignored: the page shows Telegram's own name
      // (telegram-display-names.js), and echoing a displayed name back into
      // the rules file kept stale names alive. A title already stored stays.
      const title = planned.record?.title || latestState.groups[groupId]?.title;
      let backupPath = null;
      let changed = false;
      let cleanedMigratedIds = [];
      let hostConsentApplied = null;
      let configWritten = false;
      let stateWritten = false;
      let configRollbackSnapshot = null;
      let stateRollbackSnapshot = null;

      const holdBlock =
        !blocking &&
        typeof readGatewayRpc === "function" &&
        (isBlockedGroupRecord(latestState.groups[groupId]) || isBlockedGroupRecord(planned.record));

      let nextDownstream = null;
      if (wantsGrant) {
        nextDownstream = hasHostConsent
          ? buildGrantedDownstream(consentPeopleIds)
          : buildNotConnectedDownstream(kNoHostHookHumanStep);
      } else if (planned.mode === "approved") {
        nextDownstream = buildNotConnectedDownstream(
          hasHostConsent ? kHostApprovedNotToldHumanStep : kNoHostHookHumanStep,
        );
      }

      const rollbackHostConsent = async (people = hostConsentApplied?.priorGrantedIds) => {
        if (!hostConsentApplied || !hasHostConsent) return true;
        try {
          const compensating =
            people.length > 0
              ? buildHostConsentEnvelope({
                  phase: "grant",
                  accountId: normalizedAccountId,
                  groupId,
                  people,
                })
              : buildHostConsentEnvelope({
                  phase: "revoke",
                  accountId: normalizedAccountId,
                  groupId,
                });
          await invokeHostConsent({ envelope: compensating, actor: effectiveActor });
          hostConsentApplied = null;
          return true;
        } catch {
          log("[alphaclaw] telegram groups: failed to roll back host consent for group=" + groupId);
          return false;
        }
      };

      const rollbackOpenclawConfig = () => {
        if (!configWritten || !configRollbackSnapshot) return true;
        try {
          updateOpenclawConfig({
            fsModule,
            openclawDir,
            mutate: (fresh) => {
              const target = resolveTarget(fresh, accountId);
              if (!target) throw new Error("Telegram config missing during rollback");
              const container = target.hasAccounts
                ? fresh.channels.telegram.accounts[target.normalizedAccountId]
                : fresh.channels.telegram;
              const restoredGroups = { ...(container.groups || {}) };
              if (configRollbackSnapshot.hadEntry) {
                restoredGroups[groupId] = structuredClone(configRollbackSnapshot.prevEntry);
              } else {
                delete restoredGroups[groupId];
              }
              for (const [oldId, oldEntry] of Object.entries(configRollbackSnapshot.prevStaleEntries)) {
                restoredGroups[oldId] = structuredClone(oldEntry);
              }
              if (!configRollbackSnapshot.hadGroupsKey && Object.keys(restoredGroups).length === 0) {
                delete container.groups;
              } else {
                container.groups = restoredGroups;
              }
            },
          });
          configWritten = false;
          return true;
        } catch {
          log("[alphaclaw] telegram groups: failed to roll back openclaw.json for group=" + groupId);
          return false;
        }
      };

      const rollbackGroupState = () => {
        if (!stateWritten || !stateRollbackSnapshot) return true;
        try {
          updateState(
            (nextState) => {
              if (stateRollbackSnapshot.hadRecord) {
                nextState.groups[groupId] = structuredClone(stateRollbackSnapshot.prevRecord);
              } else {
                delete nextState.groups[groupId];
              }
              for (const [oldId, rec] of Object.entries(stateRollbackSnapshot.prevOriginGroups)) {
                nextState.groups[oldId] = structuredClone(rec);
              }
              for (const [oldId, seenRec] of Object.entries(stateRollbackSnapshot.prevOriginSeen)) {
                nextState.seen[oldId] = structuredClone(seenRec);
              }
              return { write: true, value: null };
            },
            { syncOwners: false },
          );
          stateWritten = false;
          return true;
        } catch {
          log("[alphaclaw] telegram groups: failed to roll back group-rules.json for group=" + groupId);
          return false;
        }
      };

      let rollbackFinalized = false;
      const rollbackMutations = async () => {
        rollbackFinalized = true;
        const cfgOk = rollbackOpenclawConfig();
        const stateOk = rollbackGroupState();
        const hostOk = await rollbackHostConsent();
        return cfgOk && stateOk && hostOk;
      };

      // What a save that failed after it reached openclaw.json did to access,
      // in OpenClaw's rules and in the host's list. Every shape the old access
      // can come from is read by telegram-group-access.js. A group the guard
      // holds blocked is let back in by any approved or trusted save.
      const { target: accountTarget } = describeAccount({ cfg: latestCfg, state: latestState, accountId });
      const guardHeld = isBlockedGroupRecord(latestState.groups[groupId]) || isBlockedGroupRecord(planned.record);
      const rulesBefore = resolveTelegramGroupRules({ target: accountTarget, groupId, migratedFrom: planned.staleMigratedIds });
      const ruleAfter = { entry: planned.nextEntry, listed: true, senders: [] };
      const hostPeopleKept = priorGrantedIds.filter((id) => consentPeopleIds.includes(id));
      // The host was never told about anyone under a rule AlphaClaw did not
      // write, so telling it about people that rule already let in adds nothing.
      const ruleWasOurs = !["custom", "waiting"].includes(planned.currentMode);
      const compareAccess = () => {
        if (!loosening) return { gained: false, configLost: false, hostLost: false };
        const config = compareTelegramGroupAccess({ before: rulesBefore, after: ruleAfter, owners: planned.owners });
        return {
          gained:
            config.gained ||
            guardHeld ||
            (needsHostGrant && ruleWasOurs && hostPeopleKept.length < consentPeopleIds.length),
          configLost: config.lost,
          hostLost: (needsHostGrant || needsHostRevoke) && hostPeopleKept.length < priorGrantedIds.length,
        };
      };

      // A failed save that both added and took away access: undo it to the
      // lower of the old and new access instead of to the old rule, so nobody
      // gets back what was taken and nobody keeps what was never activated.
      const keepOnlyRemovals = async ({ configLost }) => {
        rollbackFinalized = true;
        let retained = null;
        if (configLost) {
          const { topics, ...rule } = keepRemovedTelegramGroupAccess({
            before: rulesBefore[0],
            after: ruleAfter,
            trusted: [...(planned.record?.trusted || []), ...planned.trusted],
            owners: planned.owners,
          });
          const entry = { ...planned.entry, ...(topics ? { topics } : {}) };
          for (const key of kOwnedKeys) delete entry[key];
          Object.assign(entry, buildOwnedKeys({ ...rule, owners: planned.owners }));
          retained = { ...rule, hash: shortHash(pickOwned(entry)), updatedAt: new Date(now()).toISOString() };
          configRollbackSnapshot = { ...configRollbackSnapshot, hadEntry: true, prevEntry: entry, prevStaleEntries: {} };
        }
        const cfgOk = rollbackOpenclawConfig();
        const hostOk = hostPeopleKept.length === consentPeopleIds.length || (await rollbackHostConsent(hostPeopleKept));
        const hostPeople = hostOk ? hostPeopleKept : consentPeopleIds;
        // The new rule is still on disk, so its own record stays with it, with
        // the people the host was left with.
        if (!cfgOk) {
          if (hasHostConsent) {
            try {
              updateState((state) => {
                const account = state.groups[groupId]?.accounts?.[normalizedAccountId];
                if (!account) return { write: false };
                if (hostPeople.length) account.downstream = { ...buildGrantedDownstream(hostPeople), groupId };
                else delete account.downstream;
                return { write: true };
              }, { syncOwners: false });
            } catch {
              log("[alphaclaw] telegram groups: could not record the host's list for group=" + groupId);
            }
          }
          return false;
        }
        try {
          const savedRecord = loadState().groups[groupId];
          const prevRecord = stateRollbackSnapshot?.prevRecord || savedRecord || {};
          const { downstream: savedDownstream, ...prevAccount } =
            prevRecord.accounts?.[normalizedAccountId] || savedRecord?.accounts?.[normalizedAccountId] || {};
          const downstream = !hasHostConsent
            ? savedDownstream
            : hostPeople.length
              ? { ...buildGrantedDownstream(hostPeople), groupId }
              : null;
          stateRollbackSnapshot = {
            hadRecord: true,
            prevRecord: {
              ...prevRecord,
              ...(prevRecord.mode === "blocked" ? {} : retained),
              ...(planned.record?.pendingBlockAt ? { pendingBlockAt: planned.record.pendingBlockAt } : {}),
              accounts: {
                ...(retained && savedRecord ? savedRecord : prevRecord).accounts,
                [normalizedAccountId]: { ...prevAccount, ...retained, ...(downstream ? { downstream } : {}) },
              },
            },
            prevOriginGroups: retained ? {} : stateRollbackSnapshot?.prevOriginGroups || {},
            prevOriginSeen: retained ? {} : stateRollbackSnapshot?.prevOriginSeen || {},
          };
          stateWritten = true;
        } catch {
          log("[alphaclaw] telegram groups: could not re-read group-rules.json for group=" + groupId);
          return false;
        }
        return rollbackGroupState() && cfgOk && hostOk;
      };

      // Step 4: Notify the host consent hook BEFORE touching openclaw.json,
      // group-rules.json, or backups. If the host refuses, zero files are
      // modified and OpenClaw never momentarily admits the group.
      if (needsHostGrant) {
        const grantEnvelope = buildHostConsentEnvelope({
          phase: "grant",
          accountId: normalizedAccountId,
          groupId,
          people: consentPeopleIds,
        });
        await invokeHostConsent({ envelope: grantEnvelope, actor: effectiveActor });
        hostConsentApplied = { phase: "grant", priorGrantedIds };
      } else if (!blocking && needsHostRevoke) {
        for (const idToRevoke of [...new Set([groupId, ...priorPendingRevokeIds])]) {
          const revokeEnvelope = buildHostConsentEnvelope({
            phase: "revoke",
            accountId: normalizedAccountId,
            groupId: idToRevoke,
          });
          await invokeHostConsent({ envelope: revokeEnvelope, actor: effectiveActor });
        }
        hostConsentApplied = { phase: "revoke", priorGrantedIds };
      }

      let nonBlockingAfter = null;
      let nonBlockingActivation = null;
      try {
      if (needsWrite) {
        let writtenNextEntry = planned.nextEntry;
        if (!planned.unchanged) {
          const { groupsMap } = describeAccount({ cfg: latestCfg, state: latestState, accountId });
          const staleMigratedEntries = {};
          for (const oldId of planned.staleMigratedIds) {
            if (groupsMap[oldId]) staleMigratedEntries[oldId] = groupsMap[oldId];
          }
          backupPath = backup({
            groupId,
            accountId,
            entry: planned.entry,
            record: latestState.groups[groupId] || planned.record || undefined,
            staleMigratedEntries,
          });
          const hadPendingBlockBefore = Boolean(latestState.groups[groupId]?.pendingBlockAt);
          // Blocking is a tightening: the plugin starts dropping the group the
          // moment the state says so, before the config write lands.
          if (blocking) {
            patchRecord(groupId, startBlock({ record: latestState.groups[groupId], accountId: normalizedAccountId, at: new Date(now()).toISOString() }));
          }
          let written;
          try {
            written = updateOpenclawConfig({
              fsModule,
              openclawDir,
              mutate: (fresh) => {
                const again = plan({ cfg: fresh, state: loadState(), accountId, groupId, body });
                if (revisionKey(again) !== revisionKey(planned)) throw new TelegramGroupsError("revision_mismatch", "The group changed while saving", { extra: { revision: again.revision } });
                const target = resolveTarget(fresh, accountId);
                const container = target.hasAccounts ? fresh.channels.telegram.accounts[target.normalizedAccountId] : fresh.channels.telegram;
                const existingGroups = container.groups || {};
                const hadEntry = Object.prototype.hasOwnProperty.call(existingGroups, groupId);
                const prevStaleEntries = {};
                for (const oldId of again.staleMigratedIds) {
                  if (Object.prototype.hasOwnProperty.call(existingGroups, oldId)) {
                    prevStaleEntries[oldId] = structuredClone(existingGroups[oldId]);
                  }
                }
                configRollbackSnapshot = {
                  hadGroupsKey: Object.prototype.hasOwnProperty.call(container, "groups"),
                  hadEntry,
                  prevEntry: hadEntry ? structuredClone(existingGroups[groupId]) : null,
                  prevStaleEntries,
                };
                const nextGroups = { ...existingGroups, [groupId]: again.nextEntry };
                for (const oldId of again.staleMigratedIds) delete nextGroups[oldId];
                container.groups = nextGroups;
                assertSafeGroups({ groups: container.groups, accountPolicy: resolveAccountGroupPolicy({ cfg: fresh, ...target, accountConfig: container }) });
                return { nextEntry: again.nextEntry, cleanedMigratedIds: again.staleMigratedIds };
              },
            });
            configWritten = true;
            writtenNextEntry = written.nextEntry;
            cleanedMigratedIds = written.cleanedMigratedIds || [];
          } catch (error) {
            const problem = toTelegramGroupsError(error);
            if (blocking && problem.code === "group_migrated" && !hadPendingBlockBefore) {
              try {
                updateState(
                  (nextState) => {
                    const rec = nextState.groups[groupId];
                    if (!rec) return { write: false, value: null };
                    const nextRec = { ...rec };
                    delete nextRec.pendingBlockAt;
                    delete nextRec.pendingBlockAccounts;
                    if (Object.keys(nextRec).length === 0) delete nextState.groups[groupId];
                    else nextState.groups[groupId] = nextRec;
                    return { write: true, value: nextState.groups[groupId] || null };
                  },
                  { syncOwners: false },
                );
              } catch {}
              throw problem;
            }
            if (!blocking) throw error;
            // A block whose config write failed still drops the group (the state
            // already says blocked): report it as partial so a retry finishes it.
            throw new TelegramGroupsError(problem.code, problem.message, { sideEffects: "partial", extra: problem.extra });
          }
        }

        updateState((nextState) => {
            const hadRecord = Object.prototype.hasOwnProperty.call(nextState.groups, groupId);
            const originsToClean = new Set([...cleanedMigratedIds, ...migratedOriginsFor(nextState.migrations, groupId)]);
            const prevOriginGroups = {};
            const prevOriginSeen = {};
            for (const oldId of originsToClean) {
              if (Object.prototype.hasOwnProperty.call(nextState.groups, oldId)) {
                prevOriginGroups[oldId] = structuredClone(nextState.groups[oldId]);
              }
              if (Object.prototype.hasOwnProperty.call(nextState.seen, oldId)) {
                prevOriginSeen[oldId] = structuredClone(nextState.seen[oldId]);
              }
            }
            stateRollbackSnapshot = {
              hadRecord,
              prevRecord: hadRecord ? structuredClone(nextState.groups[groupId]) : null,
              prevOriginGroups,
              prevOriginSeen,
            };
            const existingGroup = isPlainObject(nextState.groups[groupId]) ? nextState.groups[groupId] : {};
            const nowIso = new Date(now()).toISOString();
            const entryHash = shortHash(pickOwned(writtenNextEntry));
            const mergedAccounts = mergeAccountRecords(
              ...[...originsToClean].map((oldId) => nextState.groups[oldId]?.accounts),
              existingGroup.accounts,
            );
            const savedDownstream = nextDownstream
              ? { ...nextDownstream, groupId }
              : blocking && hasHostConsent && priorHostMayHoldGrant
                ? { state: kRevokePendingState, groupId, groupIds: [...new Set([groupId, ...priorPendingRevokeIds])] }
                : null;
            mergedAccounts[normalizedAccountId] = {
              mode: planned.mode,
              trusted: planned.trusted,
              hash: entryHash,
              updatedAt: nowIso,
              ...(savedDownstream ? { downstream: savedDownstream } : {}),
            };
            const priorBlockedAt = planned.record?.blockedAt || existingGroup.blockedAt;
            const nextGroupRecord = {
              ...existingGroup,
              mode: planned.mode,
              trusted: planned.trusted,
              hash: entryHash,
              updatedAt: nowIso,
              ...(title ? { title } : {}),
              // The guard keeps a block until this save is accepted, and then
              // until OpenClaw is seen running the saved rule. See keepBlockForRule.
              ...(holdBlock
                ? {
                    pendingBlockAt: existingGroup.pendingBlockAt || planned.record?.pendingBlockAt || nowIso,
                    pendingBlockAccounts: [...new Set([...unfinishedBlockAccounts(existingGroup), normalizedAccountId])],
                    blockHeldForAccount: undefined,
                  }
                : keepOtherUnfinishedBlocks(existingGroup, normalizedAccountId)),
              ...(blocking
                ? { blockedAt: priorBlockedAt || nowIso }
                : { blockedAt: undefined, leaveError: undefined }),
              accounts: mergedAccounts,
            };
            delete nextGroupRecord.downstream;
            nextState.groups[groupId] = nextGroupRecord;
            for (const oldId of originsToClean) {
              delete nextState.groups[oldId];
              delete nextState.seen[oldId];
            }
            return { write: true, value: nextState.groups[groupId] };
          });
        stateWritten = true;
        syncOwners();
        changed = true;
        log(
          "[alphaclaw] telegram groups: group=" +
            groupId +
            " mode=" +
            planned.mode +
            " from=" +
            planned.currentMode +
            " trusted=" +
            planned.trusted.length +
            (cleanedMigratedIds.length ? " cleanedMigrated=" + cleanedMigratedIds.join(",") : ""),
        );
      }

      if (!blocking) {
        const configVersion = readConfigVersion();
        const afterCfg = readCfg();
        const afterState = loadState();
        const { accountPolicy: afterPolicy, groupsMap: afterGroupsMap } = describeAccount({
          cfg: afterCfg,
          state: afterState,
          accountId,
        });
        const afterRow = list({ accountId }).groups.find((group) => group.groupId === groupId);
        nonBlockingAfter = afterRow;
        const diskEntry = afterGroupsMap[groupId] || null;
        if (afterRow) {
          let activationError = null;
          let othersActive = false;
          try {
            if (typeof readGatewayRpc === "function") {
              const verified = await waitForGroupActivation({
                readGatewayRpc,
                accountId: normalizedAccountId,
                group: { ...afterRow, pendingBlockAt: null },
                diskEntry,
                accountPolicy: afterPolicy,
                cfg: afterCfg,
                waitMs: activationWaitMs,
                pollMs: activationPollMs,
                rpcTimeoutMs,
                sleep,
                now,
              });
              nonBlockingActivation = verified.activation;
              othersActive =
                holdBlock &&
                Boolean(nonBlockingActivation?.verified) &&
                (await otherAccountsActive({ cfg: afterCfg, groupId, accountId: normalizedAccountId }));
            } else {
              nonBlockingActivation = evaluateGroupActivation({
                group: afterRow,
                diskEntry,
                accountPolicy: afterPolicy,
                probe: null,
                cfg: afterCfg,
                nowMs: now(),
                stallAfterMs: activationStallAfterMs,
              });
            }
          } catch (error) {
            activationError = error;
          }
          const didMutate = configWritten || stateWritten || Boolean(hostConsentApplied);
          if (didMutate && (activationError || nonBlockingActivation?.state === "failed")) {
            const access = compareAccess();
            const errorDetail = activationError
              ? redactSecretText(String(activationError?.message || activationError)).replace(/[\r\n]+/g, " ").trim().slice(0, 300)
              : "";
            const describeUndone = (prefix) =>
              typeof nonBlockingActivation?.detail === "string"
                ? {
                    ...nonBlockingActivation,
                    detail: nonBlockingActivation.detail.replace(kSavedButDetailPattern, prefix),
                    action: nonBlockingActivation.action?.replace(kNextStartNote + " ", ""),
                  }
                : nonBlockingActivation;
            if (!access.gained) {
              if (activationError) {
                nonBlockingActivation = describeActivationCheckFailure({ detail: errorDetail, checkedAt: new Date(now()).toISOString() });
              }
              log("[alphaclaw] telegram groups: group=" + groupId + " was kept for the next gateway start; OpenClaw could not activate it now");
            } else if (access.configLost || access.hostLost) {
              const settled = await keepOnlyRemovals(access);
              const failedActivation = describeUndone(
                settled ? "Only the removed access was saved, because " : "AlphaClaw could not finish undoing the new access. The change was not activated because ",
              );
              throw new TelegramGroupsError(
                settled ? "activation_partly_saved" : "activation_undo_incomplete",
                errorDetail || failedActivation?.detail || "OpenClaw runtime activation failed",
                { sideEffects: "partial", extra: failedActivation ? { activation: failedActivation } : null },
              );
            } else {
              const allRolledBack = await rollbackMutations();
              const failedActivation = allRolledBack ? describeUndone("Rolled back because ") : nonBlockingActivation;
              throw new TelegramGroupsError(
                "activation_failed",
                errorDetail || failedActivation?.detail || failedActivation?.summary || "OpenClaw runtime activation failed",
                {
                  sideEffects: allRolledBack ? "none" : "partial",
                  extra: failedActivation ? { activation: failedActivation } : null,
                },
              );
            }
          } else if (activationError) throw activationError;
          if (holdBlock && stateWritten) {
            const held = keepBlockForRule({ groupId, accountId: normalizedAccountId });
            if (held && othersActive) releaseHeldBlock({ groupId, checked: held, hash: shortHash(pickOwned(diskEntry)), configVersion });
            nonBlockingAfter = list({ accountId }).groups.find((group) => group.groupId === groupId);
          }
        }
      }
      } catch (error) {
        const hadMutation = configWritten || stateWritten || Boolean(hostConsentApplied);
        if (!blocking && !rollbackFinalized && hadMutation) {
          const problem = toTelegramGroupsError(error);
          // Once the new rule is in openclaw.json, access it took away stays
          // taken whatever failed next. Before that nothing was taken away.
          const access = configWritten || planned.unchanged ? compareAccess() : { gained: true };
          let allRolledBack = false;
          if (access.gained) {
            if (access.configLost || access.hostLost) await keepOnlyRemovals(access);
            else allRolledBack = await rollbackMutations();
          } else if (needsHostGrant && !stateWritten && hostPeopleKept.length < consentPeopleIds.length) {
            // Nothing records who the host was told about, so a later removal
            // could not take them off its list again.
            await rollbackHostConsent(hostPeopleKept);
          }
          throw new TelegramGroupsError(problem.code, problem.message, {
            sideEffects: allRolledBack ? "none" : "partial",
            extra: problem.extra,
          });
        }
        throw error;
      }

      return {
        planned,
        blocking,
        changed,
        backupPath,
        cleanedMigratedIds,
        priorHostMayHoldGrant,
        priorPendingRevokeIds,
        nonBlockingAfter,
        nonBlockingActivation,
      };
    });

    let leave = null;
    let finalCleanedMigratedIds = cleanedMigratedIds;
    // A block always lands in OpenClaw first; telling the host is best-effort.
    // The state write that blocks the row also records the grant as still to be
    // revoked, every exit of the block path runs this, the record is cleared
    // only once the host confirms, and the next block of that row sends it again.
    const revokeHostGrantAfterBlock = async () => {
      if (!blocking || !hasHostConsent) return;
      const blockedGroupId = leave?.migratedTo || groupId;
      await changeRules(async () => {
        let currentState = null;
        try {
          currentState = loadState();
        } catch {
          log(
            "[alphaclaw] telegram groups: best-effort host consent revoke skipped; could not re-read state for group=" +
              blockedGroupId,
          );
          return;
        }
        const recordedIds = [blockedGroupId, groupId].flatMap((id) => {
          const recorded = readAccountDownstream(currentState.groups[id], normalizedAccountId, id);
          return recorded?.state === kRevokePendingState ? hostGrantIds(recorded) : [];
        });
        const revokeIds = [
          ...new Set([
            ...(priorHostMayHoldGrant ? [groupId, blockedGroupId, ...priorPendingRevokeIds] : []),
            ...recordedIds,
          ]),
        ];
        if (!revokeIds.length) return;
        const failedIds = [];
        for (const idToRevoke of revokeIds) {
          const currentDownstream = readAccountDownstream(currentState.groups[idToRevoke], normalizedAccountId, idToRevoke);
          if (currentDownstream?.state === "granted") {
            continue;
          }
          try {
            await invokeHostConsent({
              envelope: buildHostConsentEnvelope({
                phase: "revoke",
                accountId: normalizedAccountId,
                groupId: idToRevoke,
              }),
              actor: effectiveActor,
            });
          } catch {
            failedIds.push(idToRevoke);
            log("[alphaclaw] telegram groups: best-effort host consent revoke failed after blocking group=" + idToRevoke);
          }
        }
        try {
          updateState(
            (nextState) => {
              if (failedIds.length) {
                const markerId = [blockedGroupId, groupId].find(
                  (id) => nextState.groups[id]?.accounts?.[normalizedAccountId]?.mode === "blocked",
                );
                if (!markerId) return { write: false, value: null };
                nextState.groups[markerId].accounts[normalizedAccountId].downstream = {
                  state: kRevokePendingState,
                  groupId: markerId,
                  groupIds: failedIds,
                };
                return { write: true, value: null };
              }
              let cleared = false;
              for (const id of new Set([blockedGroupId, groupId])) {
                const account = nextState.groups[id]?.accounts?.[normalizedAccountId];
                if (account?.downstream?.state === kRevokePendingState) {
                  delete account.downstream;
                  cleared = true;
                }
              }
              return { write: cleared, value: null };
            },
            { syncOwners: false },
          );
        } catch {
          log("[alphaclaw] telegram groups: could not record the pending host consent revoke for group=" + blockedGroupId);
        }
      });
    };
    if (blocking) {
      leave = await leaveGroup(groupId);
      const leavePatch = leave.ok
        ? { lastLeftAt: new Date(now()).toISOString(), leaveError: undefined }
        : { leaveError: leave.error };
      if (leave.migratedTo && leave.migratedTo !== groupId) {
        const canonicalId = leave.migratedTo;
        try {
          await changeRules(async () => {
            if (typeof validatePatch !== "function") {
              throw new TelegramGroupsError("validator_unavailable", "No OpenClaw config check is wired");
            }
            const preCfg = readCfg();
            const preState = loadState();
            const preTarget = resolveTarget(preCfg, accountId);
            if (!preTarget) throw new TelegramGroupsError("telegram_not_configured", "Telegram is not configured");
            const preContainer = preTarget.hasAccounts
              ? preCfg.channels.telegram.accounts[preTarget.normalizedAccountId]
              : preCfg.channels.telegram;
            const blockedOwned = buildOwnedKeys({ mode: "blocked", owners: planned.owners, trusted: [] });
            const plannedCanonical = { ...(preContainer.groups?.[canonicalId] || {}) };
            for (const key of kOwnedKeys) delete plannedCanonical[key];
            Object.assign(plannedCanonical, blockedOwned);
            const plannedGroups = { ...(preContainer.groups || {}), [canonicalId]: plannedCanonical };
            delete plannedGroups[groupId];
            assertSafeGroups({
              groups: plannedGroups,
              accountPolicy: resolveAccountGroupPolicy({ cfg: preCfg, ...preTarget, accountConfig: preContainer }),
            });
            backup({
              groupId: canonicalId,
              accountId,
              entry: preContainer.groups?.[canonicalId] || null,
              record: preState.groups[canonicalId],
              staleMigratedEntries: preContainer.groups?.[groupId]
                ? { [groupId]: preContainer.groups[groupId] }
                : {},
            });
            // Fail closed before mutating openclaw.json: the bot already left
            // canonicalId, so group-guard must drop canonicalId immediately even
            // if config validation or the config write fails.
            patchRecord(canonicalId, {
              ...startBlock({ record: preState.groups[canonicalId], accountId: normalizedAccountId, at: new Date(now()).toISOString() }),
              migratedFrom: groupId,
            });
            const canonicalGroupsPath = preTarget.hasAccounts
              ? "channels.telegram.accounts[" +
                JSON.stringify(preTarget.normalizedAccountId) +
                "].groups[" +
                JSON.stringify(canonicalId) +
                "]"
              : "channels.telegram.groups[" + JSON.stringify(canonicalId) + "]";
            const canonicalGroupsPatch = { [canonicalId]: plannedCanonical, [groupId]: null };
            const canonicalValidationPatch = preTarget.hasAccounts
              ? {
                  channels: {
                    telegram: {
                      accounts: { [preTarget.normalizedAccountId]: { groups: canonicalGroupsPatch } },
                    },
                  },
                }
              : { channels: { telegram: { groups: canonicalGroupsPatch } } };
            const canonicalVerdict = await validatePatch({
              patch: canonicalValidationPatch,
              replacePaths: [canonicalGroupsPath],
            });
            if (!canonicalVerdict?.ok) {
              throw new TelegramGroupsError(
                "config_invalid",
                (canonicalVerdict?.errors || []).join("; ").slice(0, 800) || "OpenClaw rejected the change",
              );
            }
            updateOpenclawConfig({
              fsModule,
              openclawDir,
              mutate: (fresh) => {
                const target = resolveTarget(fresh, accountId);
                if (!target) throw new TelegramGroupsError("telegram_not_configured", "Telegram is not configured");
                const container = target.hasAccounts
                  ? fresh.channels.telegram.accounts[target.normalizedAccountId]
                  : fresh.channels.telegram;
                const nextCanonical = { ...(container.groups?.[canonicalId] || {}) };
                for (const key of kOwnedKeys) delete nextCanonical[key];
                Object.assign(nextCanonical, blockedOwned);
                const nextGroups = { ...(container.groups || {}), [canonicalId]: nextCanonical };
                delete nextGroups[groupId];
                container.groups = nextGroups;
                assertSafeGroups({
                  groups: container.groups,
                  accountPolicy: resolveAccountGroupPolicy({ cfg: fresh, ...target, accountConfig: container }),
                });
                return { nextCanonical };
              },
            });
            updateState((nextState) => {
              const prevCanonical = isPlainObject(nextState.groups[canonicalId]) ? nextState.groups[canonicalId] : {};
              const prevOld = isPlainObject(nextState.groups[groupId]) ? nextState.groups[groupId] : {};
              const nowIso = new Date(now()).toISOString();
              const blockedHash = shortHash(blockedOwned);
              const mergedAccounts = mergeAccountRecords(prevOld.accounts, prevCanonical.accounts);
              const heldIds = hasHostConsent
                ? [
                    ...(priorHostMayHoldGrant ? [groupId, ...priorPendingRevokeIds] : []),
                    ...hostGrantIds(readAccountDownstream(prevOld, normalizedAccountId, groupId)),
                    ...hostGrantIds(readAccountDownstream(prevCanonical, normalizedAccountId, canonicalId)),
                  ]
                : [];
              mergedAccounts[normalizedAccountId] = {
                mode: "blocked",
                trusted: [],
                hash: blockedHash,
                updatedAt: nowIso,
                ...(heldIds.length
                  ? {
                      downstream: {
                        state: kRevokePendingState,
                        groupId: canonicalId,
                        groupIds: [...new Set([...heldIds, canonicalId])],
                      },
                    }
                  : {}),
              };
              const nextCanonicalRecord = {
                ...prevOld,
                ...prevCanonical,
                mode: "blocked",
                trusted: [],
                hash: blockedHash,
                updatedAt: nowIso,
                blockedAt: prevCanonical.blockedAt || prevOld.blockedAt || nowIso,
                migratedFrom: groupId,
                ...keepOtherUnfinishedBlocks(prevCanonical, normalizedAccountId),
                ...leavePatch,
                accounts: mergedAccounts,
              };
              delete nextCanonicalRecord.downstream;
              nextState.groups[canonicalId] = nextCanonicalRecord;
              delete nextState.groups[groupId];
              delete nextState.seen[groupId];
              return { write: true, value: nextState.groups[canonicalId] };
            });
            finalCleanedMigratedIds = [...new Set([...finalCleanedMigratedIds, groupId])];
          });
        } catch (error) {
          try {
            updateState(
              (nextState) => {
                nextState.groups[canonicalId] = { ...(nextState.groups[canonicalId] || {}), ...leavePatch };
                nextState.groups[groupId] = { ...(nextState.groups[groupId] || {}), ...leavePatch };
                return { write: true, value: nextState.groups[canonicalId] };
              },
              { syncOwners: false },
            );
          } catch {}
          await revokeHostGrantAfterBlock();
          if (!leave.ok) {
            log("[alphaclaw] telegram groups: group=" + groupId + " migrated to " + canonicalId + " but leaveChat failed");
            throw new TelegramGroupsError("leave_failed", leave.error, {
              sideEffects: "partial",
              extra: { mode: "blocked", migratedTo: canonicalId },
            });
          }
          const problem = toTelegramGroupsError(error);
          throw new TelegramGroupsError(problem.code, problem.message, {
            sideEffects: "partial",
            extra: { ...(problem.extra || {}), mode: "blocked", migratedTo: canonicalId },
          });
        }
      } else {
        patchRecord(groupId, leavePatch);
      }
      if (!leave.ok) {
        await revokeHostGrantAfterBlock();
        log("[alphaclaw] telegram groups: group=" + (leave.migratedTo || groupId) + " blocked but leaveChat failed");
        throw new TelegramGroupsError("leave_failed", leave.error, {
          sideEffects: "partial",
          extra: { mode: "blocked", ...(leave.migratedTo ? { migratedTo: leave.migratedTo } : {}) },
        });
      }
    }
    const effectiveGroupId = leave?.migratedTo || groupId;
    await revokeHostGrantAfterBlock();
    let after = nonBlockingAfter;
    let activation = blocking ? null : nonBlockingActivation;
    if (blocking) {
      const freshCfg = readCfg();
      const freshState = loadState();
      const { accountPolicy, groupsMap } = describeAccount({ cfg: freshCfg, state: freshState, accountId });
      after = list({ accountId }).groups.find((group) => group.groupId === effectiveGroupId);
      const diskEntry = groupsMap[effectiveGroupId] || null;
      if (after) {
        if (typeof readGatewayRpc === "function") {
          const verified = await waitForGroupActivation({
            readGatewayRpc,
            accountId: normalizedAccountId,
            group: after,
            diskEntry,
            accountPolicy,
            cfg: freshCfg,
            waitMs: activationWaitMs,
            pollMs: activationPollMs,
            rpcTimeoutMs,
            sleep,
            now,
          });
          activation = verified.activation;
        } else {
          activation = evaluateGroupActivation({
            group: after,
            diskEntry,
            accountPolicy,
            probe: null,
            cfg: freshCfg,
            nowMs: now(),
            stallAfterMs: activationStallAfterMs,
          });
        }
      }
    }
    const groupWithActivation = after ? { ...after, activation } : after;
    const downstream = after?.downstream ?? null;
    return {
      changed,
      mode: planned.mode,
      preview: planned.preview,
      warnings: planned.warnings,
      revision: after?.revision,
      backup: backupPath ? path.basename(backupPath) : null,
      leave,
      activation,
      downstream,
      ...(finalCleanedMigratedIds.length ? { cleanedMigratedIds: finalCleanedMigratedIds } : {}),
      group: groupWithActivation,
    };
  };

  const setBlockedSenders = ({ senders, ifMatch = "" } = {}) => {
    if (!Array.isArray(senders)) throw new TelegramGroupsError("invalid_input", "senders must be an array of {id, label}");
    if (senders.length > kMaxBlockedSenders) throw new TelegramGroupsError("invalid_input", "At most " + kMaxBlockedSenders + " blocked people");
    for (const item of senders) {
      if (!isValidTelegramUserId(String(item?.id ?? "").trim())) throw new TelegramGroupsError("invalid_input", "senders[].id must be a numeric Telegram user id");
    }
    const wanted = String(ifMatch || "").replace(/^W\//, "").replace(/"/g, "").trim();
    const outcome = updateState((state) => {
      const current = blockedSendersRevision(state.blockedSenders);
      if (wanted && wanted !== current) throw new TelegramGroupsError("revision_mismatch", "The block list changed since you read it: revision " + wanted + " is not the current " + current, { extra: { revision: current } });
      const owners = resolveAllOwnerIds(readCfg());
      const saved = new Set(state.blockedSenders.map((entry) => String(entry.id)));
      if (!owners.length && senders.some((item) => !saved.has(String(item.id).trim()))) throw new TelegramGroupsError("owner_required", "No owner Telegram id is configured (commands.ownerAllowFrom or the bot's DM allowFrom), so nobody new can be blocked");
      const byId = new Map();
      for (const item of senders) {
        const id = String(item.id).trim();
        if (owners.includes(id)) throw new TelegramGroupsError("owner_protected", "Telegram user " + id + " is an owner");
        byId.set(id, { id, ...(item?.label ? { label: cleanLabel(item.label) } : {}) });
      }
      const previous = new Map(state.blockedSenders.map((entry) => [String(entry.id), entry]));
      const next = [...byId.values()].sort((a, b) => a.id.localeCompare(b.id)).map((entry) => ({ ...entry, blockedAt: previous.get(entry.id)?.blockedAt || new Date(now()).toISOString() }));
      const changed = stableStringify(next.map(({ id, label }) => ({ id, label }))) !== stableStringify(state.blockedSenders.map(({ id, label }) => ({ id: String(id), label })));
      state.blockedSenders = next;
      state.owners = owners;
      return {
        write: changed,
        owners,
        value: { changed, blockedSenders: next, revision: blockedSendersRevision(next) },
      };
    });
    if (outcome.changed) {
      log("[alphaclaw] telegram groups: blocked senders=" + outcome.blockedSenders.length);
    }
    return outcome;
  };

  // The join watcher's record of a group the bot was added to.
  const noteSeen = (groupId, patch) =>
    updateState(
      (state) => {
        const canonicalId = resolveMigratedGroupId(state.migrations, groupId);
        state.seen[canonicalId] = { ...(state.seen[canonicalId] || {}), ...patch };
        return { write: true, value: state.seen[canonicalId] };
      },
      { syncOwners: false },
    );

  // Records an observed Telegram basic-group -> supergroup migration so dead
  // pre-migration IDs never linger in "Waiting for you", blocked groups stay
  // blocked across the upgrade, and OpenClaw-migrated config entries keep
  // their AlphaClaw mode instead of falling back to read-only Custom.
  const noteMigration = ({ oldGroupId, newGroupId, title = "", at = null } = {}) => {
    const oldId = String(oldGroupId ?? "").trim();
    const newId = String(newGroupId ?? "").trim();
    if (!isValidTelegramGroupId(oldId) || !isValidTelegramGroupId(newId) || oldId === newId) {
      return { recorded: false, oldGroupId: oldId, newGroupId: newId };
    }
    const cleanTitle = cleanLabel(title);
    const atIso = at || new Date(now()).toISOString();
    let cfg = null;
    let cfgError = null;
    try {
      cfg = readCfg();
    } catch (error) {
      cfgError = error;
    }
    const outcome = updateState(
      (state) => {
        state.migrations = state.migrations || {};
        const prev = state.migrations[oldId];
        const nextRecord = {
          to: newId,
          ...(cleanTitle || prev?.title ? { title: cleanTitle || prev.title } : {}),
          at: prev?.at || atIso,
        };
        const oldSeen = state.seen[oldId];
        const existingNewSeen = state.seen[newId];
        const oldGroupRecord = state.groups[oldId];
        let oldInAnyAccount = false;
        let newMatchesHash = false;
        if (!cfgError && cfg?.channels?.telegram) {
          const maps = collectTelegramGroupMaps(cfg);
          for (const map of maps) {
            if (map[oldId]) oldInAnyAccount = true;
          }
          newMatchesHash = hasMatchingRecordHash(maps, newId, oldGroupRecord);
        }
        let changed = stableStringify(prev || null) !== stableStringify(nextRecord);
        state.migrations[oldId] = nextRecord;

        if (oldSeen || cleanTitle || oldGroupRecord || oldInAnyAccount) {
          const mergedTitle = existingNewSeen?.title || oldSeen?.title || oldGroupRecord?.title || cleanTitle || "";
          const mergedSeen = {
            ...(oldSeen || {}),
            ...(existingNewSeen || {}),
            firstSeenAt: earliestIso(oldSeen?.firstSeenAt, existingNewSeen?.firstSeenAt) || atIso,
            lastJoinAt: latestIso(oldSeen?.lastJoinAt, existingNewSeen?.lastJoinAt) || atIso,
            ...(mergedTitle ? { title: mergedTitle } : {}),
            ...(existingNewSeen?.notifiedAt || oldSeen?.notifiedAt
              ? { notifiedAt: existingNewSeen?.notifiedAt || oldSeen?.notifiedAt }
              : {}),
          };
          if (stableStringify(existingNewSeen || null) !== stableStringify(mergedSeen)) {
            state.seen[newId] = mergedSeen;
            changed = true;
          }
          if (oldSeen) {
            delete state.seen[oldId];
            changed = true;
          }
        }

        let needsConfigReconcile = false;
        if (oldGroupRecord) {
          if (!state.groups[newId] && isBlockedGroupRecord(oldGroupRecord)) {
            const migratedRecord = {
              ...structuredClone(oldGroupRecord),
              ...(cleanTitle && !oldGroupRecord.title ? { title: cleanTitle } : {}),
              migratedFrom: oldId,
            };
            delete migratedRecord.downstream;
            state.groups[newId] = migratedRecord;
            changed = true;
          }
          if (cfgError) {
            needsConfigReconcile = true;
          } else {
            if (!state.groups[newId] && newMatchesHash) {
              const migratedRecord = {
                ...structuredClone(oldGroupRecord),
                ...(cleanTitle && !oldGroupRecord.title ? { title: cleanTitle } : {}),
                migratedFrom: oldId,
              };
              delete migratedRecord.downstream;
              state.groups[newId] = migratedRecord;
              changed = true;
            } else if (state.groups[newId] && isPlainObject(oldGroupRecord.accounts)) {
              const mergedAccounts = mergeAccountRecords(oldGroupRecord.accounts, state.groups[newId].accounts);
              if (stableStringify(mergedAccounts) !== stableStringify(state.groups[newId].accounts || {})) {
                state.groups[newId] = { ...state.groups[newId], accounts: mergedAccounts };
                changed = true;
              }
            }
            if (!oldInAnyAccount) {
              delete state.groups[oldId];
              changed = true;
            }
          }
        }
        return {
          write: changed,
          value: { recorded: changed, oldGroupId: oldId, newGroupId: newId, needsConfigReconcile },
        };
      },
      { syncOwners: false },
    );
    if (outcome.recorded) {
      log("[alphaclaw] telegram groups: recorded migration old=" + oldId + " new=" + newId);
    }
    if (outcome.needsConfigReconcile && cfgError) {
      throw cfgError;
    }
    return { recorded: outcome.recorded, oldGroupId: outcome.oldGroupId, newGroupId: outcome.newGroupId };
  };

  // Brings the owners the guard plugin trusts in line with openclaw.json, and
  // takes a newly added owner off the block list for good (a later loss of
  // owner status does not bring the block back). Runs at startup and on every
  // join watcher check; every rules write does the same through updateState.
  // A last-good copy that is missing (rules saved before the copy existed)
  // or differs (a failed copy write) is rewritten here from the rules file,
  // so the guard keeps its blocks if the file is damaged before the next save.
  const syncOwners = () =>
    updateState((state) => {
      const cfg = readCfg();
      const owners = resolveAllOwnerIds(cfg);
      const ownerBlocked = state.blockedSenders.some((entry) => owners.includes(String(entry.id)));
      let reconciledMigration = false;
      const migrations = state.migrations || {};
      const migrationOldIds = Object.keys(migrations);
      if (migrationOldIds.length > 0 && cfg?.channels?.telegram) {
        const maps = collectTelegramGroupMaps(cfg);
        for (const oldId of migrationOldIds) {
          const oldGroupRecord = state.groups[oldId];
          if (!oldGroupRecord) continue;
          const newId = resolveMigratedGroupId(migrations, oldId);
          if (!newId || newId === oldId) continue;
          let oldInAnyAccount = false;
          for (const map of maps) {
            if (map[oldId]) oldInAnyAccount = true;
          }
          if (
            !state.groups[newId] &&
            (isBlockedGroupRecord(oldGroupRecord) || hasMatchingRecordHash(maps, newId, oldGroupRecord))
          ) {
            const migratedRecord = {
              ...structuredClone(oldGroupRecord),
              ...(migrations[oldId]?.title && !oldGroupRecord.title ? { title: migrations[oldId].title } : {}),
              migratedFrom: oldId,
            };
            delete migratedRecord.downstream;
            state.groups[newId] = migratedRecord;
            reconciledMigration = true;
          } else if (state.groups[newId] && isPlainObject(oldGroupRecord.accounts)) {
            const mergedAccounts = mergeAccountRecords(oldGroupRecord.accounts, state.groups[newId].accounts);
            if (stableStringify(mergedAccounts) !== stableStringify(state.groups[newId].accounts || {})) {
              state.groups[newId] = { ...state.groups[newId], accounts: mergedAccounts };
              reconciledMigration = true;
            }
          }
          if (!oldInAnyAccount) {
            delete state.groups[oldId];
            reconciledMigration = true;
          }
        }
      }
      if (!ownerBlocked && !reconciledMigration && stableStringify(owners) === stableStringify(state.owners)) {
        const { statePath, lastGoodPath } = resolveStatePaths(rootDir);
        const read = (file) => {
          try {
            return fsModule.readFileSync(file, "utf8");
          } catch {
            return null;
          }
        };
        const text = read(statePath);
        if (text !== null && read(lastGoodPath) !== text) writeLastGood({ fsModule, lastGoodPath, text, log });
        return { write: false, value: false };
      }
      return { write: true, owners, value: true };
    });

  const listPeople = async ({ accountId = "default", groupId, actor = { type: "human" } } = {}) => {
    if (actor && actor.type !== "human") {
      throw new TelegramGroupsError("humans_only");
    }
    return listTelegramGroupPeople({
      cfg: readCfg(),
      state: loadState(),
      accountId,
      groupId,
      actor,
      telegramApi,
      resolveTelegramApi,
      describeAccount,
      resolveAllOwnerIds,
      resolveMigratedGroupId,
      isValidTelegramGroupId,
      isValidTelegramUserId,
      parseTelegramUserId,
    });
  };

  return {
    list,
    listWithActivation,
    releaseActivatedBlocks,
    listPeople,
    plan: (args) => plan({ cfg: readCfg(), state: loadState(), ...args }),
    setPolicy,
    setBlockedSenders,
    leaveGroup,
    noteSeen,
    noteMigration,
    resolveMigratedGroupId: (groupId) => resolveMigratedGroupId(loadState().migrations, groupId),
    syncOwners,
    readState: loadState,
  };
};

// OpenClaw's own config check (openclaw config patch --dry-run) on the group
// entry the save would write: nothing is saved unless OpenClaw accepts it.
const createOpenclawPatchValidator = ({ execFileCmd, gatewayEnv, fsModule = fs, timeoutMs = 60_000 }) => async ({ patch, replacePaths = [] }) => {
  const dir = fsModule.mkdtempSync(path.join(os.tmpdir(), "alphaclaw-group-patch-"));
  const file = path.join(dir, "patch.json");
  try {
    fsModule.writeFileSync(file, JSON.stringify(patch), { mode: 0o600 });
    const args = ["config", "patch", "--file", file, "--dry-run", "--json", ...replacePaths.flatMap((entry) => ["--replace-path", entry])];
    let stdout = "";
    try {
      stdout = await execFileCmd("openclaw", args, { env: typeof gatewayEnv === "function" ? gatewayEnv() : process.env, timeoutMs });
    } catch (error) {
      stdout = String(error?.stdout || "");
      if (!stdout.trim().startsWith("{")) throw new TelegramGroupsError("validator_unavailable", String(error?.stderr || error?.message || error).slice(0, 300));
    }
    let parsed;
    try {
      parsed = JSON.parse(stdout);
    } catch {
      throw new TelegramGroupsError("validator_unavailable", "openclaw config patch --dry-run printed no JSON");
    }
    return { ok: parsed.ok === true, errors: (parsed.errors || []).map((entry) => String(entry?.message || entry)) };
  } finally {
    fsModule.rmSync(dir, { recursive: true, force: true });
  }
};

module.exports = {
  kModes,
  kOwnedKeys,
  assertSafeGroups,
  isBlockedGroupRecord,
  kScopes,
  createTelegramGroups,
  createOpenclawPatchValidator,
  buildOwnedKeys,
  describeAccount,
  isValidTelegramGroupId,
  isValidTelegramUserId,
  parseTelegramUserId,
  readState,
  resolveAllOwnerIds,
  resolveOwnerIds,
  resolveStatePaths,
  resolveMigratedGroupId,
  migratedOriginsFor,
  shortHash,
  pickOwned,
};
