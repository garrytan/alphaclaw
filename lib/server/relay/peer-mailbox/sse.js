const http = require("http");
const https = require("https");
const { performance } = require("perf_hooks");
const { StringDecoder } = require("string_decoder");
const { kEndpoints, kValidLastEventIdPattern } = require("./constants");
const { signEd25519RequestHeaders, canonicalizeAudience } = require("./crypto");
const { PeerMailboxError } = require("./errors");

const kDefaultMaxSseBufferBytes = 2 * 1024 * 1024;
const kDefaultMaxSseErrorBytes = 64 * 1024;

// Incremental RFC/WHATWG Server-Sent Events parser with UTF-8 chunk decoder and bounded memory.
const createSseFrameParser = ({
  onEvent,
  onComment,
  isClosed = null,
  maxBufferBytes = kDefaultMaxSseBufferBytes,
} = {}) => {
  const decoder = new StringDecoder("utf8");
  let buffer = "";
  let eventName = null;
  let eventId = null;
  let dataLines = [];
  let dataBytes = 0;
  let retryMs = null;

  const dispatch = () => {
    if (isClosed && isClosed()) return;
    if (dataLines.length === 0 && eventName === null && eventId === null) {
      return;
    }
    const frame = {
      event: eventName || "message",
      id: eventId,
      data: dataLines.join("\n"),
      retryMs,
    };
    eventName = null;
    eventId = null;
    dataLines = [];
    dataBytes = 0;
    retryMs = null;
    if (onEvent) onEvent(frame);
  };

  const processLine = (line) => {
    if (isClosed && isClosed()) return;
    if (line === "") {
      dispatch();
      return;
    }
    if (line.startsWith(":")) {
      if (onComment) onComment(line.slice(1).trim());
      return;
    }
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);

    if (field === "event") {
      eventName = value;
    } else if (field === "data") {
      dataBytes += Buffer.byteLength(value, "utf8") + 1;
      if (dataBytes > maxBufferBytes) {
        throw new PeerMailboxError(
          "response_too_large",
          `SSE event payload exceeded ${maxBufferBytes} bytes`,
        );
      }
      dataLines.push(value);
    } else if (field === "id") {
      if (kValidLastEventIdPattern.test(value)) eventId = value;
    } else if (field === "retry") {
      if (/^\d+$/.test(value)) retryMs = Number(value);
    }
  };

  const feed = (chunk) => {
    const decoded = typeof chunk === "string" ? chunk : decoder.write(chunk);
    buffer += decoded;
    let start = 0;
    for (let i = 0; i < buffer.length; i += 1) {
      if (isClosed && isClosed()) {
        buffer = "";
        return;
      }
      const ch = buffer[i];
      if (ch === "\r") {
        if (i + 1 < buffer.length) {
          processLine(buffer.slice(start, i));
          if (buffer[i + 1] === "\n") i += 1;
          start = i + 1;
        } else {
          // Wait for next chunk in case \n follows \r.
          break;
        }
      } else if (ch === "\n") {
        processLine(buffer.slice(start, i));
        start = i + 1;
      }
    }
    buffer = buffer.slice(start);
    if (Buffer.byteLength(buffer, "utf8") > maxBufferBytes) {
      throw new PeerMailboxError(
        "response_too_large",
        `SSE line buffer exceeded ${maxBufferBytes} bytes`,
      );
    }
  };

  // WHATWG EventSource semantics: EOF discards any unterminated frame rather than dispatching partial data.
  const flush = () => {
    decoder.end();
    buffer = "";
    eventName = null;
    eventId = null;
    dataLines = [];
    dataBytes = 0;
    retryMs = null;
  };

  return { feed, flush };
};

const buildEventsPathWithQuery = ({ afterSeq = null, fromPrincipalId = null, threadId = null } = {}) => {
  const params = new URLSearchParams();
  if (afterSeq !== null && afterSeq !== undefined) {
    params.set("after_seq", String(Math.max(0, Math.floor(Number(afterSeq) || 0))));
  }
  if (fromPrincipalId) params.set("from_principal_id", String(fromPrincipalId));
  if (threadId) params.set("thread_id", String(threadId));
  const qs = params.toString();
  return qs ? `${kEndpoints.events}?${qs}` : kEndpoints.events;
};

const openMailboxEventsStream = ({
  baseUrl,
  audience = null,
  auth,
  afterSeq = null,
  lastEventId = null,
  fromPrincipalId = null,
  threadId = null,
  connectTimeoutMs = 15_000,
  signal = null,
  tlsOptions = null,
  onOpen = null,
  onMessage = null,
  onHeartbeat = null,
  onRevoked = null,
  onError = null,
  onClose = null,
} = {}) => {
  const parsedUrl = new URL(baseUrl);
  const isHttps = parsedUrl.protocol === "https:";
  const transport = isHttps ? https : http;
  const pathWithQuery = buildEventsPathWithQuery({ afterSeq, fromPrincipalId, threadId });
  const targetAudience = canonicalizeAudience(audience || baseUrl);

  const headers = {
    accept: "text/event-stream",
    "cache-control": "no-cache",
    host: parsedUrl.host,
  };
  if (lastEventId !== null && lastEventId !== undefined && kValidLastEventIdPattern.test(String(lastEventId))) {
    headers["last-event-id"] = String(lastEventId);
  }
  if (auth?.mode === "bearer") {
    headers.authorization = `Bearer ${auth.bearerToken}`;
  } else if (auth?.mode === "ed25519") {
    const { grantId, privateKey } = auth;
    const signedHeaders = signEd25519RequestHeaders({
      grantId,
      audience: targetAudience,
      method: "GET",
      pathWithQuery,
      rawBody: null,
      privateKey,
    });
    Object.assign(headers, signedHeaders);
  } else {
    throw new PeerMailboxError("invalid_request", "auth.mode must be 'ed25519' or 'bearer'");
  }

  let closed = false;
  let activeReq = null;
  let activeRes = null;
  let connectTimer = null;
  let onAbort = null;
  let finishReadyRef = null;

  let resolveClosed;
  const closedPromise = new Promise((resolve) => {
    resolveClosed = resolve;
  });

  const detachAbortListener = () => {
    if (signal && onAbort) {
      try {
        signal.removeEventListener("abort", onAbort);
      } catch {
        // Ignore listener removal errors.
      }
      onAbort = null;
    }
  };

  const closeStream = (reason = "client_closed", closeErr = null) => {
    if (closed) return;
    closed = true;
    detachAbortListener();
    if (connectTimer) {
      clearTimeout(connectTimer);
      connectTimer = null;
    }
    if (finishReadyRef) {
      const err =
        closeErr ||
        new PeerMailboxError(
          reason === "aborted" ? "aborted" : "stream_closed",
          `SSE stream closed before ready (${reason})`,
        );
      finishReadyRef(err);
    }
    if (activeRes) {
      try {
        activeRes.destroy();
      } catch {
        // Ignore destroy errors.
      }
      activeRes = null;
    }
    if (activeReq) {
      try {
        activeReq.destroy();
      } catch {
        // Ignore destroy errors.
      }
      activeReq = null;
    }
    try {
      if (onClose) onClose({ reason, closedAtUtc: new Date().toISOString() });
    } finally {
      resolveClosed({ reason });
    }
  };

  if (signal?.aborted) {
    closeStream("aborted");
    return {
      close: () => closeStream("aborted"),
      closed: closedPromise,
      ready: Promise.reject(new PeerMailboxError("aborted", "SSE stream aborted before connect")),
    };
  }

  const ready = new Promise((resolveReady, rejectReady) => {
    let settledReady = false;
    const finishReady = (err, info) => {
      if (settledReady) return;
      settledReady = true;
      finishReadyRef = null;
      if (connectTimer) {
        clearTimeout(connectTimer);
        connectTimer = null;
      }
      if (err) rejectReady(err);
      else resolveReady(info);
    };
    finishReadyRef = finishReady;

    if (signal) {
      onAbort = () =>
        closeStream("aborted", new PeerMailboxError("aborted", "SSE stream aborted before connect"));
      signal.addEventListener("abort", onAbort, { once: true });
    }

    const reqOptions = {
      protocol: parsedUrl.protocol,
      hostname: parsedUrl.hostname,
      port: parsedUrl.port || (isHttps ? 443 : 80),
      method: "GET",
      path: pathWithQuery,
      headers,
      ...(isHttps && tlsOptions ? tlsOptions : {}),
    };

    try {
      activeReq = transport.request(reqOptions, (res) => {
      if (closed) {
        res.destroy();
        return;
      }
      activeRes = res;
      const status = res.statusCode || 0;
      if (status !== 200) {
        const chunks = [];
        let errorBytes = 0;
        let overflowed = false;
        res.on("data", (c) => {
          if (overflowed) return;
          errorBytes += c.length;
          if (errorBytes > kDefaultMaxSseErrorBytes) {
            overflowed = true;
            const err = new PeerMailboxError(
              "response_too_large",
              `SSE HTTP ${status} error body exceeded ${kDefaultMaxSseErrorBytes} bytes`,
              { status },
            );
            finishReady(err);
            closeStream("response_too_large", err);
            return;
          }
          chunks.push(c);
        });
        res.on("error", (err) => {
          const wrapped = new PeerMailboxError("network_error", err.message, {
            status,
            retryable: true,
            cause: err,
          });
          finishReady(wrapped);
          closeStream("error", wrapped);
        });
        res.on("end", () => {
          if (overflowed || closed) return;
          const raw = Buffer.concat(chunks).toString("utf8");
          let parsedBody = null;
          try {
            parsedBody = JSON.parse(raw);
          } catch {
            // Non-JSON error body.
          }
          const code = parsedBody?.code || parsedBody?.error || `http_${status}`;
          const err = new PeerMailboxError(
            code,
            parsedBody?.message || parsedBody?.error || `SSE stream refused with HTTP ${status}`,
            { status, details: parsedBody },
          );
          finishReady(err);
          closeStream(`http_${status}`, err);
        });
        return;
      }

      const contentType = String(res.headers?.["content-type"] || "").toLowerCase();
      if (!contentType.includes("text/event-stream")) {
        const err = new PeerMailboxError(
          "invalid_response",
          `SSE endpoint returned unexpected content-type: ${contentType || "(missing)"}`,
          { status, retryable: true },
        );
        finishReady(err);
        closeStream("invalid_content_type", err);
        return;
      }

      const openedInfo = {
        status,
        headers: res.headers,
        openedAtUtc: new Date().toISOString(),
        openedAtMono: performance.now(),
      };
      if (onOpen) onOpen(openedInfo);
      finishReady(null, openedInfo);

      const parser = createSseFrameParser({
        isClosed: () => closed,
        onComment: (comment) => {
          if (closed) return;
          if (comment === "heartbeat" && onHeartbeat) {
            onHeartbeat({
              receivedAtUtc: new Date().toISOString(),
              receivedAtMs: Date.now(),
              receivedAtMono: performance.now(),
            });
          }
        },
        onEvent: (frame) => {
          if (closed) return;
          const receivedAtUtc = new Date().toISOString();
          const receivedAtMs = Date.now();
          const receivedAtMono = performance.now();
          if (frame.event === "revoked") {
            let payload = { reason: "revoked" };
            try {
              payload = frame.data ? JSON.parse(frame.data) : payload;
            } catch {
              payload = { reason: frame.data || "revoked" };
            }
            if (onRevoked) {
              onRevoked(payload, { receivedAtUtc, receivedAtMs, receivedAtMono });
            }
            closeStream("revoked");
            return;
          }
          if (frame.event === "mailbox.message") {
            let payload = null;
            try {
              payload = JSON.parse(frame.data);
            } catch (err) {
              if (onError) {
                onError(
                  new PeerMailboxError("invalid_sse_frame", "Failed to parse mailbox.message SSE payload", {
                    cause: err,
                  }),
                );
              }
              return;
            }
            if (onMessage) {
              onMessage(payload, {
                id: frame.id,
                receivedAtUtc,
                receivedAtMs,
                receivedAtMono,
              });
            }
          }
        },
      });

      res.on("data", (chunk) => {
        if (closed) return;
        try {
          parser.feed(chunk);
        } catch (err) {
          const wrapped =
            err instanceof PeerMailboxError
              ? err
              : new PeerMailboxError("invalid_sse_frame", err.message, { cause: err });
          if (onError) onError(wrapped);
          closeStream(wrapped.code, wrapped);
        }
      });

      res.on("end", () => {
        if (!closed) {
          parser.flush();
          closeStream("eof");
        }
      });

      res.on("error", (err) => {
        if (!closed) {
          const wrapped = new PeerMailboxError("network_error", err.message, {
            retryable: true,
            cause: err,
          });
          if (onError) onError(wrapped);
          closeStream("error");
        }
      });
    });

    activeReq.on("error", (err) => {
      if (closed) return;
      const wrapped = new PeerMailboxError(err.code || "network_error", err.message, {
        retryable: true,
        cause: err,
      });
      if (!settledReady) {
        finishReady(wrapped);
      } else if (onError) {
        onError(wrapped);
      }
      closeStream("error");
    });

    connectTimer = setTimeout(() => {
      if (!settledReady && !closed) {
        const err = new PeerMailboxError("timeout", `SSE connect timed out after ${connectTimeoutMs}ms`, {
          retryable: true,
        });
        finishReady(err);
        closeStream("timeout");
      }
    }, connectTimeoutMs);

      activeReq.end();
    } catch (reqErr) {
      const wrapped =
        reqErr instanceof PeerMailboxError
          ? reqErr
          : new PeerMailboxError(reqErr?.code || "invalid_request", reqErr?.message || "SSE request failed", { cause: reqErr });
      finishReady(wrapped);
      closeStream("error", wrapped);
    }
  });

  return {
    close: () => closeStream("client_closed"),
    ready,
    closed: closedPromise,
  };
};

module.exports = {
  createSseFrameParser,
  buildEventsPathWithQuery,
  openMailboxEventsStream,
};
