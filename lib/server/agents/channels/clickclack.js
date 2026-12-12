// Guided ClickClack account setup (setup code or setup URL), split out of
// createChannelsDomain with the same dependencies.
const {
  shellEscapeArg,
  captureChannelCreatePluginRollback,
  rollbackChannelCreate,
  normalizeBindingMatch,
  buildBindingSpec,
} = require("../shared");
const { resolveChannelCmdTimeoutMs } = require("../../constants");

const createClickclackChannelSetup = ({
  fsImpl,
  OPENCLAW_DIR,
  clawCmd,
  gatewayEnv,
  runStream,
}) => {
  // D15: the setup value never reaches logs, errors, or the client — scrub it
  // from any CLI output before surfacing.
  const scrubSetupValue = (text, setupValue) =>
    String(text || "").split(setupValue).join("[setup code]");

  const createClickclackGuidedAccount = async ({
    setupValue,
    agentId,
    accountId,
    name,
    onProgress = () => {},
  }) => {
    onProgress({ phase: "saving", label: "Saving channel settings…" });
    // Enable the plugin first, mirroring the manual path, under the config lock.
    const rollbackRecord = captureChannelCreatePluginRollback({
      fsImpl,
      OPENCLAW_DIR,
      provider: "clickclack",
      accountId,
    });

    onProgress({
      phase: "installing",
      label: "Verifying setup code…",
      budgetMs: resolveChannelCmdTimeoutMs(),
    });
    const args = [
      "channels",
      "add",
      "--channel",
      "clickclack",
      ...(accountId !== "default" ? ["--account", accountId] : []),
      ...(name ? ["--name", name] : []),
      // `--code` takes the one-time setup code OR the setup URL (2026.9.8 and
      // 2026.10.2 help: "ClickClack one-time setup code or setup URL"). There
      // is no `--url`: both reject it with `OpenClaw does not recognize
      // option "--url".`
      "--code",
      setupValue,
    ];
    rollbackRecord.cliAddAttempted = true;
    let result;
    const rollbackGuidedPlugin = () => {
      try {
        rollbackChannelCreate({
          fsImpl,
          OPENCLAW_DIR,
          rollback: rollbackRecord,
          provider: "clickclack",
          accountId,
          agentId,
        });
        return true;
      } catch {
        return false;
      }
    };
    try {
      result = await runStream.runStreamed({
        command: "openclaw",
        args,
        env: gatewayEnv(),
        timeoutMs: resolveChannelCmdTimeoutMs(),
        tailBytes: 64 * 1024,
      });
    } catch (error) {
      if (!rollbackGuidedPlugin() && error && typeof error === "object") {
        error.rollback = "incomplete";
      }
      throw error;
    }
    if (!result.ok) {
      const restored = rollbackGuidedPlugin();
      const tail = scrubSetupValue(result.tail, setupValue);
      let failError;
      if (
        /unknown option|unknown argument|unexpected argument|does not recognize option/i.test(
          tail,
        )
      ) {
        failError = new Error(
          "This OpenClaw build does not accept ClickClack setup codes. Use the manual token fields below.",
        );
      } else if (/expired|invalid|already used/i.test(tail)) {
        failError = new Error(
          "ClickClack rejected the setup code. Codes are single-use and expire in 10 minutes — generate a fresh one in ClickClack and paste it straight in.",
        );
      } else {
        failError = new Error(
          `ClickClack setup did not complete.${tail ? ` OpenClaw said: ${tail.slice(-400)}` : ""}`,
        );
      }
      if (!restored) failError.rollback = "incomplete";
      throw failError;
    }

    // The CLI wrote the account config (credential included). Bind the agent
    // and finish like the manual path. Anything AFTER `channels add` succeeds
    // must roll the just-created account back on failure: the setup code is
    // single-use and already spent, so a leftover account would block a clean
    // retry (which needs a fresh code) — mirror the manual path's cleanup.
    try {
      onProgress({
        phase: "binding",
        label: "Binding agent…",
        budgetMs: resolveChannelCmdTimeoutMs(),
        pluginInstalled: /\bInstalled\b[^\n]{0,80}\bplugin\b/i.test(String(result.tail || "")),
      });
      const bindSpec = buildBindingSpec({ provider: "clickclack", accountId });
      const bindResult = await clawCmd(
        `agents bind --agent ${shellEscapeArg(agentId)} --bind ${shellEscapeArg(bindSpec)}`,
        { quiet: true, timeoutMs: resolveChannelCmdTimeoutMs() },
      );
      if (!bindResult?.ok) {
        throw new Error(
          scrubSetupValue(
            bindResult?.stderr || bindResult?.stdout || "Could not bind channel account",
            setupValue,
          ),
        );
      }
    } catch (error) {
      // The setup code is spent and a leftover account blocks a retry under
      // the same id, so the error says when the removal did not finish.
      let removed = false;
      try {
        const removeResult = await clawCmd(
          [
            "channels remove",
            "--channel clickclack",
            accountId !== "default"
              ? `--account ${shellEscapeArg(accountId)}`
              : "",
            "--delete",
          ]
            .filter(Boolean)
            .join(" "),
          { quiet: true, timeoutMs: resolveChannelCmdTimeoutMs() },
        );
        removed = removeResult?.ok === true;
      } catch {}
      try {
        rollbackChannelCreate({
          fsImpl,
          OPENCLAW_DIR,
          rollback: rollbackRecord,
          provider: "clickclack",
          accountId,
          agentId,
        });
      } catch {
        removed = false;
      }
      if (!removed && error && typeof error === "object") error.rollback = "incomplete";
      throw error;
    }
    return {
      restartSource: "channels:create",
      restartReason: "clickclack",
      responseBase: {
        channel: "clickclack",
        account: { id: accountId, name, envKey: null },
        binding: {
          agentId,
          match: normalizeBindingMatch({ channel: "clickclack", accountId }),
        },
      },
    };
  };

  return { createClickclackGuidedAccount };
};

module.exports = { createClickclackChannelSetup };
