import { describe, expect, it } from "vitest";

import {
  buildLoginView,
  isGatewayWaitError,
  kLoginPhase,
  kScanSteps,
} from "../../lib/public/js/components/channels/channel-login-model.js";
import { formatCountdownClock } from "../../lib/public/js/lib/format.js";

describe("frontend/channel login model", () => {
  it("waits out a restarting or still-loading gateway instead of treating it as an error", () => {
    for (const code of ["gateway_restarting", "gateway_starting", "whatsapp_loading", "whatsapp_settling"]) {
      expect(isGatewayWaitError({ code })).toBe(true);
    }
    for (const error of [{ code: "login_failed" }, { code: "qr_timeout" }, new Error("Failed to fetch"), null]) {
      expect(isGatewayWaitError(error)).toBe(false);
    }
  });

  it("shows the QR with a waiting pill and a live countdown", () => {
    const view = buildLoginView({ phase: kLoginPhase.qr, expiresAtMs: 200_000, nowMs: 39_000 });
    expect(view.showQr).toBe(true);
    expect(view.showSteps).toBe(true);
    expect(view.pill).toEqual({ tone: "accent", label: "Waiting for scan…", busy: true });
    expect(view.countdown).toEqual({ label: "Time left 2:41", urgent: false });
    expect(buildLoginView({ phase: kLoginPhase.qr, expiresAtMs: 200_000, nowMs: 175_000 }).countdown).toEqual({
      label: "Time left 0:25",
      urgent: true,
    });
  });

  it("at zero, waits for the gateway's word instead of showing a dead code or calling it expired", () => {
    const view = buildLoginView({ phase: kLoginPhase.qr, expiresAtMs: 200_000, nowMs: 200_000 });
    expect(view.showQr).toBeUndefined();
    expect(view.showSteps).toBeUndefined();
    expect(view.countdown).toBeUndefined();
    expect(view.stage).toEqual({ tone: "accent", busy: true, title: "Checking whether the code was scanned…" });
    expect(view.pill.label).toBe("Checking…");
    expect(view.primary).toBeUndefined();
    expect(buildLoginView({ phase: kLoginPhase.qr, expiresAtMs: 200_000, nowMs: 199_999 }).showQr).toBe(true);
  });

  it("says it is checking, not generating, while it finds out how an unheard pairing ended", () => {
    const view = buildLoginView({ phase: kLoginPhase.starting, reconciling: true });
    expect(view.stage).toEqual({ tone: "accent", busy: true, title: "Checking whether the code was scanned…" });
    expect(view.primary).toBeUndefined();
    expect(buildLoginView({ phase: kLoginPhase.starting }).stage.title).toBe("Generating QR code…");
  });

  it("shows no countdown when the server does not know when the code expires", () => {
    expect(buildLoginView({ phase: kLoginPhase.qr, expiresAtMs: null, nowMs: 1 }).countdown).toBeNull();
  });

  it("flags a rotated QR for a few seconds, then goes back to waiting", () => {
    const fresh = buildLoginView({ phase: kLoginPhase.qr, refreshedAtMs: 10_000, nowMs: 12_000 });
    expect(fresh.pill).toEqual({ tone: "accent", label: "QR refreshed", busy: false });
    const later = buildLoginView({ phase: kLoginPhase.qr, refreshedAtMs: 10_000, nowMs: 15_000 });
    expect(later.pill.label).toBe("Waiting for scan…");
  });

  it("names what it is waiting for while the gateway comes up, with no action to take", () => {
    const copy = {
      gateway_restarting: "Waiting for the gateway to restart…",
      gateway_starting: "Waiting for the gateway to finish starting…",
      whatsapp_loading: "Waiting for WhatsApp to load in the gateway…",
      whatsapp_settling: "Waiting for WhatsApp to finish saving…",
    };
    for (const [code, title] of Object.entries(copy)) {
      const view = buildLoginView({ phase: kLoginPhase.waitingForGateway, error: { code } });
      expect(view.stage.title).toBe(title);
      expect(view.stage.busy).toBe(true);
      expect(view.pill).toEqual({ tone: "accent", label: "Waiting for gateway…", busy: false });
      expect(view.body).toMatch(/appears here on its own/);
      expect(view.primary).toBeUndefined();
    }
  });

  it("offers one clear next step per settled state", () => {
    expect(buildLoginView({ phase: kLoginPhase.starting })).toMatchObject({
      pill: { label: "Generating QR…" },
      stage: { busy: true },
    });
    expect(buildLoginView({ phase: kLoginPhase.linked })).toMatchObject({
      pill: { tone: "ok", label: "Linked" },
      primary: { action: "close", label: "Done" },
    });
    expect(buildLoginView({ phase: kLoginPhase.alreadyLinked })).toMatchObject({
      pill: { tone: "ok", label: "Already linked" },
      secondary: { action: "relink" },
      primary: { action: "close", label: "Done" },
    });
    expect(buildLoginView({ phase: kLoginPhase.expired })).toMatchObject({
      pill: { tone: "warn", label: "QR expired" },
      stage: { tone: "warn", title: "QR code expired" },
      primary: { action: "refresh", label: "Refresh QR" },
    });
    expect(buildLoginView({ phase: kLoginPhase.failed })).toMatchObject({
      pill: { tone: "bad", label: "Login failed" },
      stage: { tone: "bad", title: "Couldn't get a QR code" },
      primary: { action: "refresh", label: "Try again" },
    });
    expect(buildLoginView({ phase: kLoginPhase.idle })).toEqual({ pill: null });
  });

  it("shows the scan steps and the code only while there is a code to scan", () => {
    for (const phase of [
      kLoginPhase.starting,
      kLoginPhase.waitingForGateway,
      kLoginPhase.expired,
      kLoginPhase.failed,
      kLoginPhase.linked,
      kLoginPhase.alreadyLinked,
    ]) {
      const view = buildLoginView({ phase });
      expect(view.showSteps).toBeUndefined();
      expect(view.showQr).toBeUndefined();
    }
  });

  it("walks the operator through WhatsApp's Linked devices flow", () => {
    expect(kScanSteps).toHaveLength(3);
    const labels = kScanSteps.flat().filter(Array.isArray).flat();
    expect(labels).toEqual(["WhatsApp", "Settings", "⋮", "Linked devices", "Link a device"]);
    expect(kScanSteps.map((step) => step.flat().join(""))).toEqual([
      "Open WhatsApp on your phone.",
      "Go to Settings on iPhone, or the ⋮ menu on Android, then Linked devices.",
      "Tap Link a device and point your phone at this code.",
    ]);
  });

  it("formats the countdown as a clock that only reads 0:00 at zero", () => {
    expect(formatCountdownClock(180_000)).toBe("3:00");
    expect(formatCountdownClock(160_400)).toBe("2:41");
    expect(formatCountdownClock(7_000)).toBe("0:07");
    expect(formatCountdownClock(1)).toBe("0:01");
    expect(formatCountdownClock(0)).toBe("0:00");
    expect(formatCountdownClock(-5)).toBe("0:00");
    expect(formatCountdownClock(undefined)).toBe("0:00");
  });
});
