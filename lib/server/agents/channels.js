const { GatewayMutationBlockedError, restartDeferredFields } = require("../gateway-mutation-policy");
const { isBoxLockError } = require("../box-lock");
const { isBobochangKidAgentId } = require("../../plugin/relay-guard/policy");

const {
  kChannelTokenFields,
  kChannelLabels,
  kMaskedChannelToken,
  shellEscapeArg,
  loadConfig,
  updateOpenclawConfig,
  ensureCodexRuntimePlugin,
  applyScopedEnvChanges,
  revertScopedEnvChanges,
  captureChannelCreatePluginRollback,
  rollbackChannelCreate,
  normalizeBindingMatch,
  matchesBinding,
  isValidChannelAccountId,
  normalizeChannelProvider,
  deriveChannelEnvKey,
  deriveChannelExtraEnvKeys,
  getConfiguredChannelEnvKeys,
  assertActiveChannelTokenEnvVars,
  hasSavedWhatsAppCredentials,
  normalizeChannelConfig,
  appendBindingToConfig,
  buildBindingSpec,
  hasLegacyDefaultChannelAccount,
  listConfiguredChannelAccounts,
  withNormalizedAgentsConfig,
  kChannelEnvKeys,
  kChannelExtraEnvKeys,
} = require("./shared");

const {
  readEnvFile: defaultReadEnvFile,
  readEnvFileStrict: defaultReadEnvFileStrict,
  writeEnvFile: defaultWriteEnvFile,
  updateEnvFile: defaultUpdateEnvFile,
} = require("../env");
const { createAsyncMutex } = require("../utils/async-mutex");
const { createRunStream } = require("../openclaw-run-stream");
const { resolveChannelCmdTimeoutMs } = require("../constants");
const { classifyRestartFailure } = require("../restart-failure-copy");

// Channel plugins whose `channels add` accepts a `${VAR}` token reference in
// place of the secret (measured on OpenClaw 2026.9.5).
const kEnvRefTokenProviders = new Set(["telegram", "discord", "slack"]);
const { deleteChannelPairingRows } = require("../openclaw-state-era");
const { createClickclackChannelSetup } = require("./channels/clickclack");
const { createChannelPairingCleanup } = require("./channels/pairing-cleanup");
const { createWhatsAppChannelAccounts } = require("./channels/whatsapp");

// A key any provider's deriveChannelEnvKey/deriveChannelExtraEnvKeys could have
// produced (base key, account-suffixed variant, or an extra key) — the only
// keys the orphan dedupe may treat as a stale channel credential (fix wave
// F091). Cross-provider on purpose: a token already living in another
// provider's configured key must still refuse ("already exists in …"), while an
// unrelated key that happens to hold the same secret is never touched.
const kChannelEnvKeyStems = [
  ...Object.values(kChannelEnvKeys),
  ...Object.values(kChannelExtraEnvKeys).flat(),
].filter(Boolean);
const isChannelEnvKeyShape = (key) =>
  kChannelEnvKeyStems.some((stem) => key === stem || key.startsWith(`${stem}_`));


const createChannelsDomain = ({
  fsImpl,
  OPENCLAW_DIR,
  readEnvFile,
  readEnvFileStrict = null,
  writeEnvFile,
  updateEnvFile = null,
  reloadEnv,
  restartGateway,
  clawCmd,
  // Env for argv-array CLI runs (guided ClickClack setup). Defaults keep older
  // callers/tests working; the server passes the real gatewayEnv.
  gatewayEnv = () => process.env,
  runStream = createRunStream(),
  mutationLock = createAsyncMutex(),
}) => {
  let createChannelAccountInProgress = false;

  // Fail-closed strict .env reader/updater for write and rollback paths:
  // when real env.js functions are wired (even if only readEnvFile/writeEnvFile
  // were passed), upgrade automatically to readEnvFileStrict / locked
  // updateEnvFile so an unreadable .env throws instead of wiping keys.
  const readEnvForWrite =
    typeof readEnvFileStrict === "function"
      ? readEnvFileStrict
      : readEnvFile === defaultReadEnvFile
        ? defaultReadEnvFileStrict
        : readEnvFile;

  const readEnvVarsStrict = () => {
    const vars = readEnvForWrite();
    if (!Array.isArray(vars)) {
      throw new Error("Environment file reader returned an invalid value");
    }
    return vars;
  };

  const runEnvUpdate = (mutator) => {
    if (typeof updateEnvFile === "function") {
      return updateEnvFile(mutator);
    }
    if (
      readEnvFile === defaultReadEnvFile &&
      writeEnvFile === defaultWriteEnvFile &&
      (typeof readEnvFileStrict !== "function" ||
        readEnvFileStrict === defaultReadEnvFileStrict)
    ) {
      return defaultUpdateEnvFile(mutator);
    }
    const current = readEnvVarsStrict();
    const result = mutator(current);
    if (result === null) return current;
    const next = result ?? current;
    writeEnvFile(next);
    return next;
  };
  // The one restart every create path ends with. The account, env, config
  // and binding are all in place by now, so a gateway that fails to come
  // back ready is a RESTART problem, not a failed add (fix wave F086):
  // nothing is rolled back, and the result names what failed and what to do
  // in the restart card's own words. `onRestartStep` streams the cold
  // start's steps (stopping, launching, waiting_ready) to the caller.
  const restartSavedChannel = async ({
    source,
    reason,
    onProgress = () => {},
    onRestartStep = null,
    deferRestart = null,
    restartAttribution = null,
  } = {}) => {
    if (typeof deferRestart === "function") {
      onProgress({ phase: "restarting", label: "Queueing gateway restart until idle…" });
      try {
        const queued = await deferRestart({
          source: source || "channels:create",
          reason,
          attribution: restartAttribution,
        });
        return {
          configSaved: true,
          restartDeferred: true,
          restartRequired: !queued?.alreadyRestarted,
          restartStatus: queued?.status || "queued",
          ...(queued?.queueId ? { queueId: queued.queueId } : {}),
          ...(queued?.requestUrl ? { requestUrl: queued.requestUrl } : {}),
          ...(queued?.operationId ? { operationId: queued.operationId } : {}),
          ...(queued?.alreadyRestarted ? { alreadyRestarted: true } : {}),
        };
      } catch (error) {
        return {
          configSaved: true,
          restartDeferred: true,
          restartRequired: true,
          gatewayRestartFailed: true,
          restartFailure: {
            code: String(error?.code || "restart_queue_failed"),
            error: String(error?.message || "Could not queue deferred gateway restart."),
          },
        };
      }
    }
    onProgress({ phase: "restarting", label: "Restarting gateway…" });
    try {
      const result = await restartGateway({
        source: source || "channels:create",
        reason,
        ...(restartAttribution || {}),
        ...(typeof onRestartStep === "function" ? { onStep: onRestartStep } : {}),
      });
      const restart = {};
      for (const key of ["durationMs", "downtimeMs"]) {
        if (Number.isFinite(result?.[key])) restart[key] = result[key];
      }
      if (typeof result?.how === "string" && result.how) restart.how = result.how;
      return Object.keys(restart).length ? { restart } : {};
    } catch (error) {
      console.warn(
        `[alphaclaw] gateway restart failed after channel add: ${error.message}`,
      );
      // Another operator holds the box lock: nothing was stopped, so this is
      // a refusal with the lock's own words, not a gateway that failed.
      const boxLocked = isBoxLockError(error) && error.blocked === true;
      const blocked = boxLocked || error instanceof GatewayMutationBlockedError;
      const failure = blocked
        ? { code: error.code, error: error.message, hint: error.hint }
        : classifyRestartFailure(error);
      return {
        gatewayRestartFailed: true,
        ...restartDeferredFields(error),
        ...(boxLocked ? { configSaved: true, restartDeferred: true, restartRequired: true } : {}),
        restartFailure: {
          code: String(failure.code || "restart_failed"),
          error: String(failure.error || "Restart failed."),
          ...(failure.hint ? { hint: String(failure.hint) } : {}),
        },
      };
    }
  };

  // `channels add` downloads a channel plugin OpenClaw does not bundle the
  // first time that channel is added; its output says so.
  const didInstallPlugin = (result) =>
    /\bInstalled\b[^\n]{0,80}\bplugin\b/i.test(formatClawResultOutput(result));

  const formatClawResultOutput = (result) =>
    [result?.stderr, result?.stdout].filter(Boolean).join("\n").trim();

  const isConfigMutationConflictResult = (result) =>
    /ConfigMutationConflictError|config changed since last load/i.test(
      formatClawResultOutput(result),
    );

  const waitForRetry = (delayMs) =>
    new Promise((resolve) => setTimeout(resolve, delayMs));

  const clawCmdWithConfigConflictRetry = async (
    command,
    options,
    { label = "command", delaysMs = [250, 750] } = {},
  ) => {
    for (let attempt = 0; attempt <= delaysMs.length; attempt += 1) {
      const result = await clawCmd(command, options);
      if (result?.ok || !isConfigMutationConflictResult(result)) {
        return result;
      }
      if (attempt >= delaysMs.length) {
        return result;
      }
      const delayMs = Number(delaysMs[attempt] || 0);
      console.warn(
        `[alphaclaw] Retrying openclaw ${label} after config mutation conflict`,
      );
      if (delayMs > 0) {
        await waitForRetry(delayMs);
      }
    }
    return { ok: false, stdout: "", stderr: "Command retry exhausted" };
  };

  const getChannelAccountToken = ({
    provider: rawProvider,
    accountId: rawAccountId,
  } = {}) => {
    const provider = normalizeChannelProvider(rawProvider);
    const accountId = String(rawAccountId || "").trim() || "default";
    const cfg = withNormalizedAgentsConfig({
      OPENCLAW_DIR,
      cfg: loadConfig({ fsImpl, OPENCLAW_DIR }),
    });
    const providerConfig =
      cfg.channels?.[provider] && typeof cfg.channels[provider] === "object"
        ? cfg.channels[provider]
        : null;
    if (!providerConfig) {
      throw new Error(`Channel "${provider}" not found`);
    }
    const hasAccounts =
      providerConfig.accounts && typeof providerConfig.accounts === "object";
    const hasLegacyDefault =
      accountId === "default" &&
      !hasAccounts &&
      hasLegacyDefaultChannelAccount({ config: providerConfig });
    if (!hasLegacyDefault && !providerConfig.accounts?.[accountId]) {
      throw new Error(`Channel account "${provider}/${accountId}" not found`);
    }
    const envKey = deriveChannelEnvKey({ provider, accountId });
    const extraEnvKeys = deriveChannelExtraEnvKeys({ provider, accountId });
    const envVars = readEnvFile();
    const envEntry = (Array.isArray(envVars) ? envVars : []).find(
      (entry) => String(entry?.key || "").trim() === envKey,
    );
    const appEnvKey = extraEnvKeys[0] || "";
    const appEnvEntry = appEnvKey
      ? (Array.isArray(envVars) ? envVars : []).find(
          (entry) => String(entry?.key || "").trim() === appEnvKey,
        )
      : null;
    return {
      provider,
      accountId,
      envKey,
      token: String(envEntry?.value || ""),
      ...(provider === "slack"
        ? {
            appEnvKey,
            appToken: String(appEnvEntry?.value || ""),
          }
        : {}),
    };
  };

  const { createClickclackGuidedAccount } = createClickclackChannelSetup({
    fsImpl,
    OPENCLAW_DIR,
    clawCmd,
    gatewayEnv,
    runStream,
  });

  // Clears the pairing rows a previous account with this provider/id left
  // behind (see the call site in createChannelAccount). Any failure refuses
  // the add — nothing has been mutated yet, so refusing is clean.
  const clearStalePairingRowsBeforeAdd = ({ provider, accountId }) => {
    const label = `${provider}/${accountId}`;
    let result;
    try {
      result = deleteChannelPairingRows({
        openclawDir: OPENCLAW_DIR,
        channel: provider,
        accountId,
      });
    } catch (error) {
      throw new Error(
        `Could not clear stale pairing rows for ${label} before adding it: ${String(error?.message || error)}`,
      );
    }
    if (result?.ok === false) {
      throw new Error(
        `Could not clear stale pairing rows for ${label} before adding it: ${String(result.error || "unknown error")}`,
      );
    }
  };

  const createChannelAccount = async (
    input = {},
    { onProgress = () => {}, onRestartStep = null, deferRestart = null, restartAttribution = null } = {},
  ) => {
    if (createChannelAccountInProgress) {
      throw new Error("A channel account creation is already in progress");
    }
    createChannelAccountInProgress = true;
    try {
      // Serialize the entire config/env/CLI mutation (and any rollback) under
      // the shared mutation lock, then release it BEFORE restarting the gateway
      // so restartGateway's gatewayLifecycleLock acquisition can never deadlock
      // with Envars (which holds gatewayLifecycleLock -> mutationLock).
      const releaseMutation =
        mutationLock.tryAcquire?.() || (await mutationLock.acquire());
      let prepared = null;
      try {
        const provider = normalizeChannelProvider(input.provider);
        const name =
          String(input.name || "").trim() || kChannelLabels[provider] || provider;

        const cfg = withNormalizedAgentsConfig({
          OPENCLAW_DIR,
          cfg: loadConfig({ fsImpl, OPENCLAW_DIR }),
        });

        const agentId = String(input.agentId || "").trim();
        if (isBobochangKidAgentId(agentId)) {
          throw new Error(
            'Agent "bobochang-kid" is a non-owner isolation profile and cannot be bound to external channels',
          );
        }
        const agent = cfg.agents.list.find((entry) => entry.id === agentId);
        if (!agent) throw new Error(`Agent "${agentId}" not found`);

        const existingChannelConfig =
          cfg.channels?.[provider] && typeof cfg.channels[provider] === "object"
            ? cfg.channels[provider]
            : {};
        const normalizedChannelConfig = normalizeChannelConfig({
          provider,
          channelConfig: existingChannelConfig,
        });
        const existingAccounts =
          normalizedChannelConfig.accounts &&
          typeof normalizedChannelConfig.accounts === "object"
            ? normalizedChannelConfig.accounts
            : {};
        const requestedAccountId = String(input.accountId || "").trim();
        const accountId =
          requestedAccountId ||
          (Object.keys(existingAccounts).length > 0 ? "" : "default");
        if (!accountId) {
          throw new Error("Channel account id is required");
        }
        if (!isValidChannelAccountId(accountId)) {
          throw new Error(
            "Channel account id must be lowercase letters, numbers, and hyphens only",
          );
        }
        if (existingAccounts[accountId]) {
          throw new Error(
            `Channel account "${provider}/${accountId}" already exists`,
          );
        }
        if (
          (provider === "discord" || provider === "whatsapp") &&
          Object.keys(existingAccounts).length > 0
        ) {
          throw new Error(
            `${kChannelLabels[provider] || "This provider"} supports a single channel account`,
          );
        }

        // A deleted account's pairing rows (allow entries, pending requests)
        // can outlive it (a failed clear at delete time). Re-adding the same id
        // must never inherit them, so the stale rows go FIRST — ordered before
        // the env/config writes and fail-closed: an uncleared table would start
        // the new account with the old account's authorized users, so the add
        // refuses and names why.
        clearStalePairingRowsBeforeAdd({ provider, accountId });

        const clickclackSetupValue =
          provider === "clickclack" ? String(input.setupValue || "").trim() : "";

        if (provider === "whatsapp") {
          prepared = await createWhatsAppChannelAccount({
            input,
            agentId,
            accountId,
            name,
            onProgress,
          });
        } else if (clickclackSetupValue) {
          // ClickClack guided setup (5.1): a pasted setup code or URL replaces
          // the manual token — the CLI resolves and stores the credential itself,
          // so no env var is written. The value is user input and a command-
          // injection boundary (C11): it travels as an argv ELEMENT through the
          // argv-array runner, never a shell string, and is never persisted or
          // echoed back (E-C12).
          prepared = await createClickclackGuidedAccount({
            setupValue: clickclackSetupValue,
            agentId,
            accountId,
            name,
            onProgress,
          });
        } else {

        const token = String(input.token || "").trim();
        if (!token) throw new Error("Channel token is required");

        const envKey = deriveChannelEnvKey({ provider, accountId });
        const extraEnvKeys = deriveChannelExtraEnvKeys({ provider, accountId });
        const appToken = String(input.appToken || "").trim();
        if (provider === "slack" && !appToken) {
          throw new Error("Slack App Token is required");
        }
        const tokenField = kChannelTokenFields[provider];
        const providerLabel = kChannelLabels[provider] || "channel";

        let envJournal = [];
        let envWritten = false;
        let rollbackRecord = null;
        let cliAddAttempted = false;

        try {
          onProgress({ phase: "saving", label: "Saving channel settings…" });
          const configuredKeys = getConfiguredChannelEnvKeys(cfg);
          const writtenEnvVars = runEnvUpdate((currentEnvVars) => {
            // Only CHANNEL-shaped keys can be "orphaned channel env vars" (fix
            // wave F091): matching any .env key by value silently deleted
            // unrelated keys that happened to hold the same token.
            const duplicateEnvEntry = currentEnvVars.find((entry) => {
              const existingKey = String(entry?.key || "").trim();
              const existingValue = String(entry?.value || "").trim();
              if (!existingKey || !existingValue) return false;
              if (existingKey === envKey) return false;
              if (!isChannelEnvKeyShape(existingKey)) return false;
              return existingValue === token;
            });
            let orphanedEnvKey = null;
            if (duplicateEnvEntry) {
              const dupKey = String(duplicateEnvEntry.key || "").trim();
              if (configuredKeys.has(dupKey)) {
                throw new Error(`Channel token already exists in ${dupKey}`);
              }
              orphanedEnvKey = dupKey;
              console.log(
                `[alphaclaw] Overwriting orphaned channel env var ${dupKey} (no matching config entry)`,
              );
            }
            let orphanedExtraEnvKey = null;
            if (provider === "slack") {
              const appEnvKey = extraEnvKeys[0];
              const duplicateAppTokenEntry = currentEnvVars.find((entry) => {
                const existingKey = String(entry?.key || "").trim();
                const existingValue = String(entry?.value || "").trim();
                if (!existingKey || !existingValue) return false;
                if (existingKey === envKey || existingKey === appEnvKey) return false;
                if (!isChannelEnvKeyShape(existingKey)) return false;
                return existingValue === appToken;
              });
              if (duplicateAppTokenEntry) {
                const dupKey = String(duplicateAppTokenEntry.key || "").trim();
                if (configuredKeys.has(dupKey)) {
                  throw new Error(`Channel token already exists in ${dupKey}`);
                }
                orphanedExtraEnvKey = dupKey;
                console.log(
                  `[alphaclaw] Overwriting orphaned channel env var ${dupKey} (no matching config entry)`,
                );
              }
            }
            const sets = [{ key: envKey, value: token }];
            if (provider === "slack" && extraEnvKeys[0]) {
              sets.push({ key: extraEnvKeys[0], value: appToken });
            }
            const deletes = [
              ...extraEnvKeys,
              ...(orphanedEnvKey ? [orphanedEnvKey] : []),
              ...(orphanedExtraEnvKey ? [orphanedExtraEnvKey] : []),
            ];
            const applied = applyScopedEnvChanges({
              currentEnvVars,
              sets,
              deletes,
            });
            envJournal = applied.journal;
            return applied.nextEnvVars;
          });
          envWritten = true;
          reloadEnv();
          assertActiveChannelTokenEnvVars({
            cfg: withNormalizedAgentsConfig({
              OPENCLAW_DIR,
              cfg: loadConfig({ fsImpl, OPENCLAW_DIR }),
            }),
            envVars: writtenEnvVars,
          });
          rollbackRecord = captureChannelCreatePluginRollback({
            fsImpl,
            OPENCLAW_DIR,
            provider,
            accountId,
          });
          onProgress({
            phase: "installing",
            label: `Adding ${providerLabel} to OpenClaw…`,
            budgetMs: resolveChannelCmdTimeoutMs(),
          });
          const addArgs = [
            "channels add",
            `--channel ${shellEscapeArg(provider)}`,
            accountId !== "default"
              ? `--account ${shellEscapeArg(accountId)}`
              : "",
            name ? `--name ${shellEscapeArg(name)}` : "",
            // Pass the env reference, never the secret: argv is readable by any
            // same-host process for the CLI's whole runtime, and the CLI would
            // write the literal into openclaw.json before the rewrite below.
            // The token is already in the env file (runEnvUpdate above), and
            // OpenClaw stores `${VAR}` references as-is.
            // Verified on OpenClaw 2026.9.5 for the bundled telegram, discord
            // and slack plugins; other plugins keep the literal until checked.
            provider === "slack"
              ? `--bot-token ${shellEscapeArg(`\${${envKey}}`)}`
              : `--token ${shellEscapeArg(
                  kEnvRefTokenProviders.has(provider) ? `\${${envKey}}` : token,
                )}`,
            provider === "slack" && appToken && extraEnvKeys[0]
              ? `--app-token ${shellEscapeArg(`\${${extraEnvKeys[0]}}`)}`
              : "",
            provider === "clickclack" && String(input.baseUrl || "").trim()
              ? `--base-url ${shellEscapeArg(String(input.baseUrl).trim())}`
              : "",
          ].filter(Boolean);
          cliAddAttempted = true;
          rollbackRecord.cliAddAttempted = true;
          const addResult = await clawCmdWithConfigConflictRetry(
            addArgs.join(" "),
            {
              quiet: true,
              timeoutMs: resolveChannelCmdTimeoutMs(),
            },
            { label: "channels add" },
          );
          if (!addResult?.ok) {
            throw new Error(
              addResult?.stderr ||
                addResult?.stdout ||
                "Could not add channel account",
            );
          }
          onProgress({
            phase: "configuring",
            label: "Writing channel config…",
            pluginInstalled: didInstallPlugin(addResult),
          });
          updateOpenclawConfig({
            fsModule: fsImpl,
            openclawDir: OPENCLAW_DIR,
            mutate: (nextCfg) => {
              const nextProviderConfig = normalizeChannelConfig({
                provider,
                channelConfig:
                  nextCfg.channels?.[provider] &&
                  typeof nextCfg.channels[provider] === "object"
                    ? nextCfg.channels[provider]
                    : {},
              });
              const nextAccounts =
                nextProviderConfig.accounts &&
                typeof nextProviderConfig.accounts === "object"
                  ? { ...nextProviderConfig.accounts }
                  : {};
              nextAccounts[accountId] = {
                ...(nextAccounts[accountId] &&
                typeof nextAccounts[accountId] === "object"
                  ? nextAccounts[accountId]
                  : {}),
                ...(name ? { name } : {}),
                [tokenField]: `\${${envKey}}`,
                ...(provider === "slack" && extraEnvKeys[0]
                  ? { appToken: `\${${extraEnvKeys[0]}}` }
                  : {}),
                dmPolicy: "pairing",
              };
              nextProviderConfig.accounts = nextAccounts;
              if (
                !rollbackRecord.previousEnabled?.existed ||
                rollbackRecord.previousEnabled.value !== true
              ) {
                rollbackRecord.wroteEnabled = true;
              }
              nextProviderConfig.enabled = true;
              if (
                nextProviderConfig.accounts &&
                typeof nextProviderConfig.accounts === "object" &&
                !String(nextProviderConfig.defaultAccount || "").trim()
              ) {
                nextProviderConfig.defaultAccount = "default";
                if (!rollbackRecord.previousDefaultAccount?.existed) {
                  rollbackRecord.wroteDefaultAccount = true;
                }
              }
              rollbackRecord.wroteAccount = true;
              nextCfg.channels =
                nextCfg.channels && typeof nextCfg.channels === "object"
                  ? { ...nextCfg.channels }
                  : {};
              nextCfg.channels[provider] = nextProviderConfig;
              ensureCodexRuntimePlugin(nextCfg);
            },
          });
          onProgress({ phase: "binding", label: "Binding agent…", budgetMs: resolveChannelCmdTimeoutMs() });
          const bindSpec = buildBindingSpec({ provider, accountId });
          const bindResult = await clawCmdWithConfigConflictRetry(
            `agents bind --agent ${shellEscapeArg(agentId)} --bind ${shellEscapeArg(bindSpec)}`,
            { quiet: true, timeoutMs: resolveChannelCmdTimeoutMs() },
            { label: "agents bind" },
          );
          if (!bindResult?.ok) {
            throw new Error(
              bindResult?.stderr ||
                bindResult?.stdout ||
                "Could not bind channel account",
            );
          }
        } catch (error) {
          if (cliAddAttempted) {
            try {
              await clawCmd(
                [
                  "channels remove",
                  `--channel ${shellEscapeArg(provider)}`,
                  accountId !== "default"
                    ? `--account ${shellEscapeArg(accountId)}`
                    : "",
                  "--delete",
                ]
                  .filter(Boolean)
                  .join(" "),
                { quiet: true, timeoutMs: resolveChannelCmdTimeoutMs() },
              );
            } catch {}
          }
          if (envWritten || rollbackRecord || cliAddAttempted) {
            // The error says whether the undo finished, so the UI never claims
            // a restore that did not happen.
            let restored = true;
            if (envWritten) {
              try {
                runEnvUpdate((currentEnvVars) =>
                  revertScopedEnvChanges({ currentEnvVars, journal: envJournal }),
                );
                reloadEnv();
              } catch {
                restored = false;
              }
            }
            if (rollbackRecord) {
              try {
                rollbackChannelCreate({
                  fsImpl,
                  OPENCLAW_DIR,
                  rollback: rollbackRecord,
                  provider,
                  accountId,
                  agentId,
                });
              } catch {
                restored = false;
              }
            }
            if (error && typeof error === "object") {
              error.rollback = restored ? "restored" : "incomplete";
            }
          }
          throw error;
        }

        const binding = {
          agentId,
          match: normalizeBindingMatch({
            channel: provider,
            accountId,
          }),
        };
        prepared = {
          restartSource: "channels:create",
          restartReason: `${provider}/${accountId}`,
          responseBase: {
            channel: provider,
            account: {
              id: accountId,
              name,
              envKey,
            },
            binding,
          },
        };
        }
      } finally {
        releaseMutation();
      }

      // Rolling back on a failed restart removed a correctly configured
      // account (and restored a stale whole-config snapshot) because of a
      // slow boot: restartSavedChannel reports the failure instead.
      const restartOutcome = await restartSavedChannel({
        source: prepared.restartSource,
        reason: prepared.restartReason,
        onProgress,
        onRestartStep,
        deferRestart,
        restartAttribution,
      });

      return {
        ...prepared.responseBase,
        ...restartOutcome,
      };
    } finally {
      createChannelAccountInProgress = false;
    }
  };

  const validateUpdateTarget = ({ cfg, provider, accountId, nextAgentId }) => {
    const normalizedCfg = withNormalizedAgentsConfig({ OPENCLAW_DIR, cfg });
    const agent = normalizedCfg.agents.list.find((entry) => entry.id === nextAgentId);
    if (!agent) throw new Error(`Agent "${nextAgentId}" not found`);
    const providerConfig =
      cfg.channels?.[provider] && typeof cfg.channels[provider] === "object"
        ? { ...cfg.channels[provider] }
        : null;
    if (!providerConfig) {
      throw new Error(`Channel "${provider}" not found`);
    }
    const hasAccounts =
      providerConfig.accounts && typeof providerConfig.accounts === "object";
    const hasLegacyDefault =
      accountId === "default" &&
      !hasAccounts &&
      hasLegacyDefaultChannelAccount({ config: providerConfig });
    if (!hasLegacyDefault && !providerConfig.accounts?.[accountId]) {
      throw new Error(`Channel account "${provider}/${accountId}" not found`);
    }
    return { providerConfig, hasLegacyDefault };
  };

  // Locked read-modify-write (3.1): env updates take the .env lock via
  // runEnvUpdate, and config edits take the openclaw.json lock via
  // updateOpenclawConfig (never nested, so neither lock can deadlock the other).
  const updateChannelAccount = (input = {}) => {
    const provider = normalizeChannelProvider(input.provider);
    const accountId = String(input.accountId || "").trim() || "default";
    const nextName = String(input.name || "").trim();
    const nextAgentId = String(input.agentId || "").trim();
    const nextToken = String(input.token || "").trim();
    const nextAppToken = String(input.appToken || "").trim();
    if (!nextName) throw new Error("Channel name is required");
    if (!nextAgentId) throw new Error("Agent is required");
    if (isBobochangKidAgentId(nextAgentId)) {
      throw new Error(
        'Agent "bobochang-kid" is a non-owner isolation profile and cannot be bound to external channels',
      );
    }

    const preflightCfg = loadConfig({ fsImpl, OPENCLAW_DIR });
    validateUpdateTarget({ cfg: preflightCfg, provider, accountId, nextAgentId });

    let tokenUpdated = false;
    let envJournal = [];
    if ((provider === "slack" && nextAppToken) || nextToken) {
      const configuredKeys = getConfiguredChannelEnvKeys(preflightCfg);
      runEnvUpdate((currentEnvVars) => {
        const sets = [];
        if (provider === "slack" && nextAppToken) {
          const appEnvKey = deriveChannelExtraEnvKeys({ provider, accountId })[0];
          const existingAppToken = String(
            currentEnvVars.find(
              (entry) => String(entry?.key || "").trim() === appEnvKey,
            )?.value || "",
          );
          const duplicateEnvEntry = currentEnvVars.find((entry) => {
            const existingKey = String(entry?.key || "").trim();
            const existingValue = String(entry?.value || "").trim();
            if (!existingKey || !existingValue) return false;
            if (existingKey === appEnvKey) return false;
            return existingValue === nextAppToken;
          });
          if (duplicateEnvEntry) {
            const dupKey = String(duplicateEnvEntry.key || "").trim();
            if (configuredKeys.has(dupKey)) {
              throw new Error(`Channel token already exists in ${dupKey}`);
            }
          }
          if (existingAppToken !== nextAppToken) {
            sets.push({ key: appEnvKey, value: nextAppToken });
          }
        }
        if (nextToken) {
          const envKey = deriveChannelEnvKey({ provider, accountId });
          const existingToken = String(
            currentEnvVars.find(
              (entry) => String(entry?.key || "").trim() === envKey,
            )?.value || "",
          );
          const duplicateEnvEntry = currentEnvVars.find((entry) => {
            const existingKey = String(entry?.key || "").trim();
            const existingValue = String(entry?.value || "").trim();
            if (!existingKey || !existingValue) return false;
            if (existingKey === envKey) return false;
            return existingValue === nextToken;
          });
          if (duplicateEnvEntry) {
            const dupKey = String(duplicateEnvEntry.key || "").trim();
            if (configuredKeys.has(dupKey)) {
              throw new Error(`Channel token already exists in ${dupKey}`);
            }
          }
          if (existingToken !== nextToken) {
            sets.push({ key: envKey, value: nextToken });
          }
        }
        if (!sets.length) return null;
        const applied = applyScopedEnvChanges({ currentEnvVars, sets });
        envJournal = applied.journal;
        tokenUpdated = true;
        return applied.nextEnvVars;
      });
      if (tokenUpdated) {
        reloadEnv();
      }
    }

    try {
      updateOpenclawConfig({
        fsModule: fsImpl,
        openclawDir: OPENCLAW_DIR,
        mutate: (cfg) => {
          const { providerConfig, hasLegacyDefault } = validateUpdateTarget({
            cfg,
            provider,
            accountId,
            nextAgentId,
          });
          if (hasLegacyDefault) {
            providerConfig.name = nextName;
          } else {
            providerConfig.accounts = { ...providerConfig.accounts };
            providerConfig.accounts[accountId] = {
              ...(providerConfig.accounts[accountId] || {}),
              name: nextName,
            };
          }
          cfg.channels =
            cfg.channels && typeof cfg.channels === "object"
              ? { ...cfg.channels }
              : {};
          cfg.channels[provider] = providerConfig;

          const bindings = Array.isArray(cfg.bindings) ? cfg.bindings : [];
          const targetMatch = normalizeBindingMatch({ channel: provider, accountId });
          const nextBindings = bindings.filter((binding) => {
            const match = binding?.match || {};
            const hasScopedFields =
              !!match.peer ||
              !!match.parentPeer ||
              !!String(match.guildId || "").trim() ||
              !!String(match.teamId || "").trim() ||
              (Array.isArray(match.roles) && match.roles.length > 0);
            if (hasScopedFields) return true;
            return !matchesBinding(match, targetMatch);
          });
          cfg.bindings = nextBindings;
          appendBindingToConfig({
            cfg,
            agentId: nextAgentId,
            match: targetMatch,
          });
          // Slack progress indicators (3.1): OpenClaw 2026.8 defaults to native Slack
          // thread status; messages.statusReactions.enabled=true restores the emoji
          // reaction lifecycle. Written ONLY on an explicit "on"/"off" choice — the
          // default option never writes, so we never override an operator's config
          // silently. Harmless key on older OpenClaw versions.
          if (provider === "slack") {
            const choice = String(input.statusReactions || "").trim();
            if (choice === "on" || choice === "off") {
              const messages =
                cfg.messages && typeof cfg.messages === "object"
                  ? { ...cfg.messages }
                  : {};
              const statusReactions =
                messages.statusReactions && typeof messages.statusReactions === "object"
                  ? { ...messages.statusReactions }
                  : {};
              statusReactions.enabled = choice === "on";
              messages.statusReactions = statusReactions;
              cfg.messages = messages;
            }
          }
          // ClickClack beta toggles (5.1): written ONLY on an explicit choice, same
          // contract as the Slack flip above. Keys verified against the beta plugin
          // schema: channels.clickclack.commandMenu (boolean) and allowBots
          // (boolean | "mentions" — bot collaboration is DENIED by default upstream).
          if (provider === "clickclack") {
            const clickclackCfg =
              cfg.channels?.clickclack && typeof cfg.channels.clickclack === "object"
                ? cfg.channels.clickclack
                : null;
            if (clickclackCfg) {
              const menuChoice = String(input.commandMenu || "").trim();
              if (menuChoice === "on" || menuChoice === "off") {
                clickclackCfg.commandMenu = menuChoice === "on";
              }
              const botsChoice = String(input.allowBots || "").trim();
              if (botsChoice === "on" || botsChoice === "off" || botsChoice === "mentions") {
                clickclackCfg.allowBots =
                  botsChoice === "mentions" ? "mentions" : botsChoice === "on";
              }
            }
          }
          ensureCodexRuntimePlugin(cfg);
        },
      });
    } catch (error) {
      if (tokenUpdated && envJournal.length) {
        try {
          runEnvUpdate((currentEnvVars) =>
            revertScopedEnvChanges({ currentEnvVars, journal: envJournal }),
          );
          reloadEnv();
        } catch (revertError) {
          console.warn(
            `[alphaclaw] failed to revert .env after channel update error: ${revertError?.message || revertError}`,
          );
        }
      }
      throw error;
    }

    return {
      channel: provider,
      account: {
        id: accountId,
        name: nextName,
        boundAgentId: nextAgentId,
      },
      tokenUpdated,
    };
  };

  // openclaw >= 2026.9.1-beta.1 keeps pairing state in the state db (the
  // legacy files are deleted at gateway startup) — clear the deleted
  // account's rows too, or its allow entries stay authorized after the
  // account is gone. This is the LAST mutation of every delete, after the
  // CLI/config/env writes: those cannot be undone once they ran. Clearing
  // them first (the previous order) meant a CLI timeout, a config write
  // failure or ENOSPC left the account and its token intact but its
  // authorized users permanently deleted. The outcome is never re-thrown
  // (the operator's retry would 404 against a mutated config); a failed
  // clear is security-relevant and must be LOUD (the delete still proceeds).
  const { clearChannelAccountPairingRows, pairingRowsOutcomeFields, cleanupChannelAccountPairingFiles } = createChannelPairingCleanup({
    fsImpl,
    OPENCLAW_DIR,
  });

  const { cleanupWhatsAppAuthFiles, createWhatsAppChannelAccount } = createWhatsAppChannelAccounts({
    fsImpl,
    OPENCLAW_DIR,
    runEnvUpdate,
    reloadEnv,
    clawCmd,
    clawCmdWithConfigConflictRetry,
  });

  const removeChannelFromConfig = ({ provider, accountId }) =>
    updateOpenclawConfig({
      fsModule: fsImpl,
      openclawDir: OPENCLAW_DIR,
      mutate: (nextCfg) => {
        const nextChannels =
          nextCfg.channels && typeof nextCfg.channels === "object"
            ? { ...nextCfg.channels }
            : {};
        const nextProviderConfig = normalizeChannelConfig({
          provider,
          channelConfig:
            nextChannels[provider] && typeof nextChannels[provider] === "object"
              ? nextChannels[provider]
              : {},
        });
        const nextAccounts =
          nextProviderConfig.accounts &&
          typeof nextProviderConfig.accounts === "object"
            ? { ...nextProviderConfig.accounts }
            : {};
        delete nextAccounts[accountId];
        if (Object.keys(nextAccounts).length > 0) {
          nextProviderConfig.accounts = nextAccounts;
          nextChannels[provider] = nextProviderConfig;
        } else {
          delete nextChannels[provider];
        }
        nextCfg.channels = nextChannels;

        const targetMatch = normalizeBindingMatch({ channel: provider, accountId });
        const existingBindings = Array.isArray(nextCfg.bindings)
          ? nextCfg.bindings
          : [];
        nextCfg.bindings = existingBindings.filter((binding) => {
          const match = binding?.match || {};
          const hasScopedFields =
            !!match.peer ||
            !!match.parentPeer ||
            !!String(match.guildId || "").trim() ||
            !!String(match.teamId || "").trim() ||
            (Array.isArray(match.roles) && match.roles.length > 0);
          if (hasScopedFields) return true;
          return !matchesBinding(match, targetMatch);
        });
        if (!nextChannels[provider] && nextCfg.plugins?.entries?.[provider]) {
          nextCfg.plugins.entries[provider] = {
            ...(nextCfg.plugins.entries[provider] || {}),
            enabled: false,
          };
        }
        ensureCodexRuntimePlugin(nextCfg);
      },
    });

  const removeChannelEnvKeys = ({ provider, accountId }) => {
    const envKey = deriveChannelEnvKey({ provider, accountId });
    const extraEnvKeys = deriveChannelExtraEnvKeys({ provider, accountId });
    let envChanged = false;
    runEnvUpdate((currentEnvVars) => {
      const nextEnvVars = currentEnvVars.filter(
        (entry) =>
          String(entry?.key || "").trim() !== envKey &&
          !extraEnvKeys.includes(String(entry?.key || "").trim()),
      );
      if (nextEnvVars.length === currentEnvVars.length) return null;
      envChanged = true;
      return nextEnvVars;
    });
    if (envChanged) {
      reloadEnv();
    }
  };

  const deleteChannelAccount = async (input = {}, { deferRestart = null, restartAttribution = null } = {}) => {
    const provider = normalizeChannelProvider(input.provider);
    const accountId = String(input.accountId || "").trim() || "default";
    // The id flows into destructive rmSync path joins (whatsapp auth dir,
    // allowFrom files) — reject traversal shapes before any config read, same
    // contract as login/login-status (H5). A hostile id planted as a config
    // key must not pass just because it exists in openclaw.json.
    if (accountId !== "default" && !isValidChannelAccountId(accountId)) {
      throw new Error("Invalid channel accountId");
    }

    const { needsRestart, pairingRowsFields, envCleanupError } = await mutationLock.runExclusive(async () => {
      const cfg = withNormalizedAgentsConfig({
        OPENCLAW_DIR,
        cfg: loadConfig({ fsImpl, OPENCLAW_DIR }),
      });
      const providerConfig =
        cfg.channels?.[provider] && typeof cfg.channels[provider] === "object"
          ? cfg.channels[provider]
          : null;
      if (!providerConfig) {
        throw new Error(`Channel "${provider}" not found`);
      }
      const hasAccounts =
        providerConfig.accounts && typeof providerConfig.accounts === "object";
      const hasLegacyDefault =
        accountId === "default" &&
        !hasAccounts &&
        hasLegacyDefaultChannelAccount({ config: providerConfig });
      if (!hasLegacyDefault && !providerConfig.accounts?.[accountId]) {
        throw new Error(`Channel account "${provider}/${accountId}" not found`);
      }

      // Preflight .env readability before any irreversible config or CLI delete
      // so an unreadable .env fails closed without partial state.
      readEnvVarsStrict();

      const removeChannelEnvKeysAfterDelete = () => {
        try {
          removeChannelEnvKeys({ provider, accountId });
          return null;
        } catch (envError) {
          const reason = String(envError?.message || envError || "unknown error");
          console.error(
            `[alphaclaw] SECURITY: channel ${provider}/${accountId} was deleted from config, but removing its .env token failed (${reason}). Remove the stale token from .env manually.`,
          );
          return reason;
        }
      };

      if (provider === "discord") {
        removeChannelFromConfig({ provider, accountId });
        const envCleanupErr = removeChannelEnvKeysAfterDelete();
        const pairingRows = clearChannelAccountPairingRows({ provider, accountId });
        const pairingFields = pairingRowsOutcomeFields(pairingRows);
        cleanupChannelAccountPairingFiles({ provider, accountId });
        return {
          needsRestart: true,
          pairingRowsFields: pairingFields,
          envCleanupError: envCleanupErr,
        };
      }

      const removeArgs = [
        "channels remove",
        `--channel ${shellEscapeArg(provider)}`,
        `--account ${shellEscapeArg(accountId)}`,
        "--delete",
      ].filter(Boolean);
      const removeResult = await clawCmd(removeArgs.join(" "), {
        quiet: true,
        timeoutMs: resolveChannelCmdTimeoutMs(),
      });
      if (!removeResult?.ok) {
        throw new Error(
          removeResult?.stderr ||
            removeResult?.stdout ||
            "Could not delete channel account",
        );
      }

      const envCleanupErr = removeChannelEnvKeysAfterDelete();
      removeChannelFromConfig({ provider, accountId });

      const pairingRows = clearChannelAccountPairingRows({ provider, accountId });
      const pairingFields = pairingRowsOutcomeFields(pairingRows);
      cleanupChannelAccountPairingFiles({ provider, accountId });
      if (provider === "whatsapp") {
        cleanupWhatsAppAuthFiles({ accountId });
      }
      return {
        needsRestart: provider === "whatsapp",
        pairingRowsFields: pairingFields,
        envCleanupError: envCleanupErr,
      };
    });

    const envCleanupFields = envCleanupError
      ? { envCleanupFailed: true, envCleanupError }
      : {};

    if (needsRestart) {
      if (typeof deferRestart === "function") {
        try {
          const queued = await deferRestart({
            source: "channels:delete",
            reason: `${provider}/${accountId}`,
            attribution: restartAttribution,
          });
          return {
            ok: true,
            configSaved: true,
            restartDeferred: true,
            restartRequired: !queued?.alreadyRestarted,
            restartStatus: queued?.status || "queued",
            ...(queued?.queueId ? { queueId: queued.queueId } : {}),
            ...(queued?.requestUrl ? { requestUrl: queued.requestUrl } : {}),
            ...pairingRowsFields,
            ...envCleanupFields,
          };
        } catch (error) {
          return {
            ok: true,
            configSaved: true,
            restartDeferred: true,
            restartRequired: true,
            gatewayRestartFailed: true,
            ...pairingRowsFields,
            ...envCleanupFields,
          };
        }
      }
      try {
        await restartGateway({
          source: "channels:delete",
          reason: `${provider}/${accountId}`,
          ...(restartAttribution || {}),
        });
      } catch (error) {
        // restartGateway throws when the gateway never becomes ready; the
        // channel change itself succeeded — report it, don't fail the delete.
        console.warn(
          `[alphaclaw] gateway restart failed after channel change: ${error.message}`,
        );
        return {
          ok: true,
          gatewayRestartFailed: true,
          ...restartDeferredFields(error),
          ...pairingRowsFields,
          ...envCleanupFields,
        };
      }
    }
    return { ok: true, ...pairingRowsFields, ...envCleanupFields };
  };

  const listConfiguredChannelAccountsWithMaskedTokens = () => {
    const channels = listConfiguredChannelAccounts({
      fsImpl,
      OPENCLAW_DIR,
      cfg: withNormalizedAgentsConfig({
        OPENCLAW_DIR,
        cfg: loadConfig({ fsImpl, OPENCLAW_DIR }),
      }),
    });
    const envVars = readEnvFile();
    const envKeySet = new Set(
      (Array.isArray(envVars) ? envVars : [])
        .filter((v) => v?.key && String(v?.value || "").trim())
        .map((v) => String(v.key).trim()),
    );
    return channels.map((entry) => ({
      ...entry,
      accounts: entry.accounts.map((account) => ({
        ...account,
        token: envKeySet.has(String(account.envKey || "").trim())
          ? kMaskedChannelToken
          : "",
      })),
    }));
  };

  const getChannelAccountLoginStatus = ({
    provider: rawProvider,
    accountId: rawAccountId,
  } = {}) => {
    const provider = normalizeChannelProvider(rawProvider);
    if (provider !== "whatsapp") {
      throw new Error("Channel login status is currently only supported for WhatsApp");
    }
    const accountId = String(rawAccountId || "").trim() || "default";
    // accountId is joined into credentials/whatsapp/<accountId>/creds.json, and
    // this is a boolean file-exists oracle over that path: a `../..` would
    // traverse the filesystem, so reject anything but the strict account-id
    // shape (H5).
    if (accountId !== "default" && !isValidChannelAccountId(accountId)) {
      throw new Error("Invalid channel accountId");
    }
    return {
      provider,
      accountId,
      linked: hasSavedWhatsAppCredentials({
        fsImpl,
        OPENCLAW_DIR,
        accountId,
      }),
    };
  };

  return {
    getChannelAccountToken,
    createChannelAccount,
    updateChannelAccount,
    deleteChannelAccount,
    getChannelAccountLoginStatus,
    listConfiguredChannelAccountsWithMaskedTokens,
  };
};

module.exports = { createChannelsDomain };
