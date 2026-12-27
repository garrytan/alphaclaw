#!/usr/bin/env node
"use strict";

// Primitive boot-time crash guards: before the server loads, an unhandled
// rejection must not kill boot silently (Node 22 default) and an uncaught
// exception must exit LOUDLY. The server lifecycle orchestrator
// (lib/server/init/server-lifecycle.js) replaces these with the full guarded
// versions once it installs.
process.on("unhandledRejection", (reason) => {
  console.error(
    `[alphaclaw] Unhandled rejection during boot (continuing): ${reason?.stack || reason}`,
  );
});
process.on("uncaughtException", (error) => {
  console.error(`[alphaclaw] Uncaught exception during boot: ${error?.stack || error}`);
  process.exit(1);
});

// The deployment environment as received, before anything below changes
// process.env: a runtime .env reload falls back to it (lib/server/env.js) and
// a self-update respawn starts from it (lib/server/alphaclaw-version.js).
require("../lib/server/deployment-only-env").recordDeploymentEnvBaseline(process.env);

const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync, execSync } = require("child_process");
const { resolveOpenclawChildConfigPath } = require("../lib/server/openclaw-config-path");

// constants.js snapshots ALPHACLAW_ROOT_DIR at first require — the env MUST
// be set before any ../lib require (v0.9.38 regression: helpers/
// self-dependency load constants), or a `--root-dir` run splits state across
// two roots. Same precedence as the re-derivation further down:
// --root-dir flag → ALPHACLAW_ROOT_DIR env → ~/.alphaclaw.
const resolveRootDirFromArgv = (argv) => {
  const flagIndex = argv.indexOf("--root-dir");
  const flagRootDir =
    flagIndex !== -1 && flagIndex + 1 < argv.length
      ? argv[flagIndex + 1]
      : undefined;
  return (
    flagRootDir ||
    process.env.ALPHACLAW_ROOT_DIR ||
    path.join(os.homedir(), ".alphaclaw")
  );
};
const kRootArgs = process.argv.slice(2);
const kRootFlagIndex = kRootArgs.indexOf("--root-dir");
const kRootDirSource = kRootFlagIndex !== -1 && kRootArgs[kRootFlagIndex + 1]
  ? "cli"
  : process.env.ALPHACLAW_ROOT_DIR ? "environment" : "default_home";
process.env.ALPHACLAW_ROOT_DIR = resolveRootDirFromArgv(kRootArgs);
// constants.js snapshots PORT at first require too, so `--port` must land in
// the env BEFORE the ../lib requires below (fix wave F193: the flag used to
// be applied only in section 1, after the requires — the placeholder, the
// agent shell and `alphaclaw admin` targeted the flag port while Express
// bound the env/default port). Same helper shape as the root-dir resolution;
// section 1 re-applies it idempotently.
const resolvePortFlagFromArgv = (argv) => {
  const flagIndex = argv.indexOf("--port");
  return flagIndex !== -1 && flagIndex + 1 < argv.length
    ? String(argv[flagIndex + 1]).trim()
    : "";
};
const kPortFlagPreRequire = resolvePortFlagFromArgv(process.argv.slice(2));
if (kPortFlagPreRequire) process.env.PORT = kPortFlagPreRequire;

const {
  shouldSkipSystemCronInstall,
  resolveGitAskPassPath,
  resolveGitShimPath,
  prependGitShimDirToPath,
  normalizeGitSyncFilePath,
  validateGitSyncFilePath,
  resolveRealGitPath,
  shouldRefreshHourlyGitSyncScript,
} = require("../lib/cli/git-runtime");
const {
  kSystemBinDir,
  resolveHostBinDir,
  prependPathDir,
  removeStaleSystemGitShim,
} = require("../lib/cli/host-bin");
const {
  relinkPersistentBins,
  formatPersistentBinsLog,
} = require("../lib/cli/persistent-bins");
const {
  buildSystemCronFile,
  isSafeCronSchedule,
  resolveSyncScheduleOptions,
} = require("../lib/cli/system-cron");
const {
  ensureMainUpstream,
  restoreMissingOpenclawConfigFromRemote,
} = require("../lib/cli/openclaw-config-restore");
const {
  writeGitAskpassScript,
  kGitAskpassScript,
} = require("../lib/git-askpass-script");
const { kGithubRepoSlugPattern } = require("../lib/server/helpers");
const { performGitSync, parseGitSyncPaths, isGitSyncOff, kGitMaxBufferBytes } = require("../lib/cli/git-sync");
const { getGitSyncCode } = require("../lib/cli/git-sync-codes");
const { recordGitSyncRun } = require("../lib/cli/git-sync-status");
const {
  resolveWriterLockPath,
  acquireWriterLock,
} = require("../lib/cli/git-writer-lock");
const { resolveSelfDependency } = require("../lib/server/self-dependency");
const { withPinnedOpenclawOnPath } = require("../lib/server/openclaw-build");
const {
  migrateManagedInternalFiles,
} = require("../lib/server/internal-files-migration");
const { readSystemCronConfig, startManagedScheduler } = require("../lib/server/system-cron");
const { reconcileLaunchAgent } = require("../lib/cli/launch-agent");
const { assertSupportedNodeVersion } = require("../lib/node-runtime");
const { isEarlyExitCliCommand, isJsonCliInvocation } = require("../lib/boot-cli-verbs");

// ---------------------------------------------------------------------------
// Parse CLI flags
// ---------------------------------------------------------------------------

const args = process.argv.slice(2);

const flagValue = (argv, ...flags) => {
  for (const flag of flags) {
    const idx = argv.indexOf(flag);
    if (idx !== -1 && idx + 1 < argv.length) {
      return argv[idx + 1];
    }
  }
  return undefined;
};

const kGlobalValueFlags = new Set(["--root-dir", "--port"]);
const splitGlobalAndCommandArgs = (argv) => {
  const globalArgs = [];
  let index = 0;
  while (index < argv.length) {
    const token = argv[index];
    if (!token.startsWith("-")) break;
    globalArgs.push(token);
    if (kGlobalValueFlags.has(token) && index + 1 < argv.length) {
      globalArgs.push(argv[index + 1]);
      index += 2;
      continue;
    }
    index += 1;
  }
  return {
    globalArgs,
    commandArgs: argv.slice(index),
  };
};

const { globalArgs, commandArgs } = splitGlobalAndCommandArgs(args);
const command = commandArgs[0];
const commandScope = commandArgs[1];
const commandAction = commandArgs[2];

// `<verb> --json` (issue #140, ALPH-39): stdout carries exactly one JSON
// document, so every log line moves to stderr from here on, the boot lines
// below ("Root directory", "Loaded .env", the pending-update install) included.
// The verb writes its document with process.stdout.write. The verb list and
// its flag parsing live in lib/boot-cli-verbs.js.
const kJsonOutput = isJsonCliInvocation(commandArgs);
if (kJsonOutput || command === "transcript-delta") {
  console.log = (...logArgs) => console.error(...logArgs);
  console.info = console.log;
}

const pkg = JSON.parse(
  fs.readFileSync(path.join(__dirname, "..", "package.json"), "utf8"),
);

if (
  args.includes("--version") ||
  args.includes("-v") ||
  command === "version"
) {
  console.log(pkg.version);
  process.exit(0);
}

if (!command || command === "help" || args.includes("--help")) {
  console.log(`
alphaclaw v${pkg.version}

Usage: alphaclaw <command> [options]

Commands:
  start     Start the AlphaClaw server (Setup UI + gateway manager)
  git-sync  Commit, integrate and push the managed .openclaw directory using GITHUB_TOKEN
  doctor finding complete  Mark a queued Doctor finding fixed after verification
  telegram topic add  Add/update Telegram topic mapping by thread ID
  telegram topic create  Create a Telegram forum topic and register it
  telegram topics list  List registered, discovered, and stale Telegram topics
  diagnose  Print a read-only diagnostic bundle from the data volume (boot reports, channel state, pidfile, state DB schema, incidents, backups, log tail)
  openclaw-package check [--pin <version>] [--json]  Verify the pinned OpenClaw package setting (ALPHACLAW_OPENCLAW_PACKAGES) without applying it
  apply-scheduled-health-grants  One-shot, fail-open pre-launch deploy hook that grafts pre-approved scheduledReadOnlyGrants into openclaw.json (inert unless ALPHACLAW_SCHEDULED_GRANTS_SPEC is set)
  bobochang <provision|status|canary> [--json]  Provision, inspect, or run the isolation canary for the non-owner bobochang-kid profile
  transcript-delta  Stream redacted OpenClaw SQLite transcript and trajectory deltas as NDJSON
  guest-notes sweep [--apply]  List (and with --apply, delete) guest notes AlphaClaw can no longer reach
  admin <METHOD> <path>  Administer AlphaClaw via the local API (requires features.agentAdmin)
  admin manifest  Print the agent-admin operation catalog
  version   Print version

Global options:
--version, -v       Print version
--help              Show this help message

start options:
--root-dir <path>   Persistent data directory (default: ~/.alphaclaw)
--port <number>     Server port (default: 3000)

git-sync options:
  --message, -m <text> Commit message
  --file, -f <path>    Optional file path in .openclaw to sync only one file
  --trigger <kind>     scheduled | manual | caller (default caller); sets the default budgets
  --deadline-seconds <n>  Whole-run time budget (default 600 scheduled, 25 otherwise)
  --json               Print one JSON result ({"gitSync":{outcome,code,message,...}}) on stdout; logs go to stderr
  --lock-wait <n>      Seconds to wait for alphaclaw-writer.lock (default 120 scheduled, 15 otherwise;
                      env ALPHACLAW_GIT_LOCK_TIMEOUT_SECONDS)
                      Only paths with working-tree changes are committed; set ALPHACLAW_GIT_SYNC_PATHS
                      (comma-separated) to limit them further. Exit 0 synced, 1 refused/failed,
                      2 usage, 75 skipped (lock busy or out of time).

telegram topic add options:
  --thread <id>       Telegram thread ID
  --name <text>       Topic name
  --system <text>     Optional system instructions
  --agent <id>        Optional agent ID for per-topic routing
  --group <id>        Optional group ID override (auto-resolves when one group exists)

telegram topic create options:
  --group <id>        Telegram group (chat) ID
  --name <text>       Topic name
  --agent <id>        Optional agent ID for per-topic routing

telegram topics list options:
  --group <id>        Optional group ID filter
  --agent <id>        Only the topics this agent's reference file lists
  --json              Machine-readable JSON output

doctor finding complete options:
  --id <id>           Doctor finding ID
  --run <run-id>      Queued fix run ID
  --token <token>     One-time completion token

diagnose options:
  --json              One JSON line instead of markdown (the bundle is redacted either way)
  --root-dir <path>    Deployment data root; overrides ALPHACLAW_ROOT_DIR, then ~/.alphaclaw
                      Exit 0 means evidence was collected, not that the gateway is healthy.

openclaw-package check options:
  --pin <version>     Check the entry for this OpenClaw version instead of the installed one
  --json              One JSON line: { ok, reason, message, notChecked, ... }

bobochang options:
  --release-sha <sha> Tag the canary receipt with a specific release SHA
  --context-engine-module <path>  Load an installed gbrain-context-engine probe module during canary
  --require-live-context-engine   Fail canary unless a live context-engine module was verified
  --configure-gbrain-context-engine  Always add gbrain-context-engine excludedAgentIds entry during provision
  --skip-openclaw-validate  Skip spawning the local openclaw CLI during canary validation (marks canary incomplete)
  --json              One JSON line with the provision, status, or canary result

transcript-delta options:
  --echo-hmac-key-file <path>  Path to 0600 echo HMAC key file (or env GBRAIN_TRACE_ECHO_HMAC_KEY_PATH)
  --cursor-stdin        Read ProducerCursorInputV1 JSON from stdin
  --cursor-file <path>  Read cursor JSON from a 0600 file inside a 0700 directory
  --channel <name|all>  Filter sessions by channel (for example: telegram)
  --agent <id>          Filter to specific agent ID (repeatable or comma-separated)
  --session <id>        Filter to one session ID
  --include-archives    Stream .jsonl.{reset,deleted}.*.zst archive backfill
  --from <ISO|date>     Lower timestamp bound (inclusive)
  --to <ISO|date>       Upper timestamp bound (inclusive)
  --state-dir <path>    Override OpenClaw state dir (defaults to OPENCLAW_STATE_DIR or <root>/.openclaw)
  --root-dir <path>     Deployment data root; overrides ALPHACLAW_ROOT_DIR, then ~/.alphaclaw
  --host-id <id>        Host identifier announced in producer_hello
  --max-bytes <n>       Soft cumulative output byte budget before clean checkpoint stop
  --max-events <n>      Soft event count budget before clean checkpoint stop
  --checkpoint-events <n>  Max events per envelope-atomic session_cursor (default 500)
  --checkpoint-bytes <n>   Max uncompressed bytes per session_cursor (default 8388608)
  --budget-ms <n>       Soft wall-clock budget in milliseconds
  --json                Emit Trace Producer Protocol v1 NDJSON frames on stdout (default)

guest-notes options:
  --apply             Delete each listed note through the box's gbrain CLI (restorable for 72 h)
  --json              One JSON line instead of the summary

admin options:
  --json              One JSON line instead of indented JSON or the --summary digest

With --json, stdout carries exactly one JSON document and every log line goes to stderr.

Examples:
  alphaclaw git-sync --message "sync workspace"
  alphaclaw git-sync --message "update config" --file "workspace/app/config.json"
  alphaclaw telegram topic add --thread 12 --name "Testing"
  alphaclaw telegram topic add --thread 12 --name "Testing" --system "Handle QA requests"
  alphaclaw telegram topic add --thread 12 --name "Ops" --agent ops
  alphaclaw telegram topic create --group -1001234567890 --name "Launch"
  alphaclaw telegram topics list --group -1001234567890 --json
  alphaclaw diagnose
  alphaclaw diagnose --json > diagnose.json
  # /data is an example; select your deployment's actual data directory.
  alphaclaw diagnose --root-dir /data
  alphaclaw diagnose --root-dir /data --json > diagnose.json
`);
  process.exit(0);
}

if (command === "start") {
  try {
    assertSupportedNodeVersion();
  } catch (error) {
    console.error(`[alphaclaw] ${error.message}`);
    process.exit(1);
  }
  process.env.PATH = withPinnedOpenclawOnPath({
    installDir: resolveSelfDependency({ fsImpl: fs }).installDir,
    pathValue: process.env.PATH,
  });
}

const resolveGithubRepoPath = (value) =>
  String(value || "")
    .trim()
    .replace(/^git@github\.com:/, "")
    .replace(/^https:\/\/github\.com\//, "")
    .replace(/\.git$/, "");

// ---------------------------------------------------------------------------
// 1. Resolve root directory
// ---------------------------------------------------------------------------

// Idempotent re-derivation of the pre-require resolution at the top of this
// file (same helper, same argv, and ALPHACLAW_ROOT_DIR already carries the
// resolved value) — it cannot disagree with the root the ../lib requires
// snapshotted.
const rootDir = resolveRootDirFromArgv(args);

process.env.ALPHACLAW_ROOT_DIR = rootDir;

// /usr/local/bin for a root install, <rootDir>/bin otherwise (lib/cli/host-bin.js).
const hostBinDir = resolveHostBinDir({ rootDir });

const portFlag = flagValue(args, "--port");
if (portFlag) {
  process.env.PORT = portFlag;
}

// PORT is final after the --port flag above; the SETUP_PASSWORD check
// further down still guards before the real server binds.
const kPort = String(process.env.PORT || "3000").trim();

// ---------------------------------------------------------------------------
// 1a. Reserved-port guard
// ---------------------------------------------------------------------------
// This guard MUST precede the placeholder spawn below: the placeholder binds
// kPort immediately, and a misconfigured PORT=18789 would briefly squat the
// gateway's own port before this fatal exit fired.
if (kPort === "18789") {
  console.error(
    [
      "[alphaclaw] Fatal config error: AlphaClaw cannot be started on port 18789.",
      "[alphaclaw] Port 18789 is reserved for the OpenClaw gateway.",
    ].join("\n"),
  );
  process.exit(1);
}

// ---------------------------------------------------------------------------
// 1a'. `alphaclaw diagnose [--json]` — read-only evidence bundle (#76 A9)
// ---------------------------------------------------------------------------
// The operator's first move on a sick box, so it runs from HERE: rootDir and
// PORT are resolved, nothing has been spawned, and section 2's mkdir has not
// run. It derives the openclaw dir itself (the store derives the managed dir
// from it), reads .env only as a redaction source, opens watchdog.db
// read-only through the collector, and never creates a file or directory —
// a diagnose run on an empty root leaves it empty. Default output IS the
// markdown (paste it into the incident); --json is one line for tooling.
// Listed in lib/boot-cli-verbs.js so no placeholder binds the port for it.
if (command === "diagnose") {
  const asJson = commandArgs.includes("--json");
  const { collectDiagnose } = require("../lib/server/diagnose/collect");
  const { renderDiagnoseMarkdown } = require("../lib/server/diagnose/render");
  collectDiagnose({
    rootDir,
    rootSource: kRootDirSource,
    openclawDir: path.join(rootDir, ".openclaw"),
  })
    .then((bundle) => {
      process.stdout.write(
        asJson ? `${JSON.stringify(bundle)}\n` : `${renderDiagnoseMarkdown(bundle)}\n`,
      );
      process.exit(0);
    })
    .catch((error) => {
      console.error(`[alphaclaw] diagnose failed: ${error?.stack || error}`);
      process.exit(1);
    });
  return;
}

// 1a''. `alphaclaw openclaw-package check [--pin <version>] [--json]`: read-only.
// Verifies the pinned OpenClaw package setting the way a start would, without
// unpacking it into place. Exit 0 verified (or not set), 1 refused, 2 usage.
if (command === "openclaw-package") {
  const asJson = commandArgs.includes("--json");
  const pinIndex = commandArgs.indexOf("--pin");
  const pin = pinIndex >= 0 ? commandArgs[pinIndex + 1] || "" : null;
  if (commandScope !== "check" || (pinIndex >= 0 && !pin)) {
    console.error("Usage: alphaclaw openclaw-package check [--pin <version>] [--json]");
    process.exit(2);
  }
  const { checkOpenclawPackageSetting } = require("../lib/server/openclaw-package-override");
  const result = checkOpenclawPackageSetting({
    installDir: resolveSelfDependency({ fsImpl: fs }).installDir,
    openclawDir: path.join(rootDir, ".openclaw"),
    pin,
  });
  if (asJson) {
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } else if (result.ok) {
    process.stdout.write(`ok: ${result.message}\n`);
  } else {
    process.stdout.write(
      `refused (${result.reason}): ${result.message}${result.detail ? ` (${result.detail})` : ""}\nSee docs/upgrade-troubleshooting.md "OpenClaw from a pinned package".\n`,
    );
  }
  process.exit(result.ok ? 0 : result.usage ? 2 : 1);
}

// 1a'''. `alphaclaw apply-scheduled-health-grants`: one-shot, FAIL-OPEN deploy
// hook. Run from the Render template's start.sh BEFORE `alphaclaw start`, in
// the gateway-DOWN pre-launch window, it grafts a pre-approved
// scheduledReadOnlyGrants array into openclaw.json (hash-guarded, 0600 backup,
// `openclaw config validate` on a copy, consumed one-shot marker). It is inert
// unless ALPHACLAW_SCHEDULED_GRANTS_SPEC points at an operator-dropped spec,
// and ALWAYS exits 0 so a failure can never block the gateway from booting.
if (command === "apply-scheduled-health-grants") {
  try {
    const {
      applyScheduledReadOnlyGrantsOnce,
    } = require("../lib/server/deploy/scheduled-readonly-grants");
    const specFlagIndex = commandArgs.indexOf("--spec");
    const specPath =
      specFlagIndex >= 0 && commandArgs[specFlagIndex + 1]
        ? commandArgs[specFlagIndex + 1]
        : process.env.ALPHACLAW_SCHEDULED_GRANTS_SPEC || "";
    applyScheduledReadOnlyGrantsOnce({
      openclawDir: path.join(rootDir, ".openclaw"),
      specPath: specPath || null,
    });
  } catch (error) {
    // Belt-and-braces: the applier never throws, but if require() or argv
    // parsing does, the deploy must still boot the gateway.
    console.error(
      `[scheduled-grants] unexpected failure (booting without grants): ${error?.stack || error}`,
    );
  }
  process.exit(0);
}

// 1a''''. `alphaclaw transcript-delta`: host-local read-only OpenClaw SQLite
// & .zst archive trace delta producer (Trace Producer Protocol v1 NDJSON).
// Dispatched before the boot placeholder and without loading .env or touching
// the volume.
if (command === "transcript-delta") {
  const flushStdoutAndExit = (code) => {
    if (!process.stdout || !process.stdout.writable || process.stdout.writableEnded) {
      process.exit(code);
      return;
    }
    let exited = false;
    const finish = () => {
      if (exited) return;
      exited = true;
      process.stdout.off("error", finish);
      process.stdout.off("close", finish);
      process.exit(code);
    };
    process.stdout.once("error", finish);
    process.stdout.once("close", finish);
    process.stdout.write("", finish);
  };
  require("../lib/server/transcript-delta/cli")
    .runTranscriptDeltaCli({
      argv: commandArgs.slice(1),
      rootDir,
      rootDirExplicit: globalArgs.some((a) => a === "--root-dir" || a.startsWith("--root-dir=")),
      env: process.env,
      stdinStream: process.stdin,
      stdout: process.stdout,
    })
    .then((code) => flushStdoutAndExit(code))
    .catch((error) => {
      const { redactSecretText } = require("../lib/server/utils/redact");
      process.stdout.write(
        JSON.stringify({
          type: "producer_error",
          protocol: 1,
          code: "trace_producer_error",
          fatal: true,
          agent_id: null,
          session_id: null,
          message: redactSecretText(String(error?.message || error)),
        }) + "\n",
      );
      flushStdoutAndExit(1);
    });
  return;
}

// 1a'''. `alphaclaw bobochang <provision|status|canary> [--json]`: early-exit
// before the boot placeholder and without loading .env or touching the root on
// read-only status/canary runs.
if (command === "bobochang") {
  require("../lib/cli/bobochang")
    .runBobochangCommand({
      argv: commandArgs.slice(1),
      rootDir,
      json: kJsonOutput,
    })
    .then((code) => process.exit(code))
    .catch((error) => {
      const msg = String(error?.message || error);
      if (kJsonOutput) {
        process.stdout.write(
          JSON.stringify({ ok: false, code: "cli_error", message: msg }) + "\n",
        );
      } else {
        process.stderr.write(`Error: ${msg}\n`);
      }
      process.exit(1);
    });
  return;
}

// ---------------------------------------------------------------------------
// 1b. Boot placeholder server
// ---------------------------------------------------------------------------
// The heavy pre-listen work below (pending-update npm install up to 3min,
// gog CLI download, git fetches, migrations) used to leave the port silently
// closed — users saw connection-refused and platform health checks failed.
// Spawned HERE, right after ALPHACLAW_ROOT_DIR and PORT are resolved, so it
// also covers the pending self-update npm install below — previously a
// ~3-minute blind window before the old spawn point.
// The placeholder runs as a CHILD PROCESS (lib/boot-placeholder-child.js):
// the boot work below blocks THIS process's event loop for minutes (execSync
// npm install, gog download), so an in-process server would accept TCP but
// never answer HTTP during exactly the windows it exists to cover. The
// handler itself lives in lib/boot-placeholder.js where it is unit-testable.
// SIGTERM'd right before the real server starts; the real server's
// EADDRINUSE retry covers the close/rebind race. This now runs ABOVE the
// port/SETUP_PASSWORD fatal exits — safe, because the child self-exits via
// its ppid orphan check within ~3s of this process dying.
// The verb matrix lives in lib/boot-cli-verbs.js (unit-tested there). Anyone
// adding or changing an early-exit dispatch site below MUST update that
// module too, or the placeholder will fight a live server for the port.
const kIsEarlyExitCliCommand = isEarlyExitCliCommand({
  command,
  commandScope,
  commandAction,
});
const bootPlaceholder = (() => {
  // CLI verbs exit long before the server boots — don't bind a placeholder
  // web server for them (it would fight a live server for the port).
  if (kIsEarlyExitCliCommand) return null;
  try {
    const { spawn } = require("child_process");
    const child = spawn(
      process.execPath,
      [path.join(__dirname, "..", "lib", "boot-placeholder-child.js")],
      {
        env: {
          ...process.env,
          ALPHACLAW_PLACEHOLDER_PORT: String(Number.parseInt(kPort, 10) || 3000),
          // Explicit parent identity for the child's orphan check — the
          // sampled-ppid fallback races a parent that exits before the
          // child's first sample (fatal PORT/password guards below).
          ALPHACLAW_PARENT_PID: String(process.pid),
          // The headline says "updating" only for a pending self-update
          // (the marker below); every other boot is a restart.
          ALPHACLAW_PLACEHOLDER_KIND: fs.existsSync(path.join(rootDir, ".alphaclaw-update-pending"))
            ? "updating"
            : "restarting",
        },
        stdio: "ignore",
      },
    );
    child.on("error", () => {});
    return child;
  } catch {
    return null;
  }
})();

// ---------------------------------------------------------------------------
// 2. Create directory structure
// ---------------------------------------------------------------------------

const openclawDir = path.join(rootDir, ".openclaw");
fs.mkdirSync(openclawDir, { recursive: true });
const { hourlyGitSyncPath } = migrateManagedInternalFiles({
  fs,
  openclawDir,
});
console.log(`[alphaclaw] Root directory: ${rootDir}`);

// Check for pending update marker (written by the update endpoint before restart).
// In environments where the container filesystem is ephemeral (Railway, etc.),
// the npm install from the update endpoint is lost on restart. This re-runs it
// from the fresh container using the persistent volume marker.
const pendingUpdateMarker = path.join(rootDir, ".alphaclaw-update-pending");
if (fs.existsSync(pendingUpdateMarker)) {
  const selfDep = resolveSelfDependency({ fsImpl: fs });
  if (selfDep.isGit) {
    // Git-based installs update by redeploying (which reinstalls from the pinned
    // ref), not by `npm install <pkg>@latest`. Clear the marker and move on.
    console.log(
      "[alphaclaw] Pending update marker found, but this install is git-based; updates apply on redeploy. Skipping npm install.",
    );
    fs.unlinkSync(pendingUpdateMarker);
  } else {
    const selfUpdatePackageName = selfDep.key || "alphaclaw";
    console.log(
      `[alphaclaw] Pending update detected, installing ${selfUpdatePackageName}@latest...`,
    );
    try {
      const { buildNpmInstallEnv } = require("../lib/server/alphaclaw-version");
      const { getDeploymentEnvBaseline } = require("../lib/server/deployment-only-env");
      execFileSync(
        "npm",
        ["install", `${selfUpdatePackageName}@latest`, "--omit=dev", "--prefer-online"],
        {
          cwd: selfDep.installDir,
          env: buildNpmInstallEnv(getDeploymentEnvBaseline() || process.env),
          stdio: kJsonOutput ? ["inherit", 2, "inherit"] : "inherit",
          timeout: 180000,
        },
      );
      fs.unlinkSync(pendingUpdateMarker);
      console.log("[alphaclaw] Update applied successfully");
    } catch (e) {
      console.log(`[alphaclaw] Update install failed: ${e.message}`);
      fs.unlinkSync(pendingUpdateMarker);
    }
  }
}

// OpenClaw from a sha-pinned package (ALPHACLAW_OPENCLAW_PACKAGES, deployment
// env only): applied here, after the placeholder holds the port and after a
// pending self-update install, before anything runs openclaw. It never
// throws; a refusal is recorded and the gateway launch check refuses.
if (command === "start") {
  try {
    const { applyOpenclawPackageAtBoot } = require("../lib/server/openclaw-package-override");
    applyOpenclawPackageAtBoot({
      installDir: resolveSelfDependency({ fsImpl: fs }).installDir,
      managedDir: path.join(openclawDir, ".alphaclaw"),
      openclawDir,
    });
  } catch (e) {
    console.error(`[alphaclaw] openclaw package step failed: ${e.message}`);
  }
}

// ---------------------------------------------------------------------------
// 3. Symlink ~/.openclaw -> <root>/.openclaw
// ---------------------------------------------------------------------------

const homeOpenclawLink = path.join(os.homedir(), ".openclaw");
try {
  if (!fs.existsSync(homeOpenclawLink)) {
    fs.symlinkSync(openclawDir, homeOpenclawLink);
    console.log(`[alphaclaw] Symlinked ${homeOpenclawLink} -> ${openclawDir}`);
  }
} catch (e) {
  console.log(`[alphaclaw] Symlink skipped: ${e.message}`);
}

// Divergence warning (issue #25): a REAL ~/.openclaw directory with its own
// state db means some openclaw invocation ran without OPENCLAW_STATE_DIR and
// built a second, divergent state database (the incident box had a 1.1MB
// stray next to the real 392MB one — and `openclaw status` read the stray,
// reporting a healthy gateway as "No channels configured"). The symlink above
// is skipped whenever the path exists, so this warning is the only signal.
try {
  if (path.resolve(homeOpenclawLink) !== path.resolve(openclawDir)) {
    const linkStat = fs.lstatSync(homeOpenclawLink);
    if (
      linkStat.isDirectory() &&
      !linkStat.isSymbolicLink() &&
      fs.existsSync(path.join(homeOpenclawLink, "state", "openclaw.sqlite"))
    ) {
      console.warn(
        [
          `[alphaclaw] WARNING: ${homeOpenclawLink} is a real directory with its own state database,`,
          `[alphaclaw]          separate from the managed state dir ${openclawDir}.`,
          "[alphaclaw]          Something ran `openclaw` without OPENCLAW_STATE_DIR (operator shell, cron)",
          "[alphaclaw]          and built a second, divergent state db — commands reading it will show",
          "[alphaclaw]          empty channels/sessions while the real gateway runs. Move it aside, e.g.:",
          `[alphaclaw]          mv ${homeOpenclawLink} ${homeOpenclawLink}.stray`,
        ].join("\n"),
      );
    }
  }
} catch {}

// ---------------------------------------------------------------------------
// 4. Ensure <rootDir>/.env exists (seed from template if missing)
// ---------------------------------------------------------------------------

const envFilePath = path.join(rootDir, ".env");
const setupDir = path.join(__dirname, "..", "lib", "setup");
const templatePath = path.join(setupDir, "env.template");

try {
  if (!fs.existsSync(envFilePath) && fs.existsSync(templatePath)) {
    fs.copyFileSync(templatePath, envFilePath);
    console.log(`[alphaclaw] Created env at ${envFilePath}`);
  }
} catch (e) {
  console.log(`[alphaclaw] .env setup skipped: ${e.message}`);
}

// ---------------------------------------------------------------------------
// 5. Load .env into process.env
// ---------------------------------------------------------------------------

const {
  kDeploymentOnlyEnvKeys,
  noteIgnoredDeploymentEnvKey,
  resolveEnvFileOverlay,
} = require("../lib/server/deployment-only-env");
const { normalizeEnvKey } = require("../lib/server/utils/env-values");
const { parseEnvFileContent } = require("../lib/server/utils/env-file-format");

if (fs.existsSync(envFilePath)) {
  const entries = [];
  // The line format lib/server/env.js reads (utils/env-file-format.js):
  // quoted values decode as bash reads them, bare ones as written.
  for (const parsed of parseEnvFileContent(fs.readFileSync(envFilePath, "utf8"))) {
    // Trim the key like lib/server/env.js does (fix wave F006): "FOO =bar"
    // used to load as the key "FOO " here and "FOO" in the server.
    const key = normalizeEnvKey(parsed.key);
    const value = parsed.value;
    // Deployment-only keys must come from the real deployment environment
    // ONLY. The agent can write this .env (HOME=rootDir, exec full), so
    // honoring them here would let it self-grant broader gateway-child env
    // inheritance — or steer the restart budget / disarm the stale-lock
    // sweep on the next boot. Shared list: lib/server/deployment-only-env.
    if (kDeploymentOnlyEnvKeys.includes(key)) {
      if (value) noteIgnoredDeploymentEnvKey(key);
      continue;
    }
    entries.push({ key, value });
  }
  // The rule the runtime reload shares (resolveEnvFileOverlay): entries in
  // file order, and an empty value contributes nothing.
  for (const [key, value] of resolveEnvFileOverlay(entries)) process.env[key] = value;
  console.log("[alphaclaw] Loaded .env");
}

// ---------------------------------------------------------------------------
// 5b. Export the OpenClaw state-resolution env for EVERY verb (issue #25)
// ---------------------------------------------------------------------------
// Every CLI verb (git-sync, admin, telegram …) — not just `start` — can shell
// `openclaw` or spawn children that do. Without these vars openclaw resolves
// state to ~/.openclaw, and on >= 2026.9.1-beta.1 a wrong-dir invocation
// CREATES and migrates a whole divergent state database. Placed after the
// .env load so the managed values always win over a hand-edited .env, and
// before the first verb dispatch. Deliberately only the three OPENCLAW_*
// vars: exporting HOME/XDG_CONFIG_HOME here would reroute npm (~/.npmrc in
// the pending-update install above), git config/SSH for git-sync, and the
// ~/.openclaw symlink logic — the `start` path below keeps its full
// five-var block for the server + its children.
process.env.OPENCLAW_HOME = rootDir;
process.env.OPENCLAW_STATE_DIR = openclawDir;
process.env.OPENCLAW_CONFIG_PATH = resolveOpenclawChildConfigPath(openclawDir);

// Defaults per trigger (issue #140): the scheduled run can wait for other
// writers; dashboard/route callers sit behind a 30 s process timeout, so they
// wait briefly and leave the rest to the next scheduled run.
const kGitSyncTriggers = new Set(["scheduled", "manual", "caller"]);
const kGitSyncDefaults = {
  scheduled: { deadlineSeconds: 600, lockWaitSeconds: 120 },
  manual: { deadlineSeconds: 25, lockWaitSeconds: 15 },
  caller: { deadlineSeconds: 25, lockWaitSeconds: 15 },
};
const kGitSyncFinalizeReserveSeconds = 2;
const parseBoundedSeconds = (raw, { min, max }) => {
  const text = String(raw ?? "").trim();
  if (!text) return null;
  if (!/^[0-9]+$/.test(text)) return NaN;
  return Math.min(max, Math.max(min, Number(text)));
};

let gitSyncJsonResult = null;
const reportGitSync = (result) => {
  const codeInfo = getGitSyncCode(result.code);
  const outcome = result.outcome || codeInfo.outcome;
  let message = "";
  if (outcome === "ok") {
    message = result.pushed
      ? `Synced ${result.shortHash || "changes"} to GitHub`
      : result.committed
        ? `Committed ${result.shortHash || "changes"}`
        : "No changes to sync";
  } else {
    message = `${codeInfo.headline}${result.detail ? `: ${result.detail}` : ""}`;
  }
  gitSyncJsonResult = {
    outcome,
    code: result.code,
    message: message.slice(0, 400),
    action: codeInfo.action || "",
    shortHash: result.shortHash || "",
    committed: result.committed === true,
    pushed: result.pushed === true,
    integration: result.integration || "none",
    paths: Array.isArray(result.paths) ? result.paths.slice(0, 20) : [],
  };
  return result;
};

const runGitSync = () => {
  const startedAtMs = Date.now();
  const trigger = String(flagValue(commandArgs, "--trigger") || "caller").trim();
  if (!kGitSyncTriggers.has(trigger)) {
    console.error("[alphaclaw] --trigger must be scheduled, manual or caller");
    reportGitSync({ code: "usage", outcome: "failed", detail: "--trigger must be scheduled, manual or caller" });
    return 2;
  }
  // Off for this repository: no lock, no git, no config checks. The status
  // file still records the run, so the server closes any open episode and
  // the General tab says why nothing is being backed up.
  if (isGitSyncOff(process.env)) {
    console.log("[alphaclaw] Git sync is off (ALPHACLAW_GIT_SYNC=off); nothing was committed or pushed");
    const result = { code: "disabled", outcome: "disabled" };
    recordGitSyncRun({ openclawDir, trigger, lock: "none", result });
    reportGitSync(result);
    return 0;
  }
  const defaults = kGitSyncDefaults[trigger];
  const deadlineSeconds = parseBoundedSeconds(flagValue(commandArgs, "--deadline-seconds"), {
    min: 5,
    max: 3600,
  });
  const lockWaitSeconds = parseBoundedSeconds(
    flagValue(commandArgs, "--lock-wait") ?? process.env.ALPHACLAW_GIT_LOCK_TIMEOUT_SECONDS,
    { min: 1, max: 900 },
  );
  if (Number.isNaN(deadlineSeconds) || Number.isNaN(lockWaitSeconds)) {
    console.error(
      "[alphaclaw] --deadline-seconds, --lock-wait and ALPHACLAW_GIT_LOCK_TIMEOUT_SECONDS take whole seconds",
    );
    reportGitSync({ code: "usage", outcome: "failed", detail: "budgets take whole seconds" });
    return 2;
  }
  const deadlineAtMs =
    startedAtMs + ((deadlineSeconds ?? defaults.deadlineSeconds) - kGitSyncFinalizeReserveSeconds) * 1000;
  const syncPathsResult = parseGitSyncPaths(process.env.ALPHACLAW_GIT_SYNC_PATHS);
  const maxNewMb = Number(String(process.env.ALPHACLAW_GIT_SYNC_MAX_NEW_MB || "").trim());
  const githubToken = String(process.env.GITHUB_TOKEN || "").trim();
  const githubRepo = resolveGithubRepoPath(
    process.env.GITHUB_WORKSPACE_REPO || "",
  );
  const commitMessage = String(
    flagValue(commandArgs, "--message", "-m") || "",
  ).trim();
  const requestedFilePath = String(
    flagValue(commandArgs, "--file", "-f") || "",
  ).trim();
  const normalizedFilePath = normalizeGitSyncFilePath(requestedFilePath);
  const hasRepo = fs.existsSync(path.join(openclawDir, ".git"));
  // Configuration failures of the SCHEDULED run are recorded so the server
  // can say the backup stopped; a caller's missing flag is just a usage error.
  const refuseNotConfigured = (message) => {
    console.error(message);
    reportGitSync({ code: "not_configured", detail: message.replace(/^\[alphaclaw\] /, "") });
    if (trigger === "scheduled" && hasRepo) {
      recordGitSyncRun({
        openclawDir,
        trigger,
        lock: "none",
        result: { code: "not_configured", detail: message.replace(/^\[alphaclaw\] /, "") },
      });
    }
    return 1;
  };
  if (!commitMessage) {
    console.error("[alphaclaw] Missing --message for git-sync");
    reportGitSync({ code: "usage", outcome: "failed", detail: "Missing --message" });
    return 1;
  }
  if (normalizedFilePath) {
    const pathValidation = validateGitSyncFilePath(normalizedFilePath);
    if (!pathValidation.ok) {
      console.error(pathValidation.error);
      reportGitSync({ code: "usage", outcome: "failed", detail: "--file must stay within the managed directory" });
      return 1;
    }
  }
  if (!syncPathsResult.ok) return refuseNotConfigured(syncPathsResult.error);
  if (!githubToken) {
    return refuseNotConfigured("[alphaclaw] Missing GITHUB_TOKEN for git-sync");
  }
  if (!githubRepo) {
    return refuseNotConfigured("[alphaclaw] Missing GITHUB_WORKSPACE_REPO for git-sync");
  }
  if (!hasRepo) {
    console.error(`[alphaclaw] No git repository at ${openclawDir}`);
    reportGitSync({ code: "not_configured", detail: "No git repository in the managed directory" });
    return 1;
  }

  const realGitPath = resolveRealGitPath({
    shimPath: resolveGitShimPath({ binDir: hostBinDir }),
  });
  if (!realGitPath) {
    return refuseNotConfigured(
      "[alphaclaw] Missing git binary for git-sync; install git in the runtime image",
    );
  }

  if (!kGithubRepoSlugPattern.test(githubRepo)) {
    return refuseNotConfigured(
      `[alphaclaw] GITHUB_WORKSPACE_REPO ${JSON.stringify(githubRepo)} is not owner/repo — refusing git-sync`,
    );
  }
  const originUrl = `https://github.com/${githubRepo}.git`;
  // Shared hardened askpass (H9 host-parse) in a private mkdtemp dir (H14 —
  // no predictable ${pid} path a symlink can hijack, since git executes it).
  const { scriptPath: askPassPath } = writeGitAskpassScript();
  let lockPath = "";
  // argv runner: no shell, no quoting — the sync engine (lib/cli/git-sync.js)
  // owns the integration logic and is unit-tested against a fake runner.
  // Network commands abort a stalled transfer instead of hanging the run;
  // every child is bounded by the run's remaining deadline.
  const git = (gitArgs, { withAuth = false, input, literalPathspecs = false, bytes = false, cwd = openclawDir, env: runEnv = {}, timeoutMs } = {}) =>
    execFileSync(
      realGitPath,
      withAuth
        ? ["-c", "http.lowSpeedLimit=1000", "-c", "http.lowSpeedTime=30", ...gitArgs]
        : gitArgs,
      {
        cwd,
        stdio: "pipe",
        maxBuffer: kGitMaxBufferBytes,
        encoding: bytes ? "latin1" : "utf8",
        ...(input !== undefined ? { input } : {}),
        ...(Number.isFinite(timeoutMs) ? { timeout: Math.max(1, Math.floor(timeoutMs)) } : {}),
        env: {
          ...process.env,
          ...runEnv,
          GITHUB_TOKEN: githubToken,
          ...(lockPath ? { ALPHACLAW_GIT_LOCK_HELD: lockPath } : {}),
          ...(literalPathspecs ? { GIT_LITERAL_PATHSPECS: "1" } : {}),
          ...(withAuth ? { GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: askPassPath } : {}),
        },
      },
    );
  // Operator box lock (lib/server/box-lock.js): the scheduled run takes it
  // here, outside the writer lock; the dashboard's Sync holds it in the
  // server around its manual run. Busy: skipped and recorded, the next run
  // retries. Deployment env only: cron.d carries the keys (system-cron.js).
  let boxHold = null;
  let boxRc = 1;
  if (trigger === "scheduled") {
    const { createBoxLock, resolveBoxLockConfig, isBoxLockError } = require("../lib/server/box-lock");
    const boxLock = createBoxLock({ config: resolveBoxLockConfig(process.env), recordEvent: () => {} });
    if (boxLock.enabled) {
      try {
        boxHold = boxLock.acquireSync({
          step: "git-sync",
          by: "git-sync:scheduled",
          waitMs: Math.min(boxLock.config.waitMs, Math.max(0, deadlineAtMs - Date.now() - 60_000)),
          background: true,
        });
      } catch (error) {
        if (!isBoxLockError(error)) throw error;
        const codeInfo = getGitSyncCode("box_locked");
        console.error(`[alphaclaw] git-sync ${codeInfo.outcome} (${error.code}): ${error.message}`);
        recordGitSyncRun({ openclawDir, trigger, lock: "none", result: { code: "box_locked", detail: error.message } });
        reportGitSync({ code: "box_locked", detail: error.message });
        try {
          fs.rmSync(path.dirname(askPassPath), { recursive: true, force: true });
        } catch {}
        return codeInfo.exitCode;
      }
    }
  }
  let lock = null;
  try {
    let lockState = "unavailable";
    let resolvedLockPath = "";
    try {
      resolvedLockPath = resolveWriterLockPath({ git, openclawDir });
    } catch {}
    if (resolvedLockPath) {
      const waitSeconds = Math.max(
        0,
        Math.min(
          lockWaitSeconds ?? defaults.lockWaitSeconds,
          Math.floor((deadlineAtMs - Date.now()) / 1000),
        ),
      );
      lock = acquireWriterLock({ lockPath: resolvedLockPath, waitSeconds, trigger });
      if (lock.status === "timeout") {
        const holder = lock.holder?.alive
          ? `pid ${lock.holder.pid}${lock.holder.trigger ? ` (${lock.holder.trigger} sync)` : ""} since ${lock.holder.startedAt}`
          : "another writer";
        const detail = `${resolvedLockPath} was held by ${holder} for the whole ${waitSeconds}s wait; nothing was changed`;
        const codeInfo = getGitSyncCode("lock_timeout");
        console.error(`[alphaclaw] git-sync ${codeInfo.outcome} (lock_timeout): ${codeInfo.headline}. ${detail} ${codeInfo.action}`);
        recordGitSyncRun({ openclawDir, trigger, lock: "timeout", result: { code: "lock_timeout", detail } });
        reportGitSync({ code: "lock_timeout", detail: "another git writer held the writer lock for the whole wait" });
        return codeInfo.exitCode;
      }
      if (lock.status === "acquired") {
        lockState = "acquired";
        lockPath = resolvedLockPath;
      }
    }
    if (lockState === "unavailable") {
      console.error(
        `[alphaclaw] git-sync: the writer lock is unavailable (${lock?.detail || "no lock path"}); syncing without it. Install flock (util-linux) so other writers can cooperate.`,
      );
    }
    const result = performGitSync({
      git,
      fsModule: fs,
      openclawDir,
      githubRepo,
      originUrl,
      commitMessage,
      filePath: normalizedFilePath,
      syncPaths: syncPathsResult.paths,
      ...(Number.isInteger(maxNewMb) && maxNewMb > 0 ? { maxUntrackedBytes: maxNewMb * 1024 * 1024 } : {}),
      deadlineAtMs,
    });
    recordGitSyncRun({ openclawDir, trigger, lock: lockState, result });
    reportGitSync(result);
    boxRc = result.exitCode === 0 ? 0 : 1;
    return result.exitCode;
  } finally {
    lock?.release?.();
    boxHold?.release(boxRc);
    try {
      // Remove the private mkdtemp dir, not just the script (H14).
      fs.rmSync(path.dirname(askPassPath), { recursive: true, force: true });
    } catch {}
  }
};

if (command === "git-sync") {
  const exitCode = runGitSync();
  if (kJsonOutput) {
    process.stdout.write(
      `${JSON.stringify({ gitSync: gitSyncJsonResult || { outcome: "failed", code: "failed", message: "git-sync failed" } })}\n`,
    );
  }
  process.exit(exitCode);
}

const doctorFindingCommands = () =>
  require("../lib/cli/doctor-finding").createDoctorFindingCommands({
    commandArgs,
    flagValue,
    rootDir,
  });

if (
  command === "doctor" &&
  commandScope === "finding" &&
  commandAction === "complete"
) {
  process.exit(doctorFindingCommands().runDoctorFindingComplete());
}

const telegramTopicCommands = () =>
  require("../lib/cli/telegram-topics").createTelegramTopicCommands({
    commandArgs,
    flagValue,
    openclawDir,
  });

if (
  command === "telegram" &&
  commandScope === "topic" &&
  commandAction === "add"
) {
  process.exit(telegramTopicCommands().runTelegramTopicAdd());
}

if (
  command === "telegram" &&
  commandScope === "topic" &&
  commandAction === "create"
) {
  telegramTopicCommands().runTelegramTopicCreate().then(
    (code) => process.exit(code),
    (e) => {
      console.error(`[alphaclaw] telegram topic create failed: ${e.message}`);
      process.exit(1);
    },
  );
  return;
}

if (
  command === "telegram" &&
  commandScope === "topics" &&
  commandAction === "list"
) {
  process.exit(telegramTopicCommands().runTelegramTopicsList());
}

// `alphaclaw admin ...` — an out-of-process HTTP client for the running
// server's /api surface. Early-exit BEFORE the boot instance guard (same
// contract as the telegram/doctor verbs).
if (command === "guest-notes") {
  require("../lib/cli/guest-notes")
    .runGuestNotesCommand({ argv: commandArgs.slice(1), rootDir, json: kJsonOutput })
    .then((code) => process.exit(code))
    .catch((error) => {
      process.stdout.write(JSON.stringify({ ok: false, code: "cli_error", message: error.message }) + "\n");
      process.exit(1);
    });
  return;
}

if (command === "admin") {
  const { runAdminCommand } = require("../lib/cli/admin");
  runAdminCommand({ argv: commandArgs.slice(1), rootDir })
    .then((code) => {
      process.stdout.write("", () => process.exit(code));
    })
    .catch((error) => {
      process.stdout.write(
        `${JSON.stringify({ ok: false, code: "cli_error", message: error.message })}\n`,
        () => process.exit(1),
      );
    });
  return;
}

// (The reserved-port 18789 guard moved to 1a above — it must run before the
// placeholder binds kPort.)

const kSetupPassword = String(process.env.SETUP_PASSWORD || "").trim();
if (!kSetupPassword) {
  console.error(
    [
      "[alphaclaw] Fatal config error: SETUP_PASSWORD is missing or empty.",
      "[alphaclaw] Set SETUP_PASSWORD in your deployment environment variables and restart.",
      "[alphaclaw] Examples:",
      "[alphaclaw] - Render: Dashboard -> Environment -> Add SETUP_PASSWORD",
      "[alphaclaw] - Railway: Project -> Variables -> Add SETUP_PASSWORD",
    ].join("\n"),
  );
  process.exit(1);
}

// (Section 6b, the boot placeholder server, moved to 1b above so it also
// covers the pending self-update npm install.)

// ---------------------------------------------------------------------------
// 7. Set OPENCLAW_HOME globally so all child processes inherit it
// ---------------------------------------------------------------------------

process.env.OPENCLAW_HOME = rootDir;
process.env.HOME = rootDir;
process.env.OPENCLAW_CONFIG_PATH = resolveOpenclawChildConfigPath(openclawDir);
process.env.OPENCLAW_STATE_DIR = openclawDir;
process.env.GOG_KEYRING_PASSWORD =
  process.env.GOG_KEYRING_PASSWORD || "alphaclaw";

// Non-root: the binaries AlphaClaw provides live in <rootDir>/bin, first on
// PATH for this process and everything it spawns (gateway, Doctor, CLIs).
if (hostBinDir !== kSystemBinDir) {
  try {
    fs.mkdirSync(hostBinDir, { recursive: true });
  } catch (e) {
    console.log(`[alphaclaw] ${hostBinDir} not created: ${e.message}`);
  }
  process.env.PATH = prependPathDir(hostBinDir, process.env.PATH);
  console.log(`[alphaclaw] Not running as root: AlphaClaw's git shim, systemctl shim and gog live in ${hostBinDir}`);
  if (
    resolveGitShimPath({ binDir: hostBinDir }) !== path.join(kSystemBinDir, "git") &&
    removeStaleSystemGitShim({ openclawDir })
  ) {
    console.log(`[alphaclaw] Removed this install's old git shim from ${kSystemBinDir}/git`);
  }
}

// ---------------------------------------------------------------------------
// 8. Install gog (Google Workspace CLI) if not present
// ---------------------------------------------------------------------------

process.env.XDG_CONFIG_HOME = openclawDir;

// Supervisor contract (plan 1.1): every `openclaw` this process (or the boot
// sync below) shells — including the once-per-version `doctor --fix` — must
// carry OPENCLAW_SUPERVISOR_MODE/SERVICE_REPAIR_POLICY before lib/server.js
// loads and mirrors them itself.
try {
  const {
    ensureOpenclawStartupEnv,
  } = require("../lib/server/openclaw-runtime-env");
  ensureOpenclawStartupEnv();
} catch (e) {
  console.log(`[openclaw] supervisor env setup failed (fail-open): ${e.message}`);
}

// ---------------------------------------------------------------------------
// 7a. AlphaClaw self-version stamp + boot banner (issue #76, plan A8)
// ---------------------------------------------------------------------------
// The first line of the boot SPINE names WHICH AlphaClaw is booting — version,
// git ref when installed from git, and the version that ran before — and the
// same facts land in <managedDir>/alphaclaw-version.json so a restart loop or
// a post-deploy incident can be read off the volume. Start path only: every
// CLI verb exited above. The managed dir name comes from the store module
// (no module recomputes `<openclawDir>/.alphaclaw` on its own). Fail-open:
// the stamp is evidence, never a gate.
let selfVersionStamp = null;
try {
  const { kOpenclawManagedDir } = require("../lib/server/constants");
  const {
    stampSelfVersionAtBoot,
    formatBootBanner,
  } = require("../lib/server/alphaclaw-self-version");
  selfVersionStamp = stampSelfVersionAtBoot({
    version: pkg.version,
    spec: resolveSelfDependency({ fsImpl: fs }).spec,
    managedDir: kOpenclawManagedDir,
    logger: console,
  });
  console.log(formatBootBanner(selfVersionStamp.record, { rootDir }));
} catch (e) {
  console.warn(`[alphaclaw] self-version stamp failed (fail-open): ${e.message}`);
}

// ---------------------------------------------------------------------------
// 7b. Single-instance guard + bin-phase boot report (synchronous, fail-open)
// ---------------------------------------------------------------------------
// Runs only in the `start` path — CLI subcommands (diagnose, git-sync, doctor,
// telegram, admin) exited earlier. Judges the server pidfile, claims it,
// retires the old in-app OpenClaw version switch once (the pinned install is
// the only build AlphaClaw runs) and writes the bin half of boot-report.json.
try {
  const { runBootInstanceGuard } = require("../lib/server/boot-instance-guard");
  const guard = runBootInstanceGuard({ selfVersion: selfVersionStamp });
  if (guard?.action === "skipped_concurrent" && guard.corroborated) {
    // A live AlphaClaw server provably owns this state directory: its pidfile
    // names a live pid whose kernel start time matches the record. Loading
    // lib/server.js next would run its module-init side effects against the
    // live databases before dying on EADDRINUSE (fix wave F004) — refuse
    // here instead. The placeholder child self-exits on the ppid check; kill
    // it eagerly anyway. The guard wrote this attempt to
    // boot-report-refused.json WITHOUT rotating the ring, so the live
    // server's completed boot-report.json stays current.
    console.error(
      `[alphaclaw] Another AlphaClaw server (pid ${guard.livePid}) already owns ${rootDir}. Refusing to start a second instance against its live databases — stop it first, or pass a different --root-dir.`,
    );
    try {
      bootPlaceholder?.kill();
    } catch {}
    process.exit(1);
  } else if (guard?.action === "skipped_concurrent") {
    // Alive pid but unverifiable (legacy pidfile without a start time, no
    // /proc, or a hard-killed predecessor whose pid number a fresh container
    // reused). Refusing here would wedge a `--restart=always` container in a
    // crash loop on a stale file: boot continues and EADDRINUSE still stops a
    // true duplicate.
    console.warn(
      `[alphaclaw] pidfile names live pid ${guard.livePid} but its identity could not be verified — continuing (a stale pidfile from a hard-killed predecessor looks like this).`,
    );
  }
} catch (e) {
  console.log(`[alphaclaw] boot instance guard failed (fail-open): ${e.message}`);
}

const ensureGogCliCompatConfigPath = () => {
  const configDir = path.join(rootDir, ".config");
  const compatPath = path.join(configDir, "gogcli");
  const managedPath = path.join(openclawDir, "gogcli");

  try {
    fs.mkdirSync(configDir, { recursive: true });
    if (!fs.existsSync(compatPath)) {
      fs.symlinkSync(managedPath, compatPath, "dir");
      console.log(
        `[alphaclaw] Linked gogcli config path ${compatPath} -> ${managedPath}`,
      );
      return;
    }

    const stat = fs.lstatSync(compatPath);
    if (!stat.isSymbolicLink()) return;
    const linkTarget = fs.readlinkSync(compatPath);
    const resolvedTarget = path.resolve(configDir, linkTarget);
    if (resolvedTarget !== managedPath) {
      console.log(
        `[alphaclaw] gogcli config path already exists at ${compatPath}; leaving existing symlink in place`,
      );
    }
  } catch (error) {
    console.log(
      `[alphaclaw] gogcli config path compatibility setup skipped: ${error.message}`,
    );
  }
};

ensureGogCliCompatConfigPath();

const gogInstalled = (() => {
  try {
    execSync("command -v gog", { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

if (!gogInstalled) {
  console.log("[alphaclaw] Installing gog CLI...");
  // Fix wave F002: this used to be one root `curl … | tar … | mv` shell string
  // with the agent-writable GOG_VERSION interpolated into it, extracting the
  // whole archive into /tmp. Every step is now data: a validated version, an
  // argv download into a private temp dir, an archive listing that must name
  // exactly the `gog` member (no traversal), extraction of that member only,
  // a regular-file/size check, sha256 against checksums.txt when the release
  // publishes one, then a copy into place.
  const {
    resolveGogVersion,
    buildGogDownloadPlan,
    selectArchiveMember,
    parseChecksumsFile,
    sha256File,
    verifyExtractedBinary,
  } = require("../lib/cli/gog-install");
  const resolvedGog = resolveGogVersion(process.env.GOG_VERSION);
  if (resolvedGog.rejected) {
    console.log(
      `[alphaclaw] GOG_VERSION ${JSON.stringify(resolvedGog.rejected)} is not a version — using ${resolvedGog.version}`,
    );
  }
  let gogTmpDir = null;
  try {
    gogTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "alphaclaw-gog-"));
    const plan = buildGogDownloadPlan({
      version: resolvedGog.version,
      platform: os.platform(),
      arch: os.arch(),
    });
    const archivePath = path.join(gogTmpDir, plan.tarball);
    // A hung download must not stall boot forever (the placeholder page is
    // covering the port, but /health flips to 503 after 15min).
    execFileSync("curl", ["-fsSL", "--max-time", "110", "-o", archivePath, plan.url], {
      stdio: "inherit",
      timeout: 120000,
    });
    let checksumNote = "unsigned download: the release publishes no checksums.txt";
    try {
      const checksumsText = execFileSync(
        "curl",
        ["-fsSL", "--max-time", "30", plan.checksumsUrl],
        { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 40000 },
      );
      const expected = parseChecksumsFile(checksumsText, plan.tarball);
      if (expected) {
        const actual = sha256File(archivePath);
        if (actual !== expected) {
          throw new Error(`sha256 mismatch for ${plan.tarball} (expected ${expected}, got ${actual})`);
        }
        checksumNote = "sha256 verified against checksums.txt";
      }
    } catch (checksumError) {
      if (/sha256 mismatch/.test(String(checksumError?.message))) throw checksumError;
      // No checksums published (or unreachable): keep the historical
      // unsigned behavior, but say so in the boot log.
    }
    const listing = execFileSync("tar", ["-tzf", archivePath], {
      encoding: "utf8",
      timeout: 30000,
    });
    const member = selectArchiveMember(listing, plan.memberName);
    if (!member.ok) {
      throw new Error(
        `archive listing rejected (${member.reason}${member.entry ? `: ${member.entry}` : ""})`,
      );
    }
    execFileSync("tar", ["-xzf", archivePath, "-C", gogTmpDir, "--no-same-owner", member.member], {
      stdio: "inherit",
      timeout: 60000,
    });
    const extractedPath = path.join(gogTmpDir, plan.memberName);
    const verified = verifyExtractedBinary(extractedPath);
    if (!verified.ok) throw new Error(`extracted gog binary rejected (${verified.reason})`);
    const gogDest = path.join(hostBinDir, "gog");
    fs.copyFileSync(extractedPath, gogDest);
    fs.chmodSync(gogDest, 0o755);
    console.log(`[alphaclaw] gog CLI ${resolvedGog.version} installed (${checksumNote})`);
  } catch (e) {
    console.log(`[alphaclaw] gog install skipped: ${e.message}`);
  } finally {
    if (gogTmpDir) {
      try {
        fs.rmSync(gogTmpDir, { recursive: true, force: true });
      } catch {}
    }
  }
}

// ---------------------------------------------------------------------------
// 9. Install/reconcile system cron entry
// ---------------------------------------------------------------------------

const packagedHourlyGitSyncPath = path.join(setupDir, "hourly-git-sync.sh");

try {
  if (fs.existsSync(packagedHourlyGitSyncPath)) {
    const packagedSyncScript = fs.readFileSync(
      packagedHourlyGitSyncPath,
      "utf8",
    );
    const installedSyncScript = fs.existsSync(hourlyGitSyncPath)
      ? fs.readFileSync(hourlyGitSyncPath, "utf8")
      : "";
    if (
      shouldRefreshHourlyGitSyncScript({
        packagedSyncScript,
        installedSyncScript,
      })
    ) {
      fs.writeFileSync(hourlyGitSyncPath, packagedSyncScript, { mode: 0o755 });
      console.log("[alphaclaw] Refreshed hourly git sync script");
    }
  }
} catch (e) {
  console.log(
    `[alphaclaw] Hourly git sync script refresh skipped: ${e.message}`,
  );
}

const kIsMac = process.platform === "darwin";
if (fs.existsSync(hourlyGitSyncPath) && kIsMac) {
  try {
    startManagedScheduler({ fs, openclawDir, platform: process.platform });
  } catch (e) {
    console.log(`[alphaclaw] Managed scheduler not started: ${e.message}`);
  }
  // macOS has no /etc/cron.d: a LaunchAgent covers the time when the server is down.
  if (shouldSkipSystemCronInstall()) {
    console.log("[alphaclaw] LaunchAgent skipped by ALPHACLAW_SKIP_SYSTEM_CRON_INSTALL");
  } else {
    try {
      const outcome = reconcileLaunchAgent({
        fs,
        execFileSync,
        config: readSystemCronConfig({ fs, openclawDir, platform: process.platform }),
        scriptPath: hourlyGitSyncPath,
        rootDir,
        openclawDir,
      });
      console.log(`[alphaclaw] LaunchAgent for the hourly sync: ${outcome}`);
    } catch (e) {
      console.log(`[alphaclaw] LaunchAgent not updated: ${e.message}`);
    }
  }
} else if (fs.existsSync(hourlyGitSyncPath)) {
  try {
    const syncCronConfig = path.join(openclawDir, "cron", "system-sync.json");
    let cronEnabled = true;
    let cronSchedule = resolveSyncScheduleOptions({
      repo: process.env.GITHUB_WORKSPACE_REPO,
      openclawDir,
    }).defaultSchedule;

    if (fs.existsSync(syncCronConfig)) {
      try {
        const cfg = JSON.parse(fs.readFileSync(syncCronConfig, "utf8"));
        cronEnabled = cfg.enabled !== false;
        const schedule = String(cfg.schedule || "").trim();
        if (isSafeCronSchedule(schedule)) {
          cronSchedule = schedule;
        } else if (schedule) {
          console.log(
            `[alphaclaw] Ignoring invalid stored sync-cron schedule ${JSON.stringify(schedule)}; using the default (${cronSchedule})`,
          );
        }
      } catch {}
    }

    const cronFilePath = "/etc/cron.d/openclaw-hourly-sync";
    if (shouldSkipSystemCronInstall()) {
      console.log(
        "[alphaclaw] System cron setup skipped by ALPHACLAW_SKIP_SYSTEM_CRON_INSTALL",
      );
    } else if (cronEnabled) {
      // Shared builder (issue #25): this boot-time reconcile used to rewrite
      // the file WITHOUT the env lines on every start, destroying the correct
      // onboarding-written copy — cron then ran against a phantom
      // ~/.alphaclaw install.
      const cronContent = buildSystemCronFile({
        schedule: cronSchedule,
        scriptPath: hourlyGitSyncPath,
        rootDir,
        openclawDir,
      });
      if (cronContent) {
        // Atomic install (dotted temp names are ignored by cron.d).
        const { writeFileAtomic } = require("../lib/server/utils/safe-file");
        writeFileAtomic(cronFilePath, cronContent, { fsModule: fs, mode: 0o644, durable: false });
        console.log("[alphaclaw] System cron entry installed");
      } else {
        // The builder refused — never leave a stale (possibly pre-fix
        // poisoned) managed file behind for cron to keep executing.
        try {
          fs.unlinkSync(cronFilePath);
          console.log(
            "[alphaclaw] Removed managed cron file: builder refused the current configuration",
          );
        } catch {}
      }
    } else {
      try {
        fs.unlinkSync(cronFilePath);
      } catch {}
      console.log("[alphaclaw] System cron entry disabled");
    }
  } catch (e) {
    console.log(`[alphaclaw] Cron setup skipped: ${e.message}`);
  }
}

// ---------------------------------------------------------------------------
// 8b. Operator-shell openclaw env: /usr/local/bin wrapper + profile.d (issue #25)
// ---------------------------------------------------------------------------
// `docker exec <c> openclaw status` runs with HOME=/root and none of the
// OPENCLAW_* vars — on >= 2026.9.1-beta.1 that CREATES a divergent state db
// in /root/.openclaw and reports a healthy gateway as "No channels
// configured" (the exact incident misdirection). The wrapper catches every
// shell (docker exec included, via PATH); profile.d only covers login shells
// and is the secondary layer. Best-effort and never silent: the outcome is
// logged either way. Values are single-quoted with escaping — rootDir is
// operator-controlled. Never overwrites a file alphaclaw did not author.
const kManagedSnippetMarker = "# alphaclaw-managed openclaw environment";
const shQuote = (value) => `'${String(value).replace(/'/g, `'\\''`)}'`;
const kWrapperPathOverride = String(
  process.env.ALPHACLAW_OPENCLAW_WRAPPER_PATH || "",
).trim();
const kProfileSnippetPathOverride = String(
  process.env.ALPHACLAW_PROFILE_SNIPPET_PATH || "",
).trim();
if (String(process.env.ALPHACLAW_SKIP_PROFILE_ENV || "") === "1") {
  console.log(
    "[alphaclaw] Operator-shell openclaw env skipped by ALPHACLAW_SKIP_PROFILE_ENV",
  );
} else if (
  !kWrapperPathOverride &&
  typeof process.getuid === "function" &&
  process.getuid() !== 0
) {
  // Writing /usr/local/bin and /etc/profile.d is a root-deployment concern
  // (the Docker images run as root); a non-root dev/test run must not spray
  // files onto the host. Overriding the path opts back in (tests use this).
  console.log(
    "[alphaclaw] Operator-shell openclaw env skipped (not running as root) — `openclaw` in operator shells will not carry the managed state dir",
  );
} else {
  // Persisted install outcome (never silent, survives the boot log): the
  // post-deploy smoke and operators can check this instead of scrolling logs.
  const operatorShellEnvOutcome = { at: new Date().toISOString() };
  const persistOperatorShellEnvOutcome = () => {
    try {
      const outcomePath = path.join(
        openclawDir,
        ".alphaclaw",
        "operator-shell-env.json",
      );
      fs.mkdirSync(path.dirname(outcomePath), { recursive: true });
      fs.writeFileSync(
        outcomePath,
        JSON.stringify(operatorShellEnvOutcome, null, 2),
      );
    } catch {}
  };
  const wrapperPath = kWrapperPathOverride || "/usr/local/bin/openclaw";
  // A non-root install's binaries are not on the machine's PATH: operator
  // shells get the same <rootDir>/bin prefix as the server.
  const hostBinPathLines =
    hostBinDir === kSystemBinDir ? [] : [`export PATH=${shQuote(hostBinDir)}:"$PATH"`];
  // The pinned install's real bin, resolved at generation time.
  // (openclaw's package.json is not in its `exports`, so require.resolve
  // cannot reach it — read the install directly.)
  let installedOpenclawBinPath = "/nonexistent/openclaw";
  try {
    const { describeExecutingBuild } = require("../lib/server/openclaw-build");
    const build = describeExecutingBuild({
      installDir: resolveSelfDependency({ fsImpl: fs }).installDir,
      fsModule: fs,
    });
    if (build?.bin) installedOpenclawBinPath = build.bin;
  } catch {}
  // The gateway child's supervisor contract (gatewayEnv() in
  // lib/server/gateway.js) applies to operator shells too: OpenClaw 2026.10.2
  // `openclaw update` refuses to replace the pinned package only when
  // OPENCLAW_SUPERVISOR_MODE=external ("OpenClaw self-update is disabled while
  // gateway lifecycle is managed by an external supervisor", dist
  // update-command-terminal-*.mjs). Same resolution as the child env: an
  // operator-set value wins and the off|none escape hatch unsets both.
  let supervisorMode = "external";
  let serviceRepairPolicy = "external";
  try {
    const {
      resolveOpenclawSupervisorMode,
      resolveOpenclawServiceRepairPolicy,
    } = require("../lib/server/openclaw-runtime-env");
    supervisorMode = resolveOpenclawSupervisorMode(process.env);
    serviceRepairPolicy = resolveOpenclawServiceRepairPolicy(process.env);
  } catch {}
  const wrapperContent = [
    "#!/bin/sh",
    `${kManagedSnippetMarker} (wrapper) — regenerated at boot, do not edit.`,
    `export ALPHACLAW_ROOT_DIR=${shQuote(rootDir)}`,
    `export OPENCLAW_HOME=${shQuote(rootDir)}`,
    `export OPENCLAW_STATE_DIR=${shQuote(openclawDir)}`,
    `export OPENCLAW_CONFIG_PATH=${shQuote(resolveOpenclawChildConfigPath(openclawDir))}`,
    supervisorMode
      ? `export OPENCLAW_SUPERVISOR_MODE=${shQuote(supervisorMode)}`
      : "unset OPENCLAW_SUPERVISOR_MODE",
    serviceRepairPolicy
      ? `export OPENCLAW_SERVICE_REPAIR_POLICY=${shQuote(serviceRepairPolicy)}`
      : "unset OPENCLAW_SERVICE_REPAIR_POLICY",
    "export OPENCLAW_NO_AUTO_UPDATE=1",
    ...hostBinPathLines,
    // The alphaclaw install's own (pinned) openclaw bin, then a portable PATH
    // walk that skips this wrapper itself. NOTE: `command -v -a` is NOT the
    // fallback here — POSIX sh (dash, bash-as-sh) rejects the -a flag, which
    // would leave the wrapper exiting 127 in front of a perfectly good
    // openclaw.
    `if [ -x ${shQuote(installedOpenclawBinPath)} ]; then exec ${shQuote(installedOpenclawBinPath)} "$@"; fi`,
    '_ifs="$IFS"; IFS=:',
    "for _dir in $PATH; do",
    '  [ -n "$_dir" ] || continue',
    `  [ "$_dir/openclaw" = ${shQuote(wrapperPath)} ] && continue`,
    '  if [ -x "$_dir/openclaw" ]; then IFS="$_ifs"; exec "$_dir/openclaw" "$@"; fi',
    "done",
    'IFS="$_ifs"',
    `echo "openclaw: no openclaw found (expected ${installedOpenclawBinPath})" >&2`,
    "exit 127",
    "",
  ].join("\n");
  try {
    const existing = fs.existsSync(wrapperPath)
      ? fs.readFileSync(wrapperPath, "utf8")
      : null;
    if (existing !== null && !existing.includes(kManagedSnippetMarker)) {
      operatorShellEnvOutcome.wrapper = "skipped: existing non-managed file";
      console.log(
        `[alphaclaw] openclaw wrapper NOT installed: ${wrapperPath} exists and is not alphaclaw-managed`,
      );
    } else {
      if (existing !== wrapperContent) {
        fs.writeFileSync(wrapperPath, wrapperContent, { mode: 0o755 });
        console.log(`[alphaclaw] openclaw wrapper installed at ${wrapperPath}`);
      }
      operatorShellEnvOutcome.wrapper = `installed: ${wrapperPath}`;
    }
  } catch (e) {
    operatorShellEnvOutcome.wrapper = `failed: ${e.message}`;
    console.log(
      `[alphaclaw] openclaw wrapper NOT installed (${e.message}) — operator shells resolve openclaw without the managed state dir`,
    );
  }
  const profileSnippetPath =
    kProfileSnippetPathOverride || "/etc/profile.d/alphaclaw-openclaw.sh";
  const profileContent = [
    `${kManagedSnippetMarker} — regenerated at boot, do not edit.`,
    `export ALPHACLAW_ROOT_DIR=${shQuote(rootDir)}`,
    `export OPENCLAW_HOME=${shQuote(rootDir)}`,
    `export OPENCLAW_STATE_DIR=${shQuote(openclawDir)}`,
    `export OPENCLAW_CONFIG_PATH=${shQuote(resolveOpenclawChildConfigPath(openclawDir))}`,
    ...hostBinPathLines,
    "",
  ].join("\n");
  try {
    const existing = fs.existsSync(profileSnippetPath)
      ? fs.readFileSync(profileSnippetPath, "utf8")
      : null;
    if (existing !== null && !existing.includes(kManagedSnippetMarker)) {
      // Same guard as the wrapper (fix wave F003): the path is honored from
      // the agent-writable .env, so an existing file we did not author is
      // never overwritten — the documented "never overwrites" invariant.
      operatorShellEnvOutcome.profileSnippet = "skipped: existing non-managed file";
      console.log(
        `[alphaclaw] login-shell env snippet NOT installed: ${profileSnippetPath} exists and is not alphaclaw-managed`,
      );
    } else {
      if (existing !== profileContent) {
        fs.writeFileSync(profileSnippetPath, profileContent, { mode: 0o644 });
        console.log(`[alphaclaw] login-shell env snippet installed at ${profileSnippetPath}`);
      }
      operatorShellEnvOutcome.profileSnippet = `installed: ${profileSnippetPath}`;
    }
  } catch (e) {
    operatorShellEnvOutcome.profileSnippet = `failed: ${e.message}`;
    console.log(`[alphaclaw] login-shell env snippet NOT installed (${e.message})`);
  }
  persistOperatorShellEnvOutcome();
}

// ---------------------------------------------------------------------------
// 8c. Relink tools kept on the persistent disk
// ---------------------------------------------------------------------------
// A rebuilt container starts with the image's /usr/local/bin, so a tool kept
// in <state dir>/bin or ~/.local/bin (HOME is the root dir since step 7) loses
// its PATH entry on every redeploy. Runs before cron starts so @reboot jobs
// see the links. Root installs only (every Docker image, and a host install
// run as root, which keeps the links in its real /usr/local/bin): a non-root
// install has no container layer to lose, and <root>/bin holds AlphaClaw's
// own shims. Fail-open; the result goes to the boot report.
if (hostBinDir !== kSystemBinDir) {
  console.log(
    "[alphaclaw] persistent tools: not linked (not running as root) — call them by full path or put their folder on PATH",
  );
} else {
  try {
    const { kOpenclawManagedDir } = require("../lib/server/constants");
    const { readToolsAllowShadow } = require("../lib/server/alphaclaw-config");
    const { createBootReportWriter } = require("../lib/server/boot-report");
    const { getProcessBootId } = require("../lib/server/boot-id");
    const sourceDirs = [path.join(openclawDir, "bin"), path.join(os.homedir(), ".local", "bin")];
    const result = relinkPersistentBins({
      sourceDirs,
      linkDir: kSystemBinDir,
      pathDirs: String(process.env.PATH || "").split(path.delimiter),
      allowShadow: readToolsAllowShadow({ openclawDir }),
    });
    for (const line of formatPersistentBinsLog({ result, sourceDirs, linkDir: kSystemBinDir })) {
      console.log(line);
    }
    createBootReportWriter({ managedDir: kOpenclawManagedDir, bootId: getProcessBootId() }).mergeBinPhase({
      persistentTools: { sourceDirs, linkDir: kSystemBinDir, ...result },
    });
  } catch (e) {
    console.log(`[alphaclaw] persistent tools not linked (fail-open): ${e.message}`);
  }
}

// ---------------------------------------------------------------------------
// 9. Start cron daemon if available
// ---------------------------------------------------------------------------

// On macOS the server and launchd keep the schedule.
if (!kIsMac) {
  try {
    execSync("command -v cron", { stdio: "ignore" });
    try {
      execSync("pgrep -x cron", { stdio: "ignore" });
    } catch {
      execSync("cron", { stdio: "ignore" });
    }
    console.log("[alphaclaw] Cron daemon running");
  } catch {}
}

// ---------------------------------------------------------------------------
// 10. Reconcile channels if already onboarded
// ---------------------------------------------------------------------------

const configPath = path.join(openclawDir, "openclaw.json");
const githubRepo = process.env.GITHUB_WORKSPACE_REPO;

if (fs.existsSync(path.join(openclawDir, ".git"))) {
  if (githubRepo) {
    const repoUrl = resolveGithubRepoPath(githubRepo);
    // GITHUB_WORKSPACE_REPO comes from the agent-writable .env; it used to be
    // interpolated into a double-quoted root shell string (fix wave F001).
    // Slug-validate it and hand git argv with `--` before the URL.
    if (!kGithubRepoSlugPattern.test(repoUrl)) {
      console.warn(
        `[alphaclaw] GITHUB_WORKSPACE_REPO ${JSON.stringify(githubRepo)} is not owner/repo — leaving the git remote unchanged`,
      );
    } else {
      const remoteUrl = `https://github.com/${repoUrl}.git`;
      try {
        execFileSync("git", ["remote", "set-url", "origin", "--", remoteUrl], {
          cwd: openclawDir,
          stdio: "ignore",
        });
        console.log("[alphaclaw] Repo ready");
      } catch {}
    }
  }

  // Migration path: scrub persisted PATs from existing GitHub origin URLs.
  try {
    const existingOrigin = execSync("git remote get-url origin", {
      cwd: openclawDir,
      stdio: ["ignore", "pipe", "ignore"],
      encoding: "utf8",
    }).trim();
    const match = existingOrigin.match(/^https:\/\/[^/@]+@github\.com\/(.+)$/i);
    if (match?.[1]) {
      const cleanedPath = String(match[1]).replace(/\.git$/i, "");
      if (!kGithubRepoSlugPattern.test(cleanedPath)) {
        throw new Error(`origin path ${JSON.stringify(cleanedPath)} is not owner/repo`);
      }
      const cleanedOrigin = `https://github.com/${cleanedPath}.git`;
      execFileSync("git", ["remote", "set-url", "origin", "--", cleanedOrigin], {
        cwd: openclawDir,
        stdio: "ignore",
      });
      console.log("[alphaclaw] Scrubbed tokenized GitHub remote URL");
    }
  } catch {}

  restoreMissingOpenclawConfigFromRemote({
    openclawDir,
    configPath,
    env: process.env,
  });
  if (
    ensureMainUpstream({
      openclawDir,
      gitEnv: process.env,
    })
  ) {
    console.log("[alphaclaw] Set main upstream to origin/main");
  }
}

// ---------------------------------------------------------------------------
// 12. Install or refresh systemctl shim if in Docker (no real systemd)
// ---------------------------------------------------------------------------

{
  const kSystemctlShimMarker = "# systemctl shim for Docker";
  const shimSrc = path.join(__dirname, "..", "lib", "scripts", "systemctl");
  const shimDest = path.join(hostBinDir, "systemctl");
  let existingSystemctl = null;
  try {
    const resolved = String(
      execSync("command -v systemctl", { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }) || "",
    ).trim();
    existingSystemctl = resolved || null;
  } catch {
    existingSystemctl = null;
  }
  if (!existingSystemctl) {
    try {
      fs.copyFileSync(shimSrc, shimDest);
      fs.chmodSync(shimDest, 0o755);
      console.log("[alphaclaw] systemctl shim installed");
    } catch (e) {
      console.log(`[alphaclaw] systemctl shim skipped: ${e.message}`);
    }
  } else {
    // Refresh an existing AlphaClaw-owned shim in place on upgrade without
    // ever overwriting a native systemd binary, symlink, or operator script.
    // Open with O_NOFOLLOW and validate, read, write, and chmod on the single
    // file descriptor so a concurrent rename/symlink swap cannot redirect it.
    try {
      const nofollow = fs.constants.O_NOFOLLOW || 0;
      const fd = fs.openSync(existingSystemctl, fs.constants.O_RDWR | nofollow);
      try {
        const stat = fs.fstatSync(fd);
        if (stat.isFile() && stat.size < 65536) {
          const buf = Buffer.alloc(stat.size);
          let bytesRead = 0;
          while (bytesRead < stat.size) {
            const n = fs.readSync(fd, buf, bytesRead, stat.size - bytesRead, bytesRead);
            if (n <= 0) break;
            bytesRead += n;
          }
          const current = buf.subarray(0, bytesRead).toString("utf8");
          const desired = fs.readFileSync(shimSrc, "utf8");
          if (
            current.startsWith("#!/bin/bash\n") &&
            current.includes(kSystemctlShimMarker) &&
            current !== desired
          ) {
            const desiredBuf = Buffer.from(desired, "utf8");
            fs.ftruncateSync(fd, 0);
            for (let off = 0; off < desiredBuf.length; ) {
              const n = fs.writeSync(fd, desiredBuf, off, desiredBuf.length - off, off);
              if (n <= 0) throw new Error("short write refreshing systemctl shim");
              off += n;
            }
            fs.fchmodSync(fd, 0o755);
            console.log("[alphaclaw] systemctl shim updated");
          }
        }
      } finally {
        fs.closeSync(fd);
      }
    } catch (e) {
      console.log(`[alphaclaw] systemctl shim update skipped: ${e.message}`);
    }
  }
}

// ---------------------------------------------------------------------------
// 13. Install git auth shim
// ---------------------------------------------------------------------------

try {
  // H14: never copy the askpass helper to a predictable shared-tmp name —
  // copyFileSync follows a pre-planted symlink and chmod makes it executable,
  // and the git shim then runs whatever lives at that path. Default to the
  // shared writer's private mkdtemp (0700) dir; honor an explicit operator
  // override, but write it exclusively (wx) so a symlink re-planted between
  // the rm and the write fails the boot step instead of redirecting it.
  const explicitAskPassPath = resolveGitAskPassPath();
  let gitAskPassDest;
  if (explicitAskPassPath) {
    fs.mkdirSync(path.dirname(explicitAskPassPath), { recursive: true });
    fs.rmSync(explicitAskPassPath, { force: true });
    fs.writeFileSync(explicitAskPassPath, kGitAskpassScript, {
      mode: 0o700,
      flag: "wx",
    });
    gitAskPassDest = explicitAskPassPath;
  } else {
    ({ scriptPath: gitAskPassDest } = writeGitAskpassScript());
  }
  const gitShimTemplatePath = path.join(__dirname, "..", "lib", "scripts", "git");
  const gitShimDest = resolveGitShimPath({ binDir: hostBinDir });
  process.env.PATH = prependGitShimDirToPath({
    shimPath: gitShimDest,
  });

  if (fs.existsSync(gitShimTemplatePath)) {
    const realGitPath =
      resolveRealGitPath({
        shimPath: gitShimDest,
      }) || "/usr/bin/git";

    const gitShimTemplate = fs.readFileSync(gitShimTemplatePath, "utf8");
    const gitShimContent = gitShimTemplate
      .replace("@@REAL_GIT@@", realGitPath)
      .replace("@@OPENCLAW_REPO_ROOT@@", openclawDir)
      .replace("@@ASKPASS_PATH@@", gitAskPassDest);
    fs.mkdirSync(path.dirname(gitShimDest), { recursive: true });
    fs.writeFileSync(gitShimDest, gitShimContent, { mode: 0o755 });
    console.log("[alphaclaw] git auth shim installed");
  }
} catch (e) {
  console.log(`[alphaclaw] git auth shim skipped: ${e.message}`);
}

// ---------------------------------------------------------------------------
// 14. Start Express server
// ---------------------------------------------------------------------------

console.log("[alphaclaw] Setup complete -- starting server");
if (bootPlaceholder) {
  try {
    // The child latches on SIGTERM (no further bind retries), destroys its
    // connections, and exits within ~1s — the real server's EADDRINUSE
    // retry covers any overlap.
    bootPlaceholder.kill("SIGTERM");
  } catch {}
}
require("../lib/server.js");
