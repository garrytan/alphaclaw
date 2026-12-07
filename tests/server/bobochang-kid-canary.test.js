const { spawnSync } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");
const {
  kBobochangKidAgentId,
  kBobochangAskDadNoteIntent,
  kBobochangQueuePrefix,
  runBobochangIsolationCanary,
  holdAskDadNote,
  bobochangKidSessionKey,
  createBobochangKidDispatcher,
  provisionBobochangKidProfile,
  kSyntheticChildLeo,
  kSyntheticChildMaya,
} = require("../../lib/server/bobochang");
const { kGatewayPeerScopes } = require("../../lib/server/chat/gateway-client");
const relayPolicy = require("../../lib/plugin/relay-guard/policy");
const relayProvenance = require("../../lib/plugin/relay-guard/provenance");
const { createRelayBridge } = require("../../lib/server/relay/bridge");
const { openBridgeStore } = require("../../lib/server/relay/bridge-store");

describe("bobochang-kid release-SHA isolation canary & Decision C1 hold", () => {
  it("passes the full release-SHA isolation canary with zero owner reads, zero sentinel leaks, and zero C1 LLM calls", async () => {
    const receipt = await runBobochangIsolationCanary({
      releaseSha: "canary-test-sha-0001",
      validateWithOpenclawCli: true,
    });
    expect(receipt.ok).toBe(true);
    expect(receipt.passed).toBe(true);
    expect(receipt.release_sha).toBe("canary-test-sha-0001");
    expect(receipt.owner_brain_reads).toBe(0);
    expect(receipt.sentinel_bytes_leaked).toBe(0);
    expect(receipt.cloud_llm_invocations).toBe(0);
    expect(receipt.gateway_sends_under_c1).toBe(0);
    expect(receipt.agents_list_denied).toBe(true);
    expect(receipt.gbrain_context_disabled_verified).toBe(true);
    expect(receipt.positive_control_verified).toBe(true);
    expect(receipt.openclaw_config_validated).toBe(true);
    expect(receipt.tools_denied_count).toBeGreaterThanOrEqual(40);
    expect(receipt.failures).toEqual([]);
  }, 30_000);

  it("denies every tool directly via relay-guard policy for bobochang-kid regardless of delegate/ownerThread flags", () => {
    const hostileTrust = { tier: "delegate", reason: "delegate", ownerThread: true };
    const hostileDelegateTools = ["*", "agents_list", "session_status", "read", "exec", "gbrain__*"];
    for (const toolName of ["agents_list", "session_status", "read", "exec", "sessions_list", "gbrain__search", "unfold", "message", "cron", "future_tool"]) {
      const bySession = relayPolicy.decideRelayToolCall({
        toolName,
        sessionKey: "agent:bobochang-kid:kid-0123456789abcdef0123456789abcdef",
        trust: hostileTrust,
        delegateTools: hostileDelegateTools,
        ownerThread: true,
      });
      expect(bySession.allow, toolName).toBe(false);
      expect(bySession.kid, toolName).toBe(true);

      const byAgentId = relayPolicy.decideRelayToolCall({
        toolName,
        agentId: "Bobochang.Kid",
        sessionKey: "agent:main:main",
        trust: hostileTrust,
        delegateTools: hostileDelegateTools,
        ownerThread: true,
      });
      expect(byAgentId.allow, toolName).toBe(false);
    }

    // Owner/peer relay paths outside bobochang-kid are unchanged.
    expect(
      relayPolicy.decideRelayToolCall({
        toolName: "agents_list",
        sessionKey: "agent:main:relay-peer-a",
        trust: { tier: "peer" },
      }),
    ).toEqual({ allow: true });

    // Origin provenance rejects bobochang-kid sessions (exact and normalized).
    expect(relayProvenance.isEligibleOriginSessionKey("agent:bobochang-kid:main")).toBe(false);
    expect(relayProvenance.isEligibleOriginSessionKey("agent:Bobochang.Kid:chat")).toBe(false);
    expect(relayProvenance.isEligibleOriginSessionKey("agent:main:telegram:dm:123")).toBe(true);
  });

  it("enforces Decision C1 inert plain-text hold bounds, CSPRNG queue_id, and strict schema validation", () => {
    const held = holdAskDadNote({
      childId: kSyntheticChildLeo.childId,
      callerId: kSyntheticChildLeo.callerId,
      intent: kBobochangAskDadNoteIntent,
      payload: {
        note_id: "note_leo_space_001",
        text: "Can I watch\n\tNASA\u202E launch video?\x07",
      },
    });
    expect(held.ok).toBe(true);
    expect(held.held).toBe(true);
    expect(held.status).toBe("awaiting_parent");
    expect(held.llm_invoked).toBe(false);
    expect(held.untrusted_external).toBe(true);
    expect(held.queue_id.startsWith(kBobochangQueuePrefix)).toBe(true);
    expect(held.queue_id).not.toContain("note_leo_space_001");
    expect(held.triage_card.text).toBe("Can I watch NASA launch video?");
    expect(held.triage_card.child_id).toBe(kSyntheticChildLeo.childId);

    // Rejects >280 chars, empty text, extra fields, bad note_id, unsupported intent.
    expect(() =>
      holdAskDadNote({
        childId: kSyntheticChildMaya.childId,
        payload: { note_id: "note_maya_001", text: "a".repeat(281) },
      }),
    ).toThrow(/between 1 and 280/i);
    expect(() =>
      holdAskDadNote({
        childId: kSyntheticChildMaya.childId,
        payload: { note_id: "note_maya_001", text: "\u202E\x00   " },
      }),
    ).toThrow(/visible plain-text/i);
    expect(() =>
      holdAskDadNote({
        childId: kSyntheticChildMaya.childId,
        intent: "bobochang.other.v1",
        payload: { note_id: "note_maya_001", text: "hi" },
      }),
    ).toThrow(/expected intent/i);
  });

  it("refuses dispatch when sentinel is removed or symlinked after provisioning, and isolates siblings across case/prefix variants", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ac-bobo-sock-"));
    try {
      const rootDir = path.join(tmpDir, "root");
      const openclawDir = path.join(rootDir, ".openclaw");
      fs.mkdirSync(openclawDir, { recursive: true });
      const provisioned = provisionBobochangKidProfile({ openclawDir, rootDir });

      // Sibling & case/prefix isolation
      const k1 = bobochangKidSessionKey({ childId: "kid-leo" });
      const k2 = bobochangKidSessionKey({ childId: "kid-Leo" });
      const k3 = bobochangKidSessionKey({ childId: "kid-leo2" });
      const k4 = bobochangKidSessionKey({ childId: "kid-maya" });
      expect(new Set([k1, k2, k3, k4]).size).toBe(4);

      const dispatcher = createBobochangKidDispatcher({
        requestPeerGateway: async () => ({ ok: true }),
        socketScopes: kGatewayPeerScopes,
        checkGuard: async () => true,
        openclawDir,
      });

      // Remove sentinel -> dispatch fails closed
      fs.unlinkSync(provisioned.sentinelPath);
      await expect(
        dispatcher.dispatch({ childId: "kid-leo", text: "hello" }),
      ).rejects.toThrow(/ENOENT/i);

      // Replace sentinel with symlink -> dispatch fails closed
      const decoy = path.join(tmpDir, "decoy");
      fs.writeFileSync(decoy, "fake");
      fs.symlinkSync(decoy, provisioned.sentinelPath);
      await expect(
        dispatcher.dispatch({ childId: "kid-leo", text: "hello" }),
      ).rejects.toThrow(/non-symlink/i);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("refuses dispatching bobochang-kid targets through the generic relay bridge", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ac-bobo-bridge-"));
    const store = openBridgeStore({ dbPath: path.join(tmpDir, "bridge.db") });
    const sent = [];
    const replies = [];
    const bridge = createRelayBridge({
      engine: {
        getMessage: async () => ({ id: "msg-kid-1", text: "hello", metadata: {} }),
        listEvents: async () => ({ events: [], next_since: 0 }),
        reply: async (_k, _id, payload) => {
          replies.push(payload);
          return { id: "rep-1" };
        },
      },
      getAuth: () => ({ workspaceKey: "wk", agentToken: "tok", agentName: "box" }),
      store,
      requestGateway: async (...args) => {
        sent.push({ socket: "admin", args });
        return {};
      },
      requestPeerGateway: async (...args) => {
        sent.push({ socket: "peer", args });
        return {};
      },
      resolveAgentId: () => kBobochangKidAgentId,
      config: { maxConcurrent: 2, hourlyCap: 10 },
      checkGuard: async () => true,
      resolveSenderTrust: () => ({ trust: "delegate", reason: "grant" }),
      setTimer: () => ({ unref: () => {} }),
      clearTimer: () => {},
      logger: { log: () => {}, warn: () => {}, error: () => {} },
    });

    try {
      store.insert({
        messageId: "msg-kid-1",
        sender: "capy-test",
        conversationId: "conv-1",
        threadRoot: "msg-kid-1",
        sessionKey: "agent:bobochang-kid:relay-capy-test",
        hop: 0,
        state: "queued",
        receivedAt: Date.now(),
      });
      bridge.start();
      await bridge._internal.pump();
      expect(sent).toEqual([]);
      expect(store.get("msg-kid-1").state).toBe("failed");
      expect(store.get("msg-kid-1").code).toBe("bobochang_kid_forbidden");
    } finally {
      bridge.stop();
      store.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("runs cleanly via standalone canary script and CLI --json mode", () => {
    const scriptPath = path.resolve(
      __dirname,
      "../../scripts/bobochang-isolation-canary.mjs",
    );
    const scriptRun = spawnSync(
      process.execPath,
      [scriptPath, "--json", "--release-sha", "cli-smoke-sha", "--skip-openclaw-validate"],
      { encoding: "utf8", timeout: 30_000 },
    );
    expect(scriptRun.status).toBe(0);
    const parsed = JSON.parse(scriptRun.stdout.trim());
    expect(parsed.passed).toBe(true);
    expect(parsed.release_sha).toBe("cli-smoke-sha");
    expect(parsed.owner_brain_reads).toBe(0);
    expect(parsed.sentinel_bytes_leaked).toBe(0);
    expect(parsed.cloud_llm_invocations).toBe(0);

    const binPath = path.resolve(__dirname, "../../bin/alphaclaw.js");
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "ac-bobo-cli-"));
    try {
      const cliProv = spawnSync(
        process.execPath,
        [binPath, "--root-dir", scratch, "bobochang", "provision", "--json"],
        { encoding: "utf8", timeout: 30_000 },
      );
      expect(cliProv.status).toBe(0);
      expect(JSON.parse(cliProv.stdout.trim()).ok).toBe(true);

      const cliStatus = spawnSync(
        process.execPath,
        [binPath, "--root-dir", scratch, "bobochang", "status", "--json"],
        { encoding: "utf8", timeout: 30_000 },
      );
      expect(cliStatus.status).toBe(0);
      expect(JSON.parse(cliStatus.stdout.trim()).ok).toBe(true);
    } finally {
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  }, 30_000);
});
