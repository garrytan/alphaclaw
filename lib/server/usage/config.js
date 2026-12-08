const os = require("os");
const path = require("path");
const { getDeploymentEnvBaseline } = require("../deployment-only-env");

const kUsageBackendEnvKey = "ALPHACLAW_USAGE_BACKEND";
const kGbrainHomeEnvKey = "GBRAIN_HOME";
const kGbrainBinEnvKey = "ALPHACLAW_GBRAIN_BIN";

const kUsageBackends = Object.freeze(["local", "dual", "gbrain"]);
const kDefaultUsageBackend = "local";
const kDefaultGbrainBin = "/usr/local/bin/gbrain";
const kDefaultSpoolMaxBytes = 50 * 1024 * 1024;
const kDefaultSpoolMaxAgeDays = 7;

const normalizeAbsoluteSafePath = (raw) => {
  const trimmed = String(raw || "").trim();
  if (!trimmed) return "";
  if (!path.isAbsolute(trimmed)) return "";
  if (trimmed.split(/[\\/]/).includes("..")) return "";
  return path.resolve(trimmed);
};

const resolveGbrainConfigDir = ({ gbrainHome = "", homedir = os.homedir() } = {}) => {
  const safeHome = normalizeAbsoluteSafePath(gbrainHome);
  const baseDir = safeHome || path.resolve(String(homedir || os.homedir()));
  return path.join(baseDir, ".gbrain");
};

const normalizeUsageBackend = (raw, { logger = null } = {}) => {
  const trimmed = String(raw || "").trim().toLowerCase();
  if (!trimmed) return kDefaultUsageBackend;
  if (kUsageBackends.includes(trimmed)) return trimmed;
  logger?.warn?.(
    `[alphaclaw] usage: ignoring unrecognized ${kUsageBackendEnvKey} setting; falling back to local`,
  );
  return kDefaultUsageBackend;
};

const readDeploymentKey = ({ key, deploymentEnv, env }) => {
  if (deploymentEnv && typeof deploymentEnv === "object") {
    return String(deploymentEnv[key] || "").trim();
  }
  return String(env?.[key] || "").trim();
};

const resolveUsageBackendConfig = ({
  deploymentEnv = getDeploymentEnvBaseline(),
  env = process.env,
  homedir = os.homedir(),
  logger = null,
} = {}) => {
  const rawBackend = readDeploymentKey({
    key: kUsageBackendEnvKey,
    deploymentEnv,
    env,
  });
  const backend = normalizeUsageBackend(rawBackend, { logger });
  const rawGbrainHome = readDeploymentKey({
    key: kGbrainHomeEnvKey,
    deploymentEnv,
    env,
  });
  const gbrainHome = normalizeAbsoluteSafePath(rawGbrainHome);
  if (rawGbrainHome && !gbrainHome) {
    logger?.warn?.(
      `[alphaclaw] usage: ignoring invalid ${kGbrainHomeEnvKey} (must be an absolute path without '..' segments)`,
    );
  }
  const gbrainConfigDir = resolveGbrainConfigDir({ gbrainHome, homedir });
  const rawGbrainBin = readDeploymentKey({
    key: kGbrainBinEnvKey,
    deploymentEnv,
    env,
  });
  const safeGbrainBin = normalizeAbsoluteSafePath(rawGbrainBin);
  if (rawGbrainBin && !safeGbrainBin) {
    logger?.warn?.(
      `[alphaclaw] usage: ignoring invalid ${kGbrainBinEnvKey} (must be an absolute path without '..' segments)`,
    );
  }
  const gbrainBin = safeGbrainBin || kDefaultGbrainBin;
  const spoolDir = path.join(gbrainConfigDir, "usage-spool", "openclaw");

  return {
    backend,
    gbrainHome,
    gbrainConfigDir,
    gbrainBin,
    spoolDir,
    spoolMaxBytes: kDefaultSpoolMaxBytes,
    spoolMaxAgeDays: kDefaultSpoolMaxAgeDays,
  };
};

module.exports = {
  kUsageBackendEnvKey,
  kGbrainHomeEnvKey,
  kGbrainBinEnvKey,
  kUsageBackends,
  kDefaultUsageBackend,
  kDefaultGbrainBin,
  kDefaultSpoolMaxBytes,
  kDefaultSpoolMaxAgeDays,
  normalizeAbsoluteSafePath,
  resolveGbrainConfigDir,
  normalizeUsageBackend,
  resolveUsageBackendConfig,
};
