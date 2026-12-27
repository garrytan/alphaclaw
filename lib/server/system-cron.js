"use strict";

const os = require("os");
const path = require("path");
const { execFileSync: runFileSync, spawn } = require("child_process");
const { kRootDir } = require("./constants");
const { buildManagedPaths } = require("./internal-files-migration");
const { resolveOpenclawChildConfigPath } = require("./openclaw-config-path");
const { writeFileAtomic } = require("./utils/safe-file");
const { shouldSkipSystemCronInstall } = require("../cli/git-runtime");
const { reconcileLaunchAgent } = require("../cli/launch-agent");
const {
  buildSystemCronFile,
  isSafeCronSchedule,
  resolveSyncScheduleOptions,
} = require("../cli/system-cron");

// The hourly git sync schedule on every platform: /etc/cron.d on Linux, a
// timer inside this process on macOS (which never gets an /etc/cron.d file).
const kSystemCronPath = "/etc/cron.d/openclaw-hourly-sync";
const kSystemCronConfigDir = "cron";
const kSystemCronConfigFile = "system-sync.json";

const kSchedulerState = {
  active: false,
  lastRunKey: "",
  timer: null,
};

const normalizeCronPlatform = (platform = os.platform()) =>
  platform === "darwin" ? "darwin" : "linux";

// Offset minute, never :00: derived from the repo and managed path.
const getDefaultSystemCronSchedule = ({
  openclawDir,
  repo = process.env.GITHUB_WORKSPACE_REPO,
}) => resolveSyncScheduleOptions({ repo, openclawDir }).defaultSchedule;

// Both supported platforms use POSIX paths, whichever host runs this code.
const getSystemCronPaths = ({
  openclawDir,
  platform = os.platform(),
  pathModule = path.posix,
}) => {
  const normalizedPlatform = normalizeCronPlatform(platform);
  const managedPaths = buildManagedPaths({ openclawDir, pathModule });
  const configDir = pathModule.join(openclawDir, kSystemCronConfigDir);
  return {
    platform: normalizedPlatform,
    configDir,
    configPath: pathModule.join(configDir, kSystemCronConfigFile),
    scriptPath: managedPaths.hourlyGitSyncPath,
    logPath:
      normalizedPlatform === "darwin"
        ? pathModule.join(managedPaths.internalDir, "hourly-git-sync.log")
        : "/var/log/openclaw-hourly-sync.log",
    installPath:
      normalizedPlatform === "darwin" ? "managed scheduler" : kSystemCronPath,
  };
};

const readSystemCronConfig = ({
  fs,
  openclawDir,
  platform = os.platform(),
  repo,
  logger = console,
}) => {
  const { configPath } = getSystemCronPaths({ openclawDir, platform });
  const getDefault = () => getDefaultSystemCronSchedule({ openclawDir, repo });
  try {
    const parsed = JSON.parse(fs.readFileSync(configPath, "utf8"));
    const enabled = parsed.enabled !== false;
    const rawSchedule =
      typeof parsed.schedule === "string" ? parsed.schedule.trim() : "";
    if (isSafeCronSchedule(rawSchedule)) {
      return { enabled, schedule: rawSchedule };
    }
    const schedule = getDefault();
    if (!rawSchedule) return { enabled, schedule };
    // An invalid schedule in this file is exactly the injection signal
    // the shared guard exists for: fall back loudly, never silently.
    logger.warn?.(
      `[alphaclaw] Ignoring invalid stored sync-cron schedule ${JSON.stringify(rawSchedule)}; using the default (${schedule})`,
    );
    return {
      enabled,
      schedule,
      scheduleFallback: true,
      invalidStoredSchedule: rawSchedule,
    };
  } catch {
    return { enabled: true, schedule: getDefault() };
  }
};

// cron gets these from the file buildSystemCronFile writes; the managed
// scheduler has to hand the same ones to the script it spawns.
const buildManagedSchedulerEnv = ({ openclawDir, env = process.env }) => ({
  ...env,
  ALPHACLAW_ROOT_DIR: kRootDir,
  OPENCLAW_HOME: kRootDir,
  OPENCLAW_STATE_DIR: openclawDir,
  OPENCLAW_CONFIG_PATH: resolveOpenclawChildConfigPath(openclawDir),
  ALPHACLAW_SYNC_LOG_PATH: getSystemCronPaths({
    openclawDir,
    platform: "darwin",
  }).logPath,
});

const matchCronToken = ({ token, value, min, max }) => {
  const normalizedToken = String(token || "").trim();
  if (!normalizedToken) return false;
  if (normalizedToken === "*") return true;

  const [base, stepRaw] = normalizedToken.split("/");
  const step = stepRaw ? Number.parseInt(stepRaw, 10) : null;
  if (stepRaw && (!Number.isFinite(step) || step <= 0)) return false;

  let rangeStart = min;
  let rangeEnd = max;
  if (base && base !== "*") {
    if (base.includes("-")) {
      const [startRaw, endRaw] = base.split("-", 2);
      rangeStart = Number.parseInt(startRaw, 10);
      rangeEnd = Number.parseInt(endRaw, 10);
    } else {
      rangeStart = Number.parseInt(base, 10);
      rangeEnd = rangeStart;
    }
  }
  if (
    !Number.isFinite(rangeStart) ||
    !Number.isFinite(rangeEnd) ||
    rangeStart < min ||
    rangeEnd > max ||
    rangeStart > rangeEnd
  ) {
    return false;
  }
  if (value < rangeStart || value > rangeEnd) return false;
  if (!step) return true;
  return (value - rangeStart) % step === 0;
};

const matchCronField = ({ expression, value, min, max }) =>
  String(expression || "")
    .split(",")
    .some((token) => matchCronToken({ token, value, min, max }));

const cronMatchesDate = (schedule, date) => {
  if (!isSafeCronSchedule(schedule)) return false;
  const [minuteExpr, hourExpr, dayExpr, monthExpr, weekExpr] =
    schedule.trim().split(/\s+/);
  const minute = date.getMinutes();
  const hour = date.getHours();
  const dayOfMonth = date.getDate();
  const month = date.getMonth() + 1;
  const dayOfWeek = date.getDay();

  if (
    !matchCronField({
      expression: minuteExpr,
      value: minute,
      min: 0,
      max: 59,
    }) ||
    !matchCronField({
      expression: hourExpr,
      value: hour,
      min: 0,
      max: 23,
    }) ||
    !matchCronField({
      expression: monthExpr,
      value: month,
      min: 1,
      max: 12,
    })
  ) {
    return false;
  }

  const dayMatches = matchCronField({
    expression: dayExpr,
    value: dayOfMonth,
    min: 1,
    max: 31,
  });
  // Cron accepts both 0 and 7 for Sunday, including as the end of a range.
  const weekMatches = (dayOfWeek === 0 ? [0, 7] : [dayOfWeek]).some((value) =>
    matchCronField({ expression: weekExpr, value, min: 0, max: 7 }),
  );

  const dayRestricted = dayExpr !== "*";
  const weekRestricted = weekExpr !== "*";
  if (dayRestricted && weekRestricted) return dayMatches || weekMatches;
  return dayMatches && weekMatches;
};

const runManagedSchedulerTick = ({ fs, openclawDir, logger = console }) => {
  const config = readSystemCronConfig({
    fs,
    openclawDir,
    platform: "darwin",
    logger,
  });
  if (!config.enabled) return;
  const now = new Date();
  if (!cronMatchesDate(config.schedule, now)) return;
  const runKey = [
    now.getFullYear(),
    now.getMonth(),
    now.getDate(),
    now.getHours(),
    now.getMinutes(),
  ].join(":");
  if (kSchedulerState.lastRunKey === runKey) return;
  kSchedulerState.lastRunKey = runKey;

  const { scriptPath } = getSystemCronPaths({
    openclawDir,
    platform: "darwin",
  });
  const child = spawn("bash", [scriptPath], {
    detached: true,
    stdio: ["ignore", "ignore", "ignore"],
    env: buildManagedSchedulerEnv({ openclawDir }),
  });
  child.unref();
  logger.log?.(`[alphaclaw] Managed scheduler triggered (${config.schedule})`);
};

const startManagedScheduler = ({
  fs,
  openclawDir,
  platform = os.platform(),
  logger = console,
}) => {
  if (normalizeCronPlatform(platform) !== "darwin") return false;
  if (kSchedulerState.timer) return true;
  kSchedulerState.active = true;

  const scheduleNextTick = () => {
    const now = new Date();
    const delayMs =
      (60 - now.getSeconds()) * 1000 - now.getMilliseconds() + 50;
    kSchedulerState.timer = setTimeout(() => {
      runManagedSchedulerTick({ fs, openclawDir, logger });
      scheduleNextTick();
    }, Math.max(delayMs, 250));
    if (typeof kSchedulerState.timer.unref === "function") {
      kSchedulerState.timer.unref();
    }
  };

  scheduleNextTick();
  return true;
};

const stopManagedScheduler = () => {
  kSchedulerState.active = false;
  kSchedulerState.lastRunKey = "";
  if (kSchedulerState.timer) {
    clearTimeout(kSchedulerState.timer);
    kSchedulerState.timer = null;
  }
};

const getSystemCronStatus = ({
  fs,
  openclawDir,
  platform = os.platform(),
  repo,
  logger = console,
}) => {
  const paths = getSystemCronPaths({ openclawDir, platform });
  const config = readSystemCronConfig({
    fs,
    openclawDir,
    platform,
    repo,
    logger,
  });
  return {
    ...config,
    installed:
      paths.platform === "darwin"
        ? kSchedulerState.active
        : fs.existsSync(kSystemCronPath),
    scriptExists: fs.existsSync(paths.scriptPath),
    platform: paths.platform,
    installMethod:
      paths.platform === "darwin" ? "managed_scheduler" : "system_cron",
  };
};

// Persists the config and brings the platform's scheduler in line with it.
// outcome: "managed" (macOS), "written", "removed", "skipped" (deployment
// opt-out) or "refused" (the cron file builder rejected the configuration).
const writeSystemCronConfig = ({
  fs,
  openclawDir,
  nextConfig,
  platform = os.platform(),
  env = process.env,
  repo,
  logger = console,
  execFileSync = runFileSync,
}) => {
  const paths = getSystemCronPaths({ openclawDir, platform });
  const config = {
    enabled: nextConfig.enabled !== false,
    schedule: isSafeCronSchedule(nextConfig.schedule)
      ? nextConfig.schedule.trim()
      : getDefaultSystemCronSchedule({ openclawDir, repo }),
  };
  fs.mkdirSync(paths.configDir, { recursive: true });
  writeFileAtomic(paths.configPath, JSON.stringify(config, null, 2), {
    fsModule: fs,
  });
  const result = (outcome) => ({ outcome, config, paths });

  if (paths.platform === "darwin") {
    if (!config.enabled) kSchedulerState.lastRunKey = "";
    // Before the first start with a sync script there is no job to change.
    if (kSchedulerState.active && !shouldSkipSystemCronInstall({ env })) {
      try {
        reconcileLaunchAgent({
          fs,
          execFileSync,
          config,
          scriptPath: paths.scriptPath,
          rootDir: kRootDir,
          openclawDir,
          pathValue: env.PATH,
        });
      } catch (error) {
        logger.warn?.(`[alphaclaw] LaunchAgent not updated: ${error.message}`);
      }
    }
    return result("managed");
  }
  if (shouldSkipSystemCronInstall({ env })) return result("skipped");
  if (!config.enabled) {
    fs.rmSync(kSystemCronPath, { force: true });
    return result("removed");
  }
  const cronContent = buildSystemCronFile({
    schedule: config.schedule,
    scriptPath: paths.scriptPath,
    rootDir: kRootDir,
    openclawDir,
    env,
    logger,
  });
  // null = the builder refused (unsafe path/schedule); never write "null".
  if (!cronContent) return result("refused");
  // Atomic install: a crash/ENOSPC mid-write must never leave a truncated
  // root cron file. Injected fs mocks without renameSync fall back to a
  // plain write inside the helper.
  writeFileAtomic(kSystemCronPath, cronContent, { fsModule: fs, mode: 0o644 });
  return result("written");
};

const applySystemCronConfig = (options) => {
  const { outcome } = writeSystemCronConfig(options);
  const status = getSystemCronStatus(options);
  // Never report success while /etc/cron.d keeps a stale line.
  return outcome === "refused" ? { ...status, cronWriteRefused: true } : status;
};

module.exports = {
  applySystemCronConfig,
  buildManagedSchedulerEnv,
  cronMatchesDate,
  getDefaultSystemCronSchedule,
  getSystemCronPaths,
  getSystemCronStatus,
  kSystemCronPath,
  normalizeCronPlatform,
  readSystemCronConfig,
  startManagedScheduler,
  stopManagedScheduler,
  writeSystemCronConfig,
};
