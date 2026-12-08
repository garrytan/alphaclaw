const { execFile } = require("child_process");
const { kContractVersion } = require("./pricing-contract");

const kDefaultMaxBufferBytes = 10 * 1024 * 1024;

const defaultRunCommand = (file, args, options = {}) =>
  new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      {
        timeout: options.timeout,
        env: options.env,
        maxBuffer: kDefaultMaxBufferBytes,
        encoding: "utf8",
      },
      (err, stdout, stderr) => {
        if (err) {
          err.stdout = stdout;
          err.stderr = stderr;
          reject(err);
          return;
        }
        resolve(stdout);
      },
    );
  });

const kDefaultCliTimeoutMs = 15_000;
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

const buildCliEnv = ({ gbrainHome, baseEnv = process.env }) => {
  const env = { ...baseEnv };
  if (gbrainHome) env.GBRAIN_HOME = gbrainHome;
  return env;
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
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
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
  // Try parsing structured degraded JSON from stdout if present (never leak raw stderr).
  if (typeof err?.stdout === "string" && err.stdout.trim().startsWith("{")) {
    try {
      const parsed = JSON.parse(err.stdout);
      if (parsed && typeof parsed === "object" && parsed.ok === false) {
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

const createGbrainUsageClient = ({
  gbrainBin = "gbrain",
  gbrainHome = "",
  timeoutMs = kDefaultCliTimeoutMs,
  runCommand = defaultRunCommand,
  baseEnv = process.env,
} = {}) => {
  const invoke = async (subcommand, extraArgs = []) => {
    const args = ["usage", subcommand, ...extraArgs, "--json", "--contract", kContractVersion];
    let stdout;
    try {
      stdout = await runCommand(gbrainBin, args, {
        timeout: timeoutMs,
        env: buildCliEnv({ gbrainHome, baseEnv }),
      });
    } catch (err) {
      throw classifyExecFailure(err);
    }
    return parseContractPayload(stdout);
  };

  const getDailySummary = async ({ days = 30, timeZone = "UTC", harness = "", client = "" } = {}) => {
    const args = ["--days", String(days), "--tz", String(timeZone || "UTC")];
    if (harness) args.push("--harness", String(harness));
    if (client) args.push("--client", String(client));
    const payload = await invoke("summary", args);
    if (!payload.summary || typeof payload.summary !== "object") {
      throw new UsageLedgerDegradedError({
        code: kDegradedCodes.CONTRACT_MISMATCH,
        message: "GBrain usage summary payload is missing summary object",
        retryable: true,
      });
    }
    return payload.summary;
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
    const args = [safeSessionId];
    if (harness) args.push("--harness", String(harness));
    const payload = await invoke("session", args);
    return payload.detail ?? null;
  };

  const getSessionTimeSeries = async ({ sessionId = "", maxPoints = 100, harness = "" } = {}) => {
    const safeSessionId = String(sessionId || "").trim();
    if (!safeSessionId) return { sessionId: "", points: [] };
    const args = [safeSessionId, "--max-points", String(maxPoints)];
    if (harness) args.push("--harness", String(harness));
    const payload = await invoke("timeseries", args);
    if (!payload.series || typeof payload.series !== "object" || !Array.isArray(payload.series.points)) {
      throw new UsageLedgerDegradedError({
        code: kDegradedCodes.CONTRACT_MISMATCH,
        message: "GBrain usage timeseries payload is missing series.points",
        retryable: true,
      });
    }
    return payload.series;
  };

  const getStatus = async () => invoke("status");

  const ingestSpoolFile = async ({ filePath, harness = "openclaw" } = {}) => {
    const args = ["--file", String(filePath), "--harness", String(harness)];
    return invoke("ingest", args);
  };

  return {
    getDailySummary,
    getSessionsList,
    getSessionDetail,
    getSessionTimeSeries,
    getStatus,
    ingestSpoolFile,
  };
};

module.exports = {
  kDefaultCliTimeoutMs,
  kDegradedCodes,
  UsageLedgerDegradedError,
  isUsageLedgerDegradedError,
  parseContractPayload,
  createGbrainUsageClient,
};
