const fs = require("fs");
const path = require("path");
const { URL } = require("url");
const { writeFileAtomic } = require("./utils/safe-file");
const {
  kMcpOAuthCallbackPath,
  kMcpOAuthCompletePath,
  isHtmlContentType,
  isMcpOAuthConnectedHtml,
  isUnavailableCompleteHtml,
} = require("./mcp-oauth-callback-proxy");
const { kGatewayRestartReadyTimeoutMs } = require("./constants");

// Post-restart public-route smoke check for the shared MCP OAuth browser
// callback path (OAUTH-28475 / GST-7058).
//
// Runs once per gateway launch (cold boot via onGatewayReady AND every warm
// restart via onGatewayLaunch, deduplicated by launch generation/PID) ONLY
// after /readyz reports ready. Probes AlphaClaw's own front-door Express HTTP
// listener (unauthenticated, redirect: "manual", bounded timeout and body cap)
// so middleware ordering, requireAuth bypass, proxy forwarding, the PRG
// completion route, and the gateway callback handler are verified end-to-end
// without touching live OAuth credentials or breaking fixProbes' socket-free
// guarantee.
const kStateFileName = "oauth-callback-smoke.json";
const kSmokeProbeState = "alphaclaw-smoke-invalid";
const kDefaultSmokeTimeoutMs = 5_000;
const kMaxSmokeBodyBytes = 64 * 1024;
const kReadyPollMs = 2_000;
const kDefaultPeriodicIntervalMs = 5 * 60 * 1000;

const isPlainObject = (value) =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

const hasConfiguredMcpOAuth = (cfg) => {
  const servers = cfg?.mcp?.servers;
  if (!isPlainObject(servers)) return false;
  return Object.values(servers).some((entry) => {
    if (!isPlainObject(entry) || entry.enabled === false) return false;
    return entry.auth === "oauth" || isPlainObject(entry.oauth);
  });
};

const headerValue = (headers, name) => {
  if (!headers) return "";
  if (typeof headers.get === "function") return String(headers.get(name) || "").trim();
  const target = String(name || "").toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target) {
      return String(Array.isArray(v) ? v.join(", ") : v || "").trim();
    }
  }
  return "";
};

const hasNoStoreCacheControl = (headers) =>
  /\bno-store\b/i.test(headerValue(headers, "cache-control"));

const hasNoReferrerPolicy = (headers) =>
  /\bno-referrer\b/i.test(headerValue(headers, "referrer-policy"));

const isExpiredCallbackHtml = (bodyText) => {
  const html = String(bodyText || "");
  if (!html) return false;
  return (
    /<title>\s*Sign-in link expired\s*<\/title>/i.test(html) &&
    /This sign-in link expired or was already used\./i.test(html)
  );
};

const isLoginLocation = (location) =>
  /(?:^|\/)login(?:\.html)?(?:[?#]|$)/i.test(String(location || "").trim());

const classifyCallbackProbeResponse = ({
  status,
  headers,
  body,
  expectCallbackHtml = false,
  probeState = kSmokeProbeState,
}) => {
  const text = String(body || "");
  const contentType = headerValue(headers, "content-type");
  if (status >= 300 && status < 400) {
    const location = headerValue(headers, "location");
    return {
      ok: false,
      code: isLoginLocation(location) ? "login_redirect" : "unexpected_redirect",
      route: "callback",
      status,
    };
  }
  if (status === 401 || status === 403) {
    return { ok: false, code: "auth_rejected", route: "callback", status };
  }
  if (status === 502 || status === 503 || status === 504) {
    return { ok: false, code: "gateway_unavailable", route: "callback", status };
  }
  if (probeState && text.includes(probeState)) {
    return { ok: false, code: "state_reflected", route: "callback", status };
  }
  if (status !== 404) {
    return { ok: false, code: "wrong_status", route: "callback", status };
  }
  if (/^application\/json(?:\s*;|$)/i.test(contentType)) {
    return { ok: false, code: "proxy_404", route: "callback", status };
  }
  if (isHtmlContentType(contentType)) {
    if (
      isExpiredCallbackHtml(text) &&
      hasNoStoreCacheControl(headers) &&
      hasNoReferrerPolicy(headers)
    ) {
      return {
        ok: true,
        code: "ok",
        route: "callback",
        status: 404,
        observedCallbackHtml: true,
      };
    }
    return { ok: false, code: "wrong_html", route: "callback", status: 404 };
  }
  if (expectCallbackHtml) {
    return { ok: false, code: "bare_404", route: "callback", status: 404 };
  }
  const isGatewayPlainNotFound =
    /^text\/plain(?:\s*;|$)/i.test(contentType) &&
    text.trim() === "Not Found" &&
    /\bnosniff\b/i.test(headerValue(headers, "x-content-type-options"));
  if (isGatewayPlainNotFound) {
    return {
      ok: true,
      code: "ok_no_oauth_mcp",
      route: "callback",
      status: 404,
      observedCallbackHtml: false,
    };
  }
  return { ok: false, code: "proxy_404", route: "callback", status: 404 };
};

// Bare unauthenticated GET /oauth/mcp/callback/complete without a proof cookie
// MUST NOT assert "Account connected" — it must return our mounted 404 neutral
// non-assertive HTML page with no-store, no-referrer, and CSP (distinct from
// generic proxy JSON 404, Express bare 404, login redirect, or 200 false success).
const classifyCompleteProbeResponse = ({ status, headers, body }) => {
  const text = String(body || "");
  const contentType = headerValue(headers, "content-type");
  if (status >= 300 && status < 400) {
    const location = headerValue(headers, "location");
    return {
      ok: false,
      code: isLoginLocation(location) ? "login_redirect" : "unexpected_redirect",
      route: "complete",
      status,
    };
  }
  if (status === 502 || status === 503 || status === 504) {
    return { ok: false, code: "gateway_unavailable", route: "complete", status };
  }
  if (status === 200 || isMcpOAuthConnectedHtml(text)) {
    return { ok: false, code: "unverified_success_assertion", route: "complete", status };
  }
  if (status !== 404) {
    return { ok: false, code: "wrong_status", route: "complete", status };
  }
  if (/^application\/json(?:\s*;|$)/i.test(contentType)) {
    return { ok: false, code: "proxy_404", route: "complete", status: 404 };
  }
  if (
    isHtmlContentType(contentType) &&
    isUnavailableCompleteHtml(text) &&
    hasNoStoreCacheControl(headers) &&
    hasNoReferrerPolicy(headers) &&
    Boolean(headerValue(headers, "content-security-policy"))
  ) {
    return { ok: true, code: "ok", route: "complete", status: 404 };
  }
  return { ok: false, code: "wrong_html", route: "complete", status: 404 };
};

const readBoundedBody = async (response, controller, maxBytes = kMaxSmokeBodyBytes) => {
  const reader = response?.body?.getReader?.();
  if (!reader) {
    const text = String((await response?.text?.()) ?? "");
    return {
      text: text.slice(0, maxBytes),
      truncated: Buffer.byteLength(text, "utf8") > maxBytes,
    };
  }
  const decoder = new TextDecoder();
  let text = "";
  let bytes = 0;
  let truncated = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    const isText = typeof value === "string";
    const chunkBytes = isText ? Buffer.byteLength(value, "utf8") : (value?.byteLength ?? 0);
    if (bytes + chunkBytes > maxBytes) {
      truncated = true;
      try {
        await reader.cancel();
      } catch {}
      try {
        controller.abort();
      } catch {}
      break;
    }
    bytes += chunkBytes;
    text += isText ? value : decoder.decode(value, { stream: true });
  }
  text += decoder.decode();
  return { text, truncated };
};

const buildFrontDoorHeaders = (publicOrigin) => {
  const headers = {
    Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  };
  const rawOrigin = String(publicOrigin || "").trim();
  if (!rawOrigin) return headers;
  try {
    const parsed = new URL(rawOrigin);
    if (parsed.host) headers.Host = parsed.host;
    if (parsed.protocol === "https:") headers["X-Forwarded-Proto"] = "https";
  } catch {}
  return headers;
};

const fetchFrontDoorRoute = async ({
  baseUrl,
  routePath,
  publicOrigin,
  fetchImpl,
  timeoutMs = kDefaultSmokeTimeoutMs,
  maxBytes = kMaxSmokeBodyBytes,
  parentSignal = null,
}) => {
  const controller = new AbortController();
  let timedOut = false;
  const onParentAbort = () => {
    try {
      controller.abort();
    } catch {}
  };
  if (parentSignal) {
    if (parentSignal.aborted) {
      return { ok: false, code: "aborted", status: null, headers: null, body: "" };
    }
    parentSignal.addEventListener("abort", onParentAbort, { once: true });
  }
  const timer = setTimeout(() => {
    timedOut = true;
    try {
      controller.abort();
    } catch {}
  }, timeoutMs);
  timer.unref?.();

  try {
    const url = `${String(baseUrl || "").replace(/\/+$/, "")}${routePath}`;
    const response = await fetchImpl(url, {
      method: "GET",
      redirect: "manual",
      headers: buildFrontDoorHeaders(publicOrigin),
      signal: controller.signal,
    });
    const { text } = await readBoundedBody(response, controller, maxBytes);
    return {
      ok: true,
      code: null,
      status: Number(response.status) || 0,
      headers: response.headers,
      body: text,
    };
  } catch (error) {
    if (parentSignal?.aborted && !timedOut) {
      return { ok: false, code: "aborted", status: null, headers: null, body: "" };
    }
    const isTimeout =
      timedOut ||
      error?.name === "AbortError" ||
      error?.name === "TimeoutError" ||
      error?.code === "ETIMEDOUT";
    return {
      ok: false,
      code: isTimeout ? "timeout" : "network_error",
      status: null,
      headers: null,
      body: "",
    };
  } finally {
    clearTimeout(timer);
    if (parentSignal) parentSignal.removeEventListener("abort", onParentAbort);
  }
};

const isNotifierAccepted = (result) =>
  result?.ok !== false || result?.skipped === true;

const formatFailureNotice = ({ route, code, status, setupUrl }) => {
  const routePath =
    route === "complete" ? kMcpOAuthCompletePath : kMcpOAuthCallbackPath;
  const link = setupUrl
    ? ` - [View logs](${String(setupUrl).replace(/\/+$/, "")}/#/watchdog)`
    : "";
  const statusPart = Number.isInteger(status) && status > 0 ? ` (HTTP ${status})` : "";
  return (
    `🐺 *AlphaClaw Watchdog*\n` +
    `🔴 MCP OAuth callback route smoke check failed${link}\n` +
    `Route: \`${routePath}\` · Cause: \`${code}\`${statusPart}`
  );
};

const formatRecoveryNotice = ({ setupUrl }) => {
  const link = setupUrl
    ? ` - [View logs](${String(setupUrl).replace(/\/+$/, "")}/#/watchdog)`
    : "";
  return (
    `🐺 *AlphaClaw Watchdog*\n` +
    `🟢 MCP OAuth callback route smoke check healthy again${link}`
  );
};

const createOauthCallbackSmoke = ({
  openclawDir = "",
  readOpenclawConfig = () => null,
  getFrontDoorBaseUrl = () => "",
  getPublicOrigin = () => "",
  getGatewayGeneration = () => 0,
  resolveReadyzUrl = () => "",
  probeReadiness = null,
  isOnboarded = () => true,
  isShuttingDown = () => false,
  requireCallbackHtml = false,
  notify = null,
  insertEvent = null,
  fetchImpl = (...args) => fetch(...args),
  timeoutMs = kDefaultSmokeTimeoutMs,
  readyPollMs = kReadyPollMs,
  readyTimeoutMs = kGatewayRestartReadyTimeoutMs,
  periodicIntervalMs = kDefaultPeriodicIntervalMs,
  fsModule = fs,
  now = Date.now,
  logger = console,
} = {}) => {
  const statePath = openclawDir
    ? path.join(openclawDir, ".alphaclaw", kStateFileName)
    : "";

  const emptyState = () => ({
    observedCallbackHtml: false,
    episodeSeq: 0,
    activeEpisodeId: null,
    activeFailureKey: null,
    pendingEpisodeId: null,
    pendingFailureKey: null,
    lastRunAt: null,
    lastVerdict: null,
  });

  const positiveIntOrNull = (value) =>
    Number.isInteger(value) && value > 0 ? value : null;

  const readState = () => {
    if (!statePath) return emptyState();
    try {
      const parsed = JSON.parse(fsModule.readFileSync(statePath, "utf8"));
      if (isPlainObject(parsed)) {
        const episodeSeq =
          Number.isInteger(parsed.episodeSeq) && parsed.episodeSeq >= 0
            ? parsed.episodeSeq
            : 0;
        const activeFailureKey =
          typeof parsed.activeFailureKey === "string" && parsed.activeFailureKey
            ? parsed.activeFailureKey
            : null;
        const pendingFailureKey =
          typeof parsed.pendingFailureKey === "string" && parsed.pendingFailureKey
            ? parsed.pendingFailureKey
            : null;
        return {
          observedCallbackHtml: parsed.observedCallbackHtml === true,
          episodeSeq,
          activeEpisodeId: activeFailureKey ? positiveIntOrNull(parsed.activeEpisodeId) : null,
          activeFailureKey,
          pendingEpisodeId: pendingFailureKey ? positiveIntOrNull(parsed.pendingEpisodeId) : null,
          pendingFailureKey,
          lastRunAt: typeof parsed.lastRunAt === "string" ? parsed.lastRunAt : null,
          lastVerdict: isPlainObject(parsed.lastVerdict) ? parsed.lastVerdict : null,
        };
      }
    } catch {}
    return emptyState();
  };

  const writeState = (nextState) => {
    if (!statePath) return;
    try {
      fsModule.mkdirSync(path.dirname(statePath), { recursive: true, mode: 0o700 });
      writeFileAtomic(statePath, JSON.stringify(nextState, null, 2) + "\n", {
        fsModule,
        mode: 0o600,
      });
    } catch (error) {
      logger.warn?.(`[alphaclaw] oauth-callback-smoke state write failed: ${error.message}`);
    }
  };

  let state = readState();
  let stopped = false;
  let jobSeq = 0;
  let latestNumericGeneration = 0;
  let firstAdoptedRootPid = null;
  let lastAdoptedRootPid = null;
  const completedKeys = new Set();
  let pending = null;
  let periodicTimer = null;
  let periodicController = null;
  let periodicInFlight = false;
  let activeGeneration = null;

  const clearPeriodicTimer = () => {
    if (periodicTimer) {
      clearInterval(periodicTimer);
      periodicTimer = null;
    }
    if (periodicController) {
      try {
        periodicController.abort();
      } catch {}
      periodicController = null;
    }
  };

  const cancelPending = () => {
    if (!pending) return;
    try {
      pending.controller.abort();
    } catch {}
    try {
      pending.wake();
    } catch {}
    pending = null;
  };

  const sleepInterruptible = (ms, signal, onRegisterWake) =>
    new Promise((resolve) => {
      if (signal?.aborted) {
        resolve();
        return;
      }
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener?.("abort", done);
        onRegisterWake(null);
        resolve();
      };
      const timer = setTimeout(done, ms);
      timer.unref?.();
      signal?.addEventListener?.("abort", done, { once: true });
      onRegisterWake(done);
    });

  const resolveLaunchKey = (payload = {}) => {
    const rawGen = payload?.generation;
    const payloadGen =
      typeof rawGen === "number" && Number.isFinite(rawGen) && rawGen > 0
        ? rawGen
        : null;
    const currentGenRaw = Number(getGatewayGeneration?.() || 0);
    const currentGen =
      Number.isFinite(currentGenRaw) && currentGenRaw > 0 ? currentGenRaw : null;
    const numericGen = payloadGen ?? currentGen;
    if (numericGen !== null) {
      if (numericGen < latestNumericGeneration) {
        return { stale: true, key: null, generation: numericGen };
      }
      latestNumericGeneration = numericGen;
      return { stale: false, key: `gen:${numericGen}`, generation: numericGen };
    }
    const rawPid = payload?.rootPid ?? payload?.servingPid ?? null;
    const pid = typeof rawPid === "number" && Number.isFinite(rawPid) && rawPid > 0 ? rawPid : null;
    if (pid !== null) {
      if (firstAdoptedRootPid === null) {
        firstAdoptedRootPid = pid;
        lastAdoptedRootPid = pid;
        return { stale: false, key: "boot:initial", generation: null };
      }
      if (pid === firstAdoptedRootPid) {
        return { stale: false, key: "boot:initial", generation: null };
      }
      lastAdoptedRootPid = pid;
      return { stale: false, key: `adopted-pid:${pid}`, generation: null };
    }
    if (lastAdoptedRootPid !== null && lastAdoptedRootPid !== firstAdoptedRootPid) {
      return { stale: false, key: `adopted-pid:${lastAdoptedRootPid}`, generation: null };
    }
    return { stale: false, key: "boot:initial", generation: null };
  };

  const evaluateAndRecord = async ({ trigger, generation, signal }) => {
    if (stopped || isShuttingDown() || !isOnboarded()) {
      return { skipped: "inactive" };
    }
    const baseUrl = String(getFrontDoorBaseUrl?.() || "").trim();
    if (!baseUrl) {
      return { skipped: "no_front_door" };
    }
    const publicOrigin = String(getPublicOrigin?.() || "").trim();
    let cfg = null;
    try {
      cfg = readOpenclawConfig?.() || null;
    } catch {
      cfg = null;
    }
    const expectCallbackHtml =
      requireCallbackHtml === true ||
      state.observedCallbackHtml === true ||
      hasConfiguredMcpOAuth(cfg);

    const callbackFetch = await fetchFrontDoorRoute({
      baseUrl,
      routePath: `${kMcpOAuthCallbackPath}?state=${encodeURIComponent(kSmokeProbeState)}`,
      publicOrigin,
      fetchImpl,
      timeoutMs,
      parentSignal: signal,
    });
    if (callbackFetch.code === "aborted") return { skipped: "aborted" };

    const callbackResult = callbackFetch.ok
      ? classifyCallbackProbeResponse({
          status: callbackFetch.status,
          headers: callbackFetch.headers,
          body: callbackFetch.body,
          expectCallbackHtml,
        })
      : { ok: false, code: callbackFetch.code, route: "callback", status: null };

    const completeFetch = await fetchFrontDoorRoute({
      baseUrl,
      routePath: kMcpOAuthCompletePath,
      publicOrigin,
      fetchImpl,
      timeoutMs,
      parentSignal: signal,
    });
    if (completeFetch.code === "aborted") return { skipped: "aborted" };

    const completeResult = completeFetch.ok
      ? classifyCompleteProbeResponse({
          status: completeFetch.status,
          headers: completeFetch.headers,
          body: completeFetch.body,
        })
      : { ok: false, code: completeFetch.code, route: "complete", status: null };

    const failing = !callbackResult.ok
      ? callbackResult
      : !completeResult.ok
        ? completeResult
        : null;
    const verdict = failing
      ? {
          ok: false,
          code: failing.code,
          route: failing.route,
          status: failing.status ?? null,
          callbackCode: callbackResult.code,
          completeCode: completeResult.code,
        }
      : {
          ok: true,
          code: callbackResult.code,
          route: "all",
          status: 200,
          callbackCode: callbackResult.code,
          completeCode: completeResult.code,
        };

    const runAtIso = new Date(now()).toISOString();
    const nextState = {
      ...state,
      observedCallbackHtml:
        state.observedCallbackHtml || callbackResult.observedCallbackHtml === true,
      lastRunAt: runAtIso,
      lastVerdict: {
        ok: verdict.ok,
        code: verdict.code,
        route: verdict.route,
        status: verdict.status,
      },
    };

    try {
      insertEvent?.({
        eventType: "oauth_callback_smoke",
        source: "oauth-callback-smoke",
        status: verdict.ok ? "ok" : "failed",
        details: {
          trigger,
          generation: generation ?? null,
          ok: verdict.ok,
          code: verdict.code,
          route: verdict.route,
          status: verdict.status,
          callbackCode: verdict.callbackCode,
          completeCode: verdict.completeCode,
        },
      });
    } catch {}

    let alerted = false;
    let recovered = false;
    if (!verdict.ok) {
      const causeKey = `${verdict.route}:${verdict.code}:${verdict.status ?? "none"}`;
      logger.warn?.(
        `[alphaclaw] MCP OAuth callback route smoke failed (trigger=${trigger}, route=${verdict.route}, code=${verdict.code}, status=${verdict.status ?? "none"})`,
      );
      if (state.activeFailureKey !== causeKey) {
        // Reuse the pending episode id when retrying an undelivered alert for
        // the same cause; allocate a fresh persisted episode id for every new
        // failure episode or cause transition so notify-outbox never suppresses
        // a recurring outage after a prior recovery.
        const reusingPending =
          state.pendingFailureKey === causeKey &&
          positiveIntOrNull(state.pendingEpisodeId) !== null;
        const episodeId = reusingPending
          ? state.pendingEpisodeId
          : Math.max(state.episodeSeq || 0, state.activeEpisodeId || 0, state.pendingEpisodeId || 0) + 1;
        nextState.episodeSeq = Math.max(nextState.episodeSeq || 0, episodeId);
        nextState.pendingFailureKey = causeKey;
        nextState.pendingEpisodeId = episodeId;
        const alertId = `oauth-callback-smoke-fail-e${episodeId}-${causeKey.replace(/[^a-z0-9_-]/gi, "-")}`;
        let delivered = true;
        if (typeof notify === "function") {
          try {
            const res = await notify(
              formatFailureNotice({
                route: verdict.route,
                code: verdict.code,
                status: verdict.status,
                setupUrl: publicOrigin,
              }),
              { eventType: "health", id: alertId },
            );
            delivered = isNotifierAccepted(res);
          } catch (error) {
            delivered = false;
            logger.warn?.(
              `[alphaclaw] oauth-callback-smoke failure alert failed: ${error.message}`,
            );
          }
        }
        if (delivered) {
          nextState.activeFailureKey = causeKey;
          nextState.activeEpisodeId = episodeId;
          nextState.pendingFailureKey = null;
          nextState.pendingEpisodeId = null;
          alerted = true;
        }
      }
    } else if (state.activeFailureKey !== null) {
      const recoveryEpisodeId =
        positiveIntOrNull(state.activeEpisodeId) ??
        Math.max(state.episodeSeq || 0, 1);
      nextState.episodeSeq = Math.max(nextState.episodeSeq || 0, recoveryEpisodeId);
      nextState.activeEpisodeId = recoveryEpisodeId;
      nextState.pendingFailureKey = null;
      nextState.pendingEpisodeId = null;
      let delivered = true;
      if (typeof notify === "function") {
        try {
          const res = await notify(
            formatRecoveryNotice({ setupUrl: publicOrigin }),
            {
              eventType: "health",
              id: `oauth-callback-smoke-ok-e${recoveryEpisodeId}`,
              verbose: true,
            },
          );
          delivered = isNotifierAccepted(res);
        } catch (error) {
          delivered = false;
          logger.warn?.(
            `[alphaclaw] oauth-callback-smoke recovery notice failed: ${error.message}`,
          );
        }
      }
      if (delivered) {
        nextState.activeFailureKey = null;
        nextState.activeEpisodeId = null;
        recovered = true;
      }
    } else if (state.pendingFailureKey !== null) {
      nextState.pendingFailureKey = null;
      nextState.pendingEpisodeId = null;
    }

    state = nextState;
    writeState(state);
    return { ...verdict, alerted, recovered };
  };

  const scheduleForLaunch = ({ trigger, payload = {}, assumeReady = false }) => {
    if (stopped || isShuttingDown() || !isOnboarded()) return null;
    const resolved = resolveLaunchKey(payload);
    if (resolved.stale || !resolved.key) return null;
    const { key, generation } = resolved;

    if (completedKeys.has(key)) return null;
    if (pending && pending.key === key) {
      pending.wake();
      return pending.promise;
    }

    clearPeriodicTimer();
    cancelPending();
    const seq = ++jobSeq;
    const controller = new AbortController();
    let wakeFn = null;
    const wake = () => {
      if (typeof wakeFn === "function") wakeFn();
    };
    const isCurrent = () => !stopped && !isShuttingDown() && seq === jobSeq;

    const promise = (async () => {
      if (!assumeReady && typeof probeReadiness === "function") {
        const deadline = now() + readyTimeoutMs;
        for (;;) {
          if (!isCurrent()) return { skipped: "superseded" };
          const readyzUrl = String(resolveReadyzUrl?.() || "").trim();
          const obs = readyzUrl
            ? await probeReadiness({ url: readyzUrl }).catch(() => null)
            : null;
          if (!isCurrent()) return { skipped: "superseded" };
          if (obs?.ok && obs.kind === "ready") break;
          if (now() >= deadline) {
            return { skipped: "not_ready" };
          }
          await sleepInterruptible(readyPollMs, controller.signal, (fn) => {
            wakeFn = fn;
          });
        }
      }
      if (!isCurrent()) return { skipped: "superseded" };
      completedKeys.add(key);
      if (completedKeys.size > 32) {
        const oldest = completedKeys.values().next().value;
        completedKeys.delete(oldest);
      }
      activeGeneration = generation;
      const result = await evaluateAndRecord({ trigger, generation, signal: controller.signal });
      if (isCurrent()) armPeriodicCheck(seq);
      return result;
    })().finally(() => {
      if (pending?.seq === seq) pending = null;
    });

    pending = { key, generation, seq, controller, wake, promise };
    return promise;
  };

  // Bounded post-readiness periodic re-check so post-startup 502 / proxy
  // regressions are detected even when /readyz stays healthy and no restart
  // occurs. Single unref'd interval per active generation; skips while
  // restarting (/readyz not ready) or while another check is in flight.
  const runPeriodicCheck = async (expectedSeq) => {
    if (
      stopped ||
      isShuttingDown() ||
      !isOnboarded() ||
      periodicInFlight ||
      pending ||
      expectedSeq !== jobSeq
    ) {
      return { skipped: "busy_or_inactive" };
    }
    periodicInFlight = true;
    const controller = new AbortController();
    periodicController = controller;
    try {
      if (typeof probeReadiness === "function") {
        const readyzUrl = String(resolveReadyzUrl?.() || "").trim();
        const obs = readyzUrl
          ? await probeReadiness({ url: readyzUrl }).catch(() => null)
          : null;
        if (stopped || isShuttingDown() || expectedSeq !== jobSeq) {
          return { skipped: "superseded" };
        }
        if (!(obs?.ok && obs.kind === "ready")) {
          return { skipped: "not_ready" };
        }
      }
      return await evaluateAndRecord({
        trigger: "post_ready_periodic",
        generation: activeGeneration,
        signal: controller.signal,
      });
    } finally {
      if (periodicController === controller) periodicController = null;
      periodicInFlight = false;
    }
  };

  const armPeriodicCheck = (expectedSeq) => {
    clearPeriodicTimer();
    if (!Number.isFinite(periodicIntervalMs) || periodicIntervalMs <= 0) return;
    periodicTimer = setInterval(() => {
      void runPeriodicCheck(expectedSeq).catch(() => {});
    }, periodicIntervalMs);
    periodicTimer.unref?.();
  };

  const onGatewayReady = (payload = {}) =>
    scheduleForLaunch({ trigger: "cold_boot_ready", payload, assumeReady: true });

  const onGatewayLaunch = (payload = {}) =>
    scheduleForLaunch({ trigger: "gateway_launch", payload, assumeReady: false });

  const runNow = ({ trigger = "manual", generation = null } = {}) =>
    evaluateAndRecord({ trigger, generation, signal: null });

  const getStatus = () => ({
    observedCallbackHtml: state.observedCallbackHtml,
    activeFailureKey: state.activeFailureKey,
    lastRunAt: state.lastRunAt,
    lastVerdict: state.lastVerdict ? { ...state.lastVerdict } : null,
  });

  const stop = () => {
    stopped = true;
    clearPeriodicTimer();
    cancelPending();
  };

  return {
    onGatewayReady,
    onGatewayLaunch,
    runNow,
    getStatus,
    stop,
  };
};

module.exports = {
  kStateFileName,
  kSmokeProbeState,
  kDefaultSmokeTimeoutMs,
  kMaxSmokeBodyBytes,
  kDefaultPeriodicIntervalMs,
  hasConfiguredMcpOAuth,
  isExpiredCallbackHtml,
  classifyCallbackProbeResponse,
  classifyCompleteProbeResponse,
  createOauthCallbackSmoke,
};
