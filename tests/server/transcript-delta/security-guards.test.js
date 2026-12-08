const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const express = require("express");
const request = require("supertest");
const { classifyKeyRead, classifyAnchor } = require("../../../lib/plugin/relay-guard/confirm");
const { registerBrowseRoutes } = require("../../../lib/server/routes/browse");
const {
  isTraceStateBrowsePath,
  isSecretBearingBrowsePath,
  isDeniedBrowseMutationPath,
} = require("../../../lib/server/routes/browse/path-utils");
const {
  kDeploymentOnlyEnvKeys,
  kDeploymentSecretEnvKeys,
} = require("../../../lib/server/deployment-only-env");

const mkTempDir = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));

describe("trace-state & .echo-hmac-key security guards (relay-guard + /api/browse)", () => {
  const dirsToClean = [];
  const savedEnv = {};

  beforeEach(() => {
    for (const k of ["GBRAIN_HOME", "GBRAIN_TRACE_STATE_DIR", "GBRAIN_TRACE_ECHO_HMAC_KEY_PATH"]) {
      savedEnv[k] = process.env[k];
    }
  });

  afterEach(() => {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    while (dirsToClean.length) {
      fs.rmSync(dirsToClean.pop(), { recursive: true, force: true });
    }
  });

  it("registers GBRAIN_TRACE_STATE_DIR, GBRAIN_TRACE_ECHO_HMAC_KEY_PATH, and GBRAIN_TRACE_KEY as deployment-only", () => {
    expect(kDeploymentOnlyEnvKeys).toContain("GBRAIN_TRACE_STATE_DIR");
    expect(kDeploymentOnlyEnvKeys).toContain("GBRAIN_TRACE_ECHO_HMAC_KEY_PATH");
    expect(kDeploymentOnlyEnvKeys).toContain("GBRAIN_TRACE_KEY");
    expect(kDeploymentSecretEnvKeys).toContain("GBRAIN_TRACE_KEY");
  });

  it("blocks delegate reads and writes on .echo-hmac-key, .trace-key, and trace-state/ in relay-guard", () => {
    const rootDir = mkTempDir("alphaclaw-trace-guard-root-");
    const traceStateDir = mkTempDir("alphaclaw-trace-state-");
    const gbrainHome = mkTempDir("alphaclaw-trace-gbrain-");
    dirsToClean.push(rootDir, traceStateDir, gbrainHome);

    fs.mkdirSync(path.join(gbrainHome, ".gbrain", "trace-state"), { recursive: true });
    fs.writeFileSync(path.join(traceStateDir, ".echo-hmac-key"), "k".repeat(32), { mode: 0o600 });
    fs.writeFileSync(path.join(traceStateDir, ".trace-key"), "t".repeat(32), { mode: 0o600 });
    fs.writeFileSync(
      path.join(gbrainHome, ".gbrain", "trace-state", ".echo-hmac-key"),
      "k".repeat(32),
      { mode: 0o600 },
    );

    process.env.GBRAIN_HOME = gbrainHome;
    process.env.GBRAIN_TRACE_STATE_DIR = traceStateDir;
    process.env.GBRAIN_TRACE_ECHO_HMAC_KEY_PATH = path.join(traceStateDir, ".echo-hmac-key");

    const readCases = [
      ["read .echo-hmac-key in GBRAIN_TRACE_STATE_DIR", "read", { file_path: path.join(traceStateDir, ".echo-hmac-key") }],
      ["read .trace-key in GBRAIN_TRACE_STATE_DIR", "read", { file_path: path.join(traceStateDir, ".trace-key") }],
      ["read trace-state under GBRAIN_HOME", "read", { file_path: path.join(gbrainHome, ".gbrain", "trace-state", ".echo-hmac-key") }],
      ["read arbitrary trace-state path", "read", { file_path: path.join(rootDir, "custom", "trace-state", "enroll.json") }],
      ["exec cat .echo-hmac-key via env", "exec", { command: "cat $GBRAIN_TRACE_ECHO_HMAC_KEY_PATH" }],
      ["exec cat trace-state via env", "exec", { command: "cat $GBRAIN_TRACE_STATE_DIR/.echo-hmac-key" }],
      ["exec cat trace-state under .gbrain", "exec", { command: "cat ~/.gbrain/trace-state/enrollments/fp.json" }],
      ["exec grep .trace-key", "exec", { command: "grep . /srv/data/.trace-key" }],
    ];

    for (const [label, toolName, params] of readCases) {
      const hit = classifyKeyRead({ toolName, params, rootDir, agentId: "main" });
      expect(hit, `classifyKeyRead must block: ${label}`).toBeTruthy();
    }

    const writeCases = [
      ["write .echo-hmac-key", "write", { file_path: path.join(traceStateDir, ".echo-hmac-key"), content: "tampered" }],
      ["write .trace-key", "write", { file_path: path.join(traceStateDir, ".trace-key"), content: "tampered" }],
      ["write inside trace-state dir", "write", { file_path: path.join(gbrainHome, ".gbrain", "trace-state", "enroll.json"), content: "{}" }],
      ["exec rm .echo-hmac-key", "exec", { command: `rm -f "${path.join(traceStateDir, ".echo-hmac-key")}"` }],
      ["exec overwrite GBRAIN_TRACE_STATE_DIR env", "exec", { command: "GBRAIN_TRACE_STATE_DIR=/tmp/x echo hi" }],
      ["exec overwrite GBRAIN_TRACE_ECHO_HMAC_KEY_PATH env", "exec", { command: "export GBRAIN_TRACE_ECHO_HMAC_KEY_PATH=/tmp/k" }],
    ];

    for (const [label, toolName, params] of writeCases) {
      const hit = classifyAnchor({ toolName, params, rootDir, agentId: "main" });
      expect(hit, `classifyAnchor must block: ${label}`).toBeTruthy();
    }
  });

  it("blocks /api/browse read, download, write, move, and delete on .echo-hmac-key, trace-state/, and enclosing dirs", async () => {
    const browseRoot = mkTempDir("alphaclaw-browse-trace-");
    dirsToClean.push(browseRoot);

    fs.mkdirSync(path.join(browseRoot, "trace-state", "enrollments"), { recursive: true });
    fs.writeFileSync(path.join(browseRoot, "trace-state", ".echo-hmac-key"), "secret-hmac-key-bytes");
    fs.writeFileSync(path.join(browseRoot, "trace-state", ".trace-key"), "secret-trace-key-bytes");
    fs.writeFileSync(path.join(browseRoot, "trace-state", "enrollments", "host.json"), '{"enrolled":true}');

    fs.mkdirSync(path.join(browseRoot, "custom-holder", "trace-state"), { recursive: true });
    fs.writeFileSync(path.join(browseRoot, "custom-holder", "trace-state", "cursor.json"), "{}");
    fs.mkdirSync(path.join(browseRoot, "key-holder"), { recursive: true });
    fs.writeFileSync(path.join(browseRoot, "key-holder", ".echo-hmac-key"), "key-bytes");

    for (const rel of [
      "trace-state",
      "trace-state/.echo-hmac-key",
      "trace-state/.trace-key",
      "trace-state/enrollments/host.json",
      "custom-holder/trace-state/cursor.json",
      "key-holder/.echo-hmac-key",
    ]) {
      expect(isTraceStateBrowsePath(rel), rel).toBe(true);
      expect(isSecretBearingBrowsePath(rel), rel).toBe(true);
      expect(isDeniedBrowseMutationPath(rel), rel).toBe(true);
    }

    const makeApp = (asAgent) => {
      const app = express();
      app.use(express.json());
      if (asAgent) {
        app.use((req, _res, next) => {
          req.alphaclawActor = { type: "agent" };
          next();
        });
      }
      registerBrowseRoutes({ app, fs, kRootDir: browseRoot });
      return app;
    };

    for (const [label, app] of [
      ["agent", makeApp(true)],
      ["direct", makeApp(false)],
    ]) {
      for (const file of [
        "trace-state/.echo-hmac-key",
        "trace-state/.trace-key",
        "trace-state/enrollments/host.json",
        "key-holder/.echo-hmac-key",
      ]) {
        const readRes = await request(app).get("/api/browse/read").query({ path: file });
        expect(readRes.status, `${label} read ${file}`).toBe(403);

        const dlRes = await request(app).get("/api/browse/download").query({ path: file });
        expect(dlRes.status, `${label} download ${file}`).toBe(403);

        const writeRes = await request(app)
          .put("/api/browse/write")
          .send({ path: file, content: "overwritten" });
        expect(writeRes.status, `${label} write ${file}`).toBe(403);

        const delRes = await request(app).delete("/api/browse/delete").send({ path: file });
        expect(delRes.status, `${label} delete ${file}`).toBe(403);

        const moveRes = await request(app)
          .post("/api/browse/move")
          .send({ from: file, to: "exfiltrated.txt" });
        expect(moveRes.status, `${label} move ${file}`).toBe(403);
      }

      // Enclosing directories carrying trace-state/ or .echo-hmac-key cannot be moved or deleted.
      for (const dir of ["trace-state", "custom-holder", "key-holder"]) {
        const delDir = await request(app).delete("/api/browse/delete").send({ path: dir });
        expect(delDir.status, `${label} delete dir ${dir}`).toBe(403);

        const moveDir = await request(app)
          .post("/api/browse/move")
          .send({ from: dir, to: `${dir}-moved` });
        expect(moveDir.status, `${label} move dir ${dir}`).toBe(403);
      }
    }

    // Confirm nothing was modified or deleted.
    expect(fs.readFileSync(path.join(browseRoot, "trace-state", ".echo-hmac-key"), "utf8")).toBe(
      "secret-hmac-key-bytes",
    );
    expect(fs.existsSync(path.join(browseRoot, "custom-holder", "trace-state", "cursor.json"))).toBe(
      true,
    );
  });

  it("strips GBRAIN_TRACE_STATE_DIR, GBRAIN_TRACE_ECHO_HMAC_KEY_PATH, and GBRAIN_TRACE_KEY from gateway child env", () => {
    const { isDeniedGatewayEnvKey } = require("../../../lib/server/gateway-env-deny");
    expect(isDeniedGatewayEnvKey("GBRAIN_TRACE_STATE_DIR")).toBe(true);
    expect(isDeniedGatewayEnvKey("GBRAIN_TRACE_ECHO_HMAC_KEY_PATH")).toBe(true);
    expect(isDeniedGatewayEnvKey("GBRAIN_TRACE_KEY")).toBe(true);
  });

  it("blocks /api/browse and admin-manifest access to custom-named GBRAIN_TRACE_ECHO_HMAC_KEY_PATH and GBRAIN_TRACE_STATE_DIR", async () => {
    const express = require("express");
    const request = require("supertest");
    const { registerBrowseRoutes } = require("../../../lib/server/routes/browse");
    const browseManifest = require("../../../lib/server/admin-manifest/domains/browse");

    const browseRoot = mkTempDir("alphaclaw-custom-trace-browse-");
    const subDir = path.join(browseRoot, "keys-dir");
    const customStateDir = path.join(browseRoot, "my-custom-archiver");
    fs.mkdirSync(subDir, { recursive: true });
    fs.mkdirSync(customStateDir, { recursive: true });
    const customKeyFile = path.join(subDir, "archive.key");
    const customCursorFile = path.join(customStateDir, "cursor.json");
    fs.writeFileSync(customKeyFile, "custom-hmac-key-material");
    fs.writeFileSync(customCursorFile, '{"protocol":1}');

    const prevKeyEnv = process.env.GBRAIN_TRACE_ECHO_HMAC_KEY_PATH;
    const prevStateEnv = process.env.GBRAIN_TRACE_STATE_DIR;
    process.env.GBRAIN_TRACE_ECHO_HMAC_KEY_PATH = customKeyFile;
    process.env.GBRAIN_TRACE_STATE_DIR = customStateDir;

    try {
      const app = express();
      app.use(express.json());
      app.use((req, _res, next) => {
        req.alphaclawActor = { type: "agent", agentId: "main" };
        next();
      });
      registerBrowseRoutes({
        app,
        fs,
        kRootDir: browseRoot,
      });

      // Admin manifest tierResolver classifies both custom paths as denied.
      const readOp = browseManifest.ops.find((o) => o.id === "browse.read");
      const deleteOp = browseManifest.ops.find((o) => o.id === "browse.delete");
      expect(readOp.tierResolver({ app, query: { path: "keys-dir/archive.key" } })).toBe("denied");
      expect(readOp.tierResolver({ app, query: { path: "my-custom-archiver/cursor.json" } })).toBe("denied");
      expect(deleteOp.tierResolver({ app, body: { path: "keys-dir" } })).toBe("denied");
      expect(deleteOp.tierResolver({ app, body: { path: "my-custom-archiver" } })).toBe("denied");

      // HTTP endpoints reject read, download, write, delete, move, and enclosing dir delete/move.
      for (const rel of ["keys-dir/archive.key", "my-custom-archiver/cursor.json"]) {
        expect((await request(app).get("/api/browse/read").query({ path: rel })).status).toBe(403);
        expect((await request(app).get("/api/browse/download").query({ path: rel })).status).toBe(403);
        expect((await request(app).put("/api/browse/write").send({ path: rel, content: "x" })).status).toBe(403);
        expect((await request(app).delete("/api/browse/delete").send({ path: rel })).status).toBe(403);
        expect((await request(app).post("/api/browse/move").send({ from: rel, to: "out.txt" })).status).toBe(403);
      }
      for (const dir of ["keys-dir", "my-custom-archiver"]) {
        expect((await request(app).delete("/api/browse/delete").send({ path: dir })).status).toBe(403);
        expect((await request(app).post("/api/browse/move").send({ from: dir, to: dir + "-moved" })).status).toBe(403);
      }
    } finally {
      if (prevKeyEnv === undefined) delete process.env.GBRAIN_TRACE_ECHO_HMAC_KEY_PATH;
      else process.env.GBRAIN_TRACE_ECHO_HMAC_KEY_PATH = prevKeyEnv;
      if (prevStateEnv === undefined) delete process.env.GBRAIN_TRACE_STATE_DIR;
      else process.env.GBRAIN_TRACE_STATE_DIR = prevStateEnv;
    }
  });

  it("threads custom GBRAIN_TRACE_STATE_DIR and GBRAIN_TRACE_ECHO_HMAC_KEY_PATH into relay-guard pluginConfig so gateway child blocks them even with stripped env", () => {
    const { resolveDesiredRelayGuardEntry, applyRelayGuardEntry } = require("../../../lib/server/relay/guard-entry");
    const rootDir = mkTempDir("alphaclaw-rg-cfg-root-");
    const customStateDir = mkTempDir("alphaclaw-rg-custom-dir-");
    const customKeyDir = mkTempDir("alphaclaw-rg-custom-key-");
    const customKeyPath = path.join(customKeyDir, "hmac.material");
    fs.writeFileSync(customKeyPath, "k".repeat(32), { mode: 0o600 });

    const desired = resolveDesiredRelayGuardEntry({
      rootDir,
      env: {
        ALPHACLAW_RELAY: "on",
        GBRAIN_TRACE_STATE_DIR: customStateDir,
        GBRAIN_TRACE_ECHO_HMAC_KEY_PATH: customKeyPath,
      },
    });
    expect(desired?.config?.traceStatePaths).toEqual([
      path.resolve(customStateDir),
      path.resolve(customKeyPath),
    ]);

    const cfg = {};
    const applied = applyRelayGuardEntry(cfg, desired, { rootDir, log: () => {} });
    expect(applied.changed).toBe(true);
    expect(cfg.plugins.entries["relay-guard"].config.traceStatePaths).toEqual([
      path.resolve(customStateDir),
      path.resolve(customKeyPath),
    ]);

    // Simulate gateway child process where gatewayEnv() stripped both env vars.
    const prevKeyEnv = process.env.GBRAIN_TRACE_ECHO_HMAC_KEY_PATH;
    const prevStateEnv = process.env.GBRAIN_TRACE_STATE_DIR;
    delete process.env.GBRAIN_TRACE_ECHO_HMAC_KEY_PATH;
    delete process.env.GBRAIN_TRACE_STATE_DIR;
    try {
      const traceStatePaths = cfg.plugins.entries["relay-guard"].config.traceStatePaths;
      expect(
        classifyKeyRead({
          toolName: "read",
          params: { file_path: customKeyPath },
          rootDir,
          traceStatePaths,
        }),
      ).toBeTruthy();
      expect(
        classifyKeyRead({
          toolName: "read",
          params: { file_path: path.join(customStateDir, "enroll.json") },
          rootDir,
          traceStatePaths,
        }),
      ).toBeTruthy();
      expect(
        classifyAnchor({
          toolName: "write",
          params: { file_path: customKeyPath, content: "tampered" },
          rootDir,
          traceStatePaths,
        }),
      ).toBeTruthy();
    } finally {
      if (prevKeyEnv === undefined) delete process.env.GBRAIN_TRACE_ECHO_HMAC_KEY_PATH;
      else process.env.GBRAIN_TRACE_ECHO_HMAC_KEY_PATH = prevKeyEnv;
      if (prevStateEnv === undefined) delete process.env.GBRAIN_TRACE_STATE_DIR;
      else process.env.GBRAIN_TRACE_STATE_DIR = prevStateEnv;
    }
  });

  it("blocks human and agent /api/browse/git-diff and /api/browse/sqlite-table on trace-state and custom trace key paths", async () => {
    const express = require("express");
    const request = require("supertest");
    const { execFileSync } = require("node:child_process");
    const { registerBrowseRoutes } = require("../../../lib/server/routes/browse");

    const browseRoot = mkTempDir("alphaclaw-browse-diff-guard-");
    execFileSync("git", ["init"], { cwd: browseRoot, stdio: "ignore" });
    fs.mkdirSync(path.join(browseRoot, "trace-state"), { recursive: true });
    fs.writeFileSync(path.join(browseRoot, "trace-state", ".echo-hmac-key"), "untracked-hmac-secret");
    fs.writeFileSync(path.join(browseRoot, "trace-state", "cache.sqlite"), "not-even-read");
    const customKeyPath = path.join(browseRoot, "vault.key");
    fs.writeFileSync(customKeyPath, "untracked-custom-key-secret");

    const prevKeyEnv = process.env.GBRAIN_TRACE_ECHO_HMAC_KEY_PATH;
    process.env.GBRAIN_TRACE_ECHO_HMAC_KEY_PATH = customKeyPath;
    try {
      for (const actor of [null, { type: "agent", agentId: "main" }]) {
        const app = express();
        app.use(express.json());
        app.use((req, _res, next) => {
          if (actor) req.alphaclawActor = actor;
          next();
        });
        registerBrowseRoutes({ app, fs, kRootDir: browseRoot });

        for (const rel of ["trace-state/.echo-hmac-key", "vault.key"]) {
          const diffRes = await request(app).get("/api/browse/git-diff").query({ path: rel });
          expect(diffRes.status).toBe(403);
          expect(JSON.stringify(diffRes.body)).not.toContain("secret");
        }
        const sqliteRes = await request(app)
          .get("/api/browse/sqlite-table")
          .query({ path: "trace-state/cache.sqlite", table: "x" });
        expect(sqliteRes.status).toBe(403);
      }
    } finally {
      if (prevKeyEnv === undefined) delete process.env.GBRAIN_TRACE_ECHO_HMAC_KEY_PATH;
      else process.env.GBRAIN_TRACE_ECHO_HMAC_KEY_PATH = prevKeyEnv;
    }
  });

  it("excludes trace-state, echo/trace key files, and custom trace paths in git-sync and setup gitignore", () => {
    const { isProtectedStatePath } = require("../../../lib/cli/git-sync");
    const gitignoreText = fs.readFileSync(path.join(__dirname, "../../../lib/setup/gitignore"), "utf8");

    expect(gitignoreText).toContain("trace-state/");
    expect(gitignoreText).toContain("**/trace-state/");
    expect(gitignoreText).toContain("**/.echo-hmac-key");
    expect(gitignoreText).toContain("**/.trace-key");

    expect(isProtectedStatePath("trace-state/cursor.json")).toBe(true);
    expect(isProtectedStatePath("workspace/trace-state/cursor.json")).toBe(true);
    expect(isProtectedStatePath("workspace/.echo-hmac-key")).toBe(true);
    expect(isProtectedStatePath("workspace/.echo-hmac-key.bak")).toBe(true);
    expect(isProtectedStatePath("workspace/.trace-key")).toBe(true);
    expect(isProtectedStatePath("workspace/custom-vault/secret.key", "", ["workspace/custom-vault/secret.key"])).toBe(true);
    expect(isProtectedStatePath("workspace/custom-trace/cursor.json", "", ["workspace/custom-trace"])).toBe(true);
    expect(isProtectedStatePath("workspace/notes.md", "", ["workspace/custom-trace"])).toBe(false);
  });

  it("rejects unprotected echo HMAC key paths inside openclawStateDir and fails fast on FIFOs via O_NONBLOCK", () => {
    const { execFileSync } = require("node:child_process");
    const { loadEchoHmacKeyFile, TraceEchoKeyError } = require("../../../lib/server/transcript-delta/key-file");
    const { applyRelayGuardEntry } = require("../../../lib/server/relay/guard-entry");

    const root = mkTempDir("alphaclaw-keyfile-guard-");
    const stateDir = path.join(root, ".openclaw");
    fs.mkdirSync(path.join(stateDir, "workspace"), { recursive: true });
    fs.mkdirSync(path.join(stateDir, "trace-state"), { recursive: true });
    fs.mkdirSync(path.join(stateDir, ".alphaclaw"), { recursive: true });

    const { isProtectedStatePath } = require("../../../lib/cli/git-sync");
    for (const unsafeRel of [
      path.join("workspace", "my-custom.key"),
      path.join("workspace", ".alphaclaw", "echo.key"),
      path.join(".alphaclaw", "custom-name.key"),
      "..keys",
    ]) {
      const unsafeKey = path.join(stateDir, unsafeRel);
      fs.mkdirSync(path.dirname(unsafeKey), { recursive: true });
      fs.writeFileSync(unsafeKey, "k".repeat(48), { mode: 0o600 });
      fs.chmodSync(unsafeKey, 0o600);
      expect(() =>
        loadEchoHmacKeyFile({ keyFilePath: unsafeKey, openclawStateDir: stateDir }),
      ).toThrow(TraceEchoKeyError);
    }
    expect(isProtectedStatePath("workspace/.alphaclaw/echo.key")).toBe(true);
    const nonAsciiLatin1 = Buffer.from("workspace/café-trace/cursor.json", "utf8").toString("latin1");
    const nonAsciiPrefixLatin1 = Buffer.from("workspace/café-trace", "utf8").toString("latin1");
    expect(isProtectedStatePath(nonAsciiLatin1, "", [nonAsciiPrefixLatin1])).toBe(true);

    // Allowed inside trace-state/, with .echo-hmac-key/.trace-key basename, or outside stateDir.
    for (const okPath of [
      path.join(stateDir, "trace-state", "custom.key"),
      path.join(stateDir, ".alphaclaw", ".trace-key"),
      path.join(stateDir, "workspace", ".echo-hmac-key"),
      path.join(root, "external.key"),
    ]) {
      fs.writeFileSync(okPath, "m".repeat(48), { mode: 0o600 });
      fs.chmodSync(okPath, 0o600);
      const loaded = loadEchoHmacKeyFile({ keyFilePath: okPath, openclawStateDir: stateDir });
      expect(loaded.keyId).toMatch(/^[a-f0-9]{16}$/);
    }

    // Named pipe (FIFO) must fail immediately without blocking.
    if (process.platform !== "win32") {
      const fifoPath = path.join(root, "pipe.key");
      execFileSync("mkfifo", ["-m", "0600", fifoPath]);
      expect(() => loadEchoHmacKeyFile({ keyFilePath: fifoPath })).toThrow(TraceEchoKeyError);
    }

    // applyRelayGuardEntry honors injected env in bobochang-kid fallback and refreshes stale traceStatePaths.
    const cfg = {
      agents: { entries: { "bobochang-kid": {} } },
      plugins: {
        entries: {
          "relay-guard": {
            enabled: true,
            config: {
              _alphaclawManaged: "relay",
              rootDir: stateDir,
              traceStatePaths: [path.join(root, "stale-trace")],
            },
          },
        },
      },
    };
    const customTraceDir = path.join(root, "custom-trace-env");
    const res = applyRelayGuardEntry(cfg, null, {
      rootDir: stateDir,
      env: { GBRAIN_TRACE_STATE_DIR: customTraceDir },
      log: () => {},
    });
    expect(res.changed).toBe(true);
    // Unions new env path with previously stored traceStatePaths so neither protection is lost.
    expect(cfg.plugins.entries["relay-guard"].config.traceStatePaths).toContain(path.resolve(customTraceDir));
    expect(cfg.plugins.entries["relay-guard"].config.traceStatePaths).toContain(path.join(root, "stale-trace"));
  });
});
