// A Setup UI fixture for TG-28393 v3: the shipped GroupsTab against the
// real Telegram group rules routes on a scratch AlphaClaw root, with one
// fresh forum group waiting and a read-only synthetic Telegram client that
// offers its people. Group names are wired the way lib/server.js wires them:
// their own read-only fetcher, answered here by a fake Telegram that names
// the fresh forum. Nothing reaches Telegram and every id and name is fake.
//
//   node tests/browser/groups-one-approval-fixture.mjs [scenario]   # prints the URL
//
// Scenarios: granted (default; a synthetic host hook accepts),
// not-connected (no host hook), host-refuses (the hook throws),
// people-fail (the people request answers 500).
// GET /__fixture/<scenario> re-seeds a running fixture.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import express from "express";

const require = createRequire(import.meta.url);
const kScenarios = ["granted", "not-connected", "host-refuses", "people-fail"];
export const kOwner = "10001";
export const kPersonA = "20001";
export const kPersonB = "30002";
export const kBystander = "40003";
export const kBotId = "100000";
export const kFreshForum = "-1009999000001";
export const kOtherRoom = "-1009999000003";
export const kForumName = "Synthetic Launch Forum";
const kBotToken = kBotId + ":synthetic-bot-token-do-not-leak";
const kNames = {
  [kOwner]: ["Olive", "Owner"],
  [kPersonA]: ["Avery", "Example"],
  [kPersonB]: ["Blake", "Example"],
  [kBystander]: ["Casey", "Example"],
};
const user = (id) => ({ id: Number(id), is_bot: false, first_name: kNames[id][0], last_name: kNames[id][1] });
const bot = { id: Number(kBotId), is_bot: true, first_name: "Synthetic bot" };

export const createOneApprovalFixture = async ({ scenario = "granted", port = 0 } = {}) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "alphaclaw-one-approval-fixture-"));
  process.env.ALPHACLAW_ROOT_DIR = root;
  const { OPENCLAW_DIR, kRootDir } = require("../../lib/server/constants");
  const { createTelegramGroups } = require("../../lib/server/telegram-groups");
  const { registerTelegramGroupRoutes } = require("../../lib/server/routes/telegram-groups");
  const { applyGroupGuardEntry } = require("../../lib/server/telegram-group-guard-entry");
  const { createTelegramDisplayNames } = require("../../lib/server/telegram-display-names");
  const { createNamesFetcherResolver } = require("../../lib/server/telegram-names-fetcher");
  const configPath = path.join(OPENCLAW_DIR, "openclaw.json");
  const state = { scenario, groups: null, router: null };
  const telegramCalls = [];
  const hostCalls = [];
  const nameCalls = [];
  const namesFetch = async (url, init) => {
    const chatId = String(JSON.parse(init.body).chat_id);
    nameCalls.push({ method: String(url).split("/").pop(), chatId });
    return chatId === kFreshForum
      ? { status: 200, json: async () => ({ ok: true, result: { id: Number(chatId), type: "supergroup", is_forum: true, title: kForumName } }) }
      : { status: 403, json: async () => ({ ok: false, error_code: 403 }) };
  };
  const members = new Set([kOwner, kPersonA, kPersonB, kBystander]);
  const reads = {
    getMe: async () => bot,
    getChatAdministrators: async () => [
      { status: "creator", user: user(kOwner) },
      { status: "administrator", user: user(kPersonA) },
      { status: "administrator", user: bot },
    ],
    getChatMember: async (chatId, userId) => {
      const id = String(userId);
      if (String(chatId) !== kFreshForum || !members.has(id)) return { status: "left", user: { id: Number(id), is_bot: false, first_name: "" } };
      return { status: id === kOwner ? "creator" : id === kPersonA ? "administrator" : "member", user: user(id) };
    },
  };
  const telegramApi = new Proxy(
    {},
    {
      get: (_target, method) => {
        if (typeof method !== "string" || method === "then") return undefined;
        return async (...args) => {
          telegramCalls.push(method);
          if (!reads[method]) throw new Error("the synthetic Telegram client refuses " + method);
          return reads[method](...args);
        };
      },
    },
  );
  const hostConsent = async (envelope) => {
    hostCalls.push(structuredClone(envelope));
    if (state.scenario === "host-refuses") throw new Error("synthetic host refusal");
    return { ok: true };
  };

  const seed = async (name) => {
    state.scenario = name;
    hostCalls.length = 0;
    telegramCalls.length = 0;
    nameCalls.length = 0;
    fs.rmSync(OPENCLAW_DIR, { recursive: true, force: true });
    fs.rmSync(path.join(kRootDir, "telegram"), { recursive: true, force: true });
    const config = {
      commands: { ownerAllowFrom: ["telegram:" + kOwner] },
      channels: {
        telegram: {
          enabled: true,
          botToken: kBotToken,
          dmPolicy: "allowlist",
          allowFrom: [kOwner],
          groupPolicy: "allowlist",
          groups: { [kOtherRoom]: { enabled: false } },
        },
      },
    };
    applyGroupGuardEntry(config, { rootDir: kRootDir, log: () => {} });
    fs.mkdirSync(OPENCLAW_DIR, { recursive: true });
    fs.writeFileSync(configPath, JSON.stringify(config, null, 2));
    const setup = createTelegramGroups({
      openclawDir: OPENCLAW_DIR,
      rootDir: kRootDir,
      telegramApi: { leaveChat: async () => true },
      validatePatch: async () => ({ ok: true, errors: [] }),
      log: () => {},
    });
    const revision = setup.list().groups.find((group) => group.groupId === kOtherRoom)?.revision || "";
    await setup.setPolicy({
      groupId: kOtherRoom,
      body: { mode: "trusted", convert: true, title: "Synthetic Other Room", trusted: [{ id: kPersonB, scope: "actions" }] },
      ifMatch: revision,
    });
    state.groups = createTelegramGroups({
      openclawDir: OPENCLAW_DIR,
      rootDir: kRootDir,
      telegramApi,
      validatePatch: async () => ({ ok: true, errors: [] }),
      sleep: async () => {},
      log: () => {},
      ...(name === "not-connected" ? {} : { hostConsent }),
    });
    const joinedAt = new Date(Date.now() - 5 * 60_000).toISOString();
    state.groups.noteSeen(kFreshForum, { title: kForumName, firstSeenAt: joinedAt, lastJoinAt: joinedAt, lastJoinReason: "room-not-allowed" });
    state.router = express.Router();
    const telegramDisplayNames = createTelegramDisplayNames({
      resolveFetcher: createNamesFetcherResolver({ getDefaultToken: () => kBotToken, readConfig: () => JSON.parse(fs.readFileSync(configPath, "utf8")), env: {}, fetchImpl: namesFetch }),
    });
    registerTelegramGroupRoutes({ app: state.router, telegramApi, telegramGroups: state.groups, telegramDisplayNames, log: () => {} });
  };

  await seed(scenario);
  const entry = `
    import { h, render } from "preact";
    import { GroupsTab } from "./lib/public/js/components/groups-tab/index.js";
    import { ToastContainer } from "./lib/public/js/components/toast.js";
    render(h("div", null, h(GroupsTab, { accountId: "default" }), h(ToastContainer)), document.getElementById("app"));
  `;
  const bundle = await build({ bundle: true, write: false, format: "esm", stdin: { contents: entry, resolveDir: process.cwd() } });
  const css = ["theme.css", "tailwind.generated.css", "shell.css"].map((name) => fs.readFileSync(path.join("lib/public/css", name), "utf8")).join("\n");
  const app = express();
  const requests = [];
  app.use(express.json());
  app.use((req, _res, next) => {
    requests.push({ method: req.method, path: req.path, body: req.body, ifMatch: req.get("if-match") || null });
    next();
  });
  app.get("/api/telegram/groups/:groupId/people", (_req, res, next) => {
    if (state.scenario !== "people-fail") return next();
    res.status(500).json({ ok: false, title: "Telegram did not answer the people request", status: 500, sideEffects: "none" });
  });
  app.use((req, res, next) => state.router(req, res, next));
  app.get("/__fixture/:scenario", async (req, res) => {
    if (!kScenarios.includes(req.params.scenario)) return res.status(404).json({ ok: false, scenarios: kScenarios });
    await seed(req.params.scenario);
    requests.length = 0;
    res.json({ ok: true, scenario: state.scenario });
  });
  app.get("/bundle.js", (_req, res) => res.type("js").send(Buffer.from(bundle.outputFiles[0].contents)));
  app.get("/style.css", (_req, res) => res.type("css").send(css));
  app.get("/favicon.ico", (_req, res) => res.sendStatus(204));
  app.use("/api", (_req, res) => res.sendStatus(404));
  app.get("*", (_req, res) =>
    res.type("html").send(
      '<!doctype html><html data-theme="dark"><head><meta name="viewport" content="width=device-width,initial-scale=1">' +
        '<link rel="stylesheet" href="/style.css"></head><body class="text-body" style="background:var(--bg-content)">' +
        '<main id="app" style="max-width:1120px;padding:16px"></main><script type="module" src="/bundle.js"></script></body></html>',
    ),
  );
  const server = await new Promise((resolve) => {
    const listener = app.listen(port, "127.0.0.1", () => resolve(listener));
  });
  return {
    url: "http://127.0.0.1:" + server.address().port,
    requests,
    hostCalls,
    telegramCalls,
    nameCalls,
    seed,
    readConfig: () => JSON.parse(fs.readFileSync(configPath, "utf8")),
    readState: () => state.groups.readState(),
    close: async () => {
      await new Promise((resolve) => server.close(resolve));
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
};

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const scenario = process.argv[2] || "granted";
  if (!kScenarios.includes(scenario)) {
    console.error("Unknown scenario " + scenario + "; use one of " + kScenarios.join(", "));
    process.exit(2);
  }
  const fixture = await createOneApprovalFixture({ scenario, port: Number(process.env.PORT || 0) });
  const stop = async () => {
    await fixture.close();
    process.exit(0);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  console.log(fixture.url + "  (scenario " + scenario + "; GET /__fixture/<scenario> to switch)");
}
