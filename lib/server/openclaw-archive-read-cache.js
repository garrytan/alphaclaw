const fs = require("fs");
const path = require("path");
const { kOpenclawArchiveReadCacheDir } = require("./constants");
const { compareVersionParts } = require("./helpers");
const { readInstalledOpenclawVersion } = require("./gateway-plugin-preflight");

// OpenClaw 2026.10.9 through 2026.11.6 reads a compressed session archive
// (<id>.jsonl.reset.<ts>.zst, .deleted.) by writing a full decompressed copy
// to <OpenClaw temp root>/session-archive-read-cache and reading that
// (materializeSessionArchiveForRead, src/config/sessions/archive-compression.ts).
// One copy per archive, kept 24 h, with no size cap. The temp root is the
// hard-coded /tmp/openclaw whenever that directory is safe; TMPDIR only names
// the fallback, and no env var or config key moves it or caps the cache. A
// box with a few hundred archives holds GBs of copies there, and Render
// replaces the whole instance at 2 GB of /tmp (Nov 9: 2.69 GB in 65 s).
//
// On OpenClaw >= 2026.11.10, session archives are streamed directly without
// writing plaintext copies, and core/doctor/session-archive-read-cache refuses
// symlinks. On those pins AlphaClaw retires its own symlink, removes recognized
// legacy cache files from the data-volume directory (with TOCTOU directory-
// identity checks), and removes the directory once empty, staying a silent
// no-op once clean. On older pins (or when the installed version cannot be
// read, preserving rollbacks), AlphaClaw keeps the symlink + orphan-.tmp sweep.

const kCacheDirName = "session-archive-read-cache";
const kDefaultTmpRoot = "/tmp/openclaw";
const kOpenclawStreamedArchivesFrom = "2026.11.10";
// OpenClaw's exact legacy archive read-cache filename grammar (matches
// core/doctor/session-archive-read-cache in OpenClaw 2026.11.10+):
//   <32-hex-sha>-<size>-<mtimeMs>.jsonl
//   <32-hex-sha>-<size>-<mtimeMs>.jsonl.<pid>.<uuid>.tmp
const kLegacyCacheFilePattern =
  /^[a-f0-9]{32}-\d+-\d+\.jsonl(?:\.\d+\.[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\.tmp)?$/;
// A copy OpenClaw was writing when its process died stays as
// <name>.jsonl.<pid>.<uuid>.tmp and nothing removes it: OpenClaw's own sweep
// keeps .tmp files for 24 h like the rest. The age floor keeps the prelaunch
// sweep away from a CLI process writing one right now.
const kOrphanTempPattern = /\.jsonl\.\d+\.[0-9a-f-]{36}\.tmp$/;
const kOrphanMinAgeMs = 10 * 60 * 1000;
// An old cache directory is renamed to this before it is removed; one a
// failed removal left behind goes on the next launch.
const kRemovingPattern = /^\.session-archive-read-cache-removing-\d+$/;

const resolveOpenclawTmpRoot = (env = process.env) =>
  String(env.ALPHACLAW_OPENCLAW_TMP_ROOT || "").trim() || kDefaultTmpRoot;

const resolveOpenclawVersion = ({ openclawVersion, readOpenclawVersion }) => {
  if (openclawVersion !== undefined) return String(openclawVersion || "").trim();
  try {
    return String(readOpenclawVersion?.() || "").trim();
  } catch {
    return "";
  }
};

const isStreamingArchivePin = (openclawVersion) => {
  const version = String(openclawVersion || "").trim();
  if (!version) return false;
  return compareVersionParts(version, kOpenclawStreamedArchivesFrom) >= 0;
};

const lstatOrNull = (fsImpl, target) => {
  try {
    return fsImpl.lstatSync(target);
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
};

const readlinkOrNull = (fsImpl, target) => {
  try {
    return fsImpl.readlinkSync(target);
  } catch (error) {
    if (error?.code === "ENOENT" || error?.code === "EINVAL") return null;
    throw error;
  }
};

const ownedPrivateDir = (stat, uid) =>
  Boolean(stat?.isDirectory()) &&
  !stat.isSymbolicLink() &&
  (uid === undefined || stat.uid === uid) &&
  (stat.mode & 0o022) === 0;

const ownedNonSymlinkDir = (stat, uid) =>
  Boolean(stat?.isDirectory()) &&
  !stat.isSymbolicLink() &&
  (uid === undefined || stat.uid === uid);

const isSameOwnedDir = (current, expected, uid) =>
  ownedNonSymlinkDir(current, uid) &&
  current.uid === expected.uid &&
  current.dev === expected.dev &&
  current.ino === expected.ino;

const ownedRegularFile = (stat, uid) =>
  Boolean(stat?.isFile()) &&
  !stat.isSymbolicLink() &&
  (uid === undefined || stat.uid === uid);

const fileBytes = (stat) =>
  stat?.blocks ? stat.blocks * 512 : Number(stat?.size) || 0;

const sizeOf = (fsImpl, target) => {
  const stat = fsImpl.lstatSync(target);
  if (!stat.isDirectory()) return stat.blocks * 512;
  let bytes = stat.blocks * 512;
  for (const name of fsImpl.readdirSync(target)) bytes += sizeOf(fsImpl, path.join(target, name));
  return bytes;
};

const removeLeftoverRemovingDirs = ({ fsImpl, tmpRoot, rootStat = null, uid, logger }) => {
  let removed = 0;
  try {
    for (const name of fsImpl.readdirSync(tmpRoot)) {
      if (!kRemovingPattern.test(name)) continue;
      if (rootStat) {
        const currentRoot = lstatOrNull(fsImpl, tmpRoot);
        if (!isSameOwnedDir(currentRoot, rootStat, uid) || !ownedPrivateDir(currentRoot, uid)) {
          break;
        }
      }
      const leftover = path.join(tmpRoot, name);
      const stat = lstatOrNull(fsImpl, leftover);
      if (ownedNonSymlinkDir(stat, uid)) {
        fsImpl.rmSync(leftover, { recursive: true, force: true });
        removed += 1;
      }
    }
  } catch (error) {
    logger.warn?.(
      `[alphaclaw] OpenClaw archive read cache: could not remove an old copy directory in ${tmpRoot}: ${error?.code || error?.message || error}`,
    );
  }
  return removed;
};

const removeOrphanTempFiles = ({ fsImpl, dir, uid, nowMs }) => {
  let removed = 0;
  let freedBytes = 0;
  let names = [];
  try {
    names = fsImpl.readdirSync(dir);
  } catch {
    return { removed, freedBytes };
  }
  for (const name of names) {
    if (!kOrphanTempPattern.test(name)) continue;
    const file = path.join(dir, name);
    try {
      const stat = fsImpl.lstatSync(file);
      if (!stat.isFile() || (uid !== undefined && stat.uid !== uid) || nowMs - stat.mtimeMs < kOrphanMinAgeMs) continue;
      fsImpl.unlinkSync(file);
      removed += 1;
      freedBytes += stat.blocks * 512;
    } catch {}
  }
  return { removed, freedBytes };
};

const retireOpenclawArchiveReadCache = ({ tmpRoot, targetDir, fsImpl, uid, logger }) => {
  const link = path.join(tmpRoot, kCacheDirName);
  let linkRemoved = false;
  let removingDirsRemoved = 0;
  let filesRemoved = 0;
  let freedBytes = 0;
  let dirRemoved = false;
  let aborted = false;
  let firstError = null;

  try {
    const rootStat = lstatOrNull(fsImpl, tmpRoot);
    if (ownedPrivateDir(rootStat, uid)) {
      removingDirsRemoved = removeLeftoverRemovingDirs({ fsImpl, tmpRoot, rootStat, uid, logger });
      const linkStat = lstatOrNull(fsImpl, link);
      if (linkStat?.isSymbolicLink() && readlinkOrNull(fsImpl, link) === targetDir) {
        const currentRoot = lstatOrNull(fsImpl, tmpRoot);
        if (isSameOwnedDir(currentRoot, rootStat, uid) && ownedPrivateDir(currentRoot, uid)) {
          const currentLink = lstatOrNull(fsImpl, link);
          if (currentLink?.isSymbolicLink() && readlinkOrNull(fsImpl, link) === targetDir) {
            try {
              fsImpl.unlinkSync(link);
              linkRemoved = true;
            } catch (error) {
              if (error?.code !== "ENOENT") throw error;
            }
          }
        }
      }
    }
  } catch (error) {
    firstError = error?.code || String(error?.message || error);
    logger.warn?.(`[alphaclaw] OpenClaw archive read cache: could not retire ${link}: ${firstError}`);
  }

  try {
    const targetStat = lstatOrNull(fsImpl, targetDir);
    if (ownedNonSymlinkDir(targetStat, uid)) {
      const assertTargetCurrent = () => {
        const current = lstatOrNull(fsImpl, targetDir);
        if (!isSameOwnedDir(current, targetStat, uid)) {
          const err = new Error(`Archive read-cache directory changed during cleanup: ${targetDir}`);
          err.code = "CACHE_DIR_CHANGED";
          throw err;
        }
      };
      const names = fsImpl.readdirSync(targetDir);
      for (const name of names) {
        if (!kLegacyCacheFilePattern.test(name)) continue;
        const file = path.join(targetDir, name);
        assertTargetCurrent();
        const entryStat = lstatOrNull(fsImpl, file);
        if (!ownedRegularFile(entryStat, uid)) continue;
        assertTargetCurrent();
        try {
          fsImpl.unlinkSync(file);
          filesRemoved += 1;
          freedBytes += fileBytes(entryStat);
        } catch (error) {
          if (error?.code === "ENOENT") continue;
          const code = error?.code || String(error?.message || error);
          if (!firstError) firstError = code;
          logger.warn?.(
            `[alphaclaw] OpenClaw archive read cache: could not remove legacy copy ${name} in ${targetDir}: ${code}`,
          );
        }
      }
      assertTargetCurrent();
      if (fsImpl.readdirSync(targetDir).length === 0) {
        assertTargetCurrent();
        try {
          fsImpl.rmdirSync(targetDir);
          dirRemoved = true;
        } catch (error) {
          if (error?.code !== "ENOENT" && error?.code !== "ENOTEMPTY" && error?.code !== "EEXIST") {
            const code = error?.code || String(error?.message || error);
            if (!firstError) firstError = code;
            logger.warn?.(
              `[alphaclaw] OpenClaw archive read cache: could not remove empty directory ${targetDir}: ${code}`,
            );
          }
        }
      }
    }
  } catch (error) {
    if (error?.code === "CACHE_DIR_CHANGED") {
      aborted = true;
      logger.warn?.(
        `[alphaclaw] OpenClaw archive read cache cleanup aborted: ${targetDir} changed during cleanup`,
      );
    } else {
      const code = error?.code || String(error?.message || error);
      if (!firstError) firstError = code;
      logger.warn?.(`[alphaclaw] OpenClaw archive read cache: could not clean ${targetDir}: ${code}`);
    }
  }

  const changed = linkRemoved || removingDirsRemoved > 0 || filesRemoved > 0 || dirRemoved;
  if (changed) {
    const summary = [];
    if (linkRemoved) summary.push(`removed symlink ${link}`);
    if (removingDirsRemoved > 0) summary.push(`removed ${removingDirsRemoved} leftover copy dir(s)`);
    if (filesRemoved > 0) {
      summary.push(
        `removed ${filesRemoved} legacy cache file(s) (${Math.round(freedBytes / 1024 / 1024)} MB freed)`,
      );
    }
    if (dirRemoved) summary.push(`removed empty ${targetDir}`);
    logger.log?.(`[alphaclaw] Retired OpenClaw archive read cache: ${summary.join(", ")}`);
  }

  if (aborted) {
    return {
      status: "aborted",
      reason: "target_dir_changed",
      changed,
      linkRemoved,
      removingDirsRemoved,
      filesRemoved,
      freedBytes,
      dirRemoved,
    };
  }
  if (firstError) {
    return {
      status: "failed",
      error: firstError,
      changed,
      linkRemoved,
      removingDirsRemoved,
      filesRemoved,
      freedBytes,
      dirRemoved,
    };
  }
  return {
    status: "retired",
    changed,
    linkRemoved,
    removingDirsRemoved,
    filesRemoved,
    freedBytes,
    dirRemoved,
  };
};

// Returns { status, ... } and logs one line whenever it changed something or
// could not; a launch never fails because of it.
const relocateOpenclawArchiveReadCache = ({
  env = process.env,
  tmpRoot = resolveOpenclawTmpRoot(env),
  targetDir = kOpenclawArchiveReadCacheDir,
  fsImpl = fs,
  uid = process.getuid?.(),
  nowMs = Date.now(),
  platform = process.platform,
  logger = console,
  openclawVersion = undefined,
  readOpenclawVersion = readInstalledOpenclawVersion,
} = {}) => {
  if (platform === "win32") return { status: "skipped", reason: "windows" };
  const resolvedVersion = resolveOpenclawVersion({ openclawVersion, readOpenclawVersion });
  if (isStreamingArchivePin(resolvedVersion)) {
    return retireOpenclawArchiveReadCache({ tmpRoot, targetDir, fsImpl, uid, logger });
  }
  const link = path.join(tmpRoot, kCacheDirName);
  try {
    let rootStat = lstatOrNull(fsImpl, tmpRoot);
    if (!rootStat) {
      fsImpl.mkdirSync(tmpRoot, { mode: 0o700 });
      rootStat = fsImpl.lstatSync(tmpRoot);
    }
    if (!ownedPrivateDir(rootStat, uid)) {
      return { status: "skipped", reason: "tmp_root_not_private" };
    }
    removeLeftoverRemovingDirs({ fsImpl, tmpRoot, uid, logger });
    fsImpl.mkdirSync(targetDir, { recursive: true, mode: 0o700 });
    const targetStat = fsImpl.lstatSync(targetDir);
    if (!ownedNonSymlinkDir(targetStat, uid)) {
      logger.warn?.(`[alphaclaw] OpenClaw archive read cache stays in ${link}: ${targetDir} is not a directory this user owns`);
      return { status: "skipped", reason: "target_not_private" };
    }
    if ((targetStat.mode & 0o777) !== 0o700) fsImpl.chmodSync(targetDir, 0o700);
    const orphans = removeOrphanTempFiles({ fsImpl, dir: targetDir, uid, nowMs });
    if (orphans.removed) {
      logger.log?.(`[alphaclaw] OpenClaw archive read cache: removed ${orphans.removed} unfinished copy file(s), ${Math.round(orphans.freedBytes / 1024 / 1024)} MB freed`);
    }
    const linkStat = lstatOrNull(fsImpl, link);
    if (linkStat?.isSymbolicLink() && fsImpl.readlinkSync(link) === targetDir) {
      return { status: "linked", changed: false, orphansRemoved: orphans.removed };
    }
    let clearedBytes = 0;
    let replacedLink = null;
    if (linkStat?.isSymbolicLink()) {
      replacedLink = fsImpl.readlinkSync(link);
      fsImpl.unlinkSync(link);
    } else if (linkStat?.isDirectory()) {
      const aside = path.join(tmpRoot, `.${kCacheDirName}-removing-${nowMs}`);
      fsImpl.renameSync(link, aside);
      try { clearedBytes = sizeOf(fsImpl, aside); } catch {}
      try {
        fsImpl.rmSync(aside, { recursive: true, force: true });
      } catch {
        clearedBytes = 0;
      }
    } else if (linkStat) {
      logger.warn?.(`[alphaclaw] OpenClaw archive read cache stays where it is: ${link} is not a directory or a symlink`);
      return { status: "skipped", reason: "unexpected_entry" };
    }
    fsImpl.symlinkSync(targetDir, link, "dir");
    const detail = replacedLink
      ? ` (it pointed at ${replacedLink})`
      : clearedBytes
        ? ` (removed ${Math.round(clearedBytes / 1024 / 1024)} MB of copies from ${link})`
        : "";
    logger.log?.(`[alphaclaw] OpenClaw archive read cache now on the data volume: ${link} -> ${targetDir}${detail}`);
    return { status: "linked", changed: true, clearedBytes, replacedLink, orphansRemoved: orphans.removed };
  } catch (error) {
    logger.warn?.(`[alphaclaw] OpenClaw archive read cache could not be moved off ${tmpRoot}: ${error?.code || error?.message || error}`);
    return { status: "failed", error: error?.code || String(error?.message || error) };
  }
};

module.exports = {
  relocateOpenclawArchiveReadCache,
  resolveOpenclawTmpRoot,
  isStreamingArchivePin,
  kOpenclawArchiveReadCacheName: kCacheDirName,
  kOpenclawStreamedArchivesFrom,
  kLegacyCacheFilePattern,
};
