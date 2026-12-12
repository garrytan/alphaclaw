// WhatsApp channel accounts: creation (QR login follows separately) and auth
// file cleanup on delete. Split out of createChannelsDomain.
const path = require("path");
const {
  shellEscapeArg,
  resolveCredentialsDirPath,
  updateOpenclawConfig,
  ensureCodexRuntimePlugin,
  applyScopedEnvChanges,
  revertScopedEnvChanges,
  captureChannelCreatePluginRollback,
  rollbackChannelCreate,
  normalizeBindingMatch,
  isValidChannelAccountId,
  deriveChannelEnvKey,
  normalizeChannelConfig,
  appendBindingToConfig,
} = require("../shared");
const { resolveChannelCmdTimeoutMs } = require("../../constants");

const createWhatsAppChannelAccounts = ({
  fsImpl,
  OPENCLAW_DIR,
  runEnvUpdate,
  reloadEnv,
  clawCmd,
  clawCmdWithConfigConflictRetry,
}) => {
  const cleanupWhatsAppAuthFiles = ({ accountId }) => {
    const credDir = resolveCredentialsDirPath({ OPENCLAW_DIR });
    const providerCredDir = path.join(credDir, "whatsapp");
    const normalizedAccountId =
      String(accountId || "")
        .trim()
        .toLowerCase() || "default";
    // Defense in depth: never join an id that could escape the credentials
    // dir, even if a future caller skips the entry-point guard.
    if (!isValidChannelAccountId(normalizedAccountId)) return;

    try {
      fsImpl.rmSync(path.join(credDir, "whatsapp", normalizedAccountId), {
        recursive: true,
        force: true,
      });
    } catch {}

    try {
      fsImpl.rmSync(providerCredDir, {
        recursive: true,
        force: true,
      });
    } catch {}

    if (normalizedAccountId !== "default") {
      return;
    }

    const legacyAuthPatterns = [
      "creds.json",
      "creds.json.bak",
    ];
    try {
      const entries = fsImpl.readdirSync(credDir);
      for (const entry of Array.isArray(entries) ? entries : []) {
        const fileName = String(entry || "").trim();
        if (!fileName) continue;
        if (
          legacyAuthPatterns.includes(fileName) ||
          /^(app-state-sync|session|sender-key|pre-key)-.*\.json$/.test(fileName)
        ) {
          try {
            fsImpl.rmSync(path.join(credDir, fileName), { force: true });
          } catch {}
        }
      }
    } catch {}
  };

  const createWhatsAppChannelAccount = async ({
    input,
    agentId,
    accountId,
    name,
    onProgress,
  }) => {
    const ownerNumber = String(input.token || "").trim();
    if (!ownerNumber) throw new Error("WhatsApp owner number is required");

    const envKey = deriveChannelEnvKey({ provider: "whatsapp", accountId });
    let envJournal = [];
    let envWritten = false;
    let rollbackRecord = null;
    let cliAddAttempted = false;

    try {
      onProgress({ phase: "saving", label: "Saving channel settings…" });
      runEnvUpdate((currentEnvVars) => {
        const applied = applyScopedEnvChanges({
          currentEnvVars,
          sets: [{ key: envKey, value: ownerNumber }],
        });
        envJournal = applied.journal;
        return applied.nextEnvVars;
      });
      envWritten = true;
      reloadEnv();

      rollbackRecord = captureChannelCreatePluginRollback({
        fsImpl,
        OPENCLAW_DIR,
        provider: "whatsapp",
        accountId,
      });

      // OpenClaw does not bundle the WhatsApp plugin: the first `channels add`
      // downloads and installs it (tens of seconds), and refuses unless the
      // allowlist write above already admits it.
      onProgress({
        phase: "installing",
        label: "Adding WhatsApp to OpenClaw…",
        budgetMs: resolveChannelCmdTimeoutMs(),
      });
      // WhatsApp's `channels add` takes only --account/--agent/--auth-dir/
      // --name (2026.9.8 and 2026.10.2 reject `--token` with `OpenClaw does
      // not recognize option "--token".`). The owner number persists through
      // the env var above and the allowFrom `${envKey}` reference below.
      const addArgs = [
        "channels add",
        "--channel whatsapp",
        accountId !== "default" ? `--account ${shellEscapeArg(accountId)}` : "",
        name ? `--name ${shellEscapeArg(name)}` : "",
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
            "Could not add WhatsApp channel account",
        );
      }

      onProgress({
        phase: "configuring",
        label: "Writing channel config…",
        pluginInstalled: /\bInstalled\b[^\n]{0,80}\bplugin\b/i.test(
          [addResult?.stderr, addResult?.stdout].filter(Boolean).join("\n"),
        ),
      });
      updateOpenclawConfig({
        fsModule: fsImpl,
        openclawDir: OPENCLAW_DIR,
        mutate: (refreshedCfg) => {
          const rawProviderConfig =
            refreshedCfg.channels?.whatsapp &&
            typeof refreshedCfg.channels.whatsapp === "object"
              ? refreshedCfg.channels.whatsapp
              : {};
          const nextProviderConfig = normalizeChannelConfig({
            provider: "whatsapp",
            channelConfig: rawProviderConfig,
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
            allowFrom: [`\${${envKey}}`],
            groupAllowFrom: [`\${${envKey}}`],
            dmPolicy: "allowlist",
            groupPolicy: "allowlist",
            selfChatMode: true,
          };
          nextProviderConfig.accounts = nextAccounts;
          if (
            !rollbackRecord.previousEnabled?.existed ||
            rollbackRecord.previousEnabled.value !== true
          ) {
            rollbackRecord.wroteEnabled = true;
          }
          nextProviderConfig.enabled = true;
          if (!String(nextProviderConfig.defaultAccount || "").trim()) {
            nextProviderConfig.defaultAccount = "default";
            if (!rollbackRecord.previousDefaultAccount?.existed) {
              rollbackRecord.wroteDefaultAccount = true;
            }
          }
          rollbackRecord.wroteAccount = true;
          refreshedCfg.channels =
            refreshedCfg.channels && typeof refreshedCfg.channels === "object"
              ? { ...refreshedCfg.channels }
              : {};
          refreshedCfg.channels.whatsapp = nextProviderConfig;

          appendBindingToConfig({
            cfg: refreshedCfg,
            agentId,
            match: normalizeBindingMatch({ channel: "whatsapp", accountId }),
          });
          ensureCodexRuntimePlugin(refreshedCfg);
        },
      });
    } catch (error) {
      if (cliAddAttempted) {
        try {
          await clawCmd(
            [
              "channels remove",
              "--channel whatsapp",
              accountId !== "default" ? `--account ${shellEscapeArg(accountId)}` : "",
              "--delete",
            ]
              .filter(Boolean)
              .join(" "),
            { quiet: true, timeoutMs: resolveChannelCmdTimeoutMs() },
          );
        } catch {}
      }
      if (envWritten || rollbackRecord || cliAddAttempted) {
        // The error says whether the undo finished, so the UI never claims a
        // restore that did not happen.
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
              provider: "whatsapp",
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

    return {
      restartSource: "channels:whatsapp",
      restartReason: `whatsapp/${accountId}`,
      responseBase: {
        channel: "whatsapp",
        account: { id: accountId, name, envKey },
        binding: {
          agentId,
          match: normalizeBindingMatch({ channel: "whatsapp", accountId }),
        },
        restartRequired: true,
      },
    };
  };

  return { cleanupWhatsAppAuthFiles, createWhatsAppChannelAccount };
};

module.exports = { createWhatsAppChannelAccounts };
