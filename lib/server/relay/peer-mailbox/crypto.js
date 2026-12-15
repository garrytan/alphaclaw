const crypto = require("crypto");
const fs = require("fs");
const { timingSafeStringEqual } = require("../../utils/timing-safe");
const { writeFileAtomic } = require("../../utils/safe-file");
const {
  kAuthScheme,
  kE2eeVersion,
  kE2eeAlg,
  kE2eeEphDomain,
  kE2eeAadDomain,
  kE2eeCekInfo,
  kE2eeKeybindDomain,
  kE2eeEnvelopeKeys,
  kEmptyBodySha256,
  kNoncePattern,
  kB64Url32Pattern,
  kB64Url64Pattern,
  kB64Url12Pattern,
  kB64UrlPattern,
  kHex64Pattern,
  kPrincipalIdPattern,
  kThreadIdPattern,
  kMessageIdPattern,
  kDefaultWebhookToleranceSeconds,
} = require("./constants");
const { PeerMailboxError } = require("./errors");

const kEd25519Pkcs8Prefix = Buffer.from("302e020100300506032b657004220420", "hex");
const kEd25519SpkiPrefix = Buffer.from("302a300506032b6570032100", "hex");
const kX25519Pkcs8Prefix = Buffer.from("302e020100300506032b656e04220420", "hex");
const kX25519SpkiPrefix = Buffer.from("302a300506032b656e032100", "hex");
const kPrivateFileMode = 0o600;

const sha256Bytes = (data) => {
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(String(data ?? ""), "utf8");
  return crypto.createHash("sha256").update(buf).digest();
};

const sha256Hex = (data) => sha256Bytes(data).toString("hex");

const isAllZeroBuffer = (buf) => {
  let acc = 0;
  for (let i = 0; i < buf.length; i += 1) {
    acc |= buf[i];
  }
  return acc === 0;
};

const canonicalizeAudience = (audience) => {
  if (typeof audience !== "string" || !audience.trim()) {
    throw new PeerMailboxError("invalid_request", "audience must be a non-empty URL origin");
  }
  let parsed;
  try {
    parsed = new URL(audience.trim());
  } catch (err) {
    throw new PeerMailboxError("invalid_request", "audience must be a valid URL", { cause: err });
  }
  if (parsed.origin === "null") {
    throw new PeerMailboxError("invalid_request", "audience must have a concrete HTTP(S) origin");
  }
  return parsed.origin;
};

const ed25519PrivateKeyFromSeed = (seedInput) => {
  const seed = Buffer.isBuffer(seedInput)
    ? seedInput
    : typeof seedInput === "string" && /^[0-9a-fA-F]{64}$/.test(seedInput)
      ? Buffer.from(seedInput, "hex")
      : typeof seedInput === "string" && kB64Url32Pattern.test(seedInput)
        ? Buffer.from(seedInput, "base64url")
        : null;
  if (!seed || seed.length !== 32) {
    throw new PeerMailboxError("invalid_key", "Ed25519 private seed must be 32 bytes");
  }
  return crypto.createPrivateKey({
    key: Buffer.concat([kEd25519Pkcs8Prefix, seed]),
    format: "der",
    type: "pkcs8",
  });
};

const x25519PrivateKeyFromSeed = (seedInput) => {
  const seed = Buffer.isBuffer(seedInput)
    ? seedInput
    : typeof seedInput === "string" && /^[0-9a-fA-F]{64}$/.test(seedInput)
      ? Buffer.from(seedInput, "hex")
      : typeof seedInput === "string" && kB64Url32Pattern.test(seedInput)
        ? Buffer.from(seedInput, "base64url")
        : null;
  if (!seed || seed.length !== 32) {
    throw new PeerMailboxError("invalid_key", "X25519 private seed must be 32 bytes");
  }
  return crypto.createPrivateKey({
    key: Buffer.concat([kX25519Pkcs8Prefix, seed]),
    format: "der",
    type: "pkcs8",
  });
};

const ed25519PublicKeyFromB64Url = (b64url) => {
  if (typeof b64url !== "string" || !kB64Url32Pattern.test(b64url)) {
    throw new PeerMailboxError("invalid_key", "Ed25519 public key must be 43-char unpadded base64url");
  }
  const raw = Buffer.from(b64url, "base64url");
  if (raw.length !== 32 || raw.toString("base64url") !== b64url) {
    throw new PeerMailboxError("invalid_key", "Ed25519 public key must encode exactly 32 raw bytes");
  }
  return crypto.createPublicKey({
    key: Buffer.concat([kEd25519SpkiPrefix, raw]),
    format: "der",
    type: "spki",
  });
};

const x25519PublicKeyFromB64Url = (b64url) => {
  if (typeof b64url !== "string" || !kB64Url32Pattern.test(b64url)) {
    throw new PeerMailboxError("invalid_key", "X25519 public key must be 43-char unpadded base64url");
  }
  const raw = Buffer.from(b64url, "base64url");
  if (raw.length !== 32 || raw.toString("base64url") !== b64url) {
    throw new PeerMailboxError("invalid_key", "X25519 public key must encode exactly 32 raw bytes");
  }
  return crypto.createPublicKey({
    key: Buffer.concat([kX25519SpkiPrefix, raw]),
    format: "der",
    type: "spki",
  });
};

const exportRawPublicKeyB64Url = (keyObject, expectedType) => {
  const pubObj = keyObject.type === "private" ? crypto.createPublicKey(keyObject) : keyObject;
  if (expectedType && pubObj.asymmetricKeyType !== expectedType) {
    throw new PeerMailboxError(
      "invalid_key",
      `Expected ${expectedType} key, got ${String(pubObj.asymmetricKeyType || "unknown")}`,
    );
  }
  const spki = pubObj.export({ format: "der", type: "spki" });
  const raw = spki.subarray(spki.length - 32);
  if (raw.length !== 32) {
    throw new PeerMailboxError("invalid_key", "Unable to extract 32-byte raw public key");
  }
  return raw.toString("base64url");
};

const loadPrivateKeyObject = (input, expectedType) => {
  if (!input) {
    throw new PeerMailboxError("invalid_key", `Missing ${expectedType} private key`);
  }
  if (input instanceof crypto.KeyObject) {
    if (input.type !== "private" || input.asymmetricKeyType !== expectedType) {
      throw new PeerMailboxError("invalid_key", `KeyObject must be a ${expectedType} private key`);
    }
    return input;
  }
  if (Buffer.isBuffer(input)) {
    if (input.length === 32) {
      return expectedType === "ed25519"
        ? ed25519PrivateKeyFromSeed(input)
        : x25519PrivateKeyFromSeed(input);
    }
    const obj = crypto.createPrivateKey(input);
    if (obj.asymmetricKeyType !== expectedType) {
      throw new PeerMailboxError("invalid_key", `Loaded key is not ${expectedType}`);
    }
    return obj;
  }
  if (typeof input === "string") {
    const trimmed = input.trim();
    if (trimmed.includes("-----BEGIN")) {
      const obj = crypto.createPrivateKey(trimmed);
      if (obj.asymmetricKeyType !== expectedType) {
        throw new PeerMailboxError("invalid_key", `PEM key is not ${expectedType}`);
      }
      return obj;
    }
    if (/^[0-9a-fA-F]{64}$/.test(trimmed) || kB64Url32Pattern.test(trimmed)) {
      return expectedType === "ed25519"
        ? ed25519PrivateKeyFromSeed(trimmed)
        : x25519PrivateKeyFromSeed(trimmed);
    }
  }
  throw new PeerMailboxError("invalid_key", `Unsupported ${expectedType} private key format`);
};

const readPrivateKeyFile = (filePath, expectedType, { enforceMode = true, fsModule = fs } = {}) => {
  if (enforceMode && typeof fsModule.statSync === "function") {
    const st = fsModule.statSync(filePath);
    if ((st.mode & 0o077) !== 0) {
      throw new PeerMailboxError(
        "insecure_key_file",
        `Private key file ${filePath} must not be group- or world-accessible (expected 0600)`,
      );
    }
  }
  const pem = fsModule.readFileSync(filePath, "utf8");
  return loadPrivateKeyObject(pem, expectedType);
};

const writePrivateKeyFile = (filePath, pemContent, { fsModule = fs } = {}) => {
  writeFileAtomic(filePath, String(pemContent), { fsModule, mode: kPrivateFileMode });
  return filePath;
};

const generateEd25519Keypair = () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  return {
    privateKeyObject: privateKey,
    publicKeyObject: publicKey,
    privateKeyPem: privateKey.export({ format: "pem", type: "pkcs8" }),
    publicKeyPem: publicKey.export({ format: "pem", type: "spki" }),
    publicKeyB64url: exportRawPublicKeyB64Url(publicKey, "ed25519"),
  };
};

const generateX25519Keypair = () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("x25519");
  return {
    privateKeyObject: privateKey,
    publicKeyObject: publicKey,
    privateKeyPem: privateKey.export({ format: "pem", type: "pkcs8" }),
    publicKeyPem: publicKey.export({ format: "pem", type: "spki" }),
    publicKeyB64url: exportRawPublicKeyB64Url(publicKey, "x25519"),
  };
};

const generateNonce = (bytes = 16) => crypto.randomBytes(bytes).toString("hex");
const generateThreadId = (prefix = "mth_") => `${prefix}${crypto.randomBytes(16).toString("hex")}`;
const generateMessageId = (prefix = "mmsg_") => `${prefix}${crypto.randomBytes(16).toString("hex")}`;

const deriveDeterministicIdempotencyKey = ({ principalId, op, logicalKey }) => {
  if (!principalId || !op || !logicalKey) {
    throw new PeerMailboxError("invalid_request", "principalId, op, and logicalKey are required");
  }
  const digest = sha256Hex(`relay-v2-mailbox-1:idem:\n${principalId}\n${op}\n${logicalKey}`);
  return `idem_${digest.slice(0, 32)}`;
};

// Canonical JSON with recursively sorted keys and no whitespace (Vector 5).
const canonicalJson = (value) => {
  if (value !== null && typeof value === "object" && typeof value.toJSON === "function") {
    return canonicalJson(value.toJSON());
  }
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item === undefined ? "null" : canonicalJson(item))).join(",")}]`;
  }
  const keys = Object.keys(value).sort();
  const entries = [];
  for (const k of keys) {
    const v = value[k];
    if (v === undefined) continue;
    entries.push(`${JSON.stringify(k)}:${canonicalJson(v)}`);
  }
  return `{${entries.join(",")}}`;
};

const normalizeInReplyTo = ({ in_reply_to: inReplyTo, reply_to_message_id: replyToMessageId } = {}) => {
  const hasA = inReplyTo !== undefined && inReplyTo !== null;
  const hasB = replyToMessageId !== undefined && replyToMessageId !== null;
  if (hasA && hasB && String(inReplyTo) !== String(replyToMessageId)) {
    throw new PeerMailboxError(
      "invalid_request",
      "in_reply_to and reply_to_message_id must match when both are supplied",
      { status: 400 },
    );
  }
  return hasA ? String(inReplyTo) : hasB ? String(replyToMessageId) : null;
};

const computeMailboxRequestHash = ({
  op,
  to_principal_id: toPrincipalId,
  thread_id: threadId,
  in_reply_to: inReplyTo,
  reply_to_message_id: replyToMessageId,
  message_id: messageId,
  content_mode: contentMode,
  body,
  metadata = null,
}) => {
  const normalizedReplyTo = normalizeInReplyTo({
    in_reply_to: inReplyTo,
    reply_to_message_id: replyToMessageId,
  });
  const canonicalPayload = {
    op,
    to_principal_id: toPrincipalId,
    thread_id: threadId ?? null,
    in_reply_to: normalizedReplyTo,
    message_id: messageId ?? null,
    content_mode: contentMode,
    body,
    metadata: metadata ?? null,
  };
  return sha256Hex(canonicalJson(canonicalPayload));
};

// gbrain-relay-ed25519-v1 request signing (Vectors 1 & 2).
const buildRequestSigningInput = ({
  audience,
  method,
  pathWithQuery,
  grantId,
  timestamp,
  nonce,
  bodySha256,
}) => {
  const canonicalAud = canonicalizeAudience(audience);
  const upperMethod = String(method || "GET").toUpperCase();
  const pathPart = String(pathWithQuery || "/");
  if (!pathPart.startsWith("/")) {
    throw new PeerMailboxError("invalid_request", "pathWithQuery must start with /");
  }
  const tsStr = String(timestamp);
  if (!/^\d+$/.test(tsStr)) {
    throw new PeerMailboxError("invalid_request", "timestamp must be an integer Unix epoch string");
  }
  if (typeof nonce !== "string" || !kNoncePattern.test(nonce)) {
    throw new PeerMailboxError("invalid_request", "nonce must match ^[0-9a-f]{16,64}$");
  }
  if (typeof bodySha256 !== "string" || !kHex64Pattern.test(bodySha256)) {
    throw new PeerMailboxError("invalid_request", "bodySha256 must be 64 lowercase hex chars");
  }
  return [
    kAuthScheme,
    canonicalAud,
    upperMethod,
    pathPart,
    String(grantId || ""),
    tsStr,
    nonce,
    bodySha256,
  ].join("\n");
};

const signEd25519RequestHeaders = ({
  grantId,
  audience,
  method,
  pathWithQuery,
  rawBody = null,
  privateKey,
  timestamp = Math.floor(Date.now() / 1000),
  nonce = generateNonce(16),
}) => {
  if (!grantId || typeof grantId !== "string") {
    throw new PeerMailboxError("invalid_request", "grantId is required for Ed25519 signing");
  }
  const keyObj = loadPrivateKeyObject(privateKey, "ed25519");
  const canonicalAud = canonicalizeAudience(audience);
  const bodyBuf =
    rawBody === null || rawBody === undefined || rawBody === ""
      ? Buffer.alloc(0)
      : Buffer.isBuffer(rawBody)
        ? rawBody
        : Buffer.from(String(rawBody), "utf8");
  const bodySha256 = bodyBuf.length === 0 ? kEmptyBodySha256 : sha256Hex(bodyBuf);
  const tsStr = String(Math.floor(Number(timestamp)));
  const signingInput = buildRequestSigningInput({
    audience: canonicalAud,
    method,
    pathWithQuery,
    grantId,
    timestamp: tsStr,
    nonce,
    bodySha256,
  });
  const sig = crypto.sign(null, Buffer.from(signingInput, "utf8"), keyObj).toString("base64url");
  return {
    "x-gbrain-grant-id": grantId,
    "x-gbrain-audience": canonicalAud,
    "x-gbrain-timestamp": tsStr,
    "x-gbrain-nonce": nonce,
    "x-gbrain-body-sha256": bodySha256,
    "x-gbrain-signature": sig,
  };
};

const verifyEd25519RequestHeaders = ({
  headers = {},
  method,
  pathWithQuery,
  rawBody = null,
  expectedAudience,
  publicKeyB64url,
  nowSeconds = Math.floor(Date.now() / 1000),
  clockSkewSeconds = 300,
}) => {
  const lower = Object.fromEntries(
    Object.entries(headers).map(([k, v]) => [k.toLowerCase(), Array.isArray(v) ? v[0] : v]),
  );
  const grantId = String(lower["x-gbrain-grant-id"] || "");
  const audience = String(lower["x-gbrain-audience"] || "");
  const timestamp = String(lower["x-gbrain-timestamp"] || "");
  const nonce = String(lower["x-gbrain-nonce"] || "");
  const presentedBodyDigest = String(lower["x-gbrain-body-sha256"] || "");
  const presentedSig = String(lower["x-gbrain-signature"] || "");

  if (
    !grantId ||
    !audience ||
    !/^\d+$/.test(timestamp) ||
    !kNoncePattern.test(nonce) ||
    !kHex64Pattern.test(presentedBodyDigest) ||
    !kB64Url64Pattern.test(presentedSig)
  ) {
    return { ok: false, reason: "malformed_headers" };
  }
  let canonicalAud;
  try {
    canonicalAud = canonicalizeAudience(audience);
  } catch {
    return { ok: false, reason: "invalid_audience" };
  }
  if (!expectedAudience || typeof expectedAudience !== "string") {
    return { ok: false, reason: "missing_expected_audience" };
  }
  let expectedCanonical;
  try {
    expectedCanonical = canonicalizeAudience(expectedAudience);
  } catch {
    return { ok: false, reason: "invalid_expected_audience" };
  }
  if (canonicalAud !== expectedCanonical) {
    return { ok: false, reason: "audience_mismatch" };
  }
  if (clockSkewSeconds !== null && Math.abs(nowSeconds - Number(timestamp)) > clockSkewSeconds) {
    return { ok: false, reason: "clock_skew" };
  }
  const bodyBuf =
    rawBody === null || rawBody === undefined || rawBody === ""
      ? Buffer.alloc(0)
      : Buffer.isBuffer(rawBody)
        ? rawBody
        : Buffer.from(String(rawBody), "utf8");
  const expectedBodyDigest = bodyBuf.length === 0 ? kEmptyBodySha256 : sha256Hex(bodyBuf);
  if (!timingSafeStringEqual(presentedBodyDigest, expectedBodyDigest)) {
    return { ok: false, reason: "body_sha256_mismatch" };
  }
  const signingInput = buildRequestSigningInput({
    audience: canonicalAud,
    method,
    pathWithQuery,
    grantId,
    timestamp,
    nonce,
    bodySha256: presentedBodyDigest,
  });
  let valid = false;
  try {
    const pubObj = ed25519PublicKeyFromB64Url(publicKeyB64url);
    valid = crypto.verify(
      null,
      Buffer.from(signingInput, "utf8"),
      pubObj,
      Buffer.from(presentedSig, "base64url"),
    );
  } catch {
    valid = false;
  }
  if (!valid) return { ok: false, reason: "invalid_signature" };
  return { ok: true, grantId, audience: canonicalAud, timestamp: Number(timestamp), nonce };
};

// e2ee_v1 (x25519-hkdf-sha256-aes256gcm) — Vector 3.
const buildE2eeEphemeralSigInput = ({
  threadId,
  messageId,
  fromPrincipalId,
  toPrincipalId,
  senderEd25519Pubkey,
  recipientX25519Pubkey,
  ephemeralX25519Pubkey,
}) =>
  [
    kE2eeEphDomain,
    threadId,
    messageId,
    fromPrincipalId,
    toPrincipalId,
    senderEd25519Pubkey,
    recipientX25519Pubkey,
    ephemeralX25519Pubkey,
  ].join("\n");

const buildE2eeAadBytes = ({
  threadId,
  messageId,
  fromPrincipalId,
  toPrincipalId,
  senderEd25519Pubkey,
  recipientX25519Pubkey,
  ephemeralX25519Pubkey,
}) =>
  Buffer.from(
    [
      kE2eeAadDomain,
      threadId,
      messageId,
      fromPrincipalId,
      toPrincipalId,
      senderEd25519Pubkey,
      recipientX25519Pubkey,
      ephemeralX25519Pubkey,
    ].join("\n"),
    "utf8",
  );

const validateRoutingContext = ({ threadId, messageId, fromPrincipalId, toPrincipalId }) => {
  if (typeof threadId !== "string" || !kThreadIdPattern.test(threadId)) {
    throw new PeerMailboxError("relay_mailbox_e2ee_invalid", "Valid threadId is required for e2ee_v1");
  }
  if (typeof messageId !== "string" || !kMessageIdPattern.test(messageId)) {
    throw new PeerMailboxError("relay_mailbox_e2ee_invalid", "Valid messageId is required for e2ee_v1");
  }
  if (typeof fromPrincipalId !== "string" || !kPrincipalIdPattern.test(fromPrincipalId)) {
    throw new PeerMailboxError("relay_mailbox_e2ee_invalid", "Valid fromPrincipalId is required for e2ee_v1");
  }
  if (typeof toPrincipalId !== "string" || !kPrincipalIdPattern.test(toPrincipalId)) {
    throw new PeerMailboxError("relay_mailbox_e2ee_invalid", "Valid toPrincipalId is required for e2ee_v1");
  }
};

const validateE2eeV1EnvelopeShape = (envelope) => {
  if (!envelope || typeof envelope !== "object" || Array.isArray(envelope)) {
    throw new PeerMailboxError("relay_mailbox_e2ee_invalid", "e2ee_v1 body must be a plain JSON object");
  }
  const keys = Object.keys(envelope).sort();
  if (keys.length !== kE2eeEnvelopeKeys.length) {
    throw new PeerMailboxError("relay_mailbox_e2ee_invalid", "e2ee_v1 envelope has unexpected key count");
  }
  for (let i = 0; i < kE2eeEnvelopeKeys.length; i += 1) {
    if (keys[i] !== kE2eeEnvelopeKeys[i]) {
      throw new PeerMailboxError(
        "relay_mailbox_e2ee_invalid",
        `e2ee_v1 envelope key mismatch at ${kE2eeEnvelopeKeys[i]}`,
      );
    }
  }
  if (envelope.version !== kE2eeVersion) {
    throw new PeerMailboxError("relay_mailbox_e2ee_invalid", "e2ee_v1 envelope version mismatch");
  }
  if (envelope.alg !== kE2eeAlg) {
    throw new PeerMailboxError("relay_mailbox_e2ee_invalid", "e2ee_v1 envelope algorithm mismatch");
  }
  if (!kB64Url32Pattern.test(String(envelope.sender_ed25519_pubkey || ""))) {
    throw new PeerMailboxError("relay_mailbox_e2ee_invalid", "Invalid sender_ed25519_pubkey format");
  }
  if (!kB64Url32Pattern.test(String(envelope.recipient_x25519_pubkey || ""))) {
    throw new PeerMailboxError("relay_mailbox_e2ee_invalid", "Invalid recipient_x25519_pubkey format");
  }
  if (!kB64Url32Pattern.test(String(envelope.ephemeral_x25519_pubkey || ""))) {
    throw new PeerMailboxError("relay_mailbox_e2ee_invalid", "Invalid ephemeral_x25519_pubkey format");
  }
  if (!kB64Url64Pattern.test(String(envelope.ephemeral_sig_ed25519 || ""))) {
    throw new PeerMailboxError("relay_mailbox_e2ee_invalid", "Invalid ephemeral_sig_ed25519 format");
  }
  if (!kB64Url12Pattern.test(String(envelope.nonce || ""))) {
    throw new PeerMailboxError("relay_mailbox_e2ee_invalid", "Invalid nonce format");
  }
  if (typeof envelope.ciphertext !== "string" || !envelope.ciphertext || !kB64UrlPattern.test(envelope.ciphertext)) {
    throw new PeerMailboxError("relay_mailbox_e2ee_invalid", "Invalid ciphertext format");
  }
  if (!kHex64Pattern.test(String(envelope.aad_sha256 || ""))) {
    throw new PeerMailboxError("relay_mailbox_e2ee_invalid", "Invalid aad_sha256 format");
  }
  const nonceBytes = Buffer.from(envelope.nonce, "base64url");
  if (nonceBytes.length !== 12 || nonceBytes.toString("base64url") !== envelope.nonce) {
    throw new PeerMailboxError("relay_mailbox_e2ee_invalid", "nonce must encode exactly 12 raw bytes");
  }
  const ctAndTag = Buffer.from(envelope.ciphertext, "base64url");
  if (ctAndTag.length < 16 || ctAndTag.toString("base64url") !== envelope.ciphertext) {
    throw new PeerMailboxError("relay_mailbox_e2ee_invalid", "ciphertext must be canonical base64url >= 16 bytes");
  }
  return { nonceBytes, ctAndTag };
};

const encryptE2eeV1 = ({
  plaintext,
  threadId,
  messageId,
  fromPrincipalId,
  toPrincipalId,
  senderEd25519PrivateKey,
  recipientX25519Pubkey,
  ephemeralX25519PrivateKey = null,
  nonce = null,
}) => {
  validateRoutingContext({ threadId, messageId, fromPrincipalId, toPrincipalId });
  const senderPrivObj = loadPrivateKeyObject(senderEd25519PrivateKey, "ed25519");
  const senderEd25519Pubkey = exportRawPublicKeyB64Url(senderPrivObj, "ed25519");
  const recipientPubObj = x25519PublicKeyFromB64Url(recipientX25519Pubkey);

  const ephPrivObj = ephemeralX25519PrivateKey
    ? loadPrivateKeyObject(ephemeralX25519PrivateKey, "x25519")
    : crypto.generateKeyPairSync("x25519").privateKey;
  const ephemeralX25519Pubkey = exportRawPublicKeyB64Url(ephPrivObj, "x25519");

  const ephSigInput = buildE2eeEphemeralSigInput({
    threadId,
    messageId,
    fromPrincipalId,
    toPrincipalId,
    senderEd25519Pubkey,
    recipientX25519Pubkey,
    ephemeralX25519Pubkey,
  });
  const ephemeralSig = crypto
    .sign(null, Buffer.from(ephSigInput, "utf8"), senderPrivObj)
    .toString("base64url");

  const aadBytes = buildE2eeAadBytes({
    threadId,
    messageId,
    fromPrincipalId,
    toPrincipalId,
    senderEd25519Pubkey,
    recipientX25519Pubkey,
    ephemeralX25519Pubkey,
  });
  const aadDigestBytes = sha256Bytes(aadBytes);
  const aadDigestHex = aadDigestBytes.toString("hex");

  const shared = crypto.diffieHellman({ privateKey: ephPrivObj, publicKey: recipientPubObj });
  if (shared.length !== 32 || isAllZeroBuffer(shared)) {
    throw new PeerMailboxError("relay_mailbox_e2ee_invalid", "Rejected weak/all-zero X25519 shared value");
  }

  const cek = Buffer.from(
    crypto.hkdfSync("sha256", shared, aadDigestBytes, Buffer.from(kE2eeCekInfo, "utf8"), 32),
  );

  let nonceBytes;
  if (nonce === null || nonce === undefined) {
    nonceBytes = crypto.randomBytes(12);
  } else if (Buffer.isBuffer(nonce)) {
    nonceBytes = nonce;
  } else if (typeof nonce === "string" && /^[0-9a-fA-F]{24}$/.test(nonce)) {
    nonceBytes = Buffer.from(nonce, "hex");
  } else if (typeof nonce === "string" && kB64Url12Pattern.test(nonce)) {
    nonceBytes = Buffer.from(nonce, "base64url");
  } else {
    throw new PeerMailboxError("relay_mailbox_e2ee_invalid", "nonce must be 12 bytes");
  }
  if (nonceBytes.length !== 12) {
    throw new PeerMailboxError("relay_mailbox_e2ee_invalid", "nonce must be exactly 12 bytes");
  }

  const plaintextBytes = Buffer.isBuffer(plaintext)
    ? plaintext
    : typeof plaintext === "string"
      ? Buffer.from(plaintext, "utf8")
      : Buffer.from(JSON.stringify(plaintext), "utf8");

  const cipher = crypto.createCipheriv("aes-256-gcm", cek, nonceBytes);
  cipher.setAAD(aadBytes);
  const ct = Buffer.concat([cipher.update(plaintextBytes), cipher.final()]);
  const tag = cipher.getAuthTag();
  const ciphertext = Buffer.concat([ct, tag]).toString("base64url");

  return {
    version: kE2eeVersion,
    alg: kE2eeAlg,
    sender_ed25519_pubkey: senderEd25519Pubkey,
    recipient_x25519_pubkey: recipientX25519Pubkey,
    ephemeral_x25519_pubkey: ephemeralX25519Pubkey,
    ephemeral_sig_ed25519: ephemeralSig,
    nonce: nonceBytes.toString("base64url"),
    ciphertext,
    aad_sha256: aadDigestHex,
  };
};

// Ingress check without decrypting (used by servers or pre-flight validation).
const verifyE2eeV1EnvelopeIngress = ({
  envelope,
  threadId,
  messageId,
  fromPrincipalId,
  toPrincipalId,
  expectedSenderEd25519Pubkey = null,
}) => {
  validateRoutingContext({ threadId, messageId, fromPrincipalId, toPrincipalId });
  const parsed = validateE2eeV1EnvelopeShape(envelope);

  if (expectedSenderEd25519Pubkey) {
    if (!timingSafeStringEqual(envelope.sender_ed25519_pubkey, expectedSenderEd25519Pubkey)) {
      throw new PeerMailboxError(
        "relay_mailbox_e2ee_invalid",
        "Envelope sender_ed25519_pubkey does not match pinned sender identity",
      );
    }
  }

  const aadBytes = buildE2eeAadBytes({
    threadId,
    messageId,
    fromPrincipalId,
    toPrincipalId,
    senderEd25519Pubkey: envelope.sender_ed25519_pubkey,
    recipientX25519Pubkey: envelope.recipient_x25519_pubkey,
    ephemeralX25519Pubkey: envelope.ephemeral_x25519_pubkey,
  });
  const aadDigestBytes = sha256Bytes(aadBytes);
  const expectedAadDigest = aadDigestBytes.toString("hex");
  if (!timingSafeStringEqual(envelope.aad_sha256, expectedAadDigest)) {
    throw new PeerMailboxError("relay_mailbox_e2ee_invalid", "Envelope aad_sha256 mismatch");
  }

  const ephSigInput = buildE2eeEphemeralSigInput({
    threadId,
    messageId,
    fromPrincipalId,
    toPrincipalId,
    senderEd25519Pubkey: envelope.sender_ed25519_pubkey,
    recipientX25519Pubkey: envelope.recipient_x25519_pubkey,
    ephemeralX25519Pubkey: envelope.ephemeral_x25519_pubkey,
  });
  const senderPubObj = ed25519PublicKeyFromB64Url(envelope.sender_ed25519_pubkey);
  const sigBytes = Buffer.from(envelope.ephemeral_sig_ed25519, "base64url");
  if (sigBytes.length !== 64) {
    throw new PeerMailboxError("relay_mailbox_e2ee_invalid", "Invalid Ed25519 ephemeral signature length");
  }
  const verified = crypto.verify(null, Buffer.from(ephSigInput, "utf8"), senderPubObj, sigBytes);
  if (!verified) {
    throw new PeerMailboxError("relay_mailbox_e2ee_invalid", "Invalid Ed25519 ephemeral signature");
  }

  return { aadBytes, aadDigestBytes, ...parsed };
};

const decryptE2eeV1 = ({
  envelope,
  threadId,
  messageId,
  fromPrincipalId,
  toPrincipalId,
  expectedSenderEd25519Pubkey,
  recipientX25519PrivateKey,
  parseJson = true,
}) => {
  if (!expectedSenderEd25519Pubkey) {
    throw new PeerMailboxError(
      "e2ee_sender_unpinned",
      "Recipient MUST verify sender_ed25519_pubkey against a locally pinned Ed25519 key",
    );
  }
  const recipientPrivObj = loadPrivateKeyObject(recipientX25519PrivateKey, "x25519");
  const ownX25519Pub = exportRawPublicKeyB64Url(recipientPrivObj, "x25519");

  const { aadBytes, aadDigestBytes, nonceBytes, ctAndTag } = verifyE2eeV1EnvelopeIngress({
    envelope,
    threadId,
    messageId,
    fromPrincipalId,
    toPrincipalId,
    expectedSenderEd25519Pubkey,
  });

  if (!timingSafeStringEqual(envelope.recipient_x25519_pubkey, ownX25519Pub)) {
    throw new PeerMailboxError(
      "e2ee_recipient_mismatch",
      "Envelope recipient_x25519_pubkey does not match this recipient's static X25519 key",
    );
  }

  const ephPubObj = x25519PublicKeyFromB64Url(envelope.ephemeral_x25519_pubkey);
  const shared = crypto.diffieHellman({ privateKey: recipientPrivObj, publicKey: ephPubObj });
  if (shared.length !== 32 || isAllZeroBuffer(shared)) {
    throw new PeerMailboxError("relay_mailbox_e2ee_invalid", "Rejected weak/all-zero X25519 shared value");
  }

  const cek = Buffer.from(
    crypto.hkdfSync("sha256", shared, aadDigestBytes, Buffer.from(kE2eeCekInfo, "utf8"), 32),
  );

  const ct = ctAndTag.subarray(0, ctAndTag.length - 16);
  const tag = ctAndTag.subarray(ctAndTag.length - 16);

  let plaintextBuf;
  try {
    const decipher = crypto.createDecipheriv("aes-256-gcm", cek, nonceBytes);
    decipher.setAAD(aadBytes);
    decipher.setAuthTag(tag);
    plaintextBuf = Buffer.concat([decipher.update(ct), decipher.final()]);
  } catch (err) {
    throw new PeerMailboxError("e2ee_decrypt_failed", "AES-256-GCM authentication or decryption failed", {
      cause: err,
    });
  }

  const plaintextUtf8 = plaintextBuf.toString("utf8");
  if (!parseJson) return plaintextUtf8;
  try {
    return JSON.parse(plaintextUtf8);
  } catch (err) {
    throw new PeerMailboxError("e2ee_decrypt_failed", "Decrypted e2ee_v1 payload is not valid JSON", {
      cause: err,
    });
  }
};

// Signed static X25519 key binding statement (Section 4.7).
const buildX25519KeyBindingInput = ({ principalId, x25519Pubkey }) => {
  if (typeof principalId !== "string" || !kPrincipalIdPattern.test(principalId)) {
    throw new PeerMailboxError("invalid_request", "Valid principalId is required");
  }
  if (typeof x25519Pubkey !== "string" || !kB64Url32Pattern.test(x25519Pubkey)) {
    throw new PeerMailboxError("invalid_key", "Valid 43-char base64url x25519Pubkey is required");
  }
  return [kE2eeKeybindDomain, principalId, x25519Pubkey].join("\n");
};

const signX25519KeyBinding = ({ principalId, x25519Pubkey, ed25519PrivateKey }) => {
  const privObj = loadPrivateKeyObject(ed25519PrivateKey, "ed25519");
  const input = buildX25519KeyBindingInput({ principalId, x25519Pubkey });
  const sig = crypto.sign(null, Buffer.from(input, "utf8"), privObj).toString("base64url");
  return {
    principal_id: principalId,
    ed25519_pubkey: exportRawPublicKeyB64Url(privObj, "ed25519"),
    x25519_pubkey: x25519Pubkey,
    signature_ed25519: sig,
  };
};

const verifyX25519KeyBinding = ({ principalId, x25519Pubkey, ed25519Pubkey, signatureEd25519 }) => {
  if (!kB64Url64Pattern.test(String(signatureEd25519 || ""))) return false;
  try {
    const input = buildX25519KeyBindingInput({ principalId, x25519Pubkey });
    const pubObj = ed25519PublicKeyFromB64Url(ed25519Pubkey);
    return crypto.verify(
      null,
      Buffer.from(input, "utf8"),
      pubObj,
      Buffer.from(signatureEd25519, "base64url"),
    );
  } catch {
    return false;
  }
};

// Standard Webhooks v1.0.0 signing & verification (Vector 4).
const decodeWebhookKey = (whsec) => {
  if (typeof whsec !== "string" || !whsec.startsWith("whsec_")) {
    throw new PeerMailboxError("invalid_webhook_key", "Standard Webhooks secret must start with whsec_");
  }
  const raw = Buffer.from(whsec.slice(6), "base64");
  if (raw.length === 0) {
    throw new PeerMailboxError("invalid_webhook_key", "Standard Webhooks secret decoded empty");
  }
  return raw;
};

const signStandardWebhook = ({ secret, webhookId, webhookTimestamp, rawBody }) => {
  const keyBytes = decodeWebhookKey(secret);
  const tsStr = String(webhookTimestamp);
  const bodyStr = Buffer.isBuffer(rawBody) ? rawBody.toString("utf8") : String(rawBody ?? "");
  const payload = `${webhookId}.${tsStr}.${bodyStr}`;
  const mac = crypto.createHmac("sha256", keyBytes).update(payload, "utf8").digest("base64");
  return `v1,${mac}`;
};

const verifyStandardWebhook = ({
  secret,
  headers = {},
  rawBody,
  toleranceSeconds = kDefaultWebhookToleranceSeconds,
  nowSeconds = Math.floor(Date.now() / 1000),
}) => {
  const lower = Object.fromEntries(
    Object.entries(headers).map(([k, v]) => [k.toLowerCase(), Array.isArray(v) ? v[0] : v]),
  );
  const webhookId = String(lower["webhook-id"] || "");
  const webhookTimestamp = String(lower["webhook-timestamp"] || "");
  const signatureHeader = String(lower["webhook-signature"] || "");

  if (!webhookId || !/^\d+$/.test(webhookTimestamp) || !signatureHeader) {
    return { ok: false, reason: "missing_headers" };
  }
  if (toleranceSeconds !== null && Math.abs(nowSeconds - Number(webhookTimestamp)) > toleranceSeconds) {
    return { ok: false, reason: "timestamp_out_of_range" };
  }
  let expectedV1;
  try {
    expectedV1 = signStandardWebhook({
      secret,
      webhookId,
      webhookTimestamp,
      rawBody,
    });
  } catch {
    return { ok: false, reason: "invalid_secret" };
  }
  const candidates = signatureHeader.trim().split(/\s+/).filter(Boolean);
  let matched = false;
  for (const candidate of candidates) {
    if (!candidate.startsWith("v1,")) continue;
    if (timingSafeStringEqual(candidate, expectedV1)) {
      matched = true;
      break;
    }
  }
  if (!matched) {
    return { ok: false, reason: "signature_mismatch" };
  }
  return { ok: true, webhookId, webhookTimestamp: Number(webhookTimestamp) };
};

module.exports = {
  sha256Bytes,
  sha256Hex,
  canonicalizeAudience,
  ed25519PrivateKeyFromSeed,
  x25519PrivateKeyFromSeed,
  ed25519PublicKeyFromB64Url,
  x25519PublicKeyFromB64Url,
  exportRawPublicKeyB64Url,
  loadPrivateKeyObject,
  readPrivateKeyFile,
  writePrivateKeyFile,
  generateEd25519Keypair,
  generateX25519Keypair,
  generateNonce,
  generateThreadId,
  generateMessageId,
  deriveDeterministicIdempotencyKey,
  canonicalJson,
  normalizeInReplyTo,
  computeMailboxRequestHash,
  buildRequestSigningInput,
  signEd25519RequestHeaders,
  verifyEd25519RequestHeaders,
  buildE2eeEphemeralSigInput,
  buildE2eeAadBytes,
  validateE2eeV1EnvelopeShape,
  encryptE2eeV1,
  verifyE2eeV1EnvelopeIngress,
  decryptE2eeV1,
  buildX25519KeyBindingInput,
  signX25519KeyBinding,
  verifyX25519KeyBinding,
  signStandardWebhook,
  verifyStandardWebhook,
};
