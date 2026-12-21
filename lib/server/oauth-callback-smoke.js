const fs = require("fs");
const path = require("path");
const { URL } = require("url");
const { writeFileAtomic } = require("./utils/safe-file");
const { isLocalhostOrigin } = require("./public-origin");
const {
  kMcpOAuthCallbackPath,
  kMcpOAuthCompletePath,
  isHtmlContentType,
  isMcpOAuthConnectedHtml,
  isUnavailableCompleteHtml,
} = require("./mcp-oauth-callback-proxy");
const { kGatewayRestartReadyTimeoutMs } = require("./constants");

// Post-restart & post-readiness public-route smoke check for the shared MCP
// OAuth browser callback path (OAUTH-28475 / GST-7058).
//
// Runs once per gateway launch (cold boot via onGatewayReady AND every warm
// restart via onGatewayLaunch, deduplicated by launch generation/PID) ONLY
// after /readyz reports ready, plus a bounded periodic post-readiness check.
//
// Strictly separates two independent scopes (COO 260893140625321984):
//   1. public_edge — probes ONLY a trusted server-configured canonical https://
//      public origin (never caller-controlled headers or non-HTTPS/loopback
//      URLs) so pre-Express edge 502s (e.g. Render LB) are caught even when
//      loopback is healthy. Marked "skipped_unconfigured" when unset.
//   2. loopback — probes AlphaClaw's own front-door Express HTTP listener
//      (127.0.0.1:<boundPort>) with clean loopback headers (no unattributed
//      X-Forwarded-Proto, avoiding OpenClaw's 403 proxy_attribution_required)
//      to verify local middleware, requireAuth bypass, proxy, and gateway.
//
// Keeps lib/server/fix-probes/ strictly socket-free.
const kStateFileName = "oauth-callback-smoke.json";
const kSmokeProbeState = "alphaclaw-smoke-invalid";
const kDefaultSmokeTimeoutMs = 5_000;
const kMaxSmokeBodyBytes = 64 * 1024;
const kReadyPollMs = 2_000;
const kDefaultPeriodicIntervalMs = 5 * 60 * 1000;

const isPlainObject = (value) =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

// Mirrors OpenClaw 2026.12.4 handleMcpOAuthCallback / resolveOperatorMcpOAuthConfig:
// /oauth/mcp/callback is mounted for enabled HTTP OAuth MCP servers that are
// either per-requester OR operator OAuth WITHOUT oauth.authProfileId (servers
// pinned to oauth.authProfileId authenticate via auth profile, not /oauth/mcp/callback).
const hasConfiguredMcpOAuth = (cfg) => {
  const servers = cfg?.mcp?.servers;
  if (!isPlainObject(servers)) return false;
  return Object.values(servers).some((entry) => {
    if (!isPlainObject(entry) || entry.enabled === false) return false;
    const isHttp =
      typeof entry.url === "string" && /^https?:\/\//i.test(entry.url.trim());
    if (!isHttp) return false;
    const oauthObj = isPlainObject(entry.oauth) ? entry.oauth : null;
    if (entry.auth !== "oauth" && !oauthObj) return false;
    if (oauthObj?.identity === "per-requester") return true;
    const authProfileId =
      typeof oauthObj?.authProfileId === "string" ? oauthObj.authProfileId.trim() : "";
    if (authProfileId) return false;
    return true;
  });
};

const hasEnabledPlugins = (cfg) => {
  const entries = cfg?.plugins?.entries;
  if (isPlainObject(entries)) {
    for (const val of Object.values(entries)) {
      if (isPlainObject(val) ? val.enabled !== false : Boolean(val)) return true;
    }
  }
  const allow = cfg?.plugins?.allow;
  return Array.isArray(allow) && allow.some((item) => typeof item === "string" && item.trim());
};

// Fail-closed canonical public HTTPS origin validator: accepts ONLY a bare
// https:// non-loopback origin without credentials, query, or fragment.
const resolveTrustedPublicHttpsOrigin = (rawOrigin) => {
  const raw = String(rawOrigin || "").trim();
  if (!raw) return "";
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return "";
  }
  if (parsed.protocol !== "https:") return "";
  if (parsed.username || parsed.password) return "";
  if (parsed.search || parsed.hash) return "";
  if (isLocalhostOrigin(parsed.origin)) return "";
  const basePath = parsed.pathname.replace(/\/+$/, "");
  return `${parsed.origin}${basePath === "/" ? "" : basePath}`;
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
// generic proxy JSON 404, Express bare 404, login redirect, 502, or 200 false success).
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
  if (status === 401 || status === 403) {
    return { ok: false, code: "auth_rejected", route: "complete", status };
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

// Clean unauthenticated browser-like Accept header only: never sends cookies,
// Authorization, or synthetic X-Forwarded-Proto/Host headers (sending
// X-Forwarded-Proto from loopback without client attribution causes OpenClaw
// 2026.12.4 to reject with 403 proxy_attribution_required).
const buildSmokeRequestHeaders = () => ({
  Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
});

const fetchSmokeRoute = async ({
  baseUrl,
  routePath,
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
      headers: buildSmokeRequestHeaders(),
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

const runScopeProbe = async ({
  baseUrl,
  expectCallbackHtml,
  fetchImpl,
  timeoutMs,
  signal,
}) => {
  const callbackFetch = await fetchSmokeRoute({
    baseUrl,
    routePath: `${kMcpOAuthCallbackPath}?state=${encodeURIComponent(kSmokeProbeState)}`,
    fetchImpl,
    timeoutMs,
    parentSignal: signal,
  });
  if (callbackFetch.code === "aborted") return { aborted: true };

  const callbackResult = callbackFetch.ok
    ? classifyCallbackProbeResponse({
        status: callbackFetch.status,
        headers: callbackFetch.headers,
        body: callbackFetch.body,
        expectCallbackHtml,
      })
    : { ok: false, code: callbackFetch.code, route: "callback", status: null };

  const completeFetch = await fetchSmokeRoute({
    baseUrl,
    routePath: kMcpOAuthCompletePath,
    fetchImpl,
    timeoutMs,
    parentSignal: signal,
  });
  if (completeFetch.code === "aborted") return { aborted: true };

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

  if (failing) {
    return {
      aborted: false,
      ok: false,
      status: "failed",
      code: failing.code,
      route: failing.route,
      httpStatus: failing.status ?? null,
      callbackCode: callbackResult.code,
      completeCode: completeResult.code,
      observedCallbackHtml: callbackResult.observedCallbackHtml === true,
    };
  }
  return {
    aborted: false,
    ok: true,
    status: "ok",
    code: callbackResult.code,
    route: "all",
    httpStatus: 200,
    callbackCode: callbackResult.code,
    completeCode: completeResult.code,
    observedCallbackHtml: callbackResult.observedCallbackHtml === true,
  };
};

const isNotifierAccepted = (result) =>
  result?.ok !== false || result?.skipped === true;

const formatFailureNotice = ({ scope, route, code, status, loopbackOk, setupUrl }) => {
  const routePath =
    route === "complete" ? kMcpOAuthCompletePath : kMcpOAuthCallbackPath;
  const link = setupUrl
    ? ` - [View logs](${String(setupUrl).replace(/\/+$/, "")}/#/watchdog)`
    : "";
  const statusPart = Number.isInteger(status) && status > 0 ? ` (HTTP ${status})` : "";
  const scopeNote =
    scope === "public_edge"
      ? loopbackOk === true
        ? "public_edge (loopback healthy)"
        : "public_edge"
      : "loopback";
  return (
    `🐺 *AlphaClaw Watchdog*\n` +
    `🔴 MCP OAuth callback route smoke check failed${link}\n` +
    `Scope: \`${scopeNote}\` · Route: \`${routePath}\` · Cause: \`${code}\`${statusPart}`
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
  publicEdgeFetchImpl = null,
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
    const loopbackBaseUrl = String(getFrontDoorBaseUrl?.() || "").trim();
    const rawPublicOrigin = String(getPublicOrigin?.() || "").trim();
    const trustedPublicOrigin = resolveTrustedPublicHttpsOrigin(rawPublicOrigin);
    if (!loopbackBaseUrl && !trustedPublicOrigin) {
      return { skipped: "no_probe_target" };
    }

    let cfg = null;
    try {
      cfg = readOpenclawConfig?.() || null;
    } catch {
      cfg = null;
    }
    const configHasOAuth = hasConfiguredMcpOAuth(cfg);
    const configHasPlugins = hasEnabledPlugins(cfg);
    const expectCallbackHtml =
      requireCallbackHtml === true ||
      configHasOAuth ||
      (configHasPlugins && state.observedCallbackHtml === true);

    // 1. Loopback diagnostic probe (127.0.0.1:<boundPort>, clean loopback headers).
    const loopback = loopbackBaseUrl
      ? await runScopeProbe({
          baseUrl: loopbackBaseUrl,
          expectCallbackHtml,
          fetchImpl,
          timeoutMs,
          signal,
        })
      : {
          aborted: false,
          ok: null,
          status: "skipped_unconfigured",
          code: "skipped_unconfigured",
          route: null,
          httpStatus: null,
          callbackCode: "skipped_unconfigured",
          completeCode: "skipped_unconfigured",
          observedCallbackHtml: false,
        };
    if (loopback.aborted) return { skipped: "aborted" };

    // 2. Trusted canonical public HTTPS origin probe (strictly separate from loopback).
    const edgeFetcher =
      typeof publicEdgeFetchImpl === "function" ? publicEdgeFetchImpl : fetchImpl;
    const publicEdge = trustedPublicOrigin
      ? await runScopeProbe({
          baseUrl: trustedPublicOrigin,
          expectCallbackHtml,
          fetchImpl: edgeFetcher,
          timeoutMs,
          signal,
        })
      : {
          aborted: false,
          ok: null,
          status: "skipped_unconfigured",
          code: "skipped_unconfigured",
          route: null,
          httpStatus: null,
          callbackCode: "skipped_unconfigured",
          completeCode: "skipped_unconfigured",
          observedCallbackHtml: false,
        };
    if (publicEdge.aborted) return { skipped: "aborted" };

    // Determine primary failing scope: public_edge failure ALWAYS fails the
    // smoke check even when loopback is 100% healthy.
    let failingScope = null;
    let failingResult = null;
    if (publicEdge.ok === false) {
      failingScope = "public_edge";
      failingResult = publicEdge;
    } else if (loopback.ok === false) {
      failingScope = "loopback";
      failingResult = loopback;
    }

    const overallOk = failingResult === null;
    const overallScope = failingScope || (publicEdge.ok === true ? "public_edge" : "loopback");
    const overallCode = failingResult
      ? failingResult.code
      : publicEdge.ok === true
        ? publicEdge.code
        : loopback.code;
    const overallRoute = failingResult ? failingResult.route : "all";
    const overallStatus = failingResult ? failingResult.httpStatus : 200;

    const observedHtmlNow =
      loopback.observedCallbackHtml === true || publicEdge.observedCallbackHtml === true;
    const nextObservedCallbackHtml =
      observedHtmlNow ||
      ((configHasOAuth || configHasPlugins) && state.observedCallbackHtml === true);

    const loopbackSummary = {
      ok: loopback.ok,
      status: loopback.status,
      code: loopback.code,
      route: loopback.route,
      httpStatus: loopback.httpStatus,
      callbackCode: loopback.callbackCode,
      completeCode: loopback.completeCode,
    };
    const publicEdgeSummary = {
      ok: publicEdge.ok,
      status: publicEdge.status,
      code: publicEdge.code,
      route: publicEdge.route,
      httpStatus: publicEdge.httpStatus,
      callbackCode: publicEdge.callbackCode,
      completeCode: publicEdge.completeCode,
    };

    const verdict = {
      ok: overallOk,
      scope: overallScope,
      code: overallCode,
      route: overallRoute,
      status: overallStatus,
      callbackCode: failingResult
        ? failingResult.callbackCode
        : publicEdge.ok === true
          ? publicEdge.callbackCode
          : loopback.callbackCode,
      completeCode: failingResult
        ? failingResult.completeCode
        : publicEdge.ok === true
          ? publicEdge.completeCode
          : loopback.completeCode,
      loopback: loopbackSummary,
      publicEdge: publicEdgeSummary,
    };

    const runAtIso = new Date(now()).toISOString();
    const wasFailing = state.activeFailureKey !== null;
    const prevObservedCallbackHtml = state.observedCallbackHtml;
    const prevPendingFailureKey = state.pendingFailureKey;
    const nextState = {
      ...state,
      observedCallbackHtml: nextObservedCallbackHtml,
      lastRunAt: runAtIso,
      lastVerdict: {
        ok: verdict.ok,
        scope: verdict.scope,
        code: verdict.code,
        route: verdict.route,
        status: verdict.status,
        loopback: loopbackSummary,
        publicEdge: publicEdgeSummary,
      },
    };

    // Hygiene: avoid flooding watchdog_events on repeated healthy periodic
    // ticks; record on initial boot/restart/manual checks, failures, and
    // failure -> ok recovery transitions.
    const shouldInsertWatchdogEvent =
      trigger !== "post_ready_periodic" || !verdict.ok || wasFailing;
    if (shouldInsertWatchdogEvent) {
      try {
        insertEvent?.({
          eventType: "oauth_callback_smoke",
          source: "oauth-callback-smoke",
          status: verdict.ok ? "ok" : "failed",
          details: {
            trigger,
            generation: generation ?? null,
            ok: verdict.ok,
            scope: verdict.scope,
            code: verdict.code,
            route: verdict.route,
            status: verdict.status,
            callbackCode: verdict.callbackCode,
            completeCode: verdict.completeCode,
            loopback: {
              ok: loopbackSummary.ok,
              status: loopbackSummary.status,
              code: loopbackSummary.code,
              httpStatus: loopbackSummary.httpStatus,
            },
            publicEdge: {
              ok: publicEdgeSummary.ok,
              status: publicEdgeSummary.status,
              code: publicEdgeSummary.code,
              httpStatus: publicEdgeSummary.httpStatus,
            },
          },
        });
      } catch {}
    }

    let alerted = false;
    let recovered = false;
    if (!verdict.ok) {
      const causeKey = `${verdict.scope}:${verdict.route}:${verdict.code}:${verdict.status ?? "none"}`;
      logger.warn?.(
        `[alphaclaw] MCP OAuth callback route smoke failed (trigger=${trigger}, scope=${verdict.scope}, route=${verdict.route}, code=${verdict.code}, status=${verdict.status ?? "none"})`,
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
                scope: verdict.scope,
                route: verdict.route,
                code: verdict.code,
                status: verdict.status,
                loopbackOk: loopback.ok,
                setupUrl: trustedPublicOrigin,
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
            formatRecoveryNotice({ setupUrl: trustedPublicOrigin }),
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
    if (
      shouldInsertWatchdogEvent ||
      nextState.observedCallbackHtml !== prevObservedCallbackHtml ||
      nextState.pendingFailureKey !== prevPendingFailureKey
    ) {
      writeState(state);
    }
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
  hasEnabledPlugins,
  resolveTrustedPublicHttpsOrigin,
  isExpiredCallbackHtml,
  classifyCallbackProbeResponse,
  classifyCompleteProbeResponse,
  createOauthCallbackSmoke,
};
