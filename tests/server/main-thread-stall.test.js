const express = require("express");
const { createMainThreadStall, describeRequest } = require("../../lib/server/main-thread-stall");

describe("server/main-thread-stall", () => {
  const setup = () => {
    const world = { at: 0, cpuMs: 0, beat: null, lines: [] };
    const stall = createMainThreadStall({
      now: () => world.at,
      wallClock: () => Date.parse("2026-01-05T00:00:00Z") + world.at,
      cpuUsage: () => ({ user: world.cpuMs * 600, system: world.cpuMs * 400 }),
      setTimer: (fn) => (world.beat = fn),
      clearTimer: () => (world.beat = null),
      logger: { warn: (line) => world.lines.push(line) },
    });
    const pass = (ms, cpuMs = 0) => {
      world.at += ms;
      world.cpuMs += cpuMs;
      world.beat();
    };
    return { world, stall, pass };
  };

  it("says when the thread stopped, for how long, that it was computing, and the steps that had started", () => {
    const { world, stall, pass } = setup();
    stall.start();
    stall.noteStep("disk space");
    pass(250, 5);
    world.at += 100;
    stall.noteStep("relay brain archive");
    world.at += 100;
    stall.noteStep(() => "GET /api/agents/:id/workspace-size");
    pass(7_750, 7_000);
    expect(world.lines).toEqual([
      "[alphaclaw] main thread stopped for 7.7 s from 2026-01-05T00:00:00.250Z: computing (7.0 s of CPU time); last steps started: relay brain archive (+0.1 s), GET /api/agents/:id/workspace-size (+0.2 s)",
    ]);
  });

  it("calls a stop with hardly any CPU time waiting, and names the last step from before it", () => {
    const { world, stall, pass } = setup();
    stall.start();
    stall.noteStep("agentrun-reporter ingest");
    pass(250);
    pass(5_050, 40);
    expect(world.lines).toEqual([
      "[alphaclaw] main thread stopped for 4.8 s from 2026-01-05T00:00:00.250Z: waiting (0.0 s of CPU time); last steps started: agentrun-reporter ingest (-0.3 s)",
    ]);
  });

  it("logs one line per stop and none for a delay up to a second", () => {
    const { world, stall, pass } = setup();
    stall.start();
    pass(1_250, 900);
    pass(250);
    expect(world.lines).toEqual([]);
    pass(1_300, 900);
    pass(250);
    pass(250);
    expect(world.lines).toHaveLength(1);
    expect(world.lines[0]).toContain("no step noted");
    stall.stop();
    expect(world.beat).toBeNull();
  });

  it("reports a real block of the thread", async () => {
    const lines = [];
    const stall = createMainThreadStall({ beatMs: 10, stallMs: 150, logger: { warn: (line) => lines.push(line) } });
    stall.start();
    await new Promise((resolve) => setTimeout(resolve, 30));
    stall.noteStep("a long loop");
    const until = performance.now() + 400;
    while (performance.now() < until);
    await new Promise((resolve) => setTimeout(resolve, 30));
    stall.stop();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("a long loop");
  });

  it("names a request by its route, and never shows the rest of a path no route matched", async () => {
    const seen = [];
    const app = express();
    app.use((req, res, next) => {
      res.on("finish", () => seen.push(describeRequest(req)));
      next();
    });
    const router = express.Router();
    router.get("/items/:id", (req, res) => res.end());
    app.use("/api/things", router);
    app.get("/rescue/:token", (req, res) => res.end());
    app.use((req, res) => res.status(404).end());
    const server = app.listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    for (const url of ["/api/things/items/42?key=secret-1", "/rescue/secret-2", "/hooks/secret-3/x", "/api/other/secret-4", "/"]) await fetch(base + url);
    await new Promise((resolve) => server.close(resolve));
    expect(seen).toEqual(["GET /api/things/items/:id", "GET /rescue/:token", "GET /hooks", "GET /api/other", "GET /"]);
  });
});
