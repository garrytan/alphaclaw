const { createAgentsService } = require("../../lib/server/agents/service");
const { GatewayMutationBlockedError } = require("../../lib/server/gateway-mutation-policy");
const { BoxLockError } = require("../../lib/server/box-lock");
const { toRestartStepEvent, kRestartStepLabels } = require("../../lib/server/restart-step-event");

const buildFsMock = (initialConfig) => {
  let currentConfig = JSON.parse(JSON.stringify(initialConfig));
  return {
    existsSync: vi.fn(() => false),
    mkdirSync: vi.fn(),
    rmSync: vi.fn(),
    readdirSync: vi.fn(() => []),
    readFileSync: vi.fn((targetPath) => {
      if (String(targetPath || "").endsWith("openclaw.json")) {
        return JSON.stringify(currentConfig);
      }
      throw new Error(`ENOENT: ${targetPath}`);
    }),
    writeFileSync: vi.fn((targetPath, content) => {
      if (String(targetPath || "").endsWith("openclaw.json")) {
        currentConfig = JSON.parse(String(content || "{}"));
      }
    }),
    readConfig: () => currentConfig,
  };
};

const buildService = ({ restartGateway, clawCmd, writeEnvFile = vi.fn(), readEnvFile = vi.fn(() => []) } = {}) => {
  const fsMock = buildFsMock({ agents: { list: [{ id: "main", default: true }] } });
  const calls = [];
  const cli = clawCmd || vi.fn(async () => ({ ok: true, stdout: "", stderr: "" }));
  const service = createAgentsService({
    fs: fsMock,
    OPENCLAW_DIR: "/test/.openclaw",
    readEnvFile,
    writeEnvFile,
    reloadEnv: vi.fn(),
    restartGateway,
    clawCmd: async (command, options) => {
      calls.push(`cli:${String(command).split(" ").slice(0, 2).join(" ")}`);
      return cli(command, options);
    },
  });
  return { service, fsMock, calls };
};

const kWhatsAppInput = {
  provider: "whatsapp",
  name: "WhatsApp",
  accountId: "default",
  token: "+15550100001",
  agentId: "main",
};
const kTelegramInput = {
  provider: "telegram",
  name: "Telegram",
  accountId: "default",
  token: "123:abc",
  agentId: "main",
};

describe("server/agents channel add progress", () => {
  it("names every WhatsApp phase in order, and the restart only starts after the config is saved", async () => {
    const restartGateway = vi.fn(async ({ onStep }) => {
      onStep({ step: "stopping", status: "running", detail: { phase: "asking", graceSeconds: 180 } });
      onStep({ step: "launching", status: "running" });
      onStep({ step: "waiting_ready", status: "running", budgetMs: 300000 });
      return { ok: true, durationMs: 84000, downtimeMs: 71000, how: "graceful" };
    });
    const { service, fsMock, calls } = buildService({
      restartGateway,
      clawCmd: vi.fn(async () => ({ ok: true, stdout: "◇  Installed WhatsApp plugin\nAdded WhatsApp account \"default\".", stderr: "" })),
    });
    const timeline = [];
    const result = await service.createChannelAccount(kWhatsAppInput, {
      onProgress: (event) => {
        timeline.push(`phase:${event.phase}`);
        if (event.phase === "restarting") {
          timeline.push(`saved:${!!fsMock.readConfig().channels?.whatsapp?.accounts?.default?.allowFrom}`);
        }
        if (event.pluginInstalled) timeline.push("plugin-installed");
      },
      onRestartStep: (step) => timeline.push(`step:${step.step}`),
    });

    expect(timeline).toEqual([
      "phase:saving",
      "phase:installing",
      "phase:configuring",
      "plugin-installed",
      "phase:restarting",
      "saved:true",
      "step:stopping",
      "step:launching",
      "step:waiting_ready",
    ]);
    expect(calls).toEqual(["cli:channels add"]);
    expect(restartGateway).toHaveBeenCalledWith({
      source: "channels:whatsapp",
      reason: "whatsapp/default",
      onStep: expect.any(Function),
    });
    expect(result.restart).toEqual({ durationMs: 84000, downtimeMs: 71000, how: "graceful" });
    expect(result.gatewayRestartFailed).toBeUndefined();
  });

  it("names every token-channel phase in order and streams the restart steps", async () => {
    const restartGateway = vi.fn(async ({ onStep }) => {
      onStep({ step: "stopping", status: "running", detail: { phase: "terminating" } });
      return { ok: true, durationMs: 60000 };
    });
    const { service, calls } = buildService({ restartGateway });
    const timeline = [];
    const result = await service.createChannelAccount(kTelegramInput, {
      onProgress: (event) => timeline.push(`phase:${event.phase}`),
      onRestartStep: (step) => timeline.push(`step:${step.step}`),
    });

    expect(timeline).toEqual([
      "phase:saving",
      "phase:installing",
      "phase:configuring",
      "phase:binding",
      "phase:restarting",
      "step:stopping",
    ]);
    expect(calls).toEqual(["cli:channels add", "cli:agents bind"]);
    expect(result.restart).toEqual({ durationMs: 60000 });
  });

  it("passes no step callback when the caller did not ask for steps", async () => {
    const restartGateway = vi.fn(async () => {});
    const { service } = buildService({ restartGateway });
    const result = await service.createChannelAccount(kTelegramInput);

    expect(restartGateway).toHaveBeenCalledWith({ source: "channels:create", reason: "telegram/default" });
    expect(result.restart).toBeUndefined();
  });

  it("keeps the WhatsApp account when the gateway is not ready in time, and says so in the restart card's words", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const restartGateway = vi.fn(async () => {
      throw Object.assign(new Error("gateway not ready after 300s"), { evidence: { code: "ready_timeout" } });
    });
    const { service, fsMock, calls } = buildService({ restartGateway });
    const result = await service.createChannelAccount(kWhatsAppInput);
    warn.mockRestore();

    expect(result).toMatchObject({
      channel: "whatsapp",
      gatewayRestartFailed: true,
      restartFailure: {
        code: "ready_timeout",
        error: "OpenClaw started but wasn't ready in time.",
        hint: expect.stringContaining("AlphaClaw keeps watching it"),
      },
    });
    expect(JSON.stringify(result)).not.toContain("gateway not ready after 300s");
    expect(fsMock.readConfig().channels.whatsapp.accounts.default.dmPolicy).toBe("allowlist");
    expect(calls.some((entry) => entry === "cli:channels remove")).toBe(false);
  });

  it("reports a policy-refused restart as deferred with the policy's own hint", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const restartGateway = vi.fn(async () => {
      throw new GatewayMutationBlockedError({
        code: "required_plugins_hold",
        error: "The gateway is held until a required plugin loads.",
        hint: "Fix the plugin, then press Retry on the Health page.",
      });
    });
    const { service } = buildService({ restartGateway });
    const result = await service.createChannelAccount(kTelegramInput);
    warn.mockRestore();

    expect(result).toMatchObject({
      gatewayRestartFailed: true,
      configSaved: true,
      restartDeferred: true,
      restartRequired: true,
      restartFailure: {
        code: "required_plugins_hold",
        error: "The gateway is held until a required plugin loads.",
        hint: "Fix the plugin, then press Retry on the Health page.",
      },
    });
  });

  it("reports a restart another operator's box lock refused as saved and blocked, in the lock's own words", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const restartGateway = vi.fn(async () => {
      throw Object.assign(
        new BoxLockError("box_locked", "The box lock is held by a deploy, so AlphaClaw did not start the gateway restart.", {
          step: "gateway_restart",
          hint: "Try again once the other operator's work is finished.",
        }),
        { blocked: true },
      );
    });
    const { service, fsMock } = buildService({ restartGateway });
    const result = await service.createChannelAccount(kTelegramInput);
    warn.mockRestore();

    expect(result).toMatchObject({
      gatewayRestartFailed: true,
      configSaved: true,
      restartDeferred: true,
      restartRequired: true,
      restartFailure: {
        code: "box_locked",
        error: "The box lock is held by a deploy, so AlphaClaw did not start the gateway restart.",
        hint: "Try again once the other operator's work is finished.",
      },
    });
    expect(fsMock.readConfig().channels.telegram.accounts.default.dmPolicy).toBe("pairing");
  });
});

describe("server/agents channel add undo", () => {
  const refusingCli = vi.fn(async (command) =>
    String(command).startsWith("channels add")
      ? { ok: false, stdout: "", stderr: "Plugin whatsapp is disabled (blocked by allowlist)." }
      : { ok: true, stdout: "", stderr: "" },
  );

  it("says the previous settings were restored when OpenClaw refuses the add", async () => {
    const restartGateway = vi.fn();
    const { service, fsMock } = buildService({ restartGateway, clawCmd: refusingCli });
    const error = await service.createChannelAccount(kWhatsAppInput).catch((caught) => caught);
    expect(error.message).toBe("Plugin whatsapp is disabled (blocked by allowlist).");
    expect(error.rollback).toBe("restored");
    expect(fsMock.readConfig().channels?.whatsapp).toBeUndefined();
    expect(fsMock.readConfig().plugins?.allow || []).not.toContain("whatsapp");
    expect(restartGateway).not.toHaveBeenCalled();
  });

  it("says the undo is incomplete when a restore step fails", async () => {
    let writes = 0;
    const writeEnvFile = vi.fn(() => {
      writes += 1;
      if (writes > 1) throw new Error("EROFS: read-only file system");
    });
    const { service } = buildService({ restartGateway: vi.fn(), clawCmd: refusingCli, writeEnvFile });
    const error = await service.createChannelAccount(kWhatsAppInput).catch((caught) => caught);
    expect(error.message).toBe("Plugin whatsapp is disabled (blocked by allowlist).");
    expect(error.rollback).toBe("incomplete");
  });

  it("marks a refused bot channel add the same way", async () => {
    const cli = vi.fn(async (command) =>
      String(command).startsWith("channels add")
        ? { ok: false, stdout: "", stderr: "Telegram rejected the bot token." }
        : { ok: true, stdout: "", stderr: "" },
    );
    const { service, fsMock } = buildService({ restartGateway: vi.fn(), clawCmd: cli });
    const error = await service.createChannelAccount(kTelegramInput).catch((caught) => caught);
    expect(error.rollback).toBe("restored");
    expect(fsMock.readConfig().channels?.telegram).toBeUndefined();
  });

  // The add no longer blocks the page, so other settings can be saved while
  // its CLI call runs. The undo must leave them alone.
  it.each([
    ["WhatsApp", kWhatsAppInput, "WHATSAPP_OWNER_NUMBER"],
    ["bot channel", kTelegramInput, "TELEGRAM_BOT_TOKEN"],
  ])("keeps what was saved to the env file while a refused %s add ran", async (_label, input, addedKey) => {
    let envVars = [
      { key: "DISCORD_BOT_TOKEN", value: "old-discord-token" },
      { key: "OPENAI_API_KEY", value: "sk-kept" },
    ];
    const readEnvFile = vi.fn(() => envVars.map((entry) => ({ ...entry })));
    const writeEnvFile = vi.fn((next) => {
      envVars = next.map((entry) => ({ ...entry }));
    });
    const cli = vi.fn(async (command) => {
      if (!String(command).startsWith("channels add")) return { ok: true, stdout: "", stderr: "" };
      expect(envVars.map((entry) => entry.key)).toContain(addedKey);
      // Saved from another page while the add is still running.
      envVars = [
        ...envVars.filter((entry) => entry.key !== "DISCORD_BOT_TOKEN"),
        { key: "DISCORD_BOT_TOKEN", value: "new-discord-token" },
        { key: "ANTHROPIC_API_KEY", value: "sk-added-meanwhile" },
      ];
      return { ok: false, stdout: "", stderr: "OpenClaw refused the add." };
    });
    const { service } = buildService({ restartGateway: vi.fn(), clawCmd: cli, readEnvFile, writeEnvFile });
    const error = await service.createChannelAccount(input).catch((caught) => caught);

    expect(error.rollback).toBe("restored");
    expect(envVars).toEqual([
      { key: "DISCORD_BOT_TOKEN", value: "new-discord-token" },
      { key: "OPENAI_API_KEY", value: "sk-kept" },
      { key: "ANTHROPIC_API_KEY", value: "sk-added-meanwhile" },
    ]);
  });

  it("refuses a channel edit or delete while an add can still be undone, and allows them once it ends", async () => {
    let releaseAdd;
    const cli = vi.fn(async (command) => {
      if (!String(command).startsWith("channels add")) return { ok: true, stdout: "", stderr: "" };
      await new Promise((resolve) => {
        releaseAdd = resolve;
      });
      return { ok: false, stdout: "", stderr: "OpenClaw refused the add." };
    });
    const { service } = buildService({ restartGateway: vi.fn(), clawCmd: cli });
    const pendingAdd = service.createChannelAccount(kTelegramInput).catch((caught) => caught);
    await vi.waitFor(() => expect(releaseAdd).toBeTypeOf("function"));

    const edit = { provider: "discord", accountId: "default", name: "Discord", agentId: "main" };
    expect(() => service.updateChannelAccount(edit)).toThrow("A channel is being added. Try again when it finishes.");
    await expect(service.deleteChannelAccount({ provider: "discord", accountId: "default" })).rejects.toMatchObject({
      code: "CHANNEL_CREATE_IN_PROGRESS",
    });

    releaseAdd();
    await pendingAdd;
    const afterwards = await Promise.resolve()
      .then(() => service.updateChannelAccount(edit))
      .catch((caught) => caught);
    expect(afterwards?.code).not.toBe("CHANNEL_CREATE_IN_PROGRESS");
  });
});

describe("server/restart-step-event", () => {
  it("shapes a cold-start step like the restart stream does", () => {
    expect(
      toRestartStepEvent(
        { step: "stopping", status: "running", detail: { phase: "asking", graceSeconds: 180 } },
        { at: 1700 },
      ),
    ).toEqual({
      name: "stopping",
      label: "Stopping gateway",
      status: "running",
      at: 1700,
      detail: { phase: "asking", graceSeconds: 180 },
    });
    expect(toRestartStepEvent({ step: "waiting_ready", status: "running", budgetMs: 300000 }, { at: 5 })).toEqual({
      name: "waiting_ready",
      label: kRestartStepLabels.waiting_ready,
      status: "running",
      at: 5,
      budgetMs: 300000,
    });
  });

  it("drops everything but the known detail keys, free text and unknown step names", () => {
    const event = toRestartStepEvent({
      step: "stopping",
      status: "bogus",
      detail: {
        phase: "terminating",
        reason: "closed_not_exited",
        stderrTail: ["Bearer synthetic-token"],
        line: "gateway said something",
        owner: "ops\u0007 lane " + "x".repeat(200),
      },
    });
    expect(event.status).toBe("running");
    expect(Object.keys(event.detail).sort()).toEqual(["owner", "phase", "reason"]);
    expect(event.detail.owner.length).toBe(80);
    expect(event.detail.owner).not.toMatch(/[\u0000-\u001f]/);
    expect(toRestartStepEvent({ step: "stopping", status: "running", detail: "free text" }).detail).toBeUndefined();
    expect(toRestartStepEvent({ step: "Not A Step", status: "running" })).toBeNull();
    expect(toRestartStepEvent()).toBeNull();
  });
});
