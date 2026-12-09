// A Setup UI fixture for adding a channel: the shipped Channels component
// and its Add channel modal against the real channel routes
// (lib/server/routes/agents.js), the real agents service and the real
// operation event stream, on a scratch AlphaClaw root. Only the two things
// that need a live OpenClaw are scripted: the OpenClaw CLI (it "installs" the
// WhatsApp plugin after a pause) and the gateway restart (it emits the cold
// start's own steps).
//
//   node tests/browser/channel-add-fixture.mjs [scenario]   # prints the URL
//   PORT=4100 node tests/browser/channel-add-fixture.mjs
//
// Scenarios: success (default), slow-stop (OpenClaw closes its port but does
// not exit, so AlphaClaw stops it), restart-failed (the channel is saved, the
// new gateway is not ready in time), add-failed (OpenClaw refuses the add and
// AlphaClaw undoes it).
// GET /__fixture/<scenario>?hold=<points> re-seeds a running fixture and
// pauses the script at the named points (install, stopping, terminating,
// launching, waiting_ready); GET /__fixture/release/<point> lets one go.
// Add ?theme=light to the page URL for the light theme. #/health shows a
// stand-in Health page, so leaving Channels unmounts it. Every id is fake.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import express from "express";
import { renderQrPngDataUrl } from "openclaw/plugin-sdk/media-runtime";

const require = createRequire(import.meta.url);
export const kScenarios = ["success", "slow-stop", "restart-failed", "add-failed"];
export const kHoldPoints = ["install", "stopping", "terminating", "launching", "waiting_ready"];
export const kOwnerNumber = "+15550100001";
const kPauseMs = { install: 1500, stopping: 1500, terminating: 800, launching: 700, waiting_ready: 1500 };

export const createChannelAddFixture = async ({ scenario = "success", port = 0 } = {}) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "alphaclaw-channel-add-fixture-"));
  process.env.ALPHACLAW_ROOT_DIR = root;
  const { OPENCLAW_DIR, kGatewayRestartReadyTimeoutMs } = require("../../lib/server/constants");
  const { createAgentsService } = require("../../lib/server/agents/service");
  const { createOperationEventsService } = require("../../lib/server/operation-events");
  const { registerAgentRoutes } = require("../../lib/server/routes/agents");
  const { createWhatsAppLoginService } = require("../../lib/server/whatsapp-login");
  const configPath = path.join(OPENCLAW_DIR, "openclaw.json");
  const state = { scenario, holds: new Set(), waiting: new Map(), envVars: [], commands: [], loginRequests: [] };
  const qrCode = await renderQrPngDataUrl(`https://example.com/alphaclaw-fixture/not-a-whatsapp-pairing-code/${"x".repeat(160)}`);

  const readConfig = () => JSON.parse(fs.readFileSync(configPath, "utf8"));
  const seed = (name, holds = []) => {
    for (const release of state.waiting.values()) release();
    state.waiting.clear();
    state.scenario = name;
    state.holds = new Set(holds);
    state.commands = [];
    state.loginRequests = [];
    state.envVars = [{ key: "TELEGRAM_BOT_TOKEN", value: "100000001:fixture-token" }];
    fs.rmSync(OPENCLAW_DIR, { recursive: true, force: true });
    fs.mkdirSync(OPENCLAW_DIR, { recursive: true });
    fs.writeFileSync(
      configPath,
      JSON.stringify(
        {
          agents: { entries: { main: { name: "Main agent" } } },
          channels: { telegram: { enabled: true, botToken: "${TELEGRAM_BOT_TOKEN}", dmPolicy: "pairing" } },
          bindings: [{ agentId: "main", match: { channel: "telegram" } }],
          plugins: { allow: ["telegram"] },
        },
        null,
        2,
      ),
    );
  };
  // A scripted pause: a held point waits for /__fixture/release/<point>,
  // every other point takes a short fixed time.
  const pause = (point) =>
    state.holds.has(point)
      ? new Promise((resolve) => state.waiting.set(point, resolve))
      : new Promise((resolve) => setTimeout(resolve, kPauseMs[point] || 300));

  const clawCmd = async (command) => {
    state.commands.push(String(command));
    if (/^channels add\b/.test(command)) {
      await pause("install");
      if (state.scenario === "add-failed") {
        return {
          ok: false,
          stdout: "",
          stderr: 'Could not install the plugin for channel "whatsapp": the npm registry did not answer (ETIMEDOUT).',
        };
      }
      return { ok: true, stdout: 'Installed WhatsApp plugin\nAdded WhatsApp account "default".', stderr: "" };
    }
    return { ok: true, stdout: "", stderr: "" };
  };
  const restartGateway = async ({ onStep } = {}) => {
    const startedAt = Date.now();
    const slowStop = state.scenario === "slow-stop";
    onStep?.({ step: "preparing_plugins", status: "running" });
    onStep?.({ step: "preparing_plugins", status: "done" });
    const stopStartedAt = Date.now();
    onStep?.({ step: "stopping", status: "running", detail: { phase: "asking", graceSeconds: 180 } });
    await pause("stopping");
    if (slowStop) {
      onStep?.({ step: "stopping", status: "running", detail: { phase: "terminating", reason: "closed_not_exited" } });
      await pause("terminating");
    }
    onStep?.({ step: "stopping", status: "done", detail: { how: slowStop ? "sigterm" : "graceful" } });
    onStep?.({ step: "launching", status: "running" });
    await pause("launching");
    onStep?.({ step: "launching", status: "done" });
    onStep?.({ step: "waiting_ready", status: "running", budgetMs: kGatewayRestartReadyTimeoutMs });
    await pause("waiting_ready");
    if (state.scenario === "restart-failed") {
      throw Object.assign(
        new Error("OpenClaw did not become ready within " + Math.round(kGatewayRestartReadyTimeoutMs / 1000) + "s"),
        { code: "ready_timeout", budgetMs: kGatewayRestartReadyTimeoutMs },
      );
    }
    return {
      ok: true,
      durationMs: Date.now() - startedAt,
      downtimeMs: Date.now() - stopStartedAt,
      how: slowStop ? "sigterm" : "graceful",
    };
  };

  seed(scenario);
  const agentsService = createAgentsService({
    OPENCLAW_DIR,
    readEnvFile: () => state.envVars,
    writeEnvFile: (vars) => {
      state.envVars = vars;
    },
    reloadEnv: () => true,
    restartGateway,
    clawCmd,
  });
  const operationEvents = createOperationEventsService();

  const entry = `
    import { h, render } from "preact";
    import { useEffect, useState } from "preact/hooks";
    import { Channels } from "./lib/public/js/components/channels/index.js";
    import { ToastContainer } from "./lib/public/js/components/toast.js";
    const kAgents = [{ id: "main", name: "Main agent", default: true }];
    const kStatuses = { telegram: { status: "paired", paired: 1 } };
    const Page = () => {
      const [slot, setSlot] = useState(null);
      const [hash, setHash] = useState(location.hash);
      useEffect(() => {
        const onHash = () => setHash(location.hash);
        addEventListener("hashchange", onHash);
        return () => removeEventListener("hashchange", onHash);
      }, []);
      // A stand-in for the Health page, so leaving Channels really unmounts it.
      if (hash.startsWith("#/health")) {
        return h("div", { class: "pt-4 space-y-4" },
          h("h1", { class: "text-xl font-semibold text-bright" }, "Health"),
          h("a", { class: "ac-tip-link", href: "#/channels" }, "Back to Channels"),
          h(ToastContainer),
        );
      }
      return h("div", { class: "pt-4 space-y-4" },
        h("div", { class: "flex items-center justify-between gap-3" },
          h("h1", { class: "text-xl font-semibold text-bright" }, "Channels"),
          h("div", { class: "ac-page-header-slot", ref: setSlot }),
        ),
        h("div", { class: "bg-surface border border-border rounded-xl p-4" },
          h(Channels, { channels: kStatuses, agents: kAgents, addMenuSlot: slot }),
        ),
        h(ToastContainer),
      );
    };
    render(h(Page), document.getElementById("app"));
  `;
  const bundle = await build({ bundle: true, write: false, format: "esm", stdin: { contents: entry, resolveDir: process.cwd() } });
  const css = ["theme.css", "tailwind.generated.css", "shell.css"].map((name) => fs.readFileSync(path.join("lib/public/css", name), "utf8")).join("\n");
  const app = express();
  app.use(express.json());
  // The gateway's WhatsApp pairing calls, scripted: one placeholder QR, then
  // "still waiting". The login service and its routes are the shipped ones.
  const whatsAppLogin = createWhatsAppLoginService({
    requestGateway: async (method, params) => {
      state.loginRequests.push({ method, accountId: params.accountId ?? null });
      if (method === "web.login.start") return { qrDataUrl: qrCode, message: "Scan this QR in WhatsApp → Linked Devices." };
      await new Promise((resolve) => setTimeout(resolve, 1200));
      return { connected: false, message: "Still waiting for the QR scan. Let me know when you’ve scanned it." };
    },
    getGatewayStatus: async () => ({ restartInProgress: false, gatewayRunning: true }),
    log: () => {},
  });
  registerAgentRoutes({ app, agentsService, operationEvents, whatsAppLogin });
  app.get("/api/openclaw/capabilities", (_req, res) => res.json({ ok: true, capabilities: {} }));
  app.get("/api/channels/buzz/setup", (_req, res) => res.json({ ok: true, setup: null }));
  app.get("/__fixture/release/:point", (req, res) => {
    const release = state.waiting.get(req.params.point);
    if (!release) return res.status(409).json({ ok: false, waiting: [...state.waiting.keys()] });
    state.waiting.delete(req.params.point);
    release();
    res.json({ ok: true });
  });
  app.get("/__fixture/:scenario", (req, res) => {
    const holds = String(req.query.hold || "").split(",").filter(Boolean);
    if (!kScenarios.includes(req.params.scenario) || holds.some((point) => !kHoldPoints.includes(point))) {
      return res.status(404).json({ ok: false, scenarios: kScenarios, holdPoints: kHoldPoints });
    }
    seed(req.params.scenario, holds);
    res.json({ ok: true, scenario: state.scenario, holds });
  });
  app.get("/bundle.js", (_req, res) => res.type("js").send(Buffer.from(bundle.outputFiles[0].contents)));
  app.get("/style.css", (_req, res) => res.type("css").send(css));
  app.get("/favicon.ico", (_req, res) => res.sendStatus(204));
  app.use("/api", (_req, res) => res.sendStatus(404));
  app.get("*", (_req, res) =>
    res.type("html").send(
      '<!doctype html><html data-theme="dark"><head><meta name="viewport" content="width=device-width,initial-scale=1">' +
        '<script>if (new URLSearchParams(location.search).get("theme") === "light") document.documentElement.dataset.theme = "light";</script>' +
        '<link rel="stylesheet" href="/style.css"></head><body class="text-body" style="background:var(--bg-content)">' +
        '<main id="app" style="max-width:1120px;padding:16px 40px"></main><script type="module" src="/bundle.js"></script></body></html>',
    ),
  );
  const server = await new Promise((resolve) => {
    const listener = app.listen(port, "127.0.0.1", () => resolve(listener));
  });
  return {
    url: "http://127.0.0.1:" + server.address().port,
    seed,
    readConfig,
    commands: () => state.commands.slice(),
    loginRequests: () => state.loginRequests.slice(),
    waiting: () => [...state.waiting.keys()],
    release: (point) => {
      const release = state.waiting.get(point);
      if (!release) return false;
      state.waiting.delete(point);
      release();
      return true;
    },
    close: async () => {
      for (const release of state.waiting.values()) release();
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
};

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const scenario = process.argv[2] || "success";
  if (!kScenarios.includes(scenario)) {
    console.error("Unknown scenario " + scenario + "; use one of " + kScenarios.join(", "));
    process.exit(2);
  }
  const fixture = await createChannelAddFixture({ scenario, port: Number(process.env.PORT || 0) });
  const stop = async () => {
    await fixture.close();
    process.exit(0);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  console.log(fixture.url + "  (scenario " + scenario + "; GET /__fixture/<scenario>?hold=<points> to switch)");
}
