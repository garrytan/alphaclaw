// Real Chromium run at 390 px of the display-only telegram-discovery.v1
// import on the Groups page. Synthetic fixture only
// (tests/browser/groups-discovery-import-fixture.mjs).
// Run: node tests/browser/groups-discovery-import-smoke.mjs [screenshot-dir]
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright";
import {
  createDiscoveryImportFixture,
  kArchivedGroup,
  kGoneGroup,
  kLastGroup,
  kListedForum,
  kMovedGroup,
  kPartialForum,
  kSnapshotPath,
} from "./groups-discovery-import-fixture.mjs";

const kImportPath = "/api/telegram/groups/discovery-import";
const kNotice = "Directory disconnected — imported names cleared. Your bot rules did not change; falling back to bot names and IDs.";
const kAllowedButtons = new Set(["Import names from a directory file", "Import", "Close", "Show topics", "Hide topics", "Previous topics", "Next topics", "Previous page", "Next page", "Clear imported names"]);
const fixture = await createDiscoveryImportFixture();
const shots = process.argv[2] || path.join(os.homedir(), ".capy", "work", "discovery-import-shots");
fs.mkdirSync(shots, { recursive: true });
const snapshot = JSON.parse(fs.readFileSync(kSnapshotPath, "utf8"));
const jsonFile = (name, value) => ({ name, mimeType: "application/json", buffer: Buffer.from(typeof value === "string" ? value : JSON.stringify(value)) });
const checks = [];
const mark = (name) => {
  checks.push(name);
  console.log("PASS: " + name);
};
let browser;
try {
  browser = await chromium.launch({ executablePath: process.env.CHROME_BIN || "/usr/local/bin/google-chrome", args: ["--no-sandbox"] });
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  page.setDefaultTimeout(10_000);
  const errors = [];
  const browserRequests = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("request", (request) => browserRequests.push({ method: request.method(), url: request.url() }));
  const shot = (name) => page.screenshot({ path: path.join(shots, name + ".png"), fullPage: true });
  const section = () => page.locator("[data-discovery-import]");
  const row = (chatId) => section().locator('[data-imported-chat="' + chatId + '"]');
  const squash = async (locator) => (await locator.innerText()).replace(/\s+/g, " ").trim();
  const noOverflow = async (where) => assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "horizontal overflow at 390 px: " + where);
  const posts = () => fixture.requests.filter((req) => req.method === "POST" && req.path === kImportPath);
  const openForm = async () => {
    if (!(await section().locator("[data-discovery-import-form]").count())) await section().getByRole("button", { name: "Import names from a directory file" }).click();
    await section().locator("[data-discovery-import-form]").waitFor();
  };

  await page.goto(fixture.url);
  await section().getByRole("button", { name: "Import names from a directory file" }).waitFor();
  await section().getByText("Names and IDs from a file you exported, shown for reference only; nothing here changes who the bot listens to.", { exact: true }).waitFor();
  assert.equal(await section().locator('input[type="file"]').count(), 0, "the import form is closed by default");
  assert.equal(await section().locator("[data-imported-chat]").count(), 0);
  assert.equal(posts().length, 0);
  await noOverflow("closed section");
  await shot("01-closed-390");
  mark("the import section is closed by default behind one button, with one sentence saying it is for reference only");

  await page.route("**" + kImportPath + "*", (route) =>
    route.fulfill({ status: 503, contentType: "application/problem+json", body: JSON.stringify({ ok: false, status: 503, code: "config_unreadable", title: "Synthetic: the config file cannot be read" }) }),
  );
  await page.reload();
  await section().getByText("Couldn't load the imported names.", { exact: true }).waitFor();
  await section().getByText("Synthetic: the config file cannot be read", { exact: true }).waitFor();
  assert.doesNotMatch(await squash(section()), /not imported|nothing imported|no import/i, "a failed read never reads as nothing imported");
  await noOverflow("failed first read");
  await shot("01b-first-read-failed-390");
  await page.unroute("**" + kImportPath + "*");
  await section().getByRole("button", { name: "Retry" }).click();
  await section().getByText("Couldn't load the imported names.", { exact: true }).waitFor({ state: "detached" });
  mark("a failed first read says Couldn't load with the server's title and a Retry, never that nothing is imported");

  await openForm();
  await section().locator('input[type="file"]').setInputFiles(jsonFile("too-big.json", "{" + " ".repeat(1024 * 1024) + "}"));
  await section().locator("[data-file-refusal]").waitFor();
  assert.match(await squash(section().locator("[data-file-refusal]")), /^This file is 1\.00 MiB, over the 1 MiB limit for a directory file\. Nothing was sent\./);
  assert.equal(await section().getByRole("button", { name: "Import", exact: true }).isDisabled(), true);
  assert.equal(posts().length, 0, "an oversized file is never sent");
  await noOverflow("oversized file refused");
  await shot("02-over-1mib-refused-390");
  mark("a file over 1 MiB is refused in words in the browser and nothing is sent");

  await section().locator('input[type="file"]').setInputFiles(kSnapshotPath);
  await section().getByText("Ready to import:", { exact: false }).waitFor();
  await noOverflow("file chosen");
  await section().getByRole("button", { name: "Import", exact: true }).click();
  await row(kListedForum).waitFor();
  assert.equal(posts().length, 1, "one import request");
  assert.match(await squash(section().locator("[data-import-result]")), /^Imported 6 groups and 127 topics from Synthetic Personal Account\. For reference only: your bot rules did not change\.$/);
  assert.match(await squash(section().locator("[data-import-count]")), /^6 imported groups\. Page 1 of 2\.$/);
  assert.equal(await section().locator("[data-imported-chat]").count(), 5);
  await noOverflow("imported list");
  await shot("03-imported-list-390");
  mark("the synthetic file imports with one POST and its 6 groups are listed, paged 5 to a page, with the count announced");

  for (const chatId of [kListedForum, kArchivedGroup, kPartialForum, kMovedGroup, kGoneGroup]) {
    const visible = row(chatId).locator('[data-fact="visible-to-you"]');
    const bot = row(chatId).locator('[data-fact="bot-status"]');
    assert.equal(await visible.count(), 1);
    assert.equal(await bot.count(), 1);
    assert.match(await squash(visible), /^Visible to you Listed in the file you exported from Synthetic Personal Account, fetched .+\.$/);
    assert.match(await squash(bot), /^Bot status The bot (lists|does not list) this group/);
    assert.doesNotMatch(await squash(visible), /bot/i, "the file fact says nothing about the bot");
    assert.equal(await row(chatId).locator("code.font-mono", { hasText: new RegExp("^" + chatId + "$") }).count(), 1, "full chat id in font-mono: " + chatId);
  }
  mark("every row shows Visible to you and Bot status as two separate labelled facts, with the full chat ID in font-mono");

  assert.match(await squash(row(kListedForum).locator('[data-fact="bot-status"]')), /^Bot status The bot lists this group\. Its rule now: silent\./);
  assert.match(await squash(row(kListedForum)), /Operations Sync Forum/);
  await section().locator("[data-bot-status-source]").getByText("Bot status comes from what this server already lists, not from a live check with Telegram.", { exact: true }).waitFor();
  mark("the group the bot lists shows its current mode, and the page says bot status is not a live check");

  const notListed = await squash(row(kArchivedGroup));
  assert.match(notListed, /Operations Sync Group Archived/);
  assert.match(notListed, /The bot does not list this group\. This import approves nothing\. Add the bot to this group in Telegram first/);
  const buttonNames = await section().getByRole("button").allInnerTexts();
  assert.deepEqual(buttonNames.filter((name) => !kAllowedButtons.has(name.trim())), [], "only import, paging, topic and clear buttons");
  assert.equal(await section().getByRole("button", { name: /approve|trust|silent|block|allow/i }).count(), 0);
  assert.equal(await section().locator("select, input[type=checkbox], input[type=radio]").count(), 0);
  mark("a group the bot does not list says the import approves nothing and the bot must be added in Telegram first, with no approve, trust or rule control");

  assert.match(await squash(row(kMovedGroup)), /No longer active: .*Moved: Telegram upgraded this group to chat ID -1009900001004\. Use the new entry\./);
  assert.match(await squash(row(kGoneGroup)), /No longer active: .*Moved: Telegram upgraded this group, but the file does not include the group it became\./);
  assert.match(await squash(row(kPartialForum).locator("[data-topic-warning]")), /^Topic list incomplete: the file does not hold every topic of this forum \(page cap reached\); some pages were missed\./);
  await noOverflow("moved and partial rows");
  mark("moved and deactivated entries read No longer active with the migration hint, and a partial topic list has its own warning in words");

  const topics = row(kListedForum).locator("[data-imported-topics]");
  assert.match(await squash(topics), /^125 topics \(General/);
  await topics.getByRole("button", { name: "Show topics" }).click();
  await topics.getByText("Topics 1–50 of 125", { exact: true }).waitFor();
  assert.equal(await topics.locator("ul > li").count(), 50);
  await noOverflow("topics page 1");
  await shot("04-topics-page-1-390");
  await topics.getByRole("button", { name: "Next topics" }).click();
  await topics.getByText("Topics 51–100 of 125", { exact: true }).waitFor();
  await topics.getByRole("button", { name: "Next topics" }).click();
  await topics.getByText("Topics 101–125 of 125", { exact: true }).waitFor();
  assert.equal(await topics.locator("ul > li").count(), 25);
  await topics.getByText("Topic 125", { exact: true }).waitFor();
  assert.equal(await topics.getByRole("button", { name: "Next topics" }).isDisabled(), true);
  assert.ok(fixture.requests.some((req) => req.method === "GET" && req.path === kImportPath && /topicsPage=3/.test(req.url) && req.url.includes("chatId=" + encodeURIComponent(kListedForum))));
  await noOverflow("topics page 3");
  await shot("05-topics-page-3-390");
  mark("the 125-topic forum shows its topics on demand and pages them 50 at a time with topicsPage");

  await section().getByRole("button", { name: "Next page" }).click();
  await row(kLastGroup).waitFor();
  assert.match(await squash(section().locator("[data-import-count]")), /Page 2 of 2\.$/);
  assert.match(await squash(row(kLastGroup)), /Quarterly Retro Archive Group Archived/);
  await noOverflow("list page 2");
  mark("the list pages to the sixth group, an archived basic group");

  await section().getByRole("searchbox").fill("Quarterly");
  await section().locator("[data-import-count]").getByText("1 imported group matches “Quarterly”.", { exact: false }).waitFor();
  assert.equal(await section().locator("[data-imported-chat]").count(), 1);
  await row(kLastGroup).waitFor();
  await noOverflow("search");
  await shot("06-search-390");
  await section().getByRole("searchbox").fill("");
  await section().locator("[data-import-count]").getByText("6 imported groups.", { exact: false }).waitFor();
  mark("search narrows the list on the server and announces the result count");

  await page.reload();
  await row(kListedForum).waitFor();
  assert.equal(posts().length, 1, "a later load imports nothing again");
  assert.equal(await section().locator('input[type="file"]').count(), 0);
  mark("a later load still lists the import the server holds, with the form closed");

  await openForm();
  const tooMany = { ...snapshot, groups: Array.from({ length: 1001 }, (_unused, index) => ({ ...snapshot.groups[1], chatId: "-10099" + String(10000000 + index) })), topicsByChatId: {} };
  await section().locator('input[type="file"]').setInputFiles(jsonFile("too-many.json", tooMany));
  await section().getByText("Ready to import:", { exact: false }).waitFor();
  await section().getByRole("button", { name: "Import", exact: true }).click();
  await section().getByText("The imported snapshot exceeds the size limit", { exact: true }).waitFor();
  await section().getByText("groups exceeds maximum count of 1000", { exact: true }).waitFor();
  await section().getByText("payload_too_large", { exact: true }).waitFor();
  assert.equal(await section().locator("[data-imported-chat]").count(), 5, "the last list stays");
  await noOverflow("413");
  await shot("07-server-413-390");
  mark("a 413 from the server shows the server's title and detail and keeps the last list");

  await section().locator('input[type="file"]').setInputFiles(jsonFile("wrong-version.json", { ...snapshot, schemaVersion: 2 }));
  await section().getByText("Ready to import:", { exact: false }).waitFor();
  await section().getByRole("button", { name: "Import", exact: true }).click();
  await section().getByText("The request is missing a field or has a bad value", { exact: true }).waitFor();
  await section().getByText("invalid_input", { exact: true }).waitFor();
  const refused = fixture.requests.length;
  const problemBody = await (await fetch(fixture.url + kImportPath, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ snapshot: { ...snapshot, schemaVersion: 2 } }) })).json();
  fixture.requests.length = refused;
  assert.ok(problemBody.detail && (await squash(section())).includes(problemBody.detail), "the server's own detail is shown: " + problemBody.detail);
  assert.equal(await section().locator("[data-imported-chat]").count(), 5, "the last list stays");
  await noOverflow("400");
  await shot("08-server-400-390");
  mark("a 400 from the server shows the server's title and detail (" + problemBody.detail + ")");

  await section().locator('input[type="file"]').setInputFiles(jsonFile("partial.json", { ...snapshot, complete: false, partialReason: "page_cap_reached", missedPages: true }));
  await section().getByText("Ready to import:", { exact: false }).waitFor();
  await section().getByRole("button", { name: "Import", exact: true }).click();
  await section().locator("[data-grant-warning]").waitFor();
  assert.match(await squash(section().locator("[data-grant-warning]")), /^File incomplete: this export does not hold every group you can see \(page cap reached\); some pages were missed\. Groups missing here may still exist\. Export the directory file again for the full list\.$/);
  assert.equal(await section().locator("[data-grant-warning]").getByText("Partial", { exact: true }).count(), 0);
  assert.equal(posts().length, 4);
  await noOverflow("partial file");
  await shot("08b-partial-file-390");
  mark("a partial file imports with its own warning in words, never a bare Partial");

  await section().getByRole("button", { name: "Clear imported names" }).click();
  await section().locator("[data-import-notice]").getByText(kNotice, { exact: true }).waitFor();
  await section().locator("[data-imported-chat]").first().waitFor({ state: "detached" });
  assert.equal(fixture.requests.filter((req) => req.method === "DELETE" && req.path === kImportPath).length, 1);
  await noOverflow("cleared");
  await shot("09-cleared-390");
  mark("Clear imported names sends one DELETE, shows the server's notice and the list is gone");

  const mutating = fixture.requests.filter((req) => req.method !== "GET");
  assert.deepEqual([...new Set(mutating.map((req) => req.method + " " + req.path))].sort(), ["DELETE " + kImportPath, "POST " + kImportPath]);
  assert.equal(fixture.requests.filter((req) => req.method === "PUT").length, 0, "no policy PUT");
  assert.equal(fixture.readConfigText(), fixture.configAtStart, "openclaw.json is byte-for-byte unchanged");
  assert.deepEqual(fixture.telegramCalls, [], "Telegram was never called");
  mark("no policy PUT was sent, openclaw.json is unchanged and Telegram was never called");

  const outside = browserRequests.filter((req) => !req.url.startsWith(fixture.url + "/") && !req.url.startsWith("data:") && !req.url.startsWith("blob:"));
  assert.deepEqual(outside, [], "no request left this server");
  const apiPaths = [...new Set(fixture.requests.filter((req) => req.path.startsWith("/api/")).map((req) => req.path))].sort();
  assert.deepEqual(apiPaths, ["/api/guest-notes", "/api/telegram/groups", kImportPath], "only this server's Groups page API was used");
  mark("no request left this server: the page only read its own guest notes and groups and used the discovery-import route");

  assert.deepEqual(errors, []);
  console.log("PASS: " + checks.length + " checks");
} finally {
  await browser?.close();
  await fixture.close();
}
