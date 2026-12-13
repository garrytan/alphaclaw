const express = require("express");
const request = require("supertest");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { createMcpWatch, classifyMcpFailure } = require("../../lib/server/mcp-watch");
const { createNotifyOutbox } = require("../../lib/server/notify-outbox");
const { createUpgradeNotifier } = require("../../lib/server/upgrade-notifier");
const { createMcpReader, kProbeCommand } = require("../../lib/server/box-status/mcp");
const { registerBoxRoutes } = require("../../lib/server/routes/box");

const flush = () => new Promise((resolve) => setImmediate(resolve));

describe("MCP watch", () => {
  let now;
  let notify;
  let insertEvent;
  let watch;
  beforeEach(() => {
    now = Date.parse("2026-10-25T12:00:00Z");
    notify = vi.fn(async () => ({ ok: true }));
    insertEvent = vi.fn();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    watch = createMcpWatch({ notify, insertEvent, getSecrets: () => ["sk-live-secret-value"], now: () => now });
    watch.onGatewayLaunch({ generation: 1 });
  });
  afterEach(() => vi.restoreAllMocks());

  it("records a start failure, tells the owner once per launch and redacts the message", async () => {
    watch.observeGatewayOutput('2026-10-25T12:00:00Z [warn] bundle-mcp: failed to start server "docs" (stdio uvx docs-mcp --key sk-live-secret-value): spawn uvx ENOENT\n');
    watch.observeGatewayOutput('[warn] bundle-mcp: failed to start server "docs" (stdio uvx docs-mcp): spawn uvx ENOENT\n');
    await flush();
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls[0][0]).toContain('MCP server "docs" failed to start');
    expect(notify.mock.calls[0][0]).toContain("spawn uvx ENOENT");
    expect(notify.mock.calls[0][1]).toEqual({ eventType: "mcp_server_failed", id: "mcp-docs-1" });
    expect(insertEvent).toHaveBeenCalledWith(expect.objectContaining({ eventType: "mcp_server_failed", status: "start_failed", details: { server: "docs", message: "spawn uvx ENOENT" } }));
    const [server] = watch.getState().servers;
    expect(server).toMatchObject({ name: "docs", counts: { start_failed: 2 }, lastError: { kind: "start_failed", thisLaunch: true, message: "spawn uvx ENOENT" } });
    expect(JSON.stringify(watch.getState())).not.toContain("sk-live-secret-value");

    watch.onGatewayLaunch({ generation: 1 });
    watch.observeGatewayOutput('bundle-mcp: failed to start server "docs" (x): again\n');
    await flush();
    expect(notify).toHaveBeenCalledTimes(1);

    watch.onGatewayLaunch({ generation: 2 });
    expect(watch.getState().servers[0].lastError.thisLaunch).toBe(false);
    watch.observeGatewayOutput('bundle-mcp: failed to start server "docs" (x): token sk-live-secret-value rejected\n');
    await flush();
    expect(notify).toHaveBeenCalledTimes(2);
    expect(notify.mock.calls[1][0]).not.toContain("sk-live-secret-value");
  });

  it("alerts on a skipped server, records closes and recycles without alerting, and joins split chunks", async () => {
    watch.observeGatewayOutput('bundle-mcp: skipped server "ws" because transport "websocket" is not supp');
    watch.observeGatewayOutput('orted.\nbundle-mcp: server "calc" closed; next request reconnects\nbundle-mcp: recycling server "calc" after repeated timeouts\nunrelated line\n');
    await flush();
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls[0][0]).toContain('MCP server "ws" was skipped');
    const byName = Object.fromEntries(watch.getState().servers.map((entry) => [entry.name, entry]));
    expect(byName.ws.lastError).toMatchObject({ kind: "skipped", message: 'transport "websocket" is not supported.' });
    expect(byName.calc).toMatchObject({ counts: { closed: 1, recycled: 1 }, lastError: null, lastEvent: { kind: "recycled" } });
  });

  it("reads the line as the gateway log renders it ([bundle-mcp] prefix)", async () => {
    watch.observeGatewayOutput('2026-10-25T21:31:17.462Z [gateway] 2026-10-25T21:31:17.462+00:00 [bundle-mcp] failed to start server "bbbroken" (/nonexistent/bb-mcp-server): spawn /nonexistent/bb-mcp-server ENOENT; server unavailable; retry after 2026-10-25T21:31:22.460Z. Check server reachability or reload MCP after fixing it.\n');
    await flush();
    expect(notify).toHaveBeenCalledTimes(1);
    expect(watch.getState().servers[0]).toMatchObject({
      name: "bbbroken",
      lastError: { kind: "start_failed", thisLaunch: true, message: expect.stringMatching(/^spawn \/nonexistent\/bb-mcp-server ENOENT; server unavailable/) },
    });
  });

  it("suppresses startup-window transient failures, alerts once when they persist, and alerts immediately on HTTP 403/401", async () => {
    // Inside 120s startup grace: transient ECONNREFUSED is logged but does not notify.
    now += 15_000;
    watch.observeGatewayOutput('[bundle-mcp] failed to start server "connector-a" (http https://mcp.example.invalid/a): fetch failed: connect ECONNREFUSED 127.0.0.1:4100\n');
    await flush();
    expect(notify).not.toHaveBeenCalled();
    expect(insertEvent).toHaveBeenCalledWith(expect.objectContaining({
      eventType: "mcp_server_failed",
      status: "start_failed",
      details: expect.objectContaining({ server: "connector-a", suppressed: "startup_grace" }),
    }));

    // Immediate actionable 403 inside the same startup window alerts right away and keeps "(HTTP 403)" intact.
    now += 5_000;
    watch.observeGatewayOutput('[bundle-mcp] failed to start server "connector-auth" (http https://mcp.example.invalid/auth): Streamable HTTP error: Error POSTing to endpoint (HTTP 403): Forbidden\n');
    watch.observeGatewayOutput('[bundle-mcp] failed to start server "connector-auth" (http https://mcp.example.invalid/auth): Streamable HTTP error: Error POSTing to endpoint (HTTP 403): Forbidden\n');
    await flush();
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls[0][0]).toContain("HTTP 403");
    expect(notify.mock.calls[0][0]).toContain("auth/permission error");

    // Past 120s startup grace: connector-a still fails -> alerts once and dedupes repeats.
    now += 130_000;
    watch.observeGatewayOutput('[bundle-mcp] failed to start server "connector-a" (http https://mcp.example.invalid/a): fetch failed: connect ECONNREFUSED 127.0.0.1:4100\n');
    watch.observeGatewayOutput('[bundle-mcp] failed to start server "connector-a" (http https://mcp.example.invalid/a): fetch failed: connect ECONNREFUSED 127.0.0.1:4100\n');
    await flush();
    expect(notify).toHaveBeenCalledTimes(2);
    expect(notify.mock.calls[1][0]).toContain('MCP server "connector-a" failed to start');
  });

  it("does not mark an MCP server alerted when notification delivery fails or is suppressed", async () => {
    notify.mockResolvedValueOnce({ ok: false, reason: "transport_down" });
    watch.observeGatewayOutput('[bundle-mcp] failed to start server "connector-auth" (http https://mcp.example.invalid/auth): HTTP 401 Unauthorized\n');
    await flush();
    expect(notify).toHaveBeenCalledTimes(1);

    // Because the first notify failed, the next occurrence can deliver once transport recovers.
    notify.mockResolvedValueOnce({ ok: true });
    watch.observeGatewayOutput('[bundle-mcp] failed to start server "connector-auth" (http https://mcp.example.invalid/auth): HTTP 401 Unauthorized\n');
    await flush();
    expect(notify).toHaveBeenCalledTimes(2);

    // Once delivered, repeats are deduped.
    watch.observeGatewayOutput('[bundle-mcp] failed to start server "connector-auth" (http https://mcp.example.invalid/auth): HTTP 401 Unauthorized\n');
    await flush();
    expect(notify).toHaveBeenCalledTimes(2);

    // Passing bootId includes the boot discriminator in the outbox id so process restarts don't collide on genKey=1.
    const bootNotify = vi.fn(async () => ({ ok: true }));
    const bootWatch = createMcpWatch({ notify: bootNotify, insertEvent, now: () => now, bootId: "boot-abc" });
    bootWatch.onGatewayLaunch({ generation: 1 });
    bootWatch.onGatewayReady({ readyAt: new Date(now).toISOString() });
    bootWatch.observeGatewayOutput('[bundle-mcp] failed to start server "connector-auth" (http https://mcp.example.invalid/auth): HTTP 403 Forbidden\n');
    await flush();
    expect(bootNotify).toHaveBeenCalledWith(expect.any(String), {
      eventType: "mcp_server_failed",
      id: "mcp-connector-auth-boot-abc-1",
    });

    // Prior-process transient before launchedAt does not leak into the new launch generation.
    const relNotify = vi.fn(async () => ({ ok: true }));
    const relWatch = createMcpWatch({ notify: relNotify, insertEvent, now: () => now });
    relWatch.onGatewayLaunch({ generation: 1, launchedAt: now });
    now += 300_000;
    relWatch.observeGatewayOutput('[bundle-mcp] failed to start server "srv-leak" (http https://mcp.example.invalid/l): ECONNRESET\n');
    now += 10_000;
    relWatch.onGatewayLaunch({ generation: 2, launchedAt: now });
    now += 300_000;
    relWatch.observeGatewayOutput('[bundle-mcp] failed to start server "srv-leak" (http https://mcp.example.invalid/l): ECONNRESET\n');
    await flush();
    expect(relNotify).not.toHaveBeenCalled();

    // Crash-relaunch: onGatewayExit arms startup grace and clears old-gen transients before replacement child listens.
    relWatch.observeGatewayOutput('[bundle-mcp] failed to start server "srv-crash" (http https://mcp.example.invalid/c): ECONNRESET\n');
    now += 600_000;
    relWatch.onGatewayExit();
    now += 4_000;
    relWatch.observeGatewayOutput('[bundle-mcp] failed to start server "srv-crash" (http https://mcp.example.invalid/c): ECONNREFUSED\n');
    relWatch.observeGatewayOutput('[bundle-mcp] failed to start server "srv-crash" (http https://mcp.example.invalid/c): ECONNREFUSED\n');
    await flush();
    expect(relNotify).not.toHaveBeenCalled();
  });

  it("keeps abandoned MCP outbox tombstones terminal per launch, survives 100+ outbox rollover without re-alerting, and bounds auth-profile regex", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "box-mcp-outbox-"));
    try {
      const nowRef = { now };
      const outboxEvents = [];
      let failDeterministically = true;
      const fanout = vi.fn(async () => {
        if (failDeterministically) {
          return {
            ok: false,
            reason: "bot blocked",
            failures: [{ channel: "telegram", target: "owner", reason: "blocked", errorCode: 403, deterministic: true }],
          };
        }
        return { ok: true, sent: 1 };
      });
      const outbox = createNotifyOutbox({
        openclawDir: dir,
        nowFn: () => nowRef.now,
        logger: { log() {}, warn() {}, error() {} },
        insertEvent: (e) => outboxEvents.push(e),
      });
      const upgradeNotifier = createUpgradeNotifier({
        notifier: { notify: fanout, sendToTarget: vi.fn() },
        outbox,
        operatorsStore: { read: () => ({ notifications: { preferredChannel: null, adminTargets: [] } }) },
        logger: { log() {}, warn() {}, error() {} },
        nowFn: () => nowRef.now,
      });
      const w = createMcpWatch({
        notify: (msg, opts) => upgradeNotifier.notify(msg, opts),
        onNotifierSettled: (fn) => upgradeNotifier.onSettled(fn),
        insertEvent,
        now: () => nowRef.now,
        bootId: "boot-test",
      });
      w.onGatewayLaunch({ generation: 1 });

      // Deterministic 403 abandonment must stay terminal per launch (no unbounded re-enqueue storm).
      const blockedLine = '[bundle-mcp] failed to start server "srv-blocked" (http https://mcp.example.invalid/b): HTTP 403 Forbidden\n';
      w.observeGatewayOutput(blockedLine);
      await flush();
      await upgradeNotifier.flush();
      for (let i = 0; i < 4; i += 1) {
        w.observeGatewayOutput(blockedLine);
        await flush();
        await upgradeNotifier.flush();
      }
      expect(fanout).toHaveBeenCalledTimes(1);
      expect(outboxEvents.filter((e) => e.eventType === "notification_abandoned")).toHaveLength(1);

      // Delivered alert must not duplicate even after >105 unrelated outbox notices evict it from the ring buffer.
      failDeterministically = false;
      fanout.mockClear();
      const deliveredLine = '[bundle-mcp] failed to start server "srv-evict" (http https://mcp.example.invalid/e): HTTP 403 Forbidden\n';
      w.observeGatewayOutput(deliveredLine);
      await flush();
      await upgradeNotifier.flush();
      expect(fanout).toHaveBeenCalledTimes(1);

      for (let i = 0; i < 110; i += 1) {
        await upgradeNotifier.notify(`unrelated notice ${i}`, { eventType: "info", id: `unrelated-${i}` });
      }
      await upgradeNotifier.flush();
      fanout.mockClear();

      w.observeGatewayOutput(deliveredLine);
      await flush();
      await upgradeNotifier.flush();
      expect(fanout).toHaveBeenCalledTimes(0);

      // Bounded regex classification avoids quadratic backtracking on huge repeated tokens.
      expect(classifyMcpFailure("start_failed", "auth profile ".repeat(5000) + "still failing")).toBe("transient");
      expect(classifyMcpFailure("start_failed", 'MCP server "x" references auth profile "p1", but that profile was not found.')).toBe("auth");
      w.stop();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("avoids false-matching ports/timestamps/durations as auth errors, alerts on sparse persistent failures (>10m apart), and resets after recovery", async () => {
    // Ports (:403, :4030), pids (pid 401), line numbers (line 403,), ISO timestamps (:04:03), and durations (403ms) must stay transient inside grace.
    now += 10_000;
    watch.observeGatewayOutput(
      '[bundle-mcp] failed to start server "connector-port" (http https://mcp.example.invalid/p): connect ECONNREFUSED 127.0.0.1:4030 (pid 401) line 403, port :403 at 2026-11-01T00:04:03Z after 403ms\n',
    );
    await flush();
    expect(notify).not.toHaveBeenCalled();

    // Bare colon start_failed lines (no "(target)" wrapper) keep nested "(HTTP 401)" intact and alert immediately.
    watch.observeGatewayOutput(
      '[bundle-mcp] failed to start server "connector-colon": Error POSTing to endpoint (HTTP 401): bad request\n',
    );
    await flush();
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls[0][0]).toContain("HTTP 401");
    notify.mockClear();

    // Real pinned OpenClaw auth shapes (rewritten 401, single-shot OAuth authorization required, SSE status code (401), auth profile error) alert immediately inside grace.
    const realAuthLines = [
      '[bundle-mcp] failed to start server "oc-401" (http https://mcp.example.invalid/1): authentication refused (401); check this MCP server\'s credentials or sign in again\n',
      '[bundle-mcp] failed to start server "oc-oauth" (http https://mcp.example.invalid/2): MCP server "oc-oauth" requires OAuth authorization. Sign in to continue.\n',
      '[bundle-mcp] failed to start server "oc-sse" (http https://mcp.example.invalid/3): SSE error: Non-200 status code (401)\n',
      '[bundle-mcp] failed to start server "oc-profile" (http https://mcp.example.invalid/4): MCP server "oc-profile" references auth profile "p1", but that profile was not found.\n',
      '[bundle-mcp] failed to start server "oc-long" (http https://mcp.example.invalid/5): ' + "x".repeat(340) + ' (HTTP 403): Forbidden\n',
    ];
    for (const l of realAuthLines) watch.observeGatewayOutput(l);
    await flush();
    expect(notify).toHaveBeenCalledTimes(realAuthLines.length);
    // Repeat failures still record durable watchdog events while deduping DMs.
    const beforeEvents = insertEvent.mock.calls.length;
    watch.observeGatewayOutput(realAuthLines[0]);
    watch.observeGatewayOutput(realAuthLines[0]);
    await flush();
    expect(notify).toHaveBeenCalledTimes(realAuthLines.length);
    expect(insertEvent.mock.calls.length).toBe(beforeEvents + 2);
    notify.mockClear();

    // A connector used by a 15-minute task failing past grace (>10m after first failure) must still alert once.
    now += 15 * 60_000;
    watch.observeGatewayOutput(
      '[bundle-mcp] failed to start server "connector-cron" (http https://mcp.example.invalid/cron): fetch failed: connect ECONNREFUSED 127.0.0.1:4100\n',
    );
    await flush();
    expect(notify).not.toHaveBeenCalled();

    now += 15 * 60_000;
    watch.observeGatewayOutput(
      '[bundle-mcp] failed to start server "connector-cron" (http https://mcp.example.invalid/cron): fetch failed: connect ECONNREFUSED 127.0.0.1:4100\n',
    );
    await flush();
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls[0][0]).toContain('MCP server "connector-cron" failed to start');

    // A closed/recycled event proves the server ran, clearing unresolved transient state so a later single blip stays quiet.
    now += 60_000;
    watch.observeGatewayOutput(
      '[bundle-mcp] failed to start server "connector-recovered" (http https://mcp.example.invalid/r): ECONNRESET\n',
    );
    now += 60_000;
    watch.observeGatewayOutput('[bundle-mcp] server "connector-recovered" closed; next request reconnects\n');
    now += 60_000;
    watch.observeGatewayOutput(
      '[bundle-mcp] failed to start server "connector-recovered" (http https://mcp.example.invalid/r): ECONNRESET\n',
    );
    await flush();
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it("ignores stale-generation gateway exits and launches so a draining predecessor never opens a bogus grace window", async () => {
    const notify = vi.fn(async () => ({ ok: true }));
    let now = 5_000_000;
    const watch = createMcpWatch({ notify, now: () => now, startupGraceMs: 120_000 });
    watch.onGatewayLaunch({ generation: 2, rootPid: 200, launchedAt: now });
    watch.onGatewayReady({ generation: 2, readyAt: now + 1_000 });

    // Move past startup grace on gen 2 and record a first transient failure.
    now += 200_000;
    watch.observeGatewayOutput(
      '[bundle-mcp] failed to start server "srv-live" (http https://mcp.example.invalid/live): connect ECONNREFUSED\n',
    );
    await flush();
    expect(notify).toHaveBeenCalledTimes(0);

    // Delayed drain exit from older gen 1 (and stale gen 1 launch) must be ignored.
    now += 1_000;
    watch.onGatewayExit({ generation: 1, pid: 100 });
    watch.onGatewayLaunch({ generation: 1, rootPid: 100 });

    // Second failure on live gen 2 still alerts immediately (neither suppressed by bogus grace nor wiped).
    now += 5_000;
    watch.observeGatewayOutput(
      '[bundle-mcp] failed to start server "srv-live" (http https://mcp.example.invalid/live): connect ECONNREFUSED\n',
    );
    await flush();
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls[0][0]).toContain('MCP server "srv-live" failed to start');
  });

  it("never throws when the notifier or the ledger does", async () => {
    const failing = createMcpWatch({ notify: async () => { throw new Error("down"); }, insertEvent: () => { throw new Error("db"); } });
    expect(() => failing.observeGatewayOutput('bundle-mcp: failed to start server "x" (y): z\n')).not.toThrow();
    await flush();
  });
});

describe("MCP box view", () => {
  const config = {
    mcp: {
      servers: {
        docs: { url: "https://mcp.example.com/mcp?token=abc123secretvalue", transport: "streamable-http" },
        local: { command: "/usr/local/bin/uvx", args: ["calc-mcp", "--api-key", "sk-live-secret-value"] },
        off: { command: "npx", enabled: false },
      },
    },
  };
  const watchState = {
    launchAt: "2026-10-25T11:00:00.000Z",
    servers: [
      { name: "local", counts: { start_failed: 1 }, lastEvent: { kind: "start_failed", at: "2026-10-25T11:05:00.000Z", thisLaunch: true }, lastError: { kind: "start_failed", at: "2026-10-25T11:05:00.000Z", thisLaunch: true, message: "spawn uvx ENOENT" } },
      { name: "plugin-srv", counts: { closed: 1 }, lastEvent: { kind: "closed", at: "2026-10-25T11:06:00.000Z", thisLaunch: true }, lastError: null },
    ],
  };

  it("joins config, the gateway's reports and a probe, and never shows a secret", async () => {
    let now = 1_000_000;
    const clawCmd = vi.fn(async () => ({ ok: false, stdout: JSON.stringify({ servers: { docs: { tools: 2, resources: true } }, tools: ["docs__a", "docs__b"], diagnostics: ["local: spawn uvx ENOENT key=sk-live-secret-value"] }) }));
    const reader = createMcpReader({ readConfig: () => config, watch: { getState: () => watchState }, clawCmd, env: { MCP_KEY: "sk-live-secret-value" }, nowFn: () => now });

    const plain = await reader.read();
    expect(clawCmd).not.toHaveBeenCalled();
    expect(plain.probe).toBeNull();
    expect(plain).toMatchObject({ ok: true, gatewayLaunchAt: "2026-10-25T11:00:00.000Z", total: 4, failing: 1 });
    const byName = Object.fromEntries(plain.servers.map((server) => [server.name, server]));
    expect(byName.docs).toMatchObject({ configured: true, enabled: true, transport: "streamable-http", target: "https://mcp.example.com/mcp", toolCount: null, failing: false });
    expect(byName.local).toMatchObject({ transport: "stdio", target: "uvx (+3 args)", failing: true, lastError: { message: "spawn uvx ENOENT" } });
    expect(byName.off).toMatchObject({ enabled: false });
    expect(byName["plugin-srv"]).toMatchObject({ configured: false, enabled: null, lastEvent: { kind: "closed" } });

    const probed = await reader.read({ probe: true });
    expect(clawCmd).toHaveBeenCalledWith(kProbeCommand, expect.objectContaining({ quiet: true, timeoutMs: 45_000 }));
    expect(probed.probe).toMatchObject({ status: "partial", reason: null, at: new Date(1_000_000).toISOString() });
    expect(probed.servers.find((server) => server.name === "docs").toolCount).toBe(2);
    expect(JSON.stringify(probed)).not.toContain("sk-live-secret-value");
    expect(JSON.stringify(probed)).not.toContain("abc123secretvalue");

    now += 5 * 60_000;
    expect((await reader.read({ probe: true })).servers.find((server) => server.name === "docs").toolCount).toBe(2);
    expect((await reader.read()).probe.status).toBe("partial");
    expect(clawCmd).toHaveBeenCalledTimes(1);
    now += 6 * 60_000;
    await reader.read({ probe: true });
    expect(clawCmd).toHaveBeenCalledTimes(2);
  });

  it("says why a probe has no answer and survives an unreadable config", async () => {
    const reader = createMcpReader({ readConfig: () => { throw new Error("EACCES"); }, clawCmd: async () => ({ ok: false, stdout: "", stderr: "gateway closed" }) });
    const body = await reader.read({ probe: true });
    expect(body).toMatchObject({ ok: true, total: 0, servers: [], probe: { status: "unavailable", reason: "probe_failed", detail: "gateway closed" } });
    expect((await createMcpReader({ readConfig: () => ({}) }).read({ probe: true })).probe.reason).toBe("no_cli");
  });

  it("serves GET /api/box/mcp and validates probe", async () => {
    const app = express();
    const mcpReader = { read: vi.fn(async () => ({ ok: true, servers: [] })) };
    registerBoxRoutes({ app, requireAuth: (req, res, next) => next(), processTable: null, readRestartStatus: () => null, scheduleReader: null, diskReader: null, mcpReader });
    expect((await request(app).get("/api/box/mcp")).status).toBe(200);
    expect(mcpReader.read).toHaveBeenLastCalledWith({ probe: false });
    await request(app).get("/api/box/mcp?probe=1");
    expect(mcpReader.read).toHaveBeenLastCalledWith({ probe: true });
    const bad = await request(app).get("/api/box/mcp?probe=yes");
    expect(bad.status).toBe(400);
    expect(bad.body.error).toBe("invalid_probe");
  });
});
