// Minimal out-of-band notification webhook (ALPHACLAW_NOTIFY_WEBHOOK_URL).
//
// This is the delivery path of last resort: it must keep working when every
// chat channel (Telegram/Discord/Slack/WhatsApp) is broken AND when the
// caller is the pre-server boot process — where there is no outbox, no
// notifier, and possibly no boot that ever completes. Best-effort by
// contract: swallows every error (bad URL, network, timeout, non-2xx) and
// reports a plain boolean. Never throws, never blocks beyond timeoutMs.
const dns = require("dns");
const https = require("https");
const net = require("net");
const { redactSecretText } = require("./utils/redact");
const { isPublicAddress, resolvePublicAddress } = require("./relay/wake");

const kDefaultTimeoutMs = 5000;
const kMaxWebhookUrlLength = 2048;

const validateNotifyWebhookUrl = (raw) => {
  const value = String(raw || "").trim();
  if (!value || value.length > kMaxWebhookUrlLength) return null;
  let url;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== "https:") return null;
  if (url.username || url.password) return null;
  if (url.hash) return null;
  const rawHost = url.hostname.toLowerCase();
  const host =
    rawHost.startsWith("[") && rawHost.endsWith("]")
      ? rawHost.slice(1, -1)
      : rawHost;
  if (!host) return null;
  const normalizedHost = host.replace(/\.+$/, "");
  if (normalizedHost === "localhost" || normalizedHost.endsWith(".localhost")) {
    return null;
  }
  if (net.isIP(host) && !isPublicAddress(host)) return null;
  const port = url.port ? Number(url.port) : 443;
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return { url, host, port };
};

const postPinnedNotify = ({
  url,
  host,
  port,
  body,
  pinned,
  timeoutMs,
  requestImpl = https.request,
}) =>
  new Promise((resolveOuter) => {
    let settled = false;
    let deadline = null;
    const resolve = (ok) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      resolveOuter(ok);
    };
    const req = requestImpl(
      {
        protocol: "https:",
        hostname: host,
        port,
        path: url.pathname + url.search,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(body),
          "User-Agent": "alphaclaw",
        },
        lookup: (_hostname, options, callback) =>
          options && options.all
            ? callback(null, [pinned])
            : callback(null, pinned.address, pinned.family),
        timeout: timeoutMs,
      },
      (res) => {
        res.resume();
        const ok = (res.statusCode || 0) >= 200 && (res.statusCode || 0) < 300;
        res.on("end", () => resolve(ok));
        res.on("error", () => resolve(false));
        res.on("close", () => {
          if (!res.complete) resolve(false);
        });
      },
    );
    req.on("timeout", () => {
      try { req.destroy(new Error("timed out")); } catch {}
    });
    req.on("error", () => resolve(false));
    deadline = setTimeout(() => {
      resolve(false);
      try { req.destroy(); } catch {}
    }, timeoutMs);
    deadline?.unref?.();
    req.end(body);
  });

const postNotifyWebhookDirect = async (
  message,
  {
    fetchImpl,
    env = process.env,
    timeoutMs = kDefaultTimeoutMs,
    lookup,
    requestImpl = https.request,
  } = {},
) => {
  const rawUrl = String(env?.ALPHACLAW_NOTIFY_WEBHOOK_URL || "").trim();
  const parsed = validateNotifyWebhookUrl(rawUrl);
  if (!parsed) return false;
  const body = JSON.stringify({ text: redactSecretText(String(message || "")) });
  try {
    const hasCustomFetch = typeof fetchImpl === "function" && fetchImpl !== fetch;
    if (hasCustomFetch) {
      if (typeof lookup === "function") {
        await resolvePublicAddress(parsed.host, lookup);
      }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      timer.unref?.();
      try {
        const res = await fetchImpl(rawUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body,
          redirect: "error",
          signal: controller.signal,
        });
        return !!res?.ok;
      } finally {
        clearTimeout(timer);
      }
    }
    const pinned = await resolvePublicAddress(parsed.host, lookup || dns.promises.lookup);
    return await postPinnedNotify({
      url: parsed.url,
      host: parsed.host,
      port: parsed.port,
      body,
      pinned,
      timeoutMs,
      requestImpl,
    });
  } catch {
    return false;
  }
};

module.exports = { postNotifyWebhookDirect, validateNotifyWebhookUrl };
