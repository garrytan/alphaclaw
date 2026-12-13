import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("preact/compat", () => ({ createPortal: (children) => children }));

vi.mock("preact/hooks", () => {
  const harness = { slots: [], cursor: 0 };
  harness.beginRender = () => { harness.cursor = 0; };
  harness.reset = () => { harness.slots = []; harness.cursor = 0; };
  const useState = (init) => {
    const idx = harness.cursor++;
    if (!(idx in harness.slots)) {
      harness.slots[idx] = typeof init === "function" ? init() : init;
    }
    const set = (next) => {
      harness.slots[idx] = typeof next === "function" ? next(harness.slots[idx]) : next;
    };
    return [harness.slots[idx], set];
  };
  const useRef = (init = null) => {
    const idx = harness.cursor++;
    if (!(idx in harness.slots)) harness.slots[idx] = { current: init };
    return harness.slots[idx];
  };
  const useEffect = () => {};
  const useCallback = (fn) => fn;
  const useMemo = (fn) => fn();
  return { useState, useRef, useEffect, useCallback, useMemo, __harness: harness };
});

import * as hooks from "preact/hooks";
import { gatewayShellStore } from "../../lib/public/js/components/restart-progress-card.js";
import {
  GlobalRestartBanner,
  buildGlobalBannerModel,
} from "../../lib/public/js/components/global-restart-banner.js";
import { ActionButton } from "../../lib/public/js/components/action-button.js";
import { ConfirmDialog } from "../../lib/public/js/components/confirm-dialog.js";
import {
  restartGatewayAsync,
  cancelScheduledGatewayRestart,
} from "../../lib/public/js/lib/api/gateway.js";
import { computeToastDurationMs } from "../../lib/public/js/components/toast.js";

const collect = (node, out = []) => {
  if (!node || typeof node !== "object") return out;
  if (Array.isArray(node)) {
    for (const child of node) collect(child, out);
    return out;
  }
  out.push(node);
  if (node.props?.children) collect(node.props.children, out);
  return out;
};

const textOf = (node) => {
  if (node == null || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join("");
  if (typeof node === "object" && node.props?.children !== undefined) return textOf(node.props.children);
  return "";
};

const renderBanner = (props = {}) => {
  hooks.__harness.beginRender();
  return GlobalRestartBanner(props);
};

describe("frontend/deferred-restart UI, API protocol v2 & R159 toast floor", () => {
  beforeEach(() => {
    hooks.__harness.reset();
    gatewayShellStore.publish({
      gatewayState: "running",
      gatewayRunning: true,
      restartRequired: false,
      restartInProgress: false,
      restartReasons: [],
      restartSchedule: null,
      deferredRestart: null,
      activeOperation: null,
      lastOperation: null,
      canControlRestarts: true,
      upgradeAlert: null,
      actions: {},
    });
  });

  it("renders waiting deferred restart banner with admin Cancel + Restart now ConfirmDialog, and read-only for members", () => {
    const cancelDeferredRestart = vi.fn();
    const overrideDeferredRestart = vi.fn();
    gatewayShellStore.publish({
      gatewayState: "running",
      gatewayRunning: true,
      restartRequired: true,
      restartReasons: [{ code: "env_vars_changed", label: "Env vars changed", since: Date.now() - 60_000 }],
      deferredRestart: {
        active: true,
        mode: "idle",
        state: "waiting",
        queueId: "rq_ui_1",
        queuedAt: Date.now() - 120_000,
        quietMs: 600_000,
        longWaitWarning: true,
        blockedBy: ["recent_human_activity"],
        lastCheck: {
          checkedAt: Date.now() - 5_000,
          quiet: false,
          blockedBy: ["recent_human_activity"],
          quietRemainingMs: 480_000,
        },
        requestedBy: { principal: "agent", source: "agent:restart" },
      },
      canControlRestarts: true,
      actions: { cancelDeferredRestart, overrideDeferredRestart },
    });

    const model = buildGlobalBannerModel({ shell: gatewayShellStore.get(), visible: true });
    expect(model.kind).toBe("deferred");

    let tree = renderBanner({ visible: true });
    const fullText = textOf(tree);
    expect(fullText).toContain("Waiting 6h+");
    expect(fullText).toContain("Waiting for 10 quiet minutes");
    expect(fullText).toContain("Recent conversation activity");
    expect(fullText).toContain("Still waiting — review blockers below or override only when ready.");

    const buttons = collect(tree).filter((n) => n.type === ActionButton);
    const labels = buttons.map((b) => b.props.idleLabel);
    expect(labels).toContain("Cancel queued restart");
    expect(labels).toContain("Override wait & restart now");

    // Clicking "Override wait & restart now" opens ConfirmDialog — NEVER fires forceRestartNow immediately!
    const restartNowBtn = buttons.find((b) => b.props.idleLabel === "Override wait & restart now");
    restartNowBtn.props.onClick();
    expect(overrideDeferredRestart).not.toHaveBeenCalled();

    tree = renderBanner({ visible: true });
    const dialog = collect(tree).find((n) => n.type === ConfirmDialog);
    expect(dialog?.props?.visible).toBe(true);
    dialog.props.onConfirm();
    expect(overrideDeferredRestart).toHaveBeenCalledTimes(1);

    // Clicking "Cancel restart" passes the conditional queueId
    const cancelBtn = collect(tree).find((n) => n.type === ActionButton && n.props.idleLabel === "Cancel queued restart");
    cancelBtn.props.onClick();
    expect(cancelDeferredRestart).toHaveBeenCalledWith("rq_ui_1");

    // Member (canControlRestarts: false) sees status read-only with ZERO mutation buttons
    hooks.__harness.reset();
    gatewayShellStore.publish({ canControlRestarts: false });
    const memberTree = renderBanner({ visible: true });
    expect(textOf(memberTree)).toContain("Waiting 6h+");
    expect(collect(memberTree).filter((n) => n.type === ActionButton)).toEqual([]);

    // Active timed schedule remains visible even when restartRequired is false
    const schedModel = buildGlobalBannerModel({
      shell: {
        restartRequired: false,
        restartReasons: [],
        restartSchedule: { at: Date.now() + 3_600_000, createdAt: Date.now() },
        canControlRestarts: true,
      },
      visible: false,
    });
    expect(schedModel?.kind).toBe("required");
    expect(schedModel?.schedule?.at).toBeTruthy();
  });

  it("sends X-AlphaClaw-Restart-Protocol: 2 and X-AlphaClaw-Client: setup-ui on restartGatewayAsync and enforces F12 notStarted", async () => {
    const fetchMock = vi.fn(async () => ({
      ok: false,
      status: 409,
      json: async () => ({
        ok: false,
        code: "client_refresh_required",
        error: "Refresh tab",
        hint: "Reload",
        sideEffects: "none",
      }),
    }));
    const origFetch = globalThis.fetch;
    globalThis.fetch = fetchMock;
    try {
      let caught = null;
      try {
        await restartGatewayAsync({ when: "idle" });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeTruthy();
      expect(caught.notStarted).toBe(true);
      expect(caught.code).toBe("client_refresh_required");

      const [url, init] = fetchMock.mock.calls[0];
      expect(url).toBe("/api/gateway/restart?async=1");
      const hdr = (name) =>
        typeof init.headers?.get === "function" ? init.headers.get(name) : init.headers?.[name];
      expect(hdr("X-AlphaClaw-Restart-Protocol")).toBe("2");
      expect(hdr("X-AlphaClaw-Client")).toBe("setup-ui");
      expect(JSON.parse(init.body)).toMatchObject({ when: "idle" });

      // F12: 409 with sideEffects: "unknown" / restartStatus: "interrupted" MUST set notStarted: false
      fetchMock.mockResolvedValueOnce({
        ok: false,
        status: 409,
        json: async () => ({
          ok: false,
          code: "interrupted",
          error: "Outcome uncertain",
          sideEffects: "unknown",
          restartStatus: "interrupted",
        }),
      });
      let caughtUnknown = null;
      try {
        await restartGatewayAsync({ when: "idle" });
      } catch (err) {
        caughtUnknown = err;
      }
      expect(caughtUnknown.notStarted).toBe(false);
      expect(caughtUnknown.restartStatus).toBe("interrupted");

      fetchMock.mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ ok: true, cancelled: true, queueId: "rq_7" }),
      });
      await cancelScheduledGatewayRestart("rq_7");
      expect(fetchMock.mock.calls[2][0]).toBe("/api/gateway/restart/schedule?queueId=rq_7");
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("enforces R159 reading-time duration floor on toast notifications", () => {
    // gstack-timing-ok: pure duration-floor contract calculation (R159), not wall-clock sleep
    expect(computeToastDurationMs("Saved", 2000)).toBeGreaterThanOrEqual(4000);
    const longMsg = "Gateway restart is queued and will run once active work finishes and chat has been quiet for 10 minutes";
    const words = longMsg.trim().split(/\s+/).length;
    // gstack-timing-ok: pure duration-floor contract calculation (R159), not wall-clock sleep
    expect(computeToastDurationMs(longMsg, 3000)).toBeGreaterThanOrEqual(words * 400 + 2000);
  });
});
