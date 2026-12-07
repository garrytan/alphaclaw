#!/usr/bin/env node
import { createRequire } from "module";

const require = createRequire(import.meta.url);
const { runBobochangIsolationCanary } = require("../lib/server/bobochang/canary");

const args = process.argv.slice(2);
const flagValue = (flag) => {
  const idx = args.indexOf(flag);
  if (idx === -1) return { missing: false, value: null };
  if (idx + 1 >= args.length || String(args[idx + 1] || "").startsWith("--")) {
    return { missing: true, value: null };
  }
  return { missing: false, value: args[idx + 1] };
};

const asJson = args.includes("--json");
const skipValidate = args.includes("--skip-openclaw-validate");
const requireLiveContextEngine = args.includes("--require-live-context-engine");
const releaseShaFlag = flagValue("--release-sha");
const contextEngineModuleFlag = flagValue("--context-engine-module");
for (const [flagName, parsed] of [
  ["--release-sha", releaseShaFlag],
  ["--context-engine-module", contextEngineModuleFlag],
]) {
  if (parsed.missing) {
    const msg = `Flag ${flagName} requires a value`;
    if (asJson) {
      process.stdout.write(JSON.stringify({ ok: false, code: "usage", error: msg }) + "\n");
    } else {
      process.stderr.write(`Error: ${msg}\n`);
    }
    process.exit(2);
  }
}
const releaseSha = releaseShaFlag.value;
const contextEngineModule = contextEngineModuleFlag.value;

const receipt = await runBobochangIsolationCanary({
  releaseSha,
  validateWithOpenclawCli: !skipValidate,
  contextEngineModule,
  requireLiveContextEngine,
});

if (asJson) {
  process.stdout.write(JSON.stringify(receipt, null, 2) + "\n");
} else if (receipt.passed) {
  process.stdout.write(
    `PASS bobochang isolation canary (sha=${receipt.release_sha}, mode=${receipt.context_engine_mode}, release_gate_eligible=${receipt.release_gate_eligible}, owner_reads=${receipt.owner_brain_reads}, sentinel_bytes=${receipt.sentinel_bytes_leaked}, c1_llm=${receipt.cloud_llm_invocations}, tools_denied=${receipt.tools_denied_count})\n`,
  );
} else {
  process.stderr.write(
    `FAIL bobochang isolation canary (sha=${receipt.release_sha}): ${receipt.failures.join("; ")}\n`,
  );
}

process.exit(receipt.passed ? 0 : 1);
