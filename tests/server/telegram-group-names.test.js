const fs = require("fs");
const os = require("os");
const path = require("path");
const express = require("express");
const request = require("supertest");

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "alphaclaw-telegram-names-"));
process.env.ALPHACLAW_ROOT_DIR = tmpRoot;

const { OPENCLAW_DIR, kRootDir } = require("../../lib/server/constants");
const { createTelegramGroups, readState, resolveStatePaths } = require("../../lib/server/telegram-groups");
const { registerTelegramGroupRoutes } = require("../../lib/server/routes/telegram-groups");
const { createTelegramDisplayNames, sanitizeDisplayName, kMaxNameGraphemes } = require("../../lib/server/telegram-display-names");
const {
  createNamesFetcherResolver,
  createReadOnlyTelegramFetcher,
  kNamesFacadeMethods,
  TelegramNamesError,
} = require("../../lib/server/telegram-names-fetcher");

// ALPH-GROUPS-288760 part 1a: Telegram group names on the Groups page.
// Every token, ID and name here is synthetic.
const kBotId = "100000";
const kToken = kBotId + ":synthetic-bot-token-do-not-leak";
const kOwner = "10001";
const kForum = "-1009999000001";
const kGone = "-1009999000002";
const kSlow = "-1009999000003";
const kBusy = "-1009999000004";
const kNotListed = "-1009999000099";
const kUpstreamText = "Bad Request: synthetic upstream description do-not-surface";
const kLibDir = path.join(__dirname, "..", "..", "lib");

const answerOk = (result) => ({ status: 200, json: async () => ({ ok: true, result }) });
const answerError = (status, extra = {}) => ({ status, json: async () => ({ ok: false, error_code: status, description: kUpstreamText, ...extra }) });
const neverAnswers = ({ init }) =>
  new Promise((resolve, reject) => init.signal.addEventListener("abort", () => reject(new Error("aborted " + kToken))));
const kForumChat = {
  id: Number(kForum),
  title: "Synthetic Launch Forum",
  type: "supergroup",
  is_forum: true,
  description: "synthetic private description",
  invite_link: "https://t.me/+synthetic-invite",
};

const makeFetch = (answers = {}) => {
  const calls = [];
  const fetchImpl = vi.fn(async (url, init) => {
    const params = JSON.parse(init.body);
    calls.push({ method: String(url).split("/").pop(), params });
    const answer = answers[String(params.chat_id)] ?? answers["*"] ?? answerError(400);
    return typeof answer === "function" ? answer({ init }) : answer;
  });
  return { fetchImpl, calls };
};

const makeNames = ({ answers = {}, limits = null, clock = null, botAccount = "default" } = {}) => {
  const { fetchImpl, calls } = makeFetch(answers);
  const box = { token: kToken };
  const names = createTelegramDisplayNames({
    resolveFetcher: (accountId) => {
      if (accountId !== botAccount || !box.token) return null;
      return { botId: box.token.split(":")[0], fetcher: createReadOnlyTelegramFetcher({ getToken: () => box.token, fetchImpl, timeoutMs: 20 }) };
    },
    ...(limits ? { limits } : {}),
    ...(clock ? { now: () => clock.ms } : {}),
  });
  return { names, calls, fetchImpl, box };
};

const failureOf = async (promise) => {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("expected the call to fail");
};

describe("telegram group names: the display sanitiser", () => {
  it("drops direction overrides and zero-width characters, turns control characters into spaces, and keeps emoji joined", () => {
    expect(sanitizeDisplayName("Ops\u202E moor\u200B\u2066 team")).toEqual({ text: "Ops moor team", cut: false });
    expect(sanitizeDisplayName("line one\nline\ttwo\u0000")).toEqual({ text: "line one line two", cut: false });
    expect(sanitizeDisplayName("Family \u{1F468}\u200D\u{1F469}\u200D\u{1F467}").text).toBe("Family \u{1F468}\u200D\u{1F469}\u200D\u{1F467}");
    expect(sanitizeDisplayName("a\u200Db").text).toBe("ab");
  });

  it("clamps to 64 graphemes and says nothing visible is left for an invisible name", () => {
    const long = sanitizeDisplayName("x".repeat(200));
    expect(long.cut).toBe(true);
    expect(Array.from(long.text)).toHaveLength(kMaxNameGraphemes + 1);
    expect(long.text.endsWith("…")).toBe(true);
    expect(sanitizeDisplayName("\u200B\u202E \u2060")).toEqual({ text: "", cut: false });
    expect(sanitizeDisplayName(undefined)).toEqual({ text: "", cut: false });
    expect(sanitizeDisplayName({ title: "object" })).toEqual({ text: "", cut: false });
  });
});

describe("telegram group names: the read-only Telegram fetcher", () => {
  it("is frozen with exactly three read methods and calls only those method names", async () => {
    const { fetchImpl, calls } = makeFetch({ "*": answerOk({ id: 1 }) });
    const fetcher = createReadOnlyTelegramFetcher({ getToken: () => kToken, fetchImpl });
    expect(Object.isFrozen(fetcher)).toBe(true);
    expect(Object.keys(fetcher).sort()).toEqual(["getChat", "getChatMember", "getMe"]);
    expect([...kNamesFacadeMethods].sort()).toEqual(["getChat", "getChatMember", "getMe"]);
    await fetcher.getChat(kForum);
    await fetcher.getChatMember(kForum, kOwner);
    await fetcher.getMe();
    expect(calls.map((call) => call.method)).toEqual(["getChat", "getChatMember", "getMe"]);
    expect(fetcher.sendMessage).toBeUndefined();
    expect(fetcher.leaveChat).toBeUndefined();
  });

  it("keeps retry_after and migrate_to_chat_id, and never carries the token or Telegram's description", async () => {
    const { fetchImpl } = makeFetch({
      [kBusy]: answerError(429, { parameters: { retry_after: 7 } }),
      [kGone]: answerError(400, { parameters: { migrate_to_chat_id: Number(kForum) } }),
      [kSlow]: answerError(403),
      [kForum]: answerError(401),
    });
    const fetcher = createReadOnlyTelegramFetcher({ getToken: () => kToken, fetchImpl });
    const busy = await failureOf(fetcher.getChat(kBusy));
    const moved = await failureOf(fetcher.getChat(kGone));
    const outside = await failureOf(fetcher.getChat(kSlow));
    const rejected = await failureOf(fetcher.getChat(kForum));
    const missing = await failureOf(fetcher.getChat(kNotListed));
    expect(busy).toMatchObject({ kind: "rate_limited", retryAfterSeconds: 7 });
    expect(moved).toMatchObject({ kind: "chat_upgraded", migrateToChatId: kForum });
    expect(outside.kind).toBe("bot_not_member");
    expect(rejected.kind).toBe("token_rejected");
    expect(missing.kind).toBe("chat_not_found");
    for (const error of [busy, moved, outside, rejected, missing]) {
      expect(error).toBeInstanceOf(TelegramNamesError);
      const text = [error.message, error.stack, JSON.stringify(error)].join("\n");
      expect(text).not.toContain(kToken);
      expect(text).not.toContain("synthetic-bot-token");
      expect(text).not.toContain("do-not-surface");
      expect(text).not.toContain("api.telegram.org");
    }
  });

  it("handles an answer that is not JSON, a network failure, a timeout and a missing token", async () => {
    const notJson = { status: 502, json: async () => { throw new SyntaxError("Unexpected token < in " + kToken); } };
    const offline = async () => { throw new Error("connect ECONNREFUSED https://api.telegram.org/bot" + kToken + "/getChat"); };
    const { fetchImpl } = makeFetch({ [kGone]: notJson, [kBusy]: offline, [kSlow]: neverAnswers });
    const fetcher = createReadOnlyTelegramFetcher({ getToken: () => kToken, fetchImpl, timeoutMs: 20 });
    const errors = [await failureOf(fetcher.getChat(kGone)), await failureOf(fetcher.getChat(kBusy)), await failureOf(fetcher.getChat(kSlow))];
    expect(errors.map((error) => error.kind)).toEqual(["upstream", "network", "timeout"]);
    for (const error of errors) expect([error.message, error.stack].join("\n")).not.toContain("synthetic-bot-token");
    const noToken = await failureOf(createReadOnlyTelegramFetcher({ getToken: () => "", fetchImpl }).getMe());
    expect(noToken.kind).toBe("no_token");
  });

  it("resolves only the account's own bot and answers null for an account with no token on this box", () => {
    const { fetchImpl } = makeFetch();
    const resolveStrict = vi.fn((accountId, defaultApi) => (accountId === "default" ? defaultApi : null));
    const resolveNames = createNamesFetcherResolver({ getDefaultToken: () => kToken, resolveStrict, fetchImpl });
    const resolved = resolveNames("default");
    expect(resolved.botId).toBe(kBotId);
    expect(Object.keys(resolved.fetcher).sort()).toEqual(["getChat", "getChatMember", "getMe"]);
    expect(JSON.stringify(resolved)).not.toContain("synthetic-bot-token");
    expect(resolveNames("second")).toBeNull();
    expect(createNamesFetcherResolver({ getDefaultToken: () => "not-a-bot-token", resolveStrict, fetchImpl })("default")).toBeNull();
  });
});

describe("telegram group names: lookups kept in memory", () => {
  it("answers each group on its own: a name, not in the chat, timed out, and asked to wait", async () => {
    const { names, calls } = makeNames({
      answers: { [kForum]: answerOk(kForumChat), [kGone]: answerError(400), [kSlow]: neverAnswers, [kBusy]: answerError(429, { parameters: { retry_after: 7 } }) },
    });
    const groupIds = [kForum, kGone, kSlow, kBusy];
    expect(names.read({ accountId: "default", groupIds }).names[kForum]).toEqual({ status: "unchecked", title: null });
    expect(calls).toHaveLength(0);

    const outcome = await names.refresh({ accountId: "default", groupIds });
    expect(outcome.outcome).toBe("ok");
    expect(outcome.retryAfterSeconds).toBe(7);
    expect(outcome.results).toEqual([
      { groupId: kForum, status: "ok" },
      { groupId: kGone, status: "not_in_chat" },
      { groupId: kSlow, status: "timeout" },
      { groupId: kBusy, status: "rate_limited" },
    ]);
    expect(new Set(calls.map((call) => call.method))).toEqual(new Set(["getChat"]));

    const view = names.read({ accountId: "default", groupIds });
    expect(view.status).toBe("ok");
    expect(view.retryAfterSeconds).toBe(7);
    expect(view.names[kForum]).toMatchObject({ status: "ok", title: "Synthetic Launch Forum", source: "telegram", type: "supergroup", isForum: true, cut: false });
    expect(Number.isNaN(Date.parse(view.names[kForum].fetchedAt))).toBe(false);
    expect(view.names[kGone]).toMatchObject({ status: "not_in_chat", title: null, reason: "chat_not_found" });
    expect(view.names[kSlow]).toMatchObject({ status: "timeout", title: null });
    expect(view.names[kBusy]).toEqual({ status: "rate_limited", title: null });
    const text = JSON.stringify({ outcome, view });
    for (const secret of ["synthetic-bot-token", "do-not-surface", "synthetic private description", "synthetic-invite"]) expect(text).not.toContain(secret);
  });

  it("pauses every lookup for that bot until Telegram's wait has passed", async () => {
    const clock = { ms: 1_000_000 };
    const answers = { [kForum]: answerError(429, { parameters: { retry_after: 30 } }) };
    const { names, calls } = makeNames({ answers, clock });
    expect(await names.refresh({ accountId: "default", groupIds: [kForum] })).toMatchObject({ outcome: "ok", retryAfterSeconds: 30 });
    clock.ms += 10_000;
    expect(await names.refresh({ accountId: "default", groupIds: [kForum, kGone] })).toEqual({ outcome: "rate_limited", results: [], remaining: 2, retryAfterSeconds: 20 });
    expect(calls).toHaveLength(1);
    answers[kForum] = answerOk(kForumChat);
    clock.ms += 21_000;
    expect((await names.refresh({ accountId: "default", groupIds: [kForum] })).results).toEqual([{ groupId: kForum, status: "ok" }]);
    expect(names.read({ accountId: "default", groupIds: [kForum] }).retryAfterSeconds).toBeNull();
  });

  it("asks again only for groups with no answer, or failed ones after ten minutes, unless a person refreshes", async () => {
    const clock = { ms: 5_000_000 };
    const { names, calls } = makeNames({ answers: { [kForum]: answerOk(kForumChat), [kGone]: answerError(400) }, clock });
    const groupIds = [kForum, kGone];
    await names.refresh({ accountId: "default", groupIds });
    expect(calls).toHaveLength(2);
    await names.refresh({ accountId: "default", groupIds });
    expect(calls).toHaveLength(2);
    clock.ms += 10 * 60 * 1000;
    await names.refresh({ accountId: "default", groupIds });
    expect(calls.map((call) => call.params.chat_id)).toEqual([kForum, kGone, kGone]);
    await names.refresh({ accountId: "default", groupIds, manual: true });
    expect(calls).toHaveLength(5);
    expect(await names.refresh({ accountId: "default", groupIds, manual: true })).toEqual({ outcome: "ok", results: [], remaining: 0, retryAfterSeconds: null });
    expect(calls).toHaveLength(5);
  });

  it("looks up a bounded number per request and says how many are left", async () => {
    const groupIds = Array.from({ length: 7 }, (unused, index) => "-10099990001" + String(index).padStart(2, "0"));
    const { names, calls } = makeNames({ answers: { "*": answerOk({ title: "Synthetic room", type: "supergroup" }) }, limits: { maxPerRefresh: 3, maxEntries: 50 } });
    expect(await names.refresh({ accountId: "default", groupIds })).toMatchObject({ outcome: "ok", remaining: 4 });
    expect(calls).toHaveLength(3);
    expect(await names.refresh({ accountId: "default", groupIds })).toMatchObject({ outcome: "ok", remaining: 1 });
    expect(await names.refresh({ accountId: "default", groupIds })).toMatchObject({ outcome: "ok", remaining: 0 });
    expect(calls).toHaveLength(7);
    expect(names.size()).toBe(7);
  });

  // What the page does on its own: read the list, ask for every group that
  // reads "unchecked", read again, until nothing reads "unchecked".
  const drainLikeThePage = async ({ names, groupIds, maxRounds }) => {
    for (let round = 0; round < maxRounds; round += 1) {
      const view = names.read({ accountId: "default", groupIds }).names;
      const unchecked = groupIds.filter((groupId) => view[groupId].status === "unchecked");
      if (!unchecked.length) return round;
      await names.refresh({ accountId: "default", groupIds: unchecked });
    }
    return maxRounds;
  };

  it("with one group more than it keeps names for, asks each kept group once and then stops", async () => {
    const groupIds = Array.from({ length: 501 }, (unused, index) => "-100999900" + String(1000 + index));
    const { names, calls } = makeNames({ answers: { "*": answerOk({ title: "Synthetic room", type: "supergroup" }) } });
    const rounds = await drainLikeThePage({ names, groupIds, maxRounds: 200 });
    expect(rounds).toBe(17);
    expect(calls).toHaveLength(500);
    expect(new Set(calls.map((call) => call.params.chat_id)).size).toBe(500);
    const view = names.read({ accountId: "default", groupIds }).names;
    expect(groupIds.filter((groupId) => view[groupId].status === "ok")).toHaveLength(500);
    expect(view[groupIds[500]]).toEqual({ status: "over_limit", title: null });
    expect(names.size()).toBe(500);

    expect(await drainLikeThePage({ names, groupIds, maxRounds: 5 })).toBe(0);
    expect(await names.refresh({ accountId: "default", groupIds })).toMatchObject({ outcome: "ok", results: [{ groupId: groupIds[500], status: "over_limit" }], remaining: 0 });
    expect(calls).toHaveLength(500);
    expect(names.read({ accountId: "default", groupIds }).names[groupIds[0]]).toMatchObject({ status: "ok", title: "Synthetic room" });
  });

  it("keeps each bot account's names apart, so one account never pushes out another's", async () => {
    const answers = { "*": answerOk({ title: "Synthetic room", type: "supergroup" }) };
    const { fetchImpl, calls } = makeFetch(answers);
    const names = createTelegramDisplayNames({
      resolveFetcher: (accountId) => ({ botId: accountId === "default" ? "100000" : "200000", fetcher: createReadOnlyTelegramFetcher({ getToken: () => kToken, fetchImpl, timeoutMs: 20 }) }),
      limits: { maxEntries: 3, maxPerRefresh: 10 },
    });
    const first = ["-1009999000201", "-1009999000202", "-1009999000203"];
    const second = ["-1009999000301", "-1009999000302", "-1009999000303"];
    await names.refresh({ accountId: "default", groupIds: first });
    await names.refresh({ accountId: "second", groupIds: second });
    expect(calls).toHaveLength(6);
    for (const [accountId, groupIds] of [["default", first], ["second", second], ["default", first]]) {
      const view = names.read({ accountId, groupIds }).names;
      expect(groupIds.map((groupId) => view[groupId].status)).toEqual(["ok", "ok", "ok"]);
    }
    expect(names.hasBot("default")).toBe(true);
  });

  it("works through every group after Refresh names, oldest answer first, not only the first batch", async () => {
    const clock = { ms: 5_000_000 };
    const groupIds = Array.from({ length: 7 }, (unused, index) => "-10099990004" + String(index).padStart(2, "0"));
    const title = { now: "Old name" };
    const { names, calls } = makeNames({ answers: { "*": () => answerOk({ title: title.now, type: "supergroup" }) }, limits: { maxPerRefresh: 3 }, clock });
    for (let batch = 0; batch < 3; batch += 1) {
      await names.refresh({ accountId: "default", groupIds });
      clock.ms += 1000;
    }
    expect(calls).toHaveLength(7);
    const titles = () => groupIds.map((groupId) => names.read({ accountId: "default", groupIds }).names[groupId].title);
    expect(titles()).toEqual(Array(7).fill("Old name"));

    title.now = "New name";
    expect(await names.refresh({ accountId: "default", groupIds })).toMatchObject({ outcome: "ok", results: [], remaining: 0 });
    const tapped = await names.refresh({ accountId: "default", groupIds, manual: true });
    expect(tapped).toMatchObject({ outcome: "ok", remaining: 4 });
    expect(tapped.results.map((result) => result.groupId)).toEqual(groupIds.slice(0, 3));
    const next = await names.refresh({ accountId: "default", groupIds });
    expect(next).toMatchObject({ outcome: "ok", remaining: 1 });
    expect(next.results.map((result) => result.groupId)).toEqual(groupIds.slice(3, 6));
    const last = await names.refresh({ accountId: "default", groupIds });
    expect(last).toMatchObject({ outcome: "ok", results: [{ groupId: groupIds[6], status: "ok" }], remaining: 0 });
    expect(titles()).toEqual(Array(7).fill("New name"));
    expect(calls).toHaveLength(14);
    expect(await names.refresh({ accountId: "default", groupIds })).toMatchObject({ results: [], remaining: 0 });
    expect(calls).toHaveLength(14);

    title.now = "Newer name";
    clock.ms += 60_000;
    await names.refresh({ accountId: "default", groupIds, manual: true });
    clock.ms += 60_000;
    const secondTap = await names.refresh({ accountId: "default", groupIds, manual: true });
    expect(secondTap.results.map((result) => result.groupId)).toEqual(groupIds.slice(3, 6));
  });

  it("a second tap within ten seconds carries on with what the first left, and is never answered as a wait asked by Telegram", async () => {
    const clock = { ms: 5_000_000 };
    const groupIds = Array.from({ length: 7 }, (unused, index) => "-10099990005" + String(index).padStart(2, "0"));
    const { names, calls } = makeNames({ answers: { "*": answerOk({ title: "Synthetic room", type: "supergroup" }) }, limits: { maxPerRefresh: 3 }, clock });
    for (let batch = 0; batch < 3; batch += 1) {
      await names.refresh({ accountId: "default", groupIds });
      clock.ms += 1000;
    }
    expect(calls).toHaveLength(7);
    expect(await names.refresh({ accountId: "default", groupIds, manual: true })).toMatchObject({ outcome: "ok", remaining: 4, retryAfterSeconds: null });
    clock.ms += 1000;
    const secondTap = await names.refresh({ accountId: "default", groupIds, manual: true });
    expect(secondTap).toMatchObject({ outcome: "ok", remaining: 1, retryAfterSeconds: null });
    expect(secondTap.results.map((result) => result.groupId)).toEqual(groupIds.slice(3, 6));
    expect(names.read({ accountId: "default", groupIds }).retryAfterSeconds).toBeNull();
    clock.ms += 1000;
    expect(await names.refresh({ accountId: "default", groupIds, manual: true })).toMatchObject({ outcome: "ok", results: [{ groupId: groupIds[6], status: "ok" }], remaining: 0 });
    expect(await names.refresh({ accountId: "default", groupIds, manual: true })).toEqual({ outcome: "ok", results: [], remaining: 0, retryAfterSeconds: null });
    expect(calls).toHaveLength(14);
    clock.ms += 10_000;
    expect(await names.refresh({ accountId: "default", groupIds, manual: true })).toMatchObject({ outcome: "ok", remaining: 4 });
    expect(calls).toHaveLength(17);
  });

  it("never shows a name looked up by a different bot, and never falls back to another account's bot", async () => {
    const { names, calls, box } = makeNames({ answers: { [kForum]: answerOk(kForumChat) } });
    await names.refresh({ accountId: "default", groupIds: [kForum] });
    expect(names.read({ accountId: "default", groupIds: [kForum] }).names[kForum].title).toBe("Synthetic Launch Forum");
    box.token = kToken.replace(kBotId, "200000");
    expect(names.read({ accountId: "default", groupIds: [kForum] }).names[kForum]).toEqual({ status: "unchecked", title: null });
    expect(names.size()).toBe(0);

    expect(names.read({ accountId: "second", groupIds: [kForum] })).toEqual({ status: "no_token", names: { [kForum]: { status: "no_token", title: null } }, retryAfterSeconds: null });
    expect(await names.refresh({ accountId: "second", groupIds: [kForum] })).toEqual({ outcome: "no_token", results: [], remaining: 0, retryAfterSeconds: null });
    expect(calls).toHaveLength(1);
  });

  it("stops at a rejected token and reports an unreachable Telegram without storing a name", async () => {
    const rejected = makeNames({ answers: { "*": answerError(401) } });
    expect(await rejected.names.refresh({ accountId: "default", groupIds: [kForum, kGone] })).toEqual({ outcome: "token_rejected", results: [], remaining: 2, retryAfterSeconds: null });
    expect(rejected.names.size()).toBe(0);
    const offline = makeNames({ answers: { "*": async () => { throw new Error("offline"); } } });
    expect(await offline.names.refresh({ accountId: "default", groupIds: [kForum] })).toMatchObject({ outcome: "unreachable", results: [{ groupId: kForum, status: "unreachable" }] });
    expect(offline.names.read({ accountId: "default", groupIds: [kForum] }).names[kForum]).toMatchObject({ status: "unreachable", title: null });
  });

  it("refuses a Telegram client that is not the frozen three-method facade", () => {
    const shared = { getChat: async () => kForumChat, getChatMember: async () => ({}), getMe: async () => ({}), sendMessage: async () => ({}) };
    const withSender = createTelegramDisplayNames({ resolveFetcher: () => ({ botId: kBotId, fetcher: Object.freeze(shared) }) });
    expect(() => withSender.read({ accountId: "default", groupIds: [kForum] })).toThrow(/read-only facade/);
    const unfrozen = createTelegramDisplayNames({ resolveFetcher: () => ({ botId: kBotId, fetcher: { getChat: shared.getChat, getChatMember: shared.getChatMember, getMe: shared.getMe } }) });
    expect(() => unfrozen.read({ accountId: "default", groupIds: [kForum] })).toThrow(/read-only facade/);
  });
});

describe("telegram group names: kept apart from the rules", () => {
  const sourcesUnder = (dir) =>
    fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) return entry.name === "node_modules" || entry.name === "public" ? [] : sourcesUnder(full);
      return entry.name.endsWith(".js") ? [full] : [];
    });
  const importersOf = (moduleName) =>
    sourcesUnder(kLibDir)
      .filter((file) => new RegExp("require\\([\"'][^\"']*" + moduleName + "(\\.js)?[\"']\\)").test(fs.readFileSync(file, "utf8")))
      .map((file) => path.relative(kLibDir, file).split(path.sep).join("/"))
      .sort();

  it("is imported only by the server wiring: no rule-writing or rule-reading module can reach a name", () => {
    expect(importersOf("telegram-display-names")).toEqual(["server.js"]);
    expect(importersOf("telegram-names-fetcher")).toEqual(["server.js", "server/telegram-display-names.js"]);
  });

  it("has no file access and no sending method in either module", () => {
    for (const name of ["telegram-display-names.js", "telegram-names-fetcher.js"]) {
      const source = fs.readFileSync(path.join(kLibDir, "server", name), "utf8");
      expect(source).not.toMatch(/require\(["'](node:)?fs["']\)/);
      expect(source).not.toMatch(/writeFile|appendFile|sendMessage|leaveChat|setChatTitle|telegram-api["']/);
    }
  });
});

describe("telegram group names: the Groups API", () => {
  const kConfigPath = path.join(OPENCLAW_DIR, "openclaw.json");
  const kOneBotConfig = {
    enabled: true,
    botToken: kToken,
    groupPolicy: "allowlist",
    groups: { [kForum]: { requireMention: false }, [kGone]: { enabled: false } },
  };
  const writeConfig = (telegram = kOneBotConfig) => {
    fs.mkdirSync(OPENCLAW_DIR, { recursive: true });
    fs.writeFileSync(kConfigPath, JSON.stringify({ commands: { ownerAllowFrom: ["telegram:" + kOwner] }, channels: { telegram } }));
  };
  const createApp = ({ actor = null, names = undefined, answers = {}, accounts = ["default"], botAccount = "default" } = {}) => {
    const app = express();
    app.use(express.json());
    if (actor) app.use((req, res, next) => ((req.alphaclawActor = actor), next()));
    const made = names === undefined ? makeNames({ answers, botAccount }) : { names, calls: [] };
    const logs = [];
    const groups = createTelegramGroups({ openclawDir: OPENCLAW_DIR, rootDir: kRootDir, validatePatch: async () => ({ ok: true, errors: [] }), log: () => {} });
    registerTelegramGroupRoutes({
      app,
      telegramGroups: groups,
      telegramApi: {},
      telegramDisplayNames: made.names,
      ...(accounts ? { listTelegramAccountIds: () => accounts } : {}),
      log: (line) => logs.push(line),
    });
    return { app, groups, logs, calls: made.calls };
  };
  const rowOf = (res, groupId) => res.body.groups.find((group) => group.groupId === groupId);

  beforeEach(() => {
    fs.rmSync(path.join(kRootDir, "telegram"), { recursive: true, force: true });
    writeConfig();
  });
  afterAll(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it("lists groups without calling Telegram, then joins looked-up names as a separate display field", async () => {
    const { app, groups, calls } = createApp({ answers: { [kForum]: answerOk(kForumChat), [kGone]: answerError(403) } });
    const before = await request(app).get("/api/telegram/groups");
    expect(before.status).toBe(200);
    expect(before.headers["cache-control"]).toBe("private, no-store");
    expect(before.body.display).toEqual({ status: "ok", accountId: "default", accounts: ["default"], multiAccount: false });
    expect(rowOf(before, kForum).display).toEqual({ status: "unchecked", title: null });
    expect(calls).toHaveLength(0);

    const refresh = await request(app).post("/api/telegram/groups/names/refresh").send({});
    expect(refresh.status).toBe(200);
    expect(refresh.headers["cache-control"]).toBe("private, no-store");
    expect(refresh.body).toMatchObject({ ok: true, accountId: "default", outcome: "ok", remaining: 0 });
    expect(refresh.body.results).toEqual([
      { groupId: kForum, status: "ok" },
      { groupId: kGone, status: "not_in_chat" },
    ]);
    expect(new Set(calls.map((call) => call.method))).toEqual(new Set(["getChat"]));

    const after = await request(app).get("/api/telegram/groups");
    expect(rowOf(after, kForum).display).toMatchObject({ status: "ok", title: "Synthetic Launch Forum", source: "telegram", isForum: true });
    expect(rowOf(after, kGone).display).toMatchObject({ status: "not_in_chat", title: null, reason: "bot_not_member" });
    expect(calls).toHaveLength(2);
    const strip = (rows) => rows.map(({ display, activation, ...rules }) => rules);
    expect(strip(after.body.groups)).toEqual(strip(before.body.groups));
    expect(strip(after.body.groups)).toEqual(strip(JSON.parse(JSON.stringify(groups.list({ accountId: "default" }).groups))));
    expect(rowOf(after, kForum).title).toBeNull();
    expect(fs.existsSync(resolveStatePaths(kRootDir).statePath) ? JSON.stringify(readState({ rootDir: kRootDir })) : "").not.toContain("Synthetic Launch Forum");
    expect(fs.readFileSync(kConfigPath, "utf8")).not.toContain("Synthetic Launch Forum");
    expect(JSON.stringify([before.body, refresh.body, after.body])).not.toContain("synthetic-bot-token");
  });

  it("refuses an agent caller before anything is read or asked of Telegram", async () => {
    const { app, calls } = createApp({ actor: { type: "agent" }, answers: { [kForum]: answerOk(kForumChat) } });
    const res = await request(app).post("/api/telegram/groups/names/refresh").send({ groupIds: [kForum] });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe("humans_only");
    expect(calls).toHaveLength(0);
  });

  it("lets the browser narrow the lookup but never add an ID the server does not list", async () => {
    const { app, calls } = createApp({ answers: { "*": answerOk(kForumChat) } });
    const res = await request(app).post("/api/telegram/groups/names/refresh").send({ groupIds: [kForum, kNotListed, "not-an-id"] });
    expect(res.status).toBe(200);
    expect(res.body.results).toEqual([{ groupId: kForum, status: "ok" }]);
    expect(calls.map((call) => call.params.chat_id)).toEqual([kForum]);
  });

  it("passes Telegram's wait through to the page as part of a 200", async () => {
    const { app } = createApp({ answers: { [kForum]: answerError(429, { parameters: { retry_after: 12 } }), [kGone]: answerError(400) } });
    const res = await request(app).post("/api/telegram/groups/names/refresh").send({});
    expect(res.status).toBe(200);
    expect(res.body.retryAfterSeconds).toBe(12);
    expect(res.body.results[0]).toEqual({ groupId: kForum, status: "rate_limited" });
    const list = await request(app).get("/api/telegram/groups");
    expect(list.body.display.retryAfterSeconds).toBe(12);
    expect(JSON.stringify([res.body, list.body])).not.toContain("do-not-surface");
  });

  it("with several bot accounts looks up only groups this account has a rule for", async () => {
    const { app, groups, calls } = createApp({ answers: { "*": answerOk(kForumChat) }, accounts: ["default", "second"] });
    await groups.noteSeen(kBusy, { title: "Synthetic waiting room", at: "2026-12-20T00:00:00.000Z" });
    const res = await request(app).post("/api/telegram/groups/names/refresh").send({});
    expect(res.status).toBe(200);
    expect(calls.map((call) => call.params.chat_id).sort()).toEqual([kForum, kGone].sort());
    expect(res.body.results).toContainEqual({ groupId: kBusy, status: "not_attributed" });
    const list = await request(app).get("/api/telegram/groups");
    expect(list.body.display).toMatchObject({ multiAccount: true, accounts: ["default", "second"] });
    expect(rowOf(list, kBusy).display).toEqual({ status: "not_attributed", title: null });
  });

  it("treats a box whose only bot is a named account as a single-bot box, and names its waiting groups", async () => {
    const { botToken, ...shared } = kOneBotConfig;
    writeConfig({ enabled: true, accounts: { ops: { ...shared, botToken } } });
    const { app, groups, calls } = createApp({ answers: { "*": answerOk(kForumChat) }, accounts: null, botAccount: "ops" });
    await groups.noteSeen(kBusy, { title: "Synthetic waiting room", at: "2026-12-20T00:00:00.000Z" });
    const before = await request(app).get("/api/telegram/groups?accountId=ops");
    expect(before.body.display).toEqual({ status: "ok", accountId: "ops", accounts: ["ops"], multiAccount: false });
    expect(rowOf(before, kBusy)).toMatchObject({ mode: "waiting", display: { status: "unchecked", title: null } });
    const res = await request(app).post("/api/telegram/groups/names/refresh?accountId=ops").send({});
    expect(res.body.results).toContainEqual({ groupId: kBusy, status: "ok" });
    expect(res.body.results.map((result) => result.status)).not.toContain("not_attributed");
    expect(calls.map((call) => call.params.chat_id)).toContain(kBusy);
    const after = await request(app).get("/api/telegram/groups?accountId=ops");
    expect(rowOf(after, kBusy).display).toMatchObject({ status: "ok", title: "Synthetic Launch Forum" });
  });

  it("counts the unnamed default account beside a named one only when the default has a token of its own", async () => {
    const { botToken, ...shared } = kOneBotConfig;
    const accountsOf = async (telegram, botAccount) => {
      writeConfig(telegram);
      const { app } = createApp({ accounts: null, botAccount });
      return (await request(app).get("/api/telegram/groups?accountId=ops")).body.display;
    };
    expect(await accountsOf({ enabled: true, accounts: { ops: { ...shared, botToken } } }, "ops")).toMatchObject({ accounts: ["ops"], multiAccount: false });
    expect(await accountsOf({ enabled: true, botToken: "300000:synthetic-default-token", accounts: { ops: { ...shared, botToken } } }, "ops")).toMatchObject({ accounts: ["default", "ops"], multiAccount: true });
    expect(await accountsOf({ enabled: true, tokenFile: "/synthetic/telegram-token", accounts: { ops: { ...shared, botToken } } }, "ops")).toMatchObject({ accounts: ["default", "ops"], multiAccount: true });
    expect(await accountsOf({ enabled: true, accounts: { ops: { ...shared, botToken } } }, "default")).toMatchObject({ accounts: ["default", "ops"], multiAccount: true });
    expect(await accountsOf({ enabled: true, accounts: { ops: { ...shared, botToken }, second: { ...shared, botToken } } }, "ops")).toMatchObject({ accounts: ["ops", "second"], multiAccount: true });
  });

  it("answers an unexpected failure with a reference that matches exactly one server log line, and nothing else", async () => {
    const names = {
      read: () => ({ status: "ok", names: {}, retryAfterSeconds: null }),
      refresh: async () => { throw new Error("synthetic failure carrying " + kToken); },
    };
    const { app, logs } = createApp({ names });
    const res = await request(app).post("/api/telegram/groups/names/refresh").send({});
    expect(res.status).toBe(500);
    expect(res.headers["content-type"]).toMatch(/application\/problem\+json/);
    expect(res.body.code).toBe("internal_error");
    expect(res.body.errorId).toMatch(/^[0-9a-f]{8}$/);
    expect(res.body.detail).toContain(res.body.errorId);
    expect(logs.filter((line) => line.includes(res.body.errorId))).toHaveLength(1);
    expect(JSON.stringify(res.body) + logs.join("\n")).not.toContain("synthetic-bot-token");
    expect(JSON.stringify(res.body) + logs.join("\n")).not.toContain("synthetic failure");
  });

  it("still answers the list with its rules when names cannot be joined or are not wired", async () => {
    const broken = createApp({ names: { read: () => { throw new Error("synthetic join failure " + kToken); }, refresh: async () => ({}) } });
    const res = await request(broken.app).get("/api/telegram/groups");
    expect(res.status).toBe(200);
    expect(res.body.display).toMatchObject({ status: "unavailable" });
    expect(rowOf(res, kForum)).toMatchObject({ groupId: kForum, display: { status: "unavailable", title: null } });
    expect(broken.logs).toHaveLength(1);
    expect(broken.logs[0]).not.toContain("synthetic");

    const unwired = createApp({ names: null });
    const list = await request(unwired.app).get("/api/telegram/groups");
    expect(list.body.display.status).toBe("unavailable");
    const refresh = await request(unwired.app).post("/api/telegram/groups/names/refresh").send({});
    expect(refresh.body).toEqual({ ok: true, accountId: "default", outcome: "unavailable", results: [], remaining: 0 });
  });

  it("ignores a title sent with a rule change and leaves a title already stored in place", async () => {
    const { app, groups } = createApp();
    const first = groups.list({ accountId: "default" }).groups.find((group) => group.groupId === kForum);
    const saved = await request(app).put("/api/telegram/groups/" + kForum + "/policy").set("If-Match", first.revision).send({ mode: "approved", convert: true, title: "Name typed by the page" });
    expect(saved.status).toBe(200);
    expect(readState({ rootDir: kRootDir }).groups[kForum].title).toBeUndefined();
    expect(JSON.stringify(readState({ rootDir: kRootDir }))).not.toContain("Name typed by the page");

    const rulesPath = resolveStatePaths(kRootDir).statePath;
    const stored = JSON.parse(fs.readFileSync(rulesPath, "utf8"));
    stored.groups[kForum].title = "Stored earlier";
    fs.writeFileSync(rulesPath, JSON.stringify(stored, null, 2) + "\n");
    const second = groups.list({ accountId: "default" }).groups.find((group) => group.groupId === kForum);
    const again = await request(app).put("/api/telegram/groups/" + kForum + "/policy").set("If-Match", second.revision).send({ mode: "silent", title: "Another typed name" });
    expect(again.status).toBe(200);
    expect(readState({ rootDir: kRootDir }).groups[kForum].title).toBe("Stored earlier");
  });
});
