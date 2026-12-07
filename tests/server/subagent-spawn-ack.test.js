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

const kOwner = "100000001";
const kStranger = "999888777";
const kGroup = "-1001234567890";
const kTopic = "42001";
const kOtherTopic = "88888";
const kTopicKey = "agent:main:telegram:group:" + kGroup + ":topic:" + kTopic;
const kOtherTopicKey = "agent:main:telegram:group:" + kGroup + ":topic:" + kOtherTopic;
const kGeneralTopicKey = "agent:main:telegram:group:" + kGroup + ":topic:1";
const kDmKey = "agent:main:main";
const kDirectKey = "agent:main:telegram:direct:" + kOwner;

const registerPlugin = () => {
  const handlers = {};
  const lines = [];
  subagentAckPlugin.register({
    logger: { info: (line) => lines.push(line), warn: (line) => lines.push(line) },
    on: (name, handler) => {
      handlers[name] = handler;
    },
  });
  return { handlers, lines };
};

const spawnMarkerLine = (sessionKey = kTopicKey, runId = "child-run-1") =>
  "\u001b[90m2026-12-07T18:55:00.120+00:00\u001b[39m \u001b[36m[plugins]\u001b[39m \u001b[36m[subagent-ack] spawned chat=" +
  subagentAckPlugin.sessionKeyHash(sessionKey) +
  " run=" +
  subagentAckPlugin.runKeyHash(runId) +
  "\u001b[39m\n";

describe("subagent-ack plugin", () => {
  it("registers subagent_spawned and subagent_progress and deduplicates when both fire for one run", () => {
    const { handlers, lines } = registerPlugin();
    expect(Object.keys(handlers).sort()).toEqual(["subagent_progress", "subagent_spawned"]);
    lines.length = 0;

    const event = {
      phase: "started",
      runId: "child-run-1",
      childSessionKey: "agent:main:subagent:abc",
      label: "secret research task title",
      requester: { channel: "telegram", accountId: "default", to: "telegram:" + kGroup, threadId: Number(kTopic) },
    };
    const ctx = { runId: "child-run-1", childSessionKey: "agent:main:subagent:abc", requesterSessionKey: kTopicKey };

    handlers.subagent_progress(event, ctx);
    handlers.subagent_spawned(event, ctx);
    handlers.subagent_progress({ ...event, phase: "ended", outcome: "ok" }, ctx);

    expect(lines).toEqual([
      "[subagent-ack] spawned chat=" +
        subagentAckPlugin.sessionKeyHash(kTopicKey) +
        " run=" +
        subagentAckPlugin.runKeyHash("child-run-1"),
    ]);
    expect(lines[0]).not.toContain(kGroup);
    expect(lines[0]).not.toContain(kTopic);
    expect(lines[0]).not.toContain("secret research");
    expect(lines[0]).not.toContain("child-run-1");
  });

  it("ignores nested subagent, cron, hook, doctor, relay-lane, and non-Telegram spawns", () => {
    const { handlers, lines } = registerPlugin();
    lines.length = 0;
    const cases = [
      [{ runId: "r1", requester: { channel: "telegram" } }, { requesterSessionKey: "agent:main:subagent:parent-1" }],
      [{ runId: "r2", requester: { channel: "telegram" } }, { requesterSessionKey: "agent:main:cron:daily" }],
      [{ runId: "r3", requester: { channel: "telegram" } }, { requesterSessionKey: "agent:main:hook:github" }],
      [{ runId: "r4", requester: { channel: "telegram" } }, { requesterSessionKey: "agent:main:doctor:check" }],
      [{ runId: "r5", requester: { channel: "telegram" } }, { requesterSessionKey: "agent:main:relay-capy:lane-1" }],
      [{ runId: "r6", requester: { channel: "discord" } }, { requesterSessionKey: "agent:main:discord:channel:123" }],
      [{ runId: "r7", requester: { channel: "slack" } }, { requesterSessionKey: kTopicKey }],
      [{ runId: "r8" }, { requesterSessionKey: "agent:main:main" }],
    ];
    for (const [event, ctx] of cases) handlers.subagent_spawned(event, ctx);
    expect(lines).toEqual([]);

    handlers.subagent_spawned(
      { runId: "r9", requester: { channel: "telegram", to: "telegram:" + kOwner } },
      { requesterSessionKey: kDmKey },
    );
    expect(lines).toHaveLength(1);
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
    rows = [
      {
        key: kTopicKey,
        sessionId: "sess-topic",
        deliveryContext: { channel: "telegram", to: "telegram:" + kGroup, threadId: kTopic, accountId: "default" },
      },
      {
        key: kOtherTopicKey,
        sessionId: "sess-other",
        deliveryContext: { channel: "telegram", to: "telegram:" + kGroup, threadId: kOtherTopic, accountId: "default" },
      },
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
      readOwnerIds: () => [kOwner],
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
      {
        key: kTopicKey,
        deliveryContext: { channel: "telegram", to: "telegram:" + kGroup, threadId: kOtherTopic, accountId: "ops" },
      },
      {
        key: kOtherTopicKey,
        deliveryContext: { channel: "telegram", to: "telegram:" + kGroup, threadId: kOtherTopic, accountId: "default" },
      },
    ];
    ack.observeGatewayOutput(spawnMarkerLine(kTopicKey, "r-a") + spawnMarkerLine(kOtherTopicKey, "r-b"));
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

    ack.observeGatewayOutput(spawnMarkerLine(kDmKey, "r-dm"));
    fireNextTimer();
    await ack.settled();
    expect(sendTelegram).toHaveBeenLastCalledWith({ accountId: "default", chatId: kOwner, threadId: "", text: kSingleSubagentAckText });

    rows = [{ key: kDmKey, deliveryContext: { channel: "telegram", to: "telegram:" + kStranger, accountId: "default" } }];
    clock += 20_000;
    ack.observeGatewayOutput(spawnMarkerLine(kDmKey, "r-stranger"));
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

  it("resolves authoritative Telegram group/topic and direct targets from session keys", () => {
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
    expect(resolveSubagentTelegramTarget({ key: "agent:main:discord:channel:123" })).toBeNull();
  });
});
