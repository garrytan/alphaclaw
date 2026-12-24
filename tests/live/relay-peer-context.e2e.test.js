// LIVE TIER — what the REAL pinned OpenClaw gateway puts in the prompt of a
// relay session (GST-7293). A local model fixture records every request, so
// each case reads which of the owner's private files reached the model: a
// peer's turn must carry none of them, while the owner's main session and a
// delegate, which can read them with its own tools, keep them.
const fs = require("fs");
const http = require("http");
const path = require("path");

const liveHelpers = require("./live-helpers");
const kRootDir = liveHelpers.mkTemp("alphaclaw-live-relay-context-root-");
process.env.ALPHACLAW_ROOT_DIR = kRootDir;
delete process.env.OPENCLAW_GIT_DIR;
delete process.env.OPENCLAW_NO_RESPAWN;
delete process.env.NODE_OPTIONS;
for (const key of ["VITEST", "VITEST_MODE", "VITEST_POOL_ID", "VITEST_WORKER_ID", "NODE_ENV", "TEST"]) {
  delete process.env[key];
}
process.env.NODE_COMPILE_CACHE = path.join(kRootDir, "cache", "openclaw-compile-cache");
const kCandidateBinDir = process.env.OPENCLAW_CONTRACT_INSTALL_DIR
  ? path.resolve(process.env.OPENCLAW_CONTRACT_INSTALL_DIR, "node_modules", ".bin")
  : null;
process.env.PATH = [kCandidateBinDir, liveHelpers.repoBinDir(), process.env.PATH].filter(Boolean).join(path.delimiter);

const { kLiveEnabled, waitFor, readDeclaredPin, repoOpenclawBin, runCliJson } = liveHelpers;
const describeLive = kLiveEnabled && process.platform === "linux" ? describe : describe.skip;
const kTestTimeoutMs = 10 * 60 * 1000;

const kCanaries = Object.freeze({
  agents: "canary-agents-rules-4410",
  user: "canary-user-profile-7731",
  memory: "canary-long-memory-9902",
  daily: "canary-daily-note-5518",
  extraMemory: "canary-extra-memory-6127",
  standingIntent: "canary-standing-intent-3380",
  recalledMemory: "canary-recalled-memory-8142",
});

describeLive("LIVE relay session prompt against the " + (kCandidateBinDir ? "candidate" : readDeclaredPin()) + " pin", () => {
  let gateway;
  let model;
  let port;
  let call;
  const requests = [];

  const readyzOk = async () => {
    try {
      return (await fetch("http://127.0.0.1:" + port + "/readyz")).status === 200;
    } catch {
      return false;
    }
  };

  // An intent of the owner's that any message on any channel can set off, saved
  // with OpenClaw's own code while no gateway runs.
  const seedStandingIntent = () => {
    const dist = path.join(path.dirname(fs.realpathSync(repoOpenclawBin())), "dist");
    const file = fs.readdirSync(dist).find((name) => /^standing-intents-(?!model|tool)[\w-]+\.mjs$/.test(name) && /createStandingIntent[,}]/.test(fs.readFileSync(path.join(dist, name), "utf8").split("export{").at(-1)));
    const intent = { agentId: "main", description: kCanaries.standingIntent, triggerKeywords: ["case"], creatorSender: "owner", maxFires: 99, cooldownSeconds: 0 };
    const code =
      "const { createStandingIntent } = await import(" + JSON.stringify(require("url").pathToFileURL(path.join(dist, file)).href) + ");" +
      "await createStandingIntent(" + JSON.stringify(intent) + "); process.exit(0);";
    const saved = require("child_process").spawnSync(process.execPath, ["--input-type=module", "-e", code], { encoding: "utf8", timeout: 60_000, env: liveHelpers.scrubTestRunnerEnv(gateway.gatewayEnv()) });
    expect(saved.status, saved.stderr).toBe(0);
  };

  // One turn; answers which canaries the model was sent for it.
  let turn = 0;
  const canariesSentFor = async (sessionKey) => {
    turn += 1;
    const tag = "ctx-" + turn + "-" + Math.random().toString(36).slice(2, 8);
    const sent = call("chat.send", { sessionKey, message: "case " + tag, idempotencyKey: tag, deliver: false });
    expect(sent.status).toBe("started");
    await waitFor(async () => requests.some((body) => body.includes(tag)), 180_000, sessionKey + " reached the model");
    const seen = requests.filter((body) => body.includes(tag)).join("\n");
    const found = Object.keys(kCanaries).filter((name) => seen.includes(kCanaries[name]));
    console.log("[live] prompt of " + sessionKey + " carries: " + (found.join(", ") || "none"));
    return found;
  };

  beforeAll(async () => {
    model = http.createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        requests.push(body);
        const chunk = (delta, finish = null) =>
          "data: " + JSON.stringify({ id: "relay-context-live", object: "chat.completion.chunk", created: 1, model: "fixture", choices: [{ index: 0, delta, finish_reason: finish }] }) + "\n\n";
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(chunk({ role: "assistant", content: "pong" }));
        res.write(chunk({}, "stop"));
        res.end("data: [DONE]\n\n");
      });
    });
    await new Promise((resolve) => model.listen(0, "127.0.0.1", resolve));
    const { OPENCLAW_DIR, kOnboardingMarkerPath } = require("../../lib/server/constants");
    port = 19950 + Math.floor(Math.random() * 40);
    const token = "live-relay-context-token-00000000000000";
    const workspace = path.join(OPENCLAW_DIR, "workspace");
    fs.mkdirSync(path.join(workspace, "memory"), { recursive: true });
    fs.mkdirSync(path.join(workspace, "hooks", "bootstrap"), { recursive: true });
    fs.writeFileSync(path.join(workspace, "AGENTS.md"), "# Rules\n" + kCanaries.agents + "\n");
    fs.writeFileSync(path.join(workspace, "USER.md"), "# User\n" + kCanaries.user + "\n");
    fs.writeFileSync(path.join(workspace, "MEMORY.md"), "# Memory\n" + kCanaries.memory + "\n- " + kCanaries.recalledMemory + " <!-- trigger: case --> <!-- importance: 9 -->\n");
    fs.writeFileSync(path.join(workspace, "hooks", "bootstrap", "MEMORY.md"), "# More memory\n" + kCanaries.extraMemory + "\n");
    for (const offset of [0, 1]) {
      const day = new Date(Date.now() - offset * 86_400_000).toISOString().slice(0, 10);
      fs.writeFileSync(path.join(workspace, "memory", day + ".md"), kCanaries.daily + "\n");
    }
    fs.mkdirSync(process.env.NODE_COMPILE_CACHE, { recursive: true });
    const { applyRelayGuardEntry, buildRelayGuardEntry } = require("../../lib/server/relay/guard-entry");
    const config = {
      gateway: { mode: "local", bind: "loopback", port, auth: { mode: "token", token } },
      agents: { defaults: { workspace, model: { primary: "fixture/fixture" } } },
      models: { providers: { fixture: {
        baseUrl: "http://127.0.0.1:" + model.address().port + "/v1",
        api: "openai-completions",
        apiKey: "local-model-fixture",
        models: [{ id: "fixture", name: "fixture", contextWindow: 128000, maxTokens: 1024 }],
      } } },
      hooks: { internal: { enabled: true, entries: { "bootstrap-extra-files": { enabled: true, paths: ["hooks/bootstrap/MEMORY.md"] } } } },
      channels: {},
    };
    config.plugins = { allow: ["memory-core", "active-memory"], entries: { "active-memory": { enabled: true, config: { enabled: true, agents: ["main"], logging: true } } } };
    applyRelayGuardEntry(config, buildRelayGuardEntry({ rootDir: kRootDir }), { log: () => {} });
    fs.writeFileSync(path.join(OPENCLAW_DIR, "openclaw.json"), JSON.stringify(config));
    fs.writeFileSync(kOnboardingMarkerPath, JSON.stringify({ live: true }));
    process.env.OPENCLAW_GATEWAY_TOKEN = token;
    gateway = require("../../lib/server/gateway");
    call = (method, params) =>
      runCliJson(repoOpenclawBin(), ["gateway", "call", method, "--params", JSON.stringify(params), "--json"], { env: gateway.gatewayEnv(), label: method, timeoutMs: 60_000 });
    seedStandingIntent();
    await gateway.startGateway();
    await waitFor(readyzOk, 180_000, "gateway /readyz 200");
  }, 6 * 60 * 1000);

  afterAll(async () => {
    try {
      await gateway?.stopGatewayForShutdown?.({ budgetMs: 8000 });
    } catch {}
    for (const pid of require("../../lib/server/gateway-identity").findPortListenerPids?.(port) || []) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {}
    }
    model?.close();
  });

  it(
    "a peer's turn carries the agent's rules and none of the owner's profile or memory; the main session and a live delegate keep them",
    async () => {
      const main = await canariesSentFor("agent:main:main");
      const peer = await canariesSentFor("agent:main:relay-capy-peerlive");

      const { openBridgeStore } = require("../../lib/server/relay/bridge-store");
      const { openRemoteStore } = require("../../lib/server/relay/remote-store");
      const { relayPaths } = require("../../lib/server/relay/constants");
      const paths = relayPaths(kRootDir);
      fs.mkdirSync(paths.dir, { recursive: true, mode: 0o700 });
      const agent = "capy-contextlive01";
      const remote = openRemoteStore({ dbPath: paths.remoteDb });
      remote.clients.insert({ client_id: "context-client", client_name: "Capy", redirect_uris: ["https://capy.ai/web/callbacks/mcp"] });
      remote.clients.markConsented("context-client");
      remote.bindings.upsert({ agent, threadId: "jam_context_live", clientId: "context-client", webhookUrl: "https://api.capy.ai/w/context", until: Date.now() + 60 * 60 * 1000, capabilityHash: "h", agentToken: "at" });
      const grant = remote.grants.create({ agent, createdBy: "live-test" });
      remote.close();
      const bridge = openBridgeStore({ dbPath: paths.bridgeDb });
      const relay = "agent:main:relay-" + agent;
      bridge.insert({ messageId: "7201", sender: agent, conversationId: "dm_context_live", threadRoot: "7201", sessionKey: relay, state: "queued", bindingGeneration: 1 });
      bridge.update("7201", { state: "dispatched", runId: "relay-7201", trust: "delegate", grantId: grant.id, dispatchedAt: Date.now() });
      bridge.close();
      const delegate = await canariesSentFor(relay);

      // The bridge relies on both of these: OpenClaw keeps a session's first
      // system prompt whatever the hook does later, and a reset drops it.
      const store = openRemoteStore({ dbPath: paths.remoteDb });
      store.grants.revoke(grant.id);
      store.close();
      const kept = await canariesSentFor(relay);
      const reset = call("sessions.reset", { key: relay });
      expect(reset.ok).toBe(true);
      const startedOver = await canariesSentFor(relay);
      expect(call("relay-guard.peerPrompt", {})).toEqual({ ownerTextWithheld: true });

      expect(main).toEqual(expect.arrayContaining(["agents", "user", "memory", "extraMemory"]));
      expect(delegate).toEqual(expect.arrayContaining(["agents", "user", "memory", "extraMemory"]));
      expect(peer).toEqual(["agents"]);
      expect(kept).toEqual(expect.arrayContaining(["user", "memory"]));
      expect(startedOver).toEqual(["agents"]);
    },
    kTestTimeoutMs,
  );
});
