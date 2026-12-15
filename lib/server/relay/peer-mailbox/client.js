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
const { PeerMailboxError, isRetryableError } = require("./errors");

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
  tlsOptions = null,
} = {}) => {
  if (!baseUrl || typeof baseUrl !== "string") {
    throw new PeerMailboxError("invalid_request", "baseUrl is required");
  }
  if (!principalId || !kPrincipalIdPattern.test(String(principalId))) {
    throw new PeerMailboxError("invalid_request", "Valid principalId is required");
  }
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

  const pinPeerWithKeyBinding = ({ principalId: peerId, ed25519Pubkey, x25519Pubkey, signatureEd25519 }) => {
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
    signal = null,
  }) =>
    new Promise((resolve, reject) => {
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
          res.on("data", (chunk) => chunks.push(chunk));
          res.on("end", () => {
            if (settled) return;
            settled = true;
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
            resolve({
              status: res.statusCode || 0,
              headers: res.headers,
              body: parsed,
              rawBody: rawText,
              timing: { startedAtUtc, completedAtUtc, deliveryMs },
            });
          });
          res.on("error", (err) => {
            if (settled) return;
            settled = true;
            reject(new PeerMailboxError("network_error", err.message, { retryable: true, cause: err }));
          });
        },
      );

      req.setTimeout(timeoutMs, () => {
        if (settled) return;
        settled = true;
        req.destroy();
        reject(new PeerMailboxError("timeout", `Request ${upperMethod} ${pathWithQuery} timed out after ${timeoutMs}ms`, { retryable: true }));
      });

      if (signal) {
        if (signal.aborted) {
          settled = true;
          req.destroy();
          reject(new PeerMailboxError("aborted", "Request aborted"));
          return;
        }
        signal.addEventListener(
          "abort",
          () => {
            if (!settled) {
              settled = true;
              req.destroy();
              reject(new PeerMailboxError("aborted", "Request aborted"));
            }
          },
          { once: true },
        );
      }

      req.on("error", (err) => {
        if (settled) return;
        settled = true;
        reject(new PeerMailboxError(err.code || "network_error", err.message, { retryable: true, cause: err }));
      });

      if (rawBodyBuf !== null) {
        req.write(rawBodyBuf);
      }
      req.end();
    });

  const throwIfHttpError = (res, contextLabel) => {
    if (res.status >= 200 && res.status < 300) return;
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
    recipientX25519Pubkey = null,
    allowPlaintextProbe = false,
    ephemeralX25519PrivateKey = null,
    nonce = null,
  }) => {
    const resolvedMode = contentMode || (requireE2ee ? "e2ee_v1" : "plaintext");
    if (resolvedMode !== "plaintext" && resolvedMode !== "e2ee_v1") {
      throw new PeerMailboxError("invalid_request", "contentMode must be 'plaintext' or 'e2ee_v1'");
    }
    if (requireE2ee && resolvedMode !== "e2ee_v1" && !allowPlaintextProbe) {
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

    let resolvedTo = toPrincipalId ? String(toPrincipalId) : null;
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

    const intentHash = sha256Hex(
      canonicalJson({
        op,
        to_principal_id: resolvedTo,
        thread_id: threadId ?? null,
        in_reply_to: normalizedReplyTo,
        content_mode: resolvedMode,
        plaintext_body: body,
        metadata: cleanMetadata,
      }),
    );

    if (stateStore && logicalKey) {
      const existing = stateStore.getOutboundByLogicalKey(logicalKey);
      if (existing) {
        // Reserve call verifies intentHash in constant time and returns existing sealed body.
        const { record } = stateStore.reserveOutbound({
          logicalKey,
          idempotencyKey: existing.idempotency_key,
          op,
          toPrincipalId: resolvedTo || existing.to_principal_id,
          threadId: existing.thread_id,
          inReplyTo: existing.in_reply_to,
          messageId: existing.message_id,
          contentMode: existing.content_mode,
          intentHash,
          requestHash: existing.request_hash,
          wireBodyJson: existing.wire_body_json,
          metadataJson: existing.metadata_json,
        });
        return {
          reused: true,
          logicalKey,
          idempotencyKey: record.idempotency_key,
          toPrincipalId: record.to_principal_id,
          threadId: record.thread_id,
          inReplyTo: record.in_reply_to,
          messageId: record.message_id,
          contentMode: record.content_mode,
          wireBody: JSON.parse(record.wire_body_json),
          metadata: record.metadata_json ? JSON.parse(record.metadata_json) : null,
          requestHash: record.request_hash,
          plaintextBody: body,
        };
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
      wireBody = encryptE2eeV1({
        plaintext: body,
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
      stateStore.reserveOutbound({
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
        metadataJson: cleanMetadata !== null ? JSON.stringify(cleanMetadata) : null,
      });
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
    if (params.ttlSeconds !== undefined && params.ttlSeconds !== null) {
      wirePayload.ttl_seconds = Math.floor(Number(params.ttlSeconds));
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
    } catch (err) {
      if (stateStore && prepared.logicalKey) {
        stateStore.markOutboundFailed({
          logicalKey: prepared.logicalKey,
          errorCode: err.code,
          permanent: !isRetryableError(err),
        });
      }
      throw err;
    }

    const msg = res.body?.message || {};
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
      if (msg.thread_id) {
        stateStore.upsertThread({
          threadId: msg.thread_id,
          peerPrincipalId: msg.to_principal_id || prepared.toPrincipalId,
          localSessionRef: params.localSessionRef || null,
          direction: op === "reply" ? "reply" : "outbound",
          lastMessageId: msg.message_id || null,
          lastSeq: msg.seq ?? null,
        });
      }
      if (msg.message_id && msg.thread_id) {
        stateStore.recordMessageHistory({
          messageId: msg.message_id,
          threadId: msg.thread_id,
          inReplyTo: msg.in_reply_to ?? prepared.inReplyTo ?? null,
          direction: "outbound",
          fromPrincipalId: msg.from_principal_id || principalId,
          toPrincipalId: msg.to_principal_id || prepared.toPrincipalId,
          seq: msg.seq ?? null,
          contentMode: msg.content_mode || prepared.contentMode,
          plaintextBody: prepared.plaintextBody,
          metadata: prepared.metadata,
          createdAt: msg.created_at || res.timing.completedAtUtc,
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

    let res;
    try {
      res = await rawRequest({
        method: "POST",
        pathWithQuery: endpoint,
        body: wirePayload,
        timeoutMs,
        signal,
      });
      throwIfHttpError(res, `POST ${endpoint}`);
    } catch (err) {
      stateStore.markOutboundFailed({
        logicalKey,
        errorCode: err.code,
        permanent: !isRetryableError(err),
      });
      throw err;
    }

    const msg = res.body?.message || {};
    stateStore.markOutboundSent({
      logicalKey,
      serverSeq: msg.seq ?? null,
      messageId: msg.message_id || record.message_id,
      threadId: msg.thread_id || record.thread_id,
      response: res.body,
    });
    if (msg.thread_id) {
      stateStore.upsertThread({
        threadId: msg.thread_id,
        peerPrincipalId: msg.to_principal_id || record.to_principal_id,
        direction: record.op === "reply" ? "reply" : "outbound",
        lastMessageId: msg.message_id || null,
        lastSeq: msg.seq ?? null,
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
          throw new PeerMailboxError("invalid_key", "Client lacks X25519 private key to decrypt e2ee_v1 message");
        }
        const pinnedSender = peerKeys.get(msg.from_principal_id)?.ed25519Pubkey || null;
        const recipientX25519PrivateKey = x25519PrivateKeyObj;
        const plaintext = decryptE2eeV1({
          envelope: msg.body,
          threadId: msg.thread_id,
          messageId: msg.message_id,
          fromPrincipalId: msg.from_principal_id,
          toPrincipalId: msg.to_principal_id,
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
    const res = await rawRequest({
      method: "POST",
      pathWithQuery: kEndpoints.poll,
      body: payload,
      timeoutMs: effectiveTimeout,
      signal,
    });
    throwIfHttpError(res, "POST /relay/v2/mailbox/poll");

    const rawMessages = Array.isArray(res.body?.messages) ? res.body.messages : [];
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
