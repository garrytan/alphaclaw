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
  let openStreams;
  let openWebhookServers;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "alphaclaw-peer-mailbox-"));
    server = null;
    openStores = [];
    openStreams = [];
    openWebhookServers = [];
  });

  afterEach(async () => {
    for (const s of openStreams.splice(0)) {
      s.close();
      await s.closed.catch(() => {});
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
    const streamB = env.clientB.openEventsStream({
      afterSeq: 0,
      onRevoked: (info) => {
        revokedPayload = info;
      },
    });
    openStreams.push(streamB);
    await streamB.ready;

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
    const closedInfo = await streamB.closed;
    expect(closedInfo.reason).toBe("revoked");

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

  it("recovers reserved outbound replies across full server + SQLite restart and leaves beginInboundProcessing reply_logical_key null", async () => {
    const env = await setupTwoPeers({ requireE2ee: true });

    const m1 = await env.clientA.send({
      toPrincipalId: "peer-b",
      logicalKey: "restart-turn-1",
      body: { text: "First question" },
    });

    const polled1 = await env.clientB.poll({ afterSeq: 0, leaseMs: 1000 });
    expect(polled1.messages).toHaveLength(1);
    const inboundMsg = polled1.messages[0];

    // beginInboundProcessing MUST leave reply_logical_key null on INSERT so no-reply messages never wedge.
    const begin = env.storeB.beginInboundProcessing({
      messageId: inboundMsg.message_id,
      seq: inboundMsg.seq,
      threadId: inboundMsg.thread_id,
      fromPrincipalId: inboundMsg.from_principal_id,
      toPrincipalId: inboundMsg.to_principal_id,
      contentMode: inboundMsg.content_mode,
      leaseId: inboundMsg.lease_id,
      replyLogicalKey: `auto-reply:${inboundMsg.message_id}`,
    });
    expect(begin.action).toBe("process");
    expect(begin.record.reply_logical_key).toBeNull();

    // Reserve E2EE outbound reply in SQLite before simulated crash (never sent yet).
    const replyKey = `auto-reply:${inboundMsg.message_id}`;
    const prepared = env.clientB.prepareOutboundEnvelope({
      op: "reply",
      threadId: inboundMsg.thread_id,
      inReplyTo: inboundMsg.message_id,
      toPrincipalId: inboundMsg.from_principal_id,
      contentMode: "e2ee_v1",
      body: { text: "Reply to: First question" },
      logicalKey: replyKey,
    });
    expect(prepared.reused).toBe(false);
    env.storeB.markInboundProcessed({
      messageId: inboundMsg.message_id,
      replyMessageId: prepared.messageId,
      replyIdempotencyKey: prepared.idempotencyKey,
      replyLogicalKey: replyKey,
    });

    // Simulate process death + lease expiry + full Relay server restart reopening same SQLite DB.
    env.storeB.close();
    server.expireAllLeases();
    const restartPort = env.port;
    await server.stop();

    server = createMailboxTestServer({ dbPath: env.serverDb, requireE2ee: true });
    await server.start(restartPort);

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

    const polled2 = await clientB2.poll({ afterSeq: 0 });
    expect(polled2.messages).toHaveLength(1);
    const redeliv = storeB2.beginInboundProcessing({
      messageId: polled2.messages[0].message_id,
      seq: polled2.messages[0].seq,
      threadId: polled2.messages[0].thread_id,
      fromPrincipalId: polled2.messages[0].from_principal_id,
      toPrincipalId: polled2.messages[0].to_principal_id,
      contentMode: polled2.messages[0].content_mode,
      leaseId: polled2.messages[0].lease_id,
      deliveryCount: polled2.messages[0].delivery_count,
      replyLogicalKey: replyKey,
    });
    expect(redeliv.action).toBe("finish_reply_and_ack");

    // Resend exact reserved E2EE envelope + idempotent replay + ack.
    const sent = await clientB2.resendReservedOutbound(replyKey);
    expect(sent.httpStatus).toBe(201);
    expect(storeB2.getOutboundByLogicalKey(replyKey).status).toBe("sent");
    const replay = await clientB2.resendReservedOutbound(replyKey);
    expect(replay.httpStatus).toBe(200);
    expect(replay.deduplicated).toBe(true);
    await clientB2.ack({ messageId: polled2.messages[0].message_id, leaseId: polled2.messages[0].lease_id });
    storeB2.markInboundAcked({ messageId: polled2.messages[0].message_id, seq: polled2.messages[0].seq });
    expect(server.getMessageRow(m1.message.message_id).status).toBe("acked");

    const pollA1 = await env.clientA.poll({ afterSeq: 0 });
    expect(pollA1.messages).toHaveLength(1);
    expect(pollA1.messages[0].decryptedBody).toEqual({ text: "Reply to: First question" });
  });

  it("handles aborted, 401, transient 503, and permanent 413 outbound state transitions and recovers on resendReservedOutbound", async () => {
    const env = await setupTwoPeers({ requireE2ee: false });

    // Aborted send keeps outbound reservation 'pending' (not permanently 'failed').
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

    // Permanent 413 payload_too_large with logicalKey transitions reservation to 'failed'.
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

    // Recoverable 401 unauthorized on reply keeps reservation 'pending' and delivers after credential refresh.
    const mOrig = await env.clientA.send({ toPrincipalId: "peer-b", body: { text: "needs-reply" } });
    const badAuthClient = createPeerMailboxClient({
      baseUrl: env.baseUrl,
      principalId: "peer-b",
      auth: { mode: "bearer", bearerToken: "expired-token" },
      requireE2ee: false,
      stateStore: env.storeB,
    });
    await expect(
      badAuthClient.reply({
        threadId: mOrig.message.thread_id,
        inReplyTo: mOrig.message.message_id,
        toPrincipalId: "peer-a",
        logicalKey: "reply-401-1",
        body: { text: "recovered-after-401" },
      }),
    ).rejects.toMatchObject({ status: 401, code: "unauthorized" });
    expect(env.storeB.getOutboundByLogicalKey("reply-401-1")).toMatchObject({
      status: "pending",
      error_code: "unauthorized",
    });
    const delivered401 = await env.clientB.resendReservedOutbound("reply-401-1");
    expect(delivered401.httpStatus).toBe(201);
    expect(env.storeB.getOutboundByLogicalKey("reply-401-1").status).toBe("sent");

    // Transient HTTP 503 on reply keeps status 'pending'; resendReservedOutbound transitions to 'sent'.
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

  it("scales poll maxResponseBytes, treats 2xx response_too_large as retryable, handles bad proxies, and hardens SSE framing and close lifecycle", async () => {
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
    const edgeServer = http.createServer((req, res) => {
      if (req.url === "/relay/v2/mailbox/send") {
        res.writeHead(200, { "content-type": "text/html" });
        res.end("<html><body>WAF interstitial</body></html>");
        return;
      }
      if (req.url.startsWith("/relay/v2/mailbox/events?from_principal_id=waf")) {
        res.writeHead(200, { "content-type": "text/html" });
        res.end("<html><body>Not SSE</body></html>");
        return;
      }
      if (req.url.startsWith("/relay/v2/mailbox/events?from_principal_id=slow")) {
        return;
      }
      let raw = "";
      req.on("data", (c) => { raw += c; });
      req.on("end", () => {
        if (req.url === "/relay/v2/mailbox/poll") {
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

      // 18 x 250 KiB (~4.5 MiB) succeeds under default poll() limit=20.
      const pollBig = await edgeClient.poll({ afterSeq: 0 });
      expect(pollBig.messages).toHaveLength(18);

      // Non-JSON 200 HTML rejects with retryable invalid_response and keeps outbound pending.
      await expect(
        edgeClient.send({ toPrincipalId: "peer-a", logicalKey: "waf-1", body: { text: "hi" } }),
      ).rejects.toMatchObject({ code: "invalid_response", retryable: true });
      expect(edgeStore.getOutboundByLogicalKey("waf-1").status).toBe("pending");

      // Oversized HTTP 200 on POST /reply rejects with retryable: true and keeps reservation pending.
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

      // SSE 200 text/html rejects ready cleanly.
      const wafStream = openMailboxEventsStream({
        baseUrl: edgeBase,
        auth: { mode: "bearer", bearerToken: "tok" },
        fromPrincipalId: "waf",
      });
      await expect(wafStream.ready).rejects.toMatchObject({ code: "invalid_response" });
      await wafStream.closed;

      // Pre-connect SSE abort rejects stream.ready and resolves stream.closed.
      const ac = new AbortController();
      const slowStream = openMailboxEventsStream({
        baseUrl: edgeBase,
        auth: { mode: "bearer", bearerToken: "tok" },
        fromPrincipalId: "slow",
        signal: ac.signal,
        connectTimeoutMs: 5_000,
      });
      ac.abort();
      await expect(slowStream.ready).rejects.toMatchObject({ code: "aborted" });
      await slowStream.closed;

      // Throwing onClose and synchronous transport.request throw STILL settle stream.closed cleanly.
      const syncAc = new AbortController();
      let onCloseCalled = false;
      const syncErrStream = openMailboxEventsStream({
        baseUrl: "https://127.0.0.1:1",
        auth: { mode: "bearer", bearerToken: "tok" },
        tlsOptions: { ca: 12345 },
        signal: syncAc.signal,
        onClose: () => {
          onCloseCalled = true;
          throw new Error("onClose callback boom");
        },
      });
      await expect(syncErrStream.ready).rejects.toMatchObject({ code: "ERR_INVALID_ARG_TYPE" });
      const closedRes = await syncErrStream.closed;
      expect(onCloseCalled).toBe(true);
      expect(closedRes.reason).toBe("error");

      // Invalid SSE id rejected, BigInt monotonicity preserved, post-revoked frame in same chunk NOT dispatched.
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
  });

  it("rejects stateless logicalKey without stateStore, preserves ttl_seconds on resendReservedOutbound, accepts dash-prefixed CLI pubkeys, and ships CLI in npm pack", async () => {
    const env = await setupTwoPeers({ requireE2ee: false });

    const statelessClient = createPeerMailboxClient({
      baseUrl: env.baseUrl,
      principalId: "peer-a",
      auth: { mode: "ed25519", grantId: env.grantA.grantId, privateKey: env.peerAEd.privateKeyObject },
      requireE2ee: false,
    });
    await expect(
      statelessClient.send({ toPrincipalId: "peer-b", logicalKey: "no-store-key", body: { text: "fail" } }),
    ).rejects.toMatchObject({ code: "invalid_request", notAdmitted: true });

    const cliPath = path.resolve(__dirname, "../../scripts/peer-mailbox-client.mjs");
    const edKeyFile = path.join(tmpDir, "dash-test.ed25519.pem");
    writePrivateKeyFile(edKeyFile, env.peerAEd.privateKeyPem);
    await expect(
      execFileAsync(process.execPath, [
        cliPath,
        "send",
        "--relay-url", env.baseUrl,
        "--principal", "peer-a",
        "--grant-id", env.grantA.grantId,
        "--ed25519-key-file", edKeyFile,
        "--to", "peer-b",
        "--logical-key", "cli-stateless-key",
        "--text", "hello",
      ]),
    ).rejects.toThrow(/logicalKey requires a stateStore/i);

    const dashXPub = "-_XyQ62ohodVhzEz5v3nDYclRko82V7DSQsvcKYToiY";
    const { stdout: bindOut } = await execFileAsync(process.execPath, [
      cliPath,
      "sign-keybind",
      "--principal", "peer-a",
      "--ed25519-key-file", edKeyFile,
      "--x25519-pubkey", dashXPub,
    ]);
    const parsedBind = JSON.parse(bindOut);
    expect(parsedBind.ok).toBe(true);
    expect(parsedBind.binding.x25519_pubkey).toBe(dashXPub);
    const { stdout: verifyOut } = await execFileAsync(process.execPath, [
      cliPath,
      "verify-keybind",
      "--principal", "peer-a",
      "--ed25519-pubkey", env.peerAEd.publicKeyB64url,
      "--x25519-pubkey", dashXPub,
      "--signature", parsedBind.binding.signature_ed25519,
    ]);
    expect(JSON.parse(verifyOut).valid).toBe(true);
    await expect(
      execFileAsync(process.execPath, [cliPath, "keygen-ed25519", "--out-key-file", "--"], { cwd: tmpDir }),
    ).rejects.toThrow(/ERR_PARSE_ARGS_INVALID_OPTION_VALUE/);
    expect(fs.existsSync(path.join(tmpDir, "--"))).toBe(false);

    const seenPayloads = [];
    let failOnce = true;
    const ttlServer = http.createServer((req, res) => {
      let body = "";
      req.on("data", (c) => { body += c; });
      req.on("end", () => {
        const parsed = JSON.parse(body || "{}");
        seenPayloads.push(parsed);
        if (failOnce) {
          failOnce = false;
          res.writeHead(503, { "content-type": "application/json" });
          res.end(JSON.stringify({ code: "service_unavailable", message: "retry" }));
          return;
        }
        res.writeHead(201, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            deduplicated: false,
            message: {
              message_id: parsed.message_id || "mmsg_ttl_recovered",
              thread_id: parsed.thread_id || "mth_ttl_1",
              from_principal_id: "peer-a",
              to_principal_id: parsed.to_principal_id,
              seq: 1,
              content_mode: parsed.content_mode,
              created_at: new Date().toISOString(),
            },
          }),
        );
      });
    });
    await new Promise((resolve) => ttlServer.listen(0, "127.0.0.1", resolve));
    try {
      const ttlStore = openPeerMailboxStateStore({ dbPath: ":memory:" });
      openStores.push(ttlStore);
      const ttlClient = createPeerMailboxClient({
        baseUrl: `http://127.0.0.1:${ttlServer.address().port}`,
        principalId: "peer-a",
        auth: { mode: "bearer", bearerToken: "tok" },
        requireE2ee: false,
        stateStore: ttlStore,
      });
      await expect(
        ttlClient.send({
          toPrincipalId: "peer-b",
          logicalKey: "short-ttl-1",
          ttlSeconds: 60,
          body: { text: "ephemeral" },
        }),
      ).rejects.toMatchObject({ status: 503 });
      expect(ttlStore.getOutboundByLogicalKey("short-ttl-1").ttl_seconds).toBe(60);
      await expect(
        ttlClient.send({
          toPrincipalId: "peer-b",
          logicalKey: "short-ttl-1",
          ttlSeconds: 120,
          body: { text: "ephemeral" },
        }),
      ).rejects.toMatchObject({ code: "local_idempotency_conflict", status: 409 });
      const resent = await ttlClient.resendReservedOutbound("short-ttl-1");
      expect(resent.httpStatus).toBe(201);
      expect(seenPayloads).toHaveLength(2);
      expect(seenPayloads[0].ttl_seconds).toBe(60);
      expect(seenPayloads[1].ttl_seconds).toBe(60);
    } finally {
      await new Promise((resolve) => ttlServer.close(resolve));
    }

    const { stdout: packJson } = await execFileAsync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], {
      cwd: path.resolve(__dirname, "../.."),
      timeout: 60_000,
    });
    const parsedPack = JSON.parse(packJson);
    const packEntry = Array.isArray(parsedPack) ? parsedPack[0] : Object.values(parsedPack)[0];
    expect(packEntry.files.some((f) => f.path === "scripts/peer-mailbox-client.mjs")).toBe(true);
    expect(packEntry.files.some((f) => f.path === "lib/server/relay/peer-mailbox/client.js")).toBe(true);
  });
});
