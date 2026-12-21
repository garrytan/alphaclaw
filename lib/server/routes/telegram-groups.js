const crypto = require("crypto");
const fs = require("fs");
const { OPENCLAW_DIR, kRootDir } = require("../constants");
const { readOpenclawConfigForWrite } = require("../openclaw-config");
const { normalizeAccountId } = require("../utils/channels");
const { isValidChannelAccountId } = require("../agents/shared");
const { logRejectedInput } = require("../utils/input-audit");
const { wrapAsync } = require("../utils/wrap-async");
const { createTelegramGroups, createOpenclawPatchValidator, isValidTelegramGroupId } = require("../telegram-groups");
const { runGroupTest } = require("../telegram-group-test");
const { TelegramGroupsError, sendTelegramGroupsProblem } = require("../telegram-groups-errors");

// Telegram group rules API (GST-1975 PR 1): read the groups, set one group's
// mode, test what a sender would get, and set the people blocked
// everywhere. Signed-in people only: every route is tier "denied" in the
// admin manifest, and the handlers refuse the agent actor again. Failures
// are RFC 9457 problem bodies (telegram-groups-errors.js).
//
// Group names (ALPH-GROUPS-288760 part 1a) are joined onto the list as a
// separate display field after the rules are computed, from memory only.
// They are never merged into a title, a label or a rule, and a failure to
// join them still answers 200 with the rules intact. Looking names up is
// its own humans-only route; the list poll never calls Telegram.
const registerTelegramGroupRoutes = ({
  app,
  telegramApi,
  execFileCmd,
  gatewayEnv,
  telegramGroups = null,
  readGatewayRpc = null,
  mutationLock = null,
  telegramDisplayNames = null,
  listTelegramAccountIds = null,
  log = (line) => console.log(line),
}) => {
  const groups =
    telegramGroups ||
    createTelegramGroups({
      openclawDir: OPENCLAW_DIR,
      rootDir: kRootDir,
      telegramApi,
      validatePatch: typeof execFileCmd === "function" ? createOpenclawPatchValidator({ execFileCmd, gatewayEnv }) : null,
      ...(typeof readGatewayRpc === "function" ? { readGatewayRpc } : {}),
      ...(mutationLock ? { mutationLock } : {}),
    });

  const guard = (req, { groupId = null } = {}) => {
    if (req.alphaclawActor?.type === "agent") throw new TelegramGroupsError("humans_only");
    if (groupId !== null && !isValidTelegramGroupId(groupId)) {
      logRejectedInput({ req, field: "groupId", reason: "invalid_shape", value: groupId });
      throw new TelegramGroupsError("invalid_group_id");
    }
  };
  const accountOf = (req) => {
    const accountId = normalizeAccountId(req.query?.accountId || req.body?.accountId || "");
    if (isValidChannelAccountId(accountId)) return accountId;
    logRejectedInput({ req, field: "accountId", reason: "invalid_shape", value: accountId });
    throw new TelegramGroupsError("invalid_input", "accountId must be a channel account id (lowercase letters, digits and dashes)");
  };
  // The bot accounts this box runs, following OpenClaw's rule for the
  // unnamed default account: every account named in the config, and the
  // default only when no account is named or the default has a token of its
  // own (a top-level botToken or tokenFile, or the default token in the
  // environment). A box whose one bot is a named account is a single-bot box.
  const accountIdsOnThisBox = () => {
    if (typeof listTelegramAccountIds === "function") return listTelegramAccountIds();
    const telegram = readOpenclawConfigForWrite({ fsModule: fs, openclawDir: OPENCLAW_DIR })?.channels?.telegram;
    const named = telegram?.accounts && typeof telegram.accounts === "object" ? Object.keys(telegram.accounts) : [];
    const isSet = (value) => (typeof value === "string" ? value.trim() !== "" : Boolean(value));
    const runsDefault =
      named.length === 0 || isSet(telegram?.botToken) || isSet(telegram?.tokenFile) || telegramDisplayNames?.hasBot?.("default") === true;
    return [...new Set([...(runsDefault ? ["default"] : []), ...named])];
  };
  // A name is looked up only for a group attributed to this bot account: one
  // with a rule in this account's config, or any listed group when the box
  // has a single bot. Otherwise the row stays ID-only.
  const attributedGroupIds = ({ payload, multiAccount }) =>
    (Array.isArray(payload?.groups) ? payload.groups : []).filter((group) => group.inConfig || !multiAccount).map((group) => group.groupId);
  const withDisplayNames = (payload) => {
    const accountId = payload?.accountId || "default";
    const unavailable = { status: "unavailable", title: null };
    if (!Array.isArray(payload?.groups)) return payload;
    try {
      const accounts = accountIdsOnThisBox();
      const multiAccount = accounts.length > 1;
      const names = telegramDisplayNames
        ? telegramDisplayNames.read({ accountId, groupIds: attributedGroupIds({ payload, multiAccount }) })
        : null;
      return {
        ...payload,
        display: {
          status: names ? names.status : "unavailable",
          accountId,
          accounts,
          multiAccount,
          ...(names?.retryAfterSeconds ? { retryAfterSeconds: names.retryAfterSeconds } : {}),
        },
        groups: payload.groups.map((group) => ({
          ...group,
          display: names ? names.names[group.groupId] || { status: "not_attributed", title: null } : unavailable,
        })),
      };
    } catch (error) {
      log("[alphaclaw] telegram names: could not join names onto the groups list (" + String(error?.code || error?.name || "Error") + ")");
      return {
        ...payload,
        display: { status: "unavailable", accountId, accounts: [accountId], multiAccount: false },
        groups: payload.groups.map((group) => ({ ...group, display: unavailable })),
      };
    }
  };
  // Every handler answers its own failures as a problem body.
  const answer = async (res, fn) => {
    try {
      await fn();
    } catch (error) {
      sendTelegramGroupsProblem(res, error);
    }
  };

  app.get(
    "/api/telegram/groups",
    wrapAsync(async (req, res) => answer(res, async () => {
      guard(req);
      const accountId = accountOf(req);
      const payload =
        typeof groups.listWithActivation === "function"
          ? await groups.listWithActivation({ accountId })
          : groups.list({ accountId });
      res.set("Cache-Control", "private, no-store");
      res.json({ ok: true, ...withDisplayNames(payload) });
    })),
  );

  // Read-only: asks Telegram for the names of groups already listed for this
  // bot account. The browser may narrow the set with groupIds but can never
  // add an ID the server does not list. Nothing is written anywhere. A name
  // that cannot be looked up is not a failed request: the answer is 200 with
  // an outcome for the bot and a status per group, and the rules are intact.
  app.post(
    "/api/telegram/groups/names/refresh",
    wrapAsync(async (req, res) => answer(res, async () => {
      guard(req);
      const accountId = accountOf(req);
      res.set("Cache-Control", "private, no-store");
      const payload = groups.list({ accountId });
      if (!payload.configured) throw new TelegramGroupsError("telegram_not_configured");
      if (!telegramDisplayNames) {
        res.json({ ok: true, accountId, outcome: "unavailable", results: [], remaining: 0 });
        return;
      }
      const asked = Array.isArray(req.body?.groupIds) ? new Set(req.body.groupIds.map(String)) : null;
      const multiAccount = accountIdsOnThisBox().length > 1;
      const attributed = new Set(attributedGroupIds({ payload, multiAccount }));
      const listed = payload.groups.map((group) => group.groupId).filter((groupId) => !asked || asked.has(groupId));
      let outcome = null;
      try {
        outcome = await telegramDisplayNames.refresh({
          accountId,
          groupIds: listed.filter((groupId) => attributed.has(groupId)),
          manual: req.body?.manual === true,
        });
      } catch (error) {
        const errorId = crypto.randomBytes(4).toString("hex");
        log("[alphaclaw] telegram names: refresh failed ref=" + errorId + " (" + String(error?.code || error?.name || "Error") + ")");
        throw new TelegramGroupsError("internal_error", "The name lookup failed unexpectedly. Reference " + errorId + " matches one line in the server log. Group rules are not affected.", { extra: { errorId } });
      }
      res.json({
        ok: true,
        accountId,
        outcome: outcome.outcome,
        results: [
          ...outcome.results,
          ...listed.filter((groupId) => !attributed.has(groupId)).map((groupId) => ({ groupId, status: "not_attributed" })),
        ],
        remaining: outcome.remaining,
        ...(outcome.retryAfterSeconds ? { retryAfterSeconds: outcome.retryAfterSeconds } : {}),
      });
    })),
  );

  app.put(
    "/api/telegram/groups/:groupId/policy",
    wrapAsync(async (req, res) => answer(res, async () => {
      const groupId = String(req.params.groupId || "");
      guard(req, { groupId });
      const body = req.body && typeof req.body === "object" ? req.body : {};
      const result = await groups.setPolicy({
        accountId: accountOf(req),
        groupId,
        body,
        ifMatch: req.get("if-match") || "",
        dryRun: body.dryRun === true,
      });
      if (result.revision) res.set("ETag", '"' + result.revision + '"');
      res.json({ ok: true, ...result });
    })),
  );

  app.post(
    "/api/telegram/groups/:groupId/test",
    wrapAsync(async (req, res) => answer(res, async () => {
      const groupId = String(req.params.groupId || "");
      guard(req, { groupId });
      const cfg = readOpenclawConfigForWrite({ fsModule: fs, openclawDir: OPENCLAW_DIR });
      const result = await runGroupTest({
        cfg,
        state: groups.readState(),
        accountId: accountOf(req),
        groupId,
        senderIds: Array.isArray(req.body?.senderIds) ? req.body.senderIds.map(String) : [],
      });
      res.json({ ok: true, ...result });
    })),
  );

  app.put(
    "/api/telegram/blocked-senders",
    wrapAsync(async (req, res) => answer(res, async () => {
      guard(req);
      const result = await (mutationLock
        ? mutationLock.runExclusive(() =>
            groups.setBlockedSenders({ senders: req.body?.senders, ifMatch: req.get("if-match") || "" }),
          )
        : groups.setBlockedSenders({ senders: req.body?.senders, ifMatch: req.get("if-match") || "" }));
      res.set("ETag", '"' + result.revision + '"');
      res.json({ ok: true, ...result });
    })),
  );

  return groups;
};

module.exports = { registerTelegramGroupRoutes };
