const crypto = require("crypto");
const { execFile } = require("child_process");
const { promisify } = require("util");
const execFileAsync = promisify(execFile);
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
  writePrivateKeyFile,
  openPeerMailboxStateStore,
  createPeerMailboxClient,
  createPeerMailboxRuntime,
  createMailboxWebhookVerifier,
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

describe("relay-v2-mailbox-1 peer-mailbox client, SSE, durable state & CLI", () => {
  let tmpDir;
  let server;
  let openStores;
  let openRuntimes;
  let openWebhookServers;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "alphaclaw-peer-mailbox-"));
    server = null;
    openStores = [];
    openRuntimes = [];
    openWebhookServers = [];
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
    for (const ws of openWebhookServers.splice(0)) {
      await new Promise((r) => ws.close(() => r()));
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

    // Pin keys using Section 4.7 signed key bindings.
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

  it("exercises all 6 endpoints with e2ee_v1, require_e2ee fail-closed, and 0600 file modes", async () => {
    const env = await setupTwoPeers({ requireE2ee: true, heartbeatMs: 80 });

    // Local SQLite state file must be mode 0600.
    const statA = fs.statSync(env.storeAPath);
    expect(statA.mode & 0o777).toBe(0o600);

    // 1. Plaintext send fails closed locally when client requireE2ee=true.
    await expect(
      env.clientA.send({
        toPrincipalId: "peer-b",
        contentMode: "plaintext",
        body: { text: "must not pass" },
      }),
    ).rejects.toMatchObject({ code: "relay_mailbox_e2ee_required", status: 403 });

    // 2. Probing server with plaintext returns 403 relay_mailbox_e2ee_required and writes 0 rows.
    const probeClientA = createPeerMailboxClient({
      baseUrl: env.baseUrl,
      principalId: "peer-a",
      auth: { mode: "ed25519", grantId: env.grantA.grantId, privateKey: env.peerAEd.privateKeyObject },
      requireE2ee: false,
    });
    await expect(
      probeClientA.send({
        toPrincipalId: "peer-b",
        contentMode: "plaintext",
        body: { text: "server must reject" },
      }),
    ).rejects.toMatchObject({ code: "relay_mailbox_e2ee_required", status: 403 });
    expect(server.getMessageCount()).toBe(0);

    // 3. Open SSE on peer-b and verify heartbeat + live mailbox.message notification.
    const sseEvents = [];
    let heartbeats = 0;
    const stream = env.clientB.openEventsStream({
      afterSeq: 0,
      onHeartbeat: () => {
        heartbeats += 1;
      },
      onMessage: (evt, meta) => {
        sseEvents.push({ evt, meta });
      },
    });
    await stream.ready;
    await waitUntil(() => heartbeats >= 1);

    // 4. Send e2ee_v1 message from peer-a -> peer-b with deterministic logicalKey.
    const sent = await env.clientA.send({
      toPrincipalId: "peer-b",
      logicalKey: "turn-1",
      body: { text: "Secret question from peer-a" },
      metadata: { trace_id: "t-001" },
    });
    expect(sent.httpStatus).toBe(201);
    expect(sent.deduplicated).toBe(false);
    expect(sent.message.content_mode).toBe("e2ee_v1");

    // Server SQLite stores ONLY ciphertext envelope, zero plaintext.
    const storedRow = server.getMessageRow(sent.message.message_id);
    expect(storedRow.body_json).not.toContain("Secret question from peer-a");
    expect(JSON.parse(storedRow.body_json).version).toBe("e2ee_v1");

    // Re-sending same logicalKey reuses exact sealed e2ee_v1 envelope -> 200 deduplicated: true.
    const dupSend = await env.clientA.send({
      toPrincipalId: "peer-b",
      logicalKey: "turn-1",
      body: { text: "Secret question from peer-a" },
      metadata: { trace_id: "t-001" },
    });
    expect(dupSend.httpStatus).toBe(200);
    expect(dupSend.deduplicated).toBe(true);
    expect(dupSend.reusedLocalReservation).toBe(true);
    expect(dupSend.message.message_id).toBe(sent.message.message_id);

    // SSE received the wake metadata frame.
    await waitUntil(() => sseEvents.length === 1);
    expect(sseEvents[0].evt.message_id).toBe(sent.message.message_id);
    expect(sseEvents[0].meta.id).toBe("1");
    stream.close();
    await stream.closed;

    // 5. Poll, decrypt, verify, reply, and ack.
    const polled = await env.clientB.poll({ afterSeq: 0, leaseMs: 15_000 });
    expect(polled.messages).toHaveLength(1);
    expect(polled.messages[0].e2eeVerified).toBe(true);
    expect(polled.messages[0].decryptedBody).toEqual({ text: "Secret question from peer-a" });

    const replyRes = await env.clientB.reply({
      threadId: sent.message.thread_id,
      inReplyTo: sent.message.message_id,
      toPrincipalId: "peer-a",
      logicalKey: "reply-1",
      body: { text: "Attributed e2ee answer from peer-b" },
    });
    expect(replyRes.httpStatus).toBe(201);
    expect(replyRes.message.thread_id).toBe(sent.message.thread_id);
    expect(replyRes.message.in_reply_to).toBe(sent.message.message_id);

    const ack1 = await env.clientB.ack({
      messageId: polled.messages[0].message_id,
      leaseId: polled.messages[0].lease_id,
    });
    expect(ack1.already_acked).toBe(false);

    // Duplicate ack with same lease_id returns 200 already_acked: true.
    const ack2 = await env.clientB.ack({
      messageId: polled.messages[0].message_id,
      leaseId: polled.messages[0].lease_id,
    });
    expect(ack2.already_acked).toBe(true);

    // Status endpoints (summary, message_id, thread_id).
    const inboxStatus = await env.clientB.status();
    expect(inboxStatus.acked_inbound_count).toBe(1);
    expect(inboxStatus.highest_acked_seq).toBe(1);
    const msgStatus = await env.clientA.status({ messageId: sent.message.message_id });
    expect(msgStatus.message.status).toBe("acked");
    const threadStatus = await env.clientA.status({ threadId: sent.message.thread_id });
    expect(threadStatus.messages).toHaveLength(2);

    // Long-poll wait_ms wakes immediately when a new message arrives.
    const longPollPromise = env.clientA.poll({ afterSeq: 1, waitMs: 5_000 });
    await new Promise((r) => setTimeout(r, 60));
    await env.clientB.send({
      toPrincipalId: "peer-a",
      threadId: sent.message.thread_id,
      inReplyTo: replyRes.message.message_id,
      body: { text: "Follow-up wake" },
    });
    const lp = await longPollPromise;
    expect(lp.messages).toHaveLength(1);
    expect(lp.messages[0].decryptedBody).toEqual({ text: "Follow-up wake" });
  });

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

  it("retries plaintext logicalKey sends with deterministic client IDs without 409 conflict", async () => {
    const env = await setupTwoPeers({ requireE2ee: false });
    const first = await env.clientA.send({
      toPrincipalId: "peer-b",
      logicalKey: "pt-retry-1",
      body: { text: "Plaintext idempotent send" },
    });
    expect(first.httpStatus).toBe(201);
    expect(first.deduplicated).toBe(false);

    const replay = await env.clientA.send({
      toPrincipalId: "peer-b",
      logicalKey: "pt-retry-1",
      body: { text: "Plaintext idempotent send" },
    });
    expect(replay.httpStatus).toBe(200);
    expect(replay.deduplicated).toBe(true);
    expect(replay.message.message_id).toBe(first.message.message_id);
  });

  it("enforces strict authority isolation, instant <=2s SSE revocation, and pre-send webhook drop", async () => {
    const env = await setupTwoPeers({ requireE2ee: false, webhookDispatchDelayMs: 120 });

    // 1. Peer grant receives 403 on /relay/v2/mcp, /relay/v2/sessions/:id/events, /relay/v2/worker/*
    const mcpProbe = await env.clientA.rawRequest({
      method: "POST",
      pathWithQuery: "/relay/v2/mcp",
      body: { jsonrpc: "2.0", id: 1, method: "tools/list" },
    });
    expect(mcpProbe.status).toBe(403);
    expect(mcpProbe.body.code).toBe("forbidden");

    const sessProbe = await env.clientA.rawRequest({
      method: "GET",
      pathWithQuery: "/relay/v2/sessions/sess_123/events",
    });
    expect(sessProbe.status).toBe(403);

    const workerProbe = await env.clientA.rawRequest({
      method: "POST",
      pathWithQuery: "/relay/v2/worker/pull",
      body: {},
    });
    expect(workerProbe.status).toBe(403);
    expect(workerProbe.body.code).toBe("worker_role_required");

    // 2. Non-peer grants (controller, worker) receive 403 peer_role_required on /relay/v2/mailbox/*
    const ctrlEd = generateEd25519Keypair();
    const ctrlGrant = server.createGrant({
      principalId: "ctrl-1",
      role: "controller",
      scopes: ["session:read"],
      ed25519Pubkey: ctrlEd.publicKeyB64url,
    });
    const ctrlClient = createPeerMailboxClient({
      baseUrl: env.baseUrl,
      principalId: "ctrl-1",
      auth: { mode: "ed25519", grantId: ctrlGrant.grantId, privateKey: ctrlEd.privateKeyObject },
    });
    const nonPeerProbe = await ctrlClient.rawRequest({
      method: "GET",
      pathWithQuery: "/relay/v2/mailbox/status",
    });
    expect(nonPeerProbe.status).toBe(403);
    expect(nonPeerProbe.body.code).toBe("peer_role_required");

    // 3. Unrelated peer-c receives 404 mailbox_not_found on peer-a/peer-b's thread & message.
    const msg = await env.clientA.send({
      toPrincipalId: "peer-b",
      body: { text: "Private peer-a to peer-b" },
    });
    const peerCEd = generateEd25519Keypair();
    const grantC = server.createGrant({
      principalId: "peer-c",
      role: "peer",
      ed25519Pubkey: peerCEd.publicKeyB64url,
    });
    const clientC = createPeerMailboxClient({
      baseUrl: env.baseUrl,
      principalId: "peer-c",
      auth: { mode: "ed25519", grantId: grantC.grantId, privateKey: peerCEd.privateKeyObject },
    });
    await expect(clientC.status({ threadId: msg.message.thread_id })).rejects.toMatchObject({
      status: 404,
      code: "mailbox_not_found",
    });
    await expect(clientC.status({ messageId: msg.message.message_id })).rejects.toMatchObject({
      status: 404,
      code: "mailbox_not_found",
    });

    // 4. Register Standard Webhook listener on peer-b and verify pre-send drop on route revocation.
    const receivedWebhooks = [];
    const whSecret = `whsec_${crypto.randomBytes(24).toString("base64")}`;
    const whVerifier = createMailboxWebhookVerifier({ secret: whSecret });
    const whServer = http.createServer((req, res) => {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const rawBody = Buffer.concat(chunks);
        whVerifier.verify({ headers: req.headers, rawBody });
        receivedWebhooks.push(JSON.parse(rawBody.toString("utf8")));
        res.writeHead(200);
        res.end("ok");
      });
    });
    openWebhookServers.push(whServer);
    await new Promise((r) => whServer.listen(0, "127.0.0.1", r));
    const whPort = whServer.address().port;
    server.createWebhook({
      grantId: env.grantB.grantId,
      principalId: "peer-b",
      url: `http://127.0.0.1:${whPort}/hook`,
      secret: whSecret,
    });

    // Open live SSE on peer-b.
    let revokedPayload = null;
    let revokeElapsedMs = null;
    const rtB = createPeerMailboxRuntime({
      client: env.clientB,
      stateStore: env.storeB,
      useSse: true,
      safetyPollMs: 0,
      onMessage: async () => ({}),
      onRevoked: (info) => {
        revokedPayload = info;
      },
    });
    openRuntimes.push(rtB);
    await rtB.start({ waitForSseOpen: true });

    // Queue a new message (webhook scheduled with 120ms delay), then immediately revoke route!
    await env.clientA.send({
      toPrincipalId: "peer-b",
      body: { text: "Queued right before revoke" },
    });
    const revokeStart = Date.now();
    server.revokeRoute(env.routeAB.routeId);

    await waitUntil(() => revokedPayload !== null, { timeoutMs: 2_000 });
    revokeElapsedMs = Date.now() - revokeStart;
    // gstack-timing-ok: <=2s SSE revocation SLA is a wire contract requirement
    expect(revokeElapsedMs).toBeLessThanOrEqual(2_000);
    expect(revokedPayload.reason).toBe("route_revoked");
    expect(rtB.isRevoked()).toBe(true);

    // gstack-timing-ok: waits past webhook delay to verify 0 HTTP bytes delivered post-revocation
    await new Promise((r) => setTimeout(r, 200));
    expect(receivedWebhooks).toHaveLength(0);
    const deliveries = server.getWebhookDeliveries();
    expect(deliveries.every((d) => d.status === "dlq" && d.last_error === "route_revoked")).toBe(true);

    // Subsequent send and poll are refused immediately.
    await expect(
      env.clientA.send({ toPrincipalId: "peer-b", body: { text: "After revoke" } }),
    ).rejects.toMatchObject({ status: 403, code: "relay_mailbox_route_forbidden" });
    await expect(env.clientB.poll({ afterSeq: 0 })).rejects.toMatchObject({
      status: 403,
      code: "relay_mailbox_route_forbidden",
    });

    // Grant revocation immediately returns 401 unauthorized.
    server.revokeGrant(env.grantA.grantId);
    await expect(env.clientA.status()).rejects.toMatchObject({ status: 401, code: "unauthorized" });
  });

  it("runs standalone scripts/peer-mailbox-client.mjs CLI commands end-to-end", async () => {
    const cliPath = path.resolve(__dirname, "../../scripts/peer-mailbox-client.mjs");
    const edKeyA = path.join(tmpDir, "cli-a.ed25519.pem");
    const xKeyA = path.join(tmpDir, "cli-a.x25519.pem");
    const edKeyB = path.join(tmpDir, "cli-b.ed25519.pem");
    const xKeyB = path.join(tmpDir, "cli-b.x25519.pem");

    const runCli = async (args) => {
      const { stdout } = await execFileAsync(process.execPath, [cliPath, ...args], { encoding: "utf8" });
      return JSON.parse(stdout);
    };

    const genEdA = await runCli(["keygen-ed25519", "--out-key-file", edKeyA]);
    const genXA = await runCli(["keygen-x25519", "--out-key-file", xKeyA]);
    const genEdB = await runCli(["keygen-ed25519", "--out-key-file", edKeyB]);
    const genXB = await runCli(["keygen-x25519", "--out-key-file", xKeyB]);
    expect(fs.statSync(edKeyA).mode & 0o777).toBe(0o600);

    const bindA = await runCli([
      "sign-keybind",
      "--principal",
      "peer-a",
      "--ed25519-key-file",
      edKeyA,
      "--x25519-pubkey",
      genXA.public_key_b64url,
    ]);
    const verifyA = await runCli([
      "verify-keybind",
      "--principal",
      "peer-a",
      "--ed25519-pubkey",
      bindA.binding.ed25519_pubkey,
      "--x25519-pubkey",
      bindA.binding.x25519_pubkey,
      "--signature",
      bindA.binding.signature_ed25519,
    ]);
    expect(verifyA.valid).toBe(true);

    server = createMailboxTestServer({ dbPath: path.join(tmpDir, "cli-relay.sqlite"), requireE2ee: true });
    const { baseUrl } = await server.start(0);
    const grantA = server.createGrant({
      principalId: "peer-a",
      role: "peer",
      ed25519Pubkey: genEdA.public_key_b64url,
      x25519Pubkey: genXA.public_key_b64url,
    });
    const grantB = server.createGrant({
      principalId: "peer-b",
      role: "peer",
      ed25519Pubkey: genEdB.public_key_b64url,
      x25519Pubkey: genXB.public_key_b64url,
    });
    server.createRoute({ fromPrincipalId: "peer-a", toPrincipalId: "peer-b", requireE2ee: true });
    server.createRoute({ fromPrincipalId: "peer-b", toPrincipalId: "peer-a", requireE2ee: true });

    const peersFile = path.join(tmpDir, "peers.json");
    writePrivateKeyFile(
      peersFile,
      JSON.stringify({
        "peer-a": { ed25519Pubkey: genEdA.public_key_b64url, x25519Pubkey: genXA.public_key_b64url },
        "peer-b": { ed25519Pubkey: genEdB.public_key_b64url, x25519Pubkey: genXB.public_key_b64url },
      }),
    );

    const sent = await runCli([
      "send",
      "--relay-url",
      baseUrl,
      "--principal",
      "peer-a",
      "--grant-id",
      grantA.grantId,
      "--ed25519-key-file",
      edKeyA,
      "--x25519-key-file",
      xKeyA,
      "--peers-file",
      peersFile,
      "--require-e2ee",
      "--to",
      "peer-b",
      "--text",
      "Hello via CLI e2ee",
    ]);
    expect(sent.ok).toBe(true);
    expect(sent.message.content_mode).toBe("e2ee_v1");

    const polled = await runCli([
      "poll",
      "--relay-url",
      baseUrl,
      "--principal",
      "peer-b",
      "--grant-id",
      grantB.grantId,
      "--ed25519-key-file",
      edKeyB,
      "--x25519-key-file",
      xKeyB,
      "--peers-file",
      peersFile,
      "--require-e2ee",
    ]);
    expect(polled.messages).toHaveLength(1);
    expect(polled.messages[0].e2eeVerified).toBe(true);
    expect(polled.messages[0].decryptedBody).toEqual({ text: "Hello via CLI e2ee" });

    const stateDbPath = path.join(tmpDir, "cli-state.sqlite");
    const acked = await runCli([
      "ack",
      "--relay-url",
      baseUrl,
      "--principal",
      "peer-b",
      "--grant-id",
      grantB.grantId,
      "--ed25519-key-file",
      edKeyB,
      "--state-db",
      stateDbPath,
      "--message-id",
      polled.messages[0].message_id,
      "--lease-id",
      polled.messages[0].lease_id,
    ]);
    expect(acked.status).toBe("acked");

    // CLI enforces 0600 mode on --bearer-token-file.
    const looseBearer = path.join(tmpDir, "loose.token");
    fs.writeFileSync(looseBearer, "bearer-test-val\n", { mode: 0o644 });
    fs.chmodSync(looseBearer, 0o644);
    await expect(
      runCli([
        "status",
        "--relay-url",
        baseUrl,
        "--principal",
        "peer-b",
        "--bearer-token-file",
        looseBearer,
      ]),
    ).rejects.toThrow(/0600|group\/world/);
  });

  it("enforces inbound recipient binding, key-pin overwrite protection, e2ee string parity, and state-store invariants", async () => {
    const env = await setupTwoPeers({ requireE2ee: false });

    // 1) decryptInboundMessage rejects envelopes addressed to a different to_principal_id and invalid content_mode.
    const senderEd25519PrivateKey = env.peerAEd.privateKeyObject;
    const wrongRecipientEnv = encryptE2eeV1({
      plaintext: Buffer.from(JSON.stringify({ text: "cross-delivered" }), "utf8"),
      threadId: "mth_00000000000000000000000000000001",
      messageId: "mmsg_00000000000000000000000000000001",
      fromPrincipalId: "peer-a",
      toPrincipalId: "peer-other",
      senderEd25519PrivateKey,
      recipientX25519Pubkey: env.peerBX.publicKeyB64url,
    });
    const crossDelivered = env.clientB.decryptInboundMessage({
      message_id: "mmsg_00000000000000000000000000000001",
      thread_id: "mth_00000000000000000000000000000001",
      from_principal_id: "peer-a",
      to_principal_id: "peer-other",
      content_mode: "e2ee_v1",
      body: wrongRecipientEnv,
    });
    expect(crossDelivered.e2eeVerified).toBe(false);
    expect(crossDelivered.decryptError?.code).toBe("e2ee_recipient_mismatch");

    const unknownMode = env.clientB.decryptInboundMessage({
      message_id: "mmsg_00000000000000000000000000000002",
      thread_id: "mth_00000000000000000000000000000001",
      from_principal_id: "peer-a",
      to_principal_id: "peer-b",
      content_mode: "e2ee_v2",
      body: { raw: 1 },
    });
    expect(unknownMode.decryptError?.code).toBe("invalid_content_mode");

    // 2) pinPeerWithKeyBinding refuses to overwrite an already-pinned Ed25519 key without allowKeyRotation.
    const attackerEd = generateEd25519Keypair();
    const attackerX = generateX25519Keypair();
    const edKeyObj = attackerEd.privateKeyObject;
    const forgedBind = signX25519KeyBinding({
      principalId: "peer-a",
      x25519Pubkey: attackerX.publicKeyB64url,
      ed25519PrivateKey: edKeyObj,
    });
    expect(() =>
      env.clientB.pinPeerWithKeyBinding({
        principalId: "peer-a",
        ed25519Pubkey: forgedBind.ed25519_pubkey,
        x25519Pubkey: forgedBind.x25519_pubkey,
        signatureEd25519: forgedBind.signature_ed25519,
      }),
    ).toThrow(/Refusing to overwrite/);
    expect(
      env.clientB.pinPeerWithKeyBinding({
        principalId: "peer-a",
        ed25519Pubkey: forgedBind.ed25519_pubkey,
        x25519Pubkey: forgedBind.x25519_pubkey,
        signatureEd25519: forgedBind.signature_ed25519,
        allowKeyRotation: true,
      }),
    ).toBe(true);
    // Restore peer-a pin for subsequent assertions.
    env.clientB.pinPeer("peer-a", {
      ed25519Pubkey: env.peerAEd.publicKeyB64url,
      x25519Pubkey: env.peerAX.publicKeyB64url,
    });

    // 3) e2ee_v1 string body round-trips plain strings & JSON-syntax strings without type confusion.
    await env.clientA.send({
      toPrincipalId: "peer-b",
      contentMode: "e2ee_v1",
      body: "hello plain string",
    });
    await env.clientA.send({
      toPrincipalId: "peer-b",
      contentMode: "e2ee_v1",
      body: '{"injected":true}',
    });
    const polledStrings = await env.clientB.poll({ afterSeq: 0, limit: 10 });
    expect(polledStrings.messages).toHaveLength(2);
    expect(polledStrings.messages[0].e2eeVerified).toBe(true);
    expect(polledStrings.messages[0].decryptedBody).toBe("hello plain string");
    expect(typeof polledStrings.messages[1].decryptedBody).toBe("string");
    expect(polledStrings.messages[1].decryptedBody).toBe('{"injected":true}');

    // 4) Plaintext reply omitting toPrincipalId deduplicates cleanly on retry (no spurious 409) & markOutboundFailed preserves 'sent'.
    const firstMsg = polledStrings.messages[0];
    const r1 = await env.clientB.reply({
      threadId: firstMsg.thread_id,
      inReplyTo: firstMsg.message_id,
      logicalKey: "plain-reply-omit-to",
      contentMode: "plaintext",
      body: { text: "ok" },
    });
    const r2 = await env.clientB.reply({
      threadId: firstMsg.thread_id,
      inReplyTo: firstMsg.message_id,
      logicalKey: "plain-reply-omit-to",
      contentMode: "plaintext",
      body: { text: "ok" },
    });
    expect(r2.httpStatus).toBe(200);
    expect(r2.deduplicated).toBe(true);
    expect(r2.message.message_id).toBe(r1.message.message_id);
    env.storeB.markOutboundFailed({ logicalKey: "plain-reply-omit-to", errorCode: "timeout", permanent: true });
    expect(env.storeB.getOutboundByLogicalKey("plain-reply-omit-to").status).toBe("sent");

    // 5) reserveOutbound enforces local_idempotency_conflict on conflicting payload OR duplicate explicit idempotencyKey.
    expect(() =>
      env.clientB.prepareOutboundEnvelope({
        op: "reply",
        threadId: firstMsg.thread_id,
        inReplyTo: firstMsg.message_id,
        logicalKey: "plain-reply-omit-to",
        contentMode: "plaintext",
        body: { text: "mutated" },
      }),
    ).toThrow(/different payload intent/);
    expect(() =>
      env.clientB.prepareOutboundEnvelope({
        op: "reply",
        threadId: firstMsg.thread_id,
        inReplyTo: firstMsg.message_id,
        logicalKey: "distinct-logical-key-same-idem",
        idempotencyKey: r1.idempotencyKey,
        contentMode: "plaintext",
        body: { text: "other" },
      }),
    ).toThrow(/already reserved/);

    // 6) State store invariants: latest-N getThreadHistory (>50 msgs), non-downgrading acked rows, contiguous highest_acked_seq.
    const histStore = openPeerMailboxStateStore({ dbPath: ":memory:" });
    openStores.push(histStore);
    for (let i = 1; i <= 60; i += 1) {
      histStore.recordMessageHistory({
        messageId: `mmsg_hist_${String(i).padStart(4, "0")}`,
        threadId: "mth_long",
        direction: "inbound",
        fromPrincipalId: "peer-a",
        toPrincipalId: "peer-b",
        seq: i,
        contentMode: "plaintext",
        plaintextBody: { idx: i },
      });
    }
    const latest50 = histStore.getThreadHistory("mth_long", { limit: 50 });
    expect(latest50).toHaveLength(50);
    expect(latest50[0].body.idx).toBe(11);
    expect(latest50[49].body.idx).toBe(60);

    // Out-of-order acks keep highest_acked_seq contiguous until lower seq arrives.
    histStore.beginInboundProcessing({
      messageId: "mmsg_seq1",
      seq: 1,
      threadId: "mth_seq",
      fromPrincipalId: "peer-a",
      toPrincipalId: "peer-b",
      contentMode: "plaintext",
    });
    histStore.beginInboundProcessing({
      messageId: "mmsg_seq2",
      seq: 2,
      threadId: "mth_seq",
      fromPrincipalId: "peer-a",
      toPrincipalId: "peer-b",
      contentMode: "plaintext",
    });
    histStore.markInboundAcked({ messageId: "mmsg_seq2", seq: 2 });
    expect(histStore.getHighestAckedSeq()).toBe(0);
    histStore.markInboundAcked({ messageId: "mmsg_seq1", seq: 1 });
    expect(histStore.getHighestAckedSeq()).toBe(2);
    // Acked rows cannot be downgraded by markInboundProcessed or markInboundRejected.
    histStore.markInboundProcessed({ messageId: "mmsg_seq1", effectId: "late" });
    histStore.markInboundRejected({ messageId: "mmsg_seq1", errorCode: "late_err" });
    expect(histStore.getInbound("mmsg_seq1").state).toBe("acked");

    // 7) Client rejects >kMaxBodyBytes (256 KiB) body with 413 and oversized metadata.
    await expect(
      env.clientA.send({
        toPrincipalId: "peer-b",
        body: { blob: "a".repeat(270_000) },
      }),
    ).rejects.toMatchObject({ code: "payload_too_large", status: 413 });
    await expect(
      env.clientA.send({
        toPrincipalId: "peer-b",
        body: { text: "ok" },
        metadata: Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`k${i}`, "v"])),
      }),
    ).rejects.toThrow(/metadata/i);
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
});
