const http = require("http");
const path = require("path");
const { Worker } = require("worker_threads");

// Serves handler (an Express app) with a /health of its own, asks /health from
// another thread all the time fn runs, and returns what that thread saw and
// the longest CPU time the main thread used without a turn.
const measureWhile = async (app, fn) => {
  const server = http.createServer((req, res) => (req.url === "/health" ? res.end("ok") : app(req, res)));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const worker = new Worker(path.join(__dirname, "..", "..", "fixtures", "health-probe-worker.js"), { workerData: { port, intervalMs: 5 } });
  const next = (type) =>
    new Promise((resolve, reject) => {
      worker.on("message", (event) => event.type === type && resolve(event));
      worker.once("error", reject);
    });
  await next("ready");
  let last = process.threadCpuUsage();
  let cpuMs = 0;
  const beat = () => {
    const { user, system } = process.threadCpuUsage(last);
    cpuMs = Math.max(cpuMs, (user + system) / 1000);
    last = process.threadCpuUsage();
  };
  const timer = setInterval(beat, 5);
  try {
    const value = await fn(`http://127.0.0.1:${port}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
    beat();
    const result = next("result");
    worker.postMessage("stop");
    return { value, cpuMs, health: await result };
  } finally {
    clearInterval(timer);
    await worker.terminate();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
};

module.exports = { measureWhile };
