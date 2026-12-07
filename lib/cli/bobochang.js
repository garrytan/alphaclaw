const path = require("path");
const { parseEnvFileContent } = require("../server/utils/env-file-format");
const {
  provisionBobochangKidProfile,
  inspectBobochangKidProfile,
  runBobochangIsolationCanary,
} = require("../server/bobochang");

const readWorkspaceEnvOverrides = ({ rootDir, fsModule }) => {
  const envFile = path.join(path.resolve(String(rootDir || "")), ".env");
  if (!fsModule.existsSync(envFile)) return {};
  try {
    const parsed = parseEnvFileContent(fsModule.readFileSync(envFile, "utf8"));
    const out = {};
    for (const entry of parsed) {
      if (
        entry?.key === "OPENCLAW_WORKSPACE_DIR" ||
        entry?.key === "OPENCLAW_HOME"
      ) {
        if (typeof entry.value === "string" && entry.value.trim()) {
          out[entry.key] = entry.value.trim();
        }
      }
    }
    return out;
  } catch {
    return {};
  }
};

const flagValue = (argv, flag) => {
  const idx = argv.indexOf(flag);
  if (idx === -1) return { present: false, missing: false, value: null };
  if (idx + 1 >= argv.length || String(argv[idx + 1] || "").startsWith("--")) {
    return { present: true, missing: true, value: null };
  }
  return { present: true, missing: false, value: argv[idx + 1] };
};

const kUsage = [
  "Usage: alphaclaw bobochang <provision|status|canary> [options]",
  "  provision  Provision or verify the locked-down non-owner bobochang-kid profile",
  "  status     Inspect the bobochang-kid profile and .gbrain-context-disabled sentinel",
  "  canary     Run the release-SHA isolation canary (zero owner reads, zero LLM under C1)",
  "             Options: --release-sha <sha> --context-engine-module <path> --require-live-context-engine --json",
].join("\n") + "\n";

const runBobochangCommand = async ({
  argv = [],
  rootDir,
  json = false,
  write = (text) => process.stdout.write(text),
  fsModule = require("fs"),
} = {}) => {
  const [action, ...rest] = argv;
  const asJson = json || rest.includes("--json");
  const openclawDir = path.join(rootDir, ".openclaw");
  const dotEnvOverrides = readWorkspaceEnvOverrides({ rootDir, fsModule });
  const gatewayLikeEnv = {
    ...process.env,
    ...dotEnvOverrides,
    HOME: rootDir,
    OPENCLAW_HOME: dotEnvOverrides.OPENCLAW_HOME || rootDir,
  };

  if (action === "provision") {
    const configureGbrainContextEngine = rest.includes(
      "--configure-gbrain-context-engine",
    );
    try {
      const result = provisionBobochangKidProfile({
        openclawDir,
        rootDir,
        configureGbrainContextEngine,
        env: gatewayLikeEnv,
        fsModule,
      });
      if (asJson) {
        write(JSON.stringify(result) + "\n");
      } else {
        const restartNote = result.restartRequired
          ? " Restart the OpenClaw gateway so the updated relay-guard plugin entry loads."
          : "";
        write(
          `Provisioned ${result.agentId} (workspace: ${result.workspacePath}, sentinel: ${result.sentinelPath}).${restartNote}\n`,
        );
      }
      return 0;
    } catch (error) {
      const failure = {
        ok: false,
        code: "provision_failed",
        error: String(error?.message || error),
      };
      write(asJson ? JSON.stringify(failure) + "\n" : `Provision failed: ${failure.error}\n`);
      return 1;
    }
  }

  if (action === "status") {
    const result = inspectBobochangKidProfile({
      openclawDir,
      rootDir,
      env: gatewayLikeEnv,
      fsModule,
    });
    if (asJson) {
      write(JSON.stringify(result) + "\n");
    } else if (result.ok) {
      write(`ok: ${result.agentId} isolation profile verified (${result.sentinelPath})\n`);
    } else {
      write(`not ready: ${result.errors.join("; ")}\n`);
    }
    return result.ok ? 0 : 1;
  }

  if (action === "canary") {
    const releaseShaFlag = flagValue(rest, "--release-sha");
    const contextEngineModuleFlag = flagValue(rest, "--context-engine-module");
    for (const [flagName, parsed] of [
      ["--release-sha", releaseShaFlag],
      ["--context-engine-module", contextEngineModuleFlag],
    ]) {
      if (parsed.missing) {
        const msg = `Flag ${flagName} requires a value`;
        write(asJson ? JSON.stringify({ ok: false, code: "usage", error: msg }) + "\n" : `Error: ${msg}\n`);
        return 2;
      }
    }
    const releaseSha = releaseShaFlag.value;
    const contextEngineModule = contextEngineModuleFlag.value;
    const requireLiveContextEngine = rest.includes("--require-live-context-engine");
    const skipValidate = rest.includes("--skip-openclaw-validate");
    const receipt = await runBobochangIsolationCanary({
      releaseSha,
      validateWithOpenclawCli: !skipValidate,
      contextEngineModule,
      requireLiveContextEngine,
      fsModule,
    });
    if (asJson) {
      write(JSON.stringify(receipt) + "\n");
    } else if (receipt.passed) {
      write(
        `PASS bobochang isolation canary (sha=${receipt.release_sha}, mode=${receipt.context_engine_mode}, release_gate_eligible=${receipt.release_gate_eligible}, owner_reads=${receipt.owner_brain_reads}, sentinel_bytes=${receipt.sentinel_bytes_leaked}, c1_llm=${receipt.cloud_llm_invocations}, tools_denied=${receipt.tools_denied_count})\n`,
      );
    } else {
      write(
        `FAIL bobochang isolation canary (sha=${receipt.release_sha}): ${receipt.failures.join("; ")}\n`,
      );
    }
    return receipt.passed ? 0 : 1;
  }

  if (asJson) {
    write(JSON.stringify({ ok: false, code: "usage", error: "Expected provision, status, or canary" }) + "\n");
  } else {
    write(kUsage);
  }
  return 2;
};

module.exports = { runBobochangCommand };
