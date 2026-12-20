// Human-admin-only API routes for Stage 1 synthetic Telegram directory
// evaluation (GHOME-DIRECTORY-289045 PR-A0 + PR-A1).
//
// Security & privacy invariants:
// - Humans-only (requireAuth + requireAdmin + humansOnly + tier: "denied" in
//   admin-manifest/domains/telegram-directory.js). AI agents always receive 403.
// - Per-principal RAM isolation: Team Mode admins (member:<memberId>) and
//   legacy owners (legacy) have strictly isolated RAM buckets; logout purges
//   the ended principal's RAM snapshots via authSessionEvents (kLogoutEvent).
// - Cache-Control: private, no-store on EVERY response (all name-bearing and
//   error responses).
// - Strictly RAM-only (no disk writes, no network calls, no OpenClaw mutation).

const { normalizeAccountId } = require("../utils/channels");
const { isValidChannelAccountId } = require("../agents/shared");
const { logRejectedInput } = require("../utils/input-audit");
const { wrapAsync } = require("../utils/wrap-async");
const { kLogoutEvent, isSocketEndedByLogout } = require("../logout-sockets");
const { parseTelegramDeepLink } = require("../telegram-deep-link");
const {
  kMaxBotAccountIdLength,
  DirectorySnapshotError,
  createTelegramDirectorySnapshotStore,
} = require("../telegram-directory-snapshot");

const kHumansOnlyBody = Object.freeze({
  ok: false,
  code: "telegram_directory_humans_only",
  error: "Only a signed-in human admin can use Telegram directory routes.",
  sideEffects: "none",
});

const kNoStoreValue = "private, no-store";
const kAllowedDeleteBodyKeys = new Set([
  "accountId",
  "directoryAccountId",
  "grantId",
  "allAccounts",
]);
const kReservedBodyKeys = new Set(["__proto__", "constructor", "prototype"]);

const setNoStore = (res) => {
  res.set("Cache-Control", kNoStoreValue);
};

const defaultRequireAuth = (req, res) => {
  setNoStore(res);
  return res.status(401).json({
    ok: false,
    code: "unauthorized",
    error: "Authentication required",
    sideEffects: "none",
  });
};

const defaultRequireAdmin = (req, res) => {
  setNoStore(res);
  return res.status(403).json({
    ok: false,
    code: "admin_required",
    error: "Admin access required",
    sideEffects: "none",
  });
};

const readSingleQueryString = (value, fieldName) => {
  if (value === undefined) return undefined;
  if (typeof value !== "string") {
    throw new DirectorySnapshotError("invalid_input", `${fieldName} must be a string`);
  }
  return value;
};

const parseQueryBoolean = (raw, { name, defaultValue }) => {
  const str = readSingleQueryString(raw, name);
  if (str === undefined || str === "") return defaultValue;
  if (str === "true") return true;
  if (str === "false") return false;
  throw new DirectorySnapshotError("invalid_input", `${name} must be "true" or "false"`);
};

const resolveBotAccountId = (req, { allowBodyAccountId = false } = {}) => {
  const queryAccount = readSingleQueryString(req.query?.accountId, "accountId");
  const bodyAccount = allowBodyAccountId
    ? readSingleQueryString(req.body?.accountId, "accountId")
    : undefined;
  const raw =
    queryAccount !== undefined && queryAccount !== ""
      ? queryAccount
      : bodyAccount !== undefined && bodyAccount !== ""
        ? bodyAccount
        : "";
  const accountId = normalizeAccountId(raw);
  if (accountId.length <= kMaxBotAccountIdLength && isValidChannelAccountId(accountId)) {
    return accountId;
  }
  logRejectedInput({ req, field: "accountId", reason: "invalid_shape", value: accountId });
  throw new DirectorySnapshotError(
    "invalid_bot_account_id",
    "accountId must be a channel account id (lowercase letters, digits, and dashes)",
  );
};

const resolvePrincipalKeyFromIdentity = (identity) => {
  if (!identity || identity.role !== "admin") return null;
  if (identity.kind === "member") {
    const memberId = typeof identity.memberId === "string" ? identity.memberId.trim() : "";
    return memberId ? `member:${memberId}` : null;
  }
  if (identity.kind === "legacy") {
    return "legacy";
  }
  return null;
};

const resolveStrictOptionalFilter = (queryVal, bodyVal, fieldName) => {
  const q = readSingleQueryString(queryVal, fieldName);
  const b = readSingleQueryString(bodyVal, fieldName);
  if (q !== undefined) {
    if (q === "") {
      throw new DirectorySnapshotError("invalid_field", `${fieldName} must be a non-empty identifier`);
    }
    return q;
  }
  if (b !== undefined) {
    if (b === "") {
      throw new DirectorySnapshotError("invalid_field", `${fieldName} must be a non-empty identifier`);
    }
    return b;
  }
  return null;
};

const sendDirectoryError = (res, error) => {
  setNoStore(res);
  if (error instanceof DirectorySnapshotError) {
    return res.status(error.status).json({
      ok: false,
      code: error.code,
      error: error.message,
      sideEffects: "none",
    });
  }
  return res.status(500).json({
    ok: false,
    code: "internal_error",
    error: "Telegram directory operation failed",
    sideEffects: "none",
  });
};

const registerTelegramDirectoryRoutes = ({
  app,
  requireAuth = defaultRequireAuth,
  requireAdmin = defaultRequireAdmin,
  telegramGroups = null,
  directoryStore = null,
  authSessionEvents = null,
}) => {
  const store = directoryStore || createTelegramDirectorySnapshotStore();

  const onLogout = (event) => {
    store.purgePrincipals((principalKey) => {
      const memberId = principalKey.startsWith("member:")
        ? principalKey.slice("member:".length)
        : null;
      return isSocketEndedByLogout(event, memberId);
    });
  };
  authSessionEvents?.on?.(kLogoutEvent, onLogout);

  app.use("/api/telegram/directory", (req, res, next) => {
    setNoStore(res);
    return next();
  });

  const humansOnly = (req, res, next) => {
    setNoStore(res);
    if (req.alphaclawActor?.type === "agent") {
      return res.status(403).json(kHumansOnlyBody);
    }
    const principalKey = resolvePrincipalKeyFromIdentity(req.alphaclawIdentity);
    if (!principalKey) {
      return res.status(403).json(kHumansOnlyBody);
    }
    req.telegramDirectoryPrincipalKey = principalKey;
    return next();
  };

  app.post(
    "/api/telegram/directory/parse-link",
    requireAuth,
    requireAdmin,
    humansOnly,
    wrapAsync(async (req, res) => {
      setNoStore(res);
      try {
        const body = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : null;
        if (!body) {
          throw new DirectorySnapshotError("invalid_input", "Request body must be a JSON object");
        }
        for (const key of Object.getOwnPropertyNames(body)) {
          if (key !== "url" && key !== "link") {
            throw new DirectorySnapshotError("invalid_input", `Unexpected field "${key}"`);
          }
        }
        const rawUrl = body.url !== undefined ? body.url : body.link;
        if (typeof rawUrl !== "string") {
          throw new DirectorySnapshotError("invalid_input", "url must be a string");
        }
        const parsed = parseTelegramDeepLink(rawUrl);
        res.json({
          ok: true,
          displayOnly: true,
          messagingAuthorityAcquired: false,
          parsed,
        });
      } catch (error) {
        sendDirectoryError(res, error);
      }
    }),
  );

  app.post(
    "/api/telegram/directory/snapshot",
    requireAuth,
    requireAdmin,
    humansOnly,
    wrapAsync(async (req, res) => {
      setNoStore(res);
      try {
        if (!req.body || typeof req.body !== "object" || Array.isArray(req.body)) {
          throw new DirectorySnapshotError("invalid_input", "Request body must be a JSON object");
        }
        const isEnvelope = Object.prototype.hasOwnProperty.call(req.body, "snapshot");
        if (isEnvelope) {
          for (const key of Object.getOwnPropertyNames(req.body)) {
            if (key !== "snapshot" && key !== "accountId") {
              throw new DirectorySnapshotError("unexpected_field", `Unexpected envelope field "${key}"`, 422);
            }
          }
        }
        const botAccountId = resolveBotAccountId(req, { allowBodyAccountId: isEnvelope });
        const snapshot = isEnvelope ? req.body.snapshot : req.body;
        const result = store.importSnapshot({
          principalKey: req.telegramDirectoryPrincipalKey,
          botAccountId,
          snapshot,
        });
        res.json({ ok: true, ...result });
      } catch (error) {
        sendDirectoryError(res, error);
      }
    }),
  );

  app.get(
    "/api/telegram/directory/snapshot",
    requireAuth,
    requireAdmin,
    humansOnly,
    wrapAsync(async (req, res) => {
      setNoStore(res);
      try {
        const botAccountId = resolveBotAccountId(req, { allowBodyAccountId: false });
        const directoryAccountId = readSingleQueryString(req.query?.directoryAccountId, "directoryAccountId") || null;
        const grantId = readSingleQueryString(req.query?.grantId, "grantId") || null;
        const chatId = readSingleQueryString(req.query?.chatId, "chatId") || null;
        const folder = readSingleQueryString(req.query?.folder, "folder") || "all";
        const kind = readSingleQueryString(req.query?.kind, "kind") || "all";
        const query = readSingleQueryString(req.query?.q, "q") ?? "";
        const includeDeactivated = parseQueryBoolean(req.query?.includeDeactivated, {
          name: "includeDeactivated",
          defaultValue: true,
        });
        const includeTopics = parseQueryBoolean(req.query?.includeTopics, {
          name: "includeTopics",
          defaultValue: true,
        });

        let botConfigured = false;
        let botConfigStatus = "not_configured";
        let botListedGroups = [];
        if (telegramGroups && typeof telegramGroups.list === "function") {
          try {
            const listed = telegramGroups.list({ accountId: botAccountId });
            botConfigured = Boolean(listed?.configured);
            botConfigStatus = botConfigured ? "configured" : "not_configured";
            botListedGroups = Array.isArray(listed?.groups) ? listed.groups : [];
          } catch {
            // Never fabricate "not configured" when openclaw.json or group-rules.json
            // throws unreadable/corrupt errors; surface unreadable status honestly.
            botConfigured = null;
            botConfigStatus = "unreadable";
            botListedGroups = [];
          }
        }

        const payload = store.listGroups({
          principalKey: req.telegramDirectoryPrincipalKey,
          botAccountId,
          botConfigured,
          botConfigStatus,
          botListedGroups,
          directoryAccountId,
          grantId,
          chatId,
          folder,
          kind,
          includeDeactivated,
          includeTopics,
          query,
        });
        res.json({ ok: true, ...payload });
      } catch (error) {
        sendDirectoryError(res, error);
      }
    }),
  );

  app.delete(
    "/api/telegram/directory/snapshot",
    requireAuth,
    requireAdmin,
    humansOnly,
    wrapAsync(async (req, res) => {
      setNoStore(res);
      try {
        let deleteBody = null;
        if (req.body !== undefined && req.body !== null) {
          if (typeof req.body !== "object" || Array.isArray(req.body)) {
            throw new DirectorySnapshotError("invalid_input", "Request body must be a JSON object");
          }
          for (const key of Object.getOwnPropertyNames(req.body)) {
            if (kReservedBodyKeys.has(key)) {
              throw new DirectorySnapshotError("reserved_key", `Forbidden reserved key "${key}"`, 400);
            }
            if (!kAllowedDeleteBodyKeys.has(key)) {
              throw new DirectorySnapshotError(
                "unexpected_field",
                `Unexpected field "${key}"`,
                422,
              );
            }
          }
          deleteBody = req.body;
        }
        const botAccountId = resolveBotAccountId(req, { allowBodyAccountId: true });
        const directoryAccountId = resolveStrictOptionalFilter(
          req.query?.directoryAccountId,
          deleteBody?.directoryAccountId,
          "directoryAccountId",
        );
        const grantId = resolveStrictOptionalFilter(
          req.query?.grantId,
          deleteBody?.grantId,
          "grantId",
        );
        let allBotAccounts = false;
        if (req.query?.allAccounts !== undefined) {
          allBotAccounts = parseQueryBoolean(req.query.allAccounts, {
            name: "allAccounts",
            defaultValue: false,
          });
        } else if (deleteBody && deleteBody.allAccounts !== undefined) {
          if (typeof deleteBody.allAccounts !== "boolean") {
            throw new DirectorySnapshotError("invalid_input", "allAccounts must be a boolean");
          }
          allBotAccounts = deleteBody.allAccounts;
        }

        const result = store.disconnect({
          principalKey: req.telegramDirectoryPrincipalKey,
          botAccountId,
          directoryAccountId,
          grantId,
          allBotAccounts,
        });
        res.json({ ok: true, ...result });
      } catch (error) {
        sendDirectoryError(res, error);
      }
    }),
  );

  return store;
};

module.exports = {
  registerTelegramDirectoryRoutes,
  kHumansOnlyBody,
};
