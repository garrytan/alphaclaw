// Who may do what in a Telegram group, read from openclaw.json the way OpenClaw
// reads it, whatever shape the access comes from: the group's own entry
// (AlphaClaw's or hand-written), groups["*"], topics and topics["*"], groups a
// bot account inherits, and the account's own sender list. A save OpenClaw
// could not activate then leaves everyone with the lower of their old and new
// access. tests/server/telegram-group-offline-shapes.test.js checks every shape
// against the pinned OpenClaw. Owners always have full access and are not
// compared.
const kNoAccess = 0;
const kConversation = 1;
const kSomeTools = 2;
const kActions = 3;
const kAnyoneElse = "";
const kTopicOverrideKeys = Object.freeze(["enabled", "groupPolicy", "allowFrom"]);

// "telegram:123", "tg:123" and 123 all name Telegram user 123; usernames and
// "*" are not ids and are never treated as an owner.
const parseTelegramUserId = (entry) => {
  const match = /^(?:(?:telegram|tg):)?(\d{1,20})$/i.exec(String(entry ?? "").trim());
  return match ? match[1] : "";
};

const isObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const listIds = (values) => (Array.isArray(values) ? values : []).map(parseTelegramUserId).filter(Boolean);
const topicsOf = (entry) => (isObject(entry?.topics) ? entry.topics : {});
// OpenClaw lays a topic's own settings over the group's topics["*"].
const topicOf = (entry, topicId) => (topicId === null ? {} : { ...topicsOf(entry)["*"], ...topicsOf(entry)[topicId] });

// The senders a group or topic with no list of its own falls back to. Like
// OpenClaw's mergeTelegramAccountConfig, a bot account's allowFrom of "*" does
// not widen a stricter channels.telegram.allowFrom.
const resolveAccountSenders = ({ telegramConfig = {}, accountConfig = {}, hasAccounts = false }) => {
  if (!hasAccounts) return telegramConfig.groupAllowFrom ?? telegramConfig.allowFrom ?? [];
  const named = (list) => (Array.isArray(list) ? list : []).filter((value) => !["", "*"].includes(String(value).trim()));
  const shared = telegramConfig.allowFrom;
  let own = accountConfig.allowFrom;
  if (Array.isArray(own) && own.some((value) => String(value).trim() === "*") && named(shared).length > 0) {
    own = named(own).length > 0 ? named(own) : shared;
  }
  return accountConfig.groupAllowFrom ?? telegramConfig.groupAllowFrom ?? own ?? shared ?? [];
};

// The groups a bot account runs with: its own, or the shared ones when it has
// none. An empty list of its own counts as none only for a single account.
const resolveAccountGroups = ({ telegramConfig = {}, accountConfig = {}, hasAccounts = false }) => {
  const own = hasAccounts ? accountConfig.groups : undefined;
  const inherits = !isObject(own) || (Object.keys(own).length === 0 && Object.keys(telegramConfig.accounts || {}).length <= 1);
  const groups = inherits ? telegramConfig.groups : own;
  return isObject(groups) ? groups : {};
};

// The rules a group can be running before a save, the one to fall back to
// first. A group with no entry runs groups["*"]; one upgraded to a supergroup
// can also get the entry of its old id back, which OpenClaw copies over.
const resolveTelegramGroupRules = ({ target, groupId, migratedFrom = [] }) => {
  const groups = resolveAccountGroups(target);
  const senders = resolveAccountSenders(target);
  const wildcard = groups["*"];
  const rule = (entry, listed) => ({ entry, listed, wildcard, senders });
  if (groups[groupId]) return [rule(groups[groupId], true)];
  return [
    ...migratedFrom.filter((oldId) => groups[oldId]).map((oldId) => rule(groups[oldId], true)),
    ...(wildcard ? [rule(wildcard, false)] : []),
  ];
};

const readSenderList = (values) => {
  const entries = (Array.isArray(values) ? values : []).map((value) => String(value).trim()).filter(Boolean);
  return {
    empty: entries.length === 0,
    anyone: entries.includes("*"),
    ids: listIds(entries),
    accessGroup: entries.some((value) => value.startsWith("accessGroup:")),
  };
};

const readSenderKey = (key) => {
  const [, type, value] = /^(channel:telegram|channel|id|e164|username|name):(.+)$/i.exec(key.trim()) || [];
  if (!type) return { type: "" };
  return { type: type.toLowerCase(), id: parseTelegramUserId(value) };
};

// The tool policies a sender can match. A key by username, name or phone may
// or may not be this person, so it adds a possible policy.
const senderPolicies = (toolsBySender, personId) => {
  const entries = Object.entries(isObject(toolsBySender) ? toolsBySender : {}).filter(([, policy]) => policy);
  for (const type of ["channel:telegram", "id"]) {
    const match = personId !== kAnyoneElse && entries.find(([key]) => readSenderKey(key).type === type && readSenderKey(key).id === personId);
    if (match) return [match[1]];
  }
  const named = entries.filter(([key]) => ["e164", "username", "name"].includes(readSenderKey(key).type));
  return [...named, entries.find(([key]) => key.trim() === "*")].map((match) => match?.[1]);
};

const toolLevel = (policy) => {
  if (policy?.deny?.includes("*")) return kConversation;
  return [policy?.allow, policy?.alsoAllow, policy?.deny].some((list) => list?.length) ? kSomeTools : kActions;
};

const toolLevels = ({ entry, listed, wildcard }, personId) => {
  const policiesOf = (scope) => senderPolicies(scope?.toolsBySender, personId).map((policy) => policy ?? scope?.tools);
  return policiesOf(entry)
    .flatMap((policy) => (policy || !listed ? [policy] : policiesOf(wildcard)))
    .map(toolLevel);
};

// The least and the most a person can do. They differ only where the config
// alone does not say who a sender is.
const accessRange = (rule, personId, topicId = null) => {
  const none = { least: kNoAccess, most: kNoAccess };
  if (!rule?.entry) return none;
  const { entry, listed, senders } = rule;
  const topic = topicOf(entry, topicId);
  const policy = topic.groupPolicy ?? entry.groupPolicy ?? "allowlist";
  if (entry.enabled === false || topic.enabled === false || policy === "disabled") return none;
  // OpenClaw enforces an allowFrom written on the group or topic even when the
  // policy is open. A listed group whose only list is an empty account list
  // hears everyone.
  const allowFrom = topic.allowFrom ?? entry.allowFrom;
  const list = readSenderList(allowFrom ?? senders);
  const heard =
    allowFrom === undefined && (policy === "open" || list.empty)
      ? policy === "open" || listed
      : list.anyone || (personId !== kAnyoneElse && list.ids.includes(personId));
  if (!heard && !list.accessGroup) return none;
  const levels = toolLevels(rule, personId);
  return { least: heard ? Math.min(...levels) : kNoAccess, most: Math.max(...levels) };
};

const namedIn = ({ entry, wildcard, senders }) => {
  const keys = [entry, wildcard].flatMap((scope) => Object.keys(scope?.toolsBySender || {}));
  return [
    ...listIds(entry?.allowFrom),
    ...keys.map((key) => readSenderKey(key).id).filter(Boolean),
    ...Object.values(topicsOf(entry)).flatMap((topic) => listIds(topic?.allowFrom)),
    ...listIds(senders),
  ];
};
const peopleIn = (rules, owners) => [...new Set(rules.flatMap(namedIn))].filter((id) => !owners.includes(id));

const compareTelegramGroupAccess = ({ before = [], after, owners = [] }) => {
  const rules = [...before, after];
  const people = [kAnyoneElse, ...peopleIn(rules, owners)];
  const topicIds = [null, ...new Set(rules.flatMap((rule) => Object.keys(topicsOf(rule.entry))))];
  const everywhere = (test) => people.some((id) => topicIds.some((topicId) => test(id, topicId)));
  return {
    gained: everywhere((id, topicId) => accessRange(after, id, topicId).most > accessRange(before[0], id, topicId).least),
    lost: before.some((rule) => everywhere((id, topicId) => accessRange(after, id, topicId).least < accessRange(rule, id, topicId).most)),
  };
};

// The rule that gives everyone the lower of their old and new access. Topic
// overrides stay (the new rule would have dropped them), for the people both
// rules hear in that topic.
const keepRemovedTelegramGroupAccess = ({ before, after, trusted = [], owners = [] }) => {
  const lower = (id, topicId = null) => Math.min(accessRange(before, id, topicId).least, accessRange(after, id, topicId).least);
  const mode = lower(kAnyoneElse) > kNoAccess ? "approved" : "trusted";
  const labels = new Map(trusted.filter((person) => person.label).map((person) => [String(person.id), person.label]));
  const listed = [before, after].map((rule) => new Set([...listIds(rule?.entry?.allowFrom), ...namedIn({ entry: { toolsBySender: rule?.entry?.toolsBySender } })]));
  const everyone = peopleIn([before, after].filter(Boolean), owners);
  const people = everyone
    .map((id) => ({ id, level: lower(id) }))
    .filter(({ id, level }) => (mode === "trusted" ? level > kNoAccess : level === kActions || listed.every((ids) => ids.has(id))))
    .sort((a, b) => a.id.localeCompare(b.id))
    .map(({ id, level }) => ({
      id,
      scope: level === kActions ? "actions" : "conversation",
      ...(labels.has(id) ? { label: labels.get(id) } : {}),
    }));
  const topics = {};
  for (const [topicId, topic] of Object.entries(topicsOf(before?.entry))) {
    const { enabled, groupPolicy, allowFrom } = topicOf(before.entry, topicId);
    const closed = enabled === false || groupPolicy === "disabled";
    const inherits = kTopicOverrideKeys.every((key) => topic?.[key] === undefined) || (groupPolicy === undefined && allowFrom === undefined);
    topics[topicId] =
      closed || inherits
        ? topic
        : {
            ...topic,
            groupPolicy: "allowlist",
            allowFrom: [
              ...owners,
              ...everyone.filter((id) => lower(id, topicId) > kNoAccess),
              ...(lower(kAnyoneElse, topicId) > kNoAccess ? ["*"] : []),
            ],
          };
  }
  return { mode, trusted: people, ...(Object.keys(topics).length ? { topics } : {}) };
};

module.exports = {
  parseTelegramUserId,
  resolveTelegramGroupRules,
  compareTelegramGroupAccess,
  keepRemovedTelegramGroupAccess,
};
