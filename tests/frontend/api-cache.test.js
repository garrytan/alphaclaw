import { describe, expect, it, vi } from "vitest";
import {
  cachedFetch,
  getCached,
  getCacheSnapshot,
  invalidateCache,
  markCacheStale,
  setCached,
  subscribeCache,
  subscribeCacheStale,
} from "../../lib/public/js/lib/api-cache.js";

// The cache is module-level state, so every test uses its own key.

describe("frontend/api-cache", () => {
  it("gets, sets, and invalidates cache entries", () => {
    expect(getCached("")).toBe(null);
    expect(getCached("never-set")).toBe(null);

    expect(setCached("basic-key", { a: 1 })).toEqual({ a: 1 });
    expect(getCached("basic-key")).toEqual({ a: 1 });

    // Empty keys are no-ops that pass data through.
    expect(setCached("", "ignored")).toBe("ignored");
    expect(getCached("")).toBe(null);

    invalidateCache("basic-key");
    expect(getCached("basic-key")).toBe(null);
    expect(invalidateCache("")).toBeUndefined();
  });

  it("bypasses caching for empty keys or non-function fetchers", async () => {
    const fetcher = vi.fn(async () => "direct");
    await expect(cachedFetch("", fetcher)).resolves.toBe("direct");
    expect(fetcher).toHaveBeenCalledTimes(1);

    await expect(cachedFetch("bad-fetcher-key", null)).rejects.toThrow();
  });

  it("returns fresh entries without refetching", async () => {
    setCached("fresh-key", "cached-value");
    const fetcher = vi.fn(async () => "new-value");
    await expect(
      cachedFetch("fresh-key", fetcher, { maxAgeMs: 60000 }),
    ).resolves.toBe("cached-value");
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("serves stale data while revalidating in the background once", async () => {
    setCached("swr-key", "stale-value");
    let resolveFetch;
    const fetcher = vi.fn(
      () =>
        new Promise((resolve) => {
          resolveFetch = resolve;
        }),
    );
    const onRevalidate = vi.fn();

    await expect(
      cachedFetch("swr-key", fetcher, { maxAgeMs: 0, onRevalidate }),
    ).resolves.toBe("stale-value");

    // A second stale read while the revalidation is in flight does not
    // schedule another fetch.
    await expect(
      cachedFetch("swr-key", fetcher, { maxAgeMs: 0 }),
    ).resolves.toBe("stale-value");
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));

    resolveFetch("fresh-value");
    await vi.waitFor(() =>
      expect(onRevalidate).toHaveBeenCalledWith("fresh-value"),
    );
    expect(getCached("swr-key")).toBe("fresh-value");
  });

  it("keeps serving stale data when a background revalidation fails", async () => {
    setCached("swr-fail-key", "stale-value");
    const fetcher = vi.fn(async () => {
      throw new Error("upstream down");
    });
    const onRevalidate = vi.fn();

    // A failed background revalidation must neither reject this call nor
    // surface as an unhandled rejection — the stale entry stays.
    await expect(
      cachedFetch("swr-fail-key", fetcher, { maxAgeMs: 0, onRevalidate }),
    ).resolves.toBe("stale-value");
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(onRevalidate).not.toHaveBeenCalled();
    expect(getCached("swr-fail-key")).toBe("stale-value");

    // The in-flight slot was released: a later stale read retries the fetch.
    await expect(
      cachedFetch("swr-fail-key", fetcher, { maxAgeMs: 0 }),
    ).resolves.toBe("stale-value");
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2));
  });

  it("revalidates stale data without an onRevalidate callback", async () => {
    setCached("swr-silent-key", "old");
    const fetcher = vi.fn(async () => "new");

    await expect(
      cachedFetch("swr-silent-key", fetcher, { maxAgeMs: 0 }),
    ).resolves.toBe("old");
    await vi.waitFor(() => expect(getCached("swr-silent-key")).toBe("new"));
  });

  it("fans committed SWR results out to every callback sharing the request", async () => {
    let resolve;
    setCached("swr-fanout", "old");
    const fetcher = vi.fn(() => new Promise((done) => { resolve = done; }));
    const first = vi.fn();
    const second = vi.fn();
    await cachedFetch("swr-fanout", fetcher, { maxAgeMs: 0, onRevalidate: first });
    await cachedFetch("swr-fanout", fetcher, { maxAgeMs: 0, onRevalidate: second });
    resolve("new");
    await vi.waitFor(() => expect(second).toHaveBeenCalledWith("new"));
    expect(first).toHaveBeenCalledWith("new");
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("superseded SWR callbacks never deliver pre-mutation data", async () => {
    let resolve;
    setCached("swr-superseded-callback", "old");
    const callback = vi.fn();
    await cachedFetch("swr-superseded-callback", () => new Promise((done) => { resolve = done; }), {
      maxAgeMs: 0, onRevalidate: callback,
    });
    setCached("swr-superseded-callback", "saved");
    resolve("obsolete");
    for (let i = 0; i < 10; i++) await Promise.resolve();
    expect(callback).not.toHaveBeenCalled();
    expect(getCached("swr-superseded-callback")).toBe("saved");
  });

  it("refetches stale entries when staleWhileRevalidate is off", async () => {
    setCached("no-swr-key", "old");
    const fetcher = vi.fn(async () => "new");

    await expect(
      cachedFetch("no-swr-key", fetcher, {
        maxAgeMs: 0,
        staleWhileRevalidate: false,
      }),
    ).resolves.toBe("new");
    expect(getCached("no-swr-key")).toBe("new");
  });

  it("forces a refetch past a fresh cache entry", async () => {
    setCached("force-key", "old");
    const fetcher = vi.fn(async () => "forced");

    await expect(
      cachedFetch("force-key", fetcher, { maxAgeMs: 60000, force: true }),
    ).resolves.toBe("forced");
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("deduplicates concurrent uncached fetches", async () => {
    let resolveFetch;
    const fetcher = vi.fn(
      () =>
        new Promise((resolve) => {
          resolveFetch = resolve;
        }),
    );
    const otherFetcher = vi.fn(async () => "should-not-run");

    const firstPromise = cachedFetch("inflight-key", fetcher);
    const secondPromise = cachedFetch("inflight-key", otherFetcher);
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
    resolveFetch("shared-result");

    await expect(firstPromise).resolves.toBe("shared-result");
    await expect(secondPromise).resolves.toBe("shared-result");
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(otherFetcher).not.toHaveBeenCalled();
    expect(getCached("inflight-key")).toBe("shared-result");
  });
});

// Generation guards: post-mutation refreshes must never be satisfied by — or
// overwritten by — a request dispatched before the write.
describe("frontend/api-cache generation guards", () => {
  it("force does not reuse a pre-mutation in-flight promise, and the stale result cannot overwrite the fresh one", async () => {
    let resolveOld;
    const oldFetcher = vi.fn(
      () => new Promise((resolve) => (resolveOld = resolve)),
    );
    const newFetcher = vi.fn(async () => "post-mutation");

    const oldPromise = cachedFetch("gen-force-key", oldFetcher);
    await vi.waitFor(() => expect(oldFetcher).toHaveBeenCalledTimes(1));

    // A mutation happened; the caller forces a refresh. It must dispatch
    // fresh — the in-flight GET predates the write.
    const forcedPromise = cachedFetch("gen-force-key", newFetcher, { force: true });
    await expect(forcedPromise).resolves.toBe("post-mutation");
    expect(newFetcher).toHaveBeenCalledTimes(1);
    expect(getCached("gen-force-key")).toBe("post-mutation");

    // The superseded request lands late: its result must not clobber the cache.
    resolveOld("pre-mutation");
    await expect(oldPromise).resolves.toBe("pre-mutation");
    expect(getCached("gen-force-key")).toBe("post-mutation");
  });

  it("a superseded request's cleanup cannot evict the replacement in-flight entry", async () => {
    let resolveOld;
    let resolveNew;
    const oldFetcher = vi.fn(() => new Promise((resolve) => (resolveOld = resolve)));
    const newFetcher = vi.fn(() => new Promise((resolve) => (resolveNew = resolve)));
    const thirdFetcher = vi.fn(async () => "should-not-run");

    const oldPromise = cachedFetch("gen-evict-key", oldFetcher);
    const forcedPromise = cachedFetch("gen-evict-key", newFetcher, { force: true });
    await vi.waitFor(() => expect(newFetcher).toHaveBeenCalledTimes(1));

    // Old request settles first — its .finally must NOT delete the forced
    // request's in-flight entry (identity-guarded delete).
    resolveOld("old");
    await oldPromise;

    // A plain read while the forced request is still in flight dedupes onto
    // it (proving the entry survived the old request's cleanup).
    const dedupedPromise = cachedFetch("gen-evict-key", thirdFetcher);
    resolveNew("new");
    await expect(forcedPromise).resolves.toBe("new");
    await expect(dedupedPromise).resolves.toBe("new");
    expect(thirdFetcher).not.toHaveBeenCalled();
  });

  it("a setCached write (e.g. a poll) makes an older in-flight response unable to overwrite it", async () => {
    let resolveOld;
    const oldFetcher = vi.fn(() => new Promise((resolve) => (resolveOld = resolve)));
    const oldPromise = cachedFetch("gen-poll-key", oldFetcher);
    await vi.waitFor(() => expect(oldFetcher).toHaveBeenCalledTimes(1));

    setCached("gen-poll-key", "poll-write");
    resolveOld("stale");
    await expect(oldPromise).resolves.toBe("stale");
    expect(getCached("gen-poll-key")).toBe("poll-write");
  });

  it("markCacheStale keeps the rows on screen, makes the next read fetch again, and survives that read failing", async () => {
    await cachedFetch("stale-key", async () => "rows");
    const subscriber = vi.fn();
    const unsubscribe = subscribeCache("stale-key", subscriber);
    subscriber.mockClear();

    markCacheStale("stale-key");
    expect(getCached("stale-key")).toBe("rows");
    expect(subscriber).not.toHaveBeenCalled();

    const failing = vi.fn(async () => { throw Object.assign(new Error("unavailable"), { status: 503 }); });
    await expect(cachedFetch("stale-key", failing, { maxAgeMs: 30_000 })).resolves.toBe("rows");
    await vi.waitFor(() => expect(getCacheSnapshot("stale-key").error?.status).toBe(503));
    expect(failing).toHaveBeenCalledTimes(1);
    expect(getCached("stale-key")).toBe("rows");

    const fresh = vi.fn(async () => "rows plus the new channel");
    await expect(cachedFetch("stale-key", fresh, { maxAgeMs: 30_000 })).resolves.toBe("rows");
    await vi.waitFor(() => expect(getCached("stale-key")).toBe("rows plus the new channel"));
    await expect(cachedFetch("stale-key", fresh, { maxAgeMs: 30_000 })).resolves.toBe("rows plus the new channel");
    expect(fresh).toHaveBeenCalledTimes(1);

    markCacheStale("never-read-key");
    expect(getCacheSnapshot("never-read-key").loaded).toBe(false);
    unsubscribe();
  });

  it("markCacheStale supersedes an in-flight cold-key read so it cannot commit as fresh", async () => {
    const key = "stale-cold-inflight-key";
    invalidateCache(key);
    let resolveOld;
    const oldFetcher = vi.fn(() => new Promise((resolve) => { resolveOld = resolve; }));
    const freshFetcher = vi.fn(async () => ({ channels: [{ channel: "slack", accounts: [{ id: "default" }] }] }));

    const oldPromise = cachedFetch(key, oldFetcher, { maxAgeMs: 30_000 });
    await vi.waitFor(() => expect(oldFetcher).toHaveBeenCalledTimes(1));

    markCacheStale(key);

    // Pre-mutation read finishes after markCacheStale — must not become fresh cache.
    resolveOld({ channels: [] });
    await expect(oldPromise).resolves.toEqual({ channels: [] });
    expect(getCached(key)).toBe(null);
    expect(getCacheSnapshot(key).loaded).toBe(false);

    // Next read within maxAgeMs must fetch fresh instead of returning stale empty list.
    const fresh = await cachedFetch(key, freshFetcher, { maxAgeMs: 30_000 });
    expect(freshFetcher).toHaveBeenCalledTimes(1);
    expect(fresh.channels).toHaveLength(1);
    expect(getCached(key)).toEqual(fresh);
  });

  it("markCacheStale supersedes an in-flight warm-key revalidation while preserving last-known data", async () => {
    const key = "stale-warm-inflight-key";
    setCached(key, "before");
    let resolveOld;
    const oldFetcher = vi.fn(() => new Promise((resolve) => { resolveOld = resolve; }));
    const oldOnRevalidate = vi.fn();
    await expect(
      cachedFetch(key, oldFetcher, { maxAgeMs: 0, onRevalidate: oldOnRevalidate }),
    ).resolves.toBe("before");
    await vi.waitFor(() => expect(oldFetcher).toHaveBeenCalledTimes(1));

    markCacheStale(key);
    expect(getCached(key)).toBe("before");

    // A read after markCacheStale dispatches fresh rather than deduping onto oldFetcher.
    const freshFetcher = vi.fn(async () => "after-mutation");
    await expect(cachedFetch(key, freshFetcher, { maxAgeMs: 30_000 })).resolves.toBe("before");
    await vi.waitFor(() => expect(getCached(key)).toBe("after-mutation"));
    expect(freshFetcher).toHaveBeenCalledTimes(1);

    resolveOld("pre-mutation");
    for (let i = 0; i < 10; i++) await Promise.resolve();
    expect(oldOnRevalidate).not.toHaveBeenCalled();
    expect(getCached(key)).toBe("after-mutation");
  });

  it("subscribeCacheStale notifies observers on markCacheStale and stops after unsubscribe", () => {
    const key = "stale-notify-key";
    const listener = vi.fn();
    const unsubscribe = subscribeCacheStale(key, listener);

    markCacheStale(key);
    expect(listener).toHaveBeenCalledTimes(1);

    unsubscribe();
    markCacheStale(key);
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("plain reads do not dedupe onto an in-flight promise made obsolete by invalidateCache", async () => {
    let resolveOld;
    const oldFetcher = vi.fn(() => new Promise((resolve) => (resolveOld = resolve)));
    const freshFetcher = vi.fn(async () => "fresh");

    const oldPromise = cachedFetch("gen-invalidate-key", oldFetcher);
    await vi.waitFor(() => expect(oldFetcher).toHaveBeenCalledTimes(1));

    invalidateCache("gen-invalidate-key");

    const freshPromise = cachedFetch("gen-invalidate-key", freshFetcher);
    await expect(freshPromise).resolves.toBe("fresh");
    expect(freshFetcher).toHaveBeenCalledTimes(1);
    expect(getCached("gen-invalidate-key")).toBe("fresh");

    resolveOld("obsolete");
    await expect(oldPromise).resolves.toBe("obsolete");
    expect(getCached("gen-invalidate-key")).toBe("fresh");
  });
});
