const fs = require("fs");
const os = require("os");
const path = require("path");
const express = require("express");
const request = require("supertest");

const relayGuard = require("../../lib/plugin/relay-guard");
const { createRelayBridge, locateAnswerInHistory, relaySessionKey, isValidOriginSessionKey } = require("../../lib/server/relay/bridge");
const { openBridgeStore } = require("../../lib/server/relay/bridge-store");
const { createRelayOutbound } = require("../../lib/server/relay/outbound");
const { createRelayTools } = require("../../lib/server/relay/mcp-tools");
const { buildWakePayload } = require("../../lib/server/relay/wake");
const { registerRelayRoutes } = require("../../lib/server/routes/relay");
const { ensureInternalSecret, readInternalSecret } = require("../../lib/server/relay/provision");
const { relayPaths } = require("../../lib/server/relay/constants");
const { kProvenanceClaimMs } = require("../../lib/server/relay/provenance");

const kBoxAgent = "box-agent";
const kOriginSession = "agent:main:telegram:group:-1001:topic:42";
const kPeerA = "capy-a1b2c3d4e5f6";
const kPeerB = "capy-001122334455";
const kOwnerRequester = { channel: "telegram", senderId: "999", senderIsOwner: true };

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

const createFakeGateway = ({ rejectSession = null, onRejectSession = null, abortHandler = null } = {}) => {
  const sends = [];
  const aborts = [];
  const history = new Map();
  const active = new Set();
  const activeRunIds = new Map();
  let failHistoryOnce = false;
  let runSeq = 0;
  return {
    sends,
    aborts,
    history,
    active,
    activeRunIds,
    setFailHistoryOnce: (flag) => { failHistoryOnce = flag; },
    requestGateway: async (method, params, _timeoutMs, { onFrameWritten } = {}) => {
      if (method === "chat.send") {
        if (rejectSession && params.sessionKey === rejectSession) {
          onRejectSession?.(params);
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
      if (method === "chat.history") {
        if (failHistoryOnce) {
          failHistoryOnce = false;
          throw new Error("transient history failure");
        }
        return { messages: history.get(params.sessionKey) || [] };
      }
      if (method === "chat.abort") {
        aborts.push(params);
        if (abortHandler) return abortHandler(params);
        active.delete(params.sessionKey);
        return { ok: true, aborted: true, runIds: params.runId ? [params.runId] : [] };
      }
      if (method === "sessions.list") {
        return {
          sessions: [...active].map((key) => ({
            key,
            hasActiveRun: true,
            ...(activeRunIds.has(key) ? { activeRunIds: activeRunIds.get(key) } : {}),
          })),
        };
      }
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

const setupBridge = ({ resolveSenderTrust, rejectSession, onRejectSession, abortHandler, now } = {}) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-origin-unit-"));
  const nowRef = { value: now ?? Date.now() };
  const store = openBridgeStore({ dbPath: path.join(dir, "bridge.db"), now: () => nowRef.value });
  const engine = createFakeEngine();
  let bridge;
  const gateway = createFakeGateway({
    rejectSession,
    onRejectSession: onRejectSession ? (params) => onRejectSession(params, bridge) : null,
    abortHandler,
  });
  bridge = createRelayBridge({
    engine,
    getAuth: () => ({ workspaceKey: "rk", agentToken: "at", agentName: kBoxAgent }),
    store,
    requestGateway: (...args) => gateway.requestGateway(...args),
    requestPeerGateway: (...args) => gateway.requestGateway(...args),
    resolveAgentId: () => "main",
    resolveSenderTrust: resolveSenderTrust || (() => ({ trust: "peer", reason: "peer" })),
    config: { maxConcurrent: 4, hourlyCap: 30 },
    now: () => nowRef.value,
    reconcileGraceMs: 0,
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
  return { dir, nowRef, store, engine, gateway, bridge, tick, end, pump, reconcile, cleanup: () => { bridge.stop(); store.close(); fs.rmSync(dir, { recursive: true, force: true }); } };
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

  it("relay-guard mints a single-use origin_ref on owner outbound relay calls, blanks forged values, and rejects non-owner or system sessions", () => {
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
      { sessionKey: kOriginSession, runId: "run-1", requester: kOwnerRequester },
    );
    expect(out.params.origin_ref).toMatch(/^or_[a-f0-9]{24}$/);
    expect(out.params.origin_ref).not.toBe("or_" + "f".repeat(24));
    expect(store.claimOrigin(out.params.origin_ref, 60_000)).toMatchObject({ sessionKey: kOriginSession });
    expect(store.claimOrigin(out.params.origin_ref, 60_000)).toBeNull();

    // Non-owner requester in an approved group must never mint origin_ref.
    const nonOwner = handlers.before_tool_call(
      { toolName: "relay__relay_send", params: { to: kPeerA, text: "from guest", origin_ref: "or_" + "e".repeat(24) } },
      { sessionKey: kOriginSession, runId: "run-non-owner", requester: { channel: "telegram", senderId: "777", senderIsOwner: false } },
    );
    expect(nonOwner.params.origin_ref).toBe("");

    // Webhook, cron, and subagent sessions are rejected even when senderIsOwner is true.
    for (const badSession of ["agent:main:hook:inbound-1", "agent:main:cron:nightly", "agent:main:subagent:worker-1"]) {
      expect(isValidOriginSessionKey(badSession)).toBe(false);
      const res = handlers.before_tool_call(
        { toolName: "relay__relay_send", params: { to: kPeerA, text: "from system" } },
        { sessionKey: badSession, runId: "run-sys", requester: kOwnerRequester },
      );
      expect(res.params?.origin_ref).toBeUndefined();
    }

    const noSession = handlers.before_tool_call(
      { toolName: "relay__relay_reply", params: { message_id: "5", text: "hi", origin_ref: "or_" + "d".repeat(24) } },
      { sessionKey: "", runId: "run-2", requester: kOwnerRequester },
    );
    expect(noSession.params.origin_ref).toBe("");
  });

  it("enforces relay-guard on active origin-routed turns even when runId lacks the relay- prefix or is omitted", () => {
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-origin-active-guard-"));
    const relayDir = path.join(rootDir, "relay");
    fs.mkdirSync(relayDir, { recursive: true });
    store = openBridgeStore({ dbPath: path.join(relayDir, "bridge.db") });
    const handlers = {};
    relayGuard.register({
      pluginConfig: { rootDir },
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      on: (name, handler) => { handlers[name] = handler; },
    });

    store.insert({
      messageId: "m-origin-guard",
      sender: kPeerA,
      conversationId: "dm_1",
      threadRoot: "root-1",
      sessionKey: kOriginSession,
      hop: 0,
      state: "dispatched",
      originSessionKey: kOriginSession,
    });
    store.update("m-origin-guard", { runId: "gw-resumed-1", trust: "delegate" });

    // Resumed runId without "relay-" prefix is still blocked from exec (not ownerThread) and never mints origin_ref.
    const blockedExec = handlers.before_tool_call(
      { toolName: "exec", params: { command: "id" } },
      { sessionKey: kOriginSession, runId: "gw-resumed-1", requester: kOwnerRequester },
    );
    expect(blockedExec.block).toBe(true);

    // Omitted runId on the same active origin session is also guarded.
    const blockedNoRun = handlers.before_tool_call(
      { toolName: "exec", params: { command: "id" } },
      { sessionKey: kOriginSession, requester: kOwnerRequester },
    );
    expect(blockedNoRun.block).toBe(true);

    // Once the relay row settles, ordinary owner calls in kOriginSession pass normally again.
    store.update("m-origin-guard", { state: "answered" });
    const allowedAfter = handlers.before_tool_call(
      { toolName: "exec", params: { command: "id" } },
      { sessionKey: kOriginSession, runId: "owner-run-2", requester: kOwnerRequester },
    );
    expect(allowedAfter.block).toBeUndefined();
  });

  it("outbound tags origin_kind for all peers, exposes origin_session_key only to trusted delegates, and rejects expired or replayed origin_ref", () => {
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-origin-outbound-"));
    const relayDir = path.join(rootDir, "relay");
    fs.mkdirSync(relayDir, { recursive: true });
    let nowMs = 1_796_000_000_000;
    store = openBridgeStore({ dbPath: path.join(relayDir, "bridge.db"), now: () => nowMs });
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
      now: () => nowMs,
      logger: { log: () => {}, warn: () => {} },
    });

    const refTrusted = handlers.before_tool_call(
      { toolName: "relay__relay_send", params: { to: kPeerA, text: "from topic" } },
      { sessionKey: kOriginSession, runId: "run-a", requester: kOwnerRequester },
    ).params.origin_ref;
    const trustedOut = outbound.prepareOutbound({ to: kPeerA, text: "from topic", originRef: refTrusted });
    expect(trustedOut.metadata).toMatchObject({
      relay_origin_kind: "session",
      relay_origin_session: kOriginSession,
    });
    expect(trustedOut.origin_id).toMatch(/^ro_[a-f0-9]{24}$/);

    // Replaying the spent origin_ref attaches no origin provenance.
    const replayOut = outbound.prepareOutbound({ to: kPeerA, text: "replayed", originRef: refTrusted });
    expect(replayOut.metadata.relay_origin_kind).toBeUndefined();
    expect(replayOut.origin_id).toBeUndefined();

    // An expired origin_ref past kProvenanceClaimMs is rejected.
    const refExpired = handlers.before_tool_call(
      { toolName: "relay__relay_send", params: { to: kPeerA, text: "late" } },
      { sessionKey: kOriginSession, runId: "run-exp", requester: kOwnerRequester },
    ).params.origin_ref;
    nowMs = Date.now() + kProvenanceClaimMs + 10_000;
    const expiredOut = outbound.prepareOutbound({ to: kPeerA, text: "late", originRef: refExpired });
    expect(expiredOut.metadata.relay_origin_kind).toBeUndefined();
    expect(expiredOut.origin_id).toBeUndefined();

    nowMs = Date.now();
    const refUntrusted = handlers.before_tool_call(
      { toolName: "relay__relay_send", params: { to: kPeerB, text: "hello peer" } },
      { sessionKey: kOriginSession, runId: "run-b", requester: kOwnerRequester },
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

  it("POST /relay/internal/outbound-sent validates nullable string fields thread_root and conversation_id", async () => {
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-origin-route-"));
    const paths = relayPaths(rootDir);
    fs.mkdirSync(paths.dir, { recursive: true });
    ensureInternalSecret(paths);
    const secret = readInternalSecret(paths);
    const app = express();
    app.use(express.json());
    registerRelayRoutes({
      app,
      requireAuth: (_req, _res, next) => next(),
      relayService: {
        paths,
        isInternalSecret: (candidate) => Boolean(candidate) && candidate.length === secret.length && Buffer.from(candidate).equals(Buffer.from(secret)),
        outbound: { recordOutboundSent: () => ({ bound: true }) },
      },
    });

    const badThread = await request(app)
      .post("/relay/internal/outbound-sent")
      .set("authorization", "Bearer " + secret)
      .send({ origin_id: "ro_" + "a".repeat(24), to: kPeerA, message_id: "m1", thread_root: { bad: 1 } });
    expect(badThread.status).toBe(400);
    expect(badThread.body.error).toBe("invalid_input");

    const badConv = await request(app)
      .post("/relay/internal/outbound-sent")
      .set("authorization", "Bearer " + secret)
      .send({ origin_id: "ro_" + "a".repeat(24), to: kPeerA, message_id: "m1", conversation_id: 12345 });
    expect(badConv.status).toBe(400);
    expect(badConv.body.error).toBe("invalid_input");

    const okRes = await request(app)
      .post("/relay/internal/outbound-sent")
      .set("authorization", "Bearer " + secret)
      .send({ origin_id: "ro_" + "a".repeat(24), to: kPeerA, message_id: "m1", thread_root: "m1", conversation_id: "dm_1" });
    expect(okRes.status).toBe(200);
    expect(okRes.body).toMatchObject({ ok: true, bound: true });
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

  it("routes a trusted delegate reply back to the originating session instead of relay-<sender>", async () => {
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

    const followUp = ctx.engine.threadReply(kPeerA, ctx.engine.replies[0].id, "Deploying now", { relay_generation: 1 }, { threadId: outboundId });
    await ctx.tick();
    expect(ctx.gateway.sends).toHaveLength(2);
    expect(ctx.gateway.sends[1].sessionKey).toBe(kOriginSession);
    await ctx.end(ctx.gateway.sends[1], "Copy that.");
    expect(ctx.store.get(followUp).state).toBe("answered");
  });

  it("falls back to relay-<peer> when an untrusted peer or revoked delegate replies to an outbound message", async () => {
    let trusted = false;
    ctx = setupBridge({
      resolveSenderTrust: () => (trusted ? { trust: "delegate", grantId: "g1", generation: 1, lanesMax: 3, hourlyCap: 30 } : { trust: "peer", reason: "grant_revoked" }),
    });
    await ctx.tick();

    const outboundId = ctx.engine.boxDm(kPeerA, "Outbound note");
    ctx.store.recordOutboundOrigin({ peer: kPeerA, sessionKey: kOriginSession, originKind: "session", messageId: outboundId, threadRoot: outboundId });
    await ctx.tick();

    // Untrusted peer at intake never gets originSessionKey.
    const untrustedReply = ctx.engine.threadReply(kPeerA, outboundId, "Untrusted reply");
    await ctx.tick();
    expect(ctx.gateway.sends).toHaveLength(1);
    expect(ctx.gateway.sends[0].sessionKey).toBe(relaySessionKey("main", kPeerA));
    await ctx.end(ctx.gateway.sends[0], "Isolated peer reply.");
    expect(ctx.store.get(untrustedReply).originSessionKey).toBeNull();

    // Granted at intake, then revoked before dispatch: dispatch downgrades back to relay-<peer>.
    trusted = true;
    const revokedReply = ctx.engine.threadReply(kPeerA, outboundId, "Reply before revoke", { relay_generation: 1 });
    await ctx.bridge._internal.pollOnce();
    expect(ctx.store.get(revokedReply).originSessionKey).toBe(kOriginSession);
    trusted = false;
    await ctx.pump();
    await flush();
    expect(ctx.gateway.sends).toHaveLength(2);
    expect(ctx.gateway.sends[1].sessionKey).toBe(relaySessionKey("main", kPeerA));
    await ctx.end(ctx.gateway.sends[1], "Demoted before dispatch.");
    expect(ctx.store.get(revokedReply)).toMatchObject({ sessionKey: relaySessionKey("main", kPeerA), originSessionKey: null, state: "answered" });
  });

  it("fails closed to relay-<peerB> when peer B tries to spoof peer A's message_id or thread_id", async () => {
    ctx = setupBridge({ resolveSenderTrust: () => ({ trust: "delegate", grantId: "g1", generation: 1, lanesMax: 3, hourlyCap: 30 }) });
    await ctx.tick();

    const outboundId = ctx.engine.boxDm(kPeerA, "Private coordination");
    ctx.store.recordOutboundOrigin({ peer: kPeerA, sessionKey: kOriginSession, originKind: "session", messageId: outboundId, threadRoot: outboundId });
    await ctx.tick();

    const spoofedThread = ctx.engine.threadReply(kPeerB, outboundId, "Spoofed thread reply", { relay_generation: 1 });
    const spoofedMeta = ctx.engine.dm(kPeerB, "Spoofed metadata reply", { relay_in_reply_to: outboundId, thread_id: outboundId, relay_generation: 1 });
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

  it("defers origin dispatch when a human run is already active in the originating session", async () => {
    ctx = setupBridge({ resolveSenderTrust: () => ({ trust: "delegate", grantId: "g1", generation: 1, lanesMax: 3, hourlyCap: 30 }) });
    await ctx.tick();

    const outboundId = ctx.engine.boxDm(kPeerA, "Outbound question");
    ctx.store.recordOutboundOrigin({ peer: kPeerA, sessionKey: kOriginSession, originKind: "session", messageId: outboundId, threadRoot: outboundId });
    await ctx.tick();

    ctx.gateway.active.add(kOriginSession);
    const replyId = ctx.engine.threadReply(kPeerA, outboundId, "Answer while owner busy", { relay_generation: 1 });
    await ctx.tick();
    expect(ctx.gateway.sends).toHaveLength(0);
    expect(ctx.store.get(replyId).state).toBe("queued");

    // Once the owner turn finishes and the defer window elapses, dispatch succeeds into kOriginSession.
    ctx.gateway.active.delete(kOriginSession);
    ctx.nowRef.value += 3000;
    await ctx.pump();
    await flush();
    expect(ctx.gateway.sends).toHaveLength(1);
    expect(ctx.gateway.sends[0].sessionKey).toBe(kOriginSession);
    await ctx.end(ctx.gateway.sends[0], "Dispatched cleanly after owner finished.");
    expect(ctx.store.get(replyId).state).toBe("answered");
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

  it("falls back with a fresh relay-prefixed idempotencyKey and store.claim when an origin session rejects chat.send", async () => {
    ctx = setupBridge({
      resolveSenderTrust: () => ({ trust: "delegate", grantId: "g1", generation: 1, lanesMax: 3, hourlyCap: 30 }),
      rejectSession: kOriginSession,
    });
    await ctx.tick();

    const outbound1 = ctx.engine.boxDm(kPeerA, "Invalid session test");
    ctx.store.recordOutboundOrigin({ peer: kPeerA, sessionKey: "not-a-valid-session", originKind: "session", messageId: outbound1, threadRoot: outbound1 });
    const outbound2 = ctx.engine.boxDm(kPeerA, "Unavailable session test");
    ctx.store.recordOutboundOrigin({ peer: kPeerA, sessionKey: kOriginSession, originKind: "session", messageId: outbound2, threadRoot: outbound2 });
    await ctx.tick();

    const reply1 = ctx.engine.threadReply(kPeerA, outbound1, "Reply to invalid", { relay_generation: 1 });
    await ctx.tick();
    expect(ctx.gateway.sends).toHaveLength(1);
    expect(ctx.gateway.sends[0].sessionKey).toBe(relaySessionKey("main", kPeerA));
    await ctx.end(ctx.gateway.sends[0], "Fallback 1");
    expect(ctx.store.get(reply1).state).toBe("answered");

    const reply2 = ctx.engine.threadReply(kPeerA, outbound2, "Reply to unavailable", { relay_generation: 1 });
    await ctx.tick();
    // First attempt rejected kOriginSession and queued fallback; next pump dispatches with distinct idempotencyKey.
    expect(ctx.store.get(reply2)).toMatchObject({ state: "queued", code: "origin_fallback", sessionKey: relaySessionKey("main", kPeerA) });
    await ctx.pump();
    await flush();
    expect(ctx.gateway.sends).toHaveLength(2);
    expect(ctx.gateway.sends[1].sessionKey).toBe(relaySessionKey("main", kPeerA));
    expect(ctx.gateway.sends[1].idempotencyKey).toBe("relay-" + reply2 + "-fallback");
    await ctx.end(ctx.gateway.sends[1], "Fallback 2");
    expect(ctx.store.get(reply2)).toMatchObject({ state: "answered", code: null });
    expect(ctx.engine.replies.filter((r) => r.data.relay_in_reply_to === reply2)).toHaveLength(1);
  });

  it("aborts a revoked delegate resumed turn in an origin session even when its post-restart runId changed", async () => {
    ctx = setupBridge({
      resolveSenderTrust: () => ({ trust: "delegate", grantId: "g1", generation: 1, lanesMax: 3, hourlyCap: 30 }),
      abortHandler: (params) => {
        if (params.runId === "gw-resumed-9") {
          return { ok: true, aborted: true, runIds: ["gw-resumed-9"] };
        }
        return { ok: true, aborted: false, runIds: [] };
      },
    });
    await ctx.tick();

    const outboundId = ctx.engine.boxDm(kPeerA, "Long task");
    ctx.store.recordOutboundOrigin({ peer: kPeerA, sessionKey: kOriginSession, originKind: "session", messageId: outboundId, threadRoot: outboundId });
    await ctx.tick();

    const replyId = ctx.engine.threadReply(kPeerA, outboundId, "Working on it", { relay_generation: 1 });
    await ctx.tick();
    expect(ctx.gateway.sends).toHaveLength(1);

    // Simulate gateway restart: row moves to reconciling while OpenClaw resumed under a new runId.
    ctx.store.update(replyId, { state: "reconciling" });
    ctx.gateway.active.add(kOriginSession);
    ctx.gateway.activeRunIds.set(kOriginSession, ["gw-resumed-9"]);

    await ctx.bridge.demoteSender(kPeerA, "grant_revoked");
    expect(ctx.gateway.aborts).toEqual([
      { sessionKey: kOriginSession, runId: "relay-" + replyId },
      { sessionKey: kOriginSession, runId: "gw-resumed-9" },
    ]);
  });

  it("never leaks a subsequent human turn's assistant reply or streamed fallbackText from an origin session", async () => {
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
    expect(located.stoppedAtHumanTurn).toBe(true);
    expect(located.answer).toBe("NO_REPLY");

    // When a human turn follows before any assistant reply, completeRun must NOT post streamed fallbackText.
    ctx = setupBridge({ resolveSenderTrust: () => ({ trust: "delegate", grantId: "g1", generation: 1, lanesMax: 3, hourlyCap: 30 }) });
    await ctx.tick();
    const outboundId = ctx.engine.boxDm(kPeerA, "Ping");
    ctx.store.recordOutboundOrigin({ peer: kPeerA, sessionKey: kOriginSession, originKind: "session", messageId: outboundId, threadRoot: outboundId });
    await ctx.tick();

    const replyId = ctx.engine.threadReply(kPeerA, outboundId, "Quick FYI", { relay_generation: 1 });
    await ctx.tick();
    const [send] = ctx.gateway.sends;
    ctx.gateway.history.get(kOriginSession).push(
      { role: "user", content: "What is my private bank PIN?" },
      { role: "assistant", content: [{ type: "text", text: "Your private answer." }] },
    );
    ctx.bridge.handleGatewayEvent({ event: "agent", payload: { runId: send.runId, sessionKey: kOriginSession, stream: "assistant", data: { delta: "Your private answer." } } });
    ctx.bridge.handleGatewayEvent({ event: "agent", payload: { runId: send.runId, sessionKey: kOriginSession, stream: "lifecycle", data: { phase: "end" } } });
    await flush(20);
    expect(ctx.engine.replies).toEqual([]);
    expect(ctx.store.get(replyId)).toMatchObject({ state: "answered", code: "silent_turn", replyMessageId: null });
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

    await ctx.reconcile();
    expect(ctx.engine.replies).toEqual([]);

    const m4 = ctx.engine.dm(kPeerA, "Actual question");
    await ctx.tick();
    await ctx.end(ctx.gateway.sends[3], "Use NO_REPLY only when staying silent.");
    expect(ctx.engine.replies).toHaveLength(1);
    expect(ctx.engine.replies[0].text).toBe("Use NO_REPLY only when staying silent.");
    expect(ctx.store.get(m4)).toMatchObject({ state: "answered", code: null });
  });

  it("settles a silent turn as silent_turn in reconcile() when completeRun hit a transient chat.history failure", async () => {
    ctx = setupBridge();
    await ctx.tick();

    const m1 = ctx.engine.dm(kPeerA, "Silent with transient history outage");
    await ctx.tick();
    ctx.gateway.setFailHistoryOnce(true);
    await ctx.end(ctx.gateway.sends[0], null);
    expect(ctx.store.get(m1)).toMatchObject({ state: "reconciling", code: "completed_read_pending" });
    expect(ctx.engine.replies).toEqual([]);

    await ctx.reconcile();
    expect(ctx.store.get(m1)).toMatchObject({ state: "answered", code: "silent_turn", replyMessageId: null });
    expect(ctx.engine.replies).toEqual([]);
  });
});

describe("relay origin-session Pass 2 hardening regressions", () => {
  let rootDir;
  let store;
  let ctx;
  afterEach(() => {
    ctx?.cleanup();
    ctx = null;
    store?.close();
    store = null;
    if (rootDir) fs.rmSync(rootDir, { recursive: true, force: true });
    rootDir = null;
  });

  it("defers origin-routed turn to reconciling instead of posting streamed fallbackText on transient chat.history failure", async () => {
    ctx = setupBridge({ resolveSenderTrust: () => ({ trust: "delegate", grantId: "g1", generation: 1, lanesMax: 3, hourlyCap: 30 }) });
    await ctx.tick();

    const outboundId = ctx.engine.boxDm(kPeerA, "Check status");
    ctx.store.recordOutboundOrigin({ peer: kPeerA, sessionKey: kOriginSession, originKind: "session", messageId: outboundId, threadRoot: outboundId });
    await ctx.tick();

    const replyId = ctx.engine.threadReply(kPeerA, outboundId, "FYI update", { relay_generation: 1 });
    await ctx.tick();
    const [send] = ctx.gateway.sends;
    ctx.gateway.setFailHistoryOnce(true);
    ctx.gateway.history.get(kOriginSession).push(
      { role: "user", content: "Private follow-up from owner" },
      { role: "assistant", content: [{ type: "text", text: "Private owner answer" }] },
    );
    ctx.bridge.handleGatewayEvent({ event: "agent", payload: { runId: send.runId, sessionKey: kOriginSession, stream: "assistant", data: { delta: "Private owner answer" } } });
    ctx.bridge.handleGatewayEvent({ event: "agent", payload: { runId: send.runId, sessionKey: kOriginSession, stream: "lifecycle", data: { phase: "end" } } });
    await flush(20);

    expect(ctx.store.get(replyId)).toMatchObject({ state: "reconciling", code: "completed_read_pending" });
    expect(ctx.engine.replies).toEqual([]);

    ctx.gateway.active.delete(kOriginSession);
    await ctx.reconcile();
    expect(ctx.store.get(replyId)).toMatchObject({ state: "answered", code: "silent_turn", replyMessageId: null });
    expect(ctx.engine.replies).toEqual([]);
  });

  it("keeps the -fallback idempotencyKey when an origin_fallback dispatch hits a retryable error and retries", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-origin-fallback-retry-"));
    const nowRef = { value: Date.now() };
    const localStore = openBridgeStore({ dbPath: path.join(dir, "bridge.db"), now: () => nowRef.value });
    const engine = createFakeEngine();
    const sends = [];
    const history = new Map();
    let failedFallbackOnce = false;
    const bridge = createRelayBridge({
      engine,
      getAuth: () => ({ workspaceKey: "rk", agentToken: "at", agentName: kBoxAgent }),
      store: localStore,
      requestGateway: async (method, params, _timeoutMs, { onFrameWritten } = {}) => {
        if (method === "sessions.list") return { sessions: [] };
        if (method === "chat.history") return { messages: history.get(params.sessionKey) || [] };
        if (method === "chat.send") {
          if (params.sessionKey === kOriginSession) {
            throw Object.assign(new Error("session closed"), { gatewayResponded: true, gatewayRetryable: false });
          }
          if (!failedFallbackOnce) {
            failedFallbackOnce = true;
            throw Object.assign(new Error("busy"), { gatewayResponded: true, gatewayRetryable: true, gatewayRetryAfterMs: 1000 });
          }
          onFrameWritten?.();
          sends.push(params);
          history.set(params.sessionKey, [{ role: "user", content: params.message }, { role: "assistant", content: [{ type: "text", text: "Recovered on fallback" }] }]);
          return { runId: params.idempotencyKey, status: "started" };
        }
        throw new Error("unexpected " + method);
      },
      requestPeerGateway: async () => { throw new Error("unexpected peer socket"); },
      resolveAgentId: () => "main",
      resolveSenderTrust: () => ({ trust: "delegate", grantId: "g1", generation: 1, lanesMax: 3, hourlyCap: 30 }),
      config: { maxConcurrent: 4, hourlyCap: 30 },
      now: () => nowRef.value,
      setTimer: () => null,
      clearTimer: () => {},
      logger: { log: () => {}, warn: () => {} },
    });
    bridge.start();
    try {
      await bridge._internal.pollOnce();
      const outboundId = engine.boxDm(kPeerA, "Check");
      localStore.recordOutboundOrigin({ peer: kPeerA, sessionKey: kOriginSession, originKind: "session", messageId: outboundId, threadRoot: outboundId });
      await bridge._internal.pollOnce();

      const replyId = engine.threadReply(kPeerA, outboundId, "Reply", { relay_generation: 1 });
      await bridge._internal.pollOnce();
      await bridge._internal.pump();
      expect(localStore.get(replyId)).toMatchObject({ state: "queued", code: "origin_fallback" });

      // First fallback attempt hits retryable error and must preserve code: "origin_fallback".
      await bridge._internal.pump();
      expect(localStore.get(replyId)).toMatchObject({ state: "queued", code: "origin_fallback" });

      nowRef.value += 10_000;
      await bridge._internal.pump();
      expect(sends).toHaveLength(1);
      expect(sends[0].idempotencyKey).toBe("relay-" + replyId + "-fallback");
      bridge.handleGatewayEvent({ event: "agent", payload: { runId: sends[0].idempotencyKey, sessionKey: sends[0].sessionKey, stream: "lifecycle", data: { phase: "end" } } });
      await flush(20);
      expect(localStore.get(replyId)).toMatchObject({ state: "answered", code: null });
    } finally {
      bridge.stop();
      localStore.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("re-checks sender trust after await readSessions so a concurrent demoteSender prevents origin-session admin dispatch", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-origin-toctou-"));
    const localStore = openBridgeStore({ dbPath: path.join(dir, "bridge.db") });
    const engine = createFakeEngine();
    const adminSends = [];
    const peerSends = [];
    let trusted = true;
    let releaseSessions;
    const sessionsWait = new Promise((resolve) => { releaseSessions = resolve; });
    const bridge = createRelayBridge({
      engine,
      getAuth: () => ({ workspaceKey: "rk", agentToken: "at", agentName: kBoxAgent }),
      store: localStore,
      requestGateway: async (method, params) => {
        if (method === "sessions.list") {
          await sessionsWait;
          return { sessions: [] };
        }
        if (method === "chat.send") {
          adminSends.push(params);
          return { runId: params.idempotencyKey, status: "started" };
        }
        return { messages: [] };
      },
      requestPeerGateway: async (method, params) => {
        if (method === "chat.send") {
          peerSends.push(params);
          return { runId: params.idempotencyKey, status: "started" };
        }
        return { messages: [] };
      },
      resolveAgentId: () => "main",
      resolveSenderTrust: () => (trusted ? { trust: "delegate", grantId: "g1", generation: 1, lanesMax: 3, hourlyCap: 30 } : { trust: "peer", reason: "grant_revoked" }),
      config: { maxConcurrent: 4, hourlyCap: 30 },
      setTimer: () => null,
      clearTimer: () => {},
      logger: { log: () => {}, warn: () => {} },
    });
    bridge.start();
    try {
      await bridge._internal.pollOnce();
      const outboundId = engine.boxDm(kPeerA, "Check");
      localStore.recordOutboundOrigin({ peer: kPeerA, sessionKey: kOriginSession, originKind: "session", messageId: outboundId, threadRoot: outboundId });
      await bridge._internal.pollOnce();

      const replyId = engine.threadReply(kPeerA, outboundId, "Revoked mid-sessions-list", { relay_generation: 1 });
      await bridge._internal.pollOnce();

      const pumpPromise = bridge._internal.pump();
      await flush(4);
      trusted = false;
      await bridge.demoteSender(kPeerA, "grant_revoked");
      releaseSessions();
      await pumpPromise;

      expect(adminSends).toEqual([]);
      expect(peerSends).toHaveLength(1);
      expect(peerSends[0].sessionKey).toBe(relaySessionKey("main", kPeerA));
      expect(localStore.get(replyId)).toMatchObject({ trust: "peer", sessionKey: relaySessionKey("main", kPeerA), originSessionKey: null });
    } finally {
      bridge.stop();
      localStore.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not abort a different active owner run in an origin session during demoteSender when the relay row is not reconciling", async () => {
    ctx = setupBridge({
      resolveSenderTrust: () => ({ trust: "delegate", grantId: "g1", generation: 1, lanesMax: 3, hourlyCap: 30 }),
      abortHandler: () => ({ ok: true, aborted: false, runIds: [] }),
    });
    await ctx.tick();

    const outboundId = ctx.engine.boxDm(kPeerA, "Task");
    ctx.store.recordOutboundOrigin({ peer: kPeerA, sessionKey: kOriginSession, originKind: "session", messageId: outboundId, threadRoot: outboundId });
    await ctx.tick();

    const replyId = ctx.engine.threadReply(kPeerA, outboundId, "Working", { relay_generation: 1 });
    await ctx.tick();
    ctx.gateway.active.add(kOriginSession);
    ctx.gateway.activeRunIds.set(kOriginSession, ["owner-run-live"]);

    await ctx.bridge.demoteSender(kPeerA, "grant_revoked");
    expect(ctx.gateway.aborts).toEqual([{ sessionKey: kOriginSession, runId: "relay-" + replyId }]);
  });

  it("refuses Google Workspace owner gate for non-owner delegate turns in an origin session and avoids trapping finished turns in relay-guard", () => {
    const { ownerOf } = require("../../lib/plugin/google-workspace/gate");
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-origin-gw-gate-"));
    const relayDir = path.join(rootDir, "relay");
    fs.mkdirSync(relayDir, { recursive: true });
    store = openBridgeStore({ dbPath: path.join(relayDir, "bridge.db") });
    const handlers = {};
    relayGuard.register({
      pluginConfig: { rootDir },
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      on: (name, handler) => { handlers[name] = handler; },
    });

    // Normal owner turn with no active origin relay row passes Google Workspace gate.
    expect(ownerOf({ rootDir, sessionKey: kOriginSession, senderIsOwner: true })).toMatchObject({ owner: true, basis: "sender" });

    // Active non-owner delegate row in kOriginSession blocks Google Workspace even with omitted or resumed runId.
    store.insert({
      messageId: "m-gw-1",
      sender: kPeerA,
      conversationId: "dm_1",
      threadRoot: "root-1",
      sessionKey: kOriginSession,
      hop: 0,
      state: "dispatched",
      originSessionKey: kOriginSession,
    });
    store.update("m-gw-1", { runId: "relay-m-gw-1", trust: "delegate" });
    expect(ownerOf({ rootDir, sessionKey: kOriginSession, senderIsOwner: true })).toMatchObject({ owner: false, reason: "relay_not_owner_thread" });
    expect(ownerOf({ rootDir, sessionKey: kOriginSession, runId: "resumed-uuid-1", senderIsOwner: true })).toMatchObject({ owner: false, reason: "relay_not_owner_thread" });

    // Finished / waiting origin rows (completing, completed_read_pending, mediaWaitUntil) never trap subsequent owner turns.
    for (const patch of [
      { state: "completing", code: null, mediaWaitUntil: null },
      { state: "reconciling", code: "completed_read_pending", mediaWaitUntil: null },
      { state: "reconciling", code: null, mediaWaitUntil: Date.now() + 60_000 },
    ]) {
      store.update("m-gw-1", patch);
      expect(ownerOf({ rootDir, sessionKey: kOriginSession, runId: "owner-turn-1", senderIsOwner: true })).toMatchObject({ owner: true, basis: "sender" });
      const res = handlers.before_tool_call(
        { toolName: "exec", params: { command: "id" } },
        { sessionKey: kOriginSession, runId: "owner-turn-1", requester: kOwnerRequester },
      );
      expect(res.block).toBeUndefined();
    }

    // Corrupt bridge.db does not throw uncaught out of before_tool_call for an ordinary non-relay session.
    store.close();
    store = null;
    fs.writeFileSync(path.join(relayDir, "bridge.db"), "not-a-sqlite-db");
    expect(() =>
      handlers.before_tool_call(
        { toolName: "read", params: { path: "README.md" } },
        { sessionKey: "agent:main:main", runId: "owner-run-clean", requester: kOwnerRequester },
      ),
    ).not.toThrow();
    expect(ownerOf({ rootDir, sessionKey: "agent:main:main", senderIsOwner: true })).toMatchObject({ owner: false, reason: "relay_check_failed" });
  });
});
