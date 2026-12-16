const fs = require("fs");
const path = require("path");
const { pathToFileURL } = require("url");

const kPluginId = "voice-tone-shadow";
const kMarker = "[voice-tone-shadow]";
const kHookEvent = "message:preprocessed";
const kHookName = "voice-tone-shadow-preprocessed";
const kExpectedMimeType = "audio/ogg";
const kMaxAudioBytes = 25 * 1024 * 1024;
const kDefaultTimeoutMs = 15 * 1000;
const kMaxDedupEntries = 256;
const kDedupTtlMs = 10 * 60 * 1000;
const kTelegramGroupSessionPattern = /(?:^|:)telegram:(?:[^:]+:)?group:/i;
const kGroupLikeTargetPattern = /(?:^|:)(?:group|channel)(?::|$)|(?:^|:)-\d{5,20}(?::|$)/i;
const kTelegramDirectPeerPattern = /^(?:telegram:|tg:)?(?:direct:)?(\d{1,20})(?::topic:\d+)?$/i;
const kTelegramUserIdPattern = /^(?:telegram:|tg:)?(\d{1,20})$/i;
const kSafeCodePattern = /[^A-Za-z0-9_-]/g;

const trimString = (value) => (typeof value === "string" ? value.trim() : "");

const parseTelegramUserId = (value) => {
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) {
    return String(value);
  }
  const text = trimString(value);
  if (!text) return "";
  const match = kTelegramUserIdPattern.exec(text);
  return match ? match[1] : "";
};

const parseTelegramDirectPeerId = (value) => {
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) {
    return String(value);
  }
  const text = trimString(value);
  if (!text) return "";
  const match = kTelegramDirectPeerPattern.exec(text);
  return match ? match[1] : "";
};

const isGroupLikeTarget = (value) => {
  if (typeof value === "number") return Number.isFinite(value) && value < 0;
  const text = trimString(value);
  if (!text) return false;
  return kGroupLikeTargetPattern.test(text);
};

const normalizeMimeType = (value) => {
  const text = trimString(value).toLowerCase();
  if (!text) return "";
  const semi = text.indexOf(";");
  return (semi >= 0 ? text.slice(0, semi) : text).trim();
};

const sanitizeReasonCode = (error, fallback = "shadow_error") => {
  const raw = trimString(error?.code) || trimString(error?.name) || fallback;
  const cleaned = raw.replace(kSafeCodePattern, "").slice(0, 32);
  return cleaned || fallback;
};

const resolveTelegramOwners = (cfg, accountId) => {
  const extractIds = (values) =>
    (Array.isArray(values) ? values : []).map(parseTelegramUserId).filter(Boolean);

  const fromCommands = extractIds(cfg?.commands?.ownerAllowFrom);
  if (fromCommands.length > 0) {
    return new Set(fromCommands);
  }

  const telegram = cfg?.channels?.telegram;
  if (!telegram || typeof telegram !== "object") {
    return new Set();
  }

  const normalizedAccountId = trimString(accountId);
  const accounts = telegram.accounts && typeof telegram.accounts === "object" ? telegram.accounts : null;
  if (normalizedAccountId && normalizedAccountId !== "default") {
    const accountEntry = accounts && Object.prototype.hasOwnProperty.call(accounts, normalizedAccountId)
      ? accounts[normalizedAccountId]
      : null;
    if (accountEntry && typeof accountEntry === "object" && Array.isArray(accountEntry.allowFrom)) {
      return new Set(extractIds(accountEntry.allowFrom));
    }
    if (accountEntry && typeof accountEntry === "object") {
      return new Set(extractIds(telegram.allowFrom));
    }
    return new Set();
  }

  const defaultAccount = accounts && Object.prototype.hasOwnProperty.call(accounts, "default")
    ? accounts.default
    : null;
  return new Set([
    ...extractIds(defaultAccount?.allowFrom),
    ...extractIds(telegram.allowFrom),
  ]);
};

const selectDirectVoiceFact = (media, currentMessageId) => {
  if (!Array.isArray(media) || media.length === 0 || !currentMessageId) {
    return null;
  }
  const matches = [];
  for (const fact of media) {
    if (!fact || typeof fact !== "object") continue;
    if (fact.kind !== undefined && fact.kind !== "audio") continue;
    if (fact.source !== undefined) continue;
    if (typeof fact.messageId !== "string" || fact.messageId.trim() !== currentMessageId) continue;
    if (fact.transcribed !== true) continue;
    if (fact.url !== undefined) continue;
    if (normalizeMimeType(fact.contentType) !== kExpectedMimeType) continue;
    const mediaPath = trimString(fact.path);
    if (!mediaPath || !path.isAbsolute(mediaPath)) continue;
    matches.push({
      mediaPath,
      mediaMessageId: fact.messageId.trim(),
      mimeType: kExpectedMimeType,
    });
  }
  return matches.length === 1 ? matches[0] : null;
};

const resolveWorkspaceDir = ({ pluginConfig, ctxPluginConfig, cfg }) => {
  const candidates = [
    pluginConfig?.workspaceDir,
    ctxPluginConfig?.workspaceDir,
    cfg?.agents?.defaults?.workspace,
  ];
  for (const candidate of candidates) {
    const dir = trimString(candidate);
    if (dir && path.isAbsolute(dir)) {
      return dir;
    }
  }
  return "";
};

const evaluatePreprocessedEvent = (event, { apiConfig = null, pluginConfig = null } = {}) => {
  if (!event || typeof event !== "object") {
    return { ok: false, reason: "invalid_event" };
  }
  if (event.type !== "message" || event.action !== "preprocessed") {
    return { ok: false, reason: "not_preprocessed" };
  }
  const ctx = event.context;
  if (!ctx || typeof ctx !== "object") {
    return { ok: false, reason: "missing_context" };
  }

  const channelId = trimString(ctx.channelId).toLowerCase();
  if (channelId !== "telegram") {
    return { ok: false, reason: "non_telegram" };
  }

  if (ctx.isGroup !== false) {
    return { ok: false, reason: "group_or_unknown_chat" };
  }
  if (trimString(ctx.groupId)) {
    return { ok: false, reason: "group_or_unknown_chat" };
  }
  const sessionKey = trimString(event.sessionKey);
  if (sessionKey && kTelegramGroupSessionPattern.test(sessionKey)) {
    return { ok: false, reason: "group_or_unknown_chat" };
  }
  if (isGroupLikeTarget(ctx.conversationId) || isGroupLikeTarget(ctx.from)) {
    return { ok: false, reason: "group_or_unknown_chat" };
  }

  if (ctx.sourceModality !== "voice") {
    return { ok: false, reason: "not_direct_voice" };
  }

  if (ctx.isForwarded !== false) {
    return { ok: false, reason: "forwarded_or_unknown" };
  }

  const senderId = parseTelegramUserId(ctx.senderId);
  if (!senderId) {
    return { ok: false, reason: "missing_sender" };
  }

  const rawFrom = trimString(ctx.from);
  const rawConversationId = trimString(ctx.conversationId);
  if (!rawFrom && !rawConversationId) {
    return { ok: false, reason: "peer_mismatch" };
  }
  if (rawFrom) {
    const fromPeerId = parseTelegramDirectPeerId(rawFrom);
    if (!fromPeerId || fromPeerId !== senderId) {
      return { ok: false, reason: "peer_mismatch" };
    }
  }
  if (rawConversationId) {
    const conversationPeerId = parseTelegramDirectPeerId(rawConversationId);
    if (!conversationPeerId || conversationPeerId !== senderId) {
      return { ok: false, reason: "peer_mismatch" };
    }
  }

  const cfg = ctx.cfg && typeof ctx.cfg === "object" ? ctx.cfg : apiConfig;
  const owners = resolveTelegramOwners(cfg, ctx.accountId);
  if (owners.size === 0 || !owners.has(senderId)) {
    return { ok: false, reason: "not_owner" };
  }

  const currentMessageId = trimString(ctx.messageId);
  if (!currentMessageId) {
    return { ok: false, reason: "missing_message_id" };
  }

  if (ctx.mediaStagingPending === true) {
    return { ok: false, reason: "media_staging_pending" };
  }

  const selected = selectDirectVoiceFact(ctx.media, currentMessageId);
  if (!selected) {
    return { ok: false, reason: "no_matching_voice_fact" };
  }

  const workspaceDir = resolveWorkspaceDir({
    pluginConfig,
    ctxPluginConfig: ctx.pluginConfig,
    cfg,
  });
  if (!workspaceDir) {
    return { ok: false, reason: "missing_workspace" };
  }

  const scopeKey = sessionKey || trimString(ctx.conversationId) || senderId;
  return {
    ok: true,
    currentMessageId,
    mediaMessageId: selected.mediaMessageId,
    mediaPath: selected.mediaPath,
    mimeType: selected.mimeType,
    workspaceDir,
    dedupKey: scopeKey + "\u0000" + currentMessageId,
  };
};

const defaultReadAudioBuffer = async (mediaPath, maxBytes) => {
  const stat = await fs.promises.stat(mediaPath);
  if (!stat.isFile() || stat.size <= 0 || stat.size > maxBytes) {
    return null;
  }
  const buffer = await fs.promises.readFile(mediaPath);
  if (!Buffer.isBuffer(buffer) || buffer.length === 0 || buffer.length > maxBytes) {
    return null;
  }
  return buffer;
};

const resolveContainedModulePath = async (workspaceDir) => {
  const candidate = path.resolve(workspaceDir, "lib", "voice-tone.mjs");
  const realWorkspace = await fs.promises.realpath(workspaceDir);
  const realModule = await fs.promises.realpath(candidate);
  const expectedPrefix = realWorkspace.endsWith(path.sep)
    ? realWorkspace
    : realWorkspace + path.sep;
  if (!realModule.startsWith(expectedPrefix)) {
    const err = new Error("workspace module escapes workspace root");
    err.code = "MODULE_OUTSIDE_WORKSPACE";
    throw err;
  }
  const stat = await fs.promises.stat(realModule);
  if (!stat.isFile()) {
    const err = new Error("workspace module is not a regular file");
    err.code = "MODULE_NOT_FILE";
    throw err;
  }
  return realModule;
};

const defaultImportModule = async (modulePath) => import(pathToFileURL(modulePath).href);

const runWithTimeout = (fn, timeoutMs) =>
  new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      const err = new Error("shadowTone timed out");
      err.code = "TIMEOUT";
      reject(err);
    }, timeoutMs);
    if (typeof timer.unref === "function") timer.unref();

    Promise.resolve()
      .then(fn)
      .then(
        () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve();
        },
        (error) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          reject(error);
        },
      );
  });

const createVoiceToneShadowPlugin = ({
  readAudioBuffer = defaultReadAudioBuffer,
  loadModule = null,
  maxAudioBytes = kMaxAudioBytes,
  timeoutMs = kDefaultTimeoutMs,
  dedupTtlMs = kDedupTtlMs,
  now = () => Date.now(),
} = {}) => ({
  id: kPluginId,
  register(api) {
    const logger = api?.logger;
    if (typeof api?.registerHook !== "function") {
      logger?.warn?.(kMarker + " registerHook unavailable; shadow observer inactive");
      return;
    }

    const seenMessages = new Map();
    const warnedMissingWorkspaces = new Set();

    const pruneSeen = (atMs) => {
      for (const [key, ts] of seenMessages) {
        if (atMs - ts >= dedupTtlMs) seenMessages.delete(key);
      }
      while (seenMessages.size >= kMaxDedupEntries) {
        const oldestKey = seenMessages.keys().next().value;
        if (oldestKey === undefined) break;
        seenMessages.delete(oldestKey);
      }
    };

    const claimDedup = (dedupKey) => {
      const atMs = now();
      pruneSeen(atMs);
      const previous = seenMessages.get(dedupKey);
      if (previous !== undefined && atMs - previous < dedupTtlMs) {
        return false;
      }
      seenMessages.set(dedupKey, atMs);
      return true;
    };

    const currentConfig = () => {
      try {
        return api?.runtime?.config?.current?.() || api?.config || {};
      } catch {
        return api?.config || {};
      }
    };

    const resolveShadowToneFn = async (workspaceDir) => {
      if (typeof loadModule === "function") {
        const mod = await loadModule(path.resolve(workspaceDir, "lib", "voice-tone.mjs"));
        return typeof mod?.shadowTone === "function" ? mod.shadowTone : null;
      }
      const realModulePath = await resolveContainedModulePath(workspaceDir);
      const mod = await defaultImportModule(realModulePath);
      return typeof mod?.shadowTone === "function" ? mod.shadowTone : null;
    };

    const handlePreprocessed = async (event) => {
      try {
        const verdict = evaluatePreprocessedEvent(event, {
          apiConfig: currentConfig(),
          pluginConfig: api?.pluginConfig || null,
        });
        if (!verdict.ok) return;
        if (!claimDedup(verdict.dedupKey)) return;

        let shadowTone;
        try {
          shadowTone = await resolveShadowToneFn(verdict.workspaceDir);
        } catch (error) {
          if (error?.code === "ENOENT") {
            if (!warnedMissingWorkspaces.has(verdict.workspaceDir)) {
              warnedMissingWorkspaces.add(verdict.workspaceDir);
              logger?.info?.(kMarker + " workspace lib/voice-tone.mjs not present; shadow observer idle");
            }
            return;
          }
          logger?.warn?.(kMarker + " module load skipped code=" + sanitizeReasonCode(error, "module_error"));
          return;
        }
        if (typeof shadowTone !== "function") {
          logger?.warn?.(kMarker + " workspace module missing shadowTone export");
          return;
        }

        let audio;
        try {
          audio = await readAudioBuffer(verdict.mediaPath, maxAudioBytes);
        } catch (error) {
          logger?.warn?.(kMarker + " audio read skipped code=" + sanitizeReasonCode(error, "audio_error"));
          return;
        }
        if (!Buffer.isBuffer(audio) || audio.length === 0) return;

        try {
          await runWithTimeout(
            () =>
              shadowTone({
                ownerVerified: true,
                directVoice: true,
                currentMessageId: verdict.currentMessageId,
                mediaMessageId: verdict.mediaMessageId,
                audio,
                mimeType: verdict.mimeType,
              }),
            timeoutMs,
          );
        } catch (error) {
          logger?.warn?.(kMarker + " shadowTone failed code=" + sanitizeReasonCode(error, "shadow_error"));
        }
      } catch (error) {
        logger?.warn?.(kMarker + " unexpected shadow hook error code=" + sanitizeReasonCode(error, "hook_error"));
      }
    };

    api.registerHook(kHookEvent, handlePreprocessed, {
      name: kHookName,
      description: "Shadow-only Telegram owner direct voice-note tone observer",
    });
    logger?.info?.(kMarker + " active: shadow-only observer on message:preprocessed");
  },
});

const plugin = createVoiceToneShadowPlugin();
module.exports = plugin;
module.exports.default = plugin;
module.exports.createVoiceToneShadowPlugin = createVoiceToneShadowPlugin;
module.exports.evaluatePreprocessedEvent = evaluatePreprocessedEvent;
module.exports.selectDirectVoiceFact = selectDirectVoiceFact;
module.exports.resolveTelegramOwners = resolveTelegramOwners;
module.exports.normalizeMimeType = normalizeMimeType;
module.exports.parseTelegramUserId = parseTelegramUserId;
module.exports.kVoiceToneShadowPluginId = kPluginId;
module.exports.kVoiceToneShadowHookEvent = kHookEvent;
module.exports.kVoiceToneShadowHookName = kHookName;
module.exports.kMaxAudioBytes = kMaxAudioBytes;
module.exports.kDefaultTimeoutMs = kDefaultTimeoutMs;
