const fs = require("fs");
const os = require("os");
const path = require("path");
const { execSync } = require("child_process");
const express = require("express");
const request = require("supertest");

const { registerBrowseRoutes } = require("../../lib/server/routes/browse");

// Roots are minted per test; the registry + module-scope afterEach keeps a
// full run from leaking ~90 directories (some holding git repos) into
// os.tmpdir() (upstream #123/#71). The factory only records — hooks must be
// registered once at module scope, never inside a helper at test runtime.
const kTempDirs = [];
const createTestRoot = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "alphaclaw-browse-test-"));
  kTempDirs.push(dir);
  return dir;
};
afterEach(() => {
  while (kTempDirs.length) {
    fs.rmSync(kTempDirs.pop(), { recursive: true, force: true });
  }
});

const createApp = (kRootDir) => {
  const app = express();
  app.use(express.json());
  registerBrowseRoutes({ app, fs, kRootDir });
  return app;
};

// Environment capability probe. Some hosts shim `git` with a wrapper that
// swallows network-command exit codes (a failed push exits 0). Probing beats
// asserting the impossible — same spirit as the uid-0 guards these tests
// already carry. (The EACCES tests no longer need a chmod capability probe:
// they inject the denial deterministically at the fs seam instead.)
let kGitReportsPushFailuresCache = null;
const gitReportsPushFailures = () => {
  if (kGitReportsPushFailuresCache !== null) return kGitReportsPushFailuresCache;
  const probeDir = fs.mkdtempSync(path.join(os.tmpdir(), "alphaclaw-git-probe-"));
  try {
    execSync("git init -q . && git config user.email t@t && git config user.name t", {
      cwd: probeDir,
      stdio: "pipe",
    });
    fs.writeFileSync(path.join(probeDir, "a.txt"), "a", "utf8");
    execSync('git add . && git commit -qm probe', { cwd: probeDir, stdio: "pipe" });
    try {
      // No remote configured: a truthful git exits non-zero here.
      execSync("git push -u origin HEAD", { cwd: probeDir, stdio: "pipe" });
      kGitReportsPushFailuresCache = false; // exit 0 on an impossible push — shimmed git
    } catch {
      kGitReportsPushFailuresCache = true;
    }
  } catch {
    kGitReportsPushFailuresCache = true;
  } finally {
    try {
      fs.rmSync(probeDir, { recursive: true, force: true });
    } catch {}
  }
  return kGitReportsPushFailuresCache;
};

const runGit = (cwd, args) =>
  execSync(`git ${args}`, {
    cwd,
    stdio: ["ignore", "pipe", "pipe"],
  })
    .toString()
    .trim();

describe("server/routes/browse", () => {
  it("returns browse tree rooted at configured directory", async () => {
    const rootDir = createTestRoot();
    fs.mkdirSync(path.join(rootDir, "devices"), { recursive: true });
    fs.mkdirSync(path.join(rootDir, ".alphaclaw"), { recursive: true });
    fs.writeFileSync(
      path.join(rootDir, "openclaw.json"),
      '{"ok":true}\n',
      "utf8",
    );
    fs.writeFileSync(
      path.join(rootDir, "devices", "paired.json"),
      "[]\n",
      "utf8",
    );
    fs.writeFileSync(
      path.join(rootDir, ".alphaclaw", "hourly-git-sync.sh"),
      "#!/bin/bash\n",
      "utf8",
    );
    const app = createApp(rootDir);

    const res = await request(app).get("/api/browse/tree");

    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.root).toEqual(
      expect.objectContaining({
        type: "folder",
        path: "",
        name: path.basename(rootDir),
      }),
    );
    expect(res.body.root.children).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "folder",
          path: "devices",
          name: "devices",
        }),
        expect.objectContaining({
          type: "file",
          path: "openclaw.json",
          name: "openclaw.json",
        }),
      ]),
    );
    expect(
      (res.body.root.children || []).some(
        (entry) => entry?.name === ".alphaclaw",
      ),
    ).toBe(false);
  });

  it("lists a nested checkout in the git summary when its commit moved, not for edits inside it", async () => {
    const root = createTestRoot();
    const nested = path.join(root, "tools");
    const commit = (cwd, name) => {
      fs.writeFileSync(path.join(cwd, name), name, "utf8");
      runGit(cwd, "add .");
      runGit(cwd, "-c user.email=t@t -c user.name=t commit -qm " + name);
    };
    fs.mkdirSync(nested);
    for (const cwd of [nested, root]) {
      runGit(cwd, "init -q -b main");
      commit(cwd, "a.txt");
    }
    const changed = async () => {
      const res = await request(createApp(root)).get("/api/browse/git-summary");
      expect(res.status).toBe(200);
      return res.body.changedFiles.map((entry) => entry.path);
    };
    fs.writeFileSync(path.join(nested, "a.txt"), "edited", "utf8");
    fs.writeFileSync(path.join(root, "a.txt"), "edited", "utf8");
    expect(await changed()).toEqual(["a.txt"]);
    commit(nested, "b.txt");
    expect(await changed()).toEqual(["a.txt", "tools"]);
  });

  it("caps requested browse tree depth", async () => {
    const rootDir = createTestRoot();
    fs.mkdirSync(path.join(rootDir, "level-1", "level-2", "level-3", "level-4"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(rootDir, "level-1", "level-2", "level-3", "level-4", "too-deep.txt"),
      "hidden\n",
      "utf8",
    );
    const app = createApp(rootDir);

    const res = await request(app).get("/api/browse/tree").query({ depth: 10 });

    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    const level1 = res.body.root.children.find((entry) => entry.name === "level-1");
    const level2 = level1.children.find((entry) => entry.name === "level-2");
    const level3 = level2.children.find((entry) => entry.name === "level-3");
    expect(level3.truncated).toBe(true);
    expect(level3.children).toEqual([]);
  });

  it("loads capped folder subtrees by path", async () => {
    const rootDir = createTestRoot();
    fs.mkdirSync(path.join(rootDir, "level-1", "level-2", "level-3", "level-4"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(rootDir, "level-1", "level-2", "level-3", "level-4", "deep.txt"),
      "visible after expansion\n",
      "utf8",
    );
    const app = createApp(rootDir);

    const res = await request(app)
      .get("/api/browse/tree")
      .query({ depth: 10, path: "level-1/level-2/level-3" });

    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.root.path).toBe("level-1/level-2/level-3");
    const level4 = res.body.root.children.find((entry) => entry.name === "level-4");
    expect(level4.children).toEqual([
      expect.objectContaining({
        type: "file",
        name: "deep.txt",
        path: "level-1/level-2/level-3/level-4/deep.txt",
      }),
    ]);
  });

  it("honors explicit shallow browse tree depth below the cap", async () => {
    const rootDir = createTestRoot();
    fs.mkdirSync(path.join(rootDir, "level-1", "level-2"), { recursive: true });
    fs.writeFileSync(
      path.join(rootDir, "level-1", "level-2", "nested.txt"),
      "hidden\n",
      "utf8",
    );
    const app = createApp(rootDir);

    const res = await request(app).get("/api/browse/tree").query({ depth: 1 });

    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    const level1 = res.body.root.children.find((entry) => entry.name === "level-1");
    expect(level1.children).toEqual([]);
  });

  it("rejects path traversal on read", async () => {
    const rootDir = createTestRoot();
    const app = createApp(rootDir);

    const res = await request(app)
      .get("/api/browse/read")
      .query({ path: "../outside.txt" });

    expect(res.status).toBe(400);
    expect(res.body.ok).toBe(false);
    expect(res.body.error).toContain("Path must stay within");
  });

  it("rejects path traversal on git diff", async () => {
    const rootDir = createTestRoot();
    const app = createApp(rootDir);

    const res = await request(app)
      .get("/api/browse/git-diff")
      .query({ path: "../outside.txt" });

    expect(res.status).toBe(400);
    expect(res.body.ok).toBe(false);
    expect(res.body.error).toContain("Path must stay within");
  });

  it("rejects likely binary files on read", async () => {
    const rootDir = createTestRoot();
    const binaryFilePath = path.join(rootDir, "image.bin");
    fs.writeFileSync(binaryFilePath, Buffer.from([0x41, 0x00, 0x42]));
    const app = createApp(rootDir);

    const res = await request(app)
      .get("/api/browse/read")
      .query({ path: "image.bin" });

    expect(res.status).toBe(400);
    expect(res.body).toEqual({
      ok: false,
      error: "Binary files are not editable",
    });
  });

  it("returns audio previews for supported audio files", async () => {
    const rootDir = createTestRoot();
    const audioFilePath = path.join(rootDir, "clip.mp3");
    fs.writeFileSync(audioFilePath, Buffer.from([0xff, 0xfb, 0x90, 0x64]));
    const app = createApp(rootDir);

    const res = await request(app)
      .get("/api/browse/read")
      .query({ path: "clip.mp3" });

    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.kind).toBe("audio");
    expect(res.body.mimeType).toBe("audio/mpeg");
    expect(String(res.body.audioDataUrl || "")).toContain(
      "data:audio/mpeg;base64,",
    );
    expect(res.body.content).toBe("");
  });

  it("returns sqlite schema previews for sqlite files", async () => {
    let DatabaseSync = null;
    try {
      ({ DatabaseSync } = require("node:sqlite"));
    } catch {
      // Runtime does not support node:sqlite.
      return;
    }
    const rootDir = createTestRoot();
    const dbPath = path.join(rootDir, "test.sqlite");
    const database = new DatabaseSync(dbPath);
    database.exec(
      `
        CREATE TABLE users (
          id INTEGER PRIMARY KEY,
          name TEXT NOT NULL
        );
        INSERT INTO users (name) VALUES ('Ada');
      `,
    );
    database.close();
    const app = createApp(rootDir);

    const res = await request(app)
      .get("/api/browse/read")
      .query({ path: "test.sqlite" });

    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.kind).toBe("sqlite");
    expect(res.body.sqliteSummary).toBeTruthy();
    expect(Array.isArray(res.body.sqliteSummary.objects)).toBe(true);
    expect(
      res.body.sqliteSummary.objects.some((entry) => entry?.name === "users"),
    ).toBe(true);
    expect(res.body.content).toBe("");
  });

  it("returns sqlite table rows for selected table", async () => {
    let DatabaseSync = null;
    try {
      ({ DatabaseSync } = require("node:sqlite"));
    } catch {
      return;
    }
    const rootDir = createTestRoot();
    const dbPath = path.join(rootDir, "rows.sqlite");
    const database = new DatabaseSync(dbPath);
    database.exec(
      `
        CREATE TABLE users (
          id INTEGER PRIMARY KEY,
          name TEXT NOT NULL
        );
        INSERT INTO users (name) VALUES ('Ada'), ('Grace');
      `,
    );
    database.close();
    const app = createApp(rootDir);

    const res = await request(app)
      .get("/api/browse/sqlite-table")
      .query({ path: "rows.sqlite", table: "users", limit: "1", offset: "1" });

    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.table).toBe("users");
    expect(Array.isArray(res.body.columns)).toBe(true);
    expect(Array.isArray(res.body.rows)).toBe(true);
    expect(res.body.rows.length).toBe(1);
    expect(res.body.totalRows).toBe(2);
    expect(res.body.limit).toBe(1);
    expect(res.body.offset).toBe(1);
  });

  it("downloads files as attachments", async () => {
    const rootDir = createTestRoot();
    const filePath = path.join(rootDir, "download-me.txt");
    fs.writeFileSync(filePath, "file payload\n", "utf8");
    const app = createApp(rootDir);

    const res = await request(app)
      .get("/api/browse/download")
      .query({ path: "download-me.txt" });

    expect(res.status).toBe(200);
    expect(String(res.headers["content-disposition"] || "")).toContain(
      'attachment; filename="download-me.txt"',
    );
    expect(res.text).toBe("file payload\n");
  });

  it("writes file content and returns write result", async () => {
    const rootDir = createTestRoot();
    const filePath = path.join(rootDir, "openclaw.json");
    fs.writeFileSync(filePath, '{"before":true}\n', "utf8");
    const app = createApp(rootDir);

    const res = await request(app).put("/api/browse/write").send({
      path: "openclaw.json",
      content: '{"after":true}\n',
    });

    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.path).toBe("openclaw.json");
    expect(fs.readFileSync(filePath, "utf8")).toBe('{"after":true}\n');
  });

  it("rejects writes to locked bootstrap files", async () => {
    const rootDir = createTestRoot();
    const lockedPath = path.join(rootDir, "hooks", "bootstrap", "AGENTS.md");
    fs.mkdirSync(path.dirname(lockedPath), { recursive: true });
    fs.writeFileSync(lockedPath, "before\n", "utf8");
    const app = createApp(rootDir);

    const res = await request(app).put("/api/browse/write").send({
      path: "hooks/bootstrap/AGENTS.md",
      content: "after\n",
    });

    expect(res.status).toBe(403);
    expect(res.body).toEqual({
      ok: false,
      error: "This file is managed by AlphaClaw and cannot be edited.",
    });
    expect(fs.readFileSync(lockedPath, "utf8")).toBe("before\n");
  });

  it("rejects writes to locked bootstrap files with workspace prefix", async () => {
    const rootDir = createTestRoot();
    const lockedPath = path.join(
      rootDir,
      "workspace",
      "hooks",
      "bootstrap",
      "AGENTS.md",
    );
    fs.mkdirSync(path.dirname(lockedPath), { recursive: true });
    fs.writeFileSync(lockedPath, "before\n", "utf8");
    const app = createApp(rootDir);

    const res = await request(app).put("/api/browse/write").send({
      path: "workspace/hooks/bootstrap/AGENTS.md",
      content: "after\n",
    });

    expect(res.status).toBe(403);
    expect(res.body).toEqual({
      ok: false,
      error: "This file is managed by AlphaClaw and cannot be edited.",
    });
    expect(fs.readFileSync(lockedPath, "utf8")).toBe("before\n");
  });

  it("rejects writes to locked managed files under .alphaclaw", async () => {
    const rootDir = createTestRoot();
    const lockedPath = path.join(rootDir, ".alphaclaw", "hourly-git-sync.sh");
    fs.mkdirSync(path.dirname(lockedPath), { recursive: true });
    fs.writeFileSync(lockedPath, "before\n", "utf8");
    const app = createApp(rootDir);

    const res = await request(app).put("/api/browse/write").send({
      path: ".alphaclaw/hourly-git-sync.sh",
      content: "after\n",
    });

    expect(res.status).toBe(403);
    expect(res.body).toEqual({
      ok: false,
      error: "This file is managed by AlphaClaw and cannot be edited.",
    });
    expect(fs.readFileSync(lockedPath, "utf8")).toBe("before\n");
  });

  it("deletes regular files", async () => {
    const rootDir = createTestRoot();
    const filePath = path.join(rootDir, "deleteme.txt");
    fs.writeFileSync(filePath, "delete me\n", "utf8");
    const app = createApp(rootDir);

    const res = await request(app).delete("/api/browse/delete").send({
      path: "deleteme.txt",
    });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      ok: true,
      path: "deleteme.txt",
      type: "file",
    });
    expect(fs.existsSync(filePath)).toBe(false);
  });

  it("rejects deleting protected files", async () => {
    const rootDir = createTestRoot();
    const filePath = path.join(rootDir, "openclaw.json");
    fs.writeFileSync(filePath, '{"ok":true}\n', "utf8");
    const app = createApp(rootDir);

    const res = await request(app).delete("/api/browse/delete").send({
      path: "openclaw.json",
    });

    expect(res.status).toBe(403);
    expect(res.body).toEqual({
      ok: false,
      error: "This path cannot be deleted from the explorer.",
    });
    expect(fs.existsSync(filePath)).toBe(true);
  });

  it("deletes directories recursively", async () => {
    const rootDir = createTestRoot();
    const dirPath = path.join(rootDir, "delivery-queue");
    fs.mkdirSync(dirPath, { recursive: true });
    fs.writeFileSync(path.join(dirPath, "child.txt"), "hi", "utf8");
    const app = createApp(rootDir);

    const res = await request(app).delete("/api/browse/delete").send({
      path: "delivery-queue",
    });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      ok: true,
      path: "delivery-queue",
      type: "folder",
    });
    expect(fs.existsSync(dirPath)).toBe(false);
  });

  it("restores a tracked deleted file from git", async () => {
    const rootDir = createTestRoot();
    const app = createApp(rootDir);
    const filePath = path.join(rootDir, "restore-me.json");
    fs.writeFileSync(filePath, '{"restore":true}\n', "utf8");

    runGit(rootDir, "init");
    runGit(rootDir, "config user.email test@example.com");
    runGit(rootDir, "config user.name Test User");
    runGit(rootDir, "add restore-me.json");
    runGit(rootDir, "commit -m \"test commit\"");

    fs.rmSync(filePath, { force: true });
    expect(fs.existsSync(filePath)).toBe(false);

    const res = await request(app).post("/api/browse/restore").send({
      path: "restore-me.json",
    });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      ok: true,
      path: "restore-me.json",
      restored: true,
    });
    expect(fs.existsSync(filePath)).toBe(true);
    expect(fs.readFileSync(filePath, "utf8")).toBe('{"restore":true}\n');
  });

  it("returns non-repo git summary outside git repositories", async () => {
    const rootDir = createTestRoot();
    const app = createApp(rootDir);

    const res = await request(app).get("/api/browse/git-summary");

    expect(res.status).toBe(200);
    expect(res.body).toEqual(
      expect.objectContaining({
        ok: true,
        isRepo: false,
        repoPath: path.resolve(rootDir),
      }),
    );
  });

  it("rejects git sync outside git repositories", async () => {
    const rootDir = createTestRoot();
    const app = createApp(rootDir);

    const res = await request(app).post("/api/browse/git-sync").send({
      message: "sync changes",
    });

    expect(res.status).toBe(400);
    expect(res.body).toEqual({
      ok: false,
      error: "No git repo at this root",
    });
  });
});

const initRepo = (rootDir) => {
  runGit(rootDir, "init -q -b main");
  runGit(rootDir, "config user.email test@example.com");
  runGit(rootDir, "config user.name Test User");
  runGit(rootDir, "config commit.gpgsign false");
};

describe("server/routes/browse tree edge cases", () => {
  it("creates the root directory when it does not exist", async () => {
    const parentDir = createTestRoot();
    const rootDir = path.join(parentDir, "missing-root");
    expect(fs.existsSync(rootDir)).toBe(false);
    const app = createApp(rootDir);

    const res = await request(app).get("/api/browse/tree");

    expect(res.status).toBe(200);
    expect(fs.existsSync(rootDir)).toBe(true);
  });

  it("sorts sibling entries of the same type by name", async () => {
    const rootDir = createTestRoot();
    fs.mkdirSync(path.join(rootDir, "zeta-folder"));
    fs.mkdirSync(path.join(rootDir, "alpha-folder"));
    fs.writeFileSync(path.join(rootDir, "zeta.txt"), "z\n", "utf8");
    fs.writeFileSync(path.join(rootDir, "alpha.txt"), "a\n", "utf8");
    const app = createApp(rootDir);

    const res = await request(app).get("/api/browse/tree");

    expect(res.status).toBe(200);
    expect(res.body.root.children.map((entry) => entry.name)).toEqual([
      "alpha-folder",
      "zeta-folder",
      "alpha.txt",
      "zeta.txt",
    ]);
  });

  it("rejects path traversal on tree", async () => {
    const rootDir = createTestRoot();
    const app = createApp(rootDir);

    const res = await request(app)
      .get("/api/browse/tree")
      .query({ path: "../outside" });

    expect(res.status).toBe(400);
    expect(res.body.ok).toBe(false);
    expect(res.body.error).toContain("Path must stay within");
  });

  it("rejects tree requests targeting a file", async () => {
    const rootDir = createTestRoot();
    fs.writeFileSync(path.join(rootDir, "plain.txt"), "hi\n", "utf8");
    const app = createApp(rootDir);

    const res = await request(app)
      .get("/api/browse/tree")
      .query({ path: "plain.txt" });

    expect(res.status).toBe(400);
    expect(res.body).toEqual({ ok: false, error: "Path is not a folder" });
  });

  it("returns 500 when the tree path does not exist", async () => {
    const rootDir = createTestRoot();
    const app = createApp(rootDir);

    const res = await request(app)
      .get("/api/browse/tree")
      .query({ path: "does-not-exist" });

    expect(res.status).toBe(500);
    expect(res.body.ok).toBe(false);
    expect(res.body.error).toBeTruthy();
  });
});

describe("server/routes/browse read edge cases", () => {
  it("rejects reads of directories", async () => {
    const rootDir = createTestRoot();
    fs.mkdirSync(path.join(rootDir, "folder"));
    const app = createApp(rootDir);

    const res = await request(app)
      .get("/api/browse/read")
      .query({ path: "folder" });

    expect(res.status).toBe(400);
    expect(res.body).toEqual({ ok: false, error: "Path is not a file" });
  });

  it("returns image previews for binary image files", async () => {
    const rootDir = createTestRoot();
    fs.writeFileSync(
      path.join(rootDir, "pic.png"),
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x00, 0x00, 0x0d]),
    );
    const app = createApp(rootDir);

    const res = await request(app)
      .get("/api/browse/read")
      .query({ path: "pic.png" });

    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.kind).toBe("image");
    expect(res.body.mimeType).toBe("image/png");
    expect(String(res.body.imageDataUrl || "")).toContain(
      "data:image/png;base64,",
    );
    expect(res.body.content).toBe("");
  });

  it("returns text content for plain text files", async () => {
    const rootDir = createTestRoot();
    fs.writeFileSync(path.join(rootDir, "notes.txt"), "hello world\n", "utf8");
    const app = createApp(rootDir);

    const res = await request(app)
      .get("/api/browse/read")
      .query({ path: "notes.txt" });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      ok: true,
      path: "notes.txt",
      kind: "text",
      content: "hello world\n",
    });
  });

  it("returns 500 when the read path does not exist", async () => {
    const rootDir = createTestRoot();
    const app = createApp(rootDir);

    const res = await request(app)
      .get("/api/browse/read")
      .query({ path: "missing.txt" });

    expect(res.status).toBe(500);
    expect(res.body.ok).toBe(false);
  });
});

describe("server/routes/browse download edge cases", () => {
  it("rejects path traversal on download", async () => {
    const rootDir = createTestRoot();
    const app = createApp(rootDir);

    const res = await request(app)
      .get("/api/browse/download")
      .query({ path: "../outside.txt" });

    expect(res.status).toBe(400);
    expect(res.body.error).toContain("Path must stay within");
  });

  it("rejects downloads of directories", async () => {
    const rootDir = createTestRoot();
    fs.mkdirSync(path.join(rootDir, "folder"));
    const app = createApp(rootDir);

    const res = await request(app)
      .get("/api/browse/download")
      .query({ path: "folder" });

    expect(res.status).toBe(400);
    expect(res.body).toEqual({ ok: false, error: "Path is not a file" });
  });

  it("returns 500 when the download path does not exist", async () => {
    const rootDir = createTestRoot();
    const app = createApp(rootDir);

    const res = await request(app)
      .get("/api/browse/download")
      .query({ path: "missing.txt" });

    expect(res.status).toBe(500);
    expect(res.body.ok).toBe(false);
  });

  it("returns 500 when the file cannot be streamed", async () => {
    const rootDir = createTestRoot();
    const filePath = path.join(rootDir, "secret.txt");
    fs.writeFileSync(filePath, "shh\n", "utf8");
    const app = createApp(rootDir);

    // chmod-based denial cannot produce EACCES under root or under
    // CAP_DAC_OVERRIDE sandboxes (permission bits are simply ignored), so
    // deny the open deterministically at the fs seam express's send() uses.
    const realCreateReadStream = fs.createReadStream;
    const streamSpy = vi
      .spyOn(fs, "createReadStream")
      .mockImplementation((target, opts) => {
        if (String(target) === filePath) {
          const { PassThrough } = require("stream");
          const stream = new PassThrough();
          process.nextTick(() =>
            stream.emit(
              "error",
              Object.assign(
                new Error(`EACCES: permission denied, open '${filePath}'`),
                { code: "EACCES" },
              ),
            ),
          );
          return stream;
        }
        return realCreateReadStream(target, opts);
      });

    try {
      const res = await request(app)
        .get("/api/browse/download")
        .query({ path: "secret.txt" });

      expect(res.status).toBe(500);
      // The failed download keeps the attachment content-type, so parse
      // the JSON payload from the raw text body.
      expect(JSON.parse(res.text)).toEqual({
        ok: false,
        error: expect.stringContaining("EACCES"),
      });
    } finally {
      streamSpy.mockRestore();
    }
  });
});

describe("server/routes/browse sqlite-table edge cases", () => {
  it("rejects path traversal on sqlite-table", async () => {
    const rootDir = createTestRoot();
    const app = createApp(rootDir);

    const res = await request(app)
      .get("/api/browse/sqlite-table")
      .query({ path: "../outside.sqlite", table: "users" });

    expect(res.status).toBe(400);
    expect(res.body.error).toContain("Path must stay within");
  });

  it("rejects non-sqlite files on sqlite-table", async () => {
    const rootDir = createTestRoot();
    fs.writeFileSync(path.join(rootDir, "notes.txt"), "hi\n", "utf8");
    const app = createApp(rootDir);

    const res = await request(app)
      .get("/api/browse/sqlite-table")
      .query({ path: "notes.txt", table: "users" });

    expect(res.status).toBe(400);
    expect(res.body).toEqual({ ok: false, error: "Path is not a sqlite file" });
  });

  it("requires a table name", async () => {
    let DatabaseSync = null;
    try {
      ({ DatabaseSync } = require("node:sqlite"));
    } catch {
      return;
    }
    const rootDir = createTestRoot();
    const dbPath = path.join(rootDir, "empty.sqlite");
    const database = new DatabaseSync(dbPath);
    database.close();
    const app = createApp(rootDir);

    const res = await request(app)
      .get("/api/browse/sqlite-table")
      .query({ path: "empty.sqlite" });

    expect(res.status).toBe(400);
    expect(res.body).toEqual({ ok: false, error: "table is required" });
  });

  it("returns table-not-found for unknown tables", async () => {
    let DatabaseSync = null;
    try {
      ({ DatabaseSync } = require("node:sqlite"));
    } catch {
      return;
    }
    const rootDir = createTestRoot();
    const dbPath = path.join(rootDir, "known.sqlite");
    const database = new DatabaseSync(dbPath);
    database.exec("CREATE TABLE t (a TEXT)");
    database.close();
    const app = createApp(rootDir);

    const res = await request(app)
      .get("/api/browse/sqlite-table")
      .query({ path: "known.sqlite", table: "nope" });

    expect(res.status).toBe(400);
    expect(res.body).toEqual({ ok: false, error: "table not found" });
  });

  const createCorruptDb = (rootDir, fileName) => {
    let DatabaseSync = null;
    try {
      ({ DatabaseSync } = require("node:sqlite"));
    } catch {
      return false;
    }
    const dbPath = path.join(rootDir, fileName);
    const database = new DatabaseSync(dbPath);
    database.exec("PRAGMA page_size=512");
    database.exec("CREATE TABLE t (a TEXT)");
    database.exec("INSERT INTO t VALUES ('hello'), ('world')");
    database.close();
    const bytes = fs.readFileSync(dbPath);
    // Keep page 1 (schema) intact, corrupt page 2 (table data).
    bytes.fill(0xff, 512, 1024);
    fs.writeFileSync(dbPath, bytes);
    return true;
  };

  it("returns empty sample rows when table data cannot be read", async () => {
    const rootDir = createTestRoot();
    if (!createCorruptDb(rootDir, "corrupt.sqlite")) return;
    const app = createApp(rootDir);

    const res = await request(app)
      .get("/api/browse/read")
      .query({ path: "corrupt.sqlite" });

    expect(res.status).toBe(200);
    expect(res.body.kind).toBe("sqlite");
    const tableEntry = res.body.sqliteSummary.objects.find(
      (entry) => entry.name === "t",
    );
    expect(tableEntry.sampleRows).toEqual([]);
  });

  it("returns an error when sqlite table rows cannot be read", async () => {
    const rootDir = createTestRoot();
    if (!createCorruptDb(rootDir, "corrupt-rows.sqlite")) return;
    const app = createApp(rootDir);

    const res = await request(app)
      .get("/api/browse/sqlite-table")
      .query({ path: "corrupt-rows.sqlite", table: "t" });

    expect(res.status).toBe(400);
    expect(res.body.ok).toBe(false);
    expect(res.body.error).toContain("malformed");
  });
});

describe("server/routes/browse git-summary", () => {
  let savedWorkspaceRepo;

  beforeEach(() => {
    savedWorkspaceRepo = process.env.GITHUB_WORKSPACE_REPO;
    delete process.env.GITHUB_WORKSPACE_REPO;
  });

  afterEach(() => {
    if (savedWorkspaceRepo === undefined) {
      delete process.env.GITHUB_WORKSPACE_REPO;
    } else {
      process.env.GITHUB_WORKSPACE_REPO = savedWorkspaceRepo;
    }
  });

  it("returns 500 when git status fails for non-repo reasons", async () => {
    const rootDir = createTestRoot();
    fs.writeFileSync(path.join(rootDir, ".git"), "garbage\n", "utf8");
    const app = createApp(rootDir);

    const res = await request(app).get("/api/browse/git-summary");

    expect(res.status).toBe(500);
    expect(res.body.ok).toBe(false);
    expect(res.body.error).toContain("invalid gitfile format");
  });

  it("links the configured GitHub remote even when git config rewrites it with insteadOf", async () => {
    const rootDir = createTestRoot();
    const app = createApp(rootDir);
    fs.writeFileSync(path.join(rootDir, "a.txt"), "one\n", "utf8");
    initRepo(rootDir);
    runGit(rootDir, "add .");
    runGit(rootDir, 'commit -q -m "initial commit"');
    runGit(rootDir, "remote add origin git@github.com:acme/widgets.git");
    const savedEnv = {
      GIT_CONFIG_COUNT: process.env.GIT_CONFIG_COUNT,
      GIT_CONFIG_KEY_0: process.env.GIT_CONFIG_KEY_0,
      GIT_CONFIG_VALUE_0: process.env.GIT_CONFIG_VALUE_0,
    };
    process.env.GIT_CONFIG_COUNT = "1";
    process.env.GIT_CONFIG_KEY_0 = "url.https://mirror.example/.insteadOf";
    process.env.GIT_CONFIG_VALUE_0 = "git@github.com:";
    try {
      const res = await request(app).get("/api/browse/git-summary");
      expect(res.status).toBe(200);
      expect(res.body.repoSlug).toBe("acme/widgets");
      expect(res.body.repoUrl).toBe("https://github.com/acme/widgets");
    } finally {
      for (const [key, value] of Object.entries(savedEnv)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  it("summarizes a dirty repo with remote, changes, and commits", async () => {
    const rootDir = createTestRoot();
    const app = createApp(rootDir);
    fs.writeFileSync(path.join(rootDir, "a.txt"), "one\ntwo\n", "utf8");
    fs.writeFileSync(path.join(rootDir, "del.txt"), "bye\n", "utf8");
    initRepo(rootDir);
    runGit(rootDir, "add .");
    runGit(rootDir, 'commit -q -m "initial commit"');
    runGit(rootDir, "remote add origin git@github.com:acme/widgets.git");
    fs.writeFileSync(path.join(rootDir, "a.txt"), "one\nchanged\nthree\n", "utf8");
    fs.rmSync(path.join(rootDir, "del.txt"));
    fs.writeFileSync(path.join(rootDir, "new.txt"), "fresh\n", "utf8");
    fs.writeFileSync(path.join(rootDir, "added.txt"), "staged\n", "utf8");
    runGit(rootDir, "add added.txt");

    const res = await request(app).get("/api/browse/git-summary");

    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.isRepo).toBe(true);
    expect(res.body.branch).toBe("main");
    expect(res.body.repoSlug).toBe("acme/widgets");
    expect(res.body.repoUrl).toBe("https://github.com/acme/widgets");
    expect(res.body.hasUpstream).toBe(false);
    expect(res.body.syncState).toBe("no-upstream");
    expect(res.body.isDirty).toBe(true);
    expect(res.body.changedFilesCount).toBe(4);
    const byPath = new Map(
      res.body.changedFiles.map((entry) => [entry.path, entry]),
    );
    expect(byPath.get("a.txt").statusKind).toBe("M");
    expect(byPath.get("a.txt").addedLines).toBe(2);
    expect(byPath.get("a.txt").deletedLines).toBe(1);
    expect(byPath.get("del.txt").statusKind).toBe("D");
    expect(byPath.get("new.txt").statusKind).toBe("U");
    expect(byPath.get("added.txt").statusKind).toBe("U");
    expect(res.body.commits.length).toBe(1);
    expect(res.body.commits[0].message).toBe("initial commit");
    expect(res.body.commits[0].url).toContain(
      "https://github.com/acme/widgets/commit/",
    );
    expect(res.body.commits[0].timestamp).toBeGreaterThan(0);
  });

  it("prefers the GITHUB_WORKSPACE_REPO env slug", async () => {
    const rootDir = createTestRoot();
    const app = createApp(rootDir);
    fs.writeFileSync(path.join(rootDir, "a.txt"), "hi\n", "utf8");
    initRepo(rootDir);
    runGit(rootDir, "add .");
    runGit(rootDir, 'commit -q -m "env commit"');
    process.env.GITHUB_WORKSPACE_REPO =
      "https://github.com/env-owner/env-repo.git";

    const res = await request(app).get("/api/browse/git-summary");

    expect(res.status).toBe(200);
    expect(res.body.repoSlug).toBe("env-owner/env-repo");
    expect(res.body.commits[0].url).toContain(
      "https://github.com/env-owner/env-repo/commit/",
    );
  });

  it("handles repos with no commits and no remote", async () => {
    const rootDir = createTestRoot();
    const app = createApp(rootDir);
    initRepo(rootDir);
    fs.writeFileSync(path.join(rootDir, "untracked.txt"), "hi\n", "utf8");

    const res = await request(app).get("/api/browse/git-summary");

    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.isRepo).toBe(true);
    expect(res.body.repoSlug).toBe("");
    expect(res.body.repoUrl).toBe("");
    expect(res.body.commits).toEqual([]);
    expect(res.body.isDirty).toBe(true);
  });
});

describe("server/routes/browse git-diff", () => {
  it("requires a non-empty path", async () => {
    const rootDir = createTestRoot();
    const app = createApp(rootDir);

    const res = await request(app).get("/api/browse/git-diff");

    expect(res.status).toBe(400);
    expect(res.body).toEqual({ ok: false, error: "path is required" });
  });

  it("rejects diffs outside git repositories", async () => {
    const rootDir = createTestRoot();
    fs.writeFileSync(path.join(rootDir, "file.txt"), "hi\n", "utf8");
    const app = createApp(rootDir);

    const res = await request(app)
      .get("/api/browse/git-diff")
      .query({ path: "file.txt" });

    expect(res.status).toBe(400);
    expect(res.body).toEqual({ ok: false, error: "No git repo at this root" });
  });

  it("returns diffs for modified tracked files", async () => {
    const rootDir = createTestRoot();
    const app = createApp(rootDir);
    fs.writeFileSync(path.join(rootDir, "a.txt"), "before\n", "utf8");
    initRepo(rootDir);
    runGit(rootDir, "add .");
    runGit(rootDir, 'commit -q -m "initial"');
    fs.writeFileSync(path.join(rootDir, "a.txt"), "after\n", "utf8");

    const res = await request(app)
      .get("/api/browse/git-diff")
      .query({ path: "a.txt" });

    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.path).toBe("a.txt");
    expect(res.body.statusKind).toBe("M");
    expect(res.body.isDeleted).toBe(false);
    expect(res.body.content).toContain("diff --git");
    expect(res.body.content).toContain("+after");
  });

  it("returns diffs for untracked files via no-index", async () => {
    const rootDir = createTestRoot();
    const app = createApp(rootDir);
    fs.writeFileSync(path.join(rootDir, "a.txt"), "committed\n", "utf8");
    initRepo(rootDir);
    runGit(rootDir, "add .");
    runGit(rootDir, 'commit -q -m "initial"');
    fs.writeFileSync(path.join(rootDir, "new.txt"), "fresh\n", "utf8");

    const res = await request(app)
      .get("/api/browse/git-diff")
      .query({ path: "new.txt" });

    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.statusKind).toBe("U");
    expect(res.body.isDeleted).toBe(false);
    expect(res.body.content).toContain("+fresh");
    expect(res.body.content).not.toContain(rootDir);
  });

  it("marks deleted tracked files in diffs", async () => {
    const rootDir = createTestRoot();
    const app = createApp(rootDir);
    fs.writeFileSync(path.join(rootDir, "gone.txt"), "bye\n", "utf8");
    initRepo(rootDir);
    runGit(rootDir, "add .");
    runGit(rootDir, 'commit -q -m "initial"');
    fs.rmSync(path.join(rootDir, "gone.txt"));

    const res = await request(app)
      .get("/api/browse/git-diff")
      .query({ path: "gone.txt" });

    expect(res.status).toBe(200);
    expect(res.body.statusKind).toBe("D");
    expect(res.body.isDeleted).toBe(true);
    expect(res.body.content).toContain("-bye");
  });

  it("returns 500 when the diff command fails", async () => {
    const rootDir = createTestRoot();
    const app = createApp(rootDir);
    initRepo(rootDir);
    fs.writeFileSync(path.join(rootDir, "staged.txt"), "hi\n", "utf8");
    runGit(rootDir, "add staged.txt");

    const res = await request(app)
      .get("/api/browse/git-diff")
      .query({ path: "staged.txt" });

    expect(res.status).toBe(500);
    expect(res.body.ok).toBe(false);
    expect(res.body.error).toBeTruthy();
  });
});

describe("server/routes/browse git-sync", () => {
  // Issue #140: the Sync button runs the shared engine (`alphaclaw git-sync
  // --json --trigger manual`) and maps its result; the engine itself is
  // covered by git-sync-real-git.test.js.
  const createSyncApp = (rootDir, result) => {
    const runGitSync = vi.fn(async () => result);
    const app = express();
    app.use(express.json());
    registerBrowseRoutes({ app, fs, kRootDir: rootDir, runGitSync });
    return { app, runGitSync };
  };
  const repoRoot = () => {
    const rootDir = createTestRoot();
    initRepo(rootDir);
    return rootDir;
  };

  it("runs the engine with the manual trigger and returns its success", async () => {
    const rootDir = repoRoot();
    const { app, runGitSync } = createSyncApp(rootDir, {
      outcome: "ok",
      code: "ok",
      message: "Synced abc1234 to GitHub",
      committed: true,
      pushed: true,
      shortHash: "abc1234",
      paths: ["a.txt"],
    });

    const res = await request(app).post("/api/browse/git-sync").send({ message: "remote sync" });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      ok: true,
      outcome: "ok",
      code: "ok",
      committed: true,
      pushed: true,
      shortHash: "abc1234",
      paths: ["a.txt"],
      message: "Synced abc1234 to GitHub",
    });
    expect(runGitSync).toHaveBeenCalledWith({
      message: "remote sync",
      trigger: "manual",
    });
  });

  it("reports a live-tree-behind warning as a success with its outcome", async () => {
    const { app } = createSyncApp(repoRoot(), {
      outcome: "warning",
      code: "live_tree_behind",
      message: "Pushed, but files on this box are behind GitHub",
      committed: true,
      pushed: true,
      shortHash: "abc1234",
      paths: ["notes.md"],
    });
    const res = await request(app).post("/api/browse/git-sync").send({});
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: true, outcome: "warning", code: "live_tree_behind", paths: ["notes.md"] });
  });

  it("answers 200 with the off sentence when ALPHACLAW_GIT_SYNC=off", async () => {
    const { app } = createSyncApp(repoRoot(), {
      outcome: "disabled",
      code: "disabled",
      message: "Git sync is off (ALPHACLAW_GIT_SYNC=off)",
      committed: false,
      pushed: false,
      shortHash: "",
      paths: [],
    });
    const res = await request(app).post("/api/browse/git-sync").send({});
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: true, outcome: "disabled", code: "disabled", message: "Git sync is off (ALPHACLAW_GIT_SYNC=off)" });
  });

  it("maps refusals to 409 with the code and the action as hint", async () => {
    const { app } = createSyncApp(repoRoot(), {
      outcome: "refused",
      code: "lock_timeout",
      message: "Git sync skipped: another git writer held the writer lock",
      action: "The next run retries.",
    });
    const res = await request(app).post("/api/browse/git-sync").send({});
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({
      ok: false,
      code: "lock_timeout",
      outcome: "refused",
      error: "Git sync skipped: another git writer held the writer lock",
      hint: "The next run retries.",
    });
  });

  it("maps not_configured to 400 and other failures to 500", async () => {
    const missing = createSyncApp(repoRoot(), { outcome: "failed", code: "not_configured", message: "Git sync is not configured" });
    expect((await request(missing.app).post("/api/browse/git-sync").send({})).status).toBe(400);
    const failed = createSyncApp(repoRoot(), { outcome: "failed", code: "push_failed", message: "Git sync could not push to GitHub" });
    const res = await request(failed.app).post("/api/browse/git-sync").send({});
    expect(res.status).toBe(500);
    expect(res.body.error).toBe("Git sync could not push to GitHub");
  });
});

describe("server/routes/browse write edge cases", () => {
  it("rejects path traversal on write", async () => {
    const rootDir = createTestRoot();
    const app = createApp(rootDir);

    const res = await request(app)
      .put("/api/browse/write")
      .send({ path: "../outside.txt", content: "x" });

    expect(res.status).toBe(400);
    expect(res.body.error).toContain("Path must stay within");
  });

  it("rejects non-string content", async () => {
    const rootDir = createTestRoot();
    fs.writeFileSync(path.join(rootDir, "f.txt"), "hi\n", "utf8");
    const app = createApp(rootDir);

    const res = await request(app)
      .put("/api/browse/write")
      .send({ path: "f.txt", content: 42 });

    expect(res.status).toBe(400);
    expect(res.body).toEqual({ ok: false, error: "content must be a string" });
  });

  it("rejects writes to directories", async () => {
    const rootDir = createTestRoot();
    fs.mkdirSync(path.join(rootDir, "folder"));
    const app = createApp(rootDir);

    const res = await request(app)
      .put("/api/browse/write")
      .send({ path: "folder", content: "x" });

    expect(res.status).toBe(400);
    expect(res.body).toEqual({ ok: false, error: "Path is not a file" });
  });

  it("returns 500 when the write target does not exist", async () => {
    const rootDir = createTestRoot();
    const app = createApp(rootDir);

    const res = await request(app)
      .put("/api/browse/write")
      .send({ path: "missing.txt", content: "x" });

    expect(res.status).toBe(500);
    expect(res.body.ok).toBe(false);
  });
});

describe("server/routes/browse create-file", () => {
  it("requires a path", async () => {
    const rootDir = createTestRoot();
    const app = createApp(rootDir);

    const res = await request(app).post("/api/browse/create-file").send({});

    expect(res.status).toBe(400);
    expect(res.body).toEqual({ ok: false, error: "path is required" });
  });

  it("rejects path traversal", async () => {
    const rootDir = createTestRoot();
    const app = createApp(rootDir);

    const res = await request(app)
      .post("/api/browse/create-file")
      .send({ path: "../outside.txt" });

    expect(res.status).toBe(400);
    expect(res.body.error).toContain("Path must stay within");
  });

  it("rejects creation in locked paths", async () => {
    const rootDir = createTestRoot();
    const app = createApp(rootDir);

    const res = await request(app)
      .post("/api/browse/create-file")
      .send({ path: "skills/gog-cli/new.txt" });

    expect(res.status).toBe(403);
    expect(res.body).toEqual({
      ok: false,
      error: "Cannot create files in a locked path.",
    });
  });

  it("rejects creation over existing paths", async () => {
    const rootDir = createTestRoot();
    fs.writeFileSync(path.join(rootDir, "exists.txt"), "hi\n", "utf8");
    const app = createApp(rootDir);

    const res = await request(app)
      .post("/api/browse/create-file")
      .send({ path: "exists.txt" });

    expect(res.status).toBe(409);
    expect(res.body).toEqual({
      ok: false,
      error: "A file or folder already exists at this path",
    });
  });

  it("creates empty files with parent directories", async () => {
    const rootDir = createTestRoot();
    const app = createApp(rootDir);

    const res = await request(app)
      .post("/api/browse/create-file")
      .send({ path: "nested/dir/new.txt" });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, path: "nested/dir/new.txt" });
    expect(fs.readFileSync(path.join(rootDir, "nested/dir/new.txt"), "utf8")).toBe(
      "",
    );
  });

  it("returns 500 when a parent path is a file", async () => {
    const rootDir = createTestRoot();
    fs.writeFileSync(path.join(rootDir, "blocker.txt"), "hi\n", "utf8");
    const app = createApp(rootDir);

    const res = await request(app)
      .post("/api/browse/create-file")
      .send({ path: "blocker.txt/child.txt" });

    expect(res.status).toBe(500);
    expect(res.body.ok).toBe(false);
  });
});

describe("server/routes/browse create-folder", () => {
  it("requires a path", async () => {
    const rootDir = createTestRoot();
    const app = createApp(rootDir);

    const res = await request(app).post("/api/browse/create-folder").send({});

    expect(res.status).toBe(400);
    expect(res.body).toEqual({ ok: false, error: "path is required" });
  });

  it("rejects path traversal", async () => {
    const rootDir = createTestRoot();
    const app = createApp(rootDir);

    const res = await request(app)
      .post("/api/browse/create-folder")
      .send({ path: "../outside" });

    expect(res.status).toBe(400);
    expect(res.body.error).toContain("Path must stay within");
  });

  it("rejects creation in locked paths", async () => {
    const rootDir = createTestRoot();
    const app = createApp(rootDir);

    const res = await request(app)
      .post("/api/browse/create-folder")
      .send({ path: "skills/gog-cli/subdir" });

    expect(res.status).toBe(403);
    expect(res.body).toEqual({
      ok: false,
      error: "Cannot create folders in a locked path.",
    });
  });

  it("rejects creation over existing paths", async () => {
    const rootDir = createTestRoot();
    fs.mkdirSync(path.join(rootDir, "exists"));
    const app = createApp(rootDir);

    const res = await request(app)
      .post("/api/browse/create-folder")
      .send({ path: "exists" });

    expect(res.status).toBe(409);
    expect(res.body).toEqual({
      ok: false,
      error: "A file or folder already exists at this path",
    });
  });

  it("creates nested folders", async () => {
    const rootDir = createTestRoot();
    const app = createApp(rootDir);

    const res = await request(app)
      .post("/api/browse/create-folder")
      .send({ path: "nested/newdir" });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, path: "nested/newdir" });
    expect(fs.statSync(path.join(rootDir, "nested/newdir")).isDirectory()).toBe(
      true,
    );
  });

  it("returns 500 when a parent path is a file", async () => {
    const rootDir = createTestRoot();
    fs.writeFileSync(path.join(rootDir, "blocker.txt"), "hi\n", "utf8");
    const app = createApp(rootDir);

    const res = await request(app)
      .post("/api/browse/create-folder")
      .send({ path: "blocker.txt/subdir" });

    expect(res.status).toBe(500);
    expect(res.body.ok).toBe(false);
  });
});

describe("server/routes/browse move", () => {
  it("requires from and to", async () => {
    const rootDir = createTestRoot();
    const app = createApp(rootDir);

    const res = await request(app)
      .post("/api/browse/move")
      .send({ from: "only-from.txt" });

    expect(res.status).toBe(400);
    expect(res.body).toEqual({ ok: false, error: "from and to are required" });
  });

  it("rejects traversal in the source path", async () => {
    const rootDir = createTestRoot();
    const app = createApp(rootDir);

    const res = await request(app)
      .post("/api/browse/move")
      .send({ from: "../outside.txt", to: "in.txt" });

    expect(res.status).toBe(400);
    expect(res.body.error).toContain("Path must stay within");
  });

  it("rejects traversal in the destination path", async () => {
    const rootDir = createTestRoot();
    const app = createApp(rootDir);

    const res = await request(app)
      .post("/api/browse/move")
      .send({ from: "in.txt", to: "../outside.txt" });

    expect(res.status).toBe(400);
    expect(res.body.error).toContain("Path must stay within");
  });

  it("rejects moving protected paths", async () => {
    const rootDir = createTestRoot();
    fs.writeFileSync(path.join(rootDir, "openclaw.json"), "{}\n", "utf8");
    const app = createApp(rootDir);

    const res = await request(app)
      .post("/api/browse/move")
      .send({ from: "openclaw.json", to: "renamed.json" });

    expect(res.status).toBe(403);
    expect(res.body).toEqual({
      ok: false,
      error: "Source path is protected and cannot be moved.",
    });
  });

  it("rejects moving locked paths", async () => {
    const rootDir = createTestRoot();
    const app = createApp(rootDir);

    const res = await request(app)
      .post("/api/browse/move")
      .send({ from: "hooks/bootstrap/AGENTS.md", to: "AGENTS-copy.md" });

    expect(res.status).toBe(403);
    expect(res.body).toEqual({
      ok: false,
      error: "Source path is protected and cannot be moved.",
    });
  });

  it("rejects moving into locked paths", async () => {
    const rootDir = createTestRoot();
    fs.writeFileSync(path.join(rootDir, "note.txt"), "hi\n", "utf8");
    const app = createApp(rootDir);

    const res = await request(app)
      .post("/api/browse/move")
      .send({ from: "note.txt", to: "skills/gog-cli/note.txt" });

    expect(res.status).toBe(403);
    expect(res.body).toEqual({
      ok: false,
      error: "Cannot move into a locked path.",
    });
  });

  it("returns 404 when the source does not exist", async () => {
    const rootDir = createTestRoot();
    const app = createApp(rootDir);

    const res = await request(app)
      .post("/api/browse/move")
      .send({ from: "missing.txt", to: "dest.txt" });

    expect(res.status).toBe(404);
    expect(res.body).toEqual({ ok: false, error: "Source path does not exist" });
  });

  it("returns 409 when the destination exists", async () => {
    const rootDir = createTestRoot();
    fs.writeFileSync(path.join(rootDir, "src.txt"), "src\n", "utf8");
    fs.writeFileSync(path.join(rootDir, "dst.txt"), "dst\n", "utf8");
    const app = createApp(rootDir);

    const res = await request(app)
      .post("/api/browse/move")
      .send({ from: "src.txt", to: "dst.txt" });

    expect(res.status).toBe(409);
    expect(res.body).toEqual({
      ok: false,
      error: "A file or folder already exists at the destination",
    });
  });

  it("moves files into new directories", async () => {
    const rootDir = createTestRoot();
    fs.writeFileSync(path.join(rootDir, "m1.txt"), "payload\n", "utf8");
    const app = createApp(rootDir);

    const res = await request(app)
      .post("/api/browse/move")
      .send({ from: "m1.txt", to: "sub/m2.txt" });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, from: "m1.txt", to: "sub/m2.txt" });
    expect(fs.existsSync(path.join(rootDir, "m1.txt"))).toBe(false);
    expect(fs.readFileSync(path.join(rootDir, "sub/m2.txt"), "utf8")).toBe(
      "payload\n",
    );
  });

  it("returns 500 when the rename fails", async () => {
    const rootDir = createTestRoot();
    fs.mkdirSync(path.join(rootDir, "mvdir"));
    const app = createApp(rootDir);

    const res = await request(app)
      .post("/api/browse/move")
      .send({ from: "mvdir", to: "mvdir/inner" });

    expect(res.status).toBe(500);
    expect(res.body.ok).toBe(false);
  });
});

describe("server/routes/browse delete edge cases", () => {
  it("rejects path traversal on delete", async () => {
    const rootDir = createTestRoot();
    const app = createApp(rootDir);

    const res = await request(app)
      .delete("/api/browse/delete")
      .send({ path: "../outside.txt" });

    expect(res.status).toBe(400);
    expect(res.body.error).toContain("Path must stay within");
  });

  it("returns 404 for missing paths", async () => {
    const rootDir = createTestRoot();
    const app = createApp(rootDir);

    const res = await request(app)
      .delete("/api/browse/delete")
      .send({ path: "missing.txt" });

    expect(res.status).toBe(404);
    expect(res.body).toEqual({ ok: false, error: "Path does not exist" });
  });

  it("rejects paths that are neither files nor folders", async () => {
    const rootDir = createTestRoot();
    const fifoPath = path.join(rootDir, "pipe.fifo");
    try {
      execSync(`mkfifo "${fifoPath}"`);
    } catch {
      // mkfifo unavailable on this platform.
      return;
    }
    const app = createApp(rootDir);

    const res = await request(app)
      .delete("/api/browse/delete")
      .send({ path: "pipe.fifo" });

    expect(res.status).toBe(400);
    expect(res.body).toEqual({
      ok: false,
      error: "Path is not a file or folder",
    });
  });

  it("returns 500 when deletion fails", async () => {
    const rootDir = createTestRoot();
    const lockedDir = path.join(rootDir, "ro");
    fs.mkdirSync(lockedDir);
    fs.writeFileSync(path.join(lockedDir, "child.txt"), "hi\n", "utf8");
    const app = createApp(rootDir);

    // A read-only parent directory cannot deny the unlink under root or
    // CAP_DAC_OVERRIDE sandboxes — inject the EACCES at the injected-fs
    // seam the route deletes through instead.
    const rmSpy = vi.spyOn(fs, "rmSync").mockImplementation(() => {
      throw Object.assign(
        new Error("EACCES: permission denied, unlink 'ro/child.txt'"),
        { code: "EACCES" },
      );
    });

    try {
      const res = await request(app)
        .delete("/api/browse/delete")
        .send({ path: "ro/child.txt" });

      expect(res.status).toBe(500);
      expect(res.body.ok).toBe(false);
    } finally {
      rmSpy.mockRestore();
    }
  });
});

describe("server/routes/browse restore edge cases", () => {
  it("rejects path traversal on restore", async () => {
    const rootDir = createTestRoot();
    const app = createApp(rootDir);

    const res = await request(app)
      .post("/api/browse/restore")
      .send({ path: "../outside.txt" });

    expect(res.status).toBe(400);
    expect(res.body.error).toContain("Path must stay within");
  });

  it("requires a non-empty path", async () => {
    const rootDir = createTestRoot();
    const app = createApp(rootDir);

    const res = await request(app)
      .post("/api/browse/restore")
      .send({ path: "" });

    expect(res.status).toBe(400);
    expect(res.body).toEqual({ ok: false, error: "path is required" });
  });

  it("returns 500 when both restore and checkout fail", async () => {
    const rootDir = createTestRoot();
    const app = createApp(rootDir);
    fs.writeFileSync(path.join(rootDir, "a.txt"), "hi\n", "utf8");
    initRepo(rootDir);
    runGit(rootDir, "add .");
    runGit(rootDir, 'commit -q -m "initial"');

    const res = await request(app)
      .post("/api/browse/restore")
      .send({ path: "never-tracked.txt" });

    expect(res.status).toBe(500);
    expect(res.body.ok).toBe(false);
    expect(res.body.error).toContain("pathspec");
  });
});

describe("server/routes/browse git helpers", () => {
  const {
    runGitCommand,
    runGitCommandWithExitCode,
    parseGithubRepoSlug,
    normalizeChangedPath,
    parseBranchTracking,
  } = require("../../lib/server/routes/browse/git");

  it("parses github repo slugs from ssh and https urls", () => {
    expect(parseGithubRepoSlug("")).toBe("");
    expect(parseGithubRepoSlug("git@github.com:acme/widgets.git")).toBe(
      "acme/widgets",
    );
    expect(parseGithubRepoSlug("https://github.com/acme/widgets")).toBe(
      "acme/widgets",
    );
    expect(parseGithubRepoSlug("ssh://git@github.com/acme/widgets.git")).toBe(
      "acme/widgets",
    );
    expect(parseGithubRepoSlug("acme/widgets")).toBe("acme/widgets");
  });

  it("strips credentials from https remotes and rejects non-GitHub remotes", () => {
    expect(
      parseGithubRepoSlug("https://x-access-token:secret@github.com/acme/widgets.git"),
    ).toBe("acme/widgets");
    expect(parseGithubRepoSlug("https://git.capy.ai/acme/widgets.git")).toBe("");
    expect(parseGithubRepoSlug("git@gitlab.com:acme/widgets.git")).toBe("");
    expect(parseGithubRepoSlug("https://github.com/acme/widgets/tree/main")).toBe("");
  });

  it("normalizes changed paths including renames", () => {
    expect(normalizeChangedPath("")).toBe("");
    expect(normalizeChangedPath("plain.txt")).toBe("plain.txt");
    expect(normalizeChangedPath("old.txt -> new.txt")).toBe("new.txt");
  });

  it("parses branch tracking states", () => {
    expect(parseBranchTracking("")).toEqual(
      expect.objectContaining({
        branch: "unknown",
        hasUpstream: false,
        syncState: "no-upstream",
      }),
    );
    expect(parseBranchTracking("## main...origin/main")).toEqual(
      expect.objectContaining({
        branch: "main",
        upstreamBranch: "origin/main",
        hasUpstream: true,
        syncState: "up-to-date",
      }),
    );
    expect(parseBranchTracking("## main...origin/main [ahead 2]")).toEqual(
      expect.objectContaining({ aheadCount: 2, syncState: "ahead" }),
    );
    expect(parseBranchTracking("## main...origin/main [behind 3]")).toEqual(
      expect.objectContaining({ behindCount: 3, syncState: "behind" }),
    );
    expect(
      parseBranchTracking("## main...origin/main [ahead 1, behind 2]"),
    ).toEqual(
      expect.objectContaining({
        aheadCount: 1,
        behindCount: 2,
        syncState: "diverged",
      }),
    );
    expect(parseBranchTracking("## main...origin/main [gone]")).toEqual(
      expect.objectContaining({
        upstreamGone: true,
        syncState: "upstream-gone",
      }),
    );
  });

  it("runs git commands and reports success and failure", async () => {
    const rootDir = createTestRoot();
    const versionResult = await runGitCommandWithExitCode(
      ["--version"],
      rootDir,
    );
    expect(versionResult.ok).toBe(true);
    expect(versionResult.exitCode).toBe(0);
    expect(versionResult.stdout).toContain("git version");

    const failResult = await runGitCommand(["definitely-not-a-command"], rootDir);
    expect(failResult.ok).toBe(false);
    expect(failResult.error).toBeTruthy();
  });

  it("normalizes non-integer exit codes from spawn failures", async () => {
    const result = await runGitCommandWithExitCode(
      ["status"],
      path.join(os.tmpdir(), "alphaclaw-definitely-missing-cwd"),
    );
    expect(result.ok).toBe(false);
    expect(result.exitCode).toBe(1);
    expect(result.error).toBeTruthy();
  });
});

// Preview size gates on /api/browse/read: oversized files get 413 instead of
// being base64/utf8-inlined into a JSON response (an OOM vector on small
// instances). Sparse files via ftruncateSync make the >5MB/>20MB fixtures
// instant and permission-independent.
describe("server/routes/browse preview size gates", () => {
  const kMaxTextPreviewBytes = 5 * 1024 * 1024;
  const kMaxMediaPreviewBytes = 20 * 1024 * 1024;

  const createSparseFile = (rootDir, name, sizeBytes, leadingContent = "") => {
    const filePath = path.join(rootDir, name);
    fs.writeFileSync(filePath, leadingContent, "utf8");
    const fd = fs.openSync(filePath, "r+");
    try {
      fs.ftruncateSync(fd, sizeBytes);
    } finally {
      fs.closeSync(fd);
    }
    expect(fs.statSync(filePath).size).toBe(sizeBytes);
    return filePath;
  };

  it("returns 413 for a text file just over the 5MB preview limit", async () => {
    const rootDir = createTestRoot();
    // Leading non-NUL text keeps the binary sniffer (first 512 bytes) from
    // classifying the sparse file as binary — it must reach the TEXT gate.
    createSparseFile(rootDir, "big.txt", kMaxTextPreviewBytes + 1, "a".repeat(512));
    const app = createApp(rootDir);

    const res = await request(app)
      .get("/api/browse/read")
      .query({ path: "big.txt" });

    expect(res.status).toBe(413);
    expect(res.body).toEqual({ ok: false, error: "File too large to preview" });
  });

  it("returns 413 for an image just over the 20MB media preview limit", async () => {
    const rootDir = createTestRoot();
    // All-sparse (NUL) leading bytes: classified binary, .png maps to an
    // image mime type, so this exercises the MEDIA gate.
    createSparseFile(rootDir, "big.png", kMaxMediaPreviewBytes + 1);
    const app = createApp(rootDir);

    const res = await request(app)
      .get("/api/browse/read")
      .query({ path: "big.png" });

    expect(res.status).toBe(413);
    expect(res.body).toEqual({ ok: false, error: "File too large to preview" });
  });

  it("previews a text file at exactly the 5MB limit", async () => {
    const rootDir = createTestRoot();
    createSparseFile(rootDir, "fits.txt", kMaxTextPreviewBytes, "a".repeat(512));
    const app = createApp(rootDir);

    const res = await request(app)
      .get("/api/browse/read")
      .query({ path: "fits.txt" });

    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.kind).toBe("text");
    expect(res.body.content.startsWith("a".repeat(512))).toBe(true);
  });
});

// Fix wave F147/F148/F152/F153: root-path mutations, ancestor moves/deletes,
// atomic writes, and server-side restart marking.
describe("server/routes/browse fix-wave hardening", () => {
  const createHardenedApp = (kRootDir) => {
    const marked = [];
    const app = express();
    app.use(express.json());
    registerBrowseRoutes({
      app,
      fs,
      kRootDir,
      restartRequiredState: { markRequired: (reason) => marked.push(reason) },
    });
    return { app, marked };
  };

  const seedRoot = () => {
    const root = createTestRoot();
    fs.mkdirSync(path.join(root, "skills", "gog-cli"), { recursive: true });
    fs.writeFileSync(path.join(root, "skills", "gog-cli", "SKILL.md"), "locked");
    fs.mkdirSync(path.join(root, "skills", "notes"), { recursive: true });
    fs.writeFileSync(path.join(root, "skills", "notes", "a.md"), "note");
    fs.mkdirSync(path.join(root, "hooks", "bootstrap"), { recursive: true });
    fs.writeFileSync(path.join(root, "hooks", "bootstrap", "AGENTS.md"), "locked");
    fs.mkdirSync(path.join(root, ".alphaclaw"), { recursive: true });
    fs.writeFileSync(path.join(root, ".alphaclaw", "agent-admin-token"), "tok");
    fs.writeFileSync(path.join(root, "openclaw.json"), "{}");
    fs.mkdirSync(path.join(root, "drafts"), { recursive: true });
    fs.writeFileSync(path.join(root, "drafts", "d.md"), "d");
    return root;
  };

  let warn;
  beforeEach(() => {
    warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  for (const rootValue of [undefined, "", ".", "./", "/"]) {
    it(`refuses to delete the root itself (path=${JSON.stringify(rootValue)}) and leaves the state dir intact`, async () => {
      const root = seedRoot();
      const { app } = createHardenedApp(root);
      const res = await request(app)
        .delete("/api/browse/delete")
        .send(rootValue === undefined ? {} : { path: rootValue });
      expect(res.status).toBe(400);
      expect(res.body).toEqual({ ok: false, error: "path is required" });
      expect(fs.existsSync(path.join(root, "openclaw.json"))).toBe(true);
      expect(fs.existsSync(path.join(root, "skills", "notes", "a.md"))).toBe(true);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("field=path reason=root_path"));
    });
  }

  it("refuses to move or write the root itself", async () => {
    const root = seedRoot();
    const { app } = createHardenedApp(root);
    expect((await request(app).post("/api/browse/move").send({ from: ".", to: "x" })).status).toBe(400);
    expect((await request(app).post("/api/browse/move").send({ from: "drafts", to: "/" })).status).toBe(400);
    expect((await request(app).put("/api/browse/write").send({ path: ".", content: "x" })).status).toBe(400);
    expect(fs.existsSync(path.join(root, "drafts", "d.md"))).toBe(true);
  });

  it("refuses to move or delete an ANCESTOR of a locked or protected path", async () => {
    const root = seedRoot();
    const { app } = createHardenedApp(root);
    for (const target of ["skills", "hooks", "hooks/bootstrap", ".alphaclaw"]) {
      const moved = await request(app).post("/api/browse/move").send({ from: target, to: "pub" });
      expect(moved.status, `move ${target}`).toBe(403);
      const deleted = await request(app).delete("/api/browse/delete").send({ path: target });
      expect(deleted.status, `delete ${target}`).toBe(403);
    }
    expect(fs.existsSync(path.join(root, ".alphaclaw", "agent-admin-token"))).toBe(true);
    expect(fs.existsSync(path.join(root, "skills", "gog-cli", "SKILL.md"))).toBe(true);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("reason=source_locked_or_protected"));
  });

  it("finds a protected entry inside an unrelated-looking folder via the on-disk walk", async () => {
    const root = seedRoot();
    // A nested copy of a locked path name under a folder that lexically
    // carries nothing (workspace/skills/gog-cli matches by suffix).
    fs.mkdirSync(path.join(root, "workspace", "skills", "gog-cli"), { recursive: true });
    fs.writeFileSync(path.join(root, "workspace", "skills", "gog-cli", "SKILL.md"), "x");
    const { app } = createHardenedApp(root);
    const res = await request(app).delete("/api/browse/delete").send({ path: "workspace" });
    expect(res.status).toBe(403);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("reason=contains_policy_path"));
  });

  it("still moves and deletes ordinary folders", async () => {
    const root = seedRoot();
    const { app, marked } = createHardenedApp(root);
    const moved = await request(app).post("/api/browse/move").send({ from: "drafts", to: "archive" });
    expect(moved.status).toBe(200);
    expect(moved.body).toEqual({ ok: true, from: "drafts", to: "archive" });
    const deleted = await request(app).delete("/api/browse/delete").send({ path: "archive" });
    expect(deleted.status).toBe(200);
    expect(marked).toEqual([]);
  });

  it("refuses a move onto a protected path or into a locked path", async () => {
    const root = seedRoot();
    fs.rmSync(path.join(root, "openclaw.json"));
    const { app } = createHardenedApp(root);
    const onto = await request(app).post("/api/browse/move").send({ from: "drafts/d.md", to: "openclaw.json" });
    expect(onto.status).toBe(403);
    expect(onto.body.error).toBe("Cannot move onto a protected path.");
    const into = await request(app).post("/api/browse/move").send({ from: "drafts/d.md", to: "skills/gog-cli/d.md" });
    expect(into.status).toBe(403);
    expect(into.body.error).toBe("Cannot move into a locked path.");
    expect(fs.existsSync(path.join(root, "openclaw.json"))).toBe(false);
  });

  it("resolves symlinks before the policy check (a link to a locked file cannot be deleted through the link)", async () => {
    const root = seedRoot();
    fs.symlinkSync(
      path.join(root, ".alphaclaw", "agent-admin-token"),
      path.join(root, "drafts", "innocent.txt"),
    );
    const { app } = createHardenedApp(root);
    const res = await request(app).delete("/api/browse/delete").send({ path: "drafts/innocent.txt" });
    expect(res.status).toBe(403);
    expect(fs.existsSync(path.join(root, ".alphaclaw", "agent-admin-token"))).toBe(true);
  });

  it("writes atomically (no temp left behind) and preserves the file mode", async () => {
    const root = seedRoot();
    const target = path.join(root, "drafts", "secret.md");
    fs.writeFileSync(target, "old", { mode: 0o600 });
    const { app } = createHardenedApp(root);
    const res = await request(app)
      .put("/api/browse/write")
      .send({ path: "drafts/secret.md", content: "new" });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, path: "drafts/secret.md" });
    expect(fs.readFileSync(target, "utf8")).toBe("new");
    if (process.platform !== "win32") {
      expect(fs.statSync(target).mode & 0o777).toBe(0o600);
    }
    expect(fs.readdirSync(path.join(root, "drafts")).filter((n) => n.endsWith(".tmp"))).toEqual([]);
  });

  it("records restart-required server-side for config and hook edits, only after success", async () => {
    const root = seedRoot();
    fs.mkdirSync(path.join(root, "hooks", "transforms"), { recursive: true });
    fs.writeFileSync(path.join(root, "hooks", "transforms", "t.js"), "x");
    const { app, marked } = createHardenedApp(root);

    const write = await request(app)
      .put("/api/browse/write")
      .send({ path: "openclaw.json", content: '{"a":1}' });
    expect(write.status).toBe(200);
    expect(write.body).toEqual({ ok: true, path: "openclaw.json", restartRequired: true });
    expect(marked).toEqual(["browse_edit"]);

    const del = await request(app).delete("/api/browse/delete").send({ path: "hooks/transforms/t.js" });
    expect(del.body.restartRequired).toBe(true);
    expect(marked).toHaveLength(2);

    // A plain note does not require a restart…
    const note = await request(app)
      .put("/api/browse/write")
      .send({ path: "skills/notes/a.md", content: "n2" });
    expect(note.body.restartRequired).toBeUndefined();
    // …and a FAILED config write never marks anything.
    const failed = await request(app)
      .put("/api/browse/write")
      .send({ path: "openclaw.json", content: 42 });
    expect(failed.status).toBe(400);
    expect(marked).toHaveLength(2);
  });
});
