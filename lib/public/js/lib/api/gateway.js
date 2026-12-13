import { authFetch } from "./http.js";
import { parseJsonOrThrow } from "./parse.js";

// Async restart: 202 { ok, operationId, attached? } with progress streamed
// over /api/operations/:id/events. A 409 (apply in progress) surfaces its
// `code` so callers can render the conflict instead of a generic failure.
export async function restartGatewayAsync(options = {}) {
  const { idempotencyKey = null, ...payload } = options && typeof options === "object" ? options : {};
  const headers = {
    "Content-Type": "application/json",
    "X-AlphaClaw-Client": "setup-ui",
    "X-AlphaClaw-Restart-Protocol": "2",
    ...(idempotencyKey ? { "Idempotency-Key": String(idempotencyKey) } : {}),
  };
  const res = await authFetch("/api/gateway/restart?async=1", {
    method: "POST",
    headers,
    body: JSON.stringify(payload),
  });
  let body = null;
  try {
    body = await res.json();
  } catch {}
  if (!res.ok || body?.ok === false || body?.skipped) {
    const error = new Error(
      body?.error || body?.detail || "Could not restart gateway",
    );
    if (body?.code) error.code = body.code;
    error.status = res.status;
    error.recovery = body?.recovery || null;
    error.hint = body?.hint || null;
    error.sideEffects = body?.sideEffects || null;
    error.restartStatus = body?.restartStatus || null;
    error.context = body?.context || null;
    // F12: never assume every 409 had zero side effects (terminal failed/
    // interrupted replays carry sideEffects: "unknown").
    error.notStarted =
      body?.sideEffects === "none" ||
      (res.status < 500 &&
        body?.sideEffects !== "unknown" &&
        body?.restartStatus !== "failed" &&
        body?.restartStatus !== "interrupted");
    throw error;
  }
  if (!body || body.ok !== true) throw new Error("Restart result unknown: AlphaClaw returned no usable admission result");
  return body || {};
}

export async function fetchRestartStatus() {
  const res = await authFetch("/api/restart-status");
  return parseJsonOrThrow(res, "Could not load restart status");
}

// "Restart now": cut the running restart's drain short. A 409 means that
// restart already moved past the ask (or finished).
export async function expediteGatewayRestart(operationId) {
  const res = await authFetch("/api/gateway/restart/expedite", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ operationId }),
  });
  return parseJsonOrThrow(res, "Could not stop OpenClaw now");
}

// "Restart at <time>": `at` is an ISO timestamp; the server refuses a past
// time, one more than 7 days ahead, or a schedule with no restart pending.
export async function scheduleGatewayRestart(at) {
  const res = await authFetch("/api/gateway/restart/schedule", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ at }),
  });
  const data = await parseJsonOrThrow(res, "Could not schedule the restart");
  const queueId = res.headers?.get?.("x-alphaclaw-restart-queue-id") || null;
  return queueId ? { ...data, queueId } : data;
}

export async function cancelScheduledGatewayRestart(queueId = null) {
  const qs = queueId ? `?queueId=${encodeURIComponent(String(queueId))}` : "";
  const res = await authFetch(`/api/gateway/restart/schedule${qs}`, { method: "DELETE" });
  return parseJsonOrThrow(res, "Could not cancel the queued restart");
}

export async function dismissRestartStatus() {
  const res = await authFetch("/api/restart-status/dismiss", {
    method: "POST",
  });
  return parseJsonOrThrow(res, "Could not dismiss restart status");
}

// Gateway restarts stream `step`/`output`/`done`/`error` SSE events over the
// generic operation-events channel (with replay on reconnect). A plain
// connection drop also surfaces as an "error"-typed event with no data — that
// must go to onError, not onMessage.
export const subscribeGatewayRestartEvents = ({
  operationId = "",
  onMessage = () => {},
  onError = () => {},
} = {}) => {
  if (typeof window?.EventSource !== "function") {
    throw new Error("Server events are not supported in this browser");
  }
  const source = new window.EventSource(
    `/api/operations/${encodeURIComponent(String(operationId || ""))}/events`,
    { withCredentials: true },
  );
  const parsePayload = (event) => {
    try {
      return event?.data ? JSON.parse(event.data) : {};
    } catch {
      return {};
    }
  };
  const makeHandler = (name) => (event) => {
    if (name === "error" && (typeof event?.data !== "string" || !event.data)) {
      onError(event);
      return;
    }
    onMessage({ event: name, data: parsePayload(event) });
  };
  const handlers = ["step", "output", "done", "error"].map((name) => [
    name,
    makeHandler(name),
  ]);
  for (const [name, handler] of handlers) {
    source.addEventListener(name, handler);
  }
  return () => {
    for (const [name, handler] of handlers) {
      source.removeEventListener(name, handler);
    }
    source.close();
  };
};
