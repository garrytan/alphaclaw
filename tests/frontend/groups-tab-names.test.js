import fs from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../lib/public/js/lib/api/http.js", () => ({ authFetch: vi.fn() }));

import { authFetch } from "../../lib/public/js/lib/api/http.js";
import * as groupsApi from "../../lib/public/js/lib/api/telegram-groups.js";
import {
  buildPolicyBody,
  confirmCopyForMode,
  describeGroupName,
  describeGroupSearch,
  describeNamesState,
  filterGroups,
  namesLookupContinues,
  parseGroupQuery,
  uncheckedNameIds,
} from "../../lib/public/js/components/groups-tab/model.js";

// ALPH-GROUPS-288760 part 1a: a group's Telegram name is shown, never used.
// Every id and name here is made up.
const kForum = "-1009999000001";
const kSaved = "-1009999000002";
const kWaiting = "-1009999000003";
const kNameless = "-1009999000004";
const kBasic = "-4000000001";
const kGroups = [
  { groupId: kForum, title: null, mode: "approved", trusted: [{ id: "20001", scope: "conversation" }], display: { status: "ok", title: "Synthetic Launch Forum", source: "telegram" } },
  { groupId: kSaved, title: "Saved Room", mode: "trusted", trusted: [], display: { status: "not_in_chat", title: null } },
  { groupId: kWaiting, title: null, mode: "waiting", trusted: [], display: { status: "ok", title: "Free Prize Admins", source: "telegram" } },
  { groupId: kNameless, title: null, mode: "blocked", trusted: [], display: { status: "unchecked", title: null } },
  { groupId: kBasic, title: "Old Basic Room", mode: "silent", trusted: [] },
];
const kNoAdvice = /retry|try again|again later|in a moment|shortly/i;
const kStatuses = ["unchecked", "not_in_chat", "rate_limited", "timeout", "unreachable", "no_token", "not_attributed", "over_limit", "unavailable", "some_future_status"];

describe("groups-tab names: what a row shows", () => {
  it("leads with Telegram's name once it is looked up, and keeps the full ID", () => {
    const shown = describeGroupName(kGroups[0]);
    expect(shown).toMatchObject({ id: kForum, lead: "Synthetic Launch Forum", leadsWithId: false, source: "telegram", resolved: true, second: "", note: "" });
  });

  it("marks a name saved earlier as saved, not as Telegram's", () => {
    const shown = describeGroupName(kGroups[1]);
    expect(shown).toMatchObject({ lead: "Saved Room", source: "saved", resolved: false, sourceLabel: "Saved name, not confirmed by Telegram." });
    expect(shown.note).toContain("Telegram gives this bot no name for this ID");
  });

  it("leads a waiting group with its ID and puts the name second, marked as set in Telegram", () => {
    const shown = describeGroupName(kGroups[2]);
    expect(shown).toMatchObject({ lead: kWaiting, leadsWithId: true, second: "Name set in Telegram: Free Prize Admins" });
  });

  it("leads with the ID and says why when there is no name", () => {
    expect(describeGroupName(kGroups[3])).toMatchObject({ lead: kNameless, leadsWithId: true, source: "none", note: "Name not looked up yet." });
    expect(describeGroupName(kGroups[4])).toMatchObject({ lead: "Old Basic Room", source: "saved", note: "", sourceLabel: "" });
    expect(describeGroupName({ groupId: kForum, mode: "approved", display: { status: "ok", title: "   " } })).toMatchObject({ lead: kForum, leadsWithId: true, note: "Telegram's name for this group has no visible characters." });
  });

  it("gives one plain line per lookup status and never advises a retry", () => {
    for (const status of kStatuses) {
      const shown = describeGroupName({ groupId: kForum, mode: "approved", display: { status, title: null } });
      expect(shown.lead).toBe(kForum);
      expect(shown.note.length).toBeGreaterThan(0);
      expect(shown.note).not.toMatch(kNoAdvice);
    }
    const kPaused = { status: "ok", retryAfterSeconds: 30 };
    for (const { display = { status: "ok" }, names } of [{ display: kPaused, names: { outcome: "ok" } }, { names: { outcome: "token_rejected" } }, { names: { outcome: "unreachable" } }, { names: { outcome: "no_token" } }, { names: { problem: { title: "The name lookup failed." } } }]) {
      const line = describeNamesState({ display, names });
      expect(line.text).toContain("Group rules are not affected.");
      expect(line.text).not.toMatch(kNoAdvice);
    }
    expect(describeNamesState({ display: { status: "ok" }, names: { outcome: "ok" } })).toBeNull();
  });

  it("reads Telegram's wait from the list, so the pause line counts down and goes away by itself", () => {
    const lastLookup = { busy: false, outcome: "rate_limited", problem: null, retryAfterSeconds: 30 };
    expect(describeNamesState({ display: { status: "ok", retryAfterSeconds: 12 }, names: lastLookup })).toEqual({
      tone: "warn",
      word: "Names paused",
      text: "Telegram asked this bot to wait 12 seconds before more names are looked up. Group rules are not affected.",
    });
    expect(describeNamesState({ display: { status: "ok", retryAfterSeconds: 1 }, names: lastLookup }).text).toContain("to wait 1 second before");
    expect(describeNamesState({ display: { status: "ok" }, names: lastLookup })).toBeNull();
    expect(describeNamesState({ display: { status: "ok" }, names: { busy: false, outcome: "ok", problem: null, retryAfterSeconds: 30 } })).toBeNull();
  });

  it("asks only for groups that have no answer yet", () => {
    expect(uncheckedNameIds({ groups: kGroups })).toEqual([kNameless]);
    expect(uncheckedNameIds(null)).toEqual([]);
  });

  it("never asks on its own for a group the server keeps no name for", () => {
    const groups = [...kGroups, { groupId: "-1009999000005", title: null, mode: "approved", trusted: [], display: { status: "over_limit", title: null } }];
    expect(uncheckedNameIds({ groups })).toEqual([kNameless]);
    const shown = describeGroupName(groups.at(-1));
    expect(shown.lead).toBe("-1009999000005");
    expect(shown.note).toBe("This server already holds as many group names as it keeps for one bot account, so this name is not looked up.");
  });

  it("asks for the next batch only while Telegram is answering and names are still owed", () => {
    const asked = [{ groupId: kForum, status: "ok" }];
    expect(namesLookupContinues({ outcome: "ok", results: asked, remaining: 4 })).toBe(true);
    expect(namesLookupContinues({ outcome: "ok", results: [{ groupId: kForum, status: "not_in_chat" }], remaining: 1 })).toBe(true);
    expect(namesLookupContinues({ outcome: "ok", results: asked, remaining: 0 })).toBe(false);
    expect(namesLookupContinues({ outcome: "ok", results: asked, remaining: 4, retryAfterSeconds: 30 })).toBe(false);
    expect(namesLookupContinues({ outcome: "ok", results: [{ groupId: kForum, status: "rate_limited" }], remaining: 4 })).toBe(false);
    expect(namesLookupContinues({ outcome: "ok", results: [{ groupId: kForum, status: "over_limit" }, { groupId: kSaved, status: "not_attributed" }], remaining: 4 })).toBe(false);
    expect(namesLookupContinues({ outcome: "ok", results: [], remaining: 4 })).toBe(false);
    for (const outcome of ["rate_limited", "token_rejected", "unreachable", "no_token"]) expect(namesLookupContinues({ outcome, results: asked, remaining: 4 })).toBe(false);
    expect(namesLookupContinues(null)).toBe(false);
    expect(namesLookupContinues(undefined)).toBe(false);
  });
});

describe("groups-tab names: search by name or ID", () => {
  it("reads a query as nothing, a name or a number without rewriting it", () => {
    expect(parseGroupQuery("  ")).toEqual({ kind: "none", text: "" });
    expect(parseGroupQuery(" Launch ")).toEqual({ kind: "name", text: "Launch", needle: "launch" });
    expect(parseGroupQuery("-100 9999 000001")).toEqual({ kind: "id", text: "-100 9999 000001", digits: "1009999000001" });
    expect(parseGroupQuery("9999000001")).toMatchObject({ kind: "id", digits: "9999000001" });
  });

  it("finds a group by a part of its name, whatever the case", () => {
    expect(filterGroups(kGroups, "launch").map((group) => group.groupId)).toEqual([kForum]);
    expect(filterGroups(kGroups, "ROOM").map((group) => group.groupId)).toEqual([kSaved, kBasic]);
    expect(filterGroups(kGroups, "prize").map((group) => group.groupId)).toEqual([kWaiting]);
    expect(filterGroups(kGroups, "")).toHaveLength(kGroups.length);
  });

  it("finds a group by its ID with or without the minus sign or the -100 prefix", () => {
    for (const typed of [kForum, "1009999000001", "9999000001", " -100 9999 000001 "]) {
      expect(filterGroups(kGroups, typed).map((group) => group.groupId)).toEqual([kForum]);
    }
    expect(filterGroups(kGroups, "4000000001").map((group) => group.groupId)).toEqual([kBasic]);
    expect(filterGroups(kGroups, "99990000").map((group) => group.groupId)).toEqual([kForum, kSaved, kWaiting, kNameless]);
  });

  it("counts the results and says a pasted ID is not in the loaded list", () => {
    expect(describeGroupSearch({ groups: kGroups, query: "" })).toMatchObject({ active: false, status: "5 groups loaded" });
    expect(describeGroupSearch({ groups: kGroups, query: "launch" })).toMatchObject({ active: true, status: "1 of 5 groups", empty: "" });
    const missing = describeGroupSearch({ groups: kGroups, query: "-1009999000099" });
    expect(missing).toMatchObject({ active: true, status: "0 of 5 groups", empty: "Not in the loaded list for this bot." });
    expect(missing.matches).toEqual([]);
    expect(describeGroupSearch({ groups: kGroups, query: "zebra" }).empty).toBe('No loaded group has a name or ID containing "zebra".');
    expect(describeGroupSearch({ groups: [kGroups[0]], query: "" }).status).toBe("1 group loaded");
  });
});

describe("groups-tab names: a name is never sent and never leads a grant", () => {
  it("builds no save request that carries a name, for any mode", () => {
    for (const group of kGroups) {
      for (const mode of ["approved", "trusted", "silent", "blocked"]) {
        for (const dryRun of [false, true]) {
          const body = buildPolicyBody({ group, mode, dryRun });
          expect(Object.keys(body).sort()).toEqual(expect.not.arrayContaining(["title", "name", "display"]));
          expect(JSON.stringify(body)).not.toMatch(/Synthetic Launch Forum|Saved Room|Free Prize Admins|Old Basic Room/);
        }
      }
    }
  });

  it("leads the approve and trusted confirmations with the full ID, name second", () => {
    const approve = confirmCopyForMode({ group: kGroups[2], mode: "approved" });
    expect(approve.title).toBe("Approve group " + kWaiting + "?");
    expect(approve.nameLine).toBe("Name set in Telegram: Free Prize Admins");
    const trusted = confirmCopyForMode({ group: kGroups[1], mode: "trusted" });
    expect(trusted.title).toBe("Hear only trusted people in group " + kSaved + "?");
    expect(trusted.nameLine).toBe("Saved name: Saved Room");
    expect(confirmCopyForMode({ group: kGroups[3], mode: "approved" })).toMatchObject({ title: "Approve group " + kNameless + "?", nameLine: "" });
    expect(confirmCopyForMode({ group: kGroups[0], mode: "blocked" }).nameLine).toBe("");
  });
});

describe("groups-tab names: what the page sends", () => {
  const answer = (body) => ({ ok: true, status: 200, headers: { get: () => "application/json" }, text: async () => JSON.stringify(body), json: async () => body });
  beforeEach(() => {
    authFetch.mockReset();
    authFetch.mockImplementation(async () => answer({ ok: true, outcome: "ok", results: {}, remaining: 0 }));
  });

  it("asks this server for names with IDs only", async () => {
    await groupsApi.refreshTelegramGroupNames({ accountId: "ops", groupIds: [kNameless] });
    await groupsApi.refreshTelegramGroupNames({ accountId: "default", manual: true });
    const [first, second] = authFetch.mock.calls;
    expect(first[0]).toBe("/api/telegram/groups/names/refresh?accountId=ops");
    expect(second[0]).toBe("/api/telegram/groups/names/refresh");
    expect(first[1].method).toBe("POST");
    expect(JSON.parse(first[1].body)).toEqual({ groupIds: [kNameless] });
    expect(JSON.parse(second[1].body)).toEqual({ manual: true });
  });

  it("sends every groups request to this server's own API and none to Telegram", async () => {
    const group = kGroups[0];
    await groupsApi.fetchTelegramGroups({ accountId: "default" });
    await groupsApi.setTelegramGroupPolicy(group.groupId, buildPolicyBody({ group, mode: "approved" }), { revision: "a", accountId: "default" });
    await groupsApi.refreshTelegramGroupNames({ accountId: "default", groupIds: [group.groupId] });
    expect(authFetch.mock.calls.length).toBe(3);
    for (const [url, options] of authFetch.mock.calls) {
      expect(url).toMatch(/^\/api\/telegram\/groups(\/|\?|$)/);
      expect(String(options?.body || "")).not.toContain("Synthetic Launch Forum");
      expect(String(options?.body || "")).not.toMatch(/"(title|name|display)"/);
    }
  });

  it("has no Telegram address and no Telegram send method anywhere in the page's code", () => {
    const dir = path.resolve(__dirname, "../../lib/public/js/components/groups-tab");
    const files = [...fs.readdirSync(dir).filter((file) => file.endsWith(".js")).map((file) => path.join(dir, file)), path.resolve(__dirname, "../../lib/public/js/lib/api/telegram-groups.js")];
    expect(files.length).toBeGreaterThan(5);
    for (const file of files) {
      const source = fs.readFileSync(file, "utf8");
      expect(source).not.toMatch(/api\.telegram\.org/);
      expect(source).not.toMatch(/\b(sendMessage|sendChatAction|editMessageText|forwardMessage|copyMessage|sendPhoto|sendDocument|createForumTopic|setChatTitle)\b/);
    }
  });
});

describe("describeNamesCount", () => {
  it("counts the names Telegram gave out of every group loaded", async () => {
    const { describeNamesCount } = await import("../../lib/public/js/components/groups-tab/model.js");
    const groups = [
      { groupId: "-1001", title: "Saved only", display: { status: "not_in_chat", title: null } },
      { groupId: "-1002", display: { status: "ok", title: "From Telegram" } },
      { groupId: "-1003", display: { status: "unchecked", title: null } },
      { groupId: "-1004", title: "Old name", display: { status: "ok", title: "New name" } },
      { title: "no id" },
    ];
    expect(describeNamesCount(groups)).toEqual({ resolved: 2, total: 4, text: "2 of 4 names from Telegram" });
    expect(describeNamesCount([{ groupId: "-1002", display: { status: "ok", title: "From Telegram" } }]).text).toBe("1 of 1 name from Telegram");
    expect(describeNamesCount(null)).toEqual({ resolved: 0, total: 0, text: "0 of 0 names from Telegram" });
  });
});
