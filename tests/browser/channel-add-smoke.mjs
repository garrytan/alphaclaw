// Real Chromium run of adding a WhatsApp channel: the shipped Channels
// component and its Add channel modal against the real channel routes and
// operation event stream on a fake box (tests/browser/channel-add-fixture.mjs).
// Run: node tests/browser/channel-add-smoke.mjs [screenshot-dir]
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { chromium } from "playwright";
import { createChannelAddFixture, kOwnerNumber } from "./channel-add-fixture.mjs";

const fixture = await createChannelAddFixture();
const shots = process.argv[2] || null;
if (shots) fs.mkdirSync(shots, { recursive: true });
const checks = [];
const mark = (name) => {
  checks.push(name);
  console.log("PASS: " + name);
};
let browser;
try {
  browser = await chromium.launch({ executablePath: process.env.CHROME_BIN || execFileSync("which", ["google-chrome"], { encoding: "utf8" }).trim(), args: ["--no-sandbox"] });
  const context = await browser.newContext({ viewport: { width: 1100, height: 820 } });
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const shot = async (name) => shots && page.screenshot({ path: path.join(shots, name + ".png") });
  const dialog = () => page.getByRole("dialog");
  const step = (id, state) => dialog().locator('[data-step="' + id + '"][data-state="' + state + '"]');
  const seed = (scenario, holds = []) => fetch(fixture.url + "/__fixture/" + scenario + "?hold=" + holds.join(","));
  const release = async (point) => {
    for (let i = 0; i < 100 && !fixture.release(point); i += 1) await new Promise((resolve) => setTimeout(resolve, 50));
  };
  const openForm = async (query = "") => {
    await page.goto(fixture.url + "/" + query);
    await page.getByText("Telegram", { exact: true }).waitFor();
    await page.getByRole("button", { name: "Add channel" }).click();
    await page.getByRole("button", { name: "WhatsApp", exact: true }).click();
    await dialog().getByText("Add WhatsApp Channel").waitFor();
  };
  const submit = async () => {
    await dialog().getByPlaceholder("+15551234567").fill(kOwnerNumber);
    await dialog().getByRole("button", { name: "Create Channel" }).click();
  };

  await seed("success", ["install", "stopping", "waiting_ready"]);
  await openForm();
  await shot("01-add-whatsapp-form");
  await submit();
  await dialog().getByText("Adding WhatsApp channel").waitFor();
  await step("save", "done").waitFor();
  await step("register", "active").getByText("downloads the WhatsApp plugin", { exact: false }).waitFor();
  assert.equal(await dialog().getByRole("button", { name: "Create Channel" }).count(), 0, "the form is replaced by the progress panel");
  assert.ok(await dialog().getByRole("button", { name: "Hide" }).isDisabled(), "the window stays open while the add could still be undone");
  await page.keyboard.press("Escape");
  await dialog().getByText("You can hide this window once the channel is saved.").waitFor();
  await shot("02-installing-plugin");
  mark("pressing Create channel swaps the form for a live step list, starting with the plugin install");

  await release("install");
  await step("register", "done").waitFor();
  await step("stop", "active").getByText("Asking OpenClaw to pause its current work", { exact: false }).waitFor();
  await page.waitForTimeout(2200);
  const stopTimer = await step("stop", "active").locator(".tabular-nums").innerText();
  assert.match(stopTimer, /^[2-9]s$/, "the active row counts up: " + stopTimer);
  await shot("03-stopping-gateway");
  mark("the gateway stop shows what OpenClaw is doing and a running timer");

  await release("stopping");
  await step("stop", "done").waitFor();
  await step("start", "done").waitFor();
  await step("ready", "active").getByText("loading plugins", { exact: false }).waitFor();
  await shot("04-waiting-for-ready");
  mark("start and readiness are separate rows, each finished row keeps its own time");

  await release("waiting_ready");
  await dialog().getByText("WhatsApp channel added").waitFor();
  await dialog().getByText("Gateway ready.").waitFor();
  assert.equal(await dialog().locator('[data-step][data-state="done"]').count(), 5);
  await page.waitForFunction(() => document.activeElement?.matches?.("[data-channel-create]"));
  await dialog().getByRole("button", { name: "Link WhatsApp" }).waitFor();
  await page.getByText("WhatsApp", { exact: true }).waitFor();
  await shot("05-ready-link-whatsapp");
  const saved = fixture.readConfig();
  assert.deepEqual(saved.channels.whatsapp.accounts.default.allowFrom, ["${WHATSAPP_OWNER_NUMBER}"]);
  assert.ok(saved.plugins.allow.includes("whatsapp"), "the plugin allowlist admits whatsapp");
  assert.ok(saved.bindings.some((binding) => binding.agentId === "main" && binding.match?.channel === "whatsapp"));
  assert.ok(fixture.commands().some((command) => command.startsWith("channels add --channel whatsapp")));
  mark("a finished add says Ready, names the next step and has written the channel, allowlist and binding");

  await dialog().getByRole("button", { name: "Link WhatsApp" }).click();
  const linkDialog = page.getByRole("dialog", { name: "Link WhatsApp via QR" });
  await linkDialog.getByRole("img", { name: "WhatsApp QR code to scan with your phone" }).waitFor();
  assert.equal(await page.getByRole("dialog").count(), 1, "one window at a time: the progress window hands over to the QR window");
  assert.equal(await page.locator("[data-channel-create]").count(), 0, "the progress panel is gone once the QR window is open");
  assert.deepEqual(fixture.loginRequests()[0], { method: "web.login.start", accountId: "default" }, "the QR is requested for the account that was just added");
  assert.equal(await page.locator("[data-channel-create-notice]").count(), 0, "a finished add leaves no notice behind the QR window");
  await shot("05b-link-whatsapp-qr");
  await linkDialog.getByRole("button", { name: "Close" }).first().click();
  await linkDialog.waitFor({ state: "detached" });
  mark("Link WhatsApp opens the WhatsApp QR window for the new account, with a code to scan");

  await seed("slow-stop", ["terminating"]);
  await openForm();
  await submit();
  await step("stop", "active").getByText("has not exited. AlphaClaw is stopping it now.", { exact: false }).waitFor();
  await shot("06-openclaw-did-not-exit");
  await release("terminating");
  await dialog().getByText("WhatsApp channel added").waitFor();
  mark("a gateway that closes its port but does not exit is named, then stopped");

  const notice = page.locator("[data-channel-create-notice]");
  await seed("restart-failed", ["waiting_ready"]);
  await openForm();
  await submit();
  await step("ready", "active").waitFor();
  await dialog().getByRole("button", { name: "Hide" }).click();
  await release("waiting_ready");
  await page.getByText("Channel saved, but the gateway restart did not finish").waitFor();
  await notice.getByText("WhatsApp channel saved, gateway not ready yet").waitFor();
  await shot("12-outcome-kept-on-page");
  await notice.getByRole("button", { name: "View details" }).click();
  await step("ready", "failed").waitFor();
  await dialog().getByText("OpenClaw started but wasn't ready in time.", { exact: false }).waitFor();
  await dialog().getByRole("link", { name: "View logs" }).waitFor();
  assert.equal(await dialog().getByRole("button", { name: "Restart gateway" }).count(), 0, "no second restart while the gateway is starting");
  assert.ok(fixture.readConfig().channels.whatsapp, "a failed restart keeps the saved channel");
  await shot("07-restart-failed");
  await dialog().getByRole("button", { name: "Check gateway status" }).click();
  await page.getByRole("heading", { name: "Health" }).waitFor();
  await page.getByRole("link", { name: "Back to Channels" }).click();
  await page.getByText("WhatsApp", { exact: true }).waitFor();
  assert.equal(await notice.count(), 0, "an outcome the operator has seen is not shown again");
  mark("a restart that is not ready in time keeps the channel, stays on the page until seen and points at the gateway's status");

  await seed("add-failed", []);
  await openForm();
  await submit();
  await dialog().getByText("Couldn't add WhatsApp channel").waitFor();
  await step("register", "failed").waitFor();
  await dialog().getByText("the npm registry did not answer", { exact: false }).waitFor();
  await dialog().getByText("Your previous settings were restored, so you can try again.").waitFor();
  assert.equal(fixture.readConfig().channels.whatsapp, undefined, "a refused add is undone");
  await shot("08-add-failed");
  await dialog().getByRole("button", { name: "Back to form" }).click();
  assert.equal(await dialog().getByPlaceholder("+15551234567").inputValue(), kOwnerNumber, "the form keeps what was typed");
  await page.waitForFunction(() => document.activeElement?.tagName === "INPUT");
  mark("a refused add is undone, shows OpenClaw's reason and returns to the filled form");

  await seed("success", ["stopping"]);
  await openForm();
  await submit();
  await step("stop", "active").waitFor();
  await dialog().getByRole("button", { name: "Hide" }).click();
  await dialog().waitFor({ state: "detached" });
  await notice.getByText("Step 3 of 5: stop gateway").waitFor();
  assert.ok(await page.getByRole("button", { name: "Add channel" }).isDisabled(), "no second add while one runs");
  await shot("13-hidden-still-visible");
  await notice.getByRole("button", { name: "Show progress" }).click();
  await step("stop", "active").waitFor();
  await page.evaluate(() => {
    location.hash = "/health";
  });
  await page.getByRole("heading", { name: "Health" }).waitFor();
  await page.getByRole("link", { name: "Back to Channels" }).click();
  await notice.getByRole("button", { name: "Show progress" }).waitFor();
  await release("stopping");
  await page.getByText("Channel configured").waitFor();
  await notice.getByText("WhatsApp channel added").waitFor();
  await page.getByText("WhatsApp", { exact: true }).first().waitFor();
  await notice.getByRole("button", { name: "View details" }).click();
  await dialog().getByRole("button", { name: "Link WhatsApp" }).waitFor();
  await dialog().getByRole("button", { name: "Done" }).click();
  await notice.waitFor({ state: "detached" });
  mark("hiding the window or opening another page keeps the add visible, and a toast reports the outcome");

  const clocked = await context.newPage();
  await clocked.clock.install();
  await seed("success", ["stopping", "launching"]);
  await clocked.goto(fixture.url);
  await clocked.getByRole("button", { name: "Add channel" }).click();
  await clocked.getByRole("button", { name: "WhatsApp", exact: true }).click();
  await clocked.getByRole("dialog").getByPlaceholder("+15551234567").fill(kOwnerNumber);
  await clocked.getByRole("dialog").getByRole("button", { name: "Create Channel" }).click();
  await clocked.locator('[data-step="stop"][data-state="active"]').waitFor();
  await clocked.clock.fastForward(50_000);
  await clocked.locator('[data-step="stop"]').getByText("AlphaClaw waits up to 3 min, then stops it.", { exact: false }).waitFor();
  assert.equal(await clocked.locator("[data-channel-create-overdue]").count(), 0, "a drain inside its grace period is not a warning");
  if (shots) await clocked.screenshot({ path: path.join(shots, "11-stop-still-draining.png") });
  await release("stopping");
  await clocked.locator('[data-step="start"][data-state="active"]').waitFor();
  await clocked.clock.fastForward(25_000);
  await clocked.locator("[data-channel-create-overdue]").getByText("Taking longer than usual.").waitFor();
  await clocked.getByRole("dialog").getByRole("link", { name: "View logs" }).waitFor();
  if (shots) await clocked.screenshot({ path: path.join(shots, "14-step-overdue.png") });
  await release("launching");
  await clocked.getByRole("dialog").getByText("WhatsApp channel added").waitFor();
  await clocked.close();
  mark("a long drain is explained in its row; only an overdue step gets a labelled warning and the logs link");

  for (const [width, theme] of [[390, "dark"], [1100, "light"]]) {
    await seed("success", ["stopping"]);
    await page.setViewportSize({ width, height: 820 });
    await openForm(theme === "light" ? "?theme=light" : "");
    await submit();
    await step("stop", "active").waitFor();
    await page.waitForTimeout(1200);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "horizontal overflow at " + width + "px");
    await shot("09-stopping-" + width + "-" + theme);
    await release("stopping");
    await dialog().getByText("WhatsApp channel added").waitFor();
    await shot("10-ready-" + width + "-" + theme);
  }
  mark("no horizontal overflow at 390 px; light theme renders");
  assert.deepEqual(errors, []);
  console.log("PASS: " + checks.length + " checks");
} finally {
  await browser?.close();
  await fixture.close();
}
