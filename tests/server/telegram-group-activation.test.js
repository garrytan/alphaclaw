const fs = require("fs");
const os = require("os");
const path = require("path");
const { pathToFileURL } = require("url");
const express = require("express");
const request = require("supertest");

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "alphaclaw-tg-activation-"));
process.env.ALPHACLAW_ROOT_DIR = tmpRoot;

const { OPENCLAW_DIR, kRootDir } = require("../../lib/server/constants");
const groupGuard = require("../../lib/plugin/group-guard");
const {
  createTelegramGroups,
  readState,
  resolveStatePaths,
  shortHash,
} = require("../../lib/server/telegram-groups");
const {
  evaluateGroupActivation,
  probeGatewayTelegramActivation,
  summarizeRuntimeActivation,
  waitForGroupActivation,
} = require("../../lib/server/telegram-group-activation");
const {
  applyGroupGuardEntry,
  describeGroupGuard,
  diagnoseGroupGuard,
  kGroupGuardPluginPath,
} = require("../../lib/server/telegram-group-guard-entry");
const {
  createTelegramJoinWatch,
  parseMigrationLine,
} = require("../../lib/server/telegram-join-watch");
const { registerTelegramGroupRoutes } = require("../../lib/server/routes/telegram-groups");

// Synthetic fixtures only: basic group -> migrated supergroup, unrelated blocked room.
const kOwner = "10001";
const kMember = "20002";
const kOldBasicGroup = "-4000000001";
const kMigratedSupergroup = "-1009999000001";
const kUnrelatedBlockedGroup = "-1009999000002";
const kSyntheticToken = "100000:synthetic-bot-token-do-not-leak";
const kConfigPath = path.join(OPENCLAW_DIR, "openclaw.json");

const baseConfig = (overrides = {}) => ({
  commands: { ownerAllowFrom: ["telegram:" + kOwner] },
  gateway: { reload: { mode: "hybrid" } },
  channels: {
    telegram: {
      enabled: true,
      botToken: kSyntheticToken,
      dmPolicy: "allowlist",
      allowFrom: [kOwner],
      groupPolicy: "allowlist",
      groups: {
        [kUnrelatedBlockedGroup]: { enabled: false },
      },
      ...overrides.telegram,
    },
  },
  ...(overrides.plugins ? { plugins: overrides.plugins } : {}),
  ...(overrides.gateway ? { gateway: overrides.gateway } : {}),
});

const writeConfig = (cfg) => {
  fs.mkdirSync(OPENCLAW_DIR, { recursive: true });
  fs.writeFileSync(kConfigPath, JSON.stringify(cfg, null, 2));
};

const readConfig = () => JSON.parse(fs.readFileSync(kConfigPath, "utf8"));

const resetState = () => {
  fs.rmSync(path.join(kRootDir, "telegram"), { recursive: true, force: true });
  fs.rmSync(OPENCLAW_DIR, { recursive: true, force: true });
};

const registerPluginHarness = ({ cfg, rootDir = kRootDir } = {}) => {
  const handlers = new Map();
  const methods = new Map();
  let runtimeCfg = cfg;
  groupGuard.register({
    config: runtimeCfg,
    pluginConfig: { rootDir },
    logger: { info: vi.fn(), warn: vi.fn() },
    runtime: { config: { current: () => runtimeCfg } },
    on: (name, fn) => handlers.set(name, fn),
    registerGatewayMethod: (name, fn, meta) => methods.set(name, { fn, meta }),
  });
  const callStateRpc = async (params = {}) => {
    const entry = methods.get(groupGuard.kRuntimeStateMethod);
    expect(entry).toBeDefined();
    let response = null;
    await entry.fn({
      params,
      context: { getRuntimeConfig: () => runtimeCfg },
      respond: (ok, payload, error) => {
        response = { ok, payload, error };
      },
    });
    return response;
  };
  return {
    handlers,
    methods,
    callStateRpc,
    setRuntimeConfig: (next) => {
      runtimeCfg = next;
    },
  };
};

const loadOpenClawModules = async () => {
  const distDir = path.resolve(__dirname, "../../node_modules/openclaw/dist");
  const planFile = fs.readdirSync(distDir).find((name) => /^config-reload-plan-.*\.mjs$/.test(name));
  const loaderFile = fs.readdirSync(distDir).find((name) => /^loader-runtime-load-.*\.mjs$/.test(name));
  if (!planFile || !loaderFile) throw new Error("OpenClaw runtime modules not found in node_modules/openclaw/dist");
  const [planMod, loaderMod] = await Promise.all([
    import(pathToFileURL(path.join(distDir, planFile)).href),
    import(pathToFileURL(path.join(distDir, loaderFile)).href),
  ]);
  const collect = (mod) =>
    Object.fromEntries(
      Object.values(mod)
        .filter((value) => typeof value === "function" && value.name)
        .map((fn) => [fn.name, fn]),
    );
  return { ...collect(planMod), ...collect(loaderMod) };
};

afterAll(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

beforeEach(() => {
  resetState();
});

describe("group-guard noop reload plan against pinned OpenClaw", () => {
  it("loads group-guard in OpenClaw and plans Telegram group edits + migration cleanups as noop while botToken still restarts", async () => {
    const oc = await loadOpenClawModules();
    const {
      loadOpenClawPlugins,
      buildGatewayReloadPlan,
      diffGatewayReloadPaths,
      isNoopGatewayReloadPlan,
      listConfigReloadRefinementPrefixes,
    } = oc;

    expect(groupGuard.reload?.noopPrefixes).toEqual([
      "channels.telegram.groups",
      "channels.telegram.accounts.*.groups",
    ]);

    const pluginCfg = baseConfig();
    applyGroupGuardEntry(pluginCfg, { rootDir: kRootDir, pluginPath: kGroupGuardPluginPath });
    const registry = loadOpenClawPlugins({
      config: pluginCfg,
      cache: false,
      activate: true,
      logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
    });
    expect(registry.plugins.some((p) => p.id === "group-guard" && p.status === "loaded")).toBe(true);
    expect(typeof registry.gatewayHandlers?.[groupGuard.kRuntimeStateMethod]).toBe("function");

    const refinementPrefixes = listConfigReloadRefinementPrefixes();
    expect(refinementPrefixes).toEqual(
      expect.arrayContaining(["channels.telegram.groups", "channels.telegram.accounts.*.groups"]),
    );

    // 1. Top-level channels.telegram.groups approval + atomic old-ID cleanup
    const beforeTop = baseConfig({
      telegram: {
        groups: {
          [kOldBasicGroup]: { enabled: false },
          [kUnrelatedBlockedGroup]: { enabled: false },
        },
      },
    });
    const afterTop = baseConfig({
      telegram: {
        groups: {
          [kMigratedSupergroup]: {
            enabled: true,
            groupPolicy: "open",
            allowFrom: [kOwner],
            tools: { deny: ["*"] },
            toolsBySender: { ["id:" + kOwner]: {} },
          },
          [kUnrelatedBlockedGroup]: { enabled: false },
        },
      },
    });
    const topPaths = diffGatewayReloadPaths(beforeTop, afterTop, refinementPrefixes);
    const topPlan = buildGatewayReloadPlan(topPaths);
    expect(isNoopGatewayReloadPlan(topPlan)).toBe(true);
    expect([...topPlan.restartChannels]).toEqual([]);
    expect(topPlan.restartGateway).toBe(false);
    expect(topPlan.hotReasons).toEqual([]);

    // 2. Multi-account channels.telegram.accounts.default.groups edit
    const beforeAcct = {
      channels: {
        telegram: {
          enabled: true,
          accounts: {
            default: {
              botToken: kSyntheticToken,
              groupPolicy: "allowlist",
              groups: { [kUnrelatedBlockedGroup]: { enabled: false } },
            },
          },
        },
      },
    };
    const afterAcct = {
      channels: {
        telegram: {
          enabled: true,
          accounts: {
            default: {
              botToken: kSyntheticToken,
              groupPolicy: "allowlist",
              groups: {
                [kUnrelatedBlockedGroup]: { enabled: false },
                [kMigratedSupergroup]: { enabled: true, groupPolicy: "open" },
              },
            },
          },
        },
      },
    };
    const acctPaths = diffGatewayReloadPaths(beforeAcct, afterAcct, refinementPrefixes);
    const acctPlan = buildGatewayReloadPlan(acctPaths);
    expect(isNoopGatewayReloadPlan(acctPlan)).toBe(true);
    expect([...acctPlan.restartChannels]).toEqual([]);

    // 3. Control: changing botToken must still trigger a telegram channel reload
    const tokenChanged = baseConfig({
      telegram: {
        botToken: "100000:synthetic-rotated-token",
        groups: { [kUnrelatedBlockedGroup]: { enabled: false } },
      },
    });
    const tokenPaths = diffGatewayReloadPaths(baseConfig(), tokenChanged, refinementPrefixes);
    const tokenPlan = buildGatewayReloadPlan(tokenPaths);
    expect(isNoopGatewayReloadPlan(tokenPlan)).toBe(false);
    expect([...tokenPlan.restartChannels]).toContain("telegram");
  });

  it("registers a read-only live RPC returning owned-key hashes for top-level and case-sensitive accounts with zero secrets", async () => {
    const cfg = {
      gateway: { reload: { mode: "hybrid" } },
      channels: {
        telegram: {
          enabled: true,
          botToken: kSyntheticToken,
          webhookSecret: "synthetic-webhook-secret",
          groupPolicy: "allowlist",
          accounts: {
            myBot: {
              botToken: "200000:synthetic-acct-secret",
              groupPolicy: "allowlist",
              groups: {
                [kMigratedSupergroup]: {
                  enabled: true,
                  groupPolicy: "open",
                  allowFrom: [kOwner],
                  systemPrompt: "synthetic-private-prompt-must-not-leak",
                },
              },
            },
          },
        },
      },
    };
    const harness = registerPluginHarness({ cfg });
    const entry = harness.methods.get(groupGuard.kRuntimeStateMethod);
    expect(entry.meta).toMatchObject({ scope: "operator.read", profileAccess: "independent" });

    const res = await harness.callStateRpc({ accountId: "myBot" });
    expect(res.ok).toBe(true);
    expect(res.payload.accountId).toBe("myBot");
    expect(res.payload.groupPolicy).toBe("allowlist");
    expect(res.payload.noopReloadPrefixes).toEqual([
      "channels.telegram.groups",
      "channels.telegram.accounts.*.groups",
    ]);
    expect(res.payload.groups[kMigratedSupergroup]).toMatchObject({
      enabled: true,
      groupPolicy: "open",
      hash: expect.stringMatching(/^[a-f0-9]{16}$/),
    });
    const serialized = JSON.stringify(res.payload);
    expect(serialized).not.toContain(kSyntheticToken);
    expect(serialized).not.toContain("synthetic-acct-secret");
    expect(serialized).not.toContain("synthetic-webhook-secret");
    expect(serialized).not.toContain("synthetic-private-prompt-must-not-leak");
  });
});

describe("telegram group activation state machine", () => {
  const diskEntry = {
    enabled: true,
    groupPolicy: "open",
    allowFrom: [kOwner],
    tools: { deny: ["*"] },
    toolsBySender: { ["id:" + kOwner]: {} },
  };
  const group = {
    groupId: kMigratedSupergroup,
    mode: "approved",
    inConfig: true,
    updatedAt: "2026-12-20T17:00:00.000Z",
    pendingBlockAt: null,
  };

  it("reports Saved when live gateway RPC probing is unavailable", () => {
    const activation = evaluateGroupActivation({
      group,
      diskEntry,
      accountPolicy: "allowlist",
      probe: { probed: false },
      cfg: baseConfig(),
      nowMs: Date.parse("2026-12-20T17:00:05.000Z"),
    });
    expect(activation).toMatchObject({
      state: "saved",
      label: "Saved",
      reason: "verification_unavailable",
      verified: false,
    });
  });

  it("transitions Pending activation -> Verified active once live runtime matches disk hash, with separate downstream policy note", async () => {
    const cfg = baseConfig({
      telegram: {
        groups: {
          [kUnrelatedBlockedGroup]: { enabled: false },
        },
      },
    });
    const harness = registerPluginHarness({ cfg });
    let callCount = 0;
    const readGatewayRpc = vi.fn(async (method, params) => {
      if (method === groupGuard.kRuntimeStateMethod) {
        callCount += 1;
        if (callCount >= 2) {
          harness.setRuntimeConfig(
            baseConfig({
              telegram: {
                groups: {
                  [kMigratedSupergroup]: diskEntry,
                  [kUnrelatedBlockedGroup]: { enabled: false },
                },
              },
            }),
          );
        }
        const res = await harness.callStateRpc(params);
        return res.payload;
      }
      if (method === "channels.status") return { channelAccounts: { telegram: [{ statusIssues: [] }] } };
      if (method === "health") return { configReload: { hotReloadStatus: "enabled" } };
      throw new Error("unexpected method " + method);
    });

    const firstProbe = await probeGatewayTelegramActivation({ readGatewayRpc, accountId: "default", cfg });
    const pending = evaluateGroupActivation({
      group,
      diskEntry,
      accountPolicy: "allowlist",
      probe: firstProbe,
      cfg,
      nowMs: Date.parse("2026-12-20T17:00:02.000Z"),
    });
    expect(pending).toMatchObject({
      state: "pending_activation",
      label: "Pending activation",
      reason: "reload_in_progress",
      verified: false,
      downstreamNote: null,
    });

    const waited = await waitForGroupActivation({
      readGatewayRpc,
      accountId: "default",
      group,
      diskEntry,
      accountPolicy: "allowlist",
      cfg,
      waitMs: 500,
      pollMs: 10,
      sleep: async () => {},
      now: () => Date.parse("2026-12-20T17:00:03.000Z"),
    });
    expect(waited.activation).toMatchObject({
      state: "verified_active",
      label: "Verified active",
      verified: true,
      runtimeMatchesDisk: true,
    });
    expect(waited.activation.downstreamNote).toMatch(/separate host access-control policy|fail-closed/i);

    const silentActive = evaluateGroupActivation({
      group: { ...group, mode: "silent" },
      diskEntry: { enabled: false },
      accountPolicy: "allowlist",
      probe: await probeGatewayTelegramActivation({
        readGatewayRpc: async (method, params) => {
          if (method === groupGuard.kRuntimeStateMethod) {
            harness.setRuntimeConfig(baseConfig({ telegram: { groups: { [kMigratedSupergroup]: { enabled: false } } } }));
            return (await harness.callStateRpc(params)).payload;
          }
          return {};
        },
        accountId: "default",
        cfg,
      }),
      cfg,
    });
    expect(silentActive.state).toBe("verified_active");
    expect(silentActive.downstreamNote).toBeNull();
  });

  it("reports Pending activation with explicit plugins.allow explanation when group-guard is excluded from plugins.allow", async () => {
    const cfg = baseConfig({
      plugins: {
        allow: ["other-plugin"],
      },
    });
    expect(describeGroupGuard(cfg)).toEqual({ enforced: false, reason: "missing" });
    const withEntry = structuredClone(cfg);
    applyGroupGuardEntry(withEntry, { rootDir: kRootDir, pluginPath: kGroupGuardPluginPath });
    // Now remove group-guard from plugins.allow to simulate explicit allowlist missing group-guard
    withEntry.plugins.allow = ["other-plugin"];
    expect(describeGroupGuard(withEntry)).toEqual({ enforced: false, reason: "disabled" });
    expect(diagnoseGroupGuard(withEntry)).toMatchObject({
      enforced: false,
      reason: "disabled",
      detailCode: "allowlist_missing",
    });

    const readGatewayRpc = vi.fn(async (method) => {
      if (method === groupGuard.kRuntimeStateMethod) {
        const err = new Error("unknown method: group-guard.telegramGroupsState");
        err.code = "METHOD_NOT_FOUND";
        throw err;
      }
      if (method === "channels.status") return { channelAccounts: { telegram: [] } };
      if (method === "health") return { configReload: { hotReloadStatus: "enabled" } };
      return {};
    });

    const probe = await probeGatewayTelegramActivation({ readGatewayRpc, accountId: "default", cfg: withEntry });
    const activation = evaluateGroupActivation({
      group,
      diskEntry,
      accountPolicy: "allowlist",
      probe,
      cfg: withEntry,
    });
    expect(activation).toMatchObject({
      state: "pending_activation",
      label: "Pending activation",
      reason: "group_guard_not_loaded",
      verified: false,
      groupGuardLoaded: false,
    });
    expect(activation.detail).toContain("plugins.allow");
    expect(activation.action).toContain("plugins.allow");

    const summary = summarizeRuntimeActivation({ probe, groups: [{ ...group, activation }] });
    expect(summary.issue).toMatchObject({
      state: "pending_activation",
      reason: "group_guard_not_loaded",
    });
    expect(summary.issue.detail).toContain("plugins.allow");
  });

  it("reports Pending activation for deferred reload and paused Telegram channel", async () => {
    const cfg = baseConfig({ telegram: { groups: { [kMigratedSupergroup]: diskEntry } } });
    const harness = registerPluginHarness({ cfg: baseConfig() });

    const deferredProbe = await probeGatewayTelegramActivation({
      readGatewayRpc: async (method, params) => {
        if (method === groupGuard.kRuntimeStateMethod) return (await harness.callStateRpc(params)).payload;
        if (method === "channels.status") {
          return {
            channelAccounts: {
              telegram: [{ statusIssues: [{ message: "Telegram channel reload deferred while active work finishes" }] }],
            },
          };
        }
        return {};
      },
      accountId: "default",
      cfg,
    });
    const deferredAct = evaluateGroupActivation({ group, diskEntry, accountPolicy: "allowlist", probe: deferredProbe, cfg });
    expect(deferredAct).toMatchObject({
      state: "pending_activation",
      reason: "reload_deferred",
      reloadDeferred: true,
      verified: false,
    });

    // Even if runtime hash already matches disk, channel paused for reload stays Pending activation
    harness.setRuntimeConfig(cfg);
    const pausedProbe = await probeGatewayTelegramActivation({
      readGatewayRpc: async (method, params) => {
        if (method === groupGuard.kRuntimeStateMethod) return (await harness.callStateRpc(params)).payload;
        if (method === "channels.status") {
          return {
            channelAccounts: {
              telegram: [{ lastError: "Telegram channel paused for reload" }],
            },
          };
        }
        return {};
      },
      accountId: "default",
      cfg,
    });
    const pausedAct = evaluateGroupActivation({ group, diskEntry, accountPolicy: "allowlist", probe: pausedProbe, cfg });
    expect(pausedAct).toMatchObject({
      state: "pending_activation",
      reason: "channel_paused_for_reload",
      verified: false,
    });
  });

  it("reports explicit Failed states for hot_reload_disabled, gateway_unreachable, runtime_mismatch_stalled, and config_save_incomplete", async () => {
    // 1. hot_reload_disabled
    const offCfg = baseConfig({ gateway: { reload: { mode: "off" } } });
    const offAct = evaluateGroupActivation({
      group,
      diskEntry,
      accountPolicy: "allowlist",
      probe: { probed: false, reloadMode: "off" },
      cfg: offCfg,
    });
    expect(offAct).toMatchObject({
      state: "failed",
      label: "Activation failed",
      reason: "hot_reload_disabled",
      verified: false,
    });
    expect(offAct.action).toMatch(/hybrid|restart/i);

    // 2. gateway_unreachable (also checks cleanText preserves 's' characters)
    const unreachableProbe = await probeGatewayTelegramActivation({
      readGatewayRpc: async () => {
        throw new Error("socket closed during status check");
      },
      accountId: "default",
      cfg: baseConfig(),
    });
    expect(unreachableProbe.error).toBe("socket closed during status check");
    const unreachableAct = evaluateGroupActivation({
      group,
      diskEntry,
      accountPolicy: "allowlist",
      probe: unreachableProbe,
      cfg: baseConfig(),
    });
    expect(unreachableAct).toMatchObject({
      state: "failed",
      reason: "gateway_unreachable",
    });
    expect(unreachableAct.detail).toContain("socket closed during status check");

    // 3. runtime_mismatch_stalled after grace window
    const harness = registerPluginHarness({ cfg: baseConfig() });
    const liveProbe = await probeGatewayTelegramActivation({
      readGatewayRpc: async (method, params) => {
        if (method === groupGuard.kRuntimeStateMethod) return (await harness.callStateRpc(params)).payload;
        return {};
      },
      accountId: "default",
      cfg: baseConfig(),
    });
    const stalledAct = evaluateGroupActivation({
      group,
      diskEntry,
      accountPolicy: "allowlist",
      probe: liveProbe,
      cfg: baseConfig(),
      nowMs: Date.parse("2026-12-20T17:01:00.000Z"),
      stallAfterMs: 20_000,
    });
    expect(stalledAct).toMatchObject({
      state: "failed",
      reason: "runtime_mismatch_stalled",
    });

    // 4. config_save_incomplete
    const incompleteAct = evaluateGroupActivation({
      group: { ...group, mode: "blocked", pendingBlockAt: "2026-12-20T17:00:00.000Z" },
      diskEntry: null,
      accountPolicy: "allowlist",
      probe: liveProbe,
      cfg: baseConfig(),
    });
    expect(incompleteAct).toMatchObject({
      state: "failed",
      reason: "config_save_incomplete",
    });

    // 5. account_policy_mismatch when runtime groupPolicy differs from disk (including null/unset)
    const matchingCfg = baseConfig({ telegram: { groups: { [kMigratedSupergroup]: diskEntry } } });
    const matchedHarness = registerPluginHarness({ cfg: matchingCfg });
    const matchedProbe = await probeGatewayTelegramActivation({
      readGatewayRpc: async (method, params) => {
        if (method === groupGuard.kRuntimeStateMethod) return (await matchedHarness.callStateRpc(params)).payload;
        return {};
      },
      accountId: "default",
      cfg: matchingCfg,
    });
    const policyMismatchAct = evaluateGroupActivation({
      group,
      diskEntry,
      accountPolicy: "allowlist",
      probe: { ...matchedProbe, runtimeAccountPolicy: "open" },
      cfg: matchingCfg,
      nowMs: Date.parse("2026-12-20T17:01:00.000Z"),
      stallAfterMs: 20_000,
    });
    expect(policyMismatchAct).toMatchObject({
      state: "failed",
      reason: "account_policy_mismatch",
      verified: false,
    });

    const nullPolicyMismatchAct = evaluateGroupActivation({
      group,
      diskEntry,
      accountPolicy: "allowlist",
      probe: { ...matchedProbe, runtimeAccountPolicy: null },
      cfg: matchingCfg,
      nowMs: Date.parse("2026-12-20T17:01:00.000Z"),
      stallAfterMs: 20_000,
    });
    expect(nullPolicyMismatchAct).toMatchObject({
      state: "failed",
      reason: "account_policy_mismatch",
      verified: false,
    });
    expect(nullPolicyMismatchAct.detail).toContain("(unset)");
  });

  it("treats omitted disk groupPolicy as OpenClaw's default allowlist while still flagging drift to open or disabled", () => {
    const cfg = baseConfig({ telegram: { groupPolicy: undefined, groups: { [kMigratedSupergroup]: diskEntry } } });
    const defaultMatchAct = evaluateGroupActivation({
      group,
      diskEntry,
      accountPolicy: null,
      probe: {
        probed: true,
        gatewayReachable: true,
        groupGuardLoaded: true,
        runtimeAccountPolicy: "allowlist",
        runtimeGroups: { [kMigratedSupergroup]: { hash: groupGuard.hashTelegramGroupRule(diskEntry) } },
      },
      cfg,
      nowMs: Date.parse("2026-12-20T17:01:00.000Z"),
      stallAfterMs: 20_000,
    });
    expect(defaultMatchAct).toMatchObject({
      state: "verified_active",
      verified: true,
      runtimeMatchesDisk: true,
    });

    const unsetToOpenDriftAct = evaluateGroupActivation({
      group,
      diskEntry,
      accountPolicy: null,
      probe: {
        probed: true,
        gatewayReachable: true,
        groupGuardLoaded: true,
        runtimeAccountPolicy: "open",
        runtimeGroups: { [kMigratedSupergroup]: { hash: groupGuard.hashTelegramGroupRule(diskEntry) } },
      },
      cfg,
      nowMs: Date.parse("2026-12-20T17:01:00.000Z"),
      stallAfterMs: 20_000,
    });
    expect(unsetToOpenDriftAct).toMatchObject({
      state: "failed",
      reason: "account_policy_mismatch",
      verified: false,
    });
  });

  it("detects OpenClaw channel-wide deferred-reload statusIssues across non-default Telegram accounts while ignoring other channels", async () => {
    const cfg = baseConfig({ telegram: { groups: { [kMigratedSupergroup]: diskEntry } } });
    const harness = registerPluginHarness({ cfg: baseConfig() });

    const otherChannelDeferred = await probeGatewayTelegramActivation({
      readGatewayRpc: async (method, params) => {
        if (method === groupGuard.kRuntimeStateMethod) return (await harness.callStateRpc(params)).payload;
        if (method === "channels.status") {
          return {
            statusIssues: [
              {
                channel: "discord",
                accountId: "default",
                kind: "config",
                message: "Channel configuration reload is deferred while active work finishes.",
              },
            ],
          };
        }
        return {};
      },
      accountId: "secondary",
      cfg,
    });
    expect(otherChannelDeferred.reloadDeferred).toBe(false);

    // OpenClaw emits a single channel-wide deferred-reload issue stamped with defaultAccountId;
    // non-default Telegram accounts must still see reloadDeferred=true.
    const matchingTopLevelDeferred = await probeGatewayTelegramActivation({
      readGatewayRpc: async (method, params) => {
        if (method === groupGuard.kRuntimeStateMethod) return (await harness.callStateRpc(params)).payload;
        if (method === "channels.status") {
          return {
            statusIssues: [
              {
                channel: "telegram",
                accountId: "default",
                kind: "config",
                message: "Channel configuration reload is deferred while active work finishes.",
              },
            ],
          };
        }
        return {};
      },
      accountId: "secondary",
      cfg,
    });
    expect(matchingTopLevelDeferred.reloadDeferred).toBe(true);
    const deferredAct = evaluateGroupActivation({
      group,
      diskEntry,
      accountPolicy: "allowlist",
      probe: matchingTopLevelDeferred,
      cfg,
      nowMs: Date.parse("2026-12-20T17:01:00.000Z"),
    });
    expect(deferredAct).toMatchObject({
      state: "pending_activation",
      reason: "reload_deferred",
      reloadDeferred: true,
      verified: false,
    });
  });
});

describe("migrated General forum supergroup end-to-end (join-watch + API + atomic cleanup + blocked room isolation)", () => {
  const tslogTelegramLine = (message, { subsystem = "channels/telegram", date = "2026-12-20T17:05:00.000Z" } = {}) =>
    JSON.stringify({
      0: JSON.stringify({ subsystem }),
      1: message,
      _meta: { name: JSON.stringify({ subsystem }), date },
    });

  it("parses OpenClaw Telegram subsystem migration logs, defeats title quote injection, and rejects spoofed subsystems", () => {
    const arrowLine = tslogTelegramLine(
      '[telegram] Group migrated: "Synthetic Forum" -4000000001 -> -1009999000001',
    );
    expect(parseMigrationLine(arrowLine)).toEqual({
      oldGroupId: kOldBasicGroup,
      newGroupId: kMigratedSupergroup,
      title: "Synthetic Forum",
      at: "2026-12-20T17:05:00.000Z",
    });

    const unicodeAnsiLine = tslogTelegramLine(
      '\x1b[33m[telegram] Group migrated: "Synthetic \"Quoted\" Forum" -4000000001 → -1009999000001\x1b[39m',
      { subsystem: "gateway/channels/telegram" },
    );
    expect(parseMigrationLine(unicodeAnsiLine)).toMatchObject({
      oldGroupId: kOldBasicGroup,
      newGroupId: kMigratedSupergroup,
      title: 'Synthetic "Quoted" Forum',
    });

    const configMigrateLine = JSON.stringify({
      time: "2026-12-20T17:05:01.000Z",
      subsystem: "channels/telegram",
      message: "[telegram] Migrating group config from -4000000001 to -1009999000001",
    });
    expect(parseMigrationLine(configMigrateLine)).toEqual({
      oldGroupId: kOldBasicGroup,
      newGroupId: kMigratedSupergroup,
      title: "",
      at: "2026-12-20T17:05:01.000Z",
    });

    // Attacker embeds fake IDs and closing quote inside chat.title: parser must extract only trailing real IDs
    const quoteInjectionLine = tslogTelegramLine(
      '[telegram] Group migrated: "Evil" -1001111111111 → -1002222222222" -4000000009 → -1009999999999',
    );
    expect(parseMigrationLine(quoteInjectionLine)).toMatchObject({
      oldGroupId: "-4000000009",
      newGroupId: "-1009999999999",
    });

    // Cross-subsystem, missing-subsystem, conflicting-subsystem, and plain-text lines are rejected
    expect(
      parseMigrationLine(
        tslogTelegramLine("[telegram] Migrating group config from -4000000001 to -1009999000001", {
          subsystem: "agent/embedded",
        }),
      ),
    ).toBeNull();
    expect(
      parseMigrationLine(
        JSON.stringify({
          0: JSON.stringify({ subsystem: "agent/embedded" }),
          1: "[telegram] Migrating group config from -4000000001 to -1009999000001",
          _meta: { name: JSON.stringify({ subsystem: "channels/telegram" }) },
        }),
      ),
    ).toBeNull();
    expect(
      parseMigrationLine(
        JSON.stringify({
          time: "2026-12-20T17:05:00.000Z",
          0: '[telegram] Group migrated: "No Subsystem" -4000000001 -> -1009999000001',
        }),
      ),
    ).toBeNull();
    expect(
      parseMigrationLine('[telegram] Group migrated: "Plain Text" -4000000001 → -1009999000001'),
    ).toBeNull();
    expect(parseMigrationLine(tslogTelegramLine("[telegram] ordinary message in -4000000001"))).toBeNull();
  });

  it("records migration via join-watch, rejects edits to the old ID with 409, atomically cleans up the old ID on approval without touching plugins.* or unrelated blocked rooms", async () => {
    const logDir = fs.mkdtempSync(path.join(os.tmpdir(), "alphaclaw-tg-watch-"));
    const logFile = path.join(logDir, "openclaw-2026-12-20.log");
    const initialCfg = {
      ...baseConfig({
        telegram: {
          groups: {
            [kOldBasicGroup]: { requireMention: false, groupPolicy: "open", allowFrom: [kOwner] },
            [kUnrelatedBlockedGroup]: { enabled: false },
          },
        },
        plugins: {
          allow: ["group-guard"],
        },
      }),
      logging: { file: logFile },
    };
    applyGroupGuardEntry(initialCfg, { rootDir: kRootDir, pluginPath: kGroupGuardPluginPath });
    writeConfig(initialCfg);

    let liveCfg = readConfig();
    const harness = registerPluginHarness({ cfg: liveCfg });
    const readGatewayRpc = vi.fn(async (method, params) => {
      if (method === groupGuard.kRuntimeStateMethod) {
        const res = await harness.callStateRpc(params);
        return res.payload;
      }
      if (method === "channels.status") return { channelAccounts: { telegram: [] } };
      if (method === "health") return { configReload: { hotReloadStatus: "enabled" } };
      return {};
    });

    const validatePatch = vi.fn(async () => ({ ok: true, errors: [] }));
    const groups = createTelegramGroups({
      openclawDir: OPENCLAW_DIR,
      rootDir: kRootDir,
      telegramApi: { leaveChat: vi.fn(async () => true) },
      validatePatch,
      readGatewayRpc,
      activationWaitMs: 50,
      activationPollMs: 10,
      sleep: async () => {},
      log: () => {},
    });

    // Block unrelated room -1009999000002 first so we prove it remains strictly blocked end-to-end
    const blockedRev = groups.list().groups.find((g) => g.groupId === kUnrelatedBlockedGroup).revision;
    await groups.setPolicy({
      groupId: kUnrelatedBlockedGroup,
      body: { mode: "blocked", convert: true },
      ifMatch: blockedRev,
    });
    liveCfg = readConfig();
    harness.setRuntimeConfig(liveCfg);

    // Feed migration + join event through join-watch from a synthetic rolling log file
    try {
      fs.writeFileSync(
        logFile,
        [
          tslogTelegramLine('[telegram] Group migrated: "General Forum" -4000000001 -> -1009999000001', {
            date: "2026-12-20T17:10:00.000Z",
          }),
          JSON.stringify({
            time: "2026-12-20T17:10:01.000Z",
            channel: "telegram",
            conversationId: kOldBasicGroup,
            reason: "member_join",
            0: "channel room join introduction settled",
          }),
        ].join("\n") + "\n",
      );

      const watcher = createTelegramJoinWatch({
        groups,
        openclawDir: OPENCLAW_DIR,
        rootDir: kRootDir,
        log: () => {},
      });
      await watcher.tick();

      const app = express();
      app.use(express.json());
      registerTelegramGroupRoutes({ app, telegramGroups: groups });

      // GET /api/telegram/groups surfaces migration metadata on both IDs
      const getRes = await request(app).get("/api/telegram/groups");
      expect(getRes.status).toBe(200);
      const oldRow = getRes.body.groups.find((g) => g.groupId === kOldBasicGroup);
      const newRow = getRes.body.groups.find((g) => g.groupId === kMigratedSupergroup);
      expect(oldRow?.migratedTo).toBe(kMigratedSupergroup);
      expect(newRow?.staleMigratedIds).toEqual([kOldBasicGroup]);
      expect(newRow?.migratedFrom).toEqual([kOldBasicGroup]);

      // Editing the retired old ID is rejected with 409 group_migrated
      const oldPut = await request(app)
        .put("/api/telegram/groups/" + kOldBasicGroup + "/policy")
        .set("If-Match", '"' + oldRow.revision + '"')
        .send({ mode: "approved", convert: true });
      expect(oldPut.status).toBe(409);
      expect(oldPut.body.code).toBe("group_migrated");
      expect(oldPut.body.migratedTo).toBe(kMigratedSupergroup);

      // Dry-run approval on the migrated supergroup previews atomic cleanup of old ID
      const dryRes = await request(app)
        .put("/api/telegram/groups/" + kMigratedSupergroup + "/policy")
        .send({ mode: "approved", title: "General Forum", dryRun: true });
      expect(dryRes.status).toBe(200);
      expect(dryRes.body.preview.cleanedMigratedIds).toEqual([kOldBasicGroup]);
      const lastPatchArg = validatePatch.mock.calls.at(-1)[0].patch;
      expect(lastPatchArg.channels.telegram.groups[kOldBasicGroup]).toBeNull();
      expect(lastPatchArg.channels.telegram.groups[kMigratedSupergroup]).toMatchObject({
        enabled: true,
        groupPolicy: "open",
      });

      const pluginsBeforeApproval = structuredClone(readConfig().plugins);
      // Live approval writes -1009999000001 and atomically deletes -4000000001
      // First simulate runtime not updated yet -> must report pending_activation (NOT verified_active!)
      const savePending = await request(app)
        .put("/api/telegram/groups/" + kMigratedSupergroup + "/policy")
        .set("If-Match", '"' + dryRes.body.revision + '"')
        .send({ mode: "approved", title: "General Forum" });
      expect(savePending.status).toBe(200);
      expect(savePending.body.cleanedMigratedIds).toEqual([kOldBasicGroup]);
      expect(savePending.body.activation).toMatchObject({
        state: "pending_activation",
        verified: false,
      });

      // Disk state: old ID deleted atomically, new ID present, plugins untouched, unrelated blocked room intact
      const afterCfg = readConfig();
      expect(afterCfg.channels.telegram.groups[kOldBasicGroup]).toBeUndefined();
      expect(afterCfg.channels.telegram.groups[kMigratedSupergroup]).toMatchObject({
        enabled: true,
        groupPolicy: "open",
      });
      expect(afterCfg.channels.telegram.groups[kUnrelatedBlockedGroup]).toEqual({ enabled: false });
      expect(afterCfg.plugins).toEqual(pluginsBeforeApproval);

      const afterRules = readState({ rootDir: kRootDir });
      expect(afterRules.groups[kOldBasicGroup]).toBeUndefined();
      expect(afterRules.groups[kMigratedSupergroup]?.mode).toBe("approved");
      expect(afterRules.groups[kUnrelatedBlockedGroup]?.mode).toBe("blocked");

      // Once OpenClaw runtime reflects disk config, GET reports Verified active + downstreamNote
      harness.setRuntimeConfig(afterCfg);
      const getVerified = await request(app).get("/api/telegram/groups");
      expect(getVerified.status).toBe(200);
      expect(getVerified.body.groups.find((g) => g.groupId === kOldBasicGroup)).toBeUndefined();
      const verifiedRow = getVerified.body.groups.find((g) => g.groupId === kMigratedSupergroup);
      expect(verifiedRow.activation).toMatchObject({
        state: "verified_active",
        verified: true,
      });
      expect(verifiedRow.activation.downstreamNote).toMatch(/fail-closed/i);

      // Unrelated blocked room -1009999000002 is still strictly dropped by group-guard before_dispatch
      const beforeDispatch = harness.handlers.get("before_dispatch");
      const blockedDrop = beforeDispatch(
        { channel: "telegram", senderId: kMember },
        { channelId: "telegram", conversationId: kUnrelatedBlockedGroup },
      );
      expect(blockedDrop).toMatchObject({ handled: true });

      const approvedAllow = beforeDispatch(
        { channel: "telegram", senderId: kMember },
        { channelId: "telegram", conversationId: kMigratedSupergroup },
      );
      expect(approvedAllow).toBeUndefined();
    } finally {
      fs.rmSync(logDir, { recursive: true, force: true });
    }
  });

  it("never guesses -N to -100N migration without an explicit observed migration event", () => {
    writeConfig(
      baseConfig({
        telegram: {
          groups: {
            [kOldBasicGroup]: { enabled: false },
            [kMigratedSupergroup]: { enabled: true, groupPolicy: "open" },
          },
        },
      }),
    );
    const groups = createTelegramGroups({
      openclawDir: OPENCLAW_DIR,
      rootDir: kRootDir,
      validatePatch: async () => ({ ok: true, errors: [] }),
      log: () => {},
    });
    const list = groups.list();
    const oldRow = list.groups.find((g) => g.groupId === kOldBasicGroup);
    const newRow = list.groups.find((g) => g.groupId === kMigratedSupergroup);
    expect(oldRow.migratedTo).toBeUndefined();
    expect(newRow.staleMigratedIds).toBeUndefined();
    expect(newRow.migratedFrom).toBeUndefined();
  });

  it("skips gateway RPC probes when Telegram is not configured", async () => {
    writeConfig({ gateway: { reload: { mode: "hybrid" } }, channels: {} });
    const readGatewayRpc = vi.fn();
    const groups = createTelegramGroups({
      openclawDir: OPENCLAW_DIR,
      rootDir: kRootDir,
      readGatewayRpc,
      log: () => {},
    });
    const res = await groups.listWithActivation();
    expect(res.configured).toBe(false);
    expect(readGatewayRpc).not.toHaveBeenCalled();
    expect(res.runtimeActivation.issue).toBeNull();
  });

  it("follows migrate_to_chat_id during leaveChat to block and leave the canonical supergroup, and refuses to swallow upgraded errors without a target id", async () => {
    writeConfig(
      baseConfig({
        telegram: {
          groups: {
            [kOldBasicGroup]: { enabled: true, groupPolicy: "open", allowFrom: [kOwner] },
          },
        },
        plugins: { allow: ["group-guard"] },
      }),
    );

    const leaveCalls = [];
    const telegramApi = {
      leaveChat: vi.fn(async (chatId) => {
        leaveCalls.push(chatId);
        if (chatId === kOldBasicGroup) {
          const err = new Error("Bad Request: group chat was upgraded to a supergroup chat");
          err.telegramErrorCode = 400;
          err.parameters = { migrate_to_chat_id: Number(kMigratedSupergroup) };
          throw err;
        }
        return true;
      }),
    };

    const groups = createTelegramGroups({
      openclawDir: OPENCLAW_DIR,
      rootDir: kRootDir,
      telegramApi,
      validatePatch: async () => ({ ok: true, errors: [] }),
      sleep: async () => {},
      log: () => {},
    });

    const rev = groups.list().groups.find((g) => g.groupId === kOldBasicGroup).revision;
    const res = await groups.setPolicy({
      groupId: kOldBasicGroup,
      body: { mode: "blocked", convert: true },
      ifMatch: rev,
    });

    expect(leaveCalls).toEqual([kOldBasicGroup, kMigratedSupergroup]);
    expect(res.leave).toMatchObject({ ok: true, migratedTo: kMigratedSupergroup });
    expect(res.group?.groupId).toBe(kMigratedSupergroup);
    expect(res.cleanedMigratedIds).toEqual([kOldBasicGroup]);

    const afterCfg = readConfig();
    expect(afterCfg.channels.telegram.groups[kOldBasicGroup]).toBeUndefined();
    expect(afterCfg.channels.telegram.groups[kMigratedSupergroup]).toEqual({ enabled: false });
    const afterState = readState({ rootDir: kRootDir });
    expect(afterState.migrations[kOldBasicGroup]?.to).toBe(kMigratedSupergroup);
    expect(afterState.groups[kMigratedSupergroup]?.mode).toBe("blocked");
    expect(afterState.groups[kOldBasicGroup]).toBeUndefined();

    // If leaving the canonical supergroup fails, block reports leave_failed instead of success
    const failingGroups = createTelegramGroups({
      openclawDir: OPENCLAW_DIR,
      rootDir: kRootDir,
      telegramApi: {
        leaveChat: vi.fn(async () => {
          throw new Error("Bad Request: group chat was upgraded to a supergroup chat");
        }),
      },
      validatePatch: async () => ({ ok: true, errors: [] }),
      sleep: async () => {},
      log: () => {},
    });
    const noParamLeave = await failingGroups.leaveGroup(kUnrelatedBlockedGroup);
    expect(noParamLeave.ok).toBe(false);
    expect(noParamLeave.error).toMatch(/upgraded to a supergroup/i);

    // If leaving the migrated supergroup fails with a transient error, leaveGroup reports ok: false with migratedTo
    const canonicalFailGroups = createTelegramGroups({
      openclawDir: OPENCLAW_DIR,
      rootDir: kRootDir,
      telegramApi: {
        leaveChat: vi.fn(async (chatId) => {
          if (chatId === kOldBasicGroup) {
            const err = new Error("Bad Request: group chat was upgraded to a supergroup chat");
            err.parameters = { migrate_to_chat_id: Number(kMigratedSupergroup) };
            throw err;
          }
          throw new Error("502 Bad Gateway");
        }),
      },
      validatePatch: async () => ({ ok: true, errors: [] }),
      sleep: async () => {},
      log: () => {},
    });
    const canonicalFail = await canonicalFailGroups.leaveGroup(kOldBasicGroup);
    expect(canonicalFail).toMatchObject({
      ok: false,
      migratedTo: kMigratedSupergroup,
      error: "502 Bad Gateway",
    });
  });

  it("preserves existing group state when noteMigration runs while openclaw.json is unreadable and retries once readable", async () => {
    writeConfig(
      baseConfig({
        telegram: {
          groups: {
            [kOldBasicGroup]: { enabled: true, groupPolicy: "open" },
          },
        },
        plugins: { allow: ["group-guard"] },
      }),
    );

    const groups = createTelegramGroups({
      openclawDir: OPENCLAW_DIR,
      rootDir: kRootDir,
      validatePatch: async () => ({ ok: true, errors: [] }),
      sleep: async () => {},
      log: () => {},
    });
    const rev = groups.list().groups.find((g) => g.groupId === kOldBasicGroup).revision;
    await groups.setPolicy({
      groupId: kOldBasicGroup,
      body: { mode: "approved", convert: true },
      ifMatch: rev,
    });
    const approvedEntry = readConfig().channels.telegram.groups[kOldBasicGroup];

    // Corrupt openclaw.json before migration arrives
    fs.writeFileSync(path.join(OPENCLAW_DIR, "openclaw.json"), "{ invalid json");
    expect(() =>
      groups.noteMigration({ oldGroupId: kOldBasicGroup, newGroupId: kMigratedSupergroup, title: "General Forum" }),
    ).toThrow();

    // Migration mapping is saved, AND the old group record was NOT deleted
    const midState = readState({ rootDir: kRootDir });
    expect(midState.migrations[kOldBasicGroup]?.to).toBe(kMigratedSupergroup);
    expect(midState.groups[kOldBasicGroup]?.mode).toBe("approved");

    // Once openclaw.json is readable with OpenClaw's migrated entry, retry transfers cleanly
    writeConfig(
      baseConfig({
        telegram: {
          groups: {
            [kMigratedSupergroup]: approvedEntry,
          },
        },
        plugins: { allow: ["group-guard"] },
      }),
    );
    const reconciled = groups.noteMigration({
      oldGroupId: kOldBasicGroup,
      newGroupId: kMigratedSupergroup,
      title: "General Forum",
    });
    expect(reconciled.recorded).toBe(true);
    const finalState = readState({ rootDir: kRootDir });
    expect(finalState.groups[kMigratedSupergroup]?.mode).toBe("approved");
    expect(finalState.groups[kOldBasicGroup]).toBeUndefined();
  });

  it("includes topic policy overrides in activation digests so normalizeTopics waits for live OpenClaw reload", async () => {
    const approvedBase = {
      enabled: true,
      groupPolicy: "open",
      toolsBySender: { ["id:" + kOwner]: { allow: ["*"] }, "*": { deny: ["*"] } },
    };
    const runtimeWithTopicOverride = {
      ...approvedBase,
      topics: { "1": { enabled: false, requireMention: false } },
    };
    const diskNormalized = {
      ...approvedBase,
      topics: { "1": { requireMention: false } },
    };

    const runtimeCfg = baseConfig({ telegram: { groups: { [kMigratedSupergroup]: runtimeWithTopicOverride } } });
    const diskCfg = baseConfig({ telegram: { groups: { [kMigratedSupergroup]: diskNormalized } } });
    const harness = registerPluginHarness({ cfg: runtimeCfg });

    const readGatewayRpc = async (method, params) => {
      if (method === groupGuard.kRuntimeStateMethod) return (await harness.callStateRpc(params)).payload;
      if (method === "channels.status") return { channelAccounts: { telegram: [] } };
      return {};
    };

    const probeBeforeReload = await probeGatewayTelegramActivation({
      readGatewayRpc,
      accountId: "default",
      cfg: diskCfg,
    });
    const groupRow = {
      groupId: kMigratedSupergroup,
      mode: "approved",
      inConfig: true,
      updatedAt: new Date().toISOString(),
    };

    // Runtime still holds topic "1" enabled:false -> MUST NOT claim verified_active
    const pendingAct = evaluateGroupActivation({
      group: groupRow,
      diskEntry: diskNormalized,
      accountPolicy: "allowlist",
      probe: probeBeforeReload,
      cfg: diskCfg,
    });
    expect(pendingAct).toMatchObject({
      state: "pending_activation",
      verified: false,
      runtimeMatchesDisk: false,
    });

    // When hot reload is disabled, topic override mismatch surfaces Failed (hot_reload_disabled)
    const offCfg = baseConfig({
      gateway: { reload: { mode: "off" } },
      telegram: { groups: { [kMigratedSupergroup]: diskNormalized } },
    });
    const offAct = evaluateGroupActivation({
      group: groupRow,
      diskEntry: diskNormalized,
      accountPolicy: "allowlist",
      probe: { ...probeBeforeReload, reloadMode: "off" },
      cfg: offCfg,
    });
    expect(offAct).toMatchObject({
      state: "failed",
      reason: "hot_reload_disabled",
      verified: false,
    });

    // Once runtime drops the topic policy override, activation flips to verified_active
    harness.setRuntimeConfig(diskCfg);
    const probeAfterReload = await probeGatewayTelegramActivation({
      readGatewayRpc,
      accountId: "default",
      cfg: diskCfg,
    });
    const activeAct = evaluateGroupActivation({
      group: groupRow,
      diskEntry: diskNormalized,
      accountPolicy: "allowlist",
      probe: probeAfterReload,
      cfg: diskCfg,
    });
    expect(activeAct).toMatchObject({
      state: "verified_active",
      verified: true,
      runtimeMatchesDisk: true,
    });
  });

  it("fails closed when join-watch pending migrations queue is corrupt instead of overwriting it", async () => {
    const logDir = fs.mkdtempSync(path.join(os.tmpdir(), "alphaclaw-tg-corrupt-mig-"));
    const logFile = path.join(logDir, "openclaw-2026-12-20.log");
    const pendingMigPath = path.join(kRootDir, "telegram", "join-watch-migrations-pending.json");
    const cursorPath = path.join(kRootDir, "telegram", "join-watch-cursors.json");

    try {
      writeConfig({ ...baseConfig(), logging: { file: logFile } });
      fs.writeFileSync(
        logFile,
        tslogTelegramLine('[telegram] Group migrated: "General Forum" -4000000001 -> -1009999000001', {
          date: "2026-12-20T17:15:00.000Z",
        }) + "\n",
      );
      fs.mkdirSync(path.dirname(pendingMigPath), { recursive: true });
      fs.writeFileSync(pendingMigPath, "{ corrupt migrations queue");

      const groups = createTelegramGroups({
        openclawDir: OPENCLAW_DIR,
        rootDir: kRootDir,
        log: () => {},
      });
      const watcher = createTelegramJoinWatch({
        groups,
        openclawDir: OPENCLAW_DIR,
        rootDir: kRootDir,
        log: () => {},
      });

      await expect(watcher.check()).rejects.toThrow(/join-watch-migrations-pending.json/);
      expect(fs.readFileSync(pendingMigPath, "utf8")).toBe("{ corrupt migrations queue");
      expect(fs.existsSync(cursorPath)).toBe(false);
    } finally {
      fs.rmSync(logDir, { recursive: true, force: true });
    }
  });

  it("preserves title across back-to-back OpenClaw migration logs, keeps newId visible before config migration, and reconciles AlphaClaw mode after async config migration", async () => {
    const logDir = fs.mkdtempSync(path.join(os.tmpdir(), "alphaclaw-tg-b2b-mig-"));
    const logFile = path.join(logDir, "openclaw-2026-12-20.log");
    try {
      writeConfig({
        ...baseConfig({
          telegram: {
            groups: {
              [kOldBasicGroup]: { requireMention: false, groupPolicy: "open", allowFrom: [kOwner] },
            },
          },
        }),
        logging: { file: logFile },
      });

      const groups = createTelegramGroups({
        openclawDir: OPENCLAW_DIR,
        rootDir: kRootDir,
        validatePatch: async () => ({ ok: true }),
        log: () => {},
      });
      // Establish AlphaClaw-owned approved mode on the old basic group without state.seen
      const initialRow = groups.list().groups.find((g) => g.groupId === kOldBasicGroup);
      await groups.setPolicy({
        groupId: kOldBasicGroup,
        body: { mode: "approved", convert: true },
        ifMatch: initialRow.revision,
      });
      // A title stored by an earlier version stays in the rules file. A
      // request no longer writes one, so the fixture stores it directly.
      const seededRulesPath = resolveStatePaths(kRootDir).statePath;
      const seededRules = JSON.parse(fs.readFileSync(seededRulesPath, "utf8"));
      seededRules.groups[kOldBasicGroup].title = "Ops Room";
      fs.writeFileSync(seededRulesPath, JSON.stringify(seededRules, null, 2) + "\n");

      // OpenClaw emits Group migrated ("title") immediately followed by Migrating group config (no title)
      fs.writeFileSync(
        logFile,
        [
          tslogTelegramLine('[telegram] Group migrated: "General Forum" -4000000001 → -1009999000001', {
            date: "2026-12-20T17:20:00.000Z",
          }),
          tslogTelegramLine("[telegram] Migrating group config from -4000000001 to -1009999000001", {
            date: "2026-12-20T17:20:00.050Z",
          }),
        ].join("\n") + "\n",
      );

      const watcher = createTelegramJoinWatch({
        groups,
        openclawDir: OPENCLAW_DIR,
        rootDir: kRootDir,
        log: () => {},
      });
      await watcher.check();

      // Even before OpenClaw's async mutateConfigFile updates openclaw.json, newId is listed with title preserved
      const beforeMove = groups.list().groups;
      const oldBefore = beforeMove.find((g) => g.groupId === kOldBasicGroup);
      const newBefore = beforeMove.find((g) => g.groupId === kMigratedSupergroup);
      expect(oldBefore?.readOnly).toBe(true);
      expect(oldBefore?.migratedTo).toBe(kMigratedSupergroup);
      expect(newBefore).toBeDefined();
      expect(newBefore?.title).toBe("Ops Room");
      expect(groups.readState().migrations[kOldBasicGroup]?.title).toBe("General Forum");

      // Simulate OpenClaw's async mutateConfigFile moving the entry from oldId -> newId afterwards
      const cfg = readConfig();
      cfg.channels.telegram.groups[kMigratedSupergroup] = cfg.channels.telegram.groups[kOldBasicGroup];
      delete cfg.channels.telegram.groups[kOldBasicGroup];
      writeConfig(cfg);

      // list() immediately recognizes the AlphaClaw mode (not read-only custom), and syncOwners() reconciles state
      const afterMove = groups.list().groups.find((g) => g.groupId === kMigratedSupergroup);
      expect(afterMove?.mode).toBe("approved");
      expect(afterMove?.readOnly).toBe(false);

      groups.syncOwners();
      const stateAfterSync = groups.readState();
      expect(stateAfterSync.groups[kMigratedSupergroup]?.mode).toBe("approved");
      expect(stateAfterSync.groups[kOldBasicGroup]).toBeUndefined();
    } finally {
      fs.rmSync(logDir, { recursive: true, force: true });
    }
  });

  it("keeps canonical supergroup blocked via pendingBlockAt and validates/backs up on migration-hop block failure, returning 409 telegram_not_configured if Telegram disappears", async () => {
    // Part 1: canonicalId is already approved; blocking oldId triggers migrate_to_chat_id; 2nd validatePatch rejects
    const approvedEntry = {
      enabled: true,
      requireMention: false,
      groupPolicy: "open",
      toolsBySender: { ["id:" + kOwner]: {} },
    };
    writeConfig(
      baseConfig({
        telegram: {
          groups: {
            [kOldBasicGroup]: { ...approvedEntry },
            [kMigratedSupergroup]: { ...approvedEntry },
          },
        },
      }),
    );

    let validateCalls = 0;
    const validatePatch = vi.fn(async () => {
      validateCalls += 1;
      if (validateCalls >= 3) {
        return { ok: false, errors: ["simulated validator rejection"] };
      }
      return { ok: true };
    });
    const telegramApi = {
      leaveChat: vi.fn(async (chatId) => {
        if (chatId === kOldBasicGroup) {
          const err = new Error("Bad Request: group chat was upgraded to a supergroup chat");
          err.parameters = { migrate_to_chat_id: Number(kMigratedSupergroup) };
          throw err;
        }
        return true;
      }),
    };

    const groups = createTelegramGroups({
      openclawDir: OPENCLAW_DIR,
      rootDir: kRootDir,
      telegramApi,
      validatePatch,
      sleep: async () => {},
      log: () => {},
    });
    // Mark canonicalId as approved in state first (validate call #1)
    const canonicalInit = groups.list().groups.find((g) => g.groupId === kMigratedSupergroup);
    await groups.setPolicy({
      groupId: kMigratedSupergroup,
      body: { mode: "approved", convert: true },
      ifMatch: canonicalInit.revision,
    });

    // Now block oldId (validate call #2 succeeds, leaveChat hops to canonicalId, validate call #3 rejects)
    const oldRow = groups.list().groups.find((g) => g.groupId === kOldBasicGroup);
    await expect(
      groups.setPolicy({
        groupId: kOldBasicGroup,
        body: { mode: "blocked", convert: true },
        ifMatch: oldRow.revision,
      }),
    ).rejects.toMatchObject({
      code: "config_invalid",
      sideEffects: "partial",
      extra: expect.objectContaining({ mode: "blocked", migratedTo: kMigratedSupergroup }),
    });

    // Fail-closed: canonicalId has pendingBlockAt set, backup was created, group-guard drops turns, and activation reports config_save_incomplete
    const state = groups.readState();
    expect(state.groups[kMigratedSupergroup]?.pendingBlockAt).toBeTruthy();
    const backupsDir = path.join(kRootDir, "telegram", "group-rules-backups");
    expect(fs.readdirSync(backupsDir).some((f) => f.includes(kMigratedSupergroup))).toBe(true);

    const guardHarness = registerPluginHarness({ cfg: readConfig() });
    const beforeDispatch = guardHarness.handlers.get("before_dispatch");
    const guardRes = beforeDispatch(
      { channel: "telegram", senderId: "20002", sessionKey: "agent:main:telegram:group:" + kMigratedSupergroup },
      { channelId: "telegram", conversationId: kMigratedSupergroup },
    );
    expect(guardRes).toEqual({ handled: true });

    const canonicalRow = groups.list().groups.find((g) => g.groupId === kMigratedSupergroup);
    const act = evaluateGroupActivation({
      group: canonicalRow,
      diskEntry: readConfig().channels.telegram.groups[kMigratedSupergroup],
      accountPolicy: "allowlist",
      probe: { probed: true, gatewayReachable: true, groupGuardLoaded: true, runtimeAccountPolicy: "allowlist", runtimeGroups: {} },
      cfg: readConfig(),
    });
    expect(act).toMatchObject({ state: "failed", reason: "config_save_incomplete", verified: false });

    // Part 2: if channels.telegram is removed before post-leave migration write, error is 409 telegram_not_configured
    writeConfig(
      baseConfig({
        telegram: {
          groups: {
            [kOldBasicGroup]: { ...approvedEntry },
            [kUnrelatedBlockedGroup]: { enabled: false },
          },
        },
      }),
    );
    fs.rmSync(path.join(kRootDir, "telegram"), { recursive: true, force: true });
    const telegramApiRemove = {
      leaveChat: vi.fn(async (chatId) => {
        if (chatId === kOldBasicGroup) {
          const cfgNow = readConfig();
          delete cfgNow.channels.telegram;
          writeConfig(cfgNow);
          const err = new Error("Bad Request: group chat was upgraded to a supergroup chat");
          err.parameters = { migrate_to_chat_id: Number(kMigratedSupergroup) };
          throw err;
        }
        return true;
      }),
    };
    const groups2 = createTelegramGroups({
      openclawDir: OPENCLAW_DIR,
      rootDir: kRootDir,
      telegramApi: telegramApiRemove,
      validatePatch: async () => ({ ok: true }),
      sleep: async () => {},
      log: () => {},
    });
    const oldRow2 = groups2.list().groups.find((g) => g.groupId === kOldBasicGroup);
    await expect(
      groups2.setPolicy({
        groupId: kOldBasicGroup,
        body: { mode: "blocked", convert: true },
        ifMatch: oldRow2.revision,
      }),
    ).rejects.toMatchObject({
      code: "telegram_not_configured",
      status: 409,
    });
  });

  it("keeps list() and plan() in agreement for migrated supergroups before syncOwners() runs", async () => {
    writeConfig(
      baseConfig({
        telegram: {
          groups: {
            [kOldBasicGroup]: { enabled: true, groupPolicy: "open" },
            [kUnrelatedBlockedGroup]: { enabled: false },
          },
        },
      }),
    );
    const groups = createTelegramGroups({
      openclawDir: OPENCLAW_DIR,
      rootDir: kRootDir,
      validatePatch: async () => ({ ok: true }),
      sleep: async () => {},
      log: () => {},
    });
    const oldRev = groups.list().groups.find((g) => g.groupId === kOldBasicGroup).revision;
    await groups.setPolicy({
      groupId: kOldBasicGroup,
      body: { mode: "approved", convert: true, title: "Synthetic Forum" },
      ifMatch: oldRev,
    });
    const approvedEntry = readConfig().channels.telegram.groups[kOldBasicGroup];

    // Record migration while openclaw.json is temporarily unreadable, then recover with OpenClaw's migrated entry
    fs.writeFileSync(path.join(OPENCLAW_DIR, "openclaw.json"), "{ broken");
    expect(() => groups.noteMigration({ oldGroupId: kOldBasicGroup, newGroupId: kMigratedSupergroup })).toThrow();
    writeConfig(
      baseConfig({
        telegram: {
          groups: {
            [kMigratedSupergroup]: approvedEntry,
            [kUnrelatedBlockedGroup]: { enabled: false },
          },
        },
      }),
    );

    // Before syncOwners() runs, list() and plan() must agree on mode, revision, and allow editing without convert:true
    const listed = groups.list().groups.find((g) => g.groupId === kMigratedSupergroup);
    expect(listed.mode).toBe("approved");
    const planned = groups.plan({ groupId: kMigratedSupergroup, body: { mode: "silent" } });
    expect(planned.currentMode).toBe("approved");
    expect(planned.revision).toBe(listed.revision);

    const saved = await groups.setPolicy({
      groupId: kMigratedSupergroup,
      body: { mode: "silent" },
      ifMatch: listed.revision,
    });
    expect(saved.changed).toBe(true);
    expect(saved.mode).toBe("silent");
    const afterState = readState({ rootDir: kRootDir });
    expect(afterState.groups[kMigratedSupergroup]?.mode).toBe("silent");
    expect(afterState.groups[kOldBasicGroup]).toBeUndefined();
  });

  it("preserves queued join-watch migrations across >3 ticks while rules file is unreadable and transfers block once fixed", async () => {
    const logDir = fs.mkdtempSync(path.join(os.tmpdir(), "alphaclaw-tg-unreadable-mig-"));
    const logFile = path.join(logDir, "openclaw-2026-12-20.log");
    const rulesPath = resolveStatePaths(kRootDir).statePath;
    try {
      writeConfig({
        ...baseConfig({
          telegram: {
            groups: {
              [kOldBasicGroup]: { enabled: false },
              [kUnrelatedBlockedGroup]: { enabled: false },
            },
          },
        }),
        logging: { file: logFile },
      });
      const groups = createTelegramGroups({
        openclawDir: OPENCLAW_DIR,
        rootDir: kRootDir,
        telegramApi: { leaveChat: vi.fn(async () => true) },
        validatePatch: async () => ({ ok: true }),
        sleep: async () => {},
        log: () => {},
      });
      const oldRev = groups.list().groups.find((g) => g.groupId === kOldBasicGroup).revision;
      await groups.setPolicy({
        groupId: kOldBasicGroup,
        body: { mode: "blocked", convert: true },
        ifMatch: oldRev,
      });
      const savedRules = fs.readFileSync(rulesPath, "utf8");

      // Corrupt rules file and emit migration log line; run 5 ticks (> kMaxJoinAttempts=3)
      fs.writeFileSync(rulesPath, "{ corrupt rules");
      fs.writeFileSync(
        logFile,
        tslogTelegramLine('[telegram] Group migrated: "Blocked Forum" -4000000001 -> -1009999000001') + "\n",
      );
      const watcher = createTelegramJoinWatch({
        groups,
        openclawDir: OPENCLAW_DIR,
        rootDir: kRootDir,
        log: () => {},
      });
      for (let i = 0; i < 5; i += 1) {
        const res = await watcher.tick();
        expect(res.failed).toBe(true);
      }

      // Restore rules file: queued migration must still be present and transfer the block to the supergroup
      fs.writeFileSync(rulesPath, savedRules);
      const recovered = await watcher.tick();
      expect(recovered.failed).toBeUndefined();
      expect(recovered.migrations).toBe(1);

      const finalState = readState({ rootDir: kRootDir });
      expect(finalState.migrations[kOldBasicGroup]?.to).toBe(kMigratedSupergroup);
      expect(finalState.groups[kMigratedSupergroup]?.mode).toBe("blocked");
    } finally {
      fs.rmSync(logDir, { recursive: true, force: true });
    }
  });

  it("transfers blocked/pendingBlockAt origin records in syncOwners() and aborts cleanly if migration lands during validatePatch()", async () => {
    // Part A: syncOwners() must transfer blocked origin even when oldId is already absent from openclaw.json
    writeConfig(
      baseConfig({
        telegram: {
          groups: {
            [kUnrelatedBlockedGroup]: { enabled: false },
          },
        },
      }),
    );
    const rulesPath = resolveStatePaths(kRootDir).statePath;
    fs.mkdirSync(path.dirname(rulesPath), { recursive: true });
    fs.writeFileSync(
      rulesPath,
      JSON.stringify({
        version: 1,
        owners: [kOwner],
        groups: {
          [kOldBasicGroup]: { mode: "blocked", blockedAt: "2026-12-20T17:00:00.000Z" },
        },
        blockedSenders: [],
        seen: {},
        migrations: {
          [kOldBasicGroup]: { to: kMigratedSupergroup, title: "Migrated Blocked", at: "2026-12-20T17:05:00.000Z" },
        },
      }),
    );
    const groupsA = createTelegramGroups({
      openclawDir: OPENCLAW_DIR,
      rootDir: kRootDir,
      validatePatch: async () => ({ ok: true }),
      log: () => {},
    });
    groupsA.syncOwners();
    const stateA = readState({ rootDir: kRootDir });
    expect(stateA.groups[kMigratedSupergroup]?.mode).toBe("blocked");
    expect(stateA.groups[kMigratedSupergroup]?.migratedFrom).toBe(kOldBasicGroup);
    expect(stateA.groups[kOldBasicGroup]).toBeUndefined();

    // Part B: migration landing during async validatePatch() must reject with 409 group_migrated without stranding pendingBlockAt
    resetState();
    writeConfig(
      baseConfig({
        telegram: {
          groups: {
            [kOldBasicGroup]: { enabled: true, groupPolicy: "open" },
            [kUnrelatedBlockedGroup]: { enabled: false },
          },
        },
      }),
    );
    let groupsB;
    groupsB = createTelegramGroups({
      openclawDir: OPENCLAW_DIR,
      rootDir: kRootDir,
      telegramApi: { leaveChat: vi.fn(async () => true) },
      validatePatch: async () => {
        groupsB.noteMigration({ oldGroupId: kOldBasicGroup, newGroupId: kMigratedSupergroup });
        return { ok: true };
      },
      log: () => {},
    });
    const revB = groupsB.list().groups.find((g) => g.groupId === kOldBasicGroup).revision;
    await expect(
      groupsB.setPolicy({
        groupId: kOldBasicGroup,
        body: { mode: "blocked", convert: true },
        ifMatch: revB,
      }),
    ).rejects.toMatchObject({
      code: "group_migrated",
      status: 409,
      extra: { migratedTo: kMigratedSupergroup },
    });
    const stateB = readState({ rootDir: kRootDir });
    expect(stateB.groups[kOldBasicGroup]?.pendingBlockAt).toBeUndefined();
    expect(stateB.groups[kMigratedSupergroup]?.pendingBlockAt).toBeUndefined();
  });

  it("allows retrying a blocked save to clear stranded pendingBlockAt even when canonical mode is already blocked", async () => {
    writeConfig(
      baseConfig({
        telegram: {
          groups: {
            [kMigratedSupergroup]: { enabled: false },
            [kUnrelatedBlockedGroup]: { enabled: false },
          },
        },
      }),
    );
    const rulesPath = resolveStatePaths(kRootDir).statePath;
    fs.mkdirSync(path.dirname(rulesPath), { recursive: true });
    fs.writeFileSync(
      rulesPath,
      JSON.stringify({
        version: 1,
        owners: [kOwner],
        groups: {
          [kMigratedSupergroup]: {
            mode: "blocked",
            hash: shortHash({ enabled: false }),
            blockedAt: "2026-12-20T17:00:00.000Z",
            pendingBlockAt: "2026-12-20T17:01:00.000Z",
          },
        },
        blockedSenders: [],
        seen: {},
        migrations: {},
      }),
    );
    const groups = createTelegramGroups({
      openclawDir: OPENCLAW_DIR,
      rootDir: kRootDir,
      telegramApi: { leaveChat: vi.fn(async () => true) },
      validatePatch: async () => ({ ok: true }),
      log: () => {},
    });
    const row = groups.list().groups.find((g) => g.groupId === kMigratedSupergroup);
    expect(row.mode).toBe("blocked");
    expect(row.pendingBlockAt).toBe("2026-12-20T17:01:00.000Z");

    const planned = groups.plan({ groupId: kMigratedSupergroup, body: { mode: "blocked" } });
    expect(planned.unchanged).toBe(false);

    const saved = await groups.setPolicy({
      groupId: kMigratedSupergroup,
      body: { mode: "blocked" },
      ifMatch: row.revision,
    });
    expect(saved.changed).toBe(true);
    expect(readState({ rootDir: kRootDir }).groups[kMigratedSupergroup]?.pendingBlockAt).toBeUndefined();
  });
});
