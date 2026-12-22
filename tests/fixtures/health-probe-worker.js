const http = require("http");
const { parentPort, workerData } = require("worker_threads");

const { port, intervalMs } = workerData;
const latencies = [];
let stopped = false;

const probe = () =>
  new Promise((resolve) => {
    const startedAt = performance.now();
    const done = (ok) => {
      latencies.push({ ok, ms: performance.now() - startedAt });
      resolve();
    };
    http
      .get({ host: "127.0.0.1", port, path: "/health", agent: false }, (res) => {
        res.resume();
        res.on("end", () => done(res.statusCode === 200));
      })
      .on("error", () => done(false));
  });

const loop = async () => {
  await probe();
  parentPort.postMessage({ type: "ready" });
  while (!stopped) {
    await probe();
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  parentPort.postMessage({
    type: "result",
    count: latencies.length,
    failed: latencies.filter((entry) => !entry.ok).length,
    maxMs: Math.max(...latencies.map((entry) => entry.ms)),
  });
};

parentPort.on("message", () => (stopped = true));
loop();
