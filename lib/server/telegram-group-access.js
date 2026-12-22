// Who may do what in a Telegram group, read from its openclaw.json entry, so a
// save OpenClaw could not activate can be split into the access it took away
// (kept on disk) and the access it added (never left behind unactivated).
// Only for entries AlphaClaw wrote (telegram-groups.js buildOwnedKeys) plus
// their topic overrides. Owners always have full access and are not compared.
const kNoAccess = 0;
const kConversation = 1;
const kActions = 2;
const kAnyoneElse = "";

// "telegram:123", "tg:123" and 123 all name Telegram user 123; usernames and
// "*" are not ids and are never treated as an owner.
const parseTelegramUserId = (entry) => {
  const match = /^(?:(?:telegram|tg):)?(\d{1,20})$/i.exec(String(entry ?? "").trim());
  return match ? match[1] : "";
};

const listIds = (values) => (Array.isArray(values) ? values : []).map(parseTelegramUserId).filter(Boolean);
const topicsOf = (entry) => (entry?.topics && typeof entry.topics === "object" ? entry.topics : {});
// OpenClaw lays a topic's own settings over the group's topics["*"].
const topicOf = (entry, topicId) => ({ ...topicsOf(entry)["*"], ...topicsOf(entry)[topicId] });
const listedIds = (entry) => [
  ...listIds(entry?.allowFrom),
  ...listIds(Object.keys(entry?.toolsBySender || {}).map((key) => key.replace(/^id:/, ""))),
];

const accessLevel = (entry, personId, topicId = null, accountAllowFrom = []) => {
  const topic = topicId === null ? {} : topicOf(entry, topicId);
  if (!entry || entry.enabled === false || topic.enabled === false) return kNoAccess;
  const groupPolicy = topic.groupPolicy ?? entry.groupPolicy;
  const allowFrom = topic.allowFrom ?? entry.allowFrom ?? (groupPolicy === "open" ? undefined : accountAllowFrom);
  if (groupPolicy === "disabled") return kNoAccess;
  // OpenClaw enforces an allowFrom written on the group or topic even when the
  // policy is open. An allowlist with none inherits the account's list.
  const heard = Array.isArray(allowFrom)
    ? allowFrom.some((value) => String(value).trim() === "*") || (personId !== kAnyoneElse && listIds(allowFrom).includes(personId))
    : groupPolicy === "open";
  if (!heard) return kNoAccess;
  const tools = entry.toolsBySender?.["id:" + personId] ?? entry.toolsBySender?.["*"];
  return tools?.deny?.includes("*") ? kConversation : kActions;
};

const compareTelegramGroupAccess = ({ before, after, owners = [], accountAllowFrom = [] }) => {
  const people = new Set([kAnyoneElse, ...listIds(accountAllowFrom)]);
  const topicIds = new Set([null]);
  for (const entry of [before, after]) {
    for (const id of listedIds(entry)) people.add(id);
    for (const [topicId, topic] of Object.entries(topicsOf(entry))) {
      topicIds.add(topicId);
      for (const id of listIds(topic?.allowFrom)) people.add(id);
    }
  }
  for (const id of owners) people.delete(id);
  let gained = false;
  let lost = false;
  for (const id of people) {
    for (const topicId of topicIds) {
      const change = accessLevel(after, id, topicId, accountAllowFrom) - accessLevel(before, id, topicId, accountAllowFrom);
      if (change > 0) gained = true;
      if (change < 0) lost = true;
    }
  }
  return { gained, lost };
};

// The rule that gives everyone the lower of their old and new access. Topic
// overrides stay (the new rule would have dropped them), for the people both
// rules hear in that topic.
const keepRemovedTelegramGroupAccess = ({ before, after, trusted = [], owners = [], accountAllowFrom = [] }) => {
  const mode = before.groupPolicy === "open" && after.groupPolicy === "open" ? "approved" : "trusted";
  const labels = new Map(trusted.filter((person) => person.label).map((person) => [String(person.id), person.label]));
  const inBefore = new Set(listedIds(before));
  const inAfter = new Set(listedIds(after));
  const people = [...new Set([...inBefore, ...inAfter])]
    .filter((id) => !owners.includes(id) && (mode === "trusted" || (inBefore.has(id) && inAfter.has(id))))
    .map((id) => ({ id, level: Math.min(accessLevel(before, id), accessLevel(after, id)) }))
    .filter((person) => person.level > kNoAccess)
    .sort((a, b) => a.id.localeCompare(b.id))
    .map(({ id, level }) => ({
      id,
      scope: level === kActions ? "actions" : "conversation",
      ...(labels.has(id) ? { label: labels.get(id) } : {}),
    }));
  const heardByBoth = (id, topicId) =>
    [before, after].every((entry) => accessLevel(entry, id, topicId, accountAllowFrom) > kNoAccess);
  const topics = {};
  for (const [topicId, topic] of Object.entries(topicsOf(before))) {
    const effective = topicOf(before, topicId);
    const overridden = topic?.groupPolicy !== undefined || topic?.allowFrom !== undefined;
    topics[topicId] =
      mode === "trusted" && overridden && effective.groupPolicy !== "disabled"
        ? {
            ...topic,
            groupPolicy: "allowlist",
            allowFrom: [
              ...owners,
              ...[...new Set([...inBefore, ...inAfter, ...listIds(effective.allowFrom), ...listIds(accountAllowFrom)])].filter(
                (id) => !owners.includes(id) && heardByBoth(id, topicId),
              ),
              ...(heardByBoth(kAnyoneElse, topicId) ? ["*"] : []),
            ],
          }
        : topic;
  }
  return { mode, trusted: people, ...(before.topics ? { topics } : {}) };
};

module.exports = { parseTelegramUserId, compareTelegramGroupAccess, keepRemovedTelegramGroupAccess };
