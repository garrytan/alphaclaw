const { kGatewayLifecycleLeaseMs } = require("./constants");
const { kRepairCleanupAllowanceMs } = require("./repair-operation");

// One gateway lifecycle operation at a time. Manual restarts, watchdog
// repair/auto-restart, channel applies, rollbacks, and the boot sequence all
// mutate the same gateway process; letting two run concurrently is how a
// repair races a restart into two competing launches.
//
// Two acquisition modes, by caller type:
//  - acquire(): user-initiated paths QUEUE behind the active operation
//    (clicking Restart during a repair waits, then runs).
//  - tryAcquire(): watchdog timer paths SKIP when something is already
//    running — a background loop must never park on a lock; a held lock
//    means recovery is already in progress.
//
// A lease bounds every hold: a holder that never releases (hung subprocess,
// programming error) is force-released at lease expiry so the queue cannot
// deadlock. Holders can ask whether they still own the lock (below); there is
// Opt-in repair cleanup invalidates authority on expiry but retains the hold
// until its process group and restore guard have drained. Other holders keep
// the original bounded force-release behavior.
//
// HELD -> expired/release -> CLEANUP -> confirmed -> RELEASED
//                              | 15s, still unconfirmed
//                              v
//                       CLEANUP_BLOCKED (queue remains held)
//
// Hold lifecycle, as seen by the holder through its release() function:
//
//   acquire()/tryAcquire()
//         |
//         v
//   +-----------+  release()          +-----------+
//   |  HELD     | ------------------> | RELEASED  |  isValid() false
//   | isValid() |                     |           |  isExpired() false
//   |   true    |  lease timer fires  +-----------+
//   | isExpired |  (force-release,    +-----------+
//   |   false   | ------------------> | EXPIRED   |  isValid() false
//   +-----------+   warn logged)      |           |  isExpired() true
//                                     +-----------+
//
// isValid() answers "may I still mutate the gateway?" — a holder re-checks it
// after every await and skips the mutation when false, because a successor
// may already hold the lock. isExpired() distinguishes the lease firing from
// the holder's own release(), for ledger rows ("lease_expired" vs a normal
// end). A late release() by an expired holder is a no-op: it never touches
// the successor's hold. holdId is a per-lock monotonic integer so two holds of
// the same kind are never confused.
const createGatewayLifecycleLock = ({
  leaseMs = kGatewayLifecycleLeaseMs,
  now = () => Date.now(),
  logger = console,
} = {}) => {
  let active = null; // { kind, holdId, startedAt, released, release }
  // Explicit FIFO queue of pending acquire() waiters. Storing entries in a
  // removable list (instead of a promise chain) lets aborted waiters unlink
  // immediately without retaining closures while a holder is cleanup_blocked.
  const waiters = [];
  let pumpScheduled = false;
  // Monotonic per lock instance; never reused, so a stale holder's id can
  // always be told apart from the successor's in ledger rows.
  let holdSeq = 0;

  const makeHold = (kind, holdLeaseMs = leaseMs, cleanup = null) => {
    let settled = false;
    let expired = false;
    let releasing = false;
    let cleanupTimer = null;
    let resolveReleased;
    const released = new Promise((resolve) => {
      resolveReleased = resolve;
    });
    holdSeq += 1;
    const holdId = holdSeq;
    const startedAt = now();
    const hold = { kind, holdId, startedAt, released, release: null };
    const leaseTimer = setTimeout(() => {
      if (settled) return;
      logger.warn?.(
        `[alphaclaw] gateway lifecycle lease expired for "${kind}" — ${cleanup ? "cancelling and draining writers" : "force-releasing"}`,
      );
      // Flag BEFORE finish() so a holder observing the release settle sees
      // isExpired() already true.
      expired = true;
      try { cleanup?.cancel("lease_expired"); } catch (error) {
        logger.warn?.(`[alphaclaw] lifecycle cancellation failed: ${error.message}`);
      }
      release();
    }, holdLeaseMs);
    leaseTimer.unref?.();
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(leaseTimer);
      clearTimeout(cleanupTimer);
      if (active === hold) active = null;
      resolveReleased();
      schedulePump();
    };
    const release = () => {
      if (settled || releasing) return released;
      releasing = true;
      clearTimeout(leaseTimer);
      if (!cleanup) {
        finish();
        return released;
      }
      hold.phase = "cleanup";
      hold.cleanupStartedAt = now();
      const blocked = (error) => {
        if (settled) return;
        hold.phase = "cleanup_blocked";
        logger.warn?.(`[alphaclaw] lifecycle cleanup_blocked for "${kind}"; confirm and reap the tracked writer before restarting${error ? `: ${error.message}` : ""}`);
      };
      cleanupTimer = setTimeout(blocked, kRepairCleanupAllowanceMs);
      cleanupTimer.unref?.();
      Promise.resolve().then(() => cleanup.wait()).then(finish, blocked);
      return released;
    };
    // The release function doubles as the holder's ownership handle (see the
    // header diagram). Accessors, not a snapshot: a holder reads them after
    // every await.
    hold.cleanup = cleanup;
    hold.release = Object.assign(release, {
      holdId,
      kind,
      startedAt,
      expiresAt: startedAt + holdLeaseMs,
      isValid: () => !settled && !expired && !releasing,
      isExpired: () => expired,
    });
    return hold;
  };

  // Queue/attach semantics for user paths: resolves with a release() fn once
  // the lock is held. Callers MUST release in a finally block. A caller whose
  // operation legitimately outlives the default lease (the boot reconciler's
  // doctor pass) passes its own {leaseMs}; the override bounds only that hold.
  // {onQueued} fires SYNCHRONOUSLY, before this call returns, iff the acquire
  // will actually wait (a holder is active or a turn is pending ahead) — the
  // restart route uses it to surface a "waiting" step only when there is one.
  const createAbortError = (kind) =>
    Object.assign(
      new Error(`Gateway lifecycle wait for "${kind}" was cancelled`),
      { name: "AbortError", code: "lifecycle_lock_aborted", kind },
    );

  const pump = () => {
    if (active) return;
    while (waiters.length > 0) {
      const next = waiters.shift();
      next.detach();
      if (next.settled || next.aborted || next.signal?.aborted) {
        if (!next.settled) {
          next.settled = true;
          next.reject(createAbortError(next.kind));
        }
        continue;
      }
      try {
        const holdRef = makeHold(next.kind, next.leaseMs, next.cleanup);
        active = holdRef;
        next.settled = true;
        next.resolve(holdRef.release);
      } catch (err) {
        next.settled = true;
        next.reject(err);
        continue;
      }
      return;
    }
  };

  const schedulePump = () => {
    if (pumpScheduled || active || waiters.length === 0) return;
    pumpScheduled = true;
    Promise.resolve().then(() => {
      pumpScheduled = false;
      pump();
    });
  };

  const acquire = (kind, { leaseMs: holdLeaseMs, onQueued = null, cleanup = null, signal = null } = {}) => {
    if (signal?.aborted) {
      return Promise.reject(createAbortError(kind));
    }
    if (typeof onQueued === "function" && (active || waiters.length > 0)) {
      try {
        onQueued(getActiveOperation());
      } catch (err) {
        logger.warn?.(
          `[alphaclaw] gateway lifecycle onQueued handler threw: ${err.message}`,
        );
      }
    }
    if (signal?.aborted) {
      return Promise.reject(createAbortError(kind));
    }

    const entry = {
      kind,
      leaseMs: holdLeaseMs,
      cleanup,
      signal,
      aborted: false,
      settled: false,
      resolve: null,
      reject: null,
      detach: () => {},
    };
    const waiter = new Promise((resolve, reject) => {
      entry.resolve = resolve;
      entry.reject = reject;
    });

    const onAbort = () => {
      if (entry.settled) return;
      entry.settled = true;
      entry.aborted = true;
      const idx = waiters.indexOf(entry);
      if (idx !== -1) waiters.splice(idx, 1);
      entry.detach();
      entry.reject(createAbortError(kind));
    };
    entry.detach = () => {
      signal?.removeEventListener?.("abort", onAbort);
    };
    signal?.addEventListener?.("abort", onAbort, { once: true });

    waiters.push(entry);
    if (!active) schedulePump();
    return waiter;
  };

  // Skip semantics for watchdog timer paths.
  const tryAcquire = (kind, { leaseMs: holdLeaseMs, cleanup = null } = {}) => {
    // A queued user acquire (turn pending, holder just released) outranks a
    // background try: skipping here is what "never park a timer path" means.
    if (active || waiters.length > 0) return null;
    const hold = makeHold(kind, holdLeaseMs, cleanup);
    active = hold;
    return hold.release;
  };

  const getActiveOperation = () =>
    active
      ? {
          kind: active.kind, startedAt: active.startedAt, holdId: active.holdId,
          ...(active.phase ? { phase: active.phase, cleanupStartedAt: active.cleanupStartedAt,
            ...active.cleanup?.describe?.() } : {}),
        }
      : null;

  // Object identity prevents an expired/forged handle borrowing a successor's
  // authority, even if it copies the public holdId and isValid properties.
  const owns = (handle) => !!active && active.release === handle && handle.isValid();
  // Shutdown also owns cleanup for repairs started outside the watchdog. Never force-unlock: the same writer/restore barrier drains.
  const cancelActiveCleanup = (reason = "shutdown") => {
    const hold = active;
    if (!hold?.cleanup) return Promise.resolve();
    try { hold.cleanup.cancel(reason); } catch (error) {
      logger.warn?.(`[alphaclaw] lifecycle cancellation failed: ${error.message}`);
    }
    return hold.release();
  };
  return { acquire, tryAcquire, getActiveOperation, owns, cancelActiveCleanup };
};

module.exports = { createGatewayLifecycleLock };
