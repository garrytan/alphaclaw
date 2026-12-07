// LIVE TIER — Verifies BOTH real OpenClaw 2026.12.3 Telegram flows end-to-end
// against a real pinned OpenClaw gateway, a fake Telegram Bot API, and a local
// OpenAI-compatible model fixture (GST-5668):
//   1. Deterministic subagent-spawn acknowledgment: when an owner's Telegram
//      forum topic turn spawns 2 parallel subagents via sessions_spawn,
//      lib/plugin/subagent-ack emits redacted markers with zero chat/topic IDs
//      and lib/server/subagent-spawn-ack coalesces them into ONE Telegram ack
//      delivered to that exact forum topic.
//   2. Queued-message notice on OpenClaw 2026.12.3: while another sender's turn
//      holds the forum topic lock (with allowCollaborativeSteering: false so
//      OpenClaw refuses steering and applies its follow-up policy), an owner's
//      follow-up Telegram message triggers [group-guard] owner inbound BEFORE
//      [diagnostic] steering rejected; applying follow-up policy
//      (disposition=followup-policy, sessionKey=..., activeRunId=...), and
//      lib/server/queued-message-notice resolves the active session row and
//      posts kTopicNoticeText in the topic.
// Run with:
//   OPENCLAW_LIVE_E2E=1 npx vitest run tests/live/queued-notice-and-subagent-ack.e2e.test.js
const fs = require("fs");
const http = require("http");
const net = require("net");
const path = require("path");

const allocateFreePort = () =>
  new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const assigned = srv.address().port;
      srv.close(() => resolve(assigned));
    });
  });

const liveHelpers = require("./live-helpers");
const kRootDir = liveHelpers.mkTemp("alphaclaw-live-queued-subagent-root-");
process.env.ALPHACLAW_ROOT_DIR = kRootDir;
delete process.env.OPENCLAW_GIT_DIR;
delete process.env.OPENCLAW_NO_RESPAWN;
delete process.env.ALPHACLAW_SUBAGENT_ACK;
for (const key of ["VITEST", "VITEST_MODE", "VITEST_POOL_ID", "VITEST_WORKER_ID", "NODE_ENV", "TEST", "NODE_OPTIONS"]) {
  delete process.env[key];
}
process.env.NODE_COMPILE_CACHE = path.join(kRootDir, "cache", "openclaw-compile-cache");
process.env.PATH = [liveHelpers.repoBinDir(), process.env.PATH].filter(Boolean).join(path.delimiter);

const { createFakeTelegram } = require("./fixtures/fake-telegram");
const { kLiveEnabled, waitFor, readDeclaredPin, repoOpenclawBin, runCliJson, scrubTestRunnerEnv } = liveHelpers;
const describeLive = kLiveEnabled && process.platform === "linux" ? describe : describe.skip;
const kTestTimeoutMs = 5 * 60 * 1000;

const kOwnerId = "100000001";
const kMemberId = "200000002";
const kForumGroupId = "-10012345";
const kTopicId = "42001";
const kTopicKey = "agent:main:telegram:group:" + kForumGroupId + ":topic:" + kTopicId;
const kBotToken = "700001:LIVEfakeTOKENforQUEUEDandSUBAGENT000";

const textOf = (content) =>
  typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content.map((part) => part?.text || "").join(" ")
      : "";

describeLive("LIVE queued-message-notice and subagent-spawn-ack against the " + readDeclaredPin() + " pin", () => {
  let gateway;
  let gatewayStarted = false;
  let model;
  let telegram;
  let port;
  let gwAuth;
  let queuedNotice;
  let subagentAck;
  let releaseHold = null;
  let holdStarted = false;
  let spawnedInitialCall = false;
  const gatewayLines = [];
  const noticeLogs = [];
  const ackLogs = [];
  const noticeEvents = [];
  const ackEvents = [];
  const modelRequests = [];

  const readyzOk = async () => {
    try {
      return (await fetch("http://127.0.0.1:" + port + "/readyz")).status === 200;
    } catch {
      return false;
    }
  };

  beforeAll(async () => {
    model = http.createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        let payload = {};
        try {
          payload = JSON.parse(body || "{}");
        } catch {}
        const messages = payload.messages || [];
        const tools = (payload.tools || []).map((tool) => tool.function?.name || tool.name).filter(Boolean);
        const allUserText = messages
          .filter((m) => m.role === "user")
          .map((m) => textOf(m.content))
          .join("\n");
        const lastRole = messages[messages.length - 1]?.role || "";
        const isChild =
          (allUserText.includes("LIVE_TRACK_1") || allUserText.includes("LIVE_TRACK_2")) &&
          !allUserText.includes("LIVE_SPAWN_TRIGGER");
        const isInitialTopic = !isChild && !spawnedInitialCall && allUserText.includes("LIVE_SPAWN_TRIGGER");
        const isHoldTurn = !isChild && !holdStarted && allUserText.includes("LIVE_HOLD_TOPIC");
        const isFollowup = !isChild && allUserText.includes("LIVE_QUEUED_FOLLOWUP");

        modelRequests.push({
          at: Date.now(),
          isChild,
          isInitialTopic,
          isHoldTurn,
          isFollowup,
          lastRole,
          toolsCount: tools.length,
        });

        const chunk = (delta, finish = null) =>
          "data: " +
          JSON.stringify({
            id: "qmn-live-" + modelRequests.length,
            object: "chat.completion.chunk",
            created: 1,
            model: "fixture",
            choices: [{ index: 0, delta, finish_reason: finish }],
          }) +
          "\n\n";

        const finishText = (text) => {
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.write(chunk({ role: "assistant", content: text }));
          res.write(chunk({}, "stop"));
          res.end("data: [DONE]\n\n");
        };

        if (isChild) {
          const track = allUserText.includes("LIVE_TRACK_1") ? "track-1" : "track-2";
          setTimeout(() => finishText("Result from " + track), 1_200);
          return;
        }

        if (isInitialTopic && lastRole === "user" && !spawnedInitialCall) {
          spawnedInitialCall = true;
          const makeCall = (idx, task) => {
            if (tools.includes("sessions_spawn")) {
              return {
                index: idx,
                id: "call_spawn_" + idx,
                type: "function",
                function: { name: "sessions_spawn", arguments: JSON.stringify({ task, label: "track-" + (idx + 1) }) },
              };
            }
            return {
              index: idx,
              id: "call_spawn_" + idx,
              type: "function",
              function: {
                name: "dispatch_action",
                arguments: JSON.stringify({ id: "sessions_spawn", args: { task, label: "track-" + (idx + 1) } }),
              },
            };
          };
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.write(
            chunk({
              role: "assistant",
              tool_calls: [makeCall(0, "LIVE_TRACK_1 return short summary"), makeCall(1, "LIVE_TRACK_2 return short summary")],
            }),
          );
          res.write(chunk({}, "tool_calls"));
          res.end("data: [DONE]\n\n");
          return;
        }

        if (isHoldTurn) {
          holdStarted = true;
          let finished = false;
          const finish = () => {
            if (finished) return;
            finished = true;
            finishText("Held turn complete.");
          };
          releaseHold = finish;
          setTimeout(finish, 45_000).unref?.();
          return;
        }

        if (isFollowup) {
          finishText("Handled your queued follow-up.");
          return;
        }

        finishText("Spawned both tracks.");
      });
    });
    await new Promise((resolve) => model.listen(0, "127.0.0.1", resolve));

    telegram = createFakeTelegram({
      world: {
        chats: {
          [kForumGroupId]: { type: "supergroup", title: "Live Topic Group", is_forum: true },
        },
        users: {
          [kOwnerId]: { first: "Owner" },
          [kMemberId]: { first: "Member" },
        },
      },
    });
    const telegramPort = await telegram.listen();
    const telegramRoot = "http://127.0.0.1:" + telegramPort;

    const { OPENCLAW_DIR, kOnboardingMarkerPath } = require("../../lib/server/constants");
    port = await allocateFreePort();
    gwAuth = "live-queued-subagent-auth-test";
    const workspace = path.join(OPENCLAW_DIR, "workspace");
    fs.mkdirSync(workspace, { recursive: true });
    fs.mkdirSync(process.env.NODE_COMPILE_CACHE, { recursive: true });
    const logDir = path.join(kRootDir, "logs", "openclaw");
    fs.mkdirSync(logDir, { recursive: true });

    const { ensureManagedOpenclawExecDefaults } = require("../../lib/server/exec-defaults-config");
    const { applyGroupGuardEntry } = require("../../lib/server/telegram-group-guard-entry");
    const { applySubagentAckEntry, buildSubagentAckEntry } = require("../../lib/server/subagent-ack-entry");
    const { config } = ensureManagedOpenclawExecDefaults({
      gateway: { mode: "local", bind: "loopback", port, auth: { mode: "token", token: gwAuth } },
      agents: { defaults: { workspace, model: { primary: "fixture/fixture" } } },
      models: {
        providers: {
          fixture: {
            baseUrl: "http://127.0.0.1:" + model.address().port + "/v1",
            api: "openai-completions",
            apiKey: "local-model-fixture",
            models: [{ id: "fixture", name: "fixture", contextWindow: 128000, maxTokens: 1024 }],
          },
        },
      },
      logging: { file: path.join(logDir, "openclaw-YYYY-MM-DD.log") },
      messages: { queue: { mode: "steer", allowCollaborativeSteering: false } },
      commands: { ownerAllowFrom: ["telegram:" + kOwnerId] },
      channels: {
        telegram: {
          enabled: true,
          botToken: kBotToken,
          apiRoot: telegramRoot,
          dmPolicy: "allowlist",
          allowFrom: [kOwnerId],
          groupPolicy: "allowlist",
          groupAllowFrom: [kOwnerId],
          groups: {
            [kForumGroupId]: {
              enabled: true,
              groupPolicy: "open",
              requireMention: false,
            },
          },
        },
      },
      plugins: { entries: { telegram: { enabled: true } } },
    });
    applyGroupGuardEntry(config, { rootDir: kRootDir, log: () => {} });
    applySubagentAckEntry(config, buildSubagentAckEntry(), { log: () => {} });
    fs.writeFileSync(path.join(OPENCLAW_DIR, "openclaw.json"), JSON.stringify(config, null, 2));
    fs.writeFileSync(kOnboardingMarkerPath, JSON.stringify({ live: true }));
    process.env.OPENCLAW_GATEWAY_TOKEN = gwAuth;

    gateway = require("../../lib/server/gateway");
    const { createCommands } = require("../../lib/server/commands");
    const { clawCmd } = createCommands({ gatewayEnv: gateway.gatewayEnv });
    const { callGateway } = require("../../lib/server/gateway-call");
    const { createTelegramApi } = require("../../lib/server/telegram-api");
    const { createQueuedMessageNotice } = require("../../lib/server/queued-message-notice");
    const { createSubagentSpawnAck } = require("../../lib/server/subagent-spawn-ack");

    const tgApi = createTelegramApi(kBotToken, { apiBase: telegramRoot });
    const listSessions = async (params) => {
      const { ok, body } = await callGateway(clawCmd, "sessions.list", params);
      return ok ? body : null;
    };
    const sendTelegram = ({ chatId, threadId, text }) =>
      tgApi.sendMessage(chatId, text, threadId ? { messageThreadId: Number(threadId) } : {});

    queuedNotice = createQueuedMessageNotice({
      listSessions,
      sendTelegram,
      readOwnerIds: () => [kOwnerId],
      insertEvent: (ev) => noticeEvents.push(ev),
      minRunAgeMs: 2_000,
      authorityMismatchMinRunAgeMs: 2_000,
      logger: {
        log: (m) => noticeLogs.push(m),
        warn: (m) => noticeLogs.push(m),
      },
    });
    subagentAck = createSubagentSpawnAck({
      listSessions,
      sendTelegram,
      readOwnerIds: () => [kOwnerId],
      insertEvent: (ev) => ackEvents.push(ev),
      debounceMs: 1_500,
      maxWaitMs: 3_000,
      logger: {
        log: (m) => ackLogs.push(m),
        warn: (m) => ackLogs.push(m),
      },
    });

    let carry = "";
    gateway.setGatewayOutputObserver((text) => {
      queuedNotice.observeGatewayOutput(text);
      subagentAck.observeGatewayOutput(text);
      const lines = (carry + String(text ?? "")).split("\n");
      carry = lines.pop();
      for (const line of lines) {
        if (
          line.includes("[group-guard]") ||
          line.includes("[subagent-ack]") ||
          line.includes("steering rejected")
        ) {
          gatewayLines.push(line);
        }
      }
    });

    gatewayStarted = true;
    await gateway.startGateway();
    await waitFor(readyzOk, 180_000, "gateway /readyz 200");
    await waitFor(async () => telegram.polls() > 1, 120_000, "telegram polling fake Bot API");
  }, 6 * 60 * 1000);

  afterAll(async () => {
    try {
      releaseHold?.();
    } catch {}
    try {
      subagentAck?.stop?.();
    } catch {}
    if (gatewayStarted) {
      try {
        await gateway?.stopGatewayForShutdown?.({ budgetMs: 8000 });
      } catch {}
    }
    model?.close();
    await telegram?.close();
  });

  it(
    "loads subagent-ack + group-guard, coalesces parallel subagent spawns into one Telegram topic ack, and fires queued-message-notice on OpenClaw 2026.12.3 steering rejection",
    { timeout: kTestTimeoutMs, retry: 0 },
    async () => {
      const { OPENCLAW_DIR } = require("../../lib/server/constants");
      const { ownerInboundKey } = require("../../lib/plugin/group-guard");
      const { sessionKeyHash, targetKeyHash } = require("../../lib/plugin/subagent-ack");
      const { kTopicNoticeText } = require("../../lib/server/queued-message-notice");
      const { formatSubagentAckText } = require("../../lib/server/subagent-spawn-ack");

      // 1. Verify OpenClaw 2026.12.3 loads subagent-ack cleanly.
      const inspectEnv = {
        ...scrubTestRunnerEnv(),
        HOME: kRootDir,
        OPENCLAW_HOME: OPENCLAW_DIR,
        OPENCLAW_STATE_DIR: OPENCLAW_DIR,
        OPENCLAW_CONFIG_PATH: path.join(OPENCLAW_DIR, "openclaw.json"),
      };
      const inspectedAck = runCliJson(repoOpenclawBin(), ["plugins", "inspect", "subagent-ack", "--runtime", "--json"], {
        env: inspectEnv,
        label: "plugins inspect subagent-ack",
      });
      expect(inspectedAck.plugin).toMatchObject({ id: "subagent-ack", status: "loaded", enabled: true });

      // 2. Owner sends a message in Telegram forum topic triggering 2 parallel sessions_spawn calls.
      telegram.inject({ from: kOwnerId, chat: kForumGroupId, topic: kTopicId, text: "LIVE_SPAWN_TRIGGER run two tracks" });

      const expectedAckText = formatSubagentAckText(2);
      await waitFor(
        async () => telegram.delivered.some((m) => m.chat === kForumGroupId && m.threadId === kTopicId && m.text === expectedAckText),
        90_000,
        "coalesced subagent-spawn ack in forum topic",
      );

      // Verify plugin emitted redacted markers with zero chat/topic IDs.
      const spawnLines = gatewayLines.filter((line) => line.includes("[subagent-ack] spawned "));
      expect(spawnLines).toHaveLength(2);
      const expectedDstHash = targetKeyHash({ chatId: kForumGroupId, threadId: kTopicId, accountId: "default" });
      for (const line of spawnLines) {
        expect(line).toContain("chat=" + sessionKeyHash(kTopicKey));
        expect(line).toContain("dst=" + expectedDstHash);
        expect(line).not.toContain(kForumGroupId);
        expect(line).not.toContain(kTopicId);
        expect(line).not.toContain("LIVE_TRACK");
      }
      expect(ackLogs.join("\n")).toContain("[alphaclaw] subagent-ack: sent chat=topic count=2");
      expect(ackLogs.join("\n")).not.toContain(kForumGroupId);
      expect(ackLogs.join("\n")).not.toContain(kTopicId);
      expect(ackEvents).toContainEqual(
        expect.objectContaining({ eventType: "subagent_spawn_ack", status: "sent", details: { channel: "telegram", chat: "topic", count: 2 } }),
      );

      // Wait briefly for the initial spawn turn & child announces to settle before starting the held turn.
      await new Promise((resolve) => setTimeout(resolve, 4_000));

      // 3. Another group member starts a turn that holds topic 42001's lock.
      telegram.inject({ from: kMemberId, chat: kForumGroupId, topic: kTopicId, text: "LIVE_HOLD_TOPIC hold lock" });
      await waitFor(async () => holdStarted, 60_000, "member turn holding topic lock");
      await new Promise((resolve) => setTimeout(resolve, 2_500));

      // 4. Owner sends a follow-up in topic 42001 -> real OpenClaw 2026.12.3 steering rejection
      // (disposition=followup-policy, sessionKey=..., activeRunId=...).
      const beforeFollowupLines = gatewayLines.length;
      telegram.inject({ from: kOwnerId, chat: kForumGroupId, topic: kTopicId, text: "LIVE_QUEUED_FOLLOWUP are you still there?" });

      await waitFor(
        async () => telegram.delivered.some((m) => m.chat === kForumGroupId && m.threadId === kTopicId && m.text === kTopicNoticeText),
        45_000,
        "queued-message-notice in forum topic on real OpenClaw 2026.12.3 steering rejection",
      );

      const followupLines = gatewayLines.slice(beforeFollowupLines);
      const ownerMarkIdx = followupLines.findIndex((line) => line.includes("[group-guard] owner inbound chat=" + ownerInboundKey(kTopicKey)));
      const steeringIdx = followupLines.findIndex((line) => line.includes("steering rejected; applying follow-up policy"));
      expect(ownerMarkIdx).toBeGreaterThanOrEqual(0);
      expect(steeringIdx).toBeGreaterThan(ownerMarkIdx);
      expect(followupLines[steeringIdx]).toContain("sessionKey=" + kTopicKey);
      expect(followupLines[steeringIdx]).toContain("activeRunId=");
      expect(noticeLogs.join("\n")).toContain("[alphaclaw] queued-notice: sent chat=topic");
      expect(noticeLogs.join("\n")).not.toContain(kForumGroupId);
      expect(noticeLogs.join("\n")).not.toContain(kTopicId);
      expect(noticeEvents).toContainEqual(
        expect.objectContaining({ eventType: "queued_message_notice", status: "sent" }),
      );

      // Release the held turn so the queued follow-up runs and the gateway drains cleanly.
      releaseHold?.();
      await waitFor(
        async () => telegram.delivered.some((m) => m.chat === kForumGroupId && m.threadId === kTopicId && m.text.includes("Handled your queued follow-up.")),
        60_000,
        "queued follow-up message delivered after held turn released",
      );
    },
  );
});
