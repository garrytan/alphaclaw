const fs = require("fs");
const os = require("os");
const path = require("path");
const {
  createChatBridgeTestKit,
  createDurableTestStore,
  waitUntil,
} = require("./helpers/chat-gateway-harness");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const createRecordingStore = () => {
  const captured = [];
  return {
    captured,
    chatRunsStore: {
      claimSend() { return { claimed: true }; },
      markRunning() {},
      markStopRequested() {},
      markTerminal(call) {
        captured.push(call);
      },
      findRun() {
        return null;
      },
      listMarkers() {
        return [];
      },
    },
  };
};

describe("server/chat stop lifecycle", () => {
  let originalGatewayToken;
  let cleanups;
  let kit;

  beforeEach(() => {
    originalGatewayToken = process.env.OPENCLAW_GATEWAY_TOKEN;
    cleanups = [];
    kit = createChatBridgeTestKit({ cleanups });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    while (cleanups.length) {
      const fn = cleanups.pop();
      try {
        await fn();
      } catch {
        // best-effort cleanup
      }
    }
    if (originalGatewayToken === undefined) {
      delete process.env.OPENCLAW_GATEWAY_TOKEN;
    } else {
      process.env.OPENCLAW_GATEWAY_TOKEN = originalGatewayToken;
    }
  });

  const abortRequests = (harness) =>
    harness.requests.filter((frame) => frame.method === "chat.abort");

  const emitLifecycleEnd = (harness, runId) => {
    harness.emit({
      type: "event",
      event: "agent",
      payload: { runId, stream: "lifecycle", data: { phase: "end" } },
    });
  };

  it("confirms a stop through the gateway lifecycle end", async () => {
    const harness = await kit.startGatewayHarness();
    const { captured, chatRunsStore } = createRecordingStore();
    const service = kit.createService(harness, { chatRunsStore });
    const browser = await kit.openBrowser(service);
    await kit.startRun({ harness, browser, sessionKey: "st-1", runId: "r1" });

    harness.onRequest = (frame) => {
      if (frame.method === "chat.abort") harness.respond(frame.id, {});
    };
    browser.send({ type: "stop", sessionKey: "st-1" });
    const stopping = await browser.waitFor(
      (m) => m.type === "stopping" && m.sessionKey === "st-1",
      "stopping frame",
    );
    expect(stopping.runId).toBe("r1");

    await waitUntil(
      () => abortRequests(harness).length >= 1,
      "chat.abort request",
    );
    expect(abortRequests(harness)[0].params).toEqual({ sessionKey: "st-1" });

    emitLifecycleEnd(harness, "r1");
    const done = await browser.waitFor(
      (m) => m.type === "done" && m.sessionKey === "st-1",
      "stopped done",
    );
    expect(done).toMatchObject({
      reason: "stopped",
      stopped: true,
      confidence: "confirmed",
      runId: "r1",
    });

    expect(captured).toHaveLength(1);
    expect(captured[0]).toMatchObject({
      sessionKey: "st-1",
      runId: "r1",
      status: "stopped",
      confidence: "confirmed",
      stopConfirmed: 1,
    });
  });

  it("synthesizes an unconfirmed stop when no lifecycle end arrives, and never emits a second done", async () => {
    const harness = await kit.startGatewayHarness();
    const { captured, chatRunsStore } = createRecordingStore();
    const service = kit.createService(harness, {
      chatRunsStore,
      timings: { stopConfirmMs: 120 },
    });
    const browser = await kit.openBrowser(service);
    await kit.startRun({ harness, browser, sessionKey: "st-2", runId: "r2" });

    harness.onRequest = (frame) => {
      if (frame.method === "chat.abort") harness.respond(frame.id, {});
    };
    const stopSentAt = Date.now();
    browser.send({ type: "stop", sessionKey: "st-2" });
    await browser.waitFor(
      (m) => m.type === "stopping" && m.sessionKey === "st-2",
      "stopping frame",
    );

    const done = await browser.waitFor(
      (m) => m.type === "done" && m.sessionKey === "st-2",
      "unconfirmed done",
    );
    expect(done).toMatchObject({
      reason: "stopped",
      stopped: true,
      confidence: "unconfirmed",
      runId: "r2",
    });
    expect(Date.now() - stopSentAt).toBeGreaterThanOrEqual(100);

    emitLifecycleEnd(harness, "r2");
    await sleep(150);
    expect(browser.messages.filter((m) => m.type === "done")).toHaveLength(1);

    expect(captured).toHaveLength(1);
    expect(captured[0]).toMatchObject({
      status: "stopped",
      confidence: "unconfirmed",
      stopConfirmed: 0,
    });
  });

  it("reports stop-failed honestly when the abort fails, and the run keeps streaming (allow-legit twin)", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const harness = await kit.startGatewayHarness();
    const service = kit.createService(harness);
    const browser = await kit.openBrowser(service);
    await kit.startRun({ harness, browser, sessionKey: "st-3", runId: "r3" });

    harness.onRequest = (frame) => {
      if (frame.method === "chat.abort") {
        harness.fail(frame.id, { message: "abort exploded" });
      }
    };
    browser.send({ type: "stop", sessionKey: "st-3" });
    await browser.waitFor(
      (m) => m.type === "stopping" && m.sessionKey === "st-3",
      "stopping frame",
    );
    const stopFailed = await browser.waitFor(
      (m) => m.type === "stop-failed",
      "stop-failed frame",
    );
    expect(stopFailed).toMatchObject({ sessionKey: "st-3", runId: "r3" });
    expect(typeof stopFailed.code).toBe("string");
    expect(stopFailed.code.length).toBeGreaterThan(0);
    expect(browser.messages.some((m) => m.type === "done")).toBe(false);

    harness.emit({
      type: "event",
      event: "agent",
      payload: {
        runId: "r3",
        stream: "assistant",
        data: { delta: "still alive" },
      },
    });
    const chunk = await browser.waitFor((m) => m.type === "chunk", "chunk");
    expect(chunk.content).toBe("still alive");
    expect(chunk.runId).toBe("r3");

    harness.onRequest = (frame) => {
      if (frame.method === "chat.abort") harness.respond(frame.id, {});
    };
    browser.send({ type: "stop", sessionKey: "st-3" });
    await waitUntil(
      () => browser.messages.filter((m) => m.type === "stopping").length >= 2,
      "second stopping frame",
    );
    emitLifecycleEnd(harness, "r3");
    const done = await browser.waitFor(
      (m) => m.type === "done" && m.sessionKey === "st-3",
      "stopped done",
    );
    expect(done).toMatchObject({
      reason: "stopped",
      stopped: true,
      confidence: "confirmed",
    });
  });

  it("a stop during the send window aborts after started, and a timer-finalized stop kills a late run as an orphan", async () => {
    const harness = await kit.startGatewayHarness();
    const service = kit.createService(harness, {
      timings: { stopConfirmMs: 100 },
    });
    const browser = await kit.openBrowser(service);

    // (a) chat.send response wins the race: the run starts, the deferred stop
    // re-aborts after `started`, and the timer terminalizes the run as stopped.
    let heldSend = null;
    const heldAborts = [];
    harness.onRequest = (frame) => {
      if (frame.method === "chat.send") heldSend = frame;
      if (frame.method === "chat.abort") heldAborts.push(frame);
    };
    browser.send({
      type: "message",
      clientMsgId: "cm-a",
      sessionKey: "st-4",
      content: "go",
    });
    await browser.waitFor(
      (m) => m.type === "ack" && m.sessionKey === "st-4",
      "ack st-4",
    );
    await waitUntil(() => heldSend !== null, "held chat.send");

    browser.send({ type: "stop", sessionKey: "st-4" });
    const stopping = await browser.waitFor(
      (m) => m.type === "stopping" && m.sessionKey === "st-4",
      "stopping st-4",
    );
    expect(stopping.runId).toBeUndefined();
    await waitUntil(() => heldAborts.length >= 1, "pre-start abort");

    harness.respond(heldSend.id, { runId: "r4" });
    const started = await browser.waitFor(
      (m) => m.type === "started" && m.sessionKey === "st-4",
      "started st-4",
    );
    expect(started.runId).toBe("r4");
    expect(
      browser.messages.some((m) => m.type === "done" && m.sessionKey === "st-4"),
    ).toBe(false);
    await waitUntil(() => heldAborts.length >= 2, "deferred abort after started");
    for (const frame of heldAborts.splice(0)) harness.respond(frame.id, {});

    const doneA = await browser.waitFor(
      (m) => m.type === "done" && m.sessionKey === "st-4",
      "stopped done st-4",
    );
    expect(doneA).toMatchObject({
      reason: "stopped",
      stopped: true,
      runId: "r4",
    });
    // A late lifecycle end loses to the already-finalized record: still one done.
    emitLifecycleEnd(harness, "r4");
    await sleep(120);
    expect(
      browser.messages.filter(
        (m) => m.type === "done" && m.sessionKey === "st-4",
      ),
    ).toHaveLength(1);

    // (b) the stop-confirm timer wins while chat.send is still pending: the
    // late run is never announced and gets killed as an orphan.
    let heldLateSend = null;
    harness.onRequest = (frame) => {
      if (frame.method === "chat.send") heldLateSend = frame;
      if (frame.method === "chat.abort") harness.respond(frame.id, {});
    };
    browser.send({
      type: "message",
      clientMsgId: "cm-b",
      sessionKey: "st-5",
      content: "go",
    });
    await browser.waitFor(
      (m) => m.type === "ack" && m.sessionKey === "st-5",
      "ack st-5",
    );
    await waitUntil(() => heldLateSend !== null, "held late chat.send");

    browser.send({ type: "stop", sessionKey: "st-5" });
    await browser.waitFor(
      (m) => m.type === "stopping" && m.sessionKey === "st-5",
      "stopping st-5",
    );
    const doneB = await browser.waitFor(
      (m) => m.type === "done" && m.sessionKey === "st-5",
      "timer-finalized done st-5",
    );
    expect(doneB).toMatchObject({
      reason: "stopped",
      stopped: true,
      confidence: "unconfirmed",
    });
    expect(doneB.runId).toBeUndefined();

    const abortsBeforeLateRun = abortRequests(harness).length;
    harness.respond(heldLateSend.id, { runId: "r5-late" });
    await waitUntil(
      () => abortRequests(harness).length > abortsBeforeLateRun,
      "orphan-kill abort",
    );
    expect(abortRequests(harness).at(-1).params).toEqual({
      sessionKey: "st-5",
      runId: "r5-late",
    });
    await sleep(100);
    expect(
      browser.messages.some(
        (m) => m.type === "started" && m.sessionKey === "st-5",
      ),
    ).toBe(false);
    expect(browser.messages.some((m) => m.runId === "r5-late")).toBe(false);
  });

  it("a stop naming an unknown runId settles without killing the session's current run", async () => {
    const harness = await kit.startGatewayHarness();
    const service = kit.createService(harness);
    const browser = await kit.openBrowser(service);
    await kit.startRun({
      harness,
      browser,
      sessionKey: "s-late-stop",
      runId: "run-current",
      clientMsgId: "cm-current",
    });

    // A late stop for an already-finalized run: it IS stopped — settle the
    // client, but the CURRENT run must keep streaming untouched.
    browser.send({ type: "stop", sessionKey: "s-late-stop", runId: "run-ghost" });
    const done = await browser.waitFor(
      (m) => m.type === "done" && m.runId === "run-ghost",
      "ghost stop settles",
    );
    expect(done).toMatchObject({ reason: "stopped", stopped: true });
    expect(harness.requests.filter((f) => f.method === "chat.abort")).toHaveLength(0);

    harness.emit({
      type: "event",
      event: "agent",
      payload: {
        runId: "run-current",
        stream: "assistant",
        data: { delta: "still alive" },
      },
    });
    const chunk = await browser.waitFor(
      (m) => m.type === "chunk" && m.content === "still alive",
      "current run still streaming",
    );
    expect(chunk.runId).toBe("run-current");

    // Allow-legit twin: a stop WITHOUT a runId still stops the current run.
    harness.onRequest = (frame) => {
      if (frame.method === "chat.abort") harness.respond(frame.id, {});
    };
    browser.send({ type: "stop", sessionKey: "s-late-stop" });
    await browser.waitFor((m) => m.type === "stopping", "stopping");
    await waitUntil(
      () => harness.requests.filter((f) => f.method === "chat.abort").length === 1,
      "abort fired for the runId-less stop",
    );
  });

  it("a second stop while one is in flight re-acknowledges without a second abort", async () => {
    const harness = await kit.startGatewayHarness();
    const heldAborts = [];
    harness.onRequest = (frame) => {
      if (frame.method === "chat.abort") heldAborts.push(frame);
    };
    const service = kit.createService(harness);
    const browser = await kit.openBrowser(service);
    await kit.startRun({
      harness,
      browser,
      sessionKey: "s-double-stop",
      runId: "run-ds",
      clientMsgId: "cm-ds",
    });

    browser.send({ type: "stop", sessionKey: "s-double-stop", runId: "run-ds" });
    await browser.waitFor((m) => m.type === "stopping", "first stopping");
    browser.send({ type: "stop", sessionKey: "s-double-stop", runId: "run-ds" });
    await waitUntil(
      () => browser.messages.filter((m) => m.type === "stopping").length === 2,
      "second stopping ack",
    );
    // Overlapping aborts could interleave with the first one's failure
    // rollback and record the stop as a natural completion.
    expect(heldAborts).toHaveLength(1);

    harness.respond(heldAborts[0].id, {});
    harness.emit({
      type: "event",
      event: "agent",
      payload: { runId: "run-ds", stream: "lifecycle", data: { phase: "end" } },
    });
    const done = await browser.waitFor((m) => m.type === "done", "stop confirmed");
    expect(done).toMatchObject({ reason: "stopped", confidence: "confirmed" });
  });

  it("swallows an abort failure that loses the race to a natural completion", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const harness = await kit.startGatewayHarness();
    const service = kit.createService(harness);
    const browser = await kit.openBrowser(service);
    await kit.startRun({ harness, browser, sessionKey: "st-6", runId: "r6" });

    let heldAbort = null;
    harness.onRequest = (frame) => {
      if (frame.method === "chat.abort") heldAbort = frame;
    };
    browser.send({ type: "stop", sessionKey: "st-6" });
    await browser.waitFor(
      (m) => m.type === "stopping" && m.sessionKey === "st-6",
      "stopping frame",
    );
    await waitUntil(() => heldAbort !== null, "held chat.abort");

    // The record is in "stopping" when the natural end lands, so the terminal
    // still records as stopped/confirmed — documented residual.
    emitLifecycleEnd(harness, "r6");
    const done = await browser.waitFor(
      (m) => m.type === "done" && m.sessionKey === "st-6",
      "done",
    );
    expect(done).toMatchObject({
      reason: "stopped",
      stopped: true,
      confidence: "confirmed",
    });

    harness.fail(heldAbort.id, { message: "abort exploded late" });
    await sleep(100);
    expect(browser.messages.some((m) => m.type === "stop-failed")).toBe(false);
  });

  it("cancels a pending send during cold sessions.list without dispatching chat.send or enabling auto-retry", async () => {
    const {
      createSessionRunState,
      reduceRunState,
      canAutoFlush,
      isRunActive,
    } = await import("../../lib/public/js/components/chat/run-state.js");
    const {
      createSendOutbox,
      kAckTimeoutMs,
    } = await import("../../lib/public/js/components/chat/send-outbox.js");

    const storeRoot = fs.mkdtempSync(path.join(os.tmpdir(), "chat-stop-cold-"));
    cleanups.push(() => fs.rmSync(storeRoot, { recursive: true, force: true }));
    const store = createDurableTestStore({ cleanups, rootDir: storeRoot });

    const harness = await kit.startGatewayHarness();
    let heldList = null;
    harness.onRequest = (frame) => {
      if (frame.method === "sessions.list") heldList = frame;
      if (frame.method === "chat.send") {
        harness.respond(frame.id, { runId: `run-${frame.params.idempotencyKey}` });
      }
      if (frame.method === "chat.abort") harness.respond(frame.id, {});
    };

    const service = kit.createService(harness, {
      chatRunsStore: store,
      timings: { sessionPolicyReadMs: 3000 },
    });
    const browser = await kit.openBrowser(service);

    // Mirror real client outbox + run-state transitions on send -> stop.
    let nowMs = 1000;
    const storageMap = new Map();
    const outbox = createSendOutbox({
      storage: {
        getItem: (k) => (storageMap.has(k) ? storageMap.get(k) : null),
        setItem: (k, v) => storageMap.set(k, v),
      },
      storageKey: "alphaclaw.chat.outbox.test",
      now: () => nowMs,
      uuid: () => "cm-cold-a",
    });
    const queuedItem = outbox.enqueue({
      sessionKey: "agent:main:main",
      content: "do not run this",
    });
    expect(outbox.markInflight(queuedItem.clientMsgId)).toBeTruthy();
    let ui = reduceRunState(createSessionRunState(), {
      type: "OUTBOX_INFLIGHT",
      clientMsgId: "cm-cold-a",
    });
    expect(isRunActive(ui)).toBe(true);

    browser.send({
      type: "message",
      clientMsgId: "cm-cold-a",
      sessionKey: "agent:main:main",
      content: "do not run this",
    });
    await waitUntil(() => heldList !== null, "held cold sessions.list");
    expect(harness.requests.filter((f) => f.method === "chat.send")).toHaveLength(0);

    ui = reduceRunState(ui, { type: "STOP_CLICKED" });
    browser.send({ type: "stop", sessionKey: "agent:main:main" });

    const terminal = await browser.waitFor(
      (m) =>
        (m.type === "send-failed" && m.clientMsgId === "cm-cold-a") ||
        (m.type === "done" && m.sessionKey === "agent:main:main"),
      "single stop terminal",
    );
    expect(terminal).toMatchObject({
      type: "send-failed",
      clientMsgId: "cm-cold-a",
      sessionKey: "agent:main:main",
      code: "stopped",
      retryable: false,
      notSubmitted: true,
    });

    // Settle the real client outbox & reducer with the exact frame we emitted.
    const settledItem = outbox.markFailed(terminal.clientMsgId, {
      code: terminal.code,
      message: terminal.message,
      retryable: terminal.retryable === true,
      notSubmitted: terminal.notSubmitted === true,
    });
    ui = reduceRunState(ui, {
      type: "SEND_FAILED",
      clientMsgId: terminal.clientMsgId,
      code: settledItem?.status === "unknown" ? "unknown_outcome" : terminal.code,
    });
    expect(settledItem.status).toBe("failed");
    expect(settledItem.possiblySubmitted).toBe(false);
    expect(outbox.nextEligible("agent:main:main")).toBeNull();
    nowMs += kAckTimeoutMs + 5000;
    expect(outbox.sweepAckTimeouts()).toBe(false);
    expect(outbox.nextEligible("agent:main:main")).toBeNull();
    expect(ui.phase).toBe("idle");
    expect(isRunActive(ui)).toBe(false);
    expect(canAutoFlush(ui)).toBe(true);

    // Now let cold sessions.list resolve normally — the canceled send must NOT dispatch.
    const listSettled = service.listSessionRows();
    harness.respond(heldList.id, { sessions: [{ key: "agent:main:main" }] });
    await listSettled;
    browser.send({ type: "ping", ts: 1 });
    await browser.waitFor((m) => m.type === "pong" && m.ts === 1, "post-list pong");

    expect(harness.requests.filter((f) => f.method === "chat.send")).toHaveLength(0);
    // Session-wide stop still forwards chat.abort in case an untracked/foreign
    // run is active on the gateway, while emitting only ONE terminal to the sender.
    await waitUntil(() => abortRequests(harness).length === 1, "untracked-run fallback abort");
    expect(abortRequests(harness)[0].params).toEqual({ sessionKey: "agent:main:main" });
    expect(
      browser.messages.filter(
        (m) => m.type === "ack" || m.type === "started",
      ),
    ).toHaveLength(0);
    expect(
      browser.messages.filter(
        (m) => m.type === "send-failed" || m.type === "done",
      ),
    ).toHaveLength(1);
    expect(
      store.findRun({ sessionKey: "agent:main:main", clientMsgId: "cm-cold-a" }),
    ).toBeNull();
    expect(service.getChatStats().registry.live).toBe(0);

    // An explicit manual retry later (same clientMsgId, retry: false) works cleanly.
    browser.send({
      type: "message",
      clientMsgId: "cm-cold-a",
      sessionKey: "agent:main:main",
      content: "explicit retry",
    });
    const started = await browser.waitFor(
      (m) => m.type === "started" && m.clientMsgId === "cm-cold-a",
      "explicit retry starts",
    );
    expect(started.runId).toBe("run-cm-cold-a");
    expect(harness.requests.filter((f) => f.method === "chat.send")).toHaveLength(1);
  });

  it("preserves read-only policy refusal, other-session stops, cross-tab stops, and retry ambiguity during held sessions.list", async () => {
    const storeRoot = fs.mkdtempSync(path.join(os.tmpdir(), "chat-stop-controls-"));
    cleanups.push(() => fs.rmSync(storeRoot, { recursive: true, force: true }));
    const store = createDurableTestStore({ cleanups, rootDir: storeRoot });

    // (a) Policy-refusal control: held sessions.list without Stop still refuses read-only sessions.
    {
      const harness = await kit.startGatewayHarness();
      let heldList = null;
      harness.onRequest = (frame) => {
        if (frame.method === "sessions.list") heldList = frame;
      };
      const service = kit.createService(harness, {
        chatRunsStore: store,
        timings: { sessionPolicyReadMs: 3000 },
      });
      const browser = await kit.openBrowser(service);

      browser.send({
        type: "message",
        clientMsgId: "cm-ro-1",
        sessionKey: "agent:main:main",
        content: "hi telegram",
      });
      await waitUntil(() => heldList !== null, "held list for read-only control");
      harness.respond(heldList.id, {
        sessions: [
          {
            key: "agent:main:main",
            deliveryContext: { channel: "telegram" },
          },
        ],
      });
      const refused = await browser.waitFor(
        (m) => m.type === "send-failed" && m.clientMsgId === "cm-ro-1",
        "read-only refusal",
      );
      expect(refused).toMatchObject({
        code: "read_only_session",
        retryable: false,
        notSubmitted: true,
      });
      expect(harness.requests.filter((f) => f.method === "chat.send")).toHaveLength(0);
      expect(
        store.findRun({ sessionKey: "agent:main:main", clientMsgId: "cm-ro-1" }),
      ).toBeNull();
    }

    // (b) Stop during held sessions.list on a read-only session emits ONE terminal (not stopped + read_only_session).
    {
      const harness = await kit.startGatewayHarness();
      let heldList = null;
      harness.onRequest = (frame) => {
        if (frame.method === "sessions.list") heldList = frame;
        if (frame.method === "chat.abort") harness.respond(frame.id, {});
      };
      const service = kit.createService(harness, {
        chatRunsStore: store,
        timings: { sessionPolicyReadMs: 3000 },
      });
      const browser = await kit.openBrowser(service);

      browser.send({
        type: "message",
        clientMsgId: "cm-ro-stop",
        sessionKey: "agent:main:main",
        content: "hi telegram",
      });
      await waitUntil(() => heldList !== null, "held list for read-only stop");
      browser.send({ type: "stop", sessionKey: "agent:main:main" });
      await browser.waitFor(
        (m) => m.type === "send-failed" && m.clientMsgId === "cm-ro-stop",
        "stopped before read-only check",
      );
      const listSettled = service.listSessionRows();
      harness.respond(heldList.id, {
        sessions: [
          {
            key: "agent:main:main",
            deliveryContext: { channel: "telegram" },
          },
        ],
      });
      await listSettled;
      browser.send({ type: "ping", ts: 2 });
      await browser.waitFor((m) => m.type === "pong" && m.ts === 2, "post-ro-list pong");
      expect(
        browser.messages.filter((m) => m.type === "send-failed" || m.type === "done"),
      ).toHaveLength(1);
    }

    // (c) Different-session stop control: stopping session B aborts B session-wide and leaves A's pending send intact.
    {
      const harness = await kit.startGatewayHarness();
      let heldList = null;
      harness.onRequest = (frame) => {
        if (frame.method === "sessions.list") heldList = frame;
        if (frame.method === "chat.abort") harness.respond(frame.id, {});
        if (frame.method === "chat.send") {
          harness.respond(frame.id, { runId: "run-keep" });
        }
      };
      const service = kit.createService(harness, {
        chatRunsStore: store,
        timings: { sessionPolicyReadMs: 3000 },
      });
      const browser = await kit.openBrowser(service);

      browser.send({
        type: "message",
        clientMsgId: "cm-keep",
        sessionKey: "s-keep",
        content: "keep going",
      });
      await waitUntil(() => heldList !== null, "held list for different-session control");

      browser.send({ type: "stop", sessionKey: "s-other" });
      const otherDone = await browser.waitFor(
        (m) => m.type === "done" && m.sessionKey === "s-other",
        "other session stopped",
      );
      expect(otherDone).toMatchObject({
        sessionKey: "s-other",
        reason: "stopped",
        stopped: true,
      });
      expect(abortRequests(harness)).toHaveLength(1);
      expect(abortRequests(harness)[0].params).toEqual({ sessionKey: "s-other" });

      harness.respond(heldList.id, { sessions: [{ key: "s-keep" }] });
      const started = await browser.waitFor(
        (m) => m.type === "started" && m.sessionKey === "s-keep",
        "s-keep still starts",
      );
      expect(started).toMatchObject({
        clientMsgId: "cm-keep",
        runId: "run-keep",
      });
      expect(
        store.findRun({ sessionKey: "s-keep", clientMsgId: "cm-keep" }),
      ).toMatchObject({ status: "running", runId: "run-keep" });
    }

    // (d) Cross-tab stop settles sender with send-failed and stopping tab with done (after abort),
    //     and unproven retry:true fails immediately as unknown_outcome without waiting on policy or suppressing stop abort.
    {
      const harness = await kit.startGatewayHarness();
      let heldList = null;
      harness.onRequest = (frame) => {
        if (frame.method === "sessions.list") heldList = frame;
        if (frame.method === "chat.abort") harness.respond(frame.id, {});
      };
      const service = kit.createService(harness, {
        chatRunsStore: store,
        timings: { sessionPolicyReadMs: 3000 },
      });
      const senderTab = await kit.openBrowser(service);
      const stopperTab = await kit.openBrowser(service);

      senderTab.send({
        type: "message",
        clientMsgId: "cm-tab-1",
        sessionKey: "s-cross-tab",
        content: "from tab 1",
      });
      await waitUntil(() => heldList !== null, "held list for cross-tab stop");

      stopperTab.send({ type: "stop", sessionKey: "s-cross-tab" });
      const senderFailed = await senderTab.waitFor(
        (m) => m.type === "send-failed" && m.clientMsgId === "cm-tab-1",
        "sender tab send-failed",
      );
      expect(senderFailed).toMatchObject({
        code: "stopped",
        retryable: false,
        notSubmitted: true,
      });
      const stopperDone = await stopperTab.waitFor(
        (m) => m.type === "done" && m.sessionKey === "s-cross-tab",
        "stopper tab done",
      );
      expect(stopperDone).toMatchObject({
        sessionKey: "s-cross-tab",
        reason: "stopped",
        stopped: true,
      });
      expect(abortRequests(harness).map((f) => f.params)).toContainEqual({
        sessionKey: "s-cross-tab",
      });

      // Unproven retry:true on a read-only session during cold sessions.list must fail immediately
      // with unknown_outcome (notSubmitted:false), never read_only_session(notSubmitted:true),
      // and a subsequent stop must still abort the session.
      const roSession = "agent:main:relay-capy-ro";
      senderTab.send({
        type: "message",
        clientMsgId: "cm-retry-missing",
        sessionKey: roSession,
        content: "ambiguous retry",
        retry: true,
      });
      const retryFailed = await senderTab.waitFor(
        (m) => m.type === "send-failed" && m.clientMsgId === "cm-retry-missing",
        "unproven retry fails immediately",
      );
      expect(retryFailed).toMatchObject({
        code: "unknown_outcome",
        retryable: false,
        notSubmitted: false,
      });
      senderTab.send({ type: "stop", sessionKey: roSession });
      await senderTab.waitFor(
        (m) => m.type === "done" && m.sessionKey === roSession,
        "stop after unproven retry still aborts",
      );
      expect(abortRequests(harness).map((f) => f.params)).toContainEqual({
        sessionKey: roSession,
      });

      const listSettled = service.listSessionRows();
      harness.respond(heldList.id, {
        sessions: [
          { key: "s-cross-tab" },
          { key: roSession, deliveryContext: { channel: "telegram" } },
        ],
      });
      await listSettled;
      senderTab.send({ type: "ping", ts: 3 });
      await senderTab.waitFor((m) => m.type === "pong" && m.ts === 3, "post-cross-tab pong");
      expect(harness.requests.filter((f) => f.method === "chat.send")).toHaveLength(0);
    }
  });

  it("scopes late orphan cleanup chat.abort to the stopped runId so a successor run keeps streaming to completion", async () => {
    const storeRoot = fs.mkdtempSync(path.join(os.tmpdir(), "chat-stop-orphan-"));
    cleanups.push(() => fs.rmSync(storeRoot, { recursive: true, force: true }));
    const store = createDurableTestStore({ cleanups, rootDir: storeRoot });

    const harness = await kit.startGatewayHarness();
    let heldSendA = null;
    harness.onRequest = (frame) => {
      if (frame.method === "sessions.list") {
        harness.respond(frame.id, { sessions: [{ key: "st-successor" }] });
        return;
      }
      if (frame.method === "chat.send") {
        if (frame.params.idempotencyKey === "cm-run-a") {
          heldSendA = frame;
        } else if (frame.params.idempotencyKey === "cm-run-b") {
          harness.respond(frame.id, { runId: "run-b" });
        }
        return;
      }
      if (frame.method === "chat.abort") {
        harness.respond(frame.id, {});
      }
    };

    const service = kit.createService(harness, {
      chatRunsStore: store,
      timings: { stopConfirmMs: 100 },
    });
    const browser = await kit.openBrowser(service);

    // 1. Start run A (chat.send held), stop it, and let the stop-confirm timer settle A unconfirmed.
    browser.send({
      type: "message",
      clientMsgId: "cm-run-a",
      sessionKey: "st-successor",
      content: "first prompt",
    });
    await browser.waitFor(
      (m) => m.type === "ack" && m.clientMsgId === "cm-run-a",
      "ack run A",
    );
    await waitUntil(() => heldSendA !== null, "held chat.send for run A");

    browser.send({ type: "stop", sessionKey: "st-successor" });
    await browser.waitFor(
      (m) => m.type === "stopping" && m.sessionKey === "st-successor",
      "stopping run A",
    );
    const doneA = await browser.waitFor(
      (m) => m.type === "done" && m.sessionKey === "st-successor" && m.reason === "stopped",
      "unconfirmed stop done for run A",
    );
    expect(doneA).toMatchObject({
      reason: "stopped",
      stopped: true,
      confidence: "unconfirmed",
    });
    expect(
      store.findRun({ sessionKey: "st-successor", clientMsgId: "cm-run-a" }),
    ).toMatchObject({ status: "stopped" });

    // 2. Start successor run B on the same session while A's chat.send is still unresolved.
    browser.send({
      type: "message",
      clientMsgId: "cm-run-b",
      sessionKey: "st-successor",
      content: "second prompt",
    });
    const startedB = await browser.waitFor(
      (m) => m.type === "started" && m.clientMsgId === "cm-run-b",
      "started run B",
    );
    expect(startedB.runId).toBe("run-b");

    // 3. Now run A's chat.send resolves late with run-a-late. Orphan cleanup MUST target
    //    ONLY run-a-late (never session-wide chat.abort while run B is active).
    const abortsBeforeLateA = abortRequests(harness).length;
    harness.respond(heldSendA.id, { runId: "run-a-late" });
    await waitUntil(
      () => abortRequests(harness).length > abortsBeforeLateA,
      "runId-scoped orphan abort for run A",
    );
    expect(abortRequests(harness).at(-1).params).toEqual({
      sessionKey: "st-successor",
      runId: "run-a-late",
    });

    // Run A must never be announced, and run B must stream to completion cleanly.
    expect(browser.messages.some((m) => m.runId === "run-a-late")).toBe(false);
    harness.emit({
      type: "event",
      event: "agent",
      payload: {
        runId: "run-b",
        stream: "assistant",
        data: { delta: "successor answer" },
      },
    });
    const chunkB = await browser.waitFor(
      (m) => m.type === "chunk" && m.runId === "run-b",
      "run B chunk",
    );
    expect(chunkB.content).toBe("successor answer");

    emitLifecycleEnd(harness, "run-b");
    const doneB = await browser.waitFor(
      (m) => m.type === "done" && m.runId === "run-b",
      "run B complete",
    );
    expect(doneB).toMatchObject({
      sessionKey: "st-successor",
      runId: "run-b",
      reason: "complete",
      confidence: "confirmed",
    });

    expect(
      store.findRun({ sessionKey: "st-successor", clientMsgId: "cm-run-a" }),
    ).toMatchObject({ status: "stopped" });
    expect(
      store.findRun({ sessionKey: "st-successor", clientMsgId: "cm-run-b" }),
    ).toMatchObject({ status: "done", runId: "run-b" });

    // Late resolution without a runId must never fall back to a session-wide abort while a successor owns the session.
    let heldSendC = null;
    harness.onRequest = (frame) => {
      if (frame.method === "chat.send") {
        if (frame.params.idempotencyKey === "cm-run-c") heldSendC = frame;
        else if (frame.params.idempotencyKey === "cm-run-d") harness.respond(frame.id, { runId: "run-d" });
        return;
      }
      if (frame.method === "chat.abort") harness.respond(frame.id, {});
      if (frame.method === "chat.history") harness.respond(frame.id, { messages: [] });
    };
    browser.send({
      type: "message",
      clientMsgId: "cm-run-c",
      sessionKey: "st-successor",
      content: "third prompt",
    });
    await browser.waitFor((m) => m.type === "ack" && m.clientMsgId === "cm-run-c", "ack run C");
    await waitUntil(() => heldSendC !== null, "held chat.send for run C");
    browser.send({ type: "stop", sessionKey: "st-successor" });
    await waitUntil(
      () => browser.messages.filter((m) => m.type === "done" && m.reason === "stopped").length >= 2,
      "unconfirmed stop done for run C",
    );
    browser.send({
      type: "message",
      clientMsgId: "cm-run-d",
      sessionKey: "st-successor",
      content: "fourth prompt",
    });
    await browser.waitFor((m) => m.type === "started" && m.runId === "run-d", "started run D");
    const abortsBeforeEmptyLateC = abortRequests(harness).length;
    harness.respond(heldSendC.id, {});
    // Drain the gateway socket via a real RPC round-trip before asserting zero orphan abort.
    await service.fetchHistory("st-successor");
    expect(abortRequests(harness)).toHaveLength(abortsBeforeEmptyLateC);
    emitLifecycleEnd(harness, "run-d");
    await browser.waitFor((m) => m.type === "done" && m.runId === "run-d", "run D complete");
  });

  it("re-checks live claim state on pending stop and handles concurrent active runs, safe retries, policy errors, duplicates, legacy frames, and abort failures", async () => {
    const { createSendService } = require("../../lib/server/chat/send-service");
    const { createRunRegistry } = require("../../lib/server/chat/run-registry");

    const storeRoot = fs.mkdtempSync(path.join(os.tmpdir(), "chat-stop-edges-"));
    cleanups.push(() => fs.rmSync(storeRoot, { recursive: true, force: true }));
    const store = createDurableTestStore({ cleanups, rootDir: storeRoot });

    // (a) Staggered duplicate clientMsgId: ws1 finishes policy and claims/starts cm-dup while
    //     ws2 is still awaiting policy; Stop must NOT tell ws2 notSubmitted:true.
    {
      const registry = createRunRegistry();
      const framesA = [];
      const framesB = [];
      const wsA = { id: "A" };
      const wsB = { id: "B" };
      const aborts = [];
      let policyCall = 0;
      const gates = [Promise.withResolvers(), Promise.withResolvers()];
      const sendGate = Promise.withResolvers();
      const emit = (ws, frame) => {
        if (ws === wsA) framesA.push(frame);
        else if (ws === wsB) framesB.push(frame);
      };
      const svc = createSendService({
        registry,
        store,
        sendJson: emit,
        sendStream: (rec, frame) => {
          for (const ws of rec.sockets) emit(ws, frame);
        },
        sendControl: (rec, frame) => {
          for (const ws of rec.sockets) emit(ws, frame);
        },
        log: () => {},
        getSessionPolicy: async () => {
          const gate = gates[policyCall++];
          await gate.promise;
          return { readOnly: false };
        },
        requestGateway: async (method, params, _ms, opts) => {
          if (method === "chat.abort") {
            aborts.push(params);
            return {};
          }
          opts?.onFrameWritten?.();
          await sendGate.promise;
          return { runId: "run-dup-1" };
        },
      });

      const pA = svc.handleMessage({
        ws: wsA,
        payload: { sessionKey: "st-dup", clientMsgId: "cm-dup", content: "hi" },
      });
      const pB = svc.handleMessage({
        ws: wsB,
        payload: { sessionKey: "st-dup", clientMsgId: "cm-dup", content: "hi" },
      });
      gates[0].resolve();
      await waitUntil(() => framesA.some((f) => f.type === "ack"), "wsA claimed cm-dup");

      // wsB joined wsA's pending admission, so wsB receives ack and stopping on the live run.
      await svc.handleStop({ ws: wsB, payload: { sessionKey: "st-dup" } });
      expect(framesB).toContainEqual(
        expect.objectContaining({ type: "ack", clientMsgId: "cm-dup" }),
      );
      expect(framesB).toContainEqual(
        expect.objectContaining({ type: "stopping", sessionKey: "st-dup" }),
      );
      expect(framesB.some((f) => f.type === "send-failed" && f.notSubmitted === true)).toBe(false);
      expect(aborts).toEqual([{ sessionKey: "st-dup" }]);

      gates[1].resolve();
      sendGate.resolve();
      await Promise.all([pA, pB]);
    }

    // (a2) Live-registry race: if a record for (sessionKey, clientMsgId) appears in the registry
    //      while another admission is still awaiting policy, pending stop fails closed as unknown_outcome.
    {
      const registry = createRunRegistry();
      const framesB = [];
      const wsA = { id: "A-live" };
      const wsB = { id: "B-live" };
      const gate = Promise.withResolvers();
      const svc = createSendService({
        registry,
        store,
        sendJson: (ws, frame) => {
          if (ws === wsB) framesB.push(frame);
        },
        sendStream: () => {},
        sendControl: () => {},
        log: () => {},
        getSessionPolicy: async () => {
          await gate.promise;
          return { readOnly: false };
        },
        requestGateway: async () => ({}),
      });
      const pB = svc.handleMessage({
        ws: wsB,
        payload: { sessionKey: "st-live", clientMsgId: "cm-live", content: "hi" },
      });
      registry.createRecord({
        clientMsgId: "cm-live",
        sessionKey: "st-live",
        ws: wsA,
        messageId: "m-live",
        now: Date.now(),
      });
      await svc.handleStop({ ws: wsB, payload: { sessionKey: "st-live" } });
      expect(framesB).toContainEqual(
        expect.objectContaining({
          type: "send-failed",
          clientMsgId: "cm-live",
          code: "unknown_outcome",
          notSubmitted: false,
        }),
      );
      gate.resolve();
      await pB;
    }

    // (b) Terminal replay on staggered duplicate: ws1 already completed cm-done while ws2 awaits
    //     policy; Stop replays the stored terminal to ws2 instead of claiming notSubmitted:true.
    {
      const registry = createRunRegistry();
      const framesB = [];
      const wsB = { id: "B-term" };
      const gate = Promise.withResolvers();
      const svc = createSendService({
        registry,
        store,
        sendJson: (_ws, frame) => framesB.push(frame),
        sendStream: () => {},
        sendControl: () => {},
        log: () => {},
        getSessionPolicy: async () => {
          await gate.promise;
          return { readOnly: false };
        },
        requestGateway: async () => ({}),
      });
      const pB = svc.handleMessage({
        ws: wsB,
        payload: { sessionKey: "st-term", clientMsgId: "cm-term", content: "done" },
      });
      store.claimSend({ sessionKey: "st-term", clientMsgId: "cm-term", messageId: "m-t" });
      store.markRunning({ sessionKey: "st-term", clientMsgId: "cm-term", runId: "r-t" });
      store.markTerminal({
        sessionKey: "st-term",
        clientMsgId: "cm-term",
        status: "done",
        confidence: "confirmed",
        runId: "r-t",
      });
      await svc.handleStop({ ws: wsB, payload: { sessionKey: "st-term" } });
      expect(framesB).toContainEqual(
        expect.objectContaining({ type: "ack", clientMsgId: "cm-term" }),
      );
      expect(framesB).toContainEqual(
        expect.objectContaining({ type: "done", runId: "r-t", reason: "complete" }),
      );
      expect(framesB.some((f) => f.type === "send-failed")).toBe(false);
      gate.resolve();
      await pB;
    }

    // (c) Safe retry:true after durable error/not_submitted row, policy rejection after stop,
    //     duplicate same-socket dedupe, legacy pending stop, and active-record scoped vs unscoped stop.
    {
      const registry = createRunRegistry();
      const sent = [];
      const ws1 = { id: "1" };
      const ws2 = { id: "2" };
      const aborts = [];
      const sends = [];
      const gates = new Map();
      const getGate = (k) => {
        if (!gates.has(k)) gates.set(k, Promise.withResolvers());
        return gates.get(k);
      };
      const emit = (ws, frame) => sent.push({ ws, frame });
      const svc = createSendService({
        registry,
        store,
        sendJson: emit,
        sendStream: (rec, frame) => {
          for (const ws of rec.sockets) emit(ws, frame);
        },
        sendControl: (rec, frame) => {
          for (const ws of rec.sockets) emit(ws, frame);
        },
        log: () => {},
        getSessionPolicy: async (key) => {
          await getGate(key).promise;
          if (key === "st-throw") throw new Error("policy exploded");
          return { readOnly: false };
        },
        requestGateway: async (method, params) => {
          if (method === "chat.abort") {
            aborts.push(params);
            if (params.sessionKey === "st-abort-fail") throw new Error("gateway down");
            return {};
          }
          sends.push(params);
          return { runId: `run-${params.idempotencyKey}` };
        },
      });

      // Seed a durable error/not_submitted row, then stop a retry:true during policy wait.
      store.claimSend({ sessionKey: "st-safe", clientMsgId: "cm-safe", messageId: "m-s" });
      store.markTerminal({
        sessionKey: "st-safe",
        clientMsgId: "cm-safe",
        status: "error",
        notSubmitted: true,
      });
      const pSafe = svc.handleMessage({
        ws: ws1,
        payload: { sessionKey: "st-safe", clientMsgId: "cm-safe", content: "retry", retry: true },
      });
      await svc.handleStop({ ws: ws1, payload: { sessionKey: "st-safe" } });
      getGate("st-safe").resolve();
      await pSafe;
      expect(
        sent.filter((e) => e.frame.clientMsgId === "cm-safe").map((e) => e.frame),
      ).toEqual([
        expect.objectContaining({
          type: "send-failed",
          code: "stopped",
          retryable: false,
          notSubmitted: true,
        }),
      ]);

      // Policy rejection after stop must swallow the throw cleanly without a second error.
      const pThrow = svc.handleMessage({
        ws: ws1,
        payload: { sessionKey: "st-throw", clientMsgId: "cm-throw", content: "hi" },
      });
      await svc.handleStop({ ws: ws1, payload: { sessionKey: "st-throw" } });
      getGate("st-throw").resolve();
      await expect(pThrow).resolves.toBeUndefined();
      expect(sent.filter((e) => e.frame.sessionKey === "st-throw")).toHaveLength(1);

      // Duplicate same-socket clientMsgId during policy wait emits ONE send-failed.
      const pDup1 = svc.handleMessage({
        ws: ws1,
        payload: { sessionKey: "st-same", clientMsgId: "cm-same", content: "hi" },
      });
      const pDup2 = svc.handleMessage({
        ws: ws1,
        payload: { sessionKey: "st-same", clientMsgId: "cm-same", content: "hi" },
      });
      await svc.handleStop({ ws: ws1, payload: { sessionKey: "st-same" } });
      getGate("st-same").resolve();
      await Promise.all([pDup1, pDup2]);
      expect(
        sent.filter((e) => e.frame.clientMsgId === "cm-same"),
      ).toHaveLength(1);

      // Legacy (no clientMsgId) pending send emits a plain error frame on stop.
      const sessionKey = "st-old";
      const pLegacy = svc.handleMessage({
        ws: ws1,
        payload: { sessionKey, content: "old client" },
      });
      await svc.handleStop({ ws: ws1, payload: { sessionKey } });
      getGate(sessionKey).resolve();
      await pLegacy;
      expect(sent.filter((e) => e.frame.sessionKey === sessionKey).map((e) => e.frame)).toEqual([
        expect.objectContaining({
          type: "error",
          sessionKey,
        }),
      ]);

      // Active run + pending admission on same session: targeted stop (with runId) leaves
      // pending admission untouched; unscoped stop cancels pending admission AND stops active run.
      getGate("st-mix").resolve();
      await svc.handleMessage({
        ws: ws1,
        payload: { sessionKey: "st-mix", clientMsgId: "cm-active-1", content: "run 1" },
      });
      gates.set("st-mix", Promise.withResolvers());
      const pPendingScoped = svc.handleMessage({
        ws: ws2,
        payload: { sessionKey: "st-mix", clientMsgId: "cm-pend-scoped", content: "run 2" },
      });
      await svc.handleStop({
        ws: ws1,
        payload: { sessionKey: "st-mix", runId: "run-cm-active-1" },
      });
      // Pending admission was NOT canceled by the runId-scoped stop; resolving policy hits session_busy.
      expect(
        sent.some((e) => e.frame.clientMsgId === "cm-pend-scoped"),
      ).toBe(false);
      getGate("st-mix").resolve();
      await pPendingScoped;
      expect(
        sent.find((e) => e.frame.clientMsgId === "cm-pend-scoped")?.frame,
      ).toMatchObject({ type: "send-failed", code: "session_busy", retryable: true });

      // Unscoped stop with an active run + a pending admission cancels the pending admission AND stops the active run.
      getGate("st-mix2").resolve();
      await svc.handleMessage({
        ws: ws1,
        payload: { sessionKey: "st-mix2", clientMsgId: "cm-active-2", content: "run 1" },
      });
      gates.set("st-mix2", Promise.withResolvers());
      const pPendingUnscoped = svc.handleMessage({
        ws: ws2,
        payload: { sessionKey: "st-mix2", clientMsgId: "cm-pend-unscoped", content: "run 2" },
      });
      await svc.handleStop({ ws: ws2, payload: { sessionKey: "st-mix2" } });
      expect(
        sent.find((e) => e.frame.clientMsgId === "cm-pend-unscoped")?.frame,
      ).toMatchObject({ type: "send-failed", code: "stopped", notSubmitted: true });
      expect(
        sent.some((e) => e.ws === ws1 && e.frame.type === "stopping" && e.frame.sessionKey === "st-mix2"),
      ).toBe(true);
      getGate("st-mix2").resolve();
      await pPendingUnscoped;

      // Cross-tab stop propagates abort failure instead of falsely sending done:stopped to ws2.
      const pAbortFail = svc.handleMessage({
        ws: ws1,
        payload: { sessionKey: "st-abort-fail", clientMsgId: "cm-af", content: "hi" },
      });
      await expect(
        svc.handleStop({ ws: ws2, payload: { sessionKey: "st-abort-fail" } }),
      ).rejects.toThrow("gateway down");
      expect(sent.find((e) => e.ws === ws1 && e.frame.clientMsgId === "cm-af")?.frame).toMatchObject({
        type: "send-failed",
        code: "stopped",
        notSubmitted: true,
      });
      expect(
        sent.some((e) => e.ws === ws2 && e.frame.sessionKey === "st-abort-fail" && e.frame.type === "done"),
      ).toBe(false);
      getGate("st-abort-fail").resolve();
      await pAbortFail;

      expect(sends.map((p) => p.idempotencyKey)).toEqual(["cm-active-1", "cm-active-2"]);
    }
  });

  it("revokes retry authorization on stop so a disconnected sender cannot auto-dispatch on reconnect while explicit manual resend still works", async () => {
    const { createSendService } = require("../../lib/server/chat/send-service");
    const { createRunRegistry } = require("../../lib/server/chat/run-registry");
    const { createSendOutbox } = await import("../../lib/public/js/components/chat/send-outbox.js");
    const storeRoot = fs.mkdtempSync(path.join(os.tmpdir(), "chat-stop-revoke-"));
    cleanups.push(() => fs.rmSync(storeRoot, { recursive: true, force: true }));
    const store = createDurableTestStore({ cleanups, rootDir: storeRoot });
    const registry = createRunRegistry();
    const sent = [];
    const sends = [];
    const gates = new Map();
    const getGate = (k) => {
      if (!gates.has(k)) gates.set(k, Promise.withResolvers());
      return gates.get(k);
    };
    const emit = (ws, frame) => {
      if (ws.readyState === 3) return;
      sent.push({ ws, frame });
    };
    const svc = createSendService({
      registry,
      store,
      sendJson: emit,
      sendStream: (rec, frame) => {
        for (const ws of rec.sockets) emit(ws, frame);
      },
      sendControl: (rec, frame) => {
        for (const ws of rec.sockets) emit(ws, frame);
      },
      log: () => {},
      getSessionPolicy: async (key) => {
        await getGate(key).promise;
        return { readOnly: false };
      },
      requestGateway: async (method, params) => {
        if (method === "chat.abort") return {};
        sends.push(params);
        return { runId: `run-${params.idempotencyKey}` };
      },
    });

    const makeMemStorage = () => {
      const m = new Map();
      return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, v) };
    };

    // (a) Disconnected sender during cold retry + cross-tab Stop must block reconnect auto-retry.
    const s1 = "s-rev1";
    const outbox = createSendOutbox({ storage: makeMemStorage(), storageKey: "k-rev1" });
    const item = outbox.enqueue({ sessionKey: s1, content: "stop me" });
    outbox.markInflight(item.clientMsgId);
    store.claimSend({ sessionKey: s1, clientMsgId: item.clientMsgId, messageId: "m-1" });
    store.markTerminal({
      sessionKey: s1,
      clientMsgId: item.clientMsgId,
      status: "error",
      notSubmitted: true,
    });

    const ws1 = { id: "ws1", readyState: 1 };
    const wsTab2 = { id: "ws2", readyState: 1 };
    const pColdRetry = svc.handleMessage({
      ws: ws1,
      payload: { sessionKey: s1, clientMsgId: item.clientMsgId, content: item.content, retry: true },
    });
    // Tab 1 drops before Stop arrives; outbox requeues inflight item with possiblySubmitted still true.
    ws1.readyState = 3;
    outbox.requeueAllInflight();

    await svc.handleStop({ ws: wsTab2, payload: { sessionKey: s1 } });
    expect(sent.find((e) => e.ws === wsTab2 && e.frame.type === "done")?.frame).toMatchObject({
      type: "done",
      sessionKey: s1,
      reason: "stopped",
      stopped: true,
    });
    expect(store.findRun({ sessionKey: s1, clientMsgId: item.clientMsgId })).toBeNull();

    getGate(s1).resolve();
    await pColdRetry;

    // Tab 1 reconnects and outbox flushes automatically with retry:true — must NOT dispatch chat.send.
    const next = outbox.nextEligible(s1);
    expect(next?.clientMsgId).toBe(item.clientMsgId);
    expect(next?.possiblySubmitted).toBe(true);
    outbox.markInflight(next.clientMsgId);
    const ws1Reconnected = { id: "ws1b", readyState: 1 };
    await svc.handleMessage({
      ws: ws1Reconnected,
      payload: { sessionKey: s1, clientMsgId: next.clientMsgId, content: next.content, retry: true },
    });
    expect(
      sent.filter((e) => e.ws === ws1Reconnected).map((e) => e.frame),
    ).toEqual([
      expect.objectContaining({
        type: "send-failed",
        clientMsgId: item.clientMsgId,
        code: "unknown_outcome",
        retryable: false,
        notSubmitted: false,
      }),
    ]);
    expect(sends).toHaveLength(0);

    // (b) Connected sender that DOES receive send-failed(stopped, notSubmitted:true) can explicitly resend.
    const s2 = "s-rev2";
    const outbox2 = createSendOutbox({ storage: makeMemStorage(), storageKey: "k-rev2" });
    const item2 = outbox2.enqueue({ sessionKey: s2, content: "resend me" });
    outbox2.markInflight(item2.clientMsgId);
    store.claimSend({ sessionKey: s2, clientMsgId: item2.clientMsgId, messageId: "m-2" });
    store.markTerminal({
      sessionKey: s2,
      clientMsgId: item2.clientMsgId,
      status: "error",
      notSubmitted: true,
    });

    const wsOpen = { id: "ws-open", readyState: 1 };
    const pCold2 = svc.handleMessage({
      ws: wsOpen,
      payload: { sessionKey: s2, clientMsgId: item2.clientMsgId, content: item2.content, retry: true },
    });
    await svc.handleStop({ ws: wsOpen, payload: { sessionKey: s2 } });
    getGate(s2).resolve();
    await pCold2;
    const stopFrame = sent.find((e) => e.ws === wsOpen && e.frame.clientMsgId === item2.clientMsgId)?.frame;
    expect(stopFrame).toMatchObject({
      type: "send-failed",
      code: "stopped",
      retryable: false,
      notSubmitted: true,
    });
    outbox2.markFailed(item2.clientMsgId, stopFrame);
    const resent = outbox2.retry(item2.clientMsgId);
    expect(resent?.clientMsgId).toBe(item2.clientMsgId);
    expect(resent?.possiblySubmitted).toBe(false);
    await svc.handleMessage({
      ws: wsOpen,
      payload: { sessionKey: s2, clientMsgId: resent.clientMsgId, content: resent.content, retry: false },
    });
    expect(sends.map((p) => p.idempotencyKey)).toEqual([item2.clientMsgId]);

    // (c) Fail closed when store.findRun or store.revokeNotSubmittedRetry throws during pending stop.
    const sentFail = [];
    const failGate = Promise.withResolvers();
    const svcFail = createSendService({
      registry: createRunRegistry(),
      store: {
        ...store,
        findRun: (key) => {
          if (key.clientMsgId === "cm-find-err" && failGate.triggered) throw new Error("sqlite busy");
          return store.findRun(key);
        },
        revokeNotSubmittedRetry: (key) => {
          if (key.clientMsgId === "cm-rev-err") throw new Error("readonly db");
          return store.revokeNotSubmittedRetry(key);
        },
      },
      sendJson: (ws, frame) => sentFail.push({ ws, frame }),
      sendStream: () => {},
      sendControl: () => {},
      log: () => {},
      getSessionPolicy: async () => {
        await failGate.promise;
        return { readOnly: false };
      },
      requestGateway: async () => ({}),
    });
    const wsErr = { id: "ws-err", readyState: 1 };
    store.claimSend({ sessionKey: "s-fe", clientMsgId: "cm-rev-err", messageId: "m-re" });
    store.markTerminal({ sessionKey: "s-fe", clientMsgId: "cm-rev-err", status: "error", notSubmitted: true });
    const pFindErr = svcFail.handleMessage({
      ws: wsErr,
      payload: { sessionKey: "s-fe", clientMsgId: "cm-find-err", content: "hi" },
    });
    const pRevErr = svcFail.handleMessage({
      ws: wsErr,
      payload: { sessionKey: "s-fe", clientMsgId: "cm-rev-err", content: "hi", retry: true },
    });
    failGate.triggered = true;
    await svcFail.handleStop({ ws: wsErr, payload: { sessionKey: "s-fe" } });
    failGate.resolve();
    await Promise.all([pFindErr, pRevErr]);
    expect(sentFail.filter((e) => e.frame.clientMsgId === "cm-find-err").map((e) => e.frame)).toEqual([
      expect.objectContaining({ type: "send-failed", code: "unknown_outcome", notSubmitted: false }),
    ]);
    expect(sentFail.filter((e) => e.frame.clientMsgId === "cm-rev-err").map((e) => e.frame)).toEqual([
      expect.objectContaining({ type: "send-failed", code: "unknown_outcome", notSubmitted: false }),
    ]);
  });

  it("joins a reconnecting retry onto an in-flight pending admission so the live stream and Stop stay attached", async () => {
    const { createSendService } = require("../../lib/server/chat/send-service");
    const { createRunRegistry } = require("../../lib/server/chat/run-registry");
    const storeRoot = fs.mkdtempSync(path.join(os.tmpdir(), "chat-stop-join-"));
    cleanups.push(() => fs.rmSync(storeRoot, { recursive: true, force: true }));
    const store = createDurableTestStore({ cleanups, rootDir: storeRoot });
    const registry = createRunRegistry();
    const sent = [];
    const sends = [];
    const aborts = [];
    const gates = new Map();
    const getGate = (k) => {
      if (!gates.has(k)) gates.set(k, Promise.withResolvers());
      return gates.get(k);
    };
    const emit = (ws, frame) => {
      if (ws.readyState === 3) return;
      sent.push({ ws, frame });
    };
    const svc = createSendService({
      registry,
      store,
      sendJson: emit,
      sendStream: (rec, frame) => {
        for (const ws of rec.sockets) emit(ws, frame);
      },
      sendControl: (rec, frame) => {
        for (const ws of rec.sockets) emit(ws, frame);
      },
      log: () => {},
      getSessionPolicy: async (key) => {
        await getGate(key).promise;
        if (key === "s-ro-join") return { readOnly: true, message: "Read-only" };
        return { readOnly: false };
      },
      requestGateway: async (method, params) => {
        if (method === "chat.abort") {
          aborts.push(params);
          return {};
        }
        sends.push(params);
        return { runId: `run-${params.idempotencyKey}` };
      },
    });

    // (a) Brief disconnect + reconnect with retry:true while sessions.list is still held.
    const ws1 = { id: "ws1", readyState: 1 };
    const ws2 = { id: "ws2", readyState: 1 };
    const pOriginal = svc.handleMessage({
      ws: ws1,
      payload: { sessionKey: "s-join", clientMsgId: "cm-join", content: "hello across reconnect" },
    });
    ws1.readyState = 3;
    const pReconnect = svc.handleMessage({
      ws: ws2,
      payload: {
        sessionKey: "s-join",
        clientMsgId: "cm-join",
        content: "hello across reconnect",
        retry: true,
      },
    });
    // Neither has emitted unknown_outcome while policy lookup is in flight.
    expect(sent.filter((e) => e.ws === ws2)).toHaveLength(0);

    getGate("s-join").resolve();
    await Promise.all([pOriginal, pReconnect]);

    expect(sends).toHaveLength(1);
    expect(sends[0].idempotencyKey).toBe("cm-join");
    const ws2Frames = sent.filter((e) => e.ws === ws2).map((e) => e.frame);
    expect(ws2Frames.map((f) => f.type)).toEqual(["ack", "started"]);
    expect(ws2Frames[1]).toMatchObject({
      type: "started",
      clientMsgId: "cm-join",
      runId: "run-cm-join",
    });

    // Live record transferred ownership to open ws2 (dead ws1 is not retained), so Stop works.
    const active = registry.getActiveForSession("s-join");
    expect([...active.sockets]).toEqual([ws2]);
    await svc.handleStop({ ws: ws2, payload: { sessionKey: "s-join", runId: "run-cm-join" } });
    expect(aborts).toContainEqual({ sessionKey: "s-join" });
    expect(
      sent.some((e) => e.ws === ws2 && e.frame.type === "stopping" && e.frame.runId === "run-cm-join"),
    ).toBe(true);
    svc.handleGatewayEvent({
      event: "agent",
      payload: {
        sessionKey: "s-join",
        runId: "run-cm-join",
        stream: "lifecycle",
        data: { phase: "end" },
      },
    });
    expect(
      sent.some((e) => e.ws === ws2 && e.frame.type === "done" && e.frame.reason === "stopped"),
    ).toBe(true);

    // (b) Stop arriving after ws2 joined cancels both and notifies ws2 once with notSubmitted:true.
    const ws3 = { id: "ws3", readyState: 1 };
    const ws4 = { id: "ws4", readyState: 1 };
    const pJoinStop1 = svc.handleMessage({
      ws: ws3,
      payload: { sessionKey: "s-jstop", clientMsgId: "cm-jstop", content: "hi" },
    });
    ws3.readyState = 3;
    const pJoinStop2 = svc.handleMessage({
      ws: ws4,
      payload: { sessionKey: "s-jstop", clientMsgId: "cm-jstop", content: "hi", retry: true },
    });
    await svc.handleStop({ ws: ws4, payload: { sessionKey: "s-jstop" } });
    getGate("s-jstop").resolve();
    await Promise.all([pJoinStop1, pJoinStop2]);
    expect(sent.filter((e) => e.ws === ws4).map((e) => e.frame)).toEqual([
      expect.objectContaining({
        type: "send-failed",
        clientMsgId: "cm-jstop",
        code: "stopped",
        retryable: false,
        notSubmitted: true,
      }),
    ]);
    expect(sends).toHaveLength(1);

    // (c) Production createChatWsService wiring (wrapStoreSafe) exposes revokeNotSubmittedRetry end-to-end.
    {
      const harness = await kit.startGatewayHarness();
      const listGate = Promise.withResolvers();
      const wsChatSends = [];
      harness.onRequest = (frame) => {
        if (frame.method === "sessions.list") {
          listGate.promise.then(() =>
            harness.respond(frame.id, {
              sessions: [{ key: "s-wire", channel: "webchat" }],
            }),
          );
          return;
        }
        if (frame.method === "chat.abort") {
          harness.respond(frame.id, { ok: true });
          return;
        }
        if (frame.method === "chat.send") {
          wsChatSends.push(frame.params);
          harness.respond(frame.id, { runId: `run-${frame.params.idempotencyKey}` });
          return;
        }
        harness.respond(frame.id, {});
      };
      const service = kit.createService(harness, {
        chatRunsStore: store,
        timings: { sessionPolicyReadMs: 5000 },
      });
      const cmWire = "cm-wire-revoke";
      store.claimSend({ sessionKey: "s-wire", clientMsgId: cmWire, messageId: "m-wire" });
      store.markTerminal({
        sessionKey: "s-wire",
        clientMsgId: cmWire,
        status: "error",
        notSubmitted: true,
      });

      const b1 = await kit.openBrowser(service);
      const b2 = await kit.openBrowser(service);
      b1.send({
        type: "message",
        sessionKey: "s-wire",
        clientMsgId: cmWire,
        content: "retry via ws",
        retry: true,
      });
      await waitUntil(
        () => harness.requests.some((r) => r.method === "sessions.list"),
        "cold sessions.list started",
      );
      b1.close();
      b2.send({ type: "stop", sessionKey: "s-wire" });
      await b2.waitFor((m) => m.type === "done" && m.reason === "stopped", "tab 2 stopped");
      expect(store.findRun({ sessionKey: "s-wire", clientMsgId: cmWire })).toBeNull();
      listGate.resolve();

      // Reconnected socket auto-retrying with retry:true must fail closed and never dispatch chat.send.
      const b1b = await kit.openBrowser(service);
      b1b.send({
        type: "message",
        sessionKey: "s-wire",
        clientMsgId: cmWire,
        content: "retry via ws",
        retry: true,
      });
      const failed = await b1b.waitFor(
        (m) => m.type === "send-failed" && m.clientMsgId === cmWire,
        "reconnect retry rejected",
      );
      expect(failed).toMatchObject({
        type: "send-failed",
        code: "unknown_outcome",
        notSubmitted: false,
      });
      expect(wsChatSends).toHaveLength(0);

      // Explicit manual resend (retry:false) still succeeds end-to-end.
      b1b.send({
        type: "message",
        sessionKey: "s-wire",
        clientMsgId: cmWire,
        content: "retry via ws",
        retry: false,
      });
      await b1b.waitFor(
        (m) => m.type === "started" && m.clientMsgId === cmWire,
        "manual resend started",
      );
      expect(wsChatSends).toHaveLength(1);
      service.close();
    }

    // (d) Joined reconnect on a read-only session receives read_only_session, not unknown_outcome.
    const ws5 = { id: "ws5", readyState: 1 };
    const ws6 = { id: "ws6", readyState: 1 };
    const pRo1 = svc.handleMessage({
      ws: ws5,
      payload: { sessionKey: "s-ro-join", clientMsgId: "cm-ro-join", content: "hi" },
    });
    ws5.readyState = 3;
    const pRo2 = svc.handleMessage({
      ws: ws6,
      payload: { sessionKey: "s-ro-join", clientMsgId: "cm-ro-join", content: "hi", retry: true },
    });
    getGate("s-ro-join").resolve();
    await Promise.all([pRo1, pRo2]);
    expect(sent.filter((e) => e.ws === ws6).map((e) => e.frame)).toEqual([
      expect.objectContaining({
        type: "send-failed",
        clientMsgId: "cm-ro-join",
        code: "read_only_session",
        retryable: false,
        notSubmitted: true,
      }),
    ]);
  });
});
