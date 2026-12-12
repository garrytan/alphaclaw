// Simple FIFO async mutex with AbortSignal support for serializing
// multi-step channel, env, and Telegram-group mutations inside the server.
const createAbortError = () =>
  Object.assign(new Error("Mutation lock wait was cancelled"), {
    name: "AbortError",
    code: "mutation_lock_aborted",
  });

const createAsyncMutex = () => {
  let held = false;
  const waiters = [];

  const makeRelease = () => {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      while (waiters.length > 0) {
        const next = waiters.shift();
        next.detach();
        if (next.settled || next.signal?.aborted) {
          if (!next.settled) {
            next.settled = true;
            next.reject(createAbortError());
          }
          continue;
        }
        next.settled = true;
        next.resolve(makeRelease());
        return;
      }
      held = false;
    };
  };

  const tryAcquire = () => {
    if (held || waiters.length > 0) return null;
    held = true;
    return makeRelease();
  };

  const acquire = ({ signal = null } = {}) => {
    if (signal?.aborted) {
      return Promise.reject(createAbortError());
    }
    const immediate = tryAcquire();
    if (immediate) {
      return Promise.resolve(immediate);
    }
    return new Promise((resolve, reject) => {
      const entry = {
        signal,
        settled: false,
        resolve,
        reject,
        detach: () => {},
      };
      const onAbort = () => {
        if (entry.settled) return;
        entry.settled = true;
        const idx = waiters.indexOf(entry);
        if (idx !== -1) waiters.splice(idx, 1);
        entry.detach();
        reject(createAbortError());
      };
      entry.detach = () => {
        signal?.removeEventListener?.("abort", onAbort);
      };
      signal?.addEventListener?.("abort", onAbort, { once: true });
      waiters.push(entry);
    });
  };

  const runExclusive = async (fn, options = {}) => {
    if (options?.signal?.aborted) {
      throw createAbortError();
    }
    const release = tryAcquire() || (await acquire(options));
    try {
      return await fn();
    } finally {
      release();
    }
  };

  return {
    tryAcquire,
    acquire,
    runExclusive,
    isHeld: () => held,
  };
};

module.exports = { createAsyncMutex };
