const fs = require("fs");
const path = require("path");
const { createDisposableRegistry } = require("../../lib/server/init/disposable-registry");

describe("server/init/disposable-registry", () => {
  it("disposes services LIFO before databases LIFO and awaits async stops", async () => {
    const order = [];
    const registry = createDisposableRegistry({ logger: { error: vi.fn() } });

    registry.registerDisposable("dbA", () => order.push("dbA"), { phase: "database" });
    registry.registerDisposable("svc1", () => order.push("svc1"));
    registry.registerDisposable("dbB", () => order.push("dbB"), { phase: "database" });
    registry.registerDisposable("svc2", async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      order.push("svc2");
    });
    registry.registerDisposable("svc3", () => order.push("svc3"));

    expect(registry.listDisposables()).toEqual({
      services: ["svc1", "svc2", "svc3"],
      databases: ["dbA", "dbB"],
    });

    const errors = await registry.disposeAll();
    expect(errors).toEqual([]);
    expect(order).toEqual(["svc3", "svc2", "svc1", "dbB", "dbA"]);
  });

  it("isolates per-item sync and async errors so remaining disposables and DBs still close", async () => {
    const order = [];
    const logger = { error: vi.fn() };
    const registry = createDisposableRegistry({ logger });

    registry.registerDisposable("authDb", () => order.push("authDb"), { phase: "database" });
    registry.registerDisposable("watchdogDb", () => {
      throw new Error("db close boom");
    }, { phase: "database" });
    registry.registerDisposable("svcOk", () => order.push("svcOk"));
    registry.registerDisposable("svcAsyncFail", async () => {
      throw new Error("async stop failed");
    });
    registry.registerDisposable("svcSyncFail", () => {
      throw new Error("sync stop failed");
    });

    const errors = await registry.disposeAll();
    expect(order).toEqual(["svcOk", "authDb"]);
    expect(errors.map((e) => e.name)).toEqual(["svcSyncFail", "svcAsyncFail", "watchdogDb"]);
    expect(logger.error).toHaveBeenCalledTimes(3);
  });

  it("bounds hanging disposables with a timeout so downstream services and WAL DBs still close", async () => {
    const order = [];
    const logger = { error: vi.fn() };
    const registry = createDisposableRegistry({ logger, defaultTimeoutMs: 40 });

    registry.registerDisposable("authDb", () => order.push("authDb"), { phase: "database" });
    registry.registerDisposable("svcBefore", () => order.push("svcBefore"));
    registry.registerDisposable("hangingSvc", () => new Promise(() => {}));

    const errors = await registry.disposeAll();
    expect(order).toEqual(["svcBefore", "authDb"]);
    expect(errors).toHaveLength(1);
    expect(errors[0].name).toBe("hangingSvc");
    expect(String(errors[0].error?.message || "")).toContain("timed out");
    expect(logger.error).toHaveBeenCalledTimes(1);
  });

  it("keeps the event loop alive for bounded disposal timeouts so DB closers run even with no other ref'd handles", () => {
    const { execFileSync } = require("child_process");
    const regPath = path.join(__dirname, "..", "..", "lib", "server", "init", "disposable-registry.js");
    const script = `
      const { createDisposableRegistry } = require(${JSON.stringify(regPath)});
      const reg = createDisposableRegistry({ logger: { error: () => {} }, defaultTimeoutMs: 60 });
      let dbClosed = false;
      reg.registerDisposable("authDb", () => { dbClosed = true; }, { phase: "database" });
      reg.registerDisposable("stuckSvc", () => new Promise(() => {}));
      const outer = setTimeout(() => {}, 5000);
      outer.unref();
      reg.disposeAll().then(() => {
        console.log("DB_CLOSED=" + dbClosed);
      });
    `;
    const out = execFileSync(process.execPath, ["-e", script], { encoding: "utf8", timeout: 5000 });
    expect(out.trim()).toBe("DB_CLOSED=true");
  });

  it("is idempotent across repeated disposeAll calls", async () => {
    const stop = vi.fn();
    const registry = createDisposableRegistry({ logger: { error: vi.fn() } });
    registry.registerDisposable("svc", stop);

    await registry.disposeAll();
    await registry.disposeAll();
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it("wires every background service, env watcher, awaited tailnet stop, and WAL DB in lib/server.js", () => {
    const source = fs.readFileSync(
      path.join(__dirname, "..", "..", "lib", "server.js"),
      "utf8",
    );
    expect(source).toContain("disposeServices: () => disposeAll()");
    expect(source).not.toContain("void relayTailnet?.stop()");

    for (const name of [
      "envWatcher",
      "chatWsService",
      "authDb",
      "webhooksDb",
      "watchdogDb",
      "usageDb",
      "doctorDb",
      "chatRunsDb",
      "cronStoreDb",
      "agentAdminDb",
      "upgradeNotifier",
      "alphaclawVersionTimers",
      "watchdogOverseer",
      "retirementNoticeTimer",
      "claudeCodeLocalService",
      "relayRemote",
      "relayService",
      "guestWrites",
      "relayTailnet",
      "toolInventory",
      "doctorService",
      "gatewayDowntimeNote",
      "agentrunReporter",
      "openclawPackageWatch",
      "topicDiscovery",
      "gitSyncHealth",
      "gitPushChecks",
      "fixProbes",
      "telegramJoinWatch",
    ]) {
      expect(source, `missing registerDisposable(${name})`).toContain(
        `registerDisposable("${name}"`,
      );
    }

    for (const closer of [
      "closeAuthDb()",
      "closeWebhooksDb()",
      "closeWatchdogDb()",
      "closeUsageDb()",
      "closeDoctorDb()",
      "closeAgentAdminDb()",
      "stopEnvWatcher()",
    ]) {
      expect(source, `missing ${closer} in lib/server.js`).toContain(closer);
    }
  });
});
