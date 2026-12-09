const os = require("os");
const path = require("path");
const express = require("express");
const request = require("supertest");

const {
  kActivitySessionLimit,
  summarizeActiveSessions,
  readGatewayActivity,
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
        oldestRunAgeMs: null,
        byKind: {},
        byChannel: {},
        truncated: false,
      });
    });

    it("aggregates active runs, oldest age, kind/channel breakdowns, and truncated flag", () => {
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
        activeRunCount: 9,
        activeSessionCount: 8,
        oldestRunAgeMs: 80_000,
        byKind: {
          channel: 1,
          cron: 1,
          direct: 1,
          dm: 1,
          relay: 1,
          subagent: 1,
          "telegram-dm": 1,
          "telegram-topic": 2,
        },
        byChannel: {
          cron: 1,
          discord: 1,
          internal: 1,
          other: 1,
          relay: 1,
          subagent: 1,
          telegram: 3,
        },
        truncated: true,
      });
    });

    it("clamps future startedAt timestamps to 0ms", () => {
      const result = summarizeActiveSessions(
        {
          sessions: [makeRow("agent:main:main", { hasActiveRun: true, startedAt: 105_000 })],
        },
        { observedAtMs: 100_000 },
      );
      expect(result.oldestRunAgeMs).toBe(0);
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
        oldestRunAgeMs: null,
        byKind: {},
        byChannel: {},
        truncated: false,
        observedAtMs: 1234,
      });
    });

    it("returns gateway_stopped without calling gateway RPC", async () => {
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
        activeRunCount: 0,
        activeSessionCount: 0,
        oldestRunAgeMs: null,
        byKind: {},
        byChannel: {},
        truncated: false,
        observedAtMs: 2345,
      });
    });

    it("fails honestly with null counts (never fabricated 0) when RPC fails while gateway runs", async () => {
      const clawCmd = vi.fn(async () => ({ ok: false, stdout: "", stderr: "timeout" }));
      const result = await readGatewayActivity({
        clawCmd,
        isOnboarded: () => true,
        isGatewayRunning: async () => true,
        nowMs: () => 3456,
      });
      expect(clawCmd).toHaveBeenCalledTimes(1);
      expect(result).toEqual({
        ok: true,
        available: false,
        reason: "rpc_unavailable",
        gatewayRunning: true,
        activeRunCount: null,
        activeSessionCount: null,
        oldestRunAgeMs: null,
        byKind: {},
        byChannel: {},
        truncated: false,
        observedAtMs: 3456,
      });
    });

    it("queries sessions.list with activeOnly + compact rowMode and returns live summary", async () => {
      const clawCmd = vi.fn(async () => ({
        ok: true,
        stdout: JSON.stringify({
          sessions: [
            makeRow("agent:main:telegram:group:-10042:topic:42", {
              hasActiveRun: true,
              activeRunIds: ["run-1"],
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
      const [cmd] = clawCmd.mock.calls[0];
      expect(cmd).toContain("sessions.list");
      expect(cmd).toContain(`"activeOnly":true`);
      expect(cmd).toContain(`"limit":${kActivitySessionLimit}`);
      expect(cmd).toContain(`"rowMode":"compact"`);
      expect(result).toEqual({
        ok: true,
        available: true,
        reason: null,
        gatewayRunning: true,
        activeRunCount: 1,
        activeSessionCount: 1,
        oldestRunAgeMs: 10_000,
        byKind: { "telegram-topic": 1 },
        byChannel: { telegram: 1 },
        truncated: false,
        observedAtMs: 100_000,
      });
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
});
