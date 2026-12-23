// The Groups page's pure model (GST-1975 PR 2): which section a group sits
// in, what a problem body tells the owner, what a test verdict means and how
// a rule reads. No Preact here, so every branch is unit-tested.

export const kModeOptions = [
  { value: "approved", label: "Approved" },
  { value: "trusted", label: "Trusted people" },
  { value: "silent", label: "Silent" },
  { value: "blocked", label: "Blocked" },
];

export const kModeLabels = {
  waiting: "Waiting for you",
  approved: "Approved",
  trusted: "Trusted people",
  silent: "Silent",
  blocked: "Blocked",
  custom: "Custom",
};

const kSettableModes = new Set(kModeOptions.map((option) => option.value));

// Trusted people get their own section beside Approved: the two modes differ
// in who is heard at all, which is the first thing the owner looks for.
export const kGroupSections = [
  {
    id: "waiting",
    title: "Waiting for you",
    caption: "Your agent was added to these groups and stays silent in them until you pick a rule.",
  },
  {
    id: "custom",
    title: "Custom",
    caption: "These groups have rules AlphaClaw did not write. They keep working as they are. Pick a mode to replace them; the old rules are backed up first.",
  },
  {
    id: "approved",
    title: "Approved",
    caption: "Everyone in the group can talk to your agent. Only you and people trusted with actions can make it use tools.",
  },
  {
    id: "trusted",
    title: "Trusted people",
    caption: "Only you and the people listed are heard. Everyone else in the group is ignored.",
  },
  {
    id: "silent",
    title: "Silent",
    caption: "Your agent stays in these groups and answers nobody.",
  },
  {
    id: "blocked",
    title: "Blocked",
    caption: "Your agent left these groups, ignores them, and leaves again if someone adds it back.",
  },
];

export const groupName = (group) => String(group?.title || "").trim() || String(group?.groupId || "");

// Why a row has no Telegram name. Each line states what is known and gives
// no advice about retrying.
const kNameNotes = {
  unchecked: "Name not looked up yet.",
  not_in_chat: "Telegram gives this bot no name for this ID: the bot is not in the group, or the group is no longer at this ID.",
  rate_limited: "Telegram asked the bot to wait, so this name is not looked up yet.",
  timeout: "Telegram did not answer in time, so this name is not looked up.",
  unreachable: "Telegram could not be reached, so this name is not looked up.",
  no_token: "This bot account has no token on this box, so its group names are not looked up.",
  not_attributed: "No rule under this bot account names this group, so its name is not looked up.",
  over_limit: "This server already holds as many group names as it keeps for one bot account, so this name is not looked up.",
  unavailable: "Names are not available from this server.",
};

// What a row shows as the group's name (ALPH-GROUPS-288760 part 1a).
// Telegram's own title for this bot leads once it is looked up; a name saved
// earlier is shown as saved; otherwise the ID leads and a line says why
// there is no name. A waiting group always leads with its ID, because its
// name was chosen by whoever added the bot. The name is display only: no
// request carries it and nothing is decided from it.
export const describeGroupName = (group) => {
  const id = String(group?.groupId || "");
  const display = group?.display && typeof group.display === "object" ? group.display : null;
  const status = display ? String(display.status || "") : "";
  const telegramName = status === "ok" ? String(display.title || "").trim() : "";
  const savedName = String(group?.title || "").trim();
  const name = telegramName || savedName;
  const source = telegramName ? "telegram" : savedName ? "saved" : "none";
  const leadsWithId = group?.mode === "waiting" || !name;
  let note = "";
  if (display && status === "ok" && !telegramName) note = "Telegram's name for this group has no visible characters.";
  else if (display && status !== "ok") note = kNameNotes[status] || "Name not looked up.";
  return {
    id,
    name,
    source,
    resolved: source === "telegram",
    lead: leadsWithId ? id : name,
    leadsWithId,
    second: leadsWithId && name ? (source === "telegram" ? "Name set in Telegram: " : "Saved name: ") + name : "",
    sourceLabel: !leadsWithId && source === "saved" && display ? "Saved name, not confirmed by Telegram." : "",
    note,
  };
};

// Search (part 1a): one field, a name or an ID. A name matches as a
// case-insensitive substring. A number is matched against the loaded IDs by
// its digits, with or without the minus sign or the -100 prefix and with
// stray spaces; the typed text is never rewritten into an ID.
export const parseGroupQuery = (query) => {
  const text = String(query ?? "").trim();
  if (!text) return { kind: "none", text: "" };
  const compact = text.replace(/[\s\u00a0\u2009\u202f]+/g, "");
  if (/^-?\d+$/.test(compact)) return { kind: "id", text, digits: compact.replace(/^-/, "") };
  return { kind: "name", text, needle: text.toLowerCase() };
};

const idDigits = (group) => String(group?.groupId || "").replace(/^-/, "");
const namesOf = (group) => [describeGroupName(group).name, String(group?.title || "")].map((name) => name.toLowerCase()).filter(Boolean);

export const filterGroups = (groups = [], query = "") => {
  const list = (Array.isArray(groups) ? groups : []).filter((group) => group?.groupId);
  const parsed = parseGroupQuery(query);
  if (parsed.kind === "none") return list;
  if (parsed.kind === "name") return list.filter((group) => namesOf(group).some((name) => name.includes(parsed.needle)));
  const exact = list.filter((group) => idDigits(group) === parsed.digits || idDigits(group) === "100" + parsed.digits);
  if (exact.length) return exact;
  return list.filter((group) => idDigits(group).includes(parsed.digits) || namesOf(group).some((name) => name.includes(parsed.text.toLowerCase())));
};

const kMinPastedIdDigits = 5;
export const describeGroupSearch = ({ groups = [], query = "" } = {}) => {
  const total = (Array.isArray(groups) ? groups : []).filter((group) => group?.groupId).length;
  const parsed = parseGroupQuery(query);
  const matches = filterGroups(groups, query);
  if (parsed.kind === "none") return { active: false, matches, status: total + (total === 1 ? " group" : " groups") + " loaded", empty: "" };
  const looksLikeId = parsed.kind === "id" && parsed.digits.length >= kMinPastedIdDigits;
  return {
    active: true,
    matches,
    status: matches.length + " of " + total + (total === 1 ? " group" : " groups"),
    empty: matches.length ? "" : looksLikeId ? "Not in the loaded list for this bot." : "No loaded group has a name or ID containing " + JSON.stringify(parsed.text) + ".",
  };
};

// Groups whose name has not been asked for yet. Only these are looked up
// without the owner tapping "Refresh names".
export const uncheckedNameIds = (data) =>
  (Array.isArray(data?.groups) ? data.groups : []).filter((group) => group?.display?.status === "unchecked").map((group) => String(group.groupId));

// Groups the server holds no answer for: not asked for yet, or held back by a
// wait Telegram asked for, a missing token, names that are not available or
// the server's own limit. The page remembers which of these it asked about.
const kHeldNameStatuses = new Set(["ok", "not_in_chat", "timeout", "unreachable"]);
export const unansweredNameIds = (data) =>
  (Array.isArray(data?.groups) ? data.groups : []).filter((group) => !kHeldNameStatuses.has(group?.display?.status)).map((group) => String(group.groupId));

// Whether a name lookup has more to ask for. The server looks up a bounded
// batch per request and says how many are still owed; the page asks for the
// next batch only when the last one reached Telegram and nothing is in the
// way (no wait asked by Telegram, no rejected token).
const kAskedOfTelegram = new Set(["ok", "not_in_chat", "timeout", "unreachable"]);
export const namesLookupContinues = (result) =>
  result?.outcome === "ok" &&
  Number(result.remaining) > 0 &&
  !result.retryAfterSeconds &&
  (Array.isArray(result.results) ? result.results : []).some((item) => kAskedOfTelegram.has(item?.status));

// How many loaded groups show Telegram's own name, out of every group loaded
// for this bot account. A plain count that says nothing about rules.
export const describeNamesCount = (groups = []) => {
  const list = (Array.isArray(groups) ? groups : []).filter((group) => group?.groupId);
  const resolved = list.filter((group) => describeGroupName(group).resolved).length;
  return { resolved, total: list.length, text: resolved + " of " + list.length + (list.length === 1 ? " name" : " names") + " from Telegram" };
};

// One line about name lookups for this bot, when there is something to say.
// It never says a rule changed: names and rules are separate.
export const describeNamesState = ({ display = null, names = null } = {}) => {
  const tail = " Group rules are not affected.";
  if (names?.problem) {
    const problem = names.problem;
    const detail = problem.detail && problem.detail !== problem.title ? " " + String(problem.detail) : "";
    return { tone: "bad", word: "Names not looked up", text: String(problem.title || "The name lookup failed.") + detail + (/not affected/.test(detail) ? "" : tail) };
  }
  const outcome = names?.outcome || "";
  // Telegram's wait is read from the list, where the server counts it down,
  // and never from the last lookup's answer, which would keep the line up
  // after the wait is over.
  const wait = Number(display?.retryAfterSeconds || 0);
  if (wait > 0) {
    return { tone: "warn", word: "Names paused", text: "Telegram asked this bot to wait " + wait + (wait === 1 ? " second" : " seconds") + " before more names are looked up." + tail };
  }
  if (outcome === "token_rejected") return { tone: "bad", word: "Names not looked up", text: "Telegram rejected this bot's token." + tail };
  if (outcome === "unreachable") return { tone: "warn", word: "Names not looked up", text: "Telegram could not be reached from this server." + tail };
  if (outcome === "no_token" || display?.status === "no_token") {
    return { tone: "warn", word: "Names not looked up", text: "This bot account has no token on this box, and no other bot's token is tried in its place." + tail };
  }
  return null;
};

const sortKey = (group) => groupName(group).toLowerCase() + "\u0000" + String(group?.groupId || "");

// A mode the page does not know (a newer server) reads as Custom, so it is
// shown with its rules and never edited blind.
export const sectionIdForGroup = (group) => {
  const mode = group?.mode;
  if (mode === "waiting" || kSettableModes.has(mode)) return mode;
  return "custom";
};

export const sortGroupsIntoSections = (groups = []) => {
  const buckets = new Map(kGroupSections.map((section) => [section.id, []]));
  for (const group of Array.isArray(groups) ? groups : []) {
    if (!group?.groupId) continue;
    buckets.get(sectionIdForGroup(group)).push(group);
  }
  const lastJoin = (group) => Date.parse(group?.seen?.lastJoinAt || group?.seen?.firstSeenAt || "") || 0;
  buckets.get("waiting").sort((a, b) => lastJoin(b) - lastJoin(a) || sortKey(a).localeCompare(sortKey(b)));
  for (const id of ["custom", "approved", "trusted", "silent", "blocked"]) buckets.get(id).sort((a, b) => sortKey(a).localeCompare(sortKey(b)));
  return kGroupSections
    .map((section) => ({ ...section, groups: buckets.get(section.id) }))
    .filter((section) => section.groups.length > 0);
};

const plural = (count, one, many = one + "s") => count + " " + (count === 1 ? one : many);

export const buildGroupsHeadline = ({ data = null, problem = null } = {}) => {
  if (problem?.code === "rules_unreadable") return "AlphaClaw cannot read its Telegram group rules file, so nothing can be shown or saved.";
  if (!data) return problem ? "The Telegram groups could not be loaded." : "Loading…";
  if (data.configured === false) return "Telegram is not set up on this box.";
  const groups = Array.isArray(data.groups) ? data.groups : [];
  if (!groups.length) return "Your agent has not been added to any Telegram group yet.";
  const failed = groups.filter((group) => group.activation?.state === "failed").length;
  if (failed) return plural(failed, "group rule") + " failed to activate in OpenClaw.";
  const waiting = groups.filter((group) => group.mode === "waiting").length;
  if (waiting) return plural(waiting, "group") + (waiting === 1 ? " waits" : " wait") + " for you to pick a rule.";
  const pending = groups.filter((group) => group.activation?.state === "pending_activation").length;
  if (pending) return plural(pending, "group rule") + (pending === 1 ? " is" : " are") + " saved and pending activation in OpenClaw.";
  const custom = groups.filter((group) => sectionIdForGroup(group) === "custom").length;
  if (custom) return plural(custom, "group") + (custom === 1 ? " has" : " have") + " rules set outside AlphaClaw.";
  return "Every Telegram group your agent is in has a rule.";
};

export const countByMode = (groups = []) => {
  const counts = {};
  for (const group of Array.isArray(groups) ? groups : []) {
    const id = sectionIdForGroup(group);
    counts[id] = (counts[id] || 0) + 1;
  }
  return counts;
};

// What a request that would save a mode sends. Trusted people only belong to
// the two modes that hear people; Custom rules are replaced only with convert.
export const buildPolicyBody = ({ group, mode, trusted = null, normalizeTopics = false, dryRun = false }) => {
  const body = { mode };
  if (mode === "approved" || mode === "trusted") {
    body.trusted = (trusted ?? group?.trusted ?? []).map((person) => ({
      id: String(person.id),
      scope: person.scope === "actions" ? "actions" : "conversation",
      ...(person.label ? { label: person.label } : {}),
    }));
  }
  // No name is sent: a displayed name is never written into the rules.
  if (sectionIdForGroup(group) === "custom") body.convert = true;
  if (normalizeTopics) body.normalizeTopics = true;
  if (dryRun) body.dryRun = true;
  return body;
};

const kUserIdPattern = /^\d{1,20}$/;
export const kMaxLabelChars = 120;

// Checks a person typed into an add form. Returns { person } or { error }.
export const parsePersonInput = ({ id = "", label = "", owners = [] } = {}) => {
  const cleanId = String(id || "").trim();
  if (!cleanId) return { error: "Enter the person's numeric Telegram user id." };
  if (!kUserIdPattern.test(cleanId)) return { error: "A Telegram user id is digits only, for example 100000001. Usernames do not work here." };
  if ((owners || []).map(String).includes(cleanId)) return { error: "That is an owner. Owners are always heard and can never be blocked." };
  const cleanLabel = String(label || "").replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, kMaxLabelChars);
  return { person: { id: cleanId, ...(cleanLabel ? { label: cleanLabel } : {}) } };
};

export const upsertTrusted = (list = [], person) => {
  const rest = (list || []).filter((entry) => String(entry.id) !== String(person.id));
  return [...rest, { scope: "conversation", ...person }].sort((a, b) => String(a.id).localeCompare(String(b.id)));
};

export const removeTrusted = (list = [], id) => (list || []).filter((entry) => String(entry.id) !== String(id));

export const setTrustedScope = (list = [], id, scope) =>
  (list || []).map((entry) => (String(entry.id) === String(id) ? { ...entry, scope } : entry));

// The block list is saved whole: the next list is what PUT receives.
export const nextBlockedList = (list = [], { add = null, removeId = null } = {}) => {
  const current = (list || []).map((entry) => ({ id: String(entry.id), ...(entry.label ? { label: entry.label } : {}) }));
  const kept = current.filter((entry) => entry.id !== String(removeId ?? "") && entry.id !== String(add?.id ?? ""));
  return add ? [...kept, add] : kept;
};

export const personName = (person) => String(person?.label || "").trim() || "Telegram user " + String(person?.id ?? "");

// ── Problem bodies ──────────────────────────────────────────────

// Fixes that name an API step the page does for the owner.
const kUiFix = {
  revision_required: "Reload the page and make the change again.",
  revision_mismatch: "Someone changed this group since the page loaded. The page now shows the new rules; check them and make the change again.",
  custom_config: "Pick a mode and confirm replacing the custom rules. The old rules are backed up first.",
  topic_override: "Preview the change again with the topic overrides removed, so the group's mode applies to every topic.",
  leave_failed: "The group is silent and stays silent. Press Try leaving again; the join watcher also leaves it if your agent is added back.",
  group_migrated: "This group moved to a new supergroup id. Pick the rule on the migrated group row instead.",
  humans_only: "Sign in to AlphaClaw as a person to change group rules.",
};

const kRetryCopy = { none: "Sending the same change again will not help.", "safe to retry": "Safe to try again." };

const sentence = (text) => {
  const value = String(text || "").trim();
  if (!value) return "";
  const capital = value[0].toUpperCase() + value.slice(1);
  return /[.!?]$/.test(capital) ? capital : capital + ".";
};

// A retry that names an API step ("with convert set") is replaced by the
// page's own fix for that code.
export const describeRetry = (retry, code = null) => {
  if (!retry) return "";
  if (kUiFix[code] && /^(with |after reading)/.test(retry)) return "";
  if (kRetryCopy[retry]) return kRetryCopy[retry];
  if (/^(after|with) /.test(retry)) return "Try again " + retry + ".";
  return sentence(retry);
};

export const describeSideEffects = (problem, { action = "" } = {}) => {
  const effects = problem?.sideEffects;
  if (effects === "none") return "Nothing was changed.";
  if (effects === "complete") return "The change was saved.";
  if (effects !== "partial") return "";
  if (problem.code === "leave_failed") return "Part of the change was saved: the group is blocked and silent, but your agent is still a member.";
  if (action === "blocked") return "Part of the change was saved: the block is recorded, so AlphaClaw's group guard already ignores the group, but OpenClaw's config was not updated. Send the same change again to finish it.";
  return "Part of the change was saved before it failed. Reload the page to see what was saved before you try again.";
};

// The fields an error card shows, from a problem body or a plain error.
export const describeProblem = (problemOrError, { action = "" } = {}) => {
  const problem = problemOrError?.problem || problemOrError || {};
  const code = problem.code || null;
  const title = String(problem.title || problemOrError?.message || "Something went wrong");
  const detail = problem.detail && problem.detail !== title ? String(problem.detail) : "";
  return {
    code,
    status: problem.status || null,
    title,
    detail,
    fix: kUiFix[code] || String(problem.fix || ""),
    retry: describeRetry(problem.retry, code),
    sideEffects: describeSideEffects(problem, { action }),
    partial: problem.sideEffects === "partial",
    tone: problem.sideEffects === "partial" ? "warn" : "bad",
  };
};

// rules_unreadable: telegram/group-rules.json under AlphaClaw's root is not a
// JSON object, so the server refuses every read and write until it is fixed.
export const describeRulesUnreadable = (problem = {}) => ({
  title: "Fix AlphaClaw's group rules file to use this page",
  detail: String(problem.detail || ""),
  steps: [
    "Open telegram/group-rules.json in AlphaClaw's root directory (ALPHACLAW_ROOT_DIR, ~/.alphaclaw by default). The detail above names the exact path and the problem.",
    "Fix it so the whole file is one JSON object, for example {\"version\":1,\"groups\":{},\"blockedSenders\":[]}: groups must be an object and blockedSenders a list. To go back to the last rules AlphaClaw saved, copy telegram/group-rules.last-good.json over it.",
    "If you cannot fix it, move it aside (for example rename it to group-rules.json.broken). AlphaClaw then starts from empty rules: the block list it held is gone, so blocked people are heard again until you block them again, and groups this page had set show as Custom until you pick their mode again. Backups of earlier group rules stay in telegram/group-rules-backups/.",
    "Reload this page.",
  ],
});

// ── Group guard ─────────────────────────────────────────────────

const kGuardReasons = {
  missing: "openclaw.json has no entry for AlphaClaw's group guard plugin yet, for example because Telegram was added after the gateway started. Restart the gateway so AlphaClaw adds it.",
  foreign: "The group-guard entry in openclaw.json is not AlphaClaw's, so AlphaClaw's guard is not the one that would run.",
  disabled: "AlphaClaw's group guard plugin is switched off in openclaw.json: its entry, its conversation access, its load path or the plugins allow and deny lists.",
};

export const describeGroupGuard = (groupGuard) => {
  if (!groupGuard || groupGuard.enforced !== false) return null;
  return {
    title: "Blocks are not enforced",
    reason: kGuardReasons[groupGuard.reason] || "The gateway does not report the group guard plugin as running.",
    effect: "People on your block list are still heard wherever a group's rule lets them in. Blocked and silent groups stay off through OpenClaw's own config.",
  };
};

// ── Live activation & supergroup migration ──────────────────────

const kActivationMeta = {
  verified_active: { label: "Verified active", tone: "ok" },
  pending_activation: { label: "Pending activation", tone: "warn" },
  saved: { label: "Saved", tone: "neutral" },
  failed: { label: "Activation failed", tone: "bad" },
};

export const describeGroupActivation = (activation) => {
  if (!activation || typeof activation !== "object" || !activation.state) return null;
  const meta = kActivationMeta[activation.state] || { label: String(activation.label || activation.state), tone: "neutral" };
  return {
    state: activation.state,
    label: String(activation.label || meta.label),
    tone: meta.tone,
    reason: activation.reason || null,
    summary: String(activation.summary || ""),
    detail: String(activation.detail || ""),
    action: String(activation.action || ""),
    verified: activation.verified === true,
    downstreamNote: activation.downstreamNote ? String(activation.downstreamNote) : "",
    needsAttention: activation.state === "pending_activation" || activation.state === "failed",
  };
};

export const describeRuntimeActivation = (runtimeActivation) => {
  const issue = runtimeActivation?.issue;
  if (!issue || typeof issue !== "object" || !issue.title) return null;
  return {
    state: issue.state || "pending_activation",
    tone: issue.state === "failed" ? "bad" : "warn",
    reason: issue.reason || null,
    title: String(issue.title),
    detail: String(issue.detail || ""),
    action: String(issue.action || ""),
  };
};

export const hasPendingActivation = (data) => {
  if (!data || typeof data !== "object") return false;
  if (data.runtimeActivation?.reloadDeferred || data.runtimeActivation?.channelPaused) return true;
  return (Array.isArray(data.groups) ? data.groups : []).some((entry) => entry?.activation?.state === "pending_activation");
};

export const describeGroupMigration = (group) => {
  const migratedTo =
    typeof group?.migratedTo === "string"
      ? group.migratedTo.trim()
      : String(group?.migratedTo?.toGroupId || "").trim();
  if (migratedTo) {
    return {
      kind: "migrated_to",
      toGroupId: migratedTo,
      text: "Telegram upgraded this group to supergroup " + migratedTo + ". Manage rules on the migrated supergroup row; saving there removes this old id.",
    };
  }
  if (Array.isArray(group?.staleMigratedIds) && group.staleMigratedIds.length) {
    const staleIds = group.staleMigratedIds.map(String).filter(Boolean);
    if (staleIds.length) {
      return {
        kind: "stale_origins",
        staleIds,
        text: "Migrated from old group id " + staleIds.join(", ") + " (still present in openclaw.json; saving this group removes the stale entry).",
      };
    }
  }
  if (Array.isArray(group?.migratedFrom) && group.migratedFrom.length) {
    const oldIds = group.migratedFrom
      .map((entry) => (typeof entry === "string" ? entry.trim() : String(entry?.fromGroupId || "").trim()))
      .filter(Boolean);
    if (oldIds.length) {
      return {
        kind: "migrated_from",
        oldIds,
        text: "Migrated from Telegram group " + oldIds.join(", ") + ".",
      };
    }
  }
  return null;
};

export const describeSaveToast = ({ group, mode, result = null, message = "" } = {}) => {
  const activation = describeGroupActivation(result?.activation);
  const backupSuffix = result?.backup ? ". The old rules are backed up" : "";
  const base = message
    ? String(message).replace(/\.$/, "")
    : groupName(group) + " is now " + (kModeLabels[mode] || String(mode || ""));
  if (!activation) {
    return { text: message ? String(message) : base + backupSuffix + ".", level: "success" };
  }
  if (activation.state === "verified_active") {
    return {
      text: (message ? base : groupName(group) + " is now " + (kModeLabels[mode] || String(mode || ""))) + " (verified active in OpenClaw)" + backupSuffix + ".",
      level: "success",
    };
  }
  const savedBase = message ? base : groupName(group) + " saved as " + (kModeLabels[mode] || String(mode || ""));
  if (activation.state === "pending_activation") {
    return {
      text: savedBase + " — pending OpenClaw activation" + (activation.summary ? " (" + activation.summary + ")" : "") + backupSuffix + ".",
      level: "warning",
    };
  }
  if (activation.state === "failed") {
    return {
      text: savedBase + ", but activation failed" + (activation.summary ? " (" + activation.summary + ")" : "") + backupSuffix + "." + (activation.action ? " " + activation.action : ""),
      level: "error",
    };
  }
  return {
    text: savedBase + " on disk (live OpenClaw verification unavailable)" + backupSuffix + ".",
    level: "info",
  };
};

// ── Test verdicts ───────────────────────────────────────────────

export const kRoleLabels = {
  owner: "Owner",
  trusted_actions: "Trusted with actions",
  trusted_conversation: "Trusted to talk",
  group_allow_from: "In the group's allowFrom",
  tools_by_sender: "Has a per-person tool rule",
  account_group_allow_from: "In the bot's groupAllowFrom",
  blocked: "Blocked person",
  asked: "Asked about",
  anyone_else: "Anyone else",
};

const kReplyCopy = {
  always: { word: "Replies", detail: "to every message", tone: "ok" },
  when_mentioned: { word: "Replies", detail: "when mentioned", tone: "ok" },
  never: { word: "Ignored", detail: "", tone: "neutral" },
};

const kActionsCopy = { all: "every tool", limited: "some tools", none: "no tools" };

export const kReasonCopy = {
  "group-chat-not-allowed": "OpenClaw does not admit this group.",
  "group-disabled": "The group is turned off (Silent or Blocked).",
  "group-policy-disabled": "Group messages are turned off for this bot.",
  "group-override-unauthorized": "Not on this group's list of people who are heard.",
  "group-policy-allowlist-unauthorized": "Not on the list of people who are heard.",
  "group-policy-allowlist-empty": "Nobody is on the list of people who are heard.",
  blocked_sender: "On your block list.",
  blocked_group: "The group is blocked.",
  guard_not_enforced: "On your block list, but the group guard is not running, so the block does not apply.",
};

const kGuardSkippedCopy = {
  blocked_sender: kReasonCopy.guard_not_enforced,
  blocked_group: "The group is blocked, but the group guard is not running, so this turn is not dropped.",
};

export const kLayerLabels = {
  "openclaw.group": "OpenClaw group policy",
  "telegram.ingress": "Telegram channel access",
  "alphaclaw.group-guard": "AlphaClaw group guard",
  "openclaw.tools": "OpenClaw tool policy",
  "box.plugins": "Other plugins on this box",
};

const describeReason = (reason) => (reason ? kReasonCopy[reason] || reason : "");

const describeLayer = (layer) => {
  const label = kLayerLabels[layer.layer] || String(layer.layer || "Unknown check");
  if (layer.enforced === false) {
    const detail = kGuardSkippedCopy[layer.wouldDrop] || describeReason(layer.reason || "guard_not_enforced");
    return { label, tone: "warn", verdict: "not enforced", detail, source: layer.source || "" };
  }
  if (layer.allowed === false) return { label, tone: "neutral", verdict: "stops here", detail: describeReason(layer.reason), source: layer.source || "" };
  const detail = layer.layer === "openclaw.tools" && layer.actions ? "Allows " + (kActionsCopy[layer.actions] || layer.actions) + "." : "";
  return { label, tone: "ok", verdict: "passes", detail, source: layer.source || "" };
};

const isNotModelled = (layer) => layer?.layer === "box.plugins" || layer?.source === "not modelled";

export const describeSender = (sender = {}, { notModelled = [] } = {}) => {
  const layers = Array.isArray(sender.layers) ? sender.layers : [];
  const plugins = [...new Set([...layers.filter(isNotModelled).flatMap((layer) => layer.plugins || []), ...(notModelled || [])])];
  const reply = kReplyCopy[sender.reply] || { word: String(sender.reply || "Unknown"), detail: "", tone: "neutral" };
  const skippedGuard = layers.find((layer) => layer.layer === "alphaclaw.group-guard" && layer.enforced === false);
  const guardSkipped = Boolean(skippedGuard);
  return {
    key: sender.id ?? "anyone-else",
    name: sender.id ? String(sender.label || "").trim() : sender.label || "Anyone else",
    id: sender.id || null,
    roles: (sender.roles || []).filter((role) => role !== "anyone_else").map((role) => kRoleLabels[role] || role),
    reply: { ...reply, tone: guardSkipped && sender.reply !== "never" ? "warn" : reply.tone },
    actions: sender.reply === "never" ? "" : kActionsCopy[sender.actions] || String(sender.actions || ""),
    reason: describeReason(sender.reason) || (guardSkipped ? kGuardSkippedCopy[skippedGuard.wouldDrop] || kReasonCopy.guard_not_enforced : ""),
    modelled: layers.filter((layer) => !isNotModelled(layer)).map(describeLayer),
    notModelled: plugins,
    guardSkipped,
  };
};

// ── Rules ───────────────────────────────────────────────────────

const describeTools = (value) => {
  if (!value || typeof value !== "object") return JSON.stringify(value);
  const deny = Array.isArray(value.deny) ? value.deny : [];
  const allow = Array.isArray(value.allow) ? value.allow : [];
  if (!deny.length && !allow.length && Object.keys(value).length === 0) return "every tool";
  if (deny.includes("*") && !allow.length) return "no tools";
  return JSON.stringify(value);
};

// One line per owned key, in a fixed order, for previews and Custom groups.
export const describeRules = (rules) => {
  if (!rules || typeof rules !== "object") return [];
  const lines = [];
  if (rules.enabled !== undefined) lines.push({ key: "enabled", value: rules.enabled === false ? "false (nobody is heard)" : String(rules.enabled) });
  if (rules.groupPolicy !== undefined) {
    const meaning = { open: " (every member is heard)", allowlist: " (only listed people are heard)", disabled: " (nobody is heard)" }[rules.groupPolicy] || "";
    lines.push({ key: "groupPolicy", value: String(rules.groupPolicy) + meaning });
  }
  if (rules.allowFrom !== undefined) lines.push({ key: "allowFrom", value: Array.isArray(rules.allowFrom) && rules.allowFrom.length ? rules.allowFrom.join(", ") : "nobody" });
  if (rules.tools !== undefined) lines.push({ key: "tools", value: describeTools(rules.tools) });
  if (rules.toolsBySender && typeof rules.toolsBySender === "object") {
    for (const [who, value] of Object.entries(rules.toolsBySender)) {
      lines.push({ key: "toolsBySender " + (who === "*" ? "everyone else" : who.replace(/^id:/, "")), value: describeTools(value) });
    }
  }
  return lines;
};

export const describeTopicOverride = (override = {}) => {
  const keys = Array.isArray(override.keys) ? override.keys : [];
  return {
    threadId: String(override.threadId ?? ""),
    settings: keys.map((key) => key + " " + JSON.stringify(override[key])).join(", "),
  };
};

export const confirmCopyForMode = ({ group, mode }) => {
  // A change that lets people in leads with the full ID; the name comes
  // second, marked with where it came from.
  const grants = mode === "approved" || mode === "trusted";
  const shown = describeGroupName(group);
  const name = grants ? "group " + shown.id : groupName(group);
  const nameLine = grants && shown.name ? (shown.source === "telegram" ? "Name set in Telegram: " : "Saved name: ") + shown.name : "";
  const converting = sectionIdForGroup(group) === "custom";
  const base = {
    approved: { title: "Approve " + name + "?", confirmLabel: "Approve group", tone: "primary", message: "Everyone in the group can talk to your agent. Only you and people trusted with actions can make it use tools." },
    trusted: { title: "Hear only trusted people in " + name + "?", confirmLabel: "Save trusted people", tone: "primary", message: "Only you and the people listed are heard. Everyone else in the group is ignored." },
    silent: { title: "Silence " + name + "?", confirmLabel: "Silence group", tone: "warning", message: "Your agent stays in the group and answers nobody, you included." },
    blocked: { title: "Block " + name + " and leave it?", confirmLabel: "Block and leave", tone: "danger", message: "Your agent leaves the group now, ignores it, and leaves again if someone adds it back." },
  }[mode] || { title: "Change " + name + "?", confirmLabel: "Save", tone: "primary", message: "" };
  if (!converting) return { ...base, converting, nameLine };
  return {
    ...base,
    converting,
    nameLine,
    confirmLabel: "Replace rules",
    tone: mode === "blocked" ? "danger" : "warning",
    message: base.message + " This replaces the group's custom rules (enabled, groupPolicy, allowFrom, tools and toolsBySender). The old rules are backed up in telegram/group-rules-backups/ under AlphaClaw's root first.",
  };
};
