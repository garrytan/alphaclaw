const { DatabaseSync } = require("node:sqlite");
const { parentPort, workerData } = require("node:worker_threads");
const { answerWorkerJob } = require("../../utils/worker-jobs");
const { getDailySummary } = require("./summary");

// Off the main thread a read may wait for the gateway's writes.
const kBusyTimeoutMs = 5000;

const readSummary = ({ dbPath, options }) => {
  const database = new DatabaseSync(dbPath, { readOnly: true });
  try {
    database.exec(`PRAGMA busy_timeout=${kBusyTimeoutMs};`);
    return getDailySummary({ database, ...options });
  } finally {
    database.close();
  }
};

if (parentPort) answerWorkerJob(parentPort, () => readSummary(workerData));
