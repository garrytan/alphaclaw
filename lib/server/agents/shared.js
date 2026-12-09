const path = require("path");
const {
  readOpenclawConfigForWrite,
  updateOpenclawConfig,
  writeOpenclawConfig,
} = require("../openclaw-config");
const { ensureCodexRuntimePlugin } = require("../codex-runtime-config");
const {
  kMemoryCorePluginId,
  ensurePluginAllowed: ensurePluginAllowlistEntry,
} = require("../plugin-config");
const { resolveDefaultAgentId } = require("../openclaw-config-migrations");
const { readChannelAllowEntriesByAccount } = require("../openclaw-state-era");
const { quoteShellArg } = require("../utils/shell");

const kDefaultAgentId = "main";
const kAgentIdPattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const kChannelAccountIdPattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const kDefaultWorkspaceBasename = "workspace";
const kWorkspaceFolderPattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const kDefaultAgentFiles = ["SOUL.md", "AGENTS.md", "USER.md", "IDENTITY.md"];
const kChannelEnvKeys = {
  telegram: "TELEGRAM_BOT_TOKEN",
  discord: "DISCORD_BOT_TOKEN",
  slack: "SLACK_BOT_TOKEN",
  whatsapp: "WHATSAPP_OWNER_NUMBER",
  clickclack: "CLICKCLACK_BOT_TOKEN",
};
const kChannelExtraEnvKeys = {
  slack: ["SLACK_APP_TOKEN"],
};
const kChannelTokenFields = {
  telegram: "botToken",
  discord: "token",
  slack: "botToken",
  clickclack: "token",
  // WhatsApp uses owner number, not a bot token field
};
const kChannelExtraTokenFields = {
  slack: ["appToken"],
};
const kChannelLabels = {
  telegram: "Telegram",
  discord: "Discord",
  slack: "Slack",
  whatsapp: "WhatsApp",
  clickclack: "ClickClack",
};
const kChannelProviderAliases = {
  wa: "whatsapp",
  "whats-app": "whatsapp",
  whats_app: "whatsapp",
  "whats app": "whatsapp",
};
const kMaskedChannelToken = "********";

const shellEscapeArg = (value) => quoteShellArg(value, { strategy: "single" });

const resolveCredentialsDirPath = ({ OPENCLAW_DIR }) =>
  path.join(OPENCLAW_DIR, "credentials");

const resolveWhatsAppCredentialCandidatePaths = ({
  OPENCLAW_DIR,
  accountId,
}) => {
  const credentialsDir = resolveCredentialsDirPath({ OPENCLAW_DIR });
  const resolvedCredentialsDir = path.resolve(credentialsDir);
  const normalizedAccountId = normalizeChannelAccountId(accountId);
  return [
    path.join(credentialsDir, "whatsapp", normalizedAccountId, "creds.json"),
    ...(normalizedAccountId === "default"
      ? [path.join(credentialsDir, "creds.json")]
      : []),
  ].filter((candidatePath) => {
    // Defense-in-depth (H5): accountId can also arrive config-derived (via
    // readPairedCountsByAccount), so drop any candidate that escapes the
    // credentials dir even if a caller skipped isValidChannelAccountId.
    const resolved = path.resolve(candidatePath);
    return (
      resolved === resolvedCredentialsDir ||
      resolved.startsWith(`${resolvedCredentialsDir}${path.sep}`)
    );
  });
};

const hasSavedWhatsAppCredentials = ({
  fsImpl,
  OPENCLAW_DIR,
  accountId,
}) => {
  const candidatePaths = resolveWhatsAppCredentialCandidatePaths({
    OPENCLAW_DIR,
    accountId,
  });
  const matches = candidatePaths.map((targetPath) => {
    try {
      const exists = !!String(fsImpl.readFileSync(targetPath, "utf8") || "").trim();
      return { path: targetPath, exists };
    } catch (error) {
      return {
        path: targetPath,
        exists: false,
        error: String(error?.message || error || "read failed"),
      };
    }
  });
  return matches.some((entry) => entry.exists);
};

const resolveAgentWorkspacePath = ({ OPENCLAW_DIR, agentId }) =>
  path.join(
    OPENCLAW_DIR,
    agentId === kDefaultAgentId
      ? kDefaultWorkspaceBasename
      : `${kDefaultWorkspaceBasename}-${agentId}`,
  );

const resolveAgentDirPath = ({ OPENCLAW_DIR, agentId }) =>
  path.join(OPENCLAW_DIR, "agents", agentId, "agent");

// Fail-closed read (H10): these configs are read to be mutated and written
// back (bindings/agents/channels). readOpenclawConfig({fallback:{}}) swallowed
// a JSON5/$include/transient-EACCES config as {}, so the paired saveConfig then
// wiped every channel/binding/hook/auth. readOpenclawConfigForWrite returns {}
// only for a genuinely missing file (ENOENT) and throws OpenclawConfigReadError
// on an existing-but-unparseable one — the route handlers surface that as an
// explicit error instead of a silent data-destroying no-op.
const loadConfig = ({ fsImpl, OPENCLAW_DIR }) =>
  readOpenclawConfigForWrite({
    fsModule: fsImpl,
    openclawDir: OPENCLAW_DIR,
  });

const saveConfig = ({ fsImpl, OPENCLAW_DIR, config }) => {
  ensureCodexRuntimePlugin(config);
  writeOpenclawConfig({
    fsModule: fsImpl,
    openclawDir: OPENCLAW_DIR,
    config,
    spacing: 2,
  });
};

const isPlainObject = (value) =>
  !!value && typeof value === "object" && !Array.isArray(value);

// Undo a failed channel create's env writes on the CURRENT env file: only the
// keys the create wrote go back to their pre-create value. Writing the whole
// pre-create list back also dropped every variable saved while the create's
// CLI calls ran (another channel's token, a key saved on the Envars page).
const restoreChannelCreateEnvVars = ({ currentEnvVars, previousEnvVars, keys }) => {
  const keyOf = (entry) => String(entry?.key || "").trim();
  const written = new Set((keys || []).map((key) => String(key || "").trim()).filter(Boolean));
  const current = Array.isArray(currentEnvVars) ? currentEnvVars : [];
  const previous = Array.isArray(previousEnvVars) ? previousEnvVars : [];
  const currentByKey = new Map(current.map((entry) => [keyOf(entry), entry]));
  const previousKeys = new Set(previous.map(keyOf));
  return [
    ...previous.flatMap((entry) => {
      const key = keyOf(entry);
      if (written.has(key)) return [entry];
      return currentByKey.has(key) ? [currentByKey.get(key)] : [];
    }),
    ...current.filter((entry) => !written.has(keyOf(entry)) && !previousKeys.has(keyOf(entry))),
  ];
};

// Undo a failed channel create on the CURRENT openclaw.json, under the config
// lock: only what the create wrote goes back to its snapshot value (the
// provider's channel block, plugin entry and allow-list slot, and the binding
// it added). Writing the whole pre-create snapshot back also reverted every
// edit made while the create's CLI calls and restart ran, an operator's
// mcp.servers entry included.
const rollbackChannelCreate = ({
  fsImpl,
  OPENCLAW_DIR,
  previousConfig,
  provider,
  accountId,
}) =>
  updateOpenclawConfig({
    fsModule: fsImpl,
    openclawDir: OPENCLAW_DIR,
    mutate: (cfg) => {
      const previous = isPlainObject(previousConfig) ? previousConfig : {};
      const restoreChild = (parent, previousParent, key) => {
        if (isPlainObject(previousParent) && key in previousParent) {
          parent[key] = cloneJson(previousParent[key]);
        } else {
          delete parent[key];
        }
      };
      if (isPlainObject(cfg.channels)) {
        restoreChild(cfg.channels, previous.channels, provider);
        if (!Object.keys(cfg.channels).length && !("channels" in previous)) {
          delete cfg.channels;
        }
      }
      if (isPlainObject(cfg.plugins)) {
        const previousPlugins = isPlainObject(previous.plugins) ? previous.plugins : {};
        if (isPlainObject(cfg.plugins.entries)) {
          restoreChild(cfg.plugins.entries, previousPlugins.entries, provider);
          if (!Object.keys(cfg.plugins.entries).length && !("entries" in previousPlugins)) {
            delete cfg.plugins.entries;
          }
        }
        const previousAllow = Array.isArray(previousPlugins.allow) ? previousPlugins.allow : [];
        const wasAllowed = previousAllow.includes(provider);
        if (Array.isArray(cfg.plugins.allow) && !wasAllowed) {
          cfg.plugins.allow = cfg.plugins.allow.filter(
            (entry) => entry !== provider && (entry !== kMemoryCorePluginId || previousAllow.includes(kMemoryCorePluginId)),
          );
          if (!cfg.plugins.allow.length && !("allow" in previousPlugins)) {
            delete cfg.plugins.allow;
          }
        }
        if (!Object.keys(cfg.plugins).length && !("plugins" in previous)) {
          delete cfg.plugins;
        }
      }
      if (Array.isArray(cfg.bindings)) {
        const createdMatch = normalizeBindingMatch({ channel: provider, accountId });
        const previousBindings = Array.isArray(previous.bindings) ? previous.bindings : [];
        const isCreatedBinding = (binding) => {
          try {
            return matchesBinding(binding?.match || {}, createdMatch);
          } catch {
            return false;
          }
        };
        cfg.bindings = cfg.bindings.filter(
          (binding) =>
            !isCreatedBinding(binding) ||
            previousBindings.some(
              (entry) => JSON.stringify(entry) === JSON.stringify(binding),
            ),
        );
        if (!cfg.bindings.length && !("bindings" in previous)) delete cfg.bindings;
      }
    },
  });

const ensurePluginAllowed = ({ cfg, pluginKey }) => {
  const normalizedPluginKey = String(pluginKey || "").trim();
  if (!normalizedPluginKey) return;
  if (!cfg.plugins || typeof cfg.plugins !== "object") cfg.plugins = {};
  if (!cfg.plugins.entries || typeof cfg.plugins.entries !== "object") {
    cfg.plugins.entries = {};
  }
  ensurePluginAllowlistEntry({ cfg, pluginKey: normalizedPluginKey });
  cfg.plugins.entries[normalizedPluginKey] = {
    ...(cfg.plugins.entries[normalizedPluginKey] &&
    typeof cfg.plugins.entries[normalizedPluginKey] === "object"
      ? cfg.plugins.entries[normalizedPluginKey]
      : {}),
    enabled: true,
  };
};

const normalizeAgentsList = ({ list }) =>
  (Array.isArray(list) ? list : [])
    .filter((entry) => entry && typeof entry === "object")
    .map((entry) => ({ ...entry }));

const cloneJson = (value) => JSON.parse(JSON.stringify(value));
const isEnvRef = (value) =>
  /^\$\{[A-Z_][A-Z0-9_]*\}$/.test(String(value || "").trim());

const normalizePeerMatch = (value) => {
  if (!value || typeof value !== "object") return undefined;
  const kind = String(value.kind || "").trim();
  const id = String(value.id || "").trim();
  if (!kind || !id) return undefined;
  return { kind, id };
};

const normalizeBindingMatch = (input = {}) => {
  const channel = String(input.channel || "").trim();
  if (!channel) {
    throw new Error("Binding channel is required");
  }
  const accountId = String(input.accountId || "").trim();
  const guildId = String(input.guildId || "").trim();
  const teamId = String(input.teamId || "").trim();
  const peer = normalizePeerMatch(input.peer);
  const parentPeer = normalizePeerMatch(input.parentPeer);
  const roles = Array.isArray(input.roles)
    ? input.roles.map((entry) => String(entry || "").trim()).filter(Boolean)
    : [];
  return {
    channel,
    ...(accountId ? { accountId } : {}),
    ...(guildId ? { guildId } : {}),
    ...(teamId ? { teamId } : {}),
    ...(peer ? { peer } : {}),
    ...(parentPeer ? { parentPeer } : {}),
    ...(roles.length > 0 ? { roles } : {}),
  };
};

const toComparableBindingMatch = (input = {}) => {
  const match = normalizeBindingMatch(input);
  return {
    ...match,
    ...(match.accountId ? {} : { accountId: "default" }),
  };
};

const matchesBinding = (left, right) =>
  JSON.stringify(toComparableBindingMatch(left)) ===
  JSON.stringify(toComparableBindingMatch(right));

// Reserved object-key names are never identifiers: both validators guard
// values that become openclaw.json keys and path segments (fix wave F084).
const kReservedIdentifierNames = new Set(["__proto__", "constructor", "prototype"]);

const isValidChannelAccountId = (value) => {
  const id = String(value || "").trim();
  return kChannelAccountIdPattern.test(id) && !kReservedIdentifierNames.has(id);
};

const normalizeChannelProvider = (value) => {
  const provider = String(value || "")
    .trim()
    .toLowerCase();
  if (!provider || !kChannelEnvKeys[provider]) {
    throw new Error(`Unsupported channel provider "${provider}"`);
  }
  return provider;
};

const deriveChannelEnvKey = ({ provider, accountId }) => {
  const envKey = kChannelEnvKeys[normalizeChannelProvider(provider)];
  const normalizedAccountId = String(accountId || "").trim();
  if (!normalizedAccountId || normalizedAccountId === "default") return envKey;
  return `${envKey}_${normalizedAccountId.replace(/-/g, "_").toUpperCase()}`;
};

const deriveChannelExtraEnvKeys = ({ provider, accountId }) => {
  const normalizedProvider = normalizeChannelProvider(provider);
  const baseEnvKeys = Array.isArray(kChannelExtraEnvKeys[normalizedProvider])
    ? kChannelExtraEnvKeys[normalizedProvider]
    : [];
  const normalizedAccountId = String(accountId || "").trim();
  if (!normalizedAccountId || normalizedAccountId === "default") {
    return [...baseEnvKeys];
  }
  const suffix = normalizedAccountId.replace(/-/g, "_").toUpperCase();
  return baseEnvKeys.map((baseKey) => `${baseKey}_${suffix}`);
};

const getConfiguredChannelEnvKeys = (cfg) => {
  const keys = new Set();
  const channels =
    cfg?.channels && typeof cfg.channels === "object" ? cfg.channels : {};
  for (const [provider, providerConfig] of Object.entries(channels)) {
    if (!kChannelEnvKeys[provider]) continue;
    const accounts =
      providerConfig?.accounts && typeof providerConfig.accounts === "object"
        ? providerConfig.accounts
        : {};
    for (const accountId of Object.keys(accounts)) {
      keys.add(deriveChannelEnvKey({ provider, accountId }));
      const extraEnvKeys = deriveChannelExtraEnvKeys({ provider, accountId });
      for (const extraEnvKey of extraEnvKeys) {
        keys.add(extraEnvKey);
      }
    }
    if (Object.keys(accounts).length === 0 && providerConfig?.enabled) {
      keys.add(kChannelEnvKeys[provider]);
      for (const extraEnvKey of deriveChannelExtraEnvKeys({
        provider,
        accountId: "default",
      })) {
        keys.add(extraEnvKey);
      }
    }
  }
  return keys;
};

const assertActiveChannelTokenEnvVars = ({ cfg, envVars }) => {
  const envMap = new Map(
    (Array.isArray(envVars) ? envVars : [])
      .map((entry) => [
        String(entry?.key || "").trim(),
        String(entry?.value || "").trim(),
      ])
      .filter(([key]) => key),
  );
  const channels =
    cfg?.channels && typeof cfg.channels === "object" ? cfg.channels : {};
  for (const [provider, providerConfig] of Object.entries(channels)) {
    if (!kChannelEnvKeys[provider]) continue;
    if (providerConfig?.enabled === false) continue;
    const normalizedProviderConfig = normalizeChannelConfig({
      provider,
      channelConfig: providerConfig,
    });
    const accounts =
      normalizedProviderConfig.accounts &&
      typeof normalizedProviderConfig.accounts === "object"
        ? normalizedProviderConfig.accounts
        : {};
    const accountEntries =
      Object.keys(accounts).length > 0
        ? Object.entries(accounts)
        : [["default", {}]];
    for (const [accountId, accountConfig] of accountEntries) {
      if (accountConfig?.enabled === false) continue;
      const envKey = deriveChannelEnvKey({ provider, accountId });
      const envValue = String(envMap.get(envKey) || "").trim();
      if (!envValue) {
        throw new Error(
          `Missing required channel token env var ${envKey} for active channel ${provider}/${accountId}`,
        );
      }
      const extraEnvKeys = deriveChannelExtraEnvKeys({ provider, accountId });
      for (const extraEnvKey of extraEnvKeys) {
        const extraEnvValue = String(envMap.get(extraEnvKey) || "").trim();
        if (!extraEnvValue) {
          throw new Error(
            `Missing required channel token env var ${extraEnvKey} for active channel ${provider}/${accountId}`,
          );
        }
      }
    }
  }
};

const normalizeChannelConfig = ({ provider, channelConfig }) => {
  const normalizedProvider = normalizeChannelProvider(provider);
  const nextConfig =
    channelConfig && typeof channelConfig === "object"
      ? cloneJson(channelConfig)
      : {};
  const existingAccounts =
    nextConfig.accounts && typeof nextConfig.accounts === "object"
      ? { ...nextConfig.accounts }
      : {};
  const tokenField = kChannelTokenFields[normalizedProvider];
  const extraTokenFields = Array.isArray(
    kChannelExtraTokenFields[normalizedProvider],
  )
    ? kChannelExtraTokenFields[normalizedProvider]
    : [];
  if (Object.keys(existingAccounts).length > 0) {
    if (tokenField || extraTokenFields.length > 0) {
      for (const [accountId, accountConfig] of Object.entries(
        existingAccounts,
      )) {
        if (!accountConfig || typeof accountConfig !== "object") continue;
        const nextAccountConfig = { ...accountConfig };
        const rawTokenFieldValue = String(
          nextAccountConfig[tokenField] || "",
        ).trim();
        if (rawTokenFieldValue && !isEnvRef(rawTokenFieldValue)) {
          nextAccountConfig[tokenField] = `\${${deriveChannelEnvKey({
            provider: normalizedProvider,
            accountId,
          })}}`;
        }
        const extraEnvKeys = deriveChannelExtraEnvKeys({
          provider: normalizedProvider,
          accountId,
        });
        extraTokenFields.forEach((fieldName, index) => {
          const rawValue = String(nextAccountConfig[fieldName] || "").trim();
          if (!rawValue) return;
          if (isEnvRef(rawValue)) return;
          if (!extraEnvKeys[index]) return;
          nextAccountConfig[fieldName] = `\${${extraEnvKeys[index]}}`;
        });
        existingAccounts[accountId] = nextAccountConfig;
      }
    }
    nextConfig.accounts = existingAccounts;
    return nextConfig;
  }

  const defaultAccountConfig = {};
  for (const [key, value] of Object.entries(nextConfig)) {
    if (key === "enabled" || key === "accounts" || key === "defaultAccount")
      continue;
    defaultAccountConfig[key] = cloneJson(value);
    delete nextConfig[key];
  }

  const defaultTokenEnvRef = `\${${deriveChannelEnvKey({
    provider: normalizedProvider,
    accountId: "default",
  })}}`;
  if (tokenField && defaultAccountConfig[tokenField]) {
    const rawTokenFieldValue = String(
      defaultAccountConfig[tokenField] || "",
    ).trim();
    if (rawTokenFieldValue && !isEnvRef(rawTokenFieldValue)) {
      defaultAccountConfig[tokenField] = defaultTokenEnvRef;
    }
  }
  const defaultExtraEnvKeys = deriveChannelExtraEnvKeys({
    provider: normalizedProvider,
    accountId: "default",
  });
  extraTokenFields.forEach((fieldName, index) => {
    const rawValue = String(defaultAccountConfig[fieldName] || "").trim();
    if (!rawValue) return;
    if (isEnvRef(rawValue)) return;
    if (!defaultExtraEnvKeys[index]) return;
    defaultAccountConfig[fieldName] = `\${${defaultExtraEnvKeys[index]}}`;
  });
  if (
    Object.keys(defaultAccountConfig).length > 0 ||
    defaultAccountConfig[tokenField]
  ) {
    nextConfig.accounts = { default: defaultAccountConfig };
    if (!String(nextConfig.defaultAccount || "").trim()) {
      nextConfig.defaultAccount = "default";
    }
  } else {
    nextConfig.accounts = {};
  }
  return nextConfig;
};

const appendBindingToConfig = ({ cfg, agentId, match }) => {
  const normalizedAgentId = String(agentId || "").trim();
  const existingBindings = Array.isArray(cfg.bindings) ? cfg.bindings : [];
  const conflictingBinding = existingBindings.find((binding) =>
    matchesBinding(binding?.match || {}, match),
  );
  if (conflictingBinding) {
    const conflictingAgentId = String(conflictingBinding.agentId || "").trim();
    if (conflictingAgentId === normalizedAgentId) {
      return cloneJson(conflictingBinding);
    }
    throw new Error(
      `Binding already assigned to agent "${conflictingAgentId}"`,
    );
  }
  const nextBinding = {
    agentId: normalizedAgentId,
    match,
  };
  cfg.bindings = [...existingBindings, nextBinding];
  return cloneJson(nextBinding);
};

const buildBindingSpec = ({ provider, accountId }) => {
  const channel = normalizeChannelProvider(provider);
  const normalizedAccountId = String(accountId || "").trim();
  return normalizedAccountId ? `${channel}:${normalizedAccountId}` : channel;
};

const hasLegacyDefaultChannelAccount = ({ config }) =>
  Object.keys(config || {}).some(
    (entry) =>
      entry !== "accounts" && entry !== "defaultAccount" && entry !== "enabled",
  );

const normalizeChannelAccountId = (value) =>
  String(value || "").trim() || "default";

const resolveCredentialPairingAccountId = ({ channelId, fileName }) => {
  const prefix = `${String(channelId || "").trim()}-`;
  const suffix = "-allowFrom.json";
  const rawFileName = String(fileName || "").trim();
  if (!rawFileName.startsWith(prefix) || !rawFileName.endsWith(suffix)) {
    return "";
  }
  const rawAccountId = rawFileName.slice(prefix.length, -suffix.length);
  return normalizeChannelAccountId(rawAccountId);
};

const hasImplicitWhatsAppSelfPairing = ({
  fsImpl,
  OPENCLAW_DIR,
  channelId,
  accountId,
  accountConfig,
}) => {
  if (String(channelId || "").trim() !== "whatsapp") return false;
  if (!accountConfig || typeof accountConfig !== "object") return false;
  if (accountConfig.selfChatMode === false) return false;
  if (String(accountConfig.dmPolicy || "").trim().toLowerCase() === "disabled") {
    return false;
  }
  return hasSavedWhatsAppCredentials({
    fsImpl,
    OPENCLAW_DIR,
    accountId,
  });
};

const readPairedCountsByAccount = ({
  fsImpl,
  OPENCLAW_DIR,
  channelId,
  accountIds,
  config,
}) => {
  const counts = new Map(
    (Array.isArray(accountIds) ? accountIds : []).map((accountId) => [
      normalizeChannelAccountId(accountId),
      0,
    ]),
  );
  const credentialsDir = resolveCredentialsDirPath({ OPENCLAW_DIR });
  // openclaw >= 2026.9.1-beta.1 imports the *-allowFrom.json files into the
  // state db and deletes them — UNION the sqlite entries with whatever files
  // remain (a per-source sum would double-count identical ids during the
  // brief import-overlap window). Entries are collected into per-account
  // sets across both sources, then counted once below.
  const pairedEntriesByAccount = new Map(
    Array.from(counts.keys()).map((accountId) => [accountId, new Set()]),
  );
  try {
    if (String(channelId || "").trim() !== "whatsapp") {
      const sqliteEntries = readChannelAllowEntriesByAccount({
        openclawDir: OPENCLAW_DIR,
        channel: channelId,
      });
      for (const [accountId, entries] of sqliteEntries) {
        const target = pairedEntriesByAccount.get(accountId);
        if (!target) continue;
        for (const entry of entries) target.add(String(entry).trim());
      }
    }
  } catch {}
  try {
    if (String(channelId || "").trim() !== "whatsapp") {
      const files = fsImpl
        .readdirSync(credentialsDir)
        .filter(
          (fileName) =>
            String(fileName || "").startsWith(
              `${String(channelId || "").trim()}-`,
            ) && String(fileName || "").endsWith("-allowFrom.json"),
        );
      for (const fileName of files) {
        const accountId = resolveCredentialPairingAccountId({
          channelId,
          fileName,
        });
        if (!accountId || !counts.has(accountId)) continue;
        const filePath = path.join(credentialsDir, fileName);
        const parsed = JSON.parse(fsImpl.readFileSync(filePath, "utf8"));
        const allowFrom = Array.isArray(parsed?.allowFrom) ? parsed.allowFrom : [];
        const target = pairedEntriesByAccount.get(accountId);
        for (const id of allowFrom) {
          const value = String(id ?? "").trim();
          if (value) target?.add(value);
        }
      }
    }
  } catch {}
  for (const [accountId, entries] of pairedEntriesByAccount) {
    if (entries.size === 0) continue;
    counts.set(accountId, Number(counts.get(accountId) || 0) + entries.size);
  }

  for (const accountId of counts.keys()) {
    const accountConfig =
      accountId === "default" &&
      !(config.accounts && typeof config.accounts === "object")
        ? config
        : config.accounts?.[accountId] || {};
    if (String(channelId || "").trim() === "whatsapp") {
      if (!hasSavedWhatsAppCredentials({ fsImpl, OPENCLAW_DIR, accountId })) {
        continue;
      }
    }
    const inlineAllowFrom = accountConfig?.allowFrom;
    if (!Array.isArray(inlineAllowFrom)) continue;
    counts.set(
      accountId,
      Number(counts.get(accountId) || 0) + inlineAllowFrom.length,
    );
  }

  for (const accountId of counts.keys()) {
    if (Number(counts.get(accountId) || 0) > 0) continue;
    const accountConfig =
      accountId === "default" &&
      !(config.accounts && typeof config.accounts === "object")
        ? config
        : config.accounts?.[accountId] || {};
    if (
      hasImplicitWhatsAppSelfPairing({
        fsImpl,
        OPENCLAW_DIR,
        channelId,
        accountId,
        accountConfig,
      })
    ) {
      counts.set(accountId, 1);
    }
  }

  return counts;
};

const listConfiguredChannelAccounts = ({ fsImpl, OPENCLAW_DIR, cfg }) => {
  const bindings = Array.isArray(cfg?.bindings) ? cfg.bindings : [];
  const boundAccountMap = new Map();
  for (const binding of bindings) {
    const match = binding?.match || {};
    const hasScopedFields =
      !!match.peer ||
      !!match.parentPeer ||
      !!String(match.guildId || "").trim() ||
      !!String(match.teamId || "").trim() ||
      (Array.isArray(match.roles) && match.roles.length > 0);
    if (hasScopedFields) continue;
    const channel = String(match.channel || "").trim();
    if (!channel) continue;
    const accountId = String(match.accountId || "").trim() || "default";
    const agentId = String(binding?.agentId || "").trim();
    if (!agentId) continue;
    const key = `${channel}:${accountId}`;
    if (!boundAccountMap.has(key)) {
      boundAccountMap.set(key, agentId);
    }
  }
  const channels =
    cfg?.channels && typeof cfg.channels === "object" ? cfg.channels : {};
  return Object.entries(channels)
    .map(([channelId, channelConfig]) => {
      if (!kChannelEnvKeys[String(channelId || "").trim()]) return null;
      const config =
        channelConfig && typeof channelConfig === "object" ? channelConfig : {};
      const accountsConfig =
        config.accounts && typeof config.accounts === "object"
          ? config.accounts
          : {};
      const accountIds = Object.keys(accountsConfig)
        .map((entry) => String(entry || "").trim())
        .filter(Boolean);
      const topLevelKeys = Object.keys(config).filter(
        (entry) =>
          entry !== "accounts" &&
          entry !== "defaultAccount" &&
          entry !== "enabled",
      );
      if (accountIds.length === 0 && topLevelKeys.length === 0) return null;
      const normalizedAccountIds = accountIds.includes("default")
        ? accountIds
        : topLevelKeys.length > 0
          ? ["default", ...accountIds]
          : accountIds;
      const pairedCounts = readPairedCountsByAccount({
        fsImpl,
        OPENCLAW_DIR,
        channelId,
        accountIds: normalizedAccountIds,
        config,
      });
      return {
        channel: String(channelId || "").trim(),
        accounts: normalizedAccountIds.map((accountId) => {
          const accountConfig =
            accountId === "default" && accountIds.length === 0
              ? config
              : accountsConfig?.[accountId] || {};
          return {
            id: accountId,
            name: String(accountConfig?.name || "").trim(),
            envKey: deriveChannelEnvKey({ provider: channelId, accountId }),
            boundAgentId:
              boundAccountMap.get(
                `${String(channelId || "").trim()}:${accountId}`,
              ) || "",
            paired: Number(pairedCounts.get(accountId) || 0),
            status:
              Number(pairedCounts.get(accountId) || 0) > 0
                ? "paired"
                : hasImplicitWhatsAppSelfPairing({
                    fsImpl,
                    OPENCLAW_DIR,
                    channelId,
                    accountId,
                    accountConfig,
                  })
                  ? "paired"
                  : "configured",
          };
        }),
      };
    })
    .filter(Boolean);
};

const getSafeStat = ({ fsImpl, targetPath }) => {
  try {
    if (typeof fsImpl.lstatSync === "function") {
      return fsImpl.lstatSync(targetPath);
    }
    if (typeof fsImpl.statSync === "function") {
      return fsImpl.statSync(targetPath);
    }
  } catch {}
  return null;
};

const calculatePathSizeBytes = ({ fsImpl, targetPath }) => {
  const stat = getSafeStat({ fsImpl, targetPath });
  if (!stat) return 0;
  if (typeof stat.isSymbolicLink === "function" && stat.isSymbolicLink())
    return 0;
  if (typeof stat.isFile === "function" && stat.isFile()) {
    return Number(stat.size || 0);
  }
  if (!(typeof stat.isDirectory === "function" && stat.isDirectory())) {
    return 0;
  }
  let entries = [];
  try {
    entries = fsImpl.readdirSync(targetPath) || [];
  } catch {
    return 0;
  }
  return entries.reduce(
    (total, entry) =>
      total +
      calculatePathSizeBytes({
        fsImpl,
        targetPath: path.join(targetPath, String(entry || "")),
      }),
    0,
  );
};

// No model: the implicit main agent runs agents.defaults.model. Copying the
// default in here persisted it as main's own model the first time a second
// agent was saved, so later default changes no longer reached main.
const getImplicitMainAgent = ({ OPENCLAW_DIR }) => {
  return {
    id: kDefaultAgentId,
    name: "Main Agent",
    workspace: resolveAgentWorkspacePath({
      OPENCLAW_DIR,
      agentId: kDefaultAgentId,
    }),
    agentDir: resolveAgentDirPath({ OPENCLAW_DIR, agentId: kDefaultAgentId }),
  };
};

// The in-memory roster always carries exactly one `default: true` marker for
// AlphaClaw's readers; the write boundary (canonicalizeAgentsForWrite) never
// persists it. On a 2026.10 explicit fleet the default is OpenClaw's recorded
// system agent and no implicit `main` is added (such fleets have no implicit
// agent — docs/gateway/config-agents.md).
const withNormalizedAgentsConfig = ({ OPENCLAW_DIR, cfg }) => {
  const nextCfg = cfg && typeof cfg === "object" ? { ...cfg } : {};
  const existingAgents =
    nextCfg.agents && typeof nextCfg.agents === "object" ? nextCfg.agents : {};
  const existingList = normalizeAgentsList({ list: existingAgents.list });
  const explicitFleet = existingAgents.ownership === "explicit";
  const hasMain = existingList.some(
    (entry) => String(entry.id || "").trim() === kDefaultAgentId,
  );
  const nextList =
    hasMain || (explicitFleet && existingList.length > 0)
      ? existingList
      : [getImplicitMainAgent({ OPENCLAW_DIR }), ...existingList];
  const defaultId = resolveDefaultAgentId({
    agents: { ...existingAgents, list: nextList },
  });
  nextCfg.agents = {
    ...existingAgents,
    list: nextList.map((entry) => ({
      ...entry,
      default: String(entry.id || "").trim() === defaultId,
    })),
  };
  return nextCfg;
};

const isValidAgentId = (value) => {
  const id = String(value || "").trim();
  return kAgentIdPattern.test(id) && !kReservedIdentifierNames.has(id);
};

const isValidWorkspaceFolder = (value) =>
  kWorkspaceFolderPattern.test(String(value || "").trim());

const resolveRequestedWorkspacePath = ({
  OPENCLAW_DIR,
  agentId,
  workspaceFolder,
}) => {
  const normalizedFolder = String(workspaceFolder || "").trim();
  if (!normalizedFolder)
    return resolveAgentWorkspacePath({ OPENCLAW_DIR, agentId });
  if (!isValidWorkspaceFolder(normalizedFolder)) {
    throw new Error(
      "Workspace folder must be lowercase letters, numbers, and hyphens only",
    );
  }
  return path.join(OPENCLAW_DIR, normalizedFolder);
};

const ensureAgentScaffold = ({
  fsImpl,
  agentId,
  workspacePath,
  OPENCLAW_DIR,
}) => {
  const agentDirPath = resolveAgentDirPath({ OPENCLAW_DIR, agentId });
  fsImpl.mkdirSync(workspacePath, { recursive: true });
  fsImpl.mkdirSync(agentDirPath, { recursive: true });
  for (const fileName of kDefaultAgentFiles) {
    const targetPath = path.join(workspacePath, fileName);
    if (fsImpl.existsSync(targetPath)) continue;
    fsImpl.writeFileSync(
      targetPath,
      `# ${fileName}\n\nCreated for agent "${agentId}".\n`,
    );
  }
  return {
    workspacePath,
    agentDirPath,
  };
};

module.exports = {
  kChannelEnvKeys,
  kChannelExtraEnvKeys,
  kDefaultAgentId,
  kChannelTokenFields,
  kChannelLabels,
  kMaskedChannelToken,
  shellEscapeArg,
  resolveCredentialsDirPath,
  resolveWhatsAppCredentialCandidatePaths,
  hasSavedWhatsAppCredentials,
  normalizeChannelAccountId,
  resolveCredentialPairingAccountId,
  hasImplicitWhatsAppSelfPairing,
  readPairedCountsByAccount,
  resolveAgentWorkspacePath,
  resolveAgentDirPath,
  loadConfig,
  saveConfig,
  rollbackChannelCreate,
  restoreChannelCreateEnvVars,
  ensurePluginAllowed,
  cloneJson,
  normalizeBindingMatch,
  matchesBinding,
  isValidChannelAccountId,
  normalizeChannelProvider,
  deriveChannelEnvKey,
  deriveChannelExtraEnvKeys,
  getConfiguredChannelEnvKeys,
  assertActiveChannelTokenEnvVars,
  normalizeChannelConfig,
  appendBindingToConfig,
  buildBindingSpec,
  hasLegacyDefaultChannelAccount,
  listConfiguredChannelAccounts,
  getSafeStat,
  calculatePathSizeBytes,
  withNormalizedAgentsConfig,
  isValidAgentId,
  resolveRequestedWorkspacePath,
  ensureAgentScaffold,
};
