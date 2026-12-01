const createDisposableRegistry = ({ logger = console } = {}) => {
  const serviceDisposables = [];
  const dbDisposables = [];
  let disposed = false;

  const registerDisposable = (name, fn, { phase = "service" } = {}) => {
    if (typeof fn !== "function") return;
    const entry = { name: String(name || "unnamed"), fn };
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
    for (const { name, fn } of ordered) {
      try {
        await fn();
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
};
