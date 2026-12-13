const express = require("express");
const request = require("supertest");
const fs = require("fs");
const os = require("os");
const path = require("path");
const {
  createMcpWatch,
  classifyMcpFailure,
  kDefaultEventCooldownMs,
  kDefaultMaxEventsPerWindow,
} = require("../../lib/server/mcp-watch");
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
    // Immediate identical repeat failures are rate-limited for DB inserts while deduping DMs and keeping live counts.
    const beforeEvents = insertEvent.mock.calls.length;
    watch.observeGatewayOutput(realAuthLines[0]);
    watch.observeGatewayOutput(realAuthLines[0]);
    await flush();
    expect(notify).toHaveBeenCalledTimes(realAuthLines.length);
    expect(insertEvent.mock.calls.length).toBe(beforeEvents);
    expect(watch.getState().servers.find((s) => s.name === "oc-401")?.counts.start_failed).toBe(3);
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

  it("rate-limits high-frequency repeated identical failures per server while keeping /api/box/mcp live state and coalescing retry timestamps", async () => {
    // 200 rapid repeats with OpenClaw's rotating "retry after <ISO>" timestamps -> 1 DB insert, 1 DM, 200 live counts.
    for (let i = 0; i < 200; i += 1) {
      now += 1_000;
      const retryAt = new Date(now + 15_000).toISOString();
      watch.observeGatewayOutput(
        `[bundle-mcp] failed to start server "docs" (/nonexistent/docs-mcp): spawn /nonexistent/docs-mcp ENOENT; server unavailable; retry after ${retryAt}. Check server reachability or reload MCP after fixing it.\n`,
      );
    }
    await flush();
    expect(notify).toHaveBeenCalledTimes(1);
    expect(insertEvent).toHaveBeenCalledTimes(1);
    expect(insertEvent.mock.calls[0][0].details).toEqual({
      server: "docs",
      message: expect.stringContaining("spawn /nonexistent/docs-mcp ENOENT"),
    });
    expect(insertEvent.mock.calls[0][0].details.suppressedRepeats).toBeUndefined();

    // /api/box/mcp reader still sees accurate live counts and the latest failure message.
    const reader = createMcpReader({
      readConfig: () => ({ mcp: { servers: { docs: { command: "/nonexistent/docs-mcp" } } } }),
      watch,
      nowFn: () => now,
    });
    const boxView = await reader.read();
    expect(boxView.failing).toBe(1);
    expect(boxView.servers[0]).toMatchObject({
      name: "docs",
      failing: true,
      lastError: { kind: "start_failed", thisLaunch: true, message: expect.stringContaining(new Date(now + 15_000).toISOString()) },
    });
    expect(watch.getState().servers.find((s) => s.name === "docs")?.counts.start_failed).toBe(200);

    // Once cooldown elapses, a fresh failure records again with the suppressed repeat count.
    now += kDefaultEventCooldownMs;
    const afterCooldownRetry = new Date(now + 15_000).toISOString();
    watch.observeGatewayOutput(
      `[bundle-mcp] failed to start server "docs" (/nonexistent/docs-mcp): spawn /nonexistent/docs-mcp ENOENT; server unavailable; retry after ${afterCooldownRetry}. Check server reachability or reload MCP after fixing it.\n`,
    );
    await flush();
    expect(notify).toHaveBeenCalledTimes(1);
    expect(insertEvent).toHaveBeenCalledTimes(2);
    expect(insertEvent.mock.calls[1][0].details).toMatchObject({
      server: "docs",
      suppressed: "already_alerted",
      suppressedRepeats: 199,
    });

    // Startup-grace transient repeats throttle during grace, then immediately record on escalation to alert.
    const graceEvents = [];
    const graceNotify = vi.fn(async () => ({ ok: true }));
    let t = Date.parse("2026-10-25T13:00:00Z");
    const graceWatch = createMcpWatch({ notify: graceNotify, insertEvent: (e) => graceEvents.push(e), now: () => t });
    graceWatch.onGatewayLaunch({ generation: 1, launchedAt: t });
    graceWatch.onGatewayReady({ generation: 1, readyAt: t });
    for (let i = 0; i < 20; i += 1) {
      t += 5_000;
      graceWatch.observeGatewayOutput(
        `[bundle-mcp] failed to start server "grace-srv" (http https://mcp.example.invalid/g): connect ECONNREFUSED 127.0.0.1:4100 (req 550e8400-e29b-41d4-a716-4466554400${String(i).padStart(2, "0")})\n`,
      );
    }
    await flush();
    expect(graceNotify).toHaveBeenCalledTimes(0);
    expect(graceEvents).toHaveLength(1);
    expect(graceEvents[0].details.suppressed).toBe("startup_grace");

    // Past 120s grace (still inside 5m DB cooldown): persists -> alerts immediately AND records DB escalation with suppressedRepeats.
    t += 30_000; // t = +130s from launch
    graceWatch.observeGatewayOutput(
      '[bundle-mcp] failed to start server "grace-srv" (http https://mcp.example.invalid/g): connect ECONNREFUSED 127.0.0.1:4100 (req 6ba7b810-9dad-11d1-80b4-00c04fd430c8)\n',
    );
    await flush();
    expect(graceNotify).toHaveBeenCalledTimes(1);
    expect(graceEvents).toHaveLength(2);
    expect(graceEvents[1].details.suppressed).toBeUndefined();
    expect(graceEvents[1].details.suppressedRepeats).toBe(19);

    // Further repeats after alert are rate-limited again.
    t += 5_000;
    graceWatch.observeGatewayOutput(
      '[bundle-mcp] failed to start server "grace-srv" (http https://mcp.example.invalid/g): connect ECONNREFUSED 127.0.0.1:4100 (req 7ba7b810-9dad-11d1-80b4-00c04fd430c9)\n',
    );
    await flush();
    expect(graceNotify).toHaveBeenCalledTimes(1);
    expect(graceEvents).toHaveLength(2);
  });

  it("records distinct servers and changed error signatures immediately while hard-bounding oscillating and unique-message floods", async () => {
    // Distinct servers failing simultaneously both record immediately.
    watch.observeGatewayOutput('[bundle-mcp] failed to start server "srv-a" (http https://mcp.example.invalid/a): connect ECONNREFUSED 127.0.0.1:4100\n');
    watch.observeGatewayOutput('[bundle-mcp] failed to start server "srv-b" (http https://mcp.example.invalid/b): connect ECONNREFUSED 127.0.0.1:4100\n');
    await flush();
    expect(insertEvent).toHaveBeenCalledTimes(2);

    // Changed error reasons and kinds for the same server record immediately (with no cross-signature suppressedRepeats).
    watch.observeGatewayOutput('[bundle-mcp] failed to start server "srv-a" (http https://mcp.example.invalid/a): connect ECONNREFUSED 127.0.0.1:4100\n');
    expect(insertEvent).toHaveBeenCalledTimes(2); // identical repeat throttled
    watch.observeGatewayOutput('[bundle-mcp] failed to start server "srv-a" (http https://mcp.example.invalid/a): HTTP 403 Forbidden\n');
    watch.observeGatewayOutput('[bundle-mcp] failed to start server "srv-a" (http https://mcp.example.invalid/a): HTTP 502 Bad Gateway\n');
    watch.observeGatewayOutput('[bundle-mcp] connection resolver for server "srv-a" failed with resolver timeout\n');
    await flush();
    expect(insertEvent).toHaveBeenCalledTimes(5);
    expect(notify).toHaveBeenCalledTimes(1); // HTTP 403 triggered immediate auth alert once
    expect(insertEvent.mock.calls[2][0].details.suppressedRepeats).toBeUndefined();
    expect(insertEvent.mock.calls[3][0].details.suppressedRepeats).toBeUndefined();
    expect(insertEvent.mock.calls[4][0].status).toBe("resolver_failed");

    // Oscillating A / B / A / B storm for one server stays bounded to 2 DB rows (one per signature) within cooldown.
    const oscStart = insertEvent.mock.calls.length;
    for (let i = 0; i < 40; i += 1) {
      now += 1_000;
      const err = i % 2 === 0 ? "connect ECONNREFUSED 127.0.0.1:4500" : "connect ETIMEDOUT 127.0.0.1:4500";
      watch.observeGatewayOutput(`[bundle-mcp] failed to start server "srv-osc" (http https://mcp.example.invalid/o): ${err}\n`);
    }
    await flush();
    expect(insertEvent.mock.calls.length - oscStart).toBe(2);

    // Pathological unique-message flood for one server is hard-bounded to kDefaultMaxEventsPerWindow per cooldown window.
    const stormStart = insertEvent.mock.calls.length;
    for (let i = 0; i < 50; i += 1) {
      now += 1_000;
      watch.observeGatewayOutput(`[bundle-mcp] failed to start server "srv-storm" (http https://mcp.example.invalid/s): unique upstream error #${i}\n`);
    }
    await flush();
    expect(insertEvent.mock.calls.length - stormStart).toBe(kDefaultMaxEventsPerWindow);

    // After the cooldown window rolls over, the next failure records and reports the dropped count.
    now += kDefaultEventCooldownMs;
    watch.observeGatewayOutput('[bundle-mcp] failed to start server "srv-storm" (http https://mcp.example.invalid/s): unique upstream error #999\n');
    await flush();
    expect(insertEvent.mock.calls.length - stormStart).toBe(kDefaultMaxEventsPerWindow + 1);
    expect(insertEvent.mock.calls.at(-1)[0].details).toMatchObject({
      server: "srv-storm",
      rateLimitedEvents: 50 - kDefaultMaxEventsPerWindow,
    });

    // Failing or absent notifier still retries notify per #551 while bounding DB inserts.
    const failNotify = vi.fn(async () => ({ ok: false, reason: "transport_down" }));
    const failEvents = [];
    const failWatch = createMcpWatch({ notify: failNotify, insertEvent: (e) => failEvents.push(e), now: () => now });
    failWatch.onGatewayLaunch({ generation: 1 });
    for (let i = 0; i < 5; i += 1) {
      failWatch.observeGatewayOutput('[bundle-mcp] failed to start server "srv-retry-dm" (http https://mcp.example.invalid/r): HTTP 401 Unauthorized\n');
      await flush();
    }
    expect(failNotify).toHaveBeenCalledTimes(5);
    expect(failEvents).toHaveLength(1);
  });

  it("resets DB rate-limiting on server recovery, gateway exit, or new launch while respecting generation/PID fencing", async () => {
    const events = [];
    const fencedNotify = vi.fn(async () => ({ ok: true }));
    let t = Date.parse("2026-10-25T14:00:00Z");
    const fencedWatch = createMcpWatch({ notify: fencedNotify, insertEvent: (e) => events.push(e), now: () => t });
    fencedWatch.onGatewayLaunch({ generation: 2, rootPid: 200, launchedAt: t });
    fencedWatch.onGatewayReady({ generation: 2, readyAt: t + 1_000 });

    // First failure records; immediate repeat is throttled.
    t += 5_000;
    const line = '[bundle-mcp] failed to start server "srv-life" (http https://mcp.example.invalid/l): HTTP 403 Forbidden\n';
    fencedWatch.observeGatewayOutput(line);
    fencedWatch.observeGatewayOutput(line);
    await flush();
    expect(events).toHaveLength(1);

    // Stale-generation exit/launch, mismatched-PID exit, and same-launch ready announcement must NOT clear rate-limiting.
    t += 2_000;
    fencedWatch.onGatewayExit({ generation: 1, pid: 100 });
    fencedWatch.onGatewayExit({ pid: 999 });
    fencedWatch.onGatewayLaunch({ generation: 1, rootPid: 100 });
    fencedWatch.onGatewayLaunch({ generation: 2, rootPid: 200 });
    fencedWatch.observeGatewayOutput(line);
    await flush();
    expect(events).toHaveLength(1);

    // Recovery ("closed" or "recycled") clears that server's rate-limit bucket so a fresh failure records immediately.
    t += 2_000;
    fencedWatch.observeGatewayOutput('[bundle-mcp] server "srv-life" closed; next request reconnects\n');
    fencedWatch.observeGatewayOutput(line);
    await flush();
    expect(events).toHaveLength(2);
    expect(events[1].details.suppressedRepeats).toBeUndefined();

    t += 2_000;
    fencedWatch.observeGatewayOutput(line);
    expect(events).toHaveLength(2); // throttled again after post-recovery record
    fencedWatch.observeGatewayOutput('[bundle-mcp] recycling server "srv-life" after repeated timeouts\n');
    fencedWatch.observeGatewayOutput(line);
    await flush();
    expect(events).toHaveLength(3);

    // Verified current-generation gateway exit clears rate-limiting.
    t += 2_000;
    fencedWatch.onGatewayExit({ generation: 2, pid: 200 });
    fencedWatch.observeGatewayOutput(line);
    await flush();
    expect(events).toHaveLength(4);

    // New gateway launch generation clears rate-limiting and alerts.
    t += 2_000;
    fencedWatch.onGatewayLaunch({ generation: 3, rootPid: 300, launchedAt: t });
    fencedWatch.observeGatewayOutput(line);
    await flush();
    expect(events).toHaveLength(5);
    expect(fencedNotify).toHaveBeenCalledTimes(2);

    // Steady-state post-grace transient blip -> 2nd failure escalates immediately to alert + DB row within cooldown.
    t += 200_000;
    const steadyLine = '[bundle-mcp] failed to start server "srv-steady" (http https://mcp.example.invalid/st): HTTP 502 Bad Gateway\n';
    fencedWatch.observeGatewayOutput(steadyLine);
    t += 10_000;
    fencedWatch.observeGatewayOutput(steadyLine);
    t += 10_000;
    fencedWatch.observeGatewayOutput(steadyLine);
    await flush();
    const steadyEvents = events.filter((e) => e.details?.server === "srv-steady");
    expect(steadyEvents).toHaveLength(2);
    expect(steadyEvents[0].details.suppressed).toBe("transient_retry_pending");
    expect(steadyEvents[1].details.suppressed).toBeUndefined();
    expect(fencedNotify).toHaveBeenCalledTimes(3);

    // Disabling cooldown via eventCooldownMs: 0 preserves per-line recording, and a backward clock jump never wedges.
    const zeroEvents = [];
    const zeroWatch = createMcpWatch({ insertEvent: (e) => zeroEvents.push(e), now: () => t, eventCooldownMs: 0 });
    zeroWatch.observeGatewayOutput(line);
    zeroWatch.observeGatewayOutput(line);
    expect(zeroEvents).toHaveLength(2);

    let clock = 10_000_000;
    const clockEvents = [];
    const clockWatch = createMcpWatch({ insertEvent: (e) => clockEvents.push(e), now: () => clock });
    clockWatch.observeGatewayOutput(line);
    clock -= 5_000; // NTP step backwards
    clockWatch.observeGatewayOutput(line);
    expect(clockEvents).toHaveLength(2);
    clockWatch.stop();
  });

  it("preserves alert escalation after window-cap exhaustion, coalesces timestamps crossing kMaxMessageChars, and enforces LRU/uncapped options", async () => {
    // 1. Exhaust maxEventsPerWindow with distinct startup-grace errors, then escalate past grace -> alert DB row still records (+1 bounded allowance).
    const capEvents = [];
    const capNotify = vi.fn(async () => ({ ok: true }));
    let t = Date.parse("2026-10-25T15:00:00Z");
    const capWatch = createMcpWatch({ notify: capNotify, insertEvent: (e) => capEvents.push(e), now: () => t });
    capWatch.onGatewayLaunch({ generation: 1, launchedAt: t });
    capWatch.onGatewayReady({ generation: 1, readyAt: t });
    for (let i = 0; i < kDefaultMaxEventsPerWindow + 3; i += 1) {
      t += 2_000;
      capWatch.observeGatewayOutput(
        `[bundle-mcp] failed to start server "srv-cap-esc" (http https://mcp.example.invalid/c): transient startup failure #${i}\n`,
      );
    }
    await flush();
    expect(capNotify).toHaveBeenCalledTimes(0);
    expect(capEvents).toHaveLength(kDefaultMaxEventsPerWindow);
    expect(capEvents.every((e) => e.details.suppressed === "startup_grace")).toBe(true);

    // Advance past 120s grace (still inside 5m DB cooldown): escalation records immediately with rateLimitedEvents: 3 and no suppressed tag.
    t += 120_000;
    const escalatedLine =
      '[bundle-mcp] failed to start server "srv-cap-esc" (http https://mcp.example.invalid/c): transient startup failure #0\n';
    capWatch.observeGatewayOutput(escalatedLine);
    await flush();
    expect(capNotify).toHaveBeenCalledTimes(1);
    expect(capEvents).toHaveLength(kDefaultMaxEventsPerWindow + 1);
    expect(capEvents.at(-1).details.suppressed).toBeUndefined();
    expect(capEvents.at(-1).details.rateLimitedEvents).toBe(3);

    // Subsequent repeats of the alerted signature throttle into suppressedRepeats (not rateLimitedEvents) and stay capped.
    t += 5_000;
    capWatch.observeGatewayOutput(escalatedLine);
    capWatch.observeGatewayOutput(escalatedLine);
    await flush();
    expect(capEvents).toHaveLength(kDefaultMaxEventsPerWindow + 1);
    t += kDefaultEventCooldownMs;
    capWatch.observeGatewayOutput(escalatedLine);
    await flush();
    expect(capEvents).toHaveLength(kDefaultMaxEventsPerWindow + 2);
    expect(capEvents.at(-1).details).toMatchObject({
      server: "srv-cap-esc",
      suppressed: "already_alerted",
      suppressedRepeats: 2,
    });
    expect(capEvents.at(-1).details.rateLimitedEvents).toBeUndefined();

    // Unique-message alert storm with failing notifier stays strictly bounded to maxEventsPerWindow + 1 per window.
    const stormEvents = [];
    const stormWatch = createMcpWatch({
      notify: async () => ({ ok: false, reason: "down" }),
      insertEvent: (e) => stormEvents.push(e),
      now: () => t,
    });
    stormWatch.onGatewayLaunch({ generation: 1, launchedAt: t });
    for (let i = 0; i < 20; i += 1) {
      t += 1_000;
      stormWatch.observeGatewayOutput(
        `[bundle-mcp] failed to start server "srv-alert-storm" (http https://mcp.example.invalid/s): HTTP 403 Forbidden variant #${i}\n`,
      );
    }
    await flush();
    expect(stormEvents).toHaveLength(kDefaultMaxEventsPerWindow);

    // 2. Long error whose rotating "retry after <ISO>" timestamp straddles the 300-char kMaxMessageChars boundary still coalesces to 1 row.
    const longEvents = [];
    const longWatch = createMcpWatch({
      insertEvent: (e) => longEvents.push(e),
      getSecrets: () => ["sk-live-secret-value"],
      now: () => t,
    });
    longWatch.onGatewayLaunch({ generation: 1, launchedAt: t });
    const longPrefix = "connect failed on upstream gateway: " + "a".repeat(235) + "; retry after ";
    for (let i = 0; i < 15; i += 1) {
      t += 1_000;
      const retryAt = new Date(t + 15_000).toISOString();
      longWatch.observeGatewayOutput(
        `[bundle-mcp] failed to start server "srv-long-ts" (http https://mcp.example.invalid/l): ${longPrefix}${retryAt}. Check reachability sk-live-secret-value\n`,
      );
    }
    await flush();
    expect(longEvents).toHaveLength(1);
    expect(JSON.stringify(longEvents)).not.toContain("sk-live-secret-value");

    // 3. maxEventsPerWindow: 0 disables the window cap while keeping signature cooldown active and LRU eviction bounded to 16 signatures.
    const lruEvents = [];
    const lruWatch = createMcpWatch({
      insertEvent: (e) => lruEvents.push(e),
      now: () => t,
      maxEventsPerWindow: 0,
    });
    lruWatch.onGatewayLaunch({ generation: 1, launchedAt: t });
    for (let i = 0; i < 17; i += 1) {
      t += 1_000;
      lruWatch.observeGatewayOutput(
        `[bundle-mcp] failed to start server "srv-lru" (http https://mcp.example.invalid/lru): distinct failure #${i}\n`,
      );
    }
    expect(lruEvents).toHaveLength(17);
    // Repeat of #16 (newest, still in 16-slot LRU) is throttled within cooldown.
    lruWatch.observeGatewayOutput(
      '[bundle-mcp] failed to start server "srv-lru" (http https://mcp.example.invalid/lru): distinct failure #16\n',
    );
    expect(lruEvents).toHaveLength(17);
    // Repeat of #0 (oldest, evicted past 16 slots) records again immediately within cooldown.
    lruWatch.observeGatewayOutput(
      '[bundle-mcp] failed to start server "srv-lru" (http https://mcp.example.invalid/lru): distinct failure #0\n',
    );
    expect(lruEvents).toHaveLength(18);

    // 4. Rapid closed/recycled -> start_failed flap loop stays strictly bounded by maxEventsPerWindow (+1 alert allowance).
    const flapEvents = [];
    const flapNotify = vi.fn(async () => ({ ok: true }));
    let flapTime = Date.parse("2026-10-25T16:00:00Z");
    const flapWatch = createMcpWatch({ notify: flapNotify, insertEvent: (e) => flapEvents.push(e), now: () => flapTime });
    flapWatch.onGatewayLaunch({ generation: 1, launchedAt: flapTime });
    flapWatch.onGatewayReady({ generation: 1, readyAt: flapTime });
    for (let i = 0; i < 40; i += 1) {
      flapTime += 5_000;
      const recoveryLine = i % 2 === 0
        ? '[bundle-mcp] server "srv-flap" closed; next request reconnects\n'
        : '[bundle-mcp] recycling server "srv-flap" after repeated timeouts\n';
      flapWatch.observeGatewayOutput(recoveryLine);
      flapWatch.observeGatewayOutput(
        '[bundle-mcp] failed to start server "srv-flap" (http https://mcp.example.invalid/flap): tools/list failed: transport closed\n',
      );
    }
    await flush();
    expect(flapEvents).toHaveLength(kDefaultMaxEventsPerWindow);
    // After the 5m window rolls over, the next flap records and surfaces the dropped count.
    flapTime += kDefaultEventCooldownMs;
    flapWatch.observeGatewayOutput('[bundle-mcp] server "srv-flap" closed; next request reconnects\n');
    flapWatch.observeGatewayOutput(
      '[bundle-mcp] failed to start server "srv-flap" (http https://mcp.example.invalid/flap): tools/list failed: transport closed\n',
    );
    await flush();
    expect(flapEvents).toHaveLength(kDefaultMaxEventsPerWindow + 1);
    expect(flapEvents.at(-1).details.rateLimitedEvents).toBe(40 - kDefaultMaxEventsPerWindow);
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
