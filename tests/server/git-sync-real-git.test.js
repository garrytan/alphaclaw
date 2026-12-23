const { execFileSync, spawn, spawnSync } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

const { performGitSync, kGitMaxBufferBytes } = require("../../lib/cli/git-sync");
const { recordGitSyncRun } = require("../../lib/cli/git-sync-status");
const { createGitSyncHealth } = require("../../lib/server/git-sync-health");
const {
  acquireWriterLock,
  resolveWriterLockPath,
} = require("../../lib/cli/git-writer-lock");

// Issue #140, against real git: the sync shares the checkout with other
// writers, so it must commit only its own candidates, integrate a moved
// remote without touching the working tree, and leave no in-tree state on a
// conflict.
const kGitEnv = {
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.com",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
};

const sh = (cwd, args, opts = {}) =>
  execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: "pipe",
    env: { ...process.env, ...kGitEnv },
    ...opts,
  });

const createRunner = (repoDir) => (args, { input, literalPathspecs = false, bytes = false, cwd = repoDir, env = {}, timeoutMs } = {}) =>
  execFileSync("git", args, {
    cwd,
    encoding: bytes ? "latin1" : "utf8",
    stdio: "pipe",
    maxBuffer: kGitMaxBufferBytes,
    ...(input !== undefined ? { input } : {}),
    ...(Number.isFinite(timeoutMs) ? { timeout: Math.floor(timeoutMs) } : {}),
    env: {
      ...process.env,
      ...kGitEnv,
      ...env,
      ...(literalPathspecs ? { GIT_LITERAL_PATHSPECS: "1" } : {}),
    },
  });

const write = (dir, rel, content) => {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), content);
};

describe("git-sync against real git (issue #140)", () => {
  let root;
  let remote;
  let live;
  let other;

  const sync = (overrides = {}) =>
    performGitSync({
      git: createRunner(live),
      openclawDir: live,
      githubRepo: "owner/repo",
      originUrl: remote,
      commitMessage: "hourly sync",
      log: () => {},
      error: () => {},
      ...overrides,
    });

  const pushFromOther = (rel, content, message = "upstream") => {
    sh(other, ["pull", "-q", "--ff-only", "origin", "main"]);
    write(other, rel, content);
    sh(other, ["add", "-A"]);
    sh(other, ["commit", "-qm", message]);
    sh(other, ["push", "-q", "origin", "main"]);
  };

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "alphaclaw-gitsync-real-"));
    remote = path.join(root, "remote.git");
    live = path.join(root, "live");
    other = path.join(root, "other");
    sh(root, ["init", "-q", "-b", "main", "--bare", remote]);
    sh(root, ["init", "-q", "-b", "main", live]);
    sh(live, ["remote", "add", "origin", remote]);
    write(live, "openclaw.json", "{}\n");
    write(live, "workspace/notes.md", "a\n");
    sh(live, ["add", "-A"]);
    sh(live, ["commit", "-qm", "init"]);
    sh(live, ["push", "-q", "origin", "main"]);
    sh(root, ["clone", "-q", remote, other]);
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("commits only working-tree changes and leaves another writer's staged-only file staged", () => {
    write(live, "workspace/notes.md", "b\n");
    write(live, "workspace/new.md", "new\n");
    write(live, "staged-by-other.txt", "theirs\n");
    sh(live, ["add", "staged-by-other.txt"]);

    const result = sync();

    expect(result.exitCode).toBe(0);
    expect(result.committed).toBe(true);
    expect(result.pushed).toBe(true);
    expect(result.skippedStaged).toBe(1);
    const committed = sh(live, ["show", "--name-only", "--format=", "HEAD"]).trim().split("\n").sort();
    expect(committed).toEqual(["workspace/new.md", "workspace/notes.md"]);
    expect(sh(live, ["status", "--porcelain"])).toBe("A  staged-by-other.txt\n");
    expect(sh(remote, ["rev-parse", "main"])).toBe(sh(live, ["rev-parse", "HEAD"]));
  });

  it("integrates a moved remote with a merge commit, keeps other writers' dirty files, never rebases", () => {
    pushFromOther("workspace/up.md", "upstream\n");
    write(live, "openclaw.json", '{"x":1}\n');
    write(live, "workspace/half-written.md", "HALF");
    sh(live, ["add", "-N", "workspace/half-written.md"]);
    write(live, "workspace/half-written.md", "HALF, still writing");

    const result = sync({ syncPaths: ["openclaw.json"] });

    expect(result.exitCode).toBe(0);
    expect(result.integration).toBe("merge");
    expect(result.pushed).toBe(true);
    const head = sh(live, ["rev-parse", "HEAD"]).trim();
    expect(sh(remote, ["rev-parse", "main"]).trim()).toBe(head);
    expect(sh(live, ["log", "-1", "--format=%s"]).trim()).toBe("sync: merge origin/main (AlphaClaw)");
    expect(sh(live, ["rev-list", "--parents", "-n", "1", "HEAD"]).trim().split(" ")).toHaveLength(3);
    expect(fs.readFileSync(path.join(live, "workspace/up.md"), "utf8")).toBe("upstream\n");
    expect(fs.readFileSync(path.join(live, "workspace/half-written.md"), "utf8")).toBe("HALF, still writing");
    expect(sh(live, ["status", "--porcelain"])).toBe(" A workspace/half-written.md\n");
    expect(fs.existsSync(path.join(live, ".git", "rebase-merge"))).toBe(false);
  });

  it("refuses a real conflict without pushing and without leaving in-tree state", () => {
    pushFromOther("openclaw.json", '{"theirs":true}\n');
    write(live, "openclaw.json", '{"mine":true}\n');
    const remoteBefore = sh(remote, ["rev-parse", "main"]);

    const result = sync();

    expect(result.exitCode).toBe(1);
    expect(result.code).toBe("merge_conflict");
    expect(result.paths).toEqual(["openclaw.json"]);
    expect(sh(remote, ["rev-parse", "main"])).toBe(remoteBefore);
    expect(fs.readFileSync(path.join(live, "openclaw.json"), "utf8")).toBe('{"mine":true}\n');
    for (const marker of ["MERGE_HEAD", "rebase-merge", "rebase-apply"]) {
      expect(fs.existsSync(path.join(live, ".git", marker))).toBe(false);
    }
    expect(sh(live, ["diff", "--name-only", "--diff-filter=U"])).toBe("");
  });

  it("holds against a second writer: takes its own commit back so the branch never diverges from origin", () => {
    const headBefore = sh(live, ["rev-parse", "HEAD"]).trim();
    pushFromOther("openclaw.json", '{"theirs":true}\n');
    write(live, "openclaw.json", '{"mine":true}\n');
    write(live, "workspace/new.md", "new local file\n");
    const remoteBefore = sh(remote, ["rev-parse", "main"]);

    for (let run = 1; run <= 2; run += 1) {
      const result = sync();

      expect(result).toMatchObject({ code: "merge_conflict", outcome: "held", exitCode: 1, committed: false, pushed: false });
      expect(result.detail).toMatch(/^Another writer pushed conflicting changes to .* \(main\) since the last sync, and AlphaClaw won't merge over them\. Conflicting files: openclaw\.json\. Nothing was pushed\. The local changes stay uncommitted/);
      expect(sh(remote, ["rev-parse", "main"])).toBe(remoteBefore);
      expect(sh(live, ["rev-parse", "HEAD"]).trim()).toBe(headBefore);
      expect(sh(live, ["rev-list", "--count", "origin/main..HEAD"]).trim()).toBe("0");
      expect(sh(live, ["status", "--porcelain"]).split("\n").filter(Boolean).sort()).toEqual([" M openclaw.json", "?? workspace/new.md"]);
      expect(fs.readFileSync(path.join(live, "openclaw.json"), "utf8")).toBe('{"mine":true}\n');
      for (const marker of ["MERGE_HEAD", "rebase-merge", "rebase-apply"]) {
        expect(fs.existsSync(path.join(live, ".git", marker))).toBe(false);
      }
    }

    sh(live, ["checkout", "--", "openclaw.json"]);
    sh(live, ["merge", "--ff-only", "origin/main"]);
    const next = sync();
    expect(next).toMatchObject({ code: "ok", pushed: true });
    expect(sh(remote, ["show", "main:openclaw.json"])).toBe('{"theirs":true}\n');
    expect(sh(remote, ["show", "main:workspace/new.md"])).toBe("new local file\n");
  });

  it("leaves its commit in place, and says so, when another commit landed on top of it", () => {
    pushFromOther("openclaw.json", '{"theirs":true}\n');
    write(live, "openclaw.json", '{"mine":true}\n');
    const runner = createRunner(live);
    const racingRunner = (args, opts) => {
      if (args[0] === "merge-tree") {
        write(live, "workspace/agent.md", "agent work\n");
        sh(live, ["add", "workspace/agent.md"]);
        sh(live, ["commit", "-qm", "agent commit"]);
      }
      return runner(args, opts);
    };

    const result = sync({ git: racingRunner });

    expect(result).toMatchObject({ code: "merge_conflict", outcome: "held", committed: true, pushed: false });
    expect(result.detail).toMatch(/This run's commit [0-9a-f]{7} stays on main: it could not be taken back/);
    expect(sh(live, ["log", "-1", "--format=%s"]).trim()).toBe("agent commit");
  });

  it("pushes but warns when a dirty file blocks the fast-forward, then converges", () => {
    pushFromOther("workspace/notes.md", "upstream notes\n");
    write(live, "openclaw.json", '{"x":2}\n');
    write(live, "workspace/notes.md", "dirty local notes\n");

    const result = sync({ syncPaths: ["openclaw.json"] });

    expect(result.exitCode).toBe(0);
    expect(result.code).toBe("live_tree_behind");
    expect(result.outcome).toBe("warning");
    expect(result.liveTreeBehind.paths).toEqual(["workspace/notes.md"]);
    expect(fs.readFileSync(path.join(live, "workspace/notes.md"), "utf8")).toBe("dirty local notes\n");
    expect(sh(remote, ["show", "main:openclaw.json"])).toBe('{"x":2}\n');

    sh(live, ["checkout", "--", "workspace/notes.md"]);
    const next = sync();
    expect(next.code).toBe("ok");
    expect(sh(live, ["rev-parse", "HEAD"])).toBe(sh(remote, ["rev-parse", "main"]));
    expect(fs.readFileSync(path.join(live, "workspace/notes.md"), "utf8")).toBe("upstream notes\n");
  });

  it("never reverts a commit that lands between merge-tree and commit-tree (pinned SHAs)", () => {
    pushFromOther("workspace/up.md", "upstream\n");
    write(live, "openclaw.json", '{"y":1}\n');
    const runner = createRunner(live);
    let injected = false;
    const racingRunner = (args, opts) => {
      const out = runner(args, opts);
      if (args[0] === "merge-tree" && !injected) {
        injected = true;
        write(live, "workspace/agent.md", "agent work\n");
        sh(live, ["add", "workspace/agent.md"]);
        sh(live, ["commit", "-qm", "agent commit"]);
      }
      return out;
    };

    const result = sync({ git: racingRunner });

    expect(injected).toBe(true);
    expect(result.pushed).toBe(true);
    expect(result.code).toBe("live_tree_behind");
    expect(fs.readFileSync(path.join(live, "workspace/agent.md"), "utf8")).toBe("agent work\n");
    expect(sh(live, ["log", "-1", "--format=%s"]).trim()).toBe("agent commit");

    const next = sync();
    expect(next.exitCode).toBe(0);
    expect(sh(remote, ["show", "main:workspace/agent.md"])).toBe("agent work\n");
  });

  it("adopts a remote with history before the first commit on a fresh `git init -b main` repo", () => {
    const remoteBefore = sh(remote, ["rev-parse", "main"]).trim();
    const fresh = path.join(root, "fresh");
    sh(root, ["init", "-q", "-b", "main", fresh]);
    sh(fresh, ["remote", "add", "origin", remote]);
    write(fresh, "workspace/first.md", "first\n");

    const result = performGitSync({
      git: createRunner(fresh),
      openclawDir: fresh,
      githubRepo: "owner/repo",
      originUrl: remote,
      commitMessage: "first sync",
      log: () => {},
      error: () => {},
    });

    expect(result.exitCode).toBe(0);
    expect(result.integration).toBe("push");
    expect(() => sh(remote, ["merge-base", "--is-ancestor", remoteBefore, "main"])).not.toThrow();
    expect(sh(remote, ["show", "main:workspace/first.md"])).toBe("first\n");
  });

  it("refuses while another writer's rebase is in progress and names the marker", () => {
    pushFromOther("openclaw.json", '{"theirs":1}\n');
    write(live, "openclaw.json", '{"mine":1}\n');
    sh(live, ["commit", "-qam", "mine"]);
    expect(() => sh(live, ["pull", "-q", "--rebase", "origin", "main"])).toThrow();
    expect(fs.existsSync(path.join(live, ".git", "rebase-merge"))).toBe(true);

    const result = sync({ listOwners: () => [] });

    expect(result.code).toBe("in_progress_operation");
    expect(result.staleState.marker).toBe("rebase-merge");
    expect(result.detail).toContain("no git process is running");
    expect(fs.existsSync(path.join(live, ".git", "rebase-merge"))).toBe(true);
  });

  it("refuses a detached HEAD instead of guessing main", () => {
    sh(live, ["checkout", "-q", "--detach"]);
    const result = sync();
    expect(result.code).toBe("detached_head");
    expect(result.exitCode).toBe(1);
  });

  describe("the sync's commit identity", () => {
    // A box with no commit identity anywhere: no GIT_AUTHOR_* or
    // GIT_COMMITTER_* (they would override any config) and no global config.
    const kNoIdentityEnv = {
      ...process.env,
      GIT_AUTHOR_NAME: undefined,
      GIT_AUTHOR_EMAIL: undefined,
      GIT_COMMITTER_NAME: undefined,
      GIT_COMMITTER_EMAIL: undefined,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
    };
    const gitWithoutIdentity = (args, { input, literalPathspecs = false, bytes = false, cwd = live } = {}) =>
      execFileSync("git", args, {
        cwd,
        encoding: bytes ? "latin1" : "utf8",
        stdio: "pipe",
        ...(input !== undefined ? { input } : {}),
        env: { ...kNoIdentityEnv, ...(literalPathspecs ? { GIT_LITERAL_PATHSPECS: "1" } : {}) },
      });
    const syncWithoutIdentity = () => sync({ git: gitWithoutIdentity });
    const readConfig = () => ({
      bytes: fs.readFileSync(path.join(live, ".git", "config")),
      list: sh(live, ["config", "--local", "--list"]),
    });
    const identityOf = (rev) => sh(live, ["log", "-1", "--format=%an <%ae>|%cn <%ce>", rev]).trim();
    const kSyncIdentity = "AlphaClaw Agent <agent@alphaclaw.md>|AlphaClaw Agent <agent@alphaclaw.md>";

    it("commits under its own identity and leaves the repository config byte-identical", () => {
      const before = readConfig();
      write(live, "workspace/notes.md", "b\n");

      expect(syncWithoutIdentity()).toMatchObject({ code: "ok", committed: true, pushed: true });

      expect(identityOf("HEAD")).toBe(kSyncIdentity);
      expect(readConfig()).toEqual(before);
      expect(() => sh(live, ["config", "--local", "--get", "user.name"])).toThrow();
    });

    it("keeps an identity the operator set, for the operator's own commits too", () => {
      sh(live, ["config", "user.name", "Operator"]);
      sh(live, ["config", "user.email", "operator@example.com"]);
      const before = readConfig();
      write(live, "workspace/notes.md", "b\n");

      expect(syncWithoutIdentity()).toMatchObject({ code: "ok", committed: true, pushed: true });
      expect(identityOf("HEAD")).toBe(kSyncIdentity);
      expect(readConfig()).toEqual(before);

      write(live, "workspace/mine.md", "mine\n");
      sh(live, ["add", "workspace/mine.md"]);
      sh(live, ["commit", "-qm", "operator"], { env: kNoIdentityEnv });
      expect(identityOf("HEAD")).toBe("Operator <operator@example.com>|Operator <operator@example.com>");
    });

    it("signs the merge commit it builds when the remote moved, config untouched", () => {
      const before = readConfig();
      pushFromOther("workspace/theirs.md", "theirs\n");
      write(live, "workspace/notes.md", "b\n");

      expect(syncWithoutIdentity()).toMatchObject({ code: "ok", pushed: true, integration: "merge" });

      expect(sh(remote, ["rev-list", "--parents", "-n", "1", "main"]).trim().split(" ")).toHaveLength(3);
      expect(sh(remote, ["log", "-1", "--format=%an <%ae>|%cn <%ce>", "main"]).trim()).toBe(kSyncIdentity);
      expect(identityOf("HEAD^1")).toBe(kSyncIdentity);
      expect(readConfig()).toEqual(before);
    });
  });

  // Each of these made git refuse the whole commit, so every later run
  // failed the same way and nothing was pushed again.
  describe("paths git cannot take as given", () => {
    const rawName = (dir, ...parts) => Buffer.concat([Buffer.from(`${dir}${path.sep}`), ...parts]);
    const kLatin1Name = Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x2e, 0x6d, 0x64]);
    const remoteNames = () =>
      execFileSync("git", ["ls-tree", "-r", "-z", "--name-only", "main"], { cwd: remote, env: { ...process.env, ...kGitEnv } })
        .toString("latin1")
        .split("\0")
        .filter(Boolean);
    const writeRaw = (relativeDir, name, content) => {
      fs.mkdirSync(path.join(live, relativeDir), { recursive: true });
      try {
        fs.writeFileSync(rawName(path.join(live, relativeDir), name), content);
        return true;
      } catch (error) {
        if (error.code === "EILSEQ") return false;
        throw error;
      }
    };

    it("commits, updates and deletes a file whose name is not valid UTF-8", () => {
      if (!writeRaw("workspace", kLatin1Name, "v1\n")) return;
      const expected = `workspace/${kLatin1Name.toString("latin1")}`;

      expect(sync()).toMatchObject({ code: "ok", committed: true, pushed: true });
      expect(remoteNames()).toContain(expected);

      fs.writeFileSync(rawName(path.join(live, "workspace"), kLatin1Name), "v2\n");
      expect(sync()).toMatchObject({ code: "ok", committed: true, pushed: true });

      fs.rmSync(rawName(path.join(live, "workspace"), kLatin1Name));
      expect(sync()).toMatchObject({ code: "ok", committed: true, pushed: true });
      expect(remoteNames()).not.toContain(expected);
      expect(sh(live, ["status", "--porcelain"])).toBe("");
    });

    it("takes a non-UTF-8 name on the very first commit", () => {
      fs.rmSync(remote, { recursive: true, force: true });
      sh(root, ["init", "-q", "-b", "main", "--bare", remote]);
      const fresh = path.join(root, "fresh");
      sh(root, ["init", "-q", "-b", "main", fresh]);
      sh(fresh, ["remote", "add", "origin", remote]);
      fs.mkdirSync(path.join(fresh, "workspace"), { recursive: true });
      try {
        fs.writeFileSync(rawName(path.join(fresh, "workspace"), Buffer.from([0xff, 0x2e, 0x6d, 0x64])), "x\n");
      } catch (error) {
        if (error.code === "EILSEQ") return;
        throw error;
      }
      write(fresh, "workspace/-dash.md", "dash\n");

      const result = performGitSync({
        git: createRunner(fresh),
        openclawDir: fresh,
        githubRepo: "owner/repo",
        originUrl: remote,
        commitMessage: "first sync",
        log: () => {},
        error: () => {},
      });

      expect(result).toMatchObject({ code: "ok", pushed: true });
      expect(remoteNames()).toEqual(expect.arrayContaining(["workspace/-dash.md", "workspace/\xff.md"]));
    });

    it("commits names that start with a dash and leaves a missing --file or sync path alone", () => {
      write(live, "workspace/-rf.md", "dash\n");
      write(live, "workspace/--force", "dashes\n");

      expect(sync({ filePath: "workspace/missing.json" })).toMatchObject({ code: "ok", committed: false });
      expect(sync({ syncPaths: ["workspace/missing/", "cron/jobs.json"] })).toMatchObject({ code: "ok", committed: false });
      expect(sync()).toMatchObject({ code: "ok", committed: true, pushed: true });
      expect(remoteNames()).toEqual(expect.arrayContaining(["workspace/-rf.md", "workspace/--force"]));
    });

    it("records a tracked file that was replaced by a folder", () => {
      fs.rmSync(path.join(live, "workspace/notes.md"));
      write(live, "workspace/notes.md/today.md", "now a folder\n");

      expect(sync()).toMatchObject({ code: "ok", committed: true, pushed: true });
      expect(remoteNames()).toContain("workspace/notes.md/today.md");
      expect(remoteNames()).not.toContain("workspace/notes.md");
    });

    it("leaves out a nested repository with no commits, warns, and still pushes everything else", () => {
      const nested = path.join(live, "workspace/clone");
      fs.mkdirSync(nested, { recursive: true });
      sh(nested, ["init", "-q", "-b", "main"]);
      write(nested, "README.md", "nested\n");
      write(live, "workspace/notes.md", "b\n");
      const log = vi.fn();

      expect(sync({ log })).toMatchObject({ code: "nested_repo", outcome: "warning", committed: true, pushed: true });
      expect(remoteNames()).not.toContain("workspace/clone");
      expect(sh(remote, ["show", "main:workspace/notes.md"])).toBe("b\n");
      expect(log).toHaveBeenCalledWith(expect.stringContaining("does not back up 1 nested git repository path(s): workspace/clone/ (a separate repository)"));
    });

    it("reads the tree again when an untracked file vanishes before git add", () => {
      write(live, "workspace/scratch.tmp", "gone soon\n");
      write(live, "workspace/notes.md", "kept\n");
      const runner = createRunner(live);
      let vanished = false;
      const git = (args, opts) => {
        if (args[0] === "add" && !vanished) {
          vanished = true;
          fs.rmSync(path.join(live, "workspace/scratch.tmp"));
        }
        return runner(args, opts);
      };

      expect(sync({ git })).toMatchObject({ code: "ok", committed: true, pushed: true });
      expect(remoteNames()).not.toContain("workspace/scratch.tmp");
      expect(sh(remote, ["show", "main:workspace/notes.md"])).toBe("kept\n");
    });
  });

  // The managed directory inside a larger repository: git status prints
  // paths from the repository's top level, so every commit failed with
  // "pathspec did not match" and the scan reached files outside .openclaw.
  describe("a managed directory inside a larger repository", () => {
    let outer;
    let managed;
    beforeEach(() => {
      outer = path.join(root, "outer");
      managed = path.join(outer, ".openclaw");
      fs.rmSync(remote, { recursive: true, force: true });
      sh(root, ["init", "-q", "-b", "main", "--bare", remote]);
      sh(root, ["init", "-q", "-b", "main", outer]);
      sh(outer, ["remote", "add", "origin", remote]);
      write(outer, "top.txt", "outside\n");
      write(managed, "openclaw.json", "{}\n");
      write(managed, "workspace/notes.md", "a\n");
      sh(outer, ["add", "-A"]);
      sh(outer, ["commit", "-qm", "init"]);
      sh(outer, ["push", "-q", "origin", "main"]);
    });
    const syncManaged = (overrides = {}) =>
      performGitSync({
        git: createRunner(managed),
        openclawDir: managed,
        githubRepo: "owner/repo",
        originUrl: remote,
        commitMessage: "hourly sync",
        log: () => {},
        error: () => {},
        ...overrides,
      });
    const committedNames = () =>
      sh(outer, ["-c", "core.quotepath=false", "show", "--name-only", "--format=", "HEAD"]).trim().split("\n").sort();

    it("commits new and changed files of the managed directory only, never the state capture beside it", () => {
      write(managed, "workspace/notes.md", "b\n");
      write(managed, "workspace/new.md", "new\n");
      write(outer, "top.txt", "changed outside\n");
      write(outer, "elsewhere.txt", "untracked outside\n");
      write(outer, ".openclaw.update-captures/doctor-1/openclaw.json", "{\"copy\":true}\n");

      const result = syncManaged();

      expect(result).toMatchObject({ code: "ok", committed: true, pushed: true });
      expect(committedNames()).toEqual([".openclaw/workspace/new.md", ".openclaw/workspace/notes.md"]);
      expect(sh(remote, ["show", "main:.openclaw/workspace/notes.md"])).toBe("b\n");
      expect(sh(outer, ["status", "--porcelain"]).split("\n").filter(Boolean).sort()).toEqual([
        " M top.txt",
        "?? .openclaw.update-captures/",
        "?? elsewhere.txt",
      ]);
    });

    it("keeps the managed directory's secrets out when the path above it is not ASCII", () => {
      const unicodeManaged = path.join(outer, "café", ".openclaw");
      write(unicodeManaged, "workspace/note.md", "safe\n");
      write(unicodeManaged, ".env", "GITHUB_TOKEN=not-a-real-token\n");
      write(unicodeManaged, "credentials/telegram.json", "{}\n");

      expect(syncManaged({ git: createRunner(unicodeManaged), openclawDir: unicodeManaged })).toMatchObject({ code: "ok", pushed: true });
      expect(committedNames()).toEqual(["café/.openclaw/workspace/note.md"]);
    });

    it("commits a change to a tracked file alone", () => {
      write(managed, "openclaw.json", "{\"x\":1}\n");
      expect(syncManaged()).toMatchObject({ code: "ok", committed: true, pushed: true });
      expect(committedNames()).toEqual([".openclaw/openclaw.json"]);
    });

    // The CLI requires .openclaw/.git, so a box whose state dir is a
    // subdirectory of a bigger repo has one of these. With the real gitdir
    // in .openclaw/.git and core.worktree pointing up, git run from the top
    // level finds no repository at all.
    const kLayouts = [
      ["a symlinked .git", () => fs.symlinkSync(path.join("..", ".git"), path.join(managed, ".git")), () => path.join(outer, ".git")],
      [
        "a symlinked .git with core.worktree on the outer repo",
        () => {
          sh(outer, ["config", "core.worktree", outer]);
          fs.symlinkSync(path.join("..", ".git"), path.join(managed, ".git"));
        },
        () => path.join(outer, ".git"),
      ],
      ["an empty .git directory git skips", () => fs.mkdirSync(path.join(managed, ".git")), () => path.join(outer, ".git")],
      [
        "the real gitdir with core.worktree at the outer root",
        () => {
          fs.renameSync(path.join(outer, ".git"), path.join(managed, ".git"));
          sh(managed, ["config", "core.worktree", outer]);
        },
        () => path.join(managed, ".git"),
      ],
    ];
    describe.each(kLayouts)("with %s", (_name, arrange, realGitDir) => {
      beforeEach(() => arrange());
      const managedGit = (args) =>
        sh(outer, ["--git-dir", realGitDir(), "--work-tree", outer, "-c", "core.quotepath=false", ...args]);
      const committedFiles = () => managedGit(["show", "--name-only", "--format=", "HEAD"]).trim().split("\n").sort();

      it("commits and pushes the managed files with their .openclaw/ paths, nothing beside or outside it", () => {
        write(managed, "workspace/notes.md", "b\n");
        write(managed, "workspace/new.md", "new\n");
        write(outer, "top.txt", "changed outside\n");
        write(outer, "elsewhere.txt", "untracked outside\n");
        write(outer, ".openclaw.update-captures/doctor-1/openclaw.json", "{\"copy\":true}\n");

        const result = syncManaged();

        expect(result).toMatchObject({ code: "ok", committed: true, pushed: true });
        expect(committedFiles()).toEqual([".openclaw/workspace/new.md", ".openclaw/workspace/notes.md"]);
        expect(sh(remote, ["show", "main:.openclaw/workspace/new.md"])).toBe("new\n");
        expect(sh(remote, ["ls-tree", "-r", "--name-only", "main"]).trim().split("\n").sort()).toEqual([
          ".openclaw/openclaw.json",
          ".openclaw/workspace/new.md",
          ".openclaw/workspace/notes.md",
          "top.txt",
        ]);
        expect(managedGit(["status", "--porcelain"]).split("\n").filter(Boolean).sort()).toEqual([
          " M top.txt",
          "?? .openclaw.update-captures/",
          "?? elsewhere.txt",
        ]);
      });

      it("holds back a new file over the size limit and pushes the rest", () => {
        write(managed, "workspace/small.md", "small\n");
        write(managed, "workspace/big.bin", "c".repeat(2000));

        const result = syncManaged({ maxUntrackedBytes: 1024 });

        expect(result).toMatchObject({ code: "held_back", committed: true, pushed: true });
        expect(result.heldBack).toEqual([{ path: ".openclaw/workspace/big.bin", bytes: 2000 }]);
        expect(committedFiles()).toEqual([".openclaw/workspace/small.md"]);
      });

      it("keeps the writer lock and the in-progress check on the real gitdir", () => {
        const lockPath = resolveWriterLockPath({ git: createRunner(managed), openclawDir: managed });
        expect(fs.realpathSync(path.dirname(lockPath))).toBe(fs.realpathSync(realGitDir()));
        fs.writeFileSync(path.join(realGitDir(), "MERGE_HEAD"), `${managedGit(["rev-parse", "HEAD"]).trim()}\n`);
        write(managed, "workspace/notes.md", "b\n");

        const result = syncManaged({ listOwners: () => [] });

        expect(result).toMatchObject({ code: "in_progress_operation", committed: false, pushed: false });
        expect(result.staleState.marker).toBe("MERGE_HEAD");
      });
    });

    it("syncs a state dir that is itself a symlink to a subdirectory whose .git is a relative symlink, core.worktree set", () => {
      const sub = path.join(outer, "state");
      write(sub, "openclaw.json", "{}\n");
      write(sub, "workspace/notes.md", "a\n");
      sh(outer, ["add", "-A"]);
      sh(outer, ["commit", "-qm", "state"]);
      sh(outer, ["push", "-q", "origin", "main"]);
      sh(outer, ["config", "core.worktree", outer]);
      fs.symlinkSync(path.join("..", ".git"), path.join(sub, ".git"));
      const stateDir = path.join(root, "data", ".openclaw");
      fs.mkdirSync(path.dirname(stateDir));
      fs.symlinkSync(sub, stateDir);
      expect(sh(stateDir, ["rev-parse", "--show-prefix"]).trim()).toBe("state/");
      write(stateDir, "workspace/notes.md", "b\n");
      write(stateDir, "workspace/new.md", "new\n");
      write(stateDir, "workspace/big.bin", "c".repeat(2000));
      write(outer, "state.update-captures/doctor-1/openclaw.json", "{\"copy\":true}\n");
      write(outer, "elsewhere.txt", "untracked outside\n");

      const result = syncManaged({ git: createRunner(stateDir), openclawDir: stateDir, maxUntrackedBytes: 1024 });

      expect(result).toMatchObject({ code: "held_back", committed: true, pushed: true });
      expect(result.heldBack).toEqual([{ path: "state/workspace/big.bin", bytes: 2000 }]);
      expect(committedNames()).toEqual(["state/workspace/new.md", "state/workspace/notes.md"]);
      expect(sh(remote, ["show", "main:state/workspace/notes.md"])).toBe("b\n");
      expect(sh(outer, ["status", "--porcelain"]).split("\n").filter(Boolean).sort()).toEqual([
        "?? elsewhere.txt",
        "?? state.update-captures/",
        "?? state/workspace/big.bin",
      ]);
      const lockPath = resolveWriterLockPath({ git: createRunner(stateDir), openclawDir: stateDir });
      expect(fs.realpathSync(path.dirname(lockPath))).toBe(fs.realpathSync(path.join(outer, ".git")));
    });
  });


  // OpenClaw `git init`s every brand-new agent workspace, so a nested
  // repository is the normal state of a managed directory. It is never
  // staged and never a silent ok.
  describe("nested git repositories", () => {
    const remoteTree = () =>
      sh(remote, ["ls-tree", "-r", "main"]).trim().split("\n").map((line) => {
        const [meta, name] = line.split("\t");
        return { mode: meta.split(" ")[0], name };
      });
    const initRepo = (dir, { commit = false } = {}) => {
      fs.mkdirSync(dir, { recursive: true });
      sh(dir, ["init", "-q", "-b", "main"]);
      if (!commit) return;
      write(dir, "README.md", "nested\n");
      sh(dir, ["add", "-A"]);
      sh(dir, ["commit", "-qm", "nested"]);
    };
    const createHealth = () => {
      const notify = vi.fn(async () => ({ ok: true }));
      return { notify, health: createGitSyncHealth({ openclawDir: live, notify, recordEvent: vi.fn() }) };
    };

    it("warns and notifies about a new agent workspace OpenClaw git-inited, then clears once its .git is gone", async () => {
      initRepo(path.join(live, "workspace-research"));
      write(live, "workspace-research/AGENTS.md", "agent\n");
      write(live, "workspace/notes.md", "b\n");

      const result = sync();

      expect(result).toMatchObject({ code: "nested_repo", outcome: "warning", exitCode: 0, committed: true, pushed: true });
      expect(result.nestedRepos).toEqual([{ path: "workspace-research/", kind: "repository" }]);
      expect(result.detail).toBe("not backed up: workspace-research/ (a separate repository)");
      expect(remoteTree().map((entry) => entry.name)).toEqual(["openclaw.json", "workspace/notes.md"]);
      recordGitSyncRun({ openclawDir: live, result, trigger: "scheduled", lock: "acquired" });
      const { health, notify } = createHealth();
      expect(await health.check()).toEqual({ action: "notified_nested_repo" });
      expect(notify.mock.calls[0][0]).toContain(
        "has not backed up 1 nested git repository since",
      );
      expect(notify.mock.calls[0][0]).toContain("workspace-research/ (a separate repository: its content and history are not backed up)");

      fs.rmSync(path.join(live, "workspace-research", ".git"), { recursive: true });
      const cleared = sync();
      expect(cleared).toMatchObject({ code: "ok", nestedRepos: [], pushed: true });
      expect(sh(remote, ["show", "main:workspace-research/AGENTS.md"])).toBe("agent\n");
      recordGitSyncRun({ openclawDir: live, result: cleared, trigger: "scheduled", lock: "acquired" });
      expect(await health.check()).toEqual({ action: "notified_nested_repo_cleared" });
    });

    it("never pushes an untracked nested repository with commits as a gitlink, and warns", () => {
      initRepo(path.join(live, "workspace/tools/clone"), { commit: true });
      write(live, "workspace/notes.md", "b\n");

      const result = sync();

      expect(result).toMatchObject({ code: "nested_repo", committed: true, pushed: true });
      expect(result.nestedRepos).toEqual([{ path: "workspace/tools/clone/", kind: "repository" }]);
      expect(remoteTree().filter((entry) => entry.mode === "160000")).toEqual([]);
      expect(remoteTree().map((entry) => entry.name)).not.toContain("workspace/tools/clone");
    });

    it("is unchanged when there is no nested repository", () => {
      write(live, "workspace/notes.md", "b\n");
      expect(sync()).toMatchObject({ code: "ok", outcome: "ok", nestedRepos: [], pushed: true });
    });

    it("keeps backing up files the outer repository tracks under a folder that later got its own .git, without a warning", () => {
      initRepo(path.join(live, "workspace"), { commit: true });
      write(live, "workspace/notes.md", "tracked change\n");
      write(live, "workspace/new.md", "new under the nested repo\n");

      const result = sync();

      expect(result).toMatchObject({ code: "ok", nestedRepos: [], committed: true, pushed: true });
      expect(sh(remote, ["show", "main:workspace/notes.md"])).toBe("tracked change\n");
      expect(sh(remote, ["show", "main:workspace/new.md"])).toBe("new under the nested repo\n");
      expect(remoteTree().filter((entry) => entry.mode === "160000")).toEqual([]);
    });

    it("fetches only the managed repository when a nested one's pointer moves upstream", () => {
      const pointed = path.join(live, "workspace/scripts/xmcp");
      const source = path.join(root, "xmcp-source");
      initRepo(source, { commit: true });
      fs.mkdirSync(path.dirname(pointed), { recursive: true });
      sh(path.dirname(pointed), ["clone", "-q", source, pointed]);
      write(live, ".gitmodules", `[submodule "xmcp"]\n\tpath = workspace/scripts/xmcp\n\turl = ${source}\n`);
      sh(live, ["add", ".gitmodules", "workspace/scripts/xmcp"]);
      sh(live, ["commit", "-qm", "gitlink"]);
      sh(live, ["push", "-q", "origin", "main"]);
      write(source, "README.md", "moved\n");
      sh(source, ["commit", "-qam", "moved"]);
      sh(other, ["pull", "-q", "--ff-only", "origin", "main"]);
      sh(other, ["update-index", "--cacheinfo", `160000,${sh(source, ["rev-parse", "HEAD"]).trim()},workspace/scripts/xmcp`]);
      sh(other, ["commit", "-qm", "pointer"]);
      sh(other, ["push", "-q", "origin", "main"]);
      write(live, "workspace/notes.md", "b\n");

      sync();

      expect(sh(live, ["rev-parse", "origin/main"])).toBe(sh(remote, ["rev-parse", "main"]));
      expect(fs.existsSync(path.join(pointed, ".git/FETCH_HEAD"))).toBe(false);
    });

    it("never stages a changed gitlink pointer inside a tracked workspace, warns about it, and pushes the rest", () => {
      const pointed = path.join(live, "workspace/scripts/xmcp");
      initRepo(pointed, { commit: true });
      sh(live, ["add", "workspace/scripts/xmcp"]);
      sh(live, ["commit", "-qm", "gitlink"]);
      sh(live, ["push", "-q", "origin", "main"]);
      const pointerBefore = remoteTree().find((entry) => entry.name === "workspace/scripts/xmcp");
      expect(pointerBefore.mode).toBe("160000");
      write(pointed, "README.md", "moved\n");
      sh(pointed, ["commit", "-qam", "moved"]);
      write(live, "workspace/notes.md", "b\n");

      const result = sync();

      expect(result).toMatchObject({ code: "nested_repo", committed: true, pushed: true });
      expect(result.nestedRepos).toEqual([{ path: "workspace/scripts/xmcp", kind: "pointer" }]);
      expect(sh(live, ["show", "--name-only", "--format=", "HEAD"]).trim()).toBe("workspace/notes.md");
      expect(remoteTree()).toContainEqual(pointerBefore);
      expect(sh(remote, ["ls-tree", "main", "workspace/scripts/xmcp"])).toBe(sh(live, ["ls-tree", "HEAD~1", "workspace/scripts/xmcp"]));

      const unchanged = sync();
      expect(unchanged).toMatchObject({ code: "nested_repo", nestedRepos: [{ path: "workspace/scripts/xmcp", kind: "pointer" }] });
    });
  });

  it("never commits state copies or the managed directory's secrets, whatever .gitignore says", () => {
    write(live, "workspace/notes.md", "b\n");
    write(live, ".env", "GITHUB_TOKEN=secret\n");
    write(live, ".alphaclaw/git-sync-status.json", "{}\n");
    write(live, "credentials/telegram.json", "{}\n");
    write(live, "agents/main/agent/auth-profiles.json", "{}\n");
    write(live, "workspace/old.update-captures/doctor-1/openclaw.json", "{}\n");
    write(live, ".openclaw.package-backup-123/package.json", "{}\n");
    const log = vi.fn();

    const result = sync({ log });

    expect(result).toMatchObject({ code: "ok", committed: true, pushed: true });
    expect(sh(live, ["show", "--name-only", "--format=", "HEAD"]).trim()).toBe("workspace/notes.md");
    expect(log).toHaveBeenCalledWith(expect.stringContaining("never commits state copies or secrets; skipped 6 path(s)"));
  });

  it("holds back a new file or folder over the size limit, pushes the rest, and clears once it is gone", () => {
    write(live, "workspace/small.md", "small\n");
    write(live, "workspace/dump/a.bin", "a".repeat(800));
    write(live, "workspace/dump/b.bin", "b".repeat(800));
    write(live, "workspace/big.bin", "c".repeat(2000));

    const held = sync({ maxUntrackedBytes: 1024 });

    expect(held).toMatchObject({ code: "held_back", outcome: "warning", exitCode: 0, committed: true, pushed: true });
    expect(held.heldBack).toEqual([
      { path: "workspace/big.bin", bytes: 2000 },
      { path: "workspace/dump/", bytes: 1600 },
    ]);
    expect(held.detail).toBe("held back workspace/big.bin (0.0 MB), workspace/dump/ (0.0 MB)");
    expect(sh(live, ["show", "--name-only", "--format=", "HEAD"]).trim()).toBe("workspace/small.md");

    const single = sync({ maxUntrackedBytes: 1024, filePath: "workspace/big.bin" });
    expect(single).toMatchObject({ code: "held_back", singleFile: true, committed: false, heldBack: [{ path: "workspace/big.bin", bytes: 2000 }] });
    fs.rmSync(path.join(live, "workspace/dump"), { recursive: true });
    fs.rmSync(path.join(live, "workspace/big.bin"));
    expect(sync({ maxUntrackedBytes: 1024 })).toMatchObject({ code: "ok", heldBack: [] });
  });

  it("keeps file names with glob characters literal", () => {
    write(live, "workspace/w1.md", "w1\n");
    sh(live, ["add", "workspace/w1.md"]);
    sh(live, ["commit", "-qm", "w1"]);
    write(live, "workspace/w1.md", "w1 dirty, not ours\n");
    write(live, "workspace/w[1].md", "glob name\n");

    const result = sync({ syncPaths: ["workspace/w[1].md"] });

    expect(result.committed).toBe(true);
    expect(sh(live, ["show", "--name-only", "--format=", "HEAD"]).trim()).toBe("workspace/w[1].md");
    expect(sh(live, ["status", "--porcelain"])).toBe(" M workspace/w1.md\n");
  });

  it("retries index.lock contention and succeeds once it clears", () => {
    write(live, "openclaw.json", '{"z":1}\n');
    const lockFile = path.join(live, ".git", "index.lock");
    fs.writeFileSync(lockFile, "");
    const sleeps = [];
    const result = sync({
      sleepFn: (ms) => {
        sleeps.push(ms);
        if (sleeps.length === 2) fs.rmSync(lockFile, { force: true });
      },
    });
    expect(sleeps).toEqual([250, 500]);
    expect(result.code).toBe("ok");
    expect(result.committed).toBe(true);
  });

  it("reports index_locked when a lock file never clears", () => {
    write(live, "openclaw.json", '{"z":2}\n');
    fs.writeFileSync(path.join(live, ".git", "index.lock"), "");
    let fakeNow = 1_000_000;
    const result = sync({
      nowFn: () => fakeNow,
      sleepFn: (ms) => {
        fakeNow += ms;
      },
    });
    expect(result.code).toBe("index_locked");
    expect(result.paths[0]).toMatch(/index\.lock$/);
  });

  describe("more changed paths than Node's default output buffer holds", () => {
    const kBulkFiles = 15_000;
    const writeBulk = () => {
      const dir = path.join(live, "workspace", "imported-notes-from-a-long-running-agent-session");
      fs.mkdirSync(dir, { recursive: true });
      for (let index = 0; index < kBulkFiles; index += 1) {
        fs.writeFileSync(path.join(dir, `note-${String(index).padStart(5, "0")}-captured-by-the-agent.md`), `${index}\n`);
      }
    };
    // The CLI's runner before it set maxBuffer: Node's 1 MiB default.
    const defaultBufferGit = (args, { input, literalPathspecs = false, bytes = false, cwd = live } = {}) =>
      execFileSync("git", args, {
        cwd,
        encoding: bytes ? "latin1" : "utf8",
        stdio: "pipe",
        ...(input !== undefined ? { input } : {}),
        env: { ...process.env, ...kGitEnv, ...(literalPathspecs ? { GIT_LITERAL_PATHSPECS: "1" } : {}) },
      });

    it("commits and pushes 15,000 new files whose status listing is over 1 MiB", () => {
      writeBulk();
      const listing = sh(live, ["status", "--porcelain=v1", "-z", "--untracked-files=all"], { maxBuffer: kGitMaxBufferBytes });
      expect(listing.length).toBeGreaterThan(1024 * 1024);
      expect(kGitMaxBufferBytes).toBeGreaterThan(100 * listing.length);

      expect(sync()).toMatchObject({ code: "ok", committed: true, pushed: true });

      const pushed = sh(remote, ["ls-tree", "-r", "--name-only", "main"], { maxBuffer: kGitMaxBufferBytes });
      expect(pushed.trim().split("\n")).toHaveLength(kBulkFiles + 2);
    }, 120_000);

    it("stores a short sentence, never git's stdout, when git's output overflows or git fails without stderr", () => {
      writeBulk();

      const overflow = sync({ git: defaultBufferGit });

      expect(overflow).toMatchObject({ code: "failed", committed: false, pushed: false });
      expect(overflow.detail).toBe("git status printed more output than the sync can read");

      const git = createRunner(live);
      const silentFailure = sync({
        git: (args, opts) => {
          if (args[0] !== "push") return git(args, opts);
          throw Object.assign(new Error("Command failed: git push"), {
            status: 1,
            stderr: "",
            stdout: git(["status", "--porcelain=v1", "--untracked-files=all"]),
          });
        },
      });

      expect(silentFailure).toMatchObject({ code: "push_failed", committed: true, pushed: false });
      expect(silentFailure.detail).toBe("git exited with status 1 and no error message");
    }, 120_000);
  });
});

describe("git writer lock (issue #140)", () => {
  let root;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "alphaclaw-writer-lock-"));
    sh(root, ["init", "-q", "-b", "main"]);
  });
  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  const hasFlock = spawnSync("flock", ["--version"]).status === 0;

  it("resolves a fixed path in the git common dir", () => {
    expect(resolveWriterLockPath({ git: createRunner(root), openclawDir: root })).toBe(
      path.join(root, ".git", "alphaclaw-writer.lock"),
    );
  });

  it.runIf(hasFlock)("excludes flock(1) users while held, times out, names the holder, and releases", () => {
    const lockPath = path.join(root, ".git", "alphaclaw-writer.lock");
    const lock = acquireWriterLock({ lockPath, waitSeconds: 1, trigger: "scheduled" });
    expect(lock.status).toBe("acquired");
    expect(spawnSync("flock", ["-n", "-x", lockPath, "true"]).status).toBe(1);
    const holder = JSON.parse(fs.readFileSync(`${lockPath}.holder`, "utf8"));
    expect(holder).toMatchObject({ pid: process.pid, trigger: "scheduled" });

    const child = spawnSync(process.execPath, ["-e", `
      const { acquireWriterLock } = require(${JSON.stringify(path.resolve(__dirname, "../../lib/cli/git-writer-lock.js"))});
      const r = acquireWriterLock({ lockPath: ${JSON.stringify(lockPath)}, waitSeconds: 1 });
      process.stdout.write(JSON.stringify({ status: r.status, holderPid: r.holder && r.holder.pid }));
    `], { encoding: "utf8" });
    expect(JSON.parse(child.stdout)).toEqual({ status: "timeout", holderPid: process.pid });

    lock.release();
    expect(fs.existsSync(`${lockPath}.holder`)).toBe(false);
    expect(spawnSync("flock", ["-n", "-x", lockPath, "true"]).status).toBe(0);
  });

  it.runIf(hasFlock)("a git child's backgrounded process never keeps the lock", async () => {
    const lockPath = path.join(root, ".git", "alphaclaw-writer.lock");
    const lock = acquireWriterLock({ lockPath, waitSeconds: 1 });
    const bg = spawn("sleep", ["3"], { detached: true, stdio: "ignore" });
    bg.unref();
    lock.release();
    expect(spawnSync("flock", ["-n", "-x", lockPath, "true"]).status).toBe(0);
    bg.kill();
  });

  it.runIf(hasFlock)("nests only through a fd that really is the lock file", () => {
    const lockPath = path.join(root, ".git", "alphaclaw-writer.lock");
    fs.writeFileSync(lockPath, "");
    const decoy = path.join(root, "decoy");
    fs.writeFileSync(decoy, "");
    const script = (fdTarget) => `
      const fs = require("fs");
      const { spawnSync } = require("child_process");
      const fd = fs.openSync(${JSON.stringify(fdTarget)}, "a");
      spawnSync("flock", ["-x", "3"], { stdio: ["ignore", "ignore", "pipe", fd] });
      const r = spawnSync(process.execPath, ["-e", ${JSON.stringify(`
        const { acquireWriterLock } = require(${JSON.stringify(path.resolve(__dirname, "../../lib/cli/git-writer-lock.js"))});
        const r = acquireWriterLock({ lockPath: ${JSON.stringify(lockPath)}, waitSeconds: 1, env: { ALPHACLAW_GIT_LOCK_FD: "3" } });
        process.stdout.write(r.status + ":" + String(r.nested));
      `)}], { stdio: ["ignore", "pipe", "inherit", fd], encoding: "utf8" });
      process.stdout.write(r.stdout);
    `;
    const nested = spawnSync(process.execPath, ["-e", script(lockPath)], { encoding: "utf8" });
    expect(nested.stdout).toBe("acquired:true");
    const forged = spawnSync(process.execPath, ["-e", script(decoy)], { encoding: "utf8" });
    expect(forged.stdout).toBe("acquired:false");
  });

  it("reports unavailable when flock cannot run", () => {
    const lockPath = path.join(root, ".git", "alphaclaw-writer.lock");
    const lock = acquireWriterLock({ lockPath, waitSeconds: 1, flockBin: path.join(root, "no-such-flock") });
    expect(lock.status).toBe("unavailable");
  });
});
