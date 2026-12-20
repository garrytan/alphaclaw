const { execFileSync } = require("child_process");
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { EventEmitter } = require("events");
const express = require("express");
const request = require("supertest");
const { kLogoutEvent } = require("../../lib/server/logout-sockets");

const {
  kForbiddenSnapshotKeys,
  kBotStatusLabels,
  kDualLabels,
  makeRamCacheKey,
  sanitizeDisplayText,
  validateDirectorySnapshot,
  createTelegramDirectorySnapshotStore,
  buildPolicySaveBodyWithoutSnapshotTitle,
} = require("../../lib/server/telegram-directory-snapshot");
const { registerTelegramDirectoryRoutes } = require("../../lib/server/routes/telegram-directory");
const { createAgentAdminEnforcement } = require("../../lib/server/agent-admin/enforcement");
const { createTelegramGroups } = require("../../lib/server/telegram-groups");
const manifest = require("../../lib/server/admin-manifest");

const kFixtureDir = path.join(__dirname, "..", "fixtures", "ghome-directory-289045");
const kSnapshotPath = path.join(kFixtureDir, "telegram-discovery.v1.synthetic.json");
const kVectorsPath = path.join(kFixtureDir, "telegram-discovery.v1.test-vectors.json");

const kExpectedSnapshotSha256 =
  "f92f0c62b14873ea21581531c8daf3bada2b2865a110912b2840789089eb9657";
const kExpectedVectorsSha256 =
  "d03fcf1053d5ce9552c80969a9fd4f66ad039db5f8e47d2887f2046d4a9b3544";
const kFixedTestNow = () => Date.parse("2026-12-20T20:30:00.000Z");

const sha256File = (filePath) =>
  crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");

const listTree = (dir, base = dir) => {
  const entries = [];
  for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, item.name);
    const rel = path.relative(base, full);
    if (item.isDirectory()) {
      entries.push(rel + "/");
      entries.push(...listTree(full, base));
    } else {
      entries.push(rel);
    }
  }
  return entries.sort();
};

const loadFrozenSnapshot = () => JSON.parse(fs.readFileSync(kSnapshotPath, "utf8"));
const loadFrozenVectors = () => JSON.parse(fs.readFileSync(kVectorsPath, "utf8"));

describe("PR-A1: RAM-only telegram-discovery.v1 snapshot consumer", () => {
  it("verifies exact frozen fixture SHA-256 hashes", () => {
    expect(sha256File(kSnapshotPath)).toBe(kExpectedSnapshotSha256);
    expect(sha256File(kVectorsPath)).toBe(kExpectedVectorsSha256);
  });

  it("enforces strict allowlist schema validation and rejects all 18+ forbidden metadata/policy/session/message/member fields", () => {
    const base = loadFrozenSnapshot();
    expect(() => validateDirectorySnapshot(base)).not.toThrow();

    // Every forbidden field must be rejected at envelope, accountScope, group, or topic level
    for (const forbiddenKey of kForbiddenSnapshotKeys) {
      const envMut = structuredClone(base);
      envMut[forbiddenKey] = "synthetic-forbidden";
      expect(() => validateDirectorySnapshot(envMut), `envelope.${forbiddenKey}`).toThrow(/Forbidden/);

      const groupMut = structuredClone(base);
      groupMut.groups[0][forbiddenKey] = "synthetic-forbidden";
      expect(() => validateDirectorySnapshot(groupMut), `group.${forbiddenKey}`).toThrow(/Forbidden/);
    }

    // Username specifically forbidden on accountScope
    const withUsername = structuredClone(base);
    withUsername.accountScope.username = "should_not_exist";
    expect(() => validateDirectorySnapshot(withUsername)).toThrow(/Forbidden/);

    // Arbitrary unknown extra fields rejected everywhere
    const extraEnvelope = structuredClone(base);
    extraEnvelope.unknownField = true;
    expect(() => validateDirectorySnapshot(extraEnvelope)).toThrow(/Unexpected field/);

    const extraTopic = structuredClone(base);
    extraTopic.topicsByChatId["-1000990001001"].topics[0].extra = "nope";
    expect(() => validateDirectorySnapshot(extraTopic)).toThrow(/Unexpected field/);

    // Prototype pollution keys rejected
    const protoPolluted = JSON.parse(
      JSON.stringify(base).replace('"grantId":', '"__proto__":{"polluted":true},"grantId":'),
    );
    expect(() => validateDirectorySnapshot(protoPolluted)).toThrow(/reserved key/i);

    // Non-group ID ranges rejected (DM, secret chat, monoforum)
    for (const badChatId of ["555001", "-2000000000000", "-3000000000001"]) {
      const badGroup = structuredClone(base);
      badGroup.groups[0].chatId = badChatId;
      expect(() => validateDirectorySnapshot(badGroup), badChatId).toThrow();
    }

    // Kind vs ID-range mismatch rejected
    const basicWithChannelId = structuredClone(base);
    basicWithChannelId.groups[5].chatId = "-1000990001099";
    expect(() => validateDirectorySnapshot(basicWithChannelId)).toThrow(/basic_group range/);

    // Contradictory completeness rejected (complete=true with missedPages=true or partialReason)
    const contradictory = structuredClone(base);
    contradictory.complete = true;
    contradictory.missedPages = true;
    expect(() => validateDirectorySnapshot(contradictory)).toThrow(/complete=true/);

    // Non-General topic hidden:true is normalized to false while General #1 keeps hidden:true
    const withNonGeneralHidden = structuredClone(base);
    withNonGeneralHidden.topicsByChatId["-1000990001001"].topics[1].hidden = true;
    const normalized = validateDirectorySnapshot(withNonGeneralHidden);
    expect(normalized.topicsByChatId["-1000990001001"].topics[0].hidden).toBe(true);
    expect(normalized.topicsByChatId["-1000990001001"].topics[1].hidden).toBe(false);
  });

  it("COO mandatory regression: suppresses unselected migration counterparts and rejects smuggled unselected IDs fail-closed", () => {
    const frozen = loadFrozenSnapshot();
    const vectors = loadFrozenVectors();
    const store = createTelegramDirectorySnapshotStore({ now: kFixedTestNow });

    store.importSnapshot({ botAccountId: "default", snapshot: frozen });
    const listed = store.listGroups({ botAccountId: "default" });
    const serialized = JSON.stringify(listed);

    // 1. Selected pair: -990001003 -> -1000990001004
    const pair = vectors.migrationDisclosureVectors.selectedPair;
    const sourceRow = listed.items.find((g) => g.chatId === pair.sourceChatId);
    const targetRow = listed.items.find((g) => g.chatId === pair.targetChatId);
    expect(sourceRow.migrated).toBe(true);
    expect(sourceRow.migratedToChatId).toBe(pair.targetChatId);
    expect(sourceRow.migrationHint).toMatchObject({
      badge: pair.expectedSourceBadge,
      counterpartShared: true,
      requiresHumanConfirmation: true,
      requiresBotVerification: true,
      autoApply: false,
    });
    expect(targetRow.migrated).toBe(true);
    expect(targetRow.migratedFromChatId).toBe(pair.expectedTargetMigratedFromChatId);

    // 2. Unselected target: -990001005 emits migrated:true, migratedToChatId:null, zero forbidden substrings
    const unselTarget = vectors.migrationDisclosureVectors.unselectedTarget;
    const unselTargetRow = listed.items.find((g) => g.chatId === unselTarget.sourceChatId);
    expect(unselTargetRow.migrated).toBe(unselTarget.expectedMigrated);
    expect(unselTargetRow.migratedToChatId).toBe(unselTarget.expectedMigratedToChatId);
    expect(unselTargetRow.migrationHint.badge).toBe(unselTarget.expectedBadge);
    for (const forbidden of unselTarget.forbiddenSubstrings) {
      expect(serialized).not.toContain(forbidden);
    }

    // 3. Unselected source: -1000990001008 emits migrated:true, migratedFromChatId:null, zero forbidden substrings
    const unselSource = vectors.migrationDisclosureVectors.unselectedSource;
    const unselSourceRow = listed.items.find((g) => g.chatId === unselSource.targetChatId);
    expect(unselSourceRow.migrated).toBe(unselSource.expectedMigrated);
    expect(unselSourceRow.migratedFromChatId).toBe(unselSource.expectedMigratedFromChatId);
    for (const forbidden of unselSource.forbiddenSubstrings) {
      expect(serialized).not.toContain(forbidden);
    }

    // 4. Smuggled unselected migration destination ID MUST be rejected fail-closed (never enters RAM)
    const smuggledDest = structuredClone(frozen);
    smuggledDest.grantId = "grant_smuggled_dest";
    smuggledDest.groups.find((g) => g.chatId === "-990001005").migratedToChatId = "-1000990001006";
    expect(() => store.importSnapshot({ botAccountId: "default", snapshot: smuggledDest })).toThrow(
      /unselected migration destination/i,
    );

    // 5. Smuggled unselected migration source ID MUST be rejected fail-closed
    const smuggledSrc = structuredClone(frozen);
    smuggledSrc.grantId = "grant_smuggled_src";
    smuggledSrc.groups.find((g) => g.chatId === "-1000990001008").migratedFromChatId = "-990001007";
    expect(() => store.importSnapshot({ botAccountId: "default", snapshot: smuggledSrc })).toThrow(
      /unselected migration source/i,
    );

    // 6. Smuggled unselected chatId inside topicsByChatId MUST be rejected fail-closed
    const smuggledTopics = structuredClone(frozen);
    smuggledTopics.grantId = "grant_smuggled_topics";
    smuggledTopics.topicsByChatId["-1000990001006"] = {
      fetchedAt: "2026-12-20T20:00:00.000Z",
      complete: true,
      partialReason: null,
      missedPages: false,
      topics: [],
    };
    expect(() => store.importSnapshot({ botAccountId: "default", snapshot: smuggledTopics })).toThrow(
      /not present in the owner-selected groups list/i,
    );

    // Verify store still holds zero smuggled grants or forbidden IDs
    const afterSerialized = JSON.stringify(store.listGroups({ botAccountId: "default" }));
    for (const forbidden of [...unselTarget.forbiddenSubstrings, ...unselSource.forbiddenSubstrings]) {
      expect(afterSerialized).not.toContain(forbidden);
    }
    expect(store.listRamKeys("default")).toEqual(["acct_synth_01::grant_synth_stage1_01"]);
  });

  it("enforces strict account isolation: cross-bot-account non-bleed and (accountId, grantId) scoping", () => {
    const snapA = loadFrozenSnapshot();
    const snapB = structuredClone(snapA);
    snapB.accountScope = { accountId: "acct_synth_02", label: "Second Synthetic Owner" };
    snapB.groups = [
      {
        chatId: "-1000990002001",
        kind: "supergroup",
        title: "Isolated Second Account Room",
        folder: "main",
        deactivated: false,
        migrated: false,
        migratedFromChatId: null,
        migratedToChatId: null,
        updatedAt: "2026-12-20T20:00:00.000Z",
      },
    ];
    snapB.topicsByChatId = {};

    const store = createTelegramDirectorySnapshotStore({ now: kFixedTestNow });

    // Import snapA into bot "ops-bot" and snapB (same grantId, different directory accountId) into "ops-bot"
    const resA = store.importSnapshot({ botAccountId: "ops-bot", snapshot: snapA });
    const resB = store.importSnapshot({ botAccountId: "ops-bot", snapshot: snapB });

    expect(resA.ramCacheKey).toBe(makeRamCacheKey("acct_synth_01", "grant_synth_stage1_01"));
    expect(resB.ramCacheKey).toBe(makeRamCacheKey("acct_synth_02", "grant_synth_stage1_01"));
    expect(store.listRamKeys("ops-bot")).toEqual([
      "acct_synth_01::grant_synth_stage1_01",
      "acct_synth_02::grant_synth_stage1_01",
    ]);

    // Cross-bot-account non-bleed: "support-bot" sees ZERO grants and ZERO groups
    const supportList = store.listGroups({ botAccountId: "support-bot" });
    expect(supportList.grants).toEqual([]);
    expect(supportList.items).toEqual([]);
    expect(store.listRamKeys("support-bot")).toEqual([]);

    // Directory-account scoping within "ops-bot"
    const onlyAcct1 = store.listGroups({
      botAccountId: "ops-bot",
      directoryAccountId: "acct_synth_01",
    });
    expect(onlyAcct1.items).toHaveLength(8);
    expect(onlyAcct1.items.every((i) => i.attribution.directorySource.accountId === "acct_synth_01")).toBe(true);
    expect(onlyAcct1.items.every((i) => i.attribution.botAccount.accountId === "ops-bot")).toBe(true);
    expect(onlyAcct1.items[0].attribution.directorySource.label).toBe(kDualLabels.directorySource);
    expect(onlyAcct1.items[0].attribution.botAccount.label).toBe(kDualLabels.botAccount);

    const onlyAcct2 = store.listGroups({
      botAccountId: "ops-bot",
      directoryAccountId: "acct_synth_02",
    });
    expect(onlyAcct2.items).toHaveLength(1);
    expect(onlyAcct2.items[0].chatId).toBe("-1000990002001");

    // Revoking acct_synth_01::grant_synth_stage1_01 purges ONLY that exact key
    const revokeRes = store.importSnapshot({
      botAccountId: "ops-bot",
      snapshot: {
        schemaVersion: 1,
        channel: "telegram",
        accountScope: { accountId: "acct_synth_01", label: "Synthetic Owner Account" },
        grantId: "grant_synth_stage1_01",
        revoked: true,
        revokedAt: "2026-12-20T21:05:00.000Z",
      },
    });
    expect(revokeRes.revoked).toBe(true);
    expect(revokeRes.purged).toBe(true);
    expect(store.listRamKeys("ops-bot")).toEqual(["acct_synth_02::grant_synth_stage1_01"]);
    expect(store.listGroups({ botAccountId: "ops-bot" }).items).toHaveLength(1);

    // Reject separator-smuggling identifiers that could otherwise collide on "<accountId>::<grantId>"
    const colonAcct = structuredClone(snapA);
    colonAcct.accountScope.accountId = "a::b";
    colonAcct.grantId = "c";
    expect(() => store.importSnapshot({ botAccountId: "ops-bot", snapshot: colonAcct })).toThrow(
      /opaque identifier/,
    );
    const colonGrant = structuredClone(snapA);
    colonGrant.accountScope.accountId = "a";
    colonGrant.grantId = "b::c";
    expect(() => store.importSnapshot({ botAccountId: "ops-bot", snapshot: colonGrant })).toThrow(
      /opaque identifier/,
    );
  });

  it("enforces display-only separation, fresh Bot API getChat title precedence, archive/partial/topic preservation, and zero stale-title echo on policy save", async () => {
    const frozen = loadFrozenSnapshot();
    const store = createTelegramDirectorySnapshotStore({
      now: () => Date.parse("2026-12-20T20:30:00.000Z"),
    });
    store.importSnapshot({ botAccountId: "default", snapshot: frozen });

    const listed = store.listGroups({
      botAccountId: "default",
      botConfigured: true,
      botListedGroups: [{ groupId: "-1000990001001", inConfig: true, mode: "trusted" }],
      liveBotTitlesByChatId: {
        "-1000990001001": "Operations Sync (Live Bot Title)",
      },
      botMembershipByChatId: {
        "-1000990001001": "in_group",
        "-1000990001002": "not_in_group",
      },
    });

    // Fresh Bot API getChat title wins over directory snapshot title
    const joined = listed.items.find((g) => g.chatId === "-1000990001001");
    expect(joined.displayTitle).toBe("Operations Sync (Live Bot Title)");
    expect(joined.displayTitleSource).toBe("bot_get_chat");
    expect(joined.title).toBe("Operations Sync");
    expect(joined.botStatus.label).toBe(kBotStatusLabels.in_group);
    expect(joined.visibleToYou.badge).toBe("Visible to you (GHome)");
    expect(joined.visibleToYou.importedBadge).toBe("Visible to you (imported)");
    expect(joined.messagingAuthorityAcquired).toBe(false);

    // Unjoined room displays separate "Visible to you (GHome)" and "Bot status: Not in group"
    const unjoined = listed.items.find((g) => g.chatId === "-1000990001002");
    expect(unjoined.displayTitle).toBe("Design Reviews");
    expect(unjoined.displayTitleSource).toBe("directory_snapshot");
    expect(unjoined.visibleToYou.badge).toBe("Visible to you (GHome)");
    expect(unjoined.botStatus.label).toBe(kBotStatusLabels.not_in_group);
    expect(unjoined.botStatus.approvableByImport).toBe(false);

    // Unchecked room honestly renders "Bot status: Unknown"
    const unknownRow = listed.items.find((g) => g.chatId === "-1000990001009");
    expect(unknownRow.folder).toBe("archive");
    expect(unknownRow.botStatus.label).toBe(kBotStatusLabels.unknown);

    // Configured group WITHOUT independent live membership evidence MUST stay "Bot status: Unknown"
    // (a bot may have been removed from the group while its openclaw.json rule remains configured)
    const configOnlyView = store.listGroups({
      botAccountId: "default",
      botConfigured: true,
      botListedGroups: [{ groupId: "-1000990001001", inConfig: true, mode: "trusted" }],
    });
    const configOnlyRow = configOnlyView.items.find((g) => g.chatId === "-1000990001001");
    expect(configOnlyRow.botStatus).toMatchObject({
      state: "unknown",
      label: kBotStatusLabels.unknown,
      inConfig: true,
      mode: "trusted",
      liveBotCheckPerformed: false,
    });

    // Forum topics: 125 topics preserved with General #1 hidden and #77 closed
    expect(joined.topicSummary).toMatchObject({
      complete: true,
      missedPages: false,
      partialReason: null,
      topicCount: 125,
    });
    expect(joined.topics).toHaveLength(125);
    expect(joined.topics.find((t) => t.topicId === 1)).toMatchObject({
      title: "General",
      isGeneral: true,
      hidden: true,
      closed: false,
    });
    expect(joined.topics.find((t) => t.topicId === 77)).toMatchObject({
      title: "Archived Sprint Q3",
      closed: true,
      hidden: false,
    });

    // Incomplete pagination preserved honestly on -1000990001004
    const partialForum = listed.items.find((g) => g.chatId === "-1000990001004");
    expect(partialForum.topicSummary).toMatchObject({
      complete: false,
      missedPages: true,
      partialReason: "page_cap_reached",
      topicCount: 4,
    });

    // Zero stale-title echo on policy save
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ac-dir-no-echo-"));
    try {
      const rootDir = path.join(tmpDir, "root");
      const openclawDir = path.join(rootDir, ".openclaw");
      fs.mkdirSync(openclawDir, { recursive: true });
      fs.writeFileSync(
        path.join(openclawDir, "openclaw.json"),
        JSON.stringify({
          commands: { ownerAllowFrom: ["10001"] },
          channels: {
            telegram: {
              groupPolicy: "allowlist",
              groups: {
                "-1000990001001": { enabled: false },
              },
            },
          },
        }),
      );
      const tgGroups = createTelegramGroups({
        openclawDir,
        rootDir,
        validatePatch: async () => ({ ok: true, errors: [] }),
      });
      const before = tgGroups.list({ accountId: "default" });
      const row = before.groups.find((g) => g.groupId === "-1000990001001");
      const safeBody = buildPolicySaveBodyWithoutSnapshotTitle({
        mode: "trusted",
        trusted: [{ id: "20002", scope: "conversation" }],
        convert: true,
        title: joined.title, // intentionally passed and must be stripped
      });
      expect(safeBody).not.toHaveProperty("title");

      await tgGroups.setPolicy({
        accountId: "default",
        groupId: "-1000990001001",
        body: safeBody,
        ifMatch: row.revision,
      });

      const savedRules = JSON.parse(
        fs.readFileSync(path.join(rootDir, "telegram", "group-rules.json"), "utf8"),
      );
      const savedConfig = JSON.parse(
        fs.readFileSync(path.join(openclawDir, "openclaw.json"), "utf8"),
      );
      expect(savedRules.groups["-1000990001001"].title).toBeUndefined();
      expect(JSON.stringify(savedConfig)).not.toContain("Operations Sync");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("writes ZERO files to disk, leaves openclaw.json / group-rules.json / policy.mjs byte-identical across import, tombstone revoke, and manual disconnect, and works OpenClaw-absent", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ac-dir-ram-only-"));
    try {
      const rootDir = path.join(tmpDir, "data");
      const openclawDir = path.join(rootDir, ".openclaw");
      const telegramDir = path.join(rootDir, "telegram");
      fs.mkdirSync(openclawDir, { recursive: true });
      fs.mkdirSync(telegramDir, { recursive: true });

      const openclawPath = path.join(openclawDir, "openclaw.json");
      const rulesPath = path.join(telegramDir, "group-rules.json");
      const policyPath = path.join(rootDir, "policy.mjs");

      fs.writeFileSync(
        openclawPath,
        JSON.stringify({ channels: { telegram: { groupPolicy: "allowlist", groups: {} } } }, null, 2) + "\n",
      );
      fs.writeFileSync(
        rulesPath,
        JSON.stringify({ version: 1, owners: ["10001"], groups: {}, blockedSenders: [], seen: {}, migrations: {} }, null, 2) + "\n",
      );
      fs.writeFileSync(policyPath, "export const allowedGroupIds = [];\n");

      const beforeHashes = {
        openclaw: sha256File(openclawPath),
        rules: sha256File(rulesPath),
        policy: sha256File(policyPath),
      };
      const beforeTree = listTree(rootDir);

      // Run HTTP routes with OpenClaw completely absent (telegramGroups = null)
      const app = express();
      app.use(express.json({ limit: "2mb" }));
      app.use((req, res, next) => {
        const role = req.get("x-test-role") || "human-admin";
        if (role === "unauth") return res.status(401).json({ error: "Unauthorized" });
        if (role === "agent") req.alphaclawActor = { type: "agent" };
        else req.alphaclawIdentity = { kind: "legacy", memberId: null, role: "admin" };
        return next();
      });
      app.use(
        "/api",
        createAgentAdminEnforcement({
          resolveRequestActor: (req) => req.alphaclawActor || null,
        }),
      );
      registerTelegramDirectoryRoutes({
        app,
        requireAuth: (req, res, next) => next(),
        requireAdmin: (req, res, next) =>
          req.alphaclawActor?.type === "agent" || req.alphaclawIdentity?.role === "admin"
            ? next()
            : res.status(403).json({ ok: false, code: "admin_required" }),
        telegramGroups: null,
        directoryStore: createTelegramDirectorySnapshotStore({ now: kFixedTestNow }),
      });

      const frozen = loadFrozenSnapshot();

      // 1. Import snapshot
      const postRes = await request(app)
        .post("/api/telegram/directory/snapshot")
        .set("x-test-role", "human-admin")
        .send(frozen);
      expect(postRes.status).toBe(200);
      expect(postRes.headers["cache-control"]).toBe("private, no-store");
      expect(postRes.body).toMatchObject({
        ok: true,
        imported: true,
        ramCacheKey: "acct_synth_01::grant_synth_stage1_01",
        groupCount: 8,
        topicCount: 129,
        displayOnly: true,
        messagingAuthorityAcquired: false,
      });

      // 2. Read snapshot (OpenClaw absent)
      const getRes = await request(app)
        .get("/api/telegram/directory/snapshot")
        .set("x-test-role", "human-admin");
      expect(getRes.status).toBe(200);
      expect(getRes.headers["cache-control"]).toBe("private, no-store");
      expect(getRes.body.total).toBe(8);
      expect(getRes.body.botConfigured).toBe(false);
      expect(getRes.body.messagingAuthorityAcquired).toBe(false);

      // 3. AI agent denied (403) across ALL snapshot routes (POST, GET, DELETE)
      for (const method of ["post", "get", "delete"]) {
        const agentRes = await request(app)
          [method]("/api/telegram/directory/snapshot")
          .set("x-test-role", "agent")
          .send(method === "post" ? frozen : undefined);
        expect(agentRes.status, method).toBe(403);
        expect(agentRes.body.code, method).toBe("denied");
      }

      // 4. Direct manifest tier check for all 4 routes
      for (const [method, routePath] of [
        ["POST", "/api/telegram/directory/parse-link"],
        ["POST", "/api/telegram/directory/snapshot"],
        ["GET", "/api/telegram/directory/snapshot"],
        ["DELETE", "/api/telegram/directory/snapshot"],
      ]) {
        expect(manifest.findOp(method, routePath)?.tier, `${method} ${routePath}`).toBe("denied");
      }

      // 5. Revoke tombstone purges immediately
      const revokeRes = await request(app)
        .post("/api/telegram/directory/snapshot")
        .set("x-test-role", "human-admin")
        .send({
          schemaVersion: 1,
          channel: "telegram",
          accountScope: frozen.accountScope,
          grantId: frozen.grantId,
          revoked: true,
          revokedAt: "2026-12-20T21:10:00.000Z",
        });
      expect(revokeRes.status).toBe(200);
      expect(revokeRes.headers["cache-control"]).toBe("private, no-store");
      expect(revokeRes.body).toMatchObject({ ok: true, revoked: true, purged: true });

      const afterRevoke = await request(app)
        .get("/api/telegram/directory/snapshot")
        .set("x-test-role", "human-admin");
      expect(afterRevoke.body.total).toBe(0);

      // 6a. Replaying the revoked grant is rejected fail-closed (409 grant_revoked)
      const replayRes = await request(app)
        .post("/api/telegram/directory/snapshot")
        .set("x-test-role", "human-admin")
        .send(frozen);
      expect(replayRes.status).toBe(409);
      expect(replayRes.headers["cache-control"]).toBe("private, no-store");
      expect(replayRes.body.code).toBe("grant_revoked");

      // 6b. Fresh grant imports cleanly, then manual DELETE disconnects it
      const freshGrant = { ...frozen, grantId: "grant_synth_stage1_02" };
      const freshImport = await request(app)
        .post("/api/telegram/directory/snapshot")
        .set("x-test-role", "human-admin")
        .send(freshGrant);
      expect(freshImport.status).toBe(200);

      const delRes = await request(app)
        .delete("/api/telegram/directory/snapshot")
        .set("x-test-role", "human-admin");
      expect(delRes.status).toBe(200);
      expect(delRes.headers["cache-control"]).toBe("private, no-store");
      expect(delRes.body).toMatchObject({
        ok: true,
        disconnected: true,
        purgedCount: 1,
        purgedKeys: ["acct_synth_01::grant_synth_stage1_02"],
      });

      const afterDisconnect = await request(app)
        .get("/api/telegram/directory/snapshot")
        .set("x-test-role", "human-admin");
      expect(afterDisconnect.body.total).toBe(0);

      // 7. Byte-for-byte disk invariance + zero new files created anywhere
      expect(listTree(rootDir)).toEqual(beforeTree);
      expect(sha256File(openclawPath)).toBe(beforeHashes.openclaw);
      expect(sha256File(rulesPath)).toBe(beforeHashes.rules);
      expect(sha256File(policyPath)).toBe(beforeHashes.policy);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("verifies OpenClaw-absent pure execution in a stripped environment (zero OPENCLAW_* env vars, zero OpenClaw files) and direct humansOnly 403 guard", async () => {
    const repoRoot = path.resolve(__dirname, "..", "..");
    const script = [
      'const fs = require("fs");',
      'const { parseTelegramDeepLink } = require("./lib/server/telegram-deep-link");',
      'const { createTelegramDirectorySnapshotStore } = require("./lib/server/telegram-directory-snapshot");',
      'const snap = JSON.parse(fs.readFileSync("./tests/fixtures/ghome-directory-289045/telegram-discovery.v1.synthetic.json", "utf8"));',
      'const store = createTelegramDirectorySnapshotStore();',
      'const imp = store.importSnapshot({ botAccountId: "default", snapshot: snap });',
      'const list = store.listGroups({ botAccountId: "default" });',
      'const dl = parseTelegramDeepLink("https://t.me/c/990001001/42");',
      'const disc = store.disconnect({ botAccountId: "default" });',
      'const openclawEnvKeys = Object.keys(process.env).filter((k) => k.startsWith("OPENCLAW_") || k.startsWith("GHOME_"));',
      'console.log(JSON.stringify({ openclawEnvKeys, groups: list.total, topics: imp.topicCount, dlState: dl.state, dlChatId: dl.chatId, purged: disc.purgedCount }));',
    ].join(" ");
    const stdout = execFileSync(process.execPath, ["-e", script], {
      cwd: repoRoot,
      env: { PATH: process.env.PATH || "/usr/bin:/bin", HOME: os.tmpdir() },
      encoding: "utf8",
    });
    expect(JSON.parse(stdout.trim())).toEqual({
      openclawEnvKeys: [],
      groups: 8,
      topics: 129,
      dlState: "ambiguous_message_or_topic",
      dlChatId: "-1000990001001",
      purged: 1,
    });

    // Direct route fail-closed defaults when requireAuth/requireAdmin omitted
    const unauthApp = express();
    unauthApp.use(express.json());
    registerTelegramDirectoryRoutes({ app: unauthApp });
    const unauthRes = await request(unauthApp).get("/api/telegram/directory/snapshot");
    expect(unauthRes.status).toBe(401);
    expect(unauthRes.headers["cache-control"]).toBe("private, no-store");

    const noAdminApp = express();
    noAdminApp.use(express.json());
    registerTelegramDirectoryRoutes({ app: noAdminApp, requireAuth: (req, res, next) => next() });
    const noAdminRes = await request(noAdminApp).get("/api/telegram/directory/snapshot");
    expect(noAdminRes.status).toBe(403);
    expect(noAdminRes.headers["cache-control"]).toBe("private, no-store");

    // Direct route humansOnly defense-in-depth (even without agentAdminEnforcement mounted)
    const bareApp = express();
    bareApp.use(express.json());
    bareApp.use((req, res, next) => {
      req.alphaclawActor = { type: "agent" };
      next();
    });
    registerTelegramDirectoryRoutes({
      app: bareApp,
      requireAuth: (req, res, next) => next(),
      requireAdmin: (req, res, next) => next(),
    });
    for (const [method, url] of [
      ["post", "/api/telegram/directory/parse-link"],
      ["post", "/api/telegram/directory/snapshot"],
      ["get", "/api/telegram/directory/snapshot"],
      ["delete", "/api/telegram/directory/snapshot"],
    ]) {
      const res = await request(bareApp)[method](url).send({});
      expect(res.status, `${method} ${url}`).toBe(403);
      expect(res.headers["cache-control"], `${method} ${url}`).toBe("private, no-store");
      expect(res.body.code, `${method} ${url}`).toBe("telegram_directory_humans_only");
    }
  });

  it("isolates Team Mode admins in RAM and purges snapshots on member, legacy_lockdown, and legacy logout", async () => {
    const app = express();
    app.use(express.json({ limit: "2mb" }));
    const authSessionEvents = new EventEmitter();
    app.use((req, res, next) => {
      const who = req.get("x-test-principal");
      if (who === "admin-a") {
        req.alphaclawIdentity = { kind: "member", memberId: "mem_admin_a", role: "admin" };
      } else if (who === "admin-b") {
        req.alphaclawIdentity = { kind: "member", memberId: "mem_admin_b", role: "admin" };
      } else if (who === "legacy") {
        req.alphaclawIdentity = { kind: "legacy", memberId: null, role: "admin" };
      }
      next();
    });
    registerTelegramDirectoryRoutes({
      app,
      requireAuth: (req, res, next) => next(),
      requireAdmin: (req, res, next) => next(),
      directoryStore: createTelegramDirectorySnapshotStore({ now: kFixedTestNow }),
      authSessionEvents,
    });

    const frozen = loadFrozenSnapshot();
    const snapA = { ...frozen, grantId: "grant_admin_a" };
    const snapB = { ...frozen, grantId: "grant_admin_b" };
    const snapLegacy = { ...frozen, grantId: "grant_legacy" };

    expect((await request(app).post("/api/telegram/directory/snapshot").set("x-test-principal", "admin-a").send(snapA)).status).toBe(200);
    expect((await request(app).post("/api/telegram/directory/snapshot").set("x-test-principal", "admin-b").send(snapB)).status).toBe(200);
    expect((await request(app).post("/api/telegram/directory/snapshot").set("x-test-principal", "legacy").send(snapLegacy)).status).toBe(200);

    // Admin A sees ONLY Admin A's snapshot; Admin B sees ONLY Admin B's
    const readA = await request(app).get("/api/telegram/directory/snapshot").set("x-test-principal", "admin-a");
    expect(readA.body.grants.map((g) => g.grantId)).toEqual(["grant_admin_a"]);
    const readB = await request(app).get("/api/telegram/directory/snapshot").set("x-test-principal", "admin-b");
    expect(readB.body.grants.map((g) => g.grantId)).toEqual(["grant_admin_b"]);

    // Admin B DELETE cannot touch Admin A's RAM bucket
    await request(app).delete("/api/telegram/directory/snapshot").set("x-test-principal", "admin-b");
    const readAAfterBDelete = await request(app).get("/api/telegram/directory/snapshot").set("x-test-principal", "admin-a");
    expect(readAAfterBDelete.body.total).toBe(8);

    // Re-import Admin B so we can test targeted logout events
    await request(app).post("/api/telegram/directory/snapshot").set("x-test-principal", "admin-b").send(snapB);

    // Member logout for admin-a purges ONLY admin-a
    authSessionEvents.emit(kLogoutEvent, { kind: "member", memberId: "mem_admin_a" });
    expect((await request(app).get("/api/telegram/directory/snapshot").set("x-test-principal", "admin-a")).body.total).toBe(0);
    expect((await request(app).get("/api/telegram/directory/snapshot").set("x-test-principal", "admin-b")).body.total).toBe(8);
    expect((await request(app).get("/api/telegram/directory/snapshot").set("x-test-principal", "legacy")).body.total).toBe(8);

    // legacy_lockdown purges ONLY legacy (member admin-b stays intact)
    authSessionEvents.emit(kLogoutEvent, { kind: "legacy_lockdown" });
    expect((await request(app).get("/api/telegram/directory/snapshot").set("x-test-principal", "legacy")).body.total).toBe(0);
    expect((await request(app).get("/api/telegram/directory/snapshot").set("x-test-principal", "admin-b")).body.total).toBe(8);

    // legacy logout purges remaining sessions
    authSessionEvents.emit(kLogoutEvent, { kind: "legacy" });
    expect((await request(app).get("/api/telegram/directory/snapshot").set("x-test-principal", "admin-b")).body.total).toBe(0);
  });

  it("purges revoked grants across all bot accounts, blocks stale resurrection, evicts expired grants, validates DELETE filters, surfaces unreadable config, and preserves emoji code points", async () => {
    let clockMs = Date.parse("2026-12-20T21:00:00.000Z");
    const store = createTelegramDirectorySnapshotStore({ now: () => clockMs });
    const frozen = loadFrozenSnapshot();

    // 1. Cross-bot-account revocation + anti-resurrection + stale fetchedAt guard
    store.importSnapshot({ botAccountId: "default", snapshot: frozen });
    store.importSnapshot({ botAccountId: "ops-bot", snapshot: frozen });
    const olderSnap = { ...frozen, fetchedAt: "2026-12-20T19:00:00.000Z" };
    expect(() => store.importSnapshot({ botAccountId: "default", snapshot: olderSnap })).toThrow(
      /older than the currently cached snapshot/i,
    );

    const rev = store.importSnapshot({
      botAccountId: "default",
      snapshot: {
        schemaVersion: 1,
        channel: "telegram",
        accountScope: frozen.accountScope,
        grantId: frozen.grantId,
        revoked: true,
        revokedAt: "2026-12-20T21:05:00.000Z",
      },
    });
    expect(rev.purged).toBe(true);
    expect(rev.purgedBotAccounts).toEqual(["default", "ops-bot"]);
    expect(store.listRamKeys("default")).toEqual([]);
    expect(store.listRamKeys("ops-bot")).toEqual([]);
    expect(() => store.importSnapshot({ botAccountId: "ops-bot", snapshot: frozen })).toThrow(
      /revoked/i,
    );

    // 2. Expired grant eviction prevents permanent 429 lockout across rotated grants
    for (let i = 0; i < 16; i += 1) {
      store.importSnapshot({
        botAccountId: "default",
        snapshot: {
          ...frozen,
          grantId: `grant_rot_${i}`,
          recommendedExpiresAt: "2026-12-20T21:10:00.000Z",
        },
      });
    }
    expect(() =>
      store.importSnapshot({
        botAccountId: "default",
        snapshot: { ...frozen, grantId: "grant_rot_overflow" },
      }),
    ).toThrow(/At most 16/);
    clockMs = Date.parse("2026-12-20T21:15:00.000Z");
    const afterExpiry = store.importSnapshot({
      botAccountId: "default",
      snapshot: {
        ...frozen,
        grantId: "grant_rot_fresh",
        recommendedExpiresAt: "2026-12-20T22:00:00.000Z",
      },
    });
    expect(afterExpiry.imported).toBe(true);
    expect(store.listRamKeys("default")).toEqual(["acct_synth_01::grant_rot_fresh"]);

    // 3. Unicode code-point truncation preserves astral emoji (never splits surrogate pairs)
    const emojiTitle = `${"A".repeat(127)}🚀extra`;
    const cleanEmoji = sanitizeDisplayText(emojiTitle);
    expect(Array.from(cleanEmoji).length).toBe(128);
    expect(cleanEmoji.endsWith("🚀")).toBe(true);
    expect(cleanEmoji.isWellFormed()).toBe(true);

    // 4. liveBotCheckPerformed ignores invalid membership state; getTopics prefers freshest grant
    const firstChatId = frozen.groups[0].chatId;
    const listed = store.listGroups({
      botAccountId: "default",
      botMembershipByChatId: { [firstChatId]: "bogus_state" },
    });
    const item = listed.items.find((g) => g.chatId === firstChatId);
    expect(item.botStatus.state).toBe("unknown");
    expect(item.botStatus.liveBotCheckPerformed).toBe(false);

    // 5. Route checks: unreadable config surfaces botConfigured: null, empty DELETE filter -> 400
    const app = express();
    app.use(express.json());
    app.use((req, res, next) => {
      req.alphaclawIdentity = { kind: "legacy", memberId: null, role: "admin" };
      next();
    });
    registerTelegramDirectoryRoutes({
      app,
      requireAuth: (req, res, next) => next(),
      requireAdmin: (req, res, next) => next(),
      directoryStore: store,
      telegramGroups: {
        list: () => {
          const err = new Error("corrupt openclaw.json");
          err.code = "OPENCLAW_CONFIG_UNREADABLE";
          throw err;
        },
      },
    });
    const unreadableRes = await request(app).get("/api/telegram/directory/snapshot");
    expect(unreadableRes.status).toBe(200);
    expect(unreadableRes.body.botConfigured).toBeNull();
    expect(unreadableRes.body.botConfigStatus).toBe("unreadable");
    expect(unreadableRes.body.items[0].botStatus.inConfig).toBeNull();

    const badDelete = await request(app).delete("/api/telegram/directory/snapshot?grantId=");
    expect(badDelete.status).toBe(400);
    expect(badDelete.headers["cache-control"]).toBe("private, no-store");
    expect(badDelete.body.code).toBe("invalid_field");
    expect(store.listRamKeys("default")).toEqual(["acct_synth_01::grant_rot_fresh"]);

    // Explicit "unknown" membership state keeps liveBotCheckPerformed false
    const listedUnknown = store.listGroups({
      botAccountId: "default",
      botMembershipByChatId: { [firstChatId]: "unknown" },
    });
    expect(listedUnknown.items.find((g) => g.chatId === firstChatId).botStatus.liveBotCheckPerformed).toBe(false);

    // Mistyped DELETE JSON body key fails closed with 422 without wiping cached grants
    const typoDelete = await request(app)
      .delete("/api/telegram/directory/snapshot")
      .send({ grant_id: "grant_rot_fresh" });
    expect(typoDelete.status).toBe(422);
    expect(typoDelete.body.code).toBe("unexpected_field");
    expect(store.listRamKeys("default")).toEqual(["acct_synth_01::grant_rot_fresh"]);

    // DELETE JSON body { allAccounts: true } clears non-default bot accounts
    store.importSnapshot({
      botAccountId: "secondary-bot",
      snapshot: { ...frozen, grantId: "grant_secondary_1", recommendedExpiresAt: "2026-12-20T22:00:00.000Z" },
    });
    const delAllBody = await request(app)
      .delete("/api/telegram/directory/snapshot")
      .send({ allAccounts: true });
    expect(delAllBody.status).toBe(200);
    expect(delAllBody.body.purgedCount).toBe(2);
    expect(store.listRamKeys("default")).toEqual([]);
    expect(store.listRamKeys("secondary-bot")).toEqual([]);
  });

  it("preserves new-principal imports when global-cap eviction runs, leaks no empty buckets on 429, and picks freshest grant in getTopics", () => {
    let clockMs = Date.parse("2026-12-20T20:30:00.000Z");
    const store = createTelegramDirectorySnapshotStore({ now: () => clockMs });
    const frozen = loadFrozenSnapshot();

    // Fill global cap (128 grants across 4 principals x 2 bot accounts x 16 grants)
    for (let p = 0; p < 4; p += 1) {
      for (let b = 0; b < 2; b += 1) {
        for (let g = 0; g < 16; g += 1) {
          store.importSnapshot({
            principalKey: `member:m${p}`,
            botAccountId: `bot-${b}`,
            snapshot: {
              ...frozen,
              grantId: `g_${p}_${b}_${g}`,
              recommendedExpiresAt: "2026-12-20T21:00:00.000Z",
            },
          });
        }
      }
    }

    // 429 on a full principal (32 grants) for a new botAccountId must NOT leak empty bot buckets
    for (let k = 0; k < 20; k += 1) {
      expect(() =>
        store.importSnapshot({
          principalKey: "member:m0",
          botAccountId: `extra-bot-${k}`,
          snapshot: { ...frozen, grantId: `overflow_${k}`, recommendedExpiresAt: "2026-12-20T21:00:00.000Z" },
        }),
      ).toThrow(/At most 32/);
    }
    store.disconnect({ principalKey: "member:m0", botAccountId: "bot-0" });
    const afterFree = store.importSnapshot({
      principalKey: "member:m0",
      botAccountId: "extra-bot-0",
      snapshot: { ...frozen, grantId: "grant_after_free", recommendedExpiresAt: "2026-12-20T21:00:00.000Z" },
    });
    expect(afterFree.imported).toBe(true);
    // Refill back to 128 global grants
    for (let g = 1; g < 16; g += 1) {
      store.importSnapshot({
        principalKey: "member:m0",
        botAccountId: "bot-0",
        snapshot: { ...frozen, grantId: `g_refill_${g}`, recommendedExpiresAt: "2026-12-20T21:00:00.000Z" },
      });
    }

    // Advance clock past expiry and import into a brand-new 5th principal's bot bucket
    clockMs = Date.parse("2026-12-20T21:05:00.000Z");
    const newPrincipalRes = store.importSnapshot({
      principalKey: "member:new_admin",
      botAccountId: "default",
      snapshot: {
        ...frozen,
        grantId: "grant_fresh_p5",
        fetchedAt: "2026-12-20T21:04:00.000Z",
        recommendedExpiresAt: "2026-12-20T22:00:00.000Z",
      },
    });
    expect(newPrincipalRes.imported).toBe(true);
    expect(store.listRamKeys("default", { principalKey: "member:new_admin" })).toEqual([
      "acct_synth_01::grant_fresh_p5",
    ]);
    expect(store.listGroups({ principalKey: "member:new_admin", botAccountId: "default" }).total).toBe(8);

    // getTopics prefers freshest fetchedAt grant when multiple grants cover the same forum chatId
    const forumChatId = Object.keys(frozen.topicsByChatId)[0];
    const olderTopicsSnap = {
      ...frozen,
      grantId: "grant_topics_older",
      fetchedAt: "2026-12-20T21:01:00.000Z",
      recommendedExpiresAt: "2026-12-20T22:00:00.000Z",
      topicsByChatId: {
        [forumChatId]: {
          fetchedAt: "2026-12-20T21:01:00.000Z",
          complete: true,
          partialReason: null,
          missedPages: false,
          topics: [{ topicId: 1, title: "Older General", isGeneral: true, closed: false, hidden: false }],
        },
      },
    };
    const newerTopicsSnap = {
      ...frozen,
      grantId: "grant_topics_newer",
      fetchedAt: "2026-12-20T21:04:30.000Z",
      recommendedExpiresAt: "2026-12-20T22:00:00.000Z",
      topicsByChatId: {
        [forumChatId]: {
          fetchedAt: "2026-12-20T21:04:30.000Z",
          complete: true,
          partialReason: null,
          missedPages: false,
          topics: [{ topicId: 1, title: "Newer General", isGeneral: true, closed: false, hidden: false }],
        },
      },
    };
    store.importSnapshot({ principalKey: "member:topics_check", botAccountId: "default", snapshot: olderTopicsSnap });
    store.importSnapshot({ principalKey: "member:topics_check", botAccountId: "default", snapshot: newerTopicsSnap });
    const topicRes = store.getTopics({ principalKey: "member:topics_check", botAccountId: "default", chatId: forumChatId });
    expect(topicRes.grantId).toBe("grant_topics_newer");
    expect(topicRes.topics[0].title).toBe("Newer General");
  });
});
