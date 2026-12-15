// Frozen wire constants for GBrain Agent Relay v2 Peer Mailbox (relay-v2-mailbox-1).
const kProtocolVersion = "relay-v2-mailbox-1";
const kAuthScheme = "gbrain-relay-ed25519-v1";
const kE2eeVersion = "e2ee_v1";
const kE2eeAlg = "x25519-hkdf-sha256-aes256gcm";
const kE2eeEphDomain = "gbrain-relay-mailbox-e2ee-v1-eph";
const kE2eeAadDomain = "gbrain-relay-mailbox-e2ee-v1-aad";
const kE2eeCekInfo = "gbrain-relay-mailbox-e2ee-v1-cek";
const kE2eeKeybindDomain = "gbrain-relay-mailbox-e2ee-v1-keybind";

const kEmptyBodySha256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

const kPeerScopes = Object.freeze([
  "mailbox:send",
  "mailbox:reply",
  "mailbox:poll",
  "mailbox:ack",
  "mailbox:status",
]);

const kContentModes = Object.freeze(["plaintext", "e2ee_v1"]);

const kE2eeEnvelopeKeys = Object.freeze([
  "aad_sha256",
  "alg",
  "ciphertext",
  "ephemeral_sig_ed25519",
  "ephemeral_x25519_pubkey",
  "nonce",
  "recipient_x25519_pubkey",
  "sender_ed25519_pubkey",
  "version",
]);

const kMaxBodyBytes = 262_144;
const kMaxPlaintextBodyBytes = 196_608;
const kMaxMetadataBytes = 1024;
const kMaxMetadataKeys = 8;

const kDefaultLimit = 20;
const kMinLimit = 1;
const kMaxLimit = 100;

const kDefaultLeaseMs = 30_000;
const kMinLeaseMs = 1_000;
const kMaxLeaseMs = 300_000;

const kMinWaitMs = 0;
const kMaxWaitMs = 25_000;

const kMinTtlSeconds = 60;
const kMaxTtlSeconds = 2_592_000;
const kDefaultTtlSeconds = 604_800;

const kClockSkewSeconds = 300;
const kDefaultRequestTimeoutMs = 15_000;
const kDefaultWebhookToleranceSeconds = 300;

const kPrincipalIdPattern = /^[A-Za-z0-9._:@/-]{1,128}$/;
const kThreadIdPattern = /^[A-Za-z0-9._:-]{1,128}$/;
const kMessageIdPattern = /^[A-Za-z0-9._:-]{8,128}$/;
const kLeaseIdPattern = /^ml_[0-9a-f]{32}$/;
const kNoncePattern = /^[0-9a-f]{16,64}$/;
const kB64Url32Pattern = /^[A-Za-z0-9_-]{43}$/;
const kB64Url64Pattern = /^[A-Za-z0-9_-]{86}$/;
const kB64Url12Pattern = /^[A-Za-z0-9_-]{16}$/;
const kB64UrlPattern = /^[A-Za-z0-9_-]+$/;
const kHex64Pattern = /^[0-9a-f]{64}$/;
const kControlCharPattern = /[\x00-\x1f\x7f]/;
const kValidLastEventIdPattern = /^[\x21-\x7e]{1,128}$/;

const kEndpoints = Object.freeze({
  send: "/relay/v2/mailbox/send",
  reply: "/relay/v2/mailbox/reply",
  poll: "/relay/v2/mailbox/poll",
  ack: "/relay/v2/mailbox/ack",
  status: "/relay/v2/mailbox/status",
  events: "/relay/v2/mailbox/events",
});

module.exports = {
  kProtocolVersion,
  kAuthScheme,
  kE2eeVersion,
  kE2eeAlg,
  kE2eeEphDomain,
  kE2eeAadDomain,
  kE2eeCekInfo,
  kE2eeKeybindDomain,
  kEmptyBodySha256,
  kPeerScopes,
  kContentModes,
  kE2eeEnvelopeKeys,
  kMaxBodyBytes,
  kMaxPlaintextBodyBytes,
  kMaxMetadataBytes,
  kMaxMetadataKeys,
  kDefaultLimit,
  kMinLimit,
  kMaxLimit,
  kDefaultLeaseMs,
  kMinLeaseMs,
  kMaxLeaseMs,
  kMinWaitMs,
  kMaxWaitMs,
  kMinTtlSeconds,
  kMaxTtlSeconds,
  kDefaultTtlSeconds,
  kClockSkewSeconds,
  kDefaultRequestTimeoutMs,
  kDefaultWebhookToleranceSeconds,
  kPrincipalIdPattern,
  kThreadIdPattern,
  kMessageIdPattern,
  kLeaseIdPattern,
  kNoncePattern,
  kB64Url32Pattern,
  kB64Url64Pattern,
  kB64Url12Pattern,
  kB64UrlPattern,
  kHex64Pattern,
  kControlCharPattern,
  kValidLastEventIdPattern,
  kEndpoints,
};
