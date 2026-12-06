// Imported only by the caught bootstrap in eligible gateway invocations.
// No AlphaClaw server initialization or OpenClaw internals are imported here.
const { isMainThread } = require("node:worker_threads");

// OpenClaw 2026.12.3+ preserves Linux gateway argv instead of setting
// process.title = "openclaw-gateway", so the serving child is also identified
// by the resource-profile singleton published during startGatewayServer boot.
const kGatewayResourceProfileSymbol = Symbol.for("openclaw.gatewayResourceProfile");

const isServingGatewayProcess = (processImpl, globalImpl) =>
  processImpl.title === "openclaw-gateway" ||
  Boolean(globalImpl?.[kGatewayResourceProfileSymbol]?.current);

const startGatewayTelemetryPreload = ({
  stripOwnOptions = () => {},
  processImpl = process,
  globalImpl = globalThis,
  mainThread = isMainThread,
  now = Date.now,
  setIntervalImpl = setInterval,
  clearIntervalImpl = clearInterval,
  startSampler = (options) =>
    require("./telemetry-sampler").startGatewayMemorySampler(options),
} = {}) => {
  let timer = null;
  let sampler = null;
  let finished = false;
  const startedAt = now();
  const finishWaiting = () => {
    finished = true;
    if (timer) clearIntervalImpl(timer);
    timer = null;
    stripOwnOptions();
  };
  const check = () => {
    if (finished) return;
    try {
      if (!mainThread || processImpl.platform !== "linux") {
        finishWaiting();
      } else if (isServingGatewayProcess(processImpl, globalImpl)) {
        // Keep our option through launcher respawns, then remove it before
        // ordinary gateway tool children inherit a package-file dependency.
        finishWaiting();
        sampler = startSampler({ stateDir: processImpl.env.OPENCLAW_STATE_DIR });
      } else if (now() - startedAt >= 15 * 60 * 1000) {
        finishWaiting();
      }
    } catch {
      finishWaiting();
    }
  };
  check();
  if (!finished) {
    timer = setIntervalImpl(check, 1000);
    timer.unref?.();
  }
  return {
    stop() {
      finishWaiting();
      sampler?.stop?.();
    },
  };
};

module.exports = { startGatewayTelemetryPreload };
