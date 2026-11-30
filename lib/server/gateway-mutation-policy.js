// Owned gateway mutations (restart and friends): queue → own the lifecycle
// lease → read the policy again → mutate. The restart primitive invokes
// shouldAbort before stop/spawn and while awaiting readiness; those callbacks
// re-read lease ownership after every asynchronous step.

class GatewayMutationBlockedError extends Error {
  constructor(blocker) {
    super(blocker.error);
    this.name = "GatewayMutationBlockedError";
    Object.assign(this, blocker, { blocked: true, restartDeferred: true });
  }
}

const restartDeferredFields = (error) => error instanceof GatewayMutationBlockedError
  ? { configSaved: true, restartDeferred: true, restartRequired: true,
      code: error.code, hint: error.hint }
  : {};

const createGatewayMutationPolicy = ({ lock = null, readRequiredPluginsHold = () => null } = {}) => {
  const read = ({ preLock = false, hold = null } = {}) => {
    // A gateway held for a required plugin (required-plugins-guard.js) starts
    // only once the plugin loads, or a person presses Retry or Run without it.
    const requiredHold = readRequiredPluginsHold();
    if (requiredHold) {
      const { ok, code, error, ...details } = requiredHold;
      return { code, statusCode: 409, error, hint: details.fix, details };
    }
    if (hold && ((typeof hold.isValid === "function" && !hold.isValid()) ||
        (typeof lock?.owns === "function" && !lock.owns(hold)))) {
      return { code: "lease_expired", statusCode: 409,
        error: "This operation no longer owns the gateway lifecycle.",
        hint: "Wait for the current operation to finish, then retry." };
    }
    if (preLock && lock?.getActiveOperation?.()?.kind === "boot") {
      return { code: "booting", statusCode: 409,
        error: "AlphaClaw is still starting the gateway — wait for boot to finish before restarting.",
        hint: "Boot normally finishes within a minute; the card shows Retry if it fails." };
    }
    return null;
  };
  const assert = (options) => {
    const blocker = read(options);
    if (blocker) throw new GatewayMutationBlockedError(blocker);
  };
  const restart = async ({ hold, restartGateway, options = {} }) => {
    let blocker = null;
    assert({ hold });
    try {
      const result = await restartGateway({ ...options, shouldAbort: () => {
        blocker = read({ hold });
        return !!blocker || options.shouldAbort?.() === true;
      } });
      assert({ hold });
      return result;
    } catch (error) {
      // A lease lost BEFORE anything was signalled is a policy refusal (the
      // old gateway is still serving; the ledger books it skipped). A lease
      // lost AFTER the stop ladder sent a signal is a failed restart with
      // stop evidence: the gateway may be down, and the route must record,
      // note and hand it to the watchdog like any other failure (bug #137).
      if (blocker && error?.evidence?.signalled === true) {
        error.lostLease = blocker;
        throw error;
      }
      if (blocker) throw new GatewayMutationBlockedError(blocker);
      throw error;
    }
  };
  return { read, assert, restart };
};

module.exports = { createGatewayMutationPolicy, GatewayMutationBlockedError, restartDeferredFields };
