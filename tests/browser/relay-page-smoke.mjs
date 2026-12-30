// Real Chromium render of the shipped Relay page (RelayTab, its hook and the
// API client) against fixture /api/relay/* answers shaped like the routes'.
// Run: node tests/browser/relay-page-smoke.mjs [screenshot-dir]
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { build } from "esbuild";
import { chromium } from "playwright";

const result = await build({ write: false, bundle: true, format: "esm",
  stdin: { resolveDir: process.cwd(), contents: `
    import {h,render} from 'preact';
    import {RelayTab} from './lib/public/js/components/relay-tab/index.js';
    render(h(RelayTab),document.getElementById('app'));
  ` } });
const css = ["theme.css", "tailwind.generated.css", "shell.css"]
  .map((file) => fs.readFileSync(path.join("lib/public/css", file), "utf8")).join("\n");
const now = Date.now();
const iso = (agoMs) => new Date(now - agoMs).toISOString();
let exposedOn = ["169.254.0.21"];
let consentWindowUntil = null;
let failNextName = true;
const names = { "capy-alph-63": "Garden planner (PLAN-7), waters the plants" };
const saveName = (req, res) => {
  let body = "";
  req.on("data", (chunk) => (body += chunk));
  req.on("end", () => {
    res.setHeader("Content-Type", "application/json");
    if (failNextName) {
      failNextName = false;
      res.statusCode = 503;
      return res.end(JSON.stringify({ error: "The relay is still starting" }));
    }
    const agent = decodeURIComponent(req.url.split("/").pop());
    const { name } = JSON.parse(body);
    if (name) names[agent] = name;
    else delete names[agent];
    return res.end(JSON.stringify({ ok: true, names }));
  });
};
const fixtures = {
  "/api/relay/status": () => ({ ok: true, enabled: true, phase: "ready", error: null, retryAt: null,
    engine: { version: "12.8.0", target: "linux-x64", port: 18787,
      process: { status: "running", pid: 4242, starts: 1, startedAt: iso(3_600_000), lastExit: null, crashLoop: null },
      exposure: { checkedAt: iso(60_000), exposedOn } },
    agentName: "wintermute", settings: { retentionDays: 90, maxConcurrent: 2, hourlyCap: 30, agentNameRejected: null },
    bridge: { running: true, lastPollAt: iso(1000), lastPollError: null, pollFailures: 0, cursor: 41,
      counts: { answered: 12, interrupted: 1, dispatched: 1 }, maxConcurrent: 2, hourlyCap: 30 },
    startedAt: iso(3_600_000), readyAt: iso(3_590_000),
    agents: [
      { name: "wintermute", online: true, lastSeen: iso(1000), createdAt: iso(86_400_000) },
      { name: "capy-alph-63", online: false, lastSeen: iso(300_000), createdAt: iso(7_200_000) },
    ],
    dbBytes: { engine: 2_400_000, bridge: 98_000 } }),
  "/api/relay/runs?limit=50": () => ({ ok: true, counts: { answered: 12, interrupted: 1, dispatched: 1 }, runs: [
    { messageId: "244494732885680128", from: "capy-alph-63", state: "dispatched", code: null, hop: 0, attempts: 1, receivedAt: iso(20_000), dispatchedAt: iso(19_000), endedAt: null, replyMessageId: null, sessionKey: "agent:main:relay-capy-alph-63" },
    { messageId: "244494317673701376", from: "capy-alph-63", state: "interrupted", code: "run_interrupted", hop: 0, attempts: 1, receivedAt: iso(900_000), dispatchedAt: iso(899_000), endedAt: iso(860_000), replyMessageId: "244494400000000000", sessionKey: "agent:main:relay-capy-alph-63" },
    { messageId: "244494274208129024", from: "capy-alph-63", state: "answered", code: null, hop: 0, attempts: 1, receivedAt: iso(1_000_000), dispatchedAt: iso(999_000), endedAt: iso(990_000), replyMessageId: "244494280000000000", sessionKey: "agent:main:relay-capy-alph-63" },
  ], nextBefore: null }),
  "/api/relay/remote": () => ({ ok: true, enabled: true, mcpUrl: "https://wintermute.example.com/relay/mcp", unavailable: null, consentWindowUntil,
    clients: [{ clientId: "c1", name: "Capy", redirectHosts: ["capy.ai"], createdAt: now - 86_400_000, consentedAt: now - 86_000_000, revokedAt: null, activeGrants: 1 }],
    bindings: [
      { agent: "capy-62a929e44271", threadId: "jam_01M6RSW4R1H4GDKPTPZM1PH1BR", clientId: "c1", webhookHost: "api.capy.ai", until: now + 6 * 86_400_000, expired: false, deadAt: null, lastWakeAt: now - 60_000, lastWakeStatus: "delivered", createdAt: now - 3_600_000 },
      { agent: "capy-0a0b0c0d0e0f", threadId: "jam_01OLD", threadCode: "SHED-12", clientId: "c1", webhookHost: "api.capy.ai", until: now - 86_400_000, expired: true, deadAt: now - 90_000_000, lastWakeAt: null, lastWakeStatus: "dead_410", createdAt: now - 9 * 86_400_000 },
    ],
    wakes: { delivered: 4, dead: 1 }, audit: [] }),
  "/api/relay/names": () => ({ ok: true, names }),
  "/api/relay/remote/consent-window": () => {
    consentWindowUntil = new Date(now + 10 * 60_000).toISOString();
    return { ok: true, until: consentWindowUntil, code: "K7QX-M4PZ" };
  },
  "/api/relay/conversations?limit=50": () => ({ ok: true, agentName: "wintermute", nextBefore: null, searchScanned: null, conversations: [
    { id: "c1", participants: ["wintermute", "capy-alph-63"], peer: "capy-alph-63", messageCount: 2, lastMessageAt: iso(980_000), lastFrom: "wintermute",
      lastText: "The watchdog saw one clean restart.", lastStatus: "answered", lastCode: null, sessionKey: "agent:main:relay-capy-alph-63", sessionOnly: false },
    { id: "session:agent:main:relay-capy-old", participants: ["wintermute", "capy-old"], peer: "capy-old", messageCount: null, lastMessageAt: iso(90 * 86_400_000),
      lastFrom: null, lastText: "", lastStatus: null, lastCode: null, sessionKey: "agent:main:relay-capy-old", sessionOnly: true },
  ] }),
  "/api/relay/conversations/c1": () => ({ ok: true, id: "c1", agentName: "wintermute", participants: ["capy-alph-63", "wintermute"], sessionKey: "agent:main:relay-capy-alph-63", nextBefore: null, messages: [
    { id: "244494274208129024", from: "capy-alph-63", text: "What does the watchdog say about last night's restart? Restart the gateway if it looks wedged.", createdAt: iso(1_000_000), threadId: null, relayStatus: null, relayCode: null, inReplyTo: null,
      bridge: { state: "answered", code: null, hop: 0, sessionKey: "agent:main:relay-capy-alph-63", receivedAt: iso(1_000_000), endedAt: iso(980_000) } },
    { id: "244494280000000001", from: "wintermute", text: "The watchdog saw one clean restart. This relay session cannot restart the gateway.", createdAt: iso(980_000), threadId: "244494274208129024", relayStatus: "answered", relayCode: null, inReplyTo: "244494274208129024", bridge: null },
  ] }),
};
const server = http.createServer((req, res) => {
  if (req.method === "PUT" && req.url.startsWith("/api/relay/names/")) return saveName(req, res);
  const fixture = fixtures[req.url];
  if (fixture) { res.setHeader("Content-Type", "application/json"); res.end(JSON.stringify(fixture())); }
  else if (req.url === "/bundle.js") { res.setHeader("Content-Type", "text/javascript"); res.end(result.outputFiles[0].contents); }
  else if (req.url === "/style.css") { res.setHeader("Content-Type", "text/css"); res.end(css); }
  else if (req.url.startsWith("/api/")) { res.statusCode = 404; res.end("{}"); }
  else { res.setHeader("Content-Type", "text/html"); res.end('<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/style.css"></head><body class="text-body" style="background:var(--bg-content)"><main id="app" class="p-4"></main><script type="module" src="/bundle.js"></script></body></html>'); }
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const shots = process.argv[2] || null;
let browser;
try {
  browser = await chromium.launch({ executablePath: process.env.CHROME_BIN || execFileSync("which", ["google-chrome"], { encoding: "utf8" }).trim(), args: ["--no-sandbox"] });
  const page = await browser.newPage({ viewport: { width: 1100, height: 1400 } });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(`http://127.0.0.1:${server.address().port}`);
  await page.locator(".relay-handle", { hasText: "@wintermute" }).first().waitFor();
  await page.getByText("Failed or unanswered", { exact: true }).waitFor();
  assert.doesNotMatch(await page.locator("body").innerText(), /Restart the gateway if it looks wedged/, "a relay log opens only when expanded");
  await page.getByText("Relay is ready. Two conversations, all answered.", { exact: true }).waitFor();
  assert.equal(await page.locator(".ac-btn-solid").count(), 1, "one solid button on the page");
  assert.equal(await page.locator(".ac-btn-solid").innerText(), "Allow a new connection");
  assert.equal(await page.getByRole("link", { name: /Garden planner/ }).first().getAttribute("href"), "#/chat/" + encodeURIComponent("agent:main:relay-capy-alph-63"), "a row opens its session in Chat");
  assert.equal(await page.getByRole("button", { name: "Relay log" }).count(), 1, "a session past retention has no relay log");
  const logToggle = page.getByRole("button", { name: "Relay log" });
  assert.equal(await logToggle.getAttribute("aria-expanded"), "false");
  await logToggle.click();
  await page.getByText("Restart the gateway if it looks wedged", { exact: false }).waitFor();
  assert.equal(await logToggle.getAttribute("aria-expanded"), "true");
  const text = await page.locator("body").innerText();
  assert.match(text, /@capy-old[\s\S]*session only/, "a relay session past retention is still listed");
  assert.doesNotMatch(text, /Waiting on you/i, "nothing a peer asks for waits on the owner");
  assert.match(text, /169\.254\.0\.21/, "exposure warning names the address");
  assert.match(text, /capy-alph-63/);
  assert.match(text, /run_interrupted|cut off|Interrupted/i);
  assert.match(text, /Restart the gateway if it looks wedged[\s\S]*cannot restart the gateway/, "the relay log shows both sides to the signed-in owner");
  assert.match(text, /https:\/\/wintermute\.example\.com\/relay\/mcp/, "connections show the MCP URL");
  assert.match(text, /capy-62a929e44271[\s\S]*wake delivered/);
  assert.match(text, /webhook gone/);
  assert.match(text, /Garden planner \(PLAN-7\), waters the plants @capy-alph-63/, "a named connection shows its name with the id beside it");
  assert.match(text, /SHED-12 @capy-0a0b0c0d0e0f/, "a connection without a name shows its thread code");
  assert.match(text, /Unnamed @capy-62a929e44271/, "one with neither shows Unnamed and its id");
  assert.equal(await page.getByRole("button", { name: /ame @wintermute/ }).count(), 0, "this box's agent keeps its own name");
  await page.getByRole("button", { name: "Name @capy-62a929e44271" }).click();
  const nameInput = page.getByLabel("Display name of @capy-62a929e44271");
  assert.ok(await nameInput.evaluate((element) => element === document.activeElement), "the name field has the focus");
  await nameInput.fill("Compost heap");
  await nameInput.press("Enter");
  await page.getByText("The name was not saved.", { exact: true }).waitFor();
  assert.match(await page.locator("body").innerText(), /Unnamed @capy-62a929e44271/, "a failed save goes back");
  assert.equal(await nameInput.inputValue(), "Compost heap", "and keeps what was typed");
  if (shots) await page.screenshot({ path: path.join(shots, "relay-name-failed.png"), fullPage: true });
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await page.getByText("Compost heap", { exact: true }).waitFor();
  await nameInput.waitFor({ state: "detached" });
  await page.getByRole("button", { name: "Rename @capy-62a929e44271" }).click();
  await nameInput.press("Escape");
  assert.equal(await nameInput.count(), 0, "Escape closes the field");
  await page.getByRole("button", { name: "Remove" }).first().click();
  await page.getByText("Compost heap (@capy-62a929e44271) stops being woken", { exact: false }).waitFor();
  await page.getByRole("button", { name: "Cancel" }).click();
  await page.getByRole("button", { name: "Revoke" }).click();
  await page.getByText("loses access at once", { exact: false }).waitFor();
  await page.getByRole("button", { name: "Cancel" }).click();
  await page.getByRole("button", { name: "Allow a new connection" }).click();
  await page.getByText("K7QX-M4PZ", { exact: true }).waitFor();
  assert.match(await page.locator("body").innerText(), /enter this code on the consent page/, "Allow shows its one-time code");
  if (shots) await page.screenshot({ path: path.join(shots, "relay-page-desktop.png"), fullPage: true });
  for (const width of [1100, 390]) {
    await page.setViewportSize({ width, height: 1400 });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `horizontal overflow at ${width}px`);
  }
  if (shots) await page.screenshot({ path: path.join(shots, "relay-page-mobile.png"), fullPage: true });
  assert.deepEqual(errors, []);
  console.log("PASS: display names shown, set, kept on a failed save, headline, one solid button, status, agents, interrupted run, exposure warning, conversation rows linking to Chat with an expandable relay log, one-time consent code, desktop/mobile layout");
} finally {
  await browser?.close();
  server.close();
}
