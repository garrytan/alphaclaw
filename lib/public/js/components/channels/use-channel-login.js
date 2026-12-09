import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import {
  runChannelAccountLogin,
  waitChannelAccountLogin,
} from "../../lib/api.js";
import { useVisibleInterval } from "../../hooks/use-visible-interval.js";
import {
  isImplicitDefaultAccount,
  resolveChannelAccountLabel,
} from "../../lib/channel-accounts.js";
import { getChannelMeta } from "../../lib/channel-registry.js";
import { showToast } from "../toast.js";
import { kOpenWhatsappQrEvent } from "../../lib/ui-events.js";
import {
  isGatewayWaitError,
  kGatewayWaitLimitMs,
  kGatewayWaitRetryMs,
  kLoginPhase,
} from "./channel-login-model.js";

const kIdleLogin = Object.freeze({
  account: null,
  phase: kLoginPhase.idle,
  qrDataUrl: "",
  sessionKey: "",
  expiresAtMs: null,
  refreshedAtMs: null,
  error: null,
  gatewayWaitSinceMs: null,
  confirmingRelink: false,
  // The person confirmed linking a different phone. The sign-out itself is
  // asked for once, on that click; a retry never repeats it, and brings the
  // confirmation back if the account turns out to be still linked.
  relink: false,
  // The gateway stopped waiting on the code without this modal hearing how
  // (the scan may have completed and its answer been lost): the start in
  // flight asks which. `reconciled` marks a code that came out of that check,
  // so a second silent ending reads as expired instead of asking forever.
  reconciling: false,
  reconciled: false,
  // Which request produced the code on screen: a new code gets its own long-poll.
  scanRun: null,
});

const kWaitBlipLimit = 3;
const kWaitBlipPauseMs = 2000;

// The modal's state outlives a remount of the Channels page, and so does a
// start request still in flight: the new instance takes its answer instead of
// asking a second time.
let kPreservedChannelLogin = null;
let kStartInFlight = null;

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// WhatsApp QR pairing against the gateway's own login: ask for a QR, then
// long-poll until the phone links, the code rotates, or it expires. A gateway
// that is restarting or still loading WhatsApp is waited out, never shown as
// an error.
export const useChannelLogin = ({
  channelAccounts,
  defaultAgentId,
  loadChannelAccounts,
  onRefreshStatuses,
}) => {
  const [login, setLoginState] = useState(() => kPreservedChannelLogin || kIdleLogin);
  const loginRef = useRef(login);
  // Bumped on every open, restart and close: an answer from an older run is dropped.
  const runRef = useRef(0);
  const startRunRef = useRef(null);
  const afterLinkRef = useRef({});
  afterLinkRef.current = { loadChannelAccounts, onRefreshStatuses };

  const setLogin = useCallback((next) => {
    const value = typeof next === "function" ? next(loginRef.current) : next;
    loginRef.current = value;
    kPreservedChannelLogin = value.account ? value : null;
    setLoginState(value);
  }, []);

  // The Channels row behind the modal has to agree with what the modal says.
  const refreshChannelRows = useCallback(() => {
    const { loadChannelAccounts: reload, onRefreshStatuses: refresh } = afterLinkRef.current;
    Promise.all([Promise.resolve(reload?.()), Promise.resolve(refresh?.())]).catch(() => {});
  }, []);

  const markLinked = useCallback(() => {
    setLogin((current) => ({
      ...kIdleLogin,
      account: current.account,
      phase: kLoginPhase.linked,
    }));
    showToast("WhatsApp linked", "success");
    refreshChannelRows();
  }, [refreshChannelRows, setLogin]);

  const requestQr = useCallback(
    async ({ force = false, adopt = false } = {}) => {
      const { account, reconciling } = loginRef.current;
      const run = runRef.current;
      if (!account || startRunRef.current === run) return;
      startRunRef.current = run;
      const request =
        (adopt && kStartInFlight) ||
        runChannelAccountLogin({
          provider: account.provider,
          accountId: account.id,
          ...(force ? { force: true } : {}),
        });
      kStartInFlight = request;
      try {
        const result = await request;
        if (run !== runRef.current) return;
        if (result?.state === "linked" || (reconciling && result?.state === "already_linked")) {
          markLinked();
        } else if (result?.state === "already_linked") {
          setLogin((current) => ({
            ...kIdleLogin,
            account: current.account,
            phase: kLoginPhase.alreadyLinked,
            confirmingRelink: current.relink && !force,
          }));
          refreshChannelRows();
        } else if (result?.state === "qr" && result.qrDataUrl) {
          setLogin((current) => ({
            ...kIdleLogin,
            account: current.account,
            phase: kLoginPhase.qr,
            qrDataUrl: result.qrDataUrl,
            sessionKey: String(result.sessionKey || ""),
            expiresAtMs: Number.isFinite(result.expiresInMs)
              ? Date.now() + result.expiresInMs
              : null,
            reconciled: reconciling,
            scanRun: run,
          }));
        } else {
          throw new Error("The gateway did not return a QR code.");
        }
      } catch (error) {
        if (run !== runRef.current) return;
        setLogin((current) => {
          const waitingSince = current.gatewayWaitSinceMs ?? Date.now();
          const keepWaiting =
            isGatewayWaitError(error) && Date.now() - waitingSince < kGatewayWaitLimitMs;
          return {
            ...kIdleLogin,
            account: current.account,
            phase: keepWaiting ? kLoginPhase.waitingForGateway : kLoginPhase.failed,
            error,
            gatewayWaitSinceMs: keepWaiting ? waitingSince : null,
            relink: current.relink,
            reconciling: keepWaiting && current.reconciling,
          };
        });
      } finally {
        if (kStartInFlight === request) kStartInFlight = null;
        if (startRunRef.current === run) startRunRef.current = null;
      }
    },
    [markLinked, refreshChannelRows, setLogin],
  );

  const beginLogin = useCallback(
    (account, { force = false, relink = force, reconciling = false } = {}) => {
      runRef.current += 1;
      setLogin({ ...kIdleLogin, account, phase: kLoginPhase.starting, relink, reconciling });
      requestQr({ force });
    },
    [requestQr, setLogin],
  );

  const openLogin = useCallback((account) => beginLogin(account), [beginLogin]);

  const closeLogin = useCallback(() => {
    runRef.current += 1;
    setLogin(kIdleLogin);
  }, [setLogin]);

  const refreshLogin = useCallback(() => {
    const { account, relink } = loginRef.current;
    if (account) beginLogin(account, { relink });
  }, [beginLogin]);

  const askRelink = useCallback(() => {
    setLogin((current) => ({ ...current, confirmingRelink: true }));
  }, [setLogin]);

  const cancelRelink = useCallback(() => {
    setLogin((current) => ({ ...current, confirmingRelink: false }));
  }, [setLogin]);

  const confirmRelink = useCallback(() => {
    if (loginRef.current.account) beginLogin(loginRef.current.account, { force: true });
  }, [beginLogin]);

  // Asks again while the gateway comes up, but only inside the wait limit: a
  // tab that was hidden for an hour stops and offers "Try again" instead.
  const retryGatewayWait = useCallback(() => {
    const { gatewayWaitSinceMs } = loginRef.current;
    if (
      Number.isFinite(gatewayWaitSinceMs) &&
      Date.now() - gatewayWaitSinceMs >= kGatewayWaitLimitMs
    ) {
      setLogin((current) => ({
        ...kIdleLogin,
        account: current.account,
        phase: kLoginPhase.failed,
        error: current.error,
        relink: current.relink,
      }));
      return;
    }
    requestQr();
  }, [requestQr, setLogin]);

  // A remount lands here with the preserved state: pick an interrupted
  // request back up, and drop late answers once this instance is gone.
  useEffect(() => {
    const { phase } = loginRef.current;
    if (phase === kLoginPhase.starting) requestQr({ adopt: true });
    if (phase === kLoginPhase.waitingForGateway) retryGatewayWait();
    return () => {
      runRef.current += 1;
    };
  }, []);

  useVisibleInterval(retryGatewayWait, kGatewayWaitRetryMs, {
    enabled: login.phase === kLoginPhase.waitingForGateway,
  });

  // The gateway decides when a code has expired or been scanned. The countdown
  // on screen is a hint: reaching zero never ends the wait, so a scan that
  // lands in the last second still links.

  const scanning = login.phase === kLoginPhase.qr;
  useEffect(() => {
    if (!scanning) return undefined;
    const run = runRef.current;
    const controller = new AbortController();
    const isCurrent = () => run === runRef.current && !controller.signal.aborted;
    (async () => {
      let blips = 0;
      while (isCurrent()) {
        const { account, sessionKey, qrDataUrl } = loginRef.current;
        if (!account) return;
        try {
          const result = await waitChannelAccountLogin(
            {
              provider: account.provider,
              accountId: account.id,
              ...(sessionKey ? { sessionKey } : {}),
              ...(qrDataUrl ? { currentQrDataUrl: qrDataUrl } : {}),
            },
            { signal: controller.signal },
          );
          if (!isCurrent()) return;
          blips = 0;
          if (result?.state === "linked") {
            markLinked();
            return;
          }
          if (result?.state === "expired") {
            // "No login in progress" is not proof the code ran out: ask the
            // gateway once whether the account is linked before saying so.
            if (result.reason === "no_active_login" && !loginRef.current.reconciled) {
              beginLogin(account, { reconciling: true });
              return;
            }
            setLogin((current) => ({ ...kIdleLogin, account: current.account, phase: kLoginPhase.expired }));
            return;
          }
          const expiresAtMs = Number.isFinite(result?.expiresInMs)
            ? Date.now() + result.expiresInMs
            : null;
          if (result?.state === "qr" && result.qrDataUrl) {
            setLogin((current) => ({
              ...current,
              qrDataUrl: result.qrDataUrl,
              refreshedAtMs: Date.now(),
              expiresAtMs: expiresAtMs ?? current.expiresAtMs,
            }));
          } else if (expiresAtMs !== null) {
            setLogin((current) => ({ ...current, expiresAtMs }));
          }
        } catch (error) {
          if (!isCurrent()) return;
          if (isGatewayWaitError(error)) {
            setLogin((current) => ({
              ...kIdleLogin,
              account: current.account,
              phase: kLoginPhase.waitingForGateway,
              error,
              gatewayWaitSinceMs: Date.now(),
            }));
            return;
          }
          blips += 1;
          // A coded answer is the server's verdict; anything else is a network
          // blip between the browser and AlphaClaw, retried a few times.
          if (error?.code || blips >= kWaitBlipLimit) {
            setLogin((current) => ({
              ...kIdleLogin,
              account: current.account,
              phase: kLoginPhase.failed,
              error,
            }));
            return;
          }
          await pause(kWaitBlipPauseMs);
        }
      }
    })();
    return () => controller.abort();
  }, [scanning, login.account?.id, login.scanRun]);

  useEffect(() => {
    const handleOpenWhatsAppQr = () => {
      const configuredWhatsApp = channelAccounts.find(
        (entry) => String(entry?.channel || "").trim() === "whatsapp",
      );
      const account = Array.isArray(configuredWhatsApp?.accounts)
        ? configuredWhatsApp.accounts[0]
        : null;
      if (!account) return;
      const accountId = String(account?.id || "").trim() || "default";
      const boundAgentId = String(account?.boundAgentId || "").trim();
      const ownerAgentId =
        boundAgentId ||
        (isImplicitDefaultAccount({ accountId, boundAgentId })
          ? defaultAgentId
          : "");
      const accountData = {
        id: accountId,
        provider: "whatsapp",
        name: resolveChannelAccountLabel({
          channelId: "whatsapp",
          account,
          providerLabel: getChannelMeta("whatsapp").label || "WhatsApp",
        }),
        ownerAgentId,
        envKey: String(account?.envKey || "").trim(),
        token: String(account?.token || "").trim(),
      };
      openLogin(accountData);
    };
    window.addEventListener(kOpenWhatsappQrEvent, handleOpenWhatsAppQr);
    return () => {
      window.removeEventListener(kOpenWhatsappQrEvent, handleOpenWhatsAppQr);
    };
  }, [channelAccounts, defaultAgentId]);

  return {
    login,
    openLogin,
    loginActions: {
      close: closeLogin,
      refresh: refreshLogin,
      askRelink,
      cancelRelink,
      confirmRelink,
    },
  };
};
