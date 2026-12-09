import { markCacheStale } from "../../../lib/api-cache.js";
import { createChannelAccountWithProgress } from "../../../lib/channel-create-operation.js";
import {
  applyChannelCreateEvent,
  createChannelCreateOperation,
  kChannelCreateStatus,
  settleChannelCreateFailure,
  settleChannelCreateSuccess,
} from "./model.js";

// The one channel add this browser tab is running (the server refuses a
// second one). It lives in the module, not in a component, so hiding the
// modal or opening another page (View logs) never loses the progress or the
// outcome: any page that mounts the hook picks it up again.
const kChannelAccountsCacheKey = "/api/channels/accounts";
let operation = null;
let viewers = 0;
const listeners = new Set();

const publish = (next) => {
  operation = next;
  for (const listener of [...listeners]) {
    try {
      listener(next);
    } catch {}
  }
  return next;
};

export const getChannelCreateOperation = () => operation;

export const subscribeChannelCreate = (listener) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

// A mounted progress panel registers itself, so whoever started the add
// knows whether anyone is looking at the outcome (else it sends a toast).
export const retainChannelCreateViewer = () => {
  viewers += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    viewers = Math.max(0, viewers - 1);
  };
};

export const isChannelCreateWatched = () => viewers > 0;

export const startChannelCreate = async (payload = {}) => {
  if (operation?.status === kChannelCreateStatus.RUNNING) {
    return { ok: false, busy: true, error: new Error("A channel is already being added") };
  }
  publish(
    createChannelCreateOperation({
      provider: payload.provider,
      name: payload.name,
      startedAt: Date.now(),
    }),
  );
  try {
    const result = await createChannelAccountWithProgress({
      payload,
      resumeOnDisconnect: true,
      onEvent: (entry) => publish(applyChannelCreateEvent(operation, entry, Date.now())),
    });
    publish(settleChannelCreateSuccess(operation, result, Date.now()));
    return { ok: true, result: result || {} };
  } catch (error) {
    publish(settleChannelCreateFailure(operation, error, Date.now()));
    return { ok: false, error };
  } finally {
    // The add may end with no Channels page mounted to refresh its list, so
    // the cached list is marked stale here: the next page to show it reads
    // again, and the rows on screen stay if that read fails.
    markCacheStale(kChannelAccountsCacheKey);
  }
};

// Acknowledges a finished add. A running one cannot be dismissed.
export const resetChannelCreate = () => {
  if (!operation || operation.status === kChannelCreateStatus.RUNNING) return;
  publish(null);
};

export const __resetChannelCreateStoreForTests = () => {
  operation = null;
  viewers = 0;
  listeners.clear();
};
