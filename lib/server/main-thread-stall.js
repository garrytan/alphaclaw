// One log line after the server's main thread stood still for more than a
// second: when, how long, whether it was computing or waiting, and which steps
// had started. While it stands still nothing is answered, /health included, and
// the sampled event-loop warning (system-resources.js) needs several bad
// windows in a row, so a single freeze passed without a trace.
//
//   noteStep(label)  ─ a request or a repeating task starts ─► ring of the last few
//   beat every 250 ms ─ came more than 1 s late ─► the line, with the ring
//
// Computing against waiting comes from the thread's own CPU time: near the
// length of the stall means computing (or garbage collection), near zero means
// it waited for a disk, a lock or a free CPU.
const kBeatMs = 250;
const kStallMs = 1000;
const kKeptSteps = 12;
const kLoggedSteps = 5;
const kComputingShare = 0.5;

const createMainThreadStall = ({
  beatMs = kBeatMs,
  stallMs = kStallMs,
  now = () => performance.now(),
  wallClock = Date.now,
  cpuUsage = () => process.threadCpuUsage(),
  setTimer = setInterval,
  clearTimer = clearInterval,
  logger = console,
} = {}) => {
  let timer = null;
  let lastBeatAt = 0;
  let lastCpuUs = 0;
  let steps = [];

  const cpuUs = () => {
    const { user, system } = cpuUsage();
    return user + system;
  };
  const seconds = (ms) => `${(ms / 1000).toFixed(1)} s`;

  // label: a string, or a function read only if the step is logged.
  const noteStep = (label) => {
    if (!timer) return;
    steps.push({ label, at: now() });
    if (steps.length > kKeptSteps) steps.shift();
  };

  // The steps that started since the last beat, else the last one before it.
  const describeSteps = () => {
    const since = steps.filter((step) => step.at >= lastBeatAt);
    const shown = (since.length ? since : steps.slice(-1)).slice(-kLoggedSteps);
    if (!shown.length) return "no step noted";
    return `last steps started: ${shown
      .map(({ label, at }) => `${typeof label === "function" ? label() : label} (${at >= lastBeatAt ? "+" : "-"}${seconds(Math.abs(at - lastBeatAt))})`)
      .join(", ")}`;
  };

  const beat = () => {
    const at = now();
    const cpu = cpuUs();
    const lateMs = at - lastBeatAt - beatMs;
    if (lateMs > stallMs) {
      const cpuMs = (cpu - lastCpuUs) / 1000;
      const kind = cpuMs >= lateMs * kComputingShare ? "computing" : "waiting";
      logger.warn(
        `[alphaclaw] main thread stopped for ${seconds(lateMs)} from ${new Date(wallClock() - (at - lastBeatAt)).toISOString()}: ${kind} (${seconds(cpuMs)} of CPU time); ${describeSteps()}`,
      );
    }
    lastBeatAt = at;
    lastCpuUs = cpu;
  };

  return {
    noteStep,
    start: () => {
      if (timer) return;
      lastBeatAt = now();
      lastCpuUs = cpuUs();
      timer = setTimer(beat, beatMs);
      timer?.unref?.();
    },
    stop: () => {
      if (timer) clearTimer(timer);
      timer = null;
      steps = [];
    },
  };
};

// Method and route pattern. A path no route matched keeps only its first
// part (two under /api): the rest can hold a token or an id.
const describeRequest = (req) => {
  if (typeof req.route?.path === "string") return `${req.method} ${req.baseUrl || ""}${req.route.path}`;
  const parts = String(req.path || "/").split("/").filter(Boolean);
  return `${req.method} /${parts.slice(0, parts[0] === "api" ? 2 : 1).join("/")}`;
};

const mainThreadStall = createMainThreadStall();
const noteStep = mainThreadStall.noteStep;
const noteRequestStep = (req, res, next) => {
  noteStep(() => describeRequest(req));
  next();
};

module.exports = { createMainThreadStall, describeRequest, mainThreadStall, noteStep, noteRequestStep };
