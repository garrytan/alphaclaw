const fs = require("fs");
const path = require("path");
const { createAfterGatewayReady } = require("../../lib/server/after-gateway-ready");

describe("server/after-gateway-ready", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("holds background scans until the gateway first answers ready, then runs each once and later ones at once", () => {
    const gate = createAfterGatewayReady();
    const first = vi.fn();
    const second = vi.fn();
    const later = vi.fn();
    gate.run(first);
    gate.run(second);
    vi.advanceTimersByTime(9 * 60_000);
    expect(first).not.toHaveBeenCalled();
    expect(gate.isOpen()).toBe(false);

    gate.onGatewayReady();
    gate.onGatewayReady();
    vi.advanceTimersByTime(60 * 60_000);
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(1);
    expect(gate.isOpen()).toBe(true);
    gate.run(later);
    expect(later).toHaveBeenCalledTimes(1);
  });

  it("runs them after ten minutes when the gateway never gets ready", () => {
    const gate = createAfterGatewayReady();
    const task = vi.fn();
    gate.run(task);
    vi.advanceTimersByTime(10 * 60_000);
    expect(task).toHaveBeenCalledTimes(1);
  });

  it("a stop drops what waits, and one failing scan does not stop the next", async () => {
    const stopped = createAfterGatewayReady();
    const dropped = vi.fn();
    stopped.run(dropped);
    stopped.stop();
    stopped.onGatewayReady();
    vi.advanceTimersByTime(60 * 60_000);
    expect(dropped).not.toHaveBeenCalled();

    const logger = { warn: vi.fn() };
    const gate = createAfterGatewayReady({ logger });
    const next = vi.fn();
    gate.run(() => {
      throw new Error("sync boom");
    });
    gate.run(async () => {
      throw new Error("async boom");
    });
    gate.run(next);
    gate.onGatewayReady();
    await vi.advanceTimersByTimeAsync(0);
    expect(next).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledTimes(2);
  });

  it("the server starts the push checks and the Doctor workspace scan behind it", () => {
    const server = fs.readFileSync(path.resolve(__dirname, "../../lib/server.js"), "utf8");
    const routes = fs.readFileSync(path.resolve(__dirname, "../../lib/server/init/register-server-routes.js"), "utf8");
    expect(server).toContain("afterGatewayReady.run(() => gitPushChecks.start());");
    expect(server).toContain("afterGatewayReady.onGatewayReady();");
    expect(server).toContain("isBackgroundScanHeld: () => !afterGatewayReady.isOpen(),");
    expect(routes).toContain("afterGatewayReady.run(() => doctorService?.refreshWorkspaceSnapshot?.());");
  });
});
