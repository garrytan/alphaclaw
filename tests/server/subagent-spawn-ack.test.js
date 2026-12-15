const path = require("path");
const subagentAckPlugin = require("../../lib/plugin/subagent-ack");
const {
  kSubagentAckPluginId,
  kSubagentAckPluginPath,
  kSubagentAckEnvKey,
  resolveSubagentAckEnabled,
  buildSubagentAckEntry,
  resolveDesiredSubagentAckEntry,
  applySubagentAckEntry,
} = require("../../lib/server/subagent-ack-entry");
const {
  createSubagentSpawnAck,
  formatSubagentAckText,
  resolveSubagentTelegramTarget,
  kSingleSubagentAckText,
} = require("../../lib/server/subagent-spawn-ack");
const { kDeploymentOnlyEnvKeys } = require("../../lib/server/deployment-only-env");
const { resolveStrictAccountTelegramApi } = require("../../lib/server/routes/telegram");

const kOwner = "100000001";
const kSecondOwner = "100000002";
const kStranger = "999888777";
const kGroup = "-10012345";
const kTopic = "42001";
const kOtherTopic = "88888";
const kTopicKey = "agent:main:telegram:group:" + kGroup + ":topic:" + kTopic;
const kOtherTopicKey = "agent:main:telegram:group:" + kGroup + ":topic:" + kOtherTopic;
const kGeneralTopicKey = "agent:main:telegram:group:" + kGroup + ":topic:1";
const kDmKey = "agent:main:main";
const kDirectKey = "agent:main:telegram:direct:" + kOwner;

const makeRow = (id, extras = {}) => ({ key: id, ...extras });

const registerPlugin = (opts = {}) => {
  const handlers = {};
  const lines = [];
  const instance =
    opts.now || opts.recentDeliveryWindowMs !== undefined
      ? subagentAckPlugin.createSubagentAckPlugin(opts)
      : subagentAckPlugin;
  instance.register({
    logger: { info: (line) => lines.push(line), warn: (line) => lines.push(line) },
    on: (name, handler) => {
      handlers[name] = handler;
    },
  });
  return { handlers, lines };
};

const spawnMarkerLine = (sessionId = kTopicKey, runId = "child-run-1", dstTarget = null) =>
  "\u001b[90m2026-12-07T18:55:00.120+00:00\u001b[39m \u001b[36m[plugins]\u001b[39m \u001b[36m[subagent-ack] spawned chat=" +
  subagentAckPlugin.sessionKeyHash(sessionId) +
  " run=" +
  subagentAckPlugin.runKeyHash(runId) +
  (dstTarget ? " dst=" + subagentAckPlugin.targetKeyHash(dstTarget) : "") +
  "\u001b[39m\n";

const deliveredMarkerLine = (sessionId, dstTarget) =>
  "\u001b[90m2026-12-07T18:55:00.120+00:00\u001b[39m \u001b[36m[plugins]\u001b[39m \u001b[36m[subagent-ack] delivered " +
  (sessionId ? "chat=" + subagentAckPlugin.sessionKeyHash(sessionId) + " " : "") +
  "dst=" +
  subagentAckPlugin.targetKeyHash(dstTarget) +
  "\u001b[39m\n";

const suppressMarkerLine = (sessionId = kTopicKey, runId = "child-run-1") =>
  "\u001b[90m2026-12-07T18:55:00.120+00:00\u001b[39m \u001b[36m[plugins]\u001b[39m \u001b[36m[subagent-ack] suppress chat=" +
  subagentAckPlugin.sessionKeyHash(sessionId) +
  " run=" +
  subagentAckPlugin.runKeyHash(runId) +
  "\u001b[39m\n";

describe("subagent-ack plugin", () => {
  it("registers subagent_spawned and subagent_progress and deduplicates when both fire for one run", () => {
    const { handlers, lines } = registerPlugin();
    expect(Object.keys(handlers).sort()).toEqual([
      "after_tool_call",
      "before_tool_call",
      "message_sending",
      "message_sent",
      "subagent_progress",
      "subagent_spawned",
    ]);
    lines.length = 0;

    const child = "agent:main:subagent:abc";
    const topic = kTopicKey;
    const event = {
      phase: "started",
      runId: "child-run-1",
      childSessionKey: child,
      label: "secret research task title",
      requester: { channel: "telegram", accountId: "default", to: "telegram:" + kGroup, threadId: Number(kTopic) },
    };
    const ctx = { runId: "child-run-1", childSessionKey: child, requesterSessionKey: topic };

    handlers.subagent_progress(event, ctx);
    handlers.subagent_spawned(event, ctx);
    handlers.subagent_progress({ ...event, phase: "ended", outcome: "ok" }, ctx);

    expect(lines).toEqual([
      "[subagent-ack] spawned chat=" +
        subagentAckPlugin.sessionKeyHash(kTopicKey) +
        " run=" +
        subagentAckPlugin.runKeyHash("child-run-1") +
        " dst=" +
        subagentAckPlugin.targetKeyHash({ chatId: kGroup, threadId: kTopic, accountId: "default" }),
    ]);
    expect(lines[0]).not.toContain(kGroup);
    expect(lines[0]).not.toContain(kTopic);
    expect(lines[0]).not.toContain("secret research");
    expect(lines[0]).not.toContain("child-run-1");
  });

  it("defers missing-target subagent_progress on shared main sessions so subagent_spawned emits dst hash", () => {
    const { handlers, lines } = registerPlugin();
    lines.length = 0;

    const ctx = { runId: "r-dm-1", requesterSessionKey: kDmKey };
    handlers.subagent_progress({ phase: "started", runId: "r-dm-1", requester: { channel: "telegram" } }, ctx);
    expect(lines).toEqual([]);

    handlers.subagent_spawned(
      { runId: "r-dm-1", requester: { channel: "telegram", accountId: "default", to: "telegram:" + kOwner } },
      ctx,
    );
    expect(lines).toEqual([
      "[subagent-ack] spawned chat=" +
        subagentAckPlugin.sessionKeyHash(kDmKey) +
        " run=" +
        subagentAckPlugin.runKeyHash("r-dm-1") +
        " dst=" +
        subagentAckPlugin.targetKeyHash({ chatId: kOwner, threadId: "", accountId: "default" }),
    ]);
    expect(lines[0]).not.toContain(kOwner);
  });

  it("ignores nested subagent, cron, hook, doctor, heartbeat, synthetic, relay-lane, and non-Telegram spawns", () => {
    const { handlers, lines } = registerPlugin();
    lines.length = 0;
    const cases = [
      [{ runId: "r1", requester: { channel: "telegram", to: "telegram:" + kOwner } }, { requesterSessionKey: "agent:main:subagent:parent-1" }],
      [{ runId: "r2", requester: { channel: "telegram", to: "telegram:" + kOwner } }, { requesterSessionKey: "agent:main:cron:daily" }],
      [{ runId: "r3", requester: { channel: "telegram", to: "telegram:" + kOwner } }, { requesterSessionKey: "agent:main:hook:github" }],
      [{ runId: "r4", requester: { channel: "telegram", to: "telegram:" + kOwner } }, { requesterSessionKey: "agent:main:doctor:check" }],
      [{ runId: "r5", requester: { channel: "telegram", to: "telegram:" + kOwner } }, { requesterSessionKey: "agent:main:relay-capy:lane-1" }],
      [{ runId: "r5b", requester: { channel: "telegram", to: "telegram:" + kOwner } }, { requesterSessionKey: "agent:main:main:heartbeat" }],
      [{ runId: "r5c", requester: { channel: "telegram", to: "telegram:" + kOwner } }, { requesterSessionKey: "hook:gmail:abc" }],
      [{ runId: "r5d", requester: { channel: "telegram", to: "telegram:" + kOwner } }, { requesterSessionKey: "node:worker:1" }],
      [{ runId: "r5e", requester: { channel: "telegram", to: "telegram:" + kOwner } }, { requesterSessionKey: "acp-bridge:1" }],
      [{ runId: "r6", requester: { channel: "discord" } }, { requesterSessionKey: "agent:main:discord:channel:123" }],
      [{ runId: "r7", requester: { channel: "slack" } }, { requesterSessionKey: kTopicKey }],
      [{ runId: "r8", requester: { channel: "telegram" } }, { requesterSessionKey: "agent:main:main" }],
    ];
    for (const [event, ctx] of cases) handlers.subagent_spawned(event, ctx);
    expect(lines).toEqual([]);

    handlers.subagent_spawned(
      { runId: "r9", requester: { channel: "telegram", to: "telegram:" + kOwner } },
      { requesterSessionKey: kDmKey },
    );
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("dst=" + subagentAckPlugin.targetKeyHash({ chatId: kOwner, threadId: "", accountId: "default" }));
  });

  it("suppresses collector and non-announcing spawns across direct, dispatch_action, queued swarm, and mixed parallel calls", () => {
    let clock = Date.parse("2026-12-07T18:55:00.000Z");
    const { handlers, lines } = registerPlugin({ now: () => clock });
    lines.length = 0;

    const requester = { channel: "telegram", accountId: "default", to: "telegram:" + kGroup, threadId: Number(kTopic) };

    // 1. Direct sessions_spawn(collect: true) + synchronous subagent_spawned
    handlers.before_tool_call(
      { toolName: "sessions_spawn", toolCallId: "tc-col-1", params: { task: "secret prompt", collect: true, groupId: "swarm:1" } },
      { sessionKey: kTopicKey, toolCallId: "tc-col-1" },
    );
    handlers.subagent_progress(
      { phase: "started", runId: "col-run-1", childSessionKey: "agent:main:subagent:col-1", requester },
      { runId: "col-run-1", childSessionKey: "agent:main:subagent:col-1", requesterSessionKey: kTopicKey },
    );
    handlers.subagent_spawned(
      { runId: "col-run-1", childSessionKey: "agent:main:subagent:col-1", requester },
      { runId: "col-run-1", childSessionKey: "agent:main:subagent:col-1", requesterSessionKey: kTopicKey },
    );
    handlers.after_tool_call(
      {
        toolName: "sessions_spawn",
        toolCallId: "tc-col-1",
        params: { task: "secret prompt", collect: true, groupId: "swarm:1" },
        result: { details: { status: "accepted", childSessionKey: "agent:main:subagent:col-1", runId: "col-run-1", expectsCompletionMessage: false, groupId: "swarm:1" } },
      },
      { sessionKey: kTopicKey, toolCallId: "tc-col-1" },
    );

    // 2. Queued swarm child: after_tool_call completes before child starts with a distinct gateway runId
    handlers.before_tool_call(
      { toolName: "sessions_spawn", toolCallId: "tc-col-2", params: { task: "queued swarm task", collect: true, groupId: "swarm:1" } },
      { sessionKey: kTopicKey, toolCallId: "tc-col-2" },
    );
    handlers.after_tool_call(
      {
        toolName: "sessions_spawn",
        toolCallId: "tc-col-2",
        params: { task: "queued swarm task", collect: true, groupId: "swarm:1" },
        result: { details: { status: "accepted", childSessionKey: "agent:main:subagent:col-2", runId: "queued-prov-2", expectsCompletionMessage: false, groupId: "swarm:1" } },
      },
      { sessionKey: kTopicKey, toolCallId: "tc-col-2" },
    );
    clock += 15_000;
    handlers.subagent_spawned(
      { runId: "gateway-launch-2", childSessionKey: "agent:main:subagent:col-2", requester },
      { runId: "gateway-launch-2", childSessionKey: "agent:main:subagent:col-2", requesterSessionKey: kTopicKey },
    );

    // 3. dispatch_action wrapper and expectsCompletionMessage: false / outputSchema / event flags
    handlers.before_tool_call(
      {
        toolName: "dispatch_action",
        toolCallId: "tc-disp-3",
        params: { id: "openclaw:core:sessions_spawn", args: { task: "wrapped task", expectsCompletionMessage: false } },
      },
      { sessionKey: kTopicKey, toolCallId: "tc-disp-3" },
    );
    handlers.subagent_spawned(
      { runId: "col-run-3", childSessionKey: "agent:main:subagent:col-3", requester },
      { runId: "col-run-3", childSessionKey: "agent:main:subagent:col-3", requesterSessionKey: kTopicKey },
    );
    handlers.after_tool_call(
      {
        toolName: "dispatch_action",
        toolCallId: "tc-disp-3",
        params: { id: "openclaw:core:sessions_spawn", args: { task: "wrapped task", expectsCompletionMessage: false } },
        result: { details: { status: "accepted", childSessionKey: "agent:main:subagent:col-3", runId: "col-run-3", expectsCompletionMessage: false } },
      },
      { sessionKey: kTopicKey, toolCallId: "tc-disp-3" },
    );

    // 4. Direct non-announcing event fields (future OpenClaw hook payloads)
    handlers.subagent_spawned(
      { runId: "col-run-4", childSessionKey: "agent:main:subagent:col-4", collect: true, requester },
      { runId: "col-run-4", childSessionKey: "agent:main:subagent:col-4", requesterSessionKey: kTopicKey },
    );
    handlers.subagent_spawned(
      { runId: "col-run-5", childSessionKey: "agent:main:subagent:col-5", expectsCompletionMessage: false, requester },
      { runId: "col-run-5", childSessionKey: "agent:main:subagent:col-5", requesterSessionKey: kTopicKey },
    );

    expect(lines).toEqual([]);

    // 5. Mixed concurrent race: collector + detached announcing in-flight together.
    // Collector emits spawned before after_tool_call, then after_tool_call emits suppress.
    handlers.before_tool_call(
      { toolName: "sessions_spawn", toolCallId: "tc-mix-col", params: { task: "collector work", collect: true } },
      { sessionKey: kTopicKey, toolCallId: "tc-mix-col" },
    );
    handlers.before_tool_call(
      { toolName: "sessions_spawn", toolCallId: "tc-mix-det", params: { task: "detached work" } },
      { sessionKey: kTopicKey, toolCallId: "tc-mix-det" },
    );
    handlers.subagent_spawned(
      { runId: "mix-col-gw-run", childSessionKey: "agent:main:subagent:mix-col", requester },
      { runId: "mix-col-gw-run", childSessionKey: "agent:main:subagent:mix-col", requesterSessionKey: kTopicKey },
    );
    handlers.subagent_spawned(
      { runId: "mix-det-run", childSessionKey: "agent:main:subagent:mix-det", requester },
      { runId: "mix-det-run", childSessionKey: "agent:main:subagent:mix-det", requesterSessionKey: kTopicKey },
    );
    handlers.after_tool_call(
      {
        toolName: "sessions_spawn",
        toolCallId: "tc-mix-col",
        params: { task: "collector work", collect: true },
        result: { details: { status: "accepted", childSessionKey: "agent:main:subagent:mix-col", runId: "mix-col-prov-run", expectsCompletionMessage: false } },
      },
      { sessionKey: kTopicKey, toolCallId: "tc-mix-col" },
    );
    handlers.after_tool_call(
      {
        toolName: "sessions_spawn",
        toolCallId: "tc-mix-det",
        params: { task: "detached work" },
        result: { details: { status: "accepted", childSessionKey: "agent:main:subagent:mix-det", runId: "mix-det-run", expectsCompletionMessage: true } },
      },
      { sessionKey: kTopicKey, toolCallId: "tc-mix-det" },
    );

    expect(lines).toEqual([
      "[subagent-ack] spawned chat=" +
        subagentAckPlugin.sessionKeyHash(kTopicKey) +
        " run=" +
        subagentAckPlugin.runKeyHash("mix-col-gw-run") +
        " dst=" +
        subagentAckPlugin.targetKeyHash({ chatId: kGroup, threadId: kTopic, accountId: "default" }),
      "[subagent-ack] spawned chat=" +
        subagentAckPlugin.sessionKeyHash(kTopicKey) +
        " run=" +
        subagentAckPlugin.runKeyHash("mix-det-run") +
        " dst=" +
        subagentAckPlugin.targetKeyHash({ chatId: kGroup, threadId: kTopic, accountId: "default" }),
      "[subagent-ack] suppress chat=" +
        subagentAckPlugin.sessionKeyHash(kTopicKey) +
        " run=" +
        subagentAckPlugin.runKeyHash("mix-col-gw-run"),
    ]);
    const joined = lines.join("\n");
    expect(joined).not.toContain(kGroup);
    expect(joined).not.toContain(kTopic);
    expect(joined).not.toContain("collector work");
    expect(joined).not.toContain("detached work");
  });

  it("suppresses spawns within 60s of a requester delivery to the same topic while keeping other topics and failed sends independent", () => {
    let clock = Date.parse("2026-12-07T18:55:00.000Z");
    const { handlers, lines } = registerPlugin({ now: () => clock });
    lines.length = 0;

    // Threadless deliver-hooks message_sending must NOT clobber topic threadId when message_sent fires.
    handlers.message_sending(
      { to: "telegram:" + kGroup, content: "Private user reply content" },
      { channelId: "telegram", accountId: "default", conversationId: "telegram:" + kGroup, sessionKey: kTopicKey },
    );
    // Failed delivery must NOT arm suppression.
    handlers.message_sent(
      { to: kGroup, content: "Private user reply content", success: false, sessionKey: kTopicKey },
      { channelId: "telegram", accountId: "default", conversationId: kGroup, sessionKey: kTopicKey },
    );
    expect(lines).toEqual([]);

    // Successful preview-finalized or standard delivery in Topic A records redacted delivered marker.
    handlers.message_sending(
      { to: kGroup, content: "Private user reply content", threadId: Number(kTopic), metadata: { channel: "telegram", threadId: Number(kTopic) } },
      { channelId: "telegram", accountId: "default", conversationId: kGroup, sessionKey: kTopicKey },
    );
    handlers.message_sent(
      { to: kGroup, content: "Private user reply content", success: true, messageId: "77", sessionKey: kTopicKey },
      { channelId: "telegram", accountId: "default", conversationId: kGroup, sessionKey: kTopicKey, messageId: "77" },
    );
    const topicDstHash = subagentAckPlugin.targetKeyHash({ chatId: kGroup, threadId: kTopic, accountId: "default" });
    expect(lines).toEqual([
      "[subagent-ack] delivered chat=" + subagentAckPlugin.sessionKeyHash(kTopicKey) + " dst=" + topicDstHash,
    ]);
    expect(lines[0]).not.toContain(kGroup);
    expect(lines[0]).not.toContain(kTopic);
    expect(lines[0]).not.toContain("Private user reply");

    // 30s later: detached spawn in Topic A is suppressed.
    clock += 30_000;
    handlers.subagent_spawned(
      { runId: "suppressed-in-topic-a", requester: { channel: "telegram", accountId: "default", to: "telegram:" + kGroup, threadId: Number(kTopic) } },
      { runId: "suppressed-in-topic-a", requesterSessionKey: kTopicKey },
    );
    expect(lines).toHaveLength(1);

    // Same instant: detached spawn in Topic B is completely independent and emits spawned!
    handlers.subagent_spawned(
      { runId: "allowed-in-topic-b", requester: { channel: "telegram", accountId: "default", to: "telegram:" + kGroup, threadId: Number(kOtherTopic) } },
      { runId: "allowed-in-topic-b", requesterSessionKey: kOtherTopicKey },
    );
    expect(lines).toHaveLength(2);
    expect(lines[1]).toContain("chat=" + subagentAckPlugin.sessionKeyHash(kOtherTopicKey));
    expect(lines[1]).toContain("dst=" + subagentAckPlugin.targetKeyHash({ chatId: kGroup, threadId: kOtherTopic, accountId: "default" }));

    // 59.999s after delivery in Topic A: still suppressed.
    clock += 29_999;
    handlers.subagent_spawned(
      { runId: "still-suppressed-a", requester: { channel: "telegram", accountId: "default", to: "telegram:" + kGroup, threadId: Number(kTopic) } },
      { runId: "still-suppressed-a", requesterSessionKey: kTopicKey },
    );
    expect(lines).toHaveLength(2);

    // Exactly 60.000s after delivery in Topic A: window expired -> allowed again!
    clock += 1;
    handlers.subagent_spawned(
      { runId: "allowed-after-window-a", requester: { channel: "telegram", accountId: "default", to: "telegram:" + kGroup, threadId: Number(kTopic) } },
      { runId: "allowed-after-window-a", requesterSessionKey: kTopicKey },
    );
    expect(lines).toHaveLength(3);
    expect(lines[2]).toContain("run=" + subagentAckPlugin.runKeyHash("allowed-after-window-a"));

    // Background session delivery (e.g. cron) must never suppress foreground topic spawns.
    handlers.message_sent(
      { to: kGroup, content: "cron ping", success: true, messageId: "88", sessionKey: "agent:main:cron:daily" },
      { channelId: "telegram", accountId: "default", conversationId: kGroup, sessionKey: "agent:main:cron:daily" },
    );
    expect(lines).toHaveLength(3);
  });

  it("bounds delivery and suppression tracking maps under sustained high-cardinality traffic", () => {
    let clock = Date.parse("2026-12-07T18:55:00.000Z");
    const { handlers, lines } = registerPlugin({ now: () => clock });
    lines.length = 0;

    const deliveryBurst = 650;
    const trackedBurst = 1150;
    for (let i = 0; i < deliveryBurst; i += 1) {
      clock += 10;
      const key = "agent:main:telegram:group:" + kGroup + ":topic:" + (10_000 + i);
      handlers.message_sent(
        { to: kGroup, content: "hi", success: true, messageId: String(i + 1), sessionKey: key },
        { channelId: "telegram", accountId: "default", conversationId: kGroup, sessionKey: key },
      );
    }
    for (let i = 0; i < trackedBurst; i += 1) {
      clock += 10;
      handlers.after_tool_call(
        {
          toolName: "sessions_spawn",
          toolCallId: "tc-burst-" + i,
          params: { task: "x", collect: true },
          result: { details: { status: "accepted", childSessionKey: "agent:main:subagent:b-" + i, runId: "r-b-" + i, expectsCompletionMessage: false } },
        },
        { sessionKey: kTopicKey, toolCallId: "tc-burst-" + i },
      );
    }

    // Total elapsed is ~18s (well within 60s delivery and 30m suppression TTLs).
    // Most recent entries remain tracked, while oldest index-0 entries were evicted by the map cap.
    const lastDeliveryTopic = 10_000 + deliveryBurst - 1;
    const lastDeliveryKey = "agent:main:telegram:group:" + kGroup + ":topic:" + lastDeliveryTopic;
    const evictedDeliveryKey = "agent:main:telegram:group:" + kGroup + ":topic:10000";
    const lastTrackedIdx = trackedBurst - 1;
    const beforeLines = lines.length;

    handlers.subagent_spawned(
      { runId: "r-recent-delivery", requester: { channel: "telegram", accountId: "default", to: "telegram:" + kGroup, threadId: lastDeliveryTopic } },
      { runId: "r-recent-delivery", requesterSessionKey: lastDeliveryKey },
    );
    handlers.subagent_spawned(
      { runId: "r-b-" + lastTrackedIdx, childSessionKey: "agent:main:subagent:b-" + lastTrackedIdx, requester: { channel: "telegram", accountId: "default", to: "telegram:" + kGroup, threadId: Number(kTopic) } },
      { runId: "r-b-" + lastTrackedIdx, childSessionKey: "agent:main:subagent:b-" + lastTrackedIdx, requesterSessionKey: kTopicKey },
    );
    expect(lines.length).toBe(beforeLines);

    // Index-0 delivery topic and index-0 suppressed child were evicted -> both emit spawned.
    handlers.subagent_spawned(
      { runId: "r-evicted-topic", requester: { channel: "telegram", accountId: "default", to: "telegram:" + kGroup, threadId: 10_000 } },
      { runId: "r-evicted-topic", requesterSessionKey: evictedDeliveryKey },
    );
    expect(lines.length).toBe(beforeLines + 1);

    handlers.subagent_spawned(
      { runId: "r-b-0", childSessionKey: "agent:main:subagent:b-0", requester: { channel: "telegram", accountId: "default", to: "telegram:" + kGroup, threadId: Number(kTopic) } },
      { runId: "r-b-0", childSessionKey: "agent:main:subagent:b-0", requesterSessionKey: kTopicKey },
    );
    expect(lines.length).toBe(beforeLines + 2);
  });

  it("preserves out-of-order pending message_sending correlation, isolates shared buckets, unwraps flat dispatch_action envelopes, and resolves DM private topics", () => {
    let clock = Date.parse("2026-12-07T18:55:00.000Z");
    const { handlers, lines } = registerPlugin({ now: () => clock });
    lines.length = 0;

    // 1. Out-of-order concurrent sessionless message_sending -> message_sent preserves earlier topic entry.
    handlers.message_sending(
      { to: kGroup, content: "msg-a", threadId: Number(kTopic) },
      { channelId: "telegram", accountId: "default", conversationId: kGroup },
    );
    handlers.message_sending(
      { to: kGroup, content: "msg-b", threadId: Number(kOtherTopic) },
      { channelId: "telegram", accountId: "default", conversationId: kGroup },
    );
    // Background or failed sends must not drain pending foreground entries.
    handlers.message_sent(
      { to: kGroup, content: "msg-a", success: true, messageId: "bg-1", sessionKey: "agent:main:cron:daily" },
      { channelId: "telegram", accountId: "default", conversationId: kGroup, sessionKey: "agent:main:cron:daily" },
    );
    handlers.message_sent(
      { to: kGroup, content: "other-failed", success: false },
      { channelId: "telegram", accountId: "default", conversationId: kGroup },
    );
    // Streaming preview reply in Topic A (no message_sending) must use sessionTarget and NEVER steal msg-b from shared bucket.
    handlers.message_sent(
      { to: kGroup, content: "preview-finalized-a", success: true, messageId: "prev-1", sessionKey: kTopicKey },
      { channelId: "telegram", accountId: "default", conversationId: kGroup, sessionKey: kTopicKey },
    );
    expect(lines).toEqual([
      "[subagent-ack] delivered chat=" +
        subagentAckPlugin.sessionKeyHash(kTopicKey) +
        " dst=" +
        subagentAckPlugin.targetKeyHash({ chatId: kGroup, threadId: kTopic, accountId: "default" }),
    ]);

    // Threadless group-root sessionless send must NOT steal msg-b or msg-a (requires exact contentHash match).
    handlers.message_sent(
      { to: kGroup, content: "root-only-msg", success: true, messageId: "root-1" },
      { channelId: "telegram", accountId: "default", conversationId: kGroup },
    );
    expect(lines[1]).toBe(
      "[subagent-ack] delivered dst=" +
        subagentAckPlugin.targetKeyHash({ chatId: kGroup, threadId: "", accountId: "default" }),
    );

    // Now msg-b finishes BEFORE msg-a -> both keep their exact topic dst hashes!
    handlers.message_sent(
      { to: kGroup, content: "msg-b", success: true, messageId: "2" },
      { channelId: "telegram", accountId: "default", conversationId: kGroup },
    );
    handlers.message_sent(
      { to: kGroup, content: "msg-a", success: true, messageId: "1" },
      { channelId: "telegram", accountId: "default", conversationId: kGroup },
    );
    expect(lines[2]).toBe(
      "[subagent-ack] delivered dst=" +
        subagentAckPlugin.targetKeyHash({ chatId: kGroup, threadId: kOtherTopic, accountId: "default" }),
    );
    expect(lines[3]).toBe(
      "[subagent-ack] delivered dst=" +
        subagentAckPlugin.targetKeyHash({ chatId: kGroup, threadId: kTopic, accountId: "default" }),
    );

    // Sessionless dst delivery suppresses matching topic spawn within 60s.
    const countBeforeSpawn = lines.length;
    handlers.subagent_spawned(
      { runId: "r-dst-sup", requester: { channel: "telegram", accountId: "default", to: "telegram:" + kGroup, threadId: Number(kOtherTopic) } },
      { runId: "r-dst-sup", requesterSessionKey: kOtherTopicKey },
    );
    expect(lines.length).toBe(countBeforeSpawn);

    // 2. Flat top-level / args.* / empty-args dispatch_action params + nested wrapper result envelope.
    clock += 70_000;
    const req = { channel: "telegram", accountId: "default", to: "telegram:" + kGroup, threadId: Number(kTopic) };
    handlers.before_tool_call(
      { toolName: "dispatch_action", toolCallId: "tc-flat-1", params: { id: "sessions_spawn", args: {}, task: "flat collector", collect: true } },
      { sessionKey: kTopicKey, toolCallId: "tc-flat-1" },
    );
    handlers.subagent_spawned(
      { runId: "r-flat-col", childSessionKey: "agent:main:subagent:flat-1", requester: req },
      { runId: "r-flat-col", childSessionKey: "agent:main:subagent:flat-1", requesterSessionKey: kTopicKey },
    );
    handlers.after_tool_call(
      {
        toolName: "dispatch_action",
        toolCallId: "tc-flat-1",
        params: { id: "sessions_spawn", "args.collect": true },
        result: {
          details: {
            tool: { id: "openclaw:core:sessions_spawn", name: "sessions_spawn", source: "openclaw" },
            result: {
              content: [{ type: "text", text: JSON.stringify({ status: "accepted", childSessionKey: "agent:main:subagent:flat-queued", runId: "r-flat-prov", expectsCompletionMessage: false, groupId: "swarm:flat" }) }],
              details: { status: "accepted", childSessionKey: "agent:main:subagent:flat-queued", runId: "r-flat-prov", expectsCompletionMessage: false, groupId: "swarm:flat" },
            },
          },
        },
      },
      { sessionKey: kTopicKey, toolCallId: "tc-flat-1" },
    );
    // Queued child from wrapped dispatch_action result stays suppressed on later launch.
    handlers.subagent_spawned(
      { runId: "r-flat-gw", childSessionKey: "agent:main:subagent:flat-queued", requester: req },
      { runId: "r-flat-gw", childSessionKey: "agent:main:subagent:flat-queued", requesterSessionKey: kTopicKey },
    );
    expect(lines.length).toBe(countBeforeSpawn);

    // 3. DM private-topic session keys (:direct:<id>:thread:<id>:<topic> and :main:thread:<id>:<topic>) + omitted ctx.accountId named account.
    const dmTopicKey = "agent:main:telegram:ops:direct:" + kOwner + ":thread:" + kOwner + ":77";
    handlers.message_sent(
      { to: kOwner, content: "dm topic preview", success: true, messageId: "dm-77", sessionKey: dmTopicKey },
      { channelId: "telegram", conversationId: kOwner, sessionKey: dmTopicKey },
    );
    expect(lines[lines.length - 1]).toBe(
      "[subagent-ack] delivered chat=" +
        subagentAckPlugin.sessionKeyHash(dmTopicKey) +
        " dst=" +
        subagentAckPlugin.targetKeyHash({ chatId: kOwner, threadId: "77", accountId: "ops" }),
    );
    const mainDmTopicKey = "agent:main:main:thread:" + kOwner + ":91";
    handlers.message_sent(
      { to: kOwner, content: "main dm topic", success: true, messageId: "dm-91", sessionKey: mainDmTopicKey },
      { channelId: "telegram", accountId: "default", conversationId: kOwner, sessionKey: mainDmTopicKey },
    );
    expect(lines[lines.length - 1]).toBe(
      "[subagent-ack] delivered chat=" +
        subagentAckPlugin.sessionKeyHash(mainDmTopicKey) +
        " dst=" +
        subagentAckPlugin.targetKeyHash({ chatId: kOwner, threadId: "91", accountId: "default" }),
    );
  });
});

describe("subagent-ack plugin entry config", () => {
  const quiet = { log: () => {} };

  it("lists ALPHACLAW_SUBAGENT_ACK as deployment-only and defaults to enabled", () => {
    expect(kDeploymentOnlyEnvKeys).toContain(kSubagentAckEnvKey);
    expect(resolveSubagentAckEnabled({})).toBe(true);
    for (const off of ["off", "0", "false", "no", "disabled", " OFF "]) {
      expect(resolveSubagentAckEnabled({ [kSubagentAckEnvKey]: off })).toBe(false);
    }
    expect(resolveDesiredSubagentAckEntry({ env: {}, cfg: {} })).toBeNull();
    expect(resolveDesiredSubagentAckEntry({ env: { [kSubagentAckEnvKey]: "off" }, cfg: { channels: { telegram: { enabled: true } } } })).toBeNull();
    expect(resolveDesiredSubagentAckEntry({ env: {}, cfg: { channels: { telegram: { enabled: true } } } })).toEqual(buildSubagentAckEntry());
  });

  it("configures owner-marked entry on Telegram boxes, leaves foreign entries alone, and removes cleanly when disabled", () => {
    const cfg = { channels: { telegram: { enabled: true } } };
    expect(applySubagentAckEntry(cfg, buildSubagentAckEntry(), quiet)).toEqual({ changed: true, conflict: false });
    expect(cfg.plugins.allow).toBeUndefined();
    expect(cfg.plugins.load.paths).toEqual([kSubagentAckPluginPath]);
    expect(kSubagentAckPluginPath).toBe(path.resolve(__dirname, "../../lib/plugin/subagent-ack"));
    expect(cfg.plugins.entries[kSubagentAckPluginId]).toEqual({
      enabled: true,
      config: { _alphaclawManaged: "subagent-ack" },
    });
    expect(applySubagentAckEntry(cfg, buildSubagentAckEntry(), quiet)).toEqual({ changed: false, conflict: false });

    const allowlisted = {
      channels: { telegram: { enabled: true } },
      plugins: { allow: ["telegram"], load: { paths: ["/old/plugin/subagent-ack"] }, entries: {} },
    };
    expect(applySubagentAckEntry(allowlisted, buildSubagentAckEntry(), quiet)).toEqual({ changed: true, conflict: false });
    expect(allowlisted.plugins.allow).toEqual(["telegram", "subagent-ack", "memory-core"]);
    expect(allowlisted.plugins.load.paths).toEqual([kSubagentAckPluginPath]);

    expect(applySubagentAckEntry(allowlisted, null, quiet)).toEqual({ changed: true, conflict: false });
    expect(allowlisted.plugins.entries[kSubagentAckPluginId]).toBeUndefined();
    expect(allowlisted.plugins.load.paths).toEqual([]);
    expect(allowlisted.plugins.allow).toEqual(["telegram", "memory-core"]);

    const foreign = { plugins: { entries: { [kSubagentAckPluginId]: { enabled: false, config: {} } } } };
    expect(applySubagentAckEntry(foreign, buildSubagentAckEntry(), quiet)).toEqual({ changed: false, conflict: true });
    expect(applySubagentAckEntry(foreign, null, quiet)).toEqual({ changed: false, conflict: false });
  });
});

describe("server/subagent-spawn-ack", () => {
  let clock;
  let rows;
  let sendTelegram;
  let insertEvent;
  let logger;
  let listSessions;
  let blockedGroups;
  let enabled;
  let owners;
  let accounts;
  let timers;
  let nextTimerId;
  let ack;

  const fireNextTimer = () => {
    const active = timers.filter((t) => !t.cancelled);
    expect(active.length).toBeGreaterThan(0);
    active.sort((a, b) => a.dueAt - b.dueAt);
    const next = active[0];
    next.cancelled = true;
    clock = Math.max(clock, next.dueAt);
    next.fn();
  };

  beforeEach(() => {
    clock = Date.parse("2026-12-07T18:55:00.000Z");
    owners = [kOwner];
    accounts = ["default"];
    rows = [
      makeRow(kTopicKey, {
        sessionId: "sess-topic",
        deliveryContext: { channel: "telegram", to: "telegram:" + kGroup, threadId: kTopic, accountId: "default" },
      }),
      makeRow(kOtherTopicKey, {
        sessionId: "sess-other",
        deliveryContext: { channel: "telegram", to: "telegram:" + kGroup, threadId: kOtherTopic, accountId: "default" },
      }),
    ];
    sendTelegram = vi.fn(async () => {});
    insertEvent = vi.fn();
    logger = { log: vi.fn(), warn: vi.fn() };
    listSessions = vi.fn(async () => ({ sessions: rows }));
    blockedGroups = new Set();
    enabled = true;
    timers = [];
    nextTimerId = 1;
    ack = createSubagentSpawnAck({
      listSessions,
      sendTelegram,
      readOwnerIds: () => owners,
      readAccountIds: () => accounts,
      isBlockedGroup: (chatId) => blockedGroups.has(chatId),
      isEnabled: () => enabled,
      insertEvent,
      now: () => clock,
      setTimer: (fn, ms) => {
        const entry = { id: nextTimerId++, fn, ms, dueAt: clock + ms, cancelled: false };
        timers.push(entry);
        return entry;
      },
      clearTimer: (entry) => {
        if (entry) entry.cancelled = true;
      },
      logger,
    });
  });

  it("sends one crisp acknowledgment for a single spawn in a Telegram forum topic with zero IDs logged", async () => {
    ack.observeGatewayOutput(spawnMarkerLine(kTopicKey, "run-1"));
    expect(sendTelegram).not.toHaveBeenCalled();
    fireNextTimer();
    await ack.settled();

    expect(listSessions).toHaveBeenCalledWith({ limit: 200, rowMode: "compact" });
    expect(sendTelegram).toHaveBeenCalledTimes(1);
    expect(sendTelegram).toHaveBeenCalledWith({
      accountId: "default",
      chatId: kGroup,
      threadId: kTopic,
      text: kSingleSubagentAckText,
    });
    expect(insertEvent).toHaveBeenCalledWith({
      eventType: "subagent_spawn_ack",
      source: "subagent_ack",
      status: "sent",
      details: { channel: "telegram", chat: "topic", count: 1 },
    });
    const logged = logger.log.mock.calls.map((c) => c[0]).join("\n");
    expect(logged).toContain("[alphaclaw] subagent-ack: sent chat=topic count=1");
    expect(logged).not.toContain(kGroup);
    expect(logged).not.toContain(kTopic);
    expect(logged).not.toContain(kTopicKey);
  });

  it("coalesces parallel multi-spawns in one turn into a single ack and ignores duplicate run markers", async () => {
    ack.observeGatewayOutput(spawnMarkerLine(kTopicKey, "run-1"));
    clock += 300;
    ack.observeGatewayOutput(spawnMarkerLine(kTopicKey, "run-2"));
    clock += 400;
    ack.observeGatewayOutput(spawnMarkerLine(kTopicKey, "run-2"));
    ack.observeGatewayOutput(spawnMarkerLine(kTopicKey, "run-3"));

    fireNextTimer();
    await ack.settled();

    expect(sendTelegram).toHaveBeenCalledTimes(1);
    expect(sendTelegram).toHaveBeenCalledWith({
      accountId: "default",
      chatId: kGroup,
      threadId: kTopic,
      text: formatSubagentAckText(3),
    });
    expect(formatSubagentAckText(3)).toBe("On it — kicked off 3 background tasks in parallel, I'll follow up as they finish.");
  });

  it("caps sliding debounce at maxWaitMs for staggered spawns and enforces per-chat cooldown", async () => {
    ack.observeGatewayOutput(spawnMarkerLine(kTopicKey, "run-1"));
    clock += 1_200;
    ack.observeGatewayOutput(spawnMarkerLine(kTopicKey, "run-2"));
    clock += 1_200;
    ack.observeGatewayOutput(spawnMarkerLine(kTopicKey, "run-3"));
    const active = timers.filter((t) => !t.cancelled);
    expect(active).toHaveLength(1);
    expect(active[0].ms).toBe(1_100);
    fireNextTimer();
    await ack.settled();
    expect(sendTelegram).toHaveBeenCalledTimes(1);

    clock += 5_000;
    ack.observeGatewayOutput(spawnMarkerLine(kTopicKey, "run-4"));
    fireNextTimer();
    await ack.settled();
    expect(sendTelegram).toHaveBeenCalledTimes(1);

    clock += 12_000;
    ack.observeGatewayOutput(spawnMarkerLine(kTopicKey, "run-5"));
    fireNextTimer();
    await ack.settled();
    expect(sendTelegram).toHaveBeenCalledTimes(2);
  });

  it("routes separate topics independently and never leaks across topics even if deliveryContext drifted", async () => {
    rows = [
      makeRow(kTopicKey, {
        deliveryContext: { channel: "telegram", to: "telegram:" + kGroup, threadId: kOtherTopic, accountId: "ops" },
      }),
      makeRow(kOtherTopicKey, {
        deliveryContext: { channel: "telegram", to: "telegram:" + kGroup, threadId: kOtherTopic, accountId: "default" },
      }),
    ];
    ack.observeGatewayOutput(
      spawnMarkerLine(kTopicKey, "r-a", { chatId: kGroup, threadId: kTopic, accountId: "ops" }) +
        spawnMarkerLine(kOtherTopicKey, "r-b", { chatId: kGroup, threadId: kOtherTopic, accountId: "default" }),
    );
    fireNextTimer();
    fireNextTimer();
    await ack.settled();

    expect(sendTelegram).toHaveBeenCalledTimes(2);
    expect(sendTelegram).toHaveBeenCalledWith({
      accountId: "ops",
      chatId: kGroup,
      threadId: kTopic,
      text: kSingleSubagentAckText,
    });
    expect(sendTelegram).toHaveBeenCalledWith({
      accountId: "default",
      chatId: kGroup,
      threadId: kOtherTopic,
      text: kSingleSubagentAckText,
    });
  });

  it("skips General topic thread id 1, allows owner DMs, and blocks non-owner DMs and blocked groups", async () => {
    rows = [
      { key: kGeneralTopicKey, deliveryContext: { channel: "telegram", to: "telegram:" + kGroup, threadId: 1, accountId: "default" } },
      { key: kDmKey, deliveryContext: { channel: "telegram", to: "telegram:" + kOwner, accountId: "default" } },
      { key: kDirectKey, accountId: "default" },
    ];
    ack.observeGatewayOutput(spawnMarkerLine(kGeneralTopicKey, "r-gen"));
    fireNextTimer();
    await ack.settled();
    expect(sendTelegram).toHaveBeenLastCalledWith({ accountId: "default", chatId: kGroup, threadId: "", text: kSingleSubagentAckText });

    ack.observeGatewayOutput(spawnMarkerLine(kDmKey, "r-dm", { chatId: kOwner, threadId: "", accountId: "default" }));
    fireNextTimer();
    await ack.settled();
    expect(sendTelegram).toHaveBeenLastCalledWith({ accountId: "default", chatId: kOwner, threadId: "", text: kSingleSubagentAckText });

    // A dst-less marker on a shared main session fails closed instead of
    // reading mutable deliveryContext.
    clock += 20_000;
    ack.observeGatewayOutput(spawnMarkerLine(kDmKey, "r-dm-no-dst"));
    fireNextTimer();
    await ack.settled();
    expect(sendTelegram).toHaveBeenCalledTimes(2);

    rows = [makeRow(kDmKey, { deliveryContext: { channel: "telegram", to: "telegram:" + kStranger, accountId: "default" } })];
    clock += 20_000;
    ack.observeGatewayOutput(spawnMarkerLine(kDmKey, "r-stranger", { chatId: kStranger, threadId: "", accountId: "default" }));
    fireNextTimer();
    await ack.settled();
    expect(sendTelegram).toHaveBeenCalledTimes(2);

    rows = [{ key: kTopicKey, deliveryContext: { channel: "telegram", to: "telegram:" + kGroup, threadId: kTopic, accountId: "default" } }];
    blockedGroups.add(kGroup);
    ack.observeGatewayOutput(spawnMarkerLine(kTopicKey, "r-blocked"));
    fireNextTimer();
    await ack.settled();
    expect(sendTelegram).toHaveBeenCalledTimes(2);
  });

  it("respects opt-out, handles chunked lines, fails open on send/list errors, and clears timers on stop", async () => {
    enabled = false;
    ack.observeGatewayOutput(spawnMarkerLine(kTopicKey, "r-off"));
    expect(timers.filter((t) => !t.cancelled)).toHaveLength(0);

    enabled = true;
    sendTelegram.mockRejectedValueOnce(new Error("Bad Request: message thread not found"));
    const line = spawnMarkerLine(kTopicKey, "r-err");
    ack.observeGatewayOutput(line.slice(0, 30));
    ack.observeGatewayOutput(line.slice(30));
    fireNextTimer();
    await ack.settled();
    expect(insertEvent).toHaveBeenCalledWith(expect.objectContaining({ eventType: "subagent_spawn_ack", status: "failed" }));

    // A send failure must not arm cooldown for the next burst.
    ack.observeGatewayOutput(spawnMarkerLine(kTopicKey, "r-recover"));
    fireNextTimer();
    await ack.settled();
    expect(sendTelegram).toHaveBeenCalledTimes(2);

    listSessions.mockRejectedValueOnce(new Error("gateway unavailable"));
    clock += 20_000;
    ack.observeGatewayOutput(spawnMarkerLine(kTopicKey, "r-list-err"));
    fireNextTimer();
    await ack.settled();
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("check failed: gateway unavailable"));

    ack.observeGatewayOutput(spawnMarkerLine(kOtherTopicKey, "r-stop"));
    ack.stop();
    expect(timers.filter((t) => !t.cancelled)).toHaveLength(0);
  });

  it("isolates two owners sharing dmScope main: routes each ack to the spawning owner and never leaks across DMs", async () => {
    owners = [kOwner, kSecondOwner];
    accounts = ["default", "ops"];
    // Owner A spawns on shared agent:main:main, then Owner B messages before
    // debounce flushes so deliveryContext moves to Owner B.
    rows = [
      makeRow(kDmKey, {
        deliveryContext: { channel: "telegram", to: "telegram:" + kSecondOwner, accountId: "default" },
      }),
    ];
    ack.observeGatewayOutput(
      spawnMarkerLine(kDmKey, "run-owner-a-1", { chatId: kOwner, threadId: "", accountId: "default" }),
    );
    fireNextTimer();
    await ack.settled();

    expect(sendTelegram).toHaveBeenCalledTimes(1);
    expect(sendTelegram).toHaveBeenCalledWith({
      accountId: "default",
      chatId: kOwner,
      threadId: "",
      text: kSingleSubagentAckText,
    });

    // Owner B spawns immediately after: independent batch and cooldown (not
    // suppressed by Owner A's cooldown).
    clock += 1_000;
    ack.observeGatewayOutput(
      spawnMarkerLine(kDmKey, "run-owner-b-1", { chatId: kSecondOwner, threadId: "", accountId: "default" }) +
        spawnMarkerLine(kDmKey, "run-owner-b-2", { chatId: kSecondOwner, threadId: "", accountId: "default" }),
    );
    fireNextTimer();
    await ack.settled();

    expect(sendTelegram).toHaveBeenCalledTimes(2);
    expect(sendTelegram).toHaveBeenLastCalledWith({
      accountId: "default",
      chatId: kSecondOwner,
      threadId: "",
      text: formatSubagentAckText(2),
    });

    // Multi-account shared main: Owner A spawned on account "ops" while
    // deliveryContext already shifted to Owner B on account "default".
    clock += 20_000;
    ack.observeGatewayOutput(
      spawnMarkerLine(kDmKey, "run-owner-a-ops", { chatId: kOwner, threadId: "", accountId: "ops" }),
    );
    fireNextTimer();
    await ack.settled();

    expect(sendTelegram).toHaveBeenCalledTimes(3);
    expect(sendTelegram).toHaveBeenLastCalledWith({
      accountId: "ops",
      chatId: kOwner,
      threadId: "",
      text: kSingleSubagentAckText,
    });

    // Non-owner dstHash on shared main fails closed even when deliveryContext
    // currently points at an authorized owner.
    clock += 20_000;
    ack.observeGatewayOutput(
      spawnMarkerLine(kDmKey, "run-stranger", { chatId: kStranger, threadId: "", accountId: "default" }),
    );
    fireNextTimer();
    await ack.settled();

    expect(sendTelegram).toHaveBeenCalledTimes(3);
    const logged = logger.log.mock.calls.map((c) => c[0]).join("\n");
    expect(logged).toContain("skipped status=target_mismatch count=1");
    expect(logged).not.toContain(kOwner);
    expect(logged).not.toContain(kSecondOwner);
    expect(logged).not.toContain(kStranger);
  });

  it("does not misclassify foreground agent or Telegram account names like doctor, hook, or cron as background", () => {
    expect(subagentAckPlugin.isBackgroundRequesterSession("agent:doctor:telegram:direct:" + kOwner)).toBe(false);
    expect(subagentAckPlugin.isBackgroundRequesterSession("agent:main:telegram:doctor:direct:" + kOwner)).toBe(false);
    expect(subagentAckPlugin.isBackgroundRequesterSession("agent:main:telegram:cron:direct:" + kOwner)).toBe(false);
    expect(subagentAckPlugin.isBackgroundRequesterSession("agent:main:telegram:subagent:direct:" + kOwner)).toBe(false);
    expect(subagentAckPlugin.isBackgroundRequesterSession("agent:hook:telegram:group:" + kGroup + ":topic:" + kTopic)).toBe(false);
    expect(subagentAckPlugin.isBackgroundRequesterSession("agent:main:telegram:group:" + kGroup + ":topic:" + kTopic + ":heartbeat")).toBe(true);
    expect(subagentAckPlugin.isBackgroundRequesterSession("agent:main:doctor:check")).toBe(true);
    expect(subagentAckPlugin.isBackgroundRequesterSession("agent:main:main:heartbeat")).toBe(true);
    expect(subagentAckPlugin.isBackgroundRequesterSession("hook:gmail:1")).toBe(true);
    expect(subagentAckPlugin.isBackgroundRequesterSession("node:worker:1")).toBe(true);
    expect(subagentAckPlugin.isBackgroundRequesterSession("acp-bridge:1")).toBe(true);
  });

  it("coalesces mixed dst-less and dst-bearing markers for one scoped topic, fails closed on isBlockedGroup errors, and drops stale batches", async () => {
    ack.observeGatewayOutput(
      spawnMarkerLine(kTopicKey, "r-mix-1") +
        spawnMarkerLine(kTopicKey, "r-mix-2", { chatId: kGroup, threadId: kTopic, accountId: "default" }),
    );
    fireNextTimer();
    await ack.settled();
    expect(sendTelegram).toHaveBeenCalledTimes(1);
    expect(sendTelegram).toHaveBeenLastCalledWith({
      accountId: "default",
      chatId: kGroup,
      threadId: kTopic,
      text: formatSubagentAckText(2),
    });

    // Throwing isBlockedGroup fails closed instead of posting.
    const failClosedAck = createSubagentSpawnAck({
      listSessions,
      sendTelegram,
      readOwnerIds: () => owners,
      isBlockedGroup: () => {
        throw new Error("rules unreadable");
      },
      now: () => clock,
      setTimer: (fn, ms) => {
        const entry = { id: nextTimerId++, fn, ms, dueAt: clock + ms, cancelled: false };
        timers.push(entry);
        return entry;
      },
      clearTimer: (entry) => {
        if (entry) entry.cancelled = true;
      },
      logger,
    });
    clock += 20_000;
    failClosedAck.observeGatewayOutput(spawnMarkerLine(kTopicKey, "r-err-block", { chatId: kGroup, threadId: kTopic, accountId: "default" }));
    fireNextTimer();
    await failClosedAck.settled();
    expect(sendTelegram).toHaveBeenCalledTimes(1);

    // A batch that waited past kMaxBatchAgeMs behind a stalled send is dropped as stale.
    clock += 20_000;
    ack.observeGatewayOutput(spawnMarkerLine(kOtherTopicKey, "r-stale", { chatId: kGroup, threadId: kOtherTopic, accountId: "default" }));
    clock += 65_000;
    fireNextTimer();
    await ack.settled();
    expect(sendTelegram).toHaveBeenCalledTimes(1);
    expect(logger.log.mock.calls.map((c) => c[0]).join("\n")).toContain("skipped status=stale_batch count=1");
  });

  it("resolves authoritative Telegram group/topic and direct targets (including private topics) from session keys", () => {
    expect(resolveSubagentTelegramTarget({ key: kTopicKey, deliveryContext: { accountId: "ops", to: "telegram:-100999:topic:1" } })).toEqual({
      chatId: kGroup,
      threadId: kTopic,
      accountId: "ops",
    });
    expect(resolveSubagentTelegramTarget({ key: "agent:main:telegram:ops:direct:" + kOwner })).toEqual({
      chatId: kOwner,
      threadId: "",
      accountId: "ops",
    });
    expect(
      resolveSubagentTelegramTarget(
        makeRow("agent:main:telegram:ops:direct:" + kOwner, {
          deliveryContext: { threadId: "77" },
        }),
      ),
    ).toEqual({
      chatId: kOwner,
      threadId: "77",
      accountId: "ops",
    });
    expect(resolveSubagentTelegramTarget({ key: "agent:main:discord:channel:123" })).toBeNull();
  });

  it("resolves Telegram account credentials strictly: prefers explicit botToken, blocks non-Telegram env refs, and never substitutes another bot", () => {
    const defaultClient = { id: "default-bot" };
    const createStub = (getVal) => ({ resolved: getVal() });
    const fakeOpsEnv = "12345:AAAAAAAAAAAAAAAAAAAAenv1";
    const fakeOpsCfg = "12345:AAAAAAAAAAAAAAAAAAAAcfg2";
    const fakeDefCfg = "12345:AAAAAAAAAAAAAAAAAAAAdef3";
    expect(resolveStrictAccountTelegramApi("default", defaultClient, { env: {}, createApi: createStub })).toBe(defaultClient);
    // Explicit accounts.default.botToken wins over defaultClient.
    expect(
      resolveStrictAccountTelegramApi("default", defaultClient, {
        env: {},
        readConfig: () => ({ channels: { telegram: { accounts: { default: { botToken: fakeDefCfg } } } } }),
        createApi: createStub,
      }),
    ).toEqual({ resolved: fakeDefCfg });
    // Explicit accounts.ops.botToken wins over a stale derived env var.
    expect(
      resolveStrictAccountTelegramApi("ops", defaultClient, {
        env: { TELEGRAM_BOT_TOKEN_OPS: fakeOpsEnv },
        readConfig: () => ({ channels: { telegram: { accounts: { ops: { botToken: fakeOpsCfg } } } } }),
        createApi: createStub,
      }),
    ).toEqual({ resolved: fakeOpsCfg });
    // Derived env var works when accounts.ops.botToken is omitted.
    expect(
      resolveStrictAccountTelegramApi("ops", defaultClient, {
        env: { TELEGRAM_BOT_TOKEN_OPS: fakeOpsEnv },
        createApi: createStub,
      }),
    ).toEqual({ resolved: fakeOpsEnv });
    // Allowed TELEGRAM_BOT_TOKEN_* env placeholder resolves cleanly.
    expect(
      resolveStrictAccountTelegramApi("ops", defaultClient, {
        env: { TELEGRAM_BOT_TOKEN_ROTATED: fakeOpsEnv },
        readConfig: () => ({ channels: { telegram: { accounts: { ops: { botToken: "${TELEGRAM_BOT_TOKEN_ROTATED}" } } } } }),
        createApi: createStub,
      }),
    ).toEqual({ resolved: fakeOpsEnv });
    // Arbitrary non-Telegram env variable names are refused (never exfiltrated to Telegram).
    expect(
      resolveStrictAccountTelegramApi("ops", defaultClient, {
        env: { UNRELATED_SERVER_VAR: fakeOpsEnv, TELEGRAM_BOT_TOKEN_OPS: fakeOpsCfg },
        readConfig: () => ({ channels: { telegram: { accounts: { ops: { botToken: "${UNRELATED_SERVER_VAR}" } } } } }),
        createApi: createStub,
      }),
    ).toBeNull();
    // Missing named account returns null instead of falling back to defaultClient.
    expect(
      resolveStrictAccountTelegramApi("ops", defaultClient, {
        env: {},
        readConfig: () => ({ channels: { telegram: { accounts: {} } } }),
        createApi: createStub,
      }),
    ).toBeNull();
  });

  it("stamps cooldown after sendTelegram completes so a slow send does not defeat the 15s cooldown", async () => {
    sendTelegram.mockImplementationOnce(async () => {
      clock += 20_000;
    });
    ack.observeGatewayOutput(spawnMarkerLine(kTopicKey, "r-slow-1", { chatId: kGroup, threadId: kTopic, accountId: "default" }));
    fireNextTimer();
    await ack.settled();
    expect(sendTelegram).toHaveBeenCalledTimes(1);

    // 5s after the slow send finished must still be inside the 15s cooldown.
    clock += 5_000;
    ack.observeGatewayOutput(spawnMarkerLine(kTopicKey, "r-slow-2", { chatId: kGroup, threadId: kTopic, accountId: "default" }));
    fireNextTimer();
    await ack.settled();
    expect(sendTelegram).toHaveBeenCalledTimes(1);
  });

  it("suppresses acks within 60s of a delivered marker in the same topic, cancels pending debounce batches, and keeps other topics independent", async () => {
    const topicATarget = { chatId: kGroup, threadId: kTopic, accountId: "default" };
    const topicBTarget = { chatId: kGroup, threadId: kOtherTopic, accountId: "default" };

    // 1. Spawn in Topic A, then agent replies in Topic A during the 1.5s debounce -> pending batch cancelled, 0 acks.
    ack.observeGatewayOutput(spawnMarkerLine(kTopicKey, "r-deb-1", topicATarget));
    clock += 300;
    ack.observeGatewayOutput(deliveredMarkerLine(kTopicKey, topicATarget));
    expect(timers.filter((t) => !t.cancelled)).toHaveLength(0);
    expect(sendTelegram).not.toHaveBeenCalled();

    // 2. Another detached spawn in Topic A 30s later (<60s window) -> suppressed without scheduling a timer.
    clock += 30_000;
    ack.observeGatewayOutput(spawnMarkerLine(kTopicKey, "r-deb-2", topicATarget));
    expect(timers.filter((t) => !t.cancelled)).toHaveLength(0);
    expect(sendTelegram).not.toHaveBeenCalled();

    // 3. Same instant: detached spawn in Topic B -> independent, sends 1 ack to Topic B.
    ack.observeGatewayOutput(spawnMarkerLine(kOtherTopicKey, "r-other-1", topicBTarget));
    fireNextTimer();
    await ack.settled();
    expect(sendTelegram).toHaveBeenCalledTimes(1);
    expect(sendTelegram).toHaveBeenLastCalledWith({
      accountId: "default",
      chatId: kGroup,
      threadId: kOtherTopic,
      text: kSingleSubagentAckText,
    });

    // 4. Legacy dst-less spawn marker in Topic A still within 60s -> resolved via sessions.list and skipped as recent_delivery.
    clock += 10_000;
    ack.observeGatewayOutput(spawnMarkerLine(kTopicKey, "r-nodst-in-window"));
    fireNextTimer();
    await ack.settled();
    expect(sendTelegram).toHaveBeenCalledTimes(1);

    // 5. After 60s elapses from Topic A's delivery -> detached spawn in Topic A acks again!
    clock += 20_000;
    ack.observeGatewayOutput(spawnMarkerLine(kTopicKey, "r-after-60s", topicATarget));
    fireNextTimer();
    await ack.settled();
    expect(sendTelegram).toHaveBeenCalledTimes(2);
    expect(sendTelegram).toHaveBeenLastCalledWith({
      accountId: "default",
      chatId: kGroup,
      threadId: kTopic,
      text: kSingleSubagentAckText,
    });

    const logged = logger.log.mock.calls.map((c) => c[0]).join("\n");
    expect(logged).toContain("skipped status=recent_delivery count=1");
    expect(logged).not.toContain(kGroup);
    expect(logged).not.toContain(kTopic);
    expect(logged).not.toContain(kOtherTopic);
  });

  it("cancels or shrinks batches when suppress markers arrive and skips if delivery lands mid-listSessions", async () => {
    const topicATarget = { chatId: kGroup, threadId: kTopic, accountId: "default" };
    const topicBTarget = { chatId: kGroup, threadId: kOtherTopic, accountId: "default" };

    // 1. Single spawned run followed by suppress cancels the pending batch -> 0 acks.
    ack.observeGatewayOutput(spawnMarkerLine(kTopicKey, "r-sup-only", topicATarget));
    ack.observeGatewayOutput(suppressMarkerLine(kTopicKey, "r-sup-only"));
    expect(timers.filter((t) => !t.cancelled)).toHaveLength(0);
    expect(sendTelegram).not.toHaveBeenCalled();

    // 2. Mixed batch (1 collector + 1 detached): suppress shrinks count from 2 to 1.
    ack.observeGatewayOutput(
      spawnMarkerLine(kTopicKey, "r-mix-col", topicATarget) +
        spawnMarkerLine(kTopicKey, "r-mix-det", topicATarget) +
        suppressMarkerLine(kTopicKey, "r-mix-col"),
    );
    fireNextTimer();
    await ack.settled();
    expect(sendTelegram).toHaveBeenCalledTimes(1);
    expect(sendTelegram).toHaveBeenLastCalledWith({
      accountId: "default",
      chatId: kGroup,
      threadId: kTopic,
      text: kSingleSubagentAckText,
    });

    // 3. Delivery arrives while listSessions is in-flight -> post-await check skips sendTelegram.
    let resolveSessions;
    listSessions.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveSessions = resolve;
        }),
    );
    ack.observeGatewayOutput(spawnMarkerLine(kOtherTopicKey, "r-inflight-race", topicBTarget));
    fireNextTimer();
    await Promise.resolve();
    expect(resolveSessions).toBeTypeOf("function");
    clock += 100;
    ack.observeGatewayOutput(deliveredMarkerLine(kOtherTopicKey, topicBTarget));
    clock += 50;
    resolveSessions({ sessions: rows });
    await ack.settled();
    expect(sendTelegram).toHaveBeenCalledTimes(1);
    expect(logger.log.mock.calls.map((c) => c[0]).join("\n")).toContain("skipped status=recent_delivery count=1");
  });

  it("suppresses matching dst and cancels pending batches when delivered marker omits chat hash while keeping other topics independent", async () => {
    const topicATarget = { chatId: kGroup, threadId: kTopic, accountId: "default" };
    const topicBTarget = { chatId: kGroup, threadId: kOtherTopic, accountId: "default" };

    // Pending batch in Topic A cancelled by chat-less delivered marker for Topic A, while Topic B stays pending.
    ack.observeGatewayOutput(
      spawnMarkerLine(kTopicKey, "r-chatless-a1", topicATarget) +
        spawnMarkerLine(kOtherTopicKey, "r-chatless-b1", topicBTarget) +
        deliveredMarkerLine("", topicATarget),
    );
    fireNextTimer();
    await ack.settled();
    expect(sendTelegram).toHaveBeenCalledTimes(1);
    expect(sendTelegram).toHaveBeenLastCalledWith({
      accountId: "default",
      chatId: kGroup,
      threadId: kOtherTopic,
      text: kSingleSubagentAckText,
    });

    // Subsequent spawn in Topic A within 60s is also suppressed by the dst-only delivery record.
    clock += 10_000;
    ack.observeGatewayOutput(spawnMarkerLine(kTopicKey, "r-chatless-a2", topicATarget));
    expect(timers.filter((t) => !t.cancelled)).toHaveLength(0);
    expect(sendTelegram).toHaveBeenCalledTimes(1);
  });

  it("isolates recent-delivery suppression across two owners sharing dmScope main and prevents storms across large concurrent fan-outs", async () => {
    owners = [kOwner, kSecondOwner];
    rows = [
      makeRow(kDmKey, {
        deliveryContext: { channel: "telegram", to: "telegram:" + kOwner, accountId: "default" },
      }),
    ];
    const ownerATarget = { chatId: kOwner, threadId: "", accountId: "default" };
    const ownerBTarget = { chatId: kSecondOwner, threadId: "", accountId: "default" };

    // Delivery to Owner A suppresses Owner A's spawns for 60s, but NOT Owner B's spawns on shared dmScope main.
    ack.observeGatewayOutput(deliveredMarkerLine(kDmKey, ownerATarget));
    clock += 5_000;
    ack.observeGatewayOutput(spawnMarkerLine(kDmKey, "r-owner-a-sup", ownerATarget));
    expect(timers.filter((t) => !t.cancelled)).toHaveLength(0);

    // 6 concurrent detached children for Owner B coalesce into ONE ack (no ack storm).
    for (let i = 1; i <= 6; i += 1) {
      ack.observeGatewayOutput(spawnMarkerLine(kDmKey, "r-owner-b-" + i, ownerBTarget));
    }
    fireNextTimer();
    await ack.settled();
    expect(sendTelegram).toHaveBeenCalledTimes(1);
    expect(sendTelegram).toHaveBeenLastCalledWith({
      accountId: "default",
      chatId: kSecondOwner,
      threadId: "",
      text: formatSubagentAckText(6),
    });
  });

  it("keeps ALPHACLAW_SUBAGENT_ACK=off effective across spawned, delivered, and suppress markers and mid-batch disable", async () => {
    const topicATarget = { chatId: kGroup, threadId: kTopic, accountId: "default" };

    enabled = false;
    ack.observeGatewayOutput(
      deliveredMarkerLine(kTopicKey, topicATarget) +
        suppressMarkerLine(kTopicKey, "r-off-1") +
        spawnMarkerLine(kTopicKey, "r-off-2", topicATarget),
    );
    expect(timers.filter((t) => !t.cancelled)).toHaveLength(0);
    expect(sendTelegram).not.toHaveBeenCalled();

    // Enabled when spawn arrives, disabled before debounce fires -> skipped as disabled.
    enabled = true;
    ack.observeGatewayOutput(spawnMarkerLine(kTopicKey, "r-off-3", topicATarget));
    enabled = false;
    fireNextTimer();
    await ack.settled();
    expect(sendTelegram).not.toHaveBeenCalled();
    expect(logger.log.mock.calls.map((c) => c[0]).join("\n")).toContain("skipped status=disabled count=1");
  });

  it("wires plugin output into server observer end-to-end across all 6 regression cases", async () => {
    const { handlers, lines } = registerPlugin({ now: () => clock });
    lines.length = 0;
    const drainPluginToServer = () => {
      while (lines.length > 0) ack.observeGatewayOutput(lines.shift() + "\n");
    };
    const topicAReq = { channel: "telegram", accountId: "default", to: "telegram:" + kGroup, threadId: Number(kTopic) };
    const topicBReq = { channel: "telegram", accountId: "default", to: "telegram:" + kGroup, threadId: Number(kOtherTopic) };

    // Case 1: Collector fan-out (5 parallel collect=true children) -> 0 acks.
    for (let i = 1; i <= 5; i += 1) {
      handlers.before_tool_call(
        { toolName: "sessions_spawn", toolCallId: "e2e-col-" + i, params: { task: "fanout " + i, collect: true, groupId: "swarm:e2e" } },
        { sessionKey: kTopicKey, toolCallId: "e2e-col-" + i },
      );
      handlers.subagent_spawned(
        { runId: "e2e-col-run-" + i, childSessionKey: "agent:main:subagent:e2e-col-" + i, requester: topicAReq },
        { runId: "e2e-col-run-" + i, childSessionKey: "agent:main:subagent:e2e-col-" + i, requesterSessionKey: kTopicKey },
      );
      handlers.after_tool_call(
        {
          toolName: "sessions_spawn",
          toolCallId: "e2e-col-" + i,
          params: { task: "fanout " + i, collect: true, groupId: "swarm:e2e" },
          result: { details: { status: "accepted", childSessionKey: "agent:main:subagent:e2e-col-" + i, runId: "e2e-col-run-" + i, expectsCompletionMessage: false, groupId: "swarm:e2e" } },
        },
        { sessionKey: kTopicKey, toolCallId: "e2e-col-" + i },
      );
    }
    drainPluginToServer();
    expect(timers.filter((t) => !t.cancelled)).toHaveLength(0);
    expect(sendTelegram).not.toHaveBeenCalled();

    // Case 2 & 5: 3 concurrent detached announcing children in quiet Topic A -> 1 single coalesced ack.
    for (let i = 1; i <= 3; i += 1) {
      handlers.before_tool_call(
        { toolName: "sessions_spawn", toolCallId: "e2e-det-" + i, params: { task: "detached " + i } },
        { sessionKey: kTopicKey, toolCallId: "e2e-det-" + i },
      );
      handlers.subagent_spawned(
        { runId: "e2e-det-run-" + i, childSessionKey: "agent:main:subagent:e2e-det-" + i, requester: topicAReq },
        { runId: "e2e-det-run-" + i, childSessionKey: "agent:main:subagent:e2e-det-" + i, requesterSessionKey: kTopicKey },
      );
      handlers.after_tool_call(
        {
          toolName: "sessions_spawn",
          toolCallId: "e2e-det-" + i,
          params: { task: "detached " + i },
          result: { details: { status: "accepted", childSessionKey: "agent:main:subagent:e2e-det-" + i, runId: "e2e-det-run-" + i, expectsCompletionMessage: true } },
        },
        { sessionKey: kTopicKey, toolCallId: "e2e-det-" + i },
      );
    }
    drainPluginToServer();
    fireNextTimer();
    await ack.settled();
    expect(sendTelegram).toHaveBeenCalledTimes(1);
    expect(sendTelegram).toHaveBeenLastCalledWith({
      accountId: "default",
      chatId: kGroup,
      threadId: kTopic,
      text: formatSubagentAckText(3),
    });

    // Case 3: Agent delivers a reply in Topic A, then spawns a detached child 20s later -> suppressed!
    clock += 20_000;
    handlers.message_sending(
      { to: kGroup, content: "Update in topic A", threadId: Number(kTopic), metadata: { channel: "telegram", threadId: Number(kTopic) } },
      { channelId: "telegram", accountId: "default", conversationId: kGroup, sessionKey: kTopicKey },
    );
    handlers.message_sent(
      { to: kGroup, content: "Update in topic A", success: true, messageId: "501", sessionKey: kTopicKey },
      { channelId: "telegram", accountId: "default", conversationId: kGroup, sessionKey: kTopicKey },
    );
    drainPluginToServer();
    clock += 20_000;
    handlers.subagent_spawned(
      { runId: "e2e-suppressed-after-reply", childSessionKey: "agent:main:subagent:e2e-sup", requester: topicAReq },
      { runId: "e2e-suppressed-after-reply", childSessionKey: "agent:main:subagent:e2e-sup", requesterSessionKey: kTopicKey },
    );
    drainPluginToServer();
    expect(timers.filter((t) => !t.cancelled)).toHaveLength(0);
    expect(sendTelegram).toHaveBeenCalledTimes(1);

    // Case 4: Same instant, detached announcing spawn in Topic B -> independent, posts 1 ack to Topic B!
    handlers.subagent_spawned(
      { runId: "e2e-topic-b-independent", childSessionKey: "agent:main:subagent:e2e-b", requester: topicBReq },
      { runId: "e2e-topic-b-independent", childSessionKey: "agent:main:subagent:e2e-b", requesterSessionKey: kOtherTopicKey },
    );
    drainPluginToServer();
    fireNextTimer();
    await ack.settled();
    expect(sendTelegram).toHaveBeenCalledTimes(2);
    expect(sendTelegram).toHaveBeenLastCalledWith({
      accountId: "default",
      chatId: kGroup,
      threadId: kOtherTopic,
      text: kSingleSubagentAckText,
    });
  });
});
