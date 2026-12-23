const express = require("express");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { DatabaseSync } = require("node:sqlite");
const { createAgentsService } = require("../../lib/server/agents/service");
const { registerAgentRoutes } = require("../../lib/server/routes/agents");
const { registerBrowseRoutes } = require("../../lib/server/routes/browse");
const { registerUsageRoutes } = require("../../lib/server/routes/usage");
const usageDb = require("../../lib/server/db/usage");
const { measureWhile } = require("./helpers/main-thread-probe");

// Opening the Setup UI sends these three requests. Each did all its work on
// the thread that answers /health, seconds of it on a large box (ALPH-409).
// The limit is CPU time of the main thread, so a busy test machine does not
// change it; /health is held far below a host's 5 s check.
const kMaxCpuMs = 100;
const kMaxHealthMs = 1500;
const kDirs = 200;
const kFilesPerDir = 200;
const kEvents = 60_000;

describe("Setup UI requests leave /health answering (ALPH-409)", () => {
  let rootDir;
  let openclawDir;

  beforeAll(() => {
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "ui-responsive-"));
    openclawDir = path.join(rootDir, ".openclaw");
    const workspace = path.join(openclawDir, "workspace");
    for (let d = 0; d < kDirs; d += 1) {
      const dir = path.join(workspace, `dir-${d}`);
      fs.mkdirSync(dir, { recursive: true });
      for (let f = 0; f < kFilesPerDir; f += 1) fs.writeFileSync(path.join(dir, `file-${f}.md`), "12345");
    }
    fs.writeFileSync(path.join(openclawDir, "openclaw.json"), JSON.stringify({ agents: { list: [{ id: "main", default: true, workspace }] } }));
    const { path: dbPath } = usageDb.initUsageDb({ rootDir });
    const db = new DatabaseSync(dbPath);
    const insert = db.prepare(
      "INSERT INTO usage_events (timestamp, session_id, session_key, provider, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, total_tokens) VALUES (?, ?, ?, 'anthropic', ?, 100, 20, 50, 5, 175)",
    );
    db.exec("BEGIN");
    for (let i = 0; i < kEvents; i += 1) insert.run(Date.now() - i * 30_000, `s-${i % 50}`, `agent:main:${i % 50}`, `claude-opus-5-${i % 3}`);
    db.exec("COMMIT");
    db.close();
  }, 120_000);

  afterAll(() => {
    usageDb.closeUsageDb();
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  const get = async (base, url) => {
    const res = await fetch(base + url);
    expect(res.status).toBe(200);
    return res.text();
  };
  const expectResponsive = ({ cpuMs, health }) => {
    expect(health.failed).toBe(0);
    expect(health.count).toBeGreaterThan(1);
    expect(health.maxMs).toBeLessThan(kMaxHealthMs);
    expect(cpuMs).toBeLessThan(kMaxCpuMs);
  };

  it("while an agent's workspace is measured, once for requests that arrive together", async () => {
    const app = express();
    registerAgentRoutes({ app, agentsService: createAgentsService({ OPENCLAW_DIR: openclawDir }) });
    const measured = await measureWhile(app, (base) =>
      Promise.all([get(base, "/api/agents/main/workspace-size"), get(base, "/api/agents/main/workspace-size")]),
    );
    for (const body of measured.value) expect(JSON.parse(body)).toMatchObject({ ok: true, exists: true, sizeBytes: kDirs * kFilesPerDir * 5 });
    expectResponsive(measured);
  }, 60_000);

  it("while 30 days of usage are added up, with the same answer as in the main thread", async () => {
    const app = express();
    registerUsageRoutes({
      app,
      requireAuth: (req, res, next) => next(),
      getDailySummary: usageDb.readDailySummary,
      getSessionsList: usageDb.getSessionsList,
      getSessionDetail: usageDb.getSessionDetail,
      getSessionTimeSeries: usageDb.getSessionTimeSeries,
    });
    const measured = await measureWhile(app, (base) => get(base, "/api/usage/summary?days=30"));
    const { summary } = JSON.parse(measured.value);
    expect(summary.totals.turnCount).toBeGreaterThan(kEvents / 2);
    expect(summary.totals).toEqual(JSON.parse(JSON.stringify(usageDb.getDailySummary({ days: 30, timeZone: "UTC" }).totals)));
    expectResponsive(measured);
  }, 60_000);

  it("while the file tree is read", async () => {
    const app = express();
    registerBrowseRoutes({ app, fs, kRootDir: openclawDir });
    const measured = await measureWhile(app, (base) => get(base, "/api/browse/tree"));
    const workspace = JSON.parse(measured.value).root.children.find((node) => node.name === "workspace");
    expect(workspace.children).toHaveLength(kDirs);
    expect(workspace.children[0].children).toHaveLength(kFilesPerDir);
    expectResponsive(measured);
  }, 60_000);
});
