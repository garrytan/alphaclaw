export const kMaxImportBytes = 1024 * 1024;
export const kImportPageSize = 5;
export const kTopicsPageSize = 50;

export const kImportIntro =
  "Names and IDs from a file you exported, shown for reference only; nothing here changes who the bot listens to.";
export const kBotStatusSourceNote =
  "Bot status comes from what this server already lists, not from a live check with Telegram.";
export const kNotListedNote =
  "This import approves nothing. Add the bot to this group in Telegram first; it then shows up above, waiting for you to pick a rule.";

const kKindLabels = { basic_group: "Group", supergroup: "Group", forum: "Forum" };
const kModeLabels = {
  waiting: "waiting for you",
  custom: "custom",
  approved: "approved",
  trusted: "trusted only",
  silent: "silent",
  blocked: "blocked",
};
const kMigrationHints = {
  looks_moved: (item) =>
    "Moved: Telegram upgraded this group" + (item.migratedToChatId ? " to chat ID " + item.migratedToChatId : "") + ". Use the new entry.",
  target_not_shared: () => "Moved: Telegram upgraded this group, but the file does not include the group it became.",
};
const kTitleWarnings = {
  stripped_bidi: "Hidden text-direction marks were removed from this name.",
  stripped_invisible: "Invisible characters were removed from this name.",
  stripped_control: "Control characters were removed from this name.",
  normalized_lookalike: "Look-alike characters in this name were normalized.",
  mixed_script_lookalike: "This name mixes alphabets and may imitate another name. Check the chat ID.",
  truncated: "This name was cut to fit.",
};

const plural = (count, one, many) => count + " " + (count === 1 ? one : many);
const reasonWords = (reason) => (reason ? String(reason).replace(/_/g, " ") : "");

export const formatImportBytes = (bytes) => {
  const value = Number(bytes) || 0;
  if (value >= 1024 * 1024) return (value / (1024 * 1024)).toFixed(2) + " MiB";
  if (value >= 1024) return Math.ceil(value / 1024) + " KiB";
  return value + " bytes";
};

export const describeFileRefusal = (file) => {
  if (!file) return "Choose a .json directory file first.";
  const size = Number(file.size) || 0;
  if (size > kMaxImportBytes) {
    return (
      "This file is " + formatImportBytes(size) + ", over the 1 MiB limit for a directory file. Nothing was sent. Export fewer groups or topics and choose that file."
    );
  }
  if (size === 0) return "This file is empty. Nothing was sent. Choose the .json file you exported.";
  return "";
};

export const parseSnapshotText = (text) => {
  let parsed;
  try {
    parsed = JSON.parse(String(text ?? ""));
  } catch {
    return { snapshot: null, error: "This file is not valid JSON. Nothing was sent. Choose the .json file you exported." };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { snapshot: null, error: "This file does not hold a directory export. Nothing was sent. Choose the .json file you exported." };
  }
  return { snapshot: parsed, error: "" };
};

export const describeVisibleToYou = (item, { formatWhen = (value) => String(value || "") } = {}) => {
  const fact = item?.visibleToYou || {};
  const account = fact.directoryAccountLabel || item?.display?.directorySource?.label || "";
  const when = fact.fetchedAt ? formatWhen(fact.fetchedAt) : "";
  return {
    label: "Visible to you",
    text: "Listed in the file you exported" + (account ? " from " + account : "") + (when ? ", fetched " + when : "") + ".",
  };
};

export const describeBotStatus = (item) => {
  const status = item?.botStatus || {};
  const listed = status.listed === true || status.status === "listed";
  if (!listed) {
    return { label: "Bot status", listed: false, text: "The bot does not list this group.", note: kNotListedNote };
  }
  const mode = status.mode ? kModeLabels[status.mode] || String(status.mode) : "";
  return {
    label: "Bot status",
    listed: true,
    text: "The bot lists this group" + (mode ? ". Its rule now: " + mode : "") + ".",
    note: "Change its rule on its own row above; nothing here changes it.",
  };
};

export const describeTopicSummary = (summary) => {
  if (!summary) return null;
  const total = Number(summary.total) || 0;
  const marks = [];
  if (summary.hasGeneral) marks.push("General");
  if (summary.closedCount) marks.push(summary.closedCount + " closed");
  if (summary.hiddenCount) marks.push(summary.hiddenCount + " hidden");
  const reason = reasonWords(summary.partialReason);
  return {
    total,
    text: plural(total, "topic", "topics") + (marks.length ? " (" + marks.join(", ") + ")" : ""),
    warning:
      summary.complete === false
        ? "Topic list incomplete: the file does not hold every topic of this forum" +
          (reason ? " (" + reason + ")" : "") +
          (summary.missedPages ? "; some pages were missed" : "") +
          ". Export the directory file again to see the rest."
        : "",
  };
};

export const describeTopic = (topic) => {
  const marks = [];
  if (topic?.isGeneral) marks.push("General");
  if (topic?.closed) marks.push("Closed");
  if (topic?.hidden) marks.push("Hidden");
  return { topicId: topic?.topicId, title: String(topic?.title || "Topic " + topic?.topicId), marks };
};

export const describeTopicsPage = (pagination) => {
  const page = Number(pagination?.page) || 1;
  const pageSize = Number(pagination?.pageSize) || 0;
  const total = Number(pagination?.total) || 0;
  if (!total || !pageSize) return { text: "No topics in the file for this forum.", hasPrev: false, hasNext: false, page };
  const from = (page - 1) * pageSize + 1;
  const to = Math.min(total, page * pageSize);
  return { text: "Topics " + from + "\u2013" + to + " of " + total, hasPrev: page > 1, hasNext: pagination?.hasMore === true, page };
};

export const describeImportedRow = (item, options = {}) => {
  const hint = item?.migrationHint ? kMigrationHints[item.migrationHint] : null;
  return {
    chatId: String(item?.chatId ?? ""),
    name: String(item?.display?.preferredTitle || item?.display?.title || "Unnamed group"),
    fileName: item?.display?.title && item.display.title !== item?.display?.preferredTitle ? String(item.display.title) : "",
    kind: kKindLabels[item?.kind] || "Group",
    isForum: item?.kind === "forum",
    archived: item?.folder === "archive",
    inactive: item?.deactivated === true,
    inactiveText: item?.deactivated === true ? "No longer active: Telegram marks this group as closed or replaced." : "",
    migrationText: hint
      ? hint(item)
      : item?.migrated && item?.migratedFromChatId
        ? "Upgraded from the older group with chat ID " + item.migratedFromChatId + "."
        : "",
    nameWarnings: (item?.display?.warnings || []).map((id) => kTitleWarnings[id] || "This name was cleaned up (" + reasonWords(id) + ")."),
    visible: describeVisibleToYou(item, options),
    bot: describeBotStatus(item),
    topics: describeTopicSummary(item?.topicSummary),
  };
};

export const describeGrants = (grants, { formatWhen = (value) => String(value || "") } = {}) =>
  (Array.isArray(grants) ? grants : []).map((grant) => {
    const reason = reasonWords(grant.partialReason);
    return {
      grantId: grant.grantId,
      text:
        (grant.accountScope?.label || "Directory file") +
        ": " +
        plural(Number(grant.groupCount) || 0, "group", "groups") +
        ", " +
        plural(Number(grant.topicCount) || 0, "topic", "topics") +
        (grant.fetchedAt ? ", fetched " + formatWhen(grant.fetchedAt) : "") +
        ".",
      warning:
        grant.complete === false
          ? "File incomplete: this export does not hold every group you can see" +
            (reason ? " (" + reason + ")" : "") +
            (grant.missedPages ? "; some pages were missed" : "") +
            ". Groups missing here may still exist. Export the directory file again for the full list."
          : "",
    };
  });

export const describeResultCount = (pagination, q = "") => {
  const total = Number(pagination?.total) || 0;
  const search = String(q || "").trim();
  if (search) {
    return total
      ? plural(total, "imported group matches", "imported groups match") + " \u201c" + search + "\u201d."
      : "No imported group matches \u201c" + search + "\u201d.";
  }
  return plural(total, "imported group", "imported groups") + ".";
};

export const describeListPage = (pagination) => {
  const page = Number(pagination?.page) || 1;
  const totalPages = Number(pagination?.totalPages) || 0;
  return { text: totalPages > 1 ? "Page " + page + " of " + totalPages : "", hasPrev: page > 1, hasNext: pagination?.hasMore === true, page };
};

export const describeImportResult = (result) => {
  if (!result) return "";
  if (result.revoked) return "This file says the export was revoked, so its names were cleared and nothing was stored. Your bot rules did not change.";
  const counts = result.counts || {};
  return (
    "Imported " +
    plural(Number(counts.groups) || 0, "group", "groups") +
    " and " +
    plural(Number(counts.topics) || 0, "topic", "topics") +
    (result.accountScope?.label ? " from " + result.accountScope.label : "") +
    (result.replaced ? ", replacing the earlier import of this file" : "") +
    ". For reference only: your bot rules did not change."
  );
};

export const hasImport = (data) => Array.isArray(data?.grants) && data.grants.length > 0;
