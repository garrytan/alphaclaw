const { setup } = require("./helpers/relay-attested-harness");
const { codeModeExecutorOf, isCodeModeCell, isCodeModeWait } = require("../../lib/plugin/relay-guard/policy");

// GST-4500: OpenClaw 2026.11 Code Mode. The event shapes are the ones a real
// 2026.11.11 gateway sent with tools.codeMode on the QuickJS executor: the
// model-visible cell is "exec" marked toolKind "code_mode_exec" with its
// JavaScript in code and command, and every tool the cell calls comes back as
// its own before_tool_call under the same relay session.
const kPinned = "capy-25cf4e98b5b6";
const kOther = "capy-0a1b2c3d4e5f";
const kQuickjs = { tools: { codeMode: { enabled: "auto", executor: "quickjs" } } };
const kCellMark = { toolKind: "code_mode_exec", toolInputKind: "javascript" };
const cellParams = (code) => ({ title: "look something up", code, command: code });
const kCell = cellParams('const r = await web_search({ query: "weather" }); return r;');
const kConfigCell = cellParams('return await read({ path: "openclaw.json" });');
const tiers = [
  ["the owner's pinned thread", (ctx) => ctx.oauthDelegate(kPinned).agent],
  ["a delegate that is not the owner's thread", (ctx) => ctx.oauthDelegate(kOther, { threadId: "jam_B" }).agent],
  ["a peer", (ctx) => ctx.oauthDelegate(kOther, { grant: false, threadId: "jam_B" }).agent],
];

describe("relay guard: OpenClaw Code Mode cells (GST-4500)", () => {
  let ctx;
  afterEach(() => {
    ctx?.cleanup();
    ctx = null;
  });

  for (const [who, agentOf] of tiers) {
    it("admits a QuickJS cell and its wait for " + who + ", and still judges every call inside it", async () => {
      ctx = setup({ env: { ALPHACLAW_RELAY_TRUSTED_BINDINGS: kPinned }, gatewayConfig: kQuickjs });
      const run = await ctx.deliver(agentOf(ctx));
      expect(await ctx.call(run, "exec", kCell, kCellMark)).toEqual({});
      expect(await ctx.call(run, "exec", kConfigCell, kCellMark), "the cell's text is not a shell command").toEqual({});
      expect(await ctx.call(run, "wait", { runId: "cm-1" })).toEqual({});
      expect((await ctx.call(run, "read", { path: ctx.rootDir + "/relay/secrets.json" })).block, "the relay's keys stay refused inside a cell").toBe(true);
      expect((await ctx.call(run, "sessions_spawn", { task: "x", collect: true, groupId: "swarm:a:b" })).block, "no swarm child from a relay session").toBe(true);
      const send = await ctx.call(run, "message", { action: "send", channel: "telegram", target: "123", message: "x" });
      expect(Boolean(send.block), "a send inside a cell gets the tier's own answer").toBe(who !== "the owner's pinned thread");
      expect(ctx.confirmationCount()).toBe(0);
    });
  }

  it("keeps the nested calls' tier verdicts: a delegate that is not the owner's thread gets no shell inside a cell", async () => {
    ctx = setup({ env: { ALPHACLAW_RELAY_TRUSTED_BINDINGS: kPinned }, gatewayConfig: kQuickjs });
    const run = await ctx.deliver(ctx.oauthDelegate(kOther, { threadId: "jam_B" }).agent);
    expect((await ctx.call(run, "exec", { command: "echo hi", yieldMs: 29070 })).block).toBe(true);
    expect(await ctx.call(run, "web_search", { query: "x" })).toEqual({});
  });

  it("keeps a Node-executor cell an exec: only the owner's thread runs one", async () => {
    for (const gatewayConfig of [undefined, { tools: { codeMode: { executor: "node" } } }, { tools: { codeMode: { executor: "quickjs" } }, agents: { entries: { main: { tools: { codeMode: { executor: "node" } } } } } }]) {
      ctx = setup({ env: { ALPHACLAW_RELAY_TRUSTED_BINDINGS: kPinned }, gatewayConfig });
      const owner = await ctx.deliver(ctx.oauthDelegate(kPinned).agent);
      expect(await ctx.call(owner, "exec", kCell, kCellMark)).toEqual({});
      const other = await ctx.deliver(ctx.oauthDelegate(kOther, { threadId: "jam_B" }).agent);
      expect((await ctx.call(other, "exec", kCell, kCellMark)).block).toBe(true);
      expect((await ctx.call(other, "wait", { runId: "cm-1" })).block).toBe(true);
      ctx.cleanup();
      ctx = null;
    }
  });

  it("reads the executor from the gateway's current config, which a hot reload changes without registering the plugin again", async () => {
    let live = { tools: { codeMode: { executor: "node" } } };
    ctx = setup({ env: { ALPHACLAW_RELAY_TRUSTED_BINDINGS: kPinned }, gatewayConfig: kQuickjs, runtimeConfig: () => live });
    const other = await ctx.deliver(ctx.oauthDelegate(kOther, { threadId: "jam_B" }).agent);
    expect((await ctx.call(other, "exec", kCell, kCellMark)).block).toBe(true);
    live = kQuickjs;
    expect(await ctx.call(other, "exec", kCell, kCellMark)).toEqual({});
    live = () => {
      throw new Error("config unavailable");
    };
    expect((await ctx.call(other, "exec", kCell, kCellMark)).block).toBe(true);
  });

  it("counts only OpenClaw's mark: an exec carrying code but no toolKind is a shell exec", async () => {
    ctx = setup({ env: { ALPHACLAW_RELAY_TRUSTED_BINDINGS: kPinned }, gatewayConfig: kQuickjs });
    const run = await ctx.deliver(ctx.oauthDelegate(kOther, { threadId: "jam_B" }).agent);
    expect((await ctx.call(run, "exec", kCell)).block).toBe(true);
    expect((await ctx.call(run, "exec", kCell, { toolKind: "shell" })).block).toBe(true);
    expect((await ctx.call(run, "wait", { runId: "cm-1", command: "x" })).block, "a wait with anything but its runId is not the control").toBe(true);
  });

  it("reads the executor as OpenClaw 2026.11.11 does", () => {
    expect(codeModeExecutorOf(undefined, "main")).toBe("node");
    expect(codeModeExecutorOf({ tools: { codeMode: true } }, "main")).toBe("node");
    expect(codeModeExecutorOf(kQuickjs, "main")).toBe("quickjs");
    expect(codeModeExecutorOf({ tools: { codeMode: { executor: "node" } }, agents: { list: [{ id: "Main", tools: { codeMode: { executor: "quickjs" } } }] } }, "main")).toBe("quickjs");
    expect(codeModeExecutorOf({ tools: { codeMode: { executor: "quickjs" } }, agents: { entries: { quo: { tools: { codeMode: { executor: "node" } } } } } }, "main")).toBe("quickjs");
    expect(codeModeExecutorOf({ tools: { codeMode: { executor: "quickjs" } }, agents: { entries: { main: { id: "other", tools: { codeMode: { executor: "node" } } } } } }, "main")).toBe("node");
    expect(codeModeExecutorOf({ tools: { codeMode: { executor: "quickjs" } }, agents: { entries: { "Ops Bot": { tools: { codeMode: { executor: "node" } } } } } }, "ops-bot")).toBe("node");
    expect(isCodeModeCell({ toolName: "read", toolKind: "code_mode_exec" })).toBe(false);
    expect(isCodeModeWait("wait", { runId: "" })).toBe(false);
  });
});
