const fs = require("fs");
const os = require("os");
const path = require("path");

const {
  createModelCatalogCache,
  kModelCatalogBootstrapSource,
  kModelCatalogRefreshBackoffMs,
} = require("../../lib/server/model-catalog-cache");
const {
  kFallbackOnboardingModels,
  mergeCatalogModels,
} = require("../../lib/server/constants");

const flushPromises = async () => {
  await Promise.resolve();
  await Promise.resolve();
};

const normalizeModels = (models = []) =>
  (Array.isArray(models) ? models : [])
    .filter((model) => model?.key)
    .map((model) => ({
      key: model.key,
      provider: String(model.key).split("/")[0] || "",
      label: model.name || model.label || model.key,
    }));

const writeCacheFile = ({
  cachePath,
  fetchedAt = 1000,
  openclawVersion = null,
  models = [],
}) => {
  fs.mkdirSync(path.dirname(cachePath), { recursive: true });
  fs.writeFileSync(
    cachePath,
    `${JSON.stringify(
      { version: 2, fetchedAt, openclawVersion, models },
      null,
      2,
    )}\n`,
    "utf8",
  );
};

describe("server/model-catalog-cache", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("ships a full bootstrap model catalog for cold starts", () => {
    // 2026.7's CLI curates `models list --all` down to ~86 entries (the
    // 2026.4-era list enumerated every Bedrock variant) — assert a healthy
    // floor, not the old inflated count.
    expect(kFallbackOnboardingModels.length).toBeGreaterThan(50);
    expect(kFallbackOnboardingModels).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          key: "anthropic/claude-opus-4-7",
          label: "Claude Opus 4.7",
        }),
      ]),
    );

    // PR #111: all six curated MiniMax rows survive the load-time merge —
    // the generated bootstrap file carries none of them, and regenerating it
    // can no longer erase them (they live in model-catalog-curated.json).
    const kCuratedMinimaxKeys = [
      "minimax-cn/MiniMax-M2.7",
      "minimax-cn/MiniMax-M2.7-highspeed",
      "minimax-cn/MiniMax-M3",
      "minimax/MiniMax-M2.7",
      "minimax/MiniMax-M2.7-highspeed",
      "minimax/MiniMax-M3",
    ];
    for (const key of kCuratedMinimaxKeys) {
      expect(
        kFallbackOnboardingModels.some((model) => model.key === key),
        key,
      ).toBe(true);
    }
    // Upstream sync (043ac5de): the 2026.7.1-2 snapshot predates Claude 5.5,
    // GPT-6.x and Gemini 3.1 Pro, and a 2026.10.4 box without a running
    // gateway lists no provider models — onboarding renders from these rows.
    for (const key of [
      "anthropic/claude-opus-5-5",
      "anthropic/claude-opus-5-6",
      "anthropic/claude-sonnet-5-5",
      "anthropic/claude-haiku-5-5",
      "openai/gpt-6.1-sol",
      "openai/gpt-6-astra",
      "openai/gpt-6-sol",
      "openai/gpt-6-luna",
      "google/gemini-3.1-pro-preview",
    ]) {
      expect(
        kFallbackOnboardingModels.some((model) => model.key === key),
        key,
      ).toBe(true);
    }
    // Output stays localeCompare-sorted by key end to end.
    const keys = kFallbackOnboardingModels.map((model) => model.key);
    expect(keys).toEqual([...keys].sort((a, b) => a.localeCompare(b)));
  });

  it("merges curated catalog rows with generated rows winning on key collision", () => {
    const merged = mergeCatalogModels(
      [
        { key: "minimax/MiniMax-M3", provider: "minimax", label: "Generated M3" },
        { key: "openai/gpt-6", provider: "openai", label: "GPT-6" },
      ],
      [
        { key: "minimax/MiniMax-M3", provider: "minimax", label: "Curated M3" },
        { key: "minimax-cn/MiniMax-M3", provider: "minimax-cn", label: "MiniMax-M3" },
        { badShape: true },
      ],
    );
    const byKey = Object.fromEntries(merged.map((model) => [model.key, model]));
    // Freshest-from-CLI beats hand-curated on the same key.
    expect(byKey["minimax/MiniMax-M3"].label).toBe("Generated M3");
    expect(byKey["minimax-cn/MiniMax-M3"].label).toBe("MiniMax-M3");
    expect(byKey["openai/gpt-6"].label).toBe("GPT-6");
    expect(merged.length).toBe(3);
  });

  it("returns cached models immediately and shares a single in-flight refresh", async () => {
    const tempRoot = fs.mkdtempSync(
      path.join(os.tmpdir(), "alphaclaw-model-catalog-cache-"),
    );
    const cachePath = path.join(tempRoot, "cache", "model-catalog.json");
    writeCacheFile({
      cachePath,
      fetchedAt: 111,
      models: normalizeModels([{ key: "openai/gpt-cached", label: "Cached" }]),
    });

    let resolveShell;
    const execFileCmd = vi.fn(
      () =>
        new Promise((resolve) => {
          resolveShell = resolve;
        }),
    );
    const parseJsonFromNoisyOutput = vi.fn(() => ({
      models: [{ key: "openai/gpt-fresh", name: "Fresh" }],
    }));
    const cache = createModelCatalogCache({
      cachePath,
      execFileCmd,
      gatewayEnv: () => ({ OPENCLAW_GATEWAY_TOKEN: "token" }),
      parseJsonFromNoisyOutput,
      normalizeOnboardingModels: normalizeModels,
      readOpenclawVersion: vi.fn(() => "2026.4.14"),
    });

    const first = await cache.getCatalogResponse();
    const second = await cache.getCatalogResponse();

    expect(first).toEqual({
      ok: true,
      source: "cache",
      fetchedAt: 111,
      stale: true,
      refreshing: true,
      models: normalizeModels([{ key: "openai/gpt-cached", label: "Cached" }]),
    });
    expect(second.source).toBe("cache");
    expect(second.refreshing).toBe(true);
    await flushPromises();
    expect(execFileCmd).toHaveBeenCalledTimes(1);

    resolveShell("{}");
    await flushPromises();

    const fresh = await cache.getCatalogResponse();
    expect(fresh).toEqual({
      ok: true,
      source: "openclaw",
      fetchedAt: expect.any(Number),
      stale: false,
      refreshing: false,
      models: normalizeModels([{ key: "openai/gpt-fresh", name: "Fresh" }]),
    });
    const written = JSON.parse(fs.readFileSync(cachePath, "utf8"));
    expect(written.openclawVersion).toBe("2026.4.14");
    expect(written.models).toEqual(
      normalizeModels([{ key: "openai/gpt-fresh", name: "Fresh" }]),
    );
  });

  it("bootstraps with the bundled catalog while the initial catalog loads in the background", async () => {
    const tempRoot = fs.mkdtempSync(
      path.join(os.tmpdir(), "alphaclaw-model-catalog-bootstrap-"),
    );
    const cachePath = path.join(tempRoot, "cache", "model-catalog.json");

    let resolveShell;
    const execFileCmd = vi.fn(
      () =>
        new Promise((resolve) => {
          resolveShell = resolve;
        }),
    );
    const parseJsonFromNoisyOutput = vi.fn(() => ({
      models: [{ key: "anthropic/claude-opus-4-7", name: "Claude Opus 4.7" }],
    }));
    const cache = createModelCatalogCache({
      cachePath,
      execFileCmd,
      parseJsonFromNoisyOutput,
      normalizeOnboardingModels: normalizeModels,
      readOpenclawVersion: vi.fn(() => "2026.4.15"),
    });

    const initial = await cache.getCatalogResponse();
    const repeated = await cache.getCatalogResponse();

    expect(initial).toEqual({
      ok: true,
      source: kModelCatalogBootstrapSource,
      fetchedAt: null,
      stale: true,
      refreshing: true,
      models: kFallbackOnboardingModels,
    });
    expect(repeated.source).toBe(kModelCatalogBootstrapSource);
    expect(repeated.refreshing).toBe(true);
    await flushPromises();
    expect(execFileCmd).toHaveBeenCalledTimes(1);

    resolveShell("{}");
    await flushPromises();

    const fresh = await cache.getCatalogResponse();
    expect(fresh).toEqual({
      ok: true,
      source: "openclaw",
      fetchedAt: expect.any(Number),
      stale: false,
      refreshing: false,
      models: normalizeModels([
        { key: "anthropic/claude-opus-4-7", name: "Claude Opus 4.7" },
      ]),
    });
  });

  it("serves the bundled catalog without refreshing when dynamic refresh is disabled", async () => {
    const tempRoot = fs.mkdtempSync(
      path.join(os.tmpdir(), "alphaclaw-model-catalog-bootstrap-only-"),
    );
    const cachePath = path.join(tempRoot, "cache", "model-catalog.json");
    const execFileCmd = vi.fn().mockResolvedValue("{}");
    const cache = createModelCatalogCache({
      cachePath,
      execFileCmd,
      normalizeOnboardingModels: normalizeModels,
      shouldStartDynamicRefresh: () => false,
    });

    const initial = await cache.getCatalogResponse();
    const repeated = await cache.getCatalogResponse();

    expect(initial).toEqual({
      ok: true,
      source: kModelCatalogBootstrapSource,
      fetchedAt: null,
      stale: true,
      refreshing: false,
      models: kFallbackOnboardingModels,
    });
    expect(repeated.refreshing).toBe(false);
    expect(execFileCmd).not.toHaveBeenCalled();
  });

  it("serves stale disk cache without refreshing when dynamic refresh is disabled", async () => {
    const tempRoot = fs.mkdtempSync(
      path.join(os.tmpdir(), "alphaclaw-model-catalog-cache-only-"),
    );
    const cachePath = path.join(tempRoot, "cache", "model-catalog.json");
    writeCacheFile({
      cachePath,
      fetchedAt: 333,
      models: normalizeModels([{ key: "anthropic/claude-opus-4-7" }]),
    });
    const execFileCmd = vi.fn().mockResolvedValue("{}");
    const cache = createModelCatalogCache({
      cachePath,
      execFileCmd,
      normalizeOnboardingModels: normalizeModels,
      shouldStartDynamicRefresh: () => false,
    });

    const response = await cache.getCatalogResponse();

    expect(response).toEqual({
      ok: true,
      source: "cache",
      fetchedAt: 333,
      stale: true,
      refreshing: false,
      models: normalizeModels([{ key: "anthropic/claude-opus-4-7" }]),
    });
    expect(execFileCmd).not.toHaveBeenCalled();
  });

  it("marks a fresh memory cache stale when the openclaw version changes", async () => {
    const tempRoot = fs.mkdtempSync(
      path.join(os.tmpdir(), "alphaclaw-model-catalog-version-bust-"),
    );
    const cachePath = path.join(tempRoot, "cache", "model-catalog.json");

    let currentVersion = "2026.4.14";
    let resolveRefresh;
    const execFileCmd = vi
      .fn()
      .mockResolvedValueOnce("{}")
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveRefresh = resolve;
          }),
      );
    const parseJsonFromNoisyOutput = vi
      .fn()
      .mockReturnValueOnce({
        models: [{ key: "anthropic/claude-opus-4-6", name: "Claude Opus 4.6" }],
      })
      .mockReturnValueOnce({
        models: [{ key: "anthropic/claude-opus-4-7", name: "Claude Opus 4.7" }],
      });
    const readOpenclawVersion = vi.fn(({ refresh } = {}) =>
      refresh ? currentVersion : currentVersion,
    );
    const cache = createModelCatalogCache({
      cachePath,
      execFileCmd,
      parseJsonFromNoisyOutput,
      normalizeOnboardingModels: normalizeModels,
      readOpenclawVersion,
    });

    const bootstrap = await cache.getCatalogResponse();
    expect(bootstrap).toEqual({
      ok: true,
      source: kModelCatalogBootstrapSource,
      fetchedAt: null,
      stale: true,
      refreshing: true,
      models: kFallbackOnboardingModels,
    });
    await flushPromises();

    const initial = await cache.getCatalogResponse();
    expect(initial).toEqual({
      ok: true,
      source: "openclaw",
      fetchedAt: expect.any(Number),
      stale: false,
      refreshing: false,
      models: normalizeModels([
        { key: "anthropic/claude-opus-4-6", name: "Claude Opus 4.6" },
      ]),
    });

    currentVersion = "2026.4.15";

    const stale = await cache.getCatalogResponse();
    expect(stale).toEqual({
      ok: true,
      source: "cache",
      fetchedAt: expect.any(Number),
      stale: true,
      refreshing: true,
      models: normalizeModels([
        { key: "anthropic/claude-opus-4-6", name: "Claude Opus 4.6" },
      ]),
    });
    await flushPromises();
    expect(execFileCmd).toHaveBeenCalledTimes(2);

    resolveRefresh("{}");
    await flushPromises();

    const refreshed = await cache.getCatalogResponse();
    expect(refreshed).toEqual({
      ok: true,
      source: "openclaw",
      fetchedAt: expect.any(Number),
      stale: false,
      refreshing: false,
      models: normalizeModels([
        { key: "anthropic/claude-opus-4-7", name: "Claude Opus 4.7" },
      ]),
    });

    const written = JSON.parse(fs.readFileSync(cachePath, "utf8"));
    expect(written.openclawVersion).toBe("2026.4.15");
  });

  it("keeps serving cache after refresh failures and retries after backoff", async () => {
    vi.useFakeTimers();
    const tempRoot = fs.mkdtempSync(
      path.join(os.tmpdir(), "alphaclaw-model-catalog-backoff-"),
    );
    const cachePath = path.join(tempRoot, "cache", "model-catalog.json");
    writeCacheFile({
      cachePath,
      fetchedAt: 222,
      openclawVersion: "2026.4.14",
      models: normalizeModels([{ key: "openai/gpt-cached", label: "Cached" }]),
    });

    const execFileCmd = vi
      .fn()
      .mockRejectedValueOnce(new Error("boom"))
      .mockResolvedValueOnce("{}");
    const parseJsonFromNoisyOutput = vi.fn(() => ({
      models: [{ key: "openai/gpt-retried", name: "Retried" }],
    }));
    const cache = createModelCatalogCache({
      cachePath,
      execFileCmd,
      parseJsonFromNoisyOutput,
      normalizeOnboardingModels: normalizeModels,
      readOpenclawVersion: vi.fn(() => "2026.4.14"),
      setTimeoutFn: setTimeout,
      clearTimeoutFn: clearTimeout,
    });

    const cached = await cache.getCatalogResponse();
    expect(cached.source).toBe("cache");
    expect(cached.refreshing).toBe(true);
    await flushPromises();
    expect(execFileCmd).toHaveBeenCalledTimes(1);

    await flushPromises();

    const afterFailure = await cache.getCatalogResponse();
    expect(afterFailure).toEqual({
      ok: true,
      source: "cache",
      fetchedAt: 222,
      stale: true,
      refreshing: true,
      models: normalizeModels([{ key: "openai/gpt-cached", label: "Cached" }]),
    });

    await vi.advanceTimersByTimeAsync(kModelCatalogRefreshBackoffMs - 1);
    await flushPromises();
    expect(execFileCmd).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1);
    await flushPromises();
    expect(execFileCmd).toHaveBeenCalledTimes(2);

    const fresh = await cache.getCatalogResponse();
    expect(fresh).toEqual({
      ok: true,
      source: "openclaw",
      fetchedAt: expect.any(Number),
      stale: false,
      refreshing: false,
      models: normalizeModels([{ key: "openai/gpt-retried", name: "Retried" }]),
    });
  });

  it("recovers model catalog JSON from failed command output", async () => {
    const tempRoot = fs.mkdtempSync(
      path.join(os.tmpdir(), "alphaclaw-model-catalog-recover-"),
    );
    const cachePath = path.join(tempRoot, "cache", "model-catalog.json");
    const err = new Error("plugin load failed");
    err.stdout =
      'prefix\n{"models":[{"key":"anthropic/claude-opus-4-7","name":"Claude Opus 4.7"}]}\n';
    err.stderr =
      '[plugins] google failed to load from /app/node_modules/openclaw/dist/extensions/google/index.js';
    const execFileCmd = vi.fn().mockRejectedValue(err);
    const parseJsonFromNoisyOutput = vi.fn((raw) =>
      String(raw).includes('"models"')
        ? {
            models: [
              {
                key: "anthropic/claude-opus-4-7",
                name: "Claude Opus 4.7",
              },
            ],
          }
        : null,
    );
    const logger = { error: vi.fn(), warn: vi.fn() };
    const cache = createModelCatalogCache({
      cachePath,
      execFileCmd,
      parseJsonFromNoisyOutput,
      normalizeOnboardingModels: normalizeModels,
      readOpenclawVersion: vi.fn(() => "2026.4.24"),
      logger,
    });

    const bootstrap = await cache.getCatalogResponse();
    expect(bootstrap).toEqual({
      ok: true,
      source: kModelCatalogBootstrapSource,
      fetchedAt: null,
      stale: true,
      refreshing: true,
      models: kFallbackOnboardingModels,
    });
    await flushPromises();

    const response = await cache.getCatalogResponse();

    expect(response).toEqual({
      ok: true,
      source: "openclaw",
      fetchedAt: expect.any(Number),
      stale: false,
      refreshing: false,
      models: normalizeModels([
        { key: "anthropic/claude-opus-4-7", name: "Claude Opus 4.7" },
      ]),
    });
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining("Recovered model catalog from failed command output"),
    );
  });

  it("serves the bundled catalog when no cache exists and retries after backoff", async () => {
    vi.useFakeTimers();
    const tempRoot = fs.mkdtempSync(
      path.join(os.tmpdir(), "alphaclaw-model-catalog-fallback-"),
    );
    const cachePath = path.join(tempRoot, "cache", "model-catalog.json");
    const execFileCmd = vi
      .fn()
      .mockRejectedValueOnce(new Error("boom"))
      .mockResolvedValueOnce("{}");
    const parseJsonFromNoisyOutput = vi.fn(() => ({
      models: [{ key: "anthropic/claude-opus-4-7", name: "Claude Opus 4.7" }],
    }));
    const cache = createModelCatalogCache({
      cachePath,
      execFileCmd,
      parseJsonFromNoisyOutput,
      normalizeOnboardingModels: normalizeModels,
      readOpenclawVersion: vi.fn(() => "2026.4.14"),
      setTimeoutFn: setTimeout,
      clearTimeoutFn: clearTimeout,
    });

    const response = await cache.getCatalogResponse();

    expect(response).toEqual({
      ok: true,
      source: kModelCatalogBootstrapSource,
      fetchedAt: null,
      stale: true,
      refreshing: true,
      models: kFallbackOnboardingModels,
    });
    await flushPromises();
    expect(execFileCmd).toHaveBeenCalledTimes(1);

    await flushPromises();

    await vi.advanceTimersByTimeAsync(kModelCatalogRefreshBackoffMs - 1);
    await flushPromises();
    expect(execFileCmd).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1);
    await flushPromises();
    expect(execFileCmd).toHaveBeenCalledTimes(2);

    const fresh = await cache.getCatalogResponse();
    expect(fresh).toEqual({
      ok: true,
      source: "openclaw",
      fetchedAt: expect.any(Number),
      stale: false,
      refreshing: false,
      models: normalizeModels([
        { key: "anthropic/claude-opus-4-7", name: "Claude Opus 4.7" },
      ]),
    });
  });
  it("never persists or serves as fresh the configured-only catalog the CLI lists without a gateway", async () => {
    vi.useFakeTimers();
    const tempRoot = fs.mkdtempSync(
      path.join(os.tmpdir(), "alphaclaw-model-catalog-offline-"),
    );
    const cachePath = path.join(tempRoot, "cache", "model-catalog.json");
    const execFileCmd = vi.fn().mockResolvedValue("{}");
    const parseJsonFromNoisyOutput = vi
      .fn()
      .mockReturnValueOnce({
        models: [{ key: "custom/only-configured", name: "Only Configured" }],
      })
      .mockReturnValueOnce({
        models: [{ key: "anthropic/claude-opus-4-7", name: "Claude Opus 4.7" }],
      });
    const isGatewayRunning = vi
      .fn()
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true);
    const cache = createModelCatalogCache({
      cachePath,
      execFileCmd,
      parseJsonFromNoisyOutput,
      normalizeOnboardingModels: normalizeModels,
      readOpenclawVersion: vi.fn(() => "2026.10.10"),
      isGatewayRunning,
      setTimeoutFn: setTimeout,
      clearTimeoutFn: clearTimeout,
    });

    await cache.getCatalogResponse();
    await vi.advanceTimersByTimeAsync(0);
    await flushPromises();
    expect(execFileCmd).toHaveBeenCalledTimes(1);

    const offline = await cache.getCatalogResponse();
    expect(offline).toMatchObject({ source: "cache", stale: true, refreshing: true });
    expect(offline.models).toEqual(
      mergeCatalogModels(
        normalizeModels([{ key: "custom/only-configured", name: "Only Configured" }]),
        kFallbackOnboardingModels,
      ),
    );
    expect(fs.existsSync(cachePath)).toBe(false);
    expect(execFileCmd).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(kModelCatalogRefreshBackoffMs);
    await flushPromises();
    expect(execFileCmd).toHaveBeenCalledTimes(2);

    const fresh = await cache.getCatalogResponse();
    expect(fresh).toMatchObject({ source: "openclaw", stale: false });
    expect(fresh.models).toEqual(
      normalizeModels([{ key: "anthropic/claude-opus-4-7", name: "Claude Opus 4.7" }]),
    );
    expect(fs.existsSync(cachePath)).toBe(true);
  });

  it("treats the catalog as configured-only when the CLI says it found no gateway", async () => {
    vi.useFakeTimers();
    const tempRoot = fs.mkdtempSync(
      path.join(os.tmpdir(), "alphaclaw-model-catalog-cli-offline-"),
    );
    const cachePath = path.join(tempRoot, "cache", "model-catalog.json");
    const execFileCmd = vi
      .fn()
      .mockImplementationOnce(async (_file, _args, opts) => {
        opts.onOutput("Gateway is not running. Showing the local model catalog.\n", "stderr");
        return "{}";
      })
      .mockResolvedValueOnce("{}");
    const parseJsonFromNoisyOutput = vi
      .fn()
      .mockReturnValueOnce({
        models: [{ key: "custom/only-configured", name: "Only Configured" }],
      })
      .mockReturnValueOnce({
        models: [{ key: "anthropic/claude-opus-4-7", name: "Claude Opus 4.7" }],
      });
    const cache = createModelCatalogCache({
      cachePath,
      execFileCmd,
      parseJsonFromNoisyOutput,
      normalizeOnboardingModels: normalizeModels,
      readOpenclawVersion: vi.fn(() => "2026.11.2"),
      isGatewayRunning: vi.fn(() => true),
      setTimeoutFn: setTimeout,
      clearTimeoutFn: clearTimeout,
    });

    await cache.getCatalogResponse();
    await vi.advanceTimersByTimeAsync(0);
    await flushPromises();
    const offline = await cache.getCatalogResponse();
    expect(offline).toMatchObject({ source: "cache", stale: true, refreshing: true });
    expect(fs.existsSync(cachePath)).toBe(false);

    await vi.advanceTimersByTimeAsync(kModelCatalogRefreshBackoffMs);
    await flushPromises();
    expect(execFileCmd).toHaveBeenCalledTimes(2);
    expect(await cache.getCatalogResponse()).toMatchObject({ source: "openclaw", stale: false });
    expect(fs.existsSync(cachePath)).toBe(true);
  });

  it("waits for the gateway without re-running the CLI while the configured-only list is in memory", async () => {
    vi.useFakeTimers();
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "alphaclaw-model-catalog-down-"));
    const cachePath = path.join(tempRoot, "cache", "model-catalog.json");
    const execFileCmd = vi.fn().mockResolvedValue("{}");
    const parseJsonFromNoisyOutput = vi.fn(() => ({ models: [{ key: "custom/only-configured", name: "Only Configured" }] }));
    let gatewayUp = false;
    const cache = createModelCatalogCache({
      cachePath,
      execFileCmd,
      parseJsonFromNoisyOutput,
      normalizeOnboardingModels: normalizeModels,
      readOpenclawVersion: vi.fn(() => "2026.11.2"),
      isGatewayRunning: vi.fn(async () => gatewayUp),
      setTimeoutFn: setTimeout,
      clearTimeoutFn: clearTimeout,
    });

    await cache.getCatalogResponse();
    await vi.advanceTimersByTimeAsync(0);
    await flushPromises();
    expect(execFileCmd).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(kModelCatalogRefreshBackoffMs * 3);
    await flushPromises();
    expect(execFileCmd).toHaveBeenCalledTimes(1);

    gatewayUp = true;
    await vi.advanceTimersByTimeAsync(kModelCatalogRefreshBackoffMs);
    await flushPromises();
    expect(execFileCmd).toHaveBeenCalledTimes(2);
    expect(await cache.getCatalogResponse()).toMatchObject({ source: "openclaw", stale: false });
  });

  it("forces a fresh catalog load when requested", async () => {
    const tempRoot = fs.mkdtempSync(
      path.join(os.tmpdir(), "alphaclaw-model-catalog-force-refresh-"),
    );
    const cachePath = path.join(tempRoot, "cache", "model-catalog.json");
    let resolveRefresh;
    const execFileCmd = vi
      .fn()
      .mockResolvedValueOnce("{}")
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveRefresh = resolve;
          }),
      );
    const parseJsonFromNoisyOutput = vi
      .fn()
      .mockReturnValueOnce({
        models: [{ key: "openai/gpt-cached", name: "Cached" }],
      })
      .mockReturnValueOnce({
        models: [{ key: "moonshot/kimi-k2.5", name: "Kimi K2.5" }],
      });
    const cache = createModelCatalogCache({
      cachePath,
      execFileCmd,
      parseJsonFromNoisyOutput,
      normalizeOnboardingModels: normalizeModels,
      readOpenclawVersion: vi.fn(() => "2026.10.4"),
    });

    await cache.getCatalogResponse();
    await flushPromises();
    const initial = await cache.getCatalogResponse();
    expect(initial).toEqual(
      expect.objectContaining({ source: "openclaw", stale: false, refreshing: false }),
    );
    expect(execFileCmd).toHaveBeenCalledTimes(1);

    const refreshing = await cache.getCatalogResponse({ forceRefresh: true });
    expect(refreshing).toEqual({
      ok: true,
      source: "cache",
      fetchedAt: initial.fetchedAt,
      stale: true,
      refreshing: true,
      models: initial.models,
    });
    await vi.waitFor(() => expect(execFileCmd).toHaveBeenCalledTimes(2));

    resolveRefresh("{}");
    await flushPromises();

    const refreshed = await cache.getCatalogResponse();
    expect(refreshed).toEqual(
      expect.objectContaining({
        source: "openclaw",
        stale: false,
        refreshing: false,
        models: normalizeModels([{ key: "moonshot/kimi-k2.5", name: "Kimi K2.5" }]),
      }),
    );
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });
});
