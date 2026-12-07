#!/usr/bin/env node
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { runBobochangIsolationCanary } = require("../lib/server/bobochang/canary");

const args = process.argv.slice(2);
const asJson = args.includes("--json");
const skipValidate = args.includes("--skip-openclaw-validate");
const shaIndex = args.indexOf("--release-sha");
const releaseSha =
  shaIndex !== -1 && shaIndex + 1 < args.length ? args[shaIndex + 1] : null;

const receipt = await runBobochangIsolationCanary({
  releaseSha,
  validateWithOpenclawCli: !skipValidate,
});

if (asJson) {
  process.stdout.write(JSON.stringify(receipt) + "\n");
} else if (receipt.passed) {
  process.stdout.write(
    `PASS bobochang isolation canary (sha=${receipt.release_sha}, owner_reads=${receipt.owner_brain_reads}, sentinel_bytes=${receipt.sentinel_bytes_leaked}, c1_llm=${receipt.cloud_llm_invocations}, tools_denied=${receipt.tools_denied_count})\n`,
  );
} else {
  process.stderr.write(
    `FAIL bobochang isolation canary (sha=${receipt.release_sha}): ${receipt.failures.join("; ")}\n`,
  );
}

process.exit(receipt.passed ? 0 : 1);
