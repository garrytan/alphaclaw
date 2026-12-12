// DELETE /api/channels/accounts answers `ok: true` for the delete itself and
// rides ADDITIVE outcome flags beside it (lib/server/agents/channels.js
// `pairingRowsOutcomeFields`): the account is gone from openclaw.json/.env,
// but its pairing rows — the allow entries that authorize the paired users —
// may still be in the state DB, and the gateway restart may have failed.
// Both delete callers (the Channels tab and the agent bindings section) read
// the result through this ONE helper so a flagged delete is never toasted as
// a clean "Channel deleted" (AGENTS.md: "a failed pairing-row clear after a
// channel delete is reported, never a clean delete").
export const kChannelDeletedMessage = "Channel deleted";
export const kChannelDeleteRestartFailedSentence =
  "The gateway restart also failed — restart it to apply the change.";

// The delete already removed the account from config, so "re-run the delete"
// would 404: the honest remedies are re-adding the account and deleting it
// again (which clears the rows on the way out) or clearing the rows by hand.
export const buildChannelDeletePairingRowsFailedMessage = (reason) =>
  `Channel deleted, but its paired users are STILL authorized — could not clear its pairing rows (${
    String(reason || "").trim() || "unknown error"
  }). Re-add the account and delete it again, or clear the rows by hand.`;

export const buildChannelDeleteEnvCleanupFailedMessage = (reason) =>
  `Channel deleted, but removing its .env token failed (${
    String(reason || "").trim() || "unknown error"
  }). Remove the stale token from .env manually.`;

// `{ message, level, restartRequired }` for the toast + restart banner.
// Partial cleanup failures (pairing rows or .env token) raise the level to
// error; a failed restart is appended, never silently dropped, and always
// raises the restart banner.
export const describeChannelDeleteOutcome = (result = null) => {
  const flags = result && typeof result === "object" ? result : {};
  const restartRequired = flags.gatewayRestartFailed === true;
  const pairingFailed = flags.pairingRowsCleanupFailed === true;
  const envFailed = flags.envCleanupFailed === true;
  let message = kChannelDeletedMessage;
  let level = "success";
  if (pairingFailed && envFailed) {
    const pairingMsg = buildChannelDeletePairingRowsFailedMessage(flags.pairingRowsCleanupError);
    const envReason = String(flags.envCleanupError || "").trim() || "unknown error";
    message = `${pairingMsg} Removing its .env token also failed (${envReason}) — remove the stale token from .env manually.`;
    level = "error";
  } else if (pairingFailed) {
    message = buildChannelDeletePairingRowsFailedMessage(flags.pairingRowsCleanupError);
    level = "error";
  } else if (envFailed) {
    message = buildChannelDeleteEnvCleanupFailedMessage(flags.envCleanupError);
    level = "error";
  }
  if (restartRequired) {
    message = `${message.replace(/\.$/, "")}. ${kChannelDeleteRestartFailedSentence}`;
    if (level === "success") level = "warning";
  }
  return { message, level, restartRequired };
};
