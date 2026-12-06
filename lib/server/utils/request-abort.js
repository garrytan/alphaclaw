const { AsyncLocalStorage } = require("async_hooks");

const requestAbortStore = new AsyncLocalStorage();

// Express 4 / Node 24 safe HTTP client-disconnect AbortSignal.
// Do NOT listen on bare `req.on("close")` — Node 18+/24 emits `req "close"`
// as soon as express.json() finishes reading the request body, well before
// the route handler runs. `res.on("close")` with `!res.writableEnded` plus
// `req.on("aborted")` fires only on genuine premature client disconnect.
const createRequestAbortSignal = (req, res) => {
  const controller = new AbortController();
  let cleaned = false;

  const off = (emitter, event, fn) => {
    if (!emitter) return;
    if (typeof emitter.off === "function") emitter.off(event, fn);
    else if (typeof emitter.removeListener === "function") emitter.removeListener(event, fn);
  };

  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    off(res, "close", onResClose);
    off(req, "aborted", onReqAborted);
  };

  const abort = () => {
    cleanup();
    if (!controller.signal.aborted) {
      controller.abort();
    }
  };

  const onResClose = () => {
    if (!res?.writableEnded) abort();
    else cleanup();
  };

  const onReqAborted = () => {
    abort();
  };

  if (req?.aborted || (res?.destroyed && !res?.writableEnded)) {
    controller.abort();
    cleaned = true;
  } else {
    res?.on?.("close", onResClose);
    req?.on?.("aborted", onReqAborted);
  }

  return { signal: controller.signal, cleanup };
};

const getRequestAbortSignal = () => requestAbortStore.getStore() ?? null;

const runWithRequestAbortSignal = async (req, res, fn) => {
  const { signal, cleanup } = createRequestAbortSignal(req, res);
  try {
    return await requestAbortStore.run(signal, () => fn(signal));
  } finally {
    cleanup();
  }
};

module.exports = {
  createRequestAbortSignal,
  getRequestAbortSignal,
  runWithRequestAbortSignal,
};
