const { verifyStandardWebhook } = require("./crypto");
const { kDefaultWebhookToleranceSeconds } = require("./constants");
const { PeerMailboxError } = require("./errors");

const kAllowedMailboxWebhookEvents = new Set([
  "mailbox.message.received",
  "mailbox.message.acked",
]);

// Verifies a Standard Webhooks v1.0.0 mailbox wake event and deduplicates by webhook-id.
const createMailboxWebhookVerifier = ({
  secret,
  toleranceSeconds = kDefaultWebhookToleranceSeconds,
  maxSeenIds = 10_000,
  nowSeconds = () => Math.floor(Date.now() / 1000),
} = {}) => {
  const seen = new Map();

  const pruneSeen = () => {
    while (seen.size > maxSeenIds) {
      const oldest = seen.keys().next().value;
      seen.delete(oldest);
    }
  };

  const verify = ({ headers = {}, rawBody }) => {
    const check = verifyStandardWebhook({
      secret,
      headers,
      rawBody,
      toleranceSeconds,
      nowSeconds: typeof nowSeconds === "function" ? nowSeconds() : nowSeconds,
    });
    if (!check.ok) {
      throw new PeerMailboxError("invalid_webhook", `Webhook verification failed: ${check.reason}`, {
        status: 401,
        details: { reason: check.reason },
      });
    }
    const duplicate = seen.has(check.webhookId);
    if (!duplicate) {
      seen.set(check.webhookId, check.webhookTimestamp);
      pruneSeen();
    }
    const bodyText = Buffer.isBuffer(rawBody) ? rawBody.toString("utf8") : String(rawBody ?? "");
    let payload;
    try {
      payload = JSON.parse(bodyText);
    } catch (err) {
      throw new PeerMailboxError("invalid_webhook", "Webhook body is not valid JSON", {
        status: 400,
        cause: err,
      });
    }
    if (!payload || typeof payload !== "object" || !kAllowedMailboxWebhookEvents.has(payload.type)) {
      throw new PeerMailboxError("invalid_webhook", `Unsupported mailbox webhook event type: ${String(payload?.type || "")}`, {
        status: 400,
      });
    }
    return {
      ok: true,
      duplicate,
      webhookId: check.webhookId,
      webhookTimestamp: check.webhookTimestamp,
      event: payload,
    };
  };

  return { verify };
};

module.exports = {
  kAllowedMailboxWebhookEvents,
  createMailboxWebhookVerifier,
};
