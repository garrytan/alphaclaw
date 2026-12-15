const http = require("http");
const https = require("https");
const { performance } = require("perf_hooks");
const {
  kEndpoints,
  kMaxBodyBytes,
  kDefaultRequestTimeoutMs,
  kDefaultLimit,
  kMinLimit,
  kMaxLimit,
  kDefaultLeaseMs,
  kMinLeaseMs,
  kMaxLeaseMs,
  kMinWaitMs,
  kMaxWaitMs,
  kPrincipalIdPattern,
  kThreadIdPattern,
  kMessageIdPattern,
  kControlCharPattern,
  kMaxMetadataKeys,
  kMaxMetadataBytes,
} = require("./constants");
const {
  canonicalizeAudience,
  canonicalJson,
  sha256Hex,
  loadPrivateKeyObject,
  exportRawPublicKeyB64Url,
  signEd25519RequestHeaders,
  encryptE2eeV1,
  decryptE2eeV1,
  verifyX25519KeyBinding,
  computeMailboxRequestHash,
  normalizeInReplyTo,
  deriveDeterministicIdempotencyKey,
  generateThreadId,
  generateMessageId,
} = require("./crypto");
const { openMailboxEventsStream } = require("./sse");
const { timingSafeStringEqual } = require("../../utils/timing-safe");
const { PeerMailboxError, isRecoverableOutboundError } = require("./errors");

const kValidContentModes = new Set(["plaintext", "e2ee_v1"]);
const kDefaultMaxResponseBytes = 4 * 1024 * 1024;

const clampInt = (val, min, max, fallback) => {
  if (val === undefined || val === null) return fallback;
  const n = Math.floor(Number(val));
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
};

const validateMetadata = (metadata) => {
  if (metadata === undefined || metadata === null) return null;
  if (typeof metadata !== "object" || Array.isArray(metadata)) {
    throw new PeerMailboxError("invalid_request", "metadata must be a flat JSON object");
  }
  const entries = Object.entries(metadata);
  if (entries.length > kMaxMetadataKeys) {
    throw new PeerMailboxError("invalid_request", `metadata exceeds max ${kMaxMetadataKeys} keys`);
  }
  for (const [, v] of entries) {
    if (v !== null && typeof v !== "string" && typeof v !== "number" && typeof v !== "boolean") {
      throw new PeerMailboxError("invalid_request", "metadata values must be JSON primitives");
    }
  }
  const bytes = Buffer.byteLength(JSON.stringify(metadata), "utf8");
  if (bytes > kMaxMetadataBytes) {
    throw new PeerMailboxError("invalid_request", `metadata exceeds max ${kMaxMetadataBytes} bytes`);
  }
  return metadata;
};

const validateIdempotencyKey = (val) => {
  if (typeof val !== "string" || val.length < 1 || val.length > 256 || kControlCharPattern.test(val)) {
    throw new PeerMailboxError("invalid_request", "idempotency_key must be 1..256 printable chars");
  }
  return val;
};

const createPeerMailboxClient = ({
  baseUrl,
  audience = null,
  principalId,
  auth,
  x25519PrivateKey = null,
  requireE2ee = false,
  peers = {},
  stateStore = null,
  requestTimeoutMs = kDefaultRequestTimeoutMs,
  maxResponseBytes: clientMaxResponseBytes = kDefaultMaxResponseBytes,
  tlsOptions = null,
} = {}) => {
  if (!baseUrl || typeof baseUrl !== "string") {
    throw new PeerMailboxError("invalid_request", "baseUrl is required");
  }
  if (!principalId || !kPrincipalIdPattern.test(String(principalId))) {
    throw new PeerMailboxError("invalid_request", "Valid principalId is required");
  }
  const resolvedDefaultMaxResponseBytes =
    Number.isFinite(Number(clientMaxResponseBytes)) && Number(clientMaxResponseBytes) > 0
      ? Math.floor(Number(clientMaxResponseBytes))
      : kDefaultMaxResponseBytes;
  const parsedBase = new URL(baseUrl);
  const isHttps = parsedBase.protocol === "https:";
  const transport = isHttps ? https : http;
  const targetAudience = canonicalizeAudience(audience || baseUrl);

  let normalizedAuth;
  let ed25519PrivateKeyObj = null;
  let ownEd25519Pubkey = null;

  if (auth?.mode === "ed25519") {
    if (!auth.grantId || !auth.privateKey) {
      throw new PeerMailboxError("invalid_request", "ed25519 auth requires grantId and privateKey");
    }
    ed25519PrivateKeyObj = loadPrivateKeyObject(auth.privateKey, "ed25519");
    ownEd25519Pubkey = exportRawPublicKeyB64Url(ed25519PrivateKeyObj, "ed25519");
    const privateKey = ed25519PrivateKeyObj;
    normalizedAuth = {
      mode: "ed25519",
      grantId: String(auth.grantId),
      privateKey,
    };
  } else if (auth?.mode === "bearer") {
    if (!auth.bearerToken) {
      throw new PeerMailboxError("invalid_request", "bearer auth requires bearerToken");
    }
    normalizedAuth = {
      mode: "bearer",
      bearerToken: String(auth.bearerToken),
    };
    if (auth.ed25519PrivateKey) {
      ed25519PrivateKeyObj = loadPrivateKeyObject(auth.ed25519PrivateKey, "ed25519");
      ownEd25519Pubkey = exportRawPublicKeyB64Url(ed25519PrivateKeyObj, "ed25519");
    }
  } else {
    throw new PeerMailboxError("invalid_request", "auth.mode must be 'ed25519' or 'bearer'");
  }

  let x25519PrivateKeyObj = null;
  let ownX25519Pubkey = null;
  if (x25519PrivateKey) {
    x25519PrivateKeyObj = loadPrivateKeyObject(x25519PrivateKey, "x25519");
    ownX25519Pubkey = exportRawPublicKeyB64Url(x25519PrivateKeyObj, "x25519");
  }

  const peerKeys = new Map();
  for (const [peerId, info] of Object.entries(peers || {})) {
    if (info && typeof info === "object") {
      peerKeys.set(String(peerId), {
        ed25519Pubkey: info.ed25519Pubkey || info.ed25519_pubkey || null,
        x25519Pubkey: info.x25519Pubkey || info.x25519_pubkey || null,
      });
    }
  }

  const pinPeer = (peerId, { ed25519Pubkey = null, x25519Pubkey = null } = {}) => {
    const existing = peerKeys.get(String(peerId)) || {};
    peerKeys.set(String(peerId), {
      ed25519Pubkey: ed25519Pubkey ?? existing.ed25519Pubkey ?? null,
      x25519Pubkey: x25519Pubkey ?? existing.x25519Pubkey ?? null,
    });
  };

  const pinPeerWithKeyBinding = ({
    principalId: peerId,
    ed25519Pubkey,
    x25519Pubkey,
    signatureEd25519,
    allowKeyRotation = false,
  }) => {
    const existing = peerKeys.get(String(peerId));
    if (
      existing?.ed25519Pubkey &&
      !allowKeyRotation &&
      !timingSafeStringEqual(existing.ed25519Pubkey, String(ed25519Pubkey || ""))
    ) {
      throw new PeerMailboxError(
        "invalid_key_binding",
        `Refusing to overwrite already-pinned Ed25519 key for ${peerId} without explicit allowKeyRotation`,
      );
    }
    const valid = verifyX25519KeyBinding({
      principalId: peerId,
      x25519Pubkey,
      ed25519Pubkey,
      signatureEd25519,
    });
    if (!valid) {
      throw new PeerMailboxError("invalid_key_binding", `Invalid Ed25519 key-binding signature for ${peerId}`);
    }
    pinPeer(peerId, { ed25519Pubkey, x25519Pubkey });
    return true;
  };

  const getPeerKeys = (peerId) => peerKeys.get(String(peerId)) || null;

  const rawRequest = ({
    method = "GET",
    pathWithQuery,
    body = null,
    headers: extraHeaders = {},
    timeoutMs = requestTimeoutMs,
    maxResponseBytes = resolvedDefaultMaxResponseBytes,
    signal = null,
  }) =>
    new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(new PeerMailboxError("aborted", "Request aborted"));
        return;
      }
      const upperMethod = String(method).toUpperCase();
      const rawBodyBuf =
        body === null || body === undefined
          ? null
          : Buffer.isBuffer(body)
            ? body
            : typeof body === "string"
              ? Buffer.from(body, "utf8")
              : Buffer.from(JSON.stringify(body), "utf8");

      if (rawBodyBuf && rawBodyBuf.length > kMaxBodyBytes) {
        reject(
          new PeerMailboxError("payload_too_large", `Request body exceeds ${kMaxBodyBytes} bytes`, {
            status: 413,
            notAdmitted: true,
          }),
        );
        return;
      }

      const reqHeaders = {
        accept: "application/json",
        host: parsedBase.host,
        ...extraHeaders,
      };
      if (rawBodyBuf !== null) {
        if (!reqHeaders["content-type"] && !reqHeaders["Content-Type"]) {
          reqHeaders["content-type"] = "application/json";
        }
        reqHeaders["content-length"] = String(rawBodyBuf.length);
      }

      if (normalizedAuth.mode === "bearer") {
        reqHeaders.authorization = `Bearer ${normalizedAuth.bearerToken}`;
      } else {
        const { grantId, privateKey } = normalizedAuth;
        const signed = signEd25519RequestHeaders({
          grantId,
          audience: targetAudience,
          method: upperMethod,
          pathWithQuery,
          rawBody: rawBodyBuf,
          privateKey,
        });
        Object.assign(reqHeaders, signed);
      }

      const startedAtUtc = new Date().toISOString();
      const startedMono = performance.now();
      let settled = false;
      let onAbort = null;

      const cleanup = () => {
        if (signal && onAbort) {
          try {
            signal.removeEventListener("abort", onAbort);
          } catch {
            // Ignore removeEventListener errors.
          }
          onAbort = null;
        }
      };

      const settleResolve = (value) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
      };

      const settleReject = (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      };

      const req = transport.request(
        {
          protocol: parsedBase.protocol,
          hostname: parsedBase.hostname,
          port: parsedBase.port || (isHttps ? 443 : 80),
          method: upperMethod,
          path: pathWithQuery,
          headers: reqHeaders,
          ...(isHttps && tlsOptions ? tlsOptions : {}),
        },
        (res) => {
          const chunks = [];
          let totalBytes = 0;
          res.on("data", (chunk) => {
            if (settled) return;
            totalBytes += chunk.length;
            if (totalBytes > maxResponseBytes) {
              res.destroy();
              req.destroy();
              const respStatus = res.statusCode || 0;
              const retryableOverflow =
                respStatus === 0 ||
                (respStatus >= 200 && respStatus < 300) ||
                respStatus === 408 ||
                respStatus === 429 ||
                respStatus >= 500;
              settleReject(
                new PeerMailboxError(
                  "response_too_large",
                  `Response from ${upperMethod} ${pathWithQuery} exceeded ${maxResponseBytes} bytes`,
                  { status: respStatus, retryable: retryableOverflow },
                ),
              );
              return;
            }
            chunks.push(chunk);
          });
          res.on("end", () => {
            if (settled) return;
            const completedAtUtc = new Date().toISOString();
            const deliveryMs = Math.max(0, performance.now() - startedMono);
            const rawText = Buffer.concat(chunks).toString("utf8");
            let parsed = null;
            if (rawText.length > 0) {
              try {
                parsed = JSON.parse(rawText);
              } catch {
                parsed = null;
              }
            }
            settleResolve({
              status: res.statusCode || 0,
              headers: res.headers,
              body: parsed,
              rawBody: rawText,
              timing: { startedAtUtc, completedAtUtc, deliveryMs },
            });
          });
          res.on("error", (err) => {
            settleReject(new PeerMailboxError("network_error", err.message, { retryable: true, cause: err }));
          });
        },
      );

      req.setTimeout(timeoutMs, () => {
        if (settled) return;
        req.destroy();
        settleReject(
          new PeerMailboxError(
            "timeout",
            `Request ${upperMethod} ${pathWithQuery} timed out after ${timeoutMs}ms`,
            { retryable: true },
          ),
        );
      });

      if (signal) {
        onAbort = () => {
          if (!settled) {
            req.destroy();
            settleReject(new PeerMailboxError("aborted", "Request aborted"));
          }
        };
        signal.addEventListener("abort", onAbort, { once: true });
      }

      req.on("error", (err) => {
        settleReject(new PeerMailboxError(err.code || "network_error", err.message, { retryable: true, cause: err }));
      });

      if (rawBodyBuf !== null) {
        req.write(rawBodyBuf);
      }
      req.end();
    });

  const throwIfHttpError = (res, contextLabel) => {
    if (res.status >= 200 && res.status < 300) {
      if (!res.body || typeof res.body !== "object" || Array.isArray(res.body)) {
        throw new PeerMailboxError(
          "invalid_response",
          `${contextLabel} returned non-JSON or non-object HTTP ${res.status} body`,
          { status: res.status, retryable: true, details: { rawBody: String(res.rawBody || "").slice(0, 256) } },
        );
      }
      return;
    }
    const code = res.body?.code || res.body?.error || `http_${res.status}`;
    const msg =
      res.body?.message ||
      res.body?.error ||
      `${contextLabel} failed with HTTP ${res.status}`;
    throw new PeerMailboxError(code, msg, {
      status: res.status,
      retryable: res.status === 408 || res.status === 429 || res.status >= 500,
      notAdmitted: Boolean(res.body?.not_admitted),
      details: res.body || { rawBody: res.rawBody },
    });
  };

  const prepareOutboundEnvelope = ({
    op,
    toPrincipalId,
    threadId = null,
    messageId = null,
    inReplyTo = null,
    replyToMessageId = null,
    idempotencyKey = null,
    logicalKey = null,
    contentMode = null,
    body,
    metadata = null,
    ttlSeconds = null,
    recipientX25519Pubkey = null,
    ephemeralX25519PrivateKey = null,
    nonce = null,
  }) => {
    if (body === undefined) {
      throw new PeerMailboxError("invalid_request", "body is required");
    }
    if (logicalKey && !stateStore) {
      throw new PeerMailboxError(
        "invalid_request",
        "logicalKey requires a stateStore (--state-db) to persist deterministic request IDs and envelopes across retries",
        { notAdmitted: true },
      );
    }
    const normalizedTtl =
      ttlSeconds !== undefined && ttlSeconds !== null ? Math.floor(Number(ttlSeconds)) : null;
    if (normalizedTtl !== null && (!Number.isFinite(normalizedTtl) || normalizedTtl <= 0)) {
      throw new PeerMailboxError("invalid_request", "ttlSeconds must be a positive integer", { notAdmitted: true });
    }
    const resolvedMode = contentMode || (requireE2ee ? "e2ee_v1" : "plaintext");
    if (!kValidContentModes.has(resolvedMode)) {
      throw new PeerMailboxError("invalid_request", "contentMode must be 'plaintext' or 'e2ee_v1'");
    }
    if (requireE2ee && resolvedMode !== "e2ee_v1") {
      throw new PeerMailboxError(
        "relay_mailbox_e2ee_required",
        "Client requireE2ee policy refuses plaintext sends",
        { status: 403, notAdmitted: true },
      );
    }
    const normalizedReplyTo = normalizeInReplyTo({
      in_reply_to: inReplyTo,
      reply_to_message_id: replyToMessageId,
    });
    const cleanMetadata = validateMetadata(metadata);

    const explicitTo = toPrincipalId ? String(toPrincipalId) : null;
    let resolvedTo = explicitTo;
    if (!resolvedTo && op === "reply" && threadId && stateStore) {
      const existingThread = stateStore.getThread(threadId);
      if (existingThread?.peer_principal_id) {
        resolvedTo = existingThread.peer_principal_id;
      }
    }
    if (op === "send" && (!resolvedTo || !kPrincipalIdPattern.test(resolvedTo))) {
      throw new PeerMailboxError("invalid_request", "Valid toPrincipalId is required for send");
    }
    if (resolvedMode === "e2ee_v1" && (!resolvedTo || !kPrincipalIdPattern.test(resolvedTo))) {
      throw new PeerMailboxError("invalid_request", "Valid toPrincipalId is required for e2ee_v1");
    }
    if (op === "reply") {
      if (!threadId || !kThreadIdPattern.test(String(threadId))) {
        throw new PeerMailboxError("invalid_request", "Valid threadId is required for reply");
      }
      if (!normalizedReplyTo || !kMessageIdPattern.test(String(normalizedReplyTo))) {
        throw new PeerMailboxError("invalid_request", "Valid inReplyTo is required for reply");
      }
    }

    // Use caller-provided explicitTo in intentHash so lazily-populated thread lookups on retry
    // cannot alter intentHash and trigger spurious 409 local_idempotency_conflict errors.
    const intentHash = sha256Hex(
      canonicalJson({
        op,
        to_principal_id: explicitTo,
        thread_id: threadId ?? null,
        in_reply_to: normalizedReplyTo,
        content_mode: resolvedMode,
        plaintext_body: body,
        metadata: cleanMetadata,
        ...(normalizedTtl !== null ? { ttl_seconds: normalizedTtl } : {}),
      }),
    );

    const envelopeFromRecord = (record, reusedFlag) => ({
      reused: reusedFlag,
      logicalKey,
      idempotencyKey: record.idempotency_key,
      toPrincipalId: record.to_principal_id || null,
      threadId: record.thread_id,
      inReplyTo: record.in_reply_to,
      messageId: record.message_id,
      contentMode: record.content_mode,
      wireBody: JSON.parse(record.wire_body_json),
      metadata: record.metadata_json ? JSON.parse(record.metadata_json) : null,
      ttlSeconds: record.ttl_seconds !== null && record.ttl_seconds !== undefined ? Number(record.ttl_seconds) : null,
      requestHash: record.request_hash,
      plaintextBody: record.plaintext_json ? JSON.parse(record.plaintext_json) : body,
    });

    if (stateStore && logicalKey) {
      const existing = stateStore.getOutboundByLogicalKey(logicalKey);
      if (existing) {
        // Reserve call verifies intentHash in constant time and returns existing sealed body.
        const { record } = stateStore.reserveOutbound({
          logicalKey,
          idempotencyKey: existing.idempotency_key,
          op,
          toPrincipalId: existing.to_principal_id || resolvedTo || "",
          threadId: existing.thread_id,
          inReplyTo: existing.in_reply_to,
          messageId: existing.message_id,
          contentMode: existing.content_mode,
          intentHash,
          requestHash: existing.request_hash,
          wireBodyJson: existing.wire_body_json,
          plaintextJson: existing.plaintext_json ?? JSON.stringify(body),
          metadataJson: existing.metadata_json,
          ttlSeconds: existing.ttl_seconds ?? null,
        });
        return envelopeFromRecord(record, true);
      }
    }

    const finalThreadId = threadId
      ? String(threadId)
      : resolvedMode === "e2ee_v1" || (op === "send" && logicalKey)
        ? generateThreadId()
        : null;
    const finalMessageId = messageId
      ? String(messageId)
      : resolvedMode === "e2ee_v1" || logicalKey
        ? generateMessageId()
        : null;
    const finalIdemKey = validateIdempotencyKey(
      idempotencyKey ||
        (logicalKey
          ? deriveDeterministicIdempotencyKey({ principalId, op, logicalKey })
          : deriveDeterministicIdempotencyKey({
              principalId,
              op,
              logicalKey: `ephemeral:${generateMessageId("ik_")}`,
            })),
    );

    let wireBody = body;
    if (resolvedMode === "e2ee_v1") {
      if (!ed25519PrivateKeyObj) {
        throw new PeerMailboxError("invalid_key", "Ed25519 private key is required to sign e2ee_v1 envelopes");
      }
      const recipPub = recipientX25519Pubkey || peerKeys.get(resolvedTo)?.x25519Pubkey;
      if (!recipPub) {
        throw new PeerMailboxError(
          "e2ee_recipient_unpinned",
          `No pinned X25519 public key for recipient ${resolvedTo}`,
        );
      }
      const senderEd25519PrivateKey = ed25519PrivateKeyObj;
      // Serialize body explicitly as JSON UTF-8 so plain strings, JSON-syntax strings, numbers,
      // booleans, arrays, and objects round-trip identically to plaintext with parseJson: true.
      const serializedPlaintext = Buffer.from(JSON.stringify(body), "utf8");
      wireBody = encryptE2eeV1({
        plaintext: serializedPlaintext,
        threadId: finalThreadId,
        messageId: finalMessageId,
        fromPrincipalId: principalId,
        toPrincipalId: resolvedTo,
        senderEd25519PrivateKey,
        recipientX25519Pubkey: recipPub,
        ephemeralX25519PrivateKey,
        nonce,
      });
    }

    const requestHash = computeMailboxRequestHash({
      op,
      to_principal_id: resolvedTo,
      thread_id: finalThreadId,
      in_reply_to: normalizedReplyTo,
      message_id: finalMessageId,
      content_mode: resolvedMode,
      body: wireBody,
      metadata: cleanMetadata,
    });

    if (stateStore && logicalKey) {
      const reserved = stateStore.reserveOutbound({
        logicalKey,
        idempotencyKey: finalIdemKey,
        op,
        toPrincipalId: resolvedTo || "",
        threadId: finalThreadId,
        inReplyTo: normalizedReplyTo,
        messageId: finalMessageId,
        contentMode: resolvedMode,
        intentHash,
        requestHash,
        wireBodyJson: JSON.stringify(wireBody),
        plaintextJson: JSON.stringify(body),
        metadataJson: cleanMetadata !== null ? JSON.stringify(cleanMetadata) : null,
        ttlSeconds: normalizedTtl,
      });
      if (reserved.reused) {
        return envelopeFromRecord(reserved.record, true);
      }
    }

    return {
      reused: false,
      logicalKey,
      idempotencyKey: finalIdemKey,
      toPrincipalId: resolvedTo,
      threadId: finalThreadId,
      inReplyTo: normalizedReplyTo,
      messageId: finalMessageId,
      contentMode: resolvedMode,
      wireBody,
      metadata: cleanMetadata,
      ttlSeconds: normalizedTtl,
      requestHash,
      plaintextBody: body,
    };
  };

  const dispatchSendOrReply = async (op, params) => {
    const endpoint = op === "reply" ? kEndpoints.reply : kEndpoints.send;
    const prepared = prepareOutboundEnvelope({ op, ...params });

    const idempotency_key = prepared.idempotencyKey;
    const wirePayload = {
      idempotency_key,
      content_mode: prepared.contentMode,
      body: prepared.wireBody,
    };
    if (prepared.toPrincipalId) wirePayload.to_principal_id = prepared.toPrincipalId;
    if (prepared.threadId) wirePayload.thread_id = prepared.threadId;
    if (prepared.messageId) wirePayload.message_id = prepared.messageId;
    if (prepared.inReplyTo) wirePayload.in_reply_to = prepared.inReplyTo;
    if (prepared.metadata !== null) wirePayload.metadata = prepared.metadata;
    if (prepared.ttlSeconds !== null && prepared.ttlSeconds !== undefined) {
      wirePayload.ttl_seconds = prepared.ttlSeconds;
    }

    let res;
    try {
      res = await rawRequest({
        method: "POST",
        pathWithQuery: endpoint,
        body: wirePayload,
        timeoutMs: params.timeoutMs || requestTimeoutMs,
        signal: params.signal || null,
      });
      throwIfHttpError(res, `POST ${endpoint}`);
      if (!res.body.message || typeof res.body.message !== "object") {
        throw new PeerMailboxError(
          "invalid_response",
          `POST ${endpoint} returned HTTP ${res.status} without a message object`,
          { status: res.status, retryable: true },
        );
      }
    } catch (err) {
      if (stateStore && prepared.logicalKey) {
        stateStore.markOutboundFailed({
          logicalKey: prepared.logicalKey,
          errorCode: err.code,
          permanent: !isRecoverableOutboundError(err),
        });
      }
      throw err;
    }

    const msg = res.body.message;
    if (stateStore) {
      if (prepared.logicalKey) {
        stateStore.markOutboundSent({
          logicalKey: prepared.logicalKey,
          serverSeq: msg.seq ?? null,
          messageId: msg.message_id || prepared.messageId,
          threadId: msg.thread_id || prepared.threadId,
          response: res.body,
        });
      }
      const peerId = msg.to_principal_id || prepared.toPrincipalId || null;
      let histInserted = !res.body.deduplicated;
      if (msg.message_id && msg.thread_id) {
        const hist = stateStore.recordMessageHistory({
          messageId: msg.message_id,
          threadId: msg.thread_id,
          inReplyTo: msg.in_reply_to ?? prepared.inReplyTo ?? null,
          direction: "outbound",
          fromPrincipalId: msg.from_principal_id || principalId,
          toPrincipalId: peerId || "",
          seq: msg.seq ?? null,
          contentMode: msg.content_mode || prepared.contentMode,
          plaintextBody: prepared.plaintextBody,
          metadata: prepared.metadata,
          createdAt: msg.created_at || res.timing.completedAtUtc,
        });
        histInserted = hist.inserted;
      }
      if (msg.thread_id) {
        stateStore.upsertThread({
          threadId: msg.thread_id,
          peerPrincipalId: peerId,
          localSessionRef: params.localSessionRef || null,
          direction: op === "reply" ? "reply" : "outbound",
          lastMessageId: msg.message_id || null,
          lastSeq: msg.seq ?? null,
          incrementCount: histInserted,
        });
      }
    }

    return {
      ...res.body,
      httpStatus: res.status,
      idempotencyKey: prepared.idempotencyKey,
      reusedLocalReservation: prepared.reused,
      _timing: res.timing,
    };
  };

  const send = (params) => dispatchSendOrReply("send", params);
  const reply = (params) => dispatchSendOrReply("reply", params);

  const resendReservedOutbound = async (logicalKey, { timeoutMs = requestTimeoutMs, signal = null } = {}) => {
    if (!stateStore) {
      throw new PeerMailboxError("invalid_request", "stateStore is required for resendReservedOutbound");
    }
    const record = stateStore.getOutboundByLogicalKey(logicalKey);
    if (!record) {
      throw new PeerMailboxError("mailbox_not_found", `No reserved outbound record for logicalKey ${logicalKey}`);
    }
    const endpoint = record.op === "reply" ? kEndpoints.reply : kEndpoints.send;

    let res;
    try {
      if (!kValidContentModes.has(record.content_mode)) {
        throw new PeerMailboxError(
          "invalid_content_mode",
          `Reserved outbound record has unsupported content_mode '${record.content_mode}'`,
          { status: 400, notAdmitted: true },
        );
      }
      if (requireE2ee && record.content_mode !== "e2ee_v1") {
        throw new PeerMailboxError(
          "relay_mailbox_e2ee_required",
          "Client requireE2ee policy refuses resending plaintext reservation",
          { status: 403, notAdmitted: true },
        );
      }
      const { idempotency_key } = record;
      const wirePayload = {
        idempotency_key,
        content_mode: record.content_mode,
        body: JSON.parse(record.wire_body_json),
      };
      if (record.to_principal_id) wirePayload.to_principal_id = record.to_principal_id;
      if (record.thread_id) wirePayload.thread_id = record.thread_id;
      if (record.message_id) wirePayload.message_id = record.message_id;
      if (record.in_reply_to) wirePayload.in_reply_to = record.in_reply_to;
      if (record.metadata_json) wirePayload.metadata = JSON.parse(record.metadata_json);
      if (record.ttl_seconds !== null && record.ttl_seconds !== undefined) {
        wirePayload.ttl_seconds = Number(record.ttl_seconds);
      }

      res = await rawRequest({
        method: "POST",
        pathWithQuery: endpoint,
        body: wirePayload,
        timeoutMs,
        signal,
      });
      throwIfHttpError(res, `POST ${endpoint}`);
      if (!res.body.message || typeof res.body.message !== "object") {
        throw new PeerMailboxError(
          "invalid_response",
          `POST ${endpoint} returned HTTP ${res.status} without a message object`,
          { status: res.status, retryable: true },
        );
      }
    } catch (err) {
      stateStore.markOutboundFailed({
        logicalKey,
        errorCode: err.code,
        permanent: !isRecoverableOutboundError(err),
      });
      throw err;
    }

    const msg = res.body.message;
    stateStore.markOutboundSent({
      logicalKey,
      serverSeq: msg.seq ?? null,
      messageId: msg.message_id || record.message_id,
      threadId: msg.thread_id || record.thread_id,
      response: res.body,
    });
    const peerId = msg.to_principal_id || record.to_principal_id || null;
    const recoveredPlaintext =
      record.plaintext_json !== null && record.plaintext_json !== undefined
        ? JSON.parse(record.plaintext_json)
        : record.content_mode === "plaintext"
          ? JSON.parse(record.wire_body_json)
          : null;
    const recoveredMeta = record.metadata_json ? JSON.parse(record.metadata_json) : null;
    let histInserted = !res.body.deduplicated;
    if (msg.message_id && msg.thread_id) {
      const hist = stateStore.recordMessageHistory({
        messageId: msg.message_id,
        threadId: msg.thread_id,
        inReplyTo: msg.in_reply_to ?? record.in_reply_to ?? null,
        direction: "outbound",
        fromPrincipalId: msg.from_principal_id || principalId,
        toPrincipalId: peerId || "",
        seq: msg.seq ?? null,
        contentMode: msg.content_mode || record.content_mode,
        plaintextBody: recoveredPlaintext,
        metadata: recoveredMeta,
        createdAt: msg.created_at || res.timing.completedAtUtc,
      });
      histInserted = hist.inserted;
    }
    if (msg.thread_id) {
      stateStore.upsertThread({
        threadId: msg.thread_id,
        peerPrincipalId: peerId,
        direction: record.op === "reply" ? "reply" : "outbound",
        lastMessageId: msg.message_id || null,
        lastSeq: msg.seq ?? null,
        incrementCount: histInserted,
      });
    }
    return {
      ...res.body,
      httpStatus: res.status,
      idempotencyKey: record.idempotency_key,
      reusedLocalReservation: true,
      _timing: res.timing,
    };
  };

  const decryptInboundMessage = (msg) => {
    if (msg.to_principal_id !== principalId) {
      return {
        ...msg,
        e2eeVerified: false,
        decryptedBody: null,
        decryptError: new PeerMailboxError(
          "e2ee_recipient_mismatch",
          `Inbound message recipient '${msg.to_principal_id}' does not match client principal '${principalId}'`,
          { status: 403 },
        ),
      };
    }
    if (!kValidContentModes.has(msg.content_mode)) {
      return {
        ...msg,
        e2eeVerified: false,
        decryptedBody: null,
        decryptError: new PeerMailboxError(
          "invalid_content_mode",
          `Unsupported inbound content_mode '${msg.content_mode}'`,
        ),
      };
    }
    if (requireE2ee && msg.content_mode !== "e2ee_v1") {
      return {
        ...msg,
        e2eeVerified: false,
        decryptedBody: null,
        decryptError: new PeerMailboxError(
          "relay_mailbox_e2ee_required",
          `Received ${msg.content_mode} message while client requireE2ee is enabled`,
          { status: 403 },
        ),
      };
    }
    if (msg.content_mode === "e2ee_v1") {
      try {
        if (!x25519PrivateKeyObj) {
          throw new PeerMailboxError(
            "e2ee_private_key_missing",
            "Client lacks X25519 private key to decrypt e2ee_v1 message",
          );
        }
        const pinnedSender = peerKeys.get(msg.from_principal_id)?.ed25519Pubkey || null;
        const recipientX25519PrivateKey = x25519PrivateKeyObj;
        const plaintext = decryptE2eeV1({
          envelope: msg.body,
          threadId: msg.thread_id,
          messageId: msg.message_id,
          fromPrincipalId: msg.from_principal_id,
          toPrincipalId: principalId,
          expectedSenderEd25519Pubkey: pinnedSender,
          recipientX25519PrivateKey,
          parseJson: true,
        });
        return {
          ...msg,
          e2eeVerified: true,
          decryptedBody: plaintext,
          decryptError: null,
        };
      } catch (err) {
        return {
          ...msg,
          e2eeVerified: false,
          decryptedBody: null,
          decryptError: err instanceof PeerMailboxError ? err : new PeerMailboxError("e2ee_decrypt_failed", err.message, { cause: err }),
        };
      }
    }
    return {
      ...msg,
      e2eeVerified: false,
      decryptedBody: msg.body,
      decryptError: null,
    };
  };

  const poll = async ({
    afterSeq = 0,
    limit = kDefaultLimit,
    leaseMs = kDefaultLeaseMs,
    waitMs = 0,
    threadId = null,
    fromPrincipalId = null,
    autoDecrypt = true,
    timeoutMs = null,
    maxResponseBytes = null,
    signal = null,
  } = {}) => {
    const clampedWait = clampInt(waitMs, kMinWaitMs, kMaxWaitMs, 0);
    const payload = {
      after_seq: Math.max(0, Math.floor(Number(afterSeq) || 0)),
      limit: clampInt(limit, kMinLimit, kMaxLimit, kDefaultLimit),
      lease_ms: clampInt(leaseMs, kMinLeaseMs, kMaxLeaseMs, kDefaultLeaseMs),
      wait_ms: clampedWait,
    };
    if (threadId) payload.thread_id = String(threadId);
    if (fromPrincipalId) payload.from_principal_id = String(fromPrincipalId);

    const effectiveTimeout = timeoutMs || Math.max(requestTimeoutMs, clampedWait + 10_000);
    const scaledPollMaxBytes =
      maxResponseBytes !== null && maxResponseBytes !== undefined
        ? Math.max(1024, Math.floor(Number(maxResponseBytes)))
        : clientMaxResponseBytes !== kDefaultMaxResponseBytes
          ? resolvedDefaultMaxResponseBytes
          : Math.max(resolvedDefaultMaxResponseBytes, payload.limit * (kMaxBodyBytes + 8192) + 65536);
    const res = await rawRequest({
      method: "POST",
      pathWithQuery: kEndpoints.poll,
      body: payload,
      timeoutMs: effectiveTimeout,
      maxResponseBytes: scaledPollMaxBytes,
      signal,
    });
    throwIfHttpError(res, "POST /relay/v2/mailbox/poll");
    if (!Array.isArray(res.body.messages)) {
      throw new PeerMailboxError(
        "invalid_response",
        `POST /relay/v2/mailbox/poll returned HTTP ${res.status} without messages array`,
        { status: res.status, retryable: true },
      );
    }

    const rawMessages = res.body.messages;
    const messages = autoDecrypt ? rawMessages.map(decryptInboundMessage) : rawMessages;

    return {
      ...res.body,
      messages,
      httpStatus: res.status,
      _timing: res.timing,
    };
  };

  const ack = async ({ messageId, leaseId, timeoutMs = requestTimeoutMs, signal = null } = {}) => {
    if (!messageId || !leaseId) {
      throw new PeerMailboxError("invalid_request", "messageId and leaseId are required for ack");
    }
    const res = await rawRequest({
      method: "POST",
      pathWithQuery: kEndpoints.ack,
      body: {
        message_id: String(messageId),
        lease_id: String(leaseId),
      },
      timeoutMs,
      signal,
    });
    throwIfHttpError(res, "POST /relay/v2/mailbox/ack");
    if (
      res.body.ok !== true &&
      typeof res.body.acked_at !== "string" &&
      typeof res.body.message_id !== "string"
    ) {
      throw new PeerMailboxError(
        "invalid_response",
        `POST /relay/v2/mailbox/ack returned HTTP ${res.status} without ack confirmation fields`,
        { status: res.status, retryable: true },
      );
    }
    return {
      ...res.body,
      httpStatus: res.status,
      _timing: res.timing,
    };
  };

  const status = async ({ messageId = null, threadId = null, limit = null, timeoutMs = requestTimeoutMs, signal = null } = {}) => {
    const params = new URLSearchParams();
    if (messageId) params.set("message_id", String(messageId));
    if (threadId) params.set("thread_id", String(threadId));
    if (limit !== null && limit !== undefined) params.set("limit", String(Math.floor(Number(limit))));
    const qs = params.toString();
    const pathWithQuery = qs ? `${kEndpoints.status}?${qs}` : kEndpoints.status;

    const res = await rawRequest({
      method: "GET",
      pathWithQuery,
      body: null,
      timeoutMs,
      signal,
    });
    throwIfHttpError(res, "GET /relay/v2/mailbox/status");
    return {
      ...res.body,
      httpStatus: res.status,
      _timing: res.timing,
    };
  };

  const openEventsStream = ({
    afterSeq = null,
    lastEventId = null,
    fromPrincipalId = null,
    threadId = null,
    connectTimeoutMs = requestTimeoutMs,
    signal = null,
    onOpen = null,
    onMessage = null,
    onHeartbeat = null,
    onRevoked = null,
    onError = null,
    onClose = null,
  } = {}) => {
    const eventAuth = { auth: normalizedAuth };
    return openMailboxEventsStream({
      baseUrl,
      audience: targetAudience,
      ...eventAuth,
      afterSeq,
      lastEventId,
      fromPrincipalId,
      threadId,
      connectTimeoutMs,
      signal,
      tlsOptions,
      onOpen,
      onMessage,
      onHeartbeat,
      onRevoked,
      onError,
      onClose,
    });
  };

  return {
    baseUrl,
    audience: targetAudience,
    principalId,
    requireE2ee: Boolean(requireE2ee),
    ownEd25519Pubkey,
    ownX25519Pubkey,
    stateStore,
    pinPeer,
    pinPeerWithKeyBinding,
    getPeerKeys,
    prepareOutboundEnvelope,
    decryptInboundMessage,
    rawRequest,
    send,
    reply,
    resendReservedOutbound,
    poll,
    ack,
    status,
    openEventsStream,
  };
};

module.exports = {
  createPeerMailboxClient,
};
