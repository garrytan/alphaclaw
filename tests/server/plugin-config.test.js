const {
  kMemoryCorePluginId,
  ensurePluginsShell,
  ensureMemoryCoreAllowed,
  ensurePluginAllowed,
  removePluginFromAllowlist,
} = require("../../lib/server/plugin-config");
const { applySecretDropCommandEntry } = require("../../lib/server/secret-drop/command-entry");
const { applyAgentrunReporterEntry } = require("../../lib/server/agentrun-reporter/config");
const { applyGoogleWorkspaceEntry } = require("../../lib/server/google-workspace-entry");
const { applyRelayGuardEntry } = require("../../lib/server/relay/guard-entry");
const {
  reconcileManagedPluginConfig,
  reconcileEnabledChannelPlugins,
  kUsageTrackerPluginPath,
} = require("../../lib/server/usage-tracker-config");
const {
  ensurePluginAllowed: ensureChannelPluginAllowed,
} = require("../../lib/server/agents/shared");

describe("server/plugin-config", () => {
  it("ensurePluginsShell initializes load.paths and entries without creating plugins.allow", () => {
    const cfg = {};
    ensurePluginsShell(cfg);
    expect(cfg.plugins).toEqual({
      load: { paths: [] },
      entries: {},
    });
    expect("allow" in cfg.plugins).toBe(false);
  });

  it("ensurePluginsShell preserves an existing plugins.allow array untouched", () => {
    const withEntries = { plugins: { allow: ["telegram"] } };
    ensurePluginsShell(withEntries);
    expect(withEntries.plugins.allow).toEqual(["telegram"]);

    const withEmpty = { plugins: { allow: [] } };
    ensurePluginsShell(withEmpty);
    expect(withEmpty.plugins.allow).toEqual([]);
  });

  it("ensurePluginAllowed leaves plugins.allow absent when absent", () => {
    const cfg = {};
    expect(ensurePluginAllowed({ cfg, pluginKey: "usage-tracker" })).toBe(false);
    expect(cfg).toEqual({});

    const withPluginsObj = { plugins: { entries: {} } };
    expect(ensurePluginAllowed({ cfg: withPluginsObj, pluginKey: "usage-tracker" })).toBe(false);
    expect(withPluginsObj.plugins.allow).toBeUndefined();
  });

  it("ensurePluginAllowed leaves an explicit empty or whitespace-only plugins.allow open", () => {
    const empty = { plugins: { allow: [] } };
    expect(ensurePluginAllowed({ cfg: empty, pluginKey: "usage-tracker" })).toBe(false);
    expect(empty.plugins.allow).toEqual([]);

    const blankOnly = { plugins: { allow: ["   "] } };
    expect(ensurePluginAllowed({ cfg: blankOnly, pluginKey: "usage-tracker" })).toBe(false);
    expect(blankOnly.plugins.allow).toEqual(["   "]);
  });

  it("ensurePluginAllowed appends pluginKey and memory-core when plugins.allow is already non-empty", () => {
    const cfg = { plugins: { allow: ["telegram"] } };
    expect(ensurePluginAllowed({ cfg, pluginKey: "usage-tracker" })).toBe(true);
    expect(cfg.plugins.allow).toEqual(["telegram", "usage-tracker", kMemoryCorePluginId]);

    expect(ensurePluginAllowed({ cfg, pluginKey: "usage-tracker" })).toBe(false);
    expect(cfg.plugins.allow).toEqual(["telegram", "usage-tracker", kMemoryCorePluginId]);
  });

  it("ensurePluginAllowed deduplicates case-insensitively and ignores trimmed matches", () => {
    const cfg = { plugins: { allow: [" Usage-Tracker ", "Memory-Core"] } };
    expect(ensurePluginAllowed({ cfg, pluginKey: "usage-tracker" })).toBe(false);
    expect(cfg.plugins.allow).toEqual([" Usage-Tracker ", "Memory-Core"]);
  });

  it("ensureMemoryCoreAllowed only appends to a non-empty allowlist", () => {
    const absent = { plugins: { entries: {} } };
    expect(ensureMemoryCoreAllowed(absent)).toBe(false);
    expect(absent.plugins.allow).toBeUndefined();

    const empty = { plugins: { allow: [] } };
    expect(ensureMemoryCoreAllowed(empty)).toBe(false);
    expect(empty.plugins.allow).toEqual([]);

    const populated = { plugins: { allow: ["telegram"] } };
    expect(ensureMemoryCoreAllowed(populated)).toBe(true);
    expect(populated.plugins.allow).toEqual(["telegram", kMemoryCorePluginId]);
    expect(ensureMemoryCoreAllowed(populated)).toBe(false);
  });

  it("reconcileManagedPluginConfig keeps plugins.allow absent when absent and appends when non-empty", () => {
    const openCfg = { channels: { telegram: { enabled: true } } };
    expect(reconcileManagedPluginConfig(openCfg)).toBe(true);
    expect(openCfg.plugins.allow).toBeUndefined();
    expect(openCfg.plugins.load.paths).toContain(kUsageTrackerPluginPath);
    expect(openCfg.plugins.entries["usage-tracker"]).toEqual({
      enabled: true,
      hooks: { allowConversationAccess: true },
    });
    expect(openCfg.plugins.entries.telegram).toEqual({ enabled: true });
    expect(reconcileManagedPluginConfig(openCfg)).toBe(false);

    const allowlistedCfg = {
      channels: { telegram: { enabled: true } },
      plugins: { allow: ["discord"] },
    };
    expect(reconcileManagedPluginConfig(allowlistedCfg)).toBe(true);
    expect(allowlistedCfg.plugins.allow).toEqual([
      "discord",
      "usage-tracker",
      kMemoryCorePluginId,
      "telegram",
    ]);
    expect(reconcileManagedPluginConfig(allowlistedCfg)).toBe(false);
  });

  it("reconcileEnabledChannelPlugins handles absent plugins.allow without throwing", () => {
    const cfg = { channels: { telegram: { enabled: true } } };
    expect(reconcileEnabledChannelPlugins(cfg)).toBe(true);
    expect(cfg.plugins.allow).toBeUndefined();
    expect(cfg.plugins.entries.telegram).toEqual({ enabled: true });
    expect(reconcileEnabledChannelPlugins(cfg)).toBe(false);
  });

  it("agents/shared ensurePluginAllowed shares plugin-config allowlist semantics without creating load paths", () => {
    const openCfg = {};
    ensureChannelPluginAllowed({ cfg: openCfg, pluginKey: "telegram" });
    expect(openCfg.plugins).toEqual({
      entries: { telegram: { enabled: true } },
    });

    const emptyAllow = { plugins: { allow: [] } };
    ensureChannelPluginAllowed({ cfg: emptyAllow, pluginKey: "telegram" });
    expect(emptyAllow.plugins).toEqual({
      allow: [],
      entries: { telegram: { enabled: true } },
    });

    const restricted = { plugins: { allow: ["discord"] } };
    ensureChannelPluginAllowed({ cfg: restricted, pluginKey: "telegram" });
    expect(restricted.plugins).toEqual({
      allow: ["discord", "telegram", kMemoryCorePluginId],
      entries: { telegram: { enabled: true } },
    });
  });

  it("removePluginFromAllowlist removes entries case-insensitively and deletes empty allowlists", () => {
    expect(removePluginFromAllowlist({ cfg: {}, pluginKey: "secret-drop" })).toBe(false);

    const mixed = { plugins: { allow: [" Secret-Drop ", "usage-tracker"] } };
    expect(removePluginFromAllowlist({ cfg: mixed, pluginKey: "secret-drop" })).toBe(true);
    expect(mixed.plugins.allow).toEqual(["usage-tracker"]);

    const sole = { plugins: { allow: ["Relay-Guard", "   "] } };
    expect(removePluginFromAllowlist({ cfg: sole, pluginKey: "relay-guard" })).toBe(true);
    expect(sole.plugins.allow).toBeUndefined();

    const included = { plugins: { allow: [{ $include: "./allow.json5" }, "relay-guard"] } };
    expect(removePluginFromAllowlist({ cfg: included, pluginKey: "relay-guard" })).toBe(true);
    expect(included.plugins.allow).toEqual([{ $include: "./allow.json5" }]);

    const untouched = { plugins: { allow: ["telegram"] } };
    expect(removePluginFromAllowlist({ cfg: untouched, pluginKey: "secret-drop" })).toBe(false);
    expect(untouched.plugins.allow).toEqual(["telegram"]);
  });

  it("reconcileManagedPluginConfig deletes empty or whitespace-only plugins.allow arrays", () => {
    const emptyCfg = { plugins: { allow: [] } };
    expect(reconcileManagedPluginConfig(emptyCfg)).toBe(true);
    expect(emptyCfg.plugins.allow).toBeUndefined();

    const whitespaceCfg = { plugins: { allow: ["  ", ""] } };
    expect(reconcileManagedPluginConfig(whitespaceCfg)).toBe(true);
    expect(whitespaceCfg.plugins.allow).toBeUndefined();

    const includedCfg = { plugins: { allow: [{ $include: "./allow.json5" }] } };
    reconcileManagedPluginConfig(includedCfg);
    expect(includedCfg.plugins.allow).toEqual([{ $include: "./allow.json5" }]);
  });

  it("managed plugin disable paths never leave an empty plugins.allow array behind", () => {
    const quiet = { log: () => {} };

    const secretCfg = {
      plugins: {
        allow: ["Secret-Drop"],
        load: { paths: ["/pkg/plugin/secret-drop"] },
        entries: { "secret-drop": { enabled: true, config: { _alphaclawManaged: "secret-drop" } } },
      },
    };
    expect(applySecretDropCommandEntry(secretCfg, null, quiet)).toEqual({ changed: true, conflict: false });
    expect(secretCfg.plugins.allow).toBeUndefined();

    const agentrunCfg = {
      plugins: {
        allow: ["AGENTRUN-REPORTER"],
        load: { paths: ["/pkg/plugin/agentrun-reporter"] },
        entries: { "agentrun-reporter": { enabled: true, config: { _alphaclawManaged: "agentrun-reporter" } } },
      },
    };
    expect(applyAgentrunReporterEntry(agentrunCfg, { enabled: false, rootDir: "/data" }, quiet)).toEqual({ changed: true, conflict: false });
    expect(agentrunCfg.plugins.allow).toBeUndefined();

    const gwsCfg = {
      plugins: {
        allow: [" Google-Workspace "],
        load: { paths: ["/pkg/plugin/google-workspace"] },
        entries: { "google-workspace": { enabled: true, config: { _alphaclawManaged: "google-workspace" } } },
      },
    };
    expect(applyGoogleWorkspaceEntry(gwsCfg, null, quiet)).toEqual({ changed: true, conflict: false });
    expect(gwsCfg.plugins.allow).toBeUndefined();

    const relayCfg = {
      plugins: {
        allow: ["Relay-Guard"],
        load: { paths: ["/pkg/plugin/relay-guard"] },
        entries: { "relay-guard": { enabled: true, config: { _alphaclawManaged: "relay" } } },
      },
    };
    expect(applyRelayGuardEntry(relayCfg, null, quiet)).toEqual({ changed: true, conflict: false });
    expect(relayCfg.plugins.allow).toBeUndefined();
  });
});
