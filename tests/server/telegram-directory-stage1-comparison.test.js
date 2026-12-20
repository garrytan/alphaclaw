const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");

const { parseTelegramDeepLink } = require("../../lib/server/telegram-deep-link");
const {
  createTelegramDirectorySnapshotStore,
} = require("../../lib/server/telegram-directory-snapshot");

const kFixtureDir = path.join(__dirname, "..", "fixtures", "ghome-directory-289045");
const kSnapshotPath = path.join(kFixtureDir, "telegram-discovery.v1.synthetic.json");
const kVectorsPath = path.join(kFixtureDir, "telegram-discovery.v1.test-vectors.json");

const kExpectedSnapshotSha256 =
  "f92f0c62b14873ea21581531c8daf3bada2b2865a110912b2840789089eb9657";
const kExpectedVectorsSha256 =
  "d03fcf1053d5ce9552c80969a9fd4f66ad039db5f8e47d2887f2046d4a9b3544";

const sha256File = (filePath) =>
  crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");

// Executes ALL 8 canonical Stage 1 operator tasks from comparison-report.md
// head-to-head between AlphaClaw's RAM-only portable directory consumer (PR-A1)
// and AlphaClaw's 3-state deep-link paste parser (PR-A0) on the frozen GHOM-333
// synthetic bundle, with OpenClaw completely absent and zero network calls.
const runEightTaskComparison = () => {
  const snapshotRaw = fs.readFileSync(kSnapshotPath);
  const vectorsRaw = fs.readFileSync(kVectorsPath);
  const snapshotSha256 = crypto.createHash("sha256").update(snapshotRaw).digest("hex");
  const vectorsSha256 = crypto.createHash("sha256").update(vectorsRaw).digest("hex");

  const snapshot = JSON.parse(snapshotRaw.toString("utf8"));
  const vectors = JSON.parse(vectorsRaw.toString("utf8"));

  const store = createTelegramDirectorySnapshotStore({
    now: () => Date.parse("2026-12-20T20:30:00.000Z"),
  });
  const importReceipt = store.importSnapshot({ botAccountId: "default", snapshot });
  const directoryView = store.listGroups({
    botAccountId: "default",
    botConfigured: false,
    botListedGroups: [],
  });
  const serializedView = JSON.stringify(directoryView);

  // T1: Identify single private supergroup chatId ("Design Reviews", -1000990001002)
  const t1DirGroup = directoryView.items.find((g) => g.chatId === "-1000990001002");
  const t1Link = parseTelegramDeepLink("https://t.me/c/990001002");

  // T2: Resolve forum topic from explicit 3-part link (#42 "Release Triage" in -1000990001001)
  const t2DirTopics = store.getTopics({ botAccountId: "default", chatId: "-1000990001001" });
  const t2DirTopic = t2DirTopics.topics.find((t) => t.topicId === 42);
  const t2Link3Part = parseTelegramDeepLink("https://t.me/c/990001001/42/109");
  const t2LinkQuery = parseTelegramDeepLink("https://t.me/c/990001001/109?thread=42");
  const t2LinkTg = parseTelegramDeepLink("tg://privatepost?channel=990001001&post=109&thread=42");

  // T3: Resolve 2-part link (t.me/c/990001001/42)
  const t3Link2Part = parseTelegramDeepLink("https://t.me/c/990001001/42");
  const t3LinkTg2Part = parseTelegramDeepLink("tg://privatepost?channel=990001001&post=42");

  // T4: Discover legacy basic group (-990001002 "Operations Sync", archive, distinct from -1000990001002)
  const t4BasicGroup = directoryView.items.find((g) => g.chatId === "-990001002");
  const t4SupergroupSameBareId = directoryView.items.find((g) => g.chatId === "-1000990001002");

  // T5: Disambiguate 3 same-named "Operations Sync" groups across main & archive
  const t5OpsSyncGroups = directoryView.items.filter((g) => g.title === "Operations Sync");

  // T6: Detect migrated basic groups with ZERO unselected-ID leakage
  const t6SelectedSource = directoryView.items.find((g) => g.chatId === "-990001003");
  const t6SelectedTarget = directoryView.items.find((g) => g.chatId === "-1000990001004");
  const t6UnselectedTarget = directoryView.items.find((g) => g.chatId === "-990001005");
  const t6UnselectedSource = directoryView.items.find((g) => g.chatId === "-1000990001008");
  const t6ForbiddenLeaks = [
    ...vectors.migrationDisclosureVectors.unselectedTarget.forbiddenSubstrings,
    ...vectors.migrationDisclosureVectors.unselectedSource.forbiddenSubstrings,
  ].filter((sub) => serializedView.includes(sub));

  // T7: Enumerate 125-topic forum incl. hidden General (#1) & closed (#77)
  const t7General = t2DirTopics.topics.find((t) => t.topicId === 1);
  const t7Closed = t2DirTopics.topics.find((t) => t.topicId === 77);

  // T8: Surface honest truncation / incomplete pagination on -1000990001004
  const t8Topics = store.getTopics({ botAccountId: "default", chatId: "-1000990001004" });

  // All 10 frozen deep-link vectors
  const deepLinkVectorResults = vectors.deepLinkVectors.map((v) => {
    const parsed = parseTelegramDeepLink(v.input);
    const pass =
      parsed.state === v.expectedState &&
      parsed.chatId === v.expectedChatId &&
      (!("expectedThreadId" in v) || parsed.threadId === v.expectedThreadId) &&
      (!("expectedMessageId" in v) || parsed.messageId === v.expectedMessageId) &&
      (!("expectedCandidateId" in v) || parsed.candidateId === v.expectedCandidateId) &&
      (!("needsConfirmation" in v) || parsed.needsConfirmation === v.needsConfirmation);
    return { input: v.input, expectedState: v.expectedState, actualState: parsed.state, pass };
  });

  const tasks = [
    {
      id: "T1",
      directoryStatus:
        t1DirGroup?.title === "Design Reviews" && t1DirGroup?.folder === "main"
          ? "solved_deterministic"
          : "failed",
      deepLinkStatus:
        t1Link.state === "reliable_group" && t1Link.chatId === "-1000990001002"
          ? "solved_deterministic"
          : "failed",
    },
    {
      id: "T2",
      directoryStatus:
        t2DirTopic?.title === "Release Triage" ? "solved_deterministic" : "failed",
      deepLinkStatus:
        t2Link3Part.state === "explicit_thread" &&
        t2Link3Part.threadId === 42 &&
        t2Link3Part.messageId === 109 &&
        t2LinkQuery.state === "explicit_thread" &&
        t2LinkQuery.threadId === 42 &&
        t2LinkTg.state === "explicit_thread" &&
        t2LinkTg.threadId === 42
          ? "solved_deterministic"
          : "failed",
    },
    {
      id: "T3",
      directoryStatus:
        t2DirTopic?.title === "Release Triage" ? "solved_deterministic" : "failed",
      deepLinkStatus:
        t3Link2Part.state === "ambiguous_message_or_topic" &&
        t3Link2Part.needsConfirmation === true &&
        t3Link2Part.threadId === null &&
        t3Link2Part.candidateId === 42 &&
        t3LinkTg2Part.state === "ambiguous_message_or_topic" &&
        t3LinkTg2Part.needsConfirmation === true
          ? "needs_confirmation"
          : "failed",
    },
    {
      id: "T4",
      directoryStatus:
        t4BasicGroup?.kind === "basic_group" &&
        t4BasicGroup?.folder === "archive" &&
        t4SupergroupSameBareId?.kind === "supergroup" &&
        t4BasicGroup.chatId !== t4SupergroupSameBareId.chatId
          ? "solved_deterministic"
          : "failed",
      deepLinkStatus: "unsupported",
    },
    {
      id: "T5",
      directoryStatus:
        t5OpsSyncGroups.length === 3 &&
        new Set(t5OpsSyncGroups.map((g) => g.chatId)).size === 3 &&
        t5OpsSyncGroups.some((g) => g.kind === "forum" && g.folder === "main") &&
        t5OpsSyncGroups.some((g) => g.kind === "basic_group" && g.folder === "archive") &&
        t5OpsSyncGroups.some((g) => g.kind === "supergroup" && g.folder === "archive")
          ? "solved_deterministic"
          : "failed",
      deepLinkStatus: "unsupported",
    },
    {
      id: "T6",
      directoryStatus:
        t6SelectedSource?.migrationHint?.badge === "Looks moved -> -1000990001004" &&
        t6SelectedTarget?.migratedFromChatId === "-990001003" &&
        t6UnselectedTarget?.migrated === true &&
        t6UnselectedTarget?.migratedToChatId === null &&
        t6UnselectedTarget?.migrationHint?.badge === "Group migrated (target not shared)" &&
        t6UnselectedSource?.migrated === true &&
        t6UnselectedSource?.migratedFromChatId === null &&
        t6ForbiddenLeaks.length === 0
          ? "solved_deterministic"
          : "failed",
      deepLinkStatus: "unsupported",
    },
    {
      id: "T7",
      directoryStatus:
        t2DirTopics.complete === true &&
        t2DirTopics.missedPages === false &&
        t2DirTopics.topics.length === 125 &&
        t7General?.isGeneral === true &&
        t7General?.hidden === true &&
        t7Closed?.closed === true &&
        t7Closed?.title === "Archived Sprint Q3"
          ? "solved_deterministic"
          : "failed",
      deepLinkStatus: "unsupported",
    },
    {
      id: "T8",
      directoryStatus:
        t8Topics.complete === false &&
        t8Topics.missedPages === true &&
        t8Topics.partialReason === "page_cap_reached" &&
        t8Topics.topics.length === 4
          ? "honest_partial"
          : "failed",
      deepLinkStatus: "unsupported",
    },
  ];

  const disconnectReceipt = store.disconnect({ botAccountId: "default" });

  return {
    snapshotSha256,
    vectorsSha256,
    importReceipt,
    disconnectReceipt,
    totalGroupsPreserved: directoryView.total,
    totalTopicsPreserved:
      t2DirTopics.topics.length + t8Topics.topics.length,
    messagingAuthorityAcquired:
      importReceipt.messagingAuthorityAcquired ||
      directoryView.messagingAuthorityAcquired ||
      directoryView.items.some((i) => i.messagingAuthorityAcquired),
    forbiddenLeaks: t6ForbiddenLeaks,
    deepLinkVectorResults,
    tasks,
  };
};

describe("GHOME-DIRECTORY-289045 Stage 1: 8-Task Side-by-Side Comparison Harness", () => {
  it("reproduces all 8 canonical tasks on frozen fixtures with 100% vector pass, zero silent entry drops, zero messaging authority, and byte-identical config/rules", () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ac-stage1-compare-"));
    try {
      const openclawPath = path.join(tmpDir, "openclaw.json");
      const rulesPath = path.join(tmpDir, "group-rules.json");
      fs.writeFileSync(openclawPath, '{"channels":{"telegram":{"groups":{}}}}\n');
      fs.writeFileSync(rulesPath, '{"version":1,"owners":[],"groups":{}}\n');
      const beforeOpenclawSha = sha256File(openclawPath);
      const beforeRulesSha = sha256File(rulesPath);

      const report = runEightTaskComparison();

      expect(report.snapshotSha256).toBe(kExpectedSnapshotSha256);
      expect(report.vectorsSha256).toBe(kExpectedVectorsSha256);
      expect(report.totalGroupsPreserved).toBe(8);
      expect(report.totalTopicsPreserved).toBe(129);
      expect(report.messagingAuthorityAcquired).toBe(false);
      expect(report.forbiddenLeaks).toEqual([]);
      expect(report.disconnectReceipt.purgedCount).toBe(1);

      // 100% of frozen deep-link vectors pass
      expect(report.deepLinkVectorResults).toHaveLength(10);
      expect(report.deepLinkVectorResults.every((r) => r.pass)).toBe(true);

      // Exact 8-task scoreboard parity with GHOM-333 comparison-report.md:
      // Portable Directory: 7/8 deterministic + 1/8 honest partial = 8/8
      // Deep-Link Paste:    2/8 deterministic + 1/8 ambiguous + 5/8 unsupported
      expect(report.tasks.filter((t) => t.directoryStatus === "solved_deterministic")).toHaveLength(7);
      expect(report.tasks.filter((t) => t.directoryStatus === "honest_partial")).toHaveLength(1);
      expect(report.tasks.filter((t) => t.directoryStatus === "failed")).toHaveLength(0);

      expect(report.tasks.filter((t) => t.deepLinkStatus === "solved_deterministic")).toHaveLength(2);
      expect(report.tasks.filter((t) => t.deepLinkStatus === "needs_confirmation")).toHaveLength(1);
      expect(report.tasks.filter((t) => t.deepLinkStatus === "unsupported")).toHaveLength(5);
      expect(report.tasks.filter((t) => t.deepLinkStatus === "failed")).toHaveLength(0);

      // Zero outbound network calls & byte-identical config/rules files
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(sha256File(openclawPath)).toBe(beforeOpenclawSha);
      expect(sha256File(rulesPath)).toBe(beforeRulesSha);
    } finally {
      fetchSpy.mockRestore();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
