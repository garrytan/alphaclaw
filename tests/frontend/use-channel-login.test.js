import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Hook harness: state and refs live in per-call-index slots; effects run after
// each render when their deps changed, with their cleanups, like Preact.
vi.mock("preact/hooks", () => {
  const harness = { slots: [], cursor: 0, pending: [] };
  harness.beginRender = () => {
    harness.cursor = 0;
    harness.pending = [];
  };
  harness.reset = () => {
    for (const slot of harness.slots) slot?.cleanup?.();
    harness.slots = [];
    harness.cursor = 0;
    harness.pending = [];
  };
  harness.flushEffects = () => {
    for (const { index, effect, deps } of harness.pending.splice(0)) {
      harness.slots[index]?.cleanup?.();
      const cleanup = effect();
      harness.slots[index] = { deps, cleanup: typeof cleanup === "function" ? cleanup : null };
    }
  };
  const useState = (initialValue) => {
    const index = harness.cursor++;
    if (!(index in harness.slots)) {
      harness.slots[index] = typeof initialValue === "function" ? initialValue() : initialValue;
    }
    const setState = (next) => {
      harness.slots[index] = typeof next === "function" ? next(harness.slots[index]) : next;
    };
    return [harness.slots[index], setState];
  };
  const useRef = (initialValue = null) => {
    const index = harness.cursor++;
    if (!(index in harness.slots)) harness.slots[index] = { current: initialValue };
    return harness.slots[index];
  };
  const useEffect = (effect, deps) => {
    const index = harness.cursor++;
    const previous = harness.slots[index];
    const changed =
      !previous || !deps || deps.length !== previous.deps?.length || deps.some((dep, i) => dep !== previous.deps[i]);
    if (changed) harness.pending.push({ index, effect, deps });
  };
  return { useState, useRef, useEffect, useMemo: (factory) => factory(), useCallback: (fn) => fn, __harness: harness };
});

const intervals = [];
vi.mock("../../lib/public/js/hooks/use-visible-interval.js", () => ({
  useVisibleInterval: (callback, intervalMs, options = {}) => {
    intervals.push({ callback, intervalMs, enabled: options.enabled !== false });
  },
}));

vi.mock("../../lib/public/js/lib/api.js", () => ({
  runChannelAccountLogin: vi.fn(),
  waitChannelAccountLogin: vi.fn(),
}));

vi.mock("../../lib/public/js/components/toast.js", () => ({ showToast: vi.fn() }));

import * as preactHooks from "preact/hooks";
import * as api from "../../lib/public/js/lib/api.js";
import { showToast } from "../../lib/public/js/components/toast.js";
import { useChannelLogin } from "../../lib/public/js/components/channels/use-channel-login.js";
import { kLoginPhase } from "../../lib/public/js/components/channels/channel-login-model.js";

const harness = preactHooks.__harness;
const kAccount = { id: "default", provider: "whatsapp", name: "WhatsApp" };
const kQr = "data:image/png;base64,AAAA";
const kQr2 = "data:image/png;base64,BBBB";
const coded = (code, message = code) => Object.assign(new Error(message), { code, status: 503 });
const deferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};
const settle = async () => {
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
};

const props = { channelAccounts: [], defaultAgentId: "main", loadChannelAccounts: vi.fn(), onRefreshStatuses: vi.fn() };
const render = () => {
  intervals.length = 0;
  harness.beginRender();
  const result = useChannelLogin(props);
  harness.flushEffects();
  return result;
};
// Render and let pending promises settle until the hook has nothing left to
// do: one user-visible step (the long-poll starts from an effect, a render
// after the QR lands).
const step = async () => {
  for (let i = 0; i < 3; i += 1) {
    render();
    await settle();
  }
  return render();
};
const gatewayRetry = () => intervals.find((entry) => entry.intervalMs === 3000);
const expiryTick = () => intervals.find((entry) => entry.intervalMs === 1000);

describe("frontend/useChannelLogin", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Drop answers an earlier test queued but never used.
    api.runChannelAccountLogin.mockReset();
    api.waitChannelAccountLogin.mockReset();
    globalThis.window = { addEventListener: vi.fn(), removeEventListener: vi.fn() };
    harness.reset();
    // Park the long-poll by default so a test only sees the answers it sets up.
    api.waitChannelAccountLogin.mockImplementation(() => new Promise(() => {}));
  });

  afterEach(() => {
    render().loginActions.close();
    render();
    harness.reset();
    vi.useRealTimers();
    delete globalThis.window;
  });

  it("asks the gateway for a QR as soon as the modal opens, then long-polls with the code on screen", async () => {
    api.runChannelAccountLogin.mockResolvedValue({ state: "qr", qrDataUrl: kQr, sessionKey: "s1", expiresInMs: 180000 });

    render().openLogin(kAccount);
    expect(render().login.phase).toBe(kLoginPhase.starting);
    const { login } = await step();

    expect(api.runChannelAccountLogin).toHaveBeenCalledWith({ provider: "whatsapp", accountId: "default" });
    expect(login).toMatchObject({ phase: kLoginPhase.qr, qrDataUrl: kQr, sessionKey: "s1" });
    expect(login.expiresAtMs).toBeGreaterThan(Date.now() + 170_000);
    expect(api.waitChannelAccountLogin).toHaveBeenCalledWith(
      { provider: "whatsapp", accountId: "default", sessionKey: "s1", currentQrDataUrl: kQr },
      { signal: expect.any(AbortSignal) },
    );
  });

  it("swaps in a rotated QR and polls again with the new code", async () => {
    api.runChannelAccountLogin.mockResolvedValue({ state: "qr", qrDataUrl: kQr, expiresInMs: 180000 });
    api.waitChannelAccountLogin
      .mockResolvedValueOnce({ state: "waiting" })
      .mockResolvedValueOnce({ state: "qr", qrDataUrl: kQr2 });

    render().openLogin(kAccount);
    const { login } = await step();

    expect(login).toMatchObject({ phase: kLoginPhase.qr, qrDataUrl: kQr2 });
    expect(login.refreshedAtMs).toBeGreaterThan(0);
    expect(api.waitChannelAccountLogin.mock.calls.at(-1)[0]).toMatchObject({ currentQrDataUrl: kQr2 });
  });

  it("marks the account linked without restarting the gateway, and refreshes the channel list", async () => {
    api.runChannelAccountLogin.mockResolvedValue({ state: "qr", qrDataUrl: kQr, expiresInMs: 180000 });
    api.waitChannelAccountLogin.mockResolvedValueOnce({ state: "linked" });

    render().openLogin(kAccount);
    const { login } = await step();

    expect(login).toMatchObject({ phase: kLoginPhase.linked, qrDataUrl: "", account: kAccount });
    expect(showToast).toHaveBeenCalledWith("WhatsApp linked", "success");
    expect(props.loadChannelAccounts).toHaveBeenCalledTimes(1);
    expect(props.onRefreshStatuses).toHaveBeenCalledTimes(1);
    expect(api.waitChannelAccountLogin).toHaveBeenCalledTimes(1);
  });

  it("waits out a gateway that is still starting and fetches the QR on its own once it is up", async () => {
    api.runChannelAccountLogin
      .mockRejectedValueOnce(coded("gateway_starting", "The gateway is still starting."))
      .mockRejectedValueOnce(coded("whatsapp_loading"))
      .mockResolvedValueOnce({ state: "qr", qrDataUrl: kQr, expiresInMs: 180000 });

    render().openLogin(kAccount);
    let { login } = await step();
    expect(login.phase).toBe(kLoginPhase.waitingForGateway);
    expect(login.error.code).toBe("gateway_starting");
    expect(gatewayRetry().enabled).toBe(true);

    gatewayRetry().callback();
    ({ login } = await step());
    expect(login.phase).toBe(kLoginPhase.waitingForGateway);
    expect(login.error.code).toBe("whatsapp_loading");

    gatewayRetry().callback();
    ({ login } = await step());
    expect(login).toMatchObject({ phase: kLoginPhase.qr, qrDataUrl: kQr, error: null });
    expect(gatewayRetry().enabled).toBe(false);
    expect(api.runChannelAccountLogin).toHaveBeenCalledTimes(3);
  });

  it("stops waiting for the gateway after four minutes and offers a retry", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    api.runChannelAccountLogin.mockRejectedValue(coded("gateway_restarting", "The gateway is restarting."));

    render().openLogin(kAccount);
    expect((await step()).login.phase).toBe(kLoginPhase.waitingForGateway);

    vi.setSystemTime(Date.now() + 4 * 60 * 1000 + 1);
    gatewayRetry().callback();
    const { login } = await step();
    expect(login.phase).toBe(kLoginPhase.failed);
    expect(login.error.message).toBe("The gateway is restarting.");
    expect(api.runChannelAccountLogin).toHaveBeenCalledTimes(1);
  });

  it("shows any other failure as an error to retry, with nothing forced", async () => {
    api.runChannelAccountLogin.mockRejectedValueOnce(Object.assign(new Error("WhatsApp login failed."), { code: "login_failed", status: 502 }));

    render().openLogin(kAccount);
    let { login, loginActions } = await step();
    expect(login.phase).toBe(kLoginPhase.failed);
    expect(gatewayRetry().enabled).toBe(false);

    api.runChannelAccountLogin.mockResolvedValueOnce({ state: "qr", qrDataUrl: kQr, expiresInMs: null });
    loginActions.refresh();
    ({ login } = await step());
    expect(login).toMatchObject({ phase: kLoginPhase.qr, expiresAtMs: null });
    expect(api.runChannelAccountLogin.mock.calls.every(([payload]) => payload.force === undefined)).toBe(true);
  });

  it("goes back to waiting for the gateway when it restarts in the middle of pairing", async () => {
    api.runChannelAccountLogin.mockResolvedValue({ state: "qr", qrDataUrl: kQr, expiresInMs: 180000 });
    api.waitChannelAccountLogin.mockRejectedValueOnce(coded("gateway_restarting"));

    render().openLogin(kAccount);
    const { login } = await step();

    expect(login).toMatchObject({ phase: kLoginPhase.waitingForGateway, qrDataUrl: "" });
    expect(gatewayRetry().enabled).toBe(true);
  });

  it("expires the code when the gateway says so, and a plain refresh forces nothing", async () => {
    api.runChannelAccountLogin.mockResolvedValue({ state: "qr", qrDataUrl: kQr, expiresInMs: 180000 });
    api.waitChannelAccountLogin.mockResolvedValueOnce({ state: "expired", reason: "expired" });
    render().openLogin(kAccount);
    expect((await step()).login).toMatchObject({ phase: kLoginPhase.expired, qrDataUrl: "" });
    expect(api.runChannelAccountLogin).toHaveBeenCalledTimes(1);

    render().loginActions.refresh();
    expect((await step()).login.phase).toBe(kLoginPhase.qr);
    expect(api.runChannelAccountLogin.mock.calls.every(([payload]) => payload.force === undefined)).toBe(true);
  });

  it("asks the gateway whether the scan went through when the pairing ended unheard, and reports it linked", async () => {
    const check = deferred();
    api.runChannelAccountLogin
      .mockResolvedValueOnce({ state: "qr", qrDataUrl: kQr, expiresInMs: 180000 })
      .mockReturnValueOnce(check.promise);
    api.waitChannelAccountLogin.mockResolvedValueOnce({ state: "expired", reason: "no_active_login" });
    render().openLogin(kAccount);
    expect((await step()).login).toMatchObject({ phase: kLoginPhase.starting, reconciling: true, qrDataUrl: "" });

    check.resolve({ state: "already_linked" });
    expect((await step()).login.phase).toBe(kLoginPhase.linked);
    expect(showToast).toHaveBeenCalledWith("WhatsApp linked", "success");
    expect(props.loadChannelAccounts).toHaveBeenCalledTimes(1);
    expect(api.runChannelAccountLogin).toHaveBeenCalledTimes(2);
    expect(api.runChannelAccountLogin.mock.calls.every(([payload]) => payload.force === undefined)).toBe(true);
  });

  it("shows a new code when that check finds the account unlinked, and calls a second silent ending expired", async () => {
    api.runChannelAccountLogin
      .mockResolvedValueOnce({ state: "qr", qrDataUrl: kQr, expiresInMs: 180000 })
      .mockResolvedValueOnce({ state: "qr", qrDataUrl: kQr2, expiresInMs: 180000 });
    const second = deferred();
    api.waitChannelAccountLogin
      .mockResolvedValueOnce({ state: "expired", reason: "no_active_login" })
      .mockReturnValueOnce(second.promise);
    render().openLogin(kAccount);
    await step();
    expect((await step()).login).toMatchObject({ phase: kLoginPhase.qr, qrDataUrl: kQr2, reconciled: true });

    second.resolve({ state: "expired", reason: "no_active_login" });
    expect((await step()).login.phase).toBe(kLoginPhase.expired);
    expect(api.runChannelAccountLogin).toHaveBeenCalledTimes(2);
  });

  it("keeps listening when the countdown reaches zero, so a last-second scan still links", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const wait = deferred();
    api.runChannelAccountLogin.mockResolvedValue({ state: "qr", qrDataUrl: kQr, expiresInMs: 180000 });
    api.waitChannelAccountLogin.mockReturnValueOnce(wait.promise);
    render().openLogin(kAccount);
    expect((await step()).login.phase).toBe(kLoginPhase.qr);
    expect(expiryTick()).toBeUndefined();

    vi.setSystemTime(Date.now() + 180_001);
    expect((await step()).login.phase).toBe(kLoginPhase.qr);
    expect(api.waitChannelAccountLogin).toHaveBeenCalledTimes(1);
    expect(api.waitChannelAccountLogin.mock.calls[0][1].signal.aborted).toBe(false);

    wait.resolve({ state: "linked" });
    expect((await step()).login.phase).toBe(kLoginPhase.linked);
    expect(showToast).toHaveBeenCalledWith("WhatsApp linked", "success");
  });

  it("keeps the countdown in step with what the gateway reports on each poll", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    api.runChannelAccountLogin.mockResolvedValue({ state: "qr", qrDataUrl: kQr, expiresInMs: 180000 });
    api.waitChannelAccountLogin
      .mockResolvedValueOnce({ state: "waiting", expiresInMs: 150000 })
      .mockResolvedValueOnce({ state: "qr", qrDataUrl: kQr2, expiresInMs: 120000 })
      .mockResolvedValueOnce({ state: "waiting", expiresInMs: null });
    render().openLogin(kAccount);
    const { login } = await step();
    expect(login).toMatchObject({ phase: kLoginPhase.qr, qrDataUrl: kQr2, expiresAtMs: Date.now() + 120000 });
  });

  it("only signs a linked session out after an explicit confirmation", async () => {
    api.runChannelAccountLogin.mockResolvedValueOnce({ state: "already_linked" });
    render().openLogin(kAccount);
    let { login, loginActions } = await step();
    expect(login.phase).toBe(kLoginPhase.alreadyLinked);
    expect(props.loadChannelAccounts).toHaveBeenCalledTimes(1);
    expect(props.onRefreshStatuses).toHaveBeenCalledTimes(1);
    expect(showToast).not.toHaveBeenCalled();

    loginActions.askRelink();
    ({ login, loginActions } = render());
    expect(login.confirmingRelink).toBe(true);
    loginActions.cancelRelink();
    expect(render().login.confirmingRelink).toBe(false);
    expect(api.runChannelAccountLogin).toHaveBeenCalledTimes(1);

    api.runChannelAccountLogin.mockResolvedValueOnce({ state: "qr", qrDataUrl: kQr, expiresInMs: 180000 });
    render().loginActions.confirmRelink();
    ({ login } = await step());
    expect(api.runChannelAccountLogin).toHaveBeenLastCalledWith({ provider: "whatsapp", accountId: "default", force: true });
    expect(login.phase).toBe(kLoginPhase.qr);
  });

  it("asks for the sign-out once: a retry after a gateway restart never repeats it", async () => {
    api.runChannelAccountLogin
      .mockResolvedValueOnce({ state: "already_linked" })
      .mockRejectedValueOnce(coded("gateway_restarting"))
      .mockResolvedValueOnce({ state: "qr", qrDataUrl: kQr, expiresInMs: 180000 });
    render().openLogin(kAccount);
    await step();

    render().loginActions.confirmRelink();
    expect((await step()).login).toMatchObject({ phase: kLoginPhase.waitingForGateway, relink: true });
    expect(api.runChannelAccountLogin).toHaveBeenLastCalledWith({ provider: "whatsapp", accountId: "default", force: true });
    gatewayRetry().callback();
    const { login } = await step();

    expect(api.runChannelAccountLogin).toHaveBeenLastCalledWith({ provider: "whatsapp", accountId: "default" });
    expect(login).toMatchObject({ phase: kLoginPhase.qr, relink: false });
  });

  it("asks again before signing out when a retried relink finds the account still linked", async () => {
    api.runChannelAccountLogin
      .mockResolvedValueOnce({ state: "already_linked" })
      .mockRejectedValueOnce(coded("gateway_restarting"))
      .mockResolvedValueOnce({ state: "already_linked" });
    render().openLogin(kAccount);
    await step();
    render().loginActions.confirmRelink();
    await step();
    gatewayRetry().callback();
    const { login } = await step();

    expect(login).toMatchObject({ phase: kLoginPhase.alreadyLinked, confirmingRelink: true, relink: false });
    expect(api.runChannelAccountLogin.mock.calls.filter(([payload]) => payload.force === true)).toHaveLength(1);
  });

  it("sends nothing for a relink that sat in a hidden tab past the wait limit", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    api.runChannelAccountLogin
      .mockResolvedValueOnce({ state: "already_linked" })
      .mockRejectedValueOnce(coded("gateway_restarting", "The gateway is restarting."));
    render().openLogin(kAccount);
    await step();
    render().loginActions.confirmRelink();
    expect((await step()).login.phase).toBe(kLoginPhase.waitingForGateway);

    vi.setSystemTime(Date.now() + 60 * 60 * 1000);
    gatewayRetry().callback();
    const { login } = await step();
    expect(login.phase).toBe(kLoginPhase.failed);
    expect(login.error.message).toBe("The gateway is restarting.");
    expect(api.runChannelAccountLogin).toHaveBeenCalledTimes(2);
  });

  it("takes over a sign-out still in flight when the page remounts, instead of asking a second time", async () => {
    const forced = deferred();
    api.runChannelAccountLogin
      .mockResolvedValueOnce({ state: "already_linked" })
      .mockReturnValueOnce(forced.promise);
    render().openLogin(kAccount);
    await step();
    render().loginActions.confirmRelink();
    expect(render().login).toMatchObject({ phase: kLoginPhase.starting, relink: true });

    harness.reset();
    expect((await step()).login.phase).toBe(kLoginPhase.starting);
    expect(api.runChannelAccountLogin).toHaveBeenCalledTimes(2);

    forced.resolve({ state: "qr", qrDataUrl: kQr, expiresInMs: 180000 });
    const { login } = await step();
    expect(login).toMatchObject({ phase: kLoginPhase.qr, qrDataUrl: kQr });
    expect(api.runChannelAccountLogin).toHaveBeenCalledTimes(2);
    expect(api.waitChannelAccountLogin).toHaveBeenCalledTimes(1);
  });

  it("asks again without the sign-out when the request finished while the page was away", async () => {
    const forced = deferred();
    api.runChannelAccountLogin
      .mockResolvedValueOnce({ state: "already_linked" })
      .mockReturnValueOnce(forced.promise)
      .mockResolvedValueOnce({ state: "already_linked" });
    render().openLogin(kAccount);
    await step();
    render().loginActions.confirmRelink();
    render();

    harness.slots.forEach((slot) => slot?.cleanup?.());
    forced.reject(new Error("network down"));
    await settle();
    harness.reset();
    const { login } = await step();
    expect(api.runChannelAccountLogin).toHaveBeenCalledTimes(3);
    expect(api.runChannelAccountLogin).toHaveBeenLastCalledWith({ provider: "whatsapp", accountId: "default" });
    expect(login).toMatchObject({ phase: kLoginPhase.alreadyLinked, confirmingRelink: true });
  });

  it("drops a late answer after the modal was closed, and aborts the long-poll", async () => {
    const start = deferred();
    api.runChannelAccountLogin.mockReturnValueOnce(start.promise);
    render().openLogin(kAccount);
    render().loginActions.close();
    start.resolve({ state: "qr", qrDataUrl: kQr, expiresInMs: 180000 });
    expect((await step()).login).toMatchObject({ phase: kLoginPhase.idle, account: null, qrDataUrl: "" });

    api.runChannelAccountLogin.mockResolvedValueOnce({ state: "qr", qrDataUrl: kQr, expiresInMs: 180000 });
    render().openLogin(kAccount);
    await step();
    const { signal } = api.waitChannelAccountLogin.mock.calls.at(-1)[1];
    expect(signal.aborted).toBe(false);
    render().loginActions.close();
    render();
    expect(signal.aborted).toBe(true);
  });

  it("opens for the configured WhatsApp account when the pairing page asks for the QR", async () => {
    api.runChannelAccountLogin.mockResolvedValue({ state: "qr", qrDataUrl: kQr, expiresInMs: 180000 });
    props.channelAccounts = [{ channel: "whatsapp", accounts: [{ id: "work", name: "Work phone", boundAgentId: "main" }] }];
    render();
    const [, handler] = globalThis.window.addEventListener.mock.calls.find(([name]) => name === "alphaclaw:open-whatsapp-qr");

    handler();
    const { login } = await step();

    expect(login.account).toMatchObject({ id: "work", provider: "whatsapp" });
    expect(api.runChannelAccountLogin).toHaveBeenCalledWith({ provider: "whatsapp", accountId: "work" });
    props.channelAccounts = [];
  });
});
