const fs = require("fs");
const os = require("os");
const path = require("path");
const { createLintDiskCheck } = require("../../lib/server/doctor/lint-disk-check");

const kGiB = 1024 ** 3;

describe("doctor lint disk check", () => {
  let base;
  let logger;
  const database = (name, bytes) => {
    const file = path.join(base, name);
    fs.writeFileSync(file, "");
    fs.truncateSync(file, bytes);
    return file;
  };
  const check = ({ files, freeGiB, sizeGiB = 500, env = { HOME: base }, statfs = null }) =>
    createLintDiskCheck({
      listStateDbFiles: () => files,
      statfs: statfs || (() => ({ bsize: 4096, blocks: (sizeGiB * kGiB) / 4096, bavail: (freeGiB * kGiB) / 4096 })),
      logger,
    })(env);

  beforeEach(() => {
    base = fs.mkdtempSync(path.join(os.tmpdir(), "lint-disk-check-"));
    logger = { warn: vi.fn() };
  });
  afterEach(() => {
    fs.rmSync(base, { recursive: true, force: true });
  });

  it("needs every database once, the largest once more, and the low-disk threshold", () => {
    const files = [database("agent.sqlite", 8 * kGiB), database("state.sqlite", kGiB)];
    const needGiB = 8 + 1 + 8 + 20;
    expect(check({ files, freeGiB: needGiB })).toEqual({
      ok: true, freeBytes: needGiB * kGiB, neededBytes: needGiB * kGiB, stateBytes: 9 * kGiB,
    });
    expect(check({ files, freeGiB: needGiB - 1 })).toMatchObject({ ok: false });
  });

  it("scales the reserve down on a small disk", () => {
    const files = [database("agent.sqlite", kGiB)];
    expect(check({ files, freeGiB: 3, sizeGiB: 10 })).toMatchObject({ ok: true, neededBytes: 3 * kGiB });
    expect(check({ files, freeGiB: 2, sizeGiB: 10 })).toMatchObject({ ok: false });
  });

  it("measures the disk that holds OpenClaw's cache, at the nearest folder that exists", () => {
    const cache = path.join(base, "cache");
    const seen = [];
    const statfs = (target) => {
      seen.push(target);
      if (target !== base) throw Object.assign(new Error("no such file"), { code: "ENOENT" });
      return { bsize: 4096, blocks: 1e9, bavail: 1e9 };
    };
    expect(check({ files: [database("agent.sqlite", kGiB)], env: { HOME: "/nowhere", XDG_CACHE_HOME: cache }, statfs }).ok).toBe(true);
    expect(seen).toEqual([path.join(cache, "openclaw"), cache, base]);
  });

  it("never refuses what it cannot measure", () => {
    const files = [database("agent.sqlite", kGiB)];
    expect(check({ files: [], freeGiB: 0 })).toEqual({ ok: true });
    expect(check({ files, statfs: () => { throw Object.assign(new Error("denied"), { code: "EACCES" }); } })).toEqual({ ok: true });
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });
});
