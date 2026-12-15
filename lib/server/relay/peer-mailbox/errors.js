class PeerMailboxError extends Error {
  constructor(code, message, { status = null, retryable = false, notAdmitted = false, details = null, cause = null } = {}) {
    super(message || String(code));
    this.name = "PeerMailboxError";
    this.code = String(code || "mailbox_error");
    this.status = status;
    this.retryable = Boolean(retryable);
    this.notAdmitted = Boolean(notAdmitted);
    this.details = details;
    if (cause) this.cause = cause;
  }
}

const kGrantRevocationCodes = new Set([
  "unauthorized",
  "grant_revoked",
  "peer_role_required",
]);

const kRevocationCodes = new Set([
  ...kGrantRevocationCodes,
  "route_revoked",
  "relay_mailbox_route_forbidden",
]);

const isGrantRevocationError = (err) => {
  if (!err) return false;
  if (err.status === 401) return true;
  return kGrantRevocationCodes.has(String(err.code || ""));
};

const isRevocationError = (err) => {
  if (!err) return false;
  if (err.status === 401) return true;
  return kRevocationCodes.has(String(err.code || ""));
};

const isRetryableError = (err) => {
  if (!err) return false;
  if (err.retryable === true) return true;
  if (typeof err.status === "number") {
    return err.status === 408 || err.status === 429 || err.status >= 500;
  }
  const netCode = String(err.code || "");
  return (
    netCode === "ECONNREFUSED" ||
    netCode === "ECONNRESET" ||
    netCode === "ETIMEDOUT" ||
    netCode === "EPIPE" ||
    netCode === "EAI_AGAIN" ||
    netCode === "ERR_SOCKET_CLOSED" ||
    netCode === "network_error" ||
    netCode === "timeout"
  );
};

module.exports = {
  PeerMailboxError,
  isGrantRevocationError,
  isRevocationError,
  isRetryableError,
};
