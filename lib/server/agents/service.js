const fs = require("fs");
const { createAgentsDomain } = require("./agents");
const { createBindingsDomain } = require("./bindings");
const { createChannelsDomain } = require("./channels");
const { createPathSizeReader } = require("./path-size");

const createAgentsService = ({
  fs: fsImpl = fs,
  OPENCLAW_DIR,
  readEnvFile = () => [],
  readEnvFileStrict = null,
  writeEnvFile = () => {},
  updateEnvFile = null,
  reloadEnv = () => false,
  restartGateway = async () => {},
  clawCmd = async () => ({
    ok: false,
    stdout: "",
    stderr: "openclaw command unavailable",
  }),
  gatewayEnv = undefined,
  runStream = undefined,
  mutationLock = undefined,
  readPathSize = createPathSizeReader(),
}) => {
  const agentsDomain = createAgentsDomain({
    fsImpl,
    OPENCLAW_DIR,
    readPathSize,
  });
  const bindingsDomain = createBindingsDomain({
    fsImpl,
    OPENCLAW_DIR,
  });
  const channelsDomain = createChannelsDomain({
    fsImpl,
    OPENCLAW_DIR,
    readEnvFile,
    ...(readEnvFileStrict ? { readEnvFileStrict } : {}),
    writeEnvFile,
    ...(updateEnvFile ? { updateEnvFile } : {}),
    reloadEnv,
    restartGateway,
    clawCmd,
    ...(gatewayEnv ? { gatewayEnv } : {}),
    ...(runStream ? { runStream } : {}),
    ...(mutationLock ? { mutationLock } : {}),
  });

  return {
    ...agentsDomain,
    ...bindingsDomain,
    getChannelAccountToken: channelsDomain.getChannelAccountToken,
    createChannelAccount: channelsDomain.createChannelAccount,
    updateChannelAccount: channelsDomain.updateChannelAccount,
    deleteChannelAccount: channelsDomain.deleteChannelAccount,
    getChannelAccountLoginStatus: channelsDomain.getChannelAccountLoginStatus,
    listConfiguredChannelAccounts:
      channelsDomain.listConfiguredChannelAccountsWithMaskedTokens,
  };
};

module.exports = { createAgentsService };
