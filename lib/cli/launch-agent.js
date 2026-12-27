const path = require("path");
const { resolveOpenclawChildConfigPath } = require("../server/openclaw-config-path");

const kLaunchAgentLabel = "com.alphaclaw.hourly-sync";

const escapeXml = (value) =>
  String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");

// launchd starts jobs with a minimal environment, as cron does. Without these
// values the sync would look for the CLI on a short PATH and use ~/.alphaclaw.
const buildLaunchAgentPlist = ({
  scriptPath,
  logPath,
  rootDir,
  openclawDir,
  pathValue = "",
}) => {
  const env = {
    ALPHACLAW_ROOT_DIR: rootDir,
    OPENCLAW_HOME: rootDir,
    OPENCLAW_STATE_DIR: openclawDir,
    OPENCLAW_CONFIG_PATH: resolveOpenclawChildConfigPath(openclawDir),
    PATH: pathValue,
  };
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN"',
    '  "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0"><dict>',
    `  <key>Label</key><string>${kLaunchAgentLabel}</string>`,
    "  <key>ProgramArguments</key>",
    `  <array><string>${escapeXml(scriptPath)}</string></array>`,
    "  <key>EnvironmentVariables</key><dict>",
    ...Object.entries(env)
      .filter(([, value]) => value)
      .map(([key, value]) => `    <key>${key}</key><string>${escapeXml(value)}</string>`),
    "  </dict>",
    "  <key>StartInterval</key><integer>3600</integer>",
    "  <key>RunAtLoad</key><false/>",
    "  <key>StandardOutPath</key>",
    `  <string>${escapeXml(logPath)}</string>`,
    "  <key>StandardErrorPath</key>",
    `  <string>${escapeXml(logPath)}</string>`,
    "</dict></plist>",
    "",
  ].join("\n");
};

const resolveLaunchAgentPath = (homeDir) =>
  path.join(homeDir, "Library", "LaunchAgents", `${kLaunchAgentLabel}.plist`);

const isLaunchAgentLoaded = (execFileSync) => {
  try {
    execFileSync("launchctl", ["list", kLaunchAgentLabel], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
};

// Stops the installed job. Returns whether there was one. The file stays while
// the job is still loaded, so that a later call can try again.
const removeLaunchAgent = ({ fs, homeDir, execFileSync }) => {
  const plistPath = resolveLaunchAgentPath(homeDir);
  if (!fs.existsSync(plistPath)) return false;
  try {
    execFileSync("launchctl", ["unload", "-w", plistPath], { stdio: "ignore" });
  } catch (error) {
    if (isLaunchAgentLoaded(execFileSync)) throw error;
  }
  fs.rmSync(plistPath, { force: true });
  return true;
};

// The job can only run every hour, so it exists only while the sync is on and
// hourly. Returns "installed", "removed" or "absent".
const reconcileLaunchAgent = ({
  fs,
  execFileSync,
  config,
  scriptPath,
  rootDir,
  openclawDir,
  pathValue = process.env.PATH,
}) => {
  if (!config.enabled || !/^\d+ \* \* \* \*$/.test(config.schedule)) {
    return removeLaunchAgent({ fs, homeDir: rootDir, execFileSync }) ? "removed" : "absent";
  }
  const plistPath = resolveLaunchAgentPath(rootDir);
  fs.mkdirSync(path.dirname(plistPath), { recursive: true });
  fs.writeFileSync(
    plistPath,
    buildLaunchAgentPlist({
      scriptPath,
      logPath: path.join(openclawDir, "hourly-sync.log"),
      rootDir,
      openclawDir,
      pathValue,
    }),
  );
  execFileSync("launchctl", ["load", "-w", plistPath], { stdio: "ignore" });
  return "installed";
};

module.exports = {
  buildLaunchAgentPlist,
  kLaunchAgentLabel,
  reconcileLaunchAgent,
  removeLaunchAgent,
  resolveLaunchAgentPath,
};
