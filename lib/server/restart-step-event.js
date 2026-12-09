// One wire shape for a gateway restart step, shared by the restart operation
// stream (routes/system.js) and the channel-add stream (routes/agents.js):
// { name, label, status, at, budgetMs?, detail? }. Internal step ids never
// render; these labels are the operator copy.
const kRestartStepLabels = Object.freeze({
  preparing_plugins: "Checking plugins",
  stopping: "Stopping gateway",
  launching: "Starting gateway",
  waiting_ready: "Waiting for health check",
  upgrading_data: "Upgrading OpenClaw data",
  converging: "Re-applying AlphaClaw settings",
  box_lock: "Waiting for the box lock",
  waiting_for_lock: "Waiting for another gateway operation",
  ready: "Ready",
});

const kStepNamePattern = /^[a-z][a-z0-9_]{0,39}$/;
const kStepStatuses = new Set(["running", "done", "skipped", "warning", "failed"]);
// The cold start's structured step details. Only these keys cross the stream,
// as numbers, booleans or short single-line strings: a step never carries
// gateway output, so nothing here needs secret redaction.
const kStepDetailKeys = [
  "phase",
  "status",
  "reason",
  "how",
  "graceSeconds",
  "waitSeconds",
  "activeWork",
  "owner",
  "holderStep",
];
const kStepDetailTextMax = 80;

const toStepDetail = (detail) => {
  if (!detail || typeof detail !== "object" || Array.isArray(detail)) return null;
  const safe = {};
  for (const key of kStepDetailKeys) {
    const value = detail[key];
    if (typeof value === "number" && Number.isFinite(value)) safe[key] = value;
    else if (typeof value === "boolean") safe[key] = value;
    else if (typeof value === "string" && value) {
      safe[key] = value.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, kStepDetailTextMax);
    }
  }
  return Object.keys(safe).length ? safe : null;
};

const toRestartStepEvent = ({ step, status, budgetMs, detail } = {}, { at = Date.now() } = {}) => {
  const name = String(step || "").trim();
  if (!kStepNamePattern.test(name)) return null;
  const safeStatus = kStepStatuses.has(status) ? status : "running";
  const safeDetail = toStepDetail(detail);
  return {
    name,
    label: kRestartStepLabels[name] || name,
    status: safeStatus,
    at,
    ...(Number.isFinite(budgetMs) && budgetMs > 0 ? { budgetMs } : {}),
    ...(safeDetail ? { detail: safeDetail } : {}),
  };
};

module.exports = { kRestartStepLabels, toRestartStepEvent };
