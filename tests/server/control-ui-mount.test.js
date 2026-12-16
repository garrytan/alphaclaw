const fs = require("fs");
const path = require("path");

const kModulePath = require.resolve("../../lib/server/control-ui-mount");

// Fresh copy per call: kControlUiMount is resolved at module load, so the
// mode tests set the env and re-require.
const loadFresh = (env = {}) => {
  const saved = process.env.ALPHACLAW_CONTROL_UI_MOUNT;
  if (env.ALPHACLAW_CONTROL_UI_MOUNT === undefined) {
    delete process.env.ALPHACLAW_CONTROL_UI_MOUNT;
  } else {
    process.env.ALPHACLAW_CONTROL_UI_MOUNT = env.ALPHACLAW_CONTROL_UI_MOUNT;
  }
  delete require.cache[kModulePath];
  try {
    return require(kModulePath);
  } finally {
    if (saved === undefined) delete process.env.ALPHACLAW_CONTROL_UI_MOUNT;
    else process.env.ALPHACLAW_CONTROL_UI_MOUNT = saved;
    delete require.cache[kModulePath];
  }
};

const mount = require("../../lib/server/control-ui-mount");
const {
  normalizeControlUiBasePath,
  resolveControlUiMount,
  applyControlUiBasePath,
  controlUiMountSatisfied,
  isUnsafeGatewayProxyPath,
  isControlUiResourcePath,
  classifyControlUiAuthResponse,
} = mount;

describe("control-ui-mount: normalizeControlUiBasePath (port of upstream)", () => {
  it.each([
    [undefined, ""],
    [null, ""],
    [123, ""],
    ["", ""],
    ["   ", ""],
    ["/", ""],
    ["/openclaw", "/openclaw"],
    ["/openclaw/", "/openclaw"],
    ["openclaw", "/openclaw"],
    ["openclaw/", "/openclaw"],
    ["  /openclaw  ", "/openclaw"],
    ["/OpenClaw", "/OpenClaw"],
    ["/a/b/", "/a/b"],
  ])("normalize(%j) → %j", (input, expected) => {
    expect(normalizeControlUiBasePath(input)).toBe(expected);
  });
});

describe("control-ui-mount: resolveControlUiMount", () => {
  it("defaults to basepath when the env key is unset or blank", () => {
    const warn = vi.fn();
    expect(resolveControlUiMount({}, { warn })).toBe("basepath");
    expect(resolveControlUiMount({ ALPHACLAW_CONTROL_UI_MOUNT: "  " }, { warn })).toBe("basepath");
    expect(warn).not.toHaveBeenCalled();
  });

  it("accepts legacy and basepath case-insensitively", () => {
    const warn = vi.fn();
    expect(resolveControlUiMount({ ALPHACLAW_CONTROL_UI_MOUNT: "legacy" }, { warn })).toBe("legacy");
    expect(resolveControlUiMount({ ALPHACLAW_CONTROL_UI_MOUNT: " LEGACY " }, { warn })).toBe("legacy");
    expect(resolveControlUiMount({ ALPHACLAW_CONTROL_UI_MOUNT: "BasePath" }, { warn })).toBe("basepath");
    expect(warn).not.toHaveBeenCalled();
  });

  it("falls back to basepath with one warning on an unknown value", () => {
    const warn = vi.fn();
    expect(resolveControlUiMount({ ALPHACLAW_CONTROL_UI_MOUNT: "bogus" }, { warn })).toBe("basepath");
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain("ALPHACLAW_CONTROL_UI_MOUNT");
    expect(warn.mock.calls[0][0]).toContain("basepath|legacy");
  });

  it("resolves kControlUiMount once at module load from the process env", () => {
    expect(loadFresh({}).kControlUiMount).toBe("basepath");
    expect(loadFresh({ ALPHACLAW_CONTROL_UI_MOUNT: "legacy" }).kControlUiMount).toBe("legacy");
    expect(loadFresh({ ALPHACLAW_CONTROL_UI_MOUNT: "nonsense" }).kControlUiMount).toBe("basepath");
  });

  it("is a deployment-only env key (never honored from the agent-writable .env)", () => {
    const { kDeploymentOnlyEnvKeys } = require("../../lib/server/deployment-only-env");
    expect(kDeploymentOnlyEnvKeys).toContain("ALPHACLAW_CONTROL_UI_MOUNT");
  });
});

describe("control-ui-mount: applyControlUiBasePath (basepath mode)", () => {
  const apply = (cfg) => {
    const log = vi.fn();
    const result = applyControlUiBasePath(cfg, { mount: "basepath", log });
    return { ...result, log, cfg };
  };

  it("sets the canonical value when controlUi is absent", () => {
    const { changed, previous, log, cfg } = apply({ gateway: {} });
    expect(changed).toBe(true);
    expect(previous).toBeUndefined();
    expect(cfg.gateway.controlUi.basePath).toBe("/openclaw");
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0][0]).toMatch(/Set gateway\.controlUi\.basePath=\/openclaw/);
  });

  it("creates gateway when the config has none", () => {
    const { changed, cfg } = apply({});
    expect(changed).toBe(true);
    expect(cfg.gateway.controlUi.basePath).toBe("/openclaw");
  });

  it("is idempotent on the canonical value (no log, no change)", () => {
    const { changed, previous, log } = apply({
      gateway: { controlUi: { basePath: "/openclaw", allowedOrigins: ["https://x"] } },
    });
    expect(changed).toBe(false);
    expect(previous).toBe("/openclaw");
    expect(log).not.toHaveBeenCalled();
  });

  it.each([["openclaw/"], ["/openclaw/"], ["/dash"], [123], [""]])(
    "canonicalizes a stored %j (equivalent or not) to the exact string",
    (stored) => {
      const { changed, previous, log, cfg } = apply({
        gateway: { controlUi: { basePath: stored, allowedOrigins: ["https://x"] } },
      });
      expect(changed).toBe(true);
      expect(previous).toBe(stored);
      expect(cfg.gateway.controlUi.basePath).toBe("/openclaw");
      // Sibling keys survive.
      expect(cfg.gateway.controlUi.allowedOrigins).toEqual(["https://x"]);
      expect(log.mock.calls[0][0]).toMatch(/Replaced gateway\.controlUi\.basePath=/);
    },
  );

  it("replaces a non-object controlUi and logs it", () => {
    const { changed, log, cfg } = apply({ gateway: { controlUi: "bogus" } });
    expect(changed).toBe(true);
    expect(cfg.gateway.controlUi).toEqual({ basePath: "/openclaw" });
    expect(log.mock.calls[0][0]).toMatch(/gateway\.controlUi was "?bogus"? \(not an object\)/);
  });

  it("bounds the logged previous value to 200 chars", () => {
    const huge = `/${"x".repeat(1000)}`;
    const { log } = apply({ gateway: { controlUi: { basePath: huge } } });
    const line = log.mock.calls[0][0];
    expect(line).not.toContain("x".repeat(300));
    expect(line).toContain("…");
  });

  it("throws on a non-object cfg", () => {
    expect(() => applyControlUiBasePath(null, { mount: "basepath", log: vi.fn() })).toThrow(
      TypeError,
    );
  });
});

describe("control-ui-mount: applyControlUiBasePath (legacy mode)", () => {
  const apply = (cfg) => {
    const log = vi.fn();
    const result = applyControlUiBasePath(cfg, { mount: "legacy", log });
    return { ...result, log, cfg };
  };

  it.each([["/openclaw"], ["/openclaw/"], ["openclaw/"], [" /openclaw "]])(
    "removes AlphaClaw's own basePath %j (normalized equality)",
    (stored) => {
      const { changed, previous, log, cfg } = apply({
        gateway: { controlUi: { basePath: stored, allowedOrigins: ["https://x"] } },
      });
      expect(changed).toBe(true);
      expect(previous).toBe(stored);
      expect(cfg.gateway.controlUi).toEqual({ allowedOrigins: ["https://x"] });
      expect(log.mock.calls[0][0]).toMatch(/control_ui_mount=legacy — removed/);
    },
  );

  it("leaves a hand-set different path alone", () => {
    const { changed, log, cfg } = apply({ gateway: { controlUi: { basePath: "/dash" } } });
    expect(changed).toBe(false);
    expect(cfg.gateway.controlUi.basePath).toBe("/dash");
    expect(log).not.toHaveBeenCalled();
  });

  it("does not invent a controlUi object when none exists", () => {
    const { changed, cfg } = apply({ gateway: {} });
    expect(changed).toBe(false);
    expect(cfg.gateway.controlUi).toBeUndefined();
  });

  it("still repairs a non-object controlUi", () => {
    const { changed, cfg } = apply({ gateway: { controlUi: 42 } });
    expect(changed).toBe(true);
    expect(cfg.gateway.controlUi).toEqual({});
  });
});

describe("control-ui-mount: controlUiMountSatisfied", () => {
  it("basepath mode wants the exact canonical string", () => {
    expect(controlUiMountSatisfied({ gateway: { controlUi: { basePath: "/openclaw" } } }, "basepath")).toBe(true);
    expect(controlUiMountSatisfied({ gateway: { controlUi: { basePath: "/openclaw/" } } }, "basepath")).toBe(false);
    expect(controlUiMountSatisfied({ gateway: {} }, "basepath")).toBe(false);
    expect(controlUiMountSatisfied(null, "basepath")).toBe(false);
  });

  it("legacy mode wants our path gone (a different one may stay)", () => {
    expect(controlUiMountSatisfied({ gateway: {} }, "legacy")).toBe(true);
    expect(controlUiMountSatisfied({ gateway: { controlUi: { basePath: "/dash" } } }, "legacy")).toBe(true);
    expect(controlUiMountSatisfied({ gateway: { controlUi: { basePath: "/openclaw/" } } }, "legacy")).toBe(false);
    expect(controlUiMountSatisfied({ gateway: { controlUi: { basePath: "/openclaw" } } }, "legacy")).toBe(false);
  });
});

describe("control-ui-mount: isUnsafeGatewayProxyPath", () => {
  it.each([
    ["/openclaw"],
    ["/openclaw/"],
    ["/openclaw/dashboards"],
    ["/openclaw/assets/index-abc.css"],
    ["/openclaw/fonts/jetbrains-mono.css?v=b1"],
    ["/openclaw/assets/a.css?v=.."],
    ["/openclaw/a.b/c.d"],
    ["/openclaw/x?redirect=..%2f..%2fetc"],
    ["/assets/app.js"],
    ["/openclaw/caf%C3%A9.css"],
  ])("allows %j", (rawUrl) => {
    expect(isUnsafeGatewayProxyPath(rawUrl)).toBe(false);
  });

  it.each([
    ["/openclaw/../v1/models"],
    ["/openclaw/..\\v1/models"],
    ["/openclaw/%2e%2e/v1/models"],
    ["/openclaw/%2E%2E/v1/models"],
    ["/openclaw/%5c..%5cv1/models"],
    ["/openclaw/%5C..%5Cv1/models"],
    ["/openclaw/./x"],
    ["/openclaw/a/.."],
    ["/openclaw/.."],
    ["/openclaw/%zz"],
    ["/assets/../v1/models"],
    ["/assets/..%5cv1"],
    // Backslash right after the prefix and absolute-form request-targets: the
    // forms a prefix-gated guard would miss, and WHATWG URL would normalize.
    ["/openclaw\\../ws-echo"],
    ["http://host/openclaw/../x"],
  ])("rejects %j", (rawUrl) => {
    expect(isUnsafeGatewayProxyPath(rawUrl)).toBe(true);
  });
});

describe("control-ui-mount: auth response classifier", () => {
  const classify = (method, path, headers = {}) =>
    classifyControlUiAuthResponse({ method, path, headers });

  it("recognizes asset-shaped Control UI paths", () => {
    for (const resourcePath of [
      "/openclaw/assets/index-abc.js",
      "/openclaw/fonts/instrument-sans.css?v=b1",
      "/openclaw/themes/dash.css",
      "/openclaw/app-art/macos.webp?v=b1",
      "/openclaw/community-art/community-invite-light.webp?v=b1",
      "/openclaw/provider-icons/ProviderIcon-codex.svg",
      "/openclaw/cloud-provider-icons/aws.svg",
      "/openclaw/file-icons/compact/dark/js.svg",
      "/openclaw/sw.js",
      "/openclaw/manifest.webmanifest",
      "/openclaw/apple-touch-icon.png",
      "/openclaw/pdf-preview-worker.js",
      "/openclaw/control-ui-config.json",
      "/openclaw/diagram-NOTICE.txt",
      "/openclaw/favicon.svg",
      "/openclaw/favicon-32.png",
      "/openclaw/__openclaw/control-ui-config.json",
      "/openclaw/__openclaw__/catalog-icon/x",
      "/openclaw/avatar/main",
      "/openclaw/api/users/gateway-owner/avatar",
      "/openclaw/api/artifacts/download/a1",
      "/openclaw/api/chat/media/outgoing/123",
      "/openclaw/share/card.png",
      "/openclaw/share/preview-v1.mp4",
      "/openclaw/share/session/card.png",
      "/openclaw/share/session/media?token=v1.abc",
      "/openclaw/social-card.png",
      "/openclaw/social-preview-v1.mp4",
      "/assets/anything.css",
    ]) {
      expect({ path: resourcePath, resource: isControlUiResourcePath(resourcePath) }).toEqual({
        path: resourcePath,
        resource: true,
      });
    }
    for (const nonResourcePath of [
      "/openclaw",
      "/openclaw/",
      "/openclaw/dashboards",
      "/openclaw/settings/secrets",
      "/openclaw/share/session",
      "/login.html",
      "/api/x",
    ]) {
      expect({ path: nonResourcePath, resource: isControlUiResourcePath(nonResourcePath) }).toEqual({
        path: nonResourcePath,
        resource: false,
      });
    }
  });

  it("recognizes every top-level static asset directory and non-HTML file shipped by OpenClaw Control UI", () => {
    const controlUiDir = path.resolve(
      __dirname,
      "../../node_modules/openclaw/dist/control-ui",
    );
    expect(fs.existsSync(controlUiDir)).toBe(true);

    const entries = fs.readdirSync(controlUiDir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name.startsWith(".") || entry.name === "index.html" || entry.name.endsWith(".gz")) {
        continue;
      }
      const probePath = entry.isDirectory()
        ? "/openclaw/" + entry.name + "/probe.webp"
        : "/openclaw/" + entry.name;
      expect({ probePath, resource: isControlUiResourcePath(probePath) }).toEqual({
        probePath,
        resource: true,
      });
    }
  });

  it.each([
    // HEAD always redirects — the UI's stale-chunk probe must reach login.
    ["HEAD", "/openclaw/", { "sec-fetch-dest": "empty" }, "redirect"],
    ["HEAD", "/openclaw/fonts/x.css", {}, "redirect"],
    // Non-GET keeps the pre-existing behavior.
    ["POST", "/openclaw/dashboards", { "sec-fetch-dest": "empty" }, "redirect"],
    // Asset-shaped → 401 regardless of headers (curl, missing metadata, even a
    // bogus document dest).
    ["GET", "/openclaw/fonts/x.css", {}, "unauthorized"],
    ["GET", "/openclaw/fonts/x.css", { accept: "*/*" }, "unauthorized"],
    ["GET", "/openclaw/assets/chunk.js", { "sec-fetch-dest": "document" }, "unauthorized"],
    ["GET", "/openclaw/community-art/community-invite-light.webp?v=b1", {}, "unauthorized"],
    ["GET", "/openclaw/community-art/community-invite-light.webp?v=b1", { accept: "*/*" }, "unauthorized"],
    ["GET", "/openclaw/app-art/macos.webp?v=b1", { "sec-fetch-dest": "document" }, "unauthorized"],
    ["GET", "/openclaw/control-ui-config.json", {}, "unauthorized"],
    ["GET", "/openclaw/api/chat/media/outgoing/123", {}, "unauthorized"],
    ["GET", "/openclaw/share/session/media?token=v1.abc", {}, "unauthorized"],
    ["GET", "/openclaw/share/session/card.png?token=v1.abc", {}, "unauthorized"],
    ["GET", "/openclaw/share/session?token=v1.abc", {}, "redirect"],
    ["GET", "/assets/app.js", {}, "unauthorized"],
    // Document-shaped → fetch metadata decides.
    ["GET", "/openclaw/dashboards", { "sec-fetch-dest": "document" }, "redirect"],
    ["GET", "/openclaw/", { "sec-fetch-dest": "iframe" }, "redirect"],
    ["GET", "/openclaw/dashboards", { "sec-fetch-dest": "empty" }, "unauthorized"],
    ["GET", "/openclaw/dashboards", { "sec-fetch-dest": "style" }, "unauthorized"],
    // 2026.11.6's worker re-fetching a navigation: the whole shape redirects,
    // a page's own fetch() or an asset never does.
    [
      "GET",
      "/openclaw/chat",
      { "sec-fetch-mode": "same-origin", "sec-fetch-dest": "empty", "sec-fetch-site": "same-origin", "upgrade-insecure-requests": "1", accept: "text/html,application/xhtml+xml,*/*;q=0.8" },
      "redirect",
    ],
    [
      "GET",
      "/openclaw/chat",
      { "sec-fetch-mode": "same-origin", "sec-fetch-dest": "empty", "sec-fetch-site": "same-origin", accept: "text/html,application/xhtml+xml,*/*;q=0.8" },
      "unauthorized",
    ],
    [
      "GET",
      "/openclaw/chat",
      { "sec-fetch-mode": "same-origin", "sec-fetch-dest": "empty", "sec-fetch-site": "same-origin", "upgrade-insecure-requests": "1", accept: "*/*" },
      "unauthorized",
    ],
    [
      "GET",
      "/openclaw/chat",
      { "sec-fetch-mode": "cors", "sec-fetch-dest": "empty", "sec-fetch-site": "same-origin", "upgrade-insecure-requests": "1", accept: "text/html" },
      "unauthorized",
    ],
    [
      "GET",
      "/openclaw/chat",
      { "sec-fetch-mode": "same-origin", "sec-fetch-dest": "empty", "sec-fetch-site": "cross-site", "upgrade-insecure-requests": "1", accept: "text/html" },
      "unauthorized",
    ],
    [
      "GET",
      "/openclaw/assets/index.js",
      { "sec-fetch-mode": "same-origin", "sec-fetch-dest": "empty", "sec-fetch-site": "same-origin", "upgrade-insecure-requests": "1", accept: "text/html" },
      "unauthorized",
    ],
    // No metadata → Accept sniff, defaulting to the redirect.
    ["GET", "/openclaw/dashboards", {}, "redirect"],
    ["GET", "/openclaw/dashboards", { accept: "*/*" }, "redirect"],
    ["GET", "/openclaw/dashboards", { accept: "text/html,application/xhtml+xml,*/*;q=0.8" }, "redirect"],
    ["GET", "/openclaw/dashboards", { accept: "text/css,*/*;q=0.1" }, "unauthorized"],
    ["GET", "/openclaw/dashboards", { accept: "application/json" }, "unauthorized"],
    ["GET", "/openclaw/dashboards", { accept: "font/woff2" }, "unauthorized"],
    ["GET", "/openclaw/dashboards", { accept: "image/avif,image/webp" }, "unauthorized"],
    ["GET", "/openclaw/dashboards", { accept: "video/mp4" }, "unauthorized"],
    ["GET", "/openclaw/dashboards", { accept: "audio/mpeg" }, "unauthorized"],
    // Absolute-form request-targets (Node accepts them; Express routes by
    // pathname) classify by their pathname, never by the raw scheme+host.
    ["GET", "http://host/openclaw/fonts/x.css", { "sec-fetch-dest": "style" }, "unauthorized"],
    ["GET", "http://host/openclaw/dashboards", { "sec-fetch-dest": "document" }, "redirect"],
    // Dot segments normalize OUT of the scope → the existing redirect (the
    // traversal guard, not the classifier, owns forwarding decisions).
    ["GET", "/openclaw/../v1/models", {}, "redirect"],
    // Outside the Control UI namespaces → existing redirect, whatever the headers.
    ["GET", "/setup/protected", { "sec-fetch-dest": "style" }, "redirect"],
    ["GET", "/gateway/launch?to=dashboards", {}, "redirect"],
    ["GET", "/openclawx/fonts/a.css", { "sec-fetch-dest": "style" }, "redirect"],
  ])("%s %s %j → %s", (method, path, headers, expected) => {
    expect(classify(method, path, headers)).toBe(expected);
  });

  it("requestTargetPathname reduces origin-form, absolute-form and garbage to a pathname", () => {
    const { requestTargetPathname } = mount;
    expect(requestTargetPathname("/openclaw/fonts/x.css?v=1#frag")).toBe("/openclaw/fonts/x.css");
    expect(requestTargetPathname("http://host:1234/openclaw/sw.js?x")).toBe("/openclaw/sw.js");
    expect(requestTargetPathname("/openclaw/../v1/models")).toBe("/v1/models");
    expect(requestTargetPathname("")).toBe("/");
    expect(requestTargetPathname(undefined)).toBe("/");
  });
});

describe("control-ui-mount: resolveGatewayBrowserOrigin (same-origin Control UI from any hostname)", () => {
  const { resolveGatewayBrowserOrigin } = mount;
  const trustedOrigin = "https://myclaw.up.railway.app";
  const resolve = (headers) => resolveGatewayBrowserOrigin({ headers, trustedOrigin });

  it("vouches with the canonical origin when the Origin host is the host requested (custom domain, IP, second hostname)", () => {
    expect(resolve({ origin: "https://claw.example.com", host: "claw.example.com" })).toBe(trustedOrigin);
    expect(resolve({ origin: "http://203.0.113.9:3000", host: "203.0.113.9:3000" })).toBe(trustedOrigin);
    expect(resolve({ origin: "https://Claw.Example.com", host: "claw.example.com" })).toBe(trustedOrigin);
  });

  it("presents only the canonical ORIGIN even when the configured URL carries a path or trailing slash", () => {
    expect(
      resolveGatewayBrowserOrigin({
        headers: { origin: "https://claw.example.com", host: "claw.example.com" },
        trustedOrigin: "https://setup.example.com/",
      }),
    ).toBe("https://setup.example.com");
  });

  it("matches the edge's X-Forwarded-Host when the edge rewrote Host", () => {
    expect(
      resolve({
        origin: "https://claw.example.com",
        host: "internal-svc:8080",
        "x-forwarded-host": "claw.example.com, internal-svc:8080",
      }),
    ).toBe(trustedOrigin);
  });

  it("ignores an explicit default port on either side", () => {
    expect(resolve({ origin: "https://claw.example.com", host: "claw.example.com:443" })).toBe(trustedOrigin);
    expect(resolve({ origin: "http://claw.example.com:80", host: "claw.example.com" })).toBe(trustedOrigin);
  });

  it("leaves a cross-origin, missing or malformed Origin — or no canonical origin — to the gateway's allowlist", () => {
    expect(resolve({ origin: "https://evil.example", host: "claw.example.com" })).toBeNull();
    expect(resolve({ origin: "https://claw.example.com:8443", host: "claw.example.com" })).toBeNull();
    expect(resolve({ host: "claw.example.com" })).toBeNull();
    expect(resolve({ origin: "null", host: "claw.example.com" })).toBeNull();
    expect(resolve({ origin: "https://claw.example.com/path", host: "claw.example.com" })).toBeNull();
    expect(resolve({ origin: "https://user@claw.example.com", host: "claw.example.com" })).toBeNull();
    expect(
      resolveGatewayBrowserOrigin({ headers: { origin: "https://a.b", host: "a.b" }, trustedOrigin: "" }),
    ).toBeNull();
    expect(
      resolveGatewayBrowserOrigin({ headers: { origin: "https://a.b", host: "a.b" }, trustedOrigin: "not a url" }),
    ).toBeNull();
    expect(resolveGatewayBrowserOrigin()).toBeNull();
  });

  it("does not vouch for a downgraded Origin on the requested host", () => {
    expect(resolve({ origin: "http://claw.example.com:443", host: "claw.example.com" })).toBeNull();
    expect(resolve({ origin: "https://claw.example.com:80", host: "claw.example.com" })).toBeNull();
    expect(
      resolve({ origin: "http://claw.example.com", host: "claw.example.com", "x-forwarded-proto": "https" }),
    ).toBeNull();
    expect(
      resolve({ origin: "https://claw.example.com", host: "claw.example.com", "x-forwarded-proto": "http" }),
    ).toBe(trustedOrigin);
  });

  it("rejects plain HTTP downgrade of the canonical HTTPS origin even without X-Forwarded-Proto", () => {
    expect(resolve({ origin: "http://myclaw.up.railway.app", host: "myclaw.up.railway.app" })).toBeNull();
    expect(
      resolve({
        origin: "http://myclaw.up.railway.app",
        host: "myclaw.up.railway.app",
        "x-forwarded-proto": "http",
      }),
    ).toBeNull();
    expect(
      resolve({
        origin: "http://MYCLAW.UP.RAILWAY.APP",
        host: "myclaw.up.railway.app",
      }),
    ).toBeNull();
    expect(
      resolve({
        origin: "http://myclaw.up.railway.app.",
        host: "myclaw.up.railway.app.",
      }),
    ).toBeNull();
    expect(
      resolve({
        origin: "http://myclaw.up.railway.app..",
        host: "myclaw.up.railway.app..",
      }),
    ).toBeNull();
    expect(
      mount.classifyBrowserOrigin({
        headers: { origin: "http://myclaw.up.railway.app", host: "myclaw.up.railway.app" },
        trustedOrigin,
      }),
    ).toBe("cross");
    expect(
      mount.classifyBrowserOrigin({
        headers: { origin: "http://myclaw.up.railway.app.", host: "myclaw.up.railway.app." },
        trustedOrigin,
      }),
    ).toBe("cross");
  });

  it("ignores untrusted X-Forwarded-Host while honoring trusted proxy rewrites on loopback and CDN-fronted PaaS hosts", () => {
    expect(
      resolveGatewayBrowserOrigin({
        headers: {
          origin: "https://evil.example",
          host: "internal-svc:8080",
          "x-forwarded-host": "evil.example",
        },
        trustedOrigin,
        trustForwardedHost: false,
      }),
    ).toBeNull();
    expect(
      resolveGatewayBrowserOrigin({
        headers: {
          origin: "https://evil.example",
          host: "myclaw.up.railway.app",
          "x-forwarded-host": "evil.example",
        },
        trustedOrigin,
        trustForwardedHost: false,
      }),
    ).toBeNull();
    expect(
      resolveGatewayBrowserOrigin({
        headers: {
          origin: trustedOrigin,
          host: "internal-svc:8080",
        },
        trustedOrigin,
        trustForwardedHost: false,
      }),
    ).toBe(trustedOrigin);
    expect(
      mount.classifyBrowserOrigin({
        headers: {
          origin: "https://evil.example",
          host: "internal-svc:8080",
          "x-forwarded-host": "evil.example",
        },
        trustedOrigin,
        trustForwardedHost: false,
      }),
    ).toBe("cross");

    // Zero-config nginx/Apache loopback proxy where Host is localhost:3000 and
    // resolveSetupUrl() falls back to http://localhost:3000.
    expect(
      resolveGatewayBrowserOrigin({
        headers: {
          host: "localhost:3000",
          "x-forwarded-host": "my-vps.example.com",
          "x-forwarded-proto": "https",
          origin: "https://my-vps.example.com",
        },
        trustedOrigin: "http://localhost:3000",
        trustForwardedHost: true,
      }),
    ).toBe("http://localhost:3000");
    expect(
      mount.classifyBrowserOrigin({
        headers: {
          host: "localhost:3000",
          "x-forwarded-host": "my-vps.example.com",
          "x-forwarded-proto": "https",
          origin: "https://my-vps.example.com",
        },
        trustedOrigin: "http://localhost:3000",
        trustForwardedHost: true,
      }),
    ).toBe("same");

    // CDN/front-proxy fronting Render/Railway on a custom domain where Host is
    // rewritten to the PaaS backend host and X-Forwarded-Host carries the custom domain.
    expect(
      resolveGatewayBrowserOrigin({
        headers: {
          host: "myclaw.up.railway.app",
          "x-forwarded-host": "claw.mycompany.com",
          "x-forwarded-proto": "https",
          origin: "https://claw.mycompany.com",
        },
        trustedOrigin,
        trustForwardedHost: true,
      }),
    ).toBe(trustedOrigin);
    expect(
      mount.classifyBrowserOrigin({
        headers: {
          host: "myclaw.up.railway.app",
          "x-forwarded-host": "claw.mycompany.com",
          "x-forwarded-proto": "https",
          origin: "https://claw.mycompany.com",
        },
        trustedOrigin,
        trustForwardedHost: true,
      }),
    ).toBe("same");
  });
});

describe("control-ui-mount: resolveGatewayForwardedHost", () => {
  const { resolveGatewayForwardedHost } = mount;

  it("returns the canonical host for HTTPS canonical origins including custom ports and CDN domains", () => {
    expect(
      resolveGatewayForwardedHost({
        gatewayOrigin: "https://app.example.test",
        headers: { host: "app.example.test", origin: "https://app.example.test", "x-forwarded-proto": "https" },
        remoteAddress: "10.0.0.5",
      }),
    ).toBe("app.example.test");
    expect(
      resolveGatewayForwardedHost({
        gatewayOrigin: "https://app.example.test:8443",
        headers: { host: "app.example.test:8443", origin: "https://app.example.test:8443" },
        remoteAddress: "10.0.0.5",
      }),
    ).toBe("app.example.test:8443");
    expect(
      resolveGatewayForwardedHost({
        gatewayOrigin: "https://my-app.onrender.com",
        headers: {
          host: "my-app.onrender.com",
          "x-forwarded-host": "claw.mycompany.com",
          "x-forwarded-proto": "https",
          origin: "https://claw.mycompany.com",
        },
        remoteAddress: "10.0.0.5",
      }),
    ).toBe("my-app.onrender.com");
  });

  it("does not forward http://localhost:3000 Host for remote HTTPS fallback, non-3000 ports, or proxied peers", () => {
    // Remote HTTPS operator when ALPHACLAW_SETUP_URL is unset (fallback http://localhost:3000).
    expect(
      resolveGatewayForwardedHost({
        gatewayOrigin: "http://localhost:3000",
        headers: {
          host: "my-vps.example.com",
          "x-forwarded-proto": "https",
          origin: "https://my-vps.example.com",
        },
        remoteAddress: "127.0.0.1",
      }),
    ).toBeNull();
    // Local operator on non-3000 PORT=8080 mapped onto http://localhost:3000 fallback.
    expect(
      resolveGatewayForwardedHost({
        gatewayOrigin: "http://localhost:3000",
        headers: {
          host: "localhost:8080",
          origin: "http://localhost:8080",
        },
        remoteAddress: "127.0.0.1",
      }),
    ).toBeNull();
    // Proxied request arriving over loopback with X-Forwarded-For even when Origin matches.
    expect(
      resolveGatewayForwardedHost({
        gatewayOrigin: "http://localhost:3000",
        headers: {
          host: "localhost:3000",
          origin: "http://localhost:3000",
          "x-forwarded-for": "203.0.113.10",
        },
        remoteAddress: "127.0.0.1",
      }),
    ).toBeNull();
    // Non-loopback TCP peer claiming http://localhost:3000.
    expect(
      resolveGatewayForwardedHost({
        gatewayOrigin: "http://localhost:3000",
        headers: {
          host: "localhost:3000",
          origin: "http://localhost:3000",
        },
        remoteAddress: "10.0.0.5",
      }),
    ).toBeNull();
    // Non-loopback plain HTTP origin.
    expect(
      resolveGatewayForwardedHost({
        gatewayOrigin: "http://203.0.113.9:3000",
        headers: {
          host: "203.0.113.9:3000",
          origin: "http://203.0.113.9:3000",
        },
        remoteAddress: "127.0.0.1",
      }),
    ).toBeNull();
  });

  it("forwards Host for a direct loopback browser on its exact http loopback origin with no proxy headers", () => {
    expect(
      resolveGatewayForwardedHost({
        gatewayOrigin: "http://localhost:3000",
        headers: { host: "localhost:3000", origin: "http://localhost:3000" },
        remoteAddress: "127.0.0.1",
      }),
    ).toBe("localhost:3000");
    expect(
      resolveGatewayForwardedHost({
        gatewayOrigin: "http://127.0.0.1:8080",
        headers: { host: "127.0.0.1:8080", origin: "http://127.0.0.1:8080" },
        remoteAddress: "::ffff:127.0.0.1",
      }),
    ).toBe("127.0.0.1:8080");
    expect(
      resolveGatewayForwardedHost({
        gatewayOrigin: "http://[::1]:3000",
        headers: { host: "[::1]:3000", origin: "http://[::1]:3000" },
        remoteAddress: "::1",
      }),
    ).toBe("[::1]:3000");
  });

  it("refuses canonical HTTPS Host forwarding for plain-HTTP or missing origins and rejects malformed/proxied inputs", () => {
    // Plain-HTTP non-canonical LAN IP, custom domain, or trailing-dot origin must NOT get HTTPS Host.
    expect(
      resolveGatewayForwardedHost({
        gatewayOrigin: "https://app.example.test",
        headers: { host: "203.0.113.9:3000", origin: "http://203.0.113.9:3000" },
        remoteAddress: "127.0.0.1",
      }),
    ).toBeNull();
    expect(
      resolveGatewayForwardedHost({
        gatewayOrigin: "https://app.example.test",
        headers: { host: "custom.example.com", origin: "http://custom.example.com" },
        remoteAddress: "10.0.0.5",
      }),
    ).toBeNull();
    expect(
      resolveGatewayForwardedHost({
        gatewayOrigin: "https://app.example.test",
        headers: { host: "app.example.test.", origin: "http://app.example.test." },
        remoteAddress: "127.0.0.1",
      }),
    ).toBeNull();
    expect(
      resolveGatewayForwardedHost({
        gatewayOrigin: "https://app.example.test",
        headers: { host: "app.example.test" },
        remoteAddress: "127.0.0.1",
      }),
    ).toBeNull();
    expect(
      resolveGatewayForwardedHost({
        gatewayOrigin: "https://app.example.test",
        headers: { host: "app.example.test", origin: "not-an-origin" },
        remoteAddress: "127.0.0.1",
      }),
    ).toBeNull();
    // Invalid gatewayOrigin, missing/invalid loopback peers, and all proxy forwarding headers (incl. empty values).
    expect(resolveGatewayForwardedHost()).toBeNull();
    expect(resolveGatewayForwardedHost({ gatewayOrigin: "ftp://localhost:3000" })).toBeNull();
    expect(
      resolveGatewayForwardedHost({
        gatewayOrigin: "http://localhost:3000",
        headers: { origin: "http://localhost:3000" },
        remoteAddress: "",
      }),
    ).toBeNull();
    for (const badPeer of ["127.0.0.256", "127.0.0.01"]) {
      expect(
        resolveGatewayForwardedHost({
          gatewayOrigin: "http://localhost:3000",
          headers: { origin: "http://localhost:3000" },
          remoteAddress: badPeer,
        }),
        badPeer,
      ).toBeNull();
    }
    for (const proxyHeader of [
      { forwarded: "for=203.0.113.10" },
      { "x-real-ip": "203.0.113.10" },
      { "cf-visitor": '{"scheme":"https"}' },
      { "cf-connecting-ip": "203.0.113.10" },
      { "x-forwarded-for": "" },
      { "x-forwarded-for": "   " },
    ]) {
      expect(
        resolveGatewayForwardedHost({
          gatewayOrigin: "http://localhost:3000",
          headers: { origin: "http://localhost:3000", ...proxyHeader },
          remoteAddress: "127.0.0.1",
        }),
        JSON.stringify(proxyHeader),
      ).toBeNull();
    }
  });
});
