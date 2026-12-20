// Display-only RAM store for owner-exported telegram-discovery.v1 snapshots.
// This module performs no network I/O and no file I/O, never modifies OpenClaw
// config or group rules, and never makes an unlisted chat id approvable. Bot
// status is computed solely from what this server already lists for that bot
// account; a live bot check is not part of this piece.

const { TelegramGroupsError } = require("./telegram-groups-errors");

const kSchemaVersion = 1;
const kChannel = "telegram";
const kDefaultSource = "ghome_user_discovery";
const kDefaultDeliveryMode = "portable_snapshot";
const kDefaultSelectionScope = "owner_selected";

const kMaxSnapshotBytes = 1024 * 1024;
const kMaxDepth = 16;
const kMaxGroups = 1000;
const kMaxTopicsPerGroup = 2000;
const kMaxTotalTopics = 10000;
const kMaxGrantsPerAccount = 16;
const kMaxTitleLength = 128;
const kMaxQueryLength = 200;
const kDefaultPageSize = 50;
const kMaxPageSize = 100;
const kDefaultTopicsPageSize = 100;
const kMaxTopicsPageSize = 200;

const kReservedKeys = new Set(["__proto__", "constructor", "prototype"]);
const kGrantIdPattern = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const kOpaqueAccountIdPattern = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const kSourcePattern = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const kPartialReasonPattern = /^[a-z][a-z0-9_]{0,63}$/;
const kCanonicalIntPattern = /^-?(?:0|[1-9]\d{0,19})$/;
const kIsoTimestampPattern =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

const kAllowedGroupKinds = new Set(["basic_group", "supergroup", "forum"]);
const kDirectMessageKinds = new Set([
  "dm",
  "direct_message",
  "user",
  "peer_user",
  "private",
  "bot",
]);
const kBroadcastChannelKinds = new Set([
  "channel",
  "broadcast",
  "broadcast_channel",
]);
const kMonoforumKinds = new Set(["monoforum", "direct_messages_channel"]);
const kSecretChatKinds = new Set(["secret_chat", "secret"]);
const kAllowedFolders = new Set(["main", "archive"]);
const kAllowedDeliveryModes = new Set(["portable_snapshot"]);
const kAllowedSelectionScopes = new Set(["owner_selected"]);

const kMinBasicGroupId = -999999999999n;
const kMaxBasicGroupId = -1n;
const kMinSupergroupId = -1997852516352n;
const kMaxSupergroupId = -1000000000001n;
const kMinSecretChatId = -2002147483648n;
const kMaxSecretChatId = -1997852516353n;
const kMinMonoforumId = -4000000000000n;
const kMaxMonoforumId = -2002147483649n;

const kAllowedEnvelopeKeys = new Set([
  "schemaVersion",
  "channel",
  "source",
  "deliveryMode",
  "accountScope",
  "accountId",
  "grantId",
  "selectionScope",
  "fetchedAt",
  "recommendedExpiresAt",
  "complete",
  "partialReason",
  "missedPages",
  "revoked",
  "revokedAt",
  "groups",
  "topicsByChatId",
]);
const kAllowedAccountScopeKeys = new Set(["accountId", "label"]);
const kAllowedGroupKeys = new Set([
  "chatId",
  "kind",
  "title",
  "folder",
  "deactivated",
  "migrated",
  "migratedFromChatId",
  "migratedToChatId",
  "updatedAt",
]);
const kAllowedTopicBucketKeys = new Set([
  "fetchedAt",
  "complete",
  "partialReason",
  "missedPages",
  "topics",
]);
const kAllowedTopicKeys = new Set([
  "topicId",
  "title",
  "isGeneral",
  "closed",
  "hidden",
]);

const kBidiPattern = /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g;
const kFormatOrInvisiblePattern =
  /[\p{Cf}\u034F\u115F\u1160\u17B4\u17B5\u180E\u3164\uFFA0\u2800]/gu;
// eslint-disable-next-line no-control-regex
const kControlPattern = /[\u0000-\u001F\u007F-\u009F]/g;
const kExoticSpacePattern = /[\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000]/g;
const kLatinLetterPattern = /\p{Script=Latin}/u;
const kConfusableScriptPattern = /[\p{Script=Cyrillic}\p{Script=Greek}]/u;

const isPlainObject = (value) => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
};

const parseBoundedInt = (value, { name, defaultValue, min, max }) => {
  if (value === undefined || value === null || value === "") return defaultValue;
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    throw new TelegramGroupsError(
      "invalid_input",
      name + " must be an integer between " + min + " and " + max,
    );
  }
  return parsed;
};

const inspectUntrustedJsonValue = (
  root,
  { maxBytes = kMaxSnapshotBytes, maxDepth = kMaxDepth } = {},
) => {
  let bytes = 0;
  const addBytes = (delta) => {
    bytes += delta;
    if (bytes > maxBytes) {
      throw new TelegramGroupsError(
        "payload_too_large",
        "Snapshot exceeds maximum size of " + maxBytes + " bytes",
      );
    }
  };
  const visit = (node, depth, seen) => {
    if (depth > maxDepth) {
      throw new TelegramGroupsError(
        "invalid_input",
        "Snapshot exceeds maximum nesting depth of " + maxDepth,
      );
    }
    if (node === null || node === undefined) {
      addBytes(4);
      return;
    }
    const type = typeof node;
    if (type === "string") {
      addBytes(Buffer.byteLength(node, "utf8") + 2);
      return;
    }
    if (type === "number" || type === "boolean") {
      addBytes(String(node).length);
      return;
    }
    if (type !== "object") {
      throw new TelegramGroupsError("invalid_input", "Snapshot contains unsupported value type");
    }
    if (seen.has(node)) {
      throw new TelegramGroupsError("invalid_input", "Snapshot contains circular references");
    }
    seen.add(node);
    if (Array.isArray(node)) {
      addBytes(2);
      for (let i = 0; i < node.length; i += 1) {
        if (i > 0) addBytes(1);
        visit(node[i], depth + 1, seen);
      }
      seen.delete(node);
      return;
    }
    if (!isPlainObject(node)) {
      throw new TelegramGroupsError("invalid_input", "Snapshot contains a non-plain object");
    }
    addBytes(2);
    const keys = Object.getOwnPropertyNames(node);
    for (let i = 0; i < keys.length; i += 1) {
      const key = keys[i];
      if (kReservedKeys.has(key)) {
        throw new TelegramGroupsError(
          "invalid_input",
          "Snapshot contains reserved key " + JSON.stringify(key),
        );
      }
      if (i > 0) addBytes(1);
      addBytes(Buffer.byteLength(key, "utf8") + 3);
      visit(node[key], depth + 1, seen);
    }
    seen.delete(node);
  };
  visit(root, 0, new Set());
  return bytes;
};

const assertSafeJsonInput = (value, options = {}) => {
  inspectUntrustedJsonValue(value, options);
};

const isValidGrantId = (value) =>
  typeof value === "string" &&
  !kReservedKeys.has(value) &&
  kGrantIdPattern.test(value);

const parseIsoTimestamp = (value, fieldName) => {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string" || !kIsoTimestampPattern.test(value)) {
    throw new TelegramGroupsError(
      "invalid_input",
      fieldName + " must be a valid ISO-8601 timestamp",
    );
  }
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) {
    throw new TelegramGroupsError(
      "invalid_input",
      fieldName + " must be a valid ISO-8601 timestamp",
    );
  }
  return new Date(ms).toISOString();
};

const sanitizeDisplayTitle = (value, { maxLength = kMaxTitleLength } = {}) => {
  const raw = typeof value === "string" ? value : "";
  const warnings = [];
  if (kBidiPattern.test(raw)) warnings.push("stripped_bidi");
  kBidiPattern.lastIndex = 0;
  let cleaned = raw.replace(kBidiPattern, "");
  if (kFormatOrInvisiblePattern.test(cleaned)) warnings.push("stripped_invisible");
  kFormatOrInvisiblePattern.lastIndex = 0;
  cleaned = cleaned.replace(kFormatOrInvisiblePattern, "");
  if (kControlPattern.test(cleaned)) warnings.push("stripped_control");
  kControlPattern.lastIndex = 0;
  cleaned = cleaned.replace(kControlPattern, " ");
  cleaned = cleaned.replace(kExoticSpacePattern, " ");
  const beforeNfkc = cleaned;
  cleaned = cleaned.normalize("NFKC");
  if (cleaned !== beforeNfkc) warnings.push("normalized_lookalike");
  cleaned = cleaned.replace(/\s+/g, " ").trim();
  if (kLatinLetterPattern.test(cleaned) && kConfusableScriptPattern.test(cleaned)) {
    warnings.push("mixed_script_lookalike");
  }
  const chars = Array.from(cleaned);
  if (chars.length > maxLength) {
    cleaned = chars.slice(0, Math.max(1, maxLength - 1)).join("").trimEnd() + "…";
    warnings.push("truncated");
  }
  return { text: cleaned, warnings };
};

const classifyChatId = (rawValue) => {
  let str = "";
  if (typeof rawValue === "string") {
    str = rawValue;
  } else if (typeof rawValue === "number" && Number.isSafeInteger(rawValue)) {
    str = String(rawValue);
  } else {
    return { valid: false, kind: "invalid", canonical: "" };
  }
  if (!kCanonicalIntPattern.test(str)) {
    return { valid: false, kind: "invalid", canonical: "" };
  }
  const id = BigInt(str);
  if (id > 0n) return { valid: true, kind: "direct_message", canonical: id.toString() };
  if (id === 0n) return { valid: false, kind: "invalid", canonical: "" };
  if (id <= kMaxBasicGroupId && id >= kMinBasicGroupId) {
    return { valid: true, kind: "basic_group", canonical: id.toString() };
  }
  if (id <= kMaxSupergroupId && id >= kMinSupergroupId) {
    return { valid: true, kind: "supergroup", canonical: id.toString() };
  }
  if (id <= kMaxSecretChatId && id >= kMinSecretChatId) {
    return { valid: true, kind: "secret_chat", canonical: id.toString() };
  }
  if (id <= kMaxMonoforumId && id >= kMinMonoforumId) {
    return { valid: true, kind: "monoforum", canonical: id.toString() };
  }
  return { valid: false, kind: "invalid", canonical: "" };
};

const parseTopicId = (rawValue) => {
  let parsed = NaN;
  if (typeof rawValue === "number") {
    parsed = rawValue;
  } else if (typeof rawValue === "string" && /^[1-9]\d{0,9}$/.test(rawValue)) {
    parsed = Number(rawValue);
  }
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 2147483647) {
    throw new TelegramGroupsError(
      "invalid_input",
      "topicId must be a positive 32-bit integer",
    );
  }
  return parsed;
};

const countExtraKeys = (obj, allowedSet) => {
  let extra = 0;
  for (const key of Object.keys(obj)) {
    if (!allowedSet.has(key)) extra += 1;
  }
  return extra;
};

const parsePartialReason = (value, fieldName) => {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string" || !kPartialReasonPattern.test(value)) {
    throw new TelegramGroupsError(
      "invalid_input",
      fieldName + " must be a snake_case reason string or null",
    );
  }
  return value;
};

const parseOptionalBoolean = (value, fieldName, defaultValue) => {
  if (value === undefined) return defaultValue;
  if (typeof value !== "boolean") {
    throw new TelegramGroupsError("invalid_input", fieldName + " must be a boolean");
  }
  return value;
};

const parseAccountScope = (rawScope, fallbackAccountId = null) => {
  if (rawScope === undefined || rawScope === null) {
    if (typeof fallbackAccountId === "string" && fallbackAccountId.length > 0) {
      if (
        kReservedKeys.has(fallbackAccountId) ||
        !kOpaqueAccountIdPattern.test(fallbackAccountId)
      ) {
        throw new TelegramGroupsError(
          "invalid_input",
          "accountId must be an opaque identifier",
        );
      }
      return { accountScope: { accountId: fallbackAccountId, label: null }, stripped: 0 };
    }
    return { accountScope: null, stripped: 0 };
  }
  if (!isPlainObject(rawScope)) {
    throw new TelegramGroupsError("invalid_input", "accountScope must be an object");
  }
  const stripped = countExtraKeys(rawScope, kAllowedAccountScopeKeys);
  let accountId = null;
  if (rawScope.accountId !== undefined && rawScope.accountId !== null) {
    if (
      typeof rawScope.accountId !== "string" ||
      kReservedKeys.has(rawScope.accountId) ||
      !kOpaqueAccountIdPattern.test(rawScope.accountId)
    ) {
      throw new TelegramGroupsError(
        "invalid_input",
        "accountScope.accountId must be an opaque identifier",
      );
    }
    accountId = rawScope.accountId;
  }
  let label = null;
  if (rawScope.label !== undefined && rawScope.label !== null) {
    if (typeof rawScope.label !== "string") {
      throw new TelegramGroupsError("invalid_input", "accountScope.label must be a string");
    }
    label = sanitizeDisplayTitle(rawScope.label).text || null;
  }
  return {
    accountScope: accountId || label ? { accountId, label } : null,
    stripped,
  };
};

const mergeDuplicateGroups = (existing, incoming) => {
  const existingMs = existing.updatedAt ? Date.parse(existing.updatedAt) : -1;
  const incomingMs = incoming.updatedAt ? Date.parse(incoming.updatedAt) : -1;
  const preferIncoming = incomingMs > existingMs;
  const primary = preferIncoming ? incoming : existing;
  const secondary = preferIncoming ? existing : incoming;
  const kind =
    existing.kind === "forum" || incoming.kind === "forum"
      ? "forum"
      : primary.kind;
  const warnings = Array.from(
    new Set([...(primary.titleWarnings || []), ...(secondary.titleWarnings || [])]),
  );
  return {
    chatId: existing.chatId,
    kind,
    title: primary.title || secondary.title,
    titleWarnings: warnings,
    folder: primary.folder,
    deactivated: existing.deactivated || incoming.deactivated,
    migrated: existing.migrated || incoming.migrated,
    migratedFromChatId: primary.migratedFromChatId || secondary.migratedFromChatId || null,
    migratedToChatId: primary.migratedToChatId || secondary.migratedToChatId || null,
    updatedAt: primary.updatedAt || secondary.updatedAt || null,
  };
};

const validateDiscoverySnapshot = (input, options = {}) => {
  const maxBytes = options.maxBytes ?? kMaxSnapshotBytes;
  const maxGroups = options.maxGroups ?? kMaxGroups;
  const maxTopicsPerGroup = options.maxTopicsPerGroup ?? kMaxTopicsPerGroup;
  const maxTotalTopics = options.maxTotalTopics ?? kMaxTotalTopics;

  let doc = input;
  if (typeof doc === "string") {
    if (Buffer.byteLength(doc, "utf8") > maxBytes) {
      throw new TelegramGroupsError(
        "payload_too_large",
        "Snapshot exceeds maximum size of " + maxBytes + " bytes",
      );
    }
    try {
      doc = JSON.parse(doc);
    } catch (error) {
      throw new TelegramGroupsError(
        "invalid_input",
        "Snapshot is not valid JSON: " + error.message,
      );
    }
  }
  if (!isPlainObject(doc)) {
    throw new TelegramGroupsError("invalid_input", "Snapshot must be a JSON object");
  }
  inspectUntrustedJsonValue(doc, { maxBytes, maxDepth: kMaxDepth });

  if (doc.schemaVersion !== kSchemaVersion) {
    throw new TelegramGroupsError(
      "invalid_input",
      "schemaVersion must be " + kSchemaVersion,
    );
  }
  if (doc.channel !== kChannel) {
    throw new TelegramGroupsError(
      "invalid_input",
      'channel must be "telegram"',
    );
  }
  if (!isValidGrantId(doc.grantId)) {
    throw new TelegramGroupsError(
      "invalid_input",
      "grantId must be a non-empty opaque identifier using only letters, digits, underscores and dashes",
    );
  }

  let source = kDefaultSource;
  if (doc.source !== undefined && doc.source !== null) {
    if (typeof doc.source !== "string" || !kSourcePattern.test(doc.source)) {
      throw new TelegramGroupsError("invalid_input", "source must be a lowercase identifier");
    }
    source = doc.source;
  }

  let deliveryMode = kDefaultDeliveryMode;
  if (doc.deliveryMode !== undefined && doc.deliveryMode !== null) {
    if (typeof doc.deliveryMode !== "string" || !kAllowedDeliveryModes.has(doc.deliveryMode)) {
      throw new TelegramGroupsError(
        "invalid_input",
        'deliveryMode must be "portable_snapshot"',
      );
    }
    deliveryMode = doc.deliveryMode;
  }

  let selectionScope = kDefaultSelectionScope;
  if (doc.selectionScope !== undefined && doc.selectionScope !== null) {
    if (typeof doc.selectionScope !== "string" || !kAllowedSelectionScopes.has(doc.selectionScope)) {
      throw new TelegramGroupsError(
        "invalid_input",
        'selectionScope must be "owner_selected"',
      );
    }
    selectionScope = doc.selectionScope;
  }

  const dropped = {
    directMessages: 0,
    broadcastChannels: 0,
    monoforums: 0,
    secretChats: 0,
    otherNonGroups: 0,
    duplicateGroups: 0,
    invalidTopicBuckets: 0,
    duplicateTopics: 0,
    unselectedMigrationTargets: 0,
    strippedFields: countExtraKeys(doc, kAllowedEnvelopeKeys),
  };

  const { accountScope, stripped: scopeStripped } = parseAccountScope(
    doc.accountScope,
    doc.accountId,
  );
  dropped.strippedFields += scopeStripped;

  const revoked = parseOptionalBoolean(doc.revoked, "revoked", false);
  const revokedAt = parseIsoTimestamp(doc.revokedAt, "revokedAt");
  const fetchedAt = parseIsoTimestamp(doc.fetchedAt, "fetchedAt");
  const recommendedExpiresAt = parseIsoTimestamp(
    doc.recommendedExpiresAt,
    "recommendedExpiresAt",
  );

  if (revoked) {
    return {
      schemaVersion: kSchemaVersion,
      channel: kChannel,
      source,
      deliveryMode,
      selectionScope,
      grantId: doc.grantId,
      accountScope,
      revoked: true,
      revokedAt,
      fetchedAt,
      recommendedExpiresAt,
      complete: false,
      partialReason: "revoked",
      missedPages: false,
      groups: [],
      topicsByChatId: {},
      dropped,
    };
  }

  const partialReason = parsePartialReason(doc.partialReason, "partialReason");
  const missedPages = parseOptionalBoolean(doc.missedPages, "missedPages", false);
  const rawComplete = parseOptionalBoolean(doc.complete, "complete", true);
  const complete = rawComplete && !missedPages && !partialReason;

  if (!Array.isArray(doc.groups)) {
    throw new TelegramGroupsError("invalid_input", "groups must be an array");
  }
  if (doc.groups.length > maxGroups) {
    throw new TelegramGroupsError(
      "payload_too_large",
      "groups exceeds maximum count of " + maxGroups,
    );
  }

  const groupsById = new Map();
  for (let i = 0; i < doc.groups.length; i += 1) {
    const raw = doc.groups[i];
    if (!isPlainObject(raw)) {
      throw new TelegramGroupsError(
        "invalid_input",
        "groups[" + i + "] must be an object",
      );
    }

    const rawKind = typeof raw.kind === "string" ? raw.kind.trim().toLowerCase() : "";
    const idInfo = classifyChatId(raw.chatId);

    if (
      kDirectMessageKinds.has(rawKind) ||
      (idInfo.valid && idInfo.kind === "direct_message")
    ) {
      dropped.directMessages += 1;
      continue;
    }
    if (
      kBroadcastChannelKinds.has(rawKind) ||
      (raw.broadcast === true && raw.megagroup !== true)
    ) {
      dropped.broadcastChannels += 1;
      continue;
    }
    if (
      kMonoforumKinds.has(rawKind) ||
      raw.monoforum === true ||
      (idInfo.valid && idInfo.kind === "monoforum")
    ) {
      dropped.monoforums += 1;
      continue;
    }
    if (
      kSecretChatKinds.has(rawKind) ||
      (idInfo.valid && idInfo.kind === "secret_chat")
    ) {
      dropped.secretChats += 1;
      continue;
    }
    if (!kAllowedGroupKinds.has(rawKind)) {
      if (rawKind) {
        dropped.otherNonGroups += 1;
        continue;
      }
      throw new TelegramGroupsError(
        "invalid_input",
        "groups[" + i + "].kind must be basic_group, supergroup, or forum",
      );
    }
    if (!idInfo.valid) {
      throw new TelegramGroupsError(
        "invalid_input",
        "groups[" + i + "].chatId is not a canonical Telegram group id",
      );
    }
    if (rawKind === "basic_group" && idInfo.kind !== "basic_group") {
      throw new TelegramGroupsError(
        "invalid_input",
        "groups[" + i + "].chatId does not match basic_group range",
      );
    }
    if (
      (rawKind === "supergroup" || rawKind === "forum") &&
      idInfo.kind !== "supergroup"
    ) {
      throw new TelegramGroupsError(
        "invalid_input",
        "groups[" + i + "].chatId does not match supergroup/forum -100 range",
      );
    }

    dropped.strippedFields += countExtraKeys(raw, kAllowedGroupKeys);

    const folder = raw.folder === undefined || raw.folder === null ? "main" : raw.folder;
    if (typeof folder !== "string" || !kAllowedFolders.has(folder)) {
      throw new TelegramGroupsError(
        "invalid_input",
        "groups[" + i + '].folder must be "main" or "archive"',
      );
    }

    const deactivated = parseOptionalBoolean(
      raw.deactivated,
      "groups[" + i + "].deactivated",
      false,
    );
    const rawMigrated = parseOptionalBoolean(
      raw.migrated,
      "groups[" + i + "].migrated",
      false,
    );

    let migratedToChatId = null;
    if (raw.migratedToChatId !== undefined && raw.migratedToChatId !== null && raw.migratedToChatId !== "") {
      const targetInfo = classifyChatId(raw.migratedToChatId);
      if (!targetInfo.valid || targetInfo.kind !== "supergroup") {
        throw new TelegramGroupsError(
          "invalid_input",
          "groups[" + i + "].migratedToChatId must be a canonical supergroup chat id",
        );
      }
      migratedToChatId = targetInfo.canonical;
    }

    let migratedFromChatId = null;
    if (raw.migratedFromChatId !== undefined && raw.migratedFromChatId !== null && raw.migratedFromChatId !== "") {
      const originInfo = classifyChatId(raw.migratedFromChatId);
      if (!originInfo.valid || (originInfo.kind !== "basic_group" && originInfo.kind !== "supergroup")) {
        throw new TelegramGroupsError(
          "invalid_input",
          "groups[" + i + "].migratedFromChatId must be a canonical group chat id",
        );
      }
      migratedFromChatId = originInfo.canonical;
    }

    if (raw.title !== undefined && raw.title !== null && typeof raw.title !== "string") {
      throw new TelegramGroupsError(
        "invalid_input",
        "groups[" + i + "].title must be a string",
      );
    }
    const sanitized = sanitizeDisplayTitle(raw.title ?? "");
    const updatedAt = parseIsoTimestamp(raw.updatedAt, "groups[" + i + "].updatedAt");

    const entry = {
      chatId: idInfo.canonical,
      kind: rawKind,
      title: sanitized.text,
      titleWarnings: sanitized.warnings,
      folder,
      deactivated,
      migrated: rawMigrated || Boolean(migratedToChatId) || Boolean(migratedFromChatId),
      migratedFromChatId,
      migratedToChatId,
      updatedAt,
    };

    if (groupsById.has(entry.chatId)) {
      dropped.duplicateGroups += 1;
      groupsById.set(entry.chatId, mergeDuplicateGroups(groupsById.get(entry.chatId), entry));
    } else {
      groupsById.set(entry.chatId, entry);
    }
  }

  // Enforce zero unselected-ID disclosure: migration pointers stay non-null
  // only when the counterpart chat is also present in this snapshot's groups.
  const groups = [];
  for (const group of groupsById.values()) {
    let migratedToChatId = group.migratedToChatId;
    if (migratedToChatId && (migratedToChatId === group.chatId || !groupsById.has(migratedToChatId))) {
      migratedToChatId = null;
      dropped.unselectedMigrationTargets += 1;
    }
    let migratedFromChatId = group.migratedFromChatId;
    if (migratedFromChatId && (migratedFromChatId === group.chatId || !groupsById.has(migratedFromChatId))) {
      migratedFromChatId = null;
      dropped.unselectedMigrationTargets += 1;
    }
    groups.push({
      ...group,
      migratedFromChatId,
      migratedToChatId,
    });
  }
  groups.sort((a, b) => a.chatId.localeCompare(b.chatId));

  const topicsByChatId = {};
  if (doc.topicsByChatId !== undefined && doc.topicsByChatId !== null) {
    if (!isPlainObject(doc.topicsByChatId)) {
      throw new TelegramGroupsError("invalid_input", "topicsByChatId must be an object");
    }
    let totalTopics = 0;
    for (const [rawChatId, bucket] of Object.entries(doc.topicsByChatId)) {
      const idInfo = classifyChatId(rawChatId);
      const group = idInfo.valid ? groupsById.get(idInfo.canonical) : null;
      if (!group || group.kind !== "forum") {
        dropped.invalidTopicBuckets += 1;
        continue;
      }
      if (!isPlainObject(bucket)) {
        throw new TelegramGroupsError(
          "invalid_input",
          "topicsByChatId[" + JSON.stringify(rawChatId) + "] must be an object",
        );
      }
      if (!Array.isArray(bucket.topics)) {
        throw new TelegramGroupsError(
          "invalid_input",
          "topicsByChatId[" + JSON.stringify(rawChatId) + "].topics must be an array",
        );
      }
      if (bucket.topics.length > maxTopicsPerGroup) {
        throw new TelegramGroupsError(
          "payload_too_large",
          "topics for " + idInfo.canonical + " exceed maximum count of " + maxTopicsPerGroup,
        );
      }
      totalTopics += bucket.topics.length;
      if (totalTopics > maxTotalTopics) {
        throw new TelegramGroupsError(
          "payload_too_large",
          "total topics exceed maximum count of " + maxTotalTopics,
        );
      }

      dropped.strippedFields += countExtraKeys(bucket, kAllowedTopicBucketKeys);
      const bucketFetchedAt = parseIsoTimestamp(
        bucket.fetchedAt,
        "topicsByChatId[" + idInfo.canonical + "].fetchedAt",
      );
      const bucketPartialReason = parsePartialReason(
        bucket.partialReason,
        "topicsByChatId[" + idInfo.canonical + "].partialReason",
      );
      const bucketMissedPages = parseOptionalBoolean(
        bucket.missedPages,
        "topicsByChatId[" + idInfo.canonical + "].missedPages",
        false,
      );
      const bucketRawComplete = parseOptionalBoolean(
        bucket.complete,
        "topicsByChatId[" + idInfo.canonical + "].complete",
        true,
      );
      const bucketComplete = bucketRawComplete && !bucketMissedPages && !bucketPartialReason;

      const topicsMap = new Map();
      for (let j = 0; j < bucket.topics.length; j += 1) {
        const rawTopic = bucket.topics[j];
        if (!isPlainObject(rawTopic)) {
          throw new TelegramGroupsError(
            "invalid_input",
            "topicsByChatId[" + idInfo.canonical + "].topics[" + j + "] must be an object",
          );
        }
        const topicId = parseTopicId(rawTopic.topicId);
        dropped.strippedFields += countExtraKeys(rawTopic, kAllowedTopicKeys);
        if (rawTopic.title !== undefined && rawTopic.title !== null && typeof rawTopic.title !== "string") {
          throw new TelegramGroupsError(
            "invalid_input",
            "topicsByChatId[" + idInfo.canonical + "].topics[" + j + "].title must be a string",
          );
        }
        const sanitizedTopic = sanitizeDisplayTitle(rawTopic.title ?? "");
        const isGeneral = topicId === 1;
        const topic = {
          topicId,
          title: sanitizedTopic.text || (isGeneral ? "General" : ""),
          titleWarnings: sanitizedTopic.warnings,
          isGeneral,
          closed: parseOptionalBoolean(
            rawTopic.closed,
            "topicsByChatId[" + idInfo.canonical + "].topics[" + j + "].closed",
            false,
          ),
          hidden: parseOptionalBoolean(
            rawTopic.hidden,
            "topicsByChatId[" + idInfo.canonical + "].topics[" + j + "].hidden",
            false,
          ),
        };
        if (topicsMap.has(topicId)) {
          dropped.duplicateTopics += 1;
        }
        topicsMap.set(topicId, topic);
      }

      const topics = [...topicsMap.values()].sort((a, b) => a.topicId - b.topicId);
      topicsByChatId[idInfo.canonical] = {
        fetchedAt: bucketFetchedAt,
        complete: bucketComplete,
        partialReason: bucketPartialReason,
        missedPages: bucketMissedPages,
        topics,
      };
    }
  }

  return {
    schemaVersion: kSchemaVersion,
    channel: kChannel,
    source,
    deliveryMode,
    selectionScope,
    grantId: doc.grantId,
    accountScope,
    revoked: false,
    revokedAt: null,
    fetchedAt,
    recommendedExpiresAt,
    complete,
    partialReason,
    missedPages,
    groups,
    topicsByChatId,
    dropped,
  };
};

const normalizeSearchTerm = (value) =>
  sanitizeDisplayTitle(String(value ?? ""), { maxLength: kMaxQueryLength })
    .text.toLowerCase();

const computeMigrationHint = (group) => {
  if (!group.migrated) return null;
  if (group.migratedToChatId) return "looks_moved";
  if (group.deactivated) return "target_not_shared";
  return null;
};

const createTelegramDiscoveryStore = ({
  now = () => Date.now(),
  maxGrantsPerAccount = kMaxGrantsPerAccount,
  limits = {},
} = {}) => {
  const byAccount = new Map();

  const importSnapshot = ({ botAccountId = "default", snapshot }) => {
    const normalized = validateDiscoverySnapshot(snapshot, limits);
    let accountMap = byAccount.get(botAccountId);

    if (normalized.revoked) {
      const existed = Boolean(accountMap && accountMap.has(normalized.grantId));
      if (accountMap) {
        accountMap.delete(normalized.grantId);
        if (accountMap.size === 0) byAccount.delete(botAccountId);
      }
      return {
        action: "revoked_purged",
        replaced: false,
        revoked: true,
        purged: existed,
        botAccountId,
        grantId: normalized.grantId,
        schemaVersion: normalized.schemaVersion,
        channel: normalized.channel,
        revokedAt: normalized.revokedAt,
        accountScope: normalized.accountScope ? { ...normalized.accountScope } : null,
        counts: { groups: 0, forums: 0, topics: 0 },
        dropped: { ...normalized.dropped },
        remainingGrants: byAccount.get(botAccountId)?.size || 0,
        displayOnly: true,
      };
    }

    if (!accountMap) {
      accountMap = new Map();
      byAccount.set(botAccountId, accountMap);
    }
    const replaced = accountMap.has(normalized.grantId);
    if (!replaced && accountMap.size >= maxGrantsPerAccount) {
      let oldestKey = null;
      let oldestMs = Infinity;
      for (const [id, item] of accountMap.entries()) {
        if (item.importedAtMs < oldestMs) {
          oldestMs = item.importedAtMs;
          oldestKey = id;
        }
      }
      if (oldestKey !== null) accountMap.delete(oldestKey);
    }

    const importedAtMs = now();
    const importedAt = new Date(importedAtMs).toISOString();
    let topicCount = 0;
    let forumCount = 0;
    for (const group of normalized.groups) {
      if (group.kind === "forum") forumCount += 1;
      const bucket = normalized.topicsByChatId[group.chatId];
      if (bucket) topicCount += bucket.topics.length;
    }

    const entry = {
      ...normalized,
      botAccountId,
      importedAt,
      importedAtMs,
      counts: {
        groups: normalized.groups.length,
        forums: forumCount,
        topics: topicCount,
      },
    };
    accountMap.set(normalized.grantId, entry);

    return {
      action: replaced ? "replaced" : "imported",
      replaced,
      revoked: false,
      purged: false,
      botAccountId,
      grantId: entry.grantId,
      schemaVersion: entry.schemaVersion,
      channel: entry.channel,
      source: entry.source,
      deliveryMode: entry.deliveryMode,
      selectionScope: entry.selectionScope,
      accountScope: entry.accountScope ? { ...entry.accountScope } : null,
      fetchedAt: entry.fetchedAt,
      importedAt: entry.importedAt,
      recommendedExpiresAt: entry.recommendedExpiresAt,
      complete: entry.complete,
      partialReason: entry.partialReason,
      missedPages: entry.missedPages,
      counts: { ...entry.counts },
      dropped: { ...entry.dropped },
      displayOnly: true,
    };
  };

  const purge = ({ botAccountId = "default", grantId = null } = {}) => {
    const accountMap = byAccount.get(botAccountId);
    if (grantId !== null && grantId !== undefined && grantId !== "") {
      if (!isValidGrantId(grantId)) {
        throw new TelegramGroupsError(
          "invalid_input",
          "grantId must be a non-empty opaque identifier",
        );
      }
      const existed = Boolean(accountMap && accountMap.has(grantId));
      if (accountMap) {
        accountMap.delete(grantId);
        if (accountMap.size === 0) byAccount.delete(botAccountId);
      }
      return {
        botAccountId,
        purged: existed,
        purgedGrants: existed ? [grantId] : [],
        remainingGrants: byAccount.get(botAccountId)?.size || 0,
      };
    }
    const purgedGrants = accountMap ? [...accountMap.keys()].sort() : [];
    byAccount.delete(botAccountId);
    return {
      botAccountId,
      purged: purgedGrants.length > 0,
      purgedGrants,
      remainingGrants: 0,
    };
  };

  const listPage = ({
    botAccountId = "default",
    botConfigured = false,
    botListedGroups = [],
    grantId = null,
    chatId = null,
    query = "",
    folder = "all",
    kind = "all",
    botStatus = "all",
    includeDeactivated = true,
    page = 1,
    pageSize = kDefaultPageSize,
    topicsPage = 1,
    topicsPageSize = kDefaultTopicsPageSize,
  } = {}) => {
    if (grantId !== null && grantId !== undefined && grantId !== "") {
      if (!isValidGrantId(grantId)) {
        throw new TelegramGroupsError("invalid_input", "grantId is not valid");
      }
    }
    let normalizedChatId = null;
    if (chatId !== null && chatId !== undefined && chatId !== "") {
      const info = classifyChatId(chatId);
      if (!info.valid || (info.kind !== "basic_group" && info.kind !== "supergroup")) {
        throw new TelegramGroupsError("invalid_input", "chatId must be a canonical Telegram group id");
      }
      normalizedChatId = info.canonical;
    }
    if (folder !== "all" && !kAllowedFolders.has(folder)) {
      throw new TelegramGroupsError("invalid_input", 'folder must be "all", "main", or "archive"');
    }
    if (kind !== "all" && !kAllowedGroupKinds.has(kind)) {
      throw new TelegramGroupsError(
        "invalid_input",
        'kind must be "all", "basic_group", "supergroup", or "forum"',
      );
    }
    if (botStatus !== "all" && botStatus !== "listed" && botStatus !== "not_listed") {
      throw new TelegramGroupsError(
        "invalid_input",
        'botStatus must be "all", "listed", or "not_listed"',
      );
    }
    const safePage = parseBoundedInt(page, {
      name: "page",
      defaultValue: 1,
      min: 1,
      max: 10000,
    });
    const safePageSize = parseBoundedInt(pageSize, {
      name: "pageSize",
      defaultValue: kDefaultPageSize,
      min: 1,
      max: kMaxPageSize,
    });
    const safeTopicsPage = parseBoundedInt(topicsPage, {
      name: "topicsPage",
      defaultValue: 1,
      min: 1,
      max: 10000,
    });
    const safeTopicsPageSize = parseBoundedInt(topicsPageSize, {
      name: "topicsPageSize",
      defaultValue: kDefaultTopicsPageSize,
      min: 0,
      max: kMaxTopicsPageSize,
    });

    const botById = new Map();
    for (const row of Array.isArray(botListedGroups) ? botListedGroups : []) {
      if (!row || typeof row.groupId !== "string") continue;
      if (!row.inConfig && row.mode !== "blocked" && !row.seen) continue;
      botById.set(row.groupId, row);
    }

    const accountMap = byAccount.get(botAccountId);
    const activeGrants = accountMap
      ? [...accountMap.values()]
          .filter((entry) => !grantId || entry.grantId === grantId)
          .sort((a, b) => a.grantId.localeCompare(b.grantId))
      : [];

    const search = normalizeSearchTerm(query);
    const matchedRows = [];

    for (const entry of activeGrants) {
      for (const group of entry.groups) {
        if (normalizedChatId && group.chatId !== normalizedChatId) continue;
        if (folder !== "all" && group.folder !== folder) continue;
        if (kind !== "all" && group.kind !== kind) continue;
        if (!includeDeactivated && group.deactivated) continue;

        const botRow = botById.get(group.chatId) || null;
        const rowBotStatus = botRow ? "listed" : "not_listed";
        if (botStatus !== "all" && rowBotStatus !== botStatus) continue;

        const botTitle =
          typeof botRow?.title === "string" && botRow.title.trim()
            ? sanitizeDisplayTitle(botRow.title).text
            : null;
        const bucket = group.kind === "forum" ? entry.topicsByChatId[group.chatId] || null : null;
        const allTopics = bucket ? bucket.topics : [];

        let matchedTopicIds = null;
        if (search) {
          const titleMatches =
            group.chatId.toLowerCase().includes(search) ||
            group.title.toLowerCase().includes(search) ||
            (botTitle ? botTitle.toLowerCase().includes(search) : false);
          const topicMatches = allTopics
            .filter(
              (topic) =>
                topic.title.toLowerCase().includes(search) ||
                String(topic.topicId) === search,
            )
            .map((topic) => topic.topicId);
          if (!titleMatches && topicMatches.length === 0) continue;
          matchedTopicIds = topicMatches;
        }

        const preferredTitle = botTitle || group.title;
        const preferredTitleSource = botTitle ? "bot_listed" : "user_discovery";
        const displayAt = group.updatedAt || entry.fetchedAt || entry.importedAt;

        let topicSummary = null;
        let topics = [];
        let topicsPagination = null;
        if (group.kind === "forum") {
          let closedCount = 0;
          let hiddenCount = 0;
          let hasGeneral = false;
          for (const topic of allTopics) {
            if (topic.closed) closedCount += 1;
            if (topic.hidden) hiddenCount += 1;
            if (topic.isGeneral) hasGeneral = true;
          }
          topicSummary = {
            total: allTopics.length,
            closedCount,
            hiddenCount,
            hasGeneral,
            complete: bucket ? bucket.complete : false,
            missedPages: bucket ? bucket.missedPages : false,
            partialReason: bucket ? bucket.partialReason : null,
            fetchedAt: bucket ? bucket.fetchedAt : null,
          };
          if (safeTopicsPageSize > 0) {
            const totalTopics = allTopics.length;
            const totalTopicsPages = totalTopics === 0 ? 0 : Math.ceil(totalTopics / safeTopicsPageSize);
            const topicStart = (safeTopicsPage - 1) * safeTopicsPageSize;
            topics = allTopics.slice(topicStart, topicStart + safeTopicsPageSize).map((topic) => ({
              topicId: topic.topicId,
              title: topic.title,
              isGeneral: topic.isGeneral,
              closed: topic.closed,
              hidden: topic.hidden,
              ...(topic.titleWarnings.length ? { warnings: [...topic.titleWarnings] } : {}),
            }));
            topicsPagination = {
              page: safeTopicsPage,
              pageSize: safeTopicsPageSize,
              total: totalTopics,
              totalPages: totalTopicsPages,
              hasMore: topicStart + safeTopicsPageSize < totalTopics,
              nextPage: topicStart + safeTopicsPageSize < totalTopics ? safeTopicsPage + 1 : null,
            };
          } else {
            topicsPagination = {
              page: safeTopicsPage,
              pageSize: 0,
              total: allTopics.length,
              totalPages: 0,
              hasMore: allTopics.length > 0,
              nextPage: null,
            };
          }
        }

        matchedRows.push({
          chatId: group.chatId,
          botAccountId,
          grantId: entry.grantId,
          kind: group.kind,
          folder: group.folder,
          deactivated: group.deactivated,
          migrated: group.migrated,
          migratedFromChatId: group.migratedFromChatId,
          migratedToChatId: group.migratedToChatId,
          migrationHint: computeMigrationHint(group),
          display: {
            title: group.title,
            preferredTitle,
            preferredTitleSource,
            source: entry.source,
            at: displayAt,
            updatedAt: group.updatedAt,
            warnings: [...group.titleWarnings],
            directorySource: entry.accountScope ? { ...entry.accountScope } : null,
          },
          visibleToYou: {
            visible: true,
            label: "Visible to you (user)",
            source: entry.source,
            directoryAccountId: entry.accountScope?.accountId || null,
            directoryAccountLabel: entry.accountScope?.label || null,
            fetchedAt: entry.fetchedAt,
            grantId: entry.grantId,
          },
          botStatus: {
            status: rowBotStatus,
            botAccountId,
            liveChecked: false,
            listed: Boolean(botRow),
            inConfig: Boolean(botRow?.inConfig),
            mode: botRow ? botRow.mode : null,
            botTitle,
            approvableByImport: false,
          },
          topicSummary,
          topics,
          topicsPagination,
          ...(matchedTopicIds !== null ? { matchedTopicIds } : {}),
        });
      }
    }

    matchedRows.sort((a, b) => {
      const byChat = a.chatId.localeCompare(b.chatId);
      return byChat !== 0 ? byChat : a.grantId.localeCompare(b.grantId);
    });

    const total = matchedRows.length;
    const totalPages = total === 0 ? 0 : Math.ceil(total / safePageSize);
    const start = (safePage - 1) * safePageSize;
    const items = matchedRows.slice(start, start + safePageSize);
    const hasMore = start + safePageSize < total;

    return {
      displayOnly: true,
      liveBotCheckPerformed: false,
      botAccountId,
      botConfigured: Boolean(botConfigured),
      grants: activeGrants.map((entry) => ({
        grantId: entry.grantId,
        source: entry.source,
        deliveryMode: entry.deliveryMode,
        selectionScope: entry.selectionScope,
        accountScope: entry.accountScope ? { ...entry.accountScope } : null,
        fetchedAt: entry.fetchedAt,
        importedAt: entry.importedAt,
        recommendedExpiresAt: entry.recommendedExpiresAt,
        complete: entry.complete,
        partialReason: entry.partialReason,
        missedPages: entry.missedPages,
        groupCount: entry.counts.groups,
        topicCount: entry.counts.topics,
      })),
      filters: {
        grantId: grantId || null,
        chatId: normalizedChatId,
        q: search,
        folder,
        kind,
        botStatus,
        includeDeactivated,
      },
      pagination: {
        page: safePage,
        pageSize: safePageSize,
        total,
        totalPages,
        hasMore,
        nextPage: hasMore ? safePage + 1 : null,
      },
      items,
    };
  };

  return {
    importSnapshot,
    purge,
    listPage,
  };
};

module.exports = {
  kSchemaVersion,
  kChannel,
  kMaxSnapshotBytes,
  kMaxGroups,
  kMaxTopicsPerGroup,
  kMaxTotalTopics,
  kMaxGrantsPerAccount,
  kMaxTitleLength,
  kMaxQueryLength,
  kDefaultPageSize,
  kMaxPageSize,
  kDefaultTopicsPageSize,
  kMaxTopicsPageSize,
  kReservedKeys,
  isValidGrantId,
  assertSafeJsonInput,
  sanitizeDisplayTitle,
  classifyChatId,
  validateDiscoverySnapshot,
  createTelegramDiscoveryStore,
};
