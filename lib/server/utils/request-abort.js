const createRequestAbortSignal = (req, res) => {
  const controller = new AbortController();
  const abort = () => {
    if (!controller.signal.aborted) controller.abort();
  };
  const onResClose = () => {
    if (!res?.writableEnded) abort();
  };
  if (
    res?.destroyed ||
    req?.aborted ||
    req?.socket?.destroyed ||
    (req?.destroyed && !req?.complete)
  ) {
    abort();
  } else {
    res?.on?.("close", onResClose);
    req?.on?.("aborted", abort);
  }
  const cleanup = () => {
    res?.removeListener?.("close", onResClose);
    req?.removeListener?.("aborted", abort);
  };
  return { signal: controller.signal, cleanup };
};

module.exports = { createRequestAbortSignal };
