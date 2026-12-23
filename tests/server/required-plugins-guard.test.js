// The required-plugins hold (lib/server/required-plugins-guard.js): every
// launch is gated, a gateway that came up without a required plugin is held
// and stopped, webhooks pass only while the serving gateway is verified, and
// only a probe boot that loads every required plugin lets the gateway back.
const fs = require("fs");
const os = require("os");
const path = require("path");
const { parseRequiredPlugins } = require("../../lib/server/required-plugins");
const { createRequiredPluginsGuard, buildRequiredPluginsCards } = require("../../lib/server/required-plugins-guard");

const roots = [];
const tmp = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "required-guard-"));
  roots.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of roots.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});
const flush = async () => {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
};

const kLoaded = "http server listening (2 plugins: guard-a, telegram; 1.2s)";
const kWithout = "http server listening (1 plugin: telegram; 1.2s)";

// A guard with a hand-driven clock and timer, a config that can be edited, and
// recorders for every side effect.
const setup = ({ raw = "guard-a", cfg = {}, holdFilePath, probe, pluginsList, serving = true, ...rest } = {}) => {
  const world = {
    nowMs: Date.parse("2026-11-29T12:00:00Z"),
    cfg,
    generation: 1,
    timer: null,
    stops: [],
    relaunches: [],
    notices: [],
    probes: 0,
    probe: probe || (async () => ({ ok: true, line: kLoaded })),
    pluginsList: pluginsList || (async () => ({ plugins: [{ id: "guard-a", runtime: { state: "active" } }] })),
    serving,
  };
  const guard = createRequiredPluginsGuard({
    list: parseRequiredPlugins(raw),
    readConfig: () => world.cfg,
    baseDir: tmp(),
    holdFilePath,
    readOpenclawVersion: () => "2026.11.10",
    requestGateway: async (method) => {
      expect(method).toBe("plugins.list");
      return world.pluginsList();
    },
    isGatewayServing: async () => world.serving,
    getGatewayGeneration: () => world.generation,
    stopGatewayForHold: async (payload) => {
      world.stops.push(payload);
      if (!world.stopFails) world.serving = false;
    },
    runProbe: async () => {
      world.probes += 1;
      return world.probe();
    },
    relaunch: async (payload) => {
      world.relaunches.push(payload);
      if (world.relaunchError) throw world.relaunchError;
      world.serving = true;
    },
    notify: (message, meta) => world.notices.push({ message, meta }),
    now: () => world.nowMs,
    setTimer: (fn, ms) => {
      world.timer = { fn, at: world.nowMs + ms };
      return world.timer;
    },
    clearTimer: () => {
      world.timer = null;
    },
    logger: { log: () => {}, warn: () => {} },
    ...rest,
  });
  // Advance the clock, firing the guard's one timer when it falls due.
  world.advance = async (ms) => {
    const end = world.nowMs + ms;
    while (world.timer && world.timer.at <= end) {
      const { fn, at } = world.timer;
      world.nowMs = at;
      world.timer = null;
      await fn();
      await flush();
    }
    world.nowMs = end;
    await flush();
  };
  return { guard, world };
};

const hookStatus = (guard) => {
  let status = 0;
  let body = null;
  const headers = {};
  let passed = false;
  guard.hookGate(
    {},
    {
      set: (name, value) => {
        headers[name] = value;
      },
      status(code) {
        status = code;
        return this;
      },
      json(value) {
        body = value;
        return this;
      },
    },
    () => {
      passed = true;
    },
  );
  return { passed, status, body, headers };
};

describe("unconfigured", () => {
  it("changes nothing: launches pass, webhooks pass, no timer", () => {
    const { guard, world } = setup({ raw: "" });
    guard.start();
    expect(guard.configured).toBe(false);
    expect(guard.launchGate()).toBeNull();
    expect(hookStatus(guard).passed).toBe(true);
    expect(world.timer).toBeNull();
    expect(guard.getStatus().state).toBe("off");
  });
});

describe("before launch", () => {
  it("refuses a launch when OpenClaw would certainly skip the plugin, and every later launch while held", async () => {
    const { guard, world } = setup({ cfg: { plugins: { deny: ["guard-a"] } } });
    expect(guard.launchGate()).toMatchObject({ code: "required_plugins_hold", ids: ["guard-a"] });
    world.cfg = {};
    expect(guard.launchGate()).toMatchObject({ code: "required_plugins_hold" });
    expect(guard.isHeld()).toBe(true);
    await flush();
    expect(world.notices).toHaveLength(1);
    expect(world.notices[0].message).toContain("Gateway held");
  });
  it("a restart's check before its stop refuses the restart but holds nothing, so the serving gateway stays usable", async () => {
    const { guard, world } = setup({ cfg: { plugins: { deny: ["guard-a"] } } });
    guard.onListening({ generation: 1, line: kLoaded });
    expect(guard.launchGate({ beforeStop: true })).toMatchObject({ code: "required_plugins_hold", ids: ["guard-a"], held: false });
    expect(guard.launchGate({ beforeStop: true })).toMatchObject({ held: false });
    await flush();
    expect(guard.isHeld()).toBe(false);
    expect(world.notices).toHaveLength(1);
    expect(world.notices[0].message).toContain("restart refused");
    expect(world.notices[0].message).toContain("keeps serving");
    expect(world.stops).toHaveLength(0);
    expect(hookStatus(guard).passed).toBe(true);
    world.cfg = {};
    expect(guard.launchGate({ beforeStop: true })).toBeNull();
    world.cfg = { plugins: { deny: ["guard-a"] } };
    expect(guard.launchGate()).toMatchObject({ code: "required_plugins_hold" });
    expect(guard.isHeld()).toBe(true);
  });
  it("an unknown answer lets the launch go on to the post-boot check", () => {
    const { guard } = setup({ cfg: { plugins: { entries: {} } } });
    expect(guard.launchGate()).toBeNull();
    expect(guard.getStatus().state).toBe("pending");
  });
});

describe("after start: the listening line", () => {
  it("every plugin loaded verifies this generation and opens webhooks", () => {
    const { guard } = setup();
    expect(hookStatus(guard)).toMatchObject({ passed: false, status: 503, headers: { "Retry-After": "60" }, body: { code: "required_plugin_unverified" } });
    guard.onListening({ generation: 1, line: kLoaded });
    expect(guard.getStatus().state).toBe("verified");
    expect(hookStatus(guard).passed).toBe(true);
  });
  it("a required plugin absent from the loaded list holds and stops the gateway at once", async () => {
    const { guard, world } = setup();
    guard.onListening({ generation: 1, line: kWithout });
    await flush();
    expect(guard.isHeld()).toBe(true);
    expect(world.stops).toEqual([{ ids: ["guard-a"], message: expect.stringContaining("guard-a (not_loaded)") }]);
    expect(hookStatus(guard)).toMatchObject({ status: 503, body: { detail: expect.stringContaining("held") } });
    expect(guard.launchGate()).toMatchObject({ code: "required_plugins_hold" });
  });
  it("a new generation is not verified by the old one's line", () => {
    const { guard, world } = setup();
    guard.onListening({ generation: 1, line: kLoaded });
    world.generation = 2;
    expect(guard.getStatus().state).toBe("pending");
    expect(hookStatus(guard).status).toBe(503);
  });
  it("a line without the plugin list asks plugins.list, whose first answer decides", async () => {
    const { guard, world } = setup({ pluginsList: async () => ({ plugins: [] }) });
    guard.start();
    guard.onListening({ generation: 1, line: "http server listening on 127.0.0.1" });
    await world.advance(1000);
    expect(guard.isHeld()).toBe(true);
    expect(world.stops).toHaveLength(1);
  });
});

describe("while running: plugins.list every minute", () => {
  it("must say missing twice, 30 s apart, before the hold", async () => {
    const { guard, world } = setup();
    guard.onListening({ generation: 1, line: kLoaded });
    world.pluginsList = async () => ({ plugins: [{ id: "guard-a", runtime: { state: "unloaded" } }] });
    await guard.checkRunning();
    expect(guard.isHeld()).toBe(false);
    world.nowMs += 10 * 1000;
    await guard.checkRunning();
    expect(guard.isHeld()).toBe(false);
    world.nowMs += 25 * 1000;
    await guard.checkRunning();
    expect(guard.isHeld()).toBe(true);
    expect(world.stops).toHaveLength(1);
    expect(guard.getStatus().hold).toMatchObject({ source: "while_running", missing: [{ id: "guard-a", state: "unloaded" }] });
  });
  it("a recovered answer in between drops the first sighting", async () => {
    const { guard, world } = setup();
    guard.onListening({ generation: 1, line: kLoaded });
    const missing = async () => ({ plugins: [] });
    world.pluginsList = missing;
    await guard.checkRunning();
    world.pluginsList = async () => ({ plugins: [{ id: "guard-a", runtime: { state: "active" } }] });
    world.nowMs += 31 * 1000;
    await guard.checkRunning();
    world.pluginsList = missing;
    world.nowMs += 31 * 1000;
    await guard.checkRunning();
    expect(guard.isHeld()).toBe(false);
  });
  it("an error is unverified, never missing: webhooks stay open for 5 minutes after a verification, then close with one notice", async () => {
    const { guard, world } = setup();
    guard.onListening({ generation: 1, line: kLoaded });
    world.pluginsList = async () => {
      throw new Error("timeout");
    };
    await guard.checkRunning();
    expect(guard.isHeld()).toBe(false);
    expect(hookStatus(guard).passed).toBe(true);
    world.nowMs += 5 * 60 * 1000;
    await guard.checkRunning();
    expect(guard.getStatus().state).toBe("unverified");
    expect(hookStatus(guard).status).toBe(503);
    await guard.checkRunning();
    expect(world.notices.filter((n) => n.message.includes("cannot confirm"))).toHaveLength(1);
    expect(world.stops).toEqual([]);
    world.pluginsList = async () => ({ plugins: [{ id: "guard-a", runtime: { state: "active" } }] });
    await guard.checkRunning();
    expect(hookStatus(guard).passed).toBe(true);
  });
  it("skips while the gateway is not serving", async () => {
    const { guard, world } = setup({ serving: false, pluginsList: async () => ({ plugins: [] }) });
    world.nowMs += 60 * 1000;
    await guard.checkRunning();
    world.nowMs += 60 * 1000;
    await guard.checkRunning();
    expect(guard.isHeld()).toBe(false);
  });
});

describe("leaving a hold", () => {
  const held = (options = {}) => {
    const ctx = setup(options);
    ctx.guard.onListening({ generation: 1, line: kWithout });
    return ctx;
  };

  it("Retry runs the static check, then a probe boot; only a probe that loads every plugin clears and relaunches", async () => {
    const { guard, world } = held({ probe: async () => ({ ok: true, line: kWithout }) });
    await flush();
    const refused = await guard.retry();
    expect(refused).toMatchObject({ ok: false, reason: "probe_missing", inputsUnchanged: true });
    expect(guard.isHeld()).toBe(true);
    expect(world.relaunches).toEqual([]);
    world.probe = async () => ({ ok: true, line: kLoaded });
    expect(await guard.retry()).toMatchObject({ ok: true });
    expect(guard.isHeld()).toBe(false);
    expect(world.probes).toBe(2);
    expect(world.relaunches).toEqual([{ reason: "person_retry" }]);
    expect(world.notices.some((n) => n.message.includes("load again"))).toBe(true);
  });

  it("a probe that never logs its listening line keeps the hold and says why", async () => {
    const { guard, world } = held({ probe: async () => ({ ok: false, reason: "timeout", detail: "stderr tail" }) });
    await flush();
    expect(await guard.retry()).toMatchObject({ ok: false, reason: "probe_timeout", detail: "stderr tail" });
    expect(world.relaunches).toEqual([]);
  });

  it("a certain miss before the probe never boots one", async () => {
    const { guard, world } = held();
    await flush();
    world.cfg = { plugins: { enabled: false } };
    expect(await guard.retry()).toMatchObject({ ok: false, reason: "before_launch" });
    expect(world.probes).toBe(0);
  });

  it("retries by itself at 30 minutes, then 2 hours later, then only on a change", async () => {
    const { guard, world } = held({ probe: async () => ({ ok: true, line: kWithout }) });
    guard.start();
    await world.advance(29 * 60 * 1000);
    expect(world.probes).toBe(0);
    await world.advance(2 * 60 * 1000);
    expect(world.probes).toBe(1);
    await world.advance(119 * 60 * 1000);
    expect(world.probes).toBe(1);
    await world.advance(2 * 60 * 1000);
    expect(world.probes).toBe(2);
    await world.advance(10 * 60 * 60 * 1000);
    expect(world.probes).toBe(2);
    expect(guard.getStatus().hold.nextAutoRetryAt).toBeNull();
  });

  it("a change to the plugin's inputs retries within a minute, at most once every 5 minutes", async () => {
    const { guard, world } = held({ probe: async () => ({ ok: true, line: kWithout }) });
    guard.start();
    await flush();
    world.cfg = { plugins: { entries: { "guard-a": { enabled: true } } } };
    expect(guard.getStatus().hold.inputsChanged).toBe(true);
    await world.advance(61 * 1000);
    expect(world.probes).toBe(1);
    world.cfg = { plugins: { entries: { "guard-a": { enabled: true, config: { v: 2 } } } } };
    await world.advance(2 * 60 * 1000);
    expect(world.probes).toBe(1);
    await world.advance(4 * 60 * 1000);
    expect(world.probes).toBe(2);
  });

  it("a Retry during the hold's own stop waits for the stop before it boots a probe", async () => {
    let finishStop;
    const order = [];
    const { guard, world } = setup({
      stopGatewayForHold: () => new Promise((resolve) => (finishStop = () => { order.push("stopped"); resolve(); })),
      probe: async () => {
        order.push("probe");
        return { ok: true, line: kLoaded };
      },
    });
    guard.onListening({ generation: 1, line: kWithout });
    const retry = guard.retry();
    await flush();
    expect(world.probes).toBe(0);
    finishStop();
    expect(await retry).toMatchObject({ ok: true });
    expect(order).toEqual(["stopped", "probe"]);
  });

  it("two retries at once share one probe", async () => {
    let release;
    const { guard, world } = held({ probe: () => new Promise((resolve) => (release = resolve)) });
    await flush();
    const first = guard.retry();
    const second = guard.retry();
    await flush();
    expect(guard.getStatus().attemptInFlight).toBe(true);
    release({ ok: true, line: kLoaded });
    expect(await first).toMatchObject({ ok: true });
    expect(await second).toMatchObject({ ok: true });
    expect(world.probes).toBe(1);
    expect(world.relaunches).toHaveLength(1);
  });
});

describe("Retry, Run without it and the relaunch never race into a false state", () => {
  const held = (options = {}) => {
    const ctx = setup(options);
    ctx.guard.onListening({ generation: 1, line: kWithout });
    return ctx;
  };
  it("Run without it is refused while a retry is checking, and a retry an override overtook leaves no hold", async () => {
    let release;
    const { guard, world } = held({ probe: () => new Promise((resolve) => { release = resolve; }) });
    await flush();
    const retrying = guard.retry();
    await flush();
    expect(await guard.override()).toMatchObject({ ok: false, reason: "attempt_in_flight" });
    expect(guard.isHeld()).toBe(true);
    release({ ok: true, line: kWithout });
    expect(await retrying).toMatchObject({ ok: false, reason: "probe_missing" });
    expect(guard.getStatus().hold).toMatchObject({ source: "after_start", since: expect.any(String) });
  });
  it("Retry reports a relaunch that fails, and tells the owner the gateway is starting only after it started", async () => {
    const { guard, world } = held();
    await flush();
    world.relaunchError = new Error("port_held");
    const result = await guard.retry();
    expect(result).toMatchObject({ ok: false, reason: "relaunch_failed", message: expect.stringContaining("port_held") });
    await flush();
    expect(world.notices.some((n) => n.message.includes("🟢"))).toBe(false);
    world.relaunchError = null;
  });
  it("a Run without it whose relaunch fails is dropped and the hold comes back", async () => {
    const { guard, world } = held();
    await flush();
    world.relaunchError = new Error("box_lock");
    expect(await guard.override()).toMatchObject({ ok: false, reason: "relaunch_failed" });
    expect(guard.isHeld()).toBe(true);
    expect(guard.getStatus().override).toBeNull();
    expect(guard.launchGate()).toMatchObject({ code: "required_plugins_hold" });
  });
});

describe("a hold never claims a stopped gateway that still serves", () => {
  it("a failed stop is reported once, retried every minute, and cleared once the gateway is down", async () => {
    const { guard, world } = setup();
    world.stopFails = true;
    guard.start();
    guard.onListening({ generation: 1, line: kWithout });
    await flush();
    await flush();
    expect(guard.getStatus().hold.stopFailed).toBe(true);
    const failedNotices = () => world.notices.filter((n) => n.message.includes("could not stop")).length;
    expect(failedNotices()).toBe(1);
    await world.advance(61 * 1000);
    expect(world.stops.length).toBe(2);
    expect(failedNotices()).toBe(1);
    world.stopFails = false;
    await world.advance(61 * 1000);
    expect(guard.getStatus().hold.stopFailed).toBe(false);
    expect(world.serving).toBe(false);
    guard.stop();
  });
  it("a saved hold that finds a gateway serving after an AlphaClaw restart stops it", async () => {
    const holdFilePath = path.join(tmp(), "required-plugins-hold.json");
    const first = setup({ holdFilePath });
    first.guard.onListening({ generation: 1, line: kWithout });
    await flush();
    const second = setup({ holdFilePath, serving: true });
    second.guard.start();
    await second.world.advance(6 * 1000);
    expect(second.world.stops).toHaveLength(1);
    expect(second.world.serving).toBe(false);
    second.guard.stop();
  });
});

describe("Run without it", () => {
  it("lets exactly the next launch through, then the check applies again", async () => {
    const { guard, world } = setup({ cfg: { plugins: { deny: ["guard-a"] } } });
    expect(guard.launchGate()).not.toBeNull();
    expect(await guard.override()).toEqual({ ok: true });
    expect(world.relaunches).toEqual([{ reason: "override" }]);
    expect(guard.isHeld()).toBe(false);
    expect(guard.launchGate()).toBeNull();
    guard.onListening({ generation: 1, line: kWithout });
    expect(guard.isHeld()).toBe(false);
    expect(guard.getStatus().state).toBe("overridden");
    expect(hookStatus(guard).passed).toBe(true);
    expect(world.notices.some((n) => n.message.includes("WITHOUT"))).toBe(true);
    expect(guard.launchGate()).toMatchObject({ code: "required_plugins_hold" });
  });
});

describe("the saved hold", () => {
  it("survives an AlphaClaw restart: the next process refuses the launch before anything starts", async () => {
    const holdFilePath = path.join(tmp(), "required-plugins-hold.json");
    const first = setup({ holdFilePath });
    first.guard.onListening({ generation: 1, line: kWithout });
    await flush();
    expect((fs.statSync(holdFilePath).mode & 0o777).toString(8)).toBe("600");
    const second = setup({ holdFilePath });
    second.guard.start();
    expect(second.guard.isHeld()).toBe(true);
    expect(second.guard.launchGate()).toMatchObject({ code: "required_plugins_hold", ids: ["guard-a"] });
    second.guard.stop();
  });
  it("is ignored when another list wrote it, when it is not 0600, or when another user owns it", async () => {
    const holdFilePath = path.join(tmp(), "required-plugins-hold.json");
    const first = setup({ holdFilePath });
    first.guard.onListening({ generation: 1, line: kWithout });
    await flush();
    const otherList = setup({ holdFilePath, raw: "guard-b" });
    otherList.guard.start();
    expect(otherList.guard.isHeld()).toBe(false);
    otherList.guard.stop();
    const otherUser = setup({ holdFilePath, getUid: () => 4242 });
    otherUser.guard.start();
    expect(otherUser.guard.isHeld()).toBe(false);
    otherUser.guard.stop();
    fs.chmodSync(holdFilePath, 0o644);
    const loose = setup({ holdFilePath });
    loose.guard.start();
    expect(loose.guard.isHeld()).toBe(false);
    loose.guard.stop();
  });
  it("keeps only typed reasons: a plugin's own error text never reaches the file, notices or status", async () => {
    const holdFilePath = path.join(tmp(), "required-plugins-hold.json");
    const leaky = { plugins: [{ id: "guard-a", runtime: { state: "service-failed", error: "token=sk-live-SECRET" } }] };
    const { guard, world } = setup({ holdFilePath, pluginsList: async () => leaky });
    guard.onListening({ generation: 1, line: "[gateway] http server listening on 127.0.0.1" });
    await guard.checkRunning();
    await flush();
    expect(guard.isHeld()).toBe(true);
    expect(fs.readFileSync(holdFilePath, "utf8")).not.toContain("SECRET");
    expect(JSON.stringify(guard.getStatus())).not.toContain("SECRET");
    expect(JSON.stringify(world.notices)).not.toContain("SECRET");
    const saved = JSON.parse(fs.readFileSync(holdFilePath, "utf8"));
    saved.missing[0].error = "token=sk-live-OLDSECRET";
    saved.message = "token=sk-live-OLDSECRET";
    fs.writeFileSync(holdFilePath, JSON.stringify(saved), { mode: 0o600 });
    const next = setup({ holdFilePath });
    next.guard.start();
    expect(JSON.stringify(next.guard.getStatus())).not.toContain("OLDSECRET");
    next.guard.stop();
  });
  it("is removed when the hold clears", async () => {
    const holdFilePath = path.join(tmp(), "required-plugins-hold.json");
    const { guard } = setup({ holdFilePath });
    guard.onListening({ generation: 1, line: kWithout });
    await flush();
    await guard.retry();
    expect(fs.existsSync(holdFilePath)).toBe(false);
  });
});

describe("what agents and the Doctor see", () => {
  it("the refusal names the plugin, the fix, and tells the agent not to retry", async () => {
    const { guard } = setup();
    expect(guard.describeHoldRefusal()).toBeNull();
    guard.onListening({ generation: 1, line: kWithout });
    await flush();
    expect(guard.describeHoldRefusal()).toMatchObject({
      ok: false,
      code: "required_plugins_hold",
      ids: ["guard-a"],
      sideEffects: "none",
      doc: "docs/designs/required-plugins.md#hold",
      recovery: expect.stringContaining("Ask a human"),
    });
  });
  it("Doctor cards: P1 while held, P2 while unverified, none otherwise", () => {
    expect(buildRequiredPluginsCards({ configured: false })).toEqual([]);
    expect(buildRequiredPluginsCards({ configured: true, state: "verified" })).toEqual([]);
    const [held] = buildRequiredPluginsCards({ configured: true, state: "held", hold: { message: "m", since: "t", source: "after_start" } });
    expect(held).toMatchObject({ sourceKey: "det:required-plugins-held", priority: "P1" });
    expect(held.fixPrompt).toContain("Never remove a plugin from the required list");
    const [unverified] = buildRequiredPluginsCards({ configured: true, state: "unverified", unverifiedSince: "t" });
    expect(unverified).toMatchObject({ sourceKey: "det:required-plugins-unverified", priority: "P2" });
  });
});

describe("hardening: the hold and the webhook gate under repeated failures and races", () => {
  const active = async () => ({ plugins: [{ id: "guard-a", runtime: { state: "active" } }] });
  const serviceFailed = async () => ({ plugins: [{ id: "guard-a", runtime: { state: "service-failed" } }] });
  const failing = async () => {
    throw new Error("timeout");
  };

  it("closes webhooks again in a second unverified episode after a relaunch, and tells the owner again", async () => {
    const { guard, world } = setup({ pluginsList: failing });
    guard.onListening({ generation: 1, line: kLoaded });
    for (let i = 0; i < 7; i += 1) {
      world.nowMs += 60 * 1000;
      await guard.checkRunning();
    }
    expect(guard.getStatus().state).toBe("unverified");
    expect(hookStatus(guard).status).toBe(503);
    world.generation = 2;
    guard.onListening({ generation: 2, line: kLoaded });
    expect(hookStatus(guard).passed).toBe(true);
    for (let i = 0; i < 30; i += 1) {
      world.nowMs += 60 * 1000;
      await guard.checkRunning();
    }
    expect(guard.getStatus().state).toBe("unverified");
    expect(hookStatus(guard).status).toBe(503);
    expect(world.notices.filter((n) => n.message.includes("cannot confirm"))).toHaveLength(2);
  });

  it("a plugin whose service failed is not let back by a probe's listening line alone: the relaunch is confirmed by plugins.list, and a repeat failure keeps the hold's schedule", async () => {
    const { guard, world } = setup({ pluginsList: serviceFailed });
    guard.onListening({ generation: 1, line: kLoaded });
    await guard.checkRunning();
    world.nowMs += 31 * 1000;
    await guard.checkRunning();
    expect(guard.getStatus().hold).toMatchObject({ source: "while_running", missing: [{ id: "guard-a", state: "service-failed" }] });
    const first = guard.getStatus().hold;
    world.nowMs += 5 * 60 * 1000;
    expect(await guard.retry()).toMatchObject({ ok: true });
    expect(world.relaunches).toHaveLength(1);
    world.generation = 2;
    guard.onListening({ generation: 2, line: kLoaded });
    expect(guard.getStatus().state).not.toBe("verified");
    expect(hookStatus(guard).status).toBe(503);
    await world.advance(1000);
    expect(guard.isHeld()).toBe(true);
    expect(world.stops).toHaveLength(2);
    const again = guard.getStatus().hold;
    expect(again.since).toBe(first.since);
    expect(again.nextAutoRetryAt).toBe(first.nextAutoRetryAt);
    expect(world.notices.map((n) => n.message).filter((m) => /Gateway held|load again/.test(m))).toEqual([
      expect.stringContaining("Gateway held"),
      expect.stringContaining("load again"),
      expect.stringContaining("Gateway held"),
    ]);
  });

  it("every failed-service retry cycle tells the owner the gateway is starting, then that it is held, past a notifier that drops repeat ids", async () => {
    const { guard, world } = setup({ pluginsList: serviceFailed });
    const seen = new Set();
    const delivered = [];
    world.notices = { push: ({ message, meta }) => {
      if (seen.has(meta.id)) return;
      seen.add(meta.id);
      delivered.push(message);
    } };
    guard.onListening({ generation: 1, line: kLoaded });
    await guard.checkRunning();
    world.nowMs += 31 * 1000;
    await guard.checkRunning();
    for (const generation of [2, 3]) {
      world.nowMs += 5 * 60 * 1000;
      expect(await guard.retry()).toMatchObject({ ok: true });
      world.generation = generation;
      guard.onListening({ generation, line: kLoaded });
      await world.advance(1000);
      expect(guard.isHeld()).toBe(true);
    }
    expect(delivered.filter((m) => /Gateway held|load again/.test(m)).map((m) => (m.includes("load again") ? "starting" : "held"))).toEqual(["held", "starting", "held", "starting", "held"]);
  });

  it("Run without it after a failed-service hold whose relaunch failed is overridden at once, with no plugins.list confirmation", async () => {
    const { guard, world } = setup({ pluginsList: serviceFailed });
    guard.onListening({ generation: 1, line: kLoaded });
    await guard.checkRunning();
    world.nowMs += 31 * 1000;
    await guard.checkRunning();
    world.relaunchError = new Error("port_held");
    expect(await guard.retry()).toMatchObject({ ok: false, reason: "relaunch_failed" });
    world.relaunchError = null;
    expect(await guard.override()).toEqual({ ok: true });
    expect(guard.launchGate()).toBeNull();
    world.generation = 2;
    guard.onListening({ generation: 2, line: kLoaded });
    expect(guard.getStatus().state).toBe("overridden");
    expect(hookStatus(guard).passed).toBe(true);
  });

  it("a plugin whose service recovers is verified by plugins.list after the relaunch", async () => {
    const { guard, world } = setup({ pluginsList: serviceFailed });
    guard.onListening({ generation: 1, line: kLoaded });
    await guard.checkRunning();
    world.nowMs += 31 * 1000;
    await guard.checkRunning();
    expect(await guard.retry()).toMatchObject({ ok: true });
    world.pluginsList = active;
    world.generation = 2;
    guard.onListening({ generation: 2, line: kLoaded });
    await world.advance(1000);
    expect(guard.getStatus().state).toBe("verified");
    expect(hookStatus(guard).passed).toBe(true);
  });

  it("a plugins.list answer from a gateway that was replaced while it was asked never holds the new one", async () => {
    const { guard, world } = setup();
    guard.onListening({ generation: 1, line: kLoaded });
    world.pluginsList = async () => ({ plugins: [] });
    await guard.checkRunning();
    world.nowMs += 31 * 1000;
    let answer;
    world.pluginsList = () => new Promise((resolve) => { answer = resolve; });
    const asking = guard.checkRunning();
    await flush();
    world.generation = 2;
    guard.onListening({ generation: 2, line: kLoaded });
    answer({ plugins: [] });
    await asking;
    expect(guard.isHeld()).toBe(false);
    expect(world.stops).toEqual([]);
    expect(guard.getStatus().state).toBe("verified");
  });

  it("a retry whose probe is still booting when AlphaClaw shuts down never relaunches the gateway", async () => {
    let release;
    const { guard, world } = setup({ probe: () => new Promise((resolve) => { release = resolve; }) });
    guard.onListening({ generation: 1, line: kWithout });
    await flush();
    const retrying = guard.retry();
    await flush();
    guard.stop();
    release({ ok: true, line: kLoaded });
    expect(await retrying).toMatchObject({ ok: false });
    expect(world.relaunches).toEqual([]);
    expect(guard.isHeld()).toBe(true);
  });

  it("a restart the check refuses keeps Run without it: the serving gateway stays overridden", async () => {
    const { guard, world } = setup();
    expect(await guard.override()).toEqual({ ok: true });
    expect(guard.launchGate()).toBeNull();
    guard.onListening({ generation: 1, line: kWithout });
    world.cfg = { plugins: { deny: ["guard-a"] } };
    expect(guard.launchGate({ beforeStop: true })).toMatchObject({ code: "required_plugins_hold", held: false });
    expect(guard.getStatus()).toMatchObject({ state: "overridden", override: { ids: ["guard-a"] } });
    expect(hookStatus(guard).passed).toBe(true);
    world.pluginsList = async () => ({ plugins: [] });
    world.nowMs += 2 * 60 * 1000;
    await guard.checkRunning();
    expect(world.stops).toEqual([]);
  });

  it("a failed-service hold keeps its relaunch on probation after a failed retry rewrote its rows", async () => {
    const { guard, world } = setup({ pluginsList: serviceFailed, probe: async () => ({ ok: true, line: kWithout }) });
    guard.onListening({ generation: 1, line: kLoaded });
    await guard.checkRunning();
    world.nowMs += 31 * 1000;
    await guard.checkRunning();
    const first = guard.getStatus().hold;
    expect(await guard.retry()).toMatchObject({ ok: false, reason: "probe_missing" });
    expect(guard.getStatus().hold.missing.every((row) => row.state !== "service-failed")).toBe(true);
    world.probe = async () => ({ ok: true, line: kLoaded });
    expect(await guard.retry()).toMatchObject({ ok: true });
    world.generation = 2;
    guard.onListening({ generation: 2, line: kLoaded });
    expect(guard.getStatus().state).not.toBe("verified");
    expect(hookStatus(guard).status).toBe(503);
    await world.advance(1000);
    expect(guard.isHeld()).toBe(true);
    const again = guard.getStatus().hold;
    expect(again.since).toBe(first.since);
    expect(again.nextAutoRetryAt).toBe(first.nextAutoRetryAt);
  });

  it("a failed-service hold keeps its relaunch on probation after a retry the pre-launch check refused", async () => {
    const { guard, world } = setup({ pluginsList: serviceFailed });
    guard.onListening({ generation: 1, line: kLoaded });
    await guard.checkRunning();
    world.nowMs += 31 * 1000;
    await guard.checkRunning();
    const first = guard.getStatus().hold;
    world.cfg = { plugins: { deny: ["guard-a"] } };
    expect(await guard.retry()).toMatchObject({ ok: false, reason: "before_launch" });
    world.cfg = {};
    expect(await guard.retry()).toMatchObject({ ok: true });
    world.generation = 2;
    guard.onListening({ generation: 2, line: kLoaded });
    expect(guard.getStatus().state).not.toBe("verified");
    expect(hookStatus(guard).status).toBe(503);
    await world.advance(1000);
    expect(guard.isHeld()).toBe(true);
    const again = guard.getStatus().hold;
    expect(again.since).toBe(first.since);
    expect(again.nextAutoRetryAt).toBe(first.nextAutoRetryAt);
  });

  it("a saved failed-service hold keeps its relaunch on probation after an AlphaClaw restart", async () => {
    const holdFilePath = path.join(tmp(), "required-plugins-hold.json");
    const before = setup({ holdFilePath, pluginsList: serviceFailed, probe: async () => ({ ok: true, line: kWithout }) });
    before.guard.onListening({ generation: 1, line: kLoaded });
    await before.guard.checkRunning();
    before.world.nowMs += 31 * 1000;
    await before.guard.checkRunning();
    expect(await before.guard.retry()).toMatchObject({ ok: false, reason: "probe_missing" });
    const { guard, world } = setup({ holdFilePath, pluginsList: serviceFailed, serving: false });
    guard.start();
    expect(guard.isHeld()).toBe(true);
    expect(await guard.retry()).toMatchObject({ ok: true });
    guard.onListening({ generation: 1, line: kLoaded });
    expect(guard.getStatus().state).not.toBe("verified");
    expect(hookStatus(guard).status).toBe(503);
    await world.advance(1000);
    expect(guard.isHeld()).toBe(true);
  });

  it("an AlphaClaw restart before plugins.list confirms a failed-service relaunch keeps it on probation and on the same schedule", async () => {
    const holdFilePath = path.join(tmp(), "required-plugins-hold.json");
    const before = setup({ holdFilePath, pluginsList: serviceFailed });
    before.guard.onListening({ generation: 1, line: kLoaded });
    await before.guard.checkRunning();
    before.world.nowMs += 31 * 1000;
    await before.guard.checkRunning();
    const first = before.guard.getStatus().hold;
    expect(await before.guard.retry()).toMatchObject({ ok: true });
    expect(fs.existsSync(holdFilePath)).toBe(true);
    const { guard, world } = setup({ holdFilePath, pluginsList: serviceFailed, serving: false });
    guard.start();
    expect(guard.isHeld()).toBe(false);
    expect(guard.launchGate()).toBeNull();
    world.serving = true;
    guard.onListening({ generation: 1, line: kLoaded });
    expect(guard.getStatus().state).not.toBe("verified");
    expect(hookStatus(guard).status).toBe(503);
    await world.advance(1000);
    expect(guard.isHeld()).toBe(true);
    expect(guard.getStatus().hold.since).toBe(first.since);
    expect(guard.getStatus().hold.nextAutoRetryAt).toBe(first.nextAutoRetryAt);
  });

  it("the saved relaunch is removed once plugins.list confirms the plugin active", async () => {
    const holdFilePath = path.join(tmp(), "required-plugins-hold.json");
    const { guard, world } = setup({ holdFilePath, pluginsList: serviceFailed });
    guard.onListening({ generation: 1, line: kLoaded });
    await guard.checkRunning();
    world.nowMs += 31 * 1000;
    await guard.checkRunning();
    expect(await guard.retry()).toMatchObject({ ok: true });
    world.pluginsList = active;
    world.generation = 2;
    guard.onListening({ generation: 2, line: kLoaded });
    await world.advance(1000);
    expect(guard.getStatus().state).toBe("verified");
    expect(fs.existsSync(holdFilePath)).toBe(false);
  });

  it("a hold saved before the probation flag existed keeps a while-running hold's relaunch on probation", async () => {
    const holdFilePath = path.join(tmp(), "required-plugins-hold.json");
    const at = Date.parse("2026-11-29T11:00:00Z");
    fs.writeFileSync(holdFilePath, JSON.stringify({
      version: 1,
      list: JSON.stringify(parseRequiredPlugins("guard-a")),
      missing: [{ id: "guard-a", state: "missing" }],
      source: "while_running",
      inputHash: "",
      at,
      autoRetries: 0,
      nextAutoRetryAt: at + 30 * 60 * 1000,
    }), { mode: 0o600 });
    const { guard, world } = setup({ holdFilePath, pluginsList: serviceFailed, serving: false });
    guard.start();
    expect(guard.isHeld()).toBe(true);
    expect(await guard.retry()).toMatchObject({ ok: true });
    guard.onListening({ generation: 1, line: kLoaded });
    expect(guard.getStatus().state).not.toBe("verified");
    await world.advance(1000);
    expect(guard.isHeld()).toBe(true);
  });

  it("Run without it ends when the next gateway listens even while the pre-launch check cannot run", async () => {
    const { guard, world } = setup();
    expect(await guard.override()).toEqual({ ok: true });
    expect(guard.launchGate()).toBeNull();
    guard.onListening({ generation: 1, line: kWithout });
    world.cfg = new Proxy({}, { get: () => { throw new Error("unreadable config"); } });
    expect(guard.launchGate()).toBeNull();
    world.generation = 2;
    guard.onListening({ generation: 2, line: kWithout });
    expect(guard.getStatus().override).toBeNull();
    expect(guard.isHeld()).toBe(true);
  });

  it("Run without it ends when the next gateway listens, not when a restart that a later step refuses passes the check", async () => {
    const { guard, world } = setup();
    expect(await guard.override()).toEqual({ ok: true });
    expect(guard.launchGate()).toBeNull();
    guard.onListening({ generation: 1, line: kWithout });
    expect(guard.launchGate({ beforeStop: true })).toBeNull();
    expect(guard.getStatus().state).toBe("overridden");
    world.generation = 2;
    guard.onListening({ generation: 2, line: kWithout });
    expect(guard.getStatus().override).toBeNull();
    expect(guard.isHeld()).toBe(true);
  });

  it("holds the gateway when an active required plugin has blocked hooks and emits a boot notice for unhealthy allowlisted plugins", async () => {
    const { guard, world } = setup({
      raw: "guard-a",
      cfg: { plugins: { allow: ["guard-a", "other-guard"] } },
      pluginsList: async () => ({
        plugins: [
          { id: "guard-a", state: "enabled", runtime: { state: "active" } },
          { id: "other-guard", state: "error", error: "token=do-not-leak", runtime: { state: "active" } },
        ],
        diagnostics: [
          {
            level: "warn",
            pluginId: "other-guard",
            message: 'typed hook "before_prompt_build" blocked by plugins.entries.other-guard.hooks.allowPromptModification=false',
          },
        ],
      }),
    });
    guard.start();
    guard.onListening({ generation: 1, line: kLoaded });
    await world.advance(5000);
    expect(guard.isHeld()).toBe(false);
    const bootNotices = world.notices.filter((n) => n.message.includes("Allowlisted plugin issue detected"));
    expect(bootNotices).toHaveLength(1);
    expect(bootNotices[0].message).toContain("`other-guard` (`hooks_blocked`)");
    expect(bootNotices[0].message).not.toContain("do-not-leak");

    // Repeated poll in the same generation does not duplicate the notice.
    await world.advance(60_000);
    expect(world.notices.filter((n) => n.message.includes("Allowlisted plugin issue detected"))).toHaveLength(1);

    // Now the required plugin itself reports a blocked hook -> two checks 30s apart hold & stop the gateway.
    world.pluginsList = async () => ({
      plugins: [{ id: "guard-a", state: "enabled", runtime: { state: "active" } }],
      diagnostics: [
        {
          level: "warn",
          pluginId: "guard-a",
          message: 'typed hook "before_agent_run" blocked because non-bundled plugins need conversation access',
        },
      ],
    });
    await world.advance(60_000);
    expect(guard.isHeld()).toBe(false);
    await world.advance(60_000);
    expect(guard.isHeld()).toBe(true);
    expect(guard.getStatus().hold.missing).toEqual([{ id: "guard-a", state: "hooks_blocked" }]);
    expect(world.stops).toHaveLength(1);
  });

  it("holds immediately on live boot-log blocked hooks and keeps hold if probe boot still logs blocked hooks", async () => {
    const { guard, world } = setup({
      raw: "guard-a",
      probe: async () => ({ ok: true, line: kLoaded, blockedHookIds: ["guard-a"] }),
    });
    guard.start();
    guard.onListening({ generation: 1, line: kLoaded, blockedHookIds: ["guard-a"] });
    await flush();
    expect(guard.isHeld()).toBe(true);
    expect(guard.getStatus().hold).toMatchObject({
      source: "after_start",
      missing: [{ id: "guard-a", state: "hooks_blocked" }],
    });
    expect(world.stops).toHaveLength(1);

    // Retry probe still logs blocked hook -> hold stays in place.
    const retryBlocked = await guard.retry();
    expect(retryBlocked).toMatchObject({ ok: false, reason: "probe_missing" });
    expect(guard.isHeld()).toBe(true);

    // Once probe succeeds without blocked hooks, hold clears and relaunches.
    world.probe = async () => ({ ok: true, line: kLoaded, blockedHookIds: [] });
    expect(await guard.retry()).toMatchObject({ ok: true });
    expect(guard.isHeld()).toBe(false);
    guard.stop();
  });

  it("holds when the gateway logged that a workspace plugin took a required one's place, and only for a required one", async () => {
    const copy = (id) => ({ id, state: "workspace_copy" });
    const { guard, world } = setup({ raw: "guard-a", probe: async () => ({ ok: true, line: kLoaded, blockedHookIds: [copy("guard-a")] }) });
    guard.start();
    guard.onListening({ generation: 1, line: kLoaded, blockedHookIds: [copy("other")] });
    await flush();
    expect(guard.isHeld()).toBe(false);
    guard.onListening({ generation: 2, line: kLoaded, blockedHookIds: [copy("other"), copy("guard-a")] });
    await flush();
    expect(guard.isHeld()).toBe(true);
    expect(guard.getStatus().hold.missing).toEqual([{ id: "guard-a", state: "workspace_copy" }]);
    expect(world.stops).toHaveLength(1);
    expect(await guard.retry()).toMatchObject({ ok: false, reason: "probe_missing" });
    world.probe = async () => ({ ok: true, line: kLoaded, blockedHookIds: [copy("*")] });
    expect(await guard.retry()).toMatchObject({ ok: false, reason: "probe_missing" });
    world.probe = async () => ({ ok: true, line: kLoaded, blockedHookIds: [copy("other")] });
    expect(await guard.retry()).toMatchObject({ ok: true });
    expect(guard.isHeld()).toBe(false);
    guard.stop();
  });

  it("emits deduplicated allowlist notices for service-failed and boot-log blocked hooks even when ALPHACLAW_REQUIRED_PLUGINS is unset", async () => {
    const { guard, world } = setup({
      raw: "",
      cfg: { plugins: { allow: ["allow-a", "allow-b"] } },
      pluginsList: async () => ({
        plugins: [
          { id: "allow-a", state: "enabled", runtime: { state: "active" } },
          { id: "allow-b", state: "enabled", runtime: { state: "service-failed" } },
        ],
      }),
    });
    expect(guard.configured).toBe(false);
    guard.start();

    // Boot log blocked hook triggers immediate notice without holding or stopping the gateway.
    guard.onListening({ generation: 1, line: kLoaded, blockedHookIds: ["allow-a"] });
    await flush();
    expect(guard.isHeld()).toBe(false);
    expect(world.stops).toHaveLength(0);
    expect(guard.getStatus().state).toBe("off");
    expect(world.notices.filter((n) => n.message.includes("Allowlisted plugin issue detected"))).toHaveLength(1);
    expect(world.notices[0].message).toContain("`allow-a` (`hooks_blocked`)");

    // Scheduled plugins.list check surfaces allow-b service-failed too without entering a hold.
    await world.advance(5000);
    expect(guard.isHeld()).toBe(false);
    expect(world.stops).toHaveLength(0);
    const notices = world.notices.filter((n) => n.message.includes("Allowlisted plugin issue detected"));
    expect(notices).toHaveLength(2);
    expect(notices[1].message).toContain("`allow-a` (`hooks_blocked`)");
    expect(notices[1].message).toContain("`allow-b` (`service-failed`)");

    // Subsequent poll with the same issue set in the same generation does not duplicate.
    await world.advance(60_000);
    expect(world.notices.filter((n) => n.message.includes("Allowlisted plugin issue detected"))).toHaveLength(2);
    guard.stop();
  });
});

describe("cold boot startup grace: slow multi-plugin boots vs fail-closed enforcement", () => {
  const kOtherPlugins22 = Array.from({ length: 22 }, (_, i) => `plugin-${i + 1}`);
  const kLoaded24 = `http server listening (24 plugins: plugin-a, plugin-b, ${kOtherPlugins22.join(", ")}; 136.3s)`;
  const kMissing24 = `http server listening (23 plugins: plugin-b, ${kOtherPlugins22.join(", ")}; 136.3s)`;

  it("does not trip while_running during a >120s cold boot before http server listening, keeps webhooks closed, and verifies cleanly once listening logs", async () => {
    let bootStartedAt = null;
    let ready = false;
    let pluginsListCalls = 0;
    const { guard, world } = setup({
      raw: "plugin-a,plugin-b",
      serving: false,
      startupGraceMs: 300 * 1000,
      isGatewayReady: async () => ready,
      getGatewayBootStartedAt: (gen) => (gen === world.generation ? bootStartedAt : null),
      pluginsList: async () => {
        pluginsListCalls += 1;
        return {
          plugins: [
            { id: "plugin-a", runtime: { state: "unloaded" } },
            { id: "plugin-b", runtime: { state: "unloaded" } },
          ],
        };
      },
    });
    guard.start();

    // Generation 2 starts a slow cold boot (e.g. 136.3s across 24 plugins).
    world.generation = 2;
    bootStartedAt = world.nowMs;
    // Port binds early (~43s in) while plugins are still loading and /readyz is not ready.
    await world.advance(43 * 1000);
    world.serving = true;
    ready = false;

    // Advance well past 120s (to 135s): periodic 60s ticks must NOT trip while_running or stop the booting gateway.
    await world.advance(92 * 1000);
    expect(guard.isHeld()).toBe(false);
    expect(world.stops).toEqual([]);
    expect(pluginsListCalls).toBe(0);
    // Webhooks stay strictly fail-closed until plugins load and listening logs.
    expect(hookStatus(guard)).toMatchObject({
      passed: false,
      status: 503,
      body: { code: "required_plugin_unverified" },
    });

    // At 136.3s, plugin loading finishes and OpenClaw logs http server listening with both required plugins.
    await world.advance(1300);
    guard.onListening({ generation: 2, line: kLoaded24 });
    ready = true;
    expect(guard.isHeld()).toBe(false);
    expect(guard.getStatus().state).toBe("verified");
    expect(hookStatus(guard).passed).toBe(true);
    guard.stop();
  });

  it("holds and stops immediately when a slow >120s cold boot reaches http server listening without a required plugin", async () => {
    let bootStartedAt = null;
    const { guard, world } = setup({
      raw: "plugin-a,plugin-b",
      serving: true,
      startupGraceMs: 300 * 1000,
      isGatewayReady: async () => false,
      getGatewayBootStartedAt: (gen) => (gen === world.generation ? bootStartedAt : null),
      pluginsList: async () => ({
        plugins: [
          { id: "plugin-a", runtime: { state: "unloaded" } },
          { id: "plugin-b", runtime: { state: "unloaded" } },
        ],
      }),
    });
    guard.start();
    world.generation = 2;
    bootStartedAt = world.nowMs;

    // Still booting at 130s: no false hold yet.
    await world.advance(130 * 1000);
    expect(guard.isHeld()).toBe(false);

    // At 136.3s, http server listening prints without plugin-a -> immediate fail-closed hold & stop.
    await world.advance(6300);
    guard.onListening({ generation: 2, line: kMissing24 });
    await flush();
    expect(guard.isHeld()).toBe(true);
    expect(guard.getStatus().hold).toMatchObject({
      source: "after_start",
      missing: [{ id: "plugin-a", state: "not_loaded" }],
    });
    expect(world.stops).toHaveLength(1);
    expect(hookStatus(guard).status).toBe(503);
    guard.stop();
  });

  it("holds and stops immediately when the gateway becomes ready without http server listening and without a required plugin", async () => {
    let bootStartedAt = null;
    let ready = false;
    const { guard, world } = setup({
      raw: "plugin-a,plugin-b",
      serving: true,
      startupGraceMs: 300 * 1000,
      isGatewayReady: async () => ready,
      getGatewayBootStartedAt: (gen) => (gen === world.generation ? bootStartedAt : null),
      pluginsList: async () => ({
        plugins: [
          { id: "plugin-a", runtime: { state: "unloaded" } },
          { id: "plugin-b", runtime: { state: "active" } },
        ],
      }),
    });
    guard.start();
    world.generation = 2;
    bootStartedAt = world.nowMs;

    // Still booting at 20s: deferred cleanly.
    await world.advance(20 * 1000);
    expect(guard.isHeld()).toBe(false);

    // At 25s, /readyz flips ready without any http server listening line; onGatewayReady wakes the check in 1s.
    await world.advance(5 * 1000);
    ready = true;
    guard.onGatewayReady({ generation: 2 });
    await world.advance(1000);
    expect(guard.isHeld()).toBe(true);
    expect(guard.getStatus().hold).toMatchObject({
      source: "while_running",
      missing: [{ id: "plugin-a", state: "unloaded" }],
    });
    expect(world.stops).toHaveLength(1);
    guard.stop();
  });

  it("fails closed right at the startup grace ceiling when a wedged boot never logs listening or loads required plugins", async () => {
    let bootStartedAt = null;
    const { guard, world } = setup({
      raw: "plugin-a",
      serving: true,
      startupGraceMs: 300 * 1000,
      isGatewayReady: async () => false,
      getGatewayBootStartedAt: (gen) => (gen === world.generation ? bootStartedAt : null),
      pluginsList: async () => ({
        plugins: [{ id: "plugin-a", runtime: { state: "unloaded" } }],
      }),
    });
    guard.start();
    world.generation = 2;
    bootStartedAt = world.nowMs;

    // Inside the 300s ceiling (up to 299s): not held, webhooks stay 503.
    await world.advance(299 * 1000);
    expect(guard.isHeld()).toBe(false);
    expect(world.stops).toEqual([]);
    expect(hookStatus(guard).status).toBe(503);

    // Crossing the 300s ceiling triggers an immediate authoritative hold & stop (scheduled at exact remainingMs).
    await world.advance(2 * 1000);
    expect(guard.isHeld()).toBe(true);
    expect(guard.getStatus().hold).toMatchObject({
      source: "while_running",
      missing: [{ id: "plugin-a", state: "unloaded" }],
    });
    expect(world.stops).toHaveLength(1);
    guard.stop();
  });

  it("gives no boot grace to an adopted gateway (null bootStartedAt) and preserves steady-state while_running checks after ready-only verification", async () => {
    // 1. Adopted gateway (no managed launch timestamp) still fails closed via 30s confirm without waiting 300s.
    const adopted = setup({
      raw: "plugin-a",
      serving: true,
      startupGraceMs: 300 * 1000,
      isGatewayReady: async () => false,
      getGatewayBootStartedAt: () => null,
      pluginsList: async () => ({
        plugins: [{ id: "plugin-a", runtime: { state: "unloaded" } }],
      }),
    });
    adopted.guard.start();
    await adopted.world.advance(5 * 1000);
    expect(adopted.guard.isHeld()).toBe(false);
    // 30s confirmation timer fires without being overwritten to 60s.
    await adopted.world.advance(30 * 1000);
    expect(adopted.guard.isHeld()).toBe(true);
    expect(adopted.world.stops).toHaveLength(1);
    adopted.guard.stop();

    // 2. Ready-verified gateway (without onListening) keeps enforcing while_running even if /readyz later blips false.
    let ready = true;
    let bootStartedAt = null;
    const running = setup({
      raw: "plugin-a",
      serving: true,
      startupGraceMs: 300 * 1000,
      isGatewayReady: async () => ready,
      getGatewayBootStartedAt: (gen) => (gen === running.world.generation ? bootStartedAt : null),
      pluginsList: async () => ({
        plugins: [{ id: "plugin-a", runtime: { state: "active" } }],
      }),
    });
    running.guard.start();
    running.world.generation = 2;
    bootStartedAt = running.world.nowMs;
    await running.world.advance(5 * 1000);
    expect(running.guard.getStatus().state).toBe("verified");

    // Later /readyz blips false AND plugin-a drops while still <300s from boot -> steady-state 30s hold still fires.
    ready = false;
    running.world.pluginsList = async () => ({
      plugins: [{ id: "plugin-a", runtime: { state: "unloaded" } }],
    });
    await running.world.advance(60 * 1000);
    expect(running.guard.isHeld()).toBe(false);
    await running.world.advance(30 * 1000);
    expect(running.guard.isHeld()).toBe(true);
    expect(running.world.stops).toHaveLength(1);
    running.guard.stop();
  });

  it("ignores a stale ready check when onListening verifies while isGatewayReady is in flight", async () => {
    let resolveReady;
    let bootStartedAt = null;
    const { guard, world } = setup({
      raw: "plugin-a",
      serving: true,
      startupGraceMs: 300 * 1000,
      isGatewayReady: () => new Promise((resolve) => { resolveReady = resolve; }),
      getGatewayBootStartedAt: (gen) => (gen === world.generation ? bootStartedAt : null),
      pluginsList: async () => ({
        plugins: [{ id: "plugin-a", runtime: { state: "unloaded" } }],
      }),
    });
    world.generation = 2;
    bootStartedAt = world.nowMs;
    const checking = guard.checkRunning();
    await flush();
    // While /readyz probe is in flight, http server listening verifies generation 2.
    guard.onListening({ generation: 2, line: kLoaded24 });
    resolveReady(true);
    await checking;
    // A single missing plugins.list sighting on an already-verified gateway must NOT immediately hold (needs 30s confirm).
    expect(guard.isHeld()).toBe(false);
    expect(world.stops).toEqual([]);
  });

  it("keeps webhooks closed on early boot exit and protects a >120s probation relaunch until http server listening", async () => {
    let bootStartedAt = null;
    let ready = false;
    const { guard, world } = setup({
      raw: "plugin-a",
      serving: true,
      startupGraceMs: 300 * 1000,
      isGatewayReady: async () => ready,
      getGatewayBootStartedAt: (gen) => (gen === world.generation ? bootStartedAt : null),
      probe: async () => ({ ok: true, line: kLoaded24 }),
      pluginsList: async () => ({
        plugins: [{ id: "plugin-a", runtime: { state: "service-failed" } }],
      }),
    });
    guard.start();

    // Put generation 1 on a service-failed hold so the relaunch enters probation.
    guard.onListening({ generation: 1, line: kLoaded24 });
    await guard.checkRunning();
    world.nowMs += 31 * 1000;
    await guard.checkRunning();
    expect(guard.isHeld()).toBe(true);

    // Retry clears hold into probation and launches generation 2.
    expect(await guard.retry()).toMatchObject({ ok: true });
    world.generation = 2;
    bootStartedAt = world.nowMs;
    ready = false;
    world.pluginsList = async () => ({
      plugins: [{ id: "plugin-a", runtime: { state: "unloaded" } }],
    });

    // Generation 2 crashes early before listening: webhooks stay 503, no false hold while nothing serves.
    await world.advance(30 * 1000);
    world.serving = false;
    bootStartedAt = null;
    await world.advance(60 * 1000);
    expect(guard.isHeld()).toBe(false);
    expect(hookStatus(guard).status).toBe(503);

    // Generation 3 starts a slow 136s cold boot under probation: must not falsely re-hold mid-boot.
    world.generation = 3;
    bootStartedAt = world.nowMs;
    world.serving = true;
    await world.advance(135 * 1000);
    expect(guard.isHeld()).toBe(false);
    expect(hookStatus(guard).status).toBe(503);

    // At 136.3s, http server listening logs and probation schedules plugins.list 1s later -> recovers cleanly.
    await world.advance(1300);
    world.pluginsList = async () => ({
      plugins: [{ id: "plugin-a", runtime: { state: "active" } }],
    });
    guard.onListening({ generation: 3, line: kLoaded24 });
    await world.advance(1000);
    expect(guard.isHeld()).toBe(false);
    expect(guard.getStatus().state).toBe("verified");
    expect(hookStatus(guard).passed).toBe(true);
    guard.stop();
  });
});

