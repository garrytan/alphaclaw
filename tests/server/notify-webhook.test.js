const { postNotifyWebhookDirect } = require("../../lib/server/notify-webhook");

// The webhook is the delivery path of last resort (boot process, all chat
// channels broken) — its contract is: best-effort, swallow every error,
// answer with a boolean, never throw.
describe("server/notify-webhook", () => {
  it("POSTs {text: message} JSON to ALPHACLAW_NOTIFY_WEBHOOK_URL and reports success", async () => {
    const fetchImpl = vi.fn(async () => ({ ok: true }));
    const ok = await postNotifyWebhookDirect("🔴 boot gate reverted to pin", {
      fetchImpl,
      env: { ALPHACLAW_NOTIFY_WEBHOOK_URL: "https://hooks.example/notify" },
    });

    expect(ok).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe("https://hooks.example/notify");
    expect(init.method).toBe("POST");
    expect(init.headers["Content-Type"]).toBe("application/json");
    expect(JSON.parse(init.body)).toEqual({
      text: "🔴 boot gate reverted to pin",
    });
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it("returns false without calling fetch when the env URL is unset or blank", async () => {
    const fetchImpl = vi.fn(async () => ({ ok: true }));
    expect(await postNotifyWebhookDirect("msg", { fetchImpl, env: {} })).toBe(
      false,
    );
    expect(
      await postNotifyWebhookDirect("msg", {
        fetchImpl,
        env: { ALPHACLAW_NOTIFY_WEBHOOK_URL: "   " },
      }),
    ).toBe(false);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("swallows fetch rejections and returns false", async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error("ECONNREFUSED");
    });
    await expect(
      postNotifyWebhookDirect("msg", {
        fetchImpl,
        env: { ALPHACLAW_NOTIFY_WEBHOOK_URL: "https://hooks.example/x" },
      }),
    ).resolves.toBe(false);
  });

  it("treats a non-2xx response as failure", async () => {
    const fetchImpl = vi.fn(async () => ({ ok: false, status: 500 }));
    expect(
      await postNotifyWebhookDirect("msg", {
        fetchImpl,
        env: { ALPHACLAW_NOTIFY_WEBHOOK_URL: "https://hooks.example/x" },
      }),
    ).toBe(false);
  });

  it("a synchronously-throwing fetch implementation is swallowed too", async () => {
    const fetchImpl = () => {
      throw new Error("not a function");
    };
    expect(
      await postNotifyWebhookDirect("msg", {
        fetchImpl,
        env: { ALPHACLAW_NOTIFY_WEBHOOK_URL: "https://hooks.example/x" },
      }),
    ).toBe(false);
  });

  it("aborts a hung endpoint at timeoutMs and returns false", async () => {
    // A fetch that never resolves on its own but honors the AbortSignal —
    // the shape of a hung webhook endpoint.
    const fetchImpl = vi.fn(
      (url, { signal }) =>
        new Promise((resolve, reject) => {
          signal.addEventListener("abort", () =>
            reject(new Error("This operation was aborted")),
          );
        }),
    );
    const ok = await postNotifyWebhookDirect("msg", {
      fetchImpl,
      env: { ALPHACLAW_NOTIFY_WEBHOOK_URL: "https://hooks.example/x" },
      timeoutMs: 10,
    });
    expect(ok).toBe(false);
  });

  it("stringifies a non-string message defensively", async () => {
    const fetchImpl = vi.fn(async () => ({ ok: true }));
    await postNotifyWebhookDirect(undefined, {
      fetchImpl,
      env: { ALPHACLAW_NOTIFY_WEBHOOK_URL: "https://hooks.example/x" },
    });
    expect(JSON.parse(fetchImpl.mock.calls[0][1].body)).toEqual({ text: "" });
  });

  it("refuses non-HTTPS, credentialed, localhost, and private/metadata IP webhook URLs", async () => {
    const blockedUrls = [
      "http://hooks.example/notify",
      "file:///etc/passwd",
      "https://" + "u:p" + "@hooks.example/notify",
      "https://hooks.example/notify#frag",
      "https://localhost/notify",
      "https://sub.localhost/notify",
      "https://localhost./notify",
      "https://127.0.0.1/notify",
      "https://0x7f000001/notify",
      "https://10.0.0.5/notify",
      "https://172.16.0.1/notify",
      "https://192.168.1.1/notify",
      "https://169.254.169.254/latest/meta-data/",
      "https://100.64.0.1/notify",
      "https://[::1]/notify",
      "https://[fe80::1]/notify",
      "https://[fc00::1]/notify",
      "https://[::ffff:127.0.0.1]/notify",
    ];
    for (const url of blockedUrls) {
      const fetchImpl = vi.fn(async () => ({ ok: true }));
      const lookup = vi.fn(async () => [{ address: "203.0.113.10", family: 4 }]);
      const requestImpl = vi.fn();
      expect(
        await postNotifyWebhookDirect("alert", {
          fetchImpl,
          env: { ALPHACLAW_NOTIFY_WEBHOOK_URL: url },
        }),
        `fetchImpl path should reject ${url}`,
      ).toBe(false);
      expect(fetchImpl, url).not.toHaveBeenCalled();

      expect(
        await postNotifyWebhookDirect("alert", {
          lookup,
          requestImpl,
          env: { ALPHACLAW_NOTIFY_WEBHOOK_URL: url },
        }),
        `pinned path should reject ${url}`,
      ).toBe(false);
      expect(lookup, url).not.toHaveBeenCalled();
      expect(requestImpl, url).not.toHaveBeenCalled();
    }
  });

  it("DNS-pins the default HTTPS request to a verified public address, rejects private DNS answers and 3xx redirects, and preserves rcl_ confirmation links", async () => {
    const { EventEmitter } = require("events");
    const makeRequestMock = (statusCode) => {
      const calls = [];
      const requestImpl = vi.fn((options, onResponse) => {
        const req = new EventEmitter();
        let body = "";
        req.destroy = vi.fn();
        req.end = (chunk) => {
          body = String(chunk || "");
          calls.push({ options, body });
          const res = new EventEmitter();
          res.statusCode = statusCode;
          res.resume = () => {};
          setImmediate(() => {
            onResponse(res);
            res.emit("end");
          });
        };
        return req;
      });
      return { requestImpl, calls };
    };

    // Reject if ANY resolved address is private (mixed public + private records).
    const privateLookup = vi.fn(async () => [
      { address: "203.0.113.10", family: 4 },
      { address: "169.254.169.254", family: 4 },
    ]);
    const blockedReq = makeRequestMock(200);
    expect(
      await postNotifyWebhookDirect("alert", {
        lookup: privateLookup,
        requestImpl: blockedReq.requestImpl,
        env: { ALPHACLAW_NOTIFY_WEBHOOK_URL: "https://rebind.example/hook" },
      }),
    ).toBe(false);
    expect(blockedReq.requestImpl).not.toHaveBeenCalled();

    // Public DNS resolution succeeds and pins the socket lookup to the checked IP.
    const publicLookup = vi.fn(async () => [
      { address: "2001:db8::1", family: 6 },
      { address: "203.0.113.10", family: 4 },
    ]);
    const okReq = makeRequestMock(200);
    const confirmMsg = "Approve: https://box.example.com/relay/confirm/rcl_" + "a".repeat(48);
    expect(
      await postNotifyWebhookDirect(confirmMsg, {
        lookup: publicLookup,
        requestImpl: okReq.requestImpl,
        env: { ALPHACLAW_NOTIFY_WEBHOOK_URL: "https://hooks.example/notify?v=1" },
      }),
    ).toBe(true);
    expect(okReq.calls).toHaveLength(1);
    const https = require("https");
    const { options, body } = okReq.calls[0];
    expect(options.hostname).toBe("hooks.example");
    expect(options.port).toBe(443);
    expect(options.path).toBe("/notify?v=1");
    expect(options.agent).toBeInstanceOf(https.Agent);
    expect(options.agent).not.toBe(https.globalAgent);
    expect(options.agent.keepAlive).toBe(false);
    expect(options.agent.options.proxyEnv).toEqual({});
    expect(JSON.parse(body)).toEqual({ text: confirmMsg });
    const pinnedAll = await new Promise((resolve) =>
      options.lookup("hooks.example", { all: true }, (err, addresses) => resolve({ err, addresses })),
    );
    expect(pinnedAll).toEqual({
      err: null,
      addresses: [
        { address: "2001:db8::1", family: 6 },
        { address: "203.0.113.10", family: 4 },
      ],
    });
    const pinnedSingle = await new Promise((resolve) =>
      options.lookup("hooks.example", {}, (err, address, family) => resolve({ err, address, family })),
    );
    expect(pinnedSingle).toEqual({ err: null, address: "2001:db8::1", family: 6 });

    // Hung DNS lookup must respect timeoutMs and never invoke requestImpl.
    const hungLookup = vi.fn(() => new Promise(() => {}));
    const hungReq = makeRequestMock(200);
    expect(
      await postNotifyWebhookDirect("alert", {
        lookup: hungLookup,
        requestImpl: hungReq.requestImpl,
        timeoutMs: 30,
        env: { ALPHACLAW_NOTIFY_WEBHOOK_URL: "https://hooks.example/notify" },
      }),
    ).toBe(false);
    expect(hungReq.requestImpl).not.toHaveBeenCalled();

    // 3xx redirects are never followed and return false.
    const redirectReq = makeRequestMock(302);
    expect(
      await postNotifyWebhookDirect("alert", {
        lookup: publicLookup,
        requestImpl: redirectReq.requestImpl,
        env: { ALPHACLAW_NOTIFY_WEBHOOK_URL: "https://hooks.example/notify" },
      }),
    ).toBe(false);
  });
});
