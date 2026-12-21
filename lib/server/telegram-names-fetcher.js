// The read-only Telegram fetcher behind group display names
// (ALPH-GROUPS-288760 part 1a). It is built here, outside the names code,
// from the bot the gateway uses for one account, and handed in. It is not
// the shared client in telegram-api.js and has no method that sends, leaves
// or edits.
const kNamesFacadeMethods = Object.freeze(["getChat", "getChatMember", "getMe"]);
const kTelegramApiBase = "https://api.telegram.org";
const kDefaultCallTimeoutMs = 5000;
const kBotIdFromToken = /^(\d{5,15}):/;

class TelegramNamesError extends Error {
  constructor(kind, { retryAfterSeconds = null, migrateToChatId = null } = {}) {
    // The message is the kind only: never Telegram's own description, a URL
    // or a token, so nothing upstream can reach a response or a log line.
    super("telegram names lookup: " + kind);
    this.name = "TelegramNamesError";
    this.kind = kind;
    this.retryAfterSeconds = retryAfterSeconds;
    this.migrateToChatId = migrateToChatId;
  }
}

// A read-only Telegram fetcher with its own per-call timeout. It is frozen
// with exactly getChat, getChatMember and getMe. Failures are thrown as
// TelegramNamesError carrying a kind and, where Telegram sent them, the
// retry_after seconds and the migrate_to_chat_id; never the token or
// Telegram's description.
const createReadOnlyTelegramFetcher = ({
  getToken,
  fetchImpl = (...args) => globalThis.fetch(...args),
  apiBase = kTelegramApiBase,
  timeoutMs = kDefaultCallTimeoutMs,
} = {}) => {
  const call = async (method, params = {}) => {
    const token = String((typeof getToken === "function" ? getToken() : "") || "").trim();
    if (!token) throw new TelegramNamesError("no_token");
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let response = null;
    let data = null;
    try {
      response = await fetchImpl(apiBase + "/bot" + token + "/" + method, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(params),
        signal: controller.signal,
      });
      try {
        data = await response.json();
      } catch {
        data = null;
      }
    } catch {
      throw new TelegramNamesError(controller.signal.aborted ? "timeout" : "network");
    } finally {
      clearTimeout(timer);
    }
    if (data && data.ok === true && data.result && typeof data.result === "object") return data.result;
    const status = Number(data?.error_code) || Number(response?.status) || 0;
    const parameters = data?.parameters && typeof data.parameters === "object" ? data.parameters : {};
    const retryAfter = Number(parameters.retry_after);
    const retryAfterSeconds = Number.isFinite(retryAfter) && retryAfter > 0 ? Math.ceil(retryAfter) : null;
    const migrateTo = parameters.migrate_to_chat_id;
    const migrateToChatId = typeof migrateTo === "number" || typeof migrateTo === "string" ? String(migrateTo) : null;
    if (status === 429) throw new TelegramNamesError("rate_limited", { retryAfterSeconds: retryAfterSeconds || 1 });
    if (status === 401 || status === 404) throw new TelegramNamesError("token_rejected");
    if (status === 400 && migrateToChatId) throw new TelegramNamesError("chat_upgraded", { migrateToChatId });
    if (status === 400) throw new TelegramNamesError("chat_not_found");
    if (status === 403) throw new TelegramNamesError("bot_not_member");
    throw new TelegramNamesError("upstream");
  };
  return Object.freeze({
    getChat: (chatId) => call("getChat", { chat_id: chatId }),
    getChatMember: (chatId, userId) => call("getChatMember", { chat_id: chatId, user_id: userId }),
    getMe: () => call("getMe"),
  });
};

// Answers { fetcher, botId } for the bot the gateway uses for an account, or
// null when that account has no usable token on this box. The token is
// resolved the strict way (the account's own botToken in openclaw.json, then
// its own env var; only the default account uses the default token), so a
// second account is never looked up with another bot. botId is the public
// bot user ID that leads every bot token; the token itself stays in here.
const createNamesFetcherResolver = ({
  getDefaultToken,
  readConfig = () => null,
  env = process.env,
  resolveStrict = (...args) => require("./routes/telegram").resolveStrictAccountTelegramApi(...args),
  fetchImpl,
  timeoutMs,
} = {}) => (accountId) => {
  const holder = resolveStrict(accountId, { getToken: getDefaultToken }, { readConfig, env, createApi: (getToken) => ({ getToken }) });
  if (!holder || typeof holder.getToken !== "function") return null;
  const botId = kBotIdFromToken.exec(String(holder.getToken() || "").trim())?.[1] || "";
  if (!botId) return null;
  return {
    botId,
    fetcher: createReadOnlyTelegramFetcher({
      getToken: holder.getToken,
      ...(fetchImpl ? { fetchImpl } : {}),
      ...(timeoutMs ? { timeoutMs } : {}),
    }),
  };
};

module.exports = {
  kNamesFacadeMethods,
  TelegramNamesError,
  createReadOnlyTelegramFetcher,
  createNamesFetcherResolver,
};
