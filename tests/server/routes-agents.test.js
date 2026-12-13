const express = require("express");
const request = require("supertest");

const { registerAgentRoutes } = require("../../lib/server/routes/agents");
const { WhatsAppLoginError } = require("../../lib/server/whatsapp-login/outcomes");

const kQrDataUrl = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGBgAAAABQABh6FO1AAAAABJRU5ErkJggg==";

const createWhatsAppLoginMock = () => ({
  start: vi.fn(async (input) => ({
    state: "qr",
    provider: "whatsapp",
    accountId: input.accountId || "default",
    qrDataUrl: kQrDataUrl,
    sessionKey: "",
    expiresInMs: 180000,
  })),
  wait: vi.fn(async (input) => ({
    state: "waiting",
    provider: "whatsapp",
    accountId: input.accountId || "default",
    expiresInMs: 160000,
  })),
});

const createAgentsServiceMock = () => ({
  listAgents: vi.fn(() => [{ id: "main", name: "Main Agent", default: true }]),
  listConfiguredChannelAccounts: vi.fn(() => [
    {
      channel: "telegram",
      accounts: [
        {
          id: "default",
          name: "",
          boundAgentId: "",
          paired: 0,
          status: "configured",
        },
      ],
    },
  ]),
  createChannelAccount: vi.fn((input) => ({
    channel: input.provider,
    account: {
      id: input.accountId || "default",
      name: input.name,
      envKey: "TELEGRAM_BOT_TOKEN",
    },
    binding: {
      agentId: input.agentId,
      match: {
        channel: input.provider,
        accountId: input.accountId || "default",
      },
    },
  })),
  updateChannelAccount: vi.fn((input) => ({
    channel: input.provider,
    account: {
      id: input.accountId || "default",
      name: input.name,
      boundAgentId: input.agentId,
    },
    tokenUpdated: !!String(input?.token || "").trim(),
  })),
  getChannelAccountToken: vi.fn((input) => ({
    provider: input.provider,
    accountId: input.accountId || "default",
    envKey: "TELEGRAM_BOT_TOKEN",
    token: "123:abc",
  })),
  deleteChannelAccount: vi.fn(() => ({ ok: true })),
  getChannelAccountLoginStatus: vi.fn((input) => ({
    provider: input.provider,
    accountId: input.accountId || "default",
    linked: true,
  })),
  getAgent: vi.fn((id) =>
    id === "main" ? { id: "main", name: "Main Agent", default: true } : null,
  ),
  getAgentWorkspaceSize: vi.fn(() => ({
    workspacePath: "/tmp/openclaw/workspace",
    exists: true,
    sizeBytes: 3072,
  })),
  getBindingsForAgent: vi.fn(() => [
    { agentId: "main", match: { channel: "telegram", accountId: "default" } },
  ]),
  createAgent: vi.fn((input) => ({
    id: input.id,
    name: input.name || input.id,
    default: false,
  })),
  updateAgent: vi.fn((id, patch) => ({ id, ...patch })),
  addBinding: vi.fn((id, input) => ({ agentId: id, match: { ...input } })),
  removeBinding: vi.fn(() => ({ ok: true })),
  setDefaultAgent: vi.fn((id) => ({ id, default: true })),
});

const createApp = (
  agentsService,
  restartRequiredState = { markRequired: vi.fn() },
  operationEvents = null,
  whatsAppLogin = null,
) => {
  const app = express();
  app.use(express.json());
  registerAgentRoutes({
    app,
    agentsService,
    restartRequiredState,
    operationEvents,
    whatsAppLogin,
  });
  return app;
};

describe("server/routes/agents", () => {
  it("lists configured channel accounts on GET /api/channels/accounts", async () => {
    const agentsService = createAgentsServiceMock();
    const app = createApp(agentsService);

    const response = await request(app).get("/api/channels/accounts");

    expect(response.status).toBe(200);
    expect(response.body.ok).toBe(true);
    expect(response.body.channels).toEqual([
      {
        channel: "telegram",
        accounts: [
          {
            id: "default",
            name: "",
            boundAgentId: "",
            paired: 0,
            status: "configured",
          },
        ],
      },
    ]);
  });

  it("creates a configured channel account on POST /api/channels/accounts", async () => {
    const agentsService = createAgentsServiceMock();
    const restartRequiredState = { markRequired: vi.fn() };
    const app = createApp(agentsService, restartRequiredState);

    const response = await request(app).post("/api/channels/accounts").send({
      provider: "telegram",
      name: "Alerts",
      accountId: "alerts",
      token: "123:abc",
      agentId: "main",
    });

    expect(response.status).toBe(201);
    expect(response.body.ok).toBe(true);
    expect(response.body.restartRequired).toBeUndefined();
    expect(restartRequiredState.markRequired).not.toHaveBeenCalled();
    expect(agentsService.createChannelAccount).toHaveBeenCalledWith(
      {
        provider: "telegram",
        name: "Alerts",
        accountId: "alerts",
        token: "123:abc",
        agentId: "main",
      },
      expect.objectContaining({
        restartAttribution: expect.objectContaining({ trigger: "immediate" }),
      }),
    );
  });

  it("starts channel create job on POST /api/channels/accounts/jobs", async () => {
    const agentsService = createAgentsServiceMock();
    const operationEvents = {
      createOperation: vi.fn(() => ({ operationId: "op-1" })),
      publish: vi.fn(),
      complete: vi.fn(),
      fail: vi.fn(),
      subscribe: vi.fn(() => true),
    };
    const app = createApp(
      agentsService,
      { markRequired: vi.fn() },
      operationEvents,
    );

    const response = await request(app)
      .post("/api/channels/accounts/jobs")
      .send({
        provider: "telegram",
        name: "Alerts",
        accountId: "alerts",
        token: "123:abc",
        agentId: "main",
      });

    expect(response.status).toBe(202);
    expect(response.body).toEqual({
      ok: true,
      operationId: "op-1",
      streamUrl: "/api/operations/op-1/events",
    });
    expect(operationEvents.createOperation).toHaveBeenCalledWith({
      type: "channel-account-create",
    });
  });

  it("streams operation events on GET /api/operations/:id/events", async () => {
    const agentsService = createAgentsServiceMock();
    const operationEvents = {
      createOperation: vi.fn(),
      publish: vi.fn(),
      complete: vi.fn(),
      fail: vi.fn(),
      subscribe: vi.fn(({ res }) => {
        res.status(200).send("ok");
        return true;
      }),
    };
    const app = createApp(
      agentsService,
      { markRequired: vi.fn() },
      operationEvents,
    );

    const response = await request(app).get("/api/operations/op-1/events");

    expect(response.status).toBe(200);
    expect(operationEvents.subscribe).toHaveBeenCalled();
  });

  it("updates a configured channel account on PUT /api/channels/accounts", async () => {
    const agentsService = createAgentsServiceMock();
    const app = createApp(agentsService);

    const response = await request(app).put("/api/channels/accounts").send({
      provider: "telegram",
      accountId: "alerts",
      name: "Alerts Bot",
      agentId: "main",
    });

    expect(response.status).toBe(200);
    expect(response.body.ok).toBe(true);
    expect(agentsService.updateChannelAccount).toHaveBeenCalledWith({
      provider: "telegram",
      accountId: "alerts",
      name: "Alerts Bot",
      agentId: "main",
    });
    expect(response.body.restartRequired).toBe(false);
  });

  it("marks restart required when a channel token is updated", async () => {
    const agentsService = createAgentsServiceMock();
    const restartRequiredState = { markRequired: vi.fn() };
    const app = createApp(agentsService, restartRequiredState);

    const response = await request(app).put("/api/channels/accounts").send({
      provider: "telegram",
      accountId: "alerts",
      name: "Alerts Bot",
      agentId: "main",
      token: "new-token",
    });

    expect(response.status).toBe(200);
    expect(response.body.ok).toBe(true);
    expect(response.body.restartRequired).toBe(true);
    expect(restartRequiredState.markRequired).toHaveBeenCalledWith(
      "channel_token_updated",
    );
  });

  it("loads a channel account token on GET /api/channels/accounts/token", async () => {
    const agentsService = createAgentsServiceMock();
    const app = createApp(agentsService);

    const response = await request(app).get(
      "/api/channels/accounts/token?provider=telegram&accountId=default",
    );

    expect(response.status).toBe(200);
    expect(response.body.ok).toBe(true);
    expect(response.body.token).toBe("123:abc");
    expect(agentsService.getChannelAccountToken).toHaveBeenCalledWith({
      provider: "telegram",
      accountId: "default",
    });
  });

  it("returns slack app token fields on GET /api/channels/accounts/token", async () => {
    const agentsService = createAgentsServiceMock();
    agentsService.getChannelAccountToken.mockReturnValueOnce({
      provider: "slack",
      accountId: "default",
      envKey: "SLACK_BOT_TOKEN",
      token: "xoxb-token",
      appEnvKey: "SLACK_APP_TOKEN",
      appToken: "xapp-token",
    });
    const app = createApp(agentsService);

    const response = await request(app).get(
      "/api/channels/accounts/token?provider=slack&accountId=default",
    );

    expect(response.status).toBe(200);
    expect(response.body.ok).toBe(true);
    expect(response.body.token).toBe("xoxb-token");
    expect(response.body.appToken).toBe("xapp-token");
  });

  it("runs channel login on POST /api/channels/accounts/login", async () => {
    const agentsService = createAgentsServiceMock();
    const whatsAppLogin = createWhatsAppLoginMock();
    const app = createApp(agentsService, undefined, null, whatsAppLogin);

    const response = await request(app)
      .post("/api/channels/accounts/login")
      .send({ provider: "whatsapp", accountId: "default" });

    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      ok: true,
      state: "qr",
      provider: "whatsapp",
      accountId: "default",
      qrDataUrl: kQrDataUrl,
      sessionKey: "",
      expiresInMs: 180000,
    });
    expect(whatsAppLogin.start).toHaveBeenCalledWith({
      provider: "whatsapp",
      accountId: "default",
    });
    // The gateway does the pairing: no CLI output rides the response.
    expect(response.body).not.toHaveProperty("stdout");
    expect(response.body).not.toHaveProperty("stderr");
  });

  it("answers 503 with a retryable code while the gateway is restarting or still starting", async () => {
    const agentsService = createAgentsServiceMock();
    const whatsAppLogin = createWhatsAppLoginMock();
    const app = createApp(agentsService, undefined, null, whatsAppLogin);

    for (const code of ["gateway_restarting", "gateway_starting", "whatsapp_loading"]) {
      whatsAppLogin.start.mockRejectedValueOnce(new WhatsAppLoginError(code));
      const response = await request(app)
        .post("/api/channels/accounts/login")
        .send({ provider: "whatsapp", accountId: "default" });

      expect(response.status, code).toBe(503);
      expect(response.body).toMatchObject({ ok: false, code, retryable: true, retryAfterMs: 3000 });
      expect(response.body.error).not.toMatch(/could not be verified|openclaw gateway status/);
      expect(response.body.hint).toMatch(/QR code appears on its own/);
    }
  });

  it("long-polls the scan on POST /api/channels/accounts/login/wait", async () => {
    const agentsService = createAgentsServiceMock();
    const whatsAppLogin = createWhatsAppLoginMock();
    const app = createApp(agentsService, undefined, null, whatsAppLogin);

    const waiting = await request(app)
      .post("/api/channels/accounts/login/wait")
      .send({ provider: "whatsapp", accountId: "default", currentQrDataUrl: kQrDataUrl });
    expect(waiting.status).toBe(200);
    expect(waiting.body).toEqual({
      ok: true,
      state: "waiting",
      provider: "whatsapp",
      accountId: "default",
      expiresInMs: 160000,
    });
    expect(whatsAppLogin.wait).toHaveBeenCalledWith({
      provider: "whatsapp",
      accountId: "default",
      currentQrDataUrl: kQrDataUrl,
    });

    whatsAppLogin.wait.mockResolvedValueOnce({ state: "linked", provider: "whatsapp", accountId: "default" });
    const linked = await request(app)
      .post("/api/channels/accounts/login/wait")
      .send({ provider: "whatsapp" });
    expect(linked.body).toEqual({ ok: true, state: "linked", provider: "whatsapp", accountId: "default" });
  });

  it("treats a non-object login body as empty instead of crashing", async () => {
    const agentsService = createAgentsServiceMock();
    const whatsAppLogin = createWhatsAppLoginMock();
    whatsAppLogin.start.mockRejectedValueOnce(new WhatsAppLoginError("unsupported_provider"));
    const app = createApp(agentsService, undefined, null, whatsAppLogin);

    const response = await request(app)
      .post("/api/channels/accounts/login")
      .set("Content-Type", "application/json")
      .send("[1,2]");

    expect(response.status).toBe(400);
    expect(whatsAppLogin.start).toHaveBeenCalledWith({});
  });

  it("returns 400 for unsupported channel login provider", async () => {
    const agentsService = createAgentsServiceMock();
    const whatsAppLogin = createWhatsAppLoginMock();
    whatsAppLogin.start.mockRejectedValue(new WhatsAppLoginError("unsupported_provider"));
    const app = createApp(agentsService, undefined, null, whatsAppLogin);

    const response = await request(app)
      .post("/api/channels/accounts/login")
      .send({ provider: "telegram", accountId: "default" });

    expect(response.status).toBe(400);
    expect(response.body.ok).toBe(false);
    expect(response.body.code).toBe("unsupported_provider");
  });

  it("returns whatsapp login status on GET /api/channels/accounts/login-status", async () => {
    const agentsService = createAgentsServiceMock();
    const app = createApp(agentsService);

    const response = await request(app).get(
      "/api/channels/accounts/login-status?provider=whatsapp&accountId=default",
    );

    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      ok: true,
      provider: "whatsapp",
      accountId: "default",
      linked: true,
    });
    expect(agentsService.getChannelAccountLoginStatus).toHaveBeenCalledWith({
      provider: "whatsapp",
      accountId: "default",
    });
  });

  it("deletes a configured channel account on DELETE /api/channels/accounts", async () => {
    const agentsService = createAgentsServiceMock();
    const app = createApp(agentsService);

    const response = await request(app).delete("/api/channels/accounts").send({
      provider: "telegram",
      accountId: "alerts",
    });

    expect(response.status).toBe(200);
    expect(response.body.ok).toBe(true);
    expect(agentsService.deleteChannelAccount).toHaveBeenCalledWith(
      {
        provider: "telegram",
        accountId: "alerts",
      },
      expect.objectContaining({
        restartAttribution: expect.objectContaining({ trigger: "immediate" }),
      }),
    );
  });

  // X4: the failed-clear outcome must reach the client exactly like the
  // deferred one — the delete succeeded, the allow entries did not go away.
  it("DELETE /api/channels/accounts forwards pairingRowsCleanupFailed + pairingRowsCleanupError with ok:true authoritative", async () => {
    const agentsService = createAgentsServiceMock();
    agentsService.deleteChannelAccount.mockResolvedValue({
      ok: true,
      pairingRowsCleanupFailed: true,
      pairingRowsCleanupError: "pairing tables schema is unsupported (upstream changed it)",
    });
    const app = createApp(agentsService);

    const response = await request(app).delete("/api/channels/accounts").send({
      provider: "telegram",
      accountId: "alerts",
    });

    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      ok: true,
      pairingRowsCleanupFailed: true,
      pairingRowsCleanupError: "pairing tables schema is unsupported (upstream changed it)",
    });
  });

  it("DELETE /api/channels/accounts forwards the service's outcome flags (gatewayRestartFailed, pairingRowsCleanupFailed) with ok:true authoritative", async () => {
    const agentsService = createAgentsServiceMock();
    agentsService.deleteChannelAccount.mockResolvedValue({
      ok: true,
      gatewayRestartFailed: true,
      pairingRowsCleanupFailed: true,
    });
    const app = createApp(agentsService);

    const response = await request(app).delete("/api/channels/accounts").send({
      provider: "telegram",
      accountId: "alerts",
    });

    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      ok: true,
      gatewayRestartFailed: true,
      pairingRowsCleanupFailed: true,
    });

    // A service result without flags (or none at all) is still a plain ok.
    agentsService.deleteChannelAccount.mockResolvedValue(undefined);
    const bare = await request(app)
      .delete("/api/channels/accounts")
      .send({ provider: "telegram", accountId: "alerts" });
    expect(bare.status).toBe(200);
    expect(bare.body).toEqual({ ok: true });

    // `ok` from the service can never demote the successful delete.
    agentsService.deleteChannelAccount.mockResolvedValue({ ok: false, gatewayRestartFailed: true });
    const demoted = await request(app)
      .delete("/api/channels/accounts")
      .send({ provider: "telegram", accountId: "alerts" });
    expect(demoted.body).toEqual({ ok: true, gatewayRestartFailed: true });
  });

  it("maps an invalid-accountId rejection to HTTP 400 on DELETE /api/channels/accounts", async () => {
    const agentsService = createAgentsServiceMock();
    agentsService.deleteChannelAccount.mockRejectedValue(
      new Error("Invalid channel accountId"),
    );
    const app = createApp(agentsService);

    const response = await request(app).delete("/api/channels/accounts").send({
      provider: "whatsapp",
      accountId: "../../../../etc",
    });

    expect(response.status).toBe(400);
    expect(response.body).toEqual({
      ok: false,
      error: "Invalid channel accountId",
    });
  });

  it("lists agents on GET /api/agents", async () => {
    const agentsService = createAgentsServiceMock();
    const app = createApp(agentsService);

    const response = await request(app).get("/api/agents");

    expect(response.status).toBe(200);
    expect(response.body.ok).toBe(true);
    expect(response.body.agents).toEqual([
      { id: "main", name: "Main Agent", default: true },
    ]);
  });

  it("loads a single agent on GET /api/agents/:id", async () => {
    const agentsService = createAgentsServiceMock();
    const app = createApp(agentsService);

    const response = await request(app).get("/api/agents/main");

    expect(response.status).toBe(200);
    expect(response.body.ok).toBe(true);
    expect(response.body.agent).toEqual({
      id: "main",
      name: "Main Agent",
      default: true,
    });
    expect(agentsService.getAgent).toHaveBeenCalledWith("main");
  });

  it("returns 404 on GET /api/agents/:id when missing", async () => {
    const agentsService = createAgentsServiceMock();
    const app = createApp(agentsService);

    const response = await request(app).get("/api/agents/missing");

    expect(response.status).toBe(404);
    expect(response.body.ok).toBe(false);
  });

  it("creates an agent on POST /api/agents", async () => {
    const agentsService = createAgentsServiceMock();
    const app = createApp(agentsService);

    const response = await request(app).post("/api/agents").send({
      id: "ops",
      name: "Ops Agent",
    });

    expect(response.status).toBe(201);
    expect(response.body.ok).toBe(true);
    expect(agentsService.createAgent).toHaveBeenCalledWith({
      id: "ops",
      name: "Ops Agent",
    });
  });

  it("loads workspace size on GET /api/agents/:id/workspace-size", async () => {
    const agentsService = createAgentsServiceMock();
    const app = createApp(agentsService);

    const response = await request(app).get("/api/agents/main/workspace-size");

    expect(response.status).toBe(200);
    expect(response.body.ok).toBe(true);
    expect(response.body.sizeBytes).toBe(3072);
    expect(agentsService.getAgentWorkspaceSize).toHaveBeenCalledWith("main");
  });

  it("updates an agent on PUT /api/agents/:id", async () => {
    const agentsService = createAgentsServiceMock();
    const app = createApp(agentsService);

    const response = await request(app).put("/api/agents/main").send({
      name: "Primary Agent",
    });

    expect(response.status).toBe(200);
    expect(response.body.ok).toBe(true);
    expect(response.body.agent).toEqual({
      id: "main",
      name: "Primary Agent",
    });
    expect(agentsService.updateAgent).toHaveBeenCalledWith("main", {
      name: "Primary Agent",
    });
  });

  it("returns 404 on PUT /api/agents/:id when missing", async () => {
    const agentsService = createAgentsServiceMock();
    agentsService.updateAgent.mockImplementation(() => {
      throw new Error('Agent "missing" not found');
    });
    const app = createApp(agentsService);

    const response = await request(app).put("/api/agents/missing").send({
      name: "Missing",
    });

    expect(response.status).toBe(404);
    expect(response.body.ok).toBe(false);
  });

  it("returns 409 for duplicate agent ids", async () => {
    const agentsService = createAgentsServiceMock();
    agentsService.createAgent.mockImplementation(() => {
      throw new Error('Agent "ops" already exists');
    });
    const app = createApp(agentsService);

    const response = await request(app).post("/api/agents").send({ id: "ops" });

    expect(response.status).toBe(409);
    expect(response.body.ok).toBe(false);
  });

  it("sets default agent on POST /api/agents/:id/default", async () => {
    const agentsService = createAgentsServiceMock();
    const app = createApp(agentsService);

    const response = await request(app).post("/api/agents/ops/default");

    expect(response.status).toBe(200);
    expect(response.body.ok).toBe(true);
    expect(agentsService.setDefaultAgent).toHaveBeenCalledWith("ops");
  });

  it("lists bindings on GET /api/agents/:id/bindings", async () => {
    const agentsService = createAgentsServiceMock();
    const app = createApp(agentsService);

    const response = await request(app).get("/api/agents/main/bindings");

    expect(response.status).toBe(200);
    expect(response.body.ok).toBe(true);
    expect(response.body.bindings).toEqual([
      { agentId: "main", match: { channel: "telegram", accountId: "default" } },
    ]);
  });

  it("adds bindings on POST /api/agents/:id/bindings", async () => {
    const agentsService = createAgentsServiceMock();
    const app = createApp(agentsService);

    const response = await request(app).post("/api/agents/main/bindings").send({
      channel: "telegram",
      accountId: "default",
    });

    expect(response.status).toBe(201);
    expect(response.body.ok).toBe(true);
    expect(agentsService.addBinding).toHaveBeenCalledWith("main", {
      channel: "telegram",
      accountId: "default",
    });
  });

  it("removes bindings on DELETE /api/agents/:id/bindings", async () => {
    const agentsService = createAgentsServiceMock();
    const app = createApp(agentsService);

    const response = await request(app)
      .delete("/api/agents/main/bindings")
      .send({
        channel: "telegram",
        accountId: "default",
      });

    expect(response.status).toBe(200);
    expect(response.body.ok).toBe(true);
    expect(agentsService.removeBinding).toHaveBeenCalledWith("main", {
      channel: "telegram",
      accountId: "default",
    });
  });

});
