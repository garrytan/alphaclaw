// 3-state Telegram deep-link paste parser (GHOME-DIRECTORY-289045 PR-A0).
// Pure, zero-I/O, zero-network, zero-OpenClaw module. Converts bare private
// channel IDs using Telegram's documented numeric Bot API formula:
//   -(1_000_000_000_000n + BigInt(channelId))
// rather than string concatenation ("-100" + id), which corrupts <10-digit IDs.
//
// Per https://core.telegram.org/api/links, 2-segment t.me/c/<channel>/<id> and
// tg://privatepost?channel=<ch>&post=<id> share identical syntax for ordinary
// messages and forum topic creation links, so they are always returned as
// "ambiguous_message_or_topic" with needsConfirmation: true.

const kChannelIdOffset = 1_000_000_000_000n;
const kMinRawChannelId = 1n;
const kMaxRawChannelId = 997_852_516_352n;
const kMinRawBasicGroupId = 1n;
const kMaxRawBasicGroupId = 999_999_999_999n;

const kMinBasicGroupChatId = -999_999_999_999n;
const kMaxBasicGroupChatId = -1n;
const kMinSupergroupChatId = -1_997_852_516_352n;
const kMaxSupergroupChatId = -1_000_000_000_001n;
const kMinSecretChatId = -2_002_147_483_648n;
const kMaxSecretChatId = -1_997_852_516_353n;
const kMinMonoforumChatId = -4_000_000_000_000n;
const kMaxMonoforumChatId = -2_002_147_483_649n;

const kMaxPositiveMessageId = 2_147_483_647;
const kMaxInputLength = 2048;

const kPositiveIntPattern = /^[1-9]\d{0,19}$/;
const kCanonicalSignedIntPattern = /^-?(?:0|[1-9]\d{0,19})$/;
// eslint-disable-next-line no-control-regex
const kControlCharPattern = /[\u0000-\u001F\u007F]/;

const kAllowedTelegramHosts = new Set([
  "t.me",
  "www.t.me",
  "telegram.me",
  "www.telegram.me",
  "telegram.dog",
  "www.telegram.dog",
]);

const kSchemelessTelegramHostPattern = /^(?:(?:www\.)?(?:t\.me|telegram\.me|telegram\.dog))\//i;

const kDeepLinkStates = Object.freeze([
  "reliable_group",
  "explicit_thread",
  "ambiguous_message_or_topic",
  "unsupported",
]);

const kDeepLinkLimitations = Object.freeze({
  deterministicTwoSegmentTopicExtraction: false,
  resolvesTitlesWithoutBotApi: false,
  supportsLegacyBasicGroups: false,
  claimsZeroApiDataTransfer: false,
  claimsZeroLicensingRisk: false,
  note:
    "Deep-link parsing converts numeric private channel IDs locally only. " +
    "Group and topic titles still require Bot API getChat after the bot joins, " +
    "2-segment t.me/c/<channel>/<id> links require human confirmation, and " +
    "legacy basic groups do not emit t.me/c/ links.",
});

const parsePositiveInt32 = (raw) => {
  if (typeof raw !== "string" || !kPositiveIntPattern.test(raw)) return null;
  const num = Number(raw);
  if (!Number.isSafeInteger(num) || num < 1 || num > kMaxPositiveMessageId) return null;
  return num;
};

const rawChannelIdToBotApiChatId = (rawChannelId) => {
  let canonical = "";
  if (typeof rawChannelId === "bigint") {
    if (rawChannelId < kMinRawChannelId) {
      return { ok: false, chatId: null, rawChannelId: null, reason: "channel ID must be positive" };
    }
    canonical = rawChannelId.toString();
  } else if (typeof rawChannelId === "number") {
    if (!Number.isSafeInteger(rawChannelId) || rawChannelId < 1) {
      return { ok: false, chatId: null, rawChannelId: null, reason: "channel ID must be a positive integer" };
    }
    canonical = String(rawChannelId);
  } else if (typeof rawChannelId === "string") {
    if (!kPositiveIntPattern.test(rawChannelId)) {
      return { ok: false, chatId: null, rawChannelId: null, reason: "channel ID must be a canonical positive integer" };
    }
    canonical = rawChannelId;
  } else {
    return { ok: false, chatId: null, rawChannelId: null, reason: "channel ID must be a positive integer" };
  }

  const channelBigInt = BigInt(canonical);
  if (channelBigInt < kMinRawChannelId) {
    return { ok: false, chatId: null, rawChannelId: null, reason: "channel ID must be >= 1" };
  }
  if (channelBigInt > kMaxRawChannelId) {
    return {
      ok: false,
      chatId: null,
      rawChannelId: null,
      reason: "channel ID exceeds Telegram numeric max 997852516352",
    };
  }

  const botApiId = -(kChannelIdOffset + channelBigInt);
  return {
    ok: true,
    chatId: botApiId.toString(),
    rawChannelId: canonical,
    formula: "-(1000000000000n + BigInt(channelId))",
  };
};

const rawBasicGroupIdToBotApiChatId = (rawChatId) => {
  let canonical = "";
  if (typeof rawChatId === "bigint") {
    if (rawChatId < kMinRawBasicGroupId) {
      return { ok: false, chatId: null, rawChatId: null, reason: "basic group ID must be positive" };
    }
    canonical = rawChatId.toString();
  } else if (typeof rawChatId === "number") {
    if (!Number.isSafeInteger(rawChatId) || rawChatId < 1) {
      return { ok: false, chatId: null, rawChatId: null, reason: "basic group ID must be a positive integer" };
    }
    canonical = String(rawChatId);
  } else if (typeof rawChatId === "string") {
    if (!kPositiveIntPattern.test(rawChatId)) {
      return { ok: false, chatId: null, rawChatId: null, reason: "basic group ID must be a canonical positive integer" };
    }
    canonical = rawChatId;
  } else {
    return { ok: false, chatId: null, rawChatId: null, reason: "basic group ID must be a positive integer" };
  }

  const groupBigInt = BigInt(canonical);
  if (groupBigInt < kMinRawBasicGroupId || groupBigInt > kMaxRawBasicGroupId) {
    return {
      ok: false,
      chatId: null,
      rawChatId: null,
      reason: "basic group ID outside Telegram range 1..999999999999",
    };
  }
  return {
    ok: true,
    chatId: (-groupBigInt).toString(),
    rawChatId: canonical,
    formula: "-BigInt(rawChatId)",
  };
};

const classifyBotApiChatId = (rawChatId) => {
  let canonical = "";
  if (typeof rawChatId === "bigint") {
    canonical = rawChatId.toString();
  } else if (typeof rawChatId === "number") {
    if (!Number.isSafeInteger(rawChatId)) {
      return { ok: false, kind: "invalid", chatId: null, reason: "chat ID must be a safe integer" };
    }
    canonical = String(rawChatId);
  } else if (typeof rawChatId === "string") {
    if (!kCanonicalSignedIntPattern.test(rawChatId)) {
      return { ok: false, kind: "invalid", chatId: null, reason: "chat ID must be a canonical integer string" };
    }
    canonical = rawChatId;
  } else {
    return { ok: false, kind: "invalid", chatId: null, reason: "chat ID must be a canonical integer string" };
  }

  const value = BigInt(canonical);
  if (value > 0n) {
    return { ok: false, kind: "user_dm", chatId: null, reason: "positive DM user id" };
  }
  if (value === 0n) {
    return { ok: false, kind: "invalid", chatId: null, reason: "zero chat id" };
  }
  if (value >= kMinBasicGroupChatId && value <= kMaxBasicGroupChatId) {
    return {
      ok: true,
      kind: "basic_group",
      chatId: canonical,
      rawId: (-value).toString(),
    };
  }
  if (value >= kMinSupergroupChatId && value <= kMaxSupergroupChatId) {
    return {
      ok: true,
      kind: "channel_or_supergroup",
      chatId: canonical,
      rawChannelId: (-value - kChannelIdOffset).toString(),
    };
  }
  if (value >= kMinSecretChatId && value <= kMaxSecretChatId) {
    return { ok: false, kind: "secret_chat", chatId: null, reason: "secret chat range" };
  }
  if (value >= kMinMonoforumChatId && value <= kMaxMonoforumChatId) {
    return { ok: false, kind: "monoforum", chatId: null, reason: "monoforum range" };
  }
  return {
    ok: false,
    kind: "out_of_range",
    chatId: null,
    reason: "chat ID outside supported Telegram group and supergroup ranges",
  };
};

const buildUnsupported = (reason, extra = {}) => ({
  ok: false,
  state: "unsupported",
  chatId: null,
  rawChannelId: null,
  threadId: null,
  messageId: null,
  candidateId: null,
  needsConfirmation: false,
  confirmationPrompt: null,
  reason,
  formula: null,
  limitations: kDeepLinkLimitations,
  ...extra,
});

const readSingleQueryParam = (searchParams, name) => {
  const values = searchParams.getAll(name);
  if (values.length === 0) return { present: false, value: null, duplicate: false };
  if (values.length > 1) return { present: true, value: null, duplicate: true };
  return { present: true, value: values[0], duplicate: false };
};

const parseTgPrivatePostUrl = (url) => {
  if (url.username || url.password || url.port) {
    return buildUnsupported("invalid tg:// URL authority");
  }
  const action = String(url.hostname || "").toLowerCase();
  if (action === "join") {
    return buildUnsupported("invite link");
  }
  if (action === "resolve") {
    return buildUnsupported("public username link");
  }
  if (action !== "privatepost") {
    return buildUnsupported("unsupported tg:// link action");
  }
  if (url.pathname && url.pathname !== "/") {
    return buildUnsupported("unexpected path in tg://privatepost link");
  }

  const channelParam = readSingleQueryParam(url.searchParams, "channel");
  if (channelParam.duplicate) return buildUnsupported("duplicate channel parameter");
  if (!channelParam.present) return buildUnsupported("missing channel parameter");

  const converted = rawChannelIdToBotApiChatId(channelParam.value);
  if (!converted.ok) return buildUnsupported(converted.reason);

  const postParam = readSingleQueryParam(url.searchParams, "post");
  if (postParam.duplicate) return buildUnsupported("duplicate post parameter");
  let postId = null;
  if (postParam.present) {
    postId = parsePositiveInt32(postParam.value);
    if (postId === null) return buildUnsupported("invalid post id");
  }

  const threadParam = readSingleQueryParam(url.searchParams, "thread");
  if (threadParam.duplicate) return buildUnsupported("duplicate thread parameter");
  let threadId = null;
  if (threadParam.present) {
    threadId = parsePositiveInt32(threadParam.value);
    if (threadId === null) return buildUnsupported("invalid thread id");
  }

  if (threadId !== null) {
    return {
      ok: true,
      state: "explicit_thread",
      chatId: converted.chatId,
      rawChannelId: converted.rawChannelId,
      threadId,
      messageId: postId,
      candidateId: null,
      needsConfirmation: false,
      confirmationPrompt: null,
      reason: null,
      formula: converted.formula,
      limitations: kDeepLinkLimitations,
    };
  }

  if (postId !== null) {
    return {
      ok: true,
      state: "ambiguous_message_or_topic",
      chatId: converted.chatId,
      rawChannelId: converted.rawChannelId,
      threadId: null,
      messageId: null,
      candidateId: postId,
      needsConfirmation: true,
      confirmationPrompt:
        "Telegram uses the same private-post syntax for ordinary messages and forum topics. " +
        `Confirm whether ${postId} is a forum topic ID or a single message ID before applying.`,
      reason: "2-part private post link without explicit thread parameter",
      formula: converted.formula,
      limitations: kDeepLinkLimitations,
    };
  }

  return {
    ok: true,
    state: "reliable_group",
    chatId: converted.chatId,
    rawChannelId: converted.rawChannelId,
    threadId: null,
    messageId: null,
    candidateId: null,
    needsConfirmation: false,
    confirmationPrompt: null,
    reason: null,
    formula: converted.formula,
    limitations: kDeepLinkLimitations,
  };
};

const parseTelegramHttpUrl = (url) => {
  if (url.username || url.password || url.port) {
    return buildUnsupported("invalid Telegram URL authority");
  }
  const host = String(url.hostname || "").toLowerCase();
  if (!kAllowedTelegramHosts.has(host)) {
    return buildUnsupported("unsupported host");
  }

  // Strip one optional trailing slash; preserve empty interior segments so /c//42 is rejected.
  const trimmedPath =
    url.pathname.length > 1 && url.pathname.endsWith("/")
      ? url.pathname.slice(0, -1)
      : url.pathname;
  const rawSegments = trimmedPath.split("/").slice(1);
  if (rawSegments.length === 0 || (rawSegments.length === 1 && rawSegments[0] === "")) {
    return buildUnsupported("missing Telegram path");
  }
  if (rawSegments.some((segment) => segment === "")) {
    return buildUnsupported("malformed path with empty segment");
  }

  const head = rawSegments[0];
  if (head.startsWith("+") || head.toLowerCase() === "joinchat") {
    return buildUnsupported("invite link");
  }
  if (head !== "c") {
    return buildUnsupported("public username link");
  }
  if (rawSegments.length < 2 || rawSegments.length > 4) {
    return buildUnsupported("unsupported t.me/c path depth");
  }

  const converted = rawChannelIdToBotApiChatId(rawSegments[1]);
  if (!converted.ok) {
    return buildUnsupported(converted.reason);
  }

  const threadParam = readSingleQueryParam(url.searchParams, "thread");
  if (threadParam.duplicate) return buildUnsupported("duplicate thread parameter");
  let queryThreadId = null;
  if (threadParam.present) {
    queryThreadId = parsePositiveInt32(threadParam.value);
    if (queryThreadId === null) return buildUnsupported("invalid thread parameter");
  }

  if (rawSegments.length === 2) {
    if (queryThreadId !== null) {
      return {
        ok: true,
        state: "explicit_thread",
        chatId: converted.chatId,
        rawChannelId: converted.rawChannelId,
        threadId: queryThreadId,
        messageId: null,
        candidateId: null,
        needsConfirmation: false,
        confirmationPrompt: null,
        reason: null,
        formula: converted.formula,
        limitations: kDeepLinkLimitations,
      };
    }
    return {
      ok: true,
      state: "reliable_group",
      chatId: converted.chatId,
      rawChannelId: converted.rawChannelId,
      threadId: null,
      messageId: null,
      candidateId: null,
      needsConfirmation: false,
      confirmationPrompt: null,
      reason: null,
      formula: converted.formula,
      limitations: kDeepLinkLimitations,
    };
  }

  if (rawSegments.length === 3) {
    const id = parsePositiveInt32(rawSegments[2]);
    if (id === null) return buildUnsupported("invalid message or topic id");

    if (queryThreadId !== null) {
      return {
        ok: true,
        state: "explicit_thread",
        chatId: converted.chatId,
        rawChannelId: converted.rawChannelId,
        threadId: queryThreadId,
        messageId: id,
        candidateId: null,
        needsConfirmation: false,
        confirmationPrompt: null,
        reason: null,
        formula: converted.formula,
        limitations: kDeepLinkLimitations,
      };
    }

    return {
      ok: true,
      state: "ambiguous_message_or_topic",
      chatId: converted.chatId,
      rawChannelId: converted.rawChannelId,
      threadId: null,
      messageId: null,
      candidateId: id,
      needsConfirmation: true,
      confirmationPrompt:
        "Telegram uses the same t.me/c/<channel>/<id> format for ordinary messages and forum topic creation links. " +
        `Confirm whether ${id} is a forum topic ID or a single message ID before applying.`,
      reason: "2-segment t.me/c/<channel>/<id> link is ambiguous without ?thread= or a third segment",
      formula: converted.formula,
      limitations: kDeepLinkLimitations,
    };
  }

  // rawSegments.length === 4: /c/<channel>/<topic>/<msg>
  const topicId = parsePositiveInt32(rawSegments[2]);
  const messageId = parsePositiveInt32(rawSegments[3]);
  if (topicId === null || messageId === null) {
    return buildUnsupported("invalid topic or message id");
  }
  if (queryThreadId !== null && queryThreadId !== topicId) {
    return buildUnsupported("conflicting thread parameter and path topic id");
  }

  return {
    ok: true,
    state: "explicit_thread",
    chatId: converted.chatId,
    rawChannelId: converted.rawChannelId,
    threadId: topicId,
    messageId,
    candidateId: null,
    needsConfirmation: false,
    confirmationPrompt: null,
    reason: null,
    formula: converted.formula,
    limitations: kDeepLinkLimitations,
  };
};

const parseTelegramDeepLink = (rawInput) => {
  if (typeof rawInput !== "string") {
    return buildUnsupported("input must be a string");
  }
  const trimmed = rawInput.trim();
  if (!trimmed) {
    return buildUnsupported("empty input");
  }
  if (trimmed.length > kMaxInputLength) {
    return buildUnsupported("input exceeds maximum length");
  }
  if (kControlCharPattern.test(trimmed) || /\s/.test(trimmed)) {
    return buildUnsupported("input contains invalid whitespace or control characters");
  }

  const normalized = kSchemelessTelegramHostPattern.test(trimmed)
    ? `https://${trimmed}`
    : trimmed;

  let url;
  try {
    url = new URL(normalized);
  } catch {
    return buildUnsupported("malformed URL");
  }

  if (url.protocol === "tg:") {
    return parseTgPrivatePostUrl(url);
  }
  if (url.protocol === "https:" || url.protocol === "http:") {
    return parseTelegramHttpUrl(url);
  }
  return buildUnsupported("unsupported URL scheme");
};

module.exports = {
  kChannelIdOffset,
  kMinRawChannelId,
  kMaxRawChannelId,
  kMinRawBasicGroupId,
  kMaxRawBasicGroupId,
  kMinBasicGroupChatId,
  kMaxBasicGroupChatId,
  kMinSupergroupChatId,
  kMaxSupergroupChatId,
  kMinSecretChatId,
  kMaxSecretChatId,
  kMinMonoforumChatId,
  kMaxMonoforumChatId,
  kMaxPositiveMessageId,
  kDeepLinkStates,
  kDeepLinkLimitations,
  parsePositiveInt32,
  rawChannelIdToBotApiChatId,
  rawBasicGroupIdToBotApiChatId,
  classifyBotApiChatId,
  parseTelegramDeepLink,
};
