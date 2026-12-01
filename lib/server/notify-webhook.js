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
const { isPublicAddress } = require("./relay/wake");

const kDefaultTimeoutMs = 5000;
const kMaxWebhookUrlLength = 2048;

const loggedRefusalReasons = new Set();
const noteRefusedWebhookUrl = (reason) => {
  if (!reason || loggedRefusalReasons.has(reason)) return;
  loggedRefusalReasons.add(reason);
  console.warn(
    `[alphaclaw] Refusing ALPHACLAW_NOTIFY_WEBHOOK_URL (${reason}); must be a public HTTPS URL.`,
  );
};

const validateNotifyWebhookUrl = (raw) => {
  const value = String(raw || "").trim();
  if (!value) return null;
  if (value.length > kMaxWebhookUrlLength) {
    noteRefusedWebhookUrl("url_too_long");
    return null;
  }
  let url;
  try {
    url = new URL(value);
  } catch {
    noteRefusedWebhookUrl("invalid_url");
    return null;
  }
  if (url.protocol !== "https:") {
    noteRefusedWebhookUrl("non_https");
    return null;
  }
  if (url.username || url.password) {
    noteRefusedWebhookUrl("embedded_credentials");
    return null;
  }
  if (url.hash) {
    noteRefusedWebhookUrl("url_fragment");
    return null;
  }
  const rawHost = url.hostname.toLowerCase();
  const host =
    rawHost.startsWith("[") && rawHost.endsWith("]")
      ? rawHost.slice(1, -1)
      : rawHost;
  if (!host) {
    noteRefusedWebhookUrl("missing_host");
    return null;
  }
  const normalizedHost = host.replace(/\.+$/, "");
  if (normalizedHost === "localhost" || normalizedHost.endsWith(".localhost")) {
    noteRefusedWebhookUrl("non_public_host");
    return null;
  }
  if (net.isIP(host) && !isPublicAddress(host)) {
    noteRefusedWebhookUrl("non_public_ip");
    return null;
  }
  const port = url.port ? Number(url.port) : 443;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    noteRefusedWebhookUrl("invalid_port");
    return null;
  }
  return { url, host, port };
};

const resolveAllPublicAddresses = async (host, lookup = dns.promises.lookup) => {
  if (net.isIP(host)) {
    if (!isPublicAddress(host)) {
      noteRefusedWebhookUrl("non_public_ip");
      throw Object.assign(new Error("address is not public"), { refused: true });
    }
    return [{ address: host, family: net.isIPv4(host) ? 4 : 6 }];
  }
  const addresses = await lookup(host, { all: true, verbatim: true });
  if (!Array.isArray(addresses) || !addresses.length) {
    throw new Error("no address resolved");
  }
  if (addresses.some((entry) => !isPublicAddress(entry?.address))) {
    noteRefusedWebhookUrl("non_public_dns_answer");
    throw Object.assign(new Error("host resolves to a non-public address"), {
      refused: true,
    });
  }
  return addresses;
};

const withTimeout = async (promise, timeoutMs) => {
  if (!(timeoutMs > 0)) throw new Error("timed out");
  let timer = null;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("timed out")), timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
};

const postPinnedNotify = ({
  url,
  host,
  port,
  body,
  pinnedAddresses,
  timeoutMs,
  requestImpl = https.request,
}) =>
  new Promise((resolveOuter) => {
    if (!(timeoutMs > 0)) {
      resolveOuter(false);
      return;
    }
    const agent = new https.Agent({ keepAlive: false, proxyEnv: {} });
    let settled = false;
    let deadline = null;
    const resolve = (ok) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      try {
        agent.destroy();
      } catch {}
      resolveOuter(ok);
    };
    let req;
    try {
      req = requestImpl(
        {
          protocol: "https:",
          hostname: host,
          port,
          path: url.pathname + url.search,
          method: "POST",
          agent,
          headers: {
            "Content-Type": "application/json",
            "Content-Length": Buffer.byteLength(body),
            "User-Agent": "alphaclaw",
          },
          lookup: (_hostname, options, callback) =>
            options && options.all
              ? callback(null, pinnedAddresses)
              : callback(null, pinnedAddresses[0].address, pinnedAddresses[0].family),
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
    } catch {
      resolve(false);
      return;
    }
    req.on("timeout", () => {
      try {
        req.destroy(new Error("timed out"));
      } catch {}
    });
    req.on("error", () => resolve(false));
    deadline = setTimeout(() => {
      resolve(false);
      try {
        req.destroy();
      } catch {}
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
  const deadlineAt = Date.now() + timeoutMs;
  const remainingMs = () => deadlineAt - Date.now();
  try {
    const hasCustomFetch = typeof fetchImpl === "function" && fetchImpl !== fetch;
    if (hasCustomFetch) {
      if (typeof lookup === "function") {
        await withTimeout(resolveAllPublicAddresses(parsed.host, lookup), remainingMs());
      }
      const left = remainingMs();
      if (!(left > 0)) return false;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), left);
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
    const pinnedAddresses = await withTimeout(
      resolveAllPublicAddresses(parsed.host, lookup || dns.promises.lookup),
      remainingMs(),
    );
    const left = remainingMs();
    if (!(left > 0)) return false;
    return await postPinnedNotify({
      url: parsed.url,
      host: parsed.host,
      port: parsed.port,
      body,
      pinnedAddresses,
      timeoutMs: left,
      requestImpl,
    });
  } catch {
    return false;
  }
};

module.exports = { postNotifyWebhookDirect, validateNotifyWebhookUrl };
