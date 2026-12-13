const nodeFs = require("fs");
const os = require("os");
const path = require("path");
const express = require("express");
const request = require("supertest");

const { createWebhook } = require("../../lib/server/webhooks");
const { registerWebhookRoutes } = require("../../lib/server/routes/webhooks");
const { createRestartRequiredState } = require("../../lib/server/restart-required-state");
const { resetConfigUnreadableNotesForTests } = require("../../lib/server/utils/config-unreadable");

const openclawDir = "/tmp/openclaw-webhook-routes";
const configPath = path.join(openclawDir, "openclaw.json");
const constants = { OPENCLAW_DIR: openclawDir };

const createMemoryFs = (initialFiles = {}) => {
  const files = new Map(
    Object.entries(initialFiles).map(([filePath, contents]) => [
      filePath,
      String(contents),
    ]),
  );

  return {
    files,
    existsSync: (filePath) => files.has(filePath),
    readFileSync: (filePath) => {
      if (!files.has(filePath)) throw new Error(`File not found: ${filePath}`);
      return files.get(filePath);
    },
    writeFileSync: (filePath, contents) => {
      files.set(filePath, String(contents));
    },
    mkdirSync: () => {},
    rmSync: (dirPath) => {
      for (const filePath of [...files.keys()]) {
        if (filePath === dirPath || filePath.startsWith(`${dirPath}/`)) {
          files.delete(filePath);
        }
      }
    },
    statSync: (filePath) => {
      if (!files.has(filePath)) throw new Error(`File not found: ${filePath}`);
      return {
        birthtime: { toISOString: () => "2026-03-08T00:00:00.000Z" },
        ctime: { toISOString: () => "2026-03-08T00:00:00.000Z" },
      };
    },
  };
};

const createConfigFs = (config = { agents: { list: [{ id: "main", default: true }] } }) =>
  createMemoryFs({ [configPath]: JSON.stringify(config) });

const kOauthRecord = {
  callbackId: "cb-0123456789abcdef",
  createdAt: "2026-01-01T00:00:00.000Z",
  rotatedAt: "2026-02-01T00:00:00.000Z",
  lastUsedAt: "2026-03-01T00:00:00.000Z",
};

const createApp = ({
  fs,
  webhooksDb,
  gitSync,
  restartRequiredState,
  omitWebhooksDb = false,
  omitRestartState = false,
} = {}) => {
  const app = express();
  app.use(express.json());
  registerWebhookRoutes({
    app,
    fs: fs || createConfigFs(),
    constants,
    getBaseUrl: () => "https://alphaclaw.example.com",
    webhooksDb: omitWebhooksDb ? undefined : webhooksDb || {},
    gitSync,
    restartRequiredState: omitRestartState
      ? undefined
      : restartRequiredState || {
          markRequired: () => {},
          getSnapshot: async () => ({ restartRequired: false }),
        },
  });
  return app;
};

const withWebhookTokenEnv = async (value, fn) => {
  const previous = process.env.WEBHOOK_TOKEN;
  if (value === undefined) {
    delete process.env.WEBHOOK_TOKEN;
  } else {
    process.env.WEBHOOK_TOKEN = value;
  }
  try {
    return await fn();
  } finally {
    if (previous === undefined) {
      delete process.env.WEBHOOK_TOKEN;
    } else {
      process.env.WEBHOOK_TOKEN = previous;
    }
  }
};

describe("server/routes/webhooks coverage", () => {
  describe("GET /api/webhooks", () => {
    it("returns 500 when the config cannot be read", async () => {
      const app = createApp({ fs: createMemoryFs() });
      const res = await request(app).get("/api/webhooks");
      expect(res.status).toBe(500);
      expect(res.body).toEqual({ ok: false, error: "Could not read openclaw.json" });
    });

    it("computes health colors across hooks", async () => {
      const fs = createConfigFs();
      createWebhook({ fs, constants, name: "red-hook" });
      createWebhook({ fs, constants, name: "yellow-hook" });
      createWebhook({ fs, constants, name: "legacy-hook" });
      createWebhook({ fs, constants, name: "quiet-hook" });
      const app = createApp({
        fs,
        webhooksDb: {
          getHookSummaries: () => [
            {
              hookName: "red-hook",
              recentTotalCount: 5,
              recentErrorCount: 5,
              totalCount: 10,
              errorCount: 5,
            },
            {
              hookName: "yellow-hook",
              recentTotalCount: 5,
              recentErrorCount: 2,
              totalCount: 5,
              errorCount: 2,
            },
            {
              hookName: "legacy-hook",
              recentTotalCount: 0,
              recentErrorCount: 0,
              totalCount: 4,
              errorCount: 4,
            },
          ],
          getOauthCallbackByHook: (hookName) =>
            hookName === "red-hook" ? kOauthRecord : null,
        },
      });

      const res = await request(app).get("/api/webhooks");
      expect(res.status).toBe(200);
      const byName = Object.fromEntries(
        res.body.webhooks.map((hook) => [hook.name, hook]),
      );
      expect(byName["red-hook"].health).toBe("red");
      expect(byName["red-hook"].oauthCallbackEnabled).toBe(true);
      expect(byName["yellow-hook"].health).toBe("yellow");
      expect(byName["yellow-hook"].oauthCallbackEnabled).toBe(false);
      expect(byName["legacy-hook"].health).toBe("red");
      expect(byName["quiet-hook"].health).toBe("green");
      expect(byName["quiet-hook"].lastReceived).toBe(null);
      expect(byName["quiet-hook"].totalCount).toBe(0);
    });
  });

  describe("GET /api/webhooks/:name", () => {
    it("rejects invalid names", async () => {
      const app = createApp();
      const res = await request(app).get("/api/webhooks/Bad_Name");
      expect(res.status).toBe(400);
      expect(res.body.error).toContain("lowercase letters");
    });

    it("returns 404 for unknown webhooks", async () => {
      const app = createApp();
      const res = await request(app).get("/api/webhooks/missing-hook");
      expect(res.status).toBe(404);
      expect(res.body).toEqual({ ok: false, error: "Webhook not found" });
    });

    it("includes runtime token URLs when WEBHOOK_TOKEN is set", async () => {
      await withWebhookTokenEnv("secret+token", async () => {
        const fs = createConfigFs();
        createWebhook({ fs, constants, name: "detail-hook" });
        const app = createApp({
          fs,
          webhooksDb: {
            getHookSummaries: () => [
              { hookName: "detail-hook", totalCount: 2, errorCount: 0 },
            ],
            getOauthCallbackByHook: () => kOauthRecord,
          },
        });

        const res = await request(app).get("/api/webhooks/detail-hook");
        expect(res.status).toBe(200);
        expect(res.body.webhook.fullUrl).toBe(
          "https://alphaclaw.example.com/hooks/detail-hook",
        );
        expect(res.body.webhook.queryStringUrl).toBe(
          "https://alphaclaw.example.com/hooks/detail-hook?token=secret%2Btoken",
        );
        expect(res.body.webhook.authHeaderValue).toBe(
          "Authorization: Bearer secret+token",
        );
        expect(res.body.webhook.hasRuntimeToken).toBe(true);
        expect(res.body.webhook.oauthCallbackId).toBe(kOauthRecord.callbackId);
        expect(res.body.webhook.oauthCallbackUrl).toBe(
          `https://alphaclaw.example.com/oauth/${kOauthRecord.callbackId}`,
        );
        expect(res.body.webhook.oauthCallbackCreatedAt).toBe(kOauthRecord.createdAt);
        expect(res.body.webhook.oauthCallbackRotatedAt).toBe(kOauthRecord.rotatedAt);
        expect(res.body.webhook.oauthCallbackLastUsedAt).toBe(
          kOauthRecord.lastUsedAt,
        );
        expect(res.body.webhook.authNote).toContain("WEBHOOK_TOKEN");
      });
    });

    it("uses placeholder token values when WEBHOOK_TOKEN is unset", async () => {
      await withWebhookTokenEnv(undefined, async () => {
        const fs = createConfigFs();
        createWebhook({ fs, constants, name: "detail-hook" });
        const app = createApp({ fs });

        const res = await request(app).get("/api/webhooks/detail-hook");
        expect(res.status).toBe(200);
        expect(res.body.webhook.queryStringUrl).toBe(
          "https://alphaclaw.example.com/hooks/detail-hook?token=<WEBHOOK_TOKEN>",
        );
        expect(res.body.webhook.authHeaderValue).toBe(
          "Authorization: Bearer <WEBHOOK_TOKEN>",
        );
        expect(res.body.webhook.hasRuntimeToken).toBe(false);
        expect(res.body.webhook.oauthCallbackId).toBe("");
        expect(res.body.webhook.oauthCallbackUrl).toBe("");
      });
    });

    it("lists the header form before the query URL and labels the query URL less safe (ALPH-71 L-7)", async () => {
      await withWebhookTokenEnv("secret+token", async () => {
        const fs = createConfigFs();
        createWebhook({ fs, constants, name: "detail-hook" });
        const app = createApp({ fs });

        const res = await request(app).get("/api/webhooks/detail-hook");
        expect(res.status).toBe(200);
        const keys = Object.keys(res.body.webhook);
        expect(keys.indexOf("authHeaderValue")).toBeGreaterThan(-1);
        expect(keys.indexOf("authHeaderValue")).toBeLessThan(keys.indexOf("queryStringUrl"));
        expect(res.body.webhook.queryStringUrlNote).toMatch(/less safe/i);
        expect(res.body.webhook.queryStringUrlNote).toContain("POST");
      });
    });
  });

  describe("POST /api/webhooks", () => {
    it("rejects invalid webhook names", async () => {
      const app = createApp();
      const res = await request(app).post("/api/webhooks").send({ name: "" });
      expect(res.status).toBe(400);
      expect(res.body.error).toBe("Webhook name is required");
    });

    it("returns 409 when the webhook already exists", async () => {
      const fs = createConfigFs();
      createWebhook({ fs, constants, name: "dupe-hook" });
      const app = createApp({ fs });
      const res = await request(app)
        .post("/api/webhooks")
        .send({ name: "dupe-hook" });
      expect(res.status).toBe(409);
      expect(res.body.error).toContain("already exists");
    });

    it("works with default webhooksDb and restart state fallbacks", async () => {
      const app = createApp({
        fs: createConfigFs(),
        omitWebhooksDb: true,
        omitRestartState: true,
      });
      const res = await request(app)
        .post("/api/webhooks")
        .send({ name: "fallback-hook", oauthCallback: true });
      expect(res.status).toBe(201);
      expect(res.body.ok).toBe(true);
      expect(res.body.webhook.oauthCallbackId).toBe("");
      expect(res.body.restartRequired).toBe(false);
      expect(res.body.syncWarning).toBe(null);
    });

    it("backs the change up through the shared git-sync runner and reports restart state", async () => {
      const gitSync = vi.fn(async () => null);
      const markRequired = vi.fn();
      const app = createApp({
        fs: createConfigFs(),
        gitSync,
        restartRequiredState: {
          markRequired,
          getSnapshot: async () => ({ restartRequired: true }),
        },
      });

      const res = await request(app)
        .post("/api/webhooks")
        .send({ name: "sync-hook" });

      expect(res.status).toBe(201);
      expect(res.body.syncWarning).toBe(null);
      expect(res.body.restartRequired).toBe(true);
      expect(markRequired).toHaveBeenCalledWith("webhooks");
      expect(gitSync).toHaveBeenCalledWith({ message: "webhooks: create sync-hook" });
    });

    it("reports the runner's sync warning beside the success", async () => {
      const gitSync = vi.fn(async () => "Git sync could not push to GitHub");
      const app = createApp({ fs: createConfigFs(), gitSync });
      const res = await request(app)
        .post("/api/webhooks")
        .send({ name: "warn-hook" });
      expect(res.status).toBe(201);
      expect(res.body.syncWarning).toBe("Git sync could not push to GitHub");
    });
  });

  describe("PUT /api/webhooks/:name/destination", () => {
    it("rejects invalid names", async () => {
      const app = createApp();
      const res = await request(app)
        .put("/api/webhooks/BAD!/destination")
        .send({ destination: null });
      expect(res.status).toBe(400);
    });

    it("returns 404 when the webhook is missing", async () => {
      const app = createApp();
      const res = await request(app)
        .put("/api/webhooks/nope/destination")
        .send({ destination: { channel: "direct", to: "x" } });
      expect(res.status).toBe(404);
      expect(res.body.error).toBe("Webhook not found");
    });
  });

  describe("oauth callback management", () => {
    it("rejects invalid names when creating an alias", async () => {
      const app = createApp();
      const res = await request(app).post("/api/webhooks/BAD!/oauth-callback");
      expect(res.status).toBe(400);
    });

    it("returns 404 when creating an alias for a missing webhook", async () => {
      const app = createApp();
      const res = await request(app).post("/api/webhooks/nope/oauth-callback");
      expect(res.status).toBe(404);
      expect(res.body.error).toBe("Webhook not found");
    });

    it("returns 409 when an alias already exists", async () => {
      const fs = createConfigFs();
      createWebhook({ fs, constants, name: "aliased" });
      const app = createApp({
        fs,
        webhooksDb: { getOauthCallbackByHook: () => kOauthRecord },
      });
      const res = await request(app).post("/api/webhooks/aliased/oauth-callback");
      expect(res.status).toBe(409);
      expect(res.body.error).toBe("OAuth callback alias already exists");
    });

    it("creates an alias for an existing webhook", async () => {
      const fs = createConfigFs();
      createWebhook({ fs, constants, name: "aliased" });
      const createOauthCallback = vi.fn(() => kOauthRecord);
      const app = createApp({
        fs,
        webhooksDb: {
          getOauthCallbackByHook: () => null,
          createOauthCallback,
        },
      });
      const res = await request(app).post("/api/webhooks/aliased/oauth-callback");
      expect(res.status).toBe(201);
      expect(createOauthCallback).toHaveBeenCalledWith({ hookName: "aliased", ownerConfirmed: false });
      expect(res.body).toEqual({
        ok: true,
        oauthCallbackId: kOauthRecord.callbackId,
        oauthCallbackUrl: `https://alphaclaw.example.com/oauth/${kOauthRecord.callbackId}`,
        oauthCallbackCreatedAt: kOauthRecord.createdAt,
        oauthCallbackRotatedAt: kOauthRecord.rotatedAt,
        oauthCallbackLastUsedAt: kOauthRecord.lastUsedAt,
      });
    });

    it("returns 404 when rotating an alias for a missing webhook", async () => {
      const app = createApp();
      const res = await request(app).post(
        "/api/webhooks/nope/oauth-callback/rotate",
      );
      expect(res.status).toBe(404);
      expect(res.body.error).toBe("Webhook not found");
    });

    it("rotates an existing alias", async () => {
      const fs = createConfigFs();
      createWebhook({ fs, constants, name: "aliased" });
      const rotateOauthCallback = vi.fn(() => ({
        ...kOauthRecord,
        callbackId: "cb-rotated",
      }));
      const app = createApp({
        fs,
        webhooksDb: { rotateOauthCallback },
      });
      const res = await request(app).post(
        "/api/webhooks/aliased/oauth-callback/rotate",
      );
      expect(res.status).toBe(200);
      expect(rotateOauthCallback).toHaveBeenCalledWith("aliased", { ownerConfirmed: false });
      expect(res.body.oauthCallbackId).toBe("cb-rotated");
      expect(res.body.oauthCallbackUrl).toBe(
        "https://alphaclaw.example.com/oauth/cb-rotated",
      );
    });

    it("maps rotate errors mentioning not found to 404", async () => {
      const fs = createConfigFs();
      createWebhook({ fs, constants, name: "aliased" });
      const app = createApp({
        fs,
        webhooksDb: {
          rotateOauthCallback: () => {
            throw new Error("oauth callback not found");
          },
        },
      });
      const res = await request(app).post(
        "/api/webhooks/aliased/oauth-callback/rotate",
      );
      expect(res.status).toBe(404);
      expect(res.body.error).toBe("oauth callback not found");
    });

    it("maps other rotate errors to 400", async () => {
      const fs = createConfigFs();
      createWebhook({ fs, constants, name: "aliased" });
      const app = createApp({
        fs,
        webhooksDb: {
          rotateOauthCallback: () => {
            throw new Error("rotation exploded");
          },
        },
      });
      const res = await request(app).post(
        "/api/webhooks/aliased/oauth-callback/rotate",
      );
      expect(res.status).toBe(400);
      expect(res.body.error).toBe("rotation exploded");
    });

    it("deletes aliases and reports whether one existed", async () => {
      const fs = createConfigFs();
      createWebhook({ fs, constants, name: "aliased" });
      const app = createApp({
        fs,
        webhooksDb: {
          deleteOauthCallback: (hookName) => (hookName === "aliased" ? 1 : 0),
        },
      });
      const deleted = await request(app).delete(
        "/api/webhooks/aliased/oauth-callback",
      );
      expect(deleted.status).toBe(200);
      expect(deleted.body).toEqual({ ok: true, deleted: true });

      const missing = await request(app).delete(
        "/api/webhooks/other-hook/oauth-callback",
      );
      expect(missing.status).toBe(200);
      expect(missing.body).toEqual({ ok: true, deleted: false });
    });

    it("rejects invalid names when deleting an alias", async () => {
      const app = createApp();
      const res = await request(app).delete("/api/webhooks/BAD!/oauth-callback");
      expect(res.status).toBe(400);
    });
  });

  describe("DELETE /api/webhooks/:name", () => {
    it("rejects invalid names", async () => {
      const app = createApp();
      const res = await request(app).delete("/api/webhooks/BAD!");
      expect(res.status).toBe(400);
    });

    it("refuses to delete managed webhooks", async () => {
      const fs = createConfigFs({
        agents: { list: [{ id: "main", default: true }] },
        hooks: { presets: ["gmail"] },
      });
      const app = createApp({ fs });
      const res = await request(app).delete("/api/webhooks/gmail");
      expect(res.status).toBe(409);
      expect(res.body.error).toContain("managed by system setup");
    });

    it("returns 404 when nothing was removed", async () => {
      const app = createApp();
      const res = await request(app).delete("/api/webhooks/ghost-hook");
      expect(res.status).toBe(404);
      expect(res.body.error).toBe("Webhook not found");
    });

    it("deletes the transform directory when requested", async () => {
      const fs = createConfigFs();
      createWebhook({ fs, constants, name: "cleanup-hook" });
      const transformDir = path.join(
        openclawDir,
        "hooks/transforms/cleanup-hook",
      );
      fs.files.set(transformDir, "");
      const deleteRequestsByHook = vi.fn(() => 7);
      const app = createApp({
        fs,
        webhooksDb: { deleteRequestsByHook, deleteOauthCallback: () => 0 },
      });

      const res = await request(app)
        .delete("/api/webhooks/cleanup-hook")
        .send({ deleteTransformDir: "true" });

      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        ok: true,
        removed: true,
        restartRequired: false,
        syncWarning: null,
        deletedRequestCount: 7,
        deletedTransformDir: true,
      });
      expect(deleteRequestsByHook).toHaveBeenCalledWith("cleanup-hook");
      expect(fs.files.has(transformDir)).toBe(false);
    });

    it("completes cleanup, sync, and restart marking on one-shot EBUSY and allows safe retry without touching a recreated mapping", async () => {
      const tmpDir = nodeFs.mkdtempSync(
        path.join(os.tmpdir(), "alphaclaw-webhook-delete-ebusy-"),
      );
      try {
        const realConstants = { OPENCLAW_DIR: tmpDir };
        const realConfigPath = path.join(tmpDir, "openclaw.json");
        nodeFs.writeFileSync(
          realConfigPath,
          JSON.stringify({ agents: { list: [{ id: "main", default: true }] } }),
        );
        createWebhook({ fs: nodeFs, constants: realConstants, name: "sample" });
        const transformDir = path.join(tmpDir, "hooks/transforms/sample");
        expect(nodeFs.existsSync(transformDir)).toBe(true);

        let failOnce = true;
        const io = Object.create(nodeFs);
        io.rmSync = (targetPath, opts) => {
          if (failOnce && targetPath === transformDir) {
            failOnce = false;
            throw Object.assign(new Error("busy"), { code: "EBUSY" });
          }
          return nodeFs.rmSync(targetPath, opts);
        };

        let restartFlag = null;
        const restartState = createRestartRequiredState({
          stateDir: tmpDir,
          flagStore: {
            read: () => restartFlag,
            write: (reason, source) => {
              restartFlag = { reason, source, updatedAt: Date.now() };
            },
            clear: () => {
              restartFlag = null;
            },
          },
          isGatewayRunning: async () => true,
        });
        const deleteRequestsByHook = vi.fn(() => 3);
        const deleteOauthCallback = vi.fn(() => 1);
        const resetHookIngress = vi.fn();
        const gitSync = vi.fn(async () => null);

        const app = express();
        app.use(express.json());
        registerWebhookRoutes({
          app,
          fs: io,
          constants: realConstants,
          getBaseUrl: () => "https://alphaclaw.example.com",
          webhooksDb: { deleteRequestsByHook, deleteOauthCallback },
          gitSync,
          restartRequiredState: restartState,
          hookIngress: {
            ingressStatus: () => ({ preset: "token", state: "token" }),
            resetHookIngress,
          },
        });

        // 1. One-shot EBUSY: mapping is removed, DB/sync/restart still run, honest 200 returned.
        const first = await request(app)
          .delete("/api/webhooks/sample")
          .send({ deleteTransformDir: true });
        expect(first.status).toBe(200);
        expect(first.body).toEqual(
          expect.objectContaining({
            ok: true,
            removed: true,
            restartRequired: true,
            syncWarning: null,
            deletedRequestCount: 3,
            deletedTransformDir: false,
            transformDirCleanupFailed: true,
            transformDirCleanupError: "EBUSY: busy",
            transformDirPath: "hooks/transforms/sample",
          }),
        );
        expect(first.body.cleanupWarning).toContain("hooks/transforms/sample");
        expect(first.body.cleanupWarning).toContain("EBUSY: busy");
        expect(first.body.cleanupWarning).toContain("cleanupToken");
        expect(typeof first.body.cleanupToken).toBe("string");
        expect(JSON.parse(nodeFs.readFileSync(realConfigPath, "utf8")).hooks.mappings).toEqual([]);
        expect(deleteRequestsByHook).toHaveBeenCalledTimes(1);
        expect(deleteOauthCallback).toHaveBeenCalledTimes(1);
        expect(resetHookIngress).toHaveBeenCalledWith("sample");
        expect(gitSync).toHaveBeenCalledTimes(1);
        expect((await restartState.getSnapshot()).restartRequired).toBe(true);
        expect(nodeFs.existsSync(transformDir)).toBe(true);

        // 2. Retry removes the leftover transform directory cleanly and syncs once more.
        const retry = await request(app)
          .delete("/api/webhooks/sample")
          .send({ deleteTransformDir: true });
        expect(retry.status).toBe(200);
        expect(retry.body).toEqual({
          ok: true,
          removed: true,
          retriedTransformDirCleanup: true,
          restartRequired: true,
          syncWarning: null,
          deletedRequestCount: 0,
          deletedTransformDir: true,
        });
        expect(nodeFs.existsSync(transformDir)).toBe(false);
        expect(deleteRequestsByHook).toHaveBeenCalledTimes(1);
        expect(gitSync).toHaveBeenCalledTimes(2);

        // 3. A third call now returns 404.
        const third = await request(app)
          .delete("/api/webhooks/sample")
          .send({ deleteTransformDir: true });
        expect(third.status).toBe(404);

        // 4. Recreating after a failed cleanup must protect the recreated mapping & dir.
        const createAgain = await request(app)
          .post("/api/webhooks")
          .send({ name: "sample" });
        expect(createAgain.status).toBe(201);
        failOnce = true;
        const partialAgain = await request(app)
          .delete("/api/webhooks/sample")
          .send({ deleteTransformDir: true });
        expect(partialAgain.status).toBe(200);
        expect(partialAgain.body.transformDirCleanupFailed).toBe(true);
        const staleToken = partialAgain.body.cleanupToken;
        failOnce = false;

        const recreated = await request(app)
          .post("/api/webhooks")
          .send({ name: "sample" });
        expect(recreated.status).toBe(201);

        const staleRetry = await request(app)
          .delete("/api/webhooks/sample")
          .send({ deleteTransformDir: true, cleanupToken: staleToken });
        expect(staleRetry.status).toBe(409);
        expect(staleRetry.body).toEqual(
          expect.objectContaining({
            ok: false,
            code: "webhook_recreated",
            deletedTransformDir: false,
          }),
        );
        expect(JSON.parse(nodeFs.readFileSync(realConfigPath, "utf8")).hooks.mappings).toHaveLength(1);
        expect(nodeFs.existsSync(transformDir)).toBe(true);

        restartState.clearRequired();
      } finally {
        nodeFs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it("surfaces repeated EBUSY on retry without re-running gitSync or ingress reset and blocks agent retries on owner-only hooks", async () => {
      const tmpDir = nodeFs.mkdtempSync(
        path.join(os.tmpdir(), "alphaclaw-webhook-retry-ebusy-"),
      );
      try {
        const realConstants = { OPENCLAW_DIR: tmpDir };
        nodeFs.writeFileSync(
          path.join(tmpDir, "openclaw.json"),
          JSON.stringify({ agents: { list: [{ id: "main", default: true }] } }),
        );
        createWebhook({ fs: nodeFs, constants: realConstants, name: "owner-hook" });
        const transformDir = path.join(tmpDir, "hooks/transforms/owner-hook");

        let ebusyCount = 2;
        const io = Object.create(nodeFs);
        io.rmSync = (targetPath, opts) => {
          if (ebusyCount > 0 && targetPath === transformDir) {
            ebusyCount -= 1;
            throw Object.assign(new Error("device busy"), { code: "EBUSY" });
          }
          return nodeFs.rmSync(targetPath, opts);
        };

        let ingressPreset = "per_hook_token";
        const resetHookIngress = vi.fn(() => {
          ingressPreset = "token";
        });
        const gitSync = vi.fn(async () => null);
        const markRequired = vi.fn();

        const app = express();
        app.use(express.json());
        app.use((req, _res, next) => {
          if (req.headers["x-test-agent"] === "1") {
            req.alphaclawActor = { type: "agent" };
          }
          next();
        });
        registerWebhookRoutes({
          app,
          fs: io,
          constants: realConstants,
          getBaseUrl: () => "https://alphaclaw.example.com",
          webhooksDb: { deleteRequestsByHook: vi.fn(() => 2), deleteOauthCallback: vi.fn(() => 0) },
          gitSync,
          restartRequiredState: {
            markRequired,
            getSnapshot: async () => ({ restartRequired: true }),
          },
          hookIngress: {
            ingressStatus: () => ({ preset: ingressPreset, state: ingressPreset }),
            resetHookIngress,
          },
        });

        // 1. Human deletes owner-only hook; first rmSync fails with EBUSY and ingress resets.
        const first = await request(app)
          .delete("/api/webhooks/owner-hook")
          .send({ deleteTransformDir: true });
        expect(first.status).toBe(200);
        expect(first.body.transformDirCleanupFailed).toBe(true);
        expect(first.body.cleanupToken).toBeTruthy();
        expect(gitSync).toHaveBeenCalledTimes(1);
        expect(markRequired).toHaveBeenCalledTimes(1);
        expect(resetHookIngress).toHaveBeenCalledTimes(1);

        // 2. Agent retries DELETE after ingress reset -> still blocked with 403 humans_only.
        const agentRetry = await request(app)
          .delete("/api/webhooks/owner-hook")
          .set("x-test-agent", "1")
          .send({ deleteTransformDir: true });
        expect(agentRetry.status).toBe(403);
        expect(agentRetry.body).toEqual({ ok: false, error: "humans_only" });
        expect(nodeFs.existsSync(transformDir)).toBe(true);

        // 3. Human retries cleanup while EBUSY persists -> warning says "Could still not delete", gitSync skipped.
        const retryFail = await request(app)
          .delete("/api/webhooks/owner-hook")
          .send({ cleanupToken: first.body.cleanupToken, cleanupOnly: true });
        expect(retryFail.status).toBe(200);
        expect(retryFail.body).toEqual(
          expect.objectContaining({
            ok: true,
            removed: true,
            retriedTransformDirCleanup: true,
            deletedTransformDir: false,
            transformDirCleanupFailed: true,
            transformDirCleanupError: "EBUSY: device busy",
            cleanupToken: first.body.cleanupToken,
          }),
        );
        expect(retryFail.body.cleanupWarning.startsWith("Could still not delete hooks/transforms/owner-hook")).toBe(true);
        expect(gitSync).toHaveBeenCalledTimes(1);
        expect(markRequired).toHaveBeenCalledTimes(1);
        expect(resetHookIngress).toHaveBeenCalledTimes(1);

        // 4. Human retries again after EBUSY clears -> removed cleanly and gitSync runs once.
        const retryOk = await request(app)
          .delete("/api/webhooks/owner-hook")
          .send({ cleanupToken: first.body.cleanupToken, cleanupOnly: true });
        expect(retryOk.status).toBe(200);
        expect(retryOk.body.deletedTransformDir).toBe(true);
        expect(gitSync).toHaveBeenCalledTimes(2);
        expect(nodeFs.existsSync(transformDir)).toBe(false);
      } finally {
        nodeFs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });
  });

  describe("corrupt openclaw.json returns 503 config_unreadable with untouched bytes", () => {
    it("returns 503 config_unreadable on POST, PUT destination, and DELETE without modifying disk", async () => {
      resetConfigUnreadableNotesForTests();
      const tmpDir = nodeFs.mkdtempSync(
        path.join(os.tmpdir(), "alphaclaw-webhook-corrupt-"),
      );
      try {
        const realConstants = { OPENCLAW_DIR: tmpDir };
        const realConfigPath = path.join(tmpDir, "openclaw.json");
        const transformDir = path.join(tmpDir, "hooks/transforms/sample");
        nodeFs.mkdirSync(transformDir, { recursive: true });
        const transformFile = path.join(transformDir, "sample-transform.mjs");
        nodeFs.writeFileSync(transformFile, "export default () => ({});\n");
        const corruptBytes = "{";
        nodeFs.writeFileSync(realConfigPath, corruptBytes);

        const deleteRequestsByHook = vi.fn(() => 0);
        const gitSync = vi.fn(async () => null);
        const markRequired = vi.fn();
        const app = express();
        app.use(express.json());
        registerWebhookRoutes({
          app,
          fs: nodeFs,
          constants: realConstants,
          getBaseUrl: () => "https://alphaclaw.example.com",
          webhooksDb: { deleteRequestsByHook },
          gitSync,
          restartRequiredState: {
            markRequired,
            getSnapshot: async () => ({ restartRequired: false }),
          },
        });

        const putRes = await request(app)
          .put("/api/webhooks/sample/destination")
          .send({ destination: { channel: "slack", to: "test" } });
        expect(putRes.status).toBe(503);
        expect(putRes.body).toEqual(
          expect.objectContaining({
            ok: false,
            code: "config_unreadable",
            file: "openclaw.json",
            sourceCode: "OPENCLAW_CONFIG_UNREADABLE",
          }),
        );
        expect(putRes.body.hint).toBeTruthy();
        expect(nodeFs.readFileSync(realConfigPath, "utf8")).toBe(corruptBytes);

        const delRes = await request(app)
          .delete("/api/webhooks/sample")
          .send({ deleteTransformDir: true });
        expect(delRes.status).toBe(503);
        expect(delRes.body).toEqual(
          expect.objectContaining({
            ok: false,
            code: "config_unreadable",
            file: "openclaw.json",
            sourceCode: "OPENCLAW_CONFIG_UNREADABLE",
          }),
        );
        expect(nodeFs.readFileSync(realConfigPath, "utf8")).toBe(corruptBytes);
        expect(nodeFs.existsSync(transformFile)).toBe(true);

        const postRes = await request(app)
          .post("/api/webhooks")
          .send({ name: "another-hook" });
        expect(postRes.status).toBe(503);
        expect(postRes.body).toEqual(
          expect.objectContaining({
            ok: false,
            code: "config_unreadable",
            file: "openclaw.json",
            sourceCode: "OPENCLAW_CONFIG_UNREADABLE",
          }),
        );
        expect(nodeFs.readFileSync(realConfigPath, "utf8")).toBe(corruptBytes);
        expect(deleteRequestsByHook).not.toHaveBeenCalled();
        expect(gitSync).not.toHaveBeenCalled();
        expect(markRequired).not.toHaveBeenCalled();
      } finally {
        nodeFs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it("fails closed before mutating openclaw.json when alphaclaw.json is corrupt, and contains post-commit ingress reset failures on DELETE", async () => {
      resetConfigUnreadableNotesForTests();
      const tmpDir = nodeFs.mkdtempSync(
        path.join(os.tmpdir(), "alphaclaw-webhook-alphaclaw-corrupt-"),
      );
      try {
        const realConstants = { OPENCLAW_DIR: tmpDir };
        const openclawPath = path.join(tmpDir, "openclaw.json");
        const alphaclawPath = path.join(tmpDir, "alphaclaw.json");
        nodeFs.writeFileSync(
          openclawPath,
          JSON.stringify({ agents: { list: [{ id: "main", default: true }] } }),
        );
        createWebhook({ fs: nodeFs, constants: realConstants, name: "existing-hook" });
        const beforeOpenclaw = nodeFs.readFileSync(openclawPath, "utf8");
        nodeFs.writeFileSync(alphaclawPath, "{broken");

        const deleteRequestsByHook = vi.fn(() => 4);
        const gitSync = vi.fn(async () => null);
        const markRequired = vi.fn();
        const resetHookIngress = vi.fn();

        const app = express();
        app.use(express.json());
        registerWebhookRoutes({
          app,
          fs: nodeFs,
          constants: realConstants,
          getBaseUrl: () => "https://alphaclaw.example.com",
          webhooksDb: { deleteRequestsByHook },
          gitSync,
          restartRequiredState: {
            markRequired,
            getSnapshot: async () => ({ restartRequired: true }),
          },
          hookIngress: {
            ingressStatus: () => ({ preset: "token", state: "unreadable" }),
            resetHookIngress,
          },
        });

        // 1. Corrupt alphaclaw.json fails BEFORE openclaw.json is mutated on POST & DELETE.
        const postRes = await request(app)
          .post("/api/webhooks")
          .send({ name: "new-hook" });
        expect(postRes.status).toBe(503);
        expect(postRes.body).toEqual(
          expect.objectContaining({
            ok: false,
            code: "config_unreadable",
            file: "alphaclaw.json",
            sourceCode: "ALPHACLAW_CONFIG_UNREADABLE",
          }),
        );
        expect(nodeFs.readFileSync(openclawPath, "utf8")).toBe(beforeOpenclaw);
        expect(nodeFs.existsSync(path.join(tmpDir, "hooks/transforms/new-hook"))).toBe(false);

        const delRes = await request(app)
          .delete("/api/webhooks/existing-hook")
          .send({ deleteTransformDir: true });
        expect(delRes.status).toBe(503);
        expect(delRes.body).toEqual(
          expect.objectContaining({
            ok: false,
            code: "config_unreadable",
            file: "alphaclaw.json",
            sourceCode: "ALPHACLAW_CONFIG_UNREADABLE",
          }),
        );
        expect(nodeFs.readFileSync(openclawPath, "utf8")).toBe(beforeOpenclaw);
        expect(deleteRequestsByHook).not.toHaveBeenCalled();
        expect(gitSync).not.toHaveBeenCalled();
        expect(markRequired).not.toHaveBeenCalled();

        // 2. If alphaclaw.json is valid at preflight but resetHookIngress still throws
        // after openclaw.json committed, DELETE still finishes cleanup/sync/restart and returns 200.
        nodeFs.writeFileSync(alphaclawPath, "{}");
        resetHookIngress.mockImplementationOnce(() => {
          throw Object.assign(new Error("corrupt after commit"), {
            code: "ALPHACLAW_CONFIG_UNREADABLE",
            configPath: alphaclawPath,
          });
        });
        const raceDel = await request(app)
          .delete("/api/webhooks/existing-hook")
          .send({ deleteTransformDir: true });
        expect(raceDel.status).toBe(200);
        expect(raceDel.body).toEqual(
          expect.objectContaining({
            ok: true,
            removed: true,
            deletedTransformDir: true,
            deletedRequestCount: 4,
            restartRequired: true,
            ingressCleanupFailed: true,
            ingressCleanupError: "corrupt after commit",
          }),
        );
        expect(raceDel.body.cleanupWarning).toContain("corrupt after commit");
        expect(JSON.parse(nodeFs.readFileSync(openclawPath, "utf8")).hooks.mappings).toEqual([]);
        expect(deleteRequestsByHook).toHaveBeenCalledWith("existing-hook");
        expect(gitSync).toHaveBeenCalledTimes(1);
        expect(markRequired).toHaveBeenCalledWith("webhooks");
      } finally {
        nodeFs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it("rolls back newly created transform files on POST ingress failure and returns 503 secrets_unreadable with real hookIngress", async () => {
      const { createHookIngress } = require("../../lib/server/hook-ingress");
      const tmpDir = nodeFs.mkdtempSync(
        path.join(os.tmpdir(), "alphaclaw-webhook-secrets-rollback-"),
      );
      try {
        const realConstants = { OPENCLAW_DIR: tmpDir };
        const openclawPath = path.join(tmpDir, "openclaw.json");
        nodeFs.writeFileSync(
          openclawPath,
          JSON.stringify({ agents: { list: [{ id: "main", default: true }] } }),
        );

        // 1. Rollback removes newly created transform dir so a retry with oauthCallback installs OAuth transform.
        let failOnce = true;
        const resetHookIngress = vi.fn((_name, opts) => {
          if (failOnce && opts?.created) {
            failOnce = false;
            throw Object.assign(new Error("hook-ingress secrets file is unreadable"), {
              code: "SECRETS_UNREADABLE",
              status: 503,
            });
          }
          return "own-tok-1";
        });
        const rollbackApp = express();
        rollbackApp.use(express.json());
        registerWebhookRoutes({
          app: rollbackApp,
          fs: nodeFs,
          constants: realConstants,
          getBaseUrl: () => "https://alphaclaw.example.com",
          webhooksDb: {},
          hookIngress: {
            assertHookIngressWritable: () => {},
            ingressStatus: () => ({ preset: "token", state: "token" }),
            resetHookIngress,
          },
        });

        const failedCreate = await request(rollbackApp)
          .post("/api/webhooks")
          .send({ name: "oauth-retry", oauthCallback: false });
        expect(failedCreate.status).toBe(503);
        expect(failedCreate.body.code).toBe("secrets_unreadable");
        expect(JSON.parse(nodeFs.readFileSync(openclawPath, "utf8")).hooks.mappings).toEqual([]);
        expect(nodeFs.existsSync(path.join(tmpDir, "hooks/transforms/oauth-retry"))).toBe(false);

        const retryOauth = await request(rollbackApp)
          .post("/api/webhooks")
          .send({ name: "oauth-retry", oauthCallback: true });
        expect(retryOauth.status).toBe(201);
        const transformText = nodeFs.readFileSync(
          path.join(tmpDir, "hooks/transforms/oauth-retry/oauth-retry-transform.mjs"),
          "utf8",
        );
        expect(transformText).toContain("OAuth");

        // 2. Real createHookIngress with corrupt hook-ingress/secrets.json fails closed BEFORE mutating openclaw.json.
        const secretsDir = path.join(tmpDir, "hook-ingress");
        nodeFs.mkdirSync(secretsDir, { recursive: true });
        nodeFs.writeFileSync(path.join(secretsDir, "secrets.json"), "{broken");
        const beforeBytes = nodeFs.readFileSync(openclawPath, "utf8");
        const realIngress = createHookIngress({
          openclawDir: tmpDir,
          rootDir: tmpDir,
        });
        const realApp = express();
        realApp.use(express.json());
        registerWebhookRoutes({
          app: realApp,
          fs: nodeFs,
          constants: realConstants,
          getBaseUrl: () => "https://alphaclaw.example.com",
          webhooksDb: {},
          hookIngress: realIngress,
        });

        const postBlocked = await request(realApp)
          .post("/api/webhooks")
          .send({ name: "blocked-hook" });
        expect(postBlocked.status).toBe(503);
        expect(postBlocked.body.code).toBe("secrets_unreadable");
        expect(nodeFs.readFileSync(openclawPath, "utf8")).toBe(beforeBytes);

        const delBlocked = await request(realApp)
          .delete("/api/webhooks/oauth-retry")
          .send({ deleteTransformDir: true });
        expect(delBlocked.status).toBe(503);
        expect(delBlocked.body.code).toBe("secrets_unreadable");
        expect(nodeFs.readFileSync(openclawPath, "utf8")).toBe(beforeBytes);
      } finally {
        nodeFs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });
  });

  describe("GET /api/webhooks/:name/requests", () => {
    it("rejects invalid names", async () => {
      const app = createApp();
      const res = await request(app).get("/api/webhooks/BAD!/requests");
      expect(res.status).toBe(400);
    });

    it("rejects invalid paging values", async () => {
      const app = createApp();
      for (const query of ["limit=0", "limit=abc", "offset=-1"]) {
        const res = await request(app).get(`/api/webhooks/some-hook/requests?${query}`);
        expect(res.status).toBe(400);
        expect(res.body.error).toBe("Invalid limit/offset");
      }
    });

    it("applies defaults and normalizes the status filter", async () => {
      const getRequests = vi.fn(() => [{ id: 1 }]);
      const app = createApp({ fs: createConfigFs(), webhooksDb: { getRequests } });

      const defaults = await request(app).get("/api/webhooks/some-hook/requests");
      expect(defaults.status).toBe(200);
      expect(defaults.body).toEqual({ ok: true, requests: [{ id: 1 }] });
      expect(getRequests).toHaveBeenCalledWith("some-hook", {
        limit: 50,
        offset: 0,
        status: "all",
      });

      await request(app).get(
        "/api/webhooks/some-hook/requests?limit=5&offset=10&status=ERROR",
      );
      expect(getRequests).toHaveBeenLastCalledWith("some-hook", {
        limit: 5,
        offset: 10,
        status: "error",
      });

      await request(app).get("/api/webhooks/some-hook/requests?status=bogus");
      expect(getRequests).toHaveBeenLastCalledWith("some-hook", {
        limit: 50,
        offset: 0,
        status: "all",
      });
    });
  });

  describe("webhooksDb default fallbacks", () => {
    it("serves requests, rotation, and deletion with an empty webhooksDb", async () => {
      const fs = createConfigFs();
      createWebhook({ fs, constants, name: "default-hook" });
      const app = createApp({ fs, webhooksDb: {} });

      const list = await request(app).get("/api/webhooks/default-hook/requests");
      expect(list.status).toBe(200);
      expect(list.body).toEqual({ ok: true, requests: [] });

      const byId = await request(app).get("/api/webhooks/default-hook/requests/3");
      expect(byId.status).toBe(404);

      const rotated = await request(app).post(
        "/api/webhooks/default-hook/oauth-callback/rotate",
      );
      expect(rotated.status).toBe(200);
      expect(rotated.body.oauthCallbackId).toBe("");

      const removed = await request(app).delete("/api/webhooks/default-hook");
      expect(removed.status).toBe(200);
      expect(removed.body.deletedRequestCount).toBe(0);
    });
  });

  describe("GET /api/webhooks/:name/requests/:id", () => {
    it("rejects invalid names", async () => {
      const app = createApp();
      const res = await request(app).get("/api/webhooks/BAD!/requests/1");
      expect(res.status).toBe(400);
    });

    it("rejects non-positive or non-numeric request ids", async () => {
      const app = createApp();
      for (const id of ["0", "-3", "abc"]) {
        const res = await request(app).get(`/api/webhooks/some-hook/requests/${id}`);
        expect(res.status).toBe(400);
        expect(res.body.error).toBe("Invalid request id");
      }
    });

    it("returns 404 when the request is missing", async () => {
      const app = createApp({
        fs: createConfigFs(),
        webhooksDb: { getRequestById: () => null },
      });
      const res = await request(app).get("/api/webhooks/some-hook/requests/12");
      expect(res.status).toBe(404);
      expect(res.body.error).toBe("Request not found");
    });

    it("returns the stored request", async () => {
      const getRequestById = vi.fn(() => ({
        id: 12,
        hookName: "some-hook",
        payload: '{"private":"must-not-leak"}',
        gatewayBody: "private-response",
        payloadSize: 28,
        gatewayStatus: 200,
      }));
      const app = createApp({
        fs: createConfigFs(),
        webhooksDb: { getRequestById },
      });
      const res = await request(app).get("/api/webhooks/some-hook/requests/12");
      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        ok: true,
        request: { id: 12, hookName: "some-hook", payloadSize: 28, gatewayStatus: 200 },
      });
      expect(res.body.request.payload).toBeUndefined();
      expect(res.body.request.gatewayBody).toBeUndefined();
      expect(getRequestById).toHaveBeenCalledWith("some-hook", 12);
    });
  });
});
