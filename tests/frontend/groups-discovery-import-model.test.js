import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import discovery from "../../lib/server/telegram-discovery-import.js";
import {
  describeBotStatus,
  describeFileRefusal,
  describeGrants,
  describeImportResult,
  describeImportedRow,
  describeResultCount,
  describeTopic,
  describeTopicSummary,
  describeTopicsPage,
  describeVisibleToYou,
  hasImport,
  kBotStatusSourceNote,
  kImportIntro,
  kMaxImportBytes,
  kNotListedNote,
  parseSnapshotText,
} from "../../lib/public/js/components/groups-tab/discovery-import-model.js";

const kSnapshot = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "fixtures", "telegram-discovery.v1.synthetic.json"), "utf8"));
const kListedForum = "-1009900001001";
const kPartialForum = "-1009900001004";
const kArchived = "-1009900001002";
const kMoved = "-990001003";
const kGone = "-990001005";

const listFixture = (snapshot = kSnapshot) => {
  const store = discovery.createTelegramDiscoveryStore();
  store.importSnapshot({ botAccountId: "default", snapshot });
  return store.listPage({
    botAccountId: "default",
    botConfigured: true,
    botListedGroups: [{ groupId: kListedForum, title: "Operations Sync", mode: "trusted", inConfig: true }],
    query: "",
    folder: "all",
    kind: "all",
    botStatus: "all",
    includeDeactivated: true,
    page: 1,
    pageSize: 50,
    topicsPage: 1,
    topicsPageSize: 0,
  });
};
const rowOf = (page, chatId) => page.items.find((item) => item.chatId === chatId);
const formatWhen = (value) => "at " + value;

describe("the imported row keeps two facts apart", () => {
  const page = listFixture();

  it("reads the server's list of the synthetic file", () => {
    expect(page.displayOnly).toBe(true);
    expect(page.liveBotCheckPerformed).toBe(false);
    expect(page.items).toHaveLength(6);
    expect(hasImport(page)).toBe(true);
    expect(hasImport({ grants: [] })).toBe(false);
    expect(hasImport(null)).toBe(false);
  });

  it("says what the file shows under Visible to you, with the directory account and when it was fetched", () => {
    const fact = describeVisibleToYou(rowOf(page, kArchived), { formatWhen });
    expect(fact.label).toBe("Visible to you");
    expect(fact.text).toBe("Listed in the file you exported from Synthetic Personal Account, fetched at 2026-12-20T19:45:00.000Z.");
    expect(fact.text).not.toMatch(/bot/i);
  });

  it("says the bot lists a group, with its current mode, under Bot status", () => {
    const fact = describeBotStatus(rowOf(page, kListedForum));
    expect(fact).toMatchObject({ label: "Bot status", listed: true, text: "The bot lists this group. Its rule now: trusted only." });
    expect(fact.note).toContain("nothing here changes it");
  });

  it("says the bot does not list a group, that the import approves nothing and what to do first", () => {
    const fact = describeBotStatus(rowOf(page, kArchived));
    expect(fact).toMatchObject({ label: "Bot status", listed: false, text: "The bot does not list this group." });
    expect(fact.note).toBe(kNotListedNote);
    expect(fact.note).toContain("This import approves nothing.");
    expect(fact.note).toContain("Add the bot to this group in Telegram first");
  });

  it("never merges the two facts and never infers a permission from the file", () => {
    for (const item of page.items) {
      const row = describeImportedRow(item, { formatWhen });
      expect(row.visible.label).toBe("Visible to you");
      expect(row.bot.label).toBe("Bot status");
      expect(row.visible.text).not.toBe(row.bot.text);
      expect(row.bot.listed).toBe(item.botStatus.listed);
      expect(JSON.stringify(row)).not.toMatch(/approved by|allowed to|can talk|is heard/i);
      expect(row.chatId).toBe(item.chatId);
    }
    expect(page.items.filter((item) => describeBotStatus(item).listed).map((item) => item.chatId)).toEqual([kListedForum]);
  });

  it("labels kind, archive, the full chat id and the name", () => {
    expect(describeImportedRow(rowOf(page, kListedForum))).toMatchObject({ chatId: kListedForum, name: "Operations Sync", kind: "Forum", isForum: true, archived: false });
    expect(describeImportedRow(rowOf(page, kArchived))).toMatchObject({ chatId: kArchived, kind: "Group", isForum: false, archived: true });
  });

  it("shows moved and no-longer-active entries in words", () => {
    const moved = describeImportedRow(rowOf(page, kMoved));
    expect(moved.inactiveText).toMatch(/^No longer active: /);
    expect(moved.migrationText).toBe("Moved: Telegram upgraded this group to chat ID -1009900001004. Use the new entry.");
    const gone = describeImportedRow(rowOf(page, kGone));
    expect(gone.inactiveText).toMatch(/^No longer active: /);
    expect(gone.migrationText).toBe("Moved: Telegram upgraded this group, but the file does not include the group it became.");
    expect(describeImportedRow(rowOf(page, kPartialForum)).migrationText).toBe("Upgraded from the older group with chat ID -990001003.");
    expect(describeImportedRow(rowOf(page, kArchived))).toMatchObject({ inactiveText: "", migrationText: "" });
  });

  it("counts topics with General, closed and hidden marked, and warns in words when the topic list is partial", () => {
    const full = describeTopicSummary(rowOf(page, kListedForum).topicSummary);
    expect(full.total).toBe(125);
    expect(full.text).toMatch(/^125 topics \(General/);
    expect(full.warning).toBe("");
    const partial = describeTopicSummary(rowOf(page, kPartialForum).topicSummary);
    expect(partial.text).toBe("2 topics (General)");
    expect(partial.warning).toBe(
      "Topic list incomplete: the file does not hold every topic of this forum (page cap reached); some pages were missed. Export the directory file again to see the rest.",
    );
    expect(describeTopicSummary(null)).toBe(null);
    expect(describeTopic({ topicId: 1, title: "General", isGeneral: true, closed: true, hidden: true })).toEqual({ topicId: 1, title: "General", marks: ["General", "Closed", "Hidden"] });
    expect(describeTopic({ topicId: 9, title: "Migration Notes" }).marks).toEqual([]);
  });

  it("pages topics in words", () => {
    expect(describeTopicsPage({ page: 1, pageSize: 50, total: 125, hasMore: true })).toEqual({ text: "Topics 1–50 of 125", hasPrev: false, hasNext: true, page: 1 });
    expect(describeTopicsPage({ page: 3, pageSize: 50, total: 125, hasMore: false })).toEqual({ text: "Topics 101–125 of 125", hasPrev: true, hasNext: false, page: 3 });
  });

  it("warns in words about a partial snapshot, never a bare Partial", () => {
    const complete = describeGrants(page.grants, { formatWhen });
    expect(complete).toHaveLength(1);
    expect(complete[0].text).toBe("Synthetic Personal Account: 6 groups, 127 topics, fetched at 2026-12-20T19:45:00.000Z.");
    expect(complete[0].warning).toBe("");
    const partial = describeGrants(listFixture({ ...kSnapshot, complete: false, partialReason: "page_cap_reached", missedPages: true }).grants);
    expect(partial[0].warning).toBe(
      "File incomplete: this export does not hold every group you can see (page cap reached); some pages were missed. Groups missing here may still exist. Export the directory file again for the full list.",
    );
    expect(partial[0].warning).not.toBe("Partial");
  });
});

describe("words around the import", () => {
  it("says what the import is and where bot status comes from", () => {
    expect(kImportIntro).toBe("Names and IDs from a file you exported, shown for reference only; nothing here changes who the bot listens to.");
    expect(kBotStatusSourceNote).toContain("not from a live check");
  });

  it("refuses a file over 1 MiB in words before anything is sent", () => {
    expect(kMaxImportBytes).toBe(1048576);
    expect(describeFileRefusal({ size: kMaxImportBytes })).toBe("");
    expect(describeFileRefusal({ size: kMaxImportBytes + 1 })).toBe(
      "This file is 1.00 MiB, over the 1 MiB limit for a directory file. Nothing was sent. Export fewer groups or topics and choose that file.",
    );
    expect(describeFileRefusal({ size: 0 })).toContain("This file is empty.");
    expect(describeFileRefusal(null)).toBe("Choose a .json directory file first.");
  });

  it("refuses text that is not a JSON object and keeps a real export", () => {
    expect(parseSnapshotText("{nope").error).toContain("not valid JSON");
    expect(parseSnapshotText("[1]").error).toContain("does not hold a directory export");
    expect(parseSnapshotText(JSON.stringify(kSnapshot))).toEqual({ snapshot: kSnapshot, error: "" });
  });

  it("announces the result count, with and without a search", () => {
    expect(describeResultCount({ total: 6 })).toBe("6 imported groups.");
    expect(describeResultCount({ total: 1 }, "Quarterly")).toBe("1 imported group matches “Quarterly”.");
    expect(describeResultCount({ total: 2 }, "ops")).toBe("2 imported groups match “ops”.");
    expect(describeResultCount({ total: 0 }, "zzz")).toBe("No imported group matches “zzz”.");
  });

  it("says what an import did, and that a revoked file stored nothing", () => {
    expect(describeImportResult({ counts: { groups: 6, topics: 127 }, accountScope: { label: "Synthetic Personal Account" } })).toBe(
      "Imported 6 groups and 127 topics from Synthetic Personal Account. For reference only: your bot rules did not change.",
    );
    expect(describeImportResult({ revoked: true })).toContain("nothing was stored");
    expect(describeImportResult(null)).toBe("");
  });
});
