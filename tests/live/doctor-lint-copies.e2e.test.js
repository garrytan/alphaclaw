const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");
const { DatabaseSync } = require("node:sqlite");
const { kEvidenceLintCheckIds } = require("../../lib/server/doctor/advisory-findings");
const { listSnapshotDirectories } = require("../../lib/server/openclaw-snapshot-sweep");
const { materializeDatabases } = require("./database-fixture");
const { kLiveEnabled, mkTemp, openclawCliUsable, readDeclaredPin, repoOpenclawBin, scrubTestRunnerEnv } = require("./live-helpers");

const kFillMb = 256;

// Which `doctor --lint` runs copy the agent database on the pinned OpenClaw.
// The medic and the overseer must never start one that does, and the snapshot
// sweep must find the copies where this OpenClaw puts them.
describe.skipIf(!kLiveEnabled || !openclawCliUsable())("doctor --lint database copies (live)", () => {
  let env;
  let agentBytes;

  beforeAll(() => {
    const home = mkTemp("doctor-lint-copies-");
    const stateDir = path.join(home, ".openclaw");
    fs.mkdirSync(stateDir);
    fs.mkdirSync(path.join(home, "tmp"));
    fs.writeFileSync(
      path.join(stateDir, "openclaw.json"),
      JSON.stringify({ gateway: { mode: "local", bind: "loopback", port: 18997, auth: { mode: "token", token: "t".repeat(40) } } }),
    );
    env = {
      ...scrubTestRunnerEnv(),
      HOME: home,
      OPENCLAW_STATE_DIR: stateDir,
      XDG_CACHE_HOME: path.join(home, "cache"),
      TMPDIR: path.join(home, "tmp"),
    };
    const { agent } = materializeDatabases({ openclawBin: repoOpenclawBin(), cliEnv: env, stateDir, version: readDeclaredPin() });
    const db = new DatabaseSync(agent);
    db.exec("CREATE TABLE zz_fill(b BLOB)");
    const insert = db.prepare("INSERT INTO zz_fill VALUES (randomblob(1048576))");
    for (let i = 0; i < kFillMb; i += 1) insert.run();
    db.exec("DROP TABLE zz_fill");
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    db.close();
    agentBytes = fs.statSync(agent).size;
    expect(agentBytes).toBeGreaterThan(kFillMb * 1024 ** 2);
  }, 300_000);

  const largestFile = (directory) => {
    let largest = 0;
    for (const entry of fs.readdirSync(directory, { withFileTypes: true, recursive: true })) {
      if (!entry.isFile()) continue;
      try {
        largest = Math.max(largest, fs.statSync(path.join(entry.parentPath, entry.name)).size);
      } catch {}
    }
    return largest;
  };

  const runLint = (only) =>
    new Promise((resolve, reject) => {
      const child = spawn(
        process.execPath,
        [repoOpenclawBin(), "doctor", "--lint", "--json", ...only.flatMap((id) => ["--only", id])],
        { env, stdio: ["ignore", "pipe", "ignore"] },
      );
      let stdout = "";
      let largestCopy = 0;
      const timer = setInterval(() => {
        try {
          for (const { directory } of listSnapshotDirectories({ env })) largestCopy = Math.max(largestCopy, largestFile(directory));
        } catch {}
      }, 10);
      child.stdout.on("data", (chunk) => { stdout += chunk; });
      child.on("error", reject);
      child.on("close", () => {
        clearInterval(timer);
        try {
          resolve({ report: JSON.parse(stdout), largestCopy });
        } catch (error) {
          reject(error);
        }
      });
    });

  it("the medic's and overseer's checks all exist and copy no agent database", async () => {
    const { report, largestCopy } = await runLint(kEvidenceLintCheckIds);
    expect(report.checksRun).toBe(kEvidenceLintCheckIds.length);
    expect(largestCopy).toBeLessThan(agentBytes / 4);
  }, 120_000);

  it("a full lint copies it, into a folder the snapshot sweep lists", async () => {
    const { largestCopy } = await runLint([]);
    expect(largestCopy).toBeGreaterThan(agentBytes / 2);
  }, 180_000);
});
