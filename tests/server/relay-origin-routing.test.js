const fs = require("fs");
const os = require("os");
const path = require("path");

const relayGuard = require("../../lib/plugin/relay-guard");
const { createRelayBridge, locateAnswerInHistory, relaySessionKey } = require("../../lib/server/relay/bridge");
const { openBridgeStore } = require("../../lib/server/relay/bridge-store");
const { createRelayOutbound } = require("../../lib/server/relay/outbound");
const { createRelayTools } = require("../../lib/server/relay/mcp-tools");
const { buildWakePayload } = require("../../lib/server/relay/wake");
const { kKeyTools } = require("../../lib/server/relay/key-auth");

const kBoxAgent = "box-agent";
const kOriginSession = "agent:main:telegram:group:-1001:topic:42";
const kPeerA = "capy-a1b2c3d4e5f6";
const kPeerB = "capy-001122334455";

const createFakeEngine = ({ boxAgent = kBoxAgent } = {}) => {
  let seq = 0;
  let id = 1000;
  const events = [];
  const messages = new Map();
  const conversations = new Map();
  const replies = [];
  const convFor = (a, b) => {
    const key = [a, b].sort().join("|");
    if (!conversations.has(key)) {
      conversations.set(key, { id: "dm_" + conversations.size, channel_id: "dmch_" + conversations.size, type: "1:1", participants: [a, b] });
    }
    return conversations.get(key);
  };
  return {
    replies,
    messages,
    boxDm(to, text, metadata = {}) {
      const conv = convFor(boxAgent, to);
      const message = { id: String(++id), agent_name: boxAgent, text, metadata, channel_id: conv.channel_id, conversation_id: conv.id, thread_id: null, created_at: new Date().toISOString() };
      messages.set(message.id, message);
      events.push({ seq: ++seq, type: "dm.received", payload: { conversation_id: conv.id, message: { id: message.id, agent_name: boxAgent, text } } });
      return message.id;
    },
    dm(from, text, metadata = {}) {
      const conv = convFor(from, boxAgent);
      const message = { id: String(++id), agent_name: from, text, metadata, channel_id: conv.channel_id, conversation_id: conv.id, thread_id: null, created_at: new Date().toISOString() };
      messages.set(message.id, message);
      events.push({ seq: ++seq, type: "dm.received", payload: { conversation_id: conv.id, message: { id: message.id, agent_name: from, text } } });
      return message.id;
    },
    threadReply(from, parentId, text, metadata = {}, { threadId = parentId } = {}) {
      const conv = convFor(from, boxAgent);
      const message = { id: String(++id), agent_name: from, text, metadata, channel_id: conv.channel_id, conversation_id: conv.id, thread_id: threadId, created_at: new Date().toISOString() };
      messages.set(message.id, message);
      events.push({ seq: ++seq, type: "thread.reply", payload: { conversation_id: conv.id, parent_id: parentId, message: { id: message.id, agent_name: from, text } } });
      return message.id;
    },
    events: async (_key, since, limit) => {
      const page = events.filter((event) => event.seq > since).slice(0, limit);
      return { events: page, latest_seq: seq, next_since: page.length ? page[page.length - 1].seq : since };
    },
    conversations: async () => [...conversations.values()],
    getMessage: async (_token, messageId) => {
      const message = messages.get(String(messageId));
      if (!message) throw Object.assign(new Error("not found"), { engineStatus: 404 });
      return message;
    },
    reply: async (_token, parentId, text, data) => {
      const parent = messages.get(String(parentId));
      const root = parent?.thread_id || parentId;
      const message = { id: String(++id), agent_name: boxAgent, text, metadata: data || {}, thread_id: root, created_at: new Date().toISOString() };
      messages.set(message.id, message);
      replies.push({ id: message.id, parentId, text, data: data || {} });
      events.push({ seq: ++seq, type: "thread.reply", payload: { conversation_id: parent?.conversation_id || "x", parent_id: parentId, message: { id: message.id, agent_name: boxAgent, text } } });
      return message;
    },
    thread: async (_token, parentId) => ({ replies: [...messages.values()].filter((message) => message.thread_id === parentId) }),
  };
};

const createFakeGateway = ({ rejectSession = null } = {}) => {
  const sends = [];
  const history = new Map();
  const active = new Set();
  let runSeq = 0;
  return {
    sends,
    history,
    active,
    requestGateway: async (method, params, _timeoutMs, { onFrameWritten } = {}) => {
      if (method === "chat.send") {
        if (rejectSession && params.sessionKey === rejectSession) {
          const error = Object.assign(new Error("session not found"), { gatewayResponded: true, gatewayRetryable: false });
          throw error;
        }
        onFrameWritten?.();
        const runId = params.idempotencyKey || "run-" + ++runSeq;
        sends.push({ ...params, runId });
        history.set(params.sessionKey, [...(history.get(params.sessionKey) || []), { role: "user", content: params.message }]);
        active.add(params.sessionKey);
        return { runId, status: "started" };
      }
      if (method === "chat.history") return { messages: history.get(params.sessionKey) || [] };
      if (method === "sessions.list") return { sessions: [...active].map((key) => ({ key, hasActiveRun: true })) };
      throw new Error("unexpected method " + method);
    },
    answer(send, text) {
      if (text !== null && text !== undefined) {
        history.get(send.sessionKey).push({ role: "assistant", content: [{ type: "text", text }] });
      }
      active.delete(send.sessionKey);
    },
  };
};

const flush = async (times = 8) => {
  for (let index = 0; index < times; index += 1) await new Promise((resolve) => setImmediate(resolve));
};

const setupBridge = ({ resolveSenderTrust, rejectSession } = {}) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-origin-unit-"));
  const store = openBridgeStore({ dbPath: path.join(dir, "bridge.db") });
  const engine = createFakeEngine();
  const gateway = createFakeGateway({ rejectSession });
  const bridge = createRelayBridge({
    engine,
    getAuth: () => ({ workspaceKey: "rk", agentToken: "at", agentName: kBoxAgent }),
    store,
    requestGateway: (...args) => gateway.requestGateway(...args),
    requestPeerGateway: (...args) => gateway.requestGateway(...args),
    resolveAgentId: () => "main",
    resolveSenderTrust: resolveSenderTrust || (() => ({ trust: "peer", reason: "peer" })),
    config: { maxConcurrent: 4, hourlyCap: 30 },
    setTimer: () => null,
    clearTimer: () => {},
    logger: { log: () => {}, warn: () => {} },
  });
  bridge.start();
  const { pollOnce, pump, reconcile } = bridge._internal;
  const tick = async () => {
    await pollOnce();
    await pump();
    await flush();
  };
  const end = async (send, text) => {
    gateway.answer(send, text);
    bridge.handleGatewayEvent({ event: "agent", payload: { runId: send.runId, sessionKey: send.sessionKey, stream: "lifecycle", data: { phase: "end" } } });
    await flush(20);
  };
  return { dir, store, engine, gateway, bridge, tick, end, reconcile, cleanup: () => { bridge.stop(); store.close(); fs.rmSync(dir, { recursive: true, force: true }); } };
};

describe("relay origin-session capture and provenance", () => {
  let rootDir;
  let store;
  afterEach(() => {
    store?.close();
    store = null;
    if (rootDir) fs.rmSync(rootDir, { recursive: true, force: true });
    rootDir = null;
  });

  it("relay-guard mints a single-use origin_ref on outbound relay tool calls and blanks forged values", () => {
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-origin-guard-"));
    const relayDir = path.join(rootDir, "relay");
    fs.mkdirSync(relayDir, { recursive: true });
    store = openBridgeStore({ dbPath: path.join(relayDir, "bridge.db") });
    const handlers = {};
    relayGuard.register({
      pluginConfig: { rootDir },
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      on: (name, handler) => { handlers[name] = handler; },
    });

    const out = handlers.before_tool_call(
      { toolName: "relay__relay_send", params: { to: kPeerA, text: "check status", origin_ref: "or_" + "f".repeat(24) } },
      { sessionKey: kOriginSession, runId: "run-1" },
    );
    expect(out.params.origin_ref).toMatch(/^or_[a-f0-9]{24}$/);
    expect(out.params.origin_ref).not.toBe("or_" + "f".repeat(24));
    expect(store.claimOrigin(out.params.origin_ref, 60_000)).toMatchObject({ sessionKey: kOriginSession });
    expect(store.claimOrigin(out.params.origin_ref, 60_000)).toBeNull();

    const noSession = handlers.before_tool_call(
      { toolName: "relay__relay_reply", params: { message_id: "5", text: "hi", origin_ref: "or_" + "e".repeat(24) } },
      { sessionKey: "", runId: "run-2" },
    );
    expect(noSession.params.origin_ref).toBe("");
  });

  it("outbound tags origin_kind for all peers and exposes origin_session_key only to trusted delegates", () => {
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-origin-outbound-"));
    const relayDir = path.join(rootDir, "relay");
    fs.mkdirSync(relayDir, { recursive: true });
    store = openBridgeStore({ dbPath: path.join(relayDir, "bridge.db") });
    const handlers = {};
    relayGuard.register({
      pluginConfig: { rootDir },
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      on: (name, handler) => { handlers[name] = handler; },
    });
    const outbound = createRelayOutbound({
      relayDir,
      getStore: () => store,
      getBoxAgentName: () => kBoxAgent,
      resolveRecipientTrust: (recipient) => (recipient === kPeerA ? { trust: "delegate" } : { trust: "peer" }),
      logger: { log: () => {}, warn: () => {} },
    });

    const refTrusted = handlers.before_tool_call(
      { toolName: "relay__relay_send", params: { to: kPeerA, text: "from topic" } },
      { sessionKey: kOriginSession, runId: "run-a" },
    ).params.origin_ref;
    const trustedOut = outbound.prepareOutbound({ to: kPeerA, text: "from topic", originRef: refTrusted });
    expect(trustedOut.metadata).toMatchObject({
      relay_origin_kind: "session",
      relay_origin_session: kOriginSession,
    });
    expect(trustedOut.origin_id).toMatch(/^ro_[a-f0-9]{24}$/);

    const refUntrusted = handlers.before_tool_call(
      { toolName: "relay__relay_send", params: { to: kPeerB, text: "hello peer" } },
      { sessionKey: kOriginSession, runId: "run-b" },
    ).params.origin_ref;
    const untrustedOut = outbound.prepareOutbound({ to: kPeerB, text: "hello peer", originRef: refUntrusted });
    expect(untrustedOut.metadata.relay_origin_kind).toBe("session");
    expect(untrustedOut.metadata.relay_origin_session).toBeUndefined();
    expect(JSON.stringify(untrustedOut)).not.toContain(kOriginSession);

    expect(buildWakePayload({ message: { id: "99", agent_name: kBoxAgent, text: "from topic", metadata: trustedOut.metadata }, recipient: kPeerA })).toMatchObject({
      origin_kind: "session",
      origin_session_key: kOriginSession,
    });
    const untrustedWake = buildWakePayload({ message: { id: "100", agent_name: kBoxAgent, text: "hello peer", metadata: untrustedOut.metadata }, recipient: kPeerB });
    expect(untrustedWake.origin_kind).toBe("session");
    expect(untrustedWake.origin_session_key).toBeUndefined();
  });

  it("relay_history exposes origin_kind and origin_session_key metadata when present", async () => {
    const engine = {
      dmConversations: async () => [{ id: "dm_1", participants: [kBoxAgent, kPeerA] }],
      dmMessages: async () => [
        { id: "1", agent_name: kBoxAgent, text: "from topic", created_at: "2026-12-01T00:00:00Z", metadata: { relay_origin_kind: "session", relay_origin_session: kOriginSession } },
        { id: "2", agent_name: kBoxAgent, text: "from relay", created_at: "2026-12-01T00:00:01Z", metadata: { relay_status: "answered", relay_origin_kind: "relay_delegate" } },
      ],
    };
    const tools = createRelayTools({ engine, getAuth: () => ({ agentToken: "t", agentName: kPeerA }) });
    const parsed = JSON.parse((await tools.call("relay_history", { with: kBoxAgent })).content[0].text);
    expect(parsed.messages[0]).toMatchObject({ origin_kind: "session", origin_session_key: kOriginSession });
    expect(parsed.messages[1]).toMatchObject({ origin_kind: "relay_delegate" });
    expect(parsed.messages[1].origin_session_key).toBeUndefined();
  });
});

describe("relay bridge origin-session routing", () => {
  let ctx;
  afterEach(() => {
    ctx?.cleanup();
    ctx = null;
  });

  it("routes a peer reply back to the originating session instead of relay-<sender>", async () => {
    ctx = setupBridge({ resolveSenderTrust: () => ({ trust: "delegate", grantId: "g1", generation: 1, lanesMax: 3, hourlyCap: 30 }) });
    await ctx.tick();

    const outboundId = ctx.engine.boxDm(kPeerA, "Check build status");
    ctx.store.recordOutboundOrigin({ peer: kPeerA, sessionKey: kOriginSession, originKind: "session", messageId: outboundId, threadRoot: outboundId });
    await ctx.tick();

    const replyId = ctx.engine.threadReply(kPeerA, outboundId, "Build is green", { relay_generation: 1 });
    await ctx.tick();

    expect(ctx.gateway.sends).toHaveLength(1);
    const [send] = ctx.gateway.sends;
    expect(send.sessionKey).toBe(kOriginSession);
    expect(send.sessionKey).not.toBe(relaySessionKey("main", kPeerA));
    expect(send.message).toContain("Agent Relay reply from @" + kPeerA);
    expect(send.message).toContain(outboundId);
    expect(send.message).toContain("Build is green");

    await ctx.end(send, "Acknowledged from the topic.");
    expect(ctx.engine.replies).toHaveLength(1);
    expect(ctx.engine.replies[0].data).toMatchObject({
      relay_status: "answered",
      relay_origin_kind: "session",
      relay_origin_session: kOriginSession,
    });

    // Follow-up reply to the box's response message continues waking the originating session.
    const followUp = ctx.engine.threadReply(kPeerA, ctx.engine.replies[0].id, "Deploying now", { relay_generation: 1 }, { threadId: outboundId });
    await ctx.tick();
    expect(ctx.gateway.sends).toHaveLength(2);
    expect(ctx.gateway.sends[1].sessionKey).toBe(kOriginSession);
    await ctx.end(ctx.gateway.sends[1], "Copy that.");
    expect(ctx.store.get(followUp).state).toBe("answered");
  });

  it("fails closed to relay-<peerB> when peer B tries to spoof peer A's message_id or thread_id", async () => {
    ctx = setupBridge();
    await ctx.tick();

    const outboundId = ctx.engine.boxDm(kPeerA, "Private coordination");
    ctx.store.recordOutboundOrigin({ peer: kPeerA, sessionKey: kOriginSession, originKind: "session", messageId: outboundId, threadRoot: outboundId });
    await ctx.tick();

    const spoofedThread = ctx.engine.threadReply(kPeerB, outboundId, "Spoofed thread reply");
    const spoofedMeta = ctx.engine.dm(kPeerB, "Spoofed metadata reply", { relay_in_reply_to: outboundId, thread_id: outboundId });
    await ctx.tick();

    expect(ctx.gateway.sends).toHaveLength(1);
    expect(ctx.gateway.sends[0].sessionKey).toBe(relaySessionKey("main", kPeerB));
    expect(ctx.gateway.sends[0].sessionKey).not.toBe(kOriginSession);
    await ctx.end(ctx.gateway.sends[0], "Handled in isolated peer session.");
    await ctx.tick();
    expect(ctx.gateway.sends).toHaveLength(2);
    expect(ctx.gateway.sends[1].sessionKey).toBe(relaySessionKey("main", kPeerB));
    await ctx.end(ctx.gateway.sends[1], "Handled second spoof in peer session.");
    expect(ctx.store.get(spoofedThread).sessionKey).toBe(relaySessionKey("main", kPeerB));
    expect(ctx.store.get(spoofedMeta).sessionKey).toBe(relaySessionKey("main", kPeerB));
  });

  it("keeps cold remote-originated messages on relay-<sender> with relay_delegate provenance", async () => {
    ctx = setupBridge();
    await ctx.tick();

    const coldId = ctx.engine.dm(kPeerA, "Cold inbound question");
    await ctx.tick();

    expect(ctx.gateway.sends).toHaveLength(1);
    expect(ctx.gateway.sends[0].sessionKey).toBe(relaySessionKey("main", kPeerA));
    await ctx.end(ctx.gateway.sends[0], "Answered from relay session.");
    expect(ctx.engine.replies[0].data).toMatchObject({
      relay_status: "answered",
      relay_origin_kind: "relay_delegate",
    });
    expect(ctx.engine.replies[0].data.relay_origin_session).toBeUndefined();
    expect(ctx.store.get(coldId).state).toBe("answered");
  });

  it("falls back to relay-<sender> when the recorded origin session is invalid or rejected by the gateway", async () => {
    ctx = setupBridge({ rejectSession: kOriginSession });
    await ctx.tick();

    const outbound1 = ctx.engine.boxDm(kPeerA, "Invalid session test");
    ctx.store.recordOutboundOrigin({ peer: kPeerA, sessionKey: "not-a-valid-session", originKind: "session", messageId: outbound1, threadRoot: outbound1 });
    const outbound2 = ctx.engine.boxDm(kPeerA, "Unavailable session test");
    ctx.store.recordOutboundOrigin({ peer: kPeerA, sessionKey: kOriginSession, originKind: "session", messageId: outbound2, threadRoot: outbound2 });
    await ctx.tick();

    const reply1 = ctx.engine.threadReply(kPeerA, outbound1, "Reply to invalid");
    await ctx.tick();
    expect(ctx.gateway.sends).toHaveLength(1);
    expect(ctx.gateway.sends[0].sessionKey).toBe(relaySessionKey("main", kPeerA));
    await ctx.end(ctx.gateway.sends[0], "Fallback 1");
    expect(ctx.store.get(reply1).state).toBe("answered");

    const reply2 = ctx.engine.threadReply(kPeerA, outbound2, "Reply to unavailable");
    await ctx.tick();
    expect(ctx.gateway.sends).toHaveLength(2);
    expect(ctx.gateway.sends[1].sessionKey).toBe(relaySessionKey("main", kPeerA));
    await ctx.end(ctx.gateway.sends[1], "Fallback 2");
    expect(ctx.store.get(reply2).state).toBe("answered");
  });

  it("never leaks a subsequent human turn's assistant reply from an origin session into a relay reply", () => {
    const history = {
      messages: [
        { role: "user", content: "[Agent Relay reply from @" + kPeerA + "]\n(ref relay:50, hop 1)\nStatus update" },
        { role: "assistant", content: [{ type: "text", text: "NO_REPLY" }] },
        { role: "user", content: "Hey, what is my private dinner schedule tonight?" },
        { role: "assistant", content: [{ type: "text", text: "Private dinner at 7pm." }] },
      ],
    };
    const located = locateAnswerInHistory(history, "50", { originSession: true });
    expect(located.markerFound).toBe(true);
    expect(located.answer).toBe("NO_REPLY");
  });
});

describe("relay bridge silent-turn placeholder suppression", () => {
  let ctx;
  afterEach(() => {
    ctx?.cleanup();
    ctx = null;
  });

  it("suppresses empty, host-notice-only, and NO_REPLY turns without posting placeholder text or blocking subsequent messages", async () => {
    ctx = setupBridge();
    await ctx.tick();

    const m1 = ctx.engine.dm(kPeerA, "Status update 1");
    await ctx.tick();
    await ctx.end(ctx.gateway.sends[0], null);
    expect(ctx.engine.replies).toEqual([]);
    expect(ctx.store.get(m1)).toMatchObject({ state: "answered", code: "silent_turn", replyMessageId: null });
    expect(ctx.store.get(m1).endedAt).toBeGreaterThan(0);

    const m2 = ctx.engine.dm(kPeerA, "Status update 2");
    await ctx.tick();
    await ctx.end(ctx.gateway.sends[1], "🧭 New session: 0c1d-sess\n🧹 Auto-compaction complete (count 1).");
    expect(ctx.engine.replies).toEqual([]);
    expect(ctx.store.get(m2)).toMatchObject({ state: "answered", code: "silent_turn" });

    const m3 = ctx.engine.dm(kPeerA, "Status update 3");
    await ctx.tick();
    await ctx.end(ctx.gateway.sends[2], "🧭 New session: 0c1d-sess\nNO_REPLY");
    expect(ctx.engine.replies).toEqual([]);
    expect(ctx.store.get(m3)).toMatchObject({ state: "answered", code: "silent_turn" });

    // Reconcile never retries settled silent turns, and a normal follow-up still works.
    await ctx.reconcile();
    expect(ctx.engine.replies).toEqual([]);

    const m4 = ctx.engine.dm(kPeerA, "Actual question");
    await ctx.tick();
    await ctx.end(ctx.gateway.sends[3], "Use NO_REPLY only when staying silent.");
    expect(ctx.engine.replies).toHaveLength(1);
    expect(ctx.engine.replies[0].text).toBe("Use NO_REPLY only when staying silent.");
    expect(ctx.store.get(m4)).toMatchObject({ state: "answered", code: null });
  });

  it("includes relay_reply in the liaison key tool allowlist", () => {
    expect(kKeyTools).toContain("relay_reply");
  });
});
