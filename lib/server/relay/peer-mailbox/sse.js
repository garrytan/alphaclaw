const http = require("http");
const https = require("https");
const { performance } = require("perf_hooks");
const { kEndpoints } = require("./constants");
const { signEd25519RequestHeaders, canonicalizeAudience } = require("./crypto");
const { PeerMailboxError } = require("./errors");

// Incremental RFC/WHATWG Server-Sent Events parser.
const createSseFrameParser = ({ onEvent, onComment } = {}) => {
  let buffer = "";
  let eventName = null;
  let eventId = null;
  let dataLines = [];
  let retryMs = null;

  const dispatch = () => {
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
    retryMs = null;
    if (onEvent) onEvent(frame);
  };

  const processLine = (line) => {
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
      dataLines.push(value);
    } else if (field === "id") {
      if (!value.includes("\0")) eventId = value;
    } else if (field === "retry") {
      if (/^\d+$/.test(value)) retryMs = Number(value);
    }
  };

  const feed = (chunk) => {
    buffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
    let start = 0;
    for (let i = 0; i < buffer.length; i += 1) {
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
  };

  const flush = () => {
    if (buffer.length > 0) {
      const remainder = buffer.endsWith("\r") ? buffer.slice(0, -1) : buffer;
      buffer = "";
      if (remainder.length > 0) processLine(remainder);
    }
    dispatch();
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
  if (lastEventId !== null && lastEventId !== undefined && String(lastEventId) !== "") {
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

  let resolveClosed;
  const closedPromise = new Promise((resolve) => {
    resolveClosed = resolve;
  });

  const closeStream = (reason = "client_closed") => {
    if (closed) return;
    closed = true;
    if (connectTimer) {
      clearTimeout(connectTimer);
      connectTimer = null;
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
    if (onClose) onClose({ reason, closedAtUtc: new Date().toISOString() });
    resolveClosed({ reason });
  };

  if (signal) {
    if (signal.aborted) {
      closeStream("aborted");
      return { close: () => closeStream("aborted"), closed: closedPromise, ready: Promise.reject(new PeerMailboxError("aborted", "SSE stream aborted before connect")) };
    }
    signal.addEventListener("abort", () => closeStream("aborted"), { once: true });
  }

  const ready = new Promise((resolveReady, rejectReady) => {
    let settledReady = false;
    const finishReady = (err, info) => {
      if (settledReady) return;
      settledReady = true;
      if (connectTimer) {
        clearTimeout(connectTimer);
        connectTimer = null;
      }
      if (err) rejectReady(err);
      else resolveReady(info);
    };

    const reqOptions = {
      protocol: parsedUrl.protocol,
      hostname: parsedUrl.hostname,
      port: parsedUrl.port || (isHttps ? 443 : 80),
      method: "GET",
      path: pathWithQuery,
      headers,
      ...(isHttps && tlsOptions ? tlsOptions : {}),
    };

    activeReq = transport.request(reqOptions, (res) => {
      activeRes = res;
      const status = res.statusCode || 0;
      if (status !== 200) {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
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
          closeStream(`http_${status}`);
        });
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
        onComment: (comment) => {
          if (comment === "heartbeat" && onHeartbeat) {
            onHeartbeat({
              receivedAtUtc: new Date().toISOString(),
              receivedAtMs: Date.now(),
              receivedAtMono: performance.now(),
            });
          }
        },
        onEvent: (frame) => {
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
        if (!closed) parser.feed(chunk);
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
