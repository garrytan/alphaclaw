const http = require("http");
const { EventEmitter } = require("events");
const {
  createServerLifecycle,
} = require("../../lib/server/init/server-lifecycle");

// NOTE: installCrashGuards() is intentionally never called here — it would
// removeAllListeners() for unhandledRejection/uncaughtException/SIGTERM/SIGINT
// and clobber vitest's own handlers. The exported pieces are tested with
// injected fakes instead.

const createSilentLogger = () => ({
  log: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
});

const listenOnEphemeralPort = (server) =>
  new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve(server.address().port));
  });

const closeIfListening = (server) =>
  new Promise((resolve) => {
    if (!server || !server.listening) return resolve();
    server.close(() => resolve());
  });

describe("server/init/server-lifecycle", () => {
  const openServers = [];
  const trackServer = (server) => {
    openServers.push(server);
    return server;
  };

  afterEach(async () => {
    while (openServers.length > 0) {
      await closeIfListening(openServers.pop());
    }
  });

  it("drains shutdown steps in order and exits with the requested code", async () => {
    const server = trackServer(http.createServer((_req, res) => res.end("ok")));
    const order = [];
    const exitCalls = [];
    const logger = createSilentLogger();
    const lifecycle = createServerLifecycle({
      server,
      PORT: 0,
      isOnboarded: () => false,
      runOnboardedBootSequence: vi.fn(),
      stopGateway: vi.fn(async () => {
        order.push("gateway");
      }),
      stopWatchdog: vi.fn(() => {
        order.push("watchdog");
      }),
      gmailWatchService: {
        stop: vi.fn(async () => {
          order.push("gmail");
        }),
      },
      watchdogTerminal: {
        disposeSession: vi.fn(() => {
          order.push("terminal");
        }),
      },
      disposeServices: vi.fn(() => {
        order.push("dispose");
      }),
      flushLogs: vi.fn(() => {
        order.push("flush");
      }),
      exitImpl: (code) => exitCalls.push(code),
      logger,
      listenRetryDelayMs: 1,
      shutdownDeadlineMs: 200,
    });

    lifecycle.startListening();
    await new Promise((resolve) => server.on("listening", resolve));
    expect(server.listening).toBe(true);
    expect(
      logger.log.mock.calls.some((call) =>
        String(call[0]).includes("Express listening"),
      ),
    ).toBe(true);
    expect(
      logger.log.mock.calls.some((call) =>
        String(call[0]).includes("Awaiting onboarding"),
      ),
    ).toBe(true);

    await lifecycle.gracefulExit(0, "test shutdown");

    // watchdog stop (before gateway stop, so probes don't react to the
    // expected exit) → gateway stop → gmail watch stop → terminal dispose →
    // service dispose → log flush, then exit with the requested code. The
    // http terminator ran beside the gateway stop and closed the server.
    expect(order).toEqual(["watchdog", "gateway", "gmail", "terminal", "dispose", "flush"]);
    expect(exitCalls).toEqual([0]);
    expect(server.listening).toBe(false);
  });

  it("tells the gateway to stop at once, not after open HTTP requests have drained", async () => {
    const server = trackServer(http.createServer(() => {}));
    let gatewayStoppedAt = null;
    const lifecycle = createServerLifecycle({
      server,
      PORT: 0,
      isOnboarded: () => false,
      stopGateway: async () => {
        gatewayStoppedAt = Date.now();
      },
      exitImpl: () => {},
      logger: createSilentLogger(),
    });
    lifecycle.startListening();
    await new Promise((resolve) => server.on("listening", resolve));
    const request = http.get({ port: server.address().port, path: "/hangs" });
    request.on("error", () => {});
    await new Promise((resolve) => server.once("request", resolve));

    const signalledAt = Date.now();
    await lifecycle.gracefulExit(0, "SIGTERM");

    expect(Date.now() - signalledAt).toBeGreaterThan(2000);
    expect(gatewayStoppedAt - signalledAt).toBeLessThan(500);
    expect(server.listening).toBe(false);
  }, 15000);

  it("pins keep-alive, headers, and request timeouts on the server", () => {
    const server = trackServer(http.createServer(() => {}));
    createServerLifecycle({
      server,
      PORT: 0,
      exitImpl: vi.fn(),
      logger: createSilentLogger(),
      listenRetryDelayMs: 1,
      shutdownDeadlineMs: 200,
    });

    // keepAliveTimeout must outlive a platform LB's 75s-120s idle timeout,
    // headersTimeout must exceed keepAliveTimeout, and requestTimeout pins
    // Node's default explicitly.
    expect(server.keepAliveTimeout).toBe(125000);
    expect(server.headersTimeout).toBe(130000);
    expect(server.requestTimeout).toBe(300000);
  });

  it("advertises Keep-Alive timeout=125 over HTTP/1.1 connections", async () => {
    const server = trackServer(
      http.createServer((_req, res) => {
        res.writeHead(200, { "content-type": "text/plain" });
        res.end("ok");
      }),
    );
    createServerLifecycle({
      server,
      PORT: 0,
      exitImpl: vi.fn(),
      logger: createSilentLogger(),
      listenRetryDelayMs: 1,
      shutdownDeadlineMs: 200,
    });
    const port = await listenOnEphemeralPort(server);

    const agent = new http.Agent({ keepAlive: true });
    try {
      const headers = await new Promise((resolve, reject) => {
        const req = http.get(
          { host: "127.0.0.1", port, path: "/health", agent },
          (res) => {
            res.resume();
            res.on("end", () => resolve(res.headers));
          },
        );
        req.on("error", reject);
      });
      expect(headers.connection).toBe("keep-alive");
      expect(headers["keep-alive"]).toBe("timeout=125");
    } finally {
      agent.destroy();
    }
  });

  it("a throwing disposeServices step is logged and does not prevent the log flush", async () => {
    const order = [];
    const logger = createSilentLogger();
    const lifecycle = createServerLifecycle({
      server: new EventEmitter(),
      PORT: 3999,
      stopGateway: vi.fn(async () => {
        order.push("gateway");
      }),
      disposeServices: vi.fn(() => {
        order.push("dispose");
        throw new Error("dispose exploded");
      }),
      flushLogs: vi.fn(() => {
        order.push("flush");
      }),
      exitImpl: vi.fn(),
      logger,
      listenRetryDelayMs: 1,
      shutdownDeadlineMs: 200,
    });

    await lifecycle.drain();

    expect(order).toEqual(["gateway", "dispose", "flush"]);
    expect(logger.error).toHaveBeenCalledWith(
      "[alphaclaw] shutdown step failed (service dispose): dispose exploded",
    );
  });

  it("catches a rejecting boot sequence instead of feeding the storm brake", async () => {
    const server = trackServer(http.createServer(() => {}));
    const logger = createSilentLogger();
    const unhandled = vi.fn();
    process.once("unhandledRejection", unhandled);
    const lifecycle = createServerLifecycle({
      server,
      PORT: 0,
      isOnboarded: () => true,
      runOnboardedBootSequence: async () => {
        throw new Error("boot exploded");
      },
      exitImpl: vi.fn(),
      logger,
      listenRetryDelayMs: 1,
      shutdownDeadlineMs: 200,
    });

    lifecycle.startListening();
    await new Promise((resolve) => server.on("listening", resolve));
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));

    expect(unhandled).not.toHaveBeenCalled();
    expect(
      logger.error.mock.calls.some((call) =>
        String(call[0]).includes("Boot sequence error: boot exploded"),
      ),
    ).toBe(true);
    process.removeListener("unhandledRejection", unhandled);
  });

  it("runs the onboarded boot sequence on listen when onboarded", async () => {
    const server = trackServer(http.createServer(() => {}));
    const runOnboardedBootSequence = vi.fn();
    const exitCalls = [];
    const lifecycle = createServerLifecycle({
      server,
      PORT: 0,
      isOnboarded: () => true,
      runOnboardedBootSequence,
      exitImpl: (code) => exitCalls.push(code),
      logger: createSilentLogger(),
      listenRetryDelayMs: 1,
      shutdownDeadlineMs: 200,
    });

    lifecycle.startListening();
    await new Promise((resolve) => server.on("listening", resolve));

    expect(runOnboardedBootSequence).toHaveBeenCalledTimes(1);
    expect(exitCalls).toEqual([]);
  });

  // ── #76 A7/A1: the not-onboarded listening hook ──────────────────────────
  const flushTicks = async (count = 3) => {
    for (let index = 0; index < count; index += 1) {
      await new Promise((resolve) => setImmediate(resolve));
    }
  };

  it("runs the onListening hook from the NOT-onboarded listening path (after the port bind) and never the boot sequence", async () => {
    const server = trackServer(http.createServer(() => {}));
    const calls = [];
    const runOnboardedBootSequence = vi.fn();
    const lifecycle = createServerLifecycle({
      server,
      PORT: 0,
      isOnboarded: () => false,
      runOnboardedBootSequence,
      onListening: vi.fn((context) => {
        // The port is bound by the time the hook runs: single-instance proved,
        // so the dangling-record closers may act.
        calls.push({ ...context, listening: server.listening });
      }),
      exitImpl: vi.fn(),
      logger: createSilentLogger(),
      listenRetryDelayMs: 1,
      shutdownDeadlineMs: 200,
    });

    lifecycle.startListening();
    await new Promise((resolve) => server.on("listening", resolve));
    await flushTicks();

    expect(calls).toEqual([{ onboarded: false, listening: true }]);
    expect(runOnboardedBootSequence).not.toHaveBeenCalled();
  });

  it("an onboarded box runs the boot sequence, not the hook (its closers are the boot sequence's first steps)", async () => {
    const server = trackServer(http.createServer(() => {}));
    const onListening = vi.fn();
    const runOnboardedBootSequence = vi.fn();
    const lifecycle = createServerLifecycle({
      server,
      PORT: 0,
      isOnboarded: () => true,
      runOnboardedBootSequence,
      onListening,
      exitImpl: vi.fn(),
      logger: createSilentLogger(),
      listenRetryDelayMs: 1,
      shutdownDeadlineMs: 200,
    });

    lifecycle.startListening();
    await new Promise((resolve) => server.on("listening", resolve));
    await flushTicks();

    expect(runOnboardedBootSequence).toHaveBeenCalledTimes(1);
    expect(onListening).not.toHaveBeenCalled();
  });

  it("a throwing or rejecting onListening hook is logged and never disturbs listening or the storm brake", async () => {
    const server = trackServer(http.createServer(() => {}));
    const logger = createSilentLogger();
    const unhandled = vi.fn();
    process.once("unhandledRejection", unhandled);
    const exitCalls = [];
    const lifecycle = createServerLifecycle({
      server,
      PORT: 0,
      isOnboarded: () => false,
      onListening: async () => {
        throw new Error("hook exploded");
      },
      exitImpl: (code) => exitCalls.push(code),
      logger,
      listenRetryDelayMs: 1,
      shutdownDeadlineMs: 200,
    });

    lifecycle.startListening();
    await new Promise((resolve) => server.on("listening", resolve));
    await flushTicks();

    expect(server.listening).toBe(true);
    expect(exitCalls).toEqual([]);
    expect(unhandled).not.toHaveBeenCalled();
    expect(
      logger.error.mock.calls.some((call) =>
        String(call[0]).includes("Listening hook error: hook exploded"),
      ),
    ).toBe(true);
    // The "awaiting onboarding" line still prints — the hook is additive.
    expect(
      logger.log.mock.calls.some((call) => String(call[0]).includes("Awaiting onboarding")),
    ).toBe(true);
    process.removeListener("unhandledRejection", unhandled);
  });

  it("a second gracefulExit while draining exits immediately without re-draining", async () => {
    let releaseStop;
    const stopGateway = vi.fn(
      () =>
        new Promise((resolve) => {
          releaseStop = resolve;
        }),
    );
    const exitCalls = [];
    const lifecycle = createServerLifecycle({
      server: new EventEmitter(),
      PORT: 3999,
      stopGateway,
      flushLogs: vi.fn(),
      exitImpl: (code) => exitCalls.push(code),
      logger: createSilentLogger(),
      listenRetryDelayMs: 1,
      shutdownDeadlineMs: 5000,
    });

    const first = lifecycle.gracefulExit(0, "first");
    await new Promise((resolve) => setImmediate(resolve));
    expect(stopGateway).toHaveBeenCalledTimes(1);

    // Re-entrant shutdown while draining exits immediately without
    // re-running the drain. A benign duplicate SIGTERM (code 0) keeps the
    // ORIGINAL exit code — it must not flip a clean shutdown into failure.
    await lifecycle.gracefulExit(0, "second");
    expect(exitCalls).toEqual([0]);
    expect(stopGateway).toHaveBeenCalledTimes(1);

    // A re-entrant FAILURE keeps its failure code.
    await lifecycle.gracefulExit(1, "failure during drain");
    expect(exitCalls).toEqual([0, 1]);

    releaseStop();
    await first;
    expect(exitCalls).toEqual([0, 1, 0]);
    expect(stopGateway).toHaveBeenCalledTimes(1);
  });

  it("a signal during a marked-exiting drain exits immediately without a second drain", async () => {
    const stopGateway = vi.fn(async () => {});
    const killGatewayNow = vi.fn();
    const exitCalls = [];
    const lifecycle = createServerLifecycle({
      server: new EventEmitter(),
      PORT: 3999,
      stopGateway,
      killGatewayNow,
      flushLogs: vi.fn(),
      exitImpl: (code) => exitCalls.push(code),
      logger: createSilentLogger(),
      listenRetryDelayMs: 1,
      shutdownDeadlineMs: 5000,
    });

    // restartProcess (alphaclaw-version.js) latches the lifecycle before
    // running its own bounded drain(), so a SIGTERM landing inside that
    // window must hit the already-draining fast path: immediate exit with
    // the latched intentional-restart code, and NO second drain.
    lifecycle.markExiting(75);
    await lifecycle.gracefulExit(0, "SIGTERM");

    expect(exitCalls).toEqual([75]);
    expect(stopGateway).not.toHaveBeenCalled();
    // Last-ditch gateway reap still runs so an orphaned child can't hold the
    // port against the successor process.
    expect(killGatewayNow).toHaveBeenCalledTimes(1);

    // The latch is first-writer-wins: a later markExiting must not clobber
    // an exit code that is already committed.
    lifecycle.markExiting(0);
    await lifecycle.gracefulExit(0, "SIGTERM again");
    expect(exitCalls).toEqual([75, 75]);
    expect(stopGateway).not.toHaveBeenCalled();
  });

  describe("the shutdown budget (ALPHACLAW_SHUTDOWN_GRACE_SECONDS, ALPH-45)", () => {
    it("defaults the hard deadline to the shutdown budget and hands the gateway stop everything but the tail reserve", async () => {
      const { kShutdownGraceMs } = require("../../lib/server/constants");
      expect(kShutdownGraceMs).toBe(25_000);
      const stopGateway = vi.fn(async () => {});
      const logger = createSilentLogger();
      const lifecycle = createServerLifecycle({
        server: new EventEmitter(),
        PORT: 3999,
        stopGateway,
        flushLogs: vi.fn(),
        exitImpl: vi.fn(),
        logger,
      });
      const startedAt = Date.now();
      await lifecycle.gracefulExit(0, "SIGTERM");
      const [{ deadlineAt }] = stopGateway.mock.calls[0];
      expect(deadlineAt - startedAt).toBeGreaterThanOrEqual(kShutdownGraceMs - 3000);
      expect(deadlineAt - startedAt).toBeLessThanOrEqual(kShutdownGraceMs - 3000 + 50);
      expect(logger.log).toHaveBeenCalledWith("[alphaclaw] Shutting down: SIGTERM (budget 25 s)");
    });

    it("the self-update drain passes no deadline, so the gateway stop keeps its own slice", async () => {
      const stopGateway = vi.fn(async () => {});
      const lifecycle = createServerLifecycle({
        server: new EventEmitter(),
        PORT: 3999,
        stopGateway,
        flushLogs: vi.fn(),
        exitImpl: vi.fn(),
        logger: createSilentLogger(),
      });
      await lifecycle.drain();
      expect(stopGateway).toHaveBeenCalledWith({ deadlineAt: null });
    });

    it("the shutdown record and the deploy notice start with the signal, before a long gateway drain ends; a second signal still exits at once", async () => {
      let releaseStop;
      const stopGateway = vi.fn(() => new Promise((resolve) => { releaseStop = resolve; }));
      const onShutdownStart = vi.fn(async () => {});
      const killGatewayNow = vi.fn();
      const exitCalls = [];
      const lifecycle = createServerLifecycle({
        server: new EventEmitter(),
        PORT: 3999,
        stopGateway,
        killGatewayNow,
        onShutdownStart,
        flushLogs: vi.fn(),
        exitImpl: (code) => exitCalls.push(code),
        logger: createSilentLogger(),
        shutdownDeadlineMs: 120_000,
      });
      const first = lifecycle.gracefulExit(0, "SIGTERM");
      await new Promise((resolve) => setImmediate(resolve));
      expect(onShutdownStart).toHaveBeenCalledWith({ code: 0, reason: "SIGTERM" });
      expect(stopGateway.mock.calls[0][0].deadlineAt).toBeGreaterThan(Date.now() + 100_000);
      expect(exitCalls).toEqual([]);

      await lifecycle.gracefulExit(0, "SIGINT");
      expect(exitCalls).toEqual([0]);
      expect(killGatewayNow).toHaveBeenCalledTimes(1);

      releaseStop();
      await first;
      expect(stopGateway).toHaveBeenCalledTimes(1);
    });
  });

  it("enforces the hard shutdown deadline when a drain step hangs", async () => {
    const exitCalls = [];
    const lifecycle = createServerLifecycle({
      server: new EventEmitter(),
      PORT: 3999,
      stopGateway: () => new Promise(() => {}), // never resolves
      exitImpl: (code) => exitCalls.push(code),
      logger: createSilentLogger(),
      listenRetryDelayMs: 1,
      shutdownDeadlineMs: 200,
    });

    const startedAt = Date.now();
    void lifecycle.gracefulExit(0, "hung gateway stop");

    await vi.waitFor(() => {
      expect(exitCalls).toContain(1);
    });
    // Fired via the deadline (≈200ms), not some much later fallback.
    expect(Date.now() - startedAt).toBeLessThan(5000);
    expect(exitCalls).toEqual([1]);
  });

  it("retries EADDRINUSE five times then exits(1) when the port stays occupied", async () => {
    const blocker = trackServer(http.createServer(() => {}));
    const blockedPort = await listenOnEphemeralPort(blocker);

    const server = trackServer(http.createServer(() => {}));
    const exitCalls = [];
    const logger = createSilentLogger();
    const lifecycle = createServerLifecycle({
      server,
      PORT: blockedPort,
      exitImpl: (code) => exitCalls.push(code),
      logger,
      listenRetryDelayMs: 1,
      shutdownDeadlineMs: 200,
    });

    lifecycle.startListening();

    await vi.waitFor(() => {
      expect(exitCalls).toEqual([1]);
    });
    const retryWarnings = logger.warn.mock.calls.filter((call) =>
      String(call[0]).includes("in use"),
    );
    expect(retryWarnings).toHaveLength(5);
    expect(
      logger.error.mock.calls.some((call) =>
        String(call[0]).includes(`failed to listen on :${blockedPort}`),
      ),
    ).toBe(true);
  });

  it("listens fine once the port is free", async () => {
    // Same wiring as the EADDRINUSE case, but nothing occupies the port.
    const server = trackServer(http.createServer(() => {}));
    const exitCalls = [];
    const logger = createSilentLogger();
    const lifecycle = createServerLifecycle({
      server,
      PORT: 0,
      exitImpl: (code) => exitCalls.push(code),
      logger,
      listenRetryDelayMs: 1,
      shutdownDeadlineMs: 200,
    });

    lifecycle.startListening();
    await new Promise((resolve) => server.on("listening", resolve));

    expect(server.listening).toBe(true);
    expect(exitCalls).toEqual([]);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("exits(1) immediately on non-EADDRINUSE listen errors", async () => {
    const server = new EventEmitter();
    server.listen = vi.fn();
    const exitCalls = [];
    const logger = createSilentLogger();
    const lifecycle = createServerLifecycle({
      server,
      PORT: 4321,
      exitImpl: (code) => exitCalls.push(code),
      logger,
      listenRetryDelayMs: 1,
      shutdownDeadlineMs: 200,
    });

    lifecycle.startListening();
    const error = new Error("EACCES: permission denied");
    error.code = "EACCES";
    server.emit("error", error);

    expect(exitCalls).toEqual([1]);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("triggers gracefulExit(1) after an unhandled-rejection storm", async () => {
    const order = [];
    const exitCalls = [];
    const lifecycle = createServerLifecycle({
      server: new EventEmitter(),
      PORT: 3999,
      stopGateway: vi.fn(async () => {
        order.push("gateway");
      }),
      flushLogs: vi.fn(() => {
        order.push("flush");
      }),
      exitImpl: (code) => exitCalls.push(code),
      logger: createSilentLogger(),
      listenRetryDelayMs: 1,
      shutdownDeadlineMs: 200,
      rejectionStormThreshold: 3,
      rejectionStormWindowMs: 60_000,
    });

    // Two rejections: logged and counted, but no exit.
    expect(lifecycle.__recordUnhandledRejection(new Error("boom-1"))).toBe(false);
    expect(lifecycle.__recordUnhandledRejection(new Error("boom-2"))).toBe(false);
    expect(exitCalls).toEqual([]);
    expect(lifecycle.getRejectionStats()).toEqual({ total: 2, inWindow: 2 });

    // Third within the window trips the storm breaker → bounded restart.
    expect(lifecycle.__recordUnhandledRejection(new Error("boom-3"))).toBe(true);
    await vi.waitFor(() => {
      expect(exitCalls).toEqual([1]);
    });
    expect(order).toEqual(["gateway", "flush"]);
    expect(lifecycle.getRejectionStats()).toEqual({ total: 3, inWindow: 3 });
  });

  it("two rejections alone never exit", async () => {
    const exitCalls = [];
    const lifecycle = createServerLifecycle({
      server: new EventEmitter(),
      PORT: 3999,
      exitImpl: (code) => exitCalls.push(code),
      logger: createSilentLogger(),
      shutdownDeadlineMs: 200,
      rejectionStormThreshold: 3,
      rejectionStormWindowMs: 60_000,
    });

    lifecycle.__recordUnhandledRejection(new Error("one"));
    lifecycle.__recordUnhandledRejection(new Error("two"));
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(exitCalls).toEqual([]);
    expect(lifecycle.getRejectionStats()).toEqual({ total: 2, inWindow: 2 });
  });
});
