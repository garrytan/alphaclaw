const kDefaultDisposeTimeoutMs = 1500;

const runWithTimeout = async (fn, timeoutMs) => {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    await fn();
    return;
  }
  let timer = null;
  try {
    await Promise.race([
      Promise.resolve().then(() => fn()),
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`disposable timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
};

const createDisposableRegistry = ({
  logger = console,
  defaultTimeoutMs = kDefaultDisposeTimeoutMs,
} = {}) => {
  const serviceDisposables = [];
  const dbDisposables = [];
  let disposed = false;

  const registerDisposable = (
    name,
    fn,
    { phase = "service", timeoutMs = defaultTimeoutMs } = {},
  ) => {
    if (typeof fn !== "function") return;
    const entry = { name: String(name || "unnamed"), fn, timeoutMs };
    if (phase === "database") {
      dbDisposables.push(entry);
    } else {
      serviceDisposables.push(entry);
    }
  };

  const disposeAll = async () => {
    if (disposed) return [];
    disposed = true;
    const errors = [];
    const ordered = [
      ...[...serviceDisposables].reverse(),
      ...[...dbDisposables].reverse(),
    ];
    for (const { name, fn, timeoutMs } of ordered) {
      try {
        await runWithTimeout(fn, timeoutMs);
      } catch (error) {
        errors.push({ name, error });
        logger.error(
          `[alphaclaw] dispose failed (${name}): ${error?.message || error}`,
        );
      }
    }
    return errors;
  };

  const listDisposables = () => ({
    services: serviceDisposables.map((entry) => entry.name),
    databases: dbDisposables.map((entry) => entry.name),
  });

  return {
    registerDisposable,
    disposeAll,
    listDisposables,
  };
};

module.exports = {
  createDisposableRegistry,
  kDefaultDisposeTimeoutMs,
};
