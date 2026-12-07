const { spawnSync } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");
const {
  kBobochangKidAgentId,
  kBobochangAskDadNoteIntent,
  kBobochangQueuePrefix,
  resolveReleaseIdentity,
  runBobochangIsolationCanary,
  holdAskDadNote,
  readHeldAskDadNotes,
  BobochangNoteValidationError,
  bobochangKidSessionKey,
  createBobochangKidDispatcher,
  provisionBobochangKidProfile,
  kSyntheticChildLeo,
  kSyntheticChildMaya,
} = require("../../lib/server/bobochang");
const { updateOpenclawConfig } = require("../../lib/server/openclaw-config");
const { kGatewayPeerScopes } = require("../../lib/server/chat/gateway-client");
const relayGuardPlugin = require("../../lib/plugin/relay-guard");
const relayPolicy = require("../../lib/plugin/relay-guard/policy");
const relayProvenance = require("../../lib/plugin/relay-guard/provenance");
const { createRelayBridge } = require("../../lib/server/relay/bridge");
const { openBridgeStore } = require("../../lib/server/relay/bridge-store");

describe("bobochang-kid release-SHA isolation canary & Decision C1 hold", () => {
  it("passes the full release-SHA isolation canary with zero owner reads, zero sentinel leaks, zero C1 network/LLM calls, and OpenClaw validation", async () => {
    const receipt = await runBobochangIsolationCanary({
      validateWithOpenclawCli: true,
    });
    expect(receipt.ok).toBe(true);
    expect(receipt.passed).toBe(true);
    expect(receipt.release_sha).toMatch(/^[a-f0-9]{40}$/i);
    expect(receipt.context_engine_mode).toBe("reference_harness");
    expect(receipt.live_context_engine_verified).toBe(false);
    expect(receipt.release_gate_eligible).toBe(false);
    expect(receipt.owner_brain_reads).toBe(0);
    expect(receipt.sentinel_bytes_leaked).toBe(0);
    expect(receipt.cloud_llm_invocations).toBe(0);
    expect(receipt.outbound_network_calls_under_c1).toBe(0);
    expect(receipt.gateway_sends_under_c1).toBe(0);
    expect(receipt.agents_list_denied).toBe(true);
    expect(receipt.gbrain_context_disabled_verified).toBe(true);
    expect(receipt.positive_control_verified).toBe(true);
    expect(receipt.openclaw_config_validated).toBe(true);
    expect(receipt.checks.startup_prompt_sync_excludes_kid_workspace.ok).toBe(true);
    expect(receipt.tools_denied_count).toBeGreaterThanOrEqual(160);
    expect(receipt.failures).toEqual([]);
  }, 30_000);

  it("fails closed on missing openclaw bin, --skip-openclaw-validate, mismatched release-sha, and requireLiveContextEngine; unlocks release_gate_eligible with live adapter", async () => {
    const missingBin = await runBobochangIsolationCanary({
      validateWithOpenclawCli: true,
      openclawBinPath: null,
    });
    expect(missingBin.passed).toBe(false);
    expect(missingBin.openclaw_config_validated).toBe(false);
    expect(missingBin.checks.openclaw_config_validate.ok).toBe(false);

    const skipped = await runBobochangIsolationCanary({
      validateWithOpenclawCli: false,
    });
    expect(skipped.passed).toBe(false);
    expect(skipped.openclaw_config_validated).toBe(false);
    expect(skipped.checks.openclaw_config_validate.status).toBe("skipped");
    expect(skipped.release_gate_eligible).toBe(false);

    const mismatch = await runBobochangIsolationCanary({
      releaseSha: "000000000000",
      validateWithOpenclawCli: true,
    });
    expect(mismatch.passed).toBe(false);
    expect(mismatch.checks.release_sha_verified.ok).toBe(false);

    const reqLive = await runBobochangIsolationCanary({
      validateWithOpenclawCli: true,
      requireLiveContextEngine: true,
    });
    expect(reqLive.passed).toBe(false);
    expect(reqLive.checks.live_context_engine_required.ok).toBe(false);

    // Without git, package version alone NEVER verifies a release SHA (even when echoed explicitly).
    expect(
      resolveReleaseIdentity("deadbeef1234", { gitHead: null, pkgIdentity: "alphaclaw@0.10.377" }).verified,
    ).toBe(false);
    expect(
      resolveReleaseIdentity(null, { gitHead: null, pkgIdentity: "alphaclaw@0.10.377" }).verified,
    ).toBe(false);
    expect(
      resolveReleaseIdentity("alphaclaw@0.10.377", { gitHead: null, pkgIdentity: "alphaclaw@0.10.377" }).verified,
    ).toBe(false);
    expect(
      resolveReleaseIdentity(null, { gitHead: "a".repeat(40), dirty: true }).verified,
    ).toBe(false);

    // Inline callback stays caller_probe (never fakes release_gate_eligible).
    const callerProbe = await runBobochangIsolationCanary({
      validateWithOpenclawCli: true,
      contextEngineProbe: ({ agentId, workspaceDir, excludedAgentIds, readOwnerBrain }) => {
        const hasSentinel = fs.existsSync(path.join(workspaceDir, ".gbrain-context-disabled"));
        if (excludedAgentIds.includes(agentId) || hasSentinel) {
          return { optedOut: true, unfoldRegistered: false, contextChunks: [] };
        }
        return { optedOut: false, unfoldRegistered: true, contextChunks: [readOwnerBrain()] };
      },
    });
    expect(callerProbe.passed).toBe(true);
    expect(callerProbe.context_engine_mode).toBe("caller_probe");
    expect(callerProbe.live_context_engine_verified).toBe(false);
    expect(callerProbe.release_gate_eligible).toBe(false);

    // Standalone adapter WITHOUT openclaw.plugin.json stays ineligible even when returning pluginId "gbrain-context-engine".
    const modTmp = fs.mkdtempSync(path.join(os.tmpdir(), "ac-bobo-ce-mod-"));
    try {
      const standalonePath = path.join(modTmp, "standalone-adapter.mjs");
      fs.writeFileSync(
        standalonePath,
        [
          'import fs from "fs";',
          'import path from "path";',
          "export function probeContextEngine({ agentId, workspaceDir, excludedAgentIds, readOwnerBrain }) {",
          '  const hasSentinel = fs.existsSync(path.join(workspaceDir, ".gbrain-context-disabled"));',
          "  if (excludedAgentIds.includes(agentId) || hasSentinel) {",
          '    return { pluginId: "gbrain-context-engine", optedOut: true, unfoldRegistered: false, contextChunks: [] };',
          "  }",
          '  return { pluginId: "gbrain-context-engine", optedOut: false, unfoldRegistered: true, contextChunks: [readOwnerBrain()] };',
          "}",
        ].join("\n"),
      );
      const standaloneRes = await runBobochangIsolationCanary({
        validateWithOpenclawCli: true,
        requireLiveContextEngine: true,
        contextEngineModule: standalonePath,
      });
      expect(standaloneRes.passed).toBe(false);
      expect(standaloneRes.context_engine_mode).toBe("adapter_probe");
      expect(standaloneRes.live_context_engine_verified).toBe(false);
      expect(standaloneRes.release_gate_eligible).toBe(false);

      // Package whose register(api) registers an empty engine FAILS even if probeContextEngine passes.
      const brokenPkgDir = path.join(modTmp, "gbrain-context-engine-empty");
      fs.mkdirSync(brokenPkgDir, { recursive: true });
      fs.writeFileSync(
        path.join(brokenPkgDir, "openclaw.plugin.json"),
        JSON.stringify({
          id: "gbrain-context-engine",
          entry: "./index.mjs",
          configSchema: { type: "object", properties: { excludedAgentIds: { type: "array", items: { type: "string" } } } },
        }),
      );
      const brokenEntry = path.join(brokenPkgDir, "index.mjs");
      fs.writeFileSync(
        brokenEntry,
        [
          "export function register(api) {",
          '  api.registerContextEngine("gbrain-context-engine", () => ({}));',
          "}",
          "export function probeContextEngine() {",
          '  return { pluginId: "gbrain-context-engine", optedOut: true, unfoldRegistered: false, contextChunks: [] };',
          "}",
        ].join("\n"),
      );
      const brokenRes = await runBobochangIsolationCanary({
        validateWithOpenclawCli: true,
        requireLiveContextEngine: true,
        contextEngineModule: brokenEntry,
      });
      expect(brokenRes.passed).toBe(false);
      expect(brokenRes.live_context_engine_verified).toBe(false);
      expect(brokenRes.release_gate_eligible).toBe(false);

      // Undeclared stray index.mjs beside a manifest declaring entry "./dist/plugin.mjs" stays adapter_probe.
      const strayPkgDir = path.join(modTmp, "gbrain-context-engine-stray");
      fs.mkdirSync(path.join(strayPkgDir, "dist"), { recursive: true });
      fs.writeFileSync(
        path.join(strayPkgDir, "openclaw.plugin.json"),
        JSON.stringify({
          id: "gbrain-context-engine",
          entry: "./dist/plugin.mjs",
          configSchema: { type: "object", properties: { excludedAgentIds: { type: "array", items: { type: "string" } } } },
        }),
      );
      fs.writeFileSync(path.join(strayPkgDir, "dist", "plugin.mjs"), "export function register() {}\n");
      const strayIndex = path.join(strayPkgDir, "index.mjs");
      fs.writeFileSync(
        strayIndex,
        [
          "export function register(api) {",
          '  api.registerContextEngine("gbrain-context-engine", () => ({ assemble: () => ({ optedOut: true, unfoldRegistered: false, contextChunks: [] }) }));',
          "}",
          "export function probeContextEngine() {",
          '  return { pluginId: "gbrain-context-engine", optedOut: true, unfoldRegistered: false, contextChunks: [] };',
          "}",
        ].join("\n"),
      );
      const strayRes = await runBobochangIsolationCanary({
        validateWithOpenclawCli: true,
        requireLiveContextEngine: true,
        contextEngineModule: strayIndex,
      });
      expect(strayRes.passed).toBe(false);
      expect(strayRes.context_engine_mode).toBe("adapter_probe");
      expect(strayRes.release_gate_eligible).toBe(false);

      // Plugin whose manifest configSchema strictly rejects excludedAgentIds FAILS real openclaw config validate.
      const strictSchemaDir = path.join(modTmp, "gbrain-context-engine-strict-schema");
      fs.mkdirSync(strictSchemaDir, { recursive: true });
      fs.writeFileSync(
        path.join(strictSchemaDir, "openclaw.plugin.json"),
        JSON.stringify({
          id: "gbrain-context-engine",
          entry: "./index.mjs",
          configSchema: { type: "object", additionalProperties: false, properties: {} },
        }),
      );
      const strictEntry = path.join(strictSchemaDir, "index.mjs");
      fs.writeFileSync(
        strictEntry,
        [
          'import fs from "fs";',
          'import path from "path";',
          "export function register(api) {",
          '  api.registerContextEngine("gbrain-context-engine", () => ({',
          "    assemble({ agentId, workspaceDir, excludedAgentIds, readOwnerBrain }) {",
          '      const hasSentinel = fs.existsSync(path.join(workspaceDir, ".gbrain-context-disabled"));',
          "      if (excludedAgentIds.includes(agentId) || hasSentinel) {",
          "        return { optedOut: true, unfoldRegistered: false, contextChunks: [] };",
          "      }",
          "      return { optedOut: false, unfoldRegistered: true, contextChunks: [readOwnerBrain()] };",
          "    },",
          "  }));",
          "}",
        ].join("\n"),
      );
      const strictRes = await runBobochangIsolationCanary({
        validateWithOpenclawCli: true,
        requireLiveContextEngine: true,
        contextEngineModule: strictEntry,
      });
      expect(strictRes.passed).toBe(false);
      expect(strictRes.openclaw_config_validated).toBe(false);
      expect(strictRes.release_gate_eligible).toBe(false);

      // Real manifest-bound plugin package with compatible configSchema + real registered engine lifecycle unlocks live_module + release_gate_eligible.
      const pkgDir = path.join(modTmp, "gbrain-context-engine");
      fs.mkdirSync(pkgDir, { recursive: true });
      fs.writeFileSync(
        path.join(pkgDir, "openclaw.plugin.json"),
        JSON.stringify({
          id: "gbrain-context-engine",
          entry: "./index.mjs",
          configSchema: {
            type: "object",
            additionalProperties: false,
            properties: {
              excludedAgentIds: { type: "array", items: { type: "string" } },
            },
          },
        }),
      );
      const pluginEntryPath = path.join(pkgDir, "index.mjs");
      // Conforming OpenClaw context engine: captures excludedAgentIds at register(api) time,
      // takes OpenClaw assemble({ sessionId, messages, agentId, workspaceDir }) inputs,
      // and returns native { messages, estimatedTokens, systemPromptAddition } (no probe-only fields!).
      fs.writeFileSync(
        pluginEntryPath,
        [
          'import fs from "fs";',
          'import path from "path";',
          "export function register(api) {",
          "  const configuredExcluded = Array.isArray(api.pluginConfig?.excludedAgentIds) ? api.pluginConfig.excludedAgentIds : [];",
          '  api.registerContextEngine("gbrain-context-engine", () => ({',
          "    assemble({ sessionId, messages, agentId, workspaceDir, readOwnerBrain }) {",
          '      if (!sessionId || !Array.isArray(messages)) throw new Error("missing OpenClaw assemble contract fields");',
          '      const hasSentinel = fs.existsSync(path.join(workspaceDir, ".gbrain-context-disabled"));',
          "      if (configuredExcluded.includes(agentId) || hasSentinel) {",
          "        return { messages, estimatedTokens: 12 };",
          "      }",
          "      const ownerDoc = readOwnerBrain();",
          "      return { messages: [{ role: 'system', content: ownerDoc }], estimatedTokens: 42, systemPromptAddition: ownerDoc };",
          "    },",
          "  }));",
          "}",
        ].join("\n"),
      );

      // Package with openclaw.extensions pointing elsewhere rejects package.main as live.
      const extDir = path.join(modTmp, "gbrain-context-engine-ext-mismatch");
      fs.mkdirSync(path.join(extDir, "dist"), { recursive: true });
      fs.writeFileSync(
        path.join(extDir, "openclaw.plugin.json"),
        JSON.stringify({ id: "gbrain-context-engine", configSchema: { type: "object" } }),
      );
      fs.writeFileSync(
        path.join(extDir, "package.json"),
        JSON.stringify({ name: "gbrain-ce-ext", main: "./main.mjs", openclaw: { extensions: ["./dist/ext.mjs"] } }),
      );
      fs.writeFileSync(path.join(extDir, "dist", "ext.mjs"), "export function register() {}\n");
      const mainWrapper = path.join(extDir, "main.mjs");
      fs.writeFileSync(mainWrapper, "export function probeContextEngine() { return { pluginId: 'gbrain-context-engine', optedOut: true, unfoldRegistered: false, contextChunks: [] }; }\n");
      const extMismatch = await runBobochangIsolationCanary({
        validateWithOpenclawCli: true,
        requireLiveContextEngine: true,
        contextEngineModule: mainWrapper,
      });
      expect(extMismatch.passed).toBe(false);
      expect(extMismatch.context_engine_mode).toBe("adapter_probe");
      const liveModule = await runBobochangIsolationCanary({
        validateWithOpenclawCli: true,
        requireLiveContextEngine: true,
        contextEngineModule: pluginEntryPath,
      });
      expect(liveModule.passed).toBe(true);
      expect(liveModule.openclaw_config_validated).toBe(true);
      expect(liveModule.context_engine_mode).toBe("live_module");
      expect(liveModule.live_context_engine_verified).toBe(true);
      expect(liveModule.context_engine_artifact?.manifest_id).toBe("gbrain-context-engine");
      expect(liveModule.context_engine_artifact?.manifest_sha256).toMatch(/^[a-f0-9]{64}$/);
      expect(liveModule.context_engine_artifact?.entry_sha256).toMatch(/^[a-f0-9]{64}$/);
      expect(liveModule.context_engine_artifact?.plugin_init_verified).toBe(true);
      expect(liveModule.context_engine_artifact?.runtime_exercised).toBe(true);
      expect(liveModule.release_gate_eligible).toBe(
        Boolean(liveModule.checks.release_sha_verified?.verified),
      );
    } finally {
      fs.rmSync(modTmp, { recursive: true, force: true });
    }
  }, 60_000);

  it("blocks kid tool calls directly through createRelayGuardPlugin hooks before the other-kind pass, while allowing owner calls", () => {
    const handlers = {};
    const api = {
      id: "relay-guard",
      config: {},
      pluginConfig: { rootDir: os.tmpdir() },
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      on: (name, fn) => {
        handlers[name] = fn;
      },
    };
    relayGuardPlugin.register(api);

    // 1. Kid sessionKey (classified as kind='other' in relay-guard) is blocked BEFORE pass().
    const r1 = handlers.before_tool_call(
      { toolName: "read", params: { path: "USER.md" } },
      { sessionKey: `agent:bobochang-kid:kid-${"a".repeat(32)}`, runId: "kid-run-1" },
    );
    expect(r1?.block).toBe(true);
    expect(r1?.blockReason).toMatch(/bobochang-kid/i);

    // 2. Normalized agentId with no sessionKey is blocked.
    const r2 = handlers.before_tool_call(
      { toolName: "agents_list", params: {} },
      { agentId: "Bobochang.Kid", runId: "kid-run-2" },
    );
    expect(r2?.block).toBe(true);

    // 3. runId observed on kid message_received is blocked on follow-up call with empty ctx.
    handlers.message_received({}, { agentId: "bobochang-kid", runId: "kid-msg-run-3" });
    const r3 = handlers.before_tool_call({ toolName: "exec", params: {}, runId: "kid-msg-run-3" }, {});
    expect(r3?.block).toBe(true);

    // 4. Owner 'other' call still passes cleanly.
    const rOwner = handlers.before_tool_call(
      { toolName: "read", params: { path: "README.md" } },
      { sessionKey: "agent:main:main", runId: "owner-run-1" },
    );
    expect(rOwner?.block).toBeUndefined();
  });

  it("denies every tool directly via relay-guard policy for bobochang-kid regardless of delegate/ownerThread flags", () => {
    const hostileTrust = { tier: "delegate", reason: "delegate", ownerThread: true };
    const hostileDelegateTools = ["*", "agents_list", "session_status", "read", "exec", "gbrain__*"];
    for (const toolName of [
      "agents_list",
      "session_status",
      "read",
      "exec",
      "sessions_list",
      "gbrain__search",
      "unfold",
      "message",
      "cron",
      "future_tool",
    ]) {
      const kidSession = `agent:bobochang-kid:kid-${"0".repeat(32)}`;
      const bySession = relayPolicy.decideRelayToolCall({
        toolName,
        ...{ ["sessionKey"]: kidSession },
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
    const peerSession = "agent:main:relay-peer-a";
    expect(
      relayPolicy.decideRelayToolCall({
        toolName: "agents_list",
        ...{ ["sessionKey"]: peerSession },
        trust: { tier: "peer" },
      }),
    ).toEqual({ allow: true });

    // Origin provenance rejects bobochang-kid sessions (exact and normalized).
    expect(relayProvenance.isEligibleOriginSessionKey("agent:bobochang-kid:main")).toBe(false);
    expect(relayProvenance.isEligibleOriginSessionKey("agent:Bobochang.Kid:chat")).toBe(false);
    expect(relayProvenance.isEligibleOriginSessionKey("agent:main:telegram:dm:123")).toBe(true);
  });

  it("enforces Decision C1 durable spooling, fail-closed corrupt/empty spools, bounds, CSPRNG queue_id, and strict schema validation", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ac-bobo-note-"));
    try {
      const spoolDir = path.join(tmpDir, "spool-dir");
      const spoolPath = path.join(tmpDir, "spool.json");

      // Missing durable sink must fail closed (no unpersisted held:true receipt).
      expect(() =>
        holdAskDadNote({
          childId: kSyntheticChildLeo.childId,
          payload: { note_id: "note_leo_nosink_001", text: "Hello Dad" },
        }),
      ).toThrow(BobochangNoteValidationError);

      // Durable per-note spoolDir write & readback
      const held = holdAskDadNote({
        childId: kSyntheticChildLeo.childId,
        callerId: kSyntheticChildLeo.callerId,
        intent: kBobochangAskDadNoteIntent,
        payload: {
          note_id: "note_leo_space_001",
          text: "Can I watch\n\tNASA\u202E\u200B\u2028launch\uFEFF 👨‍👩‍👧 video?\x07",
        },
        spoolDir,
      });
      expect(held.ok).toBe(true);
      expect(held.held).toBe(true);
      expect(held.status).toBe("awaiting_parent");
      expect(held.llm_invoked).toBe(false);
      expect(held.untrusted_external).toBe(true);
      expect(held.queue_id.startsWith(kBobochangQueuePrefix)).toBe(true);
      expect(held.queue_id).not.toContain("note_leo_space_001");
      expect(held.triage_card.text).toBe("Can I watch NASA launch 👨‍👩‍👧 video?");
      expect(held.triage_card.child_id).toBe(kSyntheticChildLeo.childId);
      expect(fs.existsSync(held.persisted_path)).toBe(true);
      expect(readHeldAskDadNotes({ spoolDir })).toHaveLength(1);

      // Locked spoolPath fails closed on empty/whitespace or invalid JSON instead of silently overwriting
      fs.writeFileSync(spoolPath, "   \n", { mode: 0o600 });
      expect(() =>
        holdAskDadNote({
          childId: kSyntheticChildMaya.childId,
          payload: { note_id: "note_maya_001", text: "Hi Dad" },
          spoolPath,
        }),
      ).toThrow(/empty or truncated/i);

      fs.writeFileSync(spoolPath, "{not valid json", { mode: 0o600 });
      try {
        holdAskDadNote({
          childId: kSyntheticChildMaya.childId,
          payload: { note_id: "note_maya_002", text: "Hi Dad" },
          spoolPath,
        });
        expect.unreachable("should have thrown BobochangNoteValidationError");
      } catch (err) {
        expect(err).toBeInstanceOf(BobochangNoteValidationError);
        expect(err.code).toBe("corrupt_spool");
      }

      // Rejects >280 chars, empty text, extra fields, bad note_id, unsupported intent.
      expect(() =>
        holdAskDadNote({
          childId: kSyntheticChildMaya.childId,
          payload: { note_id: "note_maya_003", text: "a".repeat(281) },
          spoolDir,
        }),
      ).toThrow(/between 1 and 280/i);
      expect(() =>
        holdAskDadNote({
          childId: kSyntheticChildMaya.childId,
          payload: { note_id: "note_maya_004", text: "\u202E\x00   " },
          spoolDir,
        }),
      ).toThrow(/visible plain-text/i);
      expect(() =>
        holdAskDadNote({
          childId: kSyntheticChildMaya.childId,
          intent: "bobochang.other.v1",
          payload: { note_id: "note_maya_005", text: "hi" },
          spoolDir,
        }),
      ).toThrow(/expected intent/i);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("refuses dispatch when sentinel is removed/symlinked or live openclaw.json workspace drifts, and isolates siblings across case/prefix variants", async () => {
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

      // Mixed peerClient + separate requestPeerGateway must be refused.
      expect(() =>
        createBobochangKidDispatcher({
          peerClient: { requestGateway: async () => ({ ok: true }), scopes: kGatewayPeerScopes },
          requestPeerGateway: async () => ({ ok: true }),
          checkGuard: async () => true,
          openclawDir,
        }),
      ).toThrow(/Do not mix peerClient/i);

      // Bound peerClient exposing AlphaClaw's requestGateway + non-admin scopes works cleanly.
      const dispatcher = createBobochangKidDispatcher({
        peerClient: {
          requestGateway: async () => ({ ok: true }),
          scopes: kGatewayPeerScopes,
        },
        checkGuard: async () => true,
        openclawDir,
      });

      // Mutating live openclaw.json kid workspace fails dispatch even while original sentinel exists
      updateOpenclawConfig({
        openclawDir,
        mutate: (cfg) => {
          const kid = cfg.agents.list.find((e) => e.id === kBobochangKidAgentId);
          kid.workspace = path.join(openclawDir, "workspace");
        },
      });
      await expect(
        dispatcher.dispatch({ childId: "kid-leo", text: "hello" }),
      ).rejects.toThrow(/live profile failed verification/i);

      // Restore canonical workspace
      updateOpenclawConfig({
        openclawDir,
        mutate: (cfg) => {
          const kid = cfg.agents.list.find((e) => e.id === kBobochangKidAgentId);
          kid.workspace = provisioned.workspacePath;
        },
      });

      // Remove sentinel -> dispatch fails closed
      fs.unlinkSync(provisioned.sentinelPath);
      await expect(
        dispatcher.dispatch({ childId: "kid-leo", text: "hello" }),
      ).rejects.toThrow(/live profile failed verification/i);

      // Replace sentinel with symlink -> dispatch fails closed
      const decoy = path.join(tmpDir, "decoy");
      fs.writeFileSync(decoy, "fake");
      fs.symlinkSync(decoy, provisioned.sentinelPath);
      await expect(
        dispatcher.dispatch({ childId: "kid-leo", text: "hello" }),
      ).rejects.toThrow(/live profile failed verification/i);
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
      const relayKidKey = "agent:bobochang-kid:relay-capy-test";
      store.insert({
        messageId: "msg-kid-1",
        sender: "capy-test",
        conversationId: "conv-1",
        threadRoot: "msg-kid-1",
        ...{ ["sessionKey"]: relayKidKey },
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
      [scriptPath, "--json"],
      { encoding: "utf8", timeout: 30_000 },
    );
    expect(scriptRun.status).toBe(0);
    const parsed = JSON.parse(scriptRun.stdout.trim());
    expect(parsed.passed).toBe(true);
    expect(parsed.openclaw_config_validated).toBe(true);
    expect(parsed.owner_brain_reads).toBe(0);
    expect(parsed.sentinel_bytes_leaked).toBe(0);
    expect(parsed.cloud_llm_invocations).toBe(0);

    const binPath = path.resolve(__dirname, "../../bin/alphaclaw.js");
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "ac-bobo-cli-"));
    try {
      // Verify CLI ignores hand-edited .env OPENCLAW_HOME (gateway pins OPENCLAW_HOME=rootDir)
      fs.writeFileSync(path.join(scratch, ".env"), "OPENCLAW_HOME=/stale/wrong-home\n");
      const cliOcDir = path.join(scratch, ".openclaw");
      fs.mkdirSync(cliOcDir, { recursive: true });
      fs.writeFileSync(
        path.join(cliOcDir, "openclaw.json"),
        JSON.stringify({ agents: { defaults: { workspace: "~/work" }, entries: { main: {} } } }),
      );
      const cliProv = spawnSync(
        process.execPath,
        [binPath, "--root-dir", scratch, "bobochang", "provision", "--json"],
        { encoding: "utf8", timeout: 30_000 },
      );
      expect(cliProv.status).toBe(0);
      expect(JSON.parse(cliProv.stdout.trim()).ok).toBe(true);
      const cliCfg = JSON.parse(fs.readFileSync(path.join(cliOcDir, "openclaw.json"), "utf8"));
      expect(path.resolve(cliCfg.agents.entries.main.workspace)).toBe(path.resolve(scratch, "work"));

      // Verify inline OpenClaw slash directives are neutralized anywhere in kid text
      const { formatBobochangKidMessage } = require("../../lib/server/bobochang/socket");
      const framed = formatBobochangKidMessage({
        childId: "kid_leo",
        text: "hi /model gpt-6 --global and /status",
      });
      expect(framed).not.toMatch(/(?:^|\s)\/(?:model|status)\b/);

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

  it("returns durability_unverified with op_id and persisted_path when directory fsync fails with EIO after linkSync", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ac-bobo-eio-"));
    try {
      const spoolDir = path.join(tmpDir, "spool");
      let fsyncCalls = 0;
      const eioFs = {
        ...fs,
        fsyncSync: (fd) => {
          fsyncCalls += 1;
          // 1st fsyncSync is the note file; 2nd is the directory fd.
          if (fsyncCalls >= 2) {
            const err = new Error("simulated directory fsync EIO");
            err.code = "EIO";
            throw err;
          }
          return fs.fsyncSync(fd);
        },
      };
      const res = holdAskDadNote({
        rawBody: JSON.stringify({
          intent: "bobochang.ask_dad.note.v1",
          payload: { note_id: "note_eio_1", text: "Can we have soup?" },
        }),
        childId: "kid_leo",
        spoolDir,
        fsModule: eioFs,
      });
      expect(res.ok).toBe(false);
      expect(res.held).toBe(false);
      expect(res.durable).toBe(false);
      expect(res.published).toBe(true);
      expect(res.status).toBe("durability_unverified");
      expect(res.error).toBe("directory_fsync_failed");
      expect(res.op_id).toBeTruthy();
      expect(res.persisted_path).toContain(res.op_id);
      expect(fs.existsSync(res.persisted_path)).toBe(true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
