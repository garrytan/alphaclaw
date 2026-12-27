const os = require("os");
const path = require("path");
const { kSetupDir } = require("../constants");
const { buildManagedPaths } = require("../internal-files-migration");
const {
  getDefaultSystemCronSchedule,
  startManagedScheduler,
  writeSystemCronConfig,
} = require("../system-cron");

const kHourlyGitSyncTemplatePath = path.join(kSetupDir, "hourly-git-sync.sh");

const installHourlyGitSyncScript = ({ fs, openclawDir }) => {
  try {
    const { internalDir, hourlyGitSyncPath } = buildManagedPaths({ openclawDir });
    const hourlyGitSyncScript = fs.readFileSync(kHourlyGitSyncTemplatePath, "utf8");
    fs.mkdirSync(internalDir, { recursive: true });
    fs.writeFileSync(hourlyGitSyncPath, hourlyGitSyncScript, { mode: 0o755 });
    console.log("[onboard] Installed deterministic hourly git sync script");
  } catch (e) {
    console.error("[onboard] Hourly git sync script install error:", e.message);
  }
};

const installHourlyGitSyncCron = async ({
  fs,
  openclawDir,
  repo = process.env.GITHUB_WORKSPACE_REPO,
  platform = os.platform(),
}) => {
  try {
    const { outcome, paths } = writeSystemCronConfig({
      fs,
      openclawDir,
      // Offset minute, never :00 (issue #140): see resolveSyncScheduleOptions.
      nextConfig: {
        enabled: true,
        schedule: getDefaultSystemCronSchedule({ openclawDir, repo }),
      },
      platform,
      repo,
    });
    if (outcome === "skipped") {
      console.log(
        "[onboard] System cron install skipped by ALPHACLAW_SKIP_SYSTEM_CRON_INSTALL",
      );
      return false;
    }
    if (outcome === "refused") return false;
    if (
      outcome === "managed" &&
      !startManagedScheduler({ fs, openclawDir, platform })
    ) {
      return false;
    }
    console.log(
      `[onboard] Installed system cron job at ${paths.installPath} (${paths.configPath})`,
    );
    return true;
  } catch (e) {
    console.error("[onboard] System cron install error:", e.message);
    return false;
  }
};

module.exports = { installHourlyGitSyncScript, installHourlyGitSyncCron };
