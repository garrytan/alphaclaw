const fs = require("node:fs");
const { parentPort, workerData } = require("node:worker_threads");
const { answerWorkerJob } = require("../utils/worker-jobs");
const { calculatePathSizeBytes } = require("./path-size");

if (parentPort) answerWorkerJob(parentPort, () => calculatePathSizeBytes({ fsImpl: fs, targetPath: workerData.targetPath }));
