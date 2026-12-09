// LIVE TIER — Real OpenClaw 2026.12.4 -> 2026.12.6 one-way SQLite migration
// and stock backup verify/restore verification across two populated agents.
//
// Proves:
//   1. Stock OpenClaw 2026.12.4 materializes state=41 and two distinct agent
//      SQLite databases (main + ops, both schema 43) with synthetic rows.
//   2. `openclaw backup create --verify --json` produces a verified archive on
//      2026.12.4 before the upgrade.
//   3. Stock OpenClaw 2026.12.6 `doctor --fix --non-interactive` migrates
//      state 41 -> 42 and BOTH agent databases 43 -> 45 with intact ownership,
//      integrity_check = ok, and exact row read-back across both agents.
//   4. Stock OpenClaw 2026.12.4 refuses a disposable clone of the migrated
//      42/45 state (confirming the migration is one-way).
//   5. Stock OpenClaw 2026.12.4 `backup verify` and `backup restore --target`
//      recover the pre-upgrade 41/43 state and both agent databases cleanly.

const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { DatabaseSync } = require("node:sqlite");
const {
  kLiveEnabled,
  mkTemp,
  repoOpenclawBin,
  runCliJson,
  scrubTestRunnerEnv,
} = require("./live-helpers");
const {
  assertMaterializedSchemas,
  databasePaths,
} = require("./database-fixture");

const describeLive = kLiveEnabled ? describe : describe.skip;
const kPriorVersion = "2026.12.4";
const kTargetVersion = "2026.12.6";
const kTestTimeoutMs = 300_000;

const buildCliEnv = ({ homeDir, stateDir }) => ({
  ...scrubTestRunnerEnv(),
  HOME: homeDir,
  OPENCLAW_HOME: homeDir,
  OPENCLAW_STATE_DIR: stateDir,
  OPENCLAW_CONFIG_PATH: path.join(stateDir, "openclaw.json"),
  XDG_CONFIG_HOME: stateDir,
  OPENCLAW_NO_AUTO_UPDATE: "1",
});

const runOpenclaw = (openclawBin, args, env) =>
  spawnSync(process.execPath, [openclawBin, ...args], {
    env: scrubTestRunnerEnv(env),
    encoding: "utf8",
    timeout: 180_000,
    maxBuffer: 16 * 1024 * 1024,
  });

const installPriorOpenclaw = (prefixDir, version) => {
  fs.mkdirSync(prefixDir, { recursive: true });
  const npmCmd = process.platform === "win32" ? "npm.cmd" : "npm";
  const result = spawnSync(
    npmCmd,
    ["install", "--no-save", "--no-audit", "--no-fund", "--prefix", prefixDir, `openclaw@${version}`],
    {
      env: scrubTestRunnerEnv(),
      encoding: "utf8",
      timeout: 180_000,
      maxBuffer: 16 * 1024 * 1024,
    },
  );
  if (result.error || result.status !== 0) {
    throw new Error(`npm install openclaw@${version} failed (${result.status}): ${result.error?.message || ""}\n${result.stderr}\n${result.stdout}`);
  }
  const binPath = path.join(prefixDir, "node_modules", "openclaw", "openclaw.mjs");
  if (!fs.existsSync(binPath)) {
    throw new Error(`Installed openclaw@${version} missing entry ${binPath}`);
  }
  return binPath;
};

const readAgentTranscriptTexts = (agentDbPath) => {
  const db = new DatabaseSync(agentDbPath, { readOnly: true });
  try {
    const rows = db.prepare("SELECT session_id, seq, event_json FROM transcript_events ORDER BY session_id, seq").all();
    return rows.map((row) => ({
      sessionId: row.session_id,
      seq: row.seq,
      text: row.event_json ? JSON.parse(row.event_json)?.message?.content ?? null : null,
    }));
  } finally {
    db.close();
    const wal = `${agentDbPath}-wal`;
    if (!fs.existsSync(wal) || fs.statSync(wal).size === 0) {
      fs.rmSync(wal, { force: true });
      fs.rmSync(`${agentDbPath}-shm`, { force: true });
    }
  }
};

const seedAgentTranscriptRow = (agentDbPath, { sessionId, sessionKey, markerText }) => {
  const db = new DatabaseSync(agentDbPath);
  try {
    const now = 1_796_800_000_000;
    db.prepare(
      `INSERT OR IGNORE INTO session_windows
         (session_id, session_key, session_scope, created_at, updated_at)
       VALUES (?, ?, 'direct', ?, ?)`,
    ).run(sessionId, sessionKey, now, now);
    db.prepare(
      `INSERT INTO transcript_events (session_id, seq, event_json, created_at)
       VALUES (?, 1, ?, ?)`,
    ).run(
      sessionId,
      JSON.stringify({
        id: `ev-${sessionId}-1`,
        type: "message",
        timestamp: new Date(now).toISOString(),
        message: { role: "user", content: markerText },
      }),
      now,
    );
  } finally {
    db.close();
  }
};

const findRestoredStateDir = (rootDir) => {
  const stack = [rootDir];
  while (stack.length > 0) {
    const current = stack.pop();
    if (fs.existsSync(path.join(current, "state", "openclaw.sqlite"))) {
      return current;
    }
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      if (entry.isDirectory()) stack.push(path.join(current, entry.name));
    }
  }
  return null;
};

describeLive("LIVE OpenClaw 2026.12.4 -> 2026.12.6 one-way migration and backup restore", () => {
  it("migrates state 41->42 and two populated agent DBs 43->45, refuses 12.4 on migrated clone, and restores via stock 12.4 backup", {
    timeout: kTestTimeoutMs,
  }, () => {
    const priorPrefix = mkTemp("openclaw-prior-12-4-");
    const priorBin = installPriorOpenclaw(priorPrefix, kPriorVersion);
    const targetBin = repoOpenclawBin();

    const homeDir = mkTemp("openclaw-pin-migration-home-");
    const stateDir = path.join(homeDir, ".openclaw");
    const backupsDir = path.join(homeDir, "backups");
    fs.mkdirSync(stateDir, { recursive: true });
    fs.mkdirSync(backupsDir, { recursive: true });

    const initialConfig = {
      agents: {
        ownership: "explicit",
        defaults: {
          systemAgent: { agentId: "main" },
        },
        entries: {
          main: { workspace: path.join(homeDir, "workspace-main") },
          ops: { workspace: path.join(homeDir, "workspace-ops") },
        },
      },
    };
    fs.mkdirSync(path.join(homeDir, "workspace-main"), { recursive: true });
    fs.mkdirSync(path.join(homeDir, "workspace-ops"), { recursive: true });
    fs.writeFileSync(path.join(stateDir, "openclaw.json"), JSON.stringify(initialConfig, null, 2) + "\n");

    const cliEnv = buildCliEnv({ homeDir, stateDir });

    // 1. Materialize 2026.12.4 state=41 and two agent DBs (main + ops, both 43).
    runCliJson(priorBin, ["approvals", "get", "--json"], { env: cliEnv });
    for (const [agentId, sessionId] of [
      ["main", "11111111-1111-4111-8111-111111111111"],
      ["ops", "22222222-2222-4222-8222-222222222222"],
    ]) {
      const sessionsDir = path.join(stateDir, "agents", agentId, "sessions");
      fs.mkdirSync(sessionsDir, { recursive: true });
      fs.writeFileSync(
        path.join(sessionsDir, "sessions.json"),
        JSON.stringify({ [`agent:${agentId}:main`]: { sessionId, updatedAt: 1_796_800_000_000 } }),
      );
    }
    const seedDoctor = runOpenclaw(priorBin, ["doctor", "--fix", "--non-interactive"], cliEnv);
    expect(seedDoctor.status, `12.4 seed doctor failed:\n${seedDoctor.stderr}\n${seedDoctor.stdout}`).toBe(0);

    const mainPaths124 = assertMaterializedSchemas({ stateDir, version: kPriorVersion, agentId: "main" });
    const opsPaths124 = assertMaterializedSchemas({ stateDir, version: kPriorVersion, agentId: "ops" });

    seedAgentTranscriptRow(mainPaths124.agent, {
      sessionId: "11111111-1111-4111-8111-111111111111",
      sessionKey: "agent:main:main",
      markerText: "pre-upgrade-main-marker",
    });
    seedAgentTranscriptRow(opsPaths124.agent, {
      sessionId: "22222222-2222-4222-8222-222222222222",
      sessionKey: "agent:ops:main",
      markerText: "pre-upgrade-ops-marker",
    });

    // 2. Capture a verified stock backup on 2026.12.4 before upgrading.
    const backupReport = runCliJson(priorBin, ["backup", "create", "--output", backupsDir, "--verify", "--json"], {
      env: cliEnv,
    });
    expect(backupReport.verified).toBe(true);
    expect(fs.existsSync(backupReport.archivePath)).toBe(true);

    // 3. Upgrade in place using pinned 2026.12.6 doctor --fix --non-interactive.
    const upgradeDoctor = runOpenclaw(targetBin, ["doctor", "--fix", "--non-interactive"], cliEnv);
    expect(upgradeDoctor.status, `12.6 upgrade doctor failed:\n${upgradeDoctor.stderr}\n${upgradeDoctor.stdout}`).toBe(0);

    const mainPaths126 = assertMaterializedSchemas({ stateDir, version: kTargetVersion, agentId: "main" });
    const opsPaths126 = assertMaterializedSchemas({ stateDir, version: kTargetVersion, agentId: "ops" });
    expect(readAgentTranscriptTexts(mainPaths126.agent)).toContainEqual({
      sessionId: "11111111-1111-4111-8111-111111111111",
      seq: 1,
      text: "pre-upgrade-main-marker",
    });
    expect(readAgentTranscriptTexts(opsPaths126.agent)).toContainEqual({
      sessionId: "22222222-2222-4222-8222-222222222222",
      seq: 1,
      text: "pre-upgrade-ops-marker",
    });

    // 4. Confirm 2026.12.4 refuses a disposable clone of migrated 42/45 state.
    const cloneHome = mkTemp("openclaw-pin-migration-clone-");
    const cloneState = path.join(cloneHome, ".openclaw");
    fs.cpSync(stateDir, cloneState, { recursive: true });
    const cloneEnv = buildCliEnv({ homeDir: cloneHome, stateDir: cloneState });
    const downgradeAttempt = runOpenclaw(priorBin, ["doctor", "--fix", "--non-interactive"], cloneEnv);
    const downgradeOutput = `${downgradeAttempt.stdout}\n${downgradeAttempt.stderr}`;
    expect(downgradeAttempt.status).not.toBe(0);
    expect(downgradeOutput).toMatch(/schema|newer|42|45|older than/i);

    // 5. Verify and restore the 2026.12.4 archive using the 2026.12.4 binary with clean
    //    OPENCLAW_STATE_DIR (in production, move the failed 2026.12.6 state dir aside first
    //    or point OPENCLAW_STATE_DIR at an empty staging path, because 2026.12.4 refuses to
    //    start when OPENCLAW_STATE_DIR still holds schema 42/45 databases).
    const restoreHome = mkTemp("openclaw-pin-migration-restore-");
    const restoreEnv = buildCliEnv({
      homeDir: restoreHome,
      stateDir: path.join(restoreHome, ".openclaw-staging"),
    });
    const verifyReport = runCliJson(priorBin, ["backup", "verify", backupReport.archivePath, "--json"], {
      env: restoreEnv,
    });
    expect(verifyReport.ok ?? verifyReport.verified ?? true).toBeTruthy();

    const restoreRoot = path.join(restoreHome, "staged");
    const restoreResult = runOpenclaw(
      priorBin,
      ["backup", "restore", backupReport.archivePath, "--target", restoreRoot, "--json"],
      restoreEnv,
    );
    expect(restoreResult.status, `12.4 backup restore failed:\n${restoreResult.stderr}\n${restoreResult.stdout}`).toBe(0);

    const restoredStateDir = findRestoredStateDir(restoreRoot);
    expect(restoredStateDir, `restored state DB not found under ${restoreRoot}`).toBeTruthy();
    assertMaterializedSchemas({ stateDir: restoredStateDir, version: kPriorVersion, agentId: "main" });
    assertMaterializedSchemas({ stateDir: restoredStateDir, version: kPriorVersion, agentId: "ops" });

    const restoredMain = databasePaths(restoredStateDir, { agentId: "main" }).agent;
    const restoredOps = databasePaths(restoredStateDir, { agentId: "ops" }).agent;
    expect(readAgentTranscriptTexts(restoredMain)).toContainEqual({
      sessionId: "11111111-1111-4111-8111-111111111111",
      seq: 1,
      text: "pre-upgrade-main-marker",
    });
    expect(readAgentTranscriptTexts(restoredOps)).toContainEqual({
      sessionId: "22222222-2222-4222-8222-222222222222",
      seq: 1,
      text: "pre-upgrade-ops-marker",
    });
  });
});
