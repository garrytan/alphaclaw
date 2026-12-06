const {
  kMemoryCorePluginId,
  ensurePluginsShell,
  ensureMemoryCoreAllowed,
  ensurePluginAllowed,
} = require("../../lib/server/plugin-config");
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
});
