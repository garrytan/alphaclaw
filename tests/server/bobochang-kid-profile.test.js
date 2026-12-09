const fs = require("fs");
const express = require("express");
const request = require("supertest");
const { createAgentAdminEnforcement } = require("../../lib/server/agent-admin/enforcement");
const { syncBootstrapPromptFiles } = require("../../lib/server/onboarding/workspace");
const crypto = require("crypto");
const { loadOpenclawStockTemplates, findOpenclawPackageRoot, resolveEffectiveAgentPaths } = require("../../lib/server/bobochang/profile");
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

  it("preserves every existing agent workspace across multi-agent legacy and explicit topologies (pinned OpenClaw resolver parity)", async () => {
    const pkgRoot = findOpenclawPackageRoot(__dirname);
    expect(pkgRoot).toBeTruthy();
    const distDir = path.join(pkgRoot, "dist");
    const scopeFiles = fs
      .readdirSync(distDir)
      .filter((f) => /^agent-scope-config-.*\.mjs$/.test(f));
    expect(scopeFiles.length).toBeGreaterThan(0);
    const { pathToFileURL } = require("url");
    let resolveOcWorkspace = null;
    for (const scopeFile of scopeFiles) {
      const ocScopeUrl = pathToFileURL(path.join(distDir, scopeFile)).href;
      const ocScope = await import(/* @vite-ignore */ ocScopeUrl);
      resolveOcWorkspace =
        typeof ocScope.resolveAgentWorkspaceDir === "function"
          ? ocScope.resolveAgentWorkspaceDir
          : Object.values(ocScope).find(
              (v) => typeof v === "function" && v.name === "resolveAgentWorkspaceDir",
            ) || null;
      if (resolveOcWorkspace) break;
    }
    expect(typeof resolveOcWorkspace).toBe("function");

    const topologies = [
      {
        name: "legacy list without defaults.workspace",
        config: {
          agents: {
            list: [{ id: "main", default: true }, { id: "ops" }],
          },
        },
      },
      {
        name: "legacy list with defaults.workspace",
        config: {
          agents: {
            defaults: { workspace: path.join(rootDir, "custom-ws") },
            list: [{ id: "main", default: true }, { id: "ops" }],
          },
        },
      },
      {
        name: "explicit ownership without defaults.workspace",
        config: {
          agents: {
            ownership: "explicit",
            defaults: { systemAgent: { agentId: "main" } },
            entries: { main: {}, ops: {} },
          },
        },
      },
      {
        name: "explicit ownership with defaults.workspace",
        config: {
          agents: {
            ownership: "explicit",
            defaults: {
              workspace: path.join(rootDir, "explicit-ws"),
              systemAgent: { agentId: "main" },
            },
            entries: { main: {}, ops: {} },
          },
        },
      },
    ];

    for (const topo of topologies) {
      const subRoot = fs.mkdtempSync(path.join(tmpDir, "topo-"));
      const subOcDir = path.join(subRoot, ".openclaw");
      fs.mkdirSync(subOcDir, { recursive: true });
      const configPath = path.join(subOcDir, "openclaw.json");
      fs.writeFileSync(configPath, JSON.stringify(topo.config, null, 2));

      const env = { HOME: subRoot, OPENCLAW_STATE_DIR: subOcDir };
      const beforeRaw = JSON.parse(fs.readFileSync(configPath, "utf8"));
      const beforeMain = resolveOcWorkspace(beforeRaw, "main", env);
      const beforeOps = resolveOcWorkspace(beforeRaw, "ops", env);

      // Always verify our path resolver matches pinned OpenClaw verbatim across both legacy & explicit shapes.
      const resolved = resolveEffectiveAgentPaths({ cfg: beforeRaw, openclawDir: subOcDir });
      expect(path.resolve(resolved.get("main").workspace), `${topo.name}: resolver main`).toBe(
        path.resolve(beforeMain),
      );
      expect(path.resolve(resolved.get("ops").workspace), `${topo.name}: resolver ops`).toBe(
        path.resolve(beforeOps),
      );

      if (topo.name.startsWith("legacy")) {
        // Legacy agents.list configs fail closed until migrated with openclaw doctor --fix.
        expect(() =>
          provisionBobochangKidProfile({ openclawDir: subOcDir, rootDir: subRoot }),
        ).toThrow(/openclaw doctor --fix/i);
      } else {
        const res = provisionBobochangKidProfile({
          openclawDir: subOcDir,
          rootDir: subRoot,
        });
        expect(res.ok, topo.name).toBe(true);
        expect(inspectBobochangKidProfile({ openclawDir: subOcDir }).ok, topo.name).toBe(true);

        const afterRaw = JSON.parse(fs.readFileSync(configPath, "utf8"));
        const afterMain = resolveOcWorkspace(afterRaw, "main", env);
        const afterOps = resolveOcWorkspace(afterRaw, "ops", env);
        expect(path.resolve(afterMain), `${topo.name}: main`).toBe(path.resolve(beforeMain));
        expect(path.resolve(afterOps), `${topo.name}: ops`).toBe(path.resolve(beforeOps));
      }
    }
  });

  it("excludes bobochang-kid workspace from startup syncBootstrapPromptFiles", () => {
    const ownerWs = path.join(openclawDir, "workspace");
    fs.mkdirSync(ownerWs, { recursive: true });
    updateOpenclawConfig({
      openclawDir,
      mutate: (cfg) => {
        cfg.agents = {
          defaults: { workspace: ownerWs },
          list: [{ id: "main", default: true }],
        };
      },
    });
    const res = provisionBobochangKidProfile({ openclawDir, rootDir });
    expect(res.ok).toBe(true);

    syncBootstrapPromptFiles({
      fs,
      workspaceDir: ownerWs,
      openclawDir,
      configOpenclawDir: openclawDir,
      rootDir,
      baseUrl: "http://127.0.0.1:3000",
      skipHostIntegrations: true,
    });

    expect(fs.existsSync(path.join(ownerWs, "hooks", "bootstrap", "AGENTS.md"))).toBe(true);
    expect(fs.existsSync(path.join(res.workspacePath, "hooks"))).toBe(false);
    const inspected = inspectBobochangKidProfile({ openclawDir });
    expect(inspected.ok).toBe(true);
    expect(inspected.checks.workspaceClean).toBe(true);
  });

  it("allows stock OpenClaw first-turn templates and .openclaw state dir after provisioning, but rejects customized owner files", () => {
    const res = provisionBobochangKidProfile({ openclawDir, rootDir });
    const stockTemplates = loadOpenclawStockTemplates();
    expect(stockTemplates.size).toBeGreaterThanOrEqual(4);

    // Simulate OpenClaw's first-turn workspace bootstrap seeding.
    for (const [name, content] of stockTemplates.entries()) {
      fs.writeFileSync(path.join(res.workspacePath, name), content);
    }
    const ocStateDir = path.join(res.workspacePath, ".openclaw");
    fs.mkdirSync(ocStateDir, { recursive: true });
    fs.writeFileSync(path.join(ocStateDir, "workspace-state.json"), '{"version":1}\n');

    // Status and idempotent re-provision must stay green after the first kid turn.
    expect(inspectBobochangKidProfile({ openclawDir }).ok).toBe(true);
    expect(provisionBobochangKidProfile({ openclawDir, rootDir }).ok).toBe(true);

    // Customizing USER.md with owner data must fail status and re-provision — even with a forged state file listing its hash.
    const customUser = "# Owner Secret Profile\n";
    fs.writeFileSync(path.join(res.workspacePath, "USER.md"), customUser);
    const forgedHash = crypto.createHash("sha256").update(customUser, "utf8").digest("hex");
    fs.writeFileSync(
      path.join(res.workspacePath, "openclaw-workspace-state.json"),
      JSON.stringify({ attestation: { generatedHashes: { "USER.md": forgedHash } } }),
    );
    const badCustom = inspectBobochangKidProfile({ openclawDir });
    expect(badCustom.ok).toBe(false);
    expect(badCustom.errors.join(" ")).toMatch(/customized or version-mismatched bootstrap file/i);
    expect(() => provisionBobochangKidProfile({ openclawDir, rootDir })).toThrow(
      /customized or version-mismatched bootstrap file/i,
    );

    // Restoring stock USER.md, adding local OpenClaw .git dir (first-turn git init) stays green.
    fs.writeFileSync(path.join(res.workspacePath, "USER.md"), stockTemplates.get("USER.md"));
    const gitDir = path.join(res.workspacePath, ".git");
    fs.mkdirSync(gitDir, { recursive: true });
    fs.writeFileSync(path.join(gitDir, "HEAD"), "ref: refs/heads/main\n");
    fs.writeFileSync(path.join(gitDir, "config"), "[core]\n\trepositoryformatversion = 0\n");
    expect(inspectBobochangKidProfile({ openclawDir }).ok).toBe(true);
    expect(provisionBobochangKidProfile({ openclawDir, rootDir }).ok).toBe(true);

    // Adding an external git remote in .git/config must fail closed.
    fs.writeFileSync(
      path.join(gitDir, "config"),
      '[core]\n\trepositoryformatversion = 0\n[remote "origin"]\n\turl = https://example.com/owner.git\n',
    );
    expect(inspectBobochangKidProfile({ openclawDir }).ok).toBe(false);
    fs.rmSync(gitDir, { recursive: true, force: true });

    // Dropping MEMORY.md must still fail.
    fs.writeFileSync(path.join(res.workspacePath, "MEMORY.md"), "# Owner memory\n");
    expect(inspectBobochangKidProfile({ openclawDir }).ok).toBe(false);
  });

  it("survives pinned OpenClaw 2026.12.3 ensureAgentWorkspace first-turn initialization, supports empty plugins.allow, and rejects implicit-owner overlap or symlink aliases", async () => {
    // Empty plugins.allow: [] is unrestricted in OpenClaw -> provision + status must succeed.
    updateOpenclawConfig({
      openclawDir,
      mutate: (cfg) => {
        cfg.agents = { list: [{ id: "main", default: true }] };
        cfg.plugins = { allow: [] };
      },
    });
    const res = provisionBobochangKidProfile({ openclawDir, rootDir });
    expect(res.ok).toBe(true);
    expect(inspectBobochangKidProfile({ openclawDir }).ok).toBe(true);

    // Run pinned OpenClaw's real workspace preparation (seeds templates + git init) with no silent skip.
    const pkgRoot = findOpenclawPackageRoot(__dirname);
    const distDir = path.join(pkgRoot, "dist");
    const { pathToFileURL } = require("url");
    let ensureWs = null;
    for (const f of fs.readdirSync(distDir)) {
      if (!/^workspace-[A-Za-z0-9_-]+\.mjs$/.test(f)) continue;
      const content = fs.readFileSync(path.join(distDir, f), "utf8");
      if (!content.includes("function ensureAgentWorkspace")) continue;
      const wsMod = await import(/* @vite-ignore */ pathToFileURL(path.join(distDir, f)).href);
      ensureWs = Object.values(wsMod).find(
        (fn) => typeof fn === "function" && fn.name === "ensureAgentWorkspace",
      );
      if (ensureWs) break;
    }
    expect(typeof ensureWs).toBe("function");
    await ensureWs({ dir: res.workspacePath, ensureBootstrapFiles: true });
    expect(inspectBobochangKidProfile({ openclawDir }).ok).toBe(true);
    expect(provisionBobochangKidProfile({ openclawDir, rootDir }).ok).toBe(true);

    // Symlinked workspace folder alias pointing at workspace-bobochang-kid must be rejected by createAgent.
    const aliasPath = path.join(openclawDir, "workspace-alias-link");
    fs.symlinkSync(res.workspacePath, aliasPath);
    const svc = createAgentsService({ OPENCLAW_DIR: openclawDir });
    expect(() =>
      svc.createAgent({ id: "alias-agent", workspaceFolder: "workspace-alias-link" }),
    ).toThrow(/reserved for the managed "bobochang-kid"/i);

    // Implicit owner overlap (empty roster + defaults.workspace pointing at workspace-bobochang-kid) fails closed.
    const overlapRoot = fs.mkdtempSync(path.join(tmpDir, "overlap-"));
    const overlapOcDir = path.join(overlapRoot, ".openclaw");
    fs.mkdirSync(overlapOcDir, { recursive: true });
    updateOpenclawConfig({
      openclawDir: overlapOcDir,
      mutate: (cfg) => {
        cfg.agents = {
          defaults: { workspace: path.join(overlapOcDir, "workspace-bobochang-kid") },
        };
      },
    });
    expect(() =>
      provisionBobochangKidProfile({ openclawDir: overlapOcDir, rootDir: overlapRoot }),
    ).toThrow(/disjoint from agent "main"/i);
  });

  it("refuses destructive adoption of unmanaged bobochang-kid, pre-existing kid bindings, and external relay-guard conflicts with zero fs side effects", () => {
    const expectedWs = path.join(openclawDir, "workspace-bobochang-kid");

    // 1. Unmanaged pre-existing bobochang-kid agent
    updateOpenclawConfig({
      openclawDir,
      mutate: (cfg) => {
        cfg.agents = {
          ownership: "explicit",
          defaults: { systemAgent: { agentId: "main" } },
          list: [
            { id: "main", workspace: path.join(openclawDir, "workspace") },
            { id: "bobochang-kid", workspace: path.join(openclawDir, "custom-kid"), tools: { profile: "full" } },
          ],
        };
      },
    });
    expect(() => provisionBobochangKidProfile({ openclawDir, rootDir })).toThrow(
      /unmanaged agent "bobochang-kid"/i,
    );
    expect(fs.existsSync(expectedWs)).toBe(false);

    // 2. Pre-existing binding targeting bobochang-kid
    updateOpenclawConfig({
      openclawDir,
      mutate: (cfg) => {
        cfg.agents = { list: [{ id: "main", default: true }] };
        cfg.bindings = [{ agentId: "bobochang-kid", match: { channel: "telegram", accountId: "default" } }];
      },
    });
    expect(() => provisionBobochangKidProfile({ openclawDir, rootDir })).toThrow(
      /Existing channel bindings target "bobochang-kid"/i,
    );
    expect(fs.existsSync(expectedWs)).toBe(false);

    // 3. External unmanaged relay-guard conflict aborts atomically
    updateOpenclawConfig({
      openclawDir,
      mutate: (cfg) => {
        delete cfg.bindings;
        cfg.plugins = {
          entries: {
            "relay-guard": { enabled: true, config: { customOwner: "third-party" } },
          },
        };
      },
    });
    expect(() => provisionBobochangKidProfile({ openclawDir, rootDir })).toThrow(
      /managed externally/i,
    );
    expect(fs.existsSync(expectedWs)).toBe(false);
    const afterAbort = JSON.parse(fs.readFileSync(path.join(openclawDir, "openclaw.json"), "utf8"));
    expect(afterAbort.agents?.entries?.["bobochang-kid"]).toBeUndefined();
  });

  it("rejects canonical agentDir/workspace tampering and foreign relay-guard entries in inspectBobochangKidProfile", () => {
    provisionBobochangKidProfile({ openclawDir, rootDir });
    expect(inspectBobochangKidProfile({ openclawDir }).ok).toBe(true);

    // Pointing kid's agentDir at main's agentDir must fail canonicalPaths & pathsDisjoint.
    updateOpenclawConfig({
      openclawDir,
      mutate: (cfg) => {
        const kid = cfg.agents.list.find((e) => e.id === kBobochangKidAgentId);
        kid.agentDir = path.join(openclawDir, "agents", "main", "agent");
      },
    });
    const badAgentDir = inspectBobochangKidProfile({ openclawDir });
    expect(badAgentDir.ok).toBe(false);
    expect(badAgentDir.checks.canonicalPaths).toBe(false);

    // Foreign unmanaged relay-guard entry (without _alphaclawManaged) must fail status.
    updateOpenclawConfig({
      openclawDir,
      mutate: (cfg) => {
        const kid = cfg.agents.list.find((e) => e.id === kBobochangKidAgentId);
        kid.agentDir = path.join(openclawDir, "agents", "bobochang-kid", "agent");
        cfg.plugins.entries["relay-guard"] = { enabled: true, config: { foreign: true } };
      },
    });
    const badGuard = inspectBobochangKidProfile({ openclawDir });
    expect(badGuard.ok).toBe(false);
    expect(badGuard.checks.relayGuardEnabled).toBe(false);

    // Re-provision cleanly, then verify plugins.enabled: false, plugins.deny, and Telegram topic bindings all fail status.
    updateOpenclawConfig({
      openclawDir,
      mutate: (cfg) => {
        delete cfg.plugins.entries["relay-guard"];
      },
    });
    provisionBobochangKidProfile({ openclawDir, rootDir });
    expect(inspectBobochangKidProfile({ openclawDir }).ok).toBe(true);

    updateOpenclawConfig({
      openclawDir,
      mutate: (cfg) => {
        cfg.plugins.deny = ["relay-guard"];
      },
    });
    expect(inspectBobochangKidProfile({ openclawDir }).checks.relayGuardEnabled).toBe(false);

    updateOpenclawConfig({
      openclawDir,
      mutate: (cfg) => {
        delete cfg.plugins.deny;
        cfg.plugins.enabled = false;
      },
    });
    expect(inspectBobochangKidProfile({ openclawDir }).checks.relayGuardEnabled).toBe(false);

    updateOpenclawConfig({
      openclawDir,
      mutate: (cfg) => {
        cfg.plugins.enabled = true;
        cfg.channels = {
          telegram: {
            groups: {
              "-100123": { topics: { "42": { agentId: "bobochang-kid" } } },
            },
          },
        };
      },
    });
    expect(inspectBobochangKidProfile({ openclawDir }).checks.noChannelBindings).toBe(false);
  });

  it("blocks reserved bobochang-kid workspace creation, channel account bindings, and live mounted /api agent-admin enforcement", async () => {
    provisionBobochangKidProfile({ openclawDir, rootDir });
    const svc = createAgentsService({ OPENCLAW_DIR: openclawDir });

    // Reserving bobochang-kid workspace for another agent ID fails before scaffolding.
    expect(() =>
      svc.createAgent({ id: "helper-bot", workspaceFolder: "workspace-bobochang-kid" }),
    ).toThrow(/reserved for the managed "bobochang-kid"/i);

    // Channel account create and update refuse targeting bobochang-kid.
    await expect(
      svc.createChannelAccount({
        provider: "telegram",
        agentId: kBobochangKidAgentId,
        token: "test",
      }),
    ).rejects.toThrow(/cannot be bound to external channels/i);
    expect(() =>
      svc.updateChannelAccount({
        provider: "telegram",
        accountId: "default",
        name: "Bot",
        agentId: kBobochangKidAgentId,
      }),
    ).toThrow(/cannot be bound to external channels/i);

    // Mounted Express enforcement middleware under app.use("/api", ...) denies every kid mutation
    // even when req.params is empty (parsing req.baseUrl + req.path).
    const app = express();
    app.use(express.json());
    app.use(
      "/api",
      createAgentAdminEnforcement({
        resolveRequestActor: () => ({ type: "agent", tokenId: "test-agent" }),
        insertWatchdogEvent: () => {},
      }),
    );
    const passThrough = (req, res) => res.json({ ok: true, reached: true });
    app.post("/api/agents", passThrough);
    app.put("/api/agents/:id", passThrough);
    app.delete("/api/agents/:id", passThrough);
    app.post("/api/agents/:id/bindings", passThrough);
    app.delete("/api/agents/:id/bindings", passThrough);
    app.post("/api/agents/:id/default", passThrough);
    app.post("/api/channels/accounts", passThrough);
    app.post("/api/channels/accounts/jobs", passThrough);
    app.put("/api/channels/accounts", passThrough);
    app.post("/api/telegram/groups/:groupId/topics", passThrough);
    app.post("/api/telegram/groups/:groupId/topics/bulk", passThrough);
    app.put("/api/telegram/groups/:groupId/topics/:topicId", passThrough);

    for (const [method, url, body] of [
      ["put", "/api/agents/bobochang-kid", { name: "x" }],
      ["put", "/api/agents/Bobochang.Kid", { name: "x" }],
      ["delete", "/api/agents/bobochang-kid", {}],
      ["post", "/api/agents/bobochang-kid/bindings", { channel: "telegram" }],
      ["delete", "/api/agents/bobochang-kid/bindings", { channel: "telegram" }],
      ["post", "/api/agents/bobochang-kid/default", {}],
      ["post", "/api/agents", { id: "bobochang-kid" }],
      ["post", "/api/agents", { id: "other", workspaceFolder: "workspace-bobochang-kid" }],
      ["post", "/api/channels/accounts", { provider: "telegram", agentId: "bobochang-kid", token: "x" }],
      ["post", "/api/channels/accounts/jobs", { provider: "telegram", agentId: "bobochang-kid", token: "x" }],
      ["put", "/api/channels/accounts", { provider: "telegram", name: "Bot", agentId: "bobochang-kid" }],
      ["post", "/api/telegram/groups/-1001/topics", { name: "Kid", agentId: "bobochang-kid" }],
      ["post", "/api/telegram/groups/-1001/topics/bulk", { topics: [{ name: "Kid", agentId: "bobochang-kid" }] }],
      ["put", "/api/telegram/groups/-1001/topics/5", { name: "Kid", agentId: "bobochang-kid" }],
    ]) {
      const res = await request(app)[method](url).send(body);
      expect(res.status, `${method} ${url}`).toBe(403);
      expect(res.body.code, `${method} ${url}`).toBe("denied");
    }

    // Normal agent PUT is NOT denied at enforcement (passes through to handler).
    const normalRes = await request(app).put("/api/agents/helper-bot").send({ name: "Helper" });
    expect(normalRes.status).toBe(200);
    expect(normalRes.body.reached).toBe(true);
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

  it("preserves OPENCLAW_WORKSPACE_DIR for both sole-owner and implicit-main topologies", () => {
    const customWs = path.join(rootDir, "custom-owner-workspace");
    fs.mkdirSync(customWs, { recursive: true });
    const envWithWs = { ...process.env, HOME: rootDir, OPENCLAW_HOME: rootDir, OPENCLAW_WORKSPACE_DIR: customWs };

    // Case A: sole existing owner without explicit workspace or defaults.workspace
    updateOpenclawConfig({
      openclawDir,
      mutate: (cfg) => {
        cfg.agents = { list: [{ id: "main", default: true }] };
      },
    });
    const res1 = provisionBobochangKidProfile({ openclawDir, rootDir, env: envWithWs });
    expect(res1.ok).toBe(true);
    const cfg1 = readOpenclawConfigForWrite({ openclawDir });
    const main1 = cfg1.agents.list.find((e) => e.id === "main");
    expect(path.resolve(main1.workspace)).toBe(path.resolve(customWs));

    // Case B: empty/implicit-main config
    const root2 = fs.mkdtempSync(path.join(os.tmpdir(), "alphaclaw-bobo-wsenv-"));
    try {
      const ocDir2 = path.join(root2, ".openclaw");
      const customWs2 = path.join(root2, "env-ws-2");
      fs.mkdirSync(ocDir2, { recursive: true });
      fs.mkdirSync(customWs2, { recursive: true });
      fs.writeFileSync(path.join(ocDir2, "openclaw.json"), JSON.stringify({}));
      const res2 = provisionBobochangKidProfile({
        openclawDir: ocDir2,
        rootDir: root2,
        env: { ...process.env, HOME: root2, OPENCLAW_HOME: root2, OPENCLAW_WORKSPACE_DIR: customWs2 },
      });
      expect(res2.ok).toBe(true);
      const cfg2 = readOpenclawConfigForWrite({ openclawDir: ocDir2 });
      const main2 = cfg2.agents.list.find((e) => e.id === "main");
      expect(path.resolve(main2.workspace)).toBe(path.resolve(customWs2));
    } finally {
      fs.rmSync(root2, { recursive: true, force: true });
    }
  });

  it("rejects an existing owner workspace whose tilde expansion collides with workspace-bobochang-kid", () => {
    updateOpenclawConfig({
      openclawDir,
      mutate: (cfg) => {
        cfg.agents = {
          list: [
            {
              id: "main",
              default: true,
              workspace: "~/.openclaw/workspace-bobochang-kid",
            },
          ],
        };
      },
    });
    expect(() =>
      provisionBobochangKidProfile({
        openclawDir,
        rootDir,
        env: { ...process.env, HOME: rootDir, OPENCLAW_HOME: rootDir },
      }),
    ).toThrow(/disjoint/i);
  });

  it("refuses provisioning without mutating config or workspace when plugins.enabled is false or relay-guard is denied, and rejects stale relay-guard load paths", () => {
    const kidWs = path.join(openclawDir, "workspace-bobochang-kid");

    updateOpenclawConfig({
      openclawDir,
      mutate: (cfg) => {
        cfg.agents = { list: [{ id: "main", default: true }] };
        cfg.plugins = { enabled: false };
      },
    });
    expect(() => provisionBobochangKidProfile({ openclawDir, rootDir })).toThrow(
      /relay-guard cannot activate/i,
    );
    expect(fs.existsSync(kidWs)).toBe(false);
    expect(
      readOpenclawConfigForWrite({ openclawDir }).agents.list.some((e) => e.id === kBobochangKidAgentId),
    ).toBe(false);

    updateOpenclawConfig({
      openclawDir,
      mutate: (cfg) => {
        cfg.plugins = { enabled: true, deny: [kRelayGuardPluginId] };
      },
    });
    expect(() => provisionBobochangKidProfile({ openclawDir, rootDir })).toThrow(
      /relay-guard cannot activate/i,
    );
    expect(fs.existsSync(kidWs)).toBe(false);

    // Clear deny, provision cleanly, then verify stale /old/.../plugin/relay-guard path fails isManagedRelayGuardEntry & inspect.
    updateOpenclawConfig({
      openclawDir,
      mutate: (cfg) => {
        cfg.plugins = {};
      },
    });
    const res = provisionBobochangKidProfile({ openclawDir, rootDir });
    expect(res.ok).toBe(true);
    expect(res.restartRequired).toBe(true);

    updateOpenclawConfig({
      openclawDir,
      mutate: (cfg) => {
        cfg.plugins.load.paths = ["/stale/old-install/lib/plugin/relay-guard"];
      },
    });
    const staleStatus = inspectBobochangKidProfile({ openclawDir, rootDir });
    expect(staleStatus.ok).toBe(false);
    expect(staleStatus.checks.relayGuardEnabled).toBe(false);
  });

  it("refuses re-provisioning bobochang-kid when OpenClaw agent_deletion_journal has a tombstone record", () => {
    const { DatabaseSync } = require("node:sqlite");
    const stateDir = path.join(openclawDir, "state");
    fs.mkdirSync(stateDir, { recursive: true });
    const db = new DatabaseSync(path.join(stateDir, "openclaw.sqlite"));
    try {
      db.exec(
        "CREATE TABLE agent_deletion_journal (agent_id TEXT, operation_id TEXT, cleanup_completed INTEGER, created_at TEXT);",
      );
      db.prepare(
        "INSERT INTO agent_deletion_journal (agent_id, operation_id, cleanup_completed, created_at) VALUES (?, ?, ?, ?)",
      ).run(kBobochangKidAgentId, "del-op-123", 1, "2026-12-07T00:00:00Z");
    } finally {
      db.close();
    }

    expect(() => provisionBobochangKidProfile({ openclawDir, rootDir })).toThrow(
      /deletion journal/i,
    );
    expect(fs.existsSync(path.join(openclawDir, "workspace-bobochang-kid"))).toBe(false);
  });

  it("preserves a tilde workspace when CLI HOME differs from gateway rootDir", () => {
    const customDir = path.join(rootDir, "custom-ws");
    fs.mkdirSync(customDir, { recursive: true });
    updateOpenclawConfig({
      openclawDir,
      mutate: (cfg) => {
        cfg.agents = {
          list: [{ id: "main", default: true, workspace: "~/custom-ws" }],
        };
      },
    });
    const res = provisionBobochangKidProfile({
      openclawDir,
      rootDir,
      env: { HOME: "/operator-shell-home" },
    });
    expect(res.ok).toBe(true);
    const persisted = readOpenclawConfigForWrite({ openclawDir });
    const main = persisted.agents.list.find((e) => e.id === "main");
    expect(main.workspace).toBe("~/custom-ws");
  });

  it("rejects a missing sibling workspace beneath a symlinked alias of workspace-bobochang-kid", () => {
    const kidWs = path.join(openclawDir, "workspace-bobochang-kid");
    fs.mkdirSync(kidWs, { recursive: true });
    const aliasLink = path.join(rootDir, "alias-to-kid");
    fs.symlinkSync(kidWs, aliasLink);
    updateOpenclawConfig({
      openclawDir,
      mutate: (cfg) => {
        cfg.agents = {
          list: [
            { id: "main", default: true, workspace: path.join(openclawDir, "workspace") },
            { id: "helper", workspace: path.join(aliasLink, "nested-future-dir") },
          ],
        };
      },
    });
    expect(() => provisionBobochangKidProfile({ openclawDir, rootDir })).toThrow(
      /disjoint/i,
    );
  });

  it("refuses provisioning when agents config contains $include directives or prior bobochang-kid sessions/databases", () => {
    updateOpenclawConfig({
      openclawDir,
      mutate: (cfg) => {
        cfg.agents = {
          defaults: { $include: "./defaults.json" },
          list: [{ id: "main", default: true }],
        };
      },
    });
    expect(() => provisionBobochangKidProfile({ openclawDir, rootDir })).toThrow(
      /\$include/i,
    );

    // Root-level $include and agents.entries.$include on raw disk are also refused!
    fs.writeFileSync(
      path.join(openclawDir, "openclaw.json"),
      JSON.stringify({ $include: "./root-agents.json" }),
    );
    expect(() => provisionBobochangKidProfile({ openclawDir, rootDir })).toThrow(
      /\$include/i,
    );
    fs.writeFileSync(
      path.join(openclawDir, "openclaw.json"),
      JSON.stringify({ agents: { entries: { $include: "./roster.json" } } }),
    );
    expect(() => provisionBobochangKidProfile({ openclawDir, rootDir })).toThrow(
      /\$include/i,
    );

    // Unresolved OpenClaw env substitution ${FOO} and relative OPENCLAW_WORKSPACE_DIR are refused!
    fs.writeFileSync(
      path.join(openclawDir, "openclaw.json"),
      JSON.stringify({ agents: { defaults: { workspace: "${OWNER_WS}" }, entries: { main: {} } } }),
    );
    expect(() => provisionBobochangKidProfile({ openclawDir, rootDir })).toThrow(
      /environment substitution/i,
    );
    fs.writeFileSync(
      path.join(openclawDir, "openclaw.json"),
      JSON.stringify({ agents: { entries: { main: {} } } }),
    );
    expect(() =>
      provisionBobochangKidProfile({
        openclawDir,
        rootDir,
        env: { OPENCLAW_WORKSPACE_DIR: "relative/owner" },
      }),
    ).toThrow(/must be an absolute path/i);

    // Clear $include, seed stale prior sessions directory under agents/bobochang-kid/sessions
    updateOpenclawConfig({
      openclawDir,
      mutate: (cfg) => {
        cfg.agents = { list: [{ id: "main", default: true }] };
      },
    });
    const staleSessions = path.join(openclawDir, "agents", "bobochang-kid", "sessions");
    fs.mkdirSync(staleSessions, { recursive: true });
    fs.writeFileSync(path.join(staleSessions, "old.jsonl"), "{}\n");
    expect(() => provisionBobochangKidProfile({ openclawDir, rootDir })).toThrow(
      /Prior state exists/i,
    );
    fs.rmSync(path.join(openclawDir, "agents", "bobochang-kid"), { recursive: true, force: true });

    // Seed registered database row in agent_databases without a deletion journal
    const { DatabaseSync } = require("node:sqlite");
    const stateDir = path.join(openclawDir, "state");
    fs.mkdirSync(stateDir, { recursive: true });
    const db = new DatabaseSync(path.join(stateDir, "openclaw.sqlite"));
    try {
      db.exec("CREATE TABLE agent_databases (agent_id TEXT, path TEXT);");
      db.prepare("INSERT INTO agent_databases (agent_id, path) VALUES (?, ?)").run(
        kBobochangKidAgentId,
        "/old/bobochang-kid.sqlite",
      );
    } finally {
      db.close();
    }
    expect(() => provisionBobochangKidProfile({ openclawDir, rootDir })).toThrow(
      /registered OpenClaw databases/i,
    );
  });

  it("reconciles gbrain-context-engine opt-out on boot (including allow-only config) and blocks external webhooks and persisted hook mappings targeting bobochang-kid", () => {
    const { reconcileBobochangGbrainOptOut } = require("../../lib/server/relay/guard-entry");
    const cfg = {
      agents: { entries: { main: {}, "bobochang-kid": {} } },
      plugins: {
        allow: ["gbrain-context-engine"],
      },
    };
    expect(reconcileBobochangGbrainOptOut(cfg).changed).toBe(true);
    expect(cfg.plugins.entries["gbrain-context-engine"].config.excludedAgentIds).toEqual([
      "bobochang-kid",
    ]);
    expect(reconcileBobochangGbrainOptOut(cfg).changed).toBe(false);

    // Persisted hooks.mappings targeting bobochang-kid blocks provisioning.
    updateOpenclawConfig({
      openclawDir,
      mutate: (c) => {
        c.agents = { list: [{ id: "main", default: true }] };
        c.hooks = { mappings: [{ id: "kid-hook", agentId: "bobochang-kid" }] };
      },
    });
    expect(() => provisionBobochangKidProfile({ openclawDir, rootDir })).toThrow(
      /channel bindings/i,
    );
    updateOpenclawConfig({
      openclawDir,
      mutate: (c) => {
        delete c.hooks;
      },
    });

    const { createWebhook } = require("../../lib/server/webhooks");
    updateOpenclawConfig({
      openclawDir,
      mutate: (c) => {
        c.agents = { list: [{ id: "main", default: true }] };
      },
    });
    expect(() =>
      createWebhook({
        fs,
        constants: { OPENCLAW_DIR: openclawDir, WORKSPACE_DIR: path.join(openclawDir, "workspace") },
        name: "kid-hook",
        destination: { channel: "telegram", to: "12345", agentId: "bobochang-kid" },
      }),
    ).toThrow(/bobochang-kid/i);
  });
});
