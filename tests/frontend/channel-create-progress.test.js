import { beforeEach, describe, expect, it, vi } from "vitest";

// Collect-only hook harness (see restart-progress-card.test.js).
vi.mock("preact/hooks", () => {
  const harness = { slots: [], cursor: 0, effects: [] };
  harness.reset = () => {
    harness.slots = [];
    harness.cursor = 0;
    harness.effects = [];
  };
  const useState = (initialValue) => {
    const index = harness.cursor++;
    if (!(index in harness.slots)) {
      harness.slots[index] = typeof initialValue === "function" ? initialValue() : initialValue;
    }
    return [harness.slots[index], () => {}];
  };
  const useRef = (initialValue = null) => ({ current: initialValue });
  const useMemo = (factory) => factory();
  const useCallback = (fn) => fn;
  const useEffect = (effect) => {
    harness.effects.push(effect);
  };
  return { useState, useRef, useMemo, useCallback, useEffect, __harness: harness };
});

import * as preactHooks from "preact/hooks";
import {
  ChannelCreateNotice,
  ChannelCreateProgress,
} from "../../lib/public/js/components/channels/create-progress/index.js";
import {
  __resetChannelCreateStoreForTests,
  isChannelCreateWatched,
} from "../../lib/public/js/components/channels/create-progress/store.js";
import {
  applyChannelCreateEvent,
  createChannelCreateOperation,
  settleChannelCreateFailure,
  settleChannelCreateSuccess,
} from "../../lib/public/js/components/channels/create-progress/model.js";
import { ActionButton } from "../../lib/public/js/components/action-button.js";
import { InlineErrorChip } from "../../lib/public/js/components/inline-error-chip.js";

const harness = preactHooks.__harness;
const kT0 = Date.parse("2026-12-09T19:00:00.000Z");

const expandTree = (node) => {
  if (node == null || typeof node !== "object") return node;
  if (Array.isArray(node)) return node.map(expandTree);
  const out = { type: node.type, props: { ...(node.props || {}) } };
  if (typeof node.type === "function" && node.type !== ActionButton && node.type !== InlineErrorChip) {
    try {
      out.rendered = expandTree(node.type(node.props || {}));
    } catch {
      out.rendered = null;
    }
  }
  if (out.props.children !== undefined) {
    out.props = { ...out.props, children: expandTree(out.props.children) };
  }
  return out;
};
const collectNodes = (node, out = []) => {
  if (node == null || typeof node !== "object") return out;
  if (Array.isArray(node)) {
    for (const child of node) collectNodes(child, out);
    return out;
  }
  out.push(node);
  if (node.props) collectNodes(node.props.children, out);
  if (node.rendered) collectNodes(node.rendered, out);
  return out;
};
const collectText = (node, out = []) => {
  if (typeof node === "string" || typeof node === "number") out.push(String(node));
  else if (Array.isArray(node)) for (const child of node) collectText(child, out);
  else if (node && typeof node === "object") {
    if (node.props) collectText(node.props.children, out);
    if (node.rendered) collectText(node.rendered, out);
  }
  return out;
};
const render = (props) => {
  harness.reset();
  const tree = expandTree(ChannelCreateProgress(props));
  const nodes = collectNodes(tree);
  return {
    tree,
    text: collectText(tree).join(" ").replace(/\s+/g, " "),
    buttons: nodes.filter((node) => node.type === ActionButton).map((node) => node.props),
    chip: nodes.find((node) => node.type === InlineErrorChip)?.props || null,
    steps: nodes.filter((node) => node.type === "li").map((node) => [node.props["data-step"], node.props["data-state"]]),
    links: nodes.filter((node) => node.type === "a").map((node) => node.props.href),
  };
};

const event = (kind, name, offsetMs, extra = {}) => ({
  entry: { event: kind, data: { [kind === "phase" ? "phase" : "name"]: name, at: kT0 + offsetMs, ...extra } },
  at: kT0 + offsetMs,
});
const runTo = (events) =>
  events.reduce(
    (operation, { entry, at }) => applyChannelCreateEvent(operation, entry, at),
    createChannelCreateOperation({ provider: "whatsapp", startedAt: kT0 }),
  );
const kRestarting = [
  event("phase", "saving", 100),
  event("phase", "installing", 1000),
  event("phase", "restarting", 20_000),
  event("step", "stopping", 20_100, { status: "running", detail: { phase: "asking", graceSeconds: 180 } }),
];

describe("frontend/channel create progress panel", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(kT0 + 26_000);
  });

  it("renders nothing without an operation", () => {
    harness.reset();
    expect(ChannelCreateProgress({ operation: null })).toBeNull();
  });

  it("shows the live step list with a Hide button while the add runs", () => {
    const onClose = vi.fn();
    const view = render({ operation: runTo(kRestarting), onClose });
    expect(view.steps).toEqual([
      ["save", "done"],
      ["register", "done"],
      ["stop", "active"],
      ["start", "pending"],
      ["ready", "pending"],
    ]);
    expect(view.text).toContain("Step 3 of 5");
    expect(view.text).toContain("Total 26s");
    expect(view.text).toContain("Asking OpenClaw to pause its current work and stop (up to 3 min).");
    expect(view.text).toContain("A gateway restart usually takes 30 to 90 seconds");
    expect(view.text).toContain("hide this window; the add keeps going and the page shows its progress.");
    expect(view.links).toEqual([]);
    expect(view.text).toContain("Stop gateway : In progress");
    expect(view.buttons.map((button) => button.idleLabel)).toEqual(["Hide"]);
    view.buttons[0].onClick();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("keeps Hide off until the channel is saved, and says when it becomes available", () => {
    const onClose = vi.fn();
    const view = render({
      operation: runTo([event("phase", "saving", 100), event("phase", "installing", 1000)]),
      onClose,
    });
    expect(view.steps.slice(0, 3)).toEqual([
      ["save", "done"],
      ["register", "active"],
      ["stop", "pending"],
    ]);
    expect(view.buttons.map((button) => [button.idleLabel, button.disabled])).toEqual([["Hide", true]]);
    expect(view.text).toContain("You can hide this window once the channel is saved.");
    expect(view.text).not.toContain("the add keeps going and the page shows its progress");
  });

  it("offers no way out of the window during an overdue install, only the explanation", () => {
    vi.setSystemTime(kT0 + 90_000);
    const view = render({
      operation: runTo([event("phase", "saving", 100), event("phase", "installing", 1000, { budgetMs: 180_000 })]),
    });
    expect(view.text).toContain("Taking longer than usual.");
    expect(view.links).toEqual([]);
    expect(view.buttons.map((button) => [button.idleLabel, button.disabled])).toEqual([["Hide", true]]);
  });

  it("says the stream is reconnecting without stopping the list", () => {
    const operation = applyChannelCreateEvent(
      runTo(kRestarting),
      { event: "connection", data: { state: "reconnecting" } },
      kT0 + 25_000,
    );
    const view = render({ operation });
    expect(view.text).toContain("Reconnecting to AlphaClaw.");
    expect(view.text).toContain("The add keeps running on the server.");
    expect(view.steps[2]).toEqual(["stop", "active"]);
  });

  it("offers Link WhatsApp as the primary action once the gateway is ready", () => {
    const onLinkAccount = vi.fn();
    const operation = settleChannelCreateSuccess(
      runTo(kRestarting),
      { ok: true, channel: "whatsapp", restart: { durationMs: 40_000, downtimeMs: 31_000 } },
      kT0 + 60_000,
    );
    const view = render({ operation, onLinkAccount });
    expect(view.steps.every(([, state]) => state === "done")).toBe(true);
    expect(view.text).toContain("Gateway ready.");
    expect(view.text).toContain("Total 1m 0s");
    expect(view.text).toContain("Select Link WhatsApp to show a QR code");
    expect(view.buttons.map((button) => [button.idleLabel, button.tone])).toEqual([
      ["Done", "secondary"],
      ["Link WhatsApp", "primary"],
    ]);
    view.buttons[1].onClick();
    expect(onLinkAccount).toHaveBeenCalledTimes(1);
  });

  it("sends a page that cannot show the QR dialog to Channels", () => {
    const onClose = vi.fn();
    global.window = { location: { hash: "#/agents/main" } };
    const operation = settleChannelCreateSuccess(runTo(kRestarting), { ok: true, channel: "whatsapp" }, kT0 + 60_000);
    const view = render({ operation, onClose });
    expect(view.text).toContain("Open Channels, then choose Link WhatsApp (QR) in the WhatsApp row's menu.");
    expect(view.buttons.map((button) => [button.idleLabel, button.tone])).toEqual([
      ["Done", "secondary"],
      ["Open Channels", "primary"],
    ]);
    view.buttons[1].onClick();
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(global.window.location.hash).toBe("/channels");
  });

  it("makes Done the primary action when nothing can be linked", () => {
    const telegram = kRestarting.reduce(
      (operation, { entry, at }) => applyChannelCreateEvent(operation, entry, at),
      createChannelCreateOperation({ provider: "telegram", startedAt: kT0 }),
    );
    const operation = settleChannelCreateSuccess(telegram, { ok: true }, kT0 + 60_000);
    const view = render({ operation });
    expect(view.text).toContain("send your Telegram bot a direct message");
    expect(view.buttons.map((button) => [button.idleLabel, button.tone])).toEqual([["Done", "primary"]]);
  });

  it("keeps a saved channel and offers Restart gateway when trying again is the remedy", () => {
    const onRestartGateway = vi.fn();
    const operation = settleChannelCreateSuccess(
      runTo(kRestarting),
      {
        ok: true,
        gatewayRestartFailed: true,
        restartFailure: { code: "stop_refused", error: "Nothing was stopped.", hint: "The old gateway is still running." },
      },
      kT0 + 240_000,
    );
    const view = render({ operation, onRestartGateway, onBackToForm: vi.fn() });
    expect(view.steps[2]).toEqual(["stop", "failed"]);
    expect(view.text).toContain("Restart stopped at step 3 of 5.");
    expect(view.chip).toEqual({
      headline: "The channel is saved, so you don't need to add it again. The gateway restart did not finish.",
      error: { message: "Nothing was stopped.", hint: "The old gateway is still running." },
    });
    expect(view.links).toEqual(["#/health"]);
    expect(view.buttons.map((button) => button.idleLabel)).toEqual(["Close", "Restart gateway"]);
    view.buttons[1].onClick();
    expect(onRestartGateway).toHaveBeenCalledTimes(1);
  });

  it("points at the gateway's status, not another restart, while it is still starting", () => {
    const onClose = vi.fn();
    const onRestartGateway = vi.fn();
    global.window = { location: { hash: "#/channels" } };
    const operation = settleChannelCreateSuccess(
      runTo(kRestarting),
      {
        ok: true,
        gatewayRestartFailed: true,
        restartFailure: { code: "ready_timeout", error: "OpenClaw started but wasn't ready in time." },
      },
      kT0 + 240_000,
    );
    const view = render({ operation, onClose, onRestartGateway });
    expect(view.buttons.map((button) => [button.idleLabel, button.tone])).toEqual([
      ["Close", "secondary"],
      ["Check gateway status", "primary"],
    ]);
    view.buttons[1].onClick();
    expect(onRestartGateway).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(global.window.location.hash).toBe("/health");
  });

  it("falls back to the gateway's status on a page that cannot restart it", () => {
    global.window = { location: { hash: "#/agents/main" } };
    const operation = settleChannelCreateSuccess(
      runTo(kRestarting),
      { ok: true, gatewayRestartFailed: true, restartFailure: { code: "stop_refused", error: "Nothing was stopped." } },
      kT0 + 240_000,
    );
    const view = render({ operation });
    expect(view.buttons.map((button) => button.idleLabel)).toEqual(["Close", "Check gateway status"]);
  });

  it("returns to the form after a refused add", () => {
    const onBackToForm = vi.fn();
    const operation = settleChannelCreateFailure(
      runTo(kRestarting.slice(0, 2)),
      new Error("OpenClaw refused the add"),
      kT0 + 9000,
    );
    const view = render({ operation, onBackToForm, onRestartGateway: vi.fn() });
    expect(view.steps[1]).toEqual(["register", "failed"]);
    expect(view.chip.headline).toBe("Couldn't add WhatsApp to OpenClaw.");
    expect(view.text).toContain("Failed at step 2 of 5.");
    expect(view.chip.error.message).toBe("OpenClaw refused the add");
    expect(view.buttons.map((button) => button.idleLabel)).toEqual(["Close", "Back to form"]);
    view.buttons[1].onClick();
    expect(onBackToForm).toHaveBeenCalledTimes(1);
  });

  it("sends the operator to the channel list, not the form, when the undo did not finish", () => {
    const onClose = vi.fn();
    const onBackToForm = vi.fn();
    global.window = { location: { hash: "#/agents/main" } };
    const operation = settleChannelCreateFailure(
      runTo(kRestarting.slice(0, 2)),
      Object.assign(new Error("OpenClaw refused the add"), { rollback: "incomplete" }),
      kT0 + 9000,
    );
    const view = render({ operation, onClose, onBackToForm });
    expect(view.chip.error.hint).toBe(
      "AlphaClaw could not undo every part of this change. Check the Channels list before you try again.",
    );
    expect(view.buttons.map((button) => [button.idleLabel, button.tone])).toEqual([["Check channels", "primary"]]);
    view.buttons[0].onClick();
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(global.window.location.hash).toBe("/channels");
  });

  it("offers only a refresh when the progress stream is lost", () => {
    const lost = Object.assign(new Error("Channel operation stream disconnected"), { code: "stream_lost" });
    const operation = settleChannelCreateFailure(runTo(kRestarting), lost, kT0 + 90_000);
    const view = render({ operation, onBackToForm: vi.fn(), onRestartGateway: vi.fn() });
    expect(view.steps[2]).toEqual(["stop", "unknown"]);
    expect(view.text).toContain("Stop gateway : Unknown");
    expect(view.text).toContain("Connection lost at step 3 of 5.");
    expect(view.buttons.map((button) => button.idleLabel)).toEqual(["Refresh channels"]);
  });

  it("shows an overdue step as a labelled warning with the logs link in the footer", () => {
    vi.setSystemTime(kT0 + 200_000);
    const starting = [
      ...kRestarting,
      event("step", "launching", 30_000, { status: "running" }),
    ];
    const view = render({ operation: runTo(starting) });
    expect(view.text).toContain("Taking longer than usual.");
    expect(view.text).toContain("AlphaClaw reports what went wrong if OpenClaw does not start.");
    expect(view.text).not.toContain("usually takes 30 to 90 seconds");
    expect(view.text).toContain("Agents pause until the gateway is ready.");
    expect(view.links).toEqual(["#/health"]);
  });

  it("shows sub-second work as under a second instead of rounding it up", () => {
    vi.setSystemTime(kT0 + 1400);
    const view = render({ operation: runTo([event("phase", "saving", 100), event("phase", "installing", 600)]) });
    expect(view.text).toContain("<1s");
    expect(view.text).toContain("Total 1s");
  });

  it("registers as a viewer while mounted so the page knows the outcome was seen", () => {
    __resetChannelCreateStoreForTests();
    render({ operation: runTo(kRestarting) });
    expect(isChannelCreateWatched()).toBe(false);
    const cleanups = harness.effects.map((effect) => effect());
    expect(isChannelCreateWatched()).toBe(true);
    for (const cleanup of cleanups) if (typeof cleanup === "function") cleanup();
    expect(isChannelCreateWatched()).toBe(false);
  });
});

describe("frontend/channel create notice", () => {
  const renderNotice = (props) => {
    harness.reset();
    const tree = expandTree(ChannelCreateNotice(props));
    if (!tree) return null;
    const nodes = collectNodes(tree);
    return {
      text: collectText(tree).join(" ").replace(/\s+/g, " "),
      buttons: nodes.filter((node) => node.type === ActionButton).map((node) => node.props),
    };
  };

  it("renders nothing without an operation", () => {
    expect(renderNotice({ operation: null })).toBeNull();
  });

  it("keeps a hidden add visible on the page with a way back to its progress", () => {
    const onShow = vi.fn();
    const notice = renderNotice({ operation: runTo(kRestarting), onShow });
    expect(notice.text).toContain("Adding WhatsApp channel");
    expect(notice.text).toContain("Step 3 of 5: stop gateway");
    expect(notice.buttons.map((button) => button.idleLabel)).toEqual(["Show progress"]);
    notice.buttons[0].onClick();
    expect(onShow).toHaveBeenCalledTimes(1);
  });

  it("keeps an unseen failure on the page until it is opened", () => {
    const operation = settleChannelCreateFailure(runTo(kRestarting.slice(0, 2)), new Error("refused"), kT0 + 9000);
    const notice = renderNotice({ operation });
    expect(notice.text).toContain("Couldn't add WhatsApp channel");
    expect(notice.text).toContain("Couldn't add WhatsApp to OpenClaw.");
    expect(notice.buttons.map((button) => button.idleLabel)).toEqual(["View details"]);
  });
});
