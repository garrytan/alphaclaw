"use strict";

const path = require("node:path");
const {
  kProtocolVersion,
  kDefaultCheckpointMaxEvents,
  kDefaultCheckpointMaxBytes,
  isValidTraceAgentId,
} = require("./constants");
const { runTranscriptDelta, parseStrictTimeBound } = require("./runner");

const parsePositiveIntOption = (flag, raw) => {
  const n = Number.parseInt(String(raw ?? ""), 10);
  if (!Number.isSafeInteger(n) || n <= 0) {
    throw new Error("Invalid positive integer for " + flag + ".");
  }
  return n;
};

const parseTranscriptDeltaArgs = (argv = []) => {
  const opts = {
    channel: null,
    agents: [],
    session: null,
    cursorStdin: false,
    cursorFile: null,
    echoHmacKeyFile: null,
    stateDir: null,
    rootDir: null,
    hostId: null,
    includeArchives: false,
    from: null,
    to: null,
    maxBytes: null,
    maxEvents: null,
    checkpointMaxEvents: kDefaultCheckpointMaxEvents,
    checkpointMaxBytes: kDefaultCheckpointMaxBytes,
    budgetMs: null,
    json: true,
  };

  const nextValue = (i, flag) => {
    if (i + 1 >= argv.length) {
      throw new Error("Missing value for " + flag + ".");
    }
    return argv[i + 1];
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--json" || arg === "--ndjson") {
      opts.json = true;
      continue;
    }
    if (arg === "--cursor-stdin") {
      opts.cursorStdin = true;
      continue;
    }
    if (arg === "--include-archives") {
      opts.includeArchives = true;
      continue;
    }
    if (arg === "--channel") {
      const val = String(nextValue(i, arg)).trim();
      if (!val) {
        throw new Error("--channel requires a non-empty channel name (or 'all').");
      }
      opts.channel = val;
      i += 1;
      continue;
    }
    if (arg === "--agent") {
      const val = nextValue(i, arg);
      const added = [];
      for (const part of String(val).split(",")) {
        const trimmed = part.trim();
        if (!trimmed) continue;
        if (!isValidTraceAgentId(trimmed)) {
          throw new Error("Invalid agent_id for --agent: " + JSON.stringify(trimmed));
        }
        added.push(trimmed);
      }
      if (added.length === 0) {
        throw new Error("--agent requires at least one valid agent_id.");
      }
      opts.agents.push(...added);
      i += 1;
      continue;
    }
    if (arg === "--session") {
      const val = String(nextValue(i, arg)).trim();
      if (!val) {
        throw new Error("--session requires a non-empty session_id.");
      }
      opts.session = val;
      i += 1;
      continue;
    }
    if (arg === "--cursor-file") {
      opts.cursorFile = nextValue(i, arg);
      i += 1;
      continue;
    }
    if (arg === "--echo-hmac-key-file") {
      opts.echoHmacKeyFile = nextValue(i, arg);
      i += 1;
      continue;
    }
    if (arg === "--state-dir") {
      opts.stateDir = nextValue(i, arg);
      i += 1;
      continue;
    }
    if (arg === "--root-dir") {
      opts.rootDir = nextValue(i, arg);
      i += 1;
      continue;
    }
    if (arg === "--host-id") {
      opts.hostId = nextValue(i, arg);
      i += 1;
      continue;
    }
    if (arg === "--from") {
      opts.from = nextValue(i, arg);
      i += 1;
      continue;
    }
    if (arg === "--to") {
      opts.to = nextValue(i, arg);
      i += 1;
      continue;
    }
    if (arg === "--max-bytes") {
      opts.maxBytes = parsePositiveIntOption(arg, nextValue(i, arg));
      i += 1;
      continue;
    }
    if (arg === "--max-events") {
      opts.maxEvents = parsePositiveIntOption(arg, nextValue(i, arg));
      i += 1;
      continue;
    }
    if (arg === "--checkpoint-events") {
      opts.checkpointMaxEvents = parsePositiveIntOption(arg, nextValue(i, arg));
      i += 1;
      continue;
    }
    if (arg === "--checkpoint-bytes") {
      opts.checkpointMaxBytes = parsePositiveIntOption(arg, nextValue(i, arg));
      i += 1;
      continue;
    }
    if (arg === "--budget-ms") {
      opts.budgetMs = parsePositiveIntOption(arg, nextValue(i, arg));
      i += 1;
      continue;
    }
    // Explicitly reject any attempt to pass raw secrets on CLI argv.
    if (/^--echo-hmac-key(?:=|$)/i.test(arg)) {
      throw new Error(
        "Raw echo HMAC keys are never accepted on CLI argv; pass --echo-hmac-key-file <0600-path> or GBRAIN_TRACE_ECHO_HMAC_KEY_PATH.",
      );
    }
    throw new Error("Unknown option for transcript-delta: " + arg);
  }

  if (opts.cursorStdin && opts.cursorFile) {
    throw new Error("Cannot combine --cursor-stdin and --cursor-file.");
  }

  const fromMs = parseStrictTimeBound(opts.from, false, "--from");
  const toMs = parseStrictTimeBound(opts.to, true, "--to");
  if (fromMs !== null && toMs !== null && fromMs > toMs) {
    throw new Error("--from must be less than or equal to --to.");
  }

  return opts;
};

const runTranscriptDeltaCli = async ({
  argv = [],
  rootDir,
  rootDirExplicit = false,
  env = process.env,
  stdinStream = process.stdin,
  stdout = process.stdout,
} = {}) => {
  let opts;
  try {
    opts = parseTranscriptDeltaArgs(argv);
  } catch (err) {
    stdout.write(
      JSON.stringify({
        type: "producer_error",
        protocol: kProtocolVersion,
        code: "trace_cli_usage",
        fatal: true,
        agent_id: null,
        session_id: null,
        message: String(err?.message || "Invalid transcript-delta arguments."),
      }) + "\n",
    );
    return 2;
  }

  const openclawStateDir =
    opts.stateDir ||
    (opts.rootDir ? path.join(opts.rootDir, ".openclaw") : null) ||
    (rootDirExplicit && rootDir ? path.join(rootDir, ".openclaw") : null) ||
    env?.OPENCLAW_STATE_DIR ||
    path.join(rootDir, ".openclaw");

  const result = await runTranscriptDelta({
    openclawStateDir,
    echoHmacKeyFile: opts.echoHmacKeyFile,
    cursorStdin: opts.cursorStdin,
    cursorFile: opts.cursorFile,
    stdinStream,
    channel: opts.channel,
    agents: opts.agents.length > 0 ? opts.agents : null,
    session: opts.session,
    includeArchives: opts.includeArchives,
    from: opts.from,
    to: opts.to,
    hostId: opts.hostId,
    maxBytes: opts.maxBytes,
    maxEvents: opts.maxEvents,
    checkpointMaxEvents: opts.checkpointMaxEvents,
    checkpointMaxBytes: opts.checkpointMaxBytes,
    budgetMs: opts.budgetMs,
    env,
    stdout,
  });

  return result.exitCode;
};

module.exports = {
  parseTranscriptDeltaArgs,
  runTranscriptDeltaCli,
};
