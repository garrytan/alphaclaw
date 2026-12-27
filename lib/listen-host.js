const fs = require("fs");
const { getDeploymentEnvBaseline } = require("./server/deployment-only-env");
const { detectEnvironment } = require("./server/machine-profile");

// Hosts that put their own proxy in front of the server (the same list as
// restartProcess in alphaclaw-version.js).
const kPlatformEnvKeys = ["RAILWAY_ENVIRONMENT", "RENDER", "FLY_APP_NAME"];

// The page is an admin page, so on a plain host it listens on loopback only. In
// a container the platform decides who can reach the port. A Linux host that
// cannot be told apart from a container counts as one: a wrong guess there
// would make a running deployment unreachable. A data folder such as /data is
// no evidence of a container.
//
// The keys are read from the deployment environment, never from .env: the agent
// can write that file, and must not open the page to the network.
const resolveListenHost = ({
  env = getDeploymentEnvBaseline() || process.env,
  fsModule = fs,
  platform = process.platform,
} = {}) => {
  const override = String(env.ALPHACLAW_BIND_HOST || "").trim();
  if (override) return override;
  if (kPlatformEnvKeys.some((key) => String(env[key] || "").trim())) return "0.0.0.0";
  if (platform !== "linux") return "127.0.0.1";
  return detectEnvironment(fsModule) === "bare-metal" ? "127.0.0.1" : "0.0.0.0";
};

module.exports = { resolveListenHost };
