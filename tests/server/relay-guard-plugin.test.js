const fs = require("fs");
const os = require("os");
const path = require("path");
const { DatabaseSync } = require("node:sqlite");

const relayGuard = require("../../lib/plugin/relay-guard");
const policy = require("../../lib/plugin/relay-guard/policy");

// A box root laid out like AlphaClaw's, with a workspace file a path tool
// could name and the relay directory the bridge keeps its database in.
const makeRoot = () => {
  const rootDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "relay-guard-")));
  const workspace = path.join(rootDir, ".openclaw", "workspace");
  fs.mkdirSync(workspace, { recursive: true });
  fs.writeFileSync(path.join(workspace, "AGENTS.md"), "# agent\n");
  fs.mkdirSync(path.join(rootDir, "relay"));
  return { rootDir, workspace };
};

const createApi = ({ rootDir, workspace }, overrides = {}) => {
  const handlers = {};
  const warnings = [];
  const api = {
    id: "relay-guard",
    config: { agents: { defaults: { workspace } } },
    pluginConfig: { rootDir },
    logger: { info: () => {}, warn: (line) => warnings.push(line), error: (line) => warnings.push(line) },
    on: (name, handler) => {
      handlers[name] = handler;
    },
    ...overrides,
  };
  return { api, handlers, warnings };
};

const kRelaySession = { agentId: "main", sessionKey: "agent:main:relay-capy-a1b2c3d4e5f6", runId: "relay-244705956220485632" };
const kMainSession = { agentId: "main", sessionKey: "agent:main:main", runId: "run-1" };

describe("relay guard plugin (ALPH-71 H-1)", () => {
  let root;
  let guard;
  beforeEach(() => {
    root = makeRoot();
    guard = createApi(root);
    relayGuard.register(guard.api);
  });
  afterEach(() => fs.rmSync(root.rootDir, { recursive: true, force: true }));

  const call = (toolName, params = {}, ctx = kRelaySession) => guard.handlers.before_tool_call({ toolName, params }, ctx);
  const blocked = (result) => result?.block === true;

  it("registers one before_tool_call hook and publishes only the tool-name allowlist", () => {
    expect(Object.keys(guard.handlers).sort()).toEqual(["before_prompt_build", "before_tool_call", "message_received"]);
    expect(policy.kRelayAllowedTools).toEqual(["session_status", "agents_list"]);
  });

  it("denies every tool outside the allowlist in a relay session, matched by session key or by the bridge's run id", () => {
    for (const toolName of ["exec", "process", "write", "edit", "apply_patch", "message", "web_fetch", "web_search", "browser", "sessions_send", "sessions_spawn", "sessions_history", "sessions_list", "gateway", "automations", "relay__relay_send", "nodes"]) {
      expect(blocked(call(toolName, { command: "id" })), toolName).toBe(true);
    }
    expect(blocked(call("exec", { command: "id" }, { sessionKey: "agent:ops:relay-wintermute" }))).toBe(true);
    expect(blocked(call("exec", { command: "id" }, { runId: "relay-123" }))).toBe(true);
    expect(blocked(guard.handlers.before_tool_call({ toolName: "exec", params: {}, runId: "relay-123" }, {}))).toBe(true);
    expect(blocked(call("EXEC", { command: "id" }))).toBe(true);
    for (const toolName of ["session_status", "agents_list"]) expect(call(toolName, {})).toEqual({});
  });

  it("leaves every other session alone: a main session keeps exec, write and message", () => {
    for (const toolName of ["exec", "write", "message", "read"]) {
      expect(call(toolName, { command: "id", path: "/proc/1/environ" }, kMainSession)).toEqual({});
    }
    expect(call("exec", { command: "id" }, { sessionKey: "agent:main:telegram-123" })).toEqual({});
    expect(call("exec", { command: "id" }, { sessionKey: "agent:main:main:relay-note" })).toEqual({});
  });

  it("a main session keeps exec when the guard's policy throws (F6), and a relay call is denied instead", () => {
    const throwing = {
      ...policy,
      decideRelayToolCall: () => {
        throw new Error("boom");
      },
      relayRunActive: () => {
        throw new Error("boom");
      },
    };
    const local = createApi(root);
    relayGuard.createRelayGuardPlugin({ policy: throwing }).register(local.api);
    expect(local.handlers.before_tool_call({ toolName: "exec", params: { command: "id" } }, kMainSession)).toEqual({});
    expect(local.handlers.before_tool_call({ toolName: "read", params: { path: "AGENTS.md" } }, kMainSession)).toEqual({});
    const denied = local.handlers.before_tool_call({ toolName: "read", params: { path: "AGENTS.md" } }, kRelaySession);
    expect(denied.block).toBe(true);
    expect(denied.blockReason).toContain("[relay-guard]");
  });

  // Relay sessions are messaging-only (ALPH-71 PR 1). The adversarial path
  // table these tools once passed through is in commit 1de9cd52; the round
  // after it still found two bases OpenClaw opens from that the guard never
  // checked (a run cwd from agents.entries, sandbox.workspaceDir), so no path
  // is admitted at all.
  it("refuses every path tool in a relay session, whatever the path, including a workspace file", () => {
    const paths = [{}, { path: "AGENTS.md" }, { path: "." }, { path: root.workspace }, { path: path.join(root.workspace, "AGENTS.md") }, { file_path: "AGENTS.md" }, { pattern: "*.md" }, { pattern: "agent", path: "." }];
    for (const toolName of ["read", "ls", "glob", "grep", "find", "image", "pdf", "READ"]) {
      for (const params of paths) {
        const result = call(toolName, params);
        expect(blocked(result), toolName + " " + JSON.stringify(params)).toBe(true);
        expect(result.blockReason).toContain("[relay-guard] " + toolName.toLowerCase() + " is not available in a relay session");
        expect(result.blockReason).toContain("messaging-only");
      }
      expect(blocked(call(toolName, { path: "AGENTS.md" }, { runId: "relay-123" })), toolName).toBe(true);
    }
  });

  it("allows session_status only on the relay session itself and never with a model change", () => {
    expect(call("session_status", {})).toEqual({});
    expect(call("session_status", { sessionKey: kRelaySession.sessionKey })).toEqual({});
    expect(call("session_status", { changesSince: 3 })).toEqual({});
    expect(blocked(call("session_status", { model: "openai/gpt-5.1" }))).toBe(true);
    expect(blocked(call("session_status", { model: "" }))).toBe(true);
    expect(blocked(call("session_status", { sessionKey: kRelaySession.sessionKey, model: "x" }))).toBe(true);
    expect(blocked(call("session_status", { sessionKey: "agent:main:main" }))).toBe(true);
    expect(blocked(call("session_status", { sessionKey: "agent:main:relay-other" }))).toBe(true);
    expect(blocked(call("session_status", { sessionKey: 7 }))).toBe(true);
    expect(blocked(call("session_status", { sessionKey: "agent:main:main" }, { runId: "relay-1" }))).toBe(true);
    for (const params of [{}, { messageLimit: 20 }, { messageLimit: 1, includeLastMessage: true }]) {
      const result = call("sessions_list", params);
      expect(blocked(result), JSON.stringify(params)).toBe(true);
      expect(result.blockReason).toContain("[relay-guard] sessions_list is not available in a relay session");
    }
    for (const wrapper of ["dispatch_action", "tool_call"]) expect(blocked(call(wrapper, { id: "openclaw:core:sessions_list", args: { messageLimit: 20 } })), wrapper).toBe(true);
    expect(call("session_status", { model: "x", sessionKey: "agent:main:telegram-1" }, kMainSession)).toEqual({});
  });

  // GST-2656: a once-per-process log hid every later refusal of the same
  // tool in a session, so a scheduled turn's hourly refusals left no line.
  it("logs every deny with its run, up to 10 lines per session a minute, and counts the ones the limit left out", () => {
    const clock = { now: 1_000_000 };
    const timed = createApi(root);
    relayGuard.createRelayGuardPlugin({ now: () => clock.now }).register(timed.api);
    const timedCall = (toolName, params, ctx = kRelaySession) => timed.handlers.before_tool_call({ toolName, params }, ctx);
    const denied = () => timed.warnings.filter((line) => line.includes("[relay-guard] denied"));
    timedCall("exec", { command: "id" });
    timedCall("exec", { command: "id -u" }, { ...kRelaySession, runId: "cron-hourly-2" });
    expect(denied()).toHaveLength(2);
    expect(denied()[0]).toContain("denied tool=exec session=agent:main:relay-capy-a1b2c3d4e5f6 reason=exec is not available in a relay session run=relay-244705956220485632");
    expect(denied()[1]).toContain("run=cron-hourly-2");
    expect(denied().join("\n")).not.toContain("id -u");
    for (let index = 0; index < 13; index += 1) timedCall("write", { path: "x", content: "y" });
    timedCall("exec", { command: "id" }, { ...kRelaySession, sessionKey: "agent:main:relay-other" });
    expect(denied()).toHaveLength(11);
    expect(denied().at(-1)).toContain("session=agent:main:relay-other");
    clock.now += 60 * 1000;
    timedCall("write", { path: "x", content: "y" });
    expect(denied()).toHaveLength(12);
    expect(denied().at(-1)).toMatch(/denied tool=write .* unlogged=5$/);
    timedCall("write", { path: "x", content: "y" });
    expect(denied().at(-1)).not.toContain("unlogged=");
  });

  it("with no session key and no run id, applies the relay policy only while a relay run is in flight (F5)", () => {
    const ctxless = (toolName, params) => guard.handlers.before_tool_call({ toolName, params }, {});
    expect(ctxless("exec", { command: "id" })).toEqual({});
    const db = new DatabaseSync(path.join(root.rootDir, "relay", "bridge.db"));
    db.exec("CREATE TABLE relay_messages (message_id TEXT PRIMARY KEY, state TEXT NOT NULL)");
    db.prepare("INSERT INTO relay_messages VALUES ('1', 'answered')").run();
    expect(ctxless("exec", { command: "id" })).toEqual({});
    db.prepare("INSERT INTO relay_messages VALUES ('2', 'dispatched')").run();
    db.close();
    expect(blocked(ctxless("exec", { command: "id" }))).toBe(true);
    expect(blocked(ctxless("read", { path: "/proc/self/environ" }))).toBe(true);
    expect(ctxless("session_status", {})).toEqual({});
    expect(guard.handlers.before_tool_call({ toolName: "exec", params: { command: "id" } }, kMainSession)).toEqual({});
  });

  // gpt-6.1-sol on #336 (6bce314e), probe 1: path.resolve collapsed ".."
});

// GST-7293: OpenClaw puts the workspace's USER.md and MEMORY.md in the prompt
// of a relay session as it does in the owner's own. tests/live/
// relay-peer-context.e2e.test.js reads the real prompts.
describe("relay guard plugin: the owner's files in a prompt (GST-7293)", () => {
  const { openBridgeStore } = require("../../lib/server/relay/bridge-store");
  const { openRemoteStore } = require("../../lib/server/relay/remote-store");
  const { relayPaths } = require("../../lib/server/relay/constants");
  const kAgent = "capy-contextowner01";
  const kFiles = ["AGENTS.md", "SOUL.md", "IDENTITY.md", "USER.md", "MEMORY.md"];
  let root;
  beforeEach(() => {
    root = makeRoot();
  });
  afterEach(() => fs.rmSync(root.rootDir, { recursive: true, force: true }));

  const promptFiles = (sessionKey, { plugin = relayGuard, extra = [], context = {} } = {}) => {
    const hooks = {};
    const { api, warnings } = createApi(root, { registerHook: (event, handler, options) => (hooks[event] = { handler, options }) });
    plugin.register(api);
    expect(hooks["agent:bootstrap"].options.name).toBe("relay-guard-owner-context");
    const event = {
      type: "agent",
      action: "bootstrap",
      sessionKey,
      context: { sessionKey, bootstrapFiles: [...kFiles.map((name) => ({ name, path: path.join(root.workspace, name) })), ...extra], ...context },
    };
    hooks["agent:bootstrap"].handler(event);
    return { names: event.context.bootstrapFiles.map((file) => file.name), warnings };
  };
  const seedDelegate = () => {
    const paths = relayPaths(root.rootDir);
    const remote = openRemoteStore({ dbPath: paths.remoteDb });
    remote.clients.insert({ client_id: "c1", client_name: "Capy", redirect_uris: ["https://capy.ai/web/callbacks/mcp"] });
    remote.clients.markConsented("c1");
    remote.bindings.upsert({ agent: kAgent, threadId: "jam_ctx", clientId: "c1", webhookUrl: "https://api.capy.ai/w/ctx", until: Date.now() + 60_000, capabilityHash: "h", agentToken: "at" });
    const grant = remote.grants.create({ agent: kAgent, createdBy: "test" });
    const bridge = openBridgeStore({ dbPath: paths.bridgeDb });
    const sessionKey = "agent:main:relay-" + kAgent;
    bridge.insert({ messageId: "81", sender: kAgent, conversationId: "dm", threadRoot: "81", sessionKey, state: "queued", bindingGeneration: 1 });
    bridge.update("81", { state: "dispatched", runId: "relay-81", trust: "delegate", grantId: grant.id, dispatchedAt: Date.now() });
    return {
      sessionKey,
      revoke: () => remote.clients.revoke("c1"),
      finish: () => bridge.update("81", { state: "answered" }),
      close: () => {
        bridge.close();
        remote.close();
      },
    };
  };

  it("takes USER.md and MEMORY.md out of a peer's prompt and leaves the agent's own files", () => {
    for (const sessionKey of ["agent:main:relay-rook", "agent:ops:relay-capy-a1b2c3d4e5f6", "AGENT:main:RELAY-rook"]) {
      expect(promptFiles(sessionKey).names, sessionKey).toEqual(["AGENTS.md", "SOUL.md", "IDENTITY.md"]);
    }
  });

  it("takes out copies added by another hook too, whatever the case or the folder", () => {
    const extra = [
      { name: "MEMORY.md", path: path.join(root.workspace, "hooks", "bootstrap", "MEMORY.md") },
      { name: "user.md", path: path.join(root.workspace, "users", "p1", "user.md") },
      { name: "notes", path: path.join(root.workspace, "team", "Memory.md") },
      { name: "AGENTS.md", path: path.join(root.workspace, "hooks", "bootstrap", "AGENTS.md") },
    ];
    expect(promptFiles("agent:main:relay-rook", { extra }).names).toEqual(["AGENTS.md", "SOUL.md", "IDENTITY.md", "AGENTS.md"]);
  });

  it("leaves every session that is not a relay session alone", () => {
    for (const sessionKey of ["agent:main:main", "agent:main:telegram:group:-1", "agent:main:main:relay-note", undefined]) {
      expect(promptFiles(sessionKey).names, String(sessionKey)).toEqual(kFiles);
    }
  });

  it("a live delegate keeps them, and loses them when it is revoked", () => {
    const delegate = seedDelegate();
    try {
      expect(promptFiles(delegate.sessionKey).names).toEqual(kFiles);
      expect(promptFiles("agent:main:relay-rook").names).not.toContain("MEMORY.md");
      delegate.revoke();
      expect(promptFiles(delegate.sessionKey).names).toEqual(["AGENTS.md", "SOUL.md", "IDENTITY.md"]);
    } finally {
      delegate.close();
    }
  });

  it("a finished delegate message leaves nothing behind for the session's next prompt", () => {
    const delegate = seedDelegate();
    try {
      delegate.finish();
      expect(promptFiles(delegate.sessionKey).names).toEqual(["AGENTS.md", "SOUL.md", "IDENTITY.md"]);
    } finally {
      delegate.close();
    }
  });

  it("counts a relay session as a peer when its tier cannot be read, since OpenClaw keeps the files when a hook throws", () => {
    const plugin = relayGuard.createRelayGuardPlugin({
      policy: {
        ...policy,
        resolveTrust: () => {
          throw new Error("database is locked");
        },
      },
    });
    const { names, warnings } = promptFiles("agent:main:relay-rook", { plugin });
    expect(names).toEqual(["AGENTS.md", "SOUL.md", "IDENTITY.md"]);
    expect(warnings.join("\n")).toContain("could not check the tier");
  });

  it("says it withholds them only while OpenClaw runs the hook: on when the gateway loaded it and on now", async () => {
    const answer = async (loadedWith, current) => {
      const methods = {};
      const { api } = createApi(root, {
        config: loadedWith,
        runtime: { config: { current: typeof current === "function" ? current : () => current } },
        registerHook: () => {},
        registerGatewayMethod: (name, handler, options) => (methods[name] = { handler, options }),
      });
      relayGuard.register(api);
      expect(methods[relayGuard.kPeerPromptMethod].options).toEqual({ scope: "operator.read" });
      return (await methods[relayGuard.kPeerPromptMethod].handler()).ownerTextWithheld;
    };
    const plugins = (hooks) => ({ entries: { "relay-guard": { enabled: true, hooks } } });
    const allowed = plugins({ allowConversationAccess: true });
    const on = { hooks: { internal: { enabled: true } }, plugins: allowed };
    const off = { hooks: { internal: { enabled: false } }, plugins: allowed };
    expect(await answer(on, on)).toBe(true);
    expect(await answer({ plugins: allowed }, { plugins: allowed })).toBe(true);
    for (const blocked of [off, {}, { plugins: plugins(undefined) }, { plugins: plugins({ allowConversationAccess: true, allowPromptModification: false }) }]) {
      expect(await answer(on, blocked)).toBe(false);
      expect(await answer(blocked, on)).toBe(false);
    }
    const unreadable = () => {
      throw new Error("config is locked");
    };
    expect(await answer(on, unreadable)).toBe(false);
  });

  it("hides a peer's message from the handlers that add the owner's intents and memory, before they run (GST-7294)", () => {
    const delegate = seedDelegate();
    const { api } = createApi(root);
    const handlers = [];
    relayGuard.register({ ...api, on: (name, handler, options) => name === "before_prompt_build" && handlers.push({ handler, options }) });
    expect(handlers.map(({ options }) => options.requiresToolAuthority === true).sort()).toEqual([false, true]);
    const seen = ({ handler }, sessionKey) => {
      const event = { prompt: "mention the launch", currentUserMessage: "mention the launch", messages: [] };
      expect(handler(event, { sessionKey })).toBeUndefined();
      return [event.prompt, event.currentUserMessage];
    };
    try {
      for (const entry of handlers) {
        expect(entry.options.priority).toBe(Number.MAX_SAFE_INTEGER);
        expect(seen(entry, "agent:main:relay-rook")).toEqual(["", ""]);
        for (const sessionKey of ["agent:main:main", "agent:main:telegram:group:-1", undefined, delegate.sessionKey]) {
          expect(seen(entry, sessionKey), String(sessionKey)).toEqual(["mention the launch", "mention the launch"]);
        }
      }
      delegate.revoke();
      expect(seen(handlers[0], delegate.sessionKey)).toEqual(["", ""]);
    } finally {
      delegate.close();
    }
  });
});
