const { EventEmitter } = require("events");
const { createWorkerJobs } = require("../../lib/server/utils/worker-jobs");
const { createPathSizeReader } = require("../../lib/server/agents/path-size");

describe("server/utils/worker-jobs", () => {
  const setup = (options = {}) => {
    const workers = [];
    const jobs = createWorkerJobs({
      script: "job.js",
      createWorker: (file, { workerData }) => {
        const worker = Object.assign(new EventEmitter(), { file, workerData, terminate: vi.fn(), unref: vi.fn() });
        workers.push(worker);
        return worker;
      },
      ...options,
    });
    return { workers, jobs };
  };
  const settle = () => new Promise((resolve) => setImmediate(resolve));

  it("answers requests for the same work with one job, and runs different work one after the other", async () => {
    const { workers, jobs } = setup();
    const first = jobs.run("a", { n: 1 });
    expect(jobs.run("a", { n: 1 })).toBe(first);
    const second = jobs.run("b", { n: 2 });
    await settle();
    expect(workers.map((worker) => worker.workerData)).toEqual([{ n: 1 }]);
    workers[0].emit("message", { ok: true, value: 11 });
    await expect(first).resolves.toBe(11);
    await settle();
    expect(workers.map((worker) => worker.workerData)).toEqual([{ n: 1 }, { n: 2 }]);
    workers[1].emit("message", { ok: true, value: 22 });
    await expect(second).resolves.toBe(22);
    expect(workers.every((worker) => worker.unref.mock.calls.length === 1 && worker.terminate.mock.calls.length === 1)).toBe(true);
  });

  it.each([
    ["an error the job reports", (worker) => worker.emit("message", { ok: false, error: "database is locked", errcode: 5 }), "database is locked"],
    ["a crash", (worker) => worker.emit("error", new Error("out of memory")), "out of memory"],
    ["an exit without an answer", (worker) => worker.emit("exit", 1), "ended without an answer (exit 1)"],
  ])("fails only the job that failed: %s", async (_label, fail, message) => {
    const { workers, jobs } = setup();
    const failed = jobs.run("a", {});
    const next = jobs.run("b", {});
    await settle();
    fail(workers[0]);
    await expect(failed).rejects.toThrow(message);
    await settle();
    workers[1].emit("message", { ok: true, value: 1 });
    await expect(next).resolves.toBe(1);
  });

  it("ends a job that takes too long", async () => {
    const { workers, jobs } = setup({ timeoutMs: 20 });
    await expect(jobs.run("a", {})).rejects.toThrow("timed out");
    expect(workers[0].terminate).toHaveBeenCalled();
  });

  it("keeps a workspace's size for a while, and does not keep a failure", async () => {
    let at = 0;
    const run = vi.fn().mockRejectedValueOnce(new Error("no thread")).mockResolvedValueOnce(5).mockResolvedValueOnce(7);
    const read = createPathSizeReader({ jobs: { run }, ttlMs: 1000, now: () => at });
    await expect(read({ targetPath: "/w" })).rejects.toThrow("no thread");
    expect(await read({ targetPath: "/w" })).toBe(5);
    at = 999;
    expect(await read({ targetPath: "/w" })).toBe(5);
    at = 1000;
    expect(await read({ targetPath: "/w" })).toBe(7);
    expect(run).toHaveBeenCalledTimes(3);
  });
});
