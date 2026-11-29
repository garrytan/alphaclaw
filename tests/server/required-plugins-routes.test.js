// Required plugins at the HTTP edge: the status route, the person-only Retry
// and Run without it, the restart and repair refusals while held, /health,
// the webhook gate, and the registries that keep the list out of the agent's
// reach.
const os = require("os");
const fs = require("fs");
const path = require("path");
const express = require("express");
const request = require("supertest");
const { registerRequiredPluginsRoutes } = require("../../lib/server/routes/required-plugins");
const { registerWatchdogRoutes } = require("../../lib/server/routes/watchdog");
const { registerPageRoutes } = require("../../lib/server/routes/pages");
const { createGatewayMutationPolicy } = require("../../lib/server/gateway-mutation-policy");
const { parseRequiredPlugins } = require("../../lib/server/required-plugins");
const { createRequiredPluginsGuard } = require("../../lib/server/required-plugins-guard");
const { kDeploymentOnlyEnvKeys } = require("../../lib/server/deployment-only-env");
const { classifyAnchor } = require("../../lib/plugin/relay-guard/confirm");
const { classifyRestartFailure } = require("../../lib/server/restart-failure-copy");
const manifest = require("../../lib/server/admin-manifest");

const kWithout = "http server listening (1 plugin: telegram; 1.2s)";
const heldGuard = async () => {
  const guard = createRequiredPluginsGuard({
    list: parseRequiredPlugins("guard-a"),
    readConfig: () => ({}),
    baseDir: os.tmpdir(),
    runProbe: async () => ({ ok: true, line: kWithout }),
    relaunch: vi.fn(async () => {}),
    logger: { log: () => {}, warn: () => {} },
  });
  guard.onListening({ generation: 1, line: kWithout });
  await Promise.resolve();
  return guard;
};
// The setup UI's requireAdmin: an admin session passes, and so does the agent
// bearer once the agent-admin enforcement layer granted the call.
const requireAdmin = (req, res, next) =>
  req.alphaclawIdentity?.role === "admin" || req.alphaclawActor?.type === "agent"
    ? next()
    : res.status(403).json({ error: "Admin access required", code: "admin_required" });
const appWith = (register, actor = null, identity = { role: "admin" }) => {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    if (actor) req.alphaclawActor = actor;
    req.alphaclawIdentity = identity;
    next();
  });
  register(app);
  return app;
};

describe("/api/required-plugins", () => {
  it("status is readable by anyone signed in, the agent included", async () => {
    const guard = await heldGuard();
    const app = appWith((app) => registerRequiredPluginsRoutes({ app, requireAuth: (_req, _res, next) => next(), requireAdmin, requiredPluginsGuard: guard }), { type: "agent" });
    const res = await request(app).get("/api/required-plugins/status");
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: true, configured: true, state: "held", ids: ["guard-a"], hold: { missing: [{ id: "guard-a", state: "not_loaded" }] } });
  });

  it("Retry and Run without it refuse the agent's bearer with 403 and never touch the hold", async () => {
    const guard = await heldGuard();
    const retry = vi.spyOn(guard, "retry");
    const override = vi.spyOn(guard, "override");
    const app = appWith((app) => registerRequiredPluginsRoutes({ app, requireAuth: (_req, _res, next) => next(), requireAdmin, requiredPluginsGuard: guard }), { type: "agent" });
    for (const route of ["/api/required-plugins/retry", "/api/required-plugins/override"]) {
      const res = await request(app).post(route);
      expect(res.status, route).toBe(403);
      expect(res.body).toMatchObject({ ok: false, code: "required_plugins_person_only", sideEffects: "none" });
    }
    expect(retry).not.toHaveBeenCalled();
    expect(override).not.toHaveBeenCalled();
    expect(guard.isHeld()).toBe(true);
  });

  it("Retry and Run without it refuse a team member who is not an admin with 403 and never touch the hold", async () => {
    const guard = await heldGuard();
    const retry = vi.spyOn(guard, "retry");
    const override = vi.spyOn(guard, "override");
    const app = appWith((app) => registerRequiredPluginsRoutes({ app, requireAuth: (_req, _res, next) => next(), requireAdmin, requiredPluginsGuard: guard }), { type: "session" }, { role: "member" });
    expect((await request(app).get("/api/required-plugins/status")).status).toBe(200);
    for (const route of ["/api/required-plugins/retry", "/api/required-plugins/override"]) {
      const res = await request(app).post(route);
      expect(res.status, route).toBe(403);
      expect(res.body).toMatchObject({ code: "admin_required" });
    }
    expect(retry).not.toHaveBeenCalled();
    expect(override).not.toHaveBeenCalled();
    expect(guard.isHeld()).toBe(true);
  });

  it("a person's Retry that still fails answers 409 with the reason; Run without it clears the hold", async () => {
    const guard = await heldGuard();
    const app = appWith((app) => registerRequiredPluginsRoutes({ app, requireAuth: (_req, _res, next) => next(), requireAdmin, requiredPluginsGuard: guard }), { type: "session" });
    const retry = await request(app).post("/api/required-plugins/retry");
    expect(retry.status).toBe(409);
    expect(retry.body).toMatchObject({ ok: false, reason: "probe_missing", inputsUnchanged: true, status: { state: "held" } });
    const override = await request(app).post("/api/required-plugins/override");
    expect(override.status).toBe(200);
    expect(override.body.status).toMatchObject({ state: "overridden", hold: null });
  });

  it("the admin manifest lets the agent read status and denies both actions", () => {
    const status = manifest.findOp("GET", "/api/required-plugins/status");
    const retry = manifest.findOp("POST", "/api/required-plugins/retry");
    const override = manifest.findOp("POST", "/api/required-plugins/override");
    expect(status?.tier).toBe("safe");
    expect(retry?.tier).toBe("denied");
    expect(override?.tier).toBe("denied");
  });
});

describe("while held, nothing else starts the gateway", () => {
  it("the shared mutation policy refuses with the plugin, the fix and the agent's recovery", async () => {
    const guard = await heldGuard();
    const policy = createGatewayMutationPolicy({ readRequiredPluginsHold: () => guard.describeHoldRefusal() });
    const blocker = policy.read();
    expect(blocker).toMatchObject({
      code: "required_plugins_hold",
      statusCode: 409,
      error: expect.stringContaining("guard-a"),
      hint: expect.stringContaining("Retry"),
      details: { ids: ["guard-a"], recovery: expect.stringContaining("Ask a human"), doc: "docs/designs/required-plugins.md#hold" },
    });
    const restartGateway = vi.fn();
    await expect(policy.restart({ hold: null, restartGateway })).rejects.toMatchObject({ code: "required_plugins_hold" });
    expect(restartGateway).not.toHaveBeenCalled();
  });

  it("POST /api/watchdog/repair answers 409 and runs no repair", async () => {
    const guard = await heldGuard();
    const watchdog = { getStatus: vi.fn(() => ({})), triggerRepair: vi.fn(async () => ({ ok: true })) };
    const app = appWith((app) =>
      registerWatchdogRoutes({
        app,
        requireAuth: (_req, _res, next) => next(),
        watchdog,
        getRecentEvents: vi.fn(),
        readLogTail: vi.fn(),
        readLogDelta: vi.fn(),
        watchdogNotifier: { notify: vi.fn() },
        watchdogTerminal: {},
        requiredPluginsGuard: guard,
      }),
    );
    const res = await request(app).post("/api/watchdog/repair");
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ code: "required_plugins_hold", ids: ["guard-a"] });
    expect(watchdog.triggerRepair).not.toHaveBeenCalled();
  });

  it("webhooks answer 503 with Retry-After", async () => {
    const guard = await heldGuard();
    const app = express();
    app.use(["/hooks", "/webhook"], guard.hookGate, (_req, res) => res.json({ reached: true }));
    for (const route of ["/hooks/agent", "/webhook/x"]) {
      const res = await request(app).post(route).send({});
      expect(res.status, route).toBe(503);
      expect(res.headers["retry-after"]).toBe("60");
      expect(res.body).toMatchObject({ code: "required_plugin_unverified" });
    }
  });

  it("/health stays 200 and says the gateway is held", async () => {
    const guard = await heldGuard();
    const app = appWith((app) =>
      registerPageRoutes({
        app,
        requireAuth: (_req, _res, next) => next(),
        isGatewayRunning: async () => false,
        isOnboarded: () => true,
        getWatchdogStatus: () => ({ lifecycle: "stopped" }),
        getRequiredPluginsStatus: () => guard.getStatus(),
      }),
    );
    const res = await request(app).get("/health");
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: "degraded", gateway: "held", reason: "required_plugin_missing" });
    expect(JSON.stringify(res.body)).not.toContain("guard-a");
  });

  it("a restart refused by the gate before the stop reads as nothing stopped", () => {
    expect(classifyRestartFailure({ name: "GatewayRequiredPluginsError", step: "required_plugins", code: "required_plugins_hold" })).toMatchObject({
      code: "required_plugins_refused",
      error: expect.stringContaining("nothing was stopped"),
    });
  });
});

describe("the list is out of the agent's reach", () => {
  it("is deployment env only", () => {
    expect(kDeploymentOnlyEnvKeys).toContain("ALPHACLAW_REQUIRED_PLUGINS");
  });
  it("a relay delegate changing it, or the saved hold, is a trust-anchor change", () => {
    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "required-anchor-"));
    try {
      for (const command of [
        "echo ALPHACLAW_REQUIRED_PLUGINS= >> /data/.env",
        "rm -f /data/.openclaw/.alphaclaw/required-plugins-hold.json",
      ]) {
        expect(classifyAnchor({ toolName: "exec", params: { command }, rootDir, agentId: "main" }), command).not.toBeNull();
      }
    } finally {
      fs.rmSync(rootDir, { recursive: true, force: true });
    }
  });
});
