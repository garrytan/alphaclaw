import { describe, expect, it, vi } from "vitest";

vi.mock("../../lib/public/js/hooks/use-now-ms.js", () => ({ useNowMs: () => 20_000 }));

import { ChannelLoginModal } from "../../lib/public/js/components/channel-login-modal.js";
import { ActionButton } from "../../lib/public/js/components/action-button.js";
import { ConfirmDialog } from "../../lib/public/js/components/confirm-dialog.js";
import { InlineErrorChip } from "../../lib/public/js/components/inline-error-chip.js";
import { kLoginPhase, kSamePhoneHint } from "../../lib/public/js/components/channels/channel-login-model.js";

// Walks vnodes without a DOM renderer, rendering only the modal's own small
// presentational pieces so their markup can be asserted on.
const kOwnPieces = new Set(["QrStage", "StatusRow", "ScanSteps"]);
const collectNodes = (node, out = []) => {
  if (node == null || typeof node !== "object") return out;
  if (Array.isArray(node)) {
    for (const child of node) collectNodes(child, out);
    return out;
  }
  if (typeof node.type === "function" && kOwnPieces.has(node.type.name)) {
    return collectNodes(node.type(node.props), out);
  }
  out.push(node);
  if (node.props) collectNodes(node.props.children, out);
  return out;
};
const textOf = (node, out = []) => {
  if (typeof node === "string" || typeof node === "number") out.push(String(node));
  else if (Array.isArray(node)) for (const child of node) textOf(child, out);
  else if (node && typeof node === "object") {
    if (typeof node.type === "function" && kOwnPieces.has(node.type.name)) textOf(node.type(node.props), out);
    else if (node.props) textOf(node.props.children, out);
  }
  return out;
};

const kAccount = { id: "default", provider: "whatsapp", name: "WhatsApp" };
const kQr = "data:image/png;base64,AAAA";
const render = (login, actions = {}) => {
  const tree = ChannelLoginModal({ login: { account: kAccount, ...login }, actions });
  const nodes = collectNodes(tree);
  return {
    nodes,
    text: textOf(tree).join(""),
    images: nodes.filter((node) => node.type === "img"),
    buttons: nodes.filter((node) => node.type === ActionButton).map((node) => node.props),
    confirm: nodes.find((node) => node.type === ConfirmDialog)?.props,
  };
};

describe("frontend/ChannelLoginModal", () => {
  it("renders nothing until a login is open", () => {
    expect(ChannelLoginModal({ login: null })).toBeNull();
    expect(ChannelLoginModal({ login: { account: null, phase: kLoginPhase.idle } })).toBeNull();
  });

  it("shows the gateway's QR as an image with the steps to scan it", () => {
    const view = render({ phase: kLoginPhase.qr, qrDataUrl: kQr, expiresAtMs: 200_000 });

    expect(view.images).toHaveLength(1);
    expect(view.images[0].props).toMatchObject({ src: kQr, alt: "WhatsApp QR code to scan with your phone", width: "264", height: "264" });
    expect(view.text).toContain("Tap Link a device and point your phone at this code.");
    expect(view.nodes.filter((node) => node.type === "strong").map((node) => textOf(node).join(""))).toContain("Linked devices");
    expect(view.text).toContain(kSamePhoneHint);
    expect(view.buttons.map((button) => button.idleLabel)).toEqual(["Close"]);
  });

  it("announces the status label, never the ticking countdown", () => {
    const { nodes } = render({ phase: kLoginPhase.qr, qrDataUrl: kQr, expiresAtMs: 200_000 });
    const live = nodes.find((node) => node.props?.role === "status");
    const timer = nodes.find((node) => node.props?.role === "timer");

    expect(live.props["aria-live"]).toBe("polite");
    expect(textOf(live).join("")).toContain("Waiting for scan…");
    expect(textOf(live).join("")).not.toContain("Time left");
    expect(timer.props["aria-live"]).toBe("off");
    expect(textOf(timer).join("").trim()).toBe("Time left 3:00");
  });

  it("takes the code and the scan steps off screen whenever there is nothing to scan", () => {
    const cases = [
      [{ phase: kLoginPhase.starting }, "Asking WhatsApp for a fresh code."],
      [{ phase: kLoginPhase.starting, reconciling: true }, "Otherwise a new code appears."],
      [{ phase: kLoginPhase.waitingForGateway, error: { code: "gateway_restarting" } }, "Waiting for the gateway to restart…"],
      [{ phase: kLoginPhase.qr, qrDataUrl: kQr, expiresAtMs: 1 }, "Checking whether the code was scanned…"],
      [{ phase: kLoginPhase.expired, qrDataUrl: kQr }, "QR code expired"],
      [{ phase: kLoginPhase.failed, error: new Error("boom") }, "Couldn't get a QR code"],
      [{ phase: kLoginPhase.linked }, "WhatsApp linked"],
    ];
    for (const [login, expected] of cases) {
      const view = render(login);
      expect(view.images, login.phase).toHaveLength(0);
      expect(view.text, login.phase).not.toContain("Linked devices");
      expect(view.text, login.phase).not.toContain(kSamePhoneHint);
      expect(view.text, login.phase).toContain(expected);
    }
  });

  it("offers one next step per state and wires it to the right action", () => {
    const actions = { close: vi.fn(), refresh: vi.fn(), askRelink: vi.fn() };
    const labels = (login) => render(login, actions).buttons.map((button) => button.idleLabel);

    expect(labels({ phase: kLoginPhase.expired })).toEqual(["Close", "Refresh QR"]);
    expect(labels({ phase: kLoginPhase.failed, error: new Error("boom") })).toEqual(["Close", "Try again"]);
    expect(labels({ phase: kLoginPhase.linked })).toEqual(["Done"]);
    expect(labels({ phase: kLoginPhase.alreadyLinked })).toEqual(["Link a different phone…", "Done"]);

    render({ phase: kLoginPhase.expired }, actions).buttons.at(-1).onClick();
    expect(actions.refresh).toHaveBeenCalledTimes(1);
    render({ phase: kLoginPhase.linked }, actions).buttons.at(-1).onClick();
    expect(actions.close).toHaveBeenCalledTimes(1);
    render({ phase: kLoginPhase.alreadyLinked }, actions).buttons[0].onClick();
    expect(actions.askRelink).toHaveBeenCalledTimes(1);
  });

  it("shows a failure as an error chip beside the retry", () => {
    const error = Object.assign(new Error("This server could not reach WhatsApp."), { code: "whatsapp_unreachable" });
    const { nodes } = render({ phase: kLoginPhase.failed, error });
    expect(nodes.find((node) => node.type === InlineErrorChip).props.error).toBe(error);
  });

  it("asks in its own dialog before signing the linked phone out", () => {
    const actions = { confirmRelink: vi.fn(), cancelRelink: vi.fn() };

    expect(render({ phase: kLoginPhase.alreadyLinked }, actions).confirm.visible).toBe(false);
    expect(render({ phase: kLoginPhase.qr, qrDataUrl: kQr, confirmingRelink: true }, actions).confirm.visible).toBe(false);
    const { confirm } = render({ phase: kLoginPhase.alreadyLinked, confirmingRelink: true }, actions);
    expect(confirm).toMatchObject({
      visible: true,
      title: "Sign AlphaClaw out of WhatsApp?",
      confirmLabel: "Sign out and show QR",
      cancelLabel: "Keep current phone",
      confirmTone: "danger",
      onConfirm: actions.confirmRelink,
      onCancel: actions.cancelRelink,
    });
  });
});
