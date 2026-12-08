const { gbrainEnv, createGbrainRunner } = require("../relay/brain-archive/gbrain");
const { kContractVersion } = require("./pricing-contract");
const { kDefaultGbrainBin, normalizeAbsoluteSafePath } = require("./config");

const kDefaultCliTimeoutMs = 15_000;
const kDefaultMaxOutputBytes = 10 * 1024 * 1024;
const kMaxConcurrentCliReads = 4;
const kDefaultMaxQueuedCliReads = 8;
const kDefaultQueueWaitMs = 5_000;
const kDegradedCodes = Object.freeze({
  UNAVAILABLE: "usage_ledger_unavailable",
  TIMEOUT: "usage_ledger_timeout",
  CONTRACT_MISMATCH: "usage_contract_mismatch",
  SCHEMA_TOO_NEW: "usage_schema_too_new",
});

class UsageLedgerDegradedError extends Error {
  constructor({ code = kDegradedCodes.UNAVAILABLE, message = "GBrain usage ledger is unavailable", retryable = true } = {}) {
    super(message);
    this.name = "UsageLedgerDegradedError";
    this.code = code;
    this.degraded = true;
    this.retryable = Boolean(retryable);
    this.httpStatus = 503;
  }

  toResponseBody() {
    return {
      ok: false,
      contract_version: kContractVersion,
      degraded: true,
      backend: "gbrain",
      code: this.code,
      error: this.message,
      retryable: this.retryable,
    };
  }
}

const isUsageLedgerDegradedError = (err) =>
  Boolean(err) && (err instanceof UsageLedgerDegradedError || err.degraded === true);

const isPlainObject = (value) =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

// Reuse the allowlisted gbrainEnv (never forwarding AlphaClaw secrets like
// SETUP_PASSWORD, provider keys, or channel tokens) and set GBRAIN_HOME ONLY
// from the validated deployment value so an invalid process.env GBRAIN_HOME
// can never leak back into the child.
const buildCliEnv = ({ gbrainHome = "", baseEnv = process.env } = {}) => {
  const sanitized = gbrainEnv(baseEnv);
  delete sanitized.GBRAIN_HOME;
  const safeHome = normalizeAbsoluteSafePath(gbrainHome);
  if (safeHome) sanitized.GBRAIN_HOME = safeHome;
  return sanitized;
};

const defaultRunCommand = async (file, args, options = {}) => {
  const runner = createGbrainRunner({
    bin: file,
    env: options.env,
    timeoutMs: options.timeout ?? kDefaultCliTimeoutMs,
    maxOutputBytes: options.maxOutputBytes ?? kDefaultMaxOutputBytes,
  });
  const result = await runner.run(args);
  if (result.timedOut) {
    const err = new Error("GBrain usage CLI timed out");
    err.killed = true;
    err.code = "ETIMEDOUT";
    throw err;
  }
  if (result.spawnError) {
    const err = new Error(`GBrain usage CLI spawn failed: ${result.spawnError}`);
    err.code = result.spawnError;
    throw err;
  }
  if (result.stdoutTruncated) {
    throw new UsageLedgerDegradedError({
      code: kDegradedCodes.UNAVAILABLE,
      message: "GBrain usage CLI output exceeded maximum response size limit",
      retryable: false,
    });
  }
  if (result.exitCode !== 0) {
    const err = new Error(`GBrain usage CLI exited with code ${result.exitCode}`);
    err.code = result.exitCode;
    err.stdout = result.stdout;
    err.stderr = result.stderr;
    throw err;
  }
  return result.stdout;
};

const parseContractPayload = (stdout) => {
  let parsed;
  try {
    parsed = JSON.parse(String(stdout || ""));
  } catch {
    throw new UsageLedgerDegradedError({
      code: kDegradedCodes.CONTRACT_MISMATCH,
      message: "GBrain usage CLI returned malformed JSON",
      retryable: true,
    });
  }
  if (!isPlainObject(parsed)) {
    throw new UsageLedgerDegradedError({
      code: kDegradedCodes.CONTRACT_MISMATCH,
      message: "GBrain usage CLI returned an invalid response payload",
      retryable: true,
    });
  }
  if (parsed.contract_version !== kContractVersion) {
    throw new UsageLedgerDegradedError({
      code: kDegradedCodes.CONTRACT_MISMATCH,
      message: `GBrain usage CLI contract version mismatch (expected ${kContractVersion})`,
      retryable: false,
    });
  }
  if (parsed.ok === false) {
    const code =
      parsed.code === kDegradedCodes.SCHEMA_TOO_NEW ||
      parsed.code === kDegradedCodes.TIMEOUT ||
      parsed.code === kDegradedCodes.CONTRACT_MISMATCH
        ? parsed.code
        : kDegradedCodes.UNAVAILABLE;
    throw new UsageLedgerDegradedError({
      code,
      message: String(parsed.error || "GBrain usage ledger reported an error"),
      retryable: parsed.retryable !== false,
    });
  }
  if (parsed.ok !== true) {
    throw new UsageLedgerDegradedError({
      code: kDegradedCodes.CONTRACT_MISMATCH,
      message: "GBrain usage CLI response missing ok:true",
      retryable: true,
    });
  }
  return parsed;
};

const classifyExecFailure = (err) => {
  if (err instanceof UsageLedgerDegradedError) return err;
  const code = String(err?.code || "");
  const message = String(err?.message || "");
  if (err?.killed || code === "ETIMEDOUT" || /timed out/i.test(message)) {
    return new UsageLedgerDegradedError({
      code: kDegradedCodes.TIMEOUT,
      message: "GBrain usage ledger CLI timed out",
      retryable: true,
    });
  }
  if (code === "ENOENT") {
    return new UsageLedgerDegradedError({
      code: kDegradedCodes.UNAVAILABLE,
      message: "GBrain CLI binary is not installed or not executable",
      retryable: true,
    });
  }
  if (typeof err?.stdout === "string" && err.stdout.trim().startsWith("{")) {
    try {
      const parsed = JSON.parse(err.stdout);
      if (isPlainObject(parsed) && parsed.ok === false) {
        return new UsageLedgerDegradedError({
          code:
            parsed.code === kDegradedCodes.SCHEMA_TOO_NEW ||
            parsed.code === kDegradedCodes.TIMEOUT ||
            parsed.code === kDegradedCodes.CONTRACT_MISMATCH
              ? parsed.code
              : kDegradedCodes.UNAVAILABLE,
          message: String(parsed.error || "GBrain usage ledger is unavailable"),
          retryable: parsed.retryable !== false,
        });
      }
    } catch {}
  }
  return new UsageLedgerDegradedError({
    code: kDegradedCodes.UNAVAILABLE,
    message: "GBrain usage ledger is temporarily unavailable",
    retryable: true,
  });
};

const isFiniteNonNegativeNumber = (value) =>
  typeof value === "number" && Number.isFinite(value) && value >= 0;

const validateSummaryObject = (summary) => {
  if (!isPlainObject(summary) || !isPlainObject(summary.totals)) {
    throw new UsageLedgerDegradedError({
      code: kDegradedCodes.CONTRACT_MISMATCH,
      message: "GBrain usage summary payload is missing required totals object",
      retryable: true,
    });
  }
  if (!Array.isArray(summary.daily)) {
    throw new UsageLedgerDegradedError({
      code: kDegradedCodes.CONTRACT_MISMATCH,
      message: "GBrain usage summary daily field must be an array",
      retryable: true,
    });
  }
  for (const dayRow of summary.daily) {
    if (!isPlainObject(dayRow)) {
      throw new UsageLedgerDegradedError({
        code: kDegradedCodes.CONTRACT_MISMATCH,
        message: "GBrain usage summary daily entries must be objects",
        retryable: true,
      });
    }
    for (const breakdownKey of ["models", "harnesses", "clients"]) {
      if (dayRow[breakdownKey] !== undefined) {
        if (!Array.isArray(dayRow[breakdownKey]) || !dayRow[breakdownKey].every(isPlainObject)) {
          throw new UsageLedgerDegradedError({
            code: kDegradedCodes.CONTRACT_MISMATCH,
            message: `GBrain usage summary daily.${breakdownKey} entries must be objects`,
            retryable: true,
          });
        }
      }
    }
  }
  const totals = summary.totals;
  if (!isFiniteNonNegativeNumber(totals.turnCount) || !isFiniteNonNegativeNumber(totals.totalTokens)) {
    throw new UsageLedgerDegradedError({
      code: kDegradedCodes.CONTRACT_MISMATCH,
      message: "GBrain usage summary totals must include numeric turnCount and totalTokens",
      retryable: true,
    });
  }
  if (
    totals.costUsd !== undefined &&
    totals.costUsd !== null &&
    !isFiniteNonNegativeNumber(totals.costUsd)
  ) {
    throw new UsageLedgerDegradedError({
      code: kDegradedCodes.CONTRACT_MISMATCH,
      message: "GBrain usage summary totals.costUsd must be a number or null",
      retryable: true,
    });
  }
  const hasSpendMeasurement =
    isFiniteNonNegativeNumber(totals.totalCost) ||
    isFiniteNonNegativeNumber(totals.knownCostUsd) ||
    totals.costUsd === null ||
    isFiniteNonNegativeNumber(totals.costUsd);
  if (!hasSpendMeasurement) {
    throw new UsageLedgerDegradedError({
      code: kDegradedCodes.CONTRACT_MISMATCH,
      message: "GBrain usage summary totals is missing spend measurement fields",
      retryable: true,
    });
  }
  return summary;
};

const createGbrainUsageClient = ({
  gbrainBin = kDefaultGbrainBin,
  gbrainHome = "",
  timeoutMs = kDefaultCliTimeoutMs,
  maxOutputBytes = kDefaultMaxOutputBytes,
  maxConcurrent = kMaxConcurrentCliReads,
  maxQueue = kDefaultMaxQueuedCliReads,
  queueWaitMs = kDefaultQueueWaitMs,
  runCommand = defaultRunCommand,
  baseEnv = process.env,
} = {}) => {
  let inFlight = 0;
  const maxAllowed = Math.max(1, Number(maxConcurrent) || kMaxConcurrentCliReads);
  const maxQueued = Math.max(0, Number.isFinite(Number(maxQueue)) ? Number(maxQueue) : kDefaultMaxQueuedCliReads);
  const maxWaitMs = Math.max(1, Number(queueWaitMs) || kDefaultQueueWaitMs);
  const waitQueue = [];

  const acquireSlot = () => {
    if (inFlight < maxAllowed) {
      inFlight += 1;
      return Promise.resolve();
    }
    if (waitQueue.length >= maxQueued) {
      return Promise.reject(
        new UsageLedgerDegradedError({
          code: kDegradedCodes.UNAVAILABLE,
          message: "GBrain usage ledger is busy (too many concurrent reads)",
          retryable: true,
        }),
      );
    }
    return new Promise((resolve, reject) => {
      const waiter = {
        resolve,
        timer: null,
      };
      waiter.timer = setTimeout(() => {
        const idx = waitQueue.indexOf(waiter);
        if (idx !== -1) waitQueue.splice(idx, 1);
        reject(
          new UsageLedgerDegradedError({
            code: kDegradedCodes.TIMEOUT,
            message: "GBrain usage ledger is busy (timed out waiting for a read slot)",
            retryable: true,
          }),
        );
      }, maxWaitMs);
      waiter.timer.unref?.();
      waitQueue.push(waiter);
    });
  };

  const releaseSlot = () => {
    const next = waitQueue.shift();
    if (next) {
      clearTimeout(next.timer);
      next.resolve();
      return;
    }
    inFlight = Math.max(0, inFlight - 1);
  };

  const invoke = async (subcommand, extraArgs = [], { positional = [] } = {}) => {
    await acquireSlot();
    const args = ["usage", subcommand, ...extraArgs, "--json", "--contract", kContractVersion];
    if (positional.length > 0) {
      args.push("--", ...positional.map((value) => String(value)));
    }
    let stdout;
    try {
      stdout = await runCommand(gbrainBin || kDefaultGbrainBin, args, {
        timeout: timeoutMs,
        maxOutputBytes,
        env: buildCliEnv({ gbrainHome, baseEnv }),
      });
    } catch (err) {
      throw classifyExecFailure(err);
    } finally {
      releaseSlot();
    }
    return parseContractPayload(stdout);
  };

  const getDailySummary = async ({ days = 30, timeZone = "UTC", harness = "", client = "" } = {}) => {
    const args = ["--days", String(days), "--tz", String(timeZone || "UTC")];
    if (harness) args.push("--harness", String(harness));
    if (client) args.push("--client", String(client));
    const payload = await invoke("summary", args);
    return validateSummaryObject(payload.summary);
  };

  const getSessionsList = async ({ limit = 50, harness = "", client = "" } = {}) => {
    const args = ["--limit", String(limit)];
    if (harness) args.push("--harness", String(harness));
    if (client) args.push("--client", String(client));
    const payload = await invoke("sessions", args);
    if (!Array.isArray(payload.sessions)) {
      throw new UsageLedgerDegradedError({
        code: kDegradedCodes.CONTRACT_MISMATCH,
        message: "GBrain usage sessions payload is missing sessions array",
        retryable: true,
      });
    }
    return payload.sessions;
  };

  const getSessionDetail = async ({ sessionId = "", harness = "" } = {}) => {
    const safeSessionId = String(sessionId || "").trim();
    if (!safeSessionId) return null;
    const args = [];
    if (harness) args.push("--harness", String(harness));
    const payload = await invoke("session", args, { positional: [safeSessionId] });
    if (payload.detail !== null && payload.detail !== undefined && !isPlainObject(payload.detail)) {
      throw new UsageLedgerDegradedError({
        code: kDegradedCodes.CONTRACT_MISMATCH,
        message: "GBrain usage session detail payload must be an object or null",
        retryable: true,
      });
    }
    return payload.detail ?? null;
  };

  const getSessionTimeSeries = async ({ sessionId = "", maxPoints = 100, harness = "" } = {}) => {
    const safeSessionId = String(sessionId || "").trim();
    if (!safeSessionId) return { sessionId: "", points: [] };
    const args = ["--max-points", String(maxPoints)];
    if (harness) args.push("--harness", String(harness));
    const payload = await invoke("timeseries", args, { positional: [safeSessionId] });
    if (!isPlainObject(payload.series) || !Array.isArray(payload.series.points)) {
      throw new UsageLedgerDegradedError({
        code: kDegradedCodes.CONTRACT_MISMATCH,
        message: "GBrain usage timeseries payload is missing series.points",
        retryable: true,
      });
    }
    return payload.series;
  };

  const getStatus = async () => invoke("status");

  return {
    getDailySummary,
    getSessionsList,
    getSessionDetail,
    getSessionTimeSeries,
    getStatus,
  };
};

module.exports = {
  kDefaultCliTimeoutMs,
  kMaxConcurrentCliReads,
  kDegradedCodes,
  UsageLedgerDegradedError,
  isUsageLedgerDegradedError,
  buildCliEnv,
  parseContractPayload,
  createGbrainUsageClient,
};
