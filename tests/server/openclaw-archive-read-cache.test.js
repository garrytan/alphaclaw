const fs = require("fs");
const os = require("os");
const path = require("path");

const {
  relocateOpenclawArchiveReadCache,
  resolveOpenclawTmpRoot,
  isStreamingArchivePin,
  kOpenclawStreamedArchivesFrom,
} = require("../../lib/server/openclaw-archive-read-cache");

const kNowMs = Date.parse("2026-11-09T09:00:00Z");

const makeRoots = () => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "archive-read-cache-")));
  return {
    base,
    tmpRoot: path.join(base, "tmp", "openclaw"),
    targetDir: path.join(base, "data", "tmp", "openclaw-archive-read-cache"),
  };
};

const logger = () => ({ log: vi.fn(), warn: vi.fn() });
const lines = (log) => [...log.log.mock.calls, ...log.warn.mock.calls].map((call) => call[0]);
const run = (roots, extra = {}) =>
  relocateOpenclawArchiveReadCache({
    tmpRoot: roots.tmpRoot,
    targetDir: roots.targetDir,
    nowMs: kNowMs,
    openclawVersion: "2026.11.6",
    ...extra,
  });

describe("relocateOpenclawArchiveReadCache", () => {
  it("creates a private OpenClaw temp root and links the read cache to the data volume", () => {
    const roots = makeRoots();
    fs.mkdirSync(path.dirname(roots.tmpRoot), { recursive: true });
    const log = logger();
    const result = run(roots, { logger: log });
    expect(result).toMatchObject({ status: "linked", changed: true });
    const link = path.join(roots.tmpRoot, "session-archive-read-cache");
    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
    expect(fs.readlinkSync(link)).toBe(roots.targetDir);
    expect(fs.statSync(roots.tmpRoot).mode & 0o777).toBe(0o700);
    expect(fs.statSync(roots.targetDir).mode & 0o777).toBe(0o700);
    expect(lines(log)).toEqual([`[alphaclaw] OpenClaw archive read cache now on the data volume: ${link} -> ${roots.targetDir}`]);
    fs.writeFileSync(path.join(link, "copy.jsonl"), "x");
    expect(fs.existsSync(path.join(roots.targetDir, "copy.jsonl"))).toBe(true);
  });

  it("does nothing and logs nothing when the link is already in place", () => {
    const roots = makeRoots();
    fs.mkdirSync(path.dirname(roots.tmpRoot), { recursive: true });
    run(roots, { logger: logger() });
    const log = logger();
    expect(run(roots, { logger: log })).toMatchObject({ status: "linked", changed: false });
    expect(lines(log)).toEqual([]);
  });

  it("removes a real cache directory left in /tmp and says how much it freed", () => {
    const roots = makeRoots();
    const cache = path.join(roots.tmpRoot, "session-archive-read-cache");
    fs.mkdirSync(cache, { recursive: true, mode: 0o700 });
    fs.chmodSync(roots.tmpRoot, 0o700);
    fs.writeFileSync(path.join(cache, `${"a".repeat(32)}-100-1.jsonl`), Buffer.alloc(3 * 1024 * 1024, 1));
    const log = logger();
    const result = run(roots, { logger: log });
    expect(result.status).toBe("linked");
    expect(result.clearedBytes).toBeGreaterThanOrEqual(3 * 1024 * 1024);
    expect(fs.lstatSync(cache).isSymbolicLink()).toBe(true);
    expect(fs.readdirSync(roots.tmpRoot)).toEqual(["session-archive-read-cache"]);
    expect(lines(log)[0]).toMatch(/removed 3 MB of copies from/);
  });

  it("removes an old cache directory a failed removal left behind on an earlier launch", () => {
    const roots = makeRoots();
    const leftover = path.join(roots.tmpRoot, ".session-archive-read-cache-removing-1731142200000");
    fs.mkdirSync(leftover, { recursive: true });
    fs.chmodSync(roots.tmpRoot, 0o700);
    fs.writeFileSync(path.join(leftover, "copy.jsonl"), "x");
    fs.mkdirSync(path.join(roots.tmpRoot, "keep-me"));
    expect(run(roots, { logger: logger() }).status).toBe("linked");
    expect(fs.readdirSync(roots.tmpRoot).sort()).toEqual(["keep-me", "session-archive-read-cache"]);
  });

  it("still links the cache when an old copy directory cannot be removed, with one warning", () => {
    const roots = makeRoots();
    const leftover = path.join(roots.tmpRoot, ".session-archive-read-cache-removing-1731142200000");
    fs.mkdirSync(leftover, { recursive: true });
    fs.chmodSync(roots.tmpRoot, 0o700);
    const log = logger();
    const fsImpl = {
      ...fs,
      rmSync: (target, options) => {
        if (target === leftover) throw Object.assign(new Error("denied"), { code: "EACCES" });
        return fs.rmSync(target, options);
      },
    };
    expect(run(roots, { logger: log, fsImpl })).toMatchObject({ status: "linked", changed: true });
    expect(fs.readlinkSync(path.join(roots.tmpRoot, "session-archive-read-cache"))).toBe(roots.targetDir);
    expect(log.warn.mock.calls.map((call) => call[0])).toEqual([
      `[alphaclaw] OpenClaw archive read cache: could not remove an old copy directory in ${roots.tmpRoot}: EACCES`,
    ]);
  });

  it("still links the cache when the old cache directory it set aside cannot be removed, and claims nothing freed", () => {
    const roots = makeRoots();
    const cache = path.join(roots.tmpRoot, "session-archive-read-cache");
    fs.mkdirSync(cache, { recursive: true, mode: 0o700 });
    fs.chmodSync(roots.tmpRoot, 0o700);
    fs.writeFileSync(path.join(cache, "copy.jsonl"), Buffer.alloc(1024 * 1024, 1));
    const fsImpl = { ...fs, rmSync: () => { throw Object.assign(new Error("denied"), { code: "EACCES" }); } };
    const log = logger();
    expect(run(roots, { logger: log, fsImpl })).toMatchObject({ status: "linked", changed: true, clearedBytes: 0 });
    expect(fs.lstatSync(cache).isSymbolicLink()).toBe(true);
    expect(lines(log)).toEqual([`[alphaclaw] OpenClaw archive read cache now on the data volume: ${cache} -> ${roots.targetDir}`]);
  });

  it("never deletes anything outside its own cache directories, through symlinks or a link to the data volume itself", () => {
    const roots = makeRoots();
    fs.mkdirSync(roots.tmpRoot, { recursive: true, mode: 0o700 });
    const outside = path.join(roots.base, "data", "keep");
    fs.mkdirSync(outside, { recursive: true });
    const sentinels = ["a.txt", "b.jsonl"].map((name) => path.join(outside, name));
    for (const file of sentinels) fs.writeFileSync(file, "keep");
    const tmpName = `${"d".repeat(32)}-1-1.jsonl.4242.0d5a1f3c-9a1b-4c2d-8e3f-1234567890ab.tmp`;
    const tmpTarget = path.join(outside, tmpName);
    fs.writeFileSync(tmpTarget, "keep");
    const oldAt = new Date(kNowMs - 60 * 60_000);
    fs.utimesSync(tmpTarget, oldAt, oldAt);
    fs.mkdirSync(roots.targetDir, { recursive: true, mode: 0o700 });
    fs.symlinkSync(tmpTarget, path.join(roots.targetDir, tmpName.replace("4242", "4243")));
    fs.symlinkSync(outside, path.join(roots.tmpRoot, ".session-archive-read-cache-removing-1731142200000"));
    fs.symlinkSync(path.join(roots.base, "data"), path.join(roots.tmpRoot, "session-archive-read-cache"));
    fs.symlinkSync(path.join(roots.base, "missing"), path.join(roots.tmpRoot, ".session-archive-read-cache-removing-1731142200001"));
    expect(run(roots, { logger: logger() })).toMatchObject({ status: "linked", changed: true, replacedLink: path.join(roots.base, "data"), orphansRemoved: 0 });
    for (const file of [...sentinels, tmpTarget]) expect(fs.readFileSync(file, "utf8")).toBe("keep");
    expect(fs.readdirSync(outside).sort()).toEqual(["a.txt", "b.jsonl", tmpName].sort());
  });

  it("re-points a hand-made link to another directory and names the old target", () => {
    const roots = makeRoots();
    fs.mkdirSync(roots.tmpRoot, { recursive: true, mode: 0o700 });
    const manual = path.join(roots.base, "data", "tmp", "manual-cache");
    fs.mkdirSync(manual, { recursive: true });
    fs.symlinkSync(manual, path.join(roots.tmpRoot, "session-archive-read-cache"));
    const log = logger();
    expect(run(roots, { logger: log })).toMatchObject({ status: "linked", replacedLink: manual });
    expect(fs.readlinkSync(path.join(roots.tmpRoot, "session-archive-read-cache"))).toBe(roots.targetDir);
    expect(fs.existsSync(manual)).toBe(true);
    expect(lines(log)[0]).toContain(`(it pointed at ${manual})`);
  });

  it("removes only unfinished copies older than ten minutes from the data-volume cache", () => {
    const roots = makeRoots();
    fs.mkdirSync(path.dirname(roots.tmpRoot), { recursive: true });
    fs.mkdirSync(roots.targetDir, { recursive: true, mode: 0o700 });
    const name = `${"b".repeat(32)}-100-1.jsonl`;
    const old = path.join(roots.targetDir, `${name}.4242.0d5a1f3c-9a1b-4c2d-8e3f-1234567890ab.tmp`);
    const young = path.join(roots.targetDir, `${name}.4243.1d5a1f3c-9a1b-4c2d-8e3f-1234567890ab.tmp`);
    const finished = path.join(roots.targetDir, name);
    for (const file of [old, young, finished]) fs.writeFileSync(file, "x");
    const oldAt = new Date(kNowMs - 11 * 60_000);
    fs.utimesSync(old, oldAt, oldAt);
    fs.utimesSync(finished, oldAt, oldAt);
    const youngAt = new Date(kNowMs - 60_000);
    fs.utimesSync(young, youngAt, youngAt);
    const log = logger();
    expect(run(roots, { logger: log })).toMatchObject({ status: "linked", orphansRemoved: 1 });
    expect(fs.existsSync(old)).toBe(false);
    expect(fs.existsSync(young)).toBe(true);
    expect(fs.existsSync(finished)).toBe(true);
    expect(lines(log)[0]).toMatch(/removed 1 unfinished copy file/);
  });

  it("leaves a temp root it does not own privately alone, so OpenClaw's own fallback applies", () => {
    const roots = makeRoots();
    fs.mkdirSync(roots.tmpRoot, { recursive: true });
    fs.chmodSync(roots.tmpRoot, 0o777);
    expect(run(roots, { logger: logger() })).toEqual({ status: "skipped", reason: "tmp_root_not_private" });
    expect(fs.existsSync(path.join(roots.tmpRoot, "session-archive-read-cache"))).toBe(false);
    const other = makeRoots();
    fs.mkdirSync(other.tmpRoot, { recursive: true, mode: 0o700 });
    expect(run(other, { logger: logger(), uid: process.getuid() + 1 })).toEqual({ status: "skipped", reason: "tmp_root_not_private" });
  });

  it("never throws: a failure is one warning and the launch goes on", () => {
    const roots = makeRoots();
    fs.mkdirSync(path.dirname(roots.tmpRoot), { recursive: true });
    const log = logger();
    const fsImpl = { ...fs, symlinkSync: () => { throw Object.assign(new Error("nope"), { code: "EPERM" }); } };
    expect(run(roots, { logger: log, fsImpl })).toEqual({ status: "failed", error: "EPERM" });
    expect(lines(log)).toEqual([`[alphaclaw] OpenClaw archive read cache could not be moved off ${roots.tmpRoot}: EPERM`]);
  });

  it("resolves /tmp/openclaw unless the test seam names another root", () => {
    expect(resolveOpenclawTmpRoot({})).toBe("/tmp/openclaw");
    expect(resolveOpenclawTmpRoot({ ALPHACLAW_OPENCLAW_TMP_ROOT: "/x/openclaw" })).toBe("/x/openclaw");
  });
});

describe("relocateOpenclawArchiveReadCache on streaming OpenClaw pins (>= 2026.11.10)", () => {
  const runStreaming = (roots, extra = {}) =>
    relocateOpenclawArchiveReadCache({
      tmpRoot: roots.tmpRoot,
      targetDir: roots.targetDir,
      nowMs: kNowMs,
      openclawVersion: "2026.12.4",
      ...extra,
    });

  it("classifies OpenClaw versions around kOpenclawStreamedArchivesFrom accurately", () => {
    expect(kOpenclawStreamedArchivesFrom).toBe("2026.11.10");
    expect(isStreamingArchivePin("2026.11.6")).toBe(false);
    expect(isStreamingArchivePin("2026.11.9")).toBe(false);
    expect(isStreamingArchivePin("2026.11.10-beta.1")).toBe(false);
    expect(isStreamingArchivePin("")).toBe(false);
    expect(isStreamingArchivePin(null)).toBe(false);
    expect(isStreamingArchivePin("not-a-version")).toBe(false);
    expect(isStreamingArchivePin("2027deadbeef")).toBe(false);
    expect(isStreamingArchivePin("999999")).toBe(false);
    expect(isStreamingArchivePin("2026.12.bogus")).toBe(false);
    expect(isStreamingArchivePin("2026.11.10")).toBe(true);
    expect(isStreamingArchivePin("2026.11.10-1")).toBe(true);
    expect(isStreamingArchivePin("v2026.11.10")).toBe(true);
    expect(isStreamingArchivePin("2026.12.4")).toBe(true);
  });

  it("is a silent no-op on steady state and never creates tmpRoot, targetDir, or the symlink", () => {
    const roots = makeRoots();
    const log = logger();
    const result = runStreaming(roots, { openclawVersion: "2026.11.10", logger: log });
    expect(result).toEqual({
      status: "retired",
      changed: false,
      linkRemoved: false,
      removingDirsRemoved: 0,
      filesRemoved: 0,
      freedBytes: 0,
      dirRemoved: false,
    });
    expect(fs.existsSync(roots.tmpRoot)).toBe(false);
    expect(fs.existsSync(roots.targetDir)).toBe(false);
    expect(lines(log)).toEqual([]);
  });

  it("unlinks only the expected symlink and cleans leftover removing dirs in tmpRoot", () => {
    const roots = makeRoots();
    fs.mkdirSync(roots.tmpRoot, { recursive: true, mode: 0o700 });
    fs.chmodSync(roots.tmpRoot, 0o700);
    const link = path.join(roots.tmpRoot, "session-archive-read-cache");
    fs.symlinkSync(roots.targetDir, link, "dir");
    const leftover = path.join(roots.tmpRoot, ".session-archive-read-cache-removing-1731142200000");
    fs.mkdirSync(leftover, { recursive: true });
    fs.writeFileSync(path.join(leftover, "old.jsonl"), "x");
    const outside = path.join(roots.base, "outside-keep");
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(outside, "sentinel.txt"), "keep");
    fs.symlinkSync(outside, path.join(roots.tmpRoot, ".session-archive-read-cache-removing-1731142200001"));
    fs.mkdirSync(path.join(roots.tmpRoot, "keep-me"));

    const log = logger();
    const result = runStreaming(roots, { logger: log });
    expect(result).toEqual({
      status: "retired",
      changed: true,
      linkRemoved: true,
      removingDirsRemoved: 1,
      filesRemoved: 0,
      freedBytes: 0,
      dirRemoved: false,
    });
    expect(fs.existsSync(link)).toBe(false);
    expect(fs.existsSync(leftover)).toBe(false);
    expect(fs.existsSync(path.join(roots.tmpRoot, "keep-me"))).toBe(true);
    expect(fs.readFileSync(path.join(outside, "sentinel.txt"), "utf8")).toBe("keep");
    expect(log.log.mock.calls.map((c) => c[0])).toEqual([
      `[alphaclaw] Retired OpenClaw archive read cache: removed symlink ${link}, removed 1 leftover copy dir(s)`,
    ]);
    expect(log.warn).not.toHaveBeenCalled();

    const log2 = logger();
    expect(runStreaming(roots, { logger: log2 })).toMatchObject({ status: "retired", changed: false });
    expect(lines(log2)).toEqual([]);
  });

  it("never touches a real directory or a foreign symlink at session-archive-read-cache", () => {
    const rootsReal = makeRoots();
    const realDir = path.join(rootsReal.tmpRoot, "session-archive-read-cache");
    fs.mkdirSync(realDir, { recursive: true, mode: 0o700 });
    fs.chmodSync(rootsReal.tmpRoot, 0o700);
    const realFile = path.join(realDir, `${"a".repeat(32)}-100-1.jsonl`);
    fs.writeFileSync(realFile, "stay");
    const logReal = logger();
    expect(runStreaming(rootsReal, { logger: logReal })).toMatchObject({
      status: "retired",
      changed: false,
      linkRemoved: false,
    });
    expect(fs.lstatSync(realDir).isDirectory()).toBe(true);
    expect(fs.readFileSync(realFile, "utf8")).toBe("stay");
    expect(lines(logReal)).toEqual([]);

    const rootsForeign = makeRoots();
    fs.mkdirSync(rootsForeign.tmpRoot, { recursive: true, mode: 0o700 });
    fs.chmodSync(rootsForeign.tmpRoot, 0o700);
    const foreignTarget = path.join(rootsForeign.base, "custom-cache");
    fs.mkdirSync(foreignTarget, { recursive: true });
    const foreignLink = path.join(rootsForeign.tmpRoot, "session-archive-read-cache");
    fs.symlinkSync(foreignTarget, foreignLink, "dir");
    const logForeign = logger();
    expect(runStreaming(rootsForeign, { logger: logForeign })).toMatchObject({
      status: "retired",
      changed: false,
      linkRemoved: false,
    });
    expect(fs.lstatSync(foreignLink).isSymbolicLink()).toBe(true);
    expect(fs.readlinkSync(foreignLink)).toBe(foreignTarget);
    expect(lines(logForeign)).toEqual([]);
  });

  it("ignores an unsafe tmpRoot while still cleaning recognized legacy copies in an owned targetDir", () => {
    const roots = makeRoots();
    fs.mkdirSync(roots.tmpRoot, { recursive: true });
    fs.chmodSync(roots.tmpRoot, 0o777);
    const link = path.join(roots.tmpRoot, "session-archive-read-cache");
    fs.symlinkSync(roots.targetDir, link, "dir");
    fs.mkdirSync(roots.targetDir, { recursive: true, mode: 0o700 });
    const cacheFile = path.join(roots.targetDir, `${"c".repeat(32)}-42-99.jsonl`);
    fs.writeFileSync(cacheFile, "legacy");

    const log = logger();
    const result = runStreaming(roots, { logger: log });
    expect(result).toMatchObject({
      status: "retired",
      changed: true,
      linkRemoved: false,
      filesRemoved: 1,
      dirRemoved: true,
    });
    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
    expect(fs.existsSync(roots.targetDir)).toBe(false);
  });

  it("removes owned CACHE_FILE .jsonl and .tmp entries, preserves unrelated files/dirs/symlinks, and logs freed MB", () => {
    const roots = makeRoots();
    fs.mkdirSync(roots.tmpRoot, { recursive: true, mode: 0o700 });
    fs.chmodSync(roots.tmpRoot, 0o700);
    fs.mkdirSync(roots.targetDir, { recursive: true, mode: 0o700 });
    const link = path.join(roots.tmpRoot, "session-archive-read-cache");
    fs.symlinkSync(roots.targetDir, link, "dir");

    const finishedName = `${"a".repeat(32)}-1024-1731142200000.jsonl`;
    const tmpName = `${"b".repeat(32)}-2048-1731142200001.jsonl.4242.0d5a1f3c-9a1b-4c2d-8e3f-1234567890ab.tmp`;
    const finishedFile = path.join(roots.targetDir, finishedName);
    const youngTmpFile = path.join(roots.targetDir, tmpName);
    fs.writeFileSync(finishedFile, Buffer.alloc(2 * 1024 * 1024, 1));
    fs.writeFileSync(youngTmpFile, Buffer.alloc(1024 * 1024, 2));
    // Young mtime: streaming pins have no live writers so age does not keep .tmp files.
    const youngAt = new Date(kNowMs - 5_000);
    fs.utimesSync(youngTmpFile, youngAt, youngAt);

    // Unrelated entries that MUST be preserved:
    const unrelatedFile = path.join(roots.targetDir, "notes.txt");
    const nonMatchingJsonl = path.join(roots.targetDir, "short-1-1.jsonl");
    const upperHexJsonl = path.join(roots.targetDir, `${"A".repeat(32)}-1-1.jsonl`);
    const subDir = path.join(roots.targetDir, `${"d".repeat(32)}-1-1.jsonl`);
    fs.writeFileSync(unrelatedFile, "keep");
    fs.writeFileSync(nonMatchingJsonl, "keep");
    fs.writeFileSync(upperHexJsonl, "keep");
    fs.mkdirSync(subDir);

    const outside = path.join(roots.base, "outside");
    fs.mkdirSync(outside, { recursive: true });
    const outsideTarget = path.join(outside, "precious.jsonl");
    fs.writeFileSync(outsideTarget, "do-not-delete");
    const symlinkWithCacheName = path.join(roots.targetDir, `${"e".repeat(32)}-1-1.jsonl`);
    fs.symlinkSync(outsideTarget, symlinkWithCacheName);

    const log = logger();
    const result = runStreaming(roots, { logger: log });
    expect(result.status).toBe("retired");
    expect(result.changed).toBe(true);
    expect(result.linkRemoved).toBe(true);
    expect(result.filesRemoved).toBe(2);
    expect(result.freedBytes).toBeGreaterThanOrEqual(3 * 1024 * 1024);
    expect(result.dirRemoved).toBe(false);

    expect(fs.existsSync(link)).toBe(false);
    expect(fs.existsSync(finishedFile)).toBe(false);
    expect(fs.existsSync(youngTmpFile)).toBe(false);
    expect(fs.readdirSync(roots.targetDir).sort()).toEqual([
      `${"A".repeat(32)}-1-1.jsonl`,
      `${"d".repeat(32)}-1-1.jsonl`,
      `${"e".repeat(32)}-1-1.jsonl`,
      "notes.txt",
      "short-1-1.jsonl",
    ]);
    expect(fs.readFileSync(outsideTarget, "utf8")).toBe("do-not-delete");
    expect(log.log.mock.calls.map((c) => c[0])[0]).toMatch(
      /Retired OpenClaw archive read cache: removed symlink .*, removed 2 legacy cache file\(s\) \(3 MB freed\)/,
    );
    expect(log.warn).not.toHaveBeenCalled();

    // Preserved unrelated entries keep subsequent runs quiet.
    const log2 = logger();
    expect(runStreaming(roots, { logger: log2 })).toMatchObject({ status: "retired", changed: false });
    expect(lines(log2)).toEqual([]);
  });

  it("preserves legacy cache files owned by another user and refuses a symlinked or unowned targetDir", () => {
    const roots = makeRoots();
    fs.mkdirSync(roots.targetDir, { recursive: true, mode: 0o700 });
    const cacheName = `${"f".repeat(32)}-1-1.jsonl`;
    const cacheFile = path.join(roots.targetDir, cacheName);
    fs.writeFileSync(cacheFile, "other-user");
    const realLstat = fs.lstatSync.bind(fs);
    const myUid = process.getuid();
    const fsImpl = {
      ...fs,
      lstatSync: (p) => {
        const st = realLstat(p);
        if (p === cacheFile) {
          return Object.assign(Object.create(Object.getPrototypeOf(st)), st, { uid: myUid + 1 });
        }
        return st;
      },
    };
    const log = logger();
    expect(runStreaming(roots, { fsImpl, uid: myUid, logger: log })).toMatchObject({
      status: "retired",
      changed: false,
      filesRemoved: 0,
      dirRemoved: false,
    });
    expect(fs.existsSync(cacheFile)).toBe(true);

    // Symlinked targetDir is never traversed or removed.
    const rootsLink = makeRoots();
    const realOutside = path.join(rootsLink.base, "outside-dir");
    fs.mkdirSync(realOutside, { recursive: true });
    const outsideCache = path.join(realOutside, cacheName);
    fs.writeFileSync(outsideCache, "keep");
    fs.mkdirSync(path.dirname(rootsLink.targetDir), { recursive: true });
    fs.symlinkSync(realOutside, rootsLink.targetDir, "dir");
    expect(runStreaming(rootsLink, { logger: logger() })).toMatchObject({
      status: "retired",
      changed: false,
      filesRemoved: 0,
      dirRemoved: false,
    });
    expect(fs.existsSync(outsideCache)).toBe(true);
  });

  it("removes targetDir with rmdirSync once all legacy files are cleaned or when already empty", () => {
    const roots = makeRoots();
    fs.mkdirSync(roots.targetDir, { recursive: true, mode: 0o700 });
    const file = path.join(roots.targetDir, `${"1".repeat(32)}-50-100.jsonl`);
    fs.writeFileSync(file, "legacy");
    const log = logger();
    const result = runStreaming(roots, { logger: log });
    expect(result).toMatchObject({
      status: "retired",
      changed: true,
      filesRemoved: 1,
      dirRemoved: true,
    });
    expect(fs.existsSync(roots.targetDir)).toBe(false);
    expect(log.log.mock.calls[0][0]).toContain(`removed empty ${roots.targetDir}`);

    // Already-empty targetDir also gets removed cleanly.
    const emptyRoots = makeRoots();
    fs.mkdirSync(emptyRoots.targetDir, { recursive: true, mode: 0o700 });
    const emptyLog = logger();
    expect(runStreaming(emptyRoots, { logger: emptyLog })).toMatchObject({
      status: "retired",
      changed: true,
      filesRemoved: 0,
      dirRemoved: true,
    });
    expect(fs.existsSync(emptyRoots.targetDir)).toBe(false);
  });

  it("aborts cleanup without unlinking or rmdir when targetDir is swapped mid-sweep (TOCTOU guard)", () => {
    const roots = makeRoots();
    fs.mkdirSync(roots.targetDir, { recursive: true, mode: 0o700 });
    const cacheName = `${"2".repeat(32)}-10-20.jsonl`;
    fs.writeFileSync(path.join(roots.targetDir, cacheName), "original");

    const decoy = path.join(roots.base, "decoy");
    fs.mkdirSync(decoy, { recursive: true });
    const decoyFile = path.join(decoy, cacheName);
    fs.writeFileSync(decoyFile, "must-survive");

    let swapped = false;
    const fsImpl = {
      ...fs,
      readdirSync: (dir) => {
        const entries = fs.readdirSync(dir);
        if (dir === roots.targetDir && !swapped) {
          swapped = true;
          const movedAside = path.join(roots.base, "original-aside");
          fs.renameSync(roots.targetDir, movedAside);
          fs.symlinkSync(decoy, roots.targetDir, "dir");
        }
        return entries;
      },
    };
    const log = logger();
    const result = runStreaming(roots, { fsImpl, logger: log });
    expect(result).toMatchObject({
      status: "aborted",
      reason: "target_dir_changed",
      filesRemoved: 0,
      dirRemoved: false,
    });
    expect(fs.readFileSync(decoyFile, "utf8")).toBe("must-survive");
    expect(fs.lstatSync(roots.targetDir).isSymbolicLink()).toBe(true);
    expect(log.warn.mock.calls[0][0]).toContain("cleanup aborted");
  });

  it("aborts rmdirSync if targetDir inode changes after files are swept", () => {
    const roots = makeRoots();
    fs.mkdirSync(roots.targetDir, { recursive: true, mode: 0o700 });
    const cacheName = `${"3".repeat(32)}-10-20.jsonl`;
    fs.writeFileSync(path.join(roots.targetDir, cacheName), "original");

    let swappedAfterUnlink = false;
    const fsImpl = {
      ...fs,
      unlinkSync: (target) => {
        fs.unlinkSync(target);
        if (!swappedAfterUnlink && target === path.join(roots.targetDir, cacheName)) {
          swappedAfterUnlink = true;
          const replaced = path.join(roots.base, "replaced-dir");
          fs.mkdirSync(replaced, { recursive: true, mode: 0o700 });
          fs.rmdirSync(roots.targetDir);
          fs.renameSync(replaced, roots.targetDir);
        }
      },
    };
    const log = logger();
    const result = runStreaming(roots, { fsImpl, logger: log });
    expect(result).toMatchObject({
      status: "aborted",
      reason: "target_dir_changed",
      changed: true,
      filesRemoved: 1,
      dirRemoved: false,
    });
    expect(fs.existsSync(roots.targetDir)).toBe(true);
    expect(log.warn.mock.calls[0][0]).toContain("cleanup aborted");
  });

  it("falls back to legacy symlink mode when openclawVersion is empty, null, or unreadable", () => {
    for (const versionOpts of [
      { openclawVersion: "" },
      { openclawVersion: null },
      { readOpenclawVersion: () => "" },
      { readOpenclawVersion: () => { throw new Error("unreadable"); } },
    ]) {
      const roots = makeRoots();
      fs.mkdirSync(path.dirname(roots.tmpRoot), { recursive: true });
      const result = relocateOpenclawArchiveReadCache({
        tmpRoot: roots.tmpRoot,
        targetDir: roots.targetDir,
        nowMs: kNowMs,
        logger: logger(),
        ...versionOpts,
      });
      expect(result).toMatchObject({ status: "linked", changed: true });
      const link = path.join(roots.tmpRoot, "session-archive-read-cache");
      expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
      expect(fs.readlinkSync(link)).toBe(roots.targetDir);
    }
  });

  it("uses the installed OpenClaw version by default and retires on pinned 2026.12.4", () => {
    const roots = makeRoots();
    fs.mkdirSync(roots.tmpRoot, { recursive: true, mode: 0o700 });
    fs.chmodSync(roots.tmpRoot, 0o700);
    fs.mkdirSync(roots.targetDir, { recursive: true, mode: 0o700 });
    const link = path.join(roots.tmpRoot, "session-archive-read-cache");
    fs.symlinkSync(roots.targetDir, link, "dir");
    fs.writeFileSync(path.join(roots.targetDir, `${"4".repeat(32)}-1-2.jsonl`), "x");

    const log = logger();
    const result = relocateOpenclawArchiveReadCache({
      tmpRoot: roots.tmpRoot,
      targetDir: roots.targetDir,
      nowMs: kNowMs,
      logger: log,
    });
    expect(result).toMatchObject({
      status: "retired",
      changed: true,
      linkRemoved: true,
      filesRemoved: 1,
      dirRemoved: true,
    });
    expect(fs.existsSync(link)).toBe(false);
    expect(fs.existsSync(roots.targetDir)).toBe(false);
  });

  it("stays fail-soft on permission errors and continues remaining retirement cleanup", () => {
    const roots = makeRoots();
    fs.mkdirSync(roots.tmpRoot, { recursive: true, mode: 0o700 });
    fs.chmodSync(roots.tmpRoot, 0o700);
    fs.mkdirSync(roots.targetDir, { recursive: true, mode: 0o700 });
    const link = path.join(roots.tmpRoot, "session-archive-read-cache");
    fs.symlinkSync(roots.targetDir, link, "dir");
    const cacheFile = path.join(roots.targetDir, `${"5".repeat(32)}-1-2.jsonl`);
    fs.writeFileSync(cacheFile, "x");

    const fsImpl = {
      ...fs,
      unlinkSync: (target) => {
        if (target === link) throw Object.assign(new Error("denied"), { code: "EPERM" });
        return fs.unlinkSync(target);
      },
    };
    const log = logger();
    const result = runStreaming(roots, { fsImpl, logger: log });
    expect(result).toMatchObject({
      status: "failed",
      error: "EPERM",
      changed: true,
      linkRemoved: false,
      filesRemoved: 1,
      dirRemoved: true,
    });
    expect(fs.existsSync(roots.targetDir)).toBe(false);
    expect(log.warn.mock.calls[0][0]).toContain("EPERM");
  });

  it("strips trailing slashes so POSIX lstatSync never dereferences symlinked tmpRoot or targetDir and matches canonical symlinks", () => {
    expect(resolveOpenclawTmpRoot({ ALPHACLAW_OPENCLAW_TMP_ROOT: "/x/openclaw///" })).toBe("/x/openclaw");

    // Trailing slash on a symlinked targetDir must NOT follow the symlink.
    const rootsLink = makeRoots();
    const outside = path.join(rootsLink.base, "outside");
    fs.mkdirSync(outside, { recursive: true, mode: 0o700 });
    const outsideFile = path.join(outside, `${"6".repeat(32)}-1-1.jsonl`);
    fs.writeFileSync(outsideFile, "keep");
    fs.mkdirSync(path.dirname(rootsLink.targetDir), { recursive: true });
    fs.symlinkSync(outside, rootsLink.targetDir, "dir");
    expect(runStreaming(rootsLink, { targetDir: `${rootsLink.targetDir}/`, logger: logger() })).toMatchObject({
      status: "retired",
      changed: false,
      filesRemoved: 0,
      dirRemoved: false,
    });
    expect(fs.readFileSync(outsideFile, "utf8")).toBe("keep");

    // Trailing slash on a symlinked tmpRoot must NOT follow the symlink.
    const rootsTmpLink = makeRoots();
    const realTmp = path.join(rootsTmpLink.base, "real-tmp");
    fs.mkdirSync(realTmp, { recursive: true, mode: 0o700 });
    fs.symlinkSync(rootsTmpLink.targetDir, path.join(realTmp, "session-archive-read-cache"), "dir");
    fs.mkdirSync(path.dirname(rootsTmpLink.tmpRoot), { recursive: true });
    fs.symlinkSync(realTmp, rootsTmpLink.tmpRoot, "dir");
    expect(runStreaming(rootsTmpLink, { tmpRoot: `${rootsTmpLink.tmpRoot}/`, logger: logger() })).toMatchObject({
      status: "retired",
      changed: false,
      linkRemoved: false,
    });
    expect(fs.lstatSync(path.join(realTmp, "session-archive-read-cache")).isSymbolicLink()).toBe(true);

    // Trailing slash on a real targetDir still matches AlphaClaw's normalized symlink target.
    const rootsNorm = makeRoots();
    fs.mkdirSync(rootsNorm.tmpRoot, { recursive: true, mode: 0o700 });
    fs.chmodSync(rootsNorm.tmpRoot, 0o700);
    fs.symlinkSync(rootsNorm.targetDir, path.join(rootsNorm.tmpRoot, "session-archive-read-cache"), "dir");
    expect(runStreaming(rootsNorm, { targetDir: `${rootsNorm.targetDir}/`, logger: logger() })).toMatchObject({
      status: "retired",
      changed: true,
      linkRemoved: true,
    });
    expect(fs.existsSync(path.join(rootsNorm.tmpRoot, "session-archive-read-cache"))).toBe(false);
  });

  it("aborts tmpRoot cleanup with status aborted when tmpRoot changes mid-retirement and handles per-entry leftover rm errors", () => {
    // 1. Mid-retirement tmpRoot identity swap aborts before unlinking link.
    const rootsSwap = makeRoots();
    fs.mkdirSync(rootsSwap.tmpRoot, { recursive: true, mode: 0o700 });
    fs.chmodSync(rootsSwap.tmpRoot, 0o700);
    const leftover = path.join(rootsSwap.tmpRoot, ".session-archive-read-cache-removing-1731142200000");
    fs.mkdirSync(leftover, { recursive: true });
    fs.symlinkSync(rootsSwap.targetDir, path.join(rootsSwap.tmpRoot, "session-archive-read-cache"), "dir");
    const decoyTmp = path.join(rootsSwap.base, "decoy-tmp");
    fs.mkdirSync(decoyTmp, { recursive: true, mode: 0o700 });
    const decoyLink = path.join(decoyTmp, "session-archive-read-cache");
    fs.symlinkSync(rootsSwap.targetDir, decoyLink, "dir");

    let swappedTmp = false;
    const swapFs = {
      ...fs,
      rmSync: (target, options) => {
        fs.rmSync(target, options);
        if (!swappedTmp && target === leftover) {
          swappedTmp = true;
          fs.renameSync(rootsSwap.tmpRoot, path.join(rootsSwap.base, "orig-tmp"));
          fs.renameSync(decoyTmp, rootsSwap.tmpRoot);
        }
      },
    };
    const swapLog = logger();
    const swapResult = runStreaming(rootsSwap, { fsImpl: swapFs, logger: swapLog });
    expect(swapResult).toMatchObject({
      status: "aborted",
      reason: "tmp_root_changed",
      removingDirsRemoved: 1,
      linkRemoved: false,
    });
    expect(fs.lstatSync(path.join(rootsSwap.tmpRoot, "session-archive-read-cache")).isSymbolicLink()).toBe(true);
    expect(swapLog.warn.mock.calls[0][0]).toContain("cleanup aborted");

    // 2. Per-entry EACCES on one leftover removing dir still removes another leftover dir and reports failed.
    const rootsErr = makeRoots();
    fs.mkdirSync(rootsErr.tmpRoot, { recursive: true, mode: 0o700 });
    fs.chmodSync(rootsErr.tmpRoot, 0o700);
    const badLeftover = path.join(rootsErr.tmpRoot, ".session-archive-read-cache-removing-1731142200001");
    const goodLeftover = path.join(rootsErr.tmpRoot, ".session-archive-read-cache-removing-1731142200002");
    fs.mkdirSync(badLeftover, { recursive: true });
    fs.mkdirSync(goodLeftover, { recursive: true });
    const errFs = {
      ...fs,
      rmSync: (target, options) => {
        if (target === badLeftover) throw Object.assign(new Error("denied"), { code: "EACCES" });
        return fs.rmSync(target, options);
      },
    };
    const errLog = logger();
    const errResult = runStreaming(rootsErr, { fsImpl: errFs, logger: errLog });
    expect(errResult).toMatchObject({
      status: "failed",
      error: "EACCES",
      changed: true,
      removingDirsRemoved: 1,
    });
    expect(fs.existsSync(badLeftover)).toBe(true);
    expect(fs.existsSync(goodLeftover)).toBe(false);
    expect(errLog.warn.mock.calls[0][0]).toContain("EACCES");
  });
});
