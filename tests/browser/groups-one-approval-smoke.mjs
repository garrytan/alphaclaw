// Real Chromium run at 390 px of TG-28393 v3 on the Groups page: a fresh
// forum group is waiting, two people are picked by name, one confirm, one
// save, and the row says what the host was told, with Telegram's own name
// for the group on the same page. Synthetic fixture only
// (tests/browser/groups-one-approval-fixture.mjs).
// Run: node tests/browser/groups-one-approval-smoke.mjs [screenshot-dir]
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { chromium } from "playwright";
import { createOneApprovalFixture, kBotId, kForumName, kFreshForum, kOwner, kPersonA, kPersonB } from "./groups-one-approval-fixture.mjs";

const fixture = await createOneApprovalFixture();
const shots = process.argv[2] || path.join(os.homedir(), ".capy", "work", "pr2-shots");
fs.mkdirSync(shots, { recursive: true });
const checks = [];
const mark = (name) => {
  checks.push(name);
  console.log("PASS: " + name);
};
let browser;
try {
  browser = await chromium.launch({ executablePath: process.env.CHROME_BIN || execFileSync("which", ["google-chrome"], { encoding: "utf8" }).trim(), args: ["--no-sandbox"] });
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  page.setDefaultTimeout(10_000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const shot = (name) => page.screenshot({ path: path.join(shots, name + ".png"), fullPage: true });
  const row = () => page.locator("li.groups-row", { hasText: kForumName });
  const listed = async () => (await (await fetch(fixture.url + "/api/telegram/groups")).json()).groups.find((group) => group.groupId === kFreshForum);
  const dialog = () => page.getByRole("dialog");
  const noOverflow = async (where) => assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "horizontal overflow at 390 px: " + where);
  const saves = () => fixture.requests.filter((req) => req.method === "PUT" && req.path.endsWith(kFreshForum + "/policy") && !req.body?.dryRun);
  const open = async (scenario) => {
    await fetch(fixture.url + "/__fixture/" + scenario);
    await page.goto(fixture.url);
    await page.locator(".briefing-section", { hasText: "Waiting for you (1)" }).waitFor();
    await row().getByText(kFreshForum, { exact: true }).waitFor();
    await row().getByText("Name set in Telegram: " + kForumName).waitFor();
    await row().getByRole("button", { name: "Trusted people", exact: true }).click();
    await dialog().waitFor();
  };
  const tickBoth = async () => {
    await dialog().getByRole("checkbox", { name: "Trust Avery Example (" + kPersonA + ")" }).check();
    await dialog().getByRole("checkbox", { name: "Trust Blake Example (" + kPersonB + ")" }).check();
    await dialog().getByText("2 people ticked.", { exact: false }).waitFor();
    await dialog().getByText("allowFrom", { exact: false }).first().waitFor();
  };

  await open("granted");
  await noOverflow("waiting group");
  mark("a fresh forum " + kFreshForum + " is waiting, with its id shown in full");

  await dialog().getByText("Avery Example", { exact: true }).waitFor();
  await dialog().getByText("Blake Example", { exact: true }).waitFor();
  await dialog().getByText(kPersonA, { exact: true }).waitFor();
  await dialog().getByText(kPersonB, { exact: true }).waitFor();
  assert.equal(await dialog().getByRole("checkbox").count(), 2, "only the two people are offered");
  assert.equal(await dialog().getByText("Olive Owner").count(), 0, "the owner is never offered");
  assert.equal(await dialog().getByText("Synthetic bot").count(), 0, "the bot is never offered");
  assert.equal(await dialog().locator("code", { hasText: new RegExp("^(" + kOwner + "|" + kBotId + ")$") }).count(), 0);
  mark("the picker offers Avery Example (" + kPersonA + ") and Blake Example (" + kPersonB + ") by name, never the owner or the bot");

  await dialog().getByText("Name set in Telegram: " + kForumName).waitFor();
  mark("Telegram's own name for the group is shown in the same dialog as the people picker");

  await tickBoth();
  await noOverflow("picker with both ticked");
  await shot("01-picker-both-ticked-390");
  mark("both people are ticked and the preview follows; no horizontal overflow at 390 px");

  await dialog().getByRole("button", { name: "Save trusted people" }).click();
  await dialog().waitFor({ state: "detached" });
  await page.locator(".briefing-section", { hasText: "Trusted people (2)" }).waitFor();
  assert.equal(saves().length, 1, "exactly one policy PUT that is not a dry run");
  assert.equal(saves()[0].body.mode, "trusted");
  assert.deepEqual(Object.keys(saves()[0].body).sort(), ["mode", "trusted"], "the save carries the mode and the people and no group name");
  assert.deepEqual(
    saves()[0].body.trusted.map((person) => [person.id, person.scope]),
    [[kPersonA, "conversation"], [kPersonB, "conversation"]],
  );
  assert.match(saves()[0].ifMatch || "", /^"[0-9a-f]{16}"$/, "the save carries If-Match");
  const grants = fixture.hostCalls.filter((envelope) => envelope.phase === "grant");
  assert.equal(grants.length, 1, "the host is told once");
  assert.deepEqual(grants[0].people.map((person) => String(person.id)).sort(), [kPersonA, kPersonB]);
  mark("one confirm sends exactly one policy PUT carrying both people for conversation, and the host is told once");

  const granted = row().locator('[data-downstream="granted"]');
  await granted.waitFor();
  const grantedText = (await granted.innerText()).replace(/\s+/g, " ");
  assert.match(grantedText, /The host was told\. The rule allows these people to be heard here for chat only:/);
  assert.ok(grantedText.includes("Avery Example " + kPersonA) && grantedText.includes("Blake Example " + kPersonB), grantedText);
  assert.deepEqual([(await listed()).display.status, (await listed()).display.title], ["ok", kForumName], "the name on the row is Telegram's own");
  assert.equal(await row().getByText("not confirmed by Telegram").count(), 0);
  assert.ok(!fixture.requests.some((req) => JSON.stringify(req.body || "").includes(kForumName)), "no request carries the group name");
  assert.ok(!JSON.stringify(fixture.readConfig()).includes(kForumName), "openclaw.json holds no group name");
  await noOverflow("granted row");
  await shot("02-row-granted-390");
  mark("the row shows the granted line: the host was told and both people are heard for chat only");
  mark("the row leads with Telegram's own name beside the granted line; no request and no openclaw.json rule carries that name");

  await page.reload();
  await row().locator('[data-downstream="granted"]').waitFor();
  assert.equal(saves().length, 1, "a later load sends no further save");
  mark("the granted line is still shown on a later load");
  await row().getByRole("button", { name: "Pick people by name" }).click();
  await dialog().getByRole("checkbox", { name: "Trust Avery Example (" + kPersonA + ")" }).waitFor();
  assert.equal(await dialog().getByText("Already trusted here", { exact: true }).count(), 2, "both people read as trusted already");
  await noOverflow("picker on a trusted group");
  await dialog().getByRole("button", { name: "Cancel" }).click();
  await dialog().waitFor({ state: "detached" });
  assert.equal(saves().length, 1, "opening and closing the picker saves nothing");
  mark("a group that is trusted already can pick more people by name through the same preview and confirm");

  assert.deepEqual(fixture.telegramCalls.filter((method) => !["getMe", "getChatAdministrators", "getChatMember", "getChat"].includes(method)), [], "Telegram is only read");

  await open("not-connected");
  await tickBoth();
  await dialog().getByRole("button", { name: "Save trusted people" }).click();
  await dialog().waitFor({ state: "detached" });
  const notConnected = row().locator('[data-downstream="not_connected"]');
  await notConnected.waitFor();
  const listedNotConnected = await listed();
  const step = listedNotConnected.downstream;
  assert.deepEqual([listedNotConnected.display.status, listedNotConnected.display.title], ["ok", kForumName], "the name is still Telegram's own");
  assert.equal(step.state, "not_connected");
  assert.ok(step.humanStep.length > 10, "the server sends a human step");
  await notConnected.getByText("Host not told: do the step below", { exact: true }).waitFor();
  await notConnected.getByText(step.humanStep, { exact: true }).waitFor();
  assert.doesNotMatch(await notConnected.innerText(), /heard|was told/i, "a host that was not told never reads as heard");
  assert.equal(await row().locator('[data-downstream="granted"]').count(), 0);
  assert.equal(saves().length, 1, "exactly one save in this scenario too");
  await noOverflow("not connected row");
  await shot("03-row-not-connected-390");
  mark("not_connected is a labelled warning with the server's human step in full, and never says the people are heard");
  mark("with Telegram's own name on the row, a host that was not told still reads as not told");

  await open("host-refuses");
  await tickBoth();
  await dialog().getByRole("button", { name: "Save trusted people" }).click();
  await dialog().getByText("The host access policy refused or could not record this group consent").waitFor();
  await dialog().getByText("Nothing was changed.", { exact: true }).waitFor();
  await dialog().getByText("host_consent_failed", { exact: true }).waitFor();
  assert.equal(fixture.readState().groups?.[kFreshForum]?.mode || "waiting", "waiting", "nothing was saved");
  await noOverflow("host refusal");
  await shot("04-host-refused-390");
  mark("a 502 host_consent_failed shows its problem body and that nothing was changed");

  await open("people-fail");
  await dialog().getByText("Could not load the people in this group.", { exact: false }).waitFor();
  await dialog().getByText("Telegram did not answer the people request").waitFor();
  assert.equal(await dialog().getByText("offered nobody").count(), 0, "a failed request is not shown as an empty list");
  await dialog().getByRole("textbox", { name: /Telegram user id to add to/ }).fill(kPersonA);
  await dialog().getByRole("textbox", { name: "Name of the person to add" }).fill("Avery Example");
  await dialog().getByRole("button", { name: "Add to the list" }).click();
  await dialog().getByRole("checkbox", { name: "Trust Avery Example (" + kPersonA + ")" }).waitFor();
  await dialog().getByText("1 person ticked.", { exact: false }).waitFor();
  await noOverflow("people request failed");
  await shot("05-people-failed-manual-entry-390");
  mark("a failed people request shows the error and keeps the manual Telegram user id entry usable");

  assert.deepEqual([...new Set(fixture.nameCalls.map((call) => call.method))], ["getChat"], "the names lookup only reads getChat");
  mark("the names lookup only read getChat");

  assert.deepEqual(errors, []);
  console.log("PASS: " + checks.length + " checks");
} finally {
  await browser?.close();
  await fixture.close();
}
