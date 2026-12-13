const os = require("os");
const path = require("path");
const express = require("express");
const request = require("supertest");

const {
  kActivitySessionLimit,
  kActivityTimeoutMs,
  kTranscriptTailLimit,
  kMaxTranscriptInspections,
  summarizeActiveSessions,
  readGatewayActivity,
  createGatewayActivityReader,
  isOpenClawBackgroundArtifactMessage,
  extractTranscriptMessageTimestampMs,
  evaluateTranscriptTailForQuietWindow,
  readDeferredRestartProbe,
} = require("../../lib/server/gateway-activity");
const { registerSystemRoutes } = require("../../lib/server/routes/system");
const manifest = require("../../lib/server/admin-manifest");

const makeRow = (sessionKey, fields = {}) => ({ key: sessionKey, ...fields });

describe("gateway-activity", () => {
  describe("summarizeActiveSessions", () => {
    it("returns zero counts and null oldestRunAgeMs when no active runs exist", () => {
      const result = summarizeActiveSessions(
        {
          sessions: [
            makeRow("agent:main:main", { hasActiveRun: false, startedAt: 1_000 }),
          ],
          hasMore: false,
        },
        { observedAtMs: 50_000 },
      );
      expect(result).toEqual({
        activeRunCount: 0,
        activeSessionCount: 0,
        runCountExact: true,
        oldestRunAgeMs: null,
        byKind: {},
        byChannel: {},
        truncated: false,
      });
    });

    it("aggregates active runs, global/unknown scopes, oldest age, breakdowns, and truncated/exact flags", () => {
      const now = 200_000;
      const result = summarizeActiveSessions(
        {
          sessions: [
            makeRow("agent:main:telegram:group:-10042:topic:42", {
              hasActiveRun: true,
              activeRunIds: ["run-a", "run-b"],
              startedAt: 140_000,
            }),
            makeRow("agent:main:telegram:direct:9988", {
              hasActiveRun: true,
              activeRunIds: ["run-c"],
              startedAt: 190_000,
            }),
            makeRow("agent:main:discord:channel:7778", {
              hasActiveRun: true,
              startedAt: 120_000,
            }),
            makeRow("agent:main:relay-peerbox:lane-ops", {
              hasActiveRun: true,
              activeRunIds: ["run-d"],
              startedAt: 205_000,
            }),
            makeRow("agent:main:subagent:abc", {
              hasActiveRun: true,
              activeRunIds: ["run-e"],
            }),
            makeRow("agent:main:cron:nightly", {
              hasActiveRun: true,
              activeRunIds: ["run-f"],
              startedAt: 199_000,
            }),
            makeRow("agent:main:main", {
              hasActiveRun: true,
              activeRunIds: ["run-g"],
              startedAt: 195_000,
            }),
            makeRow("global", {
              hasActiveRun: true,
              activeRunIds: ["run-global"],
              startedAt: 196_000,
            }),
            makeRow("unknown", {
              hasActiveRun: true,
              activeRunIds: ["run-unknown"],
              startedAt: 197_000,
            }),
            makeRow("agent:main:customchat:dm:user-1", {
              hasActiveRun: true,
              deliveryContext: { channel: "custom-plugin-private" },
              startedAt: 198_000,
            }),
            makeRow("agent:main:telegram:group:-10042:topic:99", {
              hasActiveRun: false,
              startedAt: 1_000,
            }),
          ],
          hasMore: true,
        },
        { observedAtMs: now },
      );

      expect(result).toEqual({
        activeRunCount: 11,
        activeSessionCount: 10,
        runCountExact: false,
        oldestRunAgeMs: 80_000,
        byKind: {
          channel: 1,
          cron: 1,
          direct: 1,
          dm: 1,
          global: 1,
          other: 1,
          relay: 1,
          subagent: 1,
          "telegram-dm": 1,
          "telegram-topic": 2,
        },
        byChannel: {
          cron: 1,
          discord: 1,
          internal: 3,
          other: 1,
          relay: 1,
          subagent: 1,
          telegram: 3,
        },
        truncated: true,
      });
    });

    it("marks runCountExact false when an active row omits or empties activeRunIds", () => {
      const result = summarizeActiveSessions(
        {
          sessions: [
            makeRow("global", { hasActiveRun: true, activeRunIds: [], startedAt: 95_000 }),
          ],
          hasMore: false,
        },
        { observedAtMs: 100_000 },
      );
      expect(result).toEqual({
        activeRunCount: 1,
        activeSessionCount: 1,
        runCountExact: false,
        oldestRunAgeMs: 5_000,
        byKind: { global: 1 },
        byChannel: { internal: 1 },
        truncated: false,
      });
    });

    it("clamps future startedAt timestamps to 0ms", () => {
      const result = summarizeActiveSessions(
        {
          sessions: [makeRow("agent:main:main", { hasActiveRun: true, activeRunIds: ["r1"], startedAt: 105_000 })],
        },
        { observedAtMs: 100_000 },
      );
      expect(result.oldestRunAgeMs).toBe(0);
      expect(result.runCountExact).toBe(true);
    });

    it("never leaks session keys, chat/topic IDs, peer names, titles, run IDs, or message content", () => {
      const sensitive = [
        "-10042",
        "topic:9876",
        "9876",
        "hiddenpeer",
        "private-lane",
        "run-opaque-id-42",
        "Private Group Title",
        "Alice Display Name",
        "Sensitive Topic Name",
        "private user prompt text",
        "custom-plugin-with-pii",
      ];
      const result = summarizeActiveSessions(
        {
          sessions: [
            makeRow("agent:main:telegram:group:-10042:topic:9876", {
              sessionId: "sess-1",
              hasActiveRun: true,
              activeRunIds: ["run-opaque-id-42"],
              startedAt: 10_000,
              subject: "Private Group Title",
              displayName: "Alice Display Name",
              topicName: "Sensitive Topic Name",
              lastMessage: "private user prompt text",
            }),
            makeRow("agent:main:relay-hiddenpeer:lane-private-lane", {
              hasActiveRun: true,
              startedAt: 15_000,
            }),
            makeRow("agent:main:custom-plugin-with-pii:direct:u1", {
              hasActiveRun: true,
              channel: "custom-plugin-with-pii",
              startedAt: 15_000,
            }),
          ],
        },
        { observedAtMs: 30_000 },
      );

      const serialized = JSON.stringify(result);
      for (const marker of sensitive) {
        expect(serialized).not.toContain(marker);
      }
      expect(result.activeRunCount).toBe(3);
      expect(result.byChannel).toEqual({ other: 1, relay: 1, telegram: 1 });
    });
  });

  describe("readGatewayActivity", () => {
    it("returns not_onboarded without calling gateway RPC", async () => {
      const clawCmd = vi.fn();
      const result = await readGatewayActivity({
        clawCmd,
        isOnboarded: () => false,
        isGatewayRunning: vi.fn(async () => true),
        nowMs: () => 1234,
      });
      expect(clawCmd).not.toHaveBeenCalled();
      expect(result).toEqual({
        ok: true,
        available: false,
        reason: "not_onboarded",
        gatewayRunning: false,
        activeRunCount: 0,
        activeSessionCount: 0,
        runCountExact: true,
        oldestRunAgeMs: null,
        byKind: {},
        byChannel: {},
        truncated: false,
        observedAtMs: 1234,
      });
    });

    it("returns gateway_stopped with null counts (never fabricated 0) when gateway probe fails", async () => {
      const clawCmd = vi.fn();
      const result = await readGatewayActivity({
        clawCmd,
        isOnboarded: () => true,
        isGatewayRunning: async () => false,
        nowMs: () => 2345,
      });
      expect(clawCmd).not.toHaveBeenCalled();
      expect(result).toEqual({
        ok: true,
        available: false,
        reason: "gateway_stopped",
        gatewayRunning: false,
        activeRunCount: null,
        activeSessionCount: null,
        runCountExact: false,
        oldestRunAgeMs: null,
        byKind: {},
        byChannel: {},
        truncated: false,
        observedAtMs: 2345,
      });
    });

    it("fails honestly with null counts when clawCmd is missing, fails, or returns malformed/non-array JSON", async () => {
      const cases = [
        null,
        vi.fn(async () => ({ ok: false, stdout: "", stderr: "timeout" })),
        vi.fn(async () => ({ ok: true, stdout: "not-json", stderr: "" })),
        vi.fn(async () => ({ ok: true, stdout: JSON.stringify({ sessions: null }), stderr: "" })),
      ];
      for (const clawCmd of cases) {
        const result = await readGatewayActivity({
          clawCmd,
          isOnboarded: () => true,
          isGatewayRunning: async () => true,
          nowMs: () => 3456,
        });
        expect(result).toEqual({
          ok: true,
          available: false,
          reason: "rpc_unavailable",
          gatewayRunning: true,
          activeRunCount: null,
          activeSessionCount: null,
          runCountExact: false,
          oldestRunAgeMs: null,
          byKind: {},
          byChannel: {},
          truncated: false,
          observedAtMs: 3456,
        });
      }
    });

    it("queries sessions.list with activeOnly, includeGlobal, includeUnknown, compact rowMode, and timeout", async () => {
      const clawCmd = vi.fn(async () => ({
        ok: true,
        stdout: JSON.stringify({
          sessions: [
            makeRow("global", {
              hasActiveRun: true,
              activeRunIds: ["run-global-1"],
              startedAt: 90_000,
            }),
          ],
          hasMore: false,
        }),
        stderr: "",
      }));
      const result = await readGatewayActivity({
        clawCmd,
        isOnboarded: () => true,
        isGatewayRunning: async () => true,
        nowMs: () => 100_000,
      });
      expect(clawCmd).toHaveBeenCalledTimes(1);
      const [cmd, opts] = clawCmd.mock.calls[0];
      expect(cmd).toContain("sessions.list");
      expect(cmd).toContain(`"activeOnly":true`);
      expect(cmd).toContain(`"includeGlobal":true`);
      expect(cmd).toContain(`"includeUnknown":true`);
      expect(cmd).toContain(`"limit":${kActivitySessionLimit}`);
      expect(cmd).toContain(`"rowMode":"compact"`);
      expect(opts).toMatchObject({ quiet: true, timeoutMs: kActivityTimeoutMs });
      expect(result).toEqual({
        ok: true,
        available: true,
        reason: null,
        gatewayRunning: true,
        activeRunCount: 1,
        activeSessionCount: 1,
        runCountExact: true,
        oldestRunAgeMs: 10_000,
        byKind: { global: 1 },
        byChannel: { internal: 1 },
        truncated: false,
        observedAtMs: 100_000,
      });
    });

    it("coalesces concurrent readers single-flight without caching stale results", async () => {
      let releaseRpc;
      let calls = 0;
      const clawCmd = vi.fn(async () => {
        calls += 1;
        const count = calls;
        if (count === 1) {
          await new Promise((resolve) => {
            releaseRpc = resolve;
          });
        }
        return {
          ok: true,
          stdout: JSON.stringify({
            sessions:
              count === 1
                ? [makeRow("agent:main:main", { hasActiveRun: true, activeRunIds: ["r1"], startedAt: 90_000 })]
                : [],
            hasMore: false,
          }),
          stderr: "",
        };
      });
      const readActivity = createGatewayActivityReader({
        clawCmd,
        isOnboarded: () => true,
        isGatewayRunning: async () => true,
        nowMs: () => 100_000,
      });

      const p1 = readActivity();
      const p2 = readActivity();
      await Promise.resolve();
      await Promise.resolve();
      releaseRpc();
      const [r1, r2] = await Promise.all([p1, p2]);
      expect(clawCmd).toHaveBeenCalledTimes(1);
      expect(r1).toEqual(r2);
      expect(r1.activeRunCount).toBe(1);

      // Next call after settlement probes fresh state (no stale cache).
      const r3 = await readActivity();
      expect(clawCmd).toHaveBeenCalledTimes(2);
      expect(r3.activeRunCount).toBe(0);
    });
  });

  describe("GET /api/gateway/activity route & admin-manifest", () => {
    it("is classified as a safe read-only op in the admin manifest", () => {
      const op = manifest.findOp("GET", "/api/gateway/activity");
      expect(op).toMatchObject({
        id: "system.gateway-activity",
        method: "GET",
        path: "/api/gateway/activity",
        tier: "safe",
      });
    });

    it("serves no-store privacy-safe activity JSON from registerSystemRoutes", async () => {
      const app = express();
      app.use(express.json());
      const fixedNow = 500_000;
      const nowSpy = vi.spyOn(Date, "now").mockReturnValue(fixedNow);
      try {
        const clawCmd = vi.fn(async () => ({
          ok: true,
          stdout: JSON.stringify({
            sessions: [
              makeRow("agent:main:telegram:group:-10042:topic:42", {
                hasActiveRun: true,
                activeRunIds: ["run-live-1"],
                startedAt: fixedNow - 15_000,
                subject: "Private Room",
              }),
            ],
            hasMore: false,
          }),
          stderr: "",
        }));
        registerSystemRoutes({
          app,
          fs: {
            existsSync: vi.fn(() => false),
            readFileSync: vi.fn(() => {
              throw new Error("missing");
            }),
            statSync: vi.fn(() => ({ mtimeMs: 1, size: 1 })),
            writeFileSync: vi.fn(),
            mkdirSync: vi.fn(),
            rmSync: vi.fn(),
          },
          readEnvFile: vi.fn(() => []),
          writeEnvFile: vi.fn(),
          reloadEnv: vi.fn(() => true),
          kKnownVars: [],
          kKnownKeys: new Set(),
          kSystemVars: new Set(),
          syncChannelConfig: vi.fn(),
          isGatewayRunning: vi.fn(async () => true),
          isOnboarded: vi.fn(() => true),
          getChannelStatus: vi.fn(() => ({})),
          openclawVersionService: { readOpenclawVersion: vi.fn(() => "2026.12.4") },
          alphaclawVersionService: {
            readAlphaclawVersion: vi.fn(() => "0.10.384"),
            getVersionStatus: vi.fn(async () => ({ ok: true })),
            getReleaseNotes: vi.fn(async () => ({ ok: true })),
            performSelfUpdate: vi.fn(async () => ({ ok: true })),
          },
          kAlphaclawGithubReleasesBaseUrl: "https://github.com/chrysb/alphaclaw/releases/tag",
          clawCmd,
          restartGateway: vi.fn(async () => {}),
          OPENCLAW_DIR: path.join(os.tmpdir(), "unused-openclaw-activity-test"),
          restartRequiredState: {
            getSnapshot: vi.fn(async () => ({ restartRequired: false })),
            markRequired: vi.fn(),
            clearRequired: vi.fn(),
          },
          topicRegistry: null,
          authProfiles: { list: vi.fn(() => []) },
          watchdog: { getStatus: vi.fn(() => ({})), getSettings: vi.fn(() => ({})) },
          doctorService: { getStatus: vi.fn(() => ({})) },
          ensureGatewayProxyConfig: vi.fn(),
          getBaseUrl: () => "http://localhost:3000",
        });

        const res = await request(app).get("/api/gateway/activity");
        expect(res.status).toBe(200);
        expect(res.headers["cache-control"]).toBe("no-store");
        expect(res.body).toEqual({
          ok: true,
          available: true,
          reason: null,
          gatewayRunning: true,
          activeRunCount: 1,
          activeSessionCount: 1,
          runCountExact: true,
          oldestRunAgeMs: 15_000,
          byKind: { "telegram-topic": 1 },
          byChannel: { telegram: 1 },
          truncated: false,
          observedAtMs: fixedNow,
        });
        expect(JSON.stringify(res.body)).not.toContain("Private Room");
        expect(JSON.stringify(res.body)).not.toContain("-10042");
        expect(JSON.stringify(res.body)).not.toContain("run-live-1");
      } finally {
        nowSpy.mockRestore();
      }
    });
  });

  describe("readDeferredRestartProbe background-result transcript-tail disambiguation", () => {
    const kNow = 1_750_000_000_000;
    const kQuietMs = 10 * 60_000;
    const kPreflightSafe = { safe: true, counts: { totalActive: 0 }, blockers: [] };

    const makeAutomationArtifact = (timestamp, text = "cron check completed") => ({
      role: "assistant",
      api: "openclaw-transcript",
      provider: "openclaw",
      model: "automation-result",
      content: [{ type: "text", text }],
      timestamp,
    });

    const makeDeliveryMirror = (
      timestamp,
      { text = "mirrored update", kind = "cron-direct-delivery-context" } = {},
    ) => ({
      role: "assistant",
      api: "openai-responses",
      provider: "openclaw",
      model: "delivery-mirror",
      ...(kind !== null ? { openclawDeliveryMirror: { kind } } : {}),
      content: [{ type: "text", text }],
      timestamp,
    });

    const makeUserMsg = (timestamp, text = "check status") => ({
      role: "user",
      content: [{ type: "text", text }],
      timestamp,
    });

    const makeNormalAssistantMsg = (timestamp, text = "all good") => ({
      role: "assistant",
      provider: "anthropic",
      model: "claude-opus-4-6",
      content: [{ type: "text", text }],
      timestamp,
    });

    it("classifies OpenClaw background artifacts strictly and parses message and record timestamps safely", () => {
      expect(isOpenClawBackgroundArtifactMessage(makeAutomationArtifact(kNow))).toBe(true);
      expect(isOpenClawBackgroundArtifactMessage(makeDeliveryMirror(kNow, { kind: "cron-direct-delivery-context" }))).toBe(true);
      expect(isOpenClawBackgroundArtifactMessage(makeDeliveryMirror(kNow, { kind: "subagent-completion-direct" }))).toBe(true);
      // Foreground human-turn and unlabeled delivery-mirror messages MUST fail closed
      for (const fgKind of [
        "channel-final",
        "channel-final-suppressed",
        "message-tool-source-reply",
        "model-fallback",
        "plugin-notice",
        null,
      ]) {
        expect(isOpenClawBackgroundArtifactMessage(makeDeliveryMirror(kNow, { kind: fgKind }))).toBe(false);
      }
      expect(isOpenClawBackgroundArtifactMessage(makeUserMsg(kNow))).toBe(false);
      expect(isOpenClawBackgroundArtifactMessage(makeNormalAssistantMsg(kNow))).toBe(false);
      expect(
        isOpenClawBackgroundArtifactMessage({
          role: "assistant",
          provider: "openclaw",
          model: "gateway-injected",
          timestamp: kNow,
        }),
      ).toBe(false);
      expect(
        isOpenClawBackgroundArtifactMessage({
          role: "assistant",
          provider: "openclaw",
          model: "command",
          timestamp: kNow,
        }),
      ).toBe(false);
      expect(
        isOpenClawBackgroundArtifactMessage({
          role: "toolResult",
          provider: "openclaw",
          model: "automation-result",
          timestamp: kNow,
        }),
      ).toBe(false);

      expect(extractTranscriptMessageTimestampMs({ timestamp: kNow })).toBe(kNow);
      expect(extractTranscriptMessageTimestampMs({ timestamp: new Date(kNow).toISOString() })).toBe(kNow);
      expect(extractTranscriptMessageTimestampMs({ timestamp: String(kNow) })).toBe(kNow);
      expect(extractTranscriptMessageTimestampMs({ __openclaw: { recordTimestampMs: kNow } })).toBe(kNow);
      expect(extractTranscriptMessageTimestampMs({ timestamp: null, __openclaw: { recordTimestampMs: kNow } })).toBe(kNow);
      expect(extractTranscriptMessageTimestampMs({ timestamp: "", __openclaw: { recordTimestampMs: kNow } })).toBe(kNow);
      // Uses max(message.timestamp, __openclaw.recordTimestampMs) when both exist
      expect(
        extractTranscriptMessageTimestampMs({
          timestamp: kNow - 11 * 60_000,
          __openclaw: { recordTimestampMs: kNow - 60_000 },
        }),
      ).toBe(kNow - 60_000);
      // Rejects Unix-seconds numbers, year strings, zero, and malformed values
      expect(extractTranscriptMessageTimestampMs({ timestamp: 1_797_149_541 })).toBeNull();
      expect(extractTranscriptMessageTimestampMs({ timestamp: "2026" })).toBeNull();
      expect(extractTranscriptMessageTimestampMs({ timestamp: "not-a-timestamp" })).toBeNull();
      expect(extractTranscriptMessageTimestampMs({ timestamp: 0 })).toBeNull();
      expect(extractTranscriptMessageTimestampMs({ timestamp: 0, __openclaw: { recordTimestampMs: kNow } })).toBeNull();
      expect(extractTranscriptMessageTimestampMs({})).toBeNull();

      // Fails closed whenever the returned tail does not strictly predate quietCutoffMs
      // (covering post-reset replacement transcripts at seq 1, exact cutoff equality, brand-new sessions, and byte-capped tails)
      const byteTruncated = evaluateTranscriptTailForQuietWindow(
        [{ ...makeAutomationArtifact(kNow - 60_000), __openclaw: { seq: 42 } }],
        { quietCutoffMs: kNow - kQuietMs, candidateTs: kNow - 60_000, sampleNow: kNow },
      );
      expect(byteTruncated).toMatchObject({ discounted: false, reason: "tail_does_not_predate_cutoff" });

      const postResetShortTail = evaluateTranscriptTailForQuietWindow(
        [{ ...makeAutomationArtifact(kNow - 60_000), __openclaw: { seq: 1 } }],
        { quietCutoffMs: kNow - kQuietMs, candidateTs: kNow - 60_000, sampleNow: kNow },
      );
      expect(postResetShortTail).toMatchObject({ discounted: false, reason: "tail_does_not_predate_cutoff" });

      const exactBoundaryTail = evaluateTranscriptTailForQuietWindow(
        [makeAutomationArtifact(kNow - kQuietMs), makeAutomationArtifact(kNow - 60_000)],
        { quietCutoffMs: kNow - kQuietMs, candidateTs: kNow - 60_000, sampleNow: kNow },
      );
      expect(exactBoundaryTail).toMatchObject({ discounted: false, reason: "tail_does_not_predate_cutoff" });

      // Fails closed when no artifact actually exists inside [quietCutoffMs, now] (e.g. silent slash command)
      const noRecentArtifact = evaluateTranscriptTailForQuietWindow(
        [makeUserMsg(kNow - 20 * 60_000)],
        { quietCutoffMs: kNow - kQuietMs, candidateTs: kNow - 60_000, sampleNow: kNow },
      );
      expect(noRecentArtifact).toMatchObject({ discounted: false, reason: "no_recent_artifact" });

      // Fails closed on ANY unexplained candidateTs mismatch: both 4s after an artifact (silent command)
      // and when a newer artifact lands after an earlier silent-command candidateTs
      const silentCmdAfterCron = evaluateTranscriptTailForQuietWindow(
        [makeUserMsg(kNow - 20 * 60_000), makeAutomationArtifact(kNow - 60_000)],
        { quietCutoffMs: kNow - kQuietMs, candidateTs: kNow - 56_000, sampleNow: kNow },
      );
      expect(silentCmdAfterCron).toMatchObject({ discounted: false, reason: "candidate_timestamp_mismatch" });

      const newerCronAfterSilentCmd = evaluateTranscriptTailForQuietWindow(
        [makeUserMsg(kNow - 20 * 60_000), makeAutomationArtifact(kNow - 5_000)],
        { quietCutoffMs: kNow - kQuietMs, candidateTs: kNow - 60_000, sampleNow: kNow },
      );
      expect(newerCronAfterSilentCmd).toMatchObject({ discounted: false, reason: "candidate_timestamp_mismatch" });

      // Two back-to-back cron artifacts where the first matches candidateTs still discounts cleanly
      const concurrentSecondCron = evaluateTranscriptTailForQuietWindow(
        [
          makeUserMsg(kNow - 20 * 60_000),
          makeAutomationArtifact(kNow - 60_000),
          makeAutomationArtifact(kNow - 5_000),
        ],
        { quietCutoffMs: kNow - kQuietMs, candidateTs: kNow - 60_000, sampleNow: kNow },
      );
      expect(concurrentSecondCron).toMatchObject({
        discounted: true,
        effectiveHumanTs: kNow - 20 * 60_000,
        reason: "background_artifacts_only",
      });

      // Delayed human turn whose message.timestamp predates quietCutoffMs while __openclaw.recordTimestampMs
      // is inside the quiet window MUST fail closed and surface observedHumanTs = recordTimestampMs
      const delayedUserTurn = evaluateTranscriptTailForQuietWindow(
        [
          {
            ...makeUserMsg(kNow - 11 * 60_000),
            __openclaw: { recordTimestampMs: kNow - 60_000 },
          },
          makeAutomationArtifact(kNow - 30_000),
        ],
        { quietCutoffMs: kNow - kQuietMs, candidateTs: kNow - 30_000, sampleNow: kNow },
      );
      expect(delayedUserTurn).toMatchObject({
        discounted: false,
        observedHumanTs: kNow - 60_000,
        reason: "recent_non_artifact",
      });
    });

    it("discounts a Telegram forum topic bumped within 2m solely by automation-result / delivery-mirror artifacts and settles quiet: true", async () => {
      const topicKey = "agent:main:telegram:group:-100999:topic:42";
      const oldUserTs = kNow - 25 * 60_000;
      const oldAssistantTs = kNow - 24 * 60_000;
      const recentCronTs = kNow - 2 * 60_000;
      const recentMirrorTs = kNow - 90_000;
      const rpcCalls = [];

      const readGatewayRpc = vi.fn(async (method, params) => {
        rpcCalls.push({ method, params });
        if (method === "sessions.list") {
          return {
            sessions: [
              makeRow(topicKey, { lastInteractionAt: recentMirrorTs, lastActivityAt: recentMirrorTs }),
              makeRow("agent:main:telegram:dm:100", { lastInteractionAt: kNow - 40 * 60_000 }),
            ],
            hasMore: false,
          };
        }
        if (method === "sessions.get") {
          expect(params).toEqual({ key: topicKey, limit: kTranscriptTailLimit });
          return {
            messages: [
              makeUserMsg(oldUserTs, "sensitive prompt text should never leak"),
              makeNormalAssistantMsg(oldAssistantTs),
              makeAutomationArtifact(recentCronTs),
              makeDeliveryMirror(recentMirrorTs),
            ],
          };
        }
        if (method === "gateway.restart.preflight") return kPreflightSafe;
        throw new Error(`unexpected rpc ${method}`);
      });

      const probe = await readDeferredRestartProbe(
        {
          readGatewayRpc,
          isGatewayRunning: async () => true,
          isOnboarded: () => true,
          getChatActivityCounts: () => ({ live: 0 }),
          nowMs: () => kNow,
        },
        { quietMs: kQuietMs },
      );

      expect(probe.available).toBe(true);
      expect(probe.quiet).toBe(true);
      expect(probe.blockedBy).toEqual([]);
      expect(probe.lastHumanInteractionAt).toBe(oldAssistantTs);
      expect(probe.humanQuietAgeMs).toBe(24 * 60_000);
      expect(probe.quietRemainingMs).toBe(0);
      // Fast path: only the topic inside quietCutoffMs was inspected; the 40m-old DM skipped sessions.get
      expect(rpcCalls.filter((c) => c.method === "sessions.get")).toHaveLength(1);
      // Privacy: session key, topic id, and transcript text never leak in probe result
      const serialized = JSON.stringify(probe);
      expect(serialized).not.toContain("-100999");
      expect(serialized).not.toContain("topic:42");
      expect(serialized).not.toContain("sensitive prompt text");
    });

    it("discounts an artifact-only topic whose tail reaches before quietCutoffMs, but fails closed on a short post-reset transcript inside the quiet window", async () => {
      const longCronTopicKey = "agent:main:telegram:group:-100999:topic:88";
      const resetTopicKey = "agent:main:telegram:group:-100999:topic:77";
      const longTail = Array.from({ length: kTranscriptTailLimit }, (_, i) =>
        makeAutomationArtifact(kNow - (kTranscriptTailLimit - i) * 60_000),
      );

      const quietProbe = await readDeferredRestartProbe(
        {
          readGatewayRpc: async (method, params) => {
            if (method === "sessions.list") {
              return {
                sessions: [makeRow(longCronTopicKey, { lastInteractionAt: kNow - 60_000 })],
                hasMore: false,
              };
            }
            if (method === "sessions.get") {
              expect(params.key).toBe(longCronTopicKey);
              return { messages: longTail };
            }
            if (method === "gateway.restart.preflight") return kPreflightSafe;
            throw new Error(`unexpected rpc ${method}`);
          },
          isGatewayRunning: async () => true,
          isOnboarded: () => true,
          getChatActivityCounts: () => ({ live: 0 }),
          nowMs: () => kNow,
        },
        { quietMs: kQuietMs },
      );
      expect(quietProbe.quiet).toBe(true);
      expect(quietProbe.blockedBy).toEqual([]);
      expect(quietProbe.lastHumanInteractionAt).toBeNull();
      expect(quietProbe.quietRemainingMs).toBe(0);

      // Post-reset / fresh replacement session with only 1-2 artifacts inside [quietCutoffMs, now]
      // (seq: 1) MUST fail closed so a recent human turn + same-key reset cannot be masked.
      const postResetProbe = await readDeferredRestartProbe(
        {
          readGatewayRpc: async (method, params) => {
            if (method === "sessions.list") {
              return {
                sessions: [
                  makeRow(resetTopicKey, {
                    createdAt: kNow - 60 * 60_000,
                    lastInteractionAt: kNow - 2 * 60_000,
                  }),
                ],
                hasMore: false,
              };
            }
            if (method === "sessions.get") {
              expect(params.key).toBe(resetTopicKey);
              return {
                messages: [
                  { ...makeAutomationArtifact(kNow - 2 * 60_000), __openclaw: { seq: 1 } },
                ],
              };
            }
            if (method === "gateway.restart.preflight") return kPreflightSafe;
            throw new Error(`unexpected rpc ${method}`);
          },
          isGatewayRunning: async () => true,
          isOnboarded: () => true,
          getChatActivityCounts: () => ({ live: 0 }),
          nowMs: () => kNow,
        },
        { quietMs: kQuietMs },
      );
      expect(postResetProbe.quiet).toBe(false);
      expect(postResetProbe.blockedBy).toEqual(["recent_human_activity"]);
      expect(postResetProbe.lastHumanInteractionAt).toBe(kNow - 2 * 60_000);
      expect(postResetProbe.quietRemainingMs).toBe(8 * 60_000);
    });

    it("continues scanning past a discounted background-bumped topic (same-page and cross-page) and catches a real human DM sitting behind it", async () => {
      const bumpedTopic = "agent:main:telegram:group:-1001:topic:10";
      const realDm = "agent:main:telegram:dm:2002";
      const olderTopic = "agent:main:telegram:group:-1001:topic:30";
      const allRows = [
        makeRow(bumpedTopic, { lastInteractionAt: kNow - 60_000 }),
        makeRow(realDm, { lastInteractionAt: kNow - 3 * 60_000 }),
        makeRow(olderTopic, { lastInteractionAt: kNow - 4 * 60_000 }),
      ];

      for (const pageLimit of [200, 1]) {
        const inspectedKeys = [];
        const readGatewayRpc = vi.fn(async (method, params) => {
          if (method === "sessions.list") {
            const slice = allRows.slice(params.offset, params.offset + params.limit);
            const nextOffset = params.offset + slice.length;
            return {
              sessions: slice,
              hasMore: nextOffset < allRows.length,
              nextOffset: nextOffset < allRows.length ? nextOffset : null,
            };
          }
          if (method === "sessions.get") {
            inspectedKeys.push(params.key);
            if (params.key === bumpedTopic) {
              return {
                messages: [
                  makeUserMsg(kNow - 30 * 60_000),
                  makeAutomationArtifact(kNow - 60_000),
                ],
              };
            }
            if (params.key === realDm) {
              return {
                messages: [
                  makeUserMsg(kNow - 3 * 60_000),
                  makeNormalAssistantMsg(kNow - 3 * 60_000 + 500),
                ],
              };
            }
            throw new Error(`should not inspect older row ${params.key} after real human DM already matched`);
          }
          if (method === "gateway.restart.preflight") return kPreflightSafe;
          throw new Error(`unexpected rpc ${method}`);
        });

        const probe = await readDeferredRestartProbe(
          {
            readGatewayRpc,
            isGatewayRunning: async () => true,
            isOnboarded: () => true,
            getChatActivityCounts: () => ({ live: 0 }),
            nowMs: () => kNow,
            pageLimit,
          },
          { quietMs: kQuietMs },
        );

        expect(probe.quiet).toBe(false);
        expect(probe.blockedBy).toEqual(["recent_human_activity"]);
        expect(probe.lastHumanInteractionAt).toBe(kNow - 3 * 60_000 + 500);
        expect(probe.quietRemainingMs).toBe(7 * 60_000 + 500);
        expect(inspectedKeys).toEqual([bumpedTopic, realDm]);
      }
    });

    it("never discounts a topic that has both a background artifact and a real user turn, normal assistant turn, toolResult, or injected/command message within the quiet window", async () => {
      const topicKey = "agent:main:telegram:group:-1001:topic:55";
      const mixedScenarios = [
        [makeUserMsg(kNow - 25 * 60_000), makeUserMsg(kNow - 5 * 60_000), makeAutomationArtifact(kNow - 60_000)],
        [makeUserMsg(kNow - 25 * 60_000), makeNormalAssistantMsg(kNow - 4 * 60_000), makeAutomationArtifact(kNow - 60_000)],
        [
          makeUserMsg(kNow - 25 * 60_000),
          { role: "toolResult", content: [{ type: "text", text: "ok" }], timestamp: kNow - 3 * 60_000 },
          makeAutomationArtifact(kNow - 60_000),
        ],
        [
          makeUserMsg(kNow - 25 * 60_000),
          { role: "assistant", provider: "openclaw", model: "gateway-injected", timestamp: kNow - 3 * 60_000 },
          makeAutomationArtifact(kNow - 60_000),
        ],
        [
          makeUserMsg(kNow - 25 * 60_000),
          { role: "assistant", provider: "openclaw", model: "command", timestamp: kNow - 3 * 60_000 },
          makeAutomationArtifact(kNow - 60_000),
        ],
      ];

      for (const messages of mixedScenarios) {
        const probe = await readDeferredRestartProbe(
          {
            readGatewayRpc: async (method) => {
              if (method === "sessions.list") {
                return { sessions: [makeRow(topicKey, { lastInteractionAt: kNow - 60_000 })], hasMore: false };
              }
              if (method === "sessions.get") return { messages };
              return kPreflightSafe;
            },
            isGatewayRunning: async () => true,
            isOnboarded: () => true,
            getChatActivityCounts: () => ({ live: 0 }),
            nowMs: () => kNow,
          },
          { quietMs: kQuietMs },
        );
        expect(probe.quiet).toBe(false);
        expect(probe.blockedBy).toEqual(["recent_human_activity"]);
        expect(probe.lastHumanInteractionAt).toBe(kNow - 60_000);
      }
    });

    it("fails closed when the returned 20-message tail is truncated inside [quietCutoffMs, now] even if all 20 messages are artifacts", async () => {
      const topicKey = "agent:main:telegram:group:-1001:topic:99";
      const truncatedArtifacts = Array.from({ length: kTranscriptTailLimit }, (_, i) =>
        makeAutomationArtifact(kNow - (kTranscriptTailLimit - i) * 10_000),
      );
      const probe = await readDeferredRestartProbe(
        {
          readGatewayRpc: async (method) => {
            if (method === "sessions.list") {
              return { sessions: [makeRow(topicKey, { lastInteractionAt: kNow - 10_000 })], hasMore: false };
            }
            if (method === "sessions.get") return { messages: truncatedArtifacts };
            return kPreflightSafe;
          },
          isGatewayRunning: async () => true,
          isOnboarded: () => true,
          getChatActivityCounts: () => ({ live: 0 }),
          nowMs: () => kNow,
        },
        { quietMs: kQuietMs },
      );

      expect(probe.quiet).toBe(false);
      expect(probe.blockedBy).toEqual(["recent_human_activity"]);
      expect(probe.lastHumanInteractionAt).toBe(kNow - 10_000);
    });

    it("fails closed on sessions.get RPC error, timeout, malformed response, missing timestamps, empty transcript, and >10 candidate cap", async () => {
      const topicKey = "agent:main:telegram:group:-1001:topic:123";
      const failClosedTailCases = [
        { name: "rpc error", onGet: async () => { throw new Error("rpc failure"); } },
        { name: "rpc timeout", onGet: async () => { throw new Error("OpenClaw sessions.get timed out after 2500ms"); } },
        { name: "malformed body", onGet: async () => ({ notMessages: true }) },
        { name: "empty transcript", onGet: async () => ({ messages: [] }) },
        {
          name: "missing timestamp on artifact",
          onGet: async () => ({
            messages: [
              makeUserMsg(kNow - 20 * 60_000),
              { role: "assistant", provider: "openclaw", model: "automation-result" },
            ],
          }),
        },
        {
          name: "missing timestamp on older message",
          onGet: async () => ({
            messages: [
              { role: "user", content: [{ type: "text", text: "old" }] },
              makeAutomationArtifact(kNow - 60_000),
            ],
          }),
        },
      ];

      for (const tc of failClosedTailCases) {
        const probe = await readDeferredRestartProbe(
          {
            readGatewayRpc: async (method) => {
              if (method === "sessions.list") {
                return { sessions: [makeRow(topicKey, { lastInteractionAt: kNow - 60_000 })], hasMore: false };
              }
              if (method === "sessions.get") return tc.onGet();
              return kPreflightSafe;
            },
            isGatewayRunning: async () => true,
            isOnboarded: () => true,
            getChatActivityCounts: () => ({ live: 0 }),
            nowMs: () => kNow,
          },
          { quietMs: kQuietMs },
        );
        expect(probe.quiet, tc.name).toBe(false);
        expect(probe.blockedBy, tc.name).toEqual(["recent_human_activity"]);
        expect(probe.lastHumanInteractionAt, tc.name).toBe(kNow - 60_000);
      }

      // >10 candidate cap exceeded: 11 background-bumped topics -> caps sessions.get at 10 and fails closed on the 11th
      const elevenTopics = Array.from({ length: kMaxTranscriptInspections + 1 }, (_, i) =>
        makeRow(`agent:main:telegram:group:-1001:topic:${i + 1}`, { lastInteractionAt: kNow - (i + 1) * 10_000 }),
      );
      let getCount = 0;
      const capProbe = await readDeferredRestartProbe(
        {
          readGatewayRpc: async (method, params) => {
            if (method === "sessions.list") {
              return { sessions: elevenTopics, hasMore: false };
            }
            if (method === "sessions.get") {
              getCount += 1;
              const idx = Number(params.key.split(":").pop());
              return {
                messages: [
                  makeUserMsg(kNow - 30 * 60_000),
                  makeAutomationArtifact(kNow - idx * 10_000),
                ],
              };
            }
            return kPreflightSafe;
          },
          isGatewayRunning: async () => true,
          isOnboarded: () => true,
          getChatActivityCounts: () => ({ live: 0 }),
          nowMs: () => kNow,
        },
        { quietMs: kQuietMs },
      );
      expect(getCount).toBe(kMaxTranscriptInspections);
      expect(capProbe.quiet).toBe(false);
      expect(capProbe.blockedBy).toEqual(["recent_human_activity"]);
      expect(capProbe.lastHumanInteractionAt).toBe(kNow - (kMaxTranscriptInspections + 1) * 10_000);
    });

    it("supports CLI fallback (clawCmd) for sessions.get disambiguation when WS bridge is unavailable", async () => {
      const topicKey = "agent:main:telegram:group:-100777:topic:5";
      const clawCmd = vi.fn(async (cmd) => {
        if (cmd.includes("sessions.list")) {
          return {
            ok: true,
            stdout: JSON.stringify({
              sessions: [makeRow(topicKey, { lastInteractionAt: kNow - 60_000 })],
              hasMore: false,
            }),
          };
        }
        if (cmd.includes("sessions.get")) {
          return {
            ok: true,
            stdout: JSON.stringify({
              messages: [
                makeUserMsg(kNow - 30 * 60_000),
                makeAutomationArtifact(kNow - 60_000),
              ],
            }),
          };
        }
        return { ok: true, stdout: JSON.stringify(kPreflightSafe) };
      });

      const probe = await readDeferredRestartProbe(
        {
          clawCmd,
          isGatewayRunning: async () => true,
          isOnboarded: () => true,
          getChatActivityCounts: () => ({ live: 0 }),
          nowMs: () => kNow,
        },
        { quietMs: kQuietMs },
      );

      expect(probe.quiet).toBe(true);
      expect(probe.blockedBy).toEqual([]);
      expect(probe.lastHumanInteractionAt).toBe(kNow - 30 * 60_000);
      expect(clawCmd.mock.calls.some(([c]) => c.includes("sessions.get"))).toBe(true);
    });

    it("fails closed on foreground delivery-mirror replies, delayed recordTimestampMs turns, and mismatched candidate timestamps", async () => {
      const topicKey = "agent:main:telegram:group:-100555:topic:9";
      const failClosedScenarios = [
        {
          name: "foreground channel-final delivery-mirror",
          candidateTs: kNow - 30_000,
          messages: [
            makeUserMsg(kNow - 12 * 60_000),
            makeDeliveryMirror(kNow - 30_000, { kind: "channel-final" }),
          ],
        },
        {
          name: "unlabeled committed slash-command delivery-mirror",
          candidateTs: kNow - 30_000,
          messages: [
            makeUserMsg(kNow - 12 * 60_000),
            makeDeliveryMirror(kNow - 30_000, { kind: null }),
          ],
        },
        {
          name: "silent human command 4s after cron artifact",
          candidateTs: kNow - 56_000,
          messages: [
            makeUserMsg(kNow - 25 * 60_000),
            makeAutomationArtifact(kNow - 60_000),
          ],
        },
        {
          name: "unrelated newer cron artifact after earlier silent command",
          candidateTs: kNow - 60_000,
          messages: [
            makeUserMsg(kNow - 25 * 60_000),
            makeAutomationArtifact(kNow - 5_000),
          ],
        },
        {
          name: "delayed user turn with pre-cutoff timestamp and in-window recordTimestampMs",
          candidateTs: kNow - 30_000,
          messages: [
            { ...makeUserMsg(kNow - 11 * 60_000), __openclaw: { recordTimestampMs: kNow - 45_000 } },
            makeAutomationArtifact(kNow - 30_000),
          ],
        },
      ];

      for (const tc of failClosedScenarios) {
        const probe = await readDeferredRestartProbe(
          {
            readGatewayRpc: async (method) => {
              if (method === "sessions.list") {
                return { sessions: [makeRow(topicKey, { lastInteractionAt: tc.candidateTs })], hasMore: false };
              }
              if (method === "sessions.get") return { messages: tc.messages };
              return kPreflightSafe;
            },
            isGatewayRunning: async () => true,
            isOnboarded: () => true,
            getChatActivityCounts: () => ({ live: 0 }),
            nowMs: () => kNow,
          },
          { quietMs: kQuietMs },
        );
        expect(probe.quiet, tc.name).toBe(false);
        expect(probe.blockedBy, tc.name).toEqual(["recent_human_activity"]);
      }
    });

    it("preserves newer observed non-artifact timestamps, transcript clock skew, and a consistent startedAt clock across slow RPCs", async () => {
      const topicKey = "agent:main:telegram:group:-100555:topic:11";
      // Clock advances by 2,000ms during sessions.get + preflight; row sits 500ms inside quiet window
      // and transcript contains an even newer assistant reply 40s later.
      let clock = kNow;
      const boundaryCandidateTs = kNow - kQuietMs + 500;
      const newerReplyTs = boundaryCandidateTs + 40_000;
      const probe = await readDeferredRestartProbe(
        {
          readGatewayRpc: async (method) => {
            if (method === "sessions.list") {
              clock += 200;
              return { sessions: [makeRow(topicKey, { lastInteractionAt: boundaryCandidateTs })], hasMore: false };
            }
            if (method === "sessions.get") {
              clock += 1_000;
              return {
                messages: [
                  makeUserMsg(boundaryCandidateTs),
                  makeNormalAssistantMsg(newerReplyTs),
                ],
              };
            }
            clock += 1_000;
            return kPreflightSafe;
          },
          isGatewayRunning: async () => true,
          isOnboarded: () => true,
          getChatActivityCounts: () => ({ live: 0 }),
          nowMs: () => clock,
        },
        { quietMs: kQuietMs },
      );

      expect(probe.quiet).toBe(false);
      expect(probe.blockedBy).toEqual(["recent_human_activity"]);
      expect(probe.lastHumanInteractionAt).toBe(newerReplyTs);
      expect(probe.quietRemainingMs).toBe(40_500);

      // Transcript future timestamp sets clockSkewDetected = true on probe
      const skewProbe = await readDeferredRestartProbe(
        {
          readGatewayRpc: async (method) => {
            if (method === "sessions.list") {
              return { sessions: [makeRow(topicKey, { lastInteractionAt: kNow - 60_000 })], hasMore: false };
            }
            if (method === "sessions.get") {
              return {
                messages: [
                  makeUserMsg(kNow - 20 * 60_000),
                  makeAutomationArtifact(kNow + 120_000),
                ],
              };
            }
            return kPreflightSafe;
          },
          isGatewayRunning: async () => true,
          isOnboarded: () => true,
          getChatActivityCounts: () => ({ live: 0 }),
          nowMs: () => kNow,
        },
        { quietMs: kQuietMs },
      );
      expect(skewProbe.quiet).toBe(false);
      expect(skewProbe.clockSkewDetected).toBe(true);
      expect(skewProbe.blockedBy).toContain("recent_human_activity");
    });

    it("latches CLI fallback after sessions.get WS failure, deduplicates shifted keys across pages, and enforces a monotonic per-call deadline", async () => {
      const topicA = "agent:main:telegram:group:-100888:topic:1";
      const topicB = "agent:main:telegram:group:-100888:topic:2";
      let clock = kNow;
      const wsMethods = [];
      const cliMethods = [];
      const readGatewayRpc = vi.fn(async (method) => {
        wsMethods.push(method);
        if (method === "sessions.list") {
          return {
            sessions: [
              makeRow(topicA, { lastInteractionAt: kNow - 60_000 }),
              makeRow(topicB, { lastInteractionAt: kNow - 70_000 }),
            ],
            hasMore: true,
            nextOffset: 2,
          };
        }
        // Simulate WS dropping during first sessions.get (consuming 200ms)
        clock += 200;
        throw new Error("ws disconnected");
      });
      const clawCmd = vi.fn(async (cmd) => {
        if (cmd.includes("sessions.list")) {
          cliMethods.push("sessions.list");
          // Offset shift repeats topicA with identical lastInteractionAt on page 2
          return {
            ok: true,
            stdout: JSON.stringify({
              sessions: [makeRow(topicA, { lastInteractionAt: kNow - 60_000 })],
              hasMore: false,
            }),
          };
        }
        if (cmd.includes("sessions.get")) {
          cliMethods.push(cmd.includes("topic:1") ? "sessions.get:1" : "sessions.get:2");
          const ts = cmd.includes("topic:1") ? kNow - 60_000 : kNow - 70_000;
          return {
            ok: true,
            stdout: JSON.stringify({
              messages: [makeUserMsg(kNow - 30 * 60_000), makeAutomationArtifact(ts)],
            }),
          };
        }
        cliMethods.push("gateway.restart.preflight");
        return { ok: true, stdout: JSON.stringify(kPreflightSafe) };
      });

      const probe = await readDeferredRestartProbe(
        {
          readGatewayRpc,
          clawCmd,
          isGatewayRunning: async () => true,
          isOnboarded: () => true,
          getChatActivityCounts: () => ({ live: 0 }),
          nowMs: () => clock,
        },
        { quietMs: kQuietMs },
      );

      expect(probe.quiet).toBe(true);
      // WS failed on topicA sessions.get -> latched skipWsForRest so topicB, page 2, and preflight went straight to CLI
      expect(wsMethods).toEqual(["sessions.list", "sessions.get"]);
      // topicA shifted onto page 2 was served from inspectedCache (never re-queried via CLI)
      expect(cliMethods).toEqual(["sessions.get:1", "sessions.get:2", "sessions.list", "gateway.restart.preflight"]);
    });

    it("refuses discounting future timestamps (1..59s ahead of sampleNow), out-of-order pre-cutoff messages, and exhausted 3500ms inspection budgets", async () => {
      const topicKey = "agent:main:telegram:group:-100999:topic:51";
      // 30s-ahead matching artifact MUST NOT be discounted (clamps quiet age to 0ms without tripping 60s skew alert)
      const futureCandidateTs = kNow + 30_000;
      const futureDirect = evaluateTranscriptTailForQuietWindow(
        [makeUserMsg(kNow - 20 * 60_000), makeAutomationArtifact(futureCandidateTs)],
        { quietCutoffMs: kNow - kQuietMs, candidateTs: futureCandidateTs, sampleNow: kNow },
      );
      expect(futureDirect).toMatchObject({
        discounted: false,
        clockSkewDetected: false,
        reason: "future_timestamp",
      });

      const futureProbe = await readDeferredRestartProbe(
        {
          readGatewayRpc: async (method) => {
            if (method === "sessions.list") {
              return { sessions: [makeRow(topicKey, { lastInteractionAt: futureCandidateTs })], hasMore: false };
            }
            if (method === "sessions.get") {
              throw new Error("should not call sessions.get to discount a future candidate timestamp");
            }
            return kPreflightSafe;
          },
          isGatewayRunning: async () => true,
          isOnboarded: () => true,
          getChatActivityCounts: () => ({ live: 0 }),
          nowMs: () => kNow,
        },
        { quietMs: kQuietMs },
      );
      expect(futureProbe.quiet).toBe(false);
      expect(futureProbe.clockSkewDetected).toBe(false);
      expect(futureProbe.blockedBy).toEqual(["recent_human_activity"]);
      expect(futureProbe.humanQuietAgeMs).toBe(0);
      expect(futureProbe.quietRemainingMs).toBe(kQuietMs);

      // Out-of-order pre-cutoff message after an in-window messages[0] MUST fail closed
      const outOfOrder = evaluateTranscriptTailForQuietWindow(
        [
          makeAutomationArtifact(kNow - 2 * 60_000),
          makeUserMsg(kNow - 20 * 60_000),
          makeAutomationArtifact(kNow - 60_000),
        ],
        { quietCutoffMs: kNow - kQuietMs, candidateTs: kNow - 60_000, sampleNow: kNow },
      );
      expect(outOfOrder).toMatchObject({ discounted: false, reason: "tail_does_not_predate_cutoff" });

      // Total 3500ms inspection budget + 2500ms per-call clamp + <250ms guard
      let clock = kNow;
      const topic61 = "agent:main:telegram:group:-100999:topic:61";
      const topic62 = "agent:main:telegram:group:-100999:topic:62";
      const getOpts = [];
      const budgetProbe = await readDeferredRestartProbe(
        {
          readGatewayRpc: async (method, params, opts) => {
            if (method === "sessions.list") {
              return {
                sessions: [
                  makeRow(topic61, { lastInteractionAt: kNow - 60_000 }),
                  makeRow(topic62, { lastInteractionAt: kNow - 70_000 }),
                ],
                hasMore: false,
              };
            }
            if (method === "sessions.get") {
              getOpts.push({ session: params.key, timeoutMs: opts.timeoutMs });
              clock += 3_300; // Leaves only 200ms (< 250ms minimum) of the 3500ms budget
              return {
                messages: [makeUserMsg(kNow - 30 * 60_000), makeAutomationArtifact(kNow - 60_000)],
              };
            }
            return kPreflightSafe;
          },
          isGatewayRunning: async () => true,
          isOnboarded: () => true,
          getChatActivityCounts: () => ({ live: 0 }),
          nowMs: () => clock,
        },
        { quietMs: kQuietMs },
      );
      expect(getOpts).toEqual([{ session: topic61, timeoutMs: 2_500 }]);
      expect(budgetProbe.quiet).toBe(false);
      expect(budgetProbe.blockedBy).toEqual(["recent_human_activity"]);
    });

    it("short-circuits CLI fallback on gatewayResponded errors and forwards row.agentId for non-agent-prefixed session keys", async () => {
      const bare = "telegram:group:-100555:topic:3";
      const scoped = "agent:main:telegram:group:-100555:topic:4";
      const wsCalls = [];
      const clawCmd = vi.fn(async () => {
        throw new Error("CLI fallback should not run when gateway explicitly responded over healthy WS");
      });
      const probe = await readDeferredRestartProbe(
        {
          readGatewayRpc: async (method, params) => {
            wsCalls.push({ method, params });
            if (method === "sessions.list") {
              return {
                sessions: [
                  makeRow(bare, {
                    agentId: "ops",
                    lastInteractionAt: kNow - 60_000,
                  }),
                  makeRow(scoped, {
                    agentId: "main",
                    lastInteractionAt: kNow - 70_000,
                  }),
                ],
                hasMore: false,
              };
            }
            if (method === "sessions.get" && params.key === bare) {
              expect(params).toEqual({
                key: bare,
                agentId: "ops",
                limit: kTranscriptTailLimit,
              });
              return {
                messages: [makeUserMsg(kNow - 30 * 60_000), makeAutomationArtifact(kNow - 60_000)],
              };
            }
            if (method === "sessions.get" && params.key === scoped) {
              expect(params).toEqual({
                key: scoped,
                limit: kTranscriptTailLimit,
              });
              const err = new Error("INVALID_REQUEST: unknown session");
              err.gatewayResponded = true;
              throw err;
            }
            return kPreflightSafe;
          },
          clawCmd,
          isGatewayRunning: async () => true,
          isOnboarded: () => true,
          getChatActivityCounts: () => ({ live: 0 }),
          nowMs: () => kNow,
        },
        { quietMs: kQuietMs },
      );

      expect(clawCmd).not.toHaveBeenCalled();
      expect(wsCalls.map((c) => c.method)).toEqual([
        "sessions.list",
        "sessions.get",
        "sessions.get",
        "gateway.restart.preflight",
      ]);
      expect(probe.quiet).toBe(false);
      expect(probe.blockedBy).toEqual(["recent_human_activity"]);
      expect(probe.probeTransport).toBe("ws");
    });
  });
});
