import { beforeEach, describe, expect, it, vi } from "vitest";

// The channel add outlives any one page: the store, not a component, holds it.
describe("frontend/channel create store", () => {
  let transport;
  let store;
  let invalidateCache;
  const loadStore = async () => import("../../lib/public/js/components/channels/create-progress/store.js");

  beforeEach(async () => {
    vi.resetModules();
    transport = { calls: [], settle: null };
    vi.doMock("../../lib/public/js/lib/channel-create-operation.js", () => ({
      createChannelAccountWithProgress: vi.fn(
        (options) =>
          new Promise((resolve, reject) => {
            transport.calls.push(options);
            transport.settle = { resolve, reject };
          }),
      ),
    }));
    invalidateCache = vi.fn();
    vi.doMock("../../lib/public/js/lib/api-cache.js", () => ({ invalidateCache }));
    store = await loadStore();
  });

  it("keeps the running add for a page that mounts later, and feeds it the server's events", async () => {
    const seenByFirstPage = [];
    const leave = store.subscribeChannelCreate((operation) => seenByFirstPage.push(operation?.status ?? null));
    const started = store.startChannelCreate({ provider: "whatsapp", name: "WhatsApp" });
    expect(store.getChannelCreateOperation()).toMatchObject({ provider: "whatsapp", status: "running" });
    expect(transport.calls[0]).toMatchObject({ payload: { provider: "whatsapp", name: "WhatsApp" }, resumeOnDisconnect: true });
    leave();

    transport.calls[0].onEvent({ event: "phase", data: { phase: "installing", at: Date.now() } });
    const seenBySecondPage = [];
    store.subscribeChannelCreate((operation) => seenBySecondPage.push(operation?.status ?? null));
    expect(store.getChannelCreateOperation().signals.map((signal) => signal.name)).toEqual(["installing"]);

    transport.settle.resolve({ ok: true, channel: "whatsapp" });
    await expect(started).resolves.toEqual({ ok: true, result: { ok: true, channel: "whatsapp" } });
    expect(store.getChannelCreateOperation().status).toBe("succeeded");
    expect(seenByFirstPage).toEqual(["running"]);
    expect(seenBySecondPage).toEqual(["succeeded"]);
  });

  it("refuses a second add while one runs and cannot dismiss a running one", async () => {
    const first = store.startChannelCreate({ provider: "whatsapp" });
    const second = await store.startChannelCreate({ provider: "telegram" });
    expect(second).toMatchObject({ ok: false, busy: true });
    expect(transport.calls).toHaveLength(1);
    store.resetChannelCreate();
    expect(store.getChannelCreateOperation().status).toBe("running");
    transport.settle.resolve({ ok: true });
    await first;
    store.resetChannelCreate();
    expect(store.getChannelCreateOperation()).toBeNull();
  });

  it("keeps a failed add, with whether its undo finished, until it is acknowledged", async () => {
    const started = store.startChannelCreate({ provider: "whatsapp" });
    transport.settle.reject(Object.assign(new Error("OpenClaw refused the add"), { rollback: "restored" }));
    const outcome = await started;
    expect(outcome.ok).toBe(false);
    expect(store.getChannelCreateOperation()).toMatchObject({
      status: "failed",
      error: { message: "OpenClaw refused the add", rollback: "restored" },
    });
    store.resetChannelCreate();
    expect(store.getChannelCreateOperation()).toBeNull();
  });

  it("drops the cached channel list when an add ends, whichever page is open, and not before", async () => {
    const added = store.startChannelCreate({ provider: "whatsapp" });
    expect(invalidateCache).not.toHaveBeenCalled();
    transport.settle.resolve({ ok: true });
    await added;
    expect(invalidateCache).toHaveBeenCalledTimes(1);
    expect(invalidateCache).toHaveBeenCalledWith("/api/channels/accounts");

    store.resetChannelCreate();
    const refused = store.startChannelCreate({ provider: "telegram" });
    transport.settle.reject(new Error("OpenClaw refused the add"));
    await refused;
    expect(invalidateCache).toHaveBeenCalledTimes(2);
  });

  it("counts mounted progress panels so the starter knows whether to toast", () => {
    expect(store.isChannelCreateWatched()).toBe(false);
    const releaseFirst = store.retainChannelCreateViewer();
    const releaseSecond = store.retainChannelCreateViewer();
    releaseFirst();
    releaseFirst();
    expect(store.isChannelCreateWatched()).toBe(true);
    releaseSecond();
    expect(store.isChannelCreateWatched()).toBe(false);
  });
});
