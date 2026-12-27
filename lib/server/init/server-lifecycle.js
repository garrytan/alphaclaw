const HttpTerminator = require("lil-http-terminator");
const { kShutdownGraceMs } = require("../constants");

// Single owner of process lifecycle: listen (with EADDRINUSE retry), crash
// guards, and ONE graceful shutdown path used by signals, crash guards, and
// self-update restarts alike.
//
//   signal/crash/update ──▶ gracefulExit(code)
//                             │ (reentrancy-guarded; 2nd entry exits hard)
//                             ▼
//        stop watchdog ─ terminator.terminate() + stopGateway() together
//              ─ gmailWatch.stop() ─ terminal.dispose() ─ flushLogs()
//                             │ (every step try/catch'd)
//                             ▼
//                  exit(code)   [hard deadline = the shutdown budget]
//
// The budget (ALPHACLAW_SHUTDOWN_GRACE_SECONDS, default 25 s) runs from the
// signal. The gateway stop gets everything up to the budget minus the tail
// reserve, which covers the steps after it and the notice wait. The gateway is
// told to stop at once, beside the HTTP drain: the platform can end the
// container long before our own budget does, and a gateway that did not close
// its databases makes the next start check them before it resumes any turn.
const kListenRetryAttempts = 5;
const kListenRetryDelayMs = 3000;
const kDrainGraceMs = 3000;
const kShutdownNoticeWaitMs = 1500;
const kShutdownTailReserveMs = 3000;
const kRejectionStormWindowMs = 5 * 60 * 1000;
const kRejectionStormThreshold = 50;

const createServerLifecycle = ({
  server,
  PORT,
  isOnboarded = () => false,
  runOnboardedBootSequence = () => {},
  // Listening hook for the NOT-onboarded branch (issue #76 A7/A1): the port
  // bind just proved single-instance, so the dangling-record closers may run
  // and the boot report's server phase is marked not_reached — an onboarded
  // box does the same work as the first steps of runOnboardedBootSequence.
  // Best-effort: a throw is logged and never affects listening.
  onListening = null,
  // Runs on every successful bind, onboarded or not, before the boot sequence.
  onBound = null,
  stopGateway = async () => {},
  stopWatchdog = () => {},
  stopRestartScheduler = () => {},
  killGatewayNow = () => {},
  gmailWatchService = null,
  watchdogTerminal = null,
  disposeServices = () => {},
  flushLogs = () => {},
  // Fired as a graceful exit begins, beside the drain (the SIGTERM notice);
  // awaited after the drain for at most shutdownNoticeWaitMs.
  onShutdownStart = null,
  shutdownNoticeWaitMs = kShutdownNoticeWaitMs,
  exitImpl = (code) => process.exit(code),
  logger = console,
  listenRetryDelayMs = kListenRetryDelayMs,
  shutdownDeadlineMs = kShutdownGraceMs,
  rejectionStormThreshold = kRejectionStormThreshold,
  rejectionStormWindowMs = kRejectionStormWindowMs,
}) => {
  const state = {
    terminator: null,
    exiting: false,
    exitCode: 0,
    listenAttempts: 0,
    rejectionTimestamps: [],
    rejectionTotal: 0,
  };

  // Behind a platform LB (Render/Railway), keep-alive must outlive the LB's
  // idle connection pool timeout (75s-120s; Render recommends >=120s) or the
  // LB races a socket the server is closing into an intermittent 502;
  // headersTimeout must exceed keepAliveTimeout so header parsing never loses
  // that race. requestTimeout pins Node's default (it bounds receipt of the
  // request, not long-lived responses like SSE) explicitly.
  if (server) {
    server.keepAliveTimeout = 125000;
    server.headersTimeout = 130000;
    server.requestTimeout = 300000;
  }

  // gatewayDeadlineAt: set by a signal's graceful exit; the self-update drain
  // (alphaclaw-version.js) passes none and the gateway stop keeps its slice.
  const drain = async ({ gatewayDeadlineAt = null } = {}) => {
    const steps = [
      // Deferred restart scheduler & watchdog first: immediately invalidate
      // in-flight deferred checks and watchdog timers before gateway teardown.
      ["restart scheduler drain", () => stopRestartScheduler()],
      ["watchdog stop", () => stopWatchdog()],
      [
        ["http terminator", () => state.terminator?.terminate()],
        ["gateway stop", () => stopGateway({ deadlineAt: gatewayDeadlineAt })],
      ],
      ["gmail watch stop", () => gmailWatchService?.stop?.()],
      ["watchdog terminal dispose", () => watchdogTerminal?.disposeSession?.()],
      ["service dispose", () => disposeServices()],
      ["log flush", () => flushLogs()],
    ];
    const run = async ([label, step]) => {
      try {
        await step();
      } catch (error) {
        logger.error(`[alphaclaw] shutdown step failed (${label}): ${error?.message || error}`);
      }
    };
    for (const step of steps) {
      await (Array.isArray(step[0]) ? Promise.all(step.map(run)) : run(step));
    }
  };

  const gracefulExit = async (code = 0, reason = "") => {
    if (state.exiting) {
      // Already draining: exit immediately rather than re-entering cleanup.
      // A benign repeated SIGTERM keeps the ORIGINAL exit code (a duplicate
      // signal during a clean shutdown must not flip 0 into a failure).
      // Last-ditch: the drain being abandoned may not have reaped the
      // gateway child yet — an orphan keeping the port makes the successor
      // process treat the OLD version as healthy and skip its own start.
      try {
        killGatewayNow();
      } catch {}
      exitImpl(code === 0 ? state.exitCode : code);
      return;
    }
    state.exiting = true;
    state.exitCode = code;
    if (reason) logger.log(`[alphaclaw] Shutting down: ${reason} (budget ${Math.round(shutdownDeadlineMs / 1000)} s)`);
    const gatewayDeadlineAt = Date.now() + shutdownDeadlineMs - kShutdownTailReserveMs;
    const deadline = setTimeout(() => {
      logger.error("[alphaclaw] Shutdown deadline exceeded — exiting now");
      try {
        killGatewayNow();
      } catch {}
      exitImpl(code || 1);
    }, shutdownDeadlineMs);
    const notice =
      typeof onShutdownStart === "function"
        ? Promise.resolve()
            .then(() => onShutdownStart({ code, reason }))
            .catch((error) => logger.error(`[alphaclaw] shutdown notice failed: ${error?.message || error}`))
        : null;
    try {
      await drain({ gatewayDeadlineAt });
      if (notice) {
        let waitTimer = null;
        await Promise.race([
          notice,
          new Promise((resolve) => {
            waitTimer = setTimeout(resolve, shutdownNoticeWaitMs);
          }),
        ]);
        clearTimeout(waitTimer);
      }
    } finally {
      clearTimeout(deadline);
      exitImpl(code);
    }
  };

  const markExiting = (code = 0) => {
    // Latch for restart paths that run their OWN bounded drain (restartProcess
    // in alphaclaw-version.js) instead of going through gracefulExit. Without
    // the latch, a SIGTERM/uncaughtException landing inside that ≤10s drain
    // window enters gracefulExit fresh, starts a second concurrent drain, and
    // can exit before the successor process is spawned. Latched, such a
    // re-entry hits the already-draining fast path above: immediate exit,
    // keeping the intended restart code for benign (code 0) signals.
    if (state.exiting) return;
    state.exiting = true;
    state.exitCode = code;
  };

  const recordUnhandledRejection = (reason) => {
    const now = Date.now();
    state.rejectionTotal += 1;
    state.rejectionTimestamps.push(now);
    state.rejectionTimestamps = state.rejectionTimestamps.filter(
      (ts) => now - ts <= rejectionStormWindowMs,
    );
    const message = reason?.stack || reason?.message || String(reason);
    logger.error(`[alphaclaw] Unhandled rejection (continuing): ${message}`);
    // A storm keeps rejecting while the drain runs — re-entering gracefulExit
    // here would hit the reentrancy branch and hard-exit mid-drain, skipping
    // gateway reap and log flush. Log-only once an exit is in progress.
    if (!state.exiting && state.rejectionTimestamps.length >= rejectionStormThreshold) {
      // A rejection storm means some subsystem is failing continuously; the
      // process state is suspect. Bounded restart instead of zombie-serving.
      void gracefulExit(1, "unhandled rejection storm");
      return true;
    }
    return false;
  };

  const installCrashGuards = () => {
    // Single-owner guarantee: any earlier boot-time guards (bin/alphaclaw.js
    // installs primitive ones before the server loads) are replaced here.
    for (const event of ["unhandledRejection", "uncaughtException", "SIGTERM", "SIGINT"]) {
      process.removeAllListeners(event);
    }
    process.on("unhandledRejection", (reason) => {
      recordUnhandledRejection(reason);
    });
    process.on("uncaughtException", (error) => {
      logger.error(
        `[alphaclaw] Uncaught exception: ${error?.stack || error?.message || error}`,
      );
      void gracefulExit(1, "uncaught exception");
    });
    process.on("SIGTERM", () => {
      void gracefulExit(0, "SIGTERM");
    });
    process.on("SIGINT", () => {
      void gracefulExit(0, "SIGINT");
    });
  };

  const startListening = () => {
    server.on("error", (error) => {
      if (error?.code === "EADDRINUSE" && state.listenAttempts < kListenRetryAttempts) {
        state.listenAttempts += 1;
        logger.warn(
          `[alphaclaw] Port ${PORT} in use — retry ${state.listenAttempts}/${kListenRetryAttempts} in ${Math.round(listenRetryDelayMs / 1000)}s`,
        );
        setTimeout(() => {
          try {
            server.listen(PORT, "0.0.0.0");
          } catch (listenError) {
            logger.error(`[alphaclaw] Listen retry failed: ${listenError.message}`);
          }
        }, listenRetryDelayMs);
        return;
      }
      // Loud exit — a silent zombie (the old behavior: unhandled 'error'
      // event) is the one unacceptable outcome. The platform restarts us.
      logger.error(`[alphaclaw] Server failed to listen on :${PORT}: ${error?.message || error}`);
      exitImpl(1);
    });
    server.on("listening", () => {
      if (!state.terminator) {
        state.terminator = HttpTerminator({
          server,
          gracefulTerminationTimeout: kDrainGraceMs,
          maxWaitTimeout: shutdownDeadlineMs,
          logger: { ...console, warn: () => {} },
        });
      }
      logger.log(`[alphaclaw] Express listening on :${PORT}`);
      try {
        onBound?.();
      } catch (error) {
        logger.error(`[alphaclaw] Bound hook error: ${error?.message || error}`);
      }
      if (isOnboarded()) {
        // Fire-and-forget with an explicit catch: the boot sequence reports
        // its own failures via boot-phase, but a rejection escaping it must
        // never feed the rejection storm brake (or, without crash guards
        // installed, kill the process).
        Promise.resolve(runOnboardedBootSequence()).catch((error) => {
          logger.error(
            `[alphaclaw] Boot sequence error: ${error?.message || error}`,
          );
        });
      } else {
        logger.log("[alphaclaw] Awaiting onboarding via Setup UI");
        if (typeof onListening === "function") {
          Promise.resolve()
            .then(() => onListening({ onboarded: false }))
            .catch((error) => {
              logger.error(
                `[alphaclaw] Listening hook error: ${error?.message || error}`,
              );
            });
        }
      }
    });
    server.listen(PORT, "0.0.0.0");
  };

  const getRejectionStats = () => ({
    total: state.rejectionTotal,
    inWindow: state.rejectionTimestamps.length,
  });

  return {
    startListening,
    installCrashGuards,
    gracefulExit,
    markExiting,
    drain,
    getRejectionStats,
    // exposed for tests
    __recordUnhandledRejection: recordUnhandledRejection,
  };
};

module.exports = {
  createServerLifecycle,
};
