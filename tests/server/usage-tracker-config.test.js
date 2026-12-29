const fs = require("fs");
const os = require("os");
const path = require("path");

const {
  ensureUsageTrackerPluginConfig,
  ensureUsageTrackerPluginEntry,
  pruneStaleUsageTrackerPaths,
  reconcileDiscordGroupPolicy,
  reconcileEnabledChannelPlugins,
  reconcileManagedPluginConfig,
  kDefaultDiscordGroupPolicy,
  kUsageTrackerPluginPath,
} = require("../../lib/server/usage-tracker-config");

const createTempOpenclawDir = () =>
  fs.mkdtempSync(path.join(os.tmpdir(), "alphaclaw-usage-tracker-test-"));

describe("server/usage-tracker-config", () => {
  it("adds conversation access while preserving supported hook policy", () => {
    const cfg = {
      plugins: {
        allow: ["memory-core"],
        load: { paths: [] },
        entries: {
          "usage-tracker": {
            enabled: false,
            hooks: {
              allowPromptInjection: false,
            },
          },
        },
      },
    };

    const changed = ensureUsageTrackerPluginEntry(cfg);

    expect(changed).toBe(true);
    expect(cfg.plugins.allow).toEqual(["memory-core", "usage-tracker"]);
    expect(cfg.plugins.load.paths).toContain(kUsageTrackerPluginPath);
    expect(cfg.plugins.entries["usage-tracker"]).toEqual({
      enabled: true,
      hooks: {
        allowPromptInjection: false,
        allowConversationAccess: true,
      },
    });
  });

  it("keeps the owner's other hook settings, including those OpenClaw's Doctor renamed", () => {
    const hooks = { allowPromptModification: false, allowModelRequest: true, timeoutMs: 4000, timeouts: { llm_output: 9000 } };
    const cfg = { plugins: { entries: { "usage-tracker": { enabled: true, hooks } } } };

    ensureUsageTrackerPluginEntry(cfg);

    expect(cfg.plugins.entries["usage-tracker"].hooks).toEqual({ ...hooks, allowConversationAccess: true });
    expect(ensureUsageTrackerPluginEntry(cfg)).toBe(false);
  });

  it("forces conversation access policy when an older alphaclaw config has it missing or false", () => {
    const cfg = {
      plugins: {
        allow: ["usage-tracker"],
        load: { paths: [kUsageTrackerPluginPath] },
        entries: {
          "usage-tracker": {
            enabled: true,
            hooks: {
              allowPromptInjection: false,
              allowConversationAccess: false,
            },
          },
        },
      },
    };

    const changed = ensureUsageTrackerPluginEntry(cfg);

    expect(changed).toBe(true);
    expect(cfg.plugins.entries["usage-tracker"].hooks).toEqual({
      allowPromptInjection: false,
      allowConversationAccess: true,
    });
  });

  it("repairs existing openclaw configs on boot for older alphaclaw installs", () => {
    const openclawDir = createTempOpenclawDir();
    const configPath = path.join(openclawDir, "openclaw.json");
    fs.writeFileSync(
      configPath,
      JSON.stringify(
        {
          plugins: {
            allow: ["usage-tracker"],
            load: { paths: [kUsageTrackerPluginPath] },
            entries: {
              "usage-tracker": { enabled: true },
            },
          },
        },
        null,
        2,
      ),
      "utf8",
    );

    const changed = ensureUsageTrackerPluginConfig({ fsModule: fs, openclawDir });

    expect(changed).toBe(true);
    const next = JSON.parse(fs.readFileSync(configPath, "utf8"));
    expect(next.plugins.entries["usage-tracker"].hooks).toEqual({
      allowConversationAccess: true,
    });
  });

  it("prunes a usage-tracker path left by a previous install location", () => {
    const cfg = {
      plugins: {
        allow: [],
        load: {
          paths: [
            "/app/node_modules/@chrysb/alphaclaw/lib/plugin/usage-tracker",
            kUsageTrackerPluginPath,
            "/app/node_modules/some-other-plugin",
          ],
        },
        entries: {},
      },
    };

    const changed = pruneStaleUsageTrackerPaths(cfg);

    expect(changed).toBe(true);
    expect(cfg.plugins.load.paths).toEqual([
      kUsageTrackerPluginPath,
      "/app/node_modules/some-other-plugin",
    ]);
  });

  it("re-adds the usage-tracker path if a plugin uninstall sweep removed it (OpenClaw 2026.8)", () => {
    // OpenClaw 2026.8 removes the exact recorded install paths from
    // plugins.load.paths when a plugin is uninstalled. AlphaClaw's own bare-file
    // plugin path must survive that: the boot reconcile re-adds it.
    const cfg = {
      plugins: {
        allow: ["usage-tracker"],
        load: { paths: ["/app/node_modules/some-other-plugin"] }, // our path swept away
        entries: { "usage-tracker": { enabled: true } },
      },
    };

    const changed = reconcileManagedPluginConfig(cfg);

    expect(changed).toBe(true);
    expect(cfg.plugins.load.paths).toContain(kUsageTrackerPluginPath);
    // Unrelated paths are preserved.
    expect(cfg.plugins.load.paths).toContain("/app/node_modules/some-other-plugin");
  });

  it("migrates a stale @chrysb usage-tracker path to the canonical path on boot", () => {
    const openclawDir = createTempOpenclawDir();
    const configPath = path.join(openclawDir, "openclaw.json");
    fs.writeFileSync(
      configPath,
      JSON.stringify(
        {
          plugins: {
            allow: ["usage-tracker"],
            load: {
              paths: [
                "/app/node_modules/@chrysb/alphaclaw/lib/plugin/usage-tracker",
              ],
            },
            entries: { "usage-tracker": { enabled: true } },
          },
        },
        null,
        2,
      ),
      "utf8",
    );

    const changed = ensureUsageTrackerPluginConfig({ fsModule: fs, openclawDir });

    expect(changed).toBe(true);
    const next = JSON.parse(fs.readFileSync(configPath, "utf8"));
    expect(next.plugins.load.paths).toEqual([kUsageTrackerPluginPath]);
  });

  it("persists the Telegram streaming migration during boot reconciliation", () => {
    const openclawDir = createTempOpenclawDir();
    const configPath = path.join(openclawDir, "openclaw.json");
    fs.writeFileSync(
      configPath,
      JSON.stringify({ channels: { telegram: { streaming: true } } }),
      "utf8",
    );

    expect(ensureUsageTrackerPluginConfig({ fsModule: fs, openclawDir })).toBe(true);

    const next = JSON.parse(fs.readFileSync(configPath, "utf8"));
    expect(next.channels.telegram.streaming).toEqual({ mode: "partial" });
  });

  it("repairs a missing Codex plugin allowlist entry during boot", () => {
    const openclawDir = createTempOpenclawDir();
    const configPath = path.join(openclawDir, "openclaw.json");
    fs.writeFileSync(
      configPath,
      JSON.stringify({
        agents: {
          defaults: {
            model: { primary: "openai/gpt-5.6-sol" },
            models: { "openai/gpt-5.6-sol": {} },
          },
        },
        plugins: { allow: ["telegram"], entries: {} },
      }),
      "utf8",
    );

    expect(ensureUsageTrackerPluginConfig({ fsModule: fs, openclawDir })).toBe(true);

    const next = JSON.parse(fs.readFileSync(configPath, "utf8"));
    expect(next.plugins.allow).toEqual(["telegram", "usage-tracker", "memory-core", "codex"]);
    expect(next.plugins.entries.codex).toEqual({ enabled: true });
  });

  it("keeps prune a no-op when only the canonical path is present", () => {
    const cfg = {
      plugins: {
        allow: [],
        load: { paths: [kUsageTrackerPluginPath] },
        entries: {},
      },
    };

    expect(pruneStaleUsageTrackerPaths(cfg)).toBe(false);
    expect(cfg.plugins.load.paths).toEqual([kUsageTrackerPluginPath]);
  });

  describe("reconcileDiscordGroupPolicy", () => {
    it("ignores missing or disabled discord channel configs", () => {
      expect(reconcileDiscordGroupPolicy({})).toBe(false);
      expect(
        reconcileDiscordGroupPolicy({ channels: { discord: "bad" } }),
      ).toBe(false);
      expect(
        reconcileDiscordGroupPolicy({
          channels: { discord: { enabled: false, groupPolicy: "allowlist" } },
        }),
      ).toBe(false);
    });

    it("keeps allowlist policy when a guild allowlist exists", () => {
      const cfg = {
        channels: {
          discord: {
            enabled: true,
            groupPolicy: "allowlist",
            guilds: { "123": {} },
          },
        },
      };
      expect(reconcileDiscordGroupPolicy(cfg)).toBe(false);
      expect(cfg.channels.discord.groupPolicy).toBe("allowlist");
    });

    it("keeps non-allowlist policies untouched", () => {
      const cfg = {
        channels: { discord: { enabled: true, groupPolicy: "open" } },
      };
      expect(reconcileDiscordGroupPolicy(cfg)).toBe(false);
      expect(cfg.channels.discord.groupPolicy).toBe("open");
    });

    it("downgrades allowlist policy without a guild allowlist to disabled", () => {
      const cfg = {
        channels: {
          discord: { enabled: true, groupPolicy: "allowlist", guilds: {} },
        },
      };
      expect(reconcileDiscordGroupPolicy(cfg)).toBe(true);
      expect(cfg.channels.discord.groupPolicy).toBe(kDefaultDiscordGroupPolicy);
    });
  });

  describe("reconcileEnabledChannelPlugins", () => {
    it("allows and enables plugins for enabled channels only", () => {
      const cfg = {
        channels: {
          telegram: { enabled: true },
          discord: { enabled: false },
          slack: "not-an-object",
          whatsapp: { enabled: true },
        },
        plugins: {
          allow: ["telegram"],
          load: { paths: [] },
          entries: { telegram: { enabled: false } },
        },
      };

      expect(reconcileEnabledChannelPlugins(cfg)).toBe(true);
      expect(cfg.plugins.allow).toEqual(["telegram", "memory-core", "whatsapp"]);
      expect(cfg.plugins.entries.telegram).toEqual({ enabled: true });
      expect(cfg.plugins.entries.whatsapp).toEqual({ enabled: true });
      expect(cfg.plugins.entries.discord).toBeUndefined();
      expect(cfg.plugins.entries.slack).toBeUndefined();

      // A second pass finds nothing left to change.
      expect(reconcileEnabledChannelPlugins(cfg)).toBe(false);
    });
  });

  it("reconciles channel plugins and discord policy in the managed pass", () => {
    const cfg = {
      channels: {
        telegram: { enabled: true },
        discord: { enabled: true, groupPolicy: "allowlist" },
      },
      plugins: { allow: [], load: { paths: [] }, entries: {} },
    };

    expect(reconcileManagedPluginConfig(cfg)).toBe(true);
    expect(cfg.plugins.allow).toBeUndefined();
    expect(cfg.plugins.load.paths).toContain(kUsageTrackerPluginPath);
    expect(cfg.plugins.entries["usage-tracker"]).toEqual({
      enabled: true,
      hooks: { allowConversationAccess: true },
    });
    expect(cfg.plugins.entries.telegram).toEqual({ enabled: true });
    expect(cfg.plugins.entries.discord).toEqual({ enabled: true });
    expect(cfg.channels.discord.groupPolicy).toBe(kDefaultDiscordGroupPolicy);
  });

  it("returns false without rewriting an already reconciled config", () => {
    const openclawDir = createTempOpenclawDir();
    const configPath = path.join(openclawDir, "openclaw.json");
    const reconciled = {
      plugins: {
        allow: ["usage-tracker", "memory-core"],
        load: { paths: [kUsageTrackerPluginPath] },
        entries: {
          "usage-tracker": {
            enabled: true,
            hooks: { allowConversationAccess: true },
          },
        },
      },
    };
    fs.writeFileSync(configPath, JSON.stringify(reconciled, null, 2), "utf8");
    const before = fs.readFileSync(configPath, "utf8");

    expect(ensureUsageTrackerPluginConfig({ fsModule: fs, openclawDir })).toBe(false);
    expect(fs.readFileSync(configPath, "utf8")).toBe(before);
  });

  // H10: the boot reconcile must be fail-closed. A fresh install (no file)
  // initializes; an existing-but-unparseable file must NOT be rewritten as {}
  // (which would wipe every channel/binding/hook/auth).
  describe("boot fail-closed config handling (H10)", () => {
    it("initializes a fresh install (no openclaw.json yet)", () => {
      const openclawDir = createTempOpenclawDir();
      const configPath = path.join(openclawDir, "openclaw.json");
      expect(fs.existsSync(configPath)).toBe(false);

      expect(
        ensureUsageTrackerPluginConfig({ fsModule: fs, openclawDir }),
      ).toBe(true);

      const next = JSON.parse(fs.readFileSync(configPath, "utf8"));
      expect(next.plugins.allow).toBeUndefined();
      expect(next.plugins.load.paths).toContain(kUsageTrackerPluginPath);
      expect(next.plugins.entries["usage-tracker"]).toEqual({
        enabled: true,
        hooks: { allowConversationAccess: true },
      });
    });

    it("throws (does NOT wipe) an existing unparseable config", () => {
      const openclawDir = createTempOpenclawDir();
      const configPath = path.join(openclawDir, "openclaw.json");
      // Realistic hazard: a JSON5/comment-bearing config OpenClaw accepts but
      // strict JSON.parse rejects, carrying real channel config.
      const original =
        '{\n  // managed by ops\n  "channels": { "telegram": { "enabled": true } }\n}\n';
      fs.writeFileSync(configPath, original, "utf8");

      expect(() =>
        ensureUsageTrackerPluginConfig({ fsModule: fs, openclawDir }),
      ).toThrow();
      // The original file is left exactly as-is — never overwritten with {}.
      expect(fs.readFileSync(configPath, "utf8")).toBe(original);
    });
  });

  describe("memory-core in plugins.allow (GST-2578)", () => {
    it("adds memory-core once to an existing allow list at boot, so OpenClaw 2026.11.5's memory commands run", () => {
      const openclawDir = createTempOpenclawDir();
      const configPath = path.join(openclawDir, "openclaw.json");
      const existing = {
        plugins: {
          allow: ["usage-tracker"],
          load: { paths: [kUsageTrackerPluginPath] },
          entries: { "usage-tracker": { enabled: true, hooks: { allowConversationAccess: true } } },
        },
      };
      fs.writeFileSync(configPath, JSON.stringify(existing, null, 2), "utf8");

      expect(ensureUsageTrackerPluginConfig({ fsModule: fs, openclawDir })).toBe(true);
      expect(JSON.parse(fs.readFileSync(configPath, "utf8")).plugins.allow).toEqual(["usage-tracker", "memory-core"]);
      const after = fs.readFileSync(configPath, "utf8");
      expect(ensureUsageTrackerPluginConfig({ fsModule: fs, openclawDir })).toBe(false);
      expect(fs.readFileSync(configPath, "utf8")).toBe(after);
    });

    it("a fresh config's first allow list carries memory-core, and an operator's own entry is never duplicated", () => {
      const firstAllow = { plugins: { allow: ["telegram"] } };
      reconcileManagedPluginConfig(firstAllow);
      expect(firstAllow.plugins.allow).toContain("memory-core");
      expect(firstAllow.plugins.allow.filter((id) => id === "memory-core")).toHaveLength(1);

      const operator = { plugins: { allow: ["memory-core", "usage-tracker"], load: { paths: [kUsageTrackerPluginPath] }, entries: {} } };
      ensureUsageTrackerPluginEntry(operator);
      expect(operator.plugins.allow).toEqual(["memory-core", "usage-tracker"]);
    });

    it("leaves a fresh config without plugins.allow instead of creating a restrictive allowlist", () => {
      const fresh = {};
      reconcileManagedPluginConfig(fresh);
      expect(fresh.plugins.allow).toBeUndefined();
    });

    it("never creates an allow list just to hold memory-core", () => {
      const { ensureMemoryCoreAllowed } = require("../../lib/server/plugin-config");
      const cfg = { plugins: { entries: {} } };
      expect(ensureMemoryCoreAllowed(cfg)).toBe(false);
      expect(cfg.plugins).toEqual({ entries: {} });
    });
  });
});
