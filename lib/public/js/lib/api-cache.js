const kApiCache = new Map();
// key -> { promise, generation } — in-flight bookkeeping is generation-aware:
// every write path (setCached, invalidateCache, force) bumps the key's
// generation, and a request may only (a) be deduped onto and (b) write the
// cache while its dispatch generation is still current. This kills the
// post-mutation stale-refresh class: a refresh after a PUT can never be
// satisfied by — or overwritten by — a request dispatched before the write.
const kInFlightByKey = new Map();
const kGenerationByKey = new Map();
const kErrorByKey = new Map();
const kSubscribersByKey = new Map();
const kStaleListenersByKey = new Map();

export const kReadTimeoutMs = 30_000;

export const getCacheSnapshot = (key = "") => ({
  data: getCached(key),
  loaded: kApiCache.has(key),
  error: kErrorByKey.get(key) || null,
  fetching: kInFlightByKey.has(key),
  stale: kErrorByKey.has(key),
});

const notifySubscribers = (key) => {
  const snapshot = getCacheSnapshot(key);
  for (const subscriber of kSubscribersByKey.get(key) || []) subscriber(snapshot);
};

const notifyStaleListeners = (key) => {
  for (const listener of [...(kStaleListenersByKey.get(key) || [])]) {
    try {
      listener();
    } catch {}
  }
};

export const subscribeCache = (key, subscriber) => {
  let subscribers = kSubscribersByKey.get(key);
  if (!subscribers) kSubscribersByKey.set(key, (subscribers = new Set()));
  subscribers.add(subscriber);
  subscriber(getCacheSnapshot(key));
  return () => {
    subscribers.delete(subscriber);
    if (!subscribers.size) kSubscribersByKey.delete(key);
  };
};

export const subscribeCacheStale = (key, listener) => {
  const normalizedKey = String(key || "");
  if (!normalizedKey || typeof listener !== "function") return () => {};
  let listeners = kStaleListenersByKey.get(normalizedKey);
  if (!listeners) kStaleListenersByKey.set(normalizedKey, (listeners = new Set()));
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (!listeners.size) kStaleListenersByKey.delete(normalizedKey);
  };
};

const supersedeRequest = (key, reason = null) => {
  const request = kInFlightByKey.get(key);
  kInFlightByKey.delete(key);
  request?.abort(reason || Object.assign(new Error("A newer read replaced this request."), {
    code: "request_superseded",
  }));
};

const nowMs = () => Date.now();

const currentGeneration = (key) => kGenerationByKey.get(key) || 0;

const bumpGeneration = (key) => {
  const next = currentGeneration(key) + 1;
  kGenerationByKey.set(key, next);
  return next;
};

const isFresh = (entry, maxAgeMs) => {
  if (!entry) return false;
  return nowMs() - Number(entry.fetchedAt || 0) < Number(maxAgeMs || 0);
};

export const getCached = (key = "") => {
  const normalizedKey = String(key || "");
  if (!normalizedKey) return null;
  return kApiCache.get(normalizedKey)?.data ?? null;
};

export const setCached = (key = "", data = null) => {
  const normalizedKey = String(key || "");
  if (!normalizedKey) return data;
  bumpGeneration(normalizedKey);
  supersedeRequest(normalizedKey);
  kErrorByKey.delete(normalizedKey);
  const entry = {
    data,
    fetchedAt: nowMs(),
  };
  kApiCache.set(normalizedKey, entry);
  notifySubscribers(normalizedKey);
  return data;
};

export const invalidateCache = (key = "") => {
  const normalizedKey = String(key || "");
  if (!normalizedKey) return;
  // Bump so an in-flight request dispatched pre-invalidation can neither be
  // deduped onto by later reads nor write its (now obsolete) result.
  bumpGeneration(normalizedKey);
  kApiCache.delete(normalizedKey);
  kErrorByKey.delete(normalizedKey);
  supersedeRequest(normalizedKey);
  notifySubscribers(normalizedKey);
};

// Marks a key stale after an out-of-band mutation: keeps last-known data on
// screen (surviving a failed re-read), bumps generation and supersedes any
// pre-mutation in-flight read even on a cold key, and notifies stale observers.
export const markCacheStale = (key = "") => {
  const normalizedKey = String(key || "");
  if (!normalizedKey) return;
  bumpGeneration(normalizedKey);
  const hadInFlight = kInFlightByKey.has(normalizedKey);
  supersedeRequest(normalizedKey);
  const entry = kApiCache.get(normalizedKey);
  if (entry) {
    kApiCache.set(normalizedKey, { ...entry, fetchedAt: 0 });
  }
  if (hadInFlight) notifySubscribers(normalizedKey);
  notifyStaleListeners(normalizedKey);
};

// Authorization failures remove protected data immediately, including the
// copy currently rendered by mounted consumers. A denied key stays parked
// until an explicit force refresh; timer/remount reads must not retry it.
export const denyCachedKey = (key, error) => {
  bumpGeneration(key);
  kApiCache.delete(key);
  kErrorByKey.set(key, error);
  supersedeRequest(key, error);
  notifySubscribers(key);
};

export const clearApiCache = (error = null) => {
  const keys = new Set([
    ...kApiCache.keys(), ...kInFlightByKey.keys(),
    ...kErrorByKey.keys(), ...kSubscribersByKey.keys(),
  ]);
  for (const key of keys) {
    if (error) denyCachedKey(key, error);
    else invalidateCache(key);
  }
};

export const cachedFetch = async (
  key,
  fetcher,
  {
    maxAgeMs = 15000,
    force = false,
    staleWhileRevalidate = true,
    onRevalidate = null,
    timeoutMs = kReadTimeoutMs,
    acceptsSignal = false,
  } = {},
) => {
  const normalizedKey = String(key || "");
  if (!normalizedKey || typeof fetcher !== "function") {
    return fetcher();
  }

  const dispatch = () => {
    // force must NOT reuse an in-flight promise (it may predate the mutation
    // this refresh is meant to observe) — bump the generation and go fresh.
    // Every new request has its own generation, including a routine read
    // after the prior request committed. Its callbacks cannot arrive after
    // a successor and deliver an older committed value to imperative users.
    const generation = bumpGeneration(normalizedKey);
    if (force) supersedeRequest(normalizedKey);
    const controller = new AbortController();
    let rejectCancelled;
    const cancelled = new Promise((_, reject) => { rejectCancelled = reject; });
    const request = {
      generation, promise: null, committed: false,
      // Cooperative transports stop immediately. Non-cooperative fetchers
      // retain their payload-return contract, bounded by the original timer,
      // while their generation can no longer commit or notify callbacks.
      abort: (error) => controller.abort(error),
      cancel: (error) => {
        controller.abort(error);
        rejectCancelled(error);
      },
    };
    const timer = setTimeout(() => request.cancel(Object.assign(
      new Error("The request timed out. Try again."),
      { code: "read_timeout", retryable: true },
    )), timeoutMs);
    const work = Promise.resolve().then(() =>
      acceptsSignal ? fetcher({ signal: controller.signal }) : fetcher(),
    );
    const requestPromise = Promise.race([work, cancelled])
      .then((result) => {
        // A superseded request's result must never overwrite newer cache
        // state (its generation went stale via setCached/invalidate/force).
        if (currentGeneration(normalizedKey) === generation) {
          const freshEntry = { data: result, fetchedAt: nowMs() };
          kApiCache.set(normalizedKey, freshEntry);
          kErrorByKey.delete(normalizedKey);
          request.committed = true;
          notifySubscribers(normalizedKey);
        }
        return result;
      })
      .catch((error) => {
        if (currentGeneration(normalizedKey) === generation) {
          if (error?.status === 401 || error?.status === 403) {
            kApiCache.delete(normalizedKey);
          }
          kErrorByKey.set(normalizedKey, error);
          notifySubscribers(normalizedKey);
        }
        throw error;
      })
      .finally(() => {
        clearTimeout(timer);
        // Delete ONLY if the map still holds THIS promise — a superseded
        // request's cleanup must not evict its replacement (that would
        // re-open the stale-dedupe window this module exists to close).
        if (kInFlightByKey.get(normalizedKey)?.promise === requestPromise) {
          kInFlightByKey.delete(normalizedKey);
          notifySubscribers(normalizedKey);
        }
      });
    // Superseding may reject before an imperative caller next awaits it.
    // Mark it handled without swallowing the rejection delivered to callers.
    requestPromise.catch(() => {});
    request.promise = requestPromise;
    kInFlightByKey.set(normalizedKey, request);
    notifySubscribers(normalizedKey);
    return request;
  };

  const error = kErrorByKey.get(normalizedKey);
  if (!force && (error?.status === 401 || error?.status === 403)) throw error;

  const entry = kApiCache.get(normalizedKey);
  if (!force && isFresh(entry, maxAgeMs)) {
    return entry.data;
  }

  if (!force && staleWhileRevalidate && entry) {
    const inFlight = kInFlightByKey.get(normalizedKey);
    const reusable =
      inFlight && inFlight.generation === currentGeneration(normalizedKey);
    const request = reusable ? inFlight : dispatch();
    if (typeof onRevalidate === "function") {
      const backgroundPromise = request.promise.then((result) => {
        if (request.committed && currentGeneration(normalizedKey) === request.generation) {
          onRevalidate(result);
        }
        return result;
      });
      // Nobody awaits a background revalidation — a failure must not become
      // an unhandled rejection (the stale entry stays; a later call retries).
      // Only this derived chain is marked handled: dedupe consumers awaiting
      // the stored in-flight promise still receive the rejection.
      backgroundPromise.catch(() => {});
    }
    return entry.data;
  }

  const inFlight = kInFlightByKey.get(normalizedKey);
  if (
    !force &&
    inFlight &&
    inFlight.generation === currentGeneration(normalizedKey)
  ) {
    return inFlight.promise;
  }

  return dispatch().promise;
};
