// Background scans (git push checks, the Doctor workspace scan) read whole
// repositories and trees. Started with the process they compete with the
// gateway's own start for the disk and the CPU, so they wait here until the
// gateway first answers ready, or kFallbackMs when it never does.
const kFallbackMs = 10 * 60 * 1000;

const createAfterGatewayReady = ({
  fallbackMs = kFallbackMs,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  logger = console,
} = {}) => {
  let open = false;
  let stopped = false;
  let timer = null;
  let waiting = [];

  const runTask = (task) => {
    try {
      Promise.resolve(task()).catch((error) => logger.warn?.(`[alphaclaw] background task after gateway ready failed: ${error?.message || error}`));
    } catch (error) {
      logger.warn?.(`[alphaclaw] background task after gateway ready failed: ${error?.message || error}`);
    }
  };
  const release = () => {
    if (open || stopped) return;
    open = true;
    if (timer) clearTimer(timer);
    timer = null;
    const tasks = waiting;
    waiting = [];
    for (const task of tasks) runTask(task);
  };

  return {
    isOpen: () => open,
    run: (task) => {
      if (stopped) return;
      if (open) {
        runTask(task);
        return;
      }
      waiting.push(task);
      if (!timer) {
        timer = setTimer(release, fallbackMs);
        timer?.unref?.();
      }
    },
    onGatewayReady: release,
    stop: () => {
      stopped = true;
      waiting = [];
      if (timer) clearTimer(timer);
      timer = null;
    },
  };
};

module.exports = { createAfterGatewayReady };
