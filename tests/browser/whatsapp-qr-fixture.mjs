// A Setup UI fixture for the "Link WhatsApp via QR" modal: the shipped
// Channels card and login modal against the real login routes
// (lib/server/routes/agents.js + lib/server/whatsapp-login) with a scripted
// stand-in for the gateway's web.login.start / web.login.wait RPCs.
//
//   node tests/browser/whatsapp-qr-fixture.mjs [scenario]   # prints the URL
//
// Scenarios: qr (default), loading, gateway-starting, gateway-restarting,
// whatsapp-loading, failed, already-linked. GET /__fixture/<scenario> switches
// a running fixture; GET /__fixture/signal/<rotate|link|expire|link-unheard>
// answers the pending wait (link-unheard: the scan completed but its answer
// went to another caller); GET /__fixture/clock/<ms> moves the server's clock forward.
// Add ?theme=light for the light theme. The QR encodes a
// placeholder URL, never a WhatsApp pairing code.
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import express from "express";
import { renderQrPngDataUrl } from "openclaw/plugin-sdk/media-runtime";

const require = createRequire(import.meta.url);
export const kScenarios = [
  "qr",
  "loading",
  "gateway-starting",
  "gateway-restarting",
  "whatsapp-loading",
  "failed",
  "already-linked",
];
const kStillWaiting = { connected: false, message: "Still waiting for the QR scan. Let me know when you’ve scanned it." };
const kWaitPollMs = 1200;

export const createWhatsAppQrFixture = async ({ scenario = "qr", port = 0 } = {}) => {
  const { registerAgentRoutes } = require("../../lib/server/routes/agents");
  const { createWhatsAppLoginService } = require("../../lib/server/whatsapp-login");
  const qrCodes = await Promise.all(
    [1, 2, 3].map((n) => renderQrPngDataUrl(`https://example.com/alphaclaw-fixture/not-a-whatsapp-pairing-code/${n}-${"x".repeat(160)}`)),
  );
  const state = { scenario, qrIndex: 0, signal: null, login: null, linked: scenario === "already-linked", held: [], clockSkewMs: 0 };
  const requests = [];
  const gatewayError = (message, code) => Object.assign(new Error(message), { gatewayResponded: true, gatewayCode: code });

  const requestGateway = async (method, params) => {
    requests.push({ method, params: { ...params, ...(params.currentQrDataUrl ? { currentQrDataUrl: "<qr>" } : {}) } });
    if (method === "web.login.start") {
      if (state.scenario === "loading") {
        await new Promise((resolve) => state.held.push(resolve));
      }
      if (state.scenario === "whatsapp-loading") throw gatewayError("web login provider is not available", "INVALID_REQUEST");
      if (state.scenario === "failed") return { message: "Failed to start WhatsApp login: Error: getaddrinfo ENOTFOUND web.whatsapp.com" };
      if ((state.scenario === "already-linked" || state.linked) && !params.force) {
        return { message: "WhatsApp is already linked (unknown). Say “relink” if you want a fresh QR." };
      }
      state.qrIndex = 0;
      state.signal = null;
      state.login = { ended: null };
      return { qrDataUrl: qrCodes[0], message: "Scan this QR in WhatsApp → Linked Devices." };
    }
    // Like the real plugin: a wait holds the login it started on. Every wait
    // already listening hears how that login ended; one that starts after it
    // is gone hears "no active login".
    if (state.login && state.signal === "link-unheard") {
      state.signal = null;
      state.login = null;
      state.linked = true;
    }
    const login = state.login;
    if (!login) return { connected: false, message: "No active WhatsApp login in progress." };
    await new Promise((resolve) => setTimeout(resolve, kWaitPollMs));
    const signal = state.login === login && state.signal !== "link-unheard" ? state.signal : null;
    if (signal) state.signal = null;
    if (signal === "link" || signal === "expire") {
      login.ended = signal;
      state.login = null;
      if (signal === "link") state.linked = true;
    }
    if (login.ended === "link") return { connected: true, message: "✅ Linked! WhatsApp is ready." };
    if (login.ended === "expire") {
      return { connected: false, message: "The login QR expired. Ask me to generate a new one." };
    }
    if (signal === "rotate") {
      state.qrIndex = (state.qrIndex + 1) % qrCodes.length;
      return { connected: false, qrDataUrl: qrCodes[state.qrIndex], message: "QR refreshed. Scan the latest code in WhatsApp → Linked Devices." };
    }
    return kStillWaiting;
  };

  const whatsAppLogin = createWhatsAppLoginService({
    requestGateway,
    getGatewayStatus: async () => ({
      restartInProgress: state.scenario === "gateway-restarting",
      gatewayRunning: state.scenario !== "gateway-starting",
    }),
    now: () => Date.now() + state.clockSkewMs,
    log: () => {},
  });
  const agentsService = {
    listConfiguredChannelAccounts: () => [
      {
        channel: "whatsapp",
        accounts: [{ id: "default", name: "WhatsApp", boundAgentId: "main", status: state.linked ? "paired" : "configured" }],
      },
    ],
    getChannelAccountLoginStatus: ({ provider, accountId }) => ({ provider, accountId, linked: state.linked }),
  };

  const entry = `
    import { h, render } from "preact";
    import { useState } from "preact/hooks";
    import { Channels } from "./lib/public/js/components/channels/index.js";
    import { ToastContainer } from "./lib/public/js/components/toast.js";
    const agents = [{ id: "main", name: "Main agent", default: true }];
    const Page = () => {
      const [status, setStatus] = useState("configured");
      const refresh = async () => {
        const res = await fetch("/api/channels/accounts/login-status?provider=whatsapp");
        setStatus((await res.json()).linked ? "paired" : "configured");
      };
      return h("div", { class: "bg-surface border border-border rounded-xl p-4" },
        h(Channels, { channels: { whatsapp: { status } }, agents, onRefreshStatuses: refresh }),
        h(ToastContainer));
    };
    render(h(Page), document.getElementById("app"));
  `;
  const bundle = await build({ bundle: true, write: false, format: "esm", stdin: { contents: entry, resolveDir: process.cwd() } });
  const css = ["theme.css", "tailwind.generated.css", "shell.css"].map((name) => fs.readFileSync(path.join("lib/public/css", name), "utf8")).join("\n");
  const app = express();
  app.use(express.json({ limit: "200kb" }));
  registerAgentRoutes({ app, agentsService, whatsAppLogin });
  app.get("/__fixture/signal/:signal", (req, res) => {
    state.signal = req.params.signal;
    res.json({ ok: true, signal: state.signal });
  });
  app.get("/__fixture/clock/:ms", (req, res) => {
    state.clockSkewMs += Number(req.params.ms) || 0;
    res.json({ ok: true, clockSkewMs: state.clockSkewMs });
  });
  app.get("/__fixture/:scenario", (req, res) => {
    if (!kScenarios.includes(req.params.scenario)) return res.status(404).json({ ok: false, scenarios: kScenarios });
    state.scenario = req.params.scenario;
    state.linked = state.scenario === "already-linked";
    state.login = null;
    for (const release of state.held.splice(0)) release();
    res.json({ ok: true, scenario: state.scenario });
  });
  app.get("/bundle.js", (_req, res) => res.type("js").send(Buffer.from(bundle.outputFiles[0].contents)));
  app.get("/style.css", (_req, res) => res.type("css").send(css));
  app.use("/fonts", express.static(path.join("lib/public/css", "fonts")));
  app.get("/favicon.ico", (_req, res) => res.sendStatus(204));
  app.use("/api", (_req, res) => res.status(404).json({ ok: false, error: "not in fixture" }));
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
    state,
    requests,
    qrCodes,
    close: () => new Promise((resolve) => {
      for (const release of state.held.splice(0)) release();
      server.closeAllConnections?.();
      server.close(resolve);
    }),
  };
};

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const scenario = process.argv[2] || "qr";
  if (!kScenarios.includes(scenario)) {
    console.error("Unknown scenario " + scenario + "; use one of " + kScenarios.join(", "));
    process.exit(2);
  }
  const fixture = await createWhatsAppQrFixture({ scenario, port: Number(process.env.PORT || 0) });
  const stop = async () => {
    await fixture.close();
    process.exit(0);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  console.log(fixture.url + "  (scenario " + scenario + "; GET /__fixture/<scenario> to switch)");
}
