const crypto = require("crypto");
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");
const {
  generateEd25519Keypair,
  generateX25519Keypair,
  encryptE2eeV1,
  openMailboxEventsStream,
  PeerMailboxError,
  signX25519KeyBinding,
  openPeerMailboxStateStore,
  createPeerMailboxClient,
  createPeerMailboxRuntime,
} = require("../../lib/server/relay/peer-mailbox");
const { createMailboxTestServer } = require("./helpers/relay-v2-mailbox-test-server");

const waitUntil = async (predicate, { timeoutMs = 4_000, intervalMs = 20 } = {}) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
};

describe("relay-v2-mailbox-1 peer-mailbox persistent runtime", () => {
  let tmpDir;
  let server;
  let openStores;
  let openRuntimes;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "alphaclaw-peer-mailbox-rt-"));
    server = null;
    openStores = [];
    openRuntimes = [];
  });

  afterEach(async () => {
    for (const rt of openRuntimes.splice(0)) {
      await rt.stop().catch(() => {});
    }
    for (const st of openStores.splice(0)) {
      try {
        st.close();
      } catch {
        // Already closed.
      }
    }
    if (server) {
      await server.stop().catch(() => {});
      server = null;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const setupTwoPeers = async ({ requireE2ee = false, heartbeatMs = 20_000, webhookDispatchDelayMs = 0 } = {}) => {
    const serverDb = path.join(tmpDir, "relay-v2.sqlite");
    server = createMailboxTestServer({ dbPath: serverDb, requireE2ee, heartbeatMs, webhookDispatchDelayMs });
    const { baseUrl, port } = await server.start(0);

    const peerAEd = generateEd25519Keypair();
    const peerAX = generateX25519Keypair();
    const peerBEd = generateEd25519Keypair();
    const peerBX = generateX25519Keypair();

    const grantA = server.createGrant({
      principalId: "peer-a",
      role: "peer",
      ed25519Pubkey: peerAEd.publicKeyB64url,
      x25519Pubkey: peerAX.publicKeyB64url,
    });
    const grantB = server.createGrant({
      principalId: "peer-b",
      role: "peer",
      ed25519Pubkey: peerBEd.publicKeyB64url,
      x25519Pubkey: peerBX.publicKeyB64url,
    });
    const routeAB = server.createRoute({ fromPrincipalId: "peer-a", toPrincipalId: "peer-b" });
    const routeBA = server.createRoute({ fromPrincipalId: "peer-b", toPrincipalId: "peer-a" });

    const storeAPath = path.join(tmpDir, "state-a", "mailbox.sqlite");
    const storeBPath = path.join(tmpDir, "state-b", "mailbox.sqlite");
    const storeA = openPeerMailboxStateStore({ dbPath: storeAPath });
    const storeB = openPeerMailboxStateStore({ dbPath: storeBPath });
    openStores.push(storeA, storeB);

    const peerAXKey = { x25519PrivateKey: peerAX.privateKeyObject };
    const peerBXKey = { x25519PrivateKey: peerBX.privateKeyObject };
    const clientA = createPeerMailboxClient({
      baseUrl,
      principalId: "peer-a",
      auth: { mode: "ed25519", grantId: grantA.grantId, privateKey: peerAEd.privateKeyObject },
      ...peerAXKey,
      requireE2ee,
      stateStore: storeA,
    });
    const clientB = createPeerMailboxClient({
      baseUrl,
      principalId: "peer-b",
      auth: { mode: "ed25519", grantId: grantB.grantId, privateKey: peerBEd.privateKeyObject },
      ...peerBXKey,
      requireE2ee,
      stateStore: storeB,
    });

    const bindA = signX25519KeyBinding({
      principalId: "peer-a",
      x25519Pubkey: peerAX.publicKeyB64url,
      ...{ ed25519PrivateKey: peerAEd.privateKeyObject },
    });
    const bindB = signX25519KeyBinding({
      principalId: "peer-b",
      x25519Pubkey: peerBX.publicKeyB64url,
      ...{ ed25519PrivateKey: peerBEd.privateKeyObject },
    });
    clientA.pinPeerWithKeyBinding({
      principalId: bindB.principal_id,
      ed25519Pubkey: bindB.ed25519_pubkey,
      x25519Pubkey: bindB.x25519_pubkey,
      signatureEd25519: bindB.signature_ed25519,
    });
    clientB.pinPeerWithKeyBinding({
      principalId: bindA.principal_id,
      ed25519Pubkey: bindA.ed25519_pubkey,
      x25519Pubkey: bindA.x25519_pubkey,
      signatureEd25519: bindA.signature_ed25519,
    });

    return {
      baseUrl,
      port,
      serverDb,
      peerAEd,
      peerAX,
      peerBEd,
      peerBX,
      grantA,
      grantB,
      routeAB,
      routeBA,
      storeA,
      storeB,
      storeAPath,
      storeBPath,
      clientA,
      clientB,
    };
  };

  it("recovers cleanly from crash before reply, crash before ack, and full server + client restart with 0 duplicates", async () => {
    const env = await setupTwoPeers({ requireE2ee: true });
    let handlerExecutions = 0;
    let crashMode = "before_reply";

    const makeFaultInjectingClient = (innerClient) => ({
      ...innerClient,
      reply: async (params) => {
        if (crashMode === "before_reply") {
          throw new Error("Simulated crash after handler commit before reply send");
        }
        return innerClient.reply(params);
      },
      ack: async (params) => {
        if (crashMode === "before_ack") {
          throw new Error("Simulated crash after reply send before ack");
        }
        return innerClient.ack(params);
      },
    });

    const makeRuntimeB = (storeB, clientB) => {
      const wrappedClientB = makeFaultInjectingClient(clientB);
      const rt = createPeerMailboxRuntime({
        client: wrappedClientB,
        stateStore: storeB,
        useSse: true,
        leaseMs: 1000,
        safetyPollMs: 0,
        onError: () => {},
        onMessage: async (msg) => {
          handlerExecutions += 1;
          return {
            reply: { text: `Reply to: ${msg.decryptedBody.text}` },
            effectId: `eff_${msg.message_id}`,
          };
        },
      });
      openRuntimes.push(rt);
      return rt;
    };

    // Send turn 1.
    const m1 = await env.clientA.send({
      toPrincipalId: "peer-b",
      logicalKey: "crash-turn-1",
      body: { text: "First question" },
    });

    // Runtime B runs handler, commits processed + reserved reply, then crashes BEFORE sending reply.
    const rtB1 = makeRuntimeB(env.storeB, env.clientB);
    await rtB1.drainOnce();
    expect(handlerExecutions).toBe(1);
    expect(server.getMessageRow(m1.message.message_id).status).toBe("leased");

    // Simulate process death + lease expiry + full Relay server restart reopening same SQLite DB.
    await rtB1.stop();
    env.storeB.close();
    server.expireAllLeases();
    const restartPort = env.port;
    await server.stop();

    server = createMailboxTestServer({ dbPath: env.serverDb, requireE2ee: true });
    await server.start(restartPort);

    // Reopen peer-b durable SQLite state & fresh client after restart.
    crashMode = "none";
    const storeB2 = openPeerMailboxStateStore({ dbPath: env.storeBPath });
    openStores.push(storeB2);
    const peerB2XKey = { x25519PrivateKey: env.peerBX.privateKeyObject };
    const clientB2 = createPeerMailboxClient({
      baseUrl: env.baseUrl,
      principalId: "peer-b",
      auth: { mode: "ed25519", grantId: env.grantB.grantId, privateKey: env.peerBEd.privateKeyObject },
      ...peerB2XKey,
      requireE2ee: true,
      peers: {
        "peer-a": {
          ed25519Pubkey: env.peerAEd.publicKeyB64url,
          x25519Pubkey: env.peerAX.publicKeyB64url,
        },
      },
      stateStore: storeB2,
    });
    const rtB2 = makeRuntimeB(storeB2, clientB2);
    await rtB2.drainOnce();

    // Handler MUST NOT have run a second time! Reply sent ONCE and message acked!
    expect(handlerExecutions).toBe(1);
    expect(server.getMessageRow(m1.message.message_id).status).toBe("acked");

    // Verify peer-a received exactly ONE decrypted reply in the same thread.
    const pollA1 = await env.clientA.poll({ afterSeq: 0 });
    expect(pollA1.messages).toHaveLength(1);
    expect(pollA1.messages[0].thread_id).toBe(m1.message.thread_id);
    expect(pollA1.messages[0].in_reply_to).toBe(m1.message.message_id);
    expect(pollA1.messages[0].decryptedBody).toEqual({ text: "Reply to: First question" });
    await env.clientA.ack({
      messageId: pollA1.messages[0].message_id,
      leaseId: pollA1.messages[0].lease_id,
    });

    // Now test crash AFTER reply send BEFORE ack on turn 2.
    crashMode = "before_ack";
    const m2 = await env.clientA.send({
      toPrincipalId: "peer-b",
      threadId: m1.message.thread_id,
      inReplyTo: pollA1.messages[0].message_id,
      logicalKey: "crash-turn-2",
      body: { text: "Second question" },
    });
    await rtB2.drainOnce();
    expect(handlerExecutions).toBe(2);
    expect(server.getMessageRow(m2.message.message_id).status).toBe("leased");

    // Lease expires, redelivery hits rtB2 -> skips handler AND skips duplicate reply, cleanly acks!
    crashMode = "none";
    server.expireAllLeases();
    await rtB2.drainOnce();
    expect(handlerExecutions).toBe(2);
    expect(server.getMessageRow(m2.message.message_id).status).toBe("acked");

    const pollA2 = await env.clientA.poll({ afterSeq: 1 });
    expect(pollA2.messages).toHaveLength(1);
    expect(pollA2.messages[0].decryptedBody).toEqual({ text: "Reply to: Second question" });
  });

  it("keeps inbound runtime alive when an outbound reply gets 403 relay_mailbox_route_forbidden", async () => {
    const env = await setupTwoPeers({ requireE2ee: false });
    // Revoke ONLY outbound route B->A; inbound route A->B remains active!
    server.revokeRoute(env.routeBA.routeId);

    const received = [];
    const replyErrors = [];
    const rtB = createPeerMailboxRuntime({
      client: env.clientB,
      stateStore: env.storeB,
      useSse: true,
      safetyPollMs: 0,
      onError: (err, meta) => replyErrors.push({ err, meta }),
      onMessage: async (msg) => {
        received.push(msg.decryptedBody.text);
        return { reply: { text: `Reply to ${msg.decryptedBody.text}` } };
      },
    });
    openRuntimes.push(rtB);
    await rtB.start({ waitForSseOpen: true });

    await env.clientA.send({ toPrincipalId: "peer-b", body: { text: "msg-1" } });
    await waitUntil(() => received.length === 1 && replyErrors.length === 1);
    expect(replyErrors[0].err.status).toBe(403);
    expect(replyErrors[0].meta.stage).toBe("reply");
    // Runtime MUST NOT falsely mark itself revoked because inbound route A->B is still active!
    expect(rtB.isRevoked()).toBe(false);
    expect(rtB.isRunning()).toBe(true);

    // Second inbound message on A->B is still delivered cleanly!
    await env.clientA.send({ toPrincipalId: "peer-b", body: { text: "msg-2" } });
    await waitUntil(() => received.length === 2);
    expect(received).toEqual(["msg-1", "msg-2"]);
    expect(rtB.isRevoked()).toBe(false);
  });


  it("isolates per-message errors, avoids unhandledRejections, recovers unpinned E2EE, enforces store parity, and handles SSE/HTTP boundary failures", async () => {
    const env = await setupTwoPeers({ requireE2ee: true });

    // 1) createPeerMailboxRuntime rejects mismatched client/runtime stateStore.
    const otherStore = openPeerMailboxStateStore({ dbPath: ":memory:" });
    openStores.push(otherStore);
    expect(() =>
      createPeerMailboxRuntime({
        client: env.clientB,
        stateStore: otherStore,
        onMessage: async () => ({}),
      }),
    ).toThrow(/same stateStore/);

    // 2) Per-message exception does not deadlock healthy msg #2 in the same batch, and omitted onError causes 0 unhandledRejections.
    let unhandledCount = 0;
    const onUnhandled = () => {
      unhandledCount += 1;
    };
    process.on("unhandledRejection", onUnhandled);
    const seen = [];
    const rtSafe = createPeerMailboxRuntime({
      client: env.clientB,
      stateStore: env.storeB,
      useSse: true,
      safetyPollMs: 0,
      maxMetricsRecords: 1,
      onMessage: async (msg) => {
        if (msg.decryptedBody.text === "boom") {
          throw new Error("handler boom");
        }
        seen.push(msg.decryptedBody.text);
        return {};
      },
    });
    openRuntimes.push(rtSafe);
    await rtSafe.start({ waitForSseOpen: true });
    await env.clientA.send({ toPrincipalId: "peer-b", body: { text: "boom" } });
    await env.clientA.send({ toPrincipalId: "peer-b", body: { text: "healthy-1" } });
    await env.clientA.send({ toPrincipalId: "peer-b", body: { text: "healthy-2" } });
    await waitUntil(() => seen.length === 2);
    expect(seen).toEqual(["healthy-1", "healthy-2"]);
    // Bounded metrics.records ring buffer respected (maxMetricsRecords: 1).
    expect(rtSafe.getMetrics().records).toHaveLength(1);
    await rtSafe.stop();
    process.off("unhandledRejection", onUnhandled);
    expect(unhandledCount).toBe(0);

    // 3) Transient e2ee_sender_unpinned does NOT trap message in skip_rejected: pinning key lets redelivery succeed.
    const unpinnedStore = openPeerMailboxStateStore({ dbPath: ":memory:" });
    openStores.push(unpinnedStore);
    const unpinnedX = { x25519PrivateKey: env.peerBX.privateKeyObject };
    const unpinnedClientB = createPeerMailboxClient({
      baseUrl: env.baseUrl,
      principalId: "peer-b",
      auth: { mode: "ed25519", grantId: env.grantB.grantId, privateKey: env.peerBEd.privateKeyObject },
      ...unpinnedX,
      requireE2ee: true,
      stateStore: unpinnedStore,
    });
    const deliveredAfterPin = [];
    const rtUnpinned = createPeerMailboxRuntime({
      client: unpinnedClientB,
      stateStore: unpinnedStore,
      useSse: false,
      leaseMs: 1000,
      safetyPollMs: 0,
      onError: () => {},
      onMessage: async (msg) => {
        deliveredAfterPin.push(msg.decryptedBody.text);
        return {};
      },
    });
    openRuntimes.push(rtUnpinned);
    await env.clientA.send({ toPrincipalId: "peer-b", body: { text: "wait-for-pin" } });
    await rtUnpinned.drainOnce();
    expect(deliveredAfterPin).toHaveLength(0);
    unpinnedClientB.pinPeer("peer-a", {
      ed25519Pubkey: env.peerAEd.publicKeyB64url,
      x25519Pubkey: env.peerAX.publicKeyB64url,
    });
    server.expireAllLeases();
    await rtUnpinned.drainOnce();
    expect(deliveredAfterPin).toContain("wait-for-pin");

    // 4) Outbound reply HTTP 403 grant_revoked triggers handleRevocation immediately.
    const revStore = openPeerMailboxStateStore({ dbPath: ":memory:" });
    openStores.push(revStore);
    const revX = { x25519PrivateKey: env.peerBX.privateKeyObject };
    const revClientBase = createPeerMailboxClient({
      baseUrl: env.baseUrl,
      principalId: "peer-b",
      auth: { mode: "ed25519", grantId: env.grantB.grantId, privateKey: env.peerBEd.privateKeyObject },
      ...revX,
      requireE2ee: true,
      peers: {
        "peer-a": {
          ed25519Pubkey: env.peerAEd.publicKeyB64url,
          x25519Pubkey: env.peerAX.publicKeyB64url,
        },
      },
      stateStore: revStore,
    });
    const revClient = {
      ...revClientBase,
      reply: async () => {
        throw new PeerMailboxError("grant_revoked", "Grant revoked", { status: 403 });
      },
    };
    const rtRev = createPeerMailboxRuntime({
      client: revClient,
      stateStore: revStore,
      useSse: false,
      safetyPollMs: 0,
      onMessage: async () => ({ reply: { text: "reply-blocked" } }),
    });
    openRuntimes.push(rtRev);
    await env.clientA.send({ toPrincipalId: "peer-b", body: { text: "trigger-grant-revoke" } });
    await rtRev.drainOnce();
    expect(rtRev.isRevoked()).toBe(true);

    // 5) Bad-proxy HTTP 200 HTML (non-JSON & non-text/event-stream) fails cleanly, pre-connect SSE abort rejects ready, and failed start() resets isRunning().
    const badProxy = http.createServer((req, res) => {
      if (req.url.startsWith("/slow")) {
        // Hold open until client aborts.
        return;
      }
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<html><body>WAF interstitial</body></html>");
    });
    await new Promise((resolve) => badProxy.listen(0, "127.0.0.1", resolve));
    const badPort = badProxy.address().port;
    const badBase = `http://127.0.0.1:${badPort}`;
    try {
      const proxyStore = openPeerMailboxStateStore({ dbPath: ":memory:" });
      openStores.push(proxyStore);
      const proxyClient = createPeerMailboxClient({
        baseUrl: badBase,
        principalId: "peer-a",
        auth: { mode: "bearer", bearerToken: "test-bearer" },
        requireE2ee: false,
        stateStore: proxyStore,
      });
      // Non-JSON 200 HTML must reject with retryable invalid_response and MUST NOT mark outbound 'sent'.
      await expect(
        proxyClient.send({ toPrincipalId: "peer-b", logicalKey: "waf-1", body: { text: "hi" } }),
      ).rejects.toMatchObject({ code: "invalid_response", retryable: true });
      expect(proxyStore.getOutboundByLogicalKey("waf-1").status).toBe("pending");

      // SSE 200 text/html rejects ready instead of looping onOpen; runtime.start resets isRunning().
      const rtBad = createPeerMailboxRuntime({
        client: proxyClient,
        stateStore: proxyStore,
        useSse: true,
        safetyPollMs: 0,
        onError: () => {},
        onMessage: async () => ({}),
      });
      await expect(rtBad.start({ waitForSseOpen: true })).rejects.toMatchObject({ code: "invalid_response" });
      expect(rtBad.isRunning()).toBe(false);

      // Pre-connect SSE abort rejects stream.ready instead of hanging forever.
      const ac = new AbortController();
      const slowStream = openMailboxEventsStream({
        baseUrl: badBase,
        auth: { mode: "bearer", bearerToken: "test-bearer" },
        signal: ac.signal,
        connectTimeoutMs: 5_000,
      });
      ac.abort();
      await expect(slowStream.ready).rejects.toMatchObject({ code: "aborted" });
    } finally {
      await new Promise((resolve) => badProxy.close(resolve));
    }
  });

  it("recovers no-reply messages after transient ack failure and covers with_reply, abort, permanent send, and transient reply state-matrix cells", async () => {
    const env = await setupTwoPeers({ requireE2ee: false });

    // Defect #1: no_reply crash-before-ack MUST NOT wedge in missing_reply_reservation.
    let noReplyExecutions = 0;
    let failAckOnce = true;
    const noReplyErrors = [];
    const ackFailingClientB = {
      ...env.clientB,
      ack: async (params) => {
        if (failAckOnce) {
          failAckOnce = false;
          throw new PeerMailboxError("service_unavailable", "Transient ack 503", { status: 503, retryable: true });
        }
        return env.clientB.ack(params);
      },
    };
    const rtNoReply = createPeerMailboxRuntime({
      client: ackFailingClientB,
      stateStore: env.storeB,
      useSse: false,
      leaseMs: 1000,
      safetyPollMs: 0,
      onError: (err, meta) => noReplyErrors.push({ err, meta }),
      onMessage: async () => {
        noReplyExecutions += 1;
        return {};
      },
    });
    openRuntimes.push(rtNoReply);
    const mNoReply = await env.clientA.send({ toPrincipalId: "peer-b", body: { text: "no-reply-msg" } });
    await rtNoReply.drainOnce();
    expect(noReplyExecutions).toBe(1);
    expect(env.storeB.getInbound(mNoReply.message.message_id).state).toBe("processed");
    expect(env.storeB.getInbound(mNoReply.message.message_id).reply_logical_key).toBeNull();
    expect(server.getMessageRow(mNoReply.message.message_id).status).toBe("leased");

    server.expireAllLeases();
    await rtNoReply.drainOnce();
    expect(noReplyExecutions).toBe(1);
    expect(noReplyErrors.some((e) => e.err?.code === "missing_reply_reservation")).toBe(false);
    expect(env.storeB.getInbound(mNoReply.message.message_id).state).toBe("acked");
    expect(server.getMessageRow(mNoReply.message.message_id).status).toBe("acked");
    expect(env.storeB.getHighestAckedSeq()).toBeGreaterThanOrEqual(mNoReply.message.seq);

    // State-matrix cell: with_reply x first_delivery happy path.
    const rtWithReply = createPeerMailboxRuntime({
      client: env.clientB,
      stateStore: env.storeB,
      useSse: false,
      safetyPollMs: 0,
      onMessage: async (msg) => ({ reply: { text: `ack:${msg.decryptedBody.text}` } }),
    });
    openRuntimes.push(rtWithReply);
    const mHappy = await env.clientA.send({ toPrincipalId: "peer-b", body: { text: "happy-reply" } });
    await rtWithReply.drainOnce();
    const happyIn = env.storeB.getInbound(mHappy.message.message_id);
    const happyOut = env.storeB.getOutboundByLogicalKey(`auto-reply:${mHappy.message.message_id}`);
    expect(happyIn.state).toBe("acked");
    expect(happyIn.reply_logical_key).toBe(`auto-reply:${mHappy.message.message_id}`);
    expect(happyIn.reply_idempotency_key).toBe(happyOut.idempotency_key);
    expect(happyOut.status).toBe("sent");
    expect(server.getMessageRow(mHappy.message.message_id).status).toBe("acked");

    // Defect #2a: aborted send keeps outbound reservation 'pending' (not permanently 'failed').
    const ac = new AbortController();
    ac.abort();
    await expect(
      env.clientA.send({
        toPrincipalId: "peer-b",
        logicalKey: "abort-send-1",
        body: { text: "aborted" },
        signal: ac.signal,
      }),
    ).rejects.toMatchObject({ code: "aborted" });
    expect(env.storeA.getOutboundByLogicalKey("abort-send-1")).toMatchObject({
      status: "pending",
      error_code: "aborted",
    });

    // State-matrix cell: send x permanent_fail (413 with logicalKey -> status 'failed').
    await expect(
      env.clientA.send({
        toPrincipalId: "peer-b",
        logicalKey: "big-fail-1",
        body: { blob: "x".repeat(270_000) },
      }),
    ).rejects.toMatchObject({ code: "payload_too_large", status: 413 });
    expect(env.storeA.getOutboundByLogicalKey("big-fail-1")).toMatchObject({
      status: "failed",
      error_code: "payload_too_large",
    });

    // State-matrix cell: reply x transient_fail (HTTP 503 -> status stays 'pending', resendReservedOutbound transitions to 'sent').
    let failReply503Once = true;
    const flaky503 = http.createServer((req, res) => {
      let body = "";
      req.on("data", (c) => { body += c; });
      req.on("end", () => {
        if (failReply503Once) {
          failReply503Once = false;
          res.writeHead(503, { "content-type": "application/json" });
          res.end(JSON.stringify({ code: "service_unavailable", message: "try again" }));
          return;
        }
        const parsed = JSON.parse(body || "{}");
        res.writeHead(201, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            deduplicated: false,
            message: {
              message_id: parsed.message_id || "mmsg_recovered503",
              thread_id: parsed.thread_id,
              in_reply_to: parsed.in_reply_to,
              from_principal_id: "peer-b",
              to_principal_id: parsed.to_principal_id || "peer-a",
              seq: 1,
              content_mode: parsed.content_mode,
              created_at: new Date().toISOString(),
            },
          }),
        );
      });
    });
    await new Promise((resolve) => flaky503.listen(0, "127.0.0.1", resolve));
    try {
      const transientStore = openPeerMailboxStateStore({ dbPath: ":memory:" });
      openStores.push(transientStore);
      const transientClient = createPeerMailboxClient({
        baseUrl: `http://127.0.0.1:${flaky503.address().port}`,
        principalId: "peer-b",
        auth: { mode: "bearer", bearerToken: "tok" },
        requireE2ee: false,
        stateStore: transientStore,
      });
      await expect(
        transientClient.reply({
          threadId: "mth_transient_1",
          inReplyTo: "mmsg_orig_0001",
          toPrincipalId: "peer-a",
          logicalKey: "reply-503-1",
          body: { text: "retry me" },
        }),
      ).rejects.toMatchObject({ code: "service_unavailable", status: 503, retryable: true });
      expect(transientStore.getOutboundByLogicalKey("reply-503-1")).toMatchObject({
        status: "pending",
        error_code: "service_unavailable",
      });
      const recovered = await transientClient.resendReservedOutbound("reply-503-1");
      expect(recovered.httpStatus).toBe(201);
      expect(transientStore.getOutboundByLogicalKey("reply-503-1").status).toBe("sent");
    } finally {
      await new Promise((resolve) => flaky503.close(resolve));
    }
  });

  it("preserves outbound reply reservations across recoverable 401 auth errors and delivers on credential refresh", async () => {
    const env = await setupTwoPeers({ requireE2ee: false });
    let fail401Once = true;
    const flaky401ClientB = {
      ...env.clientB,
      reply: async (params) => {
        if (fail401Once) {
          fail401Once = false;
          const badAuthClient = createPeerMailboxClient({
            baseUrl: env.baseUrl,
            principalId: "peer-b",
            auth: { mode: "bearer", bearerToken: "expired-token" },
            requireE2ee: false,
            stateStore: env.storeB,
          });
          return badAuthClient.reply(params);
        }
        return env.clientB.reply(params);
      },
    };
    let handlerRuns = 0;
    const rt401 = createPeerMailboxRuntime({
      client: flaky401ClientB,
      stateStore: env.storeB,
      useSse: false,
      leaseMs: 1000,
      safetyPollMs: 0,
      onMessage: async (msg) => {
        handlerRuns += 1;
        return { reply: { text: `recovered:${msg.decryptedBody.text}` } };
      },
    });
    openRuntimes.push(rt401);
    const m401 = await env.clientA.send({ toPrincipalId: "peer-b", body: { text: "needs-reply" } });
    await rt401.drainOnce();
    expect(rt401.isRevoked()).toBe(true);
    expect(handlerRuns).toBe(1);
    expect(env.storeB.getOutboundByLogicalKey(`auto-reply:${m401.message.message_id}`).status).toBe("pending");
    expect(server.getMessageRow(m401.message.message_id).status).toBe("leased");

    // Restart with refreshed credentials on same stateStore -> reply delivers and inbound acks without re-running handler.
    server.expireAllLeases();
    const rt401Restarted = createPeerMailboxRuntime({
      client: env.clientB,
      stateStore: env.storeB,
      useSse: false,
      safetyPollMs: 0,
      onMessage: async () => {
        handlerRuns += 1;
        return { reply: { text: "must-not-rerun" } };
      },
    });
    openRuntimes.push(rt401Restarted);
    await rt401Restarted.drainOnce();
    expect(handlerRuns).toBe(1);
    expect(env.storeB.getOutboundByLogicalKey(`auto-reply:${m401.message.message_id}`).status).toBe("sent");
    expect(env.storeB.getInbound(m401.message.message_id).state).toBe("acked");
    const pollA = await env.clientA.poll({ afterSeq: 0 });
    expect(pollA.messages.map((m) => m.decryptedBody.text)).toContain("recovered:needs-reply");
  });

  it("isolates directional per-route 403 on fromPrincipalId-scoped runtimes without revoking active inbound routes", async () => {
    const env = await setupTwoPeers({ requireE2ee: false });
    server.revokeRoute(env.routeBA.routeId);
    const scopedReceived = [];
    const scopedErrors = [];
    const rtScoped = createPeerMailboxRuntime({
      client: env.clientB,
      stateStore: env.storeB,
      fromPrincipalId: "peer-a",
      useSse: false,
      safetyPollMs: 0,
      onError: (err, meta) => scopedErrors.push({ err, meta }),
      onMessage: async (msg) => {
        scopedReceived.push(msg.decryptedBody.text);
        return { reply: { text: `reply:${msg.decryptedBody.text}` } };
      },
    });
    openRuntimes.push(rtScoped);
    const m1 = await env.clientA.send({ toPrincipalId: "peer-b", body: { text: "scoped-1" } });
    await rtScoped.drainOnce();
    expect(rtScoped.isRevoked()).toBe(false);
    expect(env.storeB.getOutboundByLogicalKey(`auto-reply:${m1.message.message_id}`)).toMatchObject({
      status: "failed",
      error_code: "relay_mailbox_route_forbidden",
    });
    expect(env.storeB.getInbound(m1.message.message_id)).toMatchObject({
      state: "acked",
      error_code: "relay_mailbox_route_forbidden",
    });
    expect(server.getMessageRow(m1.message.message_id).status).toBe("acked");
    await env.clientA.send({ toPrincipalId: "peer-b", body: { text: "scoped-2" } });
    await rtScoped.drainOnce();
    expect(scopedReceived).toEqual(["scoped-1", "scoped-2"]);
    expect(rtScoped.isRevoked()).toBe(false);
    expect(scopedErrors.some((e) => e.meta?.stage === "reply" && e.err?.status === 403)).toBe(true);
  });

  it("isolates per-route 403 thrown inside onMessage on unscoped multi-peer runtimes", async () => {
    const env = await setupTwoPeers({ requireE2ee: false });
    const multiReceived = [];
    const multiErrors = [];
    const rtMulti = createPeerMailboxRuntime({
      client: env.clientB,
      stateStore: env.storeB,
      useSse: false,
      safetyPollMs: 0,
      onError: (err, meta) => multiErrors.push({ err, meta }),
      onMessage: async (msg, ctx) => {
        multiReceived.push(msg.decryptedBody.text);
        if (msg.decryptedBody.text === "fanout-fail") {
          await ctx.client.send({ toPrincipalId: "peer-unrouted", body: { text: "blocked" } });
        }
        return {};
      },
    });
    openRuntimes.push(rtMulti);
    await env.clientA.send({ toPrincipalId: "peer-b", body: { text: "fanout-fail" } });
    await env.clientA.send({ toPrincipalId: "peer-b", body: { text: "healthy-after-403" } });
    await rtMulti.drainOnce();
    expect(rtMulti.isRevoked()).toBe(false);
    expect(multiReceived).toEqual(["fanout-fail", "healthy-after-403"]);
    expect(multiErrors.some((e) => e.meta?.stage === "message" && e.err?.status === 403)).toBe(true);
  });

  it("retries client.ack() on skip_rejected redelivery when ackRejectedE2ee is true and suppresses duplicates when false", async () => {
    const env = await setupTwoPeers({ requireE2ee: true });
    const rawPoll = env.clientB.poll.bind(env.clientB);
    let failRejectAckOnce = true;
    let ackCalls = 0;
    const tamperedClientB = {
      ...env.clientB,
      poll: async (params) => {
        const res = await rawPoll({ ...params, autoDecrypt: false });
        return {
          ...res,
          messages: res.messages.map((m) => ({
            ...m,
            e2eeVerified: false,
            decryptedBody: null,
            decryptError: new PeerMailboxError("e2ee_decrypt_failed", "Tampered ciphertext"),
          })),
        };
      },
      ack: async (params) => {
        ackCalls += 1;
        if (failRejectAckOnce) {
          failRejectAckOnce = false;
          throw new PeerMailboxError("service_unavailable", "Transient ack failure", { status: 503, retryable: true });
        }
        return env.clientB.ack(params);
      },
    };
    let rejectedHandlerCalls = 0;
    const rtRejTrue = createPeerMailboxRuntime({
      client: tamperedClientB,
      stateStore: env.storeB,
      useSse: false,
      leaseMs: 1000,
      safetyPollMs: 0,
      ackRejectedE2ee: true,
      onError: () => {},
      onMessage: async () => {
        rejectedHandlerCalls += 1;
        return {};
      },
    });
    openRuntimes.push(rtRejTrue);
    const mTampered = await env.clientA.send({ toPrincipalId: "peer-b", body: { text: "tampered-ack" } });
    await rtRejTrue.drainOnce();
    expect(rejectedHandlerCalls).toBe(0);
    expect(ackCalls).toBe(1);
    expect(env.storeB.getInbound(mTampered.message.message_id).state).toBe("rejected");
    expect(server.getMessageRow(mTampered.message.message_id).status).toBe("leased");

    server.expireAllLeases();
    await rtRejTrue.drainOnce();
    expect(rejectedHandlerCalls).toBe(0);
    expect(ackCalls).toBe(2);
    expect(server.getMessageRow(mTampered.message.message_id).status).toBe("acked");

    // Also cover decrypt_permanent with ackRejectedE2ee: false (stays unacked, skip_rejected increments duplicatesSuppressed).
    const mNoAck = await env.clientA.send({ toPrincipalId: "peer-b", body: { text: "tampered-no-ack" } });
    const rtRejFalse = createPeerMailboxRuntime({
      client: tamperedClientB,
      stateStore: env.storeB,
      useSse: false,
      leaseMs: 1000,
      safetyPollMs: 0,
      ackRejectedE2ee: false,
      onError: () => {},
      onMessage: async () => {
        rejectedHandlerCalls += 1;
        return {};
      },
    });
    openRuntimes.push(rtRejFalse);
    await rtRejFalse.drainOnce();
    expect(env.storeB.getInbound(mNoAck.message.message_id).state).toBe("rejected");
    expect(server.getMessageRow(mNoAck.message.message_id).status).toBe("leased");
    server.expireAllLeases();
    await rtRejFalse.drainOnce();
    expect(rejectedHandlerCalls).toBe(0);
    expect(rtRejFalse.getMetrics().duplicatesSuppressed).toBe(1);
    expect(server.getMessageRow(mNoAck.message.message_id).status).toBe("leased");
  });

  it("enforces requireE2ee and valid content_mode in resendReservedOutbound with zero wire traffic", async () => {
    let wireHits = 0;
    const trapServer = http.createServer((req, res) => {
      wireHits += 1;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise((resolve) => trapServer.listen(0, "127.0.0.1", resolve));
    try {
      const trapBase = `http://127.0.0.1:${trapServer.address().port}`;
      const sharedStore = openPeerMailboxStateStore({ dbPath: ":memory:" });
      openStores.push(sharedStore);
      const ptClient = createPeerMailboxClient({
        baseUrl: trapBase,
        principalId: "peer-a",
        auth: { mode: "bearer", bearerToken: "tok" },
        requireE2ee: false,
        stateStore: sharedStore,
      });
      ptClient.prepareOutboundEnvelope({
        op: "send",
        toPrincipalId: "peer-b",
        logicalKey: "legacy-pt-1",
        contentMode: "plaintext",
        body: { secret: "must-not-leak" },
      });
      const strictClient = createPeerMailboxClient({
        baseUrl: trapBase,
        principalId: "peer-a",
        auth: { mode: "bearer", bearerToken: "tok" },
        requireE2ee: true,
        stateStore: sharedStore,
      });
      await expect(strictClient.resendReservedOutbound("legacy-pt-1")).rejects.toMatchObject({
        code: "relay_mailbox_e2ee_required",
        status: 403,
        notAdmitted: true,
      });
      expect(wireHits).toBe(0);
      expect(sharedStore.getOutboundByLogicalKey("legacy-pt-1")).toMatchObject({
        status: "failed",
        error_code: "relay_mailbox_e2ee_required",
      });

      sharedStore.reserveOutbound({
        logicalKey: "bad-mode-1",
        idempotencyKey: "ik_bad_mode_1",
        op: "send",
        toPrincipalId: "peer-b",
        contentMode: "corrupt_mode",
        intentHash: "a".repeat(64),
        requestHash: "b".repeat(64),
        wireBodyJson: JSON.stringify({ text: "x" }),
      });
      await expect(ptClient.resendReservedOutbound("bad-mode-1")).rejects.toMatchObject({
        code: "invalid_content_mode",
        status: 400,
        notAdmitted: true,
      });
      expect(wireHits).toBe(0);
    } finally {
      await new Promise((resolve) => trapServer.close(resolve));
    }
  });

  it("scales poll maxResponseBytes, adaptively shrinks pollLimit, treats 2xx response_too_large as retryable, bounds empty/has_more drains, and hardens SSE id/post-revoked frames", async () => {
    const bigMessages = Array.from({ length: 18 }, (_, i) => ({
      message_id: `mmsg_big_${String(i).padStart(8, "0")}`,
      seq: i + 1,
      thread_id: "mth_big_batch",
      from_principal_id: "peer-a",
      to_principal_id: "peer-b",
      content_mode: "plaintext",
      lease_id: `ml_${String(i + 1).padStart(32, "0")}`,
      body: { blob: "a".repeat(250_000) },
      created_at: new Date().toISOString(),
    }));
    const bigPayloadJson = JSON.stringify({ messages: bigMessages, has_more: false, highest_acked_seq: 0 });
    const huge200Reply = "x".repeat(4 * 1024 * 1024 + 8192);
    const shrinkLimitsSeen = [];
    const edgeServer = http.createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => { raw += c; });
      req.on("end", () => {
        if (req.url === "/relay/v2/mailbox/poll") {
          const parsed = JSON.parse(raw || "{}");
          shrinkLimitsSeen.push(parsed.limit);
          if (parsed.limit && parsed.limit <= 4) {
            const startIdx = parsed.after_seq || 0;
            const slice = bigMessages.slice(startIdx, Math.min(4, startIdx + parsed.limit));
            res.writeHead(200, { "content-type": "application/json" });
            res.end(
              JSON.stringify({
                messages: slice,
                has_more: startIdx + slice.length < 4,
                highest_acked_seq: startIdx,
              }),
            );
            return;
          }
          res.writeHead(200, { "content-type": "application/json" });
          res.end(bigPayloadJson);
          return;
        }
        if (req.url === "/relay/v2/mailbox/reply") {
          res.writeHead(200, { "content-type": "text/html" });
          res.end(huge200Reply);
          return;
        }
        if (req.url.startsWith("/relay/v2/mailbox/events")) {
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.write(
            `event: mailbox.message\nid: bad\x07id\ndata: {"seq":1}\n\n` +
            `event: revoked\ndata: {"reason":"route_revoked"}\n\n` +
            `event: mailbox.message\nid: 99\ndata: {"seq":99}\n\n`,
          );
          res.end();
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, acked_at: new Date().toISOString() }));
      });
    });
    await new Promise((resolve) => edgeServer.listen(0, "127.0.0.1", resolve));
    try {
      const edgeBase = `http://127.0.0.1:${edgeServer.address().port}`;
      const edgeStore = openPeerMailboxStateStore({ dbPath: ":memory:" });
      openStores.push(edgeStore);
      const edgeClient = createPeerMailboxClient({
        baseUrl: edgeBase,
        principalId: "peer-b",
        auth: { mode: "bearer", bearerToken: "tok" },
        requireE2ee: false,
        stateStore: edgeStore,
      });

      const pollBig = await edgeClient.poll({ afterSeq: 0 });
      expect(pollBig.messages).toHaveLength(18);

      const shrinkStore = openPeerMailboxStateStore({ dbPath: ":memory:" });
      openStores.push(shrinkStore);
      const tightClient = createPeerMailboxClient({
        baseUrl: edgeBase,
        principalId: "peer-b",
        auth: { mode: "bearer", bearerToken: "tok" },
        requireE2ee: false,
        maxResponseBytes: 600_000,
        stateStore: shrinkStore,
      });
      const shrinkSeen = [];
      const rtShrink = createPeerMailboxRuntime({
        client: tightClient,
        stateStore: shrinkStore,
        useSse: false,
        pollLimit: 4,
        safetyPollMs: 0,
        onError: () => {},
        onMessage: async (msg) => {
          shrinkSeen.push(msg.seq);
          return {};
        },
      });
      await rtShrink.drainOnce();
      expect(shrinkSeen).toEqual([1, 2, 3, 4]);
      expect(shrinkLimitsSeen).toContain(2);

      await expect(
        edgeClient.reply({
          threadId: "mth_big_batch",
          inReplyTo: "mmsg_big_00000000",
          toPrincipalId: "peer-a",
          logicalKey: "oversized-200-reply",
          body: { text: "reply" },
        }),
      ).rejects.toMatchObject({ code: "response_too_large", status: 200, retryable: true });
      expect(edgeStore.getOutboundByLogicalKey("oversized-200-reply")).toMatchObject({
        status: "pending",
        error_code: "response_too_large",
      });

      edgeStore.setLastEventId("9007199254740992");
      edgeStore.setLastEventId("9007199254740993");
      expect(edgeStore.getLastEventId()).toBe("9007199254740993");
      edgeStore.setLastEventId("bad\x07id");
      edgeStore.setLastEventId("non-numeric-override");
      expect(edgeStore.getLastEventId()).toBe("9007199254740993");

      const sseMessages = [];
      let sseRevoked = 0;
      const stream = openMailboxEventsStream({
        baseUrl: edgeBase,
        auth: { mode: "bearer", bearerToken: "tok" },
        lastEventId: "bad\x07header\r\nvalue",
        onMessage: (evt, meta) => sseMessages.push({ evt, meta }),
        onRevoked: () => { sseRevoked += 1; },
      });
      await stream.ready;
      await stream.closed;
      expect(sseRevoked).toBe(1);
      expect(sseMessages).toHaveLength(1);
      expect(sseMessages[0].evt.seq).toBe(1);
      expect(sseMessages[0].meta.id).toBeNull();
    } finally {
      await new Promise((resolve) => edgeServer.close(resolve));
    }

    const spinStore = openPeerMailboxStateStore({ dbPath: ":memory:" });
    openStores.push(spinStore);
    let emptyPollCount = 0;
    const spinClient = {
      stateStore: spinStore,
      requireE2ee: false,
      poll: async () => {
        emptyPollCount += 1;
        if (emptyPollCount > 5) throw new Error("Infinite spin detected");
        return { messages: [], has_more: true, highest_acked_seq: 0, _timing: { deliveryMs: 1 } };
      },
      ack: async () => ({ ok: true, acked_at: new Date().toISOString() }),
    };
    const rtSpin = createPeerMailboxRuntime({
      client: spinClient,
      stateStore: spinStore,
      useSse: false,
      safetyPollMs: 0,
      onMessage: async () => ({}),
    });
    await rtSpin.drainOnce();
    expect(emptyPollCount).toBe(1);

    let pagedPolls = 0;
    const pagedStore = openPeerMailboxStateStore({ dbPath: ":memory:" });
    openStores.push(pagedStore);
    const pagedClient = {
      stateStore: pagedStore,
      requireE2ee: false,
      poll: async ({ afterSeq }) => {
        pagedPolls += 1;
        const seq = afterSeq + 1;
        return {
          messages: [
            {
              message_id: `mmsg_page_${String(seq).padStart(8, "0")}`,
              seq,
              thread_id: "mth_paged",
              from_principal_id: "peer-a",
              to_principal_id: "peer-b",
              content_mode: "plaintext",
              lease_id: `ml_${String(seq).padStart(32, "0")}`,
              decryptedBody: { text: `p-${seq}` },
              created_at: new Date().toISOString(),
            },
          ],
          has_more: true,
          next_after_seq: seq,
          highest_acked_seq: seq - 1,
          _timing: { deliveryMs: 1 },
        };
      },
      ack: async () => ({ ok: true, acked_at: new Date().toISOString() }),
    };
    const rtPaged = createPeerMailboxRuntime({
      client: pagedClient,
      stateStore: pagedStore,
      useSse: false,
      safetyPollMs: 0,
      maxDrainIterations: 3,
      onMessage: async () => ({}),
    });
    await rtPaged.drainOnce();
    expect(pagedPolls).toBe(3);
  });

  it("caps poison onMessage retries via maxDeliveryAttempts and finalizes deterministic prepareOutboundEnvelope failures terminally", async () => {
    const env = await setupTwoPeers({ requireE2ee: false });
    let poisonRuns = 0;
    const deadLetters = [];
    const rtPoison = createPeerMailboxRuntime({
      client: env.clientB,
      stateStore: env.storeB,
      useSse: false,
      leaseMs: 1000,
      safetyPollMs: 0,
      maxDeliveryAttempts: 3,
      onError: (err, meta) => {
        if (meta?.stage === "dead_letter") deadLetters.push(err);
      },
      onMessage: async () => {
        poisonRuns += 1;
        throw new Error("deterministic handler crash");
      },
    });
    openRuntimes.push(rtPoison);
    const mPoison = await env.clientA.send({ toPrincipalId: "peer-b", body: { text: "poison" } });
    for (let attempt = 0; attempt < 5; attempt += 1) {
      server.expireAllLeases();
      await rtPoison.drainOnce();
    }
    expect(poisonRuns).toBe(3);
    expect(deadLetters).toHaveLength(1);
    expect(env.storeB.getInbound(mPoison.message.message_id)).toMatchObject({
      state: "rejected",
      error_code: "max_delivery_attempts_exceeded",
    });
    expect(server.getMessageRow(mPoison.message.message_id).status).toBe("acked");

    let badMetaRuns = 0;
    const prepErrors = [];
    const rtBadMeta = createPeerMailboxRuntime({
      client: env.clientB,
      stateStore: env.storeB,
      useSse: false,
      leaseMs: 1000,
      safetyPollMs: 0,
      onError: (err, meta) => prepErrors.push({ err, meta }),
      onMessage: async () => {
        badMetaRuns += 1;
        return { reply: { text: "bad-meta" }, metadata: { nested: { illegal: true } } };
      },
    });
    openRuntimes.push(rtBadMeta);
    const mBadMeta = await env.clientA.send({ toPrincipalId: "peer-b", body: { text: "trigger-bad-meta" } });
    await rtBadMeta.drainOnce();
    server.expireAllLeases();
    await rtBadMeta.drainOnce();
    expect(badMetaRuns).toBe(1);
    expect(prepErrors.some((e) => e.meta?.stage === "reply_prepare" && e.err?.code === "invalid_request")).toBe(true);
    expect(env.storeB.getInbound(mBadMeta.message.message_id)).toMatchObject({
      state: "acked",
      error_code: "invalid_request",
    });
    expect(server.getMessageRow(mBadMeta.message.message_id).status).toBe("acked");
  });

  it("Progress: holds shrunk pollLimit across lease expiry on real leasing servers instead of livelocking after response_too_large", async () => {
    const env = await setupTwoPeers({ requireE2ee: false });
    const sentIds = [];
    for (let i = 0; i < 4; i += 1) {
      const sent = await env.clientA.send({
        toPrincipalId: "peer-b",
        body: { idx: i, pad: "x".repeat(24_000) },
      });
      sentIds.push(sent.message.message_id);
    }

    // Tight maxResponseBytes fits 2 messages (~52 KiB) cleanly but rejects 4 messages (~100 KiB).
    const tightClientB = createPeerMailboxClient({
      baseUrl: env.baseUrl,
      principalId: "peer-b",
      auth: { mode: "ed25519", grantId: env.grantB.grantId, privateKey: env.peerBEd.privateKeyObject },
      requireE2ee: false,
      maxResponseBytes: 60_000,
      stateStore: env.storeB,
    });

    const received = [];
    const shrinkEvents = [];
    const rt = createPeerMailboxRuntime({
      client: tightClientB,
      stateStore: env.storeB,
      useSse: false,
      pollLimit: 4,
      leaseMs: 1_000,
      safetyPollMs: 0,
      onError: (err, meta) => {
        if (meta?.stage === "poll_shrink") shrinkEvents.push(meta.pollLimit);
      },
      onMessage: async (msg) => {
        received.push(msg.decryptedBody.idx);
        return {};
      },
    });
    openRuntimes.push(rt);

    // Round 1: poll(limit: 4) leases all 4 rows on the server, overflows maxResponseBytes, shrinks to 2,
    // and immediate retry poll(limit: 2) sees messages: [] because all 4 are still leased.
    await rt.drainOnce();
    expect(shrinkEvents).toEqual([2]);
    expect(received).toEqual([]);

    // Round 2 after lease expiry: shrunk limit (2) MUST remain held so 2 + 2 drain and ack cleanly.
    server.expireAllLeases();
    await rt.drainOnce();
    expect(received.sort((a, b) => a - b)).toEqual([0, 1, 2, 3]);
    for (const id of sentIds) {
      expect(server.getMessageRow(id).status).toBe("acked");
    }

    // Round 3 after queue has drained: one empty poll restores basePollLimit cleanly.
    await rt.drainOnce();
    expect(rt.getMetrics().messagesProcessed).toBe(4);
  });

  it("Recoverability: handles synchronous transport.request throw during SSE connect without TDZ error or rt.stop() deadlock", async () => {
    const unhandled = [];
    const onUnhandled = (err) => unhandled.push(err);
    process.on("unhandledRejection", onUnhandled);
    try {
      const store = openPeerMailboxStateStore({ dbPath: ":memory:" });
      openStores.push(store);
      const errors = [];
      const badTlsClient = createPeerMailboxClient({
        baseUrl: "https://127.0.0.1:1",
        principalId: "peer-b",
        auth: { mode: "bearer", bearerToken: "tok" },
        requireE2ee: false,
        tlsOptions: { ca: 12345 },
        stateStore: store,
      });

      const rtNonBlocking = createPeerMailboxRuntime({
        client: badTlsClient,
        stateStore: store,
        useSse: true,
        reconnectBaseMs: 60_000,
        safetyPollMs: 0,
        onError: (err, meta) => errors.push({ code: err?.code, stage: meta?.stage }),
        onMessage: async () => ({}),
      });
      openRuntimes.push(rtNonBlocking);

      // Must not throw TDZ ReferenceError when transport.request throws synchronously,
      // and onClose MUST run to completion (updating sseDisconnects and scheduling reconnect).
      await rtNonBlocking.start({ waitForSseOpen: false });
      expect(rtNonBlocking.isRunning()).toBe(true);
      expect(rtNonBlocking.getMetrics().sseDisconnects).toBe(1);

      // stop() MUST resolve promptly instead of deadlocking forever on an unsettled stream.
      const stopResult = await Promise.race([
        rtNonBlocking.stop().then(() => "stopped"),
        new Promise((resolve) => setTimeout(() => resolve("DEADLOCKED_IN_STOP"), 1_000)),
      ]);
      expect(stopResult).toBe("stopped");
      expect(rtNonBlocking.isRunning()).toBe(false);

      // waitForSseOpen: true must also reject cleanly, clean up timers, and allow stop().
      const rtBlocking = createPeerMailboxRuntime({
        client: badTlsClient,
        stateStore: store,
        useSse: true,
        reconnectBaseMs: 60_000,
        safetyPollMs: 0,
        onError: () => {},
        onMessage: async () => ({}),
      });
      openRuntimes.push(rtBlocking);
      await expect(rtBlocking.start({ waitForSseOpen: true })).rejects.toThrow();
      expect(rtBlocking.isRunning()).toBe(false);
      await rtBlocking.stop();

      // Full recovery + restart: attempt 1 throws synchronously in openEventsStream (via bad TLS),
      // reconnect attempt 2 connects to a real live server, receives an SSE message, stops, and restarts cleanly.
      const env = await setupTwoPeers({ requireE2ee: false });
      let openCalls = 0;
      const flakyClient = {
        ...env.clientB,
        stateStore: env.storeB,
        openEventsStream: (opts) => {
          openCalls += 1;
          if (openCalls === 1) {
            return badTlsClient.openEventsStream(opts);
          }
          return env.clientB.openEventsStream(opts);
        },
      };
      const recovered = [];
      const rtRecover = createPeerMailboxRuntime({
        client: flakyClient,
        stateStore: env.storeB,
        useSse: true,
        reconnectBaseMs: 25,
        reconnectMaxMs: 50,
        safetyPollMs: 0,
        onError: () => {},
        onMessage: async (msg) => {
          recovered.push(msg.decryptedBody.tag);
          return {};
        },
      });
      openRuntimes.push(rtRecover);
      await rtRecover.start({ waitForSseOpen: false });
      await waitUntil(() => rtRecover.getMetrics().sseConnects >= 1, { timeoutMs: 3_000 });
      await env.clientA.send({ toPrincipalId: "peer-b", body: { tag: "after-sync-throw-recover" } });
      await waitUntil(() => recovered.includes("after-sync-throw-recover"), { timeoutMs: 3_000 });
      await rtRecover.stop();
      expect(rtRecover.isRunning()).toBe(false);

      // Restart cleanly on the same runtime instance and process another message.
      await rtRecover.start({ waitForSseOpen: true });
      expect(rtRecover.isRunning()).toBe(true);
      await env.clientA.send({ toPrincipalId: "peer-b", body: { tag: "after-clean-restart" } });
      await waitUntil(() => recovered.includes("after-clean-restart"), { timeoutMs: 3_000 });
      await rtRecover.stop();

      await new Promise((r) => setTimeout(r, 30));
      expect(unhandled).toEqual([]);
      expect(errors.length).toBeGreaterThan(0);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("Message preservation: transient e2ee_sender_unpinned deferrals never consume maxDeliveryAttempts or dead-letter messages before key pinning", async () => {
    const env = await setupTwoPeers({ requireE2ee: true });
    // Remove peer-a's pinned key on peer-b so inbound e2ee_v1 messages defer with e2ee_sender_unpinned.
    const unpinnedStoreB = openPeerMailboxStateStore({
      dbPath: path.join(tmpDir, "unpinned-b", "mailbox.sqlite"),
    });
    openStores.push(unpinnedStoreB);
    const unpinnedClientB = createPeerMailboxClient({
      baseUrl: env.baseUrl,
      principalId: "peer-b",
      auth: { mode: "ed25519", grantId: env.grantB.grantId, privateKey: env.peerBEd.privateKeyObject },
      x25519PrivateKey: env.peerBX.privateKeyObject,
      requireE2ee: true,
      stateStore: unpinnedStoreB,
    });

    const delivered = [];
    const stages = [];
    const rt = createPeerMailboxRuntime({
      client: unpinnedClientB,
      stateStore: unpinnedStoreB,
      useSse: false,
      leaseMs: 1_000,
      safetyPollMs: 0,
      maxDeliveryAttempts: 3,
      ackPoisonMessages: true,
      onError: (err, meta) => stages.push({ stage: meta?.stage, code: err?.code }),
      onMessage: async (msg) => {
        delivered.push(msg.decryptedBody);
        return { reply: { ack: "preserved", echo: msg.decryptedBody.secret } };
      },
    });
    openRuntimes.push(rt);

    const sent = await env.clientA.send({
      toPrincipalId: "peer-b",
      contentMode: "e2ee_v1",
      body: { secret: "must-not-dead-letter" },
    });

    // Run 5 lease-expiry redelivery rounds (> maxDeliveryAttempts = 3) while peer-a is still unpinned.
    for (let round = 0; round < 5; round += 1) {
      server.expireAllLeases();
      await rt.drainOnce();
    }
    expect(delivered).toEqual([]);
    expect(stages.filter((s) => s.stage === "dead_letter")).toEqual([]);
    expect(stages.filter((s) => s.stage === "decrypt" && s.code === "e2ee_sender_unpinned")).toHaveLength(5);
    const deferredRow = unpinnedStoreB.getInbound(sent.message.message_id);
    expect(deferredRow.state).toBe("processing");
    expect(deferredRow.delivery_count).toBeGreaterThanOrEqual(5);
    expect(server.getMessageRow(sent.message.message_id).status).not.toBe("acked");

    // Now operator pins peer-a's key -> next lease expiry MUST decrypt, invoke onMessage, reply, and ack!
    const bindA = signX25519KeyBinding({
      principalId: "peer-a",
      x25519Pubkey: env.peerAX.publicKeyB64url,
      ed25519PrivateKey: env.peerAEd.privateKeyObject,
    });
    unpinnedClientB.pinPeerWithKeyBinding({
      principalId: bindA.principal_id,
      ed25519Pubkey: bindA.ed25519_pubkey,
      x25519Pubkey: bindA.x25519_pubkey,
      signatureEd25519: bindA.signature_ed25519,
    });

    server.expireAllLeases();
    await rt.drainOnce();
    expect(delivered).toEqual([{ secret: "must-not-dead-letter" }]);
    expect(deferredRow.handler_attempts).toBe(0);
    expect(unpinnedStoreB.getInbound(sent.message.message_id)).toMatchObject({
      state: "acked",
      handler_attempts: 1,
    });
    expect(server.getMessageRow(sent.message.message_id).status).toBe("acked");

    const replyPoll = await env.clientA.poll({ afterSeq: 0, autoDecrypt: true });
    expect(replyPoll.messages).toHaveLength(1);
    expect(replyPoll.messages[0].decryptedBody).toEqual({ ack: "preserved", echo: "must-not-dead-letter" });

    // Confirm real poison onMessage failures STILL dead-letter at maxDeliveryAttempts even when server omits delivery_count bumps.
    const poisonStore = openPeerMailboxStateStore({ dbPath: ":memory:" });
    openStores.push(poisonStore);
    let constantDeliveryCountPolls = 0;
    let constantPoisonRuns = 0;
    let constantAcked = false;
    const constantServerClient = {
      stateStore: poisonStore,
      requireE2ee: false,
      poll: async () => {
        if (constantAcked) return { messages: [], has_more: false, highest_acked_seq: 1, _timing: { deliveryMs: 1 } };
        constantDeliveryCountPolls += 1;
        return {
          messages: [
            {
              message_id: "mmsg_const_poison_01",
              seq: 1,
              thread_id: "mth_const_poison",
              from_principal_id: "peer-a",
              to_principal_id: "peer-b",
              content_mode: "plaintext",
              lease_id: `ml_const_${constantDeliveryCountPolls}`,
              delivery_count: 1,
              decryptedBody: { text: "boom" },
              created_at: new Date().toISOString(),
            },
          ],
          has_more: false,
          highest_acked_seq: 0,
          _timing: { deliveryMs: 1 },
        };
      },
      ack: async () => {
        constantAcked = true;
        return { ok: true, acked_at: new Date().toISOString() };
      },
    };
    const rtConstPoison = createPeerMailboxRuntime({
      client: constantServerClient,
      stateStore: poisonStore,
      useSse: false,
      safetyPollMs: 0,
      maxDeliveryAttempts: 3,
      ackPoisonMessages: true,
      onError: () => {},
      onMessage: async () => {
        constantPoisonRuns += 1;
        throw new Error("handler bug");
      },
    });
    for (let i = 0; i < 5; i += 1) {
      await rtConstPoison.drainOnce();
    }
    expect(constantPoisonRuns).toBe(3);
    expect(constantAcked).toBe(true);
    expect(poisonStore.getInbound("mmsg_const_poison_01")).toMatchObject({
      state: "rejected",
      error_code: "max_delivery_attempts_exceeded",
      handler_attempts: 3,
    });

    // Verify idempotent ALTER TABLE migration adds handler_attempts to pre-existing SQLite DBs.
    const { DatabaseSync } = require("node:sqlite");
    const legacyDbPath = path.join(tmpDir, "legacy-store", "mailbox.sqlite");
    fs.mkdirSync(path.dirname(legacyDbPath), { recursive: true });
    const legacyRaw = new DatabaseSync(legacyDbPath);
    legacyRaw.exec(`
      CREATE TABLE mailbox_inbound_ledger (
        message_id TEXT PRIMARY KEY,
        seq INTEGER NOT NULL,
        thread_id TEXT NOT NULL,
        in_reply_to TEXT,
        from_principal_id TEXT NOT NULL,
        to_principal_id TEXT NOT NULL,
        content_mode TEXT NOT NULL,
        state TEXT NOT NULL,
        first_lease_id TEXT,
        last_lease_id TEXT,
        delivery_count INTEGER NOT NULL DEFAULT 1,
        effect_id TEXT,
        reply_message_id TEXT,
        reply_idempotency_key TEXT,
        reply_logical_key TEXT,
        error_code TEXT,
        received_at TEXT NOT NULL,
        processed_at TEXT,
        acked_at TEXT,
        updated_at TEXT NOT NULL
      );
      INSERT INTO mailbox_inbound_ledger (
        message_id, seq, thread_id, from_principal_id, to_principal_id,
        content_mode, state, delivery_count, received_at, updated_at
      ) VALUES ('mmsg_legacy_1', 1, 'mth_1', 'peer-a', 'peer-b', 'e2ee_v1', 'processing', 4, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
    `);
    legacyRaw.close();
    const migratedStore = openPeerMailboxStateStore({ dbPath: legacyDbPath });
    openStores.push(migratedStore);
    expect(migratedStore.getInbound("mmsg_legacy_1").handler_attempts).toBe(0);
    expect(migratedStore.incrementInboundHandlerAttempts("mmsg_legacy_1")).toBe(1);
    expect(migratedStore.decrementInboundHandlerAttempts("mmsg_legacy_1")).toBe(0);
  });

  it("Progress (steady traffic + unclamped leaseMs): never starves oversized leased batches when small messages or mid-lease safety polls run", async () => {
    const env = await setupTwoPeers({ requireE2ee: false });
    const largeIds = [];
    for (let i = 0; i < 4; i += 1) {
      const sent = await env.clientA.send({
        toPrincipalId: "peer-b",
        body: { kind: "large", idx: i, pad: "z".repeat(24_000) },
      });
      largeIds.push(sent.message.message_id);
    }

    const tightClientB = createPeerMailboxClient({
      baseUrl: env.baseUrl,
      principalId: "peer-b",
      auth: { mode: "ed25519", grantId: env.grantB.grantId, privateKey: env.peerBEd.privateKeyObject },
      requireE2ee: false,
      maxResponseBytes: 60_000,
      stateStore: env.storeB,
    });

    const receivedLarge = [];
    const receivedSmall = [];
    const rt = createPeerMailboxRuntime({
      client: tightClientB,
      stateStore: env.storeB,
      useSse: true,
      pollLimit: 4,
      // Deliberately pass sub-minimum leaseMs (300ms < kMinLeaseMs 1000ms) to prove clamping matches client.poll.
      leaseMs: 300,
      safetyPollMs: 150,
      onError: () => {},
      onMessage: async (msg) => {
        if (msg.decryptedBody.kind === "large") receivedLarge.push(msg.decryptedBody.idx);
        else receivedSmall.push(msg.decryptedBody.idx);
        return {};
      },
    });
    openRuntimes.push(rt);
    await rt.start({ waitForSseOpen: true });

    // Steadily send small messages throughout the real 1000ms lease window so mid-lease drains observe traffic + empty polls.
    for (let s = 0; s < 5; s += 1) {
      await new Promise((r) => setTimeout(r, 250));
      await env.clientA.send({
        toPrincipalId: "peer-b",
        body: { kind: "small", idx: s },
      });
    }

    await waitUntil(() => receivedLarge.length === 4 && receivedSmall.length === 5, { timeoutMs: 4_000 });
    expect(receivedLarge.sort((a, b) => a - b)).toEqual([0, 1, 2, 3]);
    expect(receivedSmall.sort((a, b) => a - b)).toEqual([0, 1, 2, 3, 4]);
    for (const id of largeIds) {
      expect(server.getMessageRow(id).status).toBe("acked");
    }
    await rt.stop();
  });

  it("Multi-peer SSE route_revoked isolation: keeps remaining active inbound routes alive and revokes only when zero routes remain", async () => {
    const env = await setupTwoPeers({ requireE2ee: false });
    const peerCEd = generateEd25519Keypair();
    const peerCX = generateX25519Keypair();
    const grantC = server.createGrant({
      principalId: "peer-c",
      role: "peer",
      ed25519Pubkey: peerCEd.publicKeyB64url,
      x25519Pubkey: peerCX.publicKeyB64url,
    });
    const routeCB = server.createRoute({ fromPrincipalId: "peer-c", toPrincipalId: "peer-b" });
    const storeC = openPeerMailboxStateStore({ dbPath: ":memory:" });
    openStores.push(storeC);
    const clientC = createPeerMailboxClient({
      baseUrl: env.baseUrl,
      principalId: "peer-c",
      auth: { mode: "ed25519", grantId: grantC.grantId, privateKey: peerCEd.privateKeyObject },
      requireE2ee: false,
      stateStore: storeC,
    });

    const got = [];
    const routeRevokes = [];
    let terminalRevoke = null;
    const rtB = createPeerMailboxRuntime({
      client: env.clientB,
      stateStore: env.storeB,
      useSse: true,
      safetyPollMs: 0,
      onError: (err, meta) => {
        if (meta?.stage === "sse_route_revoked") routeRevokes.push(meta.payload);
      },
      onRevoked: (info) => {
        terminalRevoke = info;
      },
      onMessage: async (msg) => {
        got.push(`${msg.from_principal_id}:${msg.decryptedBody.text}`);
        return {};
      },
    });
    openRuntimes.push(rtB);
    await rtB.start({ waitForSseOpen: true });

    await env.clientA.send({ toPrincipalId: "peer-b", body: { text: "a1" } });
    await clientC.send({ toPrincipalId: "peer-b", body: { text: "c1" } });
    await waitUntil(() => got.includes("peer-a:a1") && got.includes("peer-c:c1"), { timeoutMs: 3_000 });

    // Revoke only route A -> B: unscoped runtime MUST stay running for peer-c!
    server.revokeRoute(env.routeAB.routeId);
    await waitUntil(() => routeRevokes.length === 1 && rtB.getMetrics().sseConnects >= 2, { timeoutMs: 3_000 });
    expect(rtB.isRevoked()).toBe(false);
    expect(rtB.isRunning()).toBe(true);
    expect(terminalRevoke).toBeNull();

    await clientC.send({ toPrincipalId: "peer-b", body: { text: "c2-after-a-revoked" } });
    await waitUntil(() => got.includes("peer-c:c2-after-a-revoked"), { timeoutMs: 3_000 });

    // Now revoke the LAST remaining inbound route C -> B: runtime MUST transition to terminal revoked!
    server.revokeRoute(routeCB.routeId);
    await waitUntil(() => rtB.isRevoked() && terminalRevoke !== null, { timeoutMs: 2_500 });
    expect(rtB.isRunning()).toBe(false);
    expect(terminalRevoke.reason).toBe("route_revoked");
  });

  it("Message preservation (outbound e2ee_recipient_unpinned): transient reply prepare deferral never consumes handler_attempts or dead-letters", async () => {
    const env = await setupTwoPeers({ requireE2ee: false });
    // Fresh peer-b store without peer-a's X25519 key pinned, but handler forces e2ee_v1 reply.
    const storeB2 = openPeerMailboxStateStore({ dbPath: ":memory:" });
    openStores.push(storeB2);
    const clientB2 = createPeerMailboxClient({
      baseUrl: env.baseUrl,
      principalId: "peer-b",
      auth: { mode: "ed25519", grantId: env.grantB.grantId, privateKey: env.peerBEd.privateKeyObject },
      x25519PrivateKey: env.peerBX.privateKeyObject,
      requireE2ee: false,
      stateStore: storeB2,
    });

    const deadLetters = [];
    const rt = createPeerMailboxRuntime({
      client: clientB2,
      stateStore: storeB2,
      useSse: false,
      leaseMs: 1_000,
      safetyPollMs: 0,
      maxDeliveryAttempts: 3,
      ackPoisonMessages: true,
      onError: (err, meta) => {
        if (meta?.stage === "dead_letter") deadLetters.push(err);
      },
      onMessage: async (msg) => ({
        contentMode: "e2ee_v1",
        reply: { ok: true, echo: msg.decryptedBody.text },
      }),
    });
    openRuntimes.push(rt);

    const sent = await env.clientA.send({
      toPrincipalId: "peer-b",
      contentMode: "plaintext",
      body: { text: "wait-for-recipient-pin" },
    });

    // 5 rounds (> maxDeliveryAttempts = 3) while peer-a's X25519 key is unpinned on peer-b.
    for (let i = 0; i < 5; i += 1) {
      server.expireAllLeases();
      await rt.drainOnce();
    }
    expect(deadLetters).toEqual([]);
    expect(storeB2.getInbound(sent.message.message_id)).toMatchObject({
      state: "processing",
      handler_attempts: 0,
    });
    expect(server.getMessageRow(sent.message.message_id).status).not.toBe("acked");

    // Pin peer-a's X25519 key -> next redelivery encrypts reply, sends, and acks cleanly!
    const bindA = signX25519KeyBinding({
      principalId: "peer-a",
      x25519Pubkey: env.peerAX.publicKeyB64url,
      ed25519PrivateKey: env.peerAEd.privateKeyObject,
    });
    clientB2.pinPeerWithKeyBinding({
      principalId: bindA.principal_id,
      ed25519Pubkey: bindA.ed25519_pubkey,
      x25519Pubkey: bindA.x25519_pubkey,
      signatureEd25519: bindA.signature_ed25519,
    });
    server.expireAllLeases();
    await rt.drainOnce();
    expect(storeB2.getInbound(sent.message.message_id)).toMatchObject({
      state: "acked",
      handler_attempts: 1,
    });
    const replyPoll = await env.clientA.poll({ afterSeq: 0, autoDecrypt: true });
    expect(replyPoll.messages).toHaveLength(1);
    expect(replyPoll.messages[0].decryptedBody).toEqual({ ok: true, echo: "wait-for-recipient-pin" });
  });

  it("Recoverability (generation fencing): rapid stop/start overlaps never duplicate or leak safety timers or tear down the newer run", async () => {
    const store = openPeerMailboxStateStore({ dbPath: ":memory:" });
    openStores.push(store);
    let pollCalls = 0;
    const fastClient = {
      stateStore: store,
      requireE2ee: false,
      poll: async () => {
        pollCalls += 1;
        return { messages: [], has_more: false, highest_acked_seq: 0, _timing: { deliveryMs: 1 } };
      },
      ack: async () => ({ ok: true, acked_at: new Date().toISOString() }),
    };

    const rt = createPeerMailboxRuntime({
      client: fastClient,
      stateStore: store,
      useSse: false,
      safetyPollMs: 40,
      onMessage: async () => ({}),
    });
    openRuntimes.push(rt);

    await rt.start();
    // Rapidly bounce stop/start across active safety-poll ticks.
    for (let i = 0; i < 6; i += 1) {
      await new Promise((r) => setTimeout(r, 45));
      await rt.stop();
      await rt.start();
    }
    expect(rt.isRunning()).toBe(true);
    const pollsBeforeWindow = pollCalls;
    await new Promise((r) => setTimeout(r, 175));
    const pollsInWindow = pollCalls - pollsBeforeWindow;
    // With a single 40ms safety timer, 175ms produces ~3-5 polls (never 2x duplicate timers).
    expect(pollsInWindow).toBeLessThanOrEqual(6);

    await rt.stop();
    const pollsAfterStop = pollCalls;
    await new Promise((r) => setTimeout(r, 120));
    expect(pollCalls).toBe(pollsAfterStop);
  });

  it("delivers falsy JSON e2ee_v1 replies (false, 0, empty string) without discarding them", async () => {
    const env = await setupTwoPeers({ requireE2ee: true });
    const responses = [false, 0, ""];
    let idx = 0;
    const rt = createPeerMailboxRuntime({
      client: env.clientB,
      stateStore: env.storeB,
      useSse: false,
      safetyPollMs: 0,
      onMessage: async () => ({ reply: responses[idx++] }),
    });
    openRuntimes.push(rt);

    for (let i = 0; i < responses.length; i += 1) {
      await env.clientA.send({
        toPrincipalId: "peer-b",
        contentMode: "e2ee_v1",
        body: { ask: i },
      });
    }
    await rt.drainOnce();

    const polled = await env.clientA.poll({ afterSeq: 0, autoDecrypt: true });
    expect(polled.messages.map((m) => m.decryptedBody)).toEqual([false, 0, ""]);
    expect(rt.getMetrics().repliesSent).toBe(3);
  });

  it("runs a fresh drain after overlapping stop()/start() while an aborted prior-generation drain is still settling", async () => {
    const env = await setupTwoPeers({ requireE2ee: false });
    let releaseFirstHandler;
    let notifyFirstStarted;
    const firstStarted = new Promise((r) => { notifyFirstStarted = r; });
    const firstGate = new Promise((r) => { releaseFirstHandler = r; });

    const seen = [];
    const rt = createPeerMailboxRuntime({
      client: env.clientB,
      stateStore: env.storeB,
      useSse: true,
      safetyPollMs: 0,
      onMessage: async (msg) => {
        seen.push(msg.decryptedBody.tag);
        if (msg.decryptedBody.tag === "first") {
          notifyFirstStarted();
          await firstGate;
        }
        return {};
      },
    });
    openRuntimes.push(rt);

    await rt.start({ waitForSseOpen: true });
    await env.clientA.send({ toPrincipalId: "peer-b", body: { tag: "first" } });
    await firstStarted;

    // Trigger stop() WITHOUT awaiting so gen-1 drainPromise is still settling inside onMessage,
    // immediately restart (gen-3) with safetyPollMs: 0, and send a second message.
    const stopPromise = rt.stop();
    await rt.start({ waitForSseOpen: true });
    await env.clientA.send({ toPrincipalId: "peer-b", body: { tag: "second-after-overlap" } });

    // Unblock gen-1 handler: gen-3's waiting drain MUST execute a fresh poll and deliver "second-after-overlap"!
    releaseFirstHandler();
    await stopPromise;

    await waitUntil(() => seen.includes("second-after-overlap"), { timeoutMs: 3_000 });
    expect(seen).toEqual(["first", "second-after-overlap"]);
    await rt.stop();
  });
});
