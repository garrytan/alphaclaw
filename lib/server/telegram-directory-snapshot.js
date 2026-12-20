// Strict RAM-only consumer for portable telegram-discovery.v1 snapshots
// (GHOME-DIRECTORY-289045 PR-A1, Stage 1 synthetic experiment).
//
// Invariants:
// - ZERO disk persistence (no fs imports, no writes under /data or openclaw.json).
// - ZERO network I/O and ZERO OpenClaw runtime imports.
// - ZERO messaging authority acquired; display-only separation from bot rules.
// - Strict allowlist schema validation rejecting policy/session/message/member
//   and forbidden metadata fields.
// - Zero unselected migration-counterpart disclosure: unselected counterparts
//   must emit migrated: true with null counterpart IDs; smuggled unselected IDs
//   are rejected fail-closed.
// - RAM cache strictly isolated per botAccountId and keyed by
//   "<accountId>::<grantId>". Immediate purge on { revoked: true } tombstone
//   or manual disconnect.

const { classifyBotApiChatId } = require("./telegram-deep-link");

const kSchemaVersion = 1;
const kChannel = "telegram";
const kDefaultSource = "ghome_user_discovery";
const kDefaultDeliveryMode = "portable_snapshot";
const kDefaultSelectionScope = "owner_selected";

const kMaxSnapshotBytes = 1024 * 1024;
const kMaxJsonDepth = 16;
const kMaxJsonNodes = 100000;
const kMaxGroups = 1000;
const kMaxTopicsPerGroup = 2000;
const kMaxTotalTopics = 10000;
const kMaxGrantsPerBotAccount = 16;
const kMaxBotAccountsPerPrincipal = 16;
const kMaxTotalGrantsPerPrincipal = 32;
const kMaxPrincipals = 64;
const kMaxTotalGrantsGlobal = 128;
const kMaxRevokedTombstonesPerPrincipal = 256;
const kMaxBotAccountIdLength = 64;
const kMaxTitleLength = 128;
const kMaxLabelLength = 128;
const kMaxQueryLength = 200;

const kReservedKeys = new Set(["__proto__", "constructor", "prototype"]);
const kIdentifierPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const kBotAccountIdPattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const kSourcePattern = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const kPartialReasonPattern = /^[a-z][a-z0-9_]{0,63}$/;
const kIsoTimestampPattern =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

const kAllowedGroupKinds = new Set(["basic_group", "supergroup", "forum"]);
const kAllowedFolders = new Set(["main", "archive"]);
const kAllowedDeliveryModes = new Set(["portable_snapshot"]);
const kAllowedSelectionScopes = new Set(["owner_selected"]);
const kAllowedBotMembershipStates = new Set(["in_group", "not_in_group", "unknown"]);

const kForbiddenSnapshotKeys = new Set([
  "username",
  "phone",
  "session",
  "accessHash",
  "lastPreview",
  "lastSenderName",
  "memberCount",
  "participants",
  "hasWintermuteBot",
  "isSoloWithWintermute",
  "enabled",
  "allowedGroupIds",
  "openclawSessionKey",
  "unreadCount",
  "readInboxMaxId",
  "botToken",
  "apiHash",
  "apiId",
  "groupPolicy",
  "allowFrom",
  "tools",
  "toolsBySender",
  "messages",
  "members",
  "senders",
  "systemPrompt",
]);

const kAllowedEnvelopeKeys = new Set([
  "schemaVersion",
  "channel",
  "source",
  "deliveryMode",
  "accountScope",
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

const kBotStatusLabels = Object.freeze({
  in_group: "Bot in group",
  not_in_group: "Bot status: Not in group",
  unknown: "Bot status: Unknown",
});

const kDualLabels = Object.freeze({
  directorySource: "Directory source",
  botAccount: "Bot account",
});

const kBidiPattern = /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g;
const kInvisiblePattern =
  /[\p{Cf}\u034F\u115F\u1160\u17B4\u17B5\u180E\u3164\uFFA0\u2800]/gu;
// eslint-disable-next-line no-control-regex
const kControlPattern = /[\u0000-\u001F\u007F-\u009F]/g;
const kExoticSpacePattern = /[\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000]/g;

class DirectorySnapshotError extends Error {
  constructor(code, detail, status = 400) {
    super(String(detail || code));
    this.name = "DirectorySnapshotError";
    this.code = code;
    this.status = status;
  }
}

const isPlainObject = (value) => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
};

const makeRamCacheKey = (accountId, grantId) => `${accountId}::${grantId}`;
const makeInternalTupleKey = (accountId, grantId) => JSON.stringify([accountId, grantId]);

const sanitizeDisplayText = (value, { maxLength = kMaxTitleLength, fieldName = "title" } = {}) => {
  if (typeof value !== "string") {
    throw new DirectorySnapshotError("invalid_field", `${fieldName} must be a string`);
  }
  const cleaned = value
    .replace(kBidiPattern, "")
    .replace(kInvisiblePattern, "")
    .replace(kControlPattern, " ")
    .replace(kExoticSpacePattern, " ")
    .replace(/\s+/g, " ")
    .trim();
  const truncated = Array.from(cleaned).slice(0, maxLength).join("").trim();
  if (!truncated) {
    throw new DirectorySnapshotError("invalid_field", `${fieldName} must be a non-empty string`);
  }
  return truncated;
};

const inspectUntrustedJson = (
  value,
  { maxBytes = kMaxSnapshotBytes, maxDepth = kMaxJsonDepth, maxNodes = kMaxJsonNodes } = {},
) => {
  const seen = new Set();
  let visitedNodes = 0;
  const walk = (node, depth) => {
    if (++visitedNodes > maxNodes) {
      throw new DirectorySnapshotError(
        "snapshot_too_large",
        `Snapshot exceeds max node count (${maxNodes})`,
        413,
      );
    }
    if (depth > maxDepth) {
      throw new DirectorySnapshotError("snapshot_too_deep", `Snapshot exceeds max nesting depth (${maxDepth})`);
    }
    if (node === null || node === undefined) return;
    if (typeof node !== "object") return;
    if (seen.has(node)) {
      throw new DirectorySnapshotError("invalid_snapshot", "Snapshot contains cyclic object reference");
    }
    seen.add(node);
    if (Array.isArray(node)) {
      for (const item of node) walk(item, depth + 1);
    } else {
      for (const key of Object.getOwnPropertyNames(node)) {
        if (kReservedKeys.has(key)) {
          throw new DirectorySnapshotError("reserved_key", `Forbidden reserved key "${key}"`, 400);
        }
        walk(node[key], depth + 1);
      }
    }
    seen.delete(node);
  };
  walk(value, 0);

  let encodedBytes = 0;
  try {
    encodedBytes = Buffer.byteLength(JSON.stringify(value), "utf8");
  } catch {
    throw new DirectorySnapshotError("invalid_snapshot", "Snapshot is not JSON-serializable");
  }
  if (encodedBytes > maxBytes) {
    throw new DirectorySnapshotError(
      "snapshot_too_large",
      `Snapshot exceeds ${maxBytes} bytes limit`,
      413,
    );
  }
};

const assertAllowedKeys = (obj, allowedSet, contextName) => {
  for (const key of Object.getOwnPropertyNames(obj)) {
    if (kReservedKeys.has(key)) {
      throw new DirectorySnapshotError("reserved_key", `Forbidden reserved key "${key}" in ${contextName}`, 400);
    }
    if (kForbiddenSnapshotKeys.has(key)) {
      throw new DirectorySnapshotError(
        "forbidden_field",
        `Forbidden metadata or policy field "${key}" in ${contextName}`,
        422,
      );
    }
    if (!allowedSet.has(key)) {
      throw new DirectorySnapshotError(
        "unexpected_field",
        `Unexpected field "${key}" in ${contextName}`,
        422,
      );
    }
  }
};

const parseIsoTimestamp = (value, fieldName, { nullable = false } = {}) => {
  if (value === null || value === undefined) {
    if (nullable) return null;
    throw new DirectorySnapshotError("invalid_timestamp", `${fieldName} must be an ISO-8601 timestamp`);
  }
  if (typeof value !== "string" || !kIsoTimestampPattern.test(value)) {
    throw new DirectorySnapshotError("invalid_timestamp", `${fieldName} must be an ISO-8601 timestamp`);
  }
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) {
    throw new DirectorySnapshotError("invalid_timestamp", `${fieldName} is not a valid date`);
  }
  return value;
};

const parseBooleanField = (value, fieldName) => {
  if (typeof value !== "boolean") {
    throw new DirectorySnapshotError("invalid_field", `${fieldName} must be a boolean`);
  }
  return value;
};

const parseIdentifierField = (value, fieldName) => {
  if (typeof value !== "string" || !kIdentifierPattern.test(value) || kReservedKeys.has(value)) {
    throw new DirectorySnapshotError("invalid_field", `${fieldName} must be a valid opaque identifier`);
  }
  return value;
};

const parsePartialReason = (value, fieldName) => {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string" || !kPartialReasonPattern.test(value)) {
    throw new DirectorySnapshotError("invalid_field", `${fieldName} must be a lowercase snake_case reason or null`);
  }
  return value;
};

const parseAccountScope = (rawScope) => {
  if (!isPlainObject(rawScope)) {
    throw new DirectorySnapshotError("invalid_account_scope", "accountScope must be an object with accountId and label");
  }
  assertAllowedKeys(rawScope, kAllowedAccountScopeKeys, "accountScope");
  const accountId = parseIdentifierField(rawScope.accountId, "accountScope.accountId");
  const label = sanitizeDisplayText(rawScope.label, {
    maxLength: kMaxLabelLength,
    fieldName: "accountScope.label",
  });
  return { accountId, label };
};

const validateGroupEntry = (rawGroup, index) => {
  const ctx = `groups[${index}]`;
  if (!isPlainObject(rawGroup)) {
    throw new DirectorySnapshotError("invalid_group", `${ctx} must be an object`);
  }
  assertAllowedKeys(rawGroup, kAllowedGroupKeys, ctx);

  if (!kAllowedGroupKinds.has(rawGroup.kind)) {
    throw new DirectorySnapshotError(
      "invalid_group_kind",
      `${ctx}.kind must be basic_group, supergroup, or forum`,
      422,
    );
  }
  const classified = classifyBotApiChatId(rawGroup.chatId);
  if (!classified.ok) {
    throw new DirectorySnapshotError(
      "invalid_chat_id",
      `${ctx}.chatId rejected: ${classified.reason}`,
      422,
    );
  }
  if (rawGroup.kind === "basic_group" && classified.kind !== "basic_group") {
    throw new DirectorySnapshotError(
      "chat_id_kind_mismatch",
      `${ctx}.chatId does not match basic_group range (-999999999999..-1)`,
      422,
    );
  }
  if (
    (rawGroup.kind === "supergroup" || rawGroup.kind === "forum") &&
    classified.kind !== "channel_or_supergroup"
  ) {
    throw new DirectorySnapshotError(
      "chat_id_kind_mismatch",
      `${ctx}.chatId does not match supergroup/forum range (-1997852516352..-1000000000001)`,
      422,
    );
  }

  const title = sanitizeDisplayText(rawGroup.title, {
    maxLength: kMaxTitleLength,
    fieldName: `${ctx}.title`,
  });
  if (!kAllowedFolders.has(rawGroup.folder)) {
    throw new DirectorySnapshotError("invalid_folder", `${ctx}.folder must be "main" or "archive"`);
  }
  const deactivated = parseBooleanField(rawGroup.deactivated, `${ctx}.deactivated`);
  const migrated = parseBooleanField(rawGroup.migrated, `${ctx}.migrated`);

  const parseNullableCounterpart = (val, name) => {
    if (val === null || val === undefined) return null;
    const c = classifyBotApiChatId(val);
    if (!c.ok) {
      throw new DirectorySnapshotError("invalid_migration_id", `${ctx}.${name} rejected: ${c.reason}`, 422);
    }
    return c.chatId;
  };

  const migratedFromChatId = parseNullableCounterpart(rawGroup.migratedFromChatId, "migratedFromChatId");
  const migratedToChatId = parseNullableCounterpart(rawGroup.migratedToChatId, "migratedToChatId");

  if (!migrated && (migratedFromChatId !== null || migratedToChatId !== null)) {
    throw new DirectorySnapshotError(
      "invalid_migration_metadata",
      `${ctx} cannot set migration counterpart IDs when migrated is false`,
      422,
    );
  }
  if (migratedFromChatId === classified.chatId || migratedToChatId === classified.chatId) {
    throw new DirectorySnapshotError(
      "invalid_migration_metadata",
      `${ctx} cannot reference itself as a migration counterpart`,
      422,
    );
  }

  const updatedAt = parseIsoTimestamp(rawGroup.updatedAt, `${ctx}.updatedAt`, { nullable: true });

  return {
    chatId: classified.chatId,
    kind: rawGroup.kind,
    title,
    folder: rawGroup.folder,
    deactivated,
    migrated,
    migratedFromChatId,
    migratedToChatId,
    updatedAt,
  };
};

const validateTopicsByChatId = (rawTopicsByChatId, groupsByChatId) => {
  if (rawTopicsByChatId === undefined || rawTopicsByChatId === null) {
    return {};
  }
  if (!isPlainObject(rawTopicsByChatId)) {
    throw new DirectorySnapshotError("invalid_topics", "topicsByChatId must be an object");
  }

  const normalized = {};
  let totalTopics = 0;

  for (const chatId of Object.getOwnPropertyNames(rawTopicsByChatId)) {
    if (kReservedKeys.has(chatId)) {
      throw new DirectorySnapshotError("reserved_key", `Forbidden reserved key "${chatId}" in topicsByChatId`);
    }
    const group = groupsByChatId.get(chatId);
    if (!group) {
      throw new DirectorySnapshotError(
        "unselected_topic_chat_id",
        "topicsByChatId contains a chat ID not present in the owner-selected groups list",
        422,
      );
    }
    if (group.kind === "basic_group") {
      throw new DirectorySnapshotError(
        "invalid_topics_group_kind",
        "Basic groups cannot carry forum topics",
        422,
      );
    }
    const bucket = rawTopicsByChatId[chatId];
    const bucketCtx = `topicsByChatId[${chatId}]`;
    if (!isPlainObject(bucket)) {
      throw new DirectorySnapshotError("invalid_topics_bucket", `${bucketCtx} must be an object`);
    }
    assertAllowedKeys(bucket, kAllowedTopicBucketKeys, bucketCtx);

    const fetchedAt = parseIsoTimestamp(bucket.fetchedAt, `${bucketCtx}.fetchedAt`);
    const complete = parseBooleanField(bucket.complete, `${bucketCtx}.complete`);
    const partialReason = parsePartialReason(bucket.partialReason, `${bucketCtx}.partialReason`);
    const missedPages = parseBooleanField(bucket.missedPages, `${bucketCtx}.missedPages`);
    if (complete && (missedPages || partialReason !== null)) {
      throw new DirectorySnapshotError(
        "inconsistent_completeness",
        `${bucketCtx} cannot report complete=true with missedPages or partialReason`,
        422,
      );
    }

    if (!Array.isArray(bucket.topics)) {
      throw new DirectorySnapshotError("invalid_topics", `${bucketCtx}.topics must be an array`);
    }
    if (bucket.topics.length > kMaxTopicsPerGroup) {
      throw new DirectorySnapshotError(
        "too_many_topics",
        `${bucketCtx}.topics exceeds per-group cap (${kMaxTopicsPerGroup})`,
        413,
      );
    }

    const seenTopicIds = new Set();
    const topics = [];
    for (let i = 0; i < bucket.topics.length; i += 1) {
      const rawTopic = bucket.topics[i];
      const topicCtx = `${bucketCtx}.topics[${i}]`;
      if (!isPlainObject(rawTopic)) {
        throw new DirectorySnapshotError("invalid_topic", `${topicCtx} must be an object`);
      }
      assertAllowedKeys(rawTopic, kAllowedTopicKeys, topicCtx);

      if (
        typeof rawTopic.topicId !== "number" ||
        !Number.isSafeInteger(rawTopic.topicId) ||
        rawTopic.topicId < 1
      ) {
        throw new DirectorySnapshotError("invalid_topic_id", `${topicCtx}.topicId must be a positive integer`);
      }
      if (seenTopicIds.has(rawTopic.topicId)) {
        throw new DirectorySnapshotError("duplicate_topic_id", `Duplicate topicId ${rawTopic.topicId} in ${bucketCtx}`);
      }
      seenTopicIds.add(rawTopic.topicId);

      const title = sanitizeDisplayText(rawTopic.title, {
        maxLength: kMaxTitleLength,
        fieldName: `${topicCtx}.title`,
      });
      const isGeneral = parseBooleanField(rawTopic.isGeneral, `${topicCtx}.isGeneral`);
      const closed = parseBooleanField(rawTopic.closed, `${topicCtx}.closed`);
      const rawHidden = parseBooleanField(rawTopic.hidden, `${topicCtx}.hidden`);
      // Only General (#1) can be hidden in Telegram forums; normalize non-General to false.
      const hidden = isGeneral ? rawHidden : false;

      topics.push({
        topicId: rawTopic.topicId,
        title,
        isGeneral,
        closed,
        hidden,
      });
    }

    totalTopics += topics.length;
    if (totalTopics > kMaxTotalTopics) {
      throw new DirectorySnapshotError(
        "too_many_topics",
        `Total topics exceed snapshot cap (${kMaxTotalTopics})`,
        413,
      );
    }

    normalized[chatId] = {
      fetchedAt,
      complete,
      partialReason,
      missedPages,
      topics,
    };
  }

  return normalized;
};

const validateDirectorySnapshot = (input) => {
  if (!isPlainObject(input)) {
    throw new DirectorySnapshotError("invalid_snapshot", "Snapshot must be a JSON object");
  }
  inspectUntrustedJson(input);
  assertAllowedKeys(input, kAllowedEnvelopeKeys, "snapshot");

  if (input.schemaVersion !== kSchemaVersion) {
    throw new DirectorySnapshotError(
      "unsupported_schema_version",
      `schemaVersion must be ${kSchemaVersion}`,
      422,
    );
  }
  if (input.channel !== kChannel) {
    throw new DirectorySnapshotError("unsupported_channel", `channel must be "${kChannel}"`, 422);
  }

  const accountScope = parseAccountScope(input.accountScope);
  const grantId = parseIdentifierField(input.grantId, "grantId");
  const revoked = parseBooleanField(input.revoked, "revoked");

  const source =
    input.source === undefined
      ? kDefaultSource
      : typeof input.source === "string" && kSourcePattern.test(input.source)
        ? input.source
        : null;
  if (!source) {
    throw new DirectorySnapshotError("invalid_source", "source must be a lowercase identifier");
  }

  const deliveryMode = input.deliveryMode === undefined ? kDefaultDeliveryMode : input.deliveryMode;
  if (!kAllowedDeliveryModes.has(deliveryMode)) {
    throw new DirectorySnapshotError("invalid_delivery_mode", 'deliveryMode must be "portable_snapshot"');
  }

  const selectionScope = input.selectionScope === undefined ? kDefaultSelectionScope : input.selectionScope;
  if (!kAllowedSelectionScopes.has(selectionScope)) {
    throw new DirectorySnapshotError("invalid_selection_scope", 'selectionScope must be "owner_selected"');
  }

  if (revoked) {
    const revokedAt = parseIsoTimestamp(input.revokedAt, "revokedAt", { nullable: true });
    if (input.groups !== undefined && (!Array.isArray(input.groups) || input.groups.length > 0)) {
      throw new DirectorySnapshotError(
        "invalid_revoked_snapshot",
        "Revoked snapshot tombstone must not carry groups",
        422,
      );
    }
    if (
      input.topicsByChatId !== undefined &&
      input.topicsByChatId !== null &&
      (!isPlainObject(input.topicsByChatId) || Object.keys(input.topicsByChatId).length > 0)
    ) {
      throw new DirectorySnapshotError(
        "invalid_revoked_snapshot",
        "Revoked snapshot tombstone must not carry topics",
        422,
      );
    }
    const fetchedAt =
      input.fetchedAt === undefined ? null : parseIsoTimestamp(input.fetchedAt, "fetchedAt", { nullable: true });
    const recommendedExpiresAt =
      input.recommendedExpiresAt === undefined
        ? null
        : parseIsoTimestamp(input.recommendedExpiresAt, "recommendedExpiresAt", { nullable: true });
    return {
      schemaVersion: kSchemaVersion,
      channel: kChannel,
      source,
      deliveryMode,
      accountScope,
      grantId,
      selectionScope,
      fetchedAt,
      recommendedExpiresAt,
      complete: true,
      partialReason: null,
      missedPages: false,
      revoked: true,
      revokedAt,
      groups: [],
      topicsByChatId: {},
    };
  }

  const fetchedAt = parseIsoTimestamp(input.fetchedAt, "fetchedAt");
  const recommendedExpiresAt = parseIsoTimestamp(input.recommendedExpiresAt, "recommendedExpiresAt", {
    nullable: true,
  });
  const complete = parseBooleanField(input.complete, "complete");
  const partialReason = parsePartialReason(input.partialReason, "partialReason");
  const missedPages = parseBooleanField(input.missedPages, "missedPages");
  if (complete && (missedPages || partialReason !== null)) {
    throw new DirectorySnapshotError(
      "inconsistent_completeness",
      "Snapshot cannot report complete=true with missedPages or partialReason",
      422,
    );
  }
  const revokedAt = parseIsoTimestamp(input.revokedAt ?? null, "revokedAt", { nullable: true });
  if (revokedAt !== null) {
    throw new DirectorySnapshotError("invalid_revoked_snapshot", "revokedAt must be null when revoked is false");
  }

  if (!Array.isArray(input.groups)) {
    throw new DirectorySnapshotError("invalid_groups", "groups must be an array");
  }
  if (input.groups.length > kMaxGroups) {
    throw new DirectorySnapshotError("too_many_groups", `groups exceeds cap (${kMaxGroups})`, 413);
  }

  const groups = [];
  const groupsByChatId = new Map();
  for (let i = 0; i < input.groups.length; i += 1) {
    const group = validateGroupEntry(input.groups[i], i);
    if (groupsByChatId.has(group.chatId)) {
      throw new DirectorySnapshotError("duplicate_chat_id", `Duplicate chatId in groups[${i}]`, 422);
    }
    groupsByChatId.set(group.chatId, group);
    groups.push(group);
  }

  // Zero unselected migration-counterpart disclosure (COO mandatory regression):
  // Every non-null migratedToChatId / migratedFromChatId MUST be independently
  // present in the owner-selected groups[] set. Smuggled unselected IDs are
  // rejected fail-closed so they never enter RAM.
  for (const group of groups) {
    if (group.migratedToChatId !== null && !groupsByChatId.has(group.migratedToChatId)) {
      throw new DirectorySnapshotError(
        "unselected_migration_counterpart",
        "Smuggled unselected migration destination ID rejected: unselected counterparts must emit migrated: true with migratedToChatId: null",
        422,
      );
    }
    if (group.migratedFromChatId !== null && !groupsByChatId.has(group.migratedFromChatId)) {
      throw new DirectorySnapshotError(
        "unselected_migration_counterpart",
        "Smuggled unselected migration source ID rejected: unselected counterparts must emit migrated: true with migratedFromChatId: null",
        422,
      );
    }
  }

  const topicsByChatId = validateTopicsByChatId(input.topicsByChatId, groupsByChatId);

  return {
    schemaVersion: kSchemaVersion,
    channel: kChannel,
    source,
    deliveryMode,
    accountScope,
    grantId,
    selectionScope,
    fetchedAt,
    recommendedExpiresAt,
    complete,
    partialReason,
    missedPages,
    revoked: false,
    revokedAt: null,
    groups,
    topicsByChatId,
  };
};

const computeMigrationHint = (group) => {
  if (!group?.migrated) return null;
  if (group.migratedToChatId) {
    return {
      migrated: true,
      direction: "to",
      counterpartShared: true,
      targetChatId: group.migratedToChatId,
      sourceChatId: null,
      badge: `Looks moved -> ${group.migratedToChatId}`,
      requiresHumanConfirmation: true,
      requiresBotVerification: true,
      autoApply: false,
    };
  }
  if (group.migratedFromChatId) {
    return {
      migrated: true,
      direction: "from",
      counterpartShared: true,
      targetChatId: null,
      sourceChatId: group.migratedFromChatId,
      badge: `Migrated from ${group.migratedFromChatId}`,
      requiresHumanConfirmation: true,
      requiresBotVerification: true,
      autoApply: false,
    };
  }
  if (group.kind === "basic_group" || group.deactivated) {
    return {
      migrated: true,
      direction: "to",
      counterpartShared: false,
      targetChatId: null,
      sourceChatId: null,
      badge: "Group migrated (target not shared)",
      requiresHumanConfirmation: true,
      requiresBotVerification: true,
      autoApply: false,
    };
  }
  return {
    migrated: true,
    direction: "from",
    counterpartShared: false,
    targetChatId: null,
    sourceChatId: null,
    badge: "Group migrated (source not shared)",
    requiresHumanConfirmation: true,
    requiresBotVerification: true,
    autoApply: false,
  };
};

const normalizeBotAccountId = (raw) => {
  if (raw === undefined || raw === null || raw === "") return "default";
  if (typeof raw !== "string") {
    throw new DirectorySnapshotError(
      "invalid_bot_account_id",
      "accountId must be a valid channel account id (lowercase letters, digits, and dashes)",
    );
  }
  const trimmed = raw.trim();
  if (!trimmed) return "default";
  if (
    trimmed.length > kMaxBotAccountIdLength ||
    !kBotAccountIdPattern.test(trimmed) ||
    kReservedKeys.has(trimmed)
  ) {
    throw new DirectorySnapshotError(
      "invalid_bot_account_id",
      "accountId must be a valid channel account id (lowercase letters, digits, and dashes)",
    );
  }
  return trimmed;
};

const normalizePrincipalKey = (raw) => {
  if (raw === undefined || raw === null || raw === "") return "legacy";
  if (typeof raw !== "string") {
    throw new DirectorySnapshotError("invalid_principal", "principalKey must be a string", 403);
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 160 || kReservedKeys.has(trimmed)) {
    throw new DirectorySnapshotError("invalid_principal", "principalKey is invalid", 403);
  }
  return trimmed;
};

const cloneTopicBucket = (bucket) => {
  if (!bucket) return null;
  return {
    fetchedAt: bucket.fetchedAt,
    complete: bucket.complete,
    partialReason: bucket.partialReason,
    missedPages: bucket.missedPages,
    topicCount: bucket.topics.length,
    topics: bucket.topics.map((topic) => ({ ...topic })),
  };
};

const createTelegramDirectorySnapshotStore = ({ now = () => Date.now() } = {}) => {
  // Strictly RAM-only store partitioned by authenticated human principal:
  // Map<principalKey, { byBotAccount: Map<botAccountId, Map<tupleKey, Record>>, revokedGrants: Map<tupleKey, string> }>
  const storeByPrincipal = new Map();

  const getPrincipalState = (principalKey) => storeByPrincipal.get(principalKey) || null;

  const ensurePrincipalState = (principalKey) => {
    let state = storeByPrincipal.get(principalKey);
    if (!state) {
      if (storeByPrincipal.size >= kMaxPrincipals) {
        evictExpiredAllPrincipals(now());
      }
      if (storeByPrincipal.size >= kMaxPrincipals) {
        throw new DirectorySnapshotError(
          "too_many_grants",
          `At most ${kMaxPrincipals} principal directory buckets may be held in RAM`,
          429,
        );
      }
      state = {
        byBotAccount: new Map(),
        revokedGrants: new Map(),
      };
      storeByPrincipal.set(principalKey, state);
    }
    return state;
  };

  const cleanupPrincipalIfEmpty = (principalKey) => {
    const state = storeByPrincipal.get(principalKey);
    if (state && state.byBotAccount.size === 0 && state.revokedGrants.size === 0) {
      storeByPrincipal.delete(principalKey);
    }
  };

  const countPrincipalGrants = (state) => {
    let total = 0;
    for (const accountMap of state.byBotAccount.values()) total += accountMap.size;
    return total;
  };

  const countGlobalGrants = () => {
    let total = 0;
    for (const state of storeByPrincipal.values()) total += countPrincipalGrants(state);
    return total;
  };

  const evictExpiredForPrincipal = (principalKey, currentMs) => {
    const state = storeByPrincipal.get(principalKey);
    if (!state) return;
    for (const [botId, accountMap] of [...state.byBotAccount.entries()]) {
      for (const [key, entry] of [...accountMap.entries()]) {
        const exp = entry.recommendedExpiresAt ? Date.parse(entry.recommendedExpiresAt) : NaN;
        if (Number.isFinite(exp) && currentMs > exp) {
          accountMap.delete(key);
        }
      }
      if (accountMap.size === 0) {
        state.byBotAccount.delete(botId);
      }
    }
    cleanupPrincipalIfEmpty(principalKey);
  };

  const evictExpiredAllPrincipals = (currentMs) => {
    for (const principalKey of [...storeByPrincipal.keys()]) {
      evictExpiredForPrincipal(principalKey, currentMs);
    }
  };

  const getAccountMap = (principalKey, botAccountId) =>
    getPrincipalState(principalKey)?.byBotAccount.get(botAccountId) || null;

  const importSnapshot = ({ principalKey = "legacy", botAccountId = "default", snapshot } = {}) => {
    const normalizedPrincipalKey = normalizePrincipalKey(principalKey);
    const normalizedBotAccountId = normalizeBotAccountId(botAccountId);
    const validated = validateDirectorySnapshot(snapshot);
    const ramCacheKey = makeRamCacheKey(validated.accountScope.accountId, validated.grantId);
    const tupleKey = makeInternalTupleKey(validated.accountScope.accountId, validated.grantId);

    const currentMs = now();

    if (validated.revoked) {
      let state = getPrincipalState(normalizedPrincipalKey);
      if (!state && storeByPrincipal.size >= kMaxPrincipals) {
        evictExpiredAllPrincipals(currentMs);
      }
      if (!state && storeByPrincipal.size < kMaxPrincipals) {
        state = ensurePrincipalState(normalizedPrincipalKey);
      }
      const purgedBotAccounts = [];
      if (state) {
        for (const [botId, accountMap] of [...state.byBotAccount.entries()]) {
          if (accountMap.delete(tupleKey)) {
            purgedBotAccounts.push(botId);
          }
          if (accountMap.size === 0) {
            state.byBotAccount.delete(botId);
          }
        }
        purgedBotAccounts.sort();
        state.revokedGrants.delete(tupleKey);
        state.revokedGrants.set(tupleKey, validated.revokedAt);
        while (state.revokedGrants.size > kMaxRevokedTombstonesPerPrincipal) {
          const oldestKey = state.revokedGrants.keys().next().value;
          state.revokedGrants.delete(oldestKey);
        }
      }
      const purged = purgedBotAccounts.length > 0;
      return {
        imported: false,
        revoked: true,
        purged,
        purgedBotAccounts,
        revokedAt: validated.revokedAt,
        botAccountId: normalizedBotAccountId,
        accountScope: { ...validated.accountScope },
        grantId: validated.grantId,
        ramCacheKey,
        displayOnly: true,
        messagingAuthorityAcquired: false,
        autoMutateBotConfigOrPolicy: false,
        notice: purged
          ? "Imported directory grant revoked and cleared from memory. Bot configuration and group rules were not changed."
          : "Imported directory grant marked revoked (no cached snapshot was present in memory). Bot configuration and group rules were not changed.",
      };
    }

    const existingPrincipal = getPrincipalState(normalizedPrincipalKey);
    if (existingPrincipal?.revokedGrants.has(tupleKey)) {
      throw new DirectorySnapshotError(
        "grant_revoked",
        "This directory grant was revoked and cannot be re-imported; issue a new grant.",
        409,
      );
    }

    const existingEntry = existingPrincipal?.byBotAccount.get(normalizedBotAccountId)?.get(tupleKey);
    if (existingEntry) {
      const existingFetchedMs = Date.parse(existingEntry.fetchedAt);
      const incomingFetchedMs = Date.parse(validated.fetchedAt);
      if (Number.isFinite(existingFetchedMs) && Number.isFinite(incomingFetchedMs) && incomingFetchedMs < existingFetchedMs) {
        throw new DirectorySnapshotError(
          "stale_snapshot",
          "Incoming snapshot fetchedAt is older than the currently cached snapshot for this grant",
          409,
        );
      }
    }

    // Run evictions and validate EVERY capacity cap before allocating or
    // mutating any principal/accountMap bucket so evictions never detach an
    // eagerly inserted Map and 429 rejections never leak empty buckets.
    const alreadyExists = Boolean(existingEntry);
    if (!alreadyExists) {
      evictExpiredForPrincipal(normalizedPrincipalKey, currentMs);
      if (
        (!getPrincipalState(normalizedPrincipalKey) && storeByPrincipal.size >= kMaxPrincipals) ||
        countGlobalGrants() >= kMaxTotalGrantsGlobal
      ) {
        evictExpiredAllPrincipals(currentMs);
      }

      const checkedPrincipal = getPrincipalState(normalizedPrincipalKey);
      if (!checkedPrincipal && storeByPrincipal.size >= kMaxPrincipals) {
        throw new DirectorySnapshotError(
          "too_many_grants",
          `At most ${kMaxPrincipals} principal directory buckets may be held in RAM`,
          429,
        );
      }
      const checkedAccountMap = checkedPrincipal?.byBotAccount.get(normalizedBotAccountId) || null;
      if (!checkedAccountMap && checkedPrincipal && checkedPrincipal.byBotAccount.size >= kMaxBotAccountsPerPrincipal) {
        throw new DirectorySnapshotError(
          "too_many_grants",
          `At most ${kMaxBotAccountsPerPrincipal} bot account buckets may be held in RAM per admin session`,
          429,
        );
      }
      if (checkedAccountMap && checkedAccountMap.size >= kMaxGrantsPerBotAccount) {
        throw new DirectorySnapshotError(
          "too_many_grants",
          `At most ${kMaxGrantsPerBotAccount} snapshots may be held in RAM per bot account`,
          429,
        );
      }
      if (checkedPrincipal && countPrincipalGrants(checkedPrincipal) >= kMaxTotalGrantsPerPrincipal) {
        throw new DirectorySnapshotError(
          "too_many_grants",
          `At most ${kMaxTotalGrantsPerPrincipal} snapshots may be held in RAM per admin session`,
          429,
        );
      }
      if (countGlobalGrants() >= kMaxTotalGrantsGlobal) {
        throw new DirectorySnapshotError(
          "too_many_grants",
          `At most ${kMaxTotalGrantsGlobal} snapshots may be held in RAM across all sessions`,
          429,
        );
      }
    }

    const topicCount = Object.values(validated.topicsByChatId).reduce(
      (sum, bucket) => sum + bucket.topics.length,
      0,
    );
    const record = {
      ...validated,
      ramCacheKey,
      importedAt: new Date(currentMs).toISOString(),
      groupCount: validated.groups.length,
      topicCount,
    };
    const state = ensurePrincipalState(normalizedPrincipalKey);
    let accountMap = state.byBotAccount.get(normalizedBotAccountId);
    if (!accountMap) {
      accountMap = new Map();
      state.byBotAccount.set(normalizedBotAccountId, accountMap);
    }
    accountMap.set(tupleKey, record);

    return {
      imported: true,
      revoked: false,
      purged: false,
      botAccountId: normalizedBotAccountId,
      accountScope: { ...record.accountScope },
      grantId: record.grantId,
      ramCacheKey,
      source: record.source,
      deliveryMode: record.deliveryMode,
      selectionScope: record.selectionScope,
      fetchedAt: record.fetchedAt,
      importedAt: record.importedAt,
      recommendedExpiresAt: record.recommendedExpiresAt,
      complete: record.complete,
      partialReason: record.partialReason,
      missedPages: record.missedPages,
      groupCount: record.groupCount,
      topicCount: record.topicCount,
      displayOnly: true,
      messagingAuthorityAcquired: false,
      autoMutateBotConfigOrPolicy: false,
    };
  };

  const disconnect = ({
    principalKey = "legacy",
    botAccountId = "default",
    directoryAccountId = null,
    grantId = null,
    allBotAccounts = false,
  } = {}) => {
    const normalizedPrincipalKey = normalizePrincipalKey(principalKey);
    const normalizedBotAccountId = normalizeBotAccountId(botAccountId);
    if (directoryAccountId !== null && directoryAccountId !== undefined) {
      parseIdentifierField(directoryAccountId, "directoryAccountId");
    }
    if (grantId !== null && grantId !== undefined) {
      parseIdentifierField(grantId, "grantId");
    }

    const state = getPrincipalState(normalizedPrincipalKey);
    const purgedKeys = [];
    if (state) {
      const targetBotIds = allBotAccounts
        ? [...state.byBotAccount.keys()]
        : [normalizedBotAccountId];
      for (const botId of targetBotIds) {
        const accountMap = state.byBotAccount.get(botId);
        if (!accountMap) continue;
        for (const [key, entry] of [...accountMap.entries()]) {
          if (directoryAccountId && entry.accountScope.accountId !== directoryAccountId) continue;
          if (grantId && entry.grantId !== grantId) continue;
          accountMap.delete(key);
          purgedKeys.push(entry.ramCacheKey);
        }
        if (accountMap.size === 0) {
          state.byBotAccount.delete(botId);
        }
      }
      cleanupPrincipalIfEmpty(normalizedPrincipalKey);
    }

    const remainingGrants = allBotAccounts
      ? countPrincipalGrants(getPrincipalState(normalizedPrincipalKey) || { byBotAccount: new Map() })
      : getAccountMap(normalizedPrincipalKey, normalizedBotAccountId)?.size || 0;

    return {
      disconnected: true,
      botAccountId: normalizedBotAccountId,
      purgedCount: purgedKeys.length,
      purgedKeys: purgedKeys.sort(),
      remainingGrants,
      displayOnly: true,
      messagingAuthorityAcquired: false,
      autoMutateBotConfigOrPolicy: false,
      notice:
        "Directory disconnected and cleared from memory. Bot configuration and group rules were not changed.",
    };
  };

  const purgePrincipal = (principalKey) => {
    const normalizedPrincipalKey = normalizePrincipalKey(principalKey);
    return storeByPrincipal.delete(normalizedPrincipalKey);
  };

  const purgePrincipals = (predicate) => {
    if (typeof predicate !== "function") return 0;
    let purgedCount = 0;
    for (const principalKey of [...storeByPrincipal.keys()]) {
      if (predicate(principalKey)) {
        storeByPrincipal.delete(principalKey);
        purgedCount += 1;
      }
    }
    return purgedCount;
  };

  const listGroups = ({
    principalKey = "legacy",
    botAccountId = "default",
    botConfigured = false,
    botConfigStatus = null,
    botListedGroups = [],
    liveBotTitlesByChatId = {},
    botMembershipByChatId = {},
    directoryAccountId = null,
    grantId = null,
    chatId = null,
    folder = "all",
    kind = "all",
    includeDeactivated = true,
    includeTopics = true,
    query = "",
  } = {}) => {
    const normalizedPrincipalKey = normalizePrincipalKey(principalKey);
    const normalizedBotAccountId = normalizeBotAccountId(botAccountId);
    const configUnreadable = botConfigStatus === "unreadable" || botConfigured === null;
    const resolvedBotConfigured = configUnreadable ? null : Boolean(botConfigured);
    const resolvedBotConfigStatus = configUnreadable
      ? "unreadable"
      : resolvedBotConfigured
        ? "configured"
        : "not_configured";
    if (folder !== "all" && !kAllowedFolders.has(folder)) {
      throw new DirectorySnapshotError("invalid_filter", 'folder filter must be "all", "main", or "archive"');
    }
    if (kind !== "all" && !kAllowedGroupKinds.has(kind)) {
      throw new DirectorySnapshotError(
        "invalid_filter",
        'kind filter must be "all", "basic_group", "supergroup", or "forum"',
      );
    }
    if (directoryAccountId !== null && directoryAccountId !== undefined && directoryAccountId !== "") {
      parseIdentifierField(directoryAccountId, "directoryAccountId");
    }
    if (grantId !== null && grantId !== undefined && grantId !== "") {
      parseIdentifierField(grantId, "grantId");
    }
    let normalizedChatId = null;
    if (chatId !== null && chatId !== undefined && chatId !== "") {
      const classified = classifyBotApiChatId(String(chatId));
      if (!classified.ok) {
        throw new DirectorySnapshotError("invalid_chat_id", `chatId filter rejected: ${classified.reason}`);
      }
      normalizedChatId = classified.chatId;
    }
    const search = String(query || "").trim().toLowerCase();
    if (search.length > kMaxQueryLength) {
      throw new DirectorySnapshotError("invalid_filter", `q must be at most ${kMaxQueryLength} characters`);
    }

    const botByChatId = new Map();
    for (const row of Array.isArray(botListedGroups) ? botListedGroups : []) {
      const id = String(row?.groupId || row?.chatId || "").trim();
      if (id) botByChatId.set(id, row);
    }

    const accountMap = getAccountMap(normalizedPrincipalKey, normalizedBotAccountId);
    const activeGrants = [];
    const items = [];
    const currentMs = now();

    if (accountMap) {
      const entries = [...accountMap.values()].sort((a, b) => a.ramCacheKey.localeCompare(b.ramCacheKey));
      for (const entry of entries) {
        if (directoryAccountId && entry.accountScope.accountId !== directoryAccountId) continue;
        if (grantId && entry.grantId !== grantId) continue;

        const expiresMs = entry.recommendedExpiresAt ? Date.parse(entry.recommendedExpiresAt) : NaN;
        const stale = Number.isFinite(expiresMs) ? currentMs > expiresMs : false;

        activeGrants.push({
          ramCacheKey: entry.ramCacheKey,
          grantId: entry.grantId,
          source: entry.source,
          deliveryMode: entry.deliveryMode,
          selectionScope: entry.selectionScope,
          accountScope: { ...entry.accountScope },
          fetchedAt: entry.fetchedAt,
          importedAt: entry.importedAt,
          recommendedExpiresAt: entry.recommendedExpiresAt,
          stale,
          complete: entry.complete,
          partialReason: entry.partialReason,
          missedPages: entry.missedPages,
          groupCount: entry.groupCount,
          topicCount: entry.topicCount,
        });

        for (const group of entry.groups) {
          if (normalizedChatId && group.chatId !== normalizedChatId) continue;
          if (folder !== "all" && group.folder !== folder) continue;
          if (kind !== "all" && group.kind !== kind) continue;
          if (!includeDeactivated && group.deactivated) continue;

          const rawFreshTitle = liveBotTitlesByChatId?.[group.chatId];
          let freshBotTitle = null;
          if (typeof rawFreshTitle === "string" && rawFreshTitle.trim()) {
            try {
              freshBotTitle = sanitizeDisplayText(rawFreshTitle, {
                maxLength: kMaxTitleLength,
                fieldName: "botTitle",
              });
            } catch {
              freshBotTitle = null;
            }
          }

          const botRow = botByChatId.get(group.chatId) || null;
          const displayTitle = freshBotTitle || group.title;
          const displayTitleSource = freshBotTitle ? "bot_get_chat" : "directory_snapshot";

          // Never infer live bot membership from local openclaw.json config alone:
          // a bot can be removed from a group while its rule stays configured.
          // Stay honestly "unknown" unless explicit membership evidence is passed.
          const explicitMembership = botMembershipByChatId?.[group.chatId];
          const membershipState = kAllowedBotMembershipStates.has(explicitMembership)
            ? explicitMembership
            : "unknown";

          const topicBucket = entry.topicsByChatId[group.chatId] || null;
          if (search) {
            const titleMatch =
              displayTitle.toLowerCase().includes(search) ||
              group.title.toLowerCase().includes(search) ||
              group.chatId.includes(search);
            const topicMatch = Boolean(
              topicBucket &&
                topicBucket.topics.some(
                  (t) => t.title.toLowerCase().includes(search) || String(t.topicId) === search,
                ),
            );
            if (!titleMatch && !topicMatch) continue;
          }

          const visibilityBadge =
            entry.source === "ghome_user_discovery"
              ? "Visible to you (GHome)"
              : "Visible to you (imported)";

          items.push({
            chatId: group.chatId,
            kind: group.kind,
            title: group.title,
            displayTitle,
            displayTitleSource,
            folder: group.folder,
            deactivated: group.deactivated,
            migrated: group.migrated,
            migratedFromChatId: group.migratedFromChatId,
            migratedToChatId: group.migratedToChatId,
            migrationHint: computeMigrationHint(group),
            updatedAt: group.updatedAt,
            grantId: entry.grantId,
            ramCacheKey: entry.ramCacheKey,
            visibleToYou: {
              visible: true,
              displayOnly: true,
              badge: visibilityBadge,
              importedBadge: "Visible to you (imported)",
              source: entry.source,
              fetchedAt: entry.fetchedAt,
              stale,
            },
            botStatus: {
              state: membershipState,
              label: kBotStatusLabels[membershipState],
              botAccountId: normalizedBotAccountId,
              inConfig: configUnreadable ? null : Boolean(botRow?.inConfig),
              mode: botRow?.mode || null,
              liveBotTitle: freshBotTitle,
              liveBotCheckPerformed: Boolean(
                freshBotTitle ||
                  explicitMembership === "in_group" ||
                  explicitMembership === "not_in_group",
              ),
              messagingAuthorityAcquired: false,
              approvableByImport: false,
            },
            attribution: {
              directorySource: {
                label: kDualLabels.directorySource,
                accountId: entry.accountScope.accountId,
                accountLabel: entry.accountScope.label,
                source: entry.source,
                grantId: entry.grantId,
              },
              botAccount: {
                label: kDualLabels.botAccount,
                accountId: normalizedBotAccountId,
                configured: resolvedBotConfigured,
              },
            },
            topicSummary: topicBucket
              ? {
                  fetchedAt: topicBucket.fetchedAt,
                  complete: topicBucket.complete,
                  partialReason: topicBucket.partialReason,
                  missedPages: topicBucket.missedPages,
                  topicCount: topicBucket.topics.length,
                }
              : null,
            topics: includeTopics && topicBucket ? cloneTopicBucket(topicBucket).topics : null,
            displayOnly: true,
            messagingAuthorityAcquired: false,
            autoMutateBotConfigOrPolicy: false,
          });
        }
      }
    }

    items.sort((a, b) => {
      const byChat = a.chatId.localeCompare(b.chatId);
      return byChat !== 0 ? byChat : a.ramCacheKey.localeCompare(b.ramCacheKey);
    });

    return {
      displayOnly: true,
      messagingAuthorityAcquired: false,
      autoMutateBotConfigOrPolicy: false,
      botAccountId: normalizedBotAccountId,
      botConfigured: resolvedBotConfigured,
      botConfigStatus: resolvedBotConfigStatus,
      dualLabels: kDualLabels,
      grants: activeGrants,
      total: items.length,
      items,
    };
  };

  const getTopics = ({
    principalKey = "legacy",
    botAccountId = "default",
    chatId,
    directoryAccountId = null,
    grantId = null,
  } = {}) => {
    const normalizedPrincipalKey = normalizePrincipalKey(principalKey);
    const normalizedBotAccountId = normalizeBotAccountId(botAccountId);
    if (directoryAccountId !== null && directoryAccountId !== undefined) {
      parseIdentifierField(directoryAccountId, "directoryAccountId");
    }
    if (grantId !== null && grantId !== undefined) {
      parseIdentifierField(grantId, "grantId");
    }
    const classified = classifyBotApiChatId(String(chatId || ""));
    if (!classified.ok) {
      throw new DirectorySnapshotError("invalid_chat_id", `chatId rejected: ${classified.reason}`);
    }
    const accountMap = getAccountMap(normalizedPrincipalKey, normalizedBotAccountId);
    if (!accountMap) return null;
    const entries = [...accountMap.values()].sort((a, b) => {
      const byFetched = (Date.parse(b.fetchedAt) || 0) - (Date.parse(a.fetchedAt) || 0);
      if (byFetched !== 0) return byFetched;
      const byImported = (Date.parse(b.importedAt) || 0) - (Date.parse(a.importedAt) || 0);
      if (byImported !== 0) return byImported;
      return a.ramCacheKey.localeCompare(b.ramCacheKey);
    });
    for (const entry of entries) {
      if (directoryAccountId && entry.accountScope.accountId !== directoryAccountId) continue;
      if (grantId && entry.grantId !== grantId) continue;
      const bucket = entry.topicsByChatId[classified.chatId];
      if (bucket) {
        return {
          chatId: classified.chatId,
          botAccountId: normalizedBotAccountId,
          ramCacheKey: entry.ramCacheKey,
          grantId: entry.grantId,
          accountScope: { ...entry.accountScope },
          ...cloneTopicBucket(bucket),
        };
      }
    }
    return null;
  };

  const listRamKeys = (botAccountId = "default", { principalKey = "legacy" } = {}) => {
    const normalizedPrincipalKey = normalizePrincipalKey(principalKey);
    const normalizedBotAccountId = normalizeBotAccountId(botAccountId);
    const accountMap = getAccountMap(normalizedPrincipalKey, normalizedBotAccountId);
    return accountMap ? [...accountMap.values()].map((e) => e.ramCacheKey).sort() : [];
  };

  return {
    importSnapshot,
    disconnect,
    purgePrincipal,
    purgePrincipals,
    listGroups,
    getTopics,
    listRamKeys,
  };
};

// Ensures a human policy-save payload never echoes directory snapshot display
// titles into openclaw.json or group-rules.json.
const buildPolicySaveBodyWithoutSnapshotTitle = ({ mode, trusted, convert, normalizeTopics, dryRun } = {}) => ({
  ...(mode !== undefined ? { mode } : {}),
  ...(trusted !== undefined ? { trusted } : {}),
  ...(convert !== undefined ? { convert } : {}),
  ...(normalizeTopics !== undefined ? { normalizeTopics } : {}),
  ...(dryRun !== undefined ? { dryRun } : {}),
});

module.exports = {
  kSchemaVersion,
  kChannel,
  kDefaultSource,
  kDefaultDeliveryMode,
  kDefaultSelectionScope,
  kMaxSnapshotBytes,
  kMaxJsonDepth,
  kMaxGroups,
  kMaxTopicsPerGroup,
  kMaxTotalTopics,
  kMaxJsonNodes,
  kMaxGrantsPerBotAccount,
  kMaxBotAccountsPerPrincipal,
  kMaxTotalGrantsPerPrincipal,
  kMaxPrincipals,
  kMaxTotalGrantsGlobal,
  kMaxRevokedTombstonesPerPrincipal,
  kMaxBotAccountIdLength,
  kMaxTitleLength,
  kMaxLabelLength,
  kMaxQueryLength,
  kReservedKeys,
  kForbiddenSnapshotKeys,
  kBotStatusLabels,
  kDualLabels,
  DirectorySnapshotError,
  makeRamCacheKey,
  sanitizeDisplayText,
  validateDirectorySnapshot,
  computeMigrationHint,
  createTelegramDirectorySnapshotStore,
  buildPolicySaveBodyWithoutSnapshotTitle,
};
