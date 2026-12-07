const fs = require("fs");
const os = require("os");
const path = require("path");
const {
  kBobochangKidAgentId,
  kGbrainContextDisabledSentinel,
  kGbrainContextEnginePluginId,
  provisionBobochangKidProfile,
  inspectBobochangKidProfile,
} = require("../../lib/server/bobochang");
const {
  updateOpenclawConfig,
  readOpenclawConfigForWrite,
} = require("../../lib/server/openclaw-config");
const {
  applyRelayGuardEntry,
  resolveDesiredRelayGuardEntry,
  kRelayGuardPluginId,
} = require("../../lib/server/relay/guard-entry");
const { createAgentsService } = require("../../lib/server/agents/service");
const {
  isDeniedBrowseMutationPath,
  isProtectedBrowseRootDir,
} = require("../../lib/server/routes/browse/path-utils");
const { resolveTier, listOps } = require("../../lib/server/admin-manifest");

describe("bobochang-kid non-owner profile & provisioning", () => {
  let tmpDir;
  let rootDir;
  let openclawDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ac-bobo-profile-"));
    rootDir = path.join(tmpDir, "root");
    openclawDir = path.join(rootDir, ".openclaw");
    fs.mkdirSync(openclawDir, { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("provisions bobochang-kid cleanly from an empty config without making it sole/default", () => {
    const result = provisionBobochangKidProfile({ openclawDir, rootDir });
    expect(result.ok).toBe(true);
    expect(result.agentId).toBe(kBobochangKidAgentId);
    expect(result.ownerAgentId).toBe("main");
    expect(result.allowedTools).toEqual([]);
    expect(result.relayGuardConfigured).toBe(true);

    const rawOnDisk = JSON.parse(
      fs.readFileSync(path.join(openclawDir, "openclaw.json"), "utf8"),
    );
    expect(rawOnDisk.agents.ownership).toBe("explicit");
    expect(rawOnDisk.agents.defaults.systemAgent.agentId).toBe("main");
    expect(rawOnDisk.agents.list).toBeUndefined();
    expect(rawOnDisk.agents.entries.main.default).toBeUndefined();
    expect(rawOnDisk.agents.entries[kBobochangKidAgentId].default).toBeUndefined();
    expect(rawOnDisk.agents.entries[kBobochangKidAgentId].contextInjection).toBe("never");
    expect(rawOnDisk.agents.entries[kBobochangKidAgentId].skills).toEqual([]);
    expect(rawOnDisk.agents.entries[kBobochangKidAgentId].subagents).toEqual({
      allowAgents: [],
    });
    expect(rawOnDisk.agents.entries[kBobochangKidAgentId].tools).toEqual({
      profile: "minimal",
      allow: [],
      deny: ["*"],
      elevated: { enabled: false },
      agentToAgent: { send: [] },
      codeMode: { enabled: false },
    });
    expect(rawOnDisk.plugins.entries[kRelayGuardPluginId].enabled).toBe(true);

    // Sentinel present and workspace contains zero owner bootstrap files.
    expect(fs.existsSync(result.sentinelPath)).toBe(true);
    expect(fs.readdirSync(result.workspacePath)).toEqual([
      kGbrainContextDisabledSentinel,
    ]);

    const status = inspectBobochangKidProfile({ openclawDir });
    expect(status.ok).toBe(true);
    expect(status.errors).toEqual([]);
  });

  it("preserves existing sole agent workspace (GST-2471) and merges gbrain-context-engine excludedAgentIds", () => {
    const ownerWorkspace = path.join(openclawDir, "workspace");
    fs.mkdirSync(ownerWorkspace, { recursive: true });
    fs.writeFileSync(
      path.join(ownerWorkspace, "USER.md"),
      "# Synthetic owner profile\n",
    );

    updateOpenclawConfig({
      openclawDir,
      mutate: (cfg) => {
        cfg.agents = {
          defaults: { workspace: ownerWorkspace },
          list: [{ id: "main" }],
        };
        cfg.plugins = {
          slots: { contextEngine: kGbrainContextEnginePluginId },
          entries: {
            [kGbrainContextEnginePluginId]: {
              enabled: true,
              config: { excludedAgentIds: ["existing-sandbox"] },
            },
          },
        };
      },
    });

    const result = provisionBobochangKidProfile({ openclawDir, rootDir });
    expect(result.ok).toBe(true);
    expect(result.gbrainContextEngineUpdated).toBe(true);

    const cfg = readOpenclawConfigForWrite({ openclawDir });
    const main = cfg.agents.list.find((entry) => entry.id === "main");
    expect(path.resolve(main.workspace)).toBe(path.resolve(ownerWorkspace));
    expect(cfg.agents.defaults.systemAgent.agentId).toBe("main");
    expect(
      cfg.plugins.entries[kGbrainContextEnginePluginId].config.excludedAgentIds,
    ).toEqual(["existing-sandbox", kBobochangKidAgentId]);

    // Idempotent second provision keeps identical state and does not duplicate excludedAgentIds.
    const second = provisionBobochangKidProfile({ openclawDir, rootDir });
    expect(second.ok).toBe(true);
    const cfg2 = readOpenclawConfigForWrite({ openclawDir });
    expect(
      cfg2.plugins.entries[kGbrainContextEnginePluginId].config.excludedAgentIds,
    ).toEqual(["existing-sandbox", kBobochangKidAgentId]);
  });

  it("refuses provisioning when workspace-bobochang-kid is dirty or symlinked", () => {
    const ws = path.join(openclawDir, "workspace-bobochang-kid");
    fs.mkdirSync(ws, { recursive: true });
    fs.writeFileSync(path.join(ws, "USER.md"), "leaked owner file");
    expect(() => provisionBobochangKidProfile({ openclawDir, rootDir })).toThrow(
      /owner bootstrap file/i,
    );
    fs.rmSync(ws, { recursive: true, force: true });

    const ownerWs = path.join(openclawDir, "workspace");
    fs.mkdirSync(ownerWs, { recursive: true });
    fs.symlinkSync(ownerWs, ws);
    expect(() => provisionBobochangKidProfile({ openclawDir, rootDir })).toThrow(
      /symlink/i,
    );
  });

  it("refuses provisioning when another agent id normalizes to bobochang-kid", () => {
    updateOpenclawConfig({
      openclawDir,
      mutate: (cfg) => {
        cfg.agents = {
          list: [{ id: "main", default: true }, { id: "Bobochang.Kid" }],
        };
      },
    });
    expect(() => provisionBobochangKidProfile({ openclawDir, rootDir })).toThrow(
      /normalizes to "bobochang-kid"/i,
    );
  });

  it("keeps relay-guard enabled under ALPHACLAW_RELAY=off when bobochang-kid is configured", () => {
    provisionBobochangKidProfile({ openclawDir, rootDir });
    const cfg = readOpenclawConfigForWrite({ openclawDir });
    const desired = resolveDesiredRelayGuardEntry({
      env: { ALPHACLAW_RELAY: "off" },
      rootDir,
    });
    expect(desired).toBeNull();

    applyRelayGuardEntry(cfg, desired, { log: () => {}, rootDir });
    expect(cfg.plugins.entries[kRelayGuardPluginId].enabled).toBe(true);
    expect(cfg.plugins.entries[kRelayGuardPluginId].config.rootDir).toBe(rootDir);
    expect(cfg.plugins.entries[kRelayGuardPluginId].config.delegateAgents).toBeUndefined();
    expect(cfg.plugins.entries[kRelayGuardPluginId].config.delegateTools).toBeUndefined();
  });

  it("blocks generic /api/agents mutations, bindings, default promotion, and /api/browse mutations on bobochang-kid", async () => {
    provisionBobochangKidProfile({ openclawDir, rootDir });
    const svc = createAgentsService({ OPENCLAW_DIR: openclawDir });

    expect(() => svc.createAgent({ id: kBobochangKidAgentId })).toThrow(
      /managed isolation profile/i,
    );
    await expect(
      svc.updateAgent(kBobochangKidAgentId, { tools: { profile: "full" } }),
    ).rejects.toThrow(/locked non-owner isolation profile/i);
    expect(() => svc.setDefaultAgent(kBobochangKidAgentId)).toThrow(
      /cannot be set as the default agent/i,
    );
    expect(() =>
      svc.addBinding(kBobochangKidAgentId, { channel: "telegram" }),
    ).toThrow(/cannot receive channel bindings/i);

    const ops = listOps();
    const byId = (id) => ops.find((op) => op.id === id);
    expect(
      resolveTier(byId("agents.create"), { body: { id: "bobochang-kid" } }),
    ).toBe("denied");
    expect(
      resolveTier(byId("agents.create"), { body: { id: "Bobochang.Kid" } }),
    ).toBe("denied");
    expect(
      resolveTier(byId("agents.update"), { params: { id: "bobochang-kid" } }),
    ).toBe("denied");
    expect(
      resolveTier(byId("agents.set-default"), { params: { id: "bobochang-kid" } }),
    ).toBe("denied");
    expect(
      resolveTier(byId("agents.binding-add"), { params: { id: "bobochang-kid" } }),
    ).toBe("denied");
    // Unrelated agent keeps its normal tier.
    expect(
      resolveTier(byId("agents.update"), { params: { id: "helper-bot" } }),
    ).toBe("write");

    expect(isProtectedBrowseRootDir("workspace-bobochang-kid")).toBe(true);
    expect(isDeniedBrowseMutationPath("workspace-bobochang-kid")).toBe(true);
    expect(isDeniedBrowseMutationPath("workspace-bobochang-kid/AGENTS.md")).toBe(true);
    expect(
      isDeniedBrowseMutationPath("workspace-bobochang-kid/.gbrain-context-disabled"),
    ).toBe(true);
    expect(isDeniedBrowseMutationPath("any-dir/.gbrain-context-disabled")).toBe(true);
  });
});
