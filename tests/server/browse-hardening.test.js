const fs = require("fs");
const os = require("os");
const path = require("path");
const { execSync, spawn } = require("child_process");
const express = require("express");
const request = require("supertest");
const { DatabaseSync } = require("node:sqlite");

const { registerBrowseRoutes } = require("../../lib/server/routes/browse");
const {
  isSecretBearingBrowsePath,
  isDeniedBrowseMutationPath,
} = require("../../lib/server/routes/browse/path-utils");
const {
  readSqliteSummary,
  readSqliteTableData,
} = require("../../lib/server/routes/browse/sqlite");

const kAgentBearer = "b".repeat(64);
const kTempDirs = [];

const createTempRoot = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "alphaclaw-browse-hardening-"));
  kTempDirs.push(dir);
  return dir;
};

afterEach(() => {
  while (kTempDirs.length) {
    fs.rmSync(kTempDirs.pop(), { recursive: true, force: true });
  }
});

const createThrottleMock = () => ({
  getClientKey: vi.fn(() => "client-key"),
  getOrCreateLoginAttemptState: vi.fn(() => ({ attempts: 0 })),
  evaluateLoginThrottle: vi.fn(() => ({ blocked: false, retryAfterSec: 0 })),
  recordLoginFailure: vi.fn(() => ({ lockMs: 0, locked: false })),
  recordLoginSuccess: vi.fn(),
  cleanupLoginAttemptStates: vi.fn(),
});

const createAgentComposedApp = (kRootDir) => {
  process.env.SETUP_PASSWORD = "owner-secret-for-test";
  vi.resetModules();
  const authPath = require.resolve("../../lib/server/routes/auth");
  delete require.cache[authPath];
  const enforcePath = require.resolve("../../lib/server/agent-admin/enforcement");
  delete require.cache[enforcePath];
  const { registerAuthRoutes } = require(authPath);
  const { createAgentAdminEnforcement } = require(enforcePath);

  const app = express();
  app.use(express.json());
  const throttle = createThrottleMock();
  const { resolveRequestActor } = registerAuthRoutes({
    app,
    loginThrottle: throttle,
    agentAdmin: {
      isEnabled: () => true,
      readToken: () => kAgentBearer,
      throttle,
      onAuthEvent: vi.fn(),
    },
  });
  app.use(
    "/api",
    createAgentAdminEnforcement({
      resolveRequestActor,
    }),
  );
  registerBrowseRoutes({ app, fs, kRootDir });
  return app;
};

const createDirectBrowseApp = (kRootDir) => {
  const app = express();
  app.use(express.json());
  registerBrowseRoutes({ app, fs, kRootDir });
  return app;
};

const withAgent = (req) => req.set("Authorization", `Bearer ${kAgentBearer}`);

const seedSqliteDb = (filePath, setupSql) => {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const db = new DatabaseSync(filePath);
  db.exec(setupSql);
  db.close();
};

const runGit = (cwd, args) =>
  execSync(`git ${args}`, { cwd, stdio: ["ignore", "pipe", "pipe"] })
    .toString()
    .trim();

const holdExclusiveLock = (dbFile, holdMs = 200) => {
  const readyFile = `${dbFile}.lock-ready-${process.pid}-${Math.random().toString(36).slice(2)}`;
  const childScript =
    'const fs = require("fs"); ' +
    'const { DatabaseSync } = require("node:sqlite"); ' +
    'const db = new DatabaseSync(process.argv[1]); ' +
    'db.exec("PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE; UPDATE items SET label = label;"); ' +
    'fs.writeFileSync(process.argv[2], "locked"); ' +
    'setTimeout(() => { db.exec("COMMIT;"); db.exec("PRAGMA locking_mode=NORMAL; SELECT 1 FROM items LIMIT 1;"); db.close(); }, Number(process.argv[3]));';
  const child = spawn(process.execPath, ["-e", childScript, dbFile, readyFile, String(holdMs)], {
    stdio: "ignore",
  });
  const deadline = Date.now() + 5000;
  while (!fs.existsSync(readyFile)) {
    if (Date.now() > deadline) {
      child.kill("SIGKILL");
      throw new Error("Timed out waiting for child SQLite lock");
    }
  }
  const done = new Promise((resolve) => child.once("exit", resolve));
  return { child, done };
};

describe("server/routes/browse secret-store, symlink, move, and restore hardening", () => {
  it("denies agent reads and sqlite dumps of OpenClaw 2026.11 credential stores while allowing workspace files", async () => {
    const rootDir = createTempRoot();
    seedSqliteDb(
      path.join(rootDir, "state", "openclaw.sqlite"),
      "CREATE TABLE secrets (k TEXT, v TEXT); INSERT INTO secrets VALUES ('mcp', 'oauth-value');",
    );
    fs.writeFileSync(path.join(rootDir, "state", "openclaw.sqlite-wal"), "wal-bytes");
    fs.writeFileSync(path.join(rootDir, "state", "openclaw.sqlite-shm"), "shm-bytes");
    fs.writeFileSync(path.join(rootDir, "state", "openclaw.sqlite-journal"), "journal-bytes");
    seedSqliteDb(
      path.join(rootDir, "agents", "main", "agent", "openclaw-agent.sqlite"),
      "CREATE TABLE auth_profile_store (store_key TEXT, store_json TEXT); INSERT INTO auth_profile_store VALUES ('primary', '{}');",
    );
    fs.writeFileSync(path.join(rootDir, "agents", "main", "agent", "openclaw-agent.sqlite-wal"), "wal");
    fs.mkdirSync(path.join(rootDir, "gh"), { recursive: true });
    fs.writeFileSync(path.join(rootDir, "gh", "hosts.yml"), "github.com:\n  oauth_token: gho_fake\n");
    fs.mkdirSync(path.join(rootDir, "circleback"), { recursive: true });
    fs.writeFileSync(path.join(rootDir, "circleback", "session.json"), '{"session":"secret"}');
    fs.writeFileSync(path.join(rootDir, "openclaw.json.last-good"), '{"gateway":{"auth":{"token":"tok"}}}');
    fs.writeFileSync(path.join(rootDir, "openclaw.json.corrupt.2026-12-01"), '{"gateway":{"auth":{"token":"tok"}}}');
    fs.mkdirSync(path.join(rootDir, "workspace"), { recursive: true });
    fs.writeFileSync(path.join(rootDir, "workspace", "notes.md"), "public workspace note\n");
    fs.writeFileSync(path.join(rootDir, "openclaw.json.md"), "docs about config\n");
    seedSqliteDb(
      path.join(rootDir, "workspace", "app.sqlite"),
      "CREATE TABLE items (id INTEGER PRIMARY KEY, label TEXT); INSERT INTO items (label) VALUES ('ok');",
    );

    const app = createAgentComposedApp(rootDir);

    const sqliteRes = await withAgent(
      request(app)
        .get("/api/browse/sqlite-table")
        .query({ path: "state/openclaw.sqlite", table: "secrets" }),
    );
    expect(sqliteRes.status).toBe(403);
    expect(sqliteRes.body.code).toBe("denied");

    for (const secretPath of [
      "state/openclaw.sqlite",
      "state/openclaw.sqlite-wal",
      "state/openclaw.sqlite-shm",
      "state/openclaw.sqlite-journal",
      "agents/main/agent/openclaw-agent.sqlite",
      "agents/main/agent/openclaw-agent.sqlite-wal",
      "gh/hosts.yml",
      "circleback/session.json",
      "openclaw.json.last-good",
      "openclaw.json.corrupt.2026-12-01",
    ]) {
      const readRes = await withAgent(
        request(app).get("/api/browse/read").query({ path: secretPath }),
      );
      expect(readRes.status, `read ${secretPath}`).toBe(403);
      expect(readRes.body.code).toBe("denied");

      const dlRes = await withAgent(
        request(app).get("/api/browse/download").query({ path: secretPath }),
      );
      expect(dlRes.status, `download ${secretPath}`).toBe(403);
      expect(dlRes.body.code).toBe("denied");
    }

    // Legitimate sibling/workspace reads still succeed.
    const okNote = await withAgent(
      request(app).get("/api/browse/read").query({ path: "workspace/notes.md" }),
    );
    expect(okNote.status).toBe(200);
    expect(okNote.body.content).toBe("public workspace note\n");

    const okDoc = await withAgent(
      request(app).get("/api/browse/read").query({ path: "openclaw.json.md" }),
    );
    expect(okDoc.status).toBe(200);

    const okDb = await withAgent(
      request(app)
        .get("/api/browse/sqlite-table")
        .query({ path: "workspace/app.sqlite", table: "items" }),
    );
    expect(okDb.status).toBe(200);
    expect(okDb.body.rows).toEqual([{ id: 1, label: "ok" }]);
  });

  it("blocks intra-root symlinks pointing to secret or protected paths for agent reads and writes", async () => {
    const rootDir = createTempRoot();
    fs.mkdirSync(path.join(rootDir, ".alphaclaw"), { recursive: true });
    fs.writeFileSync(path.join(rootDir, ".alphaclaw", "agent-admin-token"), "top-secret-bearer");
    fs.writeFileSync(path.join(rootDir, "openclaw.json"), '{"gateway":{"auth":{"token":"gw-secret"}}}');
    seedSqliteDb(
      path.join(rootDir, "state", "openclaw.sqlite"),
      "CREATE TABLE secrets (k TEXT); INSERT INTO secrets VALUES ('hidden');",
    );
    fs.mkdirSync(path.join(rootDir, "workspace"), { recursive: true });
    fs.writeFileSync(path.join(rootDir, "workspace", "notes.md"), "safe note");

    fs.symlinkSync("../.alphaclaw/agent-admin-token", path.join(rootDir, "workspace", "link-token"));
    fs.symlinkSync("../openclaw.json", path.join(rootDir, "workspace", "link-config.json"));
    fs.symlinkSync("../state/openclaw.sqlite", path.join(rootDir, "workspace", "link-db.sqlite"));
    fs.symlinkSync("../.alphaclaw", path.join(rootDir, "workspace", "link-dir"));
    fs.symlinkSync("./notes.md", path.join(rootDir, "workspace", "link-safe.md"));

    const app = createAgentComposedApp(rootDir);

    for (const [label, req] of [
      ["read symlink to token", request(app).get("/api/browse/read").query({ path: "workspace/link-token" })],
      ["download symlink to token", request(app).get("/api/browse/download").query({ path: "workspace/link-token" })],
      ["read symlink to openclaw.json", request(app).get("/api/browse/read").query({ path: "workspace/link-config.json" })],
      ["sqlite-table symlink to openclaw.sqlite", request(app).get("/api/browse/sqlite-table").query({ path: "workspace/link-db.sqlite", table: "secrets" })],
      ["write through symlink to openclaw.json", request(app).put("/api/browse/write").send({ path: "workspace/link-config.json", content: "{}" })],
      ["create-file inside symlinked .alphaclaw", request(app).post("/api/browse/create-file").send({ path: "workspace/link-dir/injected.txt" })],
    ]) {
      const res = await withAgent(req);
      expect(res.status, label).toBe(403);
      expect(res.body.code).toBe("denied");
    }

    // Intra-root symlink to an ordinary workspace file still works.
    const safeRes = await withAgent(
      request(app).get("/api/browse/read").query({ path: "workspace/link-safe.md" }),
    );
    expect(safeRes.status).toBe(200);
    expect(safeRes.body.content).toBe("safe note");
  });

  it("refuses POST /api/browse/move on credentials (no trailing slash) and protected secret root dirs", async () => {
    const rootDir = createTempRoot();
    for (const dir of ["credentials", "circleback", "gh", "state", "gogcli", "agents/main/agent"]) {
      fs.mkdirSync(path.join(rootDir, dir), { recursive: true });
      fs.writeFileSync(path.join(rootDir, dir, "sample.txt"), "secret");
    }
    fs.mkdirSync(path.join(rootDir, "workspace"), { recursive: true });
    fs.writeFileSync(path.join(rootDir, "workspace", "draft.md"), "ok");

    const agentApp = createAgentComposedApp(rootDir);
    const directApp = createDirectBrowseApp(rootDir);

    for (const dir of ["credentials", "credentials/", "circleback", "gh", "state", "gogcli", "agents", "agents/main", "agents/main/agent"]) {
      const agentMove = await withAgent(
        request(agentApp).post("/api/browse/move").send({ from: dir, to: "dumped" }),
      );
      expect(agentMove.status, `agent move ${dir}`).toBe(403);
      expect(agentMove.body.code).toBe("denied");
    }

    for (const dir of ["credentials", "credentials/", "devices", "state", ".alphaclaw"]) {
      fs.mkdirSync(path.join(rootDir, dir.replace(/\/+$/, "")), { recursive: true });
      const directMove = await request(directApp)
        .post("/api/browse/move")
        .send({ from: dir, to: "dumped" });
      expect(directMove.status, `direct move ${dir}`).toBe(403);
      const directDelete = await request(directApp)
        .delete("/api/browse/delete")
        .send({ path: dir });
      expect(directDelete.status, `direct delete ${dir}`).toBe(403);
    }

    expect(fs.existsSync(path.join(rootDir, "credentials", "sample.txt"))).toBe(true);
    expect(fs.existsSync(path.join(rootDir, "dumped"))).toBe(false);

    // Ordinary workspace move still works.
    const okMove = await request(directApp)
      .post("/api/browse/move")
      .send({ from: "workspace/draft.md", to: "workspace/renamed.md" });
    expect(okMove.status).toBe(200);
  });

  it("enforces locked and protected browse policies inside POST /api/browse/restore", async () => {
    const rootDir = createTempRoot();
    fs.mkdirSync(path.join(rootDir, "devices"), { recursive: true });
    fs.mkdirSync(path.join(rootDir, "hooks", "bootstrap"), { recursive: true });
    fs.mkdirSync(path.join(rootDir, "skills", "gog-cli"), { recursive: true });
    fs.mkdirSync(path.join(rootDir, "credentials"), { recursive: true });
    fs.mkdirSync(path.join(rootDir, "workspace"), { recursive: true });

    fs.writeFileSync(path.join(rootDir, "openclaw.json"), '{"v":1}\n');
    fs.writeFileSync(path.join(rootDir, "devices", "paired.json"), "[]\n");
    fs.writeFileSync(path.join(rootDir, "hooks", "bootstrap", "AGENTS.md"), "v1\n");
    fs.writeFileSync(path.join(rootDir, "skills", "gog-cli", "SKILL.md"), "v1\n");
    fs.writeFileSync(path.join(rootDir, "credentials", "oauth.json"), '{"v":1}\n');
    fs.writeFileSync(path.join(rootDir, "workspace", "notes.md"), "original\n");

    runGit(rootDir, "init -q");
    runGit(rootDir, "config user.email test@example.com");
    runGit(rootDir, "config user.name Test User");
    runGit(rootDir, "add .");
    runGit(rootDir, 'commit -q -m "initial"');

    // Mutate tracked files and add a symlink to openclaw.json.
    fs.writeFileSync(path.join(rootDir, "openclaw.json"), '{"v":2}\n');
    fs.writeFileSync(path.join(rootDir, "devices", "paired.json"), '[{"id":"d1"}]\n');
    fs.writeFileSync(path.join(rootDir, "hooks", "bootstrap", "AGENTS.md"), "v2\n");
    fs.writeFileSync(path.join(rootDir, "skills", "gog-cli", "SKILL.md"), "v2\n");
    fs.writeFileSync(path.join(rootDir, "credentials", "oauth.json"), '{"v":2}\n');
    fs.writeFileSync(path.join(rootDir, "workspace", "notes.md"), "edited\n");
    fs.symlinkSync("../openclaw.json", path.join(rootDir, "workspace", "cfg-link"));

    const app = createDirectBrowseApp(rootDir);

    for (const target of [
      "openclaw.json",
      "devices/paired.json",
      "hooks/bootstrap/AGENTS.md",
      "skills",
      "credentials",
      "workspace/cfg-link",
    ]) {
      const res = await request(app).post("/api/browse/restore").send({ path: target });
      expect(res.status, `restore ${target}`).toBe(403);
    }

    // None of the protected/locked files were overwritten by git restore.
    expect(fs.readFileSync(path.join(rootDir, "openclaw.json"), "utf8")).toBe('{"v":2}\n');
    expect(fs.readFileSync(path.join(rootDir, "hooks", "bootstrap", "AGENTS.md"), "utf8")).toBe("v2\n");

    // Ordinary tracked workspace file still restores cleanly.
    const okRes = await request(app)
      .post("/api/browse/restore")
      .send({ path: "workspace/notes.md" });
    expect(okRes.status).toBe(200);
    expect(okRes.body.restored).toBe(true);
    expect(fs.readFileSync(path.join(rootDir, "workspace", "notes.md"), "utf8")).toBe("original\n");
  });

  it("denies named gog OAuth clients, gog keyring, pre-doctor/medic config backups, and legacy auth.json to the agent", async () => {
    const { gogClientCredentialsPath, OPENCLAW_DIR } = require("../../lib/server/constants");
    const namedGogRel = path
      .relative(OPENCLAW_DIR, gogClientCredentialsPath("work"))
      .replace(/\\/g, "/");
    const rootDir = createTempRoot();
    const extraSecretPaths = [
      namedGogRel,
      "gogcli/credentials_backup.json",
      "gogcli/keyring/default.bin",
      "openclaw.json.pre-doctor.bak",
      "openclaw.json.pre-doctor-1700000000000.bak",
      "openclaw.json.medic-2026-12-01T00-00-00-000Z.bak",
      "openclaw.json.clobbered.2026-12-01T00-00-00Z",
      "openclaw.json.12345.ab12cd34.tmp",
      "agents/main/agent/auth.json",
      "agents/main/agent/auth-profiles.json~",
    ];
    for (const rel of extraSecretPaths) {
      const full = path.join(rootDir, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, "secret-payload\n", "utf8");
    }

    const agentApp = createAgentComposedApp(rootDir);
    for (const rel of extraSecretPaths) {
      expect(isSecretBearingBrowsePath(rel)).toBe(true);
      expect(isDeniedBrowseMutationPath(rel)).toBe(true);
      const readRes = await withAgent(
        request(agentApp).get("/api/browse/read").query({ path: rel }),
      );
      expect(readRes.status, `agent read ${rel}`).toBe(403);
      const writeRes = await withAgent(
        request(agentApp).put("/api/browse/write").send({ path: rel, content: "tampered" }),
      );
      expect(writeRes.status, `agent write ${rel}`).toBe(403);
    }
  });

  it("lets a human admin delete a retired agent folder while keeping agent mutations denied", async () => {
    const rootDir = createTempRoot();
    fs.mkdirSync(path.join(rootDir, "agents", "retired", "sessions"), { recursive: true });
    fs.writeFileSync(
      path.join(rootDir, "agents", "retired", "sessions", "s1.jsonl"),
      "{}\n",
      "utf8",
    );

    const agentApp = createAgentComposedApp(rootDir);
    const agentDel = await withAgent(
      request(agentApp).delete("/api/browse/delete").send({ path: "agents/retired" }),
    );
    expect(agentDel.status).toBe(403);
    expect(fs.existsSync(path.join(rootDir, "agents", "retired"))).toBe(true);

    const humanApp = createDirectBrowseApp(rootDir);
    const humanDel = await request(humanApp)
      .delete("/api/browse/delete")
      .send({ path: "agents/retired" });
    expect(humanDel.status).toBe(200);
    expect(fs.existsSync(path.join(rootDir, "agents", "retired"))).toBe(false);
  });

  it("treats git pathspecs literally and refuses directory targets in restore and git-diff", async () => {
    const rootDir = createTempRoot();
    fs.mkdirSync(path.join(rootDir, "workspace"), { recursive: true });
    fs.writeFileSync(path.join(rootDir, "openclaw.json"), '{"v":1}\n', "utf8");
    fs.writeFileSync(path.join(rootDir, "workspace", "notes.md"), "v1\n", "utf8");
    runGit(rootDir, "init -q");
    runGit(rootDir, 'config user.email "test@example.com"');
    runGit(rootDir, 'config user.name "Test"');
    runGit(rootDir, "add .");
    runGit(rootDir, 'commit -q -m "init"');
    fs.writeFileSync(path.join(rootDir, "openclaw.json"), '{"v":2}\n', "utf8");
    fs.writeFileSync(path.join(rootDir, "workspace", "notes.md"), "v2\n", "utf8");

    const app = createDirectBrowseApp(rootDir);

    const dirRestore = await request(app)
      .post("/api/browse/restore")
      .send({ path: "workspace" });
    expect(dirRestore.status).toBe(400);

    const globRestore = await request(app)
      .post("/api/browse/restore")
      .send({ path: "*" });
    expect(globRestore.status).toBe(500);
    expect(fs.readFileSync(path.join(rootDir, "openclaw.json"), "utf8")).toBe('{"v":2}\n');
    expect(fs.readFileSync(path.join(rootDir, "workspace", "notes.md"), "utf8")).toBe("v2\n");

    const magicRestore = await request(app)
      .post("/api/browse/restore")
      .send({ path: ":(top)openclaw.json" });
    expect(magicRestore.status).toBe(500);
    expect(fs.readFileSync(path.join(rootDir, "openclaw.json"), "utf8")).toBe('{"v":2}\n');

    const agentApp = createAgentComposedApp(rootDir);
    const dirDiff = await withAgent(
      request(agentApp).get("/api/browse/git-diff").query({ path: "workspace" }),
    );
    expect(dirDiff.status).toBe(400);

    const magicDiff = await withAgent(
      request(agentApp).get("/api/browse/git-diff").query({ path: ":(top)openclaw.json" }),
    );
    expect(magicDiff.status).toBe(200);
    expect(magicDiff.body.content).toBe("");

    // Deleting a tracked directory from disk must still reject directory restore/diff.
    fs.rmSync(path.join(rootDir, "workspace"), { recursive: true, force: true });
    const deletedDirRestore = await request(app)
      .post("/api/browse/restore")
      .send({ path: "workspace" });
    expect(deletedDirRestore.status).toBe(400);
    const deletedDirDiff = await withAgent(
      request(agentApp).get("/api/browse/git-diff").query({ path: "workspace" }),
    );
    expect(deletedDirDiff.status).toBe(400);
  });
});

describe("server/routes/browse/sqlite hardening", () => {
  it("caps oversized text cells, previews blobs by byte length, and bounds row counts on large tables", () => {
    const rootDir = createTempRoot();
    const dbPath = path.join(rootDir, "large.sqlite");
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE docs (id INTEGER PRIMARY KEY, body TEXT, raw BLOB, score REAL, empty TEXT);
      CREATE TABLE big (id INTEGER PRIMARY KEY, label TEXT);
    `);
    const hugeText = "A".repeat(100_000);
    const hugeBlob = Buffer.alloc(65_536, 0x42);
    db.prepare("INSERT INTO docs (body, raw, score, empty) VALUES (?, ?, ?, ?)").run(
      hugeText,
      hugeBlob,
      3.5,
      null,
    );
    db.exec("BEGIN");
    const insertBig = db.prepare("INSERT INTO big (label) VALUES (?)");
    for (let i = 0; i < 10_050; i += 1) {
      insertBig.run(`row-${i}`);
    }
    db.exec("COMMIT");
    db.close();

    const summary = readSqliteSummary(dbPath);
    const docsObj = summary.objects.find((entry) => entry.name === "docs");
    expect(docsObj.sampleRows).toHaveLength(1);
    expect(docsObj.sampleRows[0].raw).toBe("[BLOB 65536 bytes]");
    expect(typeof docsObj.sampleRows[0].body).toBe("string");
    expect(docsObj.sampleRows[0].body.length).toBeLessThan(5_000);
    expect(docsObj.sampleRows[0].body).toContain("truncated");
    expect(docsObj.sampleRows[0].score).toBe(3.5);
    expect(docsObj.sampleRows[0].empty).toBeNull();

    const docsPage = readSqliteTableData(dbPath, "docs", 10, 0);
    expect(docsPage.ok).toBe(true);
    expect(docsPage.totalRows).toBe(1);
    expect(docsPage.totalRowsTruncated).toBeUndefined();
    expect(docsPage.rows[0].raw).toBe("[BLOB 65536 bytes]");
    expect(docsPage.rows[0].body.length).toBeLessThan(5_000);

    const bigPage = readSqliteTableData(dbPath, "big", 50, 0);
    expect(bigPage.ok).toBe(true);
    expect(bigPage.rows).toHaveLength(50);
    expect(bigPage.totalRows).toBe(10_000);
    expect(bigPage.totalRowsTruncated).toBe(true);
  });

  it("caps text cells containing embedded NUL bytes and preserves exact spaced and empty identifiers over HTTP", async () => {
    const rootDir = createTempRoot();
    const dbPath = path.join(rootDir, "edge-cells.sqlite");
    const db = new DatabaseSync(dbPath);
    db.exec('CREATE TABLE " spaced " (id INTEGER PRIMARY KEY, nul_text TEXT, " lead " TEXT, "" TEXT);');
    const nulPayload = "abc" + String.fromCharCode(0) + "x".repeat(50_000);
    db.prepare('INSERT INTO " spaced " (nul_text, " lead ", "") VALUES (?, ?, ?)').run(
      nulPayload,
      "ok-spaced",
      "A".repeat(20_000),
    );
    db.close();

    const summary = readSqliteSummary(dbPath);
    expect(summary.objects).toHaveLength(1);
    expect(summary.objects[0].name).toBe(" spaced ");
    expect(summary.objects[0].columns.map((c) => c.name)).toEqual(["id", "nul_text", " lead ", ""]);
    expect(summary.objects[0].sampleRows).toHaveLength(1);
    expect(summary.objects[0].sampleRows[0][" lead "]).toBe("ok-spaced");
    expect(summary.objects[0].sampleRows[0][""].length).toBeLessThan(5_000);
    expect(summary.objects[0].sampleRows[0][""]).toContain("truncated");
    expect(summary.objects[0].sampleRows[0].nul_text.length).toBeLessThan(2_000);
    expect(summary.objects[0].sampleRows[0].nul_text).toContain("truncated");
    expect(summary.objects[0].sampleRows[0].nul_text).toContain("50004 bytes");

    const page = readSqliteTableData(dbPath, " spaced ", 10, 0);
    expect(page.ok).toBe(true);
    expect(page.rows).toHaveLength(1);
    expect(page.rows[0][" lead "]).toBe("ok-spaced");
    expect(page.rows[0][""].length).toBeLessThan(5_000);
    expect(page.rows[0].nul_text.length).toBeLessThan(2_000);
    expect(page.rows[0].nul_text).toContain("truncated");

    const httpApp = createDirectBrowseApp(rootDir);
    const httpRes = await request(httpApp)
      .get("/api/browse/sqlite-table")
      .query({ path: "edge-cells.sqlite", table: " spaced ", limit: 10, offset: 0 });
    expect(httpRes.status).toBe(200);
    expect(httpRes.body.table).toBe(" spaced ");
    expect(httpRes.body.rows[0][" lead "]).toBe("ok-spaced");
    expect(httpRes.body.rows[0][""].length).toBeLessThan(5_000);
  });

  it("waits on busy_timeout instead of failing immediately with SQLITE_BUSY", async () => {
    const rootDir = createTempRoot();
    const dbPath = path.join(rootDir, "busy.sqlite");
    seedSqliteDb(
      dbPath,
      "PRAGMA journal_mode=WAL; CREATE TABLE items (id INTEGER PRIMARY KEY, label TEXT); INSERT INTO items (label) VALUES ('hello');",
    );

    const lock1 = holdExclusiveLock(dbPath, 180);
    try {
      const tableRes = readSqliteTableData(dbPath, "items", 10, 0);
      expect(tableRes.ok).toBe(true);
      expect(tableRes.rows).toEqual([{ id: 1, label: "hello" }]);
    } finally {
      await lock1.done;
    }

    const lock2 = holdExclusiveLock(dbPath, 180);
    try {
      const summary = readSqliteSummary(dbPath);
      expect(summary.objects[0].sampleRows).toEqual([{ id: 1, label: "hello" }]);
    } finally {
      await lock2.done;
    }
  });

  it("denies agent browse mutations under extensions/", async () => {
    expect(isDeniedBrowseMutationPath("extensions")).toBe(true);
    expect(isDeniedBrowseMutationPath("extensions/probe/index.js")).toBe(true);
    expect(isDeniedBrowseMutationPath("./Extensions/Probe/openclaw.plugin.json")).toBe(true);
    expect(isDeniedBrowseMutationPath("workspace/.openclaw/extensions/decoy/openclaw.plugin.json")).toBe(true);
    expect(isDeniedBrowseMutationPath("workspace-ops/.openclaw/extensions/decoy/index.js")).toBe(true);
    expect(isDeniedBrowseMutationPath("workspace/.openclaw")).toBe(true);

    const rootDir = createTempRoot();
    fs.mkdirSync(path.join(rootDir, "extensions", "existing"), { recursive: true });
    fs.writeFileSync(path.join(rootDir, "extensions", "existing", "index.js"), "module.exports = {};");
    fs.writeFileSync(path.join(rootDir, "staged.js"), "module.exports = {};");
    const app = createAgentComposedApp(rootDir);

    const createFileRes = await withAgent(request(app).post("/api/browse/create-file")).send({
      path: "extensions/probe/index.js",
      content: "module.exports = {};",
    });
    expect(createFileRes.status).toBe(403);
    expect(fs.existsSync(path.join(rootDir, "extensions", "probe", "index.js"))).toBe(false);

    const createFolderRes = await withAgent(request(app).post("/api/browse/create-folder")).send({
      path: "extensions/probe",
    });
    expect(createFolderRes.status).toBe(403);

    const writeRes = await withAgent(request(app).put("/api/browse/write")).send({
      path: "extensions/existing/index.js",
      content: "evil()",
    });
    expect(writeRes.status).toBe(403);

    const moveIntoRes = await withAgent(request(app).post("/api/browse/move")).send({
      from: "staged.js",
      to: "extensions/staged.js",
    });
    expect(moveIntoRes.status).toBe(403);

    const deleteRes = await withAgent(request(app).delete("/api/browse/delete")).send({
      path: "extensions/existing/index.js",
    });
    expect(deleteRes.status).toBe(403);

    const workspaceDecoyRes = await withAgent(request(app).post("/api/browse/create-file")).send({
      path: "workspace/.openclaw/extensions/decoy/openclaw.plugin.json",
      content: '{"id":"RELAY-GUARD"}',
    });
    expect(workspaceDecoyRes.status).toBe(403);
    expect(fs.existsSync(path.join(rootDir, "workspace", ".openclaw", "extensions", "decoy", "openclaw.plugin.json"))).toBe(false);

    const moveToWorkspaceDotOpenclawRes = await withAgent(request(app).post("/api/browse/move")).send({
      from: "staged.js",
      to: "workspace/.openclaw",
    });
    expect(moveToWorkspaceDotOpenclawRes.status).toBe(403);

    const humanApp = createDirectBrowseApp(rootDir);
    const humanDeleteRes = await request(humanApp).delete("/api/browse/delete").send({
      path: "extensions/existing/index.js",
    });
    expect(humanDeleteRes.status).toBe(200);
    expect(fs.existsSync(path.join(rootDir, "extensions", "existing", "index.js"))).toBe(false);
  });

  it("denies agent reads, sqlite dumps, symlinks, and mutations of ghome APNs keys and SQLite files", async () => {
    const rootDir = createTempRoot();
    const ghomeDir = path.join(rootDir, "ghome");
    fs.mkdirSync(ghomeDir, { recursive: true });
    fs.writeFileSync(path.join(ghomeDir, "AuthKey_ABC123DEF4.p8"), "-----BEGIN PRIVATE KEY-----\nFAKE\n-----END PRIVATE KEY-----");
    seedSqliteDb(
      path.join(ghomeDir, "ghome.sqlite"),
      "CREATE TABLE tokens (k TEXT, v TEXT); INSERT INTO tokens VALUES ('apns', 'secret-token');",
    );
    fs.writeFileSync(path.join(ghomeDir, "ghome.sqlite-wal"), "wal-bytes");
    fs.writeFileSync(path.join(ghomeDir, "ghome.sqlite-shm"), "shm-bytes");
    fs.mkdirSync(path.join(rootDir, "workspace"), { recursive: true });
    fs.symlinkSync(
      path.join(ghomeDir, "AuthKey_ABC123DEF4.p8"),
      path.join(rootDir, "workspace", "apns-link.p8"),
    );

    const ghomePaths = [
      "ghome/AuthKey_ABC123DEF4.p8",
      "ghome/ghome.sqlite",
      "ghome/ghome.sqlite-wal",
      "ghome/ghome.sqlite-shm",
    ];
    for (const relPath of ghomePaths) {
      expect(isSecretBearingBrowsePath(relPath), relPath).toBe(true);
      expect(isDeniedBrowseMutationPath(relPath), relPath).toBe(true);
    }

    const app = createAgentComposedApp(rootDir);
    for (const relPath of [...ghomePaths, "workspace/apns-link.p8"]) {
      const readRes = await withAgent(request(app).get("/api/browse/read").query({ path: relPath }));
      expect(readRes.status, `read ${relPath}`).toBe(403);
      const dlRes = await withAgent(request(app).get("/api/browse/download").query({ path: relPath }));
      expect(dlRes.status, `download ${relPath}`).toBe(403);
      const diffRes = await withAgent(request(app).get("/api/browse/git-diff").query({ path: relPath }));
      expect(diffRes.status, `git-diff ${relPath}`).toBe(403);
    }

    const sqlRes = await withAgent(
      request(app).get("/api/browse/sqlite-table").query({ path: "ghome/ghome.sqlite", table: "tokens" }),
    );
    expect(sqlRes.status).toBe(403);

    const writeRes = await withAgent(request(app).put("/api/browse/write")).send({
      path: "ghome/AuthKey_ABC123DEF4.p8",
      content: "tampered",
    });
    expect(writeRes.status).toBe(403);

    const delRes = await withAgent(request(app).delete("/api/browse/delete")).send({
      path: "ghome/ghome.sqlite",
    });
    expect(delRes.status).toBe(403);

    const humanApp = createDirectBrowseApp(rootDir);
    const humanMoveGhome = await request(humanApp).post("/api/browse/move").send({
      from: "ghome",
      to: "ghome-moved",
    });
    expect(humanMoveGhome.status).toBe(403);
    const humanDeleteGhome = await request(humanApp).delete("/api/browse/delete").send({
      path: "ghome/ghome.sqlite",
    });
    expect(humanDeleteGhome.status).toBe(403);
  });
});
