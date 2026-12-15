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
    await expect(
      env.clientA.send({
        toPrincipalId: "peer-b",
        contentMode: "plaintext",
        body: { text: "server must reject" },
        allowPlaintextProbe: true,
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

    const makeRuntimeB = (storeB, clientB) => {
      const rt = createPeerMailboxRuntime({
        client: clientB,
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
            simulateCrashBeforeReplySend: crashMode === "before_reply",
            simulateCrashBeforeAck: crashMode === "before_ack",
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
      "--message-id",
      polled.messages[0].message_id,
      "--lease-id",
      polled.messages[0].lease_id,
    ]);
    expect(acked.status).toBe("acked");
  });
});
