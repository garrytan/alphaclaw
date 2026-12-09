const path = require("path");
const express = require("express");
const request = require("supertest");

const {
  createWebhook,
  getTransformRelativePath,
} = require("../../lib/server/webhooks");
const { registerWebhookRoutes } = require("../../lib/server/routes/webhooks");

const createMemoryFs = (initialFiles = {}) => {
  const files = new Map(
    Object.entries(initialFiles).map(([filePath, contents]) => [
      filePath,
      String(contents),
    ]),
  );

  return {
    existsSync: (filePath) => files.has(filePath),
    readFileSync: (filePath) => {
      if (!files.has(filePath)) throw new Error(`File not found: ${filePath}`);
      return files.get(filePath);
    },
    writeFileSync: (filePath, contents) => {
      files.set(filePath, String(contents));
    },
    mkdirSync: () => {},
    rmSync: () => {},
    statSync: (filePath) => {
      if (!files.has(filePath)) throw new Error(`File not found: ${filePath}`);
      return {
        birthtime: { toISOString: () => "2026-03-08T00:00:00.000Z" },
        ctime: { toISOString: () => "2026-03-08T00:00:00.000Z" },
      };
    },
  };
};

const createApp = ({ fs, constants, webhooksDb }) => {
  const app = express();
  app.use(express.json());
  registerWebhookRoutes({
    app,
    fs,
    constants,
    getBaseUrl: () => "https://alphaclaw.example.com",
    webhooksDb,
    restartRequiredState: {
      markRequired: () => {},
      getSnapshot: async () => ({ restartRequired: false }),
    },
  });
  return app;
};

describe("server/routes/webhooks", () => {
  it("creates webhook oauth callback alias when requested at creation", async () => {
    const openclawDir = "/tmp/openclaw";
    const configPath = path.join(openclawDir, "openclaw.json");
    const fs = createMemoryFs({
      [configPath]: JSON.stringify({
        agents: {
          list: [{ id: "main", default: true }],
        },
      }),
    });
    const createOauthCallbackCalls = [];
    const app = createApp({
      fs,
      constants: { OPENCLAW_DIR: openclawDir },
      webhooksDb: {
        getHookSummaries: () => [],
        getRequests: () => [],
        getRequestById: () => null,
        deleteRequestsByHook: () => 0,
        createOauthCallback: ({ hookName }) => {
          createOauthCallbackCalls.push(hookName);
          return {
            callbackId: "0123456789abcdef0123456789abcdef",
            hookName,
            createdAt: "2026-03-15T12:00:00.000Z",
            rotatedAt: null,
            lastUsedAt: null,
          };
        },
        getOauthCallbackByHook: () => null,
        rotateOauthCallback: () => null,
        deleteOauthCallback: () => 0,
      },
    });

    const response = await request(app).post("/api/webhooks").send({
      name: "schwab-oauth",
      oauthCallback: true,
    });

    expect(response.status).toBe(201);
    expect(createOauthCallbackCalls).toEqual(["schwab-oauth"]);
    expect(response.body?.webhook?.path).toBe("/hooks/schwab-oauth");
    expect(response.body?.webhook?.oauthCallbackId).toBe(
      "0123456789abcdef0123456789abcdef",
    );
    expect(response.body?.webhook?.oauthCallbackUrl).toBe(
      "https://alphaclaw.example.com/oauth/0123456789abcdef0123456789abcdef",
    );
    const config = JSON.parse(fs.readFileSync(configPath, "utf8"));
    expect(config.hooks.mappings).toEqual([
      expect.objectContaining({
        id: "schwab-oauth",
        match: { path: "schwab-oauth" },
      }),
    ]);
    const transformPath = path.join(
      openclawDir,
      getTransformRelativePath("schwab-oauth"),
    );
    const transformSource = fs.readFileSync(transformPath, "utf8");
    expect(transformSource).not.toContain("data.message");
    expect(transformSource).not.toContain("data.wakeMode");
    expect(transformSource).not.toContain("data.name");
    expect(transformSource).toContain('wakeMode: "now"');
    expect(transformSource).toContain(
      "OAuth callback received (authorization code present)",
    );
  });

  it("deletes oauth callback alias when deleting webhook", async () => {
    const openclawDir = "/tmp/openclaw";
    const configPath = path.join(openclawDir, "openclaw.json");
    const fs = createMemoryFs({
      [configPath]: JSON.stringify({
        agents: {
          list: [{ id: "main", default: true }],
        },
      }),
    });
    createWebhook({
      fs,
      constants: { OPENCLAW_DIR: openclawDir },
      name: "schwab-oauth",
    });
    const deleteOauthCallbackCalls = [];
    const app = createApp({
      fs,
      constants: { OPENCLAW_DIR: openclawDir },
      webhooksDb: {
        getHookSummaries: () => [],
        getRequests: () => [],
        getRequestById: () => null,
        deleteRequestsByHook: () => 0,
        createOauthCallback: () => null,
        getOauthCallbackByHook: () => null,
        rotateOauthCallback: () => null,
        deleteOauthCallback: (hookName) => {
          deleteOauthCallbackCalls.push(hookName);
          return 1;
        },
      },
    });

    const response = await request(app)
      .delete("/api/webhooks/schwab-oauth")
      .send({ deleteTransformDir: false });

    expect(response.status).toBe(200);
    expect(deleteOauthCallbackCalls).toEqual(["schwab-oauth"]);
    expect(response.body?.ok).toBe(true);
  });

  it("updates webhook destination mapping", async () => {
    const openclawDir = "/tmp/openclaw";
    const configPath = path.join(openclawDir, "openclaw.json");
    const fs = createMemoryFs({
      [configPath]: JSON.stringify({
        agents: {
          list: [
            { id: "main", default: true },
            { id: "alpha" },
          ],
        },
      }),
    });
    createWebhook({
      fs,
      constants: { OPENCLAW_DIR: openclawDir },
      name: "route-test",
      destination: {
        channel: "direct",
        to: "old-session",
        agentId: "main",
      },
    });
    const app = createApp({
      fs,
      constants: { OPENCLAW_DIR: openclawDir },
      webhooksDb: {
        getHookSummaries: () => [],
        getRequests: () => [],
        getRequestById: () => null,
        deleteRequestsByHook: () => 0,
        createOauthCallback: () => null,
        getOauthCallbackByHook: () => null,
        rotateOauthCallback: () => null,
        deleteOauthCallback: () => 0,
      },
    });

    const response = await request(app)
      .put("/api/webhooks/route-test/destination")
      .send({
        destination: {
          channel: "group",
          to: "new-session",
          agentId: "alpha",
        },
      });

    expect(response.status).toBe(200);
    expect(response.body?.ok).toBe(true);
    expect(response.body?.webhook?.channel).toBe("group");
    expect(response.body?.webhook?.to).toBe("new-session");
    expect(response.body?.webhook?.agentId).toBe("alpha");
  });

  it("uses the recent request window for webhook health", async () => {
    const openclawDir = "/tmp/openclaw";
    const configPath = path.join(openclawDir, "openclaw.json");
    const fs = createMemoryFs({
      [configPath]: JSON.stringify({
        agents: {
          list: [{ id: "main", default: true }],
        },
      }),
    });
    createWebhook({
      fs,
      constants: { OPENCLAW_DIR: openclawDir },
      name: "recent-health",
    });
    const app = createApp({
      fs,
      constants: { OPENCLAW_DIR: openclawDir },
      webhooksDb: {
        getHookSummaries: () => [
          {
            hookName: "recent-health",
            lastReceived: "2026-04-02T12:00:00.000Z",
            totalCount: 30,
            successCount: 25,
            errorCount: 5,
            recentTotalCount: 25,
            recentSuccessCount: 25,
            recentErrorCount: 0,
            healthWindowSize: 25,
          },
        ],
        getRequests: () => [],
        getRequestById: () => null,
        deleteRequestsByHook: () => 0,
        createOauthCallback: () => null,
        getOauthCallbackByHook: () => null,
        rotateOauthCallback: () => null,
        deleteOauthCallback: () => 0,
      },
    });

    const response = await request(app).get("/api/webhooks");

    expect(response.status).toBe(200);
    expect(response.body?.webhooks).toHaveLength(1);
    expect(response.body?.webhooks?.[0]?.errorCount).toBe(5);
    expect(response.body?.webhooks?.[0]?.recentErrorCount).toBe(0);
    expect(response.body?.webhooks?.[0]?.healthWindowSize).toBe(25);
    expect(response.body?.webhooks?.[0]?.health).toBe("green");
  });
});

describe("server/routes/webhooks reserved names", () => {
  const createReservedNameApp = (mappings = []) => {
    const openclawDir = "/tmp/openclaw";
    const configPath = path.join(openclawDir, "openclaw.json");
    const fs = createMemoryFs({
      [configPath]: JSON.stringify({
        agents: { list: [{ id: "main", default: true }] },
        hooks: { mappings },
      }),
    });
    const createOauthCallbackCalls = [];
    const app = createApp({
      fs,
      constants: { OPENCLAW_DIR: openclawDir },
      webhooksDb: {
        getHookSummaries: () => [],
        getRequests: () => [],
        getRequestById: () => null,
        deleteRequestsByHook: () => 0,
        createOauthCallback: ({ hookName }) => {
          createOauthCallbackCalls.push(hookName);
          return { callbackId: "0123456789abcdef0123456789abcdef", hookName, createdAt: null };
        },
        getOauthCallbackByHook: () => null,
        rotateOauthCallback: () => null,
        deleteOauthCallback: () => 0,
      },
    });
    return { app, fs, configPath, createOauthCallbackCalls };
  };

  it.each(["wake", "agent", "Wake"])(
    "refuses to create a webhook named %s, which OpenClaw serves itself",
    async (name) => {
      const { app, fs, configPath, createOauthCallbackCalls } = createReservedNameApp();
      const response = await request(app).post("/api/webhooks").send({ name, oauthCallback: true });
      expect(response.status).toBe(400);
      expect(response.body.ok).toBe(false);
      expect(createOauthCallbackCalls).toEqual([]);
      expect(JSON.parse(fs.readFileSync(configPath, "utf8")).hooks.mappings).toEqual([]);
    },
  );

  it("still creates a webhook whose name only starts with a reserved word", async () => {
    const { app } = createReservedNameApp();
    const response = await request(app).post("/api/webhooks").send({ name: "wake-up" });
    expect(response.status).toBe(201);
    expect(response.body?.webhook?.path).toBe("/hooks/wake-up");
  });

  it("refuses an OAuth callback alias for a leftover mapping named agent", async () => {
    const { app, createOauthCallbackCalls } = createReservedNameApp([
      { id: "agent", match: { path: "agent" }, action: "agent" },
    ]);
    const response = await request(app).post("/api/webhooks/agent/oauth-callback").send({});
    expect(response.status).toBe(400);
    expect(createOauthCallbackCalls).toEqual([]);
  });

  it("projects metadata-only on webhooks.requests and webhooks.request-detail without leaking bodies", async () => {
    const webhooksManifest = require("../../lib/server/admin-manifest/domains/webhooks");
    const listOp = webhooksManifest.ops.find((op) => op.id === "webhooks.requests");
    const detailOp = webhooksManifest.ops.find((op) => op.id === "webhooks.request-detail");
    expect(listOp?.tier).toBe("safe");
    expect(detailOp?.tier).toBe("safe");
    expect(typeof listOp?.redactResponse).toBe("function");
    expect(typeof detailOp?.redactResponse).toBe("function");

    const sampleRow = {
      id: 42,
      hookName: "health-sync",
      method: "POST",
      headers: { "content-type": "application/json", "x-private-header": "secret-val" },
      payload: '{"heartRate":62,"transcript":"private-conversation"}',
      payloadTruncated: false,
      payloadSize: 54,
      sourceIp: "203.0.113.9",
      gatewayStatus: 200,
      gatewayBody: '{"reply":"private-echo"}',
      notDurablyAccepted: false,
      diagnosticNote: "",
      authMethod: "signed",
      authKey: 1,
      gatewayMs: 31,
      createdAt: "2026-12-09T12:00:00.000Z",
      status: "success",
    };

    const redactedList = listOp.redactResponse({ ok: true, requests: [sampleRow] });
    expect(redactedList).toEqual({
      ok: true,
      requests: [
        {
          id: 42,
          hookName: "health-sync",
          method: "POST",
          createdAt: "2026-12-09T12:00:00.000Z",
          authMethod: "signed",
          authKey: 1,
          gatewayStatus: 200,
          status: "success",
          gatewayMs: 31,
          payloadSize: 54,
          notDurablyAccepted: false,
        },
      ],
    });
    expect(JSON.stringify(redactedList)).not.toContain("private-conversation");
    expect(JSON.stringify(redactedList)).not.toContain("private-echo");
    expect(JSON.stringify(redactedList)).not.toContain("secret-val");

    const redactedDetail = detailOp.redactResponse({ ok: true, request: sampleRow });
    expect(redactedDetail).toEqual({
      ok: true,
      request: redactedList.requests[0],
    });

    const openclawDir = "/tmp/openclaw";
    const configPath = path.join(openclawDir, "openclaw.json");
    const fs = createMemoryFs({
      [configPath]: JSON.stringify({ agents: { list: [{ id: "main", default: true }] } }),
    });
    const app = createApp({
      fs,
      constants: { OPENCLAW_DIR: openclawDir },
      webhooksDb: {
        getHookSummaries: () => [],
        getRequests: () => [sampleRow],
        getRequestById: () => sampleRow,
        deleteRequestsByHook: () => 0,
      },
    });
    const listRes = await request(app).get("/api/webhooks/health-sync/requests");
    expect(listRes.status).toBe(200);
    expect(listRes.body.requests[0].payload).toBeUndefined();
    expect(listRes.body.requests[0].gatewayBody).toBeUndefined();
    expect(JSON.stringify(listRes.body)).not.toContain("private-conversation");
    expect(JSON.stringify(listRes.body)).not.toContain("private-echo");

    const detailRes = await request(app).get("/api/webhooks/health-sync/requests/42");
    expect(detailRes.status).toBe(200);
    expect(detailRes.body.request.payload).toBeUndefined();
    expect(detailRes.body.request.gatewayBody).toBeUndefined();
    expect(JSON.stringify(detailRes.body)).not.toContain("private-conversation");
    expect(JSON.stringify(detailRes.body)).not.toContain("private-echo");
  });
});
