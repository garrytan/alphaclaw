import {
  createChannelAccount,
  createChannelAccountJob,
  subscribeOperationEvents,
} from "./api.js";

// How long a dropped progress stream may stay down before the operation is
// reported as lost. The browser reconnects on its own every few seconds and
// the server replays what was missed, so a short blip costs nothing.
export const kChannelCreateReconnectGraceMs = 45 * 1000;
const kEventSourceClosed = 2;

// `onPhase(label)` is the legacy one-line label. `onEvent(entry)` receives
// every structured event as it arrives: `phase` and `step` entries from the
// server, plus `connection` entries ({ state: "reconnecting" | "live" }) when
// `resumeOnDisconnect` lets a dropped stream recover instead of failing.
export const createChannelAccountWithProgress = async ({
  payload = {},
  onPhase = () => {},
  onEvent = null,
  resumeOnDisconnect = false,
}) => {
  onPhase("Loading…");
  if (typeof window?.EventSource !== "function") {
    return createChannelAccount(payload);
  }
  let startResult;
  try {
    startResult = await createChannelAccountJob(payload);
  } catch (error) {
    // No HTTP answer at all: the server starts the add before it replies, so
    // the channel may be saved. That is an unknown outcome, not a refusal.
    if (resumeOnDisconnect && error && typeof error === "object" && !Number.isFinite(error.status)) {
      error.code = "stream_lost";
    }
    throw error;
  }
  const operationId = String(startResult?.operationId || "").trim();
  if (!operationId) {
    throw new Error("Could not start channel creation operation");
  }
  const emit = (entry) => {
    if (typeof onEvent !== "function") return;
    try {
      onEvent(entry);
    } catch {}
  };
  return new Promise((resolve, reject) => {
    let settleCalled = false;
    let activePhase = "";
    let activePhaseAtMs = 0;
    let deferredPhase = null;
    let deferredTimer = null;
    let reconnectTimer = null;
    const kPhaseMinimumVisibleMs = {
      restarting: 1200,
    };
    const clearDeferredTimer = () => {
      if (!deferredTimer) return;
      clearTimeout(deferredTimer);
      deferredTimer = null;
    };
    const clearReconnectTimer = () => {
      if (!reconnectTimer) return false;
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
      return true;
    };
    const applyPhase = ({ phase = "", label = "" } = {}) => {
      const nextPhase = String(phase || "").trim();
      const nextLabel = String(label || "").trim();
      if (!nextLabel) return;
      const minVisibleMs = Number(kPhaseMinimumVisibleMs[activePhase] || 0);
      const elapsedMs = activePhaseAtMs > 0 ? Date.now() - activePhaseAtMs : 0;
      if (
        minVisibleMs > 0 &&
        nextPhase &&
        nextPhase !== activePhase &&
        elapsedMs < minVisibleMs
      ) {
        deferredPhase = { phase: nextPhase, label: nextLabel };
        clearDeferredTimer();
        deferredTimer = setTimeout(() => {
          deferredTimer = null;
          const next = deferredPhase;
          deferredPhase = null;
          if (!next) return;
          applyPhase(next);
        }, minVisibleMs - elapsedMs);
        return;
      }
      clearDeferredTimer();
      deferredPhase = null;
      onPhase(nextLabel);
      activePhase = nextPhase;
      activePhaseAtMs = Date.now();
    };
    const closeWithCleanup = () => {
      clearDeferredTimer();
      clearReconnectTimer();
      close();
    };
    const markLive = () => {
      if (clearReconnectTimer()) emit({ event: "connection", data: { state: "live" } });
    };
    const rejectStreamLost = () => {
      if (settleCalled) return;
      settleCalled = true;
      closeWithCleanup();
      reject(
        Object.assign(new Error("Channel operation stream disconnected"), {
          code: "stream_lost",
        }),
      );
    };
    const close = subscribeOperationEvents({
      operationId,
      onOpen: markLive,
      onMessage: (entry) => {
        const eventName = String(entry?.event || "").trim();
        markLive();
        if (eventName === "phase") {
          emit({ event: "phase", data: entry?.data || {} });
          applyPhase({
            phase: String(entry?.data?.phase || "").trim(),
            label: String(entry?.data?.label || "").trim(),
          });
          return;
        }
        if (eventName === "step") {
          emit({ event: "step", data: entry?.data || {} });
          return;
        }
        if (eventName === "done") {
          if (settleCalled) return;
          settleCalled = true;
          closeWithCleanup();
          resolve(entry?.data || {});
          return;
        }
        if (eventName === "error") {
          if (settleCalled) return;
          settleCalled = true;
          closeWithCleanup();
          const data = entry?.data || {};
          const error = new Error(String(data.error || "Could not create channel"));
          if (data.code) error.code = String(data.code);
          if (data.hint) error.hint = String(data.hint);
          if (data.rollback) error.rollback = String(data.rollback);
          reject(error);
        }
      },
      onError: (event) => {
        if (settleCalled) return;
        // A stream the browser has given up on (the operation is gone, or the
        // server refused the reconnect) cannot recover; one it is still
        // retrying gets the grace window.
        const gaveUp = event?.target?.readyState === kEventSourceClosed;
        if (!resumeOnDisconnect || gaveUp) {
          rejectStreamLost();
          return;
        }
        if (reconnectTimer) return;
        emit({ event: "connection", data: { state: "reconnecting" } });
        reconnectTimer = setTimeout(() => {
          reconnectTimer = null;
          rejectStreamLost();
        }, kChannelCreateReconnectGraceMs);
      },
    });
  });
};
