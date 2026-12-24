// Is there room for a full `openclaw doctor --lint`?
//
// A full lint copies OpenClaw's databases into its cache before it reads them.
// Measured on OpenClaw 2026.12.4 with a 1.08 GB agent database: three copies of
// it with the gateway stopped, one with it running, one on disk at a time. A
// copy can be held while the next database is copied, so the need is every
// database once, the largest once more, and the free space below which
// AlphaClaw reports the disk as low: a lint must not cause that alert, and a
// backup that starts beside it needs room too. A lint refused here costs one
// scan's OpenClaw findings; a full disk stops the gateway's own writes.
//
// Unmeasurable state or free space never refuses (the behavior before this).
const fs = require("fs");
const path = require("path");
const { computeThresholds } = require("../disk-space/monitor");
const { measureDatabaseFamilies } = require("../openclaw-capture-preflight");
const { resolveSnapshotRoots } = require("../openclaw-snapshot-sweep");

const statfsNearest = (target, statfs) => {
  let current = target;
  for (;;) {
    try {
      return statfs(current);
    } catch (error) {
      const parent = path.dirname(current);
      if (error?.code !== "ENOENT" || parent === current) throw error;
      current = parent;
    }
  }
};

const createLintDiskCheck = ({ listStateDbFiles, fsModule = fs, statfs = fs.statfsSync, logger = console }) => (env) => {
  try {
    const sizes = measureDatabaseFamilies(listStateDbFiles() || [], fsModule).map((family) => family.bytes);
    const stateBytes = sizes.reduce((sum, bytes) => sum + bytes, 0);
    const stats = statfsNearest(resolveSnapshotRoots(env)[0], statfs);
    const freeBytes = Number(stats.bavail) * Number(stats.bsize);
    const neededBytes = stateBytes + Math.max(0, ...sizes) + computeThresholds(Number(stats.blocks) * Number(stats.bsize)).lowBytes;
    if (stateBytes === 0 || !Number.isFinite(freeBytes) || !Number.isFinite(neededBytes)) return { ok: true };
    return { ok: freeBytes >= neededBytes, freeBytes, neededBytes, stateBytes };
  } catch (error) {
    logger.warn?.(`[alphaclaw] could not measure the free space for a full doctor --lint: ${error.message}`);
    return { ok: true };
  }
};

module.exports = { createLintDiskCheck };
