const fs = require("fs");
const os = require("os");
const path = require("path");
const express = require("express");
const request = require("supertest");

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "alphaclaw-tg-discovery-import-"));
process.env.ALPHACLAW_ROOT_DIR = tmpRoot;

const { OPENCLAW_DIR, kRootDir } = require("../../lib/server/constants");
const {
  buildOwnedKeys,
  createTelegramGroups,
  resolveStatePaths,
  shortHash,
} = require("../../lib/server/telegram-groups");
const adminManifest = require("../../lib/server/admin-manifest");
const { registerTelegramGroupRoutes } = require("../../lib/server/routes/telegram-groups");
const { kTelegramGroupErrors } = require("../../lib/server/telegram-groups-errors");
const {
  kMaxSnapshotBytes,
  kMaxGroups,
  kMaxTopicsPerGroup,
  kMaxTitleLength,
  sanitizeDisplayTitle,
  validateDiscoverySnapshot,
  createTelegramDiscoveryStore,
} = require("../../lib/server/telegram-discovery-import");

const kFixturePath = path.join(__dirname, "../fixtures/telegram-discovery.v1.synthetic.json");
const loadSyntheticFixture = () => JSON.parse(fs.readFileSync(kFixturePath, "utf8"));

const kOwner = "11001";
const kBotId = "100001";
const kListedForum = "-1009900001001";
const kListedBasic = "-990001003";
const kUnlistedArchive = "-1009900001002";
const kMigratedTarget = "-1009900001004";
const kUnselectedMigration = "-990001005";
const kArchiveBasic = "-990001007";

const kConfigPath = path.join(OPENCLAW_DIR, "openclaw.json");
const kAlphaclawConfigPath = path.join(OPENCLAW_DIR, "alphaclaw.json");

const kForbiddenFields = [
  "username",
  "phone",
  "session",
  "sessionString",
  "apiHash",
  "accessHash",
  "lastPreview",
  "lastSenderName",
  "messages",
  "participants",
  "memberCount",
  "members",
  "hasWintermuteBot",
  "isSoloWithWintermute",
  "enabled",
  "allowedGroupIds",
  "openclawSessionKey",
  "unreadCount",
  "readInboxMaxId",
];

const kApprovedOwned = buildOwnedKeys({ mode: "approved", owners: [kOwner], trusted: [] });
const kSilentOwned = buildOwnedKeys({ mode: "silent", owners: [kOwner], trusted: [] });

const baseConfig = () => ({
  commands: { ownerAllowFrom: ["telegram:" + kOwner] },
  gateway: { reload: { mode: "hybrid" } },
  channels: {
    telegram: {
      enabled: true,
      botToken: kBotId + ":synthetic-token-fixture",
      dmPolicy: "allowlist",
      allowFrom: [kOwner],
      groupPolicy: "allowlist",
      groups: {
        [kListedForum]: kApprovedOwned,
        [kListedBasic]: kSilentOwned,
      },
      accounts: {
        default: {
          enabled: true,
          botToken: kBotId + ":synthetic-token-fixture",
          dmPolicy: "allowlist",
          allowFrom: [kOwner],
          groupPolicy: "allowlist",
          groups: {
            [kListedForum]: kApprovedOwned,
            [kListedBasic]: kSilentOwned,
          },
        },
        "bot-b": {
          enabled: true,
          botToken: "200002:synthetic-token-b",
          dmPolicy: "allowlist",
          allowFrom: [kOwner],
          groupPolicy: "allowlist",
          groups: {
            [kUnlistedArchive]: { enabled: false },
          },
        },
      },
    },
  },
});

const baseState = () => ({
  version: 1,
  owners: [kOwner],
  groups: {
    [kListedForum]: {
      mode: "approved",
      hash: shortHash(kApprovedOwned),
      title: "Bot Live Operations Title",
      trusted: [],
      updatedAt: "2026-12-20T18:00:00.000Z",
    },
    [kListedBasic]: {
      mode: "silent",
      hash: shortHash(kSilentOwned),
      title: "Bot Old Launch Room",
      trusted: [],
      updatedAt: "2026-12-20T17:00:00.000Z",
    },
  },
  blockedSenders: [],
  seen: {},
  migrations: {},
});

const seedDiskState = () => {
  fs.rmSync(path.join(kRootDir, "telegram"), { recursive: true, force: true });
  fs.rmSync(OPENCLAW_DIR, { recursive: true, force: true });
  fs.mkdirSync(OPENCLAW_DIR, { recursive: true });
  fs.writeFileSync(kConfigPath, JSON.stringify(baseConfig(), null, 2) + "\n");
  fs.writeFileSync(kAlphaclawConfigPath, JSON.stringify({ version: 1, features: {} }, null, 2) + "\n");
  const { dir, statePath } = resolveStatePaths(kRootDir);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(statePath, JSON.stringify(baseState(), null, 2) + "\n");
};

const listTreeFiles = (dir, base = dir) => {
  if (!fs.existsSync(dir)) return [];
  const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  const out = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listTreeFiles(full, base));
    else out.push(path.relative(base, full));
  }
  return out;
};

const snapshotDiskBytes = () => {
  const { statePath } = resolveStatePaths(kRootDir);
  return {
    openclaw: fs.readFileSync(kConfigPath),
    alphaclaw: fs.readFileSync(kAlphaclawConfigPath),
    groupRules: fs.readFileSync(statePath),
    rootFiles: listTreeFiles(kRootDir),
    openclawFiles: listTreeFiles(OPENCLAW_DIR),
  };
};

const makeTelegramApiSpy = () => {
  const calls = [];
  const api = new Proxy(
    {},
    {
      get(_target, prop) {
        if (typeof prop === "symbol" || prop === "then") return undefined;
        return vi.fn((...args) => {
          calls.push({ method: String(prop), args });
          throw new Error("Unexpected Telegram API call: " + String(prop));
        });
      },
    },
  );
  return { api, calls };
};

const createApp = ({ actor = null, now = () => Date.parse("2026-12-20T20:30:00.000Z") } = {}) => {
  const app = express();
  app.use(express.json({ limit: "5mb" }));
  if (actor) {
    app.use((req, _res, next) => {
      req.alphaclawActor = actor;
      next();
    });
  }
  const telegramSpy = makeTelegramApiSpy();
  const readGatewayRpc = vi.fn(async () => null);
  const groups = createTelegramGroups({
    openclawDir: OPENCLAW_DIR,
    rootDir: kRootDir,
    telegramApi: telegramSpy.api,
    readGatewayRpc,
    log: () => {},
  });
  const discoveryStore = createTelegramDiscoveryStore({ now });
  registerTelegramGroupRoutes({
    app,
    telegramApi: telegramSpy.api,
    telegramGroups: groups,
    discoveryStore,
    readGatewayRpc,
  });
  return { app, groups, discoveryStore, telegramSpy, readGatewayRpc };
};

const expectProblem = (res, code) => {
  const entry = kTelegramGroupErrors[code];
  expect(res.status).toBe(entry.status);
  expect(res.headers["content-type"]).toMatch(/application\/problem\+json/);
  expect(res.headers["cache-control"]).toBe("private, no-store");
  expect(res.body).toMatchObject({
    code,
    title: entry.title,
    status: entry.status,
    fix: entry.fix,
    retry: entry.retry,
    sideEffects: "none",
  });
  expect(res.body.type).toBe(
    "https://github.com/garrytan/alphaclaw/blob/main/lib/setup/skills/alphaclaw-admin/telegram.md#" + code,
  );
};

const collectAllKeys = (node, acc = new Set()) => {
  if (Array.isArray(node)) {
    for (const item of node) collectAllKeys(item, acc);
  } else if (node && typeof node === "object") {
    for (const key of Object.keys(node)) {
      acc.add(key);
      collectAllKeys(node[key], acc);
    }
  }
  return acc;
};

beforeEach(() => {
  seedDiskState();
});

afterAll(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe("telegram-discovery-import module purity and unit invariants", () => {
  it("contains zero file access or network code", () => {
    const source = fs.readFileSync(
      path.join(__dirname, "../../lib/server/telegram-discovery-import.js"),
      "utf8",
    );
    expect(source).not.toMatch(/require\(["'](?:node:)?(?:fs|http|https|net|tls|dns|child_process|undici)["']\)/);
    expect(source).not.toMatch(/\bfetch\s*\(/);
    expect(source).toMatch(/live bot check is not part of this piece/i);
  });

  it("sanitizes control, BiDi direction-override, invisible, look-alike characters, and caps length", () => {
    const bidi = sanitizeDisplayTitle("Ops\u202Egpj.exe\u2066Room");
    expect(bidi.text).toBe("Opsgpj.exeRoom");
    expect(bidi.warnings).toContain("stripped_bidi");

    const invisible = sanitizeDisplayTitle("Launch\u200B\uFEFF\u00AD\u3164Ops");
    expect(invisible.text).toBe("LaunchOps");
    expect(invisible.warnings).toContain("stripped_invisible");

    const controls = sanitizeDisplayTitle("Line1\x00\n\t\r\x1bLine2");
    expect(controls.text).toBe("Line1 Line2");
    expect(controls.warnings).toContain("stripped_control");

    const fullwidth = sanitizeDisplayTitle("Ａｄｍｉｎ 𝐎𝐩𝐬");
    expect(fullwidth.text).toBe("Admin Ops");
    expect(fullwidth.warnings).toContain("normalized_lookalike");

    const homoglyph = sanitizeDisplayTitle("L\u0430unch Ops");
    expect(homoglyph.text).toBe("L\u0430unch Ops");
    expect(homoglyph.warnings).toContain("mixed_script_lookalike");

    const pureCyrillic = sanitizeDisplayTitle("Команда запуска");
    expect(pureCyrillic.text).toBe("Команда запуска");
    expect(pureCyrillic.warnings).toEqual([]);

    const longEmoji = "🚀".repeat(kMaxTitleLength + 20);
    const capped = sanitizeDisplayTitle(longEmoji);
    expect(Array.from(capped.text).length).toBe(kMaxTitleLength);
    expect(capped.text.endsWith("…")).toBe(true);
    expect(capped.warnings).toContain("truncated");
  });

  it("synthetic fixture itself contains zero forbidden fields", () => {
    const fixture = loadSyntheticFixture();
    const keys = collectAllKeys(fixture);
    for (const field of kForbiddenFields) {
      expect(keys.has(field), "forbidden field in fixture: " + field).toBe(false);
    }
    const normalized = validateDiscoverySnapshot(fixture);
    expect(normalized.groups).toHaveLength(6);
    expect(normalized.topicsByChatId[kListedForum].topics).toHaveLength(125);
  });

  it("rejects mismatched kind/chatId ranges, non-numeric chatIds, bad topicIds, bad timestamps, and bounds grants per account", () => {
    expect(() =>
      validateDiscoverySnapshot({
        schemaVersion: 1,
        channel: "telegram",
        grantId: "g_bad_id",
        groups: [{ chatId: "@public_username", kind: "supergroup", title: "Bad" }],
      }),
    ).toThrow(/canonical Telegram group id/);

    expect(() =>
      validateDiscoverySnapshot({
        schemaVersion: 1,
        channel: "telegram",
        grantId: "g_mismatch_1",
        groups: [{ chatId: kListedForum, kind: "basic_group", title: "Wrong Kind" }],
      }),
    ).toThrow(/basic_group range/);

    expect(() =>
      validateDiscoverySnapshot({
        schemaVersion: 1,
        channel: "telegram",
        grantId: "g_mismatch_2",
        groups: [{ chatId: kListedBasic, kind: "forum", title: "Wrong Kind" }],
      }),
    ).toThrow("supergroup/forum");

    expect(() =>
      validateDiscoverySnapshot({
        schemaVersion: 1,
        channel: "telegram",
        grantId: "g_bad_topic",
        groups: [{ chatId: kListedForum, kind: "forum", title: "Forum" }],
        topicsByChatId: { [kListedForum]: { topics: [{ topicId: 0, title: "Zero" }] } },
      }),
    ).toThrow(/positive 32-bit integer/);

    expect(() =>
      validateDiscoverySnapshot({
        schemaVersion: 1,
        channel: "telegram",
        grantId: "g_bad_time",
        fetchedAt: "yesterday",
        groups: [],
      }),
    ).toThrow(/ISO-8601/);

    // Contradictory complete:true + missedPages:true normalizes complete to false.
    const partial = validateDiscoverySnapshot({
      schemaVersion: 1,
      channel: "telegram",
      grantId: "g_partial",
      complete: true,
      missedPages: true,
      partialReason: "stalled_cursor",
      groups: [],
    });
    expect(partial.complete).toBe(false);
    expect(partial.missedPages).toBe(true);
    expect(partial.partialReason).toBe("stalled_cursor");

    // RAM store evicts oldest grant when maxGrantsPerAccount is exceeded.
    let tick = Date.parse("2026-12-20T20:00:00Z");
    const store = createTelegramDiscoveryStore({
      now: () => (tick += 1000),
      maxGrantsPerAccount: 2,
    });
    for (const grantId of ["g_1", "g_2", "g_3"]) {
      store.importSnapshot({
        botAccountId: "default",
        snapshot: { schemaVersion: 1, channel: "telegram", grantId, groups: [] },
      });
    }
    const page = store.listPage({ botAccountId: "default" });
    expect(page.grants.map((g) => g.grantId)).toEqual(["g_2", "g_3"]);
  });

  it("sanitizes hostile titles on both groups and forum topics over HTTP and supports NFKC search", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const before = snapshotDiskBytes();
    try {
      const { app, telegramSpy } = createApp();
      const res = await request(app)
        .post("/api/telegram/groups/discovery-import")
        .send({
          schemaVersion: 1,
          channel: "telegram",
          grantId: "grnt_titles",
          groups: [
            {
              chatId: kListedForum,
              kind: "forum",
              title: "Ａｄｍｉｎ\u202E\u200B Room\nHidden",
              folder: "main",
            },
            {
              chatId: kUnlistedArchive,
              kind: "supergroup",
              title: "L\u0430unch Ops",
              folder: "archive",
            },
          ],
          topicsByChatId: {
            [kListedForum]: {
              topics: [
                { topicId: 1, title: "\u202EGeneral\u200B", isGeneral: true, closed: false, hidden: true },
                { topicId: 5, title: "Ｏｐｓ\x00Topic", isGeneral: false, closed: false, hidden: false },
              ],
            },
          },
        });
      expect(res.status).toBe(200);

      const listed = await request(app).get("/api/telegram/groups/discovery-import?q=" + encodeURIComponent("Admin Room"));
      expect(listed.status).toBe(200);
      expect(listed.body.items).toHaveLength(1);
      expect(listed.body.items[0].display.title).toBe("Admin Room Hidden");
      expect(listed.body.items[0].display.warnings).toEqual(
        expect.arrayContaining(["stripped_bidi", "stripped_invisible", "stripped_control", "normalized_lookalike"]),
      );
      expect(listed.body.items[0].topics[0]).toMatchObject({
        topicId: 1,
        title: "General",
        warnings: ["stripped_bidi", "stripped_invisible"],
      });
      expect(listed.body.items[0].topics[1]).toMatchObject({
        topicId: 5,
        title: "Ops Topic",
        warnings: ["stripped_control", "normalized_lookalike"],
      });

      const homoglyphRes = await request(app).get(
        "/api/telegram/groups/discovery-import?chatId=" + kUnlistedArchive,
      );
      expect(homoglyphRes.body.items[0].display.warnings).toContain("mixed_script_lookalike");

      expect(snapshotDiskBytes()).toEqual(before);
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(telegramSpy.calls).toEqual([]);
    } finally {
      fetchSpy.mockRestore();
    }
  });
});

describe("telegram-discovery.v1 routes and edge-case matrix", () => {
  it("imports synthetic fixture, preserves archive-only chats, same-named groups, migrations, General/closed/hidden/>100 topics, and paginates groups and topics", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const before = snapshotDiskBytes();
    try {
      const { app, telegramSpy, readGatewayRpc } = createApp();
      const fixture = loadSyntheticFixture();

      const imported = await request(app)
        .post("/api/telegram/groups/discovery-import")
        .send({ accountId: "default", snapshot: fixture });
      expect(imported.status).toBe(200);
      expect(imported.headers["cache-control"]).toBe("private, no-store");
      expect(imported.body).toMatchObject({
        ok: true,
        action: "imported",
        replaced: false,
        revoked: false,
        botAccountId: "default",
        grantId: "grnt_synthetic_v1_001",
        displayOnly: true,
        counts: { groups: 6, forums: 2, topics: 127 },
      });

      const page1 = await request(app)
        .get("/api/telegram/groups/discovery-import?accountId=default&page=1&pageSize=2&topicsPageSize=0");
      expect(page1.status).toBe(200);
      expect(page1.headers["cache-control"]).toBe("private, no-store");
      expect(page1.body.displayOnly).toBe(true);
      expect(page1.body.liveBotCheckPerformed).toBe(false);
      expect(page1.body.pagination).toEqual({
        page: 1,
        pageSize: 2,
        total: 6,
        totalPages: 3,
        hasMore: true,
        nextPage: 2,
      });
      const page2 = await request(app)
        .get("/api/telegram/groups/discovery-import?accountId=default&page=2&pageSize=2&topicsPageSize=0");
      const page3 = await request(app)
        .get("/api/telegram/groups/discovery-import?accountId=default&page=3&pageSize=2&topicsPageSize=0");
      const allIds = [...page1.body.items, ...page2.body.items, ...page3.body.items].map((r) => r.chatId);
      expect(new Set(allIds).size).toBe(6);

      // Same-named groups (active + archived) are both kept and disambiguated by chatId and folder.
      const sameName = await request(app)
        .get("/api/telegram/groups/discovery-import?q=" + encodeURIComponent("Operations Sync") + "&topicsPageSize=0");
      expect(sameName.status).toBe(200);
      expect(sameName.body.items.map((r) => [r.chatId, r.folder, r.kind])).toEqual([
        [kListedForum, "main", "forum"],
        [kUnlistedArchive, "archive", "supergroup"],
      ]);

      // Archive-only chats filter cleanly.
      const archiveOnly = await request(app)
        .get("/api/telegram/groups/discovery-import?folder=archive&topicsPageSize=0");
      expect(archiveOnly.status).toBe(200);
      expect(archiveOnly.body.items.map((r) => r.chatId).sort()).toEqual(
        [kUnlistedArchive, kArchiveBasic, kUnselectedMigration].sort(),
      );

      // Migration: both selected vs unselected counterpart.
      const all = await request(app)
        .get("/api/telegram/groups/discovery-import?pageSize=50&topicsPageSize=0");
      const byId = Object.fromEntries(all.body.items.map((r) => [r.chatId, r]));
      expect(byId[kListedBasic]).toMatchObject({
        deactivated: true,
        migrated: true,
        migratedToChatId: kMigratedTarget,
        migrationHint: "looks_moved",
      });
      expect(byId[kMigratedTarget]).toMatchObject({
        deactivated: false,
        migrated: true,
        migratedFromChatId: kListedBasic,
        migratedToChatId: null,
        topicSummary: {
          total: 2,
          complete: false,
          missedPages: true,
          partialReason: "page_cap_reached",
        },
      });
      expect(byId[kUnselectedMigration]).toMatchObject({
        deactivated: true,
        migrated: true,
        migratedToChatId: null,
        migrationHint: "target_not_shared",
      });

      // Bot status vs Visible to you separation + bot title precedence.
      expect(byId[kListedForum].visibleToYou).toMatchObject({
        visible: true,
        label: "Visible to you (user)",
        directoryAccountId: "tg_acct_synthetic_1001",
        directoryAccountLabel: "Synthetic Personal Account",
      });
      expect(byId[kListedForum].botStatus).toEqual({
        status: "listed",
        botAccountId: "default",
        liveChecked: false,
        listed: true,
        inConfig: true,
        mode: "approved",
        botTitle: "Bot Live Operations Title",
        approvableByImport: false,
      });
      expect(byId[kListedForum].display).toMatchObject({
        title: "Operations Sync",
        preferredTitle: "Bot Live Operations Title",
        preferredTitleSource: "bot_listed",
      });

      expect(byId[kUnlistedArchive].botStatus).toEqual({
        status: "not_listed",
        botAccountId: "default",
        liveChecked: false,
        listed: false,
        inConfig: false,
        mode: null,
        botTitle: null,
        approvableByImport: false,
      });
      expect(byId[kUnlistedArchive].display).toMatchObject({
        title: "Operations Sync",
        preferredTitle: "Operations Sync",
        preferredTitleSource: "user_discovery",
      });

      // Forum >100 topics: General (hidden), closed topics, and topic pagination across 125 topics.
      const t1 = await request(app).get(
        "/api/telegram/groups/discovery-import?chatId=" + kListedForum + "&topicsPage=1&topicsPageSize=50",
      );
      const t2 = await request(app).get(
        "/api/telegram/groups/discovery-import?chatId=" + kListedForum + "&topicsPage=2&topicsPageSize=50",
      );
      const t3 = await request(app).get(
        "/api/telegram/groups/discovery-import?chatId=" + kListedForum + "&topicsPage=3&topicsPageSize=50",
      );
      expect(t1.body.items).toHaveLength(1);
      expect(t1.body.items[0].topicSummary).toMatchObject({
        total: 125,
        closedCount: 2,
        hiddenCount: 1,
        hasGeneral: true,
        complete: true,
        missedPages: false,
      });
      expect(t1.body.items[0].topics[0]).toEqual({
        topicId: 1,
        title: "General",
        isGeneral: true,
        closed: false,
        hidden: true,
      });
      expect(t1.body.items[0].topics.find((t) => t.topicId === 42)).toEqual({
        topicId: 42,
        title: "Incidents",
        isGeneral: false,
        closed: true,
        hidden: false,
      });
      expect(t1.body.items[0].topicsPagination).toEqual({
        page: 1,
        pageSize: 50,
        total: 125,
        totalPages: 3,
        hasMore: true,
        nextPage: 2,
      });
      expect(t3.body.items[0].topics).toHaveLength(25);
      expect(t3.body.items[0].topicsPagination).toEqual({
        page: 3,
        pageSize: 50,
        total: 125,
        totalPages: 3,
        hasMore: false,
        nextPage: null,
      });
      const collectedTopicIds = [
        ...t1.body.items[0].topics,
        ...t2.body.items[0].topics,
        ...t3.body.items[0].topics,
      ].map((t) => t.topicId);
      expect(new Set(collectedTopicIds).size).toBe(125);

      // Search matches topic title as well.
      const topicSearch = await request(app)
        .get("/api/telegram/groups/discovery-import?q=Incidents&topicsPageSize=0");
      expect(topicSearch.status).toBe(200);
      expect(topicSearch.body.items.map((r) => r.chatId)).toEqual([kListedForum]);
      expect(topicSearch.body.items[0].matchedTopicIds).toEqual([42]);

      // Proof 2 (before GET /api/telegram/groups): zero outbound requests and zero gateway RPCs during import/list.
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(telegramSpy.calls).toEqual([]);
      expect(readGatewayRpc).not.toHaveBeenCalled();

      // Display-only guarantee: GET /api/telegram/groups still lists ONLY the 2 originally configured groups.
      const serverGroups = await request(app).get("/api/telegram/groups");
      expect(serverGroups.status).toBe(200);
      expect(serverGroups.body.groups.map((g) => g.groupId).sort()).toEqual(
        [kListedForum, kListedBasic].sort(),
      );

      // Proof 1: config and group-rules state files are byte-identical and no disk cache created.
      expect(snapshotDiskBytes()).toEqual(before);
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(telegramSpy.calls).toEqual([]);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("drops DMs, broadcast channels, monoforums, secret chats, members, and message text fields, and deduplicates duplicate ids and scrubs unselected migration targets", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const before = snapshotDiskBytes();
    try {
      const { app, telegramSpy } = createApp();
      const noisySnapshot = {
        schemaVersion: 1,
        channel: "telegram",
        grantId: "grnt_noisy_001",
        fetchedAt: "2026-12-20T19:45:00Z",
        accountScope: {
          accountId: "tg_acct_noisy",
          label: "Personal",
          username: "@never_keep_this",
          phone: "+15550100",
        },
        session: "secret-session-string",
        sessionString: "secret-session-string-2",
        apiHash: "secret-api-hash",
        messages: [{ text: "top-level private message body" }],
        members: [{ id: 1, name: "Member Secret" }],
        allowedGroupIds: ["-1009900001001"],
        groups: [
          // DM by positive id
          { chatId: "99887766", kind: "dm", title: "Private DM", lastPreview: "secret dm text" },
          { chatId: "55443322", kind: "basic_group", title: "Positive ID Disguised" },
          // Broadcast channel
          { chatId: "-1009900009001", kind: "channel", title: "News Channel" },
          { chatId: "-1009900009002", kind: "supergroup", broadcast: true, megagroup: false, title: "Broadcast Flag" },
          // Monoforum & secret chat
          { chatId: "-3000000000001", kind: "monoforum", title: "Monoforum" },
          { chatId: "-2000000000001", kind: "secret_chat", title: "Secret Chat" },
          // Duplicate group id (older vs newer) + forbidden message/member fields
          {
            chatId: kListedForum,
            kind: "supergroup",
            title: "Stale Name",
            folder: "archive",
            updatedAt: "2026-12-20T18:00:00Z",
            members: [{ id: 55, name: "Member One" }],
            participants: [{ id: 56 }],
            memberCount: 42,
            lastPreview: "secret group message preview",
            lastSenderName: "Alice Secret",
            messages: [{ text: "never keep this message body" }],
            openclawSessionKey: "session-key-must-drop",
            hasWintermuteBot: true,
            isSoloWithWintermute: false,
            enabled: true,
            unreadCount: 9,
            readInboxMaxId: 1234,
            accessHash: "9999999",
          },
          {
            chatId: kListedForum,
            kind: "forum",
            title: "Fresh Forum Name",
            folder: "main",
            updatedAt: "2026-12-20T19:40:00Z",
            text: "another forbidden message field",
            preview: "forbidden preview field",
          },
          // Deactivated basic group pointing at an UNSELECTED migration target
          {
            chatId: kUnselectedMigration,
            kind: "basic_group",
            title: "Migrated Away",
            folder: "archive",
            deactivated: true,
            migrated: true,
            migratedToChatId: "-1009900009999",
          },
        ],
        topicsByChatId: {
          "99887766": {
            topics: [{ topicId: 1, title: "DM Topic Must Drop" }],
          },
          [kUnselectedMigration]: {
            topics: [{ topicId: 1, title: "Non-forum Topic Must Drop" }],
          },
          [kListedForum]: {
            fetchedAt: "2026-12-20T19:44:00Z",
            complete: true,
            messages: [{ text: "bucket message must drop" }],
            topics: [
              {
                topicId: 1,
                title: "General",
                isGeneral: true,
                closed: false,
                hidden: true,
                lastPreview: "topic preview must drop",
                lastSenderName: "Sender Must Drop",
                messages: [{ text: "topic text must drop" }],
                openclawSessionKey: "topic-session-key-must-drop",
              },
              { topicId: 10, title: "First Copy", closed: false, hidden: false },
              { topicId: 10, title: "Second Copy", closed: true, hidden: false },
            ],
          },
        },
      };

      const imp = await request(app)
        .post("/api/telegram/groups/discovery-import")
        .send(noisySnapshot);
      expect(imp.status).toBe(200);
      expect(imp.body.counts).toEqual({ groups: 2, forums: 1, topics: 2 });
      expect(imp.body.dropped).toMatchObject({
        directMessages: 2,
        broadcastChannels: 2,
        monoforums: 1,
        secretChats: 1,
        duplicateGroups: 1,
        invalidTopicBuckets: 2,
        duplicateTopics: 1,
        unselectedMigrationTargets: 1,
      });
      expect(imp.body.dropped.strippedFields).toBeGreaterThan(0);

      const listed = await request(app).get("/api/telegram/groups/discovery-import");
      expect(listed.status).toBe(200);
      expect(listed.body.items.map((r) => r.chatId)).toEqual([kListedForum, kUnselectedMigration]);
      const forumRow = listed.body.items[0];
      expect(forumRow.kind).toBe("forum");
      expect(forumRow.folder).toBe("main");
      expect(forumRow.display.title).toBe("Fresh Forum Name");
      expect(forumRow.topics).toEqual([
        { topicId: 1, title: "General", isGeneral: true, closed: false, hidden: true },
        { topicId: 10, title: "Second Copy", isGeneral: false, closed: true, hidden: false },
      ]);

      // Unselected migration target was scrubbed and never appears anywhere in the serialized output.
      const serialized = JSON.stringify(listed.body);
      expect(serialized).not.toContain("-1009900009999");
      expect(serialized).not.toContain("never_keep_this");
      expect(serialized).not.toContain("secret-session-string");
      expect(serialized).not.toContain("secret group message preview");
      expect(serialized).not.toContain("never keep this message body");
      expect(serialized).not.toContain("Member One");
      expect(serialized).not.toContain("topic preview must drop");
      expect(serialized).not.toContain("topic text must drop");
      expect(serialized).not.toContain("openclawSessionKey");
      expect(serialized).not.toContain("session-key-must-drop");
      expect(serialized).not.toContain("DM Topic Must Drop");
      const responseKeys = collectAllKeys(listed.body);
      for (const field of kForbiddenFields) {
        expect(responseKeys.has(field), "forbidden key leaked: " + field).toBe(false);
      }

      expect(snapshotDiskBytes()).toEqual(before);
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(telegramSpy.calls).toEqual([]);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("replaces an existing grant on second import, purges immediately on revoked snapshot or DELETE, and isolates bot accounts", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const before = snapshotDiskBytes();
    try {
      const { app, telegramSpy } = createApp();
      const fixture = loadSyntheticFixture();

      // Import grant A for default, grant B for default, and grant A for bot-b.
      const r1 = await request(app)
        .post("/api/telegram/groups/discovery-import")
        .send({ accountId: "default", snapshot: fixture });
      expect(r1.status).toBe(200);
      expect(r1.body.action).toBe("imported");

      const grantB = {
        schemaVersion: 1,
        channel: "telegram",
        grantId: "grnt_synthetic_v1_002",
        fetchedAt: "2026-12-20T19:46:00Z",
        groups: [
          { chatId: "-1009900002222", kind: "supergroup", title: "Secondary Grant Room", folder: "main" },
        ],
      };
      expect(
        (await request(app).post("/api/telegram/groups/discovery-import").send({ accountId: "default", snapshot: grantB }))
          .status,
      ).toBe(200);
      expect(
        (await request(app).post("/api/telegram/groups/discovery-import").send({ accountId: "bot-b", snapshot: fixture }))
          .status,
      ).toBe(200);

      // Bot-b sees its own botStatus (kUnlistedArchive is listed on bot-b as custom, while default's kListedForum is NOT listed on bot-b!).
      const botBList = await request(app)
        .get("/api/telegram/groups/discovery-import?accountId=bot-b&chatId=" + kUnlistedArchive);
      expect(botBList.status).toBe(200);
      expect(botBList.body.botAccountId).toBe("bot-b");
      expect(botBList.body.items[0].botStatus).toMatchObject({
        status: "listed",
        botAccountId: "bot-b",
        inConfig: true,
        mode: "custom",
      });
      const botBForum = await request(app)
        .get("/api/telegram/groups/discovery-import?accountId=bot-b&chatId=" + kListedForum + "&topicsPageSize=0");
      expect(botBForum.status).toBe(200);
      expect(botBForum.body.items[0].botStatus).toEqual({
        status: "not_listed",
        botAccountId: "bot-b",
        liveChecked: false,
        listed: false,
        inConfig: false,
        mode: null,
        botTitle: null,
        approvableByImport: false,
      });
      expect(botBForum.body.items[0].display.preferredTitleSource).toBe("user_discovery");

      // Second import for same grant replaces the first completely.
      const replacement = {
        schemaVersion: 1,
        channel: "telegram",
        grantId: fixture.grantId,
        fetchedAt: "2026-12-20T20:00:00Z",
        groups: [
          { chatId: kListedForum, kind: "forum", title: "Operations Sync Renamed", folder: "main" },
        ],
        topicsByChatId: {},
      };
      const r2 = await request(app)
        .post("/api/telegram/groups/discovery-import")
        .send({ accountId: "default", snapshot: replacement });
      expect(r2.status).toBe(200);
      expect(r2.body).toMatchObject({ action: "replaced", replaced: true, counts: { groups: 1, forums: 1, topics: 0 } });

      const afterReplace = await request(app)
        .get("/api/telegram/groups/discovery-import?accountId=default&grantId=" + fixture.grantId);
      expect(afterReplace.body.items.map((r) => [r.chatId, r.display.title])).toEqual([
        [kListedForum, "Operations Sync Renamed"],
      ]);

      // Revoked tombstone purges ONLY that grant immediately, ignoring any stale groups array.
      const revoked = await request(app)
        .post("/api/telegram/groups/discovery-import?accountId=default")
        .send({
          schemaVersion: 1,
          channel: "telegram",
          grantId: fixture.grantId,
          accountId: "tg_acct_synthetic_1001",
          revoked: true,
          revokedAt: "2026-12-20T20:10:00Z",
          groups: [{ chatId: kListedForum, kind: "forum", title: "Must Not Persist" }],
        });
      expect(revoked.status).toBe(200);
      expect(revoked.headers["cache-control"]).toBe("private, no-store");
      expect(revoked.body).toMatchObject({
        ok: true,
        action: "revoked_purged",
        revoked: true,
        purged: true,
        grantId: fixture.grantId,
        remainingGrants: 1,
      });

      const afterRevokeDefault = await request(app).get("/api/telegram/groups/discovery-import?accountId=default");
      expect(afterRevokeDefault.body.grants.map((g) => g.grantId)).toEqual(["grnt_synthetic_v1_002"]);
      expect(afterRevokeDefault.body.items.map((r) => r.chatId)).toEqual(["-1009900002222"]);

      // Bot-b's copy of fixture.grantId was NOT touched by default's revocation.
      const botBAfter = await request(app).get("/api/telegram/groups/discovery-import?accountId=bot-b");
      expect(botBAfter.body.grants.map((g) => g.grantId)).toEqual([fixture.grantId]);

      // DELETE with a specific grantId removes only that grant; deleting an already-absent grant is idempotent.
      const delMissing = await request(app)
        .delete("/api/telegram/groups/discovery-import?accountId=default&grantId=" + fixture.grantId);
      expect(delMissing.status).toBe(200);
      expect(delMissing.headers["cache-control"]).toBe("private, no-store");
      expect(delMissing.body).toMatchObject({ purged: false, purgedGrants: [], remainingGrants: 1 });

      // DELETE purges remaining grants for default while leaving bot-b untouched.
      const del = await request(app).delete("/api/telegram/groups/discovery-import?accountId=default");
      expect(del.status).toBe(200);
      expect(del.headers["cache-control"]).toBe("private, no-store");
      expect(del.body).toMatchObject({
        ok: true,
        displayOnly: true,
        botAccountId: "default",
        purged: true,
        purgedGrants: ["grnt_synthetic_v1_002"],
        remainingGrants: 0,
      });

      const emptyDefault = await request(app).get("/api/telegram/groups/discovery-import?accountId=default");
      expect(emptyDefault.body.items).toEqual([]);
      expect(emptyDefault.body.grants).toEqual([]);
      expect((await request(app).get("/api/telegram/groups/discovery-import?accountId=bot-b")).body.items).toHaveLength(6);

      expect(snapshotDiskBytes()).toEqual(before);
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(telegramSpy.calls).toEqual([]);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("rejects wrong or missing schema version, bad channel/grantId/folder, oversize inputs, and reserved keys", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const before = snapshotDiskBytes();
    try {
      const { app, telegramSpy } = createApp();

      // Wrong or missing schemaVersion
      expectProblem(
        await request(app).post("/api/telegram/groups/discovery-import").send({ channel: "telegram", grantId: "g1", groups: [] }),
        "invalid_input",
      );
      expectProblem(
        await request(app).post("/api/telegram/groups/discovery-import").send({ schemaVersion: 2, channel: "telegram", grantId: "g1", groups: [] }),
        "invalid_input",
      );
      expectProblem(
        await request(app).post("/api/telegram/groups/discovery-import").send({ schemaVersion: "1", channel: "telegram", grantId: "g1", groups: [] }),
        "invalid_input",
      );
      // Wrong channel & traversal grantId & custom folder
      expectProblem(
        await request(app).post("/api/telegram/groups/discovery-import").send({ schemaVersion: 1, channel: "discord", grantId: "g1", groups: [] }),
        "invalid_input",
      );
      expectProblem(
        await request(app).post("/api/telegram/groups/discovery-import").send({ schemaVersion: 1, channel: "telegram", grantId: "../escape", groups: [] }),
        "invalid_input",
      );
      expectProblem(
        await request(app).post("/api/telegram/groups/discovery-import").send({
          schemaVersion: 1,
          channel: "telegram",
          grantId: "g1",
          groups: [{ chatId: kListedForum, kind: "supergroup", title: "Bad Folder", folder: "CustomUI" }],
        }),
        "invalid_input",
      );

      // Reserved keys (__proto__, constructor, prototype) in JSON body and query params
      for (const rawJson of [
        '{"schemaVersion":1,"channel":"telegram","grantId":"g1","groups":[],"__proto__":{"polluted":true}}',
        '{"schemaVersion":1,"channel":"telegram","grantId":"g1","groups":[{"chatId":"-1009900001001","kind":"supergroup","title":"X","constructor":{"polluted":true}}]}',
        '{"schemaVersion":1,"channel":"telegram","grantId":"g1","groups":[],"topicsByChatId":{"prototype":{}}}',
      ]) {
        const res = await request(app)
          .post("/api/telegram/groups/discovery-import")
          .set("Content-Type", "application/json")
          .send(rawJson);
        expectProblem(res, "invalid_input");
      }
      expectProblem(await request(app).get("/api/telegram/groups/discovery-import?accountId=__proto__"), "invalid_input");
      expectProblem(await request(app).get("/api/telegram/groups/discovery-import?grantId=constructor"), "invalid_input");
      expectProblem(await request(app).delete("/api/telegram/groups/discovery-import?grantId=prototype"), "invalid_input");
      expect(Object.prototype.hasOwnProperty.call(Object.prototype, "polluted")).toBe(false);

      // Oversize document (> kMaxSnapshotBytes)
      const hugeRaw = JSON.stringify({
        schemaVersion: 1,
        channel: "telegram",
        grantId: "grnt_huge",
        groups: [{ chatId: kListedForum, kind: "supergroup", title: "X".repeat(kMaxSnapshotBytes + 100) }],
      });
      expectProblem(
        await request(app)
          .post("/api/telegram/groups/discovery-import")
          .set("Content-Type", "application/json")
          .send(hugeRaw),
        "payload_too_large",
      );

      // Oversize group count (> kMaxGroups)
      const tooManyGroups = Array.from({ length: kMaxGroups + 1 }, (_, i) => ({
        chatId: String(-1009900010000 - i),
        kind: "supergroup",
        title: "G" + i,
      }));
      expectProblem(
        await request(app)
          .post("/api/telegram/groups/discovery-import")
          .send({ schemaVersion: 1, channel: "telegram", grantId: "grnt_many_groups", groups: tooManyGroups }),
        "payload_too_large",
      );

      // Oversize topic count (> kMaxTopicsPerGroup)
      const tooManyTopics = Array.from({ length: kMaxTopicsPerGroup + 1 }, (_, i) => ({
        topicId: i + 1,
        title: "T" + i,
      }));
      expectProblem(
        await request(app)
          .post("/api/telegram/groups/discovery-import")
          .send({
            schemaVersion: 1,
            channel: "telegram",
            grantId: "grnt_many_topics",
            groups: [{ chatId: kListedForum, kind: "forum", title: "Huge Forum" }],
            topicsByChatId: { [kListedForum]: { topics: tooManyTopics } },
          }),
        "payload_too_large",
      );

      expect(snapshotDiskBytes()).toEqual(before);
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(telegramSpy.calls).toEqual([]);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("refuses the agent actor on POST, GET, and DELETE with 403 humans_only and Cache-Control private, no-store", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const before = snapshotDiskBytes();
    try {
      const { app, telegramSpy } = createApp({ actor: { type: "agent" } });
      const fixture = loadSyntheticFixture();

      expectProblem(
        await request(app).post("/api/telegram/groups/discovery-import").send({ snapshot: fixture }),
        "humans_only",
      );
      expectProblem(
        await request(app).get("/api/telegram/groups/discovery-import"),
        "humans_only",
      );
      expectProblem(
        await request(app).delete("/api/telegram/groups/discovery-import"),
        "humans_only",
      );

      expect(snapshotDiskBytes()).toEqual(before);
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(telegramSpy.calls).toEqual([]);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("supports stringified snapshot envelopes, partiality flags, status/kind/deactivated filters, fail-closed corrupt state, and denied manifest tiers", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const before = snapshotDiskBytes();
    try {
      for (const method of ["POST", "GET", "DELETE"]) {
        const op = adminManifest.findOp(method, "/api/telegram/groups/discovery-import");
        expect(op, method + " manifest op").toBeTruthy();
        expect(op.tier).toBe("denied");
      }

      const { app, telegramSpy } = createApp();
      const fixture = loadSyntheticFixture();
      const partialSnapshot = {
        ...fixture,
        grantId: "grnt_partial_001",
        complete: false,
        missedPages: true,
        partialReason: "flood_wait",
      };

      // Import as JSON string inside envelope
      const imp = await request(app)
        .post("/api/telegram/groups/discovery-import")
        .send({ accountId: "default", snapshot: JSON.stringify(partialSnapshot) });
      expect(imp.status).toBe(200);
      expect(imp.body).toMatchObject({
        complete: false,
        missedPages: true,
        partialReason: "flood_wait",
      });

      // Filter by botStatus, kind, and includeDeactivated
      const listedOnly = await request(app)
        .get("/api/telegram/groups/discovery-import?botStatus=listed&topicsPageSize=0");
      expect(listedOnly.status).toBe(200);
      expect(listedOnly.body.grants[0]).toMatchObject({
        grantId: "grnt_partial_001",
        complete: false,
        missedPages: true,
        partialReason: "flood_wait",
      });
      expect(listedOnly.body.items.map((r) => r.chatId).sort()).toEqual(
        [kListedForum, kListedBasic].sort(),
      );

      const unlistedOnly = await request(app)
        .get("/api/telegram/groups/discovery-import?botStatus=not_listed&topicsPageSize=0");
      expect(unlistedOnly.body.items.map((r) => r.chatId).sort()).toEqual(
        [kUnlistedArchive, kMigratedTarget, kUnselectedMigration, kArchiveBasic].sort(),
      );

      const activeForums = await request(app)
        .get("/api/telegram/groups/discovery-import?kind=forum&includeDeactivated=false&topicsPageSize=0");
      expect(activeForums.body.items.map((r) => r.chatId).sort()).toEqual(
        [kListedForum, kMigratedTarget].sort(),
      );

      // Reserved key inside stringified snapshot envelope and oversize stringified snapshot rejected
      expectProblem(
        await request(app)
          .post("/api/telegram/groups/discovery-import")
          .send({
            snapshot: '{"schemaVersion":1,"channel":"telegram","grantId":"g_s","groups":[],"__proto__":{"polluted":true}}',
          }),
        "invalid_input",
      );
      expectProblem(
        await request(app)
          .post("/api/telegram/groups/discovery-import")
          .send({
            snapshot: JSON.stringify({
              schemaVersion: 1,
              channel: "telegram",
              grantId: "g_huge_str",
              groups: [{ chatId: kListedForum, kind: "supergroup", title: "A".repeat(kMaxSnapshotBytes + 10) }],
            }),
          }),
        "payload_too_large",
      );

      // Reserved key in DELETE body rejected
      expectProblem(
        await request(app)
          .delete("/api/telegram/groups/discovery-import")
          .set("Content-Type", "application/json")
          .send('{"__proto__":{"polluted":true}}'),
        "invalid_input",
      );

      expect(snapshotDiskBytes()).toEqual(before);

      // Corrupt openclaw.json fails closed with 503 config_unreadable and Cache-Control private, no-store
      fs.writeFileSync(kConfigPath, "{not-valid-json");
      const badCfg = await request(app).get("/api/telegram/groups/discovery-import");
      expectProblem(badCfg, "config_unreadable");

      // Restore config, corrupt group-rules.json -> 503 rules_unreadable
      fs.writeFileSync(kConfigPath, before.openclaw);
      const { statePath } = resolveStatePaths(kRootDir);
      fs.writeFileSync(statePath, "[]\n");
      const badRules = await request(app).get("/api/telegram/groups/discovery-import");
      expectProblem(badRules, "rules_unreadable");

      expect(fetchSpy).not.toHaveBeenCalled();
      expect(telegramSpy.calls).toEqual([]);
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
