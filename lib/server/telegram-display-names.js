// Display names for Telegram groups (ALPH-GROUPS-288760 part 1a).
//
// Names are display only. Nothing here grants, widens or decides access:
// rules stay bound to numeric IDs and a person's approval. No rule-writing
// or rule-evaluating module imports this file; the route joins names onto
// its answer after the rules are computed (a test holds that boundary).
//
// Names live in this process's memory only, keyed by bot account, bot user
// ID and chat ID, for at most maxEntries groups per bot account. An answer
// is never pushed out to make room for another: a group past that count
// reads "over_limit" and is not looked up. Nothing is written to disk. The Telegram client this code
// can reach is a frozen facade with three read methods, built by the caller
// from the bot the gateway uses for that account: it cannot send, leave or
// edit, and it is not the shared client in telegram-api.js.

const { kNamesFacadeMethods, TelegramNamesError } = require("./telegram-names-fetcher");

const kMaxNameGraphemes = 64;
const kDefaultLimits = Object.freeze({
  maxEntries: 500,
  maxPerRefresh: 30,
  concurrency: 3,
  failedLookupTtlMs: 10 * 60 * 1000,
  manualRefreshCooldownMs: 10 * 1000,
});
const kLookupStatuses = Object.freeze(["ok", "not_in_chat", "rate_limited", "timeout", "unreachable"]);

const kEmojiBeforeJoiner = /\p{Extended_Pictographic}[\uFE0F\u{1F3FB}-\u{1F3FF}]*$/u;
const kEmojiAfterJoiner = /^\p{Extended_Pictographic}/u;
const kControlChar = /^\p{Cc}$/u;
const kFormatChar = /^\p{Cf}$/u;
const kLineBreakChar = /^[\p{Zl}\p{Zp}]$/u;
const kVisibleChar = /[^\s\p{M}]/u;
const segmentGraphemes = (text) => {
  if (typeof Intl !== "undefined" && typeof Intl.Segmenter === "function") {
    return [...new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(text)].map((part) => part.segment);
  }
  return Array.from(text);
};

// The one display sanitiser for a name that came from Telegram. Control
// characters become a space; format characters (bidi overrides and isolates,
// zero-width characters, tags) are dropped by Unicode property, except a
// zero-width joiner that sits inside an emoji sequence. The result is
// clamped to 64 graphemes. An empty result means "nothing visible is left".
const sanitizeDisplayName = (value) => {
  const chars = Array.from(typeof value === "string" ? value : "");
  let out = "";
  for (let index = 0; index < chars.length; index += 1) {
    const char = chars[index];
    if (char === "\u200d") {
      if (kEmojiBeforeJoiner.test(out) && kEmojiAfterJoiner.test(chars[index + 1] || "")) out += char;
      continue;
    }
    if (kControlChar.test(char) || kLineBreakChar.test(char)) {
      out += " ";
      continue;
    }
    if (kFormatChar.test(char)) continue;
    out += char;
  }
  const collapsed = out.replace(/\s+/gu, " ").trim();
  if (!kVisibleChar.test(collapsed)) return { text: "", cut: false };
  const graphemes = segmentGraphemes(collapsed);
  if (graphemes.length <= kMaxNameGraphemes) return { text: collapsed, cut: false };
  return { text: graphemes.slice(0, kMaxNameGraphemes).join("").trimEnd() + "…", cut: true };
};

const kNotInChatKinds = Object.freeze(["chat_not_found", "bot_not_member", "chat_upgraded"]);

// resolveFetcher(accountId) is built outside this module. It answers
// { fetcher, botId } for the bot the gateway uses for that account, or null
// when that account has no token on this box. It never falls back to
// another account's bot.
const createTelegramDisplayNames = ({ resolveFetcher, now = () => Date.now(), limits = {} } = {}) => {
  const limit = { ...kDefaultLimits, ...limits };
  const entries = new Map();
  const inflight = new Map();
  const pausedUntil = new Map();
  const lastManualRefresh = new Map();
  const botKeyOf = (accountId, botId) => accountId + "|" + botId;
  const keyOf = (accountId, botId, groupId) => botKeyOf(accountId, botId) + "|" + groupId;

  const resolve = (accountId) => {
    const resolved = typeof resolveFetcher === "function" ? resolveFetcher(accountId) : null;
    if (!resolved?.fetcher || !resolved.botId) return null;
    const facadeKeys = Object.keys(resolved.fetcher).sort();
    if (!Object.isFrozen(resolved.fetcher) || facadeKeys.join(",") !== [...kNamesFacadeMethods].sort().join(",")) {
      throw new Error("telegram names: the Telegram client handed in is not the read-only facade");
    }
    return { fetcher: resolved.fetcher, botId: String(resolved.botId) };
  };

  const heldFor = (accountId) => {
    let held = 0;
    for (const key of entries.keys()) if (key.startsWith(accountId + "|")) held += 1;
    return held;
  };
  const store = ({ accountId, key, entry }) => {
    if (!entries.has(key) && heldFor(accountId) >= limit.maxEntries) return false;
    entries.set(key, entry);
    return true;
  };
  const pauseSecondsLeft = (botKey) => {
    const until = pausedUntil.get(botKey) || 0;
    const left = Math.ceil((until - now()) / 1000);
    if (left > 0) return left;
    pausedUntil.delete(botKey);
    return 0;
  };
  const publicEntry = (entry) => ({
    status: entry.status,
    title: entry.status === "ok" ? entry.title : null,
    ...(entry.status === "ok" ? { source: "telegram", type: entry.type, isForum: entry.isForum, cut: entry.cut } : {}),
    ...(entry.reason ? { reason: entry.reason } : {}),
    fetchedAt: new Date(entry.at).toISOString(),
  });

  // What is in memory for these groups. Makes no Telegram call. Entries for
  // groups no longer listed for this account, or cached for a different bot
  // on the same account, are dropped here.
  const read = ({ accountId = "default", groupIds = [] } = {}) => {
    const resolved = resolve(accountId);
    const names = {};
    if (!resolved) {
      for (const key of [...entries.keys()]) if (key.startsWith(accountId + "|")) entries.delete(key);
      for (const groupId of groupIds) names[groupId] = { status: "no_token", title: null };
      return { status: "no_token", names, retryAfterSeconds: null };
    }
    const botKey = botKeyOf(accountId, resolved.botId);
    const wanted = new Set(groupIds.map((groupId) => keyOf(accountId, resolved.botId, groupId)));
    for (const key of [...entries.keys()]) if (key.startsWith(accountId + "|") && !wanted.has(key)) entries.delete(key);
    const paused = pauseSecondsLeft(botKey);
    const full = heldFor(accountId) >= limit.maxEntries;
    for (const groupId of groupIds) {
      const entry = entries.get(keyOf(accountId, resolved.botId, groupId));
      names[groupId] = entry ? publicEntry(entry) : { status: full ? "over_limit" : paused ? "rate_limited" : "unchecked", title: null };
    }
    return { status: "ok", names, retryAfterSeconds: paused || null };
  };

  const lookupOne = ({ fetcher, accountId, key, groupId }) => {
    const running = inflight.get(key);
    if (running) return running;
    const task = (async () => {
      try {
        const chat = await fetcher.getChat(groupId);
        // Only what is shown is kept: the title, the chat type and whether
        // it is a forum. Nothing else in Telegram's answer is read.
        const { text, cut } = sanitizeDisplayName(chat?.title);
        const entry = { status: "ok", title: text, cut, type: typeof chat?.type === "string" ? chat.type.slice(0, 20) : null, isForum: chat?.is_forum === true, at: now() };
        return { status: store({ accountId, key, entry }) ? "ok" : "over_limit" };
      } catch (error) {
        const kind = error instanceof TelegramNamesError ? error.kind : "unexpected";
        if (kind === "unexpected") throw error;
        if (kind === "rate_limited") return { status: "rate_limited", retryAfterSeconds: error.retryAfterSeconds || 1 };
        if (kind === "token_rejected" || kind === "no_token") return { status: kind };
        const status = kNotInChatKinds.includes(kind) ? "not_in_chat" : kind === "timeout" ? "timeout" : "unreachable";
        return { status: store({ accountId, key, entry: { status, reason: kNotInChatKinds.includes(kind) ? kind : null, at: now() } }) ? status : "over_limit" };
      } finally {
        inflight.delete(key);
      }
    })();
    inflight.set(key, task);
    return task;
  };

  // Looks up names for groups the caller already attributed to this account.
  // manual = the person tapped "Refresh names": every answer held for these
  // groups is marked as owed again, at most once per cooldown for a bot; a
  // tap that comes sooner marks nothing and carries on with what is already
  // owed. Each call then asks for one bounded
  // batch of what is owed (groups with no answer yet first, then the oldest
  // answers) and says how many are left, so calling again without manual
  // works through the rest. Without manual, only groups with no answer yet,
  // owed ones, and failed ones whose ten minutes have passed are asked. A
  // Telegram 429 pauses every lookup for that bot until its retry_after has
  // passed.
  const refresh = async ({ accountId = "default", groupIds = [], manual = false } = {}) => {
    const resolved = resolve(accountId);
    if (!resolved) return { outcome: "no_token", results: [], remaining: 0, retryAfterSeconds: null };
    const botKey = botKeyOf(accountId, resolved.botId);
    const paused = pauseSecondsLeft(botKey);
    if (paused) return { outcome: "rate_limited", results: [], remaining: groupIds.length, retryAfterSeconds: paused };
    const lastTap = lastManualRefresh.get(botKey);
    const markOwed = manual && (lastTap === undefined || now() - lastTap >= limit.manualRefreshCooldownMs);
    if (markOwed) lastManualRefresh.set(botKey, now());
    let room = Math.max(0, limit.maxEntries - heldFor(accountId));
    const unanswered = [];
    const owed = [];
    const overLimit = [];
    for (const groupId of groupIds) {
      const entry = entries.get(keyOf(accountId, resolved.botId, groupId));
      if (!entry) {
        if (room > 0) unanswered.push(groupId);
        else overLimit.push({ groupId, status: "over_limit" });
        room -= 1;
        continue;
      }
      if (markOwed) entry.owed = true;
      if (entry.owed || (entry.status !== "ok" && now() - entry.at >= limit.failedLookupTtlMs)) owed.push({ groupId, at: entry.at });
    }
    owed.sort((left, right) => left.at - right.at);
    const eligible = [...unanswered, ...owed.map((item) => item.groupId)];
    const batch = eligible.slice(0, limit.maxPerRefresh);
    const results = [];
    let retryAfterSeconds = null;
    let tokenRejected = false;
    let cursor = 0;
    const worker = async () => {
      while (cursor < batch.length) {
        const groupId = batch[cursor];
        cursor += 1;
        if (tokenRejected) return;
        if (retryAfterSeconds) {
          results.push({ groupId, status: "rate_limited" });
          continue;
        }
        const answer = await lookupOne({ fetcher: resolved.fetcher, accountId, key: keyOf(accountId, resolved.botId, groupId), groupId });
        if (answer.status === "token_rejected" || answer.status === "no_token") {
          tokenRejected = true;
          return;
        }
        if (answer.status === "rate_limited") {
          retryAfterSeconds = Math.max(retryAfterSeconds || 0, answer.retryAfterSeconds);
          pausedUntil.set(botKey, now() + retryAfterSeconds * 1000);
        }
        results.push({ groupId, status: answer.status });
      }
    };
    await Promise.all(Array.from({ length: Math.min(limit.concurrency, batch.length) }, worker));
    if (tokenRejected) return { outcome: "token_rejected", results: [], remaining: groupIds.length, retryAfterSeconds: null };
    results.sort((left, right) => batch.indexOf(left.groupId) - batch.indexOf(right.groupId));
    const answered = results.some((result) => ["ok", "not_in_chat", "rate_limited", "over_limit"].includes(result.status));
    const remaining = eligible.length - batch.length;
    if (results.length && !answered) return { outcome: "unreachable", results: [...results, ...overLimit], remaining, retryAfterSeconds: null };
    return { outcome: "ok", results: [...results, ...overLimit], remaining, retryAfterSeconds };
  };

  // Whether this account has a bot of its own on this box. Asks nothing of
  // Telegram.
  const hasBot = (accountId = "default") => Boolean(resolve(accountId));

  return { read, refresh, hasBot, size: () => entries.size };
};

module.exports = {
  kMaxNameGraphemes,
  kLookupStatuses,
  kDefaultLimits,
  sanitizeDisplayName,
  createTelegramDisplayNames,
};
