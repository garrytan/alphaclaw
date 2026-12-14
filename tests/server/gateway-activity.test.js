const os = require("os");
const path = require("path");
const express = require("express");
const request = require("supertest");

const {
  kActivitySessionLimit,
  kActivityTimeoutMs,
  kTranscriptTailLimit,
  kTranscriptExpandedTailLimit,
  kMaxTranscriptInspections,
  summarizeActiveSessions,
  readGatewayActivity,
  createGatewayActivityReader,
  isOpenClawBackgroundArtifactMessage,
  isOpenClawScheduledAutomationUserMessage,
  isOpenClawNestedToolActivityMessage,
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

  describe("OpenClaw 2026.12.4 topic scheduled-automation attribution & fail-closed guards (GST-6851)", () => {
    const kNow = 1_797_156_000_000;
    const kQuietMs = 10 * 60_000;
    const kPreflightSafe = {
      safe: true,
      counts: {
        queueSize: 0,
        pendingReplies: 0,
        embeddedRuns: 0,
        cronRuns: 0,
        backgroundExecSessions: 0,
        rootRequests: 0,
        agentRuns: 0,
        acpRuns: 0,
        mediaRuns: 0,
        sessionAdmissions: 0,
        sessionMutations: 0,
        chatRuns: 0,
        queuedTurns: 0,
        terminalPersistence: 0,
        terminalSessions: 0,
        totalActive: 0,
      },
      blockers: [],
    };
    const makeHumanUser = (ts, extra = {}) => ({
      role: "user",
      content: [{ type: "text", text: "status check?" }],
      timestamp: ts,
      ...extra,
    });
    const makeHumanAssistant = (ts, runId = "human-run-1", extra = {}) => ({
      role: "assistant",
      provider: "openai",
      model: "gpt-6.3-astra",
      content: [{ type: "text", text: "all healthy" }],
      stopReason: "stop",
      timestamp: ts,
      __openclaw: { runId, recordTimestampMs: ts },
      ...extra,
    });
    const kDefaultTopic = "agent:main:telegram:group:-100999:topic:1001";
    const makeCronUser = (
      ts,
      {
        jobId = "job-1",
        cronRunId = "job-1:1",
        sourceTool = "cron_execution",
        display = false,
        topic = kDefaultTopic,
      } = {},
    ) => ({
      role: "user",
      ...(display === false ? { display: false } : {}),
      provenance: {
        kind: "internal_system",
        sourceTool,
        jobId,
        runId: cronRunId,
        sourceSessionKey: topic,
      },
      content: "Run scheduled check",
      timestamp: ts,
      __openclaw: { recordTimestampMs: ts },
    });
    const makeCronAssistant = (ts, runId, extra = {}) => ({
      role: "assistant",
      provider: "openai",
      model: "gpt-6.3-astra",
      display: false,
      stopReason: "toolUse",
      content: [{ type: "toolCall", id: "call-1", name: "code_mode", arguments: {} }],
      timestamp: ts,
      __openclaw: { runId, recordTimestampMs: ts },
      ...extra,
    });
    const makeNestedTool = (ts, runId, extra = {}) => ({
      role: "custom",
      customType: "openclaw.nested-tool.v1",
      display: true,
      excludeFromContext: true,
      content: "",
      details: {
        runId,
        scopeId: "scope-1",
        afterEntryId: "entry-1",
        startOrder: 0,
        toolCallId: "nested-1",
        toolName: "check_status",
        input: {},
        result: { ok: true },
        isError: false,
        startedAt: ts,
        timestamp: ts,
      },
      timestamp: ts,
      __openclaw: { recordTimestampMs: ts },
      ...extra,
    });
    const makeToolResult = (ts, runId, extra = {}) => ({
      role: "toolResult",
      display: false,
      isError: false,
      content: [{ type: "text", text: "ok" }],
      timestamp: ts,
      __openclaw: { runId, recordTimestampMs: ts },
      ...extra,
    });
    const makeAutomationResult = (ts, { jobId = "job-1", cronRunId = "job-1:1" } = {}) => ({
      role: "assistant",
      api: "openclaw-transcript",
      provider: "openclaw",
      model: "automation-result",
      openclawAutomation: { kind: "cron", jobId, runId: cronRunId },
      excludeFromContext: true,
      content: [{ type: "text", text: "Scheduled check posted" }],
      timestamp: ts,
      __openclaw: { recordTimestampMs: ts },
    });

    it("discounts all four observed OpenClaw 2026.12.4 topic scheduled-automation shapes so when:idle proceeds", async () => {
      expect(isOpenClawScheduledAutomationUserMessage(makeCronUser(kNow - 10_000))).toBe(true);
      expect(isOpenClawScheduledAutomationUserMessage(makeCronUser(kNow - 10_000, { sourceTool: "cron" }))).toBe(true);
      expect(isOpenClawScheduledAutomationUserMessage(makeCronUser(kNow - 10_000, { sourceTool: "cron_failure_repair" }))).toBe(true);
      expect(isOpenClawScheduledAutomationUserMessage(makeHumanUser(kNow - 10_000))).toBe(false);
      expect(isOpenClawNestedToolActivityMessage(makeNestedTool(kNow - 10_000, "r1"))).toBe(true);
      expect(isOpenClawNestedToolActivityMessage({ role: "custom", customType: "other.v1" })).toBe(false);

      const topic1 = "agent:main:telegram:group:-100999:topic:1001";
      const topic2 = "agent:main:telegram:group:-100999:topic:1002";
      const humanDm = "agent:main:telegram:dm:5001";
      const realHumanDmTs = kNow - 31 * 60_000;
      const oldTopicHumanTs = kNow - 45 * 60_000;

      // Shape 1: single scheduled automation turn with cron_execution user -> assistant -> nested-tool -> toolResult -> assistant -> automation-result
      const shape1CandidateTs = kNow - 4 * 60_000;
      const shape1Messages = [
        makeHumanUser(oldTopicHumanTs),
        makeHumanAssistant(oldTopicHumanTs + 2_000),
        makeCronUser(shape1CandidateTs - 12_000, { jobId: "job-a", cronRunId: "job-a:1" }),
        makeCronAssistant(shape1CandidateTs - 10_000, "run-a1"),
        makeNestedTool(shape1CandidateTs - 8_000, "run-a1"),
        makeToolResult(shape1CandidateTs - 6_000, "run-a1"),
        makeCronAssistant(shape1CandidateTs - 2_000, "run-a1", { stopReason: "stop" }),
        makeAutomationResult(shape1CandidateTs, { jobId: "job-a", cronRunId: "job-a:1" }),
      ];

      // Shape 2: automation-result followed by a subsequent no_change scheduled automation run
      // emitting 4x openclaw.nested-tool.v1, an error toolResult (display omitted), and compaction with matching runId
      const shape2CandidateTs = kNow - 5 * 60_000;
      const shape2Messages = [
        makeHumanUser(oldTopicHumanTs),
        makeCronUser(shape2CandidateTs - 15_000, { jobId: "job-b", cronRunId: "job-b:1" }),
        makeCronAssistant(shape2CandidateTs - 12_000, "run-b1"),
        makeToolResult(shape2CandidateTs - 10_000, "run-b1"),
        makeCronAssistant(shape2CandidateTs - 2_000, "run-b1", { stopReason: "stop" }),
        makeAutomationResult(shape2CandidateTs, { jobId: "job-b", cronRunId: "job-b:1" }),
        makeCronUser(kNow - 90_000, { jobId: "job-b", cronRunId: "job-b:2" }),
        makeCronAssistant(kNow - 88_000, "run-b2"),
        makeNestedTool(kNow - 86_000, "run-b2"),
        makeNestedTool(kNow - 85_000, "run-b2"),
        makeNestedTool(kNow - 84_000, "run-b2"),
        makeNestedTool(kNow - 83_000, "run-b2"),
        { role: "toolResult", isError: true, content: [{ type: "text", text: "retryable" }], timestamp: kNow - 82_000, __openclaw: { runId: "run-b2", recordTimestampMs: kNow - 82_000 } },
        { role: "system", content: [{ type: "text", text: "Compaction" }], timestamp: kNow - 81_000, __openclaw: { kind: "compaction", runId: "run-b2", recordTimestampMs: kNow - 81_000 } },
        makeCronAssistant(kNow - 80_000, "run-b2", { display: undefined, stopReason: "error" }),
      ];

      // Shape 3: >20 raw automation messages inside the 10-minute window (1 visible run + 2 no_change runs with 8x nested-tool.v1 = 27 msgs)
      // Initial limit:20 tail truncates before pre-cutoff and mid-turn; bounded expansion (limit:100) proves full automation origin.
      const shape3CandidateTs = kNow - 7 * 60_000;
      const shape3FullMessages = [
        makeHumanUser(oldTopicHumanTs),
        makeCronUser(shape3CandidateTs - 20_000, { jobId: "job-c", cronRunId: "job-c:1" }),
        makeCronAssistant(shape3CandidateTs - 18_000, "run-c1"),
        makeNestedTool(shape3CandidateTs - 16_000, "run-c1"),
        makeNestedTool(shape3CandidateTs - 15_000, "run-c1"),
        makeToolResult(shape3CandidateTs - 12_000, "run-c1"),
        makeCronAssistant(shape3CandidateTs - 4_000, "run-c1", { stopReason: "stop" }),
        makeAutomationResult(shape3CandidateTs, { jobId: "job-c", cronRunId: "job-c:1" }),
        makeCronUser(kNow - 4 * 60_000, { jobId: "job-c", cronRunId: "job-c:2" }),
        makeCronAssistant(kNow - 4 * 60_000 + 1_000, "run-c2"),
        makeNestedTool(kNow - 4 * 60_000 + 2_000, "run-c2"),
        makeNestedTool(kNow - 4 * 60_000 + 3_000, "run-c2"),
        makeNestedTool(kNow - 4 * 60_000 + 4_000, "run-c2"),
        makeNestedTool(kNow - 4 * 60_000 + 5_000, "run-c2"),
        makeToolResult(kNow - 4 * 60_000 + 6_000, "run-c2"),
        makeCronAssistant(kNow - 4 * 60_000 + 7_000, "run-c2", { stopReason: "stop" }),
        makeCronUser(kNow - 2 * 60_000, { jobId: "job-c", cronRunId: "job-c:3" }),
        makeCronAssistant(kNow - 2 * 60_000 + 1_000, "run-c3"),
        makeNestedTool(kNow - 2 * 60_000 + 2_000, "run-c3"),
        makeNestedTool(kNow - 2 * 60_000 + 3_000, "run-c3"),
        makeNestedTool(kNow - 2 * 60_000 + 4_000, "run-c3"),
        makeNestedTool(kNow - 2 * 60_000 + 5_000, "run-c3"),
        makeToolResult(kNow - 2 * 60_000 + 6_000, "run-c3"),
        makeCronAssistant(kNow - 2 * 60_000 + 7_000, "run-c3", { stopReason: "stop" }),
      ];
      expect(shape3FullMessages.length).toBeGreaterThan(kTranscriptTailLimit);

      // Shape 4: automation started just BEFORE quietCutoffMs (T-10m05s) and finished INSIDE the quiet window (T-9m45s)
      const shape4CandidateTs = kNow - kQuietMs + 15_000;
      const shape4Messages = [
        makeHumanUser(oldTopicHumanTs),
        makeHumanAssistant(oldTopicHumanTs + 1_000),
        makeCronUser(kNow - kQuietMs - 5_000, { jobId: "job-d", cronRunId: "job-d:1" }),
        makeCronAssistant(shape4CandidateTs - 10_000, "run-d1"),
        makeNestedTool(shape4CandidateTs - 8_000, "run-d1"),
        makeToolResult(shape4CandidateTs - 5_000, "run-d1"),
        makeCronAssistant(shape4CandidateTs - 2_000, "run-d1", { stopReason: "stop" }),
        makeAutomationResult(shape4CandidateTs, { jobId: "job-d", cronRunId: "job-d:1" }),
      ];

      // Verify each shape individually via readDeferredRestartProbe
      for (const [label, candidateTs, fullMessages] of [
        ["shape1-single-topic-automation", shape1CandidateTs, shape1Messages],
        ["shape2-automation-plus-no-change-nested-tools", shape2CandidateTs, shape2Messages],
        ["shape3-multi-run-exceeding-20-msg-tail", shape3CandidateTs, shape3FullMessages],
        ["shape4-straddling-quiet-cutoff", shape4CandidateTs, shape4Messages],
      ]) {
        const getLimits = [];
        const probe = await readDeferredRestartProbe(
          {
            readGatewayRpc: async (method, params) => {
              if (method === "sessions.list") {
                return {
                  sessions: [
                    makeRow(topic1, { lastInteractionAt: candidateTs, lastActivityAt: candidateTs }),
                    makeRow(humanDm, { lastInteractionAt: realHumanDmTs, lastActivityAt: realHumanDmTs }),
                  ],
                  hasMore: false,
                };
              }
              if (method === "sessions.get") {
                getLimits.push(params.limit);
                return { messages: fullMessages.slice(-params.limit) };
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
        expect(probe.quiet, label).toBe(true);
        expect(probe.blockedBy, label).toEqual([]);
        expect(probe.lastHumanInteractionAt, label).toBe(realHumanDmTs);
        expect(probe.quietRemainingMs, label).toBe(0);
        if (label === "shape3-multi-run-exceeding-20-msg-tail") {
          expect(getLimits).toEqual([kTranscriptTailLimit, kTranscriptExpandedTailLimit]);
        } else {
          expect(getLimits).toEqual([kTranscriptTailLimit]);
        }
      }

      // Multi-topic live-shaped scenario: two automated topics both reset inside quietMs while human DM is 31m silent
      const multiTopicProbe = await readDeferredRestartProbe(
        {
          readGatewayRpc: async (method, params) => {
            if (method === "sessions.list") {
              return {
                sessions: [
                  makeRow(topic1, { lastInteractionAt: shape1CandidateTs }),
                  makeRow(topic2, { lastInteractionAt: shape2CandidateTs }),
                  makeRow(humanDm, { lastInteractionAt: realHumanDmTs }),
                ],
                hasMore: false,
              };
            }
            if (method === "sessions.get") {
              if (params.key === topic1) return { messages: shape1Messages };
              if (params.key === topic2) return { messages: shape2Messages };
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
      expect(multiTopicProbe.quiet).toBe(true);
      expect(multiTopicProbe.blockedBy).toEqual([]);
      expect(multiTopicProbe.lastHumanInteractionAt).toBe(realHumanDmTs);
    });

    it("fails closed on genuine human activity including display:false human turns, human nested tools, non-cron provenance, and interleaved runs", async () => {
      const topicKey = "agent:main:telegram:group:-100999:topic:1003";
      const oldTs = kNow - 30 * 60_000;
      const failCases = [
        {
          name: "plain human user turn + assistant + openclaw.nested-tool.v1 inside quiet window",
          candidateTs: kNow - 60_000,
          messages: [
            makeHumanUser(oldTs),
            makeHumanUser(kNow - 90_000),
            makeHumanAssistant(kNow - 80_000, "h1", { stopReason: "toolUse" }),
            makeNestedTool(kNow - 70_000, "h1"),
            makeToolResult(kNow - 65_000, "h1", { display: undefined }),
            makeHumanAssistant(kNow - 60_000, "h1"),
          ],
        },
        {
          name: "human display:false voice/goal-resume turn (display:false alone never proves automation)",
          candidateTs: kNow - 60_000,
          messages: [
            makeHumanUser(oldTs),
            makeHumanUser(kNow - 90_000, { display: false, provenance: { kind: "external_user" } }),
            makeHumanAssistant(kNow - 60_000, "h2", { display: false }),
          ],
        },
        {
          name: "long-running human turn started BEFORE quietCutoffMs whose assistant/nested-tool finish INSIDE quiet window",
          candidateTs: kNow - 2 * 60_000,
          messages: [
            makeHumanUser(kNow - 12 * 60_000),
            makeHumanAssistant(kNow - 11 * 60_000, "h3", { stopReason: "toolUse" }),
            makeNestedTool(kNow - 9 * 60_000, "h3"),
            makeToolResult(kNow - 8 * 60_000, "h3", { display: undefined }),
            makeHumanAssistant(kNow - 2 * 60_000, "h3"),
          ],
        },
        {
          name: "human nested tool whose startedAt predates cutoff while details.timestamp lands inside quiet window",
          candidateTs: kNow - 30_000,
          messages: [
            makeHumanUser(kNow - 12 * 60_000),
            {
              role: "custom",
              customType: "openclaw.nested-tool.v1",
              display: true,
              content: "",
              details: {
                runId: "h4",
                startedAt: kNow - 11 * 60_000,
                timestamp: kNow - 45_000,
              },
              timestamp: kNow - 11 * 60_000,
            },
            makeAutomationResult(kNow - 30_000),
          ],
        },
        {
          name: "non-cron internal_system provenance (restart/exec/hook) and inter_session provenance fail closed",
          candidateTs: kNow - 60_000,
          messages: [
            makeHumanUser(oldTs),
            {
              role: "user",
              display: false,
              provenance: { kind: "internal_system", sourceTool: "restart" },
              content: "Resume interrupted user turn",
              timestamp: kNow - 70_000,
            },
            makeCronAssistant(kNow - 60_000, "r-restart", { stopReason: "stop" }),
          ],
        },
        {
          name: "inter_session provenance fails closed",
          candidateTs: kNow - 60_000,
          messages: [
            makeHumanUser(oldTs),
            {
              role: "user",
              provenance: { kind: "inter_session", sourceTool: "sessions_send" },
              content: "follow-up",
              timestamp: kNow - 70_000,
            },
            makeCronAssistant(kNow - 60_000, "r-inter", { stopReason: "stop" }),
          ],
        },
        {
          name: "interleaved different runId mid-automation-turn fails closed",
          candidateTs: kNow - 60_000,
          messages: [
            makeHumanUser(oldTs),
            makeCronUser(kNow - 90_000),
            makeCronAssistant(kNow - 85_000, "run-cron-1"),
            makeNestedTool(kNow - 80_000, "run-human-interleaved"),
            makeAutomationResult(kNow - 60_000),
          ],
        },
        {
          name: "trailing unattributed nested-tool.v1 AFTER automation-result without a new cron_execution user fails closed",
          candidateTs: kNow - 90_000,
          messages: [
            makeHumanUser(oldTs),
            makeCronUser(kNow - 100_000),
            makeCronAssistant(kNow - 95_000, "run-1", { stopReason: "stop" }),
            makeAutomationResult(kNow - 90_000),
            makeNestedTool(kNow - 30_000, "run-orphan"),
          ],
        },
        {
          name: "foreground provider:openclaw messages (command / gateway-injected / channel-final / untagged delivery-mirror) inside automation turn fail closed",
          candidateTs: kNow - 60_000,
          messages: [
            makeHumanUser(oldTs),
            makeCronUser(kNow - 90_000),
            {
              role: "assistant",
              provider: "openclaw",
              model: "delivery-mirror",
              openclawDeliveryMirror: { kind: "channel-final" },
              content: [{ type: "text", text: "human reply" }],
              timestamp: kNow - 75_000,
            },
            makeAutomationResult(kNow - 60_000),
          ],
        },
        {
          name: "untagged delivery-mirror inside automation turn fails closed",
          candidateTs: kNow - 60_000,
          messages: [
            makeHumanUser(oldTs),
            makeCronUser(kNow - 90_000),
            {
              role: "assistant",
              provider: "openclaw",
              model: "delivery-mirror",
              content: [{ type: "text", text: "untagged" }],
              timestamp: kNow - 75_000,
            },
            makeAutomationResult(kNow - 60_000),
          ],
        },
        {
          name: "unknown customType or system reset inside automation turn fails closed",
          candidateTs: kNow - 60_000,
          messages: [
            makeHumanUser(oldTs),
            makeCronUser(kNow - 90_000),
            { role: "system", content: [{ type: "text", text: "Reset" }], timestamp: kNow - 80_000, __openclaw: { kind: "reset" } },
            makeAutomationResult(kNow - 60_000),
          ],
        },
        {
          name: "ID-less assistant and toolResult inside a cron_execution turn fail closed (every automation step requires non-empty runId)",
          candidateTs: kNow - 60_000,
          messages: [
            makeHumanUser(oldTs),
            makeCronUser(kNow - 90_000),
            { role: "assistant", provider: "openai", model: "gpt-6.3-astra", display: false, content: [{ type: "text", text: "hi" }], timestamp: kNow - 80_000 },
            { role: "toolResult", display: false, content: [{ type: "text", text: "ok" }], timestamp: kNow - 70_000 },
            makeAutomationResult(kNow - 60_000),
          ],
        },
        {
          name: "pre-cutoff human runId H leaking into in-window toolResult/assistant after a cron_execution user fails closed",
          candidateTs: kNow - 60_000,
          messages: [
            makeHumanUser(kNow - 15 * 60_000),
            makeHumanAssistant(kNow - 12 * 60_000, "run-human-H", { stopReason: "toolUse" }),
            makeCronUser(kNow - 90_000),
            makeToolResult(kNow - 80_000, "run-human-H", { display: undefined }),
            makeHumanAssistant(kNow - 70_000, "run-human-H"),
            makeAutomationResult(kNow - 60_000),
          ],
        },
        {
          name: "pre-cutoff human user carrying idempotencyKey H:user or steerTargetRunId H blocks delayed reply on run H after cron user",
          candidateTs: kNow - 60_000,
          messages: [
            makeHumanUser(kNow - 15 * 60_000, { idempotencyKey: "run-idemp-H:user" }),
            makeCronUser(kNow - 90_000),
            makeHumanAssistant(kNow - 70_000, "run-idemp-H"),
            makeAutomationResult(kNow - 60_000),
          ],
        },
        {
          name: "pre-cutoff human user carrying __openclaw.steerTargetRunId H blocks delayed reply on run H after cron user",
          candidateTs: kNow - 60_000,
          messages: [
            makeHumanUser(kNow - 15 * 60_000, { __openclaw: { steerTargetRunId: "run-steer-H", recordTimestampMs: kNow - 15 * 60_000 } }),
            makeCronUser(kNow - 90_000),
            makeHumanAssistant(kNow - 70_000, "run-steer-H"),
            makeAutomationResult(kNow - 60_000),
          ],
        },
      ];

      for (const tc of failCases) {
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

    it("preserves the real human turn timestamp in mixed human + automation transcripts and defers until it ages past quietMs", async () => {
      const topicKey = "agent:main:telegram:group:-100999:topic:1004";
      const t0 = kNow;
      const oldHumanTs = t0 - 30 * 60_000;
      const recentHumanUserTs = t0 - 6 * 60_000;
      const recentHumanReplyTs = t0 - 5 * 60_000 - 40_000;
      const auto1Ts = t0 - 2 * 60_000;

      const buildTranscript = (includeAuto2At = null) => {
        const msgs = [
          makeHumanUser(oldHumanTs),
          makeHumanUser(recentHumanUserTs),
          makeHumanAssistant(recentHumanUserTs + 5_000, "h-mix", { stopReason: "toolUse" }),
          makeNestedTool(recentHumanUserTs + 10_000, "h-mix"),
          makeToolResult(recentHumanUserTs + 12_000, "h-mix", { display: undefined }),
          makeHumanAssistant(recentHumanReplyTs, "h-mix"),
          makeCronUser(auto1Ts - 10_000, { jobId: "job-m", cronRunId: "job-m:1" }),
          makeCronAssistant(auto1Ts - 8_000, "r-mix-1"),
          makeNestedTool(auto1Ts - 6_000, "r-mix-1"),
          makeToolResult(auto1Ts - 4_000, "r-mix-1"),
          makeCronAssistant(auto1Ts - 2_000, "r-mix-1", { stopReason: "stop" }),
          makeAutomationResult(auto1Ts, { jobId: "job-m", cronRunId: "job-m:1" }),
        ];
        if (includeAuto2At !== null) {
          msgs.push(
            makeCronUser(includeAuto2At - 8_000, { jobId: "job-m", cronRunId: "job-m:2" }),
            makeCronAssistant(includeAuto2At - 6_000, "r-mix-2"),
            makeNestedTool(includeAuto2At - 4_000, "r-mix-2"),
            makeToolResult(includeAuto2At - 2_000, "r-mix-2"),
            makeAutomationResult(includeAuto2At, { jobId: "job-m", cronRunId: "job-m:2" }),
          );
        }
        return msgs;
      };

      // Phase 1 (at t0): human reply at T-5m40s is still inside 10m quiet window -> fails closed & observes real human reply ts
      const directDuringWindow = evaluateTranscriptTailForQuietWindow(buildTranscript(), {
        quietCutoffMs: t0 - kQuietMs,
        candidateTs: auto1Ts,
        sampleNow: t0,
      });
      expect(directDuringWindow).toMatchObject({
        discounted: false,
        observedHumanTs: recentHumanReplyTs,
        reason: "recent_non_artifact",
      });

      const probeDuringWindow = await readDeferredRestartProbe(
        {
          readGatewayRpc: async (method) => {
            if (method === "sessions.list") {
              return { sessions: [makeRow(topicKey, { lastInteractionAt: auto1Ts })], hasMore: false };
            }
            if (method === "sessions.get") return { messages: buildTranscript() };
            return kPreflightSafe;
          },
          isGatewayRunning: async () => true,
          isOnboarded: () => true,
          getChatActivityCounts: () => ({ live: 0 }),
          nowMs: () => t0,
        },
        { quietMs: kQuietMs },
      );
      expect(probeDuringWindow.quiet).toBe(false);
      expect(probeDuringWindow.blockedBy).toEqual(["recent_human_activity"]);

      // Phase 2 (after recentHumanReplyTs ages past quietMs, even with a fresh automation inside quietMs):
      // discounts both automations, preserves recentHumanReplyTs as lastHumanInteractionAt, and returns quiet:true
      const tAfterQuiet = recentHumanReplyTs + kQuietMs + 5_000;
      const auto2Ts = tAfterQuiet - 30_000;
      const probeAfterQuiet = await readDeferredRestartProbe(
        {
          readGatewayRpc: async (method) => {
            if (method === "sessions.list") {
              return { sessions: [makeRow(topicKey, { lastInteractionAt: auto2Ts })], hasMore: false };
            }
            if (method === "sessions.get") return { messages: buildTranscript(auto2Ts) };
            return kPreflightSafe;
          },
          isGatewayRunning: async () => true,
          isOnboarded: () => true,
          getChatActivityCounts: () => ({ live: 0 }),
          nowMs: () => tAfterQuiet,
        },
        { quietMs: kQuietMs },
      );
      expect(probeAfterQuiet.quiet).toBe(true);
      expect(probeAfterQuiet.blockedBy).toEqual([]);
      expect(probeAfterQuiet.lastHumanInteractionAt).toBe(recentHumanReplyTs);
      expect(probeAfterQuiet.humanQuietAgeMs).toBe(kQuietMs + 5_000);
      expect(probeAfterQuiet.quietRemainingMs).toBe(0);
    });

    it("fails closed on incomplete/truncated/unreadable transcript evidence, missing nested-tool runId, and expanded tail failures", async () => {
      const topicKey = "agent:main:telegram:group:-100999:topic:1005";
      const oldTs = kNow - 30 * 60_000;

      // Direct evaluation of truncated tail missing initiating user turn fails closed with truncated_before_turn_origin
      const candidateTs = kNow - 60_000;
      const truncatedMidTurn = Array.from({ length: kTranscriptTailLimit - 1 }, (_, i) =>
        makeNestedTool(candidateTs - (kTranscriptTailLimit - i) * 1_000, "r-trunc"),
      ).concat([makeAutomationResult(candidateTs)]);
      expect(
        evaluateTranscriptTailForQuietWindow(truncatedMidTurn, {
          quietCutoffMs: kNow - kQuietMs,
          candidateTs,
          sampleNow: kNow,
        }),
      ).toMatchObject({
        discounted: false,
        reason: "truncated_before_turn_origin",
      });

      // Missing details.runId or conflicting details.runId vs __openclaw.runId on openclaw.nested-tool.v1 fails closed
      for (const badNested of [
        {
          role: "custom",
          customType: "openclaw.nested-tool.v1",
          display: true,
          content: "",
          details: { toolName: "no_run_id" },
          timestamp: kNow - 70_000,
        },
        {
          role: "custom",
          customType: "openclaw.nested-tool.v1",
          display: true,
          content: "",
          details: { runId: "r-a" },
          timestamp: kNow - 70_000,
          __openclaw: { runId: "r-b", recordTimestampMs: kNow - 70_000 },
        },
        {
          role: "custom",
          customType: "openclaw.nested-tool.v1",
          display: true,
          content: "",
          details: { runId: "r-bad-ts", timestamp: "not-a-date" },
          timestamp: kNow - 70_000,
        },
      ]) {
        const verdict = evaluateTranscriptTailForQuietWindow(
          [
            makeHumanUser(oldTs),
            makeCronUser(kNow - 80_000),
            badNested,
            makeAutomationResult(candidateTs),
          ],
          { quietCutoffMs: kNow - kQuietMs, candidateTs, sampleNow: kNow },
        );
        expect(verdict.discounted).toBe(false);
      }

      // Expanded tail reveals the leading truncated steps belonged to a HUMAN turn -> fails closed
      const humanOriginFull = [
        makeHumanUser(oldTs),
        makeHumanUser(kNow - 3 * 60_000),
        makeHumanAssistant(kNow - 3 * 60_000 + 1_000, "r-trunc", { stopReason: "toolUse" }),
        ...truncatedMidTurn,
      ];
      const humanExpandedProbe = await readDeferredRestartProbe(
        {
          readGatewayRpc: async (method, params) => {
            if (method === "sessions.list") {
              return { sessions: [makeRow(topicKey, { lastInteractionAt: candidateTs })], hasMore: false };
            }
            if (method === "sessions.get") {
              return { messages: humanOriginFull.slice(-params.limit) };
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
      expect(humanExpandedProbe.quiet).toBe(false);
      expect(humanExpandedProbe.blockedBy).toEqual(["recent_human_activity"]);

      // Expanded tail RPC fails -> fails closed (never trusts partial first fetch)
      let getCallCount = 0;
      const expandedFailureProbe = await readDeferredRestartProbe(
        {
          readGatewayRpc: async (method) => {
            if (method === "sessions.list") {
              return { sessions: [makeRow(topicKey, { lastInteractionAt: candidateTs })], hasMore: false };
            }
            if (method === "sessions.get") {
              getCallCount += 1;
              if (getCallCount === 1) return { messages: truncatedMidTurn };
              throw new Error("sessions.get expanded fetch timed out");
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
      expect(getCallCount).toBe(2);
      expect(expandedFailureProbe.quiet).toBe(false);
      expect(expandedFailureProbe.blockedBy).toEqual(["recent_human_activity"]);

      // Even 100-message expanded tail still truncated inside quiet window -> fails closed
      const tooManyAutomationMsgs = Array.from({ length: kTranscriptExpandedTailLimit + 5 }, (_, i) =>
        makeAutomationResult(kNow - (kTranscriptExpandedTailLimit + 5 - i) * 1_000),
      );
      const stillTruncatedProbe = await readDeferredRestartProbe(
        {
          readGatewayRpc: async (method, params) => {
            if (method === "sessions.list") {
              return {
                sessions: [makeRow(topicKey, { lastInteractionAt: kNow - 1_000 })],
                hasMore: false,
              };
            }
            if (method === "sessions.get") {
              return { messages: tooManyAutomationMsgs.slice(-params.limit) };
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
      expect(stillTruncatedProbe.quiet).toBe(false);
      expect(stillTruncatedProbe.blockedBy).toEqual(["recent_human_activity"]);

      // Inconsistent expanded fetch that drops the unresolved steps observed in the first read fails closed
      let inconsistentCalls = 0;
      const inconsistentExpandedProbe = await readDeferredRestartProbe(
        {
          readGatewayRpc: async (method) => {
            if (method === "sessions.list") {
              return { sessions: [makeRow(topicKey, { lastInteractionAt: candidateTs })], hasMore: false };
            }
            if (method === "sessions.get") {
              inconsistentCalls += 1;
              if (inconsistentCalls === 1) return { messages: truncatedMidTurn };
              return {
                messages: [
                  makeHumanUser(oldTs),
                  makeAutomationResult(candidateTs),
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
      expect(inconsistentCalls).toBe(2);
      expect(inconsistentExpandedProbe.quiet).toBe(false);
      expect(inconsistentExpandedProbe.blockedBy).toEqual(["recent_human_activity"]);

      // Non-overlapping rewritten expanded fetch (>20 messages but missing the initial tail's records) fails closed
      let rewrittenCalls = 0;
      const rewrittenExpandedProbe = await readDeferredRestartProbe(
        {
          readGatewayRpc: async (method) => {
            if (method === "sessions.list") {
              return { sessions: [makeRow(topicKey, { lastInteractionAt: candidateTs })], hasMore: false };
            }
            if (method === "sessions.get") {
              rewrittenCalls += 1;
              if (rewrittenCalls === 1) return { messages: truncatedMidTurn };
              return {
                messages: [
                  makeHumanUser(oldTs),
                  makeCronUser(candidateTs - 50_000),
                  ...Array.from({ length: kTranscriptTailLimit }, (_, i) =>
                    makeNestedTool(candidateTs - (kTranscriptTailLimit + 1 - i) * 1_000, "r-different"),
                  ),
                  makeAutomationResult(candidateTs),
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
      expect(rewrittenCalls).toBe(2);
      expect(rewrittenExpandedProbe.quiet).toBe(false);
      expect(rewrittenExpandedProbe.blockedBy).toEqual(["recent_human_activity"]);

      // Truncated tail starting with a pre-cutoff unattributed step on runId H whose runId is
      // reused by in-window steps after a cron_execution user MUST return truncated_before_turn_origin
      // and fail closed when expansion reveals H belonged to a human turn (or cannot resolve it).
      const leadingPreCutoffRunH = [
        makeHumanAssistant(kNow - 12 * 60_000, "run-trunc-H", { stopReason: "toolUse" }),
        makeCronUser(kNow - 90_000),
        makeHumanAssistant(kNow - 80_000, "run-trunc-H"),
        makeToolResult(kNow - 75_000, "run-trunc-H", { display: undefined }),
        makeHumanAssistant(kNow - 70_000, "run-trunc-H"),
        makeAutomationResult(candidateTs),
      ];
      expect(
        evaluateTranscriptTailForQuietWindow(leadingPreCutoffRunH, {
          quietCutoffMs: kNow - kQuietMs,
          candidateTs,
          sampleNow: kNow,
        }),
      ).toMatchObject({
        discounted: false,
        observedHumanTs: kNow - 70_000,
        reason: "truncated_before_turn_origin",
      });

      const fullTruncRunH = [
        makeHumanUser(kNow - 15 * 60_000),
        makeHumanAssistant(kNow - 12 * 60_000, "run-trunc-H", { stopReason: "toolUse" }),
        ...Array.from({ length: kTranscriptTailLimit - 5 }, (_, i) =>
          makeNestedTool(kNow - 11 * 60_000 + i * 1_000, "run-trunc-H"),
        ),
        makeCronUser(kNow - 90_000),
        makeToolResult(kNow - 80_000, "run-trunc-H", { display: undefined }),
        makeHumanAssistant(kNow - 70_000, "run-trunc-H"),
        makeAutomationResult(candidateTs),
      ];
      const truncRunHProbe = await readDeferredRestartProbe(
        {
          readGatewayRpc: async (method, params) => {
            if (method === "sessions.list") {
              return { sessions: [makeRow(topicKey, { lastInteractionAt: candidateTs })], hasMore: false };
            }
            if (method === "sessions.get") {
              return { messages: fullTruncRunH.slice(-params.limit) };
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
      expect(truncRunHProbe.quiet).toBe(false);
      expect(truncRunHProbe.blockedBy).toEqual(["recent_human_activity"]);

      // Reset between initial and expanded fetch where expanded reply contains a fresh 500ms-old human message:
      // even when candidateTs sits exactly at quietCutoffMs, probe preserves the newer observedHumanTs and blocks for 599.5s.
      const cutoffCandidateTs = kNow - kQuietMs;
      const freshUserTs = kNow - 500;
      const twentyCutoffArtifacts = Array.from({ length: kTranscriptTailLimit }, (_, i) =>
        makeAutomationResult(cutoffCandidateTs + i * 10),
      );
      let resetCalls = 0;
      const resetBetweenReadsProbe = await readDeferredRestartProbe(
        {
          readGatewayRpc: async (method) => {
            if (method === "sessions.list") {
              return { sessions: [makeRow(topicKey, { lastInteractionAt: cutoffCandidateTs })], hasMore: false };
            }
            if (method === "sessions.get") {
              resetCalls += 1;
              if (resetCalls === 1) return { messages: twentyCutoffArtifacts };
              return { messages: [makeHumanUser(freshUserTs)] };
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
      expect(resetCalls).toBe(2);
      expect(resetBetweenReadsProbe.quiet).toBe(false);
      expect(resetBetweenReadsProbe.blockedBy).toEqual(["recent_human_activity"]);
      expect(resetBetweenReadsProbe.lastHumanInteractionAt).toBe(freshUserTs);
      expect(resetBetweenReadsProbe.quietRemainingMs).toBe(kQuietMs - 500);

      // Malformed nested-tool details.timestamp MUST fail closed AND still preserve valid message/record timestamps
      // so a 5s-old malformed nested-tool record still blocks even when candidateTs sits at quietCutoffMs.
      const freshMalformedTs = kNow - 5_000;
      const malformedNestedProbe = await readDeferredRestartProbe(
        {
          readGatewayRpc: async (method) => {
            if (method === "sessions.list") {
              return { sessions: [makeRow(topicKey, { lastInteractionAt: cutoffCandidateTs })], hasMore: false };
            }
            if (method === "sessions.get") {
              return {
                messages: [
                  makeHumanUser(oldTs),
                  makeAutomationResult(cutoffCandidateTs),
                  {
                    role: "custom",
                    customType: "openclaw.nested-tool.v1",
                    display: true,
                    content: "",
                    details: { runId: "r-bad-ts", timestamp: "bad" },
                    timestamp: freshMalformedTs,
                    __openclaw: { recordTimestampMs: freshMalformedTs },
                  },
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
      expect(malformedNestedProbe.quiet).toBe(false);
      expect(malformedNestedProbe.blockedBy).toEqual(["recent_human_activity"]);
      expect(malformedNestedProbe.lastHumanInteractionAt).toBe(freshMalformedTs);
      expect(malformedNestedProbe.quietRemainingMs).toBe(kQuietMs - 5_000);

      // Malformed timestamp on a human user turn MUST invalidate any earlier open automation turn
      // so a subsequent fresh valid assistant reply on that human run advances observedHumanTs and blocks.
      const malformedUserBoundaryProbe = await readDeferredRestartProbe(
        {
          readGatewayRpc: async (method) => {
            if (method === "sessions.list") {
              return { sessions: [makeRow(topicKey, { lastInteractionAt: cutoffCandidateTs })], hasMore: false };
            }
            if (method === "sessions.get") {
              return {
                messages: [
                  makeCronUser(kNow - 12 * 60_000),
                  {
                    role: "user",
                    content: [{ type: "text", text: "ping" }],
                    idempotencyKey: "run-malformed-H:user",
                    timestamp: "bad-ts",
                    __openclaw: { recordTimestampMs: cutoffCandidateTs },
                  },
                  makeHumanAssistant(freshMalformedTs, "run-malformed-H"),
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
      expect(malformedUserBoundaryProbe.quiet).toBe(false);
      expect(malformedUserBoundaryProbe.blockedBy).toEqual(["recent_human_activity"]);
      expect(malformedUserBoundaryProbe.lastHumanInteractionAt).toBe(freshMalformedTs);
      expect(malformedUserBoundaryProbe.quietRemainingMs).toBe(kQuietMs - 5_000);

      // Cron user carrying its own execution idempotencyKey ("A:user", distinct from provenance.runId)
      // MUST reject a delayed human assistant reply on runId "H" even when human "H:user" fell just outside the 20-record tail.
      const delayedReplyTs = kNow - 90_000;
      const tail21Full = [
        { ...makeHumanUser(kNow - 15 * 60_000), idempotencyKey: "run-H-outside:user" },
        {
          ...makeCronUser(kNow - 12 * 60_000, { jobId: "job-id-a", cronRunId: "job-id-a:1" }),
          idempotencyKey: "run-A-exec:user",
        },
        makeHumanAssistant(delayedReplyTs, "run-H-outside"),
        makeAutomationResult(delayedReplyTs + 5_000, { jobId: "job-id-a", cronRunId: "job-id-a:1" }),
        makeCronUser(kNow - 60_000, { jobId: "job-id-b", cronRunId: "job-id-b:1" }),
        makeCronAssistant(kNow - 56_000, "run-B-exec"),
        ...Array.from({ length: 14 }, (_, idx) =>
          makeToolResult(kNow - 55_000 + idx * 1_000, "run-B-exec"),
        ),
        makeAutomationResult(kNow - 30_000, { jobId: "job-id-b", cronRunId: "job-id-b:1" }),
      ];
      expect(tail21Full).toHaveLength(21);
      const tail20Window = tail21Full.slice(-kTranscriptTailLimit);
      const cronExecConflictDirect = evaluateTranscriptTailForQuietWindow(tail20Window, {
        quietCutoffMs: kNow - kQuietMs,
        candidateTs: kNow - 30_000,
        sampleNow: kNow,
      });
      expect(cronExecConflictDirect).toMatchObject({
        discounted: false,
        observedHumanTs: delayedReplyTs,
        reason: "recent_non_artifact",
      });
      const cronExecConflictProbe = await readDeferredRestartProbe(
        {
          readGatewayRpc: async (method, params) => {
            if (method === "sessions.list") {
              return { sessions: [makeRow(topicKey, { lastInteractionAt: kNow - 30_000 })], hasMore: false };
            }
            if (method === "sessions.get") {
              return { messages: tail21Full.slice(-Number(params?.limit || kTranscriptTailLimit)) };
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
      expect(cronExecConflictProbe.quiet).toBe(false);
      expect(cronExecConflictProbe.blockedBy).toEqual(["recent_human_activity"]);

      // Positive control: cron user with idempotencyKey matching its own steps ("run-A-exec:user", distinct from provenance.runId) still discounts.
      const matchingExecDirect = evaluateTranscriptTailForQuietWindow(
        [
          makeHumanUser(kNow - 30 * 60_000),
          {
            ...makeCronUser(kNow - 40_000, { jobId: "job-id-a", cronRunId: "job-id-a:2" }),
            idempotencyKey: "run-A-exec:user",
          },
          makeCronAssistant(kNow - 35_000, "run-A-exec"),
          makeToolResult(kNow - 32_000, "run-A-exec"),
          makeAutomationResult(kNow - 30_000, { jobId: "job-id-a", cronRunId: "job-id-a:2" }),
        ],
        {
          quietCutoffMs: kNow - kQuietMs,
          candidateTs: kNow - 30_000,
          sampleNow: kNow,
        },
      );
      expect(matchingExecDirect).toMatchObject({
        discounted: true,
        effectiveHumanTs: kNow - 30 * 60_000,
        reason: "background_artifacts_only",
      });

      // Conflicting execution runIds or steerTargetRunId on a cron user message fail closed.
      for (const badCronUser of [
        {
          ...makeCronUser(kNow - 40_000),
          idempotencyKey: "run-A:user",
          __openclaw: { recordTimestampMs: kNow - 40_000, runId: "run-B" },
        },
        {
          ...makeCronUser(kNow - 40_000),
          __openclaw: { recordTimestampMs: kNow - 40_000, steerTargetRunId: "run-H-steered" },
        },
      ]) {
        const res = evaluateTranscriptTailForQuietWindow(
          [
            makeHumanUser(kNow - 30 * 60_000),
            badCronUser,
            makeCronAssistant(kNow - 35_000, "run-A"),
            makeAutomationResult(kNow - 30_000),
          ],
          {
            quietCutoffMs: kNow - kQuietMs,
            candidateTs: kNow - 30_000,
            sampleNow: kNow,
          },
        );
        expect(res.discounted).toBe(false);
        expect(res.reason).toBe("recent_non_artifact");
      }

      // When lastInteractionAt sits exactly at quietCutoffMs and a non-predating 20-record tail
      // holds provisionally discounted cron steps ending 8s ago, a timed-out 100-record expansion
      // MUST retain the unverified step timestamp and block instead of returning quiet:true.
      const unverifiedStepEndTs = kNow - 8_000;
      const cutoffNonPredatingTail = [
        makeAutomationResult(cutoffCandidateTs),
        makeCronUser(cutoffCandidateTs + 10_000),
        makeCronAssistant(unverifiedStepEndTs - 17_000, "run-unverified-1"),
        ...Array.from({ length: 17 }, (_, idx) =>
          makeToolResult(unverifiedStepEndTs - (16 - idx) * 1_000, "run-unverified-1"),
        ),
      ];
      expect(cutoffNonPredatingTail).toHaveLength(kTranscriptTailLimit);
      const cutoffExpandFailProbe = await readDeferredRestartProbe(
        {
          readGatewayRpc: async (method, params) => {
            if (method === "sessions.list") {
              return { sessions: [makeRow(topicKey, { lastInteractionAt: cutoffCandidateTs })], hasMore: false };
            }
            if (method === "sessions.get") {
              if (Number(params?.limit) > kTranscriptTailLimit) {
                throw new Error("ETIMEDOUT");
              }
              return { messages: cutoffNonPredatingTail };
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
      expect(cutoffExpandFailProbe.quiet).toBe(false);
      expect(cutoffExpandFailProbe.blockedBy).toEqual(["recent_human_activity"]);
      expect(cutoffExpandFailProbe.lastHumanInteractionAt).toBe(unverifiedStepEndTs);
      expect(cutoffExpandFailProbe.quietRemainingMs).toBe(kQuietMs - 8_000);

      // Same cutoff case when expanded fetch returns an inconsistent tail containing an even newer
      // provisionally discounted step at kNow - 2_000 MUST also fail closed with kNow - 2_000.
      const newerInconsistentStepTs = kNow - 2_000;
      const cutoffExpandInconsistentProbe = await readDeferredRestartProbe(
        {
          readGatewayRpc: async (method, params) => {
            if (method === "sessions.list") {
              return { sessions: [makeRow(topicKey, { lastInteractionAt: cutoffCandidateTs })], hasMore: false };
            }
            if (method === "sessions.get") {
              if (Number(params?.limit) > kTranscriptTailLimit) {
                return {
                  messages: [
                    makeHumanUser(kNow - 30 * 60_000),
                    makeCronUser(newerInconsistentStepTs - 5_000),
                    makeCronAssistant(newerInconsistentStepTs, "run-different-tail"),
                    makeAutomationResult(newerInconsistentStepTs + 500),
                  ],
                };
              }
              return { messages: cutoffNonPredatingTail };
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
      expect(cutoffExpandInconsistentProbe.quiet).toBe(false);
      expect(cutoffExpandInconsistentProbe.blockedBy).toEqual(["recent_human_activity"]);
      expect(cutoffExpandInconsistentProbe.lastHumanInteractionAt).toBe(newerInconsistentStepTs);
      expect(cutoffExpandInconsistentProbe.quietRemainingMs).toBe(kQuietMs - 2_000);

      // Leading pre-cutoff cron user with NO explicit execution ID on a full 20-record tail
      // MUST expand to 100 records when its inferred runId has an in-window step so a hidden
      // human owner ("run-H-hidden") just outside the 20-record tail cannot be discounted.
      const hiddenHumanToolResultTs = kNow - 90_000;
      const tail22HiddenHuman = [
        { ...makeHumanUser(kNow - 15 * 60_000), idempotencyKey: "channel-user:v1:abc123" },
        makeHumanAssistant(kNow - 14 * 60_000, "run-H-hidden", { stopReason: "toolUse" }),
        makeCronUser(kNow - 12 * 60_000, { jobId: "job-lead", cronRunId: "job-lead:1" }),
        makeHumanAssistant(hiddenHumanToolResultTs, "run-H-hidden"),
        makeAutomationResult(hiddenHumanToolResultTs + 5_000, { jobId: "job-lead", cronRunId: "job-lead:1" }),
        makeCronUser(kNow - 60_000, { jobId: "job-lead", cronRunId: "job-lead:2" }),
        makeCronAssistant(kNow - 56_000, "run-C-legit"),
        ...Array.from({ length: 14 }, (_, idx) =>
          makeToolResult(kNow - 55_000 + idx * 1_000, "run-C-legit"),
        ),
        makeAutomationResult(kNow - 30_000, { jobId: "job-lead", cronRunId: "job-lead:2" }),
      ];
      expect(tail22HiddenHuman).toHaveLength(22);
      const hiddenOwnerLimits = [];
      const hiddenOwnerProbe = await readDeferredRestartProbe(
        {
          readGatewayRpc: async (method, params) => {
            if (method === "sessions.list") {
              return { sessions: [makeRow(topicKey, { lastInteractionAt: kNow - 30_000 })], hasMore: false };
            }
            if (method === "sessions.get") {
              const lim = Number(params?.limit || kTranscriptTailLimit);
              hiddenOwnerLimits.push(lim);
              return { messages: tail22HiddenHuman.slice(-lim) };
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
      expect(hiddenOwnerLimits).toEqual([kTranscriptTailLimit, kTranscriptExpandedTailLimit]);
      expect(hiddenOwnerProbe.quiet).toBe(false);
      expect(hiddenOwnerProbe.blockedBy).toEqual(["recent_human_activity"]);

      // Same 22-record leading-inferred case when expansion times out MUST still fail closed.
      const hiddenOwnerExpandFailProbe = await readDeferredRestartProbe(
        {
          readGatewayRpc: async (method, params) => {
            if (method === "sessions.list") {
              return { sessions: [makeRow(topicKey, { lastInteractionAt: kNow - 30_000 })], hasMore: false };
            }
            if (method === "sessions.get") {
              const lim = Number(params?.limit || kTranscriptTailLimit);
              if (lim > kTranscriptTailLimit) throw new Error("ETIMEDOUT");
              return { messages: tail22HiddenHuman.slice(-lim) };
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
      expect(hiddenOwnerExpandFailProbe.quiet).toBe(false);
      expect(hiddenOwnerExpandFailProbe.blockedBy).toEqual(["recent_human_activity"]);

      // Compaction replay idempotencyKey ("<runId>:user:replay:<compaction-id>") MUST retain execution runId
      // for both cron user turns and human user turns.
      const replaySwitchTs = kNow - 35_000;
      const cronReplaySwitchVerdict = evaluateTranscriptTailForQuietWindow(
        [
          makeHumanUser(kNow - 30 * 60_000),
          {
            ...makeCronUser(kNow - 50_000, { jobId: "job-rep", cronRunId: "job-rep:1" }),
            idempotencyKey: "run-A-replay:user",
          },
          makeCronAssistant(kNow - 45_000, "run-A-replay"),
          {
            role: "system",
            content: [{ type: "text", text: "compacted" }],
            timestamp: kNow - 42_000,
            __openclaw: { kind: "compaction", runId: "run-A-replay", recordTimestampMs: kNow - 42_000 },
          },
          {
            ...makeCronUser(kNow - 40_000, { jobId: "job-rep", cronRunId: "job-rep:1" }),
            idempotencyKey: "run-A-replay:user:replay:comp-1",
          },
          makeHumanAssistant(replaySwitchTs, "run-H-interleaved"),
          makeAutomationResult(kNow - 30_000, { jobId: "job-rep", cronRunId: "job-rep:1" }),
        ],
        {
          quietCutoffMs: kNow - kQuietMs,
          candidateTs: kNow - 30_000,
          sampleNow: kNow,
        },
      );
      expect(cronReplaySwitchVerdict).toMatchObject({
        discounted: false,
        observedHumanTs: replaySwitchTs,
        reason: "recent_non_artifact",
      });

      // Positive control: cron compaction replay staying on "run-A-replay" still discounts cleanly.
      const cronReplaySameRunVerdict = evaluateTranscriptTailForQuietWindow(
        [
          makeHumanUser(kNow - 30 * 60_000),
          {
            ...makeCronUser(kNow - 50_000, { jobId: "job-rep", cronRunId: "job-rep:1" }),
            idempotencyKey: "run-A-replay:user",
          },
          makeCronAssistant(kNow - 45_000, "run-A-replay"),
          {
            role: "system",
            content: [{ type: "text", text: "compacted" }],
            timestamp: kNow - 42_000,
            __openclaw: { kind: "compaction", runId: "run-A-replay", recordTimestampMs: kNow - 42_000 },
          },
          {
            ...makeCronUser(kNow - 40_000, { jobId: "job-rep", cronRunId: "job-rep:1" }),
            idempotencyKey: "run-A-replay:user:replay:comp-1",
          },
          makeCronAssistant(replaySwitchTs, "run-A-replay"),
          makeAutomationResult(kNow - 30_000, { jobId: "job-rep", cronRunId: "job-rep:1" }),
        ],
        {
          quietCutoffMs: kNow - kQuietMs,
          candidateTs: kNow - 30_000,
          sampleNow: kNow,
        },
      );
      expect(cronReplaySameRunVerdict).toMatchObject({
        discounted: true,
        effectiveHumanTs: kNow - 30 * 60_000,
        reason: "background_artifacts_only",
      });

      // Human compaction replay ("run-H-replay:user:replay:comp-2") taints run-H-replay in humanRunIds.
      const humanReplayTaintVerdict = evaluateTranscriptTailForQuietWindow(
        [
          {
            ...makeHumanUser(kNow - 20 * 60_000),
            idempotencyKey: "run-H-replay:user:replay:comp-2",
          },
          makeCronUser(kNow - 40_000),
          makeHumanAssistant(replaySwitchTs, "run-H-replay"),
          makeAutomationResult(kNow - 30_000),
        ],
        {
          quietCutoffMs: kNow - kQuietMs,
          candidateTs: kNow - 30_000,
          sampleNow: kNow,
        },
      );
      expect(humanReplayTaintVerdict).toMatchObject({
        discounted: false,
        observedHumanTs: replaySwitchTs,
        reason: "recent_non_artifact",
      });

      // Truncated 20-record tail where an old completed cron A precedes a second inferred cron turn
      // followed by a delayed toolResult on hidden human run H MUST still expand to 100 and block.
      const tail22AfterOldCron = [
        { ...makeHumanUser(kNow - 18 * 60_000), idempotencyKey: "channel-user:v1:xyz" },
        makeHumanAssistant(kNow - 17 * 60_000, "run-H-after-cron", { stopReason: "toolUse" }),
        makeCronUser(kNow - 15 * 60_000, { jobId: "job-old", cronRunId: "job-old:1" }),
        makeCronAssistant(kNow - 14 * 60_000, "run-old-A"),
        makeAutomationResult(kNow - 13 * 60_000, { jobId: "job-old", cronRunId: "job-old:1" }),
        makeCronUser(kNow - 11 * 60_000, { jobId: "job-second", cronRunId: "job-second:1" }),
        makeToolResult(hiddenHumanToolResultTs, "run-H-after-cron"),
        makeAutomationResult(hiddenHumanToolResultTs + 5_000, { jobId: "job-second", cronRunId: "job-second:1" }),
        makeCronUser(kNow - 60_000, { jobId: "job-third", cronRunId: "job-third:1" }),
        ...Array.from({ length: 12 }, (_, idx) =>
          makeToolResult(kNow - 55_000 + idx * 1_000, "run-third-legit"),
        ),
        makeAutomationResult(kNow - 30_000, { jobId: "job-third", cronRunId: "job-third:1" }),
      ];
      expect(tail22AfterOldCron).toHaveLength(22);
      const afterOldCronLimits = [];
      const afterOldCronProbe = await readDeferredRestartProbe(
        {
          readGatewayRpc: async (method, params) => {
            if (method === "sessions.list") {
              return { sessions: [makeRow(topicKey, { lastInteractionAt: kNow - 30_000 })], hasMore: false };
            }
            if (method === "sessions.get") {
              const lim = Number(params?.limit || kTranscriptTailLimit);
              afterOldCronLimits.push(lim);
              return { messages: tail22AfterOldCron.slice(-lim) };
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
      // Orphan toolResult immediately after an ID-less cron user fails closed immediately on the initial read.
      expect(afterOldCronLimits).toEqual([kTranscriptTailLimit]);
      expect(afterOldCronProbe.quiet).toBe(false);
      expect(afterOldCronProbe.blockedBy).toEqual(["recent_human_activity"]);

      // Even with 80+ pre-cutoff tool results pushing the human owner beyond limit:100, an orphan
      // delayed human toolResult after an ID-less cron user MUST fail closed immediately.
      const tail102AfterOldCron = [
        { ...makeHumanUser(kNow - 40 * 60_000), idempotencyKey: "channel-user:v1:old102" },
        makeHumanAssistant(kNow - 39 * 60_000, "run-H-102", { stopReason: "toolUse" }),
        makeCronUser(kNow - 35 * 60_000, { jobId: "job-old", cronRunId: "job-old:102" }),
        makeCronAssistant(kNow - 34 * 60_000, "run-old-102"),
        ...Array.from({ length: 80 }, (_, idx) =>
          makeToolResult(kNow - 33 * 60_000 + idx * 1_000, "run-old-102"),
        ),
        makeAutomationResult(kNow - 20 * 60_000, { jobId: "job-old", cronRunId: "job-old:102" }),
        makeCronUser(kNow - 11 * 60_000, { jobId: "job-second", cronRunId: "job-second:102" }),
        makeToolResult(hiddenHumanToolResultTs, "run-H-102"),
        makeAutomationResult(hiddenHumanToolResultTs + 5_000, { jobId: "job-second", cronRunId: "job-second:102" }),
        makeCronUser(kNow - 60_000, { jobId: "job-third", cronRunId: "job-third:102" }),
        makeCronAssistant(kNow - 56_000, "run-third-102"),
        ...Array.from({ length: 11 }, (_, idx) =>
          makeToolResult(kNow - 55_000 + idx * 1_000, "run-third-102"),
        ),
        makeAutomationResult(kNow - 30_000, { jobId: "job-third", cronRunId: "job-third:102" }),
      ];
      const tail102Probe = await readDeferredRestartProbe(
        {
          readGatewayRpc: async (method, params) => {
            if (method === "sessions.list") {
              return { sessions: [makeRow(topicKey, { lastInteractionAt: kNow - 30_000 })], hasMore: false };
            }
            if (method === "sessions.get") {
              const lim = Number(params?.limit || kTranscriptTailLimit);
              return { messages: tail102AfterOldCron.slice(-lim) };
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
      expect(tail102Probe.quiet).toBe(false);
      expect(tail102Probe.blockedBy).toEqual(["recent_human_activity"]);

      // Byte/line-capped 3-record tail starting at __openclaw.seq: 23 MUST be recognized as truncated
      // (omitted prefix) even when fewer than 20 messages are returned, expanding and failing closed
      // if the omitted prefix still prevents verifying the inferred run owner.
      const byteCapped3Tail = [
        {
          ...makeCronUser(kNow - 12 * 60_000, { jobId: "job-seq", cronRunId: "job-seq:1" }),
          __openclaw: { seq: 23, recordTimestampMs: kNow - 12 * 60_000 },
        },
        {
          ...makeHumanAssistant(hiddenHumanToolResultTs, "run-H-seq"),
          __openclaw: { seq: 24, runId: "run-H-seq", recordTimestampMs: hiddenHumanToolResultTs },
        },
        {
          ...makeAutomationResult(hiddenHumanToolResultTs + 5_000, { jobId: "job-seq", cronRunId: "job-seq:1" }),
          __openclaw: { seq: 25, recordTimestampMs: hiddenHumanToolResultTs + 5_000 },
        },
      ];
      const seqTruncLimits = [];
      const seqTruncProbe = await readDeferredRestartProbe(
        {
          readGatewayRpc: async (method, params) => {
            if (method === "sessions.list") {
              return { sessions: [makeRow(topicKey, { lastInteractionAt: hiddenHumanToolResultTs + 5_000 })], hasMore: false };
            }
            if (method === "sessions.get") {
              const lim = Number(params?.limit || kTranscriptTailLimit);
              seqTruncLimits.push(lim);
              return { messages: byteCapped3Tail };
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
      expect(seqTruncLimits).toEqual([kTranscriptTailLimit, kTranscriptExpandedTailLimit]);
      expect(seqTruncProbe.quiet).toBe(false);
      expect(seqTruncProbe.blockedBy).toEqual(["recent_human_activity"]);

      // Pre-cutoff nested tool with conflicting details.runId and __openclaw.runId MUST taint BOTH
      // IDs in humanRunIds so a subsequent cron turn cannot adopt either conflicting ID.
      const conflictingNestedVerdict = evaluateTranscriptTailForQuietWindow(
        [
          makeHumanUser(kNow - 20 * 60_000),
          {
            role: "custom",
            customType: "openclaw.nested-tool.v1",
            display: false,
            content: [],
            details: { runId: "run-H-conflict", toolName: "bash", timestamp: kNow - 19 * 60_000 },
            timestamp: kNow - 19 * 60_000,
            __openclaw: { runId: "run-other-conflict", recordTimestampMs: kNow - 19 * 60_000 },
          },
          makeCronUser(kNow - 12 * 60_000),
          makeHumanAssistant(hiddenHumanToolResultTs, "run-H-conflict"),
          makeAutomationResult(hiddenHumanToolResultTs + 5_000),
        ],
        {
          quietCutoffMs: kNow - kQuietMs,
          candidateTs: hiddenHumanToolResultTs + 5_000,
          sampleNow: kNow,
        },
      );
      expect(conflictingNestedVerdict).toMatchObject({
        discounted: false,
        observedHumanTs: hiddenHumanToolResultTs,
        reason: "recent_non_artifact",
      });

      // Long-lived recurring topic automations (99, 100 starting at seq:1, 102, 105, 108, and 250 records,
      // every 4 minutes with channel-user/UUID keys rather than "<execRunId>:user") MUST still discount cleanly
      // after bounded limit:100 expansion instead of starving once the transcript reaches 100 records.
      for (const totalRecords of [99, 100, 102, 105, 108, 250]) {
        const turns = Math.ceil(totalRecords / 3);
        const allRecords = [];
        let seq = 1;
        for (let t = turns - 1; t >= 0; t -= 1) {
          const baseTs = kNow - 30_000 - t * 4 * 60_000;
          const execRunId = `run-recurring-${totalRecords}-${t}`;
          allRecords.push(
            {
              ...makeCronUser(baseTs - 10_000, { jobId: "job-rec", cronRunId: `job-rec:${t}` }),
              idempotencyKey: `channel-user:v1:hash-${t}`,
              __openclaw: { seq: seq++, recordTimestampMs: baseTs - 10_000 },
            },
            {
              ...makeCronAssistant(baseTs - 5_000, execRunId),
              __openclaw: { seq: seq++, runId: execRunId, recordTimestampMs: baseTs - 5_000 },
            },
            {
              ...makeAutomationResult(baseTs, { jobId: "job-rec", cronRunId: `job-rec:${t}` }),
              __openclaw: { seq: seq++, recordTimestampMs: baseTs },
            },
          );
        }
        const trimmed = allRecords.slice(-totalRecords).map((m, idx) => ({
          ...m,
          __openclaw: { ...m.__openclaw, seq: idx + 1 },
        }));
        const latestTs = trimmed[trimmed.length - 1].timestamp;
        const longLivedProbe = await readDeferredRestartProbe(
          {
            readGatewayRpc: async (method, params) => {
              if (method === "sessions.list") {
                return { sessions: [makeRow(topicKey, { lastInteractionAt: latestTs })], hasMore: false };
              }
              if (method === "sessions.get") {
                const lim = Number(params?.limit || kTranscriptTailLimit);
                return { messages: trimmed.slice(-lim) };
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
        expect(longLivedProbe.quiet, `totalRecords=${totalRecords}`).toBe(true);
        expect(longLivedProbe.blockedBy, `totalRecords=${totalRecords}`).toEqual([]);
      }

      // Malformed transcript elements (null, primitive, array) MUST NOT throw TypeError in either
      // initial or expanded reads, and MUST fail closed while preserving the latest human watermark.
      const recentAfterNullTs = kNow - 20_000;
      for (const badEl of [null, 42, []]) {
        const initialBadProbe = await readDeferredRestartProbe(
          {
            readGatewayRpc: async (method) => {
              if (method === "sessions.list") {
                return { sessions: [makeRow(topicKey, { lastInteractionAt: cutoffCandidateTs })], hasMore: false };
              }
              if (method === "sessions.get") {
                return { messages: [badEl, makeHumanUser(recentAfterNullTs)] };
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
        expect(initialBadProbe.quiet).toBe(false);
        expect(initialBadProbe.blockedBy).toEqual(["recent_human_activity"]);
        expect(initialBadProbe.lastHumanInteractionAt).toBe(recentAfterNullTs);

        const expandedBadProbe = await readDeferredRestartProbe(
          {
            readGatewayRpc: async (method, params) => {
              if (method === "sessions.list") {
                return { sessions: [makeRow(topicKey, { lastInteractionAt: cutoffCandidateTs })], hasMore: false };
              }
              if (method === "sessions.get") {
                if (Number(params?.limit) > kTranscriptTailLimit) {
                  return {
                    messages: [badEl, makeHumanUser(recentAfterNullTs), ...cutoffNonPredatingTail],
                  };
                }
                return { messages: cutoffNonPredatingTail };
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
        expect(expandedBadProbe.quiet).toBe(false);
        expect(expandedBadProbe.blockedBy).toEqual(["recent_human_activity"]);
        expect(expandedBadProbe.lastHumanInteractionAt).toBe(unverifiedStepEndTs);
      }

      // Expanded tail whose prefix has non-monotonic seq (1, 22, 2..21) or record timestamp post-dating
      // the start of the initial tail MUST be rejected as expanded_tail_inconsistent.
      const seqInitial20 = Array.from({ length: kTranscriptTailLimit }, (_, idx) => {
        const seq = idx + 2;
        const ts = kNow - 5 * 60_000 + idx * 1_000;
        if (idx === kTranscriptTailLimit - 1) {
          return { ...makeAutomationResult(ts), __openclaw: { seq, recordTimestampMs: ts } };
        }
        return {
          ...makeCronAssistant(ts, "run-seq-order"),
          __openclaw: { seq, runId: "run-seq-order", recordTimestampMs: ts },
        };
      });
      const seqOutOfOrderExpanded = [
        { ...makeHumanUser(kNow - 20 * 60_000), __openclaw: { seq: 1, recordTimestampMs: kNow - 20 * 60_000 } },
        {
          ...makeCronUser(kNow - 5 * 60_000 + 30_000),
          __openclaw: { seq: 22, recordTimestampMs: kNow - 5 * 60_000 + 30_000 },
        },
        ...seqInitial20,
      ];
      const seqOutOfOrderProbe = await readDeferredRestartProbe(
        {
          readGatewayRpc: async (method, params) => {
            if (method === "sessions.list") {
              return {
                sessions: [makeRow(topicKey, { lastInteractionAt: seqInitial20[seqInitial20.length - 1].timestamp })],
                hasMore: false,
              };
            }
            if (method === "sessions.get") {
              return {
                messages: Number(params?.limit) > kTranscriptTailLimit ? seqOutOfOrderExpanded : seqInitial20,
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
      expect(seqOutOfOrderProbe.quiet).toBe(false);
      expect(seqOutOfOrderProbe.blockedBy).toEqual(["recent_human_activity"]);

      // Six recurring 27-record automation-only topics each spanning the quiet cutoff MUST all discount
      // within a single limit:20 inspection each (6 <= 10 inspection cap) instead of exhausting the cap.
      const sixTopicRows = [];
      const sixTopicTranscripts = new Map();
      const sixTopicCalls = [];
      for (let topicNum = 1; topicNum <= 6; topicNum += 1) {
        const tKey = `agent:main:telegram:group:-100999:topic:${2000 + topicNum}`;
        const recs = [];
        for (let turn = 8; turn >= 0; turn -= 1) {
          const baseTs = kNow - 30_000 - turn * 4 * 60_000;
          const runId = `run-6t-${topicNum}-${turn}`;
          recs.push(
            {
              ...makeCronUser(baseTs - 10_000, { jobId: `job-6t-${topicNum}`, cronRunId: `job-6t-${topicNum}:${turn}` }),
              idempotencyKey: `channel-user:v1:6t-${topicNum}-${turn}`,
            },
            makeCronAssistant(baseTs - 5_000, runId),
            makeAutomationResult(baseTs, { jobId: `job-6t-${topicNum}`, cronRunId: `job-6t-${topicNum}:${turn}` }),
          );
        }
        const latestTs = recs[recs.length - 1].timestamp;
        sixTopicRows.push(makeRow(tKey, { lastInteractionAt: latestTs }));
        sixTopicTranscripts.set(tKey, recs);
      }
      const sixTopicProbe = await readDeferredRestartProbe(
        {
          readGatewayRpc: async (method, params) => {
            if (method === "sessions.list") {
              return { sessions: sixTopicRows, hasMore: false };
            }
            if (method === "sessions.get") {
              const lim = Number(params?.limit || kTranscriptTailLimit);
              sixTopicCalls.push({ key: params.key, limit: lim });
              return { messages: sixTopicTranscripts.get(params.key).slice(-lim) };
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
      expect(sixTopicProbe.quiet).toBe(true);
      expect(sixTopicProbe.blockedBy).toEqual([]);
      expect(sixTopicCalls).toHaveLength(6);

      // A complete 4-message transcript starting at seq:2 (hidden seq:1 filtered by projection)
      // with an earlier human turn and an ID-less cron turn MUST still discount in one read.
      const seq2CompleteCalls = [];
      const seq2CompleteProbe = await readDeferredRestartProbe(
        {
          readGatewayRpc: async (method, params) => {
            if (method === "sessions.list") {
              return { sessions: [makeRow(topicKey, { lastInteractionAt: kNow - 30_000 })], hasMore: false };
            }
            if (method === "sessions.get") {
              seq2CompleteCalls.push(Number(params?.limit || kTranscriptTailLimit));
              return {
                messages: [
                  { ...makeHumanUser(kNow - 20 * 60_000), __openclaw: { seq: 2, recordTimestampMs: kNow - 20 * 60_000 } },
                  { ...makeCronUser(kNow - 40_000), __openclaw: { seq: 3, recordTimestampMs: kNow - 40_000 } },
                  { ...makeCronAssistant(kNow - 35_000, "run-seq2"), __openclaw: { seq: 4, runId: "run-seq2", recordTimestampMs: kNow - 35_000 } },
                  { ...makeAutomationResult(kNow - 30_000), __openclaw: { seq: 5, recordTimestampMs: kNow - 30_000 } },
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
      expect(seq2CompleteProbe.quiet).toBe(true);
      expect(seq2CompleteProbe.blockedBy).toEqual([]);
      expect(seq2CompleteCalls).toEqual([kTranscriptTailLimit]);
    });

    it("keeps blocking on active runs (hasActiveRun / preflight totalActive / chat bridge) even when all topic transcripts discount as automation", async () => {
      const topicKey = "agent:main:telegram:group:-100999:topic:1006";
      const autoTs = kNow - 60_000;
      const automationTranscript = [
        makeHumanUser(kNow - 30 * 60_000),
        makeCronUser(autoTs - 10_000),
        makeCronAssistant(autoTs - 8_000, "r-active-1"),
        makeNestedTool(autoTs - 6_000, "r-active-1"),
        makeToolResult(autoTs - 4_000, "r-active-1"),
        makeAutomationResult(autoTs),
      ];

      // Case A: topic itself has hasActiveRun: true
      const activeSessionProbe = await readDeferredRestartProbe(
        {
          readGatewayRpc: async (method) => {
            if (method === "sessions.list") {
              return {
                sessions: [
                  makeRow(topicKey, {
                    lastInteractionAt: autoTs,
                    hasActiveRun: true,
                    activeRunIds: ["live-run-1"],
                  }),
                ],
                hasMore: false,
              };
            }
            if (method === "sessions.get") return { messages: automationTranscript };
            return kPreflightSafe;
          },
          isGatewayRunning: async () => true,
          isOnboarded: () => true,
          getChatActivityCounts: () => ({ live: 0 }),
          nowMs: () => kNow,
        },
        { quietMs: kQuietMs },
      );
      expect(activeSessionProbe.quiet).toBe(false);
      expect(activeSessionProbe.blockedBy).toEqual(["active_work"]);
      expect(activeSessionProbe.sessionActiveRunCount).toBe(1);

      // Case B: gateway.restart.preflight reports active embeddedRun
      const busyPreflightProbe = await readDeferredRestartProbe(
        {
          readGatewayRpc: async (method) => {
            if (method === "sessions.list") {
              return { sessions: [makeRow(topicKey, { lastInteractionAt: autoTs })], hasMore: false };
            }
            if (method === "sessions.get") return { messages: automationTranscript };
            return {
              safe: false,
              counts: { ...kPreflightSafe.counts, embeddedRuns: 1, totalActive: 1 },
              blockers: ["embeddedRuns"],
            };
          },
          isGatewayRunning: async () => true,
          isOnboarded: () => true,
          getChatActivityCounts: () => ({ live: 0 }),
          nowMs: () => kNow,
        },
        { quietMs: kQuietMs },
      );
      expect(busyPreflightProbe.quiet).toBe(false);
      expect(busyPreflightProbe.blockedBy).toEqual(["active_work"]);
      expect(busyPreflightProbe.preflightActiveWorkCount).toBe(1);

      // Case C: active Setup UI chat bridge run
      const activeChatBridgeProbe = await readDeferredRestartProbe(
        {
          readGatewayRpc: async (method) => {
            if (method === "sessions.list") {
              return { sessions: [makeRow(topicKey, { lastInteractionAt: autoTs })], hasMore: false };
            }
            if (method === "sessions.get") return { messages: automationTranscript };
            return kPreflightSafe;
          },
          isGatewayRunning: async () => true,
          isOnboarded: () => true,
          getChatActivityCounts: () => ({ live: 1 }),
          nowMs: () => kNow,
        },
        { quietMs: kQuietMs },
      );
      expect(activeChatBridgeProbe.quiet).toBe(false);
      expect(activeChatBridgeProbe.blockedBy).toEqual(["active_chat_bridge"]);
      expect(activeChatBridgeProbe.chatBridgeLiveCount).toBe(1);
    });
  });
});
