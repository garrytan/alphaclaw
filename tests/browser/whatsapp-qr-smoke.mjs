// Run with supported Node after npm install/build:ui:
//   node tests/browser/whatsapp-qr-smoke.mjs
// Real Preact + fetch + Chromium against the real WhatsApp login routes with a
// scripted gateway (tests/browser/whatsapp-qr-fixture.mjs). Walks every state
// of the "Link WhatsApp via QR" modal and saves a screenshot of each.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { chromium } from "playwright";
import { createWhatsAppQrFixture } from "./whatsapp-qr-fixture.mjs";

const artifacts = path.resolve(process.env.WAVE_BROWSER_ARTIFACTS || `.context/wave-browser/whatsapp-qr-${Date.now()}`);
fs.mkdirSync(artifacts, { recursive: true });
const fixture = await createWhatsAppQrFixture({ scenario: "loading" });
const browser = await chromium.launch({ args: ["--no-sandbox"], ...(process.env.CHROME_BIN ? { executablePath: process.env.CHROME_BIN } : {}) });
const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 });
const page = await context.newPage();
page.setDefaultTimeout(12_000);
const pageErrors = [];
const checks = [];
page.on("pageerror", (error) => pageErrors.push(error.stack || error.message));
await context.route("**/*", (route) => {
  const url = new URL(route.request().url());
  return url.origin === fixture.url ? route.continue() : route.abort("blockedbyclient");
});

const dialog = page.getByRole("dialog", { name: "Link WhatsApp via QR" });
const relinkDialog = page.getByRole("dialog", { name: "Sign AlphaClaw out of WhatsApp?" });
const shot = async (name) => {
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: path.join(artifacts, `${name}.png`) });
  assert.deepEqual(pageErrors, [], `uncaught browser error after ${name}`);
};
const mark = (name) => { checks.push(name); console.log(`PASS: ${name}`); };
const scenario = async (name) => assert.equal((await fetch(`${fixture.url}/__fixture/${name}`)).status, 200);
const signal = async (name) => assert.equal((await fetch(`${fixture.url}/__fixture/signal/${name}`)).status, 200);
const see = (text) => dialog.getByText(text, { exact: false }).first().waitFor();
const qrImage = dialog.getByRole("img", { name: "WhatsApp QR code to scan with your phone" });
const openModal = async () => {
  await page.getByRole("button", { name: "Open channel actions" }).click();
  await page.getByText("Link WhatsApp (QR)", { exact: true }).click();
  await dialog.waitFor();
};
const closeModal = async () => {
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "detached" });
};
const startCalls = () => fixture.requests.filter((r) => r.method === "web.login.start").length;

let failure = null;
try {
  await page.goto(fixture.url);
  await openModal();
  await see("Generating QR…");
  assert.equal(await qrImage.count(), 0);
  assert.equal(await dialog.getByText("Linked devices").count(), 0, "no scan steps before there is a code");
  assert.equal(await dialog.locator("textarea").count(), 0, "the terminal-capture textarea is gone");
  await shot("a-generating-qr");
  mark("opening the modal asks for a QR straight away and shows a generating state, no terminal textarea");

  await scenario("qr");
  await qrImage.waitFor();
  await see("Waiting for scan…");
  await see("Linked devices");
  const qr = await qrImage.evaluate((img) => ({
    src: img.currentSrc || img.src,
    natural: img.naturalWidth,
    box: img.getBoundingClientRect().width,
    cardBackground: getComputedStyle(img.parentElement).backgroundColor,
  }));
  assert.ok(qr.src.startsWith("data:image/png;base64,"), "the QR is the gateway's PNG data URL");
  assert.ok(qr.natural > 0, "the QR image decoded");
  assert.ok(qr.box >= 240, `the QR renders at a scannable size (got ${qr.box}px)`);
  assert.equal(qr.cardBackground, "rgb(255, 255, 255)", "the QR sits on a white quiet-zone card in the dark theme");
  assert.match(await dialog.innerText(), /Time left [0-3]:\d\d/);
  await shot("b-qr-waiting-for-scan");
  mark("a scannable PNG QR renders on a white card with scan steps, waiting status and a live countdown");

  await signal("rotate");
  await see("QR refreshed");
  const rotatedSrc = await qrImage.evaluate((img) => img.src);
  assert.notEqual(rotatedSrc, qr.src, "the rotated QR replaced the old one");
  await shot("b2-qr-refreshed");
  mark("a rotated QR from the gateway replaces the one on screen without a click");

  await signal("expire");
  await see("QR expired");
  assert.equal(await qrImage.count(), 0, "a code that no longer works is taken off screen");
  assert.equal(await dialog.getByText("Linked devices").count(), 0, "no scan steps without a code");
  await shot("e-qr-expired");
  await dialog.getByRole("button", { name: "Refresh QR", exact: true }).click();
  await see("Waiting for scan…");
  mark("an expired pairing offers Refresh QR and a new code appears");

  assert.equal((await fetch(`${fixture.url}/__fixture/clock/177000`)).status, 200);
  await see("Checking whether the code was scanned…");
  assert.equal(await qrImage.count(), 0, "a code past its time is taken off screen");
  assert.equal(await dialog.getByRole("button", { name: "Refresh QR", exact: true }).count(), 0, "not called expired before the gateway says so");
  await shot("e2-time-up-still-listening");
  await signal("link");
  await see("WhatsApp linked");
  assert.equal(await qrImage.count(), 0);
  mark("when the countdown reaches zero the modal keeps listening, and a last-second scan still links");
  await shot("c-linked");
  await dialog.getByRole("button", { name: "Done", exact: true }).click();
  await dialog.waitFor({ state: "detached" });
  mark("a completed scan shows the linked state with no gateway restart, and Done closes the modal");

  await scenario("qr");
  await page.reload();
  await openModal();
  await qrImage.waitFor();
  await signal("link-unheard");
  await see("WhatsApp linked");
  assert.equal(await dialog.getByText("QR expired").count(), 0, "a finished scan is never shown as an expired code");
  await closeModal();
  mark("a scan whose answer went missing still ends as linked, not as an expired code");

  await scenario("gateway-restarting");
  await page.reload();
  await openModal();
  await see("Waiting for the gateway to restart…");
  assert.equal(await dialog.getByText("could not be verified", { exact: false }).count(), 0);
  assert.equal(await dialog.getByText("Linked devices").count(), 0, "no scan steps while there is no code");
  await shot("d-gateway-restarting");
  const startsWhileDown = startCalls();
  await scenario("qr");
  await qrImage.waitFor();
  assert.equal(startCalls(), startsWhileDown + 1, "the modal asked again on its own once the gateway was back");
  mark("a restarting gateway shows a waiting state and the QR appears on its own when it is back");
  await closeModal();

  await scenario("gateway-starting");
  await openModal();
  await see("Waiting for the gateway to finish starting…");
  await closeModal();
  await scenario("whatsapp-loading");
  await openModal();
  await see("Waiting for WhatsApp to load in the gateway…");
  await closeModal();
  mark("a gateway that is still booting or still loading WhatsApp is waited out, not reported as an error");

  await scenario("failed");
  await openModal();
  await see("Login failed");
  await see("Couldn't get a QR code");
  await see("This server could not reach WhatsApp.");
  await see("Check its internet connection and DNS, then try again.");
  await shot("d2-login-failed-retry");
  await scenario("qr");
  await dialog.getByRole("button", { name: "Try again", exact: true }).click();
  await qrImage.waitFor();
  mark("a failed login shows a readable error with the gateway's reason, and Try again recovers");
  await closeModal();

  await scenario("already-linked");
  await openModal();
  await see("Already linked");
  await see("already linked to a phone");
  await page.getByText("Pairing incomplete").waitFor({ state: "detached" });
  await dialog.getByRole("button", { name: "Link a different phone…", exact: true }).click();
  await relinkDialog.waitFor();
  await shot("f-already-linked-confirm-relink");
  await relinkDialog.getByRole("button", { name: "Keep current phone", exact: true }).click();
  await relinkDialog.waitFor({ state: "detached" });
  await dialog.waitFor();
  assert.equal(fixture.requests.some((r) => r.params?.force === true), false, "nothing was forced without confirmation");
  mark("an already-linked account needs an explicit confirmation before its session is signed out");
  await closeModal();

  await page.setViewportSize({ width: 390, height: 844 });
  await scenario("qr");
  await page.reload();
  await openModal();
  await qrImage.waitFor();
  const phoneBox = await dialog.boundingBox();
  assert.ok(phoneBox && phoneBox.x >= 0 && phoneBox.x + phoneBox.width <= 390, "the modal fits a 390px viewport");
  await see("On the phone you want to link?");
  await shot("g-qr-phone-390");
  await closeModal();

  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(`${fixture.url}/?theme=light`);
  await openModal();
  await qrImage.waitFor();
  await shot("h-qr-light-theme");
  await signal("link");
  await see("WhatsApp linked");
  await shot("h2-linked-light-theme");
  mark("the modal fits a phone viewport and renders in the light theme");
} catch (error) {
  failure = error;
  await page.screenshot({ path: path.join(artifacts, "failure.png") }).catch(() => {});
} finally {
  await browser.close();
  await fixture.close();
}
fs.writeFileSync(path.join(artifacts, "checks.json"), JSON.stringify({ checks, pageErrors, failure: failure ? String(failure.stack || failure) : null }, null, 2));
if (failure) {
  console.error(failure);
  process.exit(1);
}
console.log(`${checks.length} checks passed; screenshots in ${artifacts}`);
