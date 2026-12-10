const loadModule = async () => import("../../lib/public/js/lib/channel-create-operation.js");

// The channel-add stream as the progress panel uses it: structured events,
// and a dropped connection that may recover instead of failing the add.
describe("frontend/channel-create-operation resume", () => {
  let handlers;
  let close;
  const start = async (options = {}) => {
    const { createChannelAccountWithProgress, kChannelCreateReconnectGraceMs } = await loadModule();
    const onEvent = vi.fn();
    const settled = { result: undefined, error: undefined };
    const promise = createChannelAccountWithProgress({
      payload: { provider: "whatsapp" },
      onEvent,
      resumeOnDisconnect: true,
      ...options,
    }).then(
      (result) => {
        settled.result = result;
      },
      (error) => {
        settled.error = error;
      },
    );
    await vi.advanceTimersByTimeAsync(0);
    return { onEvent, settled, promise, graceMs: kChannelCreateReconnectGraceMs };
  };

  beforeEach(() => {
    vi.resetModules();
    vi.useFakeTimers();
    global.window = { EventSource: function EventSource() {} };
    handlers = null;
    close = vi.fn();
    vi.doMock("../../lib/public/js/lib/api.js", () => ({
      createChannelAccount: vi.fn(),
      createChannelAccountJob: vi.fn(async () => ({ operationId: "op-1" })),
      subscribeOperationEvents: vi.fn((next) => {
        handlers = next;
        return close;
      }),
    }));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("forwards phase and step events with their server data", async () => {
    const { onEvent, settled, promise } = await start();
    handlers.onMessage({ event: "phase", data: { phase: "installing", label: "Adding WhatsApp to OpenClaw…", at: 10, budgetMs: 120000 } });
    handlers.onMessage({ event: "step", data: { name: "stopping", status: "running", at: 20, detail: { phase: "asking" } } });
    handlers.onMessage({ event: "done", data: { ok: true, restart: { durationMs: 5 } } });
    await promise;
    expect(onEvent.mock.calls.map(([entry]) => entry)).toEqual([
      { event: "phase", data: { phase: "installing", label: "Adding WhatsApp to OpenClaw…", at: 10, budgetMs: 120000 } },
      { event: "step", data: { name: "stopping", status: "running", at: 20, detail: { phase: "asking" } } },
    ]);
    expect(settled.result).toEqual({ ok: true, restart: { durationMs: 5 } });
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("rides out a dropped stream that reconnects inside the grace window", async () => {
    const { onEvent, settled, promise, graceMs } = await start();
    handlers.onError({ target: { readyState: 0 } });
    handlers.onError({ target: { readyState: 0 } });
    await vi.advanceTimersByTimeAsync(graceMs - 1000);
    expect(settled.error).toBeUndefined();
    handlers.onOpen();
    await vi.advanceTimersByTimeAsync(graceMs);
    expect(settled.error).toBeUndefined();
    expect(onEvent.mock.calls.map(([entry]) => entry)).toEqual([
      { event: "connection", data: { state: "reconnecting" } },
      { event: "connection", data: { state: "live" } },
    ]);
    handlers.onMessage({ event: "done", data: { ok: true } });
    await promise;
    expect(settled.result).toEqual({ ok: true });
  });

  it("treats the first event after a drop as the reconnect", async () => {
    const { onEvent } = await start();
    handlers.onError({ target: { readyState: 0 } });
    handlers.onMessage({ event: "step", data: { name: "launching", status: "running" } });
    expect(onEvent.mock.calls.map(([entry]) => entry.event)).toEqual(["connection", "connection", "step"]);
    expect(onEvent.mock.calls[1][0].data.state).toBe("live");
  });

  it("reports the stream as lost once the grace window passes", async () => {
    const { settled, promise, graceMs } = await start();
    handlers.onError({ target: { readyState: 0 } });
    await vi.advanceTimersByTimeAsync(graceMs + 1);
    await promise;
    expect(settled.error).toMatchObject({ code: "stream_lost", message: "Channel operation stream disconnected" });
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("does not wait on a stream the browser has given up on", async () => {
    const { settled, promise } = await start();
    handlers.onError({ target: { readyState: 2 } });
    await promise;
    expect(settled.error).toMatchObject({ code: "stream_lost" });
  });

  it("still fails at once on a dropped stream when resume is off", async () => {
    const { settled, promise } = await start({ resumeOnDisconnect: false });
    handlers.onError({ target: { readyState: 0 } });
    await promise;
    expect(settled.error).toMatchObject({ code: "stream_lost" });
  });

  it("reports a lost answer to the add request as an unknown outcome, never as a refusal", async () => {
    const api = await import("../../lib/public/js/lib/api.js");
    api.createChannelAccountJob.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    const lost = await start();
    await lost.promise;
    expect(lost.settled.error).toMatchObject({ message: "Failed to fetch", code: "stream_lost" });

    api.createChannelAccountJob.mockRejectedValueOnce(
      Object.assign(new Error("A channel account creation is already in progress"), { status: 400 }),
    );
    const refused = await start();
    await refused.promise;
    expect(refused.settled.error.message).toBe("A channel account creation is already in progress");
    expect(refused.settled.error.code).toBeUndefined();
  });

  it("carries the server's error code and hint", async () => {
    const { settled, promise } = await start();
    handlers.onMessage({ event: "error", data: { error: "OpenClaw refused the add", code: "channel_add_failed", hint: "Check the plugin allowlist." } });
    await promise;
    expect(settled.error).toMatchObject({
      message: "OpenClaw refused the add",
      code: "channel_add_failed",
      hint: "Check the plugin allowlist.",
    });
  });
});
