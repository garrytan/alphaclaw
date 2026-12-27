const path = require("path");
const { kRootDir } = require("../../lib/server/constants");
const {
  installHourlyGitSyncCron,
} = require("../../lib/server/onboarding/cron");
const {
  buildManagedSchedulerEnv,
  getSystemCronPaths,
  getSystemCronStatus,
  kSystemCronPath,
  stopManagedScheduler,
} = require("../../lib/server/system-cron");
const { resolveSyncScheduleOptions } = require("../../lib/cli/system-cron");
const {
  createCronMemoryFs,
  seedCronOpenclawDir,
} = require("./fixtures/cron-memory-fs");

const install = async (openclawDir, platform) => {
  const fs = createCronMemoryFs();
  seedCronOpenclawDir(fs, openclawDir);
  const installed = await installHourlyGitSyncCron({
    fs,
    openclawDir,
    repo: "owner/repo",
    platform,
  });
  return { fs, installed };
};
const getDefaultSchedule = (openclawDir) =>
  resolveSyncScheduleOptions({ repo: "owner/repo", openclawDir })
    .defaultSchedule;

describe("server/onboarding/cron", () => {
  afterEach(() => {
    stopManagedScheduler();
  });

  it("writes ALPHACLAW_ROOT_DIR into the generated system cron file", async () => {
    const openclawDir = "/tmp/alphaclaw-onboard-cron";

    const { fs, installed } = await install(openclawDir, "linux");

    expect(installed).toBe(true);
    const cronContent = fs.files.get(kSystemCronPath);
    expect(cronContent).toBeDefined();
    // cron applies no environment beyond what this file declares; without
    // ALPHACLAW_ROOT_DIR the CLI resolves os.homedir()/.alphaclaw and the
    // hourly sync no-ops against a phantom install (issue #105).
    expect(cronContent).toContain(`ALPHACLAW_ROOT_DIR=${kRootDir}`);
    // Issue #25: any `openclaw` child of the sync must resolve the managed
    // state dir — on >= 2026.9.1-beta.1 a wrong-dir invocation CREATES a
    // divergent second state database.
    expect(cronContent).toContain(`OPENCLAW_HOME=${kRootDir}`);
    expect(cronContent).toContain(`OPENCLAW_STATE_DIR=${openclawDir}`);
    expect(cronContent).toContain(
      `OPENCLAW_CONFIG_PATH=${path.join(openclawDir, "openclaw.json")}`,
    );
    expect(cronContent).toContain("SHELL=/bin/bash");
    // Issue #140: the install's offset minute, never the top of the hour.
    const defaultSchedule = getDefaultSchedule(openclawDir);
    expect(defaultSchedule).not.toMatch(/^0 /);
    expect(cronContent).toContain(`\n${defaultSchedule} root bash `);
    // /etc/cron.d files without a trailing newline are ignored by cron.
    expect(cronContent.endsWith("\n")).toBe(true);
  });

  it.each([
    ["linux", kSystemCronPath],
    ["darwin", "managed scheduler"],
  ])("%s maps installPath to the platform cron backend", (platform, installPath) => {
    const paths = getSystemCronPaths({
      openclawDir: "/tmp/openclaw-paths",
      platform,
    });
    expect(paths.platform).toBe(platform);
    expect(paths.installPath).toBe(installPath);
  });

  describe("darwin", () => {
    it("does not write /etc/cron.d and activates the managed scheduler", async () => {
      const openclawDir = "/tmp/openclaw-onboard-darwin";

      const { fs, installed } = await install(openclawDir, "darwin");

      expect(installed).toBe(true);
      expect(fs.files.has(kSystemCronPath)).toBe(false);
      expect(
        getSystemCronStatus({ fs, openclawDir, platform: "darwin" }),
      ).toEqual(
        expect.objectContaining({
          enabled: true,
          installed: true,
          platform: "darwin",
          installMethod: "managed_scheduler",
        }),
      );
    });

    it("persists scheduler config JSON for managed cron reads", async () => {
      const openclawDir = "/tmp/openclaw-onboard-darwin-config";

      const { fs } = await install(openclawDir, "darwin");

      const configPath = `${openclawDir}/cron/system-sync.json`;
      expect(fs.files.has(configPath)).toBe(true);
      expect(JSON.parse(fs.files.get(configPath))).toEqual(
        expect.objectContaining({
          enabled: true,
          schedule: getDefaultSchedule(openclawDir),
        }),
      );
    });

    it("gives the scheduled script the environment cron.d would declare", () => {
      const openclawDir = "/tmp/openclaw-onboard-darwin-env";

      const env = buildManagedSchedulerEnv({ openclawDir, env: {} });

      expect(env).toEqual(
        expect.objectContaining({
          ALPHACLAW_ROOT_DIR: kRootDir,
          OPENCLAW_HOME: kRootDir,
          OPENCLAW_STATE_DIR: openclawDir,
          OPENCLAW_CONFIG_PATH: path.join(openclawDir, "openclaw.json"),
          ALPHACLAW_SYNC_LOG_PATH: getSystemCronPaths({
            openclawDir,
            platform: "darwin",
          }).logPath,
        }),
      );
    });
  });
});
