const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const {
  generateEd25519Keypair,
  generateX25519Keypair,
  readPrivateKeyFile,
  ed25519PrivateKeyFromSeed,
  x25519PrivateKeyFromSeed,
  x25519PublicKeyFromB64Url,
  exportRawPublicKeyB64Url,
  signEd25519RequestHeaders,
  verifyEd25519RequestHeaders,
  encryptE2eeV1,
  verifyE2eeV1EnvelopeIngress,
  decryptE2eeV1,
  signX25519KeyBinding,
  verifyX25519KeyBinding,
  signStandardWebhook,
  verifyStandardWebhook,
  createMailboxWebhookVerifier,
  createSseFrameParser,
  canonicalJson,
  computeMailboxRequestHash,
} = require("../../lib/server/relay/peer-mailbox");

// Deterministic test seeds from frozen relay-v2-mailbox-1 wire contract (TEST VECTORS ONLY).
const kPeerAEd25519Seed = "0102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f20";
const kPeerBX25519Seed = "2122232425262728292a2b2c2d2e2f303132333435363738393a3b3c3d3e3f40";
const kEphemeralX25519Seed = "4142434445464748494a4b4c4d4e4f505152535455565758595a5b5c5d5e5f60";

const kExpectedPeerAEdPub = "ebVWLo_mVPlAeLES6KmLp5AfhTrmlb7X4OORC60ElmQ";
const kExpectedPeerBXPub = "WGmv9FBUlzLLqu1eXfmzCm2jHLDldCutWtShp2jxpns";
const kExpectedEphXPub = "ZLEBsdC-WocEvQePmJUAH8A-jp-VIvGI3RKNmEbUhGY";

describe("relay-v2-mailbox-1 deterministic node:crypto test vectors", () => {
  const peerAEdPriv = ed25519PrivateKeyFromSeed(kPeerAEd25519Seed);
  const peerBXPriv = x25519PrivateKeyFromSeed(kPeerBX25519Seed);
  const ephXPriv = x25519PrivateKeyFromSeed(kEphemeralX25519Seed);

  it("derives exact raw base64url public keys from fixed PKCS8 seeds", () => {
    expect(exportRawPublicKeyB64Url(peerAEdPriv, "ed25519")).toBe(kExpectedPeerAEdPub);
    expect(exportRawPublicKeyB64Url(peerBXPriv, "x25519")).toBe(kExpectedPeerBXPub);
    expect(exportRawPublicKeyB64Url(ephXPriv, "x25519")).toBe(kExpectedEphXPub);
  });

  const kVectorTimestamp = 1_797_288_000;
  const kVectorTimestampStr = String(kVectorTimestamp);

  it("matches Vector 1 byte-for-byte (POST /relay/v2/mailbox/send Ed25519 signature)", () => {
    const rawBody =
      '{"to_principal_id":"peer-b","idempotency_key":"idem_tv_0001","thread_id":"mth_00000000000000000000000000000001","message_id":"mmsg_00000000000000000000000000000001","content_mode":"plaintext","body":{"text":"Hello from peer-a"}}';
    const privateKey = peerAEdPriv;
    const headers = signEd25519RequestHeaders({
      grantId: "gr_00000000000000000000000000000001",
      audience: "https://relay.example.test",
      method: "POST",
      pathWithQuery: "/relay/v2/mailbox/send",
      rawBody,
      privateKey,
      timestamp: kVectorTimestamp,
      nonce: "a1b2c3d4e5f60718293a4b5c6d7e8f90",
    });

    expect(headers).toEqual({
      "x-gbrain-grant-id": "gr_00000000000000000000000000000001",
      "x-gbrain-audience": "https://relay.example.test",
      "x-gbrain-timestamp": kVectorTimestampStr,
      "x-gbrain-nonce": "a1b2c3d4e5f60718293a4b5c6d7e8f90",
      "x-gbrain-body-sha256": "d8976f0a58af006b0eadb37aff9b1013a8b31e78e55a779d97ca0f52ea3daf01",
      "x-gbrain-signature":
        "hfX75ltqjbCrpQUbl-cdqT-OzG8DrtYRNM-3yD4t8QFtSM-h1_1xk9FvUn4zwUi7ZatuuDzu7SUZGqWxrjSEAw",
    });

    const verified = verifyEd25519RequestHeaders({
      headers,
      method: "POST",
      pathWithQuery: "/relay/v2/mailbox/send",
      rawBody,
      expectedAudience: "https://relay.example.test/ignored/path",
      publicKeyB64url: kExpectedPeerAEdPub,
      nowSeconds: kVectorTimestamp,
    });
    expect(verified.ok).toBe(true);

    // Rejects tampered body, audience, method, path, or clock skew.
    expect(
      verifyEd25519RequestHeaders({
        headers,
        method: "POST",
        pathWithQuery: "/relay/v2/mailbox/send",
        rawBody: rawBody + " ",
        expectedAudience: "https://relay.example.test",
        publicKeyB64url: kExpectedPeerAEdPub,
        nowSeconds: kVectorTimestamp,
      }).ok,
    ).toBe(false);
    expect(
      verifyEd25519RequestHeaders({
        headers,
        method: "POST",
        pathWithQuery: "/relay/v2/mailbox/send",
        rawBody,
        expectedAudience: "https://relay.example.test",
        publicKeyB64url: kExpectedPeerAEdPub,
        nowSeconds: kVectorTimestamp + 301,
      }).reason,
    ).toBe("clock_skew");
  });

  it("matches Vector 2 byte-for-byte (empty-body GET /relay/v2/mailbox/events?after_seq=0)", () => {
    const privateKey = peerAEdPriv;
    const headers = signEd25519RequestHeaders({
      grantId: "gr_00000000000000000000000000000001",
      audience: "https://relay.example.test",
      method: "GET",
      pathWithQuery: "/relay/v2/mailbox/events?after_seq=0",
      rawBody: null,
      privateKey,
      timestamp: kVectorTimestamp,
      nonce: "102030405060708090a0b0c0d0e0f001",
    });

    expect(headers).toEqual({
      "x-gbrain-grant-id": "gr_00000000000000000000000000000001",
      "x-gbrain-audience": "https://relay.example.test",
      "x-gbrain-timestamp": kVectorTimestampStr,
      "x-gbrain-nonce": "102030405060708090a0b0c0d0e0f001",
      "x-gbrain-body-sha256": "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
      "x-gbrain-signature":
        "2TzqUm_CCH4H-uJIViC1OyyQZ8-lAiwG2Fk58KWisBORFt93dYoFzpW-0VET9yAeDubqGllceOxSF97WjEA7DQ",
    });

    const verified = verifyEd25519RequestHeaders({
      headers,
      method: "GET",
      pathWithQuery: "/relay/v2/mailbox/events?after_seq=0",
      rawBody: null,
      expectedAudience: "https://relay.example.test",
      publicKeyB64url: kExpectedPeerAEdPub,
      nowSeconds: kVectorTimestamp,
    });
    expect(verified.ok).toBe(true);
  });

  it("matches Vector 3 byte-for-byte (e2ee_v1 encryption, intermediate values, and fail-closed verification)", () => {
    const ctx = {
      threadId: "mth_00000000000000000000000000000001",
      messageId: "mmsg_00000000000000000000000000000002",
      fromPrincipalId: "peer-a",
      toPrincipalId: "peer-b",
    };

    const senderEd25519PrivateKey = peerAEdPriv;
    const ephemeralX25519PrivateKey = ephXPriv;
    const envelope = encryptE2eeV1({
      plaintext: { text: "Confidential update for peer-b" },
      ...ctx,
      senderEd25519PrivateKey,
      recipientX25519Pubkey: kExpectedPeerBXPub,
      ephemeralX25519PrivateKey,
      nonce: "00112233445566778899aabb",
    });

    // Verify intermediate shared secret and HKDF CEK match Vector 3 byte-for-byte.
    const shared = crypto.diffieHellman({ privateKey: ephXPriv, publicKey: x25519PublicKeyFromB64Url(kExpectedPeerBXPub) });
    expect(shared.toString("hex")).toBe(
      "b6ddcb217f2edb78fe01f0d967925f1e3fda132789e4566ddc2abcd3e2fd9526",
    );
    const cek = Buffer.from(
      crypto.hkdfSync(
        "sha256",
        shared,
        Buffer.from(envelope.aad_sha256, "hex"),
        Buffer.from("gbrain-relay-mailbox-e2ee-v1-cek", "utf8"),
        32,
      ),
    );
    expect(cek.toString("hex")).toBe(
      "8a45a72a875ea2b840d2313e2bc748256d77692b7f577bc929744b75673c2c2d",
    );

    expect(envelope).toEqual({
      version: "e2ee_v1",
      alg: "x25519-hkdf-sha256-aes256gcm",
      sender_ed25519_pubkey: kExpectedPeerAEdPub,
      recipient_x25519_pubkey: kExpectedPeerBXPub,
      ephemeral_x25519_pubkey: kExpectedEphXPub,
      ephemeral_sig_ed25519:
        "t9tdg2HjIppticYGkGzOn1IVvSYzYoxXHnWKXx1qg-rJXvS_1jejJ5aMS0-YQfuvmIvtujk6nRY0MCh_GrXrAg",
      nonce: "ABEiM0RVZneImaq7",
      ciphertext:
        "7l7FT8rT-sPcqSRlodvH8uMFF1M5_idBxQlX7Q6FpjFcjsZ45TjpLQQTSpeR1h1jqtlR589XiKIR",
      aad_sha256: "868a9ea5176f8ff3d35eca0211d0c49ff79c4be49e7adfbf2991dd720c902051",
    });

    // Server-side ingress check without recipient private key succeeds.
    expect(() =>
      verifyE2eeV1EnvelopeIngress({
        envelope,
        ...ctx,
        expectedSenderEd25519Pubkey: kExpectedPeerAEdPub,
      }),
    ).not.toThrow();

    const recipientX25519PrivateKey = peerBXPriv;
    // Recipient decrypt round-trip succeeds.
    const decrypted = decryptE2eeV1({
      envelope,
      ...ctx,
      expectedSenderEd25519Pubkey: kExpectedPeerAEdPub,
      recipientX25519PrivateKey,
    });
    expect(decrypted).toEqual({ text: "Confidential update for peer-b" });

    // Fail-closed negative checks:
    // 1) Unpinned sender refused.
    expect(() =>
      decryptE2eeV1({
        envelope,
        ...ctx,
        expectedSenderEd25519Pubkey: null,
        recipientX25519PrivateKey,
      }),
    ).toThrow(/pinned Ed25519/);

    // 2) Mutated thread_id / message_id / routing fails closed.
    expect(() =>
      decryptE2eeV1({
        envelope,
        ...ctx,
        threadId: "mth_00000000000000000000000000000099",
        expectedSenderEd25519Pubkey: kExpectedPeerAEdPub,
        recipientX25519PrivateKey,
      }),
    ).toThrow(/aad_sha256/);

    // 3) Extra key in closed envelope fails closed.
    expect(() =>
      verifyE2eeV1EnvelopeIngress({
        envelope: { ...envelope, extra: "nope" },
        ...ctx,
      }),
    ).toThrow(/key count/);

    // 4) Tampered ciphertext fails AES-GCM tag verification.
    const flipped = Buffer.from(envelope.ciphertext, "base64url");
    flipped[0] ^= 0x01;
    expect(() =>
      decryptE2eeV1({
        envelope: { ...envelope, ciphertext: flipped.toString("base64url") },
        ...ctx,
        expectedSenderEd25519Pubkey: kExpectedPeerAEdPub,
        recipientX25519PrivateKey,
      }),
    ).toThrow(/AES-256-GCM/);
  });

  it("matches Vector 4 byte-for-byte (Standard Webhooks v1.0.0 mailbox.message.received)", () => {
    // Wire contract Vector 4 uses raw 32-byte key 0x70..0x8f prefixed with "whsec_".
    const secret = "whsec_" + Buffer.from(Array.from({ length: 32 }, (_, i) => 0x70 + i)).toString("base64");
    const rawBody =
      '{"type":"mailbox.message.received","timestamp":"2026-12-14T22:40:00.000Z","data":{"message_id":"mmsg_00000000000000000000000000000001","seq":1,"thread_id":"mth_00000000000000000000000000000001","in_reply_to":null,"from_principal_id":"peer-a","to_principal_id":"peer-b","content_mode":"plaintext","created_at":"2026-12-14T22:40:00.000Z","expires_at":"2026-12-21T22:40:00.000Z"}}';
    const sig = signStandardWebhook({
      secret,
      webhookId: "msg_00000000000000000000000000000001",
      webhookTimestamp: kVectorTimestamp,
      rawBody,
    });
    expect(sig).toBe("v1,iIK+NoJUT/oh0S6GpMaUyqZMoL0cbreSPmL4mES6ZP8=");

    const headers = {
      "webhook-id": "msg_00000000000000000000000000000001",
      "webhook-timestamp": kVectorTimestampStr,
      "webhook-signature": `v1,invalidSig== ${sig}`,
    };
    const check = verifyStandardWebhook({
      secret,
      headers,
      rawBody,
      nowSeconds: kVectorTimestamp,
    });
    expect(check.ok).toBe(true);

    // Webhook verifier deduplicates same webhook-id cleanly.
    const verifier = createMailboxWebhookVerifier({
      secret,
      nowSeconds: () => kVectorTimestamp,
    });
    const first = verifier.verify({ headers, rawBody });
    const second = verifier.verify({ headers, rawBody });
    expect(first.duplicate).toBe(false);
    expect(second.duplicate).toBe(true);
    expect(first.event.type).toBe("mailbox.message.received");
  });

  it("matches Vector 5 byte-for-byte (Canonical request_hash idempotency)", () => {
    const obj = {
      op: "send",
      to_principal_id: "peer-b",
      thread_id: "mth_00000000000000000000000000000001",
      in_reply_to: null,
      message_id: "mmsg_00000000000000000000000000000001",
      content_mode: "plaintext",
      body: { text: "Hello from peer-a" },
      metadata: null,
    };
    expect(canonicalJson(obj)).toBe(
      '{"body":{"text":"Hello from peer-a"},"content_mode":"plaintext","in_reply_to":null,"message_id":"mmsg_00000000000000000000000000000001","metadata":null,"op":"send","thread_id":"mth_00000000000000000000000000000001","to_principal_id":"peer-b"}',
    );
    expect(computeMailboxRequestHash(obj)).toBe(
      "9e8e936f20f7cf5dd86620179a3c575263c62a6bdb9d35a2cfffc8df8cdc7fcb",
    );
    expect(() =>
      computeMailboxRequestHash({
        ...obj,
        in_reply_to: "mmsg_11111111",
        reply_to_message_id: "mmsg_22222222",
      }),
    ).toThrow(/must match/);
  });

  it("signs and verifies static X25519 key bindings (Section 4.7)", () => {
    const ed25519PrivateKey = peerAEdPriv;
    const binding = signX25519KeyBinding({
      principalId: "peer-a",
      x25519Pubkey: kExpectedPeerBXPub,
      ed25519PrivateKey,
    });
    expect(
      verifyX25519KeyBinding({
        principalId: binding.principal_id,
        ed25519Pubkey: binding.ed25519_pubkey,
        x25519Pubkey: binding.x25519_pubkey,
        signatureEd25519: binding.signature_ed25519,
      }),
    ).toBe(true);
    expect(
      verifyX25519KeyBinding({
        principalId: "peer-b",
        ed25519Pubkey: binding.ed25519_pubkey,
        x25519Pubkey: binding.x25519_pubkey,
        signatureEd25519: binding.signature_ed25519,
      }),
    ).toBe(false);
  });

  it("enforces fail-closed audience verification, toJSON canonicalization, 0600 key mode, webhook guards, and UTF-8 SSE framing", () => {
    const privateKey = peerAEdPriv;
    const headers = signEd25519RequestHeaders({
      grantId: "gr_00000000000000000000000000000001",
      audience: "https://other.example.test",
      method: "GET",
      pathWithQuery: "/relay/v2/mailbox/status",
      rawBody: null,
      privateKey,
      timestamp: kVectorTimestamp,
    });
    expect(
      verifyEd25519RequestHeaders({
        headers,
        method: "GET",
        pathWithQuery: "/relay/v2/mailbox/status",
        expectedAudience: undefined,
        publicKeyB64url: kExpectedPeerAEdPub,
        nowSeconds: kVectorTimestamp,
      }),
    ).toEqual({ ok: false, reason: "missing_expected_audience" });
    expect(
      verifyEd25519RequestHeaders({
        headers,
        method: "GET",
        pathWithQuery: "/relay/v2/mailbox/status",
        expectedAudience: "",
        publicKeyB64url: kExpectedPeerAEdPub,
        nowSeconds: kVectorTimestamp,
      }),
    ).toEqual({ ok: false, reason: "missing_expected_audience" });

    const dt = new Date("2026-12-15T00:00:00.000Z");
    expect(canonicalJson({ b: dt, a: 1 })).toBe('{"a":1,"b":"2026-12-15T00:00:00.000Z"}');

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "peer-mb-mode-"));
    try {
      const kp = generateEd25519Keypair();
      const looseFile = path.join(tmpDir, "loose.pem");
      fs.writeFileSync(looseFile, kp.privateKeyPem, { mode: 0o644 });
      fs.chmodSync(looseFile, 0o644);
      expect(() => readPrivateKeyFile(looseFile, "ed25519")).toThrow(/0600|insecure/);
      expect(() => readPrivateKeyFile(looseFile, "ed25519", { enforceMode: false })).not.toThrow();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }

    const wrongRecipient = generateX25519Keypair();
    const senderEd25519PrivateKey = peerAEdPriv;
    const ctx = {
      threadId: "mth_00000000000000000000000000000001",
      messageId: "mmsg_00000000000000000000000000000009",
      fromPrincipalId: "peer-a",
      toPrincipalId: "peer-b",
    };
    const env = encryptE2eeV1({
      plaintext: Buffer.from(JSON.stringify({ ok: true }), "utf8"),
      ...ctx,
      senderEd25519PrivateKey,
      recipientX25519Pubkey: kExpectedPeerBXPub,
    });
    const recipientX25519PrivateKey = wrongRecipient.privateKeyObject;
    expect(() =>
      decryptE2eeV1({
        envelope: env,
        ...ctx,
        expectedSenderEd25519Pubkey: kExpectedPeerAEdPub,
        recipientX25519PrivateKey,
      }),
    ).toThrow(/recipient_x25519_pubkey/);
    const otherEd = generateEd25519Keypair();
    const realRecipOpts = { recipientX25519PrivateKey: peerBXPriv };
    expect(() =>
      decryptE2eeV1({
        envelope: env,
        ...ctx,
        expectedSenderEd25519Pubkey: otherEd.publicKeyB64url,
        ...realRecipOpts,
      }),
    ).toThrow(/signature|pinned/i);

    const whKey = "whsec_" + Buffer.from(Array.from({ length: 32 }, (_, i) => 0x20 + i)).toString("base64");
    const verifier = createMailboxWebhookVerifier({ secret: whKey, nowSeconds: () => kVectorTimestamp });
    const badJsonBody = "{not-json";
    const badJsonSig = signStandardWebhook({
      secret: whKey,
      webhookId: "msg_bad_json",
      webhookTimestamp: kVectorTimestamp,
      rawBody: badJsonBody,
    });
    expect(() =>
      verifier.verify({
        headers: {
          "webhook-id": "msg_bad_json",
          "webhook-timestamp": kVectorTimestampStr,
          "webhook-signature": badJsonSig,
        },
        rawBody: badJsonBody,
      }),
    ).toThrow(/JSON/);
    const unsupportedBody = JSON.stringify({ type: "mailbox.unknown", data: {} });
    const unsupportedSig = signStandardWebhook({
      secret: whKey,
      webhookId: "msg_bad_type",
      webhookTimestamp: kVectorTimestamp,
      rawBody: unsupportedBody,
    });
    expect(() =>
      verifier.verify({
        headers: {
          "webhook-id": "msg_bad_type",
          "webhook-timestamp": kVectorTimestampStr,
          "webhook-signature": unsupportedSig,
        },
        rawBody: unsupportedBody,
      }),
    ).toThrow(/Unsupported/);
    expect(
      verifyStandardWebhook({
        secret: whKey,
        headers: {
          "webhook-id": "msg_expired",
          "webhook-timestamp": String(kVectorTimestamp - 600),
          "webhook-signature": unsupportedSig,
        },
        rawBody: unsupportedBody,
        nowSeconds: kVectorTimestamp,
      }).ok,
    ).toBe(false);

    const frames = [];
    const parser = createSseFrameParser({ onEvent: (f) => frames.push(f), maxBufferBytes: 128 });
    const emojiFrame = Buffer.from("event: mailbox.message\nid: 7\ndata: hi 🚀 ok\n\n", "utf8");
    const emojiIdx = emojiFrame.indexOf(0xf0);
    parser.feed(emojiFrame.subarray(0, emojiIdx + 2));
    parser.feed(emojiFrame.subarray(emojiIdx + 2));
    expect(frames).toHaveLength(1);
    expect(frames[0].data).toBe("hi 🚀 ok");
    parser.feed(Buffer.from("event: revoked\ndata: {\"reason\":\"partial\"", "utf8"));
    parser.flush();
    expect(frames).toHaveLength(1);
    expect(() => parser.feed("data: " + "x".repeat(200))).toThrow(/exceeded/);
  });
});
