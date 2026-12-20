const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const express = require("express");
const request = require("supertest");

const {
  kChannelIdOffset,
  kMaxRawChannelId,
  kDeepLinkLimitations,
  rawChannelIdToBotApiChatId,
  rawBasicGroupIdToBotApiChatId,
  classifyBotApiChatId,
  parseTelegramDeepLink,
} = require("../../lib/server/telegram-deep-link");
const { registerTelegramDirectoryRoutes } = require("../../lib/server/routes/telegram-directory");
const { createAgentAdminEnforcement } = require("../../lib/server/agent-admin/enforcement");
const manifest = require("../../lib/server/admin-manifest");

const kVectorsPath = path.join(
  __dirname,
  "..",
  "fixtures",
  "ghome-directory-289045",
  "telegram-discovery.v1.test-vectors.json",
);
const kExpectedVectorsSha256 =
  "d03fcf1053d5ce9552c80969a9fd4f66ad039db5f8e47d2887f2046d4a9b3544";

const loadFrozenVectors = () => {
  const raw = fs.readFileSync(kVectorsPath);
  const sha256 = crypto.createHash("sha256").update(raw).digest("hex");
  return { sha256, data: JSON.parse(raw.toString("utf8")) };
};

describe("PR-A0: 3-state Telegram deep-link paste parser", () => {
  it("loads the exact frozen GHOM-333 test-vectors fixture (verified SHA-256)", () => {
    const { sha256, data } = loadFrozenVectors();
    expect(sha256).toBe(kExpectedVectorsSha256);
    expect(data.contractVersion).toBe("telegram-discovery.v1");
    expect(data.syntheticOnly).toBe(true);
    expect(data.deepLinkVectors).toHaveLength(10);
  });

  it("passes 100% of frozen PR-A0 deepLinkVectors", () => {
    const { data } = loadFrozenVectors();
    for (const vector of data.deepLinkVectors) {
      const result = parseTelegramDeepLink(vector.input);
      expect(result.state, vector.input).toBe(vector.expectedState);
      expect(result.chatId, vector.input).toBe(vector.expectedChatId);
      if ("expectedThreadId" in vector) {
        expect(result.threadId, vector.input).toBe(vector.expectedThreadId);
      }
      if ("expectedMessageId" in vector) {
        expect(result.messageId, vector.input).toBe(vector.expectedMessageId);
      }
      if ("expectedCandidateId" in vector) {
        expect(result.candidateId, vector.input).toBe(vector.expectedCandidateId);
      }
      if ("needsConfirmation" in vector) {
        expect(result.needsConfirmation, vector.input).toBe(vector.needsConfirmation);
      }
      if (vector.expectedState === "unsupported" && vector.reason) {
        expect(result.reason, vector.input).toContain(vector.reason);
      }
    }
  });

  it("COO mandatory regression: converts 9-digit channel IDs via numeric BigInt formula, never string concat", () => {
    // 9-digit channel IDs: -(1_000_000_000_000n + BigInt(channelId))
    // Naive "-100" + "123456789" produces "-100123456789" (WRONG - 12 digits).
    // Official numeric conversion produces "-1000123456789" (CORRECT - 13 digits).
    const r123 = rawChannelIdToBotApiChatId("123456789");
    expect(r123.ok).toBe(true);
    expect(r123.chatId).toBe("-1000123456789");
    expect(r123.chatId).not.toBe("-100123456789");
    expect(parseTelegramDeepLink("https://t.me/c/123456789").chatId).toBe("-1000123456789");

    // Frozen GHOM-333 9-digit proof: 990001001 -> -1000990001001 (never -1009900001001 or -100990001001)
    const { data } = loadFrozenVectors();
    const proof9 = data.idFormula.nineDigitNumericProof;
    const r990 = rawChannelIdToBotApiChatId(proof9.rawChannelId);
    expect(r990.ok).toBe(true);
    expect(r990.chatId).toBe(proof9.expectedChatId);
    expect(r990.chatId).toBe("-1000990001001");
    expect(r990.chatId).not.toBe(proof9.wrongStringConcat);
    expect(r990.chatId).not.toBe("-100" + proof9.rawChannelId);

    // 10-digit channel ID proof: 1990001001 -> -1001990001001
    const proof10 = data.idFormula.tenDigitProof;
    const r1990 = rawChannelIdToBotApiChatId(proof10.rawChannelId);
    expect(r1990.ok).toBe(true);
    expect(r1990.chatId).toBe(proof10.expectedChatId);
    expect(r1990.chatId).toBe("-1001990001001");

    // Short channel IDs & exact Telegram numeric boundaries
    expect(rawChannelIdToBotApiChatId("1").chatId).toBe("-1000000000001");
    expect(rawChannelIdToBotApiChatId("42").chatId).toBe("-1000000000042");
    expect(rawChannelIdToBotApiChatId(kMaxRawChannelId).chatId).toBe("-1997852516352");
    expect(rawChannelIdToBotApiChatId(kMaxRawChannelId + 1n).ok).toBe(false);
    expect(kChannelIdOffset).toBe(1_000_000_000_000n);
  });

  it("rejects positive DM, secret chat, and monoforum ranges in classifyBotApiChatId", () => {
    const { data } = loadFrozenVectors();
    for (const rejected of data.idFormula.rejectedRanges) {
      const res = classifyBotApiChatId(rejected.chatId);
      expect(res.ok, rejected.chatId).toBe(false);
      expect(res.reason, rejected.chatId).toBe(rejected.reason);
    }
    expect(classifyBotApiChatId("-990001002")).toMatchObject({
      ok: true,
      kind: "basic_group",
      chatId: "-990001002",
    });
    expect(classifyBotApiChatId("-1000990001002")).toMatchObject({
      ok: true,
      kind: "channel_or_supergroup",
      chatId: "-1000990001002",
      rawChannelId: "990001002",
    });
    expect(rawBasicGroupIdToBotApiChatId("990001002").chatId).toBe("-990001002");
    expect(rawBasicGroupIdToBotApiChatId("1000000000000").ok).toBe(false);
  });

  it("handles host aliases, schemeless t.me links, malformed inputs, and honest limitations", () => {
    expect(parseTelegramDeepLink("t.me/c/990001001")).toMatchObject({
      ok: true,
      state: "reliable_group",
      chatId: "-1000990001001",
    });
    expect(parseTelegramDeepLink("https://telegram.me/c/990001001/42/109/")).toMatchObject({
      ok: true,
      state: "explicit_thread",
      chatId: "-1000990001001",
      threadId: 42,
      messageId: 109,
    });
    expect(parseTelegramDeepLink("https://t.me/c/990001001?thread=42")).toMatchObject({
      ok: true,
      state: "explicit_thread",
      chatId: "-1000990001001",
      threadId: 42,
      messageId: null,
    });
    expect(parseTelegramDeepLink("tg://privatepost?channel=990001001")).toMatchObject({
      ok: true,
      state: "reliable_group",
      chatId: "-1000990001001",
    });

    // Reject conflicting thread, spoofed hosts, leading zeros, joinchat, int32 overflow, and garbage
    for (const bad of [
      "",
      "   ",
      null,
      123,
      "https://evil.example/c/990001001",
      "https://user:pass@t.me/c/990001001",
      "https://t.me:8443/c/990001001",
      "https://t.me/c/0990001001",
      "https://t.me/c/0",
      "https://t.me/c/990001001//42",
      "https://t.me/c/990001001/42/109?thread=99",
      "https://t.me/c/990001001/109?thread=42&thread=43",
      "https://t.me/c/990001001/2147483648",
      "https://t.me/joinchat/AbCdEfGh",
      "tg://join?invite=AbCdEfGh",
      "tg://resolve?domain=public_example_group",
      "javascript:alert(1)",
      "https://t.me/c/990001001/42/109/extra",
      "https://t.me/c/990001001\n42",
    ]) {
      const res = parseTelegramDeepLink(bad);
      expect(res.ok, String(bad)).toBe(false);
      expect(res.state, String(bad)).toBe("unsupported");
      expect(res.chatId, String(bad)).toBeNull();
    }

    // Honest limitations: never overclaims deterministic topic extraction, zero API transfer, or zero licensing risk
    expect(kDeepLinkLimitations.deterministicTwoSegmentTopicExtraction).toBe(false);
    expect(kDeepLinkLimitations.resolvesTitlesWithoutBotApi).toBe(false);
    expect(kDeepLinkLimitations.supportsLegacyBasicGroups).toBe(false);
    expect(kDeepLinkLimitations.claimsZeroApiDataTransfer).toBe(false);
    expect(kDeepLinkLimitations.claimsZeroLicensingRisk).toBe(false);
  });

  it("enforces human-admin-only access (403 to AI agents), Cache-Control: private, no-store, and zero network calls on POST /api/telegram/directory/parse-link", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    try {
      const op = manifest.findOp("POST", "/api/telegram/directory/parse-link");
      expect(op?.id).toBe("telegram-directory.parse-link");
      expect(op?.tier).toBe("denied");

      const app = express();
      app.use(express.json());
      app.use((req, res, next) => {
        const role = req.get("x-test-role") || "human-admin";
        if (role === "unauth") return res.status(401).json({ error: "Unauthorized" });
        if (role === "agent") req.alphaclawActor = { type: "agent" };
        else if (role === "member") req.alphaclawIdentity = { kind: "member", memberId: "mem_1", role: "member" };
        else req.alphaclawIdentity = { kind: "legacy", memberId: null, role: "admin" };
        return next();
      });
      app.use(
        "/api",
        createAgentAdminEnforcement({
          resolveRequestActor: (req) => req.alphaclawActor || null,
        }),
      );
      registerTelegramDirectoryRoutes({
        app,
        requireAuth: (req, res, next) => next(),
        requireAdmin: (req, res, next) =>
          req.alphaclawActor?.type === "agent" || req.alphaclawIdentity?.role === "admin"
            ? next()
            : res.status(403).json({ ok: false, code: "admin_required" }),
      });

      const humanRes = await request(app)
        .post("/api/telegram/directory/parse-link")
        .set("x-test-role", "human-admin")
        .send({ url: "https://t.me/c/990001001/42" });
      expect(humanRes.status).toBe(200);
      expect(humanRes.headers["cache-control"]).toBe("private, no-store");
      expect(humanRes.body.displayOnly).toBe(true);
      expect(humanRes.body.messagingAuthorityAcquired).toBe(false);
      expect(humanRes.body.parsed).toMatchObject({
        state: "ambiguous_message_or_topic",
        chatId: "-1000990001001",
        threadId: null,
        candidateId: 42,
        needsConfirmation: true,
      });

      const agentRes = await request(app)
        .post("/api/telegram/directory/parse-link")
        .set("x-test-role", "agent")
        .send({ url: "https://t.me/c/990001001" });
      expect(agentRes.status).toBe(403);
      expect(agentRes.body.code).toBe("denied");

      const memberRes = await request(app)
        .post("/api/telegram/directory/parse-link")
        .set("x-test-role", "member")
        .send({ url: "https://t.me/c/990001001" });
      expect(memberRes.status).toBe(403);

      const unauthRes = await request(app)
        .post("/api/telegram/directory/parse-link")
        .set("x-test-role", "unauth")
        .send({ url: "https://t.me/c/990001001" });
      expect(unauthRes.status).toBe(401);

      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
