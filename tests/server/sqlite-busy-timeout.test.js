const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");
const { DatabaseSync } = require("node:sqlite");

const { openReadOnlySqlite, kDefaultBusyTimeoutMs } = require("../../lib/plugin/relay-guard/sqlite");
const { resolveRelayTrust, ownerThreadBasisOf } = require("../../lib/plugin/relay-guard/trust");
const { relayRunActive } = require("../../lib/plugin/relay-guard/policy");
const { createRelayMasker } = require("../../lib/server/relay/mask");
const { readNextHop } = require("../../lib/server/relay/mcp-stdio");
const { createRelayRestartRequests } = require("../../lib/server/relay/restart-request");
const { backupRelay } = require("../../lib/server/relay/backup");
const { relayPaths } = require("../../lib/server/relay/constants");
const { openBridgeStore } = require("../../lib/server/relay/bridge-store");
const { openRemoteStore } = require("../../lib/server/relay/remote-store");

const kTempDirs = [];
const createTempDir = (prefix) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  kTempDirs.push(dir);
  return dir;
};

afterEach(() => {
  while (kTempDirs.length) {
    fs.rmSync(kTempDirs.pop(), { recursive: true, force: true });
  }
});

// Holds a cross-process SQLite EXCLUSIVE lock for holdMs so a reader with
// busy_timeout = 0 fails immediately with SQLITE_BUSY, while a reader with
// busy_timeout >= 2000 waits past holdMs and succeeds cleanly.
const holdExclusiveLock = (dbFile, touchTable, holdMs = 180) => {
  const readyFile = `${dbFile}.ready-${process.pid}-${Math.random().toString(36).slice(2)}`;
  const childScript =
    'const fs = require("fs"); ' +
    'const { DatabaseSync } = require("node:sqlite"); ' +
    'const db = new DatabaseSync(process.argv[1]); ' +
    `db.exec("PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE; DELETE FROM ${touchTable} WHERE 0;"); ` +
    'fs.writeFileSync(process.argv[2], "locked"); ' +
    `setTimeout(() => { db.exec("COMMIT;"); db.exec("PRAGMA locking_mode=NORMAL; SELECT 1 FROM ${touchTable} LIMIT 1;"); db.close(); }, Number(process.argv[3]));`;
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

const seedRelayBox = () => {
  const rootDir = createTempDir("alphaclaw-sqlite-busy-");
  const paths = relayPaths(rootDir);
  fs.mkdirSync(paths.dir, { recursive: true, mode: 0o700 });

  const remote = openRemoteStore({ dbPath: paths.remoteDb });
  const grant = remote.grants.createCapy({
    project: "TEST",
    user: "user_owner1",
    tier: "delegate",
    createdBy: "owner",
  });
  remote.bindings.upsert({
    agent: "capy-busy1",
    threadId: "TEST-42",
    clientId: grant.principal.clientId,
    webhookUrl: "https://capy.example/hooks/cap_secret_segment_12345678",
    until: Date.now() + 3_600_000,
    capabilityHash: "a".repeat(64),
    agentToken: "at_live_busytesttoken9999",
  });
  remote.db
    .prepare("UPDATE relay_bindings SET thread_code = ?, attested_until = ?, attested_claims = ? WHERE agent = ?")
    .run(
      "TEST-42",
      Date.now() + 3_600_000,
      JSON.stringify({
        org: "org_test",
        user: "user_owner1",
        project: "TEST",
        thread: "TEST-42",
        sub: "org/org_test/project/TEST/thread/TEST-42",
      }),
      "capy-busy1",
    );
  remote.close();

  const bridge = openBridgeStore({ dbPath: paths.bridgeDb });
  const kSession = "agent:main:relay-capy-busy1";
  bridge.insert({
    messageId: "msg_busy_1",
    sender: "capy-busy1",
    conversationId: "dm_1",
    threadRoot: "msg_busy_1",
    sessionKey: kSession,
    hop: 2,
    bindingGeneration: 1,
  });
  bridge.update("msg_busy_1", {
    state: "dispatched",
    runId: "relay-run-busy-1",
    trust: "delegate",
    grantId: grant.id,
    attestedOrg: "org_test",
    attestedOwner: "user_owner1",
  });
  bridge.close();

  fs.writeFileSync(
    paths.secretsFile,
    JSON.stringify({
      version: 1,
      state: "ready",
      workspaceId: "ws_1",
      workspaceKey: "rk_live_testwskey123456",
      boxAgent: "box-agent",
      agents: { "box-agent": { token: "at_live_boxagent123456" } },
    }),
    { mode: 0o600 },
  );
  fs.writeFileSync(paths.internalSecretFile, "c".repeat(64), { mode: 0o600 });

  return { rootDir, paths };
};

describe("cross-process SQLite busy_timeout hardening", () => {
  it("openReadOnlySqlite arms PRAGMA busy_timeout and refuses writes", () => {
    const dir = createTempDir("alphaclaw-ro-sqlite-");
    const dbPath = path.join(dir, "sample.db");
    const writer = new DatabaseSync(dbPath);
    writer.exec("CREATE TABLE t (x TEXT); INSERT INTO t VALUES ('ok');");
    writer.close();

    const db = openReadOnlySqlite(dbPath);
    try {
      expect(db.prepare("PRAGMA busy_timeout").get().timeout).toBe(kDefaultBusyTimeoutMs);
      expect(() => db.exec("INSERT INTO t VALUES ('nope')")).toThrow();
    } finally {
      db.close();
    }
  });

  it("relay-guard/trust and policy wait on busy_timeout instead of failing closed on transient locks", async () => {
    const prevOrg = process.env.ALPHACLAW_RELAY_CAPY_ORG;
    const prevOwners = process.env.ALPHACLAW_RELAY_CAPY_OWNERS;
    process.env.ALPHACLAW_RELAY_CAPY_ORG = "org_test";
    process.env.ALPHACLAW_RELAY_CAPY_OWNERS = "user_owner1";
    const { rootDir, paths } = seedRelayBox();
    try {
      const bridgeLock = holdExclusiveLock(paths.bridgeDb, "relay_messages", 180);
      try {
        const kSession = "agent:main:relay-capy-busy1";
        const trust = resolveRelayTrust({
          rootDir,
          sessionKey: kSession,
          runId: "relay-run-busy-1",
        });
        expect(trust.tier).toBe("delegate");
        expect(trust.ownerThread).toBe(true);
      } finally {
        await bridgeLock.done;
      }

      const remoteLock = holdExclusiveLock(paths.remoteDb, "relay_bindings", 180);
      try {
        const basis = ownerThreadBasisOf({
          rootDir,
          sender: "capy-busy1",
          messageId: "msg_busy_1",
        });
        expect(basis).toBe("attested");
      } finally {
        await remoteLock.done;
      }

      const policyLock = holdExclusiveLock(paths.bridgeDb, "relay_messages", 180);
      try {
        expect(relayRunActive({ rootDir })).toBe(true);
      } finally {
        await policyLock.done;
      }
    } finally {
      if (prevOrg === undefined) delete process.env.ALPHACLAW_RELAY_CAPY_ORG;
      else process.env.ALPHACLAW_RELAY_CAPY_ORG = prevOrg;
      if (prevOwners === undefined) delete process.env.ALPHACLAW_RELAY_CAPY_OWNERS;
      else process.env.ALPHACLAW_RELAY_CAPY_OWNERS = prevOwners;
    }
  });

  it("relay/mask, mcp-stdio, restart-request, and backup wait on busy_timeout during concurrent locks", async () => {
    const prevOrg = process.env.ALPHACLAW_RELAY_CAPY_ORG;
    const prevOwners = process.env.ALPHACLAW_RELAY_CAPY_OWNERS;
    process.env.ALPHACLAW_RELAY_CAPY_ORG = "org_test";
    process.env.ALPHACLAW_RELAY_CAPY_OWNERS = "user_owner1";
    const { rootDir, paths } = seedRelayBox();
    try {
      const maskLock = holdExclusiveLock(paths.remoteDb, "relay_bindings", 180);
      try {
        const mask = createRelayMasker({ rootDir, env: {} });
        const masked = mask("leak at_live_busytesttoken9999 here");
        expect(masked).not.toContain("at_live_busytesttoken9999");
        expect(masked).toContain("***");
      } finally {
        await maskLock.done;
      }

      const hopLock = holdExclusiveLock(paths.bridgeDb, "relay_messages", 180);
      try {
        expect(readNextHop(paths.bridgeDb)).toBe(3);
      } finally {
        await hopLock.done;
      }

      const restartLock = holdExclusiveLock(paths.remoteDb, "relay_bindings", 180);
      try {
        const askRestart = createRelayRestartRequests({
          rootDir,
          requestGatewayRestart: () => ({ operationId: "op-12345678", attached: false }),
          logger: { log() {} },
        });
        const res = askRestart("msg_busy_1");
        expect(res.statusCode).toBe(202);
        expect(res.body.source).toBe("relay:TEST-42");
      } finally {
        await restartLock.done;
      }

      const backupsDir = path.join(rootDir, "backups");
      fs.mkdirSync(backupsDir, { recursive: true });
      const backupLock = holdExclusiveLock(paths.bridgeDb, "relay_messages", 180);
      try {
        const result = backupRelay({ paths, backupsDir });
        expect(result.ok).toBe(true);
        expect(result.files["bridge.db"]).toBeGreaterThan(0);
      } finally {
        await backupLock.done;
      }
    } finally {
      if (prevOrg === undefined) delete process.env.ALPHACLAW_RELAY_CAPY_ORG;
      else process.env.ALPHACLAW_RELAY_CAPY_ORG = prevOrg;
      if (prevOwners === undefined) delete process.env.ALPHACLAW_RELAY_CAPY_OWNERS;
      else process.env.ALPHACLAW_RELAY_CAPY_OWNERS = prevOwners;
    }
  });

  it("auth-store waits on busy_timeout for concurrent per-agent sqlite reads and writes", async () => {
    const rootDir = createTempDir("alphaclaw-auth-busy-");
    const openclawDir = path.join(rootDir, ".openclaw");
    const agentDir = path.join(openclawDir, "agents", "main", "agent");
    fs.mkdirSync(agentDir, { recursive: true });
    const dbPath = path.join(agentDir, "openclaw-agent.sqlite");
    const db = new DatabaseSync(dbPath);
    db.exec(`
      PRAGMA journal_mode=WAL;
      CREATE TABLE auth_profile_store (store_key TEXT NOT NULL PRIMARY KEY, store_json TEXT NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE auth_profile_state (state_key TEXT NOT NULL PRIMARY KEY, state_json TEXT NOT NULL, updated_at INTEGER NOT NULL);
    `);
    db.prepare("INSERT INTO auth_profile_store VALUES (?, ?, ?)").run(
      "primary",
      JSON.stringify({ version: 1, profiles: { "openai:default": { type: "api_key", provider: "openai", key: "sk-test" } } }),
      1,
    );
    db.prepare("INSERT INTO auth_profile_state VALUES (?, ?, ?)").run(
      "primary",
      JSON.stringify({ version: 1 }),
      1,
    );
    db.close();

    const prevRoot = process.env.ALPHACLAW_ROOT_DIR;
    process.env.ALPHACLAW_ROOT_DIR = rootDir;
    for (const mod of ["../../lib/server/constants", "../../lib/server/auth-store"]) {
      delete require.cache[require.resolve(mod)];
    }
    const { loadAuthStore, mutateAuthStore } = require("../../lib/server/auth-store");
    try {
      const readLock = holdExclusiveLock(dbPath, "auth_profile_store", 180);
      try {
        const loaded = loadAuthStore("main", { strict: true });
        expect(loaded.profiles["openai:default"].provider).toBe("openai");
      } finally {
        await readLock.done;
      }

      const writeLock = holdExclusiveLock(dbPath, "auth_profile_store", 180);
      try {
        mutateAuthStore("main", (store) => {
          store.profiles["openai:second"] = { type: "api_key", provider: "openai", key: "sk-test-2" };
        });
      } finally {
        await writeLock.done;
      }

      const after = loadAuthStore("main", { strict: true });
      expect(after.profiles["openai:second"].key).toBe("sk-test-2");
    } finally {
      if (prevRoot === undefined) delete process.env.ALPHACLAW_ROOT_DIR;
      else process.env.ALPHACLAW_ROOT_DIR = prevRoot;
      for (const mod of ["../../lib/server/constants", "../../lib/server/auth-store"]) {
        delete require.cache[require.resolve(mod)];
      }
    }
  });
});
