const childProcess = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");
const express = require("express");
const { Client } = require("@modelcontextprotocol/sdk/client/index.js");
const { InMemoryTransport } = require("@modelcontextprotocol/sdk/inMemory.js");

const relayGuard = require("../../lib/plugin/relay-guard");
const { createRelayMcpServer } = require("../../lib/server/relay/mcp-stdio");
const { createRelayOutbound } = require("../../lib/server/relay/outbound");
const { createRelayBridge, relaySessionKey } = require("../../lib/server/relay/bridge");
const { openBridgeStore } = require("../../lib/server/relay/bridge-store");
const { createRelayRemote } = require("../../lib/server/relay/remote");
const { readRelayConfig } = require("../../lib/server/relay/config");
const { relayPaths } = require("../../lib/server/relay/constants");
const { sha256 } = require("../../lib/server/relay/remote-store");
const { registerRelayRoutes } = require("../../lib/server/routes/relay");
const { registerRelayRemoteRoutes } = require("../../lib/server/routes/relay-remote");
const { timingSafeStringEqual } = require("../../lib/server/utils/timing-safe");

const kScript = path.resolve(__dirname, "../../scripts/relay-client.mjs");
const kBoxAgent = "box-agent";
const kOriginSession = "agent:main:telegram:group:-1001:topic:42";
const kDelegateAgent = "capy-25cf4e98b5b6";
const kPlainDelegateAgent = "capy-5566778899aa";
const kOtherAgent = "capy-998877665544";
const kOauthClient = "d1df4e9e-8f1b-4520-98f6-2db9ab5d035f";
const kWebhook = "https://api.capy.ai/webhooks/automations/tok_e2eoriginrouting";
const kInternalSecret = "b".repeat(64);

const runClient = (args, env = {}) =>
  new Promise((resolve) => {
    childProcess.execFile(
      process.execPath,
      [kScript, ...args],
      { env: { PATH: process.env.PATH, HOME: env.HOME || os.tmpdir(), ...env }, timeout: 20000 },
      (error, stdout, stderr) => resolve({ code: error ? error.code : 0, stdout, stderr }),
    );
  });

const listen = (app) =>
  new Promise((resolve) => {
    const server = app.listen(0, "127.0.0.1", () => resolve(server));
  });

const flush = async (times = 12) => {
  for (let index = 0; index < times; index += 1) await new Promise((resolve) => setImmediate(resolve));
};

// In-process Relaycast HTTP + client engine speaking the real /v1/* wire protocol
// so both mcp-stdio.js (over HTTP fetch) and remote-tools/bridge share one live log.
const createSharedEngine = () => {
  let seq = 0;
  let nextId = 500;
  const agents = new Map([[kBoxAgent, "at_live_box"]]);
  const conversations = new Map();
  const messages = new Map();
  const events = [];
  const tokenToAgent = (token) => [...agents.entries()].find(([, value]) => value === token)?.[0] || null;
  const convFor = (a, b) => {
    const key = [a, b].sort().join("|");
    if (!conversations.has(key)) {
      const n = conversations.size + 1;
      conversations.set(key, { id: "dm_" + n, channel_id: "dmch_" + n, type: "1:1", participants: [a, b] });
    }
    return conversations.get(key);
  };
  const sendDm = (agentToken, to, text, data = {}) => {
    const from = tokenToAgent(agentToken);
    if (!from) throw Object.assign(new Error("401"), { engineStatus: 401 });
    if (!agents.has(to)) throw Object.assign(new Error("404"), { engineStatus: 404, engineCode: "agent_not_found" });
    const conv = convFor(from, to);
    const message = {
      id: String(++nextId),
      agent_name: from,
      text,
      metadata: data || {},
      channel_id: conv.channel_id,
      conversation_id: conv.id,
      thread_id: null,
      created_at: new Date().toISOString(),
    };
    messages.set(message.id, message);
    events.push({ seq: ++seq, type: "dm.received", payload: { conversation_id: conv.id, message: { id: message.id, agent_name: from, text } } });
    return { conversation_id: conv.id, message };
  };
  const reply = (agentToken, parentId, text, data = {}) => {
    const from = tokenToAgent(agentToken);
    if (!from) throw Object.assign(new Error("401"), { engineStatus: 401 });
    const parent = messages.get(String(parentId));
    if (!parent) throw Object.assign(new Error("404"), { engineStatus: 404 });
    const root = parent.thread_id || parent.id;
    const message = {
      id: String(++nextId),
      agent_name: from,
      text,
      metadata: data || {},
      channel_id: parent.channel_id,
      conversation_id: parent.conversation_id,
      thread_id: root,
      created_at: new Date().toISOString(),
    };
    messages.set(message.id, message);
    events.push({ seq: ++seq, type: "thread.reply", payload: { conversation_id: parent.conversation_id, parent_id: String(parentId), message: { id: message.id, agent_name: from, text } } });
    return message;
  };
  const app = express();
  app.use(express.json());
  const bearer = (req) => /^Bearer (.+)$/.exec(String(req.get("authorization") || ""))?.[1] || "";
  app.post("/v1/dm", (req, res) => {
    try {
      res.json({ ok: true, data: sendDm(bearer(req), req.body.to, req.body.text, req.body.data) });
    } catch (error) {
      res.status(error.engineStatus || 500).json({ ok: false, error: { code: error.engineCode || "error", message: error.message } });
    }
  });
  app.post("/v1/messages/:id/replies", (req, res) => {
    try {
      res.json({ ok: true, data: reply(bearer(req), req.params.id, req.body.text, req.body.data) });
    } catch (error) {
      res.status(error.engineStatus || 500).json({ ok: false, error: { code: "error", message: error.message } });
    }
  });
  app.get("/v1/messages/:id", (req, res) => {
    const msg = messages.get(String(req.params.id));
    if (!msg) return res.status(404).json({ ok: false, error: { code: "not_found" } });
    res.json({ ok: true, data: msg });
  });
  app.get("/v1/dm/conversations/all", (_req, res) => res.json({ ok: true, data: [...conversations.values()] }));
  app.get("/v1/dm/conversations", (req, res) => {
    const who = tokenToAgent(bearer(req));
    res.json({ ok: true, data: [...conversations.values()].filter((conv) => conv.participants.includes(who)) });
  });
  app.get("/v1/dm/:id/messages", (req, res) => {
    const list = [...messages.values()].filter((m) => m.conversation_id === req.params.id).reverse();
    res.json({ ok: true, data: list });
  });
  app.get("/v1/messages/:id/replies", (req, res) => {
    const list = [...messages.values()].filter((m) => m.thread_id === String(req.params.id));
    res.json({ ok: true, data: { replies: list } });
  });
  app.get("/v1/workspace/events", (req, res) => {
    const since = Number(req.query.since) || 0;
    const limit = Number(req.query.limit) || 100;
    const page = events.filter((event) => event.seq > since).slice(0, limit);
    res.json({ ok: true, data: { events: page, latest_seq: seq, next_since: page.length ? page[page.length - 1].seq : since } });
  });
  const client = {
    registerAgent: (name, token) => agents.set(name, token),
    sendDm: async (token, to, text, data) => sendDm(token, to, text, data),
    reply: async (token, id, text, data) => reply(token, id, text, data),
    getMessage: async (_token, id) => {
      const msg = messages.get(String(id));
      if (!msg) throw Object.assign(new Error("404"), { engineStatus: 404 });
      return msg;
    },
    conversations: async () => [...conversations.values()],
    dmConversations: async (token) => {
      const who = tokenToAgent(token);
      return [...conversations.values()].filter((conv) => conv.participants.includes(who));
    },
    dmMessages: async (_token, convId) => [...messages.values()].filter((m) => m.conversation_id === convId).reverse(),
    thread: async (_token, id) => ({ replies: [...messages.values()].filter((m) => m.thread_id === String(id)) }),
    events: async (_key, since, limit) => {
      const page = events.filter((event) => event.seq > since).slice(0, limit);
      return { events: page, latest_seq: seq, next_since: page.length ? page[page.length - 1].seq : since };
    },
    listMessages: () => [...messages.values()],
  };
  return { app, client };
};

describe("relay origin routing, provenance, silent suppression and liaison key reply E2E", () => {
  let rootDir;
  let home;
  let engineServer;
  let appServer;
  let mcpClient;
  let mcpServer;
  let store;
  let bridge;
  let relayRemote;

  afterEach(async () => {
    bridge?.stop();
    relayRemote?.stop();
    await mcpClient?.close().catch(() => {});
    await mcpServer?.close().catch(() => {});
    await new Promise((resolve) => (appServer ? appServer.close(resolve) : resolve()));
    await new Promise((resolve) => (engineServer ? engineServer.close(resolve) : resolve()));
    store?.close();
    if (rootDir) fs.rmSync(rootDir, { recursive: true, force: true });
    if (home) fs.rmSync(home, { recursive: true, force: true });
  });

  it("completes the full round-trip: guard -> MCP stdio -> outbound HTTP -> CLI reply --key-file -> origin session wake -> NO_REPLY suppression -> history provenance", async () => {
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-origin-e2e-"));
    home = fs.mkdtempSync(path.join(os.tmpdir(), "relay-origin-home-"));
    const paths = relayPaths(rootDir);
    fs.mkdirSync(paths.dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(paths.internalSecretFile, kInternalSecret + "\n", { mode: 0o600 });
    fs.writeFileSync(
      paths.secretsFile,
      JSON.stringify({ workspaceKey: "rk_live_e2e", boxAgent: kBoxAgent, agents: { [kBoxAgent]: { token: "at_live_box" } } }),
      { mode: 0o600 },
    );

    const sharedEngine = createSharedEngine();
    sharedEngine.client.registerAgent(kDelegateAgent, "at_live_delegate");
    sharedEngine.client.registerAgent(kPlainDelegateAgent, "at_live_plain");
    sharedEngine.client.registerAgent(kOtherAgent, "at_live_other");
    engineServer = await listen(sharedEngine.app);
    const enginePort = engineServer.address().port;

    store = openBridgeStore({ dbPath: paths.bridgeDb });
    const wakes = [];
    const gatewaySends = [];
    const gatewayHistory = new Map();
    const requestGateway = async (method, params, _timeoutMs, { onFrameWritten } = {}) => {
      if (method === "chat.send") {
        onFrameWritten?.();
        gatewaySends.push(params);
        gatewayHistory.set(params.sessionKey, [...(gatewayHistory.get(params.sessionKey) || []), { role: "user", content: params.message }]);
        return { runId: params.idempotencyKey, status: "started" };
      }
      if (method === "chat.history") return { messages: gatewayHistory.get(params.sessionKey) || [] };
      if (method === "sessions.list") return { sessions: [] };
      throw new Error("unexpected " + method);
    };

    const relayService = {
      config: readRelayConfig({ env: {} }),
      paths,
      engine: sharedEngine.client,
      isReady: () => true,
      getAuth: () => ({ workspaceKey: "rk_live_e2e", agentName: kBoxAgent, agentToken: "at_live_box" }),
      getStore: () => store,
      maskText: (text) => String(text ?? ""),
      isInternalSecret: (candidate) => timingSafeStringEqual(String(candidate || ""), kInternalSecret),
      resolveAgentId: () => "main",
      outbound: null,
    };

    relayRemote = createRelayRemote({
      relayService,
      getPublicUrl: () => "https://box.relay.test",
      wakeOptions: {
        lookup: async () => [{ address: "198.51.100.1", family: 4 }],
        requestImpl: (_options, onRes) => {
          const { EventEmitter } = require("events");
          const req = new EventEmitter();
          req.destroy = () => {};
          req.end = (body) => {
            wakes.push(JSON.parse(body));
            const res = new EventEmitter();
            res.statusCode = 200;
            res.resume = () => {};
            setImmediate(() => {
              onRes(res);
              res.emit("end");
            });
          };
          return req;
        },
      },
      logger: { log: () => {}, warn: () => {} },
    });

    relayService.outbound = createRelayOutbound({
      relayDir: paths.dir,
      getStore: () => store,
      getBoxAgentName: () => kBoxAgent,
      resolveRecipientTrust: (recipient) => relayRemote.resolveDelegate(recipient),
      logger: { log: () => {}, warn: () => {} },
    });

    const app = express();
    app.use(express.json());
    registerRelayRoutes({ app, requireAuth: (_req, _res, next) => next(), relayService });
    registerRelayRemoteRoutes({
      app,
      requireAuth: (_req, _res, next) => next(),
      requireAdmin: (_req, _res, next) => next(),
      resolveRequestIdentity: () => ({ kind: "legacy", role: "admin" }),
      relayRemote,
      logger: { log: () => {}, warn: () => {} },
    });
    appServer = await listen(app);
    const appPort = appServer.address().port;
    const boxUrl = "http://127.0.0.1:" + appPort;

    // Bind both remote peers: kDelegateAgent (trusted Ed25519 liaison delegate) and kOtherAgent (untrusted peer).
    const remoteStore = relayRemote.ensureOpen().store;
    remoteStore.clients.insert({ client_id: kOauthClient, client_name: "Capy", redirect_uris: ["https://capy.ai/web/callbacks/mcp"] });
    remoteStore.clients.markConsented(kOauthClient);
    remoteStore.bindings.upsert({
      agent: kDelegateAgent,
      threadId: "thread-delegate",
      clientId: kOauthClient,
      webhookUrl: kWebhook,
      until: Date.now() + 86_400_000,
      capabilityHash: sha256("arcap_" + kDelegateAgent),
      agentToken: "at_live_delegate",
    });
    relayRemote.createGrant({ agent: kDelegateAgent, tier: "delegate", lanesMax: 3, hourlyCap: 30, actor: "owner" });
    remoteStore.bindings.upsert({
      agent: kPlainDelegateAgent,
      threadId: "thread-plain-delegate",
      clientId: kOauthClient,
      webhookUrl: kWebhook,
      until: Date.now() + 86_400_000,
      capabilityHash: sha256("arcap_" + kPlainDelegateAgent),
      agentToken: "at_live_plain",
    });
    relayRemote.createGrant({ agent: kPlainDelegateAgent, tier: "delegate", lanesMax: 3, hourlyCap: 30, actor: "owner" });
    remoteStore.bindings.upsert({
      agent: kOtherAgent,
      threadId: "thread-other",
      clientId: kOauthClient,
      webhookUrl: kWebhook,
      until: Date.now() + 86_400_000,
      capabilityHash: sha256("arcap_" + kOtherAgent),
      agentToken: "at_live_other",
    });

    // Generate real Ed25519 liaison keys via relay-client.mjs keygen and register both.
    const madeA = await runClient(["keygen", "--box", boxUrl, "--agent", kDelegateAgent, "--key-file", path.join(home, "a.json")], { HOME: home });
    expect(madeA.code).toBe(0);
    const keyA = JSON.parse(madeA.stdout);
    const madeB = await runClient(["keygen", "--box", boxUrl, "--agent", kOtherAgent, "--key-file", path.join(home, "b.json")], { HOME: home });
    expect(madeB.code).toBe(0);
    const keyB = JSON.parse(madeB.stdout);
    relayService.config = readRelayConfig({ env: { ALPHACLAW_RELAY_TRUSTED_BINDING_KEYS: keyA.env_entry + "," + keyB.env_entry } });

    bridge = createRelayBridge({
      engine: sharedEngine.client,
      getAuth: relayService.getAuth,
      store,
      requestGateway,
      requestPeerGateway: requestGateway,
      resolveAgentId: () => "main",
      resolveSenderTrust: (sender) => relayRemote.resolveDelegate(sender),
      onRelayMessage: (routed) => relayRemote.onRelayMessage(routed),
      config: { maxConcurrent: 4, hourlyCap: 30 },
      setTimer: () => null,
      clearTimer: () => {},
      logger: { log: () => {}, warn: () => {} },
    });
    bridge.start();
    const tick = async () => {
      await bridge._internal.pollOnce();
      await bridge._internal.pump();
      await flush();
    };
    const endTurn = async (send, text) => {
      if (text !== null) gatewayHistory.get(send.sessionKey).push({ role: "assistant", content: [{ type: "text", text }] });
      bridge.handleGatewayEvent({ event: "agent", payload: { runId: send.idempotencyKey, sessionKey: send.sessionKey, stream: "lifecycle", data: { phase: "end" } } });
      await flush(20);
    };
    await tick();

    // Wire real relay-guard plugin + real createRelayMcpServer (mcp-stdio.js).
    const guardHandlers = {};
    relayGuard.register({
      pluginConfig: { rootDir },
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      on: (name, handler) => { guardHandlers[name] = handler; },
    });
    mcpServer = createRelayMcpServer({ relayDir: paths.dir, port: enginePort, appPort });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    mcpClient = new Client({ name: "openclaw-e2e", version: "1.0.0" });
    await Promise.all([mcpServer.connect(serverTransport), mcpClient.connect(clientTransport)]);

    // 1. Active topic session calls relay_send through relay-guard + mcp-stdio -> outbound HTTP.
    const hookOut = guardHandlers.before_tool_call(
      { toolName: "relay__relay_send", params: { to: kDelegateAgent, text: "Please verify the release branch" } },
      { sessionKey: kOriginSession, runId: "origin-run-1", requester: { channel: "telegram", senderId: "owner-1", senderIsOwner: true } },
    );
    const sendResult = await mcpClient.callTool({ name: "relay_send", arguments: hookOut.params });
    expect(sendResult.isError).toBeFalsy();
    const sent = JSON.parse(sendResult.content[0].text);
    expect(sent.message_id).toBeTruthy();

    await tick();
    await flush(20);
    expect(wakes).toHaveLength(1);
    expect(wakes[0]).toMatchObject({
      from: kBoxAgent,
      to: kDelegateAgent,
      message_id: sent.message_id,
      origin_kind: "session",
    });
    expect(wakes[0].origin_session_key).toBeUndefined();

    // 2. Peer replies using the REAL CLI relay-client.mjs reply --key-file --message-id.
    const cliReply1 = await runClient(
      ["reply", "--box", boxUrl, "--key-file", keyA.key_file, "--message-id", sent.message_id, "--text", "FYI: branch is green, no reply needed"],
      { HOME: home },
    );
    expect(cliReply1.code, cliReply1.stderr).toBe(0);
    const reply1 = JSON.parse(cliReply1.stdout);
    expect(reply1).toMatchObject({ in_reply_to: sent.message_id, thread_id: sent.message_id });

    // 3. Bridge wakes the originating topic session (NOT relay-<delegate>) and suppresses NO_REPLY cleanly.
    await tick();
    expect(gatewaySends).toHaveLength(1);
    expect(gatewaySends[0].sessionKey).toBe(kOriginSession);
    expect(gatewaySends[0].message).toContain("branch is green");
    const messagesBeforeSilent = sharedEngine.client.listMessages().length;
    await endTurn(gatewaySends[0], "NO_REPLY");
    expect(sharedEngine.client.listMessages().length).toBe(messagesBeforeSilent);
    expect(store.get(reply1.message_id)).toMatchObject({ state: "answered", code: "silent_turn" });

    // 4. Second reply in same thread wakes originating session again and returns real answer with session provenance.
    const cliReply2 = await runClient(
      ["reply", "--box", boxUrl, "--key-file", keyA.key_file, "--message-id", sent.message_id, "--text", "Confirm ready?"],
      { HOME: home },
    );
    expect(cliReply2.code, cliReply2.stderr).toBe(0);
    await tick();
    expect(gatewaySends).toHaveLength(2);
    expect(gatewaySends[1].sessionKey).toBe(kOriginSession);
    await endTurn(gatewaySends[1], "Confirmed ready from the topic.");

    // 5. Cold DM via CLI send --key-file still lands on relay-<delegate> with relay_delegate provenance.
    const cliCold = await runClient(
      ["send", "--box", boxUrl, "--key-file", keyA.key_file, "--to", kBoxAgent, "--text", "Cold health check"],
      { HOME: home },
    );
    expect(cliCold.code, cliCold.stderr).toBe(0);
    await tick();
    expect(gatewaySends).toHaveLength(3);
    expect(gatewaySends[2].sessionKey).toBe(relaySessionKey("main", kDelegateAgent));
    await endTurn(gatewaySends[2], "Healthy from isolated relay session.");

    // Verify peer distinguishes origin_kind "session" vs "relay_delegate" via CLI history --key-file.
    const cliHist = await runClient(["history", "--box", boxUrl, "--key-file", keyA.key_file, "--with", kBoxAgent], { HOME: home });
    expect(cliHist.code, cliHist.stderr).toBe(0);
    const histMessages = JSON.parse(cliHist.stdout).messages;
    const topicReplyMsg = histMessages.find((m) => m.text === "Confirmed ready from the topic.");
    expect(topicReplyMsg).toMatchObject({ origin_kind: "session" });
    expect(topicReplyMsg.origin_session_key).toBeUndefined();
    const coldReplyMsg = histMessages.find((m) => m.text === "Healthy from isolated relay session.");
    expect(coldReplyMsg).toMatchObject({ origin_kind: "relay_delegate" });
    expect(coldReplyMsg.origin_session_key).toBeUndefined();
    expect(histMessages.some((m) => m.text.includes("finished without a text answer"))).toBe(false);

    // 6. Chat UI history parser attributes origin-routed relay replies to @delegate, never operator "You".
    const { buildHistoryMessages } = require("../../lib/server/chat/history");
    const parsedOriginHistory = buildHistoryMessages({ history: { messages: gatewayHistory.get(kOriginSession) || [] } });
    const firstOriginUser = parsedOriginHistory.messages.find((entry) => entry.role === "user");
    expect(firstOriginUser?.speaker).toEqual({ kind: "relay", label: "@" + kDelegateAgent });
    expect(firstOriginUser?.relay?.sender).toBe(kDelegateAgent);

    // 7. Plain non-owner-thread granted delegate stays isolated in relay-<sender> and never receives relay_origin_session.
    const hookPlain = guardHandlers.before_tool_call(
      { toolName: "relay__relay_send", params: { to: kPlainDelegateAgent, text: "Status ping to plain delegate" } },
      { sessionKey: kOriginSession, runId: "origin-run-plain", requester: { channel: "telegram", senderId: "owner-1", senderIsOwner: true } },
    );
    const sentPlainRes = await mcpClient.callTool({ name: "relay_send", arguments: hookPlain.params });
    expect(sentPlainRes.isError).toBeFalsy();
    const sentPlain = JSON.parse(sentPlainRes.content[0].text);
    await tick();
    await flush(20);
    const plainWake = wakes.find((w) => w.message_id === sentPlain.message_id);
    expect(plainWake).toMatchObject({ to: kPlainDelegateAgent, origin_kind: "session" });
    expect(plainWake.origin_session_key).toBeUndefined();

    const plainReply = await relayRemote.ensureOpen().tools.call({
      clientId: kOauthClient,
      name: "relay_reply",
      args: { as: kPlainDelegateAgent, capability: "arcap_" + kPlainDelegateAgent, message_id: sentPlain.message_id, text: "Reply from plain delegate" },
    });
    expect(plainReply.isError).toBeFalsy();
    await tick();
    expect(gatewaySends.at(-1).sessionKey).toBe(relaySessionKey("main", kPlainDelegateAgent));
    await endTurn(gatewaySends.at(-1), "Isolated answer for plain delegate");

    // 8. Cross-peer injection attempt by peer B using peer A's message_id fails closed.
    const spoofCli = await runClient(
      ["reply", "--box", boxUrl, "--key-file", keyB.key_file, "--message-id", sent.message_id, "--text", "Injected cross-peer"],
      { HOME: home },
    );
    expect(spoofCli.code).toBe(1);
    expect(JSON.parse(spoofCli.stderr).error).toBe("message_not_found");
  });
});
