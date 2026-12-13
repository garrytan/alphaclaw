import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("preact/compat", () => ({ createPortal: (children) => children }));

// Collect-only hook harness (see gateway-card.test.js).
vi.mock("preact/hooks", () => {
  const harness = { slots: [], cursor: 0, effects: [] };
  harness.beginRender = () => {
    harness.cursor = 0;
    harness.effects = [];
  };
  harness.reset = () => {
    harness.slots = [];
    harness.cursor = 0;
    harness.effects = [];
  };
  const useState = (initialValue) => {
    const index = harness.cursor++;
    if (!(index in harness.slots)) {
      harness.slots[index] =
        typeof initialValue === "function" ? initialValue() : initialValue;
    }
    const setState = (next) => {
      harness.slots[index] =
        typeof next === "function" ? next(harness.slots[index]) : next;
    };
    return [harness.slots[index], setState];
  };
  const useRef = (initialValue = null) => {
    const index = harness.cursor++;
    if (!(index in harness.slots)) {
      harness.slots[index] = { current: initialValue };
    }
    return harness.slots[index];
  };
  const useMemo = (factory) => factory();
  const useCallback = (fn) => fn;
  const useEffect = (effect) => {
    harness.effects.push(effect);
  };
  return { useState, useRef, useMemo, useCallback, useEffect, __harness: harness };
});

import * as preactHooks from "preact/hooks";
import {
  GlobalRestartBanner,
  buildGlobalBannerModel,
  kAlphaclawRestartingBannerText,
  kReconnectingBannerText,
  kRestartRequiredBannerText,
  kUnreachableBannerText,
  nextLocalOccurrence,
} from "../../lib/public/js/components/global-restart-banner.js";
import { gatewayShellStore } from "../../lib/public/js/components/restart-progress-card.js";
import { ActionButton } from "../../lib/public/js/components/action-button.js";

const harness = preactHooks.__harness;

const expandTree = (node) => {
  if (node == null || typeof node !== "object") return node;
  if (Array.isArray(node)) return node.map(expandTree);
  const out = { type: node.type, props: { ...(node.props || {}) } };
  if (typeof node.type === "function") {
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

const findAllByType = (tree, type) =>
  collectNodes(tree).filter((vnode) => vnode.type === type);

const collectText = (node, out = []) => {
  if (typeof node === "string" || typeof node === "number") {
    out.push(String(node));
    return out;
  }
  if (Array.isArray(node)) {
    for (const child of node) collectText(child, out);
    return out;
  }
  if (node && typeof node === "object") {
    if (node.props) collectText(node.props.children, out);
    if (node.rendered) collectText(node.rendered, out);
  }
  return out;
};

const treeText = (tree) => collectText(tree).join(" ").replace(/\s+/g, " ");

const renderBanner = (props = {}) => {
  harness.beginRender();
  return expandTree(GlobalRestartBanner(props));
};

const kRunningOperation = {
  operationId: "op-1",
  startedAt: Date.now() - 5000,
  phase: "running",
  steps: [
    { name: "stopping", label: "Stopping gateway", status: "running" },
    { name: "stopping", label: "Stopping gateway", status: "done" },
    { name: "launching", label: "Starting gateway", status: "running" },
  ],
  error: null,
};

describe("frontend/global-restart-banner (demoted)", () => {
  beforeEach(() => {
    harness.reset();
    gatewayShellStore.reset();
  });

  it("restart-required: passive announcement + view deep-link + dismiss, NO restart button", () => {
    const dismiss = vi.fn();
    gatewayShellStore.publish({
      restartRequired: true,
      actions: { dismissRestartBanner: dismiss },
    });
    const tree = renderBanner({ visible: true, onRestart: vi.fn() });
    const text = treeText(tree);
    expect(text).toContain(kRestartRequiredBannerText);

    // Demotion: no action button that triggers a restart, anywhere.
    const actionButtons = findAllByType(tree, ActionButton);
    expect(
      actionButtons.filter((vnode) =>
        /restart/i.test(String(vnode.props.idleLabel || "")),
      ),
    ).toEqual([]);

    const viewLink = findAllByType(tree, "a").find(
      (vnode) => vnode.props.href === "#/home",
    );
    expect(viewLink).toBeTruthy();
    expect(collectText(viewLink).join(" ")).toContain("view");

    const dismissButton = findAllByType(tree, "button").find(
      (vnode) => vnode.props["aria-label"] === "Dismiss restart banner",
    );
    expect(dismissButton).toBeTruthy();
    dismissButton.props.onclick();
    expect(dismiss).toHaveBeenCalledTimes(1);

    // Announcement, not interaction: the banner is a status live region.
    const root = collectNodes(tree).find(
      (vnode) => vnode.props?.role === "status",
    );
    expect(root).toBeTruthy();
  });

  it("while an operation runs: the current phase sentence (never a step count) with view link and no buttons", () => {
    gatewayShellStore.publish({
      restartRequired: true,
      restartOperation: kRunningOperation,
    });
    const tree = renderBanner({ visible: true });
    const text = treeText(tree);
    expect(text).toContain("Restarting: starting OpenClaw");
    expect(text).not.toMatch(/step \d+\/\d+/);
    expect(
      findAllByType(tree, "a").find((vnode) => vnode.props.href === "#/home"),
    ).toBeTruthy();
    expect(findAllByType(tree, ActionButton)).toEqual([]);
    expect(
      findAllByType(tree, "button").filter(
        (vnode) => vnode.props["aria-label"] === "Dismiss restart banner",
      ),
    ).toEqual([]);
  });

  it("unresolved failure: passive failure announcement with view link", () => {
    gatewayShellStore.publish({
      restartOperation: {
        ...kRunningOperation,
        phase: "failed",
        error: { message: "boom", hint: null, code: null },
      },
    });
    const tree = renderBanner({ visible: false });
    expect(treeText(tree)).toContain("Gateway restart failed");
    expect(
      findAllByType(tree, "a").find((vnode) => vnode.props.href === "#/home"),
    ).toBeTruthy();
  });

  it("reconnecting supersedes the restart slot", () => {
    gatewayShellStore.publish({
      restartRequired: true,
      connectivityMode: "reconnecting",
    });
    const tree = renderBanner({ visible: true });
    const text = treeText(tree);
    expect(text).toContain(kReconnectingBannerText);
    expect(text).not.toContain(kRestartRequiredBannerText);
  });

  it("unreachable: escape-hatch copy plus a manual Retry button", () => {
    const retryConnect = vi.fn();
    gatewayShellStore.publish({
      connectivityMode: "unreachable",
      actions: { retryConnect },
    });
    const tree = renderBanner({});
    expect(treeText(tree)).toContain(kUnreachableBannerText);
    const retry = findAllByType(tree, ActionButton).find(
      (vnode) => vnode.props.idleLabel === "Retry",
    );
    expect(retry).toBeTruthy();
    retry.props.onClick();
    expect(retryConnect).toHaveBeenCalledTimes(1);
  });

  it("AlphaClaw self-restart shows the restarting banner", () => {
    gatewayShellStore.publish({ connectivityMode: "alphaclaw_restarting" });
    expect(treeText(renderBanner({}))).toContain(kAlphaclawRestartingBannerText);
  });

  it("renders nothing when there is nothing to announce", () => {
    harness.beginRender();
    expect(GlobalRestartBanner({ visible: false })).toBeNull();
  });

  it("buildGlobalBannerModel picks connectivity over operation over required", () => {
    expect(
      buildGlobalBannerModel({
        shell: {
          connectivityMode: "unreachable",
          restartOperation: kRunningOperation,
          restartRequired: true,
        },
      }).kind,
    ).toBe("unreachable");
    expect(
      buildGlobalBannerModel({
        shell: {
          connectivityMode: "online",
          restartOperation: kRunningOperation,
          restartRequired: true,
        },
      }).kind,
    ).toBe("operation");
    expect(
      buildGlobalBannerModel({
        shell: { connectivityMode: "online", restartRequired: true },
      }).kind,
    ).toBe("required");
    expect(
      buildGlobalBannerModel({ shell: { connectivityMode: "online" } }),
    ).toBeNull();
  });

  it("the banner phase follows the server sequence: plugins → asking → stopping → starting → readiness → ready", () => {
    const emitted = [];
    const textAfter = (event) => {
      emitted.push(event);
      return buildGlobalBannerModel({
        shell: { connectivityMode: "online", restartOperation: { ...kRunningOperation, steps: [...emitted] } },
      }).text;
    };
    expect(
      buildGlobalBannerModel({
        shell: {
          connectivityMode: "online",
          restartOperation: { ...kRunningOperation, steps: [{ name: "__requesting", label: "Contacting AlphaClaw…", status: "running" }] },
        },
      }).text,
    ).toBe("Restarting: contacting AlphaClaw…");
    expect(
      buildGlobalBannerModel({ shell: { connectivityMode: "online", restartOperation: { ...kRunningOperation, steps: [] } } }).text,
    ).toBe("Restart in progress");
    expect(textAfter({ name: "preparing_plugins", status: "running" })).toBe("Restarting: checking plugins (gateway still running)");
    expect(textAfter({ name: "preparing_plugins", status: "skipped" })).toBe("Restarting: checking plugins (gateway still running)");
    expect(textAfter({ name: "stopping", status: "running", detail: { phase: "asking", activeWork: 2 } })).toBe(
      "Restarting: asking OpenClaw to finish its current work (2 tasks)",
    );
    expect(textAfter({ name: "stopping", status: "running", detail: { phase: "forcing", graceSeconds: 10 } })).toBe(
      "Restarting: OpenClaw didn't stop in 10s, forcing it (active work may be interrupted)",
    );
    expect(textAfter({ name: "stopping", status: "done", detail: { how: "sigkill" } })).toBe(
      "Restarting: OpenClaw didn't stop in 10s, forcing it (active work may be interrupted)",
    );
    expect(textAfter({ name: "launching", status: "running" })).toBe("Restarting: starting OpenClaw");
    expect(textAfter({ name: "waiting_ready", status: "running", detail: { phase: "lock_wait" } })).toBe(
      "Restarting: waiting for OpenClaw's state lock (another OpenClaw process is finishing)",
    );
    expect(textAfter({ name: "waiting_ready", status: "running" })).toBe("Restarting: checking readiness");
    expect(textAfter({ name: "ready", status: "done" })).toBe("Restarting: OpenClaw is ready");
  });

  it("is kind-aware for Retry upgrade and points at the upgrade alert at the lowest precedence", () => {
    const upgrade = { kind: "openclaw_upgrade", operationId: "u" };
    expect(buildGlobalBannerModel({ shell: { restartOperation: { ...upgrade, phase: "running", steps: [{ name: "upgrading_data", status: "running" }] } } }).text).toBe(
      "Upgrading OpenClaw data: running OpenClaw's doctor --fix (gateway stopped)",
    );
    expect(buildGlobalBannerModel({ shell: { restartOperation: { ...upgrade, phase: "failed" } } }).text).toBe("OpenClaw's data upgrade retry failed");
    expect(buildGlobalBannerModel({ shell: { restartOperation: { ...upgrade, phase: "succeeded", upgrade: { doctor: "failed" } } } }).text).toBe(
      "The gateway is running again, but OpenClaw's data upgrade didn't finish",
    );
    const alert = { kind: "failed", headline: "OpenClaw's data upgrade didn't finish" };
    expect(buildGlobalBannerModel({ shell: { upgradeAlert: alert } })).toEqual({ kind: "upgrade", text: alert.headline, showView: true });
    // Restart-required outranks it; the admin-only snapshot notice never shows.
    expect(buildGlobalBannerModel({ shell: { upgradeAlert: alert, restartRequired: true } }).kind).toBe("required");
    expect(buildGlobalBannerModel({ shell: { upgradeAlert: { kind: "snapshotless", headline: "x" } } })).toBeNull();
  });

  describe("pending since and Restart at <time> (ALPH-39)", () => {
    const kHourMs = 60 * 60 * 1000;
    const findTimes = (tree) => findAllByType(tree, "time");
    const findActionButton = (tree, label) =>
      findAllByType(tree, ActionButton).find((vnode) => vnode.props.idleLabel === label);

    it("shows each reason with a relative pending-since and the absolute time on hover", () => {
      const since = Date.now() - 2 * kHourMs;
      gatewayShellStore.publish({
        restartRequired: true,
        restartReasons: [{ code: "env_vars_changed", label: "Environment variables changed", addedAt: since + 1000, since }],
      });
      const tree = renderBanner({ visible: true });
      expect(treeText(tree)).toContain("Environment variables changed · pending since 2h ago");
      const [time] = findTimes(tree);
      expect(time.props.datetime).toBe(new Date(since).toISOString());
      expect(time.props.title).toMatch(/\d{4}/);
    });

    it("an admin picks a local time and schedules the next occurrence of it; nothing restarts now", async () => {
      const scheduleRestart = vi.fn(async () => true);
      gatewayShellStore.publish({
        restartRequired: true,
        identityRole: "admin",
        restartReasons: [{ code: "env_vars_changed", label: "Environment variables changed", addedAt: Date.now(), since: Date.now() }],
        actions: { scheduleRestart },
      });
      let tree = renderBanner({ visible: true });
      expect(findAllByType(tree, "input")).toEqual([]);
      findActionButton(tree, "Schedule…").props.onClick();

      tree = renderBanner({ visible: true });
      const [input] = findAllByType(tree, "input");
      expect(input.props.type).toBe("time");
      input.props.onInput({ currentTarget: { value: "04:30" } });
      tree = renderBanner({ visible: true });
      const before = Date.now();
      await findActionButton(tree, "Schedule").props.onClick();
      expect(scheduleRestart).toHaveBeenCalledTimes(1);
      const at = Date.parse(scheduleRestart.mock.calls[0][0]);
      expect(at).toBe(nextLocalOccurrence("04:30", before));
      expect(new Date(at).getHours()).toBe(4);
      expect(new Date(at).getMinutes()).toBe(30);
      expect(at).toBeGreaterThan(before);
      expect(at - before).toBeLessThanOrEqual(24 * kHourMs);
      // Saved: the picker closes.
      tree = renderBanner({ visible: true });
      expect(findAllByType(tree, "input")).toEqual([]);
    });

    it("shows the scheduled time with a cancel control, and members see it read-only", () => {
      const cancelScheduledRestart = vi.fn();
      const at = Date.now() + 3 * kHourMs;
      const reasons = [{ code: "config_file_edited", label: "Configuration file edited", addedAt: Date.now(), since: Date.now() }];
      gatewayShellStore.publish({
        restartRequired: true,
        identityRole: "admin",
        restartReasons: reasons,
        restartSchedule: { at, createdAt: Date.now() },
        actions: { cancelScheduledRestart },
      });
      let tree = renderBanner({ visible: true });
      expect(treeText(tree)).toMatch(/Restart scheduled for .+ \(\s*in (2|3)h\s*\)/);
      expect(findActionButton(tree, "Schedule…")).toBeUndefined();
      findActionButton(tree, "Cancel schedule").props.onClick();
      expect(cancelScheduledRestart).toHaveBeenCalledTimes(1);

      harness.reset();
      gatewayShellStore.reset();
      gatewayShellStore.publish({ restartRequired: true, identityRole: "member", restartReasons: reasons, restartSchedule: { at, createdAt: Date.now() } });
      tree = renderBanner({ visible: true });
      expect(treeText(tree)).toContain("Restart scheduled for");
      expect(findActionButton(tree, "Cancel schedule")).toBeUndefined();
      expect(findActionButton(tree, "Schedule…")).toBeUndefined();
    });

    it("only server-side reasons can be scheduled (a browse-only restart flag has none)", () => {
      expect(buildGlobalBannerModel({ shell: {}, visible: true }).canSchedule).toBe(false);
    });

    it("nextLocalOccurrence picks today when the time is still ahead, else tomorrow, and rejects junk", () => {
      const now = new Date(2026, 9, 25, 14, 0, 0).getTime();
      expect(nextLocalOccurrence("15:00", now)).toBe(new Date(2026, 9, 25, 15, 0, 0).getTime());
      expect(nextLocalOccurrence("14:00", now)).toBe(new Date(2026, 9, 26, 14, 0, 0).getTime());
      expect(nextLocalOccurrence("03:00", now)).toBe(new Date(2026, 9, 26, 3, 0, 0).getTime());
      expect(nextLocalOccurrence("25:00", now)).toBeNull();
      expect(nextLocalOccurrence("", now)).toBeNull();
    });
  });
});
