// Real Chromium run of the Groups page (GroupsTab, its dialogs and the API
// client) against the real Telegram group rules routes on a fake box
// (tests/browser/groups-page-fixture.mjs).
// Run: node tests/browser/groups-page-smoke.mjs [screenshot-dir]
import assert from "node:assert/strict";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { chromium } from "playwright";
import { createGroupsFixture, kGroups, kOpsGroups, kTelegramTitles } from "./groups-page-fixture.mjs";

const fixture = await createGroupsFixture();
const shots = process.argv[2] || null;
const checks = [];
const mark = (name) => {
  checks.push(name);
  console.log("PASS: " + name);
};
let browser;
try {
  browser = await chromium.launch({ executablePath: process.env.CHROME_BIN || execFileSync("which", ["google-chrome"], { encoding: "utf8" }).trim(), args: ["--no-sandbox"] });
  const page = await browser.newPage({ viewport: { width: 1100, height: 1400 } });
  page.setDefaultTimeout(10_000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const shot = async (name) => shots && page.screenshot({ path: path.join(shots, name + ".png"), fullPage: true });
  const row = (name) => page.locator("li.groups-row", { hasText: name });
  const dialog = () => page.getByRole("dialog");
  const state = () => fixture.readState();

  await page.goto(fixture.url);
  await page.getByText("2 groups wait for you to pick a rule.", { exact: true }).waitFor();
  const titles = await page.locator(".briefing-section-title").allInnerTexts();
  assert.deepEqual(titles, ["Waiting for you (2)", "Custom (1)", "Approved (2)", "Trusted people (1)", "Silent (2)", "Blocked (2)", "Guest notes", "Blocked people"]);
  await row("Core team").getByText("Anonymous admins are not heard").waitFor();
  await row("Old marketplace").getByText("Bad Gateway", { exact: false }).waitFor();
  await shot("groups-full");
  mark("sections in order, warnings and a failed leave shown");

  // Names (ALPH-GROUPS-288760 part 1a): Telegram's own name once looked up,
  // the full ID with a copy button on every row, and one search field.
  await row(kTelegramTitles.falcon).locator(".groups-row-title", { hasText: kTelegramTitles.falcon }).waitFor();
  const rowCount = await page.locator("li.groups-row").count();
  assert.equal(rowCount, Object.keys(kGroups).length);
  for (const groupId of Object.values(kGroups)) {
    await page.locator("li.groups-row", { hasText: groupId }).getByRole("button", { name: "Copy group ID " + groupId }).waitFor();
  }
  assert.equal(await row("Weekend plans").locator(".groups-row-title").innerText(), kGroups.weekend, "a waiting group leads with its ID");
  await row("Weekend plans").getByText("Name set in Telegram: Weekend plans").waitFor();
  await row("Old marketplace").getByText("Telegram gives this bot no name for this ID", { exact: false }).waitFor();
  await row("Old marketplace").getByText("Saved name, not confirmed by Telegram.", { exact: false }).waitFor();
  const search = page.getByRole("searchbox", { name: "Find a group by name or ID" });
  const status = page.locator(".groups-search-status");
  assert.equal(await status.innerText(), rowCount + " groups loaded");
  await search.fill(kGroups.falcon.replace(/^-100/, ""));
  await page.getByText("1 of " + rowCount + " groups", { exact: true }).waitFor();
  assert.deepEqual(await page.locator("li.groups-row .groups-row-title").allInnerTexts(), [kTelegramTitles.falcon]);
  await search.fill("PLANS");
  await page.getByText("1 of " + rowCount + " groups", { exact: true }).waitFor();
  assert.equal(await page.locator("li.groups-row").count(), 1);
  await row("Weekend plans").waitFor();
  await search.fill("-1009999000099");
  await page.getByText("Not in the loaded list for this bot.", { exact: false }).waitFor();
  assert.equal(await page.locator("li.groups-row").count(), 0);
  await shot("groups-search-not-loaded");
  await page.getByRole("button", { name: "Clear the search" }).click();
  await page.getByText(rowCount + " groups loaded", { exact: true }).waitFor();
  assert.equal(await page.locator("li.groups-row").count(), rowCount);
  assert.ok(fixture.telegramCalls.length > 0 && fixture.telegramCalls.every((call) => call.method === "getChat"), "names are read with getChat only");
  await shot("groups-names");
  mark("Telegram names, full IDs with a copy button, and search by name or ID");

  await row("Weekend plans").getByRole("button", { name: "Approved", exact: true }).click();
  await dialog().getByText("Approve group " + kGroups.weekend + "?", { exact: false }).waitFor();
  await dialog().getByText("Name set in Telegram: Weekend plans", { exact: true }).waitFor();
  await dialog().getByText("No entry in openclaw.json", { exact: false }).waitFor();
  await dialog().getByRole("button", { name: "Approve group" }).click();
  await page.locator(".briefing-section", { hasText: "Approved (3)" }).waitFor();
  assert.equal(state().groups[kGroups.weekend].mode, "approved");
  const puts = fixture.requests.filter((req) => req.method === "PUT" && req.path.endsWith(kGroups.weekend + "/policy"));
  assert.equal(puts[0].body.dryRun, true, "the preview is a dry run");
  assert.match(puts[1].ifMatch || "", /^"[0-9a-f]{16}"$/, "the save carries If-Match");
  mark("a waiting group is approved through a dry-run preview and an If-Match save");

  const falcon = row("Project Falcon");
  await falcon.getByRole("textbox", { name: /Telegram user id to trust/ }).fill("100000001");
  await falcon.getByRole("button", { name: "Add person" }).click();
  await falcon.getByText("That is an owner", { exact: false }).waitFor();
  await falcon.getByRole("textbox", { name: /Telegram user id to trust/ }).fill("100000006");
  await falcon.getByRole("textbox", { name: "Name" }).fill("Riley");
  await falcon.getByRole("button", { name: "Add person" }).click();
  await falcon.getByText("Riley", { exact: true }).waitFor();
  assert.deepEqual(state().groups[kGroups.falcon].trusted, [{ id: "100000006", scope: "actions", label: "Riley" }]);
  mark("trusted people are added with a scope; an owner id is refused in the form");

  await row("Forum with topics").getByRole("button", { name: "Approved", exact: true }).click();
  await dialog().getByText("A forum topic in this group overrides who may talk there").waitFor();
  await dialog().getByRole("button", { name: "Preview with the topic overrides removed" }).click();
  await dialog().getByText("this mode applies to every topic", { exact: false }).waitFor();
  await dialog().getByRole("button", { name: "Approve group" }).click();
  await dialog().waitFor({ state: "detached" });
  const forum = fixture.readConfig().channels.telegram.groups[kGroups.forum];
  assert.equal(forum.groupPolicy, "open");
  assert.equal(forum.topics["7"].allowFrom, undefined, "topic overrides removed");
  mark("a topic override is explained and removed only after a second preview");

  await row("Imported group").getByRole("button", { name: "Silent", exact: true }).click();
  await dialog().getByText("backed up", { exact: false }).waitFor();
  await dialog().getByRole("button", { name: "Replace rules" }).click();
  await dialog().waitFor({ state: "detached" });
  assert.equal(state().groups[kGroups.imported].mode, "silent");
  mark("a Custom group is converted only after confirming its rules are replaced");

  await row("Old marketplace").getByRole("button", { name: "Try leaving again" }).click();
  await row("Old marketplace").getByText("Part of the change was saved", { exact: false }).waitFor();
  mark("a failed leave renders its problem body with the partial side effect");

  await page.getByRole("textbox", { name: "Telegram user id to block" }).fill("100000010");
  await page.getByRole("textbox", { name: "Name of the person to block" }).fill("Casey");
  await page.getByRole("button", { name: "Block person" }).click();
  await dialog().getByText("Block Casey?").waitFor();
  await dialog().getByRole("button", { name: "Block person" }).click();
  await page.getByRole("button", { name: "Unblock Casey" }).waitFor();
  await page.getByRole("button", { name: "Unblock Pat" }).click();
  await page.getByRole("button", { name: "Unblock Pat" }).waitFor({ state: "detached" });
  assert.deepEqual(state().blockedSenders.map((person) => person.id), ["100000007", "100000010"]);
  mark("blocking asks first; unblocking is one click");

  const family = row("Family chat");
  await family.getByRole("button", { name: "Test this group" }).click();
  await family.getByRole("button", { name: "Run test" }).click();
  await family.locator(".groups-verdict", { hasText: "Alex" }).getByText("Replies").waitFor();
  await family.locator(".groups-verdict", { hasText: "Spam bot" }).locator(".groups-verdict-reason", { hasText: "On your block list." }).waitFor();
  mark("Test this group shows each sender's verdict");

  await fetch(fixture.url + "/__fixture/guard-off");
  await page.reload();
  await page.getByText("Blocks are not enforced").waitFor();
  await row("Family chat").getByRole("button", { name: "Test this group" }).click();
  await row("Family chat").getByRole("button", { name: "Run test" }).click();
  await row("Family chat").locator(".groups-verdict", { hasText: "Spam bot" }).getByText("the group guard is not running", { exact: false }).first().waitFor();
  await shot("groups-guard-off");
  mark("an unenforced group guard shows a banner and the test says the block does not apply");

  await fetch(fixture.url + "/__fixture/unreadable");
  await page.reload();
  await page.getByText("Fix AlphaClaw's group rules file to use this page").waitFor();
  assert.equal(await page.locator("li.groups-row").count(), 0, "no group is editable while the rules file is unreadable");
  await shot("groups-rules-unreadable");
  mark("rules_unreadable renders its own card and hides every control");

  await fetch(fixture.url + "/__fixture/unconfigured");
  await page.reload();
  await page.getByText("Telegram is not set up", { exact: true }).waitFor();
  mark("an unconfigured box points at Channels");

  await fetch(fixture.url + "/__fixture/full");
  // 390 px, names: how many names Telegram gave out of the groups loaded, a
  // row with an ID and no name, the same name under two bot accounts, and
  // proof that a search and a refresh only read.
  await page.setViewportSize({ width: 390, height: 1400 });
  await page.goto(fixture.url + "/");
  await page.getByText("2 groups wait for you to pick a rule.").waitFor();
  const loaded = Object.keys(kGroups).length;
  const named = Object.keys(kTelegramTitles).length;
  await page.getByText(named + " of " + loaded + " names from Telegram", { exact: true }).waitFor();
  const rulesOf = async (account = "default") => {
    const body = await (await fetch(fixture.url + "/api/telegram/groups?accountId=" + account)).json();
    return body.groups.map(({ display, activation, ...rule }) => rule);
  };
  const before = { rules: await rulesOf(), config: JSON.stringify(fixture.readConfig()), state: JSON.stringify(fixture.readState()), calls: fixture.telegramCalls.length, requests: fixture.requests.length };
  await page.getByRole("searchbox", { name: "Find a group by name or ID" }).fill("family");
  await page.getByText("1 of " + loaded + " groups", { exact: true }).waitFor();
  const refreshed = page.waitForResponse((res) => res.url().endsWith("/api/telegram/groups/names/refresh") && res.request().postDataJSON()?.manual === true);
  await page.getByRole("button", { name: "Refresh names" }).click();
  assert.equal((await refreshed).status(), 200);
  await page.getByRole("button", { name: "Refresh names" }).waitFor();
  const reads = fixture.telegramCalls.slice(before.calls);
  assert.ok(reads.length > 0, "the refresh asked Telegram for names");
  assert.ok(reads.every((call) => call.method === "getChat"), "a refresh reads names with getChat and sends nothing");
  const written = fixture.requests.slice(before.requests).filter((req) => req.method !== "GET");
  assert.deepEqual([...new Set(written.map((req) => req.method + " " + req.path))], ["POST /api/telegram/groups/names/refresh"]);
  assert.deepEqual(await rulesOf(), before.rules, "a search and a refresh change no rule");
  assert.equal(JSON.stringify(fixture.readConfig()), before.config, "openclaw.json is unchanged");
  assert.equal(JSON.stringify(fixture.readState()), before.state, "the group rules file is unchanged");
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "horizontal overflow at 390px after a search");
  await shot("groups-390-names-refresh");
  mark("390 px: " + named + " of " + loaded + " names from Telegram; a search and a refresh made " + reads.length + " getChat reads, sent nothing and changed no rule");

  await fetch(fixture.url + "/__fixture/multi");
  await page.goto(fixture.url + "/?account=ops");
  const opsFamily = page.locator("li.groups-row", { hasText: kOpsGroups.family });
  const idOnly = page.locator("li.groups-row", { hasText: kOpsGroups.unnamed });
  await page.getByText("1 of 2 names from Telegram", { exact: true }).waitFor();
  assert.equal(await opsFamily.locator(".groups-row-title").innerText(), "Family chat");
  assert.match(await opsFamily.locator(".groups-row-id").innerText(), new RegExp(kOpsGroups.family + "[\\s\\S]*bot account ops"));
  assert.equal(await idOnly.locator(".groups-row-title").innerText(), kOpsGroups.unnamed, "a group with no name shows its ID alone");
  await idOnly.getByText("Telegram gives this bot no name for this ID", { exact: false }).waitFor();
  await idOnly.getByRole("button", { name: "Copy group ID " + kOpsGroups.unnamed }).waitFor();
  assert.match(await idOnly.locator(".groups-row-id").innerText(), /bot account ops/);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "horizontal overflow at 390px with two bot accounts");
  await shot("groups-390-names-ops-account");
  await page.goto(fixture.url + "/");
  const defaultFamily = page.locator("li.groups-row", { hasText: kGroups.family });
  await page.getByText("1 of 1 name from Telegram", { exact: true }).waitFor();
  assert.equal(await defaultFamily.locator(".groups-row-title").innerText(), "Family chat");
  assert.match(await defaultFamily.locator(".groups-row-id").innerText(), new RegExp(kGroups.family + "[\\s\\S]*bot account default"));
  assert.ok(fixture.telegramCalls.every((call) => call.method === "getChat"), "every Telegram call of the run is a getChat read");
  await shot("groups-390-names-default-account");
  mark("390 px: a row with an ID and no name, and one name under two bot accounts kept apart by full ID and bot account");
  await fetch(fixture.url + "/__fixture/full");

  for (const [width, theme] of [[390, "dark"], [1100, "light"]]) {
    await page.setViewportSize({ width, height: 1400 });
    await page.goto(fixture.url + (theme === "light" ? "/?theme=light" : "/"));
    await page.getByText("2 groups wait for you to pick a rule.").waitFor();
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "horizontal overflow at " + width + "px");
    await shot("groups-" + width + "-" + theme);
  }
  mark("no horizontal overflow at 390 px; light theme renders");
  const sent = fixture.requests.filter((req) => req.method !== "GET");
  assert.ok(sent.length > 5);
  for (const req of sent) {
    assert.ok(req.path.startsWith("/api/telegram/"), "the page called " + req.path);
    assert.ok(!("title" in (req.body || {})) && !("name" in (req.body || {})), "a request to " + req.path + " carried a name");
  }
  mark("no request carries a group name, and every request goes to this server's own API");
  assert.deepEqual(errors, []);
  console.log("PASS: " + checks.length + " checks");
} finally {
  await browser?.close();
  await fixture.close();
}
