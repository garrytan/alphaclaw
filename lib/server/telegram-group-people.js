const { TelegramGroupsError } = require("./telegram-groups-errors");

const kAnonymousAdminId = "1087968824";
const kDefaultMaxMemberProbes = 100;
const kDefaultProbeConcurrency = 5;
const kMaxLabelChars = 120;

const isPlainObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);

const cleanLabel = (value) =>
  String(value ?? "")
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .trim()
    .slice(0, kMaxLabelChars);

const formatTelegramUserName = (userObj, fallbackLabel, id) => {
  const full = [userObj?.first_name, userObj?.last_name]
    .map(cleanLabel)
    .filter(Boolean)
    .join(" ");
  if (full) return full;
  const username = cleanLabel(userObj?.username).replace(/^@+/, "");
  if (username) return "@" + username;
  const label = cleanLabel(fallbackLabel);
  if (label) return label;
  return String(id);
};

const isActiveTelegramMember = (member) => {
  if (!isPlainObject(member)) return false;
  const status = String(member.status || "").toLowerCase();
  if (status === "creator" || status === "administrator" || status === "member") return true;
  if (status === "restricted") return member.is_member !== false;
  return false;
};

const extractBotIdFromToken = (token) => {
  if (typeof token !== "string") return "";
  const match = /^(\d{1,20}):/.exec(token.trim());
  return match ? match[1] : "";
};

const collectKnownBoxUsers = ({
  cfg,
  state,
  owners = [],
  allOwners = [],
  parseTelegramUserId,
  isValidTelegramUserId,
}) => {
  const known = new Map();
  const add = (rawId, label = "") => {
    const id = parseTelegramUserId(rawId);
    if (!isValidTelegramUserId(id)) return;
    const cleaned = cleanLabel(label);
    const existing = known.get(id);
    if (existing) {
      if (!existing.label && cleaned) existing.label = cleaned;
      return;
    }
    known.set(id, { id, label: cleaned });
  };

  for (const id of owners) add(id);
  for (const id of allOwners) add(id);
  for (const id of Array.isArray(state?.owners) ? state.owners : []) add(id);

  for (const record of Object.values(isPlainObject(state?.groups) ? state.groups : {})) {
    if (Array.isArray(record?.trusted)) {
      for (const person of record.trusted) {
        add(person?.id, person?.label);
      }
    }
    if (isPlainObject(record?.accounts)) {
      for (const acct of Object.values(record.accounts)) {
        if (!Array.isArray(acct?.trusted)) continue;
        for (const person of acct.trusted) {
          add(person?.id, person?.label);
        }
      }
    }
  }

  const collectGroupMap = (groupsMap) => {
    if (!isPlainObject(groupsMap)) return;
    for (const entry of Object.values(groupsMap)) {
      if (!isPlainObject(entry)) continue;
      for (const item of Array.isArray(entry.allowFrom) ? entry.allowFrom : []) add(item);
      if (isPlainObject(entry.toolsBySender)) {
        for (const key of Object.keys(entry.toolsBySender)) {
          const match = /^id:(\d{1,20})$/.exec(key);
          if (match) add(match[1]);
        }
      }
      if (isPlainObject(entry.topics)) {
        for (const topic of Object.values(entry.topics)) {
          if (!isPlainObject(topic)) continue;
          for (const item of Array.isArray(topic.allowFrom) ? topic.allowFrom : []) add(item);
        }
      }
    }
  };

  const telegram = cfg?.channels?.telegram;
  if (isPlainObject(telegram)) {
    for (const item of Array.isArray(telegram.allowFrom) ? telegram.allowFrom : []) add(item);
    for (const item of Array.isArray(telegram.groupAllowFrom) ? telegram.groupAllowFrom : []) add(item);
    collectGroupMap(telegram.groups);
    if (isPlainObject(telegram.accounts)) {
      for (const account of Object.values(telegram.accounts)) {
        if (!isPlainObject(account)) continue;
        for (const item of Array.isArray(account.allowFrom) ? account.allowFrom : []) add(item);
        for (const item of Array.isArray(account.groupAllowFrom) ? account.groupAllowFrom : []) add(item);
        collectGroupMap(account.groups);
      }
    }
  }

  return known;
};

const runWithConcurrency = async (items, concurrency, worker) => {
  const limit = Math.max(1, Math.min(concurrency, items.length || 1));
  let index = 0;
  const runNext = async () => {
    while (index < items.length) {
      const current = index;
      index += 1;
      await worker(items[current]);
    }
  };
  await Promise.all(Array.from({ length: limit }, runNext));
};

// Lists verified human members of a Telegram group using read-only Bot API
// methods only (getMe, getChatAdministrators, getChatMember) plus known user
// ids already present on this box. Never lists bots or the bot itself.
const listTelegramGroupPeople = async ({
  cfg,
  state,
  accountId = "default",
  groupId,
  actor = { type: "human" },
  telegramApi = null,
  resolveTelegramApi = null,
  describeAccount,
  resolveAllOwnerIds,
  resolveMigratedGroupId,
  isValidTelegramGroupId,
  isValidTelegramUserId,
  parseTelegramUserId,
  maxMemberProbes = kDefaultMaxMemberProbes,
  probeConcurrency = kDefaultProbeConcurrency,
}) => {
  if (actor && actor.type !== "human") {
    throw new TelegramGroupsError("humans_only");
  }
  if (!isValidTelegramGroupId(groupId)) {
    throw new TelegramGroupsError(
      "invalid_group_id",
      "Group id " + JSON.stringify(String(groupId).slice(0, 40)) + " is not a Telegram group id",
    );
  }
  const migratedTarget = resolveMigratedGroupId(state?.migrations, groupId);
  if (migratedTarget !== groupId) {
    throw new TelegramGroupsError(
      "group_migrated",
      "Group " + groupId + " migrated to supergroup " + migratedTarget + ". Read people for " + migratedTarget + " instead.",
      { extra: { migratedTo: migratedTarget } },
    );
  }
  const { target, accountConfig, owners } = describeAccount({ cfg, state, accountId });
  if (!target) throw new TelegramGroupsError("telegram_not_configured");
  const accountApi =
    typeof resolveTelegramApi === "function"
      ? resolveTelegramApi(target.normalizedAccountId, { cfg })
      : target.normalizedAccountId === "default"
        ? telegramApi
        : null;
  if (!accountApi) {
    throw new TelegramGroupsError(
      "telegram_not_configured",
      "Telegram account " + JSON.stringify(target.normalizedAccountId) + " has no configured bot token",
    );
  }

  let botId = "";
  if (typeof accountApi.getMe === "function") {
    try {
      const me = await accountApi.getMe();
      if (me?.id != null && isValidTelegramUserId(String(me.id))) {
        botId = String(me.id);
      }
    } catch {
      // Fall back to token prefix and is_bot filtering when getMe is unavailable.
    }
  }
  if (!botId && (target.hasAccounts || target.normalizedAccountId === "default")) {
    botId = extractBotIdFromToken(accountConfig?.botToken);
  }

  const ownersSet = new Set(owners.map(String));
  const blockedSet = new Set((Array.isArray(state?.blockedSenders) ? state.blockedSenders : []).map((entry) => String(entry.id)));
  const isExcludedUser = (userObj, id) => {
    if (!isValidTelegramUserId(id)) return true;
    if (botId && id === botId) return true;
    if (id === kAnonymousAdminId) return true;
    if (userObj?.is_bot === true) return true;
    return false;
  };

  const knownUsers = collectKnownBoxUsers({
    cfg,
    state,
    owners,
    allOwners: resolveAllOwnerIds(cfg),
    parseTelegramUserId,
    isValidTelegramUserId,
  });

  const peopleById = new Map();
  const addVerifiedPerson = ({ userObj, id, role }) => {
    if (isExcludedUser(userObj, id) || blockedSet.has(id)) return;
    const fallbackLabel = knownUsers.get(id)?.label || "";
    const username = cleanLabel(userObj?.username).replace(/^@+/, "");
    peopleById.set(id, {
      id,
      name: formatTelegramUserName(userObj, fallbackLabel, id),
      verified: true,
      role: typeof role === "string" && role ? role : "member",
      isOwner: ownersSet.has(id),
      ...(username ? { username } : {}),
    });
  };

  if (typeof accountApi.getChatAdministrators === "function") {
    try {
      const admins = await accountApi.getChatAdministrators(groupId);
      if (Array.isArray(admins)) {
        for (const member of admins) {
          const userObj = member?.user;
          const id = userObj?.id != null ? String(userObj.id) : "";
          addVerifiedPerson({
            userObj,
            id,
            role: typeof member?.status === "string" ? member.status : "administrator",
          });
        }
      }
    } catch {
      // Continue to getChatMember probes for known box users when admin listing fails.
    }
  }

  if (typeof accountApi.getChatMember === "function") {
    const candidates = [...knownUsers.keys()]
      .filter((id) => !peopleById.has(id) && !blockedSet.has(id) && id !== botId && id !== kAnonymousAdminId)
      .sort()
      .slice(0, Math.max(0, Number(maxMemberProbes) || kDefaultMaxMemberProbes));
    await runWithConcurrency(candidates, probeConcurrency, async (candidateId) => {
      try {
        const member = await accountApi.getChatMember(groupId, candidateId);
        if (!isActiveTelegramMember(member)) return;
        const userObj = member?.user;
        const resolvedId =
          userObj?.id != null && isValidTelegramUserId(String(userObj.id))
            ? String(userObj.id)
            : candidateId;
        addVerifiedPerson({
          userObj,
          id: resolvedId,
          role: typeof member?.status === "string" ? member.status : "member",
        });
      } catch {
        // Non-member or lookup error: fail closed by omitting unverified candidates.
      }
    });
  }

  const people = [...peopleById.values()].sort(
    (a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id),
  );
  return {
    groupId,
    accountId: target.normalizedAccountId,
    people,
  };
};

module.exports = {
  kAnonymousAdminId,
  formatTelegramUserName,
  isActiveTelegramMember,
  collectKnownBoxUsers,
  listTelegramGroupPeople,
};
