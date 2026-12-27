const path = require("path");
const { kRootDir } = require("../../lib/server/constants");
const {
  installHourlyGitSyncCron,
} = require("../../lib/server/onboarding/cron");
const {
  applySystemCronConfig,
  cronMatchesDate,
  getDefaultSystemCronSchedule,
  getSystemCronStatus,
  kSystemCronPath,
  stopManagedScheduler,
} = require("../../lib/server/system-cron");
const {
  createCronMemoryFs,
  seedCronOpenclawDir,
} = require("./fixtures/cron-memory-fs");

const kRootDirLine = `ALPHACLAW_ROOT_DIR=${kRootDir}`;
const install = (fs, openclawDir, platform) =>
  installHourlyGitSyncCron({
    fs,
    openclawDir,
    platform,
  });
const createFs = (openclawDir) => {
  const fs = createCronMemoryFs();
  seedCronOpenclawDir(fs, openclawDir);
  return fs;
};

describe("server/system-cron", () => {
  afterEach(() => {
    stopManagedScheduler();
  });

  it("writes /etc/cron.d/openclaw-hourly-sync on linux install", async () => {
    const openclawDir = "/tmp/openclaw-linux";
    const fs = createFs(openclawDir);

    const result = await install(fs, openclawDir, "linux");

    expect(result).toBe(true);
    const cronContent = fs.files.get(kSystemCronPath);
    expect(cronContent).toContain(
      `\n${getDefaultSystemCronSchedule({ openclawDir })} root bash `,
    );
    expect(cronContent).toContain(kRootDirLine);
    expect(
      getSystemCronStatus({ fs, openclawDir, platform: "linux" }),
    ).toEqual(
      expect.objectContaining({
        enabled: true,
        installed: true,
        platform: "linux",
        installMethod: "system_cron",
      }),
    );
  });

  it("reports a refused linux cron file instead of writing it", () => {
    const openclawDir = "/tmp/openclaw with spaces";
    const fs = createFs(openclawDir);

    const status = applySystemCronConfig({
      fs,
      openclawDir,
      nextConfig: { enabled: true, schedule: "5 * * * *" },
      platform: "linux",
      env: {},
      logger: { error: vi.fn() },
    });

    expect(status.cronWriteRefused).toBe(true);
    expect(fs.files.has(kSystemCronPath)).toBe(false);
  });

  it("darwin: disable stops scheduler; re-enable restarts it", async () => {
    const openclawDir = "/tmp/openclaw-roundtrip";
    const fs = createFs(openclawDir);
    const isInstalled = () =>
      getSystemCronStatus({ fs, openclawDir, platform: "darwin" }).installed;

    await install(fs, openclawDir, "darwin");
    expect(isInstalled()).toBe(true);

    stopManagedScheduler();
    expect(isInstalled()).toBe(false);

    expect(await install(fs, openclawDir, "darwin")).toBe(true);
    expect(isInstalled()).toBe(true);
  });

  it.each(["darwin", "linux"])(
    "return value equals getSystemCronStatus().installed on %s",
    async (platform) => {
      const openclawDir = `/tmp/openclaw-retval-${platform}`;
      const fs = createFs(openclawDir);

      const result = await install(fs, openclawDir, platform);

      const liveStatus = getSystemCronStatus({ fs, openclawDir, platform });
      expect(result).toBe(liveStatus.installed);
      expect(result).toBe(true);
    },
  );

  it("activates the managed scheduler after macOS install", async () => {
    const openclawDir = "/tmp/openclaw";
    const fs = createFs(openclawDir);

    const result = await install(fs, openclawDir, "darwin");

    expect(result).toBe(true);
    expect(fs.files.has(kSystemCronPath)).toBe(false);
    expect(
      getSystemCronStatus({ fs, openclawDir, platform: "darwin" }),
    ).toEqual(
      expect.objectContaining({
        enabled: true,
        schedule: getDefaultSystemCronSchedule({ openclawDir }),
        installed: true,
        platform: "darwin",
        installMethod: "managed_scheduler",
      }),
    );
  });

  it("darwin: a saved schedule updates the LaunchAgent, but only beside a running scheduler", async () => {
    const openclawDir = "/tmp/openclaw-launch-agent";
    const fs = createFs(openclawDir);
    const execFileSync = vi.fn();
    const save = (schedule, env = {}) =>
      applySystemCronConfig({
        fs, openclawDir, platform: "darwin", env, execFileSync,
        nextConfig: { enabled: true, schedule },
      });
    save("0 * * * *");
    expect(execFileSync).not.toHaveBeenCalled();

    await install(fs, openclawDir, "darwin");
    save("0 * * * *", { ALPHACLAW_SKIP_SYSTEM_CRON_INSTALL: "true" });
    expect(execFileSync).not.toHaveBeenCalled();
    save("0 * * * *");
    save("0 3 * * *");
    expect(execFileSync.mock.calls.map(([, args]) => args[0])).toEqual(["load", "unload"]);
  });

  it.each(["0 * * * 0", "0 * * * 7", "0 * * * 5-7"])(
    "managed scheduler treats %s as matching Sunday",
    (schedule) => {
      expect(cronMatchesDate(schedule, new Date(2026, 0, 4, 9, 0))).toBe(true);
    },
  );
});
