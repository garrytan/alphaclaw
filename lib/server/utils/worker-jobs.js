const { Worker } = require("node:worker_threads");

// Runs a module's synchronous work in a worker thread, so a long directory
// walk or database read never stops the thread that answers /health.
//
//   run(key, data) ─ same key already running or waiting ─► that promise
//        │
//        ▼ (one job at a time per queue: a burst of requests cannot start a
//        │  burst of threads)
//   new Worker(script, { workerData: data }) ─ message {ok, value|error} ─► settle
//
// The script posts one message and ends. The thread is unref'd: a job never
// keeps the process alive.
const kJobTimeoutMs = 5 * 60 * 1000;

const createWorkerJobs = ({ script, timeoutMs = kJobTimeoutMs, createWorker = (file, options) => new Worker(file, options) }) => {
  const jobs = new Map();
  let tail = Promise.resolve();

  const start = (data) =>
    new Promise((resolve, reject) => {
      const worker = createWorker(script, { workerData: data });
      worker.unref?.();
      const settle = (fn, value) => {
        clearTimeout(timer);
        fn(value);
        void worker.terminate?.();
      };
      const timer = setTimeout(() => settle(reject, new Error(`background job timed out after ${Math.round(timeoutMs / 1000)} s`)), timeoutMs);
      timer.unref?.();
      worker.once("message", (reply) => {
        if (reply?.ok) settle(resolve, reply.value);
        else settle(reject, Object.assign(new Error(reply?.error || "background job failed"), reply?.errcode ? { errcode: reply.errcode } : {}));
      });
      worker.once("error", (error) => settle(reject, error));
      worker.once("exit", (code) => settle(reject, new Error(`background job ended without an answer (exit ${code})`)));
    });

  const run = (key, data) => {
    if (jobs.has(key)) return jobs.get(key);
    const job = tail.then(() => start(data)).finally(() => jobs.delete(key));
    jobs.set(key, job);
    tail = job.catch(() => {});
    return job;
  };

  return { run };
};

// The worker side: post what fn returns, or its error.
const answerWorkerJob = (parentPort, fn) => {
  try {
    parentPort.postMessage({ ok: true, value: fn() });
  } catch (error) {
    parentPort.postMessage({ ok: false, error: String(error?.message || error), errcode: error?.errcode });
  }
};

module.exports = { createWorkerJobs, answerWorkerJob };
