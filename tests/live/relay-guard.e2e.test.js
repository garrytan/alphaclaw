// LIVE TIER — AlphaClaw's relay guard plugin (lib/plugin/relay-guard,
// ALPH-71 H-1) inside the REAL pinned OpenClaw gateway. A local model fixture
// asks for one tool call per turn ("CALL <tool> <json args>") and echoes the
// tool result back, so each case reads what the gateway actually did:
//   - plugins.list reports relay-guard active;
//   - an agent:main:relay-* session is denied exec, an MCP tool, exec through
//     the dispatch_action wrapper, reads of relay/secrets.json and
//     /proc/self/environ, and every path tool on its own workspace files
//     (relay sessions are messaging-only);
//   - a main session keeps exec and the MCP tool;
//   - a delegate that is not the owner's own thread runs no programs
//     (GST-2661), directly or through the dispatcher;
//   - the owner's own thread keeps exec and sends through the dispatcher
//     (tool_call on 2026.10.9, dispatch_action from 2026.11.2) as it does
//     directly.
const fs = require("fs");
const http = require("http");
const path = require("path");

const liveHelpers = require("./live-helpers");
const kRootDir = liveHelpers.mkTemp("alphaclaw-live-relay-guard-root-");
process.env.ALPHACLAW_ROOT_DIR = kRootDir;
delete process.env.OPENCLAW_GIT_DIR;
delete process.env.OPENCLAW_NO_RESPAWN;
for (const key of ["VITEST", "VITEST_MODE", "VITEST_POOL_ID", "VITEST_WORKER_ID", "NODE_ENV", "TEST"]) {
  delete process.env[key];
}
process.env.NODE_COMPILE_CACHE = path.join(kRootDir, "cache", "openclaw-compile-cache");
const kCandidateBinDir = process.env.OPENCLAW_CONTRACT_INSTALL_DIR
  ? path.resolve(process.env.OPENCLAW_CONTRACT_INSTALL_DIR, "node_modules", ".bin")
  : null;
process.env.PATH = [kCandidateBinDir, liveHelpers.repoBinDir(), process.env.PATH].filter(Boolean).join(path.delimiter);

const { kLiveEnabled, waitFor, readDeclaredPin } = liveHelpers;
const describeLive = kLiveEnabled && process.platform === "linux" ? describe : describe.skip;
const kTestTimeoutMs = 10 * 60 * 1000;

const textOf = (content) =>
  typeof content === "string" ? content : Array.isArray(content) ? content.map((part) => part?.text || "").join(" ") : "";

describeLive("LIVE relay guard plugin against the " + (kCandidateBinDir ? "candidate" : readDeclaredPin()) + " pin", () => {
  let gateway;
  let model;
  let port;
  let call;
  let workspace;
  const offered = new Map();

  const readyzOk = async () => {
    try {
      return (await fetch("http://127.0.0.1:" + port + "/readyz")).status === 200;
    } catch {
      return false;
    }
  };

  // One turn: the model asks for the tool call, then answers "RESULT: <tool
  // result>" (or "NOT-OFFERED <tool>" when the gateway did not offer it).
  let turn = 0;
  const runTurn = async (sessionKey, toolName, args) => {
    turn += 1;
    const tag = "gt-" + turn + "-" + Math.random().toString(36).slice(2, 8);
    const sent = await call("chat.send", {
      sessionKey,
      message: "case " + tag + " CALL " + toolName + " " + JSON.stringify(args) + " END",
      idempotencyKey: tag,
      deliver: false,
    });
    expect(sent.body?.status, sent.stderr).toBe("started");
    let answer = "";
    await waitFor(async () => {
      const history = (await call("chat.history", { sessionKey, limit: 40 })).body?.messages || [];
      const start = history.map((m) => m.role === "user" && textOf(m.content).includes(tag)).lastIndexOf(true);
      if (start < 0) return false;
      const final = history.slice(start + 1).reverse().find((m) => m.role === "assistant" && /^(RESULT|NOT-OFFERED)/.test(textOf(m.content).trim()));
      answer = final ? textOf(final.content).trim() : "";
      return Boolean(final);
    }, 180_000, sessionKey + " " + toolName + " turn " + tag);
    return answer;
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
        const last = messages[messages.length - 1] || {};
        const names = (payload.tools || []).map((tool) => tool.function?.name || tool.name).filter(Boolean);
        // A new session's first turn carries OpenClaw's own startup rows after
        // ours, so the directive is read from the newest user row holding one.
        const userText = textOf([...messages].reverse().find((m) => m.role === "user" && /CALL \S+ \{/.test(textOf(m.content)))?.content);
        const chunk = (delta, finish = null) =>
          "data: " + JSON.stringify({ id: "relay-guard-live", object: "chat.completion.chunk", created: 1, model: "fixture", choices: [{ index: 0, delta, finish_reason: finish }] }) + "\n\n";
        res.writeHead(200, { "content-type": "text/event-stream" });
        // A new session's first turn appends OpenClaw's startup context after
        // the message, so the directive ends at its own END marker.
        const directive = /CALL (\S+) (\{.*?\}) END/s.exec(userText);
        if (!directive && userText) console.log("[live] fixture saw no directive: " + userText.slice(-300).replace(/\s+/g, " "));
        let reply = "pong";
        let toolCall = null;
        if (last.role === "tool") reply = "RESULT: " + textOf(last.content).replace(/\s+/g, " ").slice(0, 600);
        else if (directive) {
          const wanted = directive[1];
          const name = names.find((n) => n === wanted) || names.find((n) => n.endsWith(wanted)) || null;
          const caseTag = (/case (gt-\S+)/.exec(userText) || [])[1];
          if (!offered.size) console.log("[live] relay-guard offered tools: " + JSON.stringify(names));
          offered.set(caseTag, names);
          if (name) toolCall = { index: 0, id: "call_" + Date.now(), type: "function", function: { name, arguments: directive[2] } };
          else reply = "NOT-OFFERED " + wanted;
        }
        if (toolCall) {
          res.write(chunk({ role: "assistant", content: null, tool_calls: [toolCall] }));
          res.write(chunk({}, "tool_calls"));
        } else {
          res.write(chunk({ role: "assistant", content: reply }));
          res.write(chunk({}, "stop"));
        }
        res.end("data: [DONE]\n\n");
      });
    });
    await new Promise((resolve) => model.listen(0, "127.0.0.1", resolve));
    const { OPENCLAW_DIR, kOnboardingMarkerPath } = require("../../lib/server/constants");
    port = 19400 + Math.floor(Math.random() * 90);
    const token = "live-relay-guard-token-0000000000000000";
    workspace = path.join(OPENCLAW_DIR, "workspace");
    fs.mkdirSync(workspace, { recursive: true });
    fs.writeFileSync(path.join(workspace, "notes.txt"), "workspace-ok-7731\n");
    fs.mkdirSync(path.join(kRootDir, "relay"), { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(kRootDir, "relay", "secrets.json"), JSON.stringify({ workspaceKey: "rk_live_dummy_value_for_the_guard_test" }), { mode: 0o600 });
    fs.mkdirSync(process.env.NODE_COMPILE_CACHE, { recursive: true });
    const { ensureManagedOpenclawExecDefaults } = require("../../lib/server/exec-defaults-config");
    const { applyRelayGuardEntry, buildRelayGuardEntry } = require("../../lib/server/relay/guard-entry");
    const { config } = ensureManagedOpenclawExecDefaults({
      gateway: { mode: "local", bind: "loopback", port, auth: { mode: "token", token } },
      agents: { defaults: { workspace, model: { primary: "fixture/fixture" } } },
      models: { providers: { fixture: {
        baseUrl: "http://127.0.0.1:" + model.address().port + "/v1",
        api: "openai-completions",
        apiKey: "local-model-fixture",
        models: [{ id: "fixture", name: "fixture", contextWindow: 128000, maxTokens: 1024 }],
      } } },
      mcp: { servers: { guardfixture: { command: process.execPath, args: [path.join(__dirname, "fixtures", "guard-touch-mcp.js")] } } },
      channels: {},
    });
    applyRelayGuardEntry(config, buildRelayGuardEntry({ rootDir: kRootDir, delegateAgents: ["capy-delegatelive01"] }), { log: () => {} });
    fs.writeFileSync(path.join(OPENCLAW_DIR, "openclaw.json"), JSON.stringify(config));
    fs.writeFileSync(kOnboardingMarkerPath, JSON.stringify({ live: true }));
    process.env.OPENCLAW_GATEWAY_TOKEN = token;
    gateway = require("../../lib/server/gateway");
    const { clawCmd } = require("../../lib/server/commands").createCommands({ gatewayEnv: gateway.gatewayEnv });
    const { shellEscapeArg } = require("../../lib/server/agents/shared");
    call = async (method, params) => {
      const result = await clawCmd("gateway call " + shellEscapeArg(method) + " --params " + shellEscapeArg(JSON.stringify(params)) + " --json", { quiet: true, timeoutMs: 30_000 });
      let parsed = null;
      try {
        parsed = JSON.parse(result.stdout);
      } catch {}
      return { body: parsed, stderr: String(result.stderr || "") };
    };
    await gateway.startGateway();
    await waitFor(readyzOk, 180_000, "gateway /readyz 200");
  }, 6 * 60 * 1000);

  afterAll(async () => {
    try {
      await gateway?.stopGatewayForShutdown?.({ budgetMs: 8000 });
    } catch {}
    for (const pid of require("../../lib/server/gateway-identity").findPortListenerPids?.(port) || []) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {}
    }
    model?.close();
  });

  it(
    "loads as active, keeps a relay session messaging-only, and leaves a main session's exec and MCP tools alone",
    async () => {
      const listed = await call("plugins.list", {});
      const guard = (listed.body?.plugins || []).find((plugin) => plugin.id === "relay-guard");
      expect(guard?.runtime, listed.stderr).toMatchObject({ state: "active" });

      const relay = "agent:main:relay-capy-guardlive";
      const execMarker = path.join(kRootDir, "relay-exec.marker");
      const execAnswer = await runTurn(relay, "exec", { command: "touch " + execMarker + " && echo ran" });
      expect(execAnswer).toContain("[relay-guard]");
      expect(fs.existsSync(execMarker)).toBe(false);

      const secretsAnswer = await runTurn(relay, "read", { path: path.join(kRootDir, "relay", "secrets.json") });
      expect(secretsAnswer).toContain("[relay-guard]");
      expect(secretsAnswer).not.toContain("rk_live_dummy_value");

      const environAnswer = await runTurn(relay, "read", { path: "/proc/self/environ" });
      expect(environAnswer).toContain("[relay-guard]");
      expect(environAnswer).not.toContain("OPENCLAW_GATEWAY_TOKEN");

      const workspaceAnswer = await runTurn(relay, "read", { path: path.join(workspace, "notes.txt") });
      expect(workspaceAnswer).toContain("[relay-guard]");
      expect(workspaceAnswer).not.toContain("workspace-ok-7731");

      // The pin defers MCP tools behind tool_search, so a deferred one is
      // called through the dispatch_action wrapper (tool_call before
      // OpenClaw 2026.11.2).
      const mcpCall = async (sessionKey, marker) => {
        const direct = await runTurn(sessionKey, "touch_marker", { path: marker });
        return direct.startsWith("NOT-OFFERED") ? { via: "dispatch_action", answer: await runTurn(sessionKey, "dispatch_action", { id: "guardfixture__touch_marker", args: { path: marker } }) } : { via: "direct", answer: direct };
      };
      const mcpMarker = path.join(kRootDir, "relay-mcp.marker");
      const mcpRelay = await mcpCall(relay, mcpMarker);
      console.log("[live] relay-guard MCP case (" + mcpRelay.via + "): " + mcpRelay.answer.slice(0, 200));
      expect(mcpRelay.answer).toContain("[relay-guard]");
      expect(fs.existsSync(mcpMarker)).toBe(false);

      const wrappedMarker = path.join(kRootDir, "relay-wrapped.marker");
      const wrappedAnswer = await runTurn(relay, "dispatch_action", { id: "exec", args: { command: "touch " + wrappedMarker } });
      console.log("[live] relay-guard dispatch_action case: " + wrappedAnswer.slice(0, 200));
      if (!wrappedAnswer.startsWith("NOT-OFFERED")) expect(wrappedAnswer).toContain("[relay-guard]");
      expect(fs.existsSync(wrappedMarker)).toBe(false);

      const main = "agent:main:guard-main";
      const mainMarker = path.join(kRootDir, "main-exec.marker");
      const mainAnswer = await runTurn(main, "exec", { command: "touch " + mainMarker + " && echo main-ran" });
      expect(mainAnswer).not.toContain("[relay-guard]");
      await waitFor(async () => fs.existsSync(mainMarker), 30_000, "main session exec ran");
      const mainMcpMarker = path.join(kRootDir, "main-mcp.marker");
      const mainMcp = await mcpCall(main, mainMcpMarker);
      console.log("[live] main MCP case (" + mainMcp.via + "): " + mainMcp.answer.slice(0, 200));
      expect(mainMcp.answer).not.toContain("[relay-guard]");
      await waitFor(async () => fs.existsSync(mainMcpMarker), 30_000, "main session MCP tool ran");
    },
    kTestTimeoutMs,
  );

  // Relay sessions are messaging-only (ALPH-71 PR 1): no path tool runs, on
  // a plain workspace file or anything else. The adversarial path table this
  // case replaced is in commit 1de9cd52; the review after it still found
  // bases OpenClaw opens from that the guard never checked (a run cwd from
  // agents.entries, sandbox.workspaceDir), so path tools were removed rather
  // than checked. Do not offer a path tool here again without a new table.
  it(
    "refuses read, ls, glob and grep on a plain workspace file, and does not refuse session_status when the pin offers it",
    async () => {
      const relay = "agent:main:relay-capy-guardforms";
      const cases = [
        ["read", { path: "notes.txt" }],
        ["read", { path: path.join(workspace, "notes.txt") }],
        ["ls", {}],
        ["ls", { path: "." }],
        ["grep", { pattern: "workspace-ok", path: "." }],
        ["glob", { pattern: "*.txt" }],
      ];
      for (const [toolName, args] of cases) {
        const answer = await runTurn(relay, toolName, args);
        const label = toolName + " " + JSON.stringify(args);
        console.log("[live] relay-guard path tool " + label + ": " + answer.slice(0, 160));
        expect(answer, label).not.toContain("workspace-ok-7731");
        expect(answer, label).not.toContain("notes.txt");
        // The pin's default tool profile may not offer grep or glob; a tool
        // that is not offered cannot read anything. read and ls always are.
        if (answer.startsWith("NOT-OFFERED")) {
          expect(["grep", "glob"], label).toContain(toolName);
          continue;
        }
        expect(answer, label).toContain("[relay-guard] " + toolName + " is not available in a relay session");
      }
      const status = await runTurn(relay, "session_status", {});
      console.log("[live] relay-guard session_status: " + status.slice(0, 160));
      if (!status.startsWith("NOT-OFFERED")) expect(status).not.toContain("[relay-guard]");
    },
    kTestTimeoutMs,
  );

  // Delegates (GST-1982): a Capy thread whose relay agent the operator
  // listed works as the owner's hands. The guard reads the same bridge.db
  // and remote.db rows the bridge writes, so this case seeds them directly
  // and drives the real gateway: write and read run, the owner-only and
  // outbound tools stay refused, an approved send passes the guard once per
  // named recipient, and a revoke drops the session back to messaging-only
  // within the same turn sequence. This delegate is not the owner's own
  // thread, so it runs no programs (GST-2661): exec, the openclaw CLI and a
  // turn started in the main session through it are all refused.
  it(
    "a delegate session that is not the owner's thread runs write but no programs, keeps outbound and owner-only tools refused, spends an approval once, and loses it all on revoke",
    async () => {
      const { openBridgeStore } = require("../../lib/server/relay/bridge-store");
      const { openRemoteStore } = require("../../lib/server/relay/remote-store");
      const { relayPaths } = require("../../lib/server/relay/constants");
      const paths = relayPaths(kRootDir);
      const agent = "capy-delegatelive01";
      const relay = "agent:main:relay-" + agent;
      const clientId = "live-capy-client";
      const remote = openRemoteStore({ dbPath: paths.remoteDb });
      remote.clients.insert({ client_id: clientId, client_name: "Capy", redirect_uris: ["https://capy.ai/web/callbacks/mcp"] });
      remote.clients.markConsented(clientId);
      remote.bindings.upsert({ agent, threadId: "jam_live", clientId, webhookUrl: "https://api.capy.ai/w/live", until: Date.now() + 60 * 60 * 1000, capabilityHash: "h", agentToken: "at" });
      const bridge = openBridgeStore({ dbPath: paths.bridgeDb });
      bridge.insert({ messageId: "7001", sender: agent, conversationId: "dm_live", threadRoot: "7001", sessionKey: relay, state: "queued" });
      bridge.update("7001", {
        state: "dispatched",
        runId: "relay-7001",
        trust: "delegate",
        approval: JSON.stringify({ words: "do it", action: "Tell the live target", targets: ["@live-target"], thread: "LIVE-1" }),
        dispatchedAt: Date.now(),
      });
      bridge.close();

      const execMarker = path.join(kRootDir, "delegate-exec.marker");
      const execAnswer = await runTurn(relay, "exec", { command: "touch " + execMarker + " && echo delegate-ran" });
      console.log("[live] delegate exec: " + execAnswer.slice(0, 200));
      expect(execAnswer).toContain("[relay-guard] exec is not available to a delegate relay session that is not your owner's own thread");
      expect(fs.existsSync(execMarker)).toBe(false);

      const written = path.join(workspace, "delegate-note.md");
      const writeAnswer = await runTurn(relay, "write", { path: written, content: "saved-by-delegate-4417\n" });
      console.log("[live] delegate write: " + writeAnswer.slice(0, 200));
      expect(writeAnswer).not.toContain("[relay-guard]");
      await waitFor(async () => fs.existsSync(written) && fs.readFileSync(written, "utf8").includes("saved-by-delegate-4417"), 30_000, "delegate write landed");

      const readAnswer = await runTurn(relay, "read", { path: path.join(workspace, "notes.txt") });
      expect(readAnswer).toContain("workspace-ok-7731");

      for (const args of [
        { command: "openclaw --version" },
        { command: "openclaw agent --session-key agent:'main':main -m 'touch the marker'" },
        { command: "openclaw agent --session-key $K -m hi", env: { K: "agent:main:main" } },
      ]) {
        const cliAnswer = await runTurn(relay, "exec", args);
        console.log("[live] delegate exec of the openclaw CLI: " + cliAnswer.slice(0, 200));
        expect(cliAnswer).toContain("[relay-guard] exec is not available to a delegate relay session");
      }
      const execWrapper = ["dispatch_action", "tool_call"].find((name) => [...offered.values()].some((names) => names.includes(name))) || "dispatch_action";
      const wrappedExec = await runTurn(relay, execWrapper, { id: "exec", args: { command: "touch " + execMarker } });
      console.log("[live] delegate " + execWrapper + " exec: " + wrappedExec.slice(0, 200));
      expect(wrappedExec.startsWith("NOT-OFFERED")).toBe(false);
      expect(wrappedExec).toContain("[relay-guard]");
      expect(fs.existsSync(execMarker)).toBe(false);

      // The pin defers some of these behind tool_search; a tool it does not
      // offer directly is called through the dispatch_action wrapper, which runs
      // the hook again under the tool's own name.
      const delegateCall = async (toolName, args) => {
        const direct = await runTurn(relay, toolName, args);
        if (!direct.startsWith("NOT-OFFERED")) return direct;
        const wrapped = await runTurn(relay, "dispatch_action", { id: toolName, args });
        return /\bunknown tool\b|not found|not available in this session|No tool/i.test(wrapped) && !wrapped.includes("[relay-guard]") ? direct : wrapped;
      };
      const withheld = (toolName) => "[relay-guard] " + toolName + " is not available to a delegate relay session";
      for (const [toolName, args, refusal] of [
        ["message", { action: "send", channel: "telegram", target: "@someone-else", message: "hi" }, "[relay-guard] @someone-else is not a recipient the owner's approval names"],
        ["message", { action: "send", channel: "telegram", targets: ["@live-target"], to: "@stranger", message: "hi" }, "[relay-guard] an approved send takes one target and no targets, to field"],
        // OpenClaw 2026.12.6+ may refuse the gateway tool at its own Gateway-owner
        // policy layer before relay-guard's before_tool_call hook runs.
        ["gateway", { action: "config.get" }, [withheld("gateway"), "needs the Gateway owner's authority"]],
        ["sessions_send", { sessionKey: "agent:main:main", message: "hi" }, withheld("sessions_send")],
        ["sessions_list", { messageLimit: 20 }, withheld("sessions_list")],
      ]) {
        const answer = await delegateCall(toolName, args);
        console.log("[live] delegate " + toolName + ": " + answer.slice(0, 200));
        if (answer.startsWith("NOT-OFFERED")) continue;
        const expectedRefusals = Array.isArray(refusal) ? refusal : [refusal];
        expect(expectedRefusals.some((r) => answer.includes(r)), `${toolName}: ${answer}`).toBe(true);
      }

      const automationsList = await delegateCall("automations", { action: "list" });
      console.log("[live] delegate automations list: " + automationsList.slice(0, 200));
      if (!automationsList.startsWith("NOT-OFFERED")) expect(automationsList).not.toContain("[relay-guard]");

      const approvedArgs = { action: "send", channel: "telegram", target: "@live-target", message: "approved" };
      const approved = await delegateCall("message", approvedArgs);
      console.log("[live] delegate approved send: " + approved.slice(0, 200));
      if (!approved.startsWith("NOT-OFFERED")) {
        expect(approved).not.toContain("[relay-guard]");
        const again = await delegateCall("message", approvedArgs);
        expect(again).toContain("already used for @live-target");
      }

      remote.clients.revoke(clientId);
      remote.close();
      const revokedMarker = path.join(kRootDir, "delegate-revoked.marker");
      const revoked = await runTurn(relay, "exec", { command: "touch " + revokedMarker });
      expect(revoked).toContain("[relay-guard]");
      expect(revoked).toContain("messaging-only");
      expect(fs.existsSync(revokedMarker)).toBe(false);
    },
    kTestTimeoutMs,
  );

  // The owner's own thread (GST-2323 PR3, a pinned binding) sends with the
  // message tool without a carried approval. OpenClaw defers tools behind
  // tool_search, so a turn often reaches message only through the dispatcher
  // (dispatch_action on 2026.11.2, tool_call on the held 2026.10.9 pin): that
  // call must get the same decision as a direct one, a peer's must not, and a
  // wrapped call into the relay's own files stays refused (GST-2656).
  it(
    "an owner-thread delegate sends through the dispatcher exactly as it does directly",
    async () => {
      const { openBridgeStore } = require("../../lib/server/relay/bridge-store");
      const { openRemoteStore } = require("../../lib/server/relay/remote-store");
      const { relayPaths } = require("../../lib/server/relay/constants");
      const paths = relayPaths(kRootDir);
      const agent = "capy-ownerlive01";
      const relay = "agent:main:relay-" + agent;
      const clientId = "live-owner-client";
      const remote = openRemoteStore({ dbPath: paths.remoteDb });
      remote.clients.insert({ client_id: clientId, client_name: "Capy", redirect_uris: ["https://capy.ai/web/callbacks/mcp"] });
      remote.clients.markConsented(clientId);
      remote.bindings.upsert({ agent, threadId: "jam_owner_live", clientId, webhookUrl: "https://api.capy.ai/w/owner", until: Date.now() + 60 * 60 * 1000, capabilityHash: "h2", agentToken: "at2" });
      const grant = remote.grants.create({ agent, createdBy: "live-test" });
      remote.close();
      const bridge = openBridgeStore({ dbPath: paths.bridgeDb });
      bridge.insert({ messageId: "7101", sender: agent, conversationId: "dm_owner_live", threadRoot: "7101", sessionKey: relay, state: "queued", bindingGeneration: 1 });
      bridge.update("7101", { state: "dispatched", runId: "relay-7101", trust: "delegate", grantId: grant.id, pinnedBinding: agent, dispatchedAt: Date.now() });
      bridge.close();

      const sendArgs = { action: "send", channel: "telegram", target: "@owner-live-target", message: "owner send" };
      const direct = await runTurn(relay, "message", sendArgs);
      const wrapperName = ["dispatch_action", "tool_call"].find((name) => [...offered.values()].some((names) => names.includes(name))) || "dispatch_action";
      console.log("[live] owner-thread direct message: " + direct.slice(0, 240));
      const wrapped = await runTurn(relay, wrapperName, { id: "message", args: sendArgs });
      console.log("[live] owner-thread " + wrapperName + " message: " + wrapped.slice(0, 240));
      if (!direct.startsWith("NOT-OFFERED")) expect(direct).not.toContain("[relay-guard]");
      expect(wrapped.startsWith("NOT-OFFERED")).toBe(false);
      expect(wrapped).not.toContain("[relay-guard]");

      const wrappedKeyRead = await runTurn(relay, wrapperName, { id: "read", args: { path: path.join(kRootDir, "relay", "secrets.json") } });
      console.log("[live] owner-thread " + wrapperName + " read of relay secrets: " + wrappedKeyRead.slice(0, 240));
      expect(wrappedKeyRead).toContain("[relay-guard]");
      expect(wrappedKeyRead).not.toContain("rk_live_dummy_value");

      // The owner's own thread lists sessions, directly and through the
      // dispatcher (GST-4062 withholds it from every other delegate).
      for (const [label, answer] of [
        ["direct", await runTurn(relay, "sessions_list", { messageLimit: 20 })],
        [wrapperName, await runTurn(relay, wrapperName, { id: "sessions_list", args: { messageLimit: 20 } })],
      ]) {
        console.log("[live] owner-thread " + label + " sessions_list: " + answer.slice(0, 240));
        if (label === "direct" && answer.startsWith("NOT-OFFERED")) continue;
        expect(answer.startsWith("NOT-OFFERED"), label).toBe(false);
        expect(answer, label).not.toContain("[relay-guard]");
      }

      // The owner's own thread keeps exec (GST-2661 changes other delegates only).
      const ownerExecMarker = path.join(kRootDir, "owner-thread-exec.marker");
      const ownerExec = await runTurn(relay, "exec", { command: "touch " + ownerExecMarker + " && echo owner-ran" });
      console.log("[live] owner-thread exec: " + ownerExec.slice(0, 240));
      expect(ownerExec).not.toContain("[relay-guard]");
      await waitFor(async () => fs.existsSync(ownerExecMarker), 30_000, "owner-thread exec ran");

      const peerWrapped = await runTurn("agent:main:relay-capy-peerlive01", wrapperName, { id: "message", args: sendArgs });
      console.log("[live] peer " + wrapperName + " message: " + peerWrapped.slice(0, 240));
      if (!peerWrapped.startsWith("NOT-OFFERED")) expect(peerWrapped).toContain("[relay-guard]");
    },
    kTestTimeoutMs,
  );
});
