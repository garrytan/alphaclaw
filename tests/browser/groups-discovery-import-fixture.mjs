// A Setup UI fixture for the display-only telegram-discovery.v1 import on
// the Groups page: the shipped GroupsTab against the real Telegram group
// routes on a scratch AlphaClaw root. The bot lists one forum from the
// synthetic file (tests/fixtures/telegram-discovery.v1.synthetic.json) and
// nothing else. Nothing reaches Telegram and every id and name is fake.
//
//   node tests/browser/groups-discovery-import-fixture.mjs   # prints the URL
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import express from "express";

const require = createRequire(import.meta.url);
export const kSnapshotPath = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "fixtures", "telegram-discovery.v1.synthetic.json");
export const kOwner = "10001";
export const kBotId = "100000";
export const kListedForum = "-1009900001001";
export const kArchivedGroup = "-1009900001002";
export const kPartialForum = "-1009900001004";
export const kMovedGroup = "-990001003";
export const kGoneGroup = "-990001005";
export const kLastGroup = "-990001007";

export const createDiscoveryImportFixture = async ({ port = 0 } = {}) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "alphaclaw-discovery-import-fixture-"));
  process.env.ALPHACLAW_ROOT_DIR = root;
  const { OPENCLAW_DIR, kRootDir } = require("../../lib/server/constants");
  const { createTelegramGroups } = require("../../lib/server/telegram-groups");
  const { registerTelegramGroupRoutes } = require("../../lib/server/routes/telegram-groups");
  const { applyGroupGuardEntry } = require("../../lib/server/telegram-group-guard-entry");
  const configPath = path.join(OPENCLAW_DIR, "openclaw.json");
  const telegramCalls = [];
  const telegramApi = new Proxy(
    {},
    {
      get: (_target, method) => {
        if (typeof method !== "string" || method === "then") return undefined;
        return async () => {
          telegramCalls.push(method);
          throw new Error("the synthetic Telegram client refuses " + method);
        };
      },
    },
  );
  const config = {
    commands: { ownerAllowFrom: ["telegram:" + kOwner] },
    channels: {
      telegram: {
        enabled: true,
        botToken: kBotId + ":synthetic-bot-token-do-not-leak",
        dmPolicy: "allowlist",
        allowFrom: [kOwner],
        groupPolicy: "allowlist",
        groups: { [kListedForum]: { enabled: false } },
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
  const revision = setup.list().groups.find((group) => group.groupId === kListedForum)?.revision || "";
  await setup.setPolicy({
    groupId: kListedForum,
    body: { mode: "silent", convert: true, title: "Operations Sync" },
    ifMatch: revision,
  });
  const groups = createTelegramGroups({
    openclawDir: OPENCLAW_DIR,
    rootDir: kRootDir,
    telegramApi,
    validatePatch: async () => ({ ok: true, errors: [] }),
    sleep: async () => {},
    log: () => {},
  });
  const configAtStart = fs.readFileSync(configPath, "utf8");
  const router = express.Router();
  registerTelegramGroupRoutes({ app: router, telegramApi, telegramGroups: groups });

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
  app.use(express.json({ limit: "5mb" }));
  app.use((req, _res, next) => {
    requests.push({ method: req.method, path: req.path, url: req.originalUrl });
    next();
  });
  app.use((req, res, next) => router(req, res, next));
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
    telegramCalls,
    configAtStart,
    readConfigText: () => fs.readFileSync(configPath, "utf8"),
    close: async () => {
      await new Promise((resolve) => server.close(resolve));
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
};

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const fixture = await createDiscoveryImportFixture({ port: Number(process.env.PORT || 0) });
  const stop = async () => {
    await fixture.close();
    process.exit(0);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  console.log(fixture.url);
}
