const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { OPENCLAW_DIR } = require("./constants");
const { writeFileAtomic, withFileLockSync } = require("./utils/safe-file");

// Cross-process restart marker: the CLI (bin/alphaclaw.js) writes it when its
// config writes need a gateway restart; the server folds it into
// restartRequiredState so the existing banner surfaces it. Lives outside
// workspace/ so the workspace git audit never picks it up.
// Writes and conditional clears serialize under withFileLockSync and carry a
// monotonic seq + writeId so same-millisecond re-marks are never dropped.
const kRestartRequiredFlagPath = path.join(
  OPENCLAW_DIR,
  "alphaclaw-restart-required.json",
);

const readFlagUnlocked = (fsModule, flagPath) => {
  try {
    const parsed = JSON.parse(fsModule.readFileSync(flagPath, "utf8"));
    if (!parsed || typeof parsed !== "object") return null;
    const seq = Number.isInteger(parsed.seq) && parsed.seq > 0 ? parsed.seq : 0;
    const writeId = typeof parsed.writeId === "string" && parsed.writeId ? parsed.writeId : null;
    return {
      reason: String(parsed.reason || "config_changed").trim() || "config_changed",
      source: String(parsed.source || "").trim(),
      markedAt: Number(parsed.markedAt) || 0,
      seq,
      writeId,
    };
  } catch {
    return null;
  }
};

const readRestartRequiredFlag = ({
  fsModule = fs,
  flagPath = kRestartRequiredFlagPath,
} = {}) => readFlagUnlocked(fsModule, flagPath);

const writeRestartRequiredFlag = ({
  fsModule = fs,
  flagPath = kRestartRequiredFlagPath,
  reason = "config_changed",
  source = "",
} = {}) => {
  const run = () => {
    const previous = readFlagUnlocked(fsModule, flagPath);
    const seq = (previous?.seq || 0) + 1;
    const writeId = crypto.randomBytes(8).toString("hex");
    writeFileAtomic(
      flagPath,
      JSON.stringify(
        {
          reason: String(reason || "config_changed").trim() || "config_changed",
          source: String(source || "").trim(),
          markedAt: Date.now(),
          seq,
          writeId,
        },
        null,
        2,
      ),
      { fsModule },
    );
    return { flagPath, seq, writeId };
  };
  const canLock =
    typeof fsModule?.openSync === "function" &&
    typeof fsModule?.unlinkSync === "function";
  if (canLock) {
    withFileLockSync(flagPath, run, { fsModule });
  } else {
    run();
  }
  return flagPath;
};

const clearRestartRequiredFlag = ({
  fsModule = fs,
  flagPath = kRestartRequiredFlagPath,
  expectedCodes = null,
  expectedMaxSeq = null,
  expectedWriteId = null,
  expectedMarkedAt = null,
} = {}) => {
  const shouldClear = (current) => {
    if (!current) return false;
    if (expectedCodes && !expectedCodes.has(current.reason)) return false;
    if (expectedWriteId && current.writeId !== expectedWriteId) return false;
    if (Number.isInteger(expectedMaxSeq) && current.seq > expectedMaxSeq) return false;
    if (
      expectedMarkedAt != null &&
      (current.seq !== 0 || current.writeId || current.markedAt !== expectedMarkedAt)
    ) {
      return false;
    }
    return true;
  };
  const run = () => {
    if (expectedCodes || expectedMaxSeq != null || expectedWriteId || expectedMarkedAt != null) {
      const current = readFlagUnlocked(fsModule, flagPath);
      if (!shouldClear(current)) return false;
    }
    try {
      fsModule.unlinkSync(flagPath);
      return true;
    } catch {
      return false;
    }
  };
  const canLock =
    typeof fsModule?.openSync === "function" &&
    typeof fsModule?.unlinkSync === "function";
  if (!canLock) return run();
  try {
    return withFileLockSync(flagPath, run, { fsModule });
  } catch {
    // Never unlink unlocked on ELOCKTIMEOUT: leave the marker intact rather
    // than risking deleting a newer concurrent write.
    return false;
  }
};

module.exports = {
  kRestartRequiredFlagPath,
  readRestartRequiredFlag,
  writeRestartRequiredFlag,
  clearRestartRequiredFlag,
};
