const path = require("node:path");
const { createWorkerJobs } = require("../utils/worker-jobs");

const getSafeStat = ({ fsImpl, targetPath }) => {
  try {
    if (typeof fsImpl.lstatSync === "function") {
      return fsImpl.lstatSync(targetPath);
    }
    if (typeof fsImpl.statSync === "function") {
      return fsImpl.statSync(targetPath);
    }
  } catch {}
  return null;
};

const calculatePathSizeBytes = ({ fsImpl, targetPath }) => {
  const stat = getSafeStat({ fsImpl, targetPath });
  if (!stat) return 0;
  if (typeof stat.isSymbolicLink === "function" && stat.isSymbolicLink())
    return 0;
  if (typeof stat.isFile === "function" && stat.isFile()) {
    return Number(stat.size || 0);
  }
  if (!(typeof stat.isDirectory === "function" && stat.isDirectory())) {
    return 0;
  }
  let entries = [];
  try {
    entries = fsImpl.readdirSync(targetPath) || [];
  } catch {
    return 0;
  }
  return entries.reduce(
    (total, entry) =>
      total +
      calculatePathSizeBytes({
        fsImpl,
        targetPath: path.join(targetPath, String(entry || "")),
      }),
    0,
  );
};

// The walk visits every file under the path, which is minutes of disk reads on
// a large cold workspace, so it runs in a worker thread and its result is kept
// for a while.
const kPathSizeTtlMs = 10 * 60 * 1000;
const kMaxCachedPaths = 200;

const createPathSizeReader = ({
  jobs = createWorkerJobs({ script: path.join(__dirname, "path-size-worker.js") }),
  ttlMs = kPathSizeTtlMs,
  now = Date.now,
} = {}) => {
  const cache = new Map();
  return async ({ targetPath }) => {
    const cached = cache.get(targetPath);
    if (cached && now() - cached.at < ttlMs) return cached.sizeBytes;
    const sizeBytes = await jobs.run(targetPath, { targetPath });
    cache.delete(targetPath);
    cache.set(targetPath, { sizeBytes, at: now() });
    if (cache.size > kMaxCachedPaths) cache.delete(cache.keys().next().value);
    return sizeBytes;
  };
};

module.exports = { getSafeStat, calculatePathSizeBytes, createPathSizeReader };
