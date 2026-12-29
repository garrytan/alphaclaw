const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { DatabaseSync } = require("node:sqlite");
const { runCliJson, scrubTestRunnerEnv } = require("./live-helpers");

// Independent observations of immutable releases, not production's schema
// oracle. Schema ordering is deliberately non-monotonic across these lines.
const kObservedSchemas = Object.freeze({
  // 2026.12.22: declared by its package.json `openclaw.schemaVersions`,
  // unchanged from 2026.12.21.
  "2026.12.22": Object.freeze({ state: 42, agent: 48 }),
  // 2026.12.21: declared by its package.json `openclaw.schemaVersions` and
  // observed on real 2026.12.4 state after its `doctor --fix` (state 41 -> 42,
  // agent 43 -> 48). One-way: 2026.12.4 refuses the state it writes.
  "2026.12.21": Object.freeze({ state: 42, agent: 48 }),
  // 2026.12.4: declared by its package.json `openclaw.schemaVersions`,
  // unchanged from 2026.12.3 (state 41, agent 43; no DB migration from
  // 2026.12.3; one-way migration from 2026.11.x).
  "2026.12.4": Object.freeze({ state: 41, agent: 43 }),
  // 2026.12.3 (ALPH-228): declared by its package.json
  // `openclaw.schemaVersions`. One-way migration from 2026.11.x (state 40 -> 41,
  // agent 42 -> 43): older pins refuse the migrated databases.
  "2026.12.3": Object.freeze({ state: 41, agent: 43 }),
  // 2026.11.12 (ALPH-188): declared by its package.json
  // `openclaw.schemaVersions`, the same as 2026.11.11 and 2026.11.10 (a fix
  // release on the 2026.11.10 line).
  "2026.11.12": Object.freeze({ state: 40, agent: 42 }),
  // 2026.11.11 (ALPH-185): declared by its package.json
  // `openclaw.schemaVersions`, the same as 2026.11.10 (a maintenance release
  // on the 2026.11.10 line).
  "2026.11.11": Object.freeze({ state: 40, agent: 42 }),
  // 2026.11.10 (ALPH-131): declared by its package.json
  // `openclaw.schemaVersions`. One-way like 2026.11.5: older pins refuse it.
  "2026.11.10": Object.freeze({ state: 40, agent: 42 }),
  // 2026.11.6 (ALPH-131): declared by its package.json
  // `openclaw.schemaVersions`, the same as 2026.11.5.
  "2026.11.6": Object.freeze({ state: 36, agent: 38 }),
  // 2026.11.5 (ALPH-131): declared by its package.json
  // `openclaw.schemaVersions` and observed on real 2026.11.4 state after its
  // `doctor --fix --yes` (2026-11-17, state 22 -> 36, agent 27 -> 38). One-way:
  // 2026.11.4's Doctor and gateway refuse the state it writes.
  "2026.11.5": Object.freeze({ state: 36, agent: 38 }),
  // 2026.11.4 (GST-2848): declared by its package.json
  // `openclaw.schemaVersions`, the same as 2026.11.3.
  "2026.11.4": Object.freeze({ state: 22, agent: 27 }),
  // 2026.11.3 (GST-2455): declared by its package.json
  // `openclaw.schemaVersions`, the same as 2026.11.2 (a patch release on the
  // 2026.11.2 line).
  "2026.11.3": Object.freeze({ state: 22, agent: 27 }),
  // 2026.11.2 (GST-2094): declared by its package.json
  // `openclaw.schemaVersions` and observed on 2026.10.9 state after its
  // `doctor --fix --yes` (2026-11-09, "v25 -> v27"). One-way: 2026.10.9's
  // Doctor and gateway refuse the state it writes (2026.10.10 and 2026.11.1
  // carry the same schemas).
  "2026.11.2": Object.freeze({ state: 22, agent: 27 }),
  // 2026.10.9 (the v0.10.158 pin): declared by its package.json
  // `openclaw.schemaVersions` and observed on real 2026.10.8 state after its
  // `doctor --fix --yes` (2026-10-31); changes neither. 2026.10.8's own
  // `doctor --fix --yes` and gateway then run on the state 2026.10.9 wrote.
  "2026.10.9": Object.freeze({ state: 20, agent: 25 }),
  // 2026.10.8 (the v0.10.145 pin): declared by its package.json
  // `openclaw.schemaVersions` and observed on real 2026.10.7 state after its
  // `doctor --fix --non-interactive` (2026-10-27); changes neither.
  "2026.10.8": Object.freeze({ state: 20, agent: 25 }),
  // 2026.10.7 (the v0.10.83 pin): declared by its package.json
  // `openclaw.schemaVersions` and observed on real 2026.10.6 state after its
  // `doctor --fix --non-interactive` (2026-10-24); changes neither.
  "2026.10.7": Object.freeze({ state: 20, agent: 25 }),
  // 2026.10.6 (the v0.10.48 pin) and 2026.10.5: observed on real state that
  // 2026.10.4 wrote, after each build's `doctor --fix --non-interactive`
  // (2026-10-20 and 2026-10-22). 2026.10.5 moved agent 24 → 25; 2026.10.6
  // changes neither.
  "2026.10.6": Object.freeze({ state: 20, agent: 25 }),
  "2026.10.5": Object.freeze({ state: 20, agent: 25 }),
  // 2026.10.4 (the v0.10.6 pin) and 2026.10.3: declared by each package.json
  // `openclaw.schemaVersions` (2026-10-16); neither changes state or agent.
  "2026.10.4": Object.freeze({ state: 20, agent: 24 }),
  "2026.10.3": Object.freeze({ state: 20, agent: 24 }),
  // 2026.10.2 (the v0.10.5 pin): declared by its package.json
  // `openclaw.schemaVersions` and observed on a real 2026.10.2 state after
  // `doctor --fix --yes` (2026-10-12); 2026.10.1 moved state 19 → 20,
  // 2026.9.9 changes neither.
  "2026.10.2": Object.freeze({ state: 20, agent: 24 }),
  "2026.10.1": Object.freeze({ state: 20, agent: 24 }),
  "2026.9.9": Object.freeze({ state: 19, agent: 24 }),
  // 2026.9.8 (the v0.9.98 pin), 2026.9.7 and 2026.9.6: declared by each
  // package.json `openclaw.schemaVersions` (2026-10-03).
  "2026.9.8": Object.freeze({ state: 19, agent: 24 }),
  "2026.9.7": Object.freeze({ state: 19, agent: 24 }),
  "2026.9.6": Object.freeze({ state: 18, agent: 23 }),
  // 2026.9.5 (the v0.9.88 pin) and 2026.9.4: declared by each package.json
  // `openclaw.schemaVersions` (2026-09-20); the first live run against a real
  // database of either version turns the row into an observation.
  "2026.9.5": Object.freeze({ state: 17, agent: 21 }),
  "2026.9.4": Object.freeze({ state: 17, agent: 19 }),
  // 2026.9.3 (the v0.9.80 pin): declared by its package.json
  // `openclaw.schemaVersions` and its dist constants (2026-09-08); the first
  // live run against a real 2026.9.3 database is what turns this row into an
  // observation — if it disagrees, the declaration drifted, not this fixture.
  "2026.9.3": Object.freeze({ state: 16, agent: 19 }),
  "2026.9.2": Object.freeze({ state: 15, agent: 19 }),
  "2026.8.2": Object.freeze({ state: 15, agent: 19 }),
  "2026.9.1-beta.1": Object.freeze({ state: 12, agent: 17 }),
});
const databasePaths = (stateDir) => ({
  state: path.join(stateDir, "state", "openclaw.sqlite"),
  agent: path.join(stateDir, "agents", "main", "agent", "openclaw-agent.sqlite"),
});
const readDatabaseSchema = (file) => {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return {
      version: db.prepare("PRAGMA user_version").get().user_version,
      owner: db.prepare("SELECT role, schema_version, agent_id FROM schema_meta WHERE meta_key = 'primary'").get(),
      integrity: db.prepare("PRAGMA integrity_check").get().integrity_check,
    };
  } finally {
    db.close();
    // These are isolated, stopped fixtures. A read-only WAL open can create
    // a nonempty SHM index beside an empty WAL; neither is backup content.
    // Never delete a WAL containing frames just to satisfy preflight.
    const wal = `${file}-wal`;
    if (!fs.existsSync(wal) || fs.statSync(wal).size === 0) {
      fs.rmSync(wal, { force: true });
      fs.rmSync(`${file}-shm`, { force: true });
    }
  }
};
const assertMaterializedSchemas = ({ stateDir, version, agentDb = true }) => {
  const expected = kObservedSchemas[version];
  if (!expected) throw new Error(`Record independent schema expectations for immutable OpenClaw ${version}`);
  const paths = databasePaths(stateDir);
  for (const kind of agentDb ? ["state", "agent"] : ["state"]) {
    const observed = readDatabaseSchema(paths[kind]);
    if (observed.version !== expected[kind] || observed.integrity !== "ok") {
      throw new Error(`${version} ${kind} database contract changed: ${JSON.stringify(observed)}; expected schema ${expected[kind]}`);
    }
    if (kind === "agent" && (observed.owner?.role !== "agent" || observed.owner?.agent_id !== "main" || observed.owner?.schema_version !== expected.agent)) {
      throw new Error(`${version} did not write valid main-agent ownership: ${JSON.stringify(observed.owner)}`);
    }
  }
  return paths;
};

// Exercise public CLIs: approvals materializes global state; Doctor migrates
// one real legacy session into the agent database with ownership metadata.
// No provider call or gateway is needed. Restore caller-owned config bytes
// afterwards so Doctor's unrelated setup suggestions do not alter the test.
const materializeDatabases = ({ openclawBin, cliEnv, stateDir, version, agentDb = true }) => {
  const paths = databasePaths(stateDir);
  for (const file of Object.values(paths)) {
    for (const suffix of ["", "-wal", "-shm", "-journal"]) fs.rmSync(`${file}${suffix}`, { force: true });
  }
  const configPath = path.join(stateDir, "openclaw.json");
  const config = fs.readFileSync(configPath);
  runCliJson(openclawBin, ["approvals", "get", "--json"], { env: cliEnv });
  if (agentDb) {
    const sessionsDir = path.join(stateDir, "agents", "main", "sessions");
    fs.mkdirSync(sessionsDir, { recursive: true });
    fs.writeFileSync(path.join(sessionsDir, "sessions.json"), JSON.stringify({
      "agent:main:main": { sessionId: "11111111-1111-4111-8111-111111111111", updatedAt: 1_780_000_000_000 },
    }));
    try {
      const result = spawnSync(process.execPath, [openclawBin, "doctor", "--fix", "--non-interactive"], {
        env: scrubTestRunnerEnv(cliEnv), encoding: "utf8", timeout: 120_000, maxBuffer: 16 * 1024 * 1024,
      });
      if (result.error || result.status !== 0) {
        throw new Error(`Fixture Doctor failed (${result.status}): ${result.error?.message || ""}\n${result.stderr}\n${result.stdout}`);
      }
    } finally {
      fs.writeFileSync(configPath, config);
      fs.rmSync(path.join(stateDir, "tmp"), { recursive: true, force: true });
    }
  }
  return assertMaterializedSchemas({ stateDir, version, agentDb });
};

module.exports = { kObservedSchemas, databasePaths, readDatabaseSchema, assertMaterializedSchemas, materializeDatabases };
