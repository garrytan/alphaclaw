// LIVE TIER — deferred idle-restart RPC contract against the REAL pinned
// OpenClaw gateway (GST-6700):
//   1. Boots a real loopback OpenClaw gateway from package.json's pinned build.
//   2. Waits for /readyz === 200 and OpenClaw's post-ready startup root work
//      (cron:maintenance, startup:session-resume, runtime:worktree-cleanup,
//      startup:sidecars.restart-sentinel, etc.) to finish, failing immediately
//      if any non-active_work blocker (e.g. recent_human_activity) appears.
//   3. Verifies readDeferredRestartProbe() settles quiet:true with the full
//      600_000 ms (10-minute) quiet window and exact preflight counts.
//   4. Creates real active, archived, and pinned sessions on the live gateway
//      and proves OpenClaw 2026.12.4's sessions.list (archived:"all",
//      sortBy:"activity", rowMode:"compact") paginates chronologically across
//      active and archived partitions without pin-first reordering, and causes
//      readDeferredRestartProbe() to block with recent_human_activity.

const fs = require("fs");
const net = require("net");
const path = require("path");
const { spawn, execFile } = require("child_process");

const {
  kLiveEnabled,
  mkTemp,
  scrubTestRunnerEnv,
  waitFor,
} = require("./live-helpers");
const { describeExecutingBuild } = require("../../lib/server/openclaw-build");
const { withOpenclawStartupEnv } = require("../../lib/server/openclaw-runtime-env");
const {
  computeSessionActivityTimestamp,
  extractTranscriptMessageTimestampMs,
  isOpenClawBackgroundArtifactMessage,
  kTranscriptTailLimit,
  readDeferredRestartProbe,
} = require("../../lib/server/gateway-activity");
const { callGateway } = require("../../lib/server/gateway-call");

const describeLive = kLiveEnabled ? describe : describe.skip;
const kTestTimeoutMs = 5 * 60 * 1000;

const pickFreePort = () =>
  new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });

describeLive("live: deferred idle-restart preflight & sessions.list RPC contract", () => {
  let pinBin;

  beforeAll(() => {
    const build = describeExecutingBuild({ installDir: path.resolve(__dirname, "../..") });
    expect(build?.version).toBe(require("../../package.json").dependencies.openclaw);
    pinBin = build.bin;
  });

  it(
    "parses live sessions.list (archived:all, sortBy:activity, compact) and gateway.restart.preflight via readDeferredRestartProbe",
    async () => {
      const rootDir = mkTemp("alphaclaw-live-deferred-");
      const openclawDir = path.join(rootDir, ".openclaw");
      fs.mkdirSync(path.join(openclawDir, "state"), { recursive: true });
      const port = await pickFreePort();
      const token = "live-deferred-test-token-12345";
      fs.writeFileSync(
        path.join(openclawDir, "openclaw.json"),
        JSON.stringify(
          {
            gateway: {
              mode: "local",
              bind: "loopback",
              port,
              auth: { mode: "token", token },
            },
          },
          null,
          2,
        ),
      );
      const env = withOpenclawStartupEnv({
        ...scrubTestRunnerEnv(),
        HOME: rootDir,
        OPENCLAW_HOME: rootDir,
        OPENCLAW_CONFIG_PATH: path.join(openclawDir, "openclaw.json"),
        OPENCLAW_STATE_DIR: openclawDir,
        XDG_CONFIG_HOME: openclawDir,
        OPENCLAW_NO_AUTO_UPDATE: "1",
        OPENCLAW_GATEWAY_PORT: String(port),
        OPENCLAW_GATEWAY_TOKEN: token,
      });

      const child = spawn(process.execPath, [pinBin, "gateway", "run", "--port", String(port)], {
        env,
        stdio: "pipe",
      });
      let output = "";
      child.stdout.on("data", (c) => (output += c.toString()));
      child.stderr.on("data", (c) => (output += c.toString()));

      try {
        await waitFor(
          async () => {
            try {
              const r = await fetch(`http://127.0.0.1:${port}/readyz`);
              return r.status === 200;
            } catch {
              return false;
            }
          },
          180_000,
          `live gateway /readyz 200 (tail: ${output.slice(-300)})`,
        );

        // Adapter matching AlphaClaw's clawCmd(cmdString, { timeoutMs }) shape
        // (gateway-call.js shell-escapes args into a single command string).
        const tokenizeShellSingleQuoted = (str) => {
          const out = [];
          let cur = "";
          let inSingle = false;
          for (let i = 0; i < str.length; i += 1) {
            const ch = str[i];
            if (inSingle) {
              if (ch === "'" && str.slice(i, i + 4) === "'\\''") {
                cur += "'";
                i += 3;
              } else if (ch === "'") {
                inSingle = false;
              } else {
                cur += ch;
              }
            } else if (ch === "'") {
              inSingle = true;
            } else if (/\s/.test(ch)) {
              if (cur) { out.push(cur); cur = ""; }
            } else {
              cur += ch;
            }
          }
          if (cur) out.push(cur);
          return out;
        };
        const clawCmd = (cmdStr, { timeoutMs = 15_000 } = {}) =>
          new Promise((resolve) => {
            const argv = Array.isArray(cmdStr) ? cmdStr : tokenizeShellSingleQuoted(String(cmdStr));
            execFile(
              process.execPath,
              [pinBin, ...argv],
              { env, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 },
              (error, stdout, stderr) => {
                resolve({
                  ok: !error,
                  code: error?.code ?? 0,
                  stdout: String(stdout || ""),
                  stderr: String(stderr || ""),
                });
              },
            );
          });

        // OpenClaw 2026.12.4 runs bounded post-ready startup root work for ~2-6s after
        // /readyz turns 200 (startup:session-resume, cron:maintenance, runtime:worktree-cleanup,
        // startup:sidecars.restart-sentinel, idle-task) which gateway.restart.preflight reports
        // as active rootRequests. Wait ONLY while blockedBy is strictly ["active_work"] with
        // no human activity; fail immediately on any unexpected blocker or transport failure.
        let probe = null;
        await waitFor(
          async () => {
            probe = await readDeferredRestartProbe(
              {
                clawCmd,
                isGatewayRunning: async () => true,
                isOnboarded: () => true,
                getChatActivityCounts: () => ({ live: 0 }),
              },
              { quietMs: 600_000, timeoutMs: 30_000 },
            );
            if (!probe.available) {
              throw new Error(`probe unexpectedly unavailable: ${JSON.stringify(probe)}`);
            }
            const unexpectedBlockers = probe.blockedBy.filter((b) => b !== "active_work");
            if (unexpectedBlockers.length > 0 || probe.lastHumanInteractionAt !== null) {
              throw new Error(`unexpected non-startup blocker on fresh gateway: ${JSON.stringify(probe)}`);
            }
            return probe.quiet;
          },
          60_000,
          () => `idle live gateway deferred-restart probe (last: ${JSON.stringify(probe)})`,
        );

        expect(probe.available, JSON.stringify(probe)).toBe(true);
        expect(probe.quiet, JSON.stringify(probe)).toBe(true);
        expect(probe.blockedBy, JSON.stringify(probe)).toEqual([]);
        expect(probe.preflightActiveWorkCount).toBe(0);
        expect(probe.sessionActiveRunCount).toBe(0);
        expect(probe.chatBridgeLiveCount).toBe(0);
        expect(probe.lastHumanInteractionAt).toBeNull();
        expect(probe.quietRemainingMs).toBe(0);
        expect(probe.preflightCounts).toEqual(expect.objectContaining({ totalActive: 0 }));
        expect(probe.probeTransport).toBe("cli");

        // Live proof of OpenClaw 2026.12.4 sessions.list pagination contract:
        // Create 3 real sessions spaced in time: (1) an older pinned active session,
        // (2) a middle archived session, and (3) a newest active unarchived human session.
        // Under archived:"all" + sortBy:"activity", OpenClaw must merge active + archived
        // partitions chronologically by sessionActivityTimestamp without pin-first reordering
        // and without pushing updatedAt-only sessions (no lastInteractionAt) to the end.
        const kOldPinned = "agent:main:telegram:dm:live-old-pinned";
        const kMidArchived = "agent:main:telegram:dm:live-mid-archived";
        const kNewActive = "agent:main:telegram:dm:live-new-active";

        const create1 = await callGateway(clawCmd, "sessions.create", { key: kOldPinned }, { timeoutMs: 15_000 });
        expect(create1.ok, JSON.stringify(create1)).toBe(true);
        const pin1 = await callGateway(clawCmd, "sessions.patch", { key: kOldPinned, pinned: true }, { timeoutMs: 15_000 });
        expect(pin1.ok, JSON.stringify(pin1)).toBe(true);

        // gstack-timing-ok: space session creation timestamps on real OpenClaw clock
        await new Promise((r) => setTimeout(r, 40));
        const create2 = await callGateway(clawCmd, "sessions.create", { key: kMidArchived }, { timeoutMs: 15_000 });
        expect(create2.ok, JSON.stringify(create2)).toBe(true);
        const midSessionId = create2.body?.sessionId || create2.body?.entry?.sessionId;
        expect(midSessionId, JSON.stringify(create2.body)).toBeTruthy();
        const arch2 = await callGateway(
          clawCmd,
          "sessions.patch",
          { key: kMidArchived, expectedSessionId: midSessionId, archived: true },
          { timeoutMs: 15_000 },
        );
        expect(arch2.ok, JSON.stringify(arch2)).toBe(true);

        // gstack-timing-ok: space session creation timestamps on real OpenClaw clock
        await new Promise((r) => setTimeout(r, 40));
        const create3 = await callGateway(clawCmd, "sessions.create", { key: kNewActive }, { timeoutMs: 15_000 });
        expect(create3.ok, JSON.stringify(create3)).toBe(true);

        // Paginate with limit:2 across archived:"all" + sortBy:"activity"
        const page1 = await callGateway(
          clawCmd,
          "sessions.list",
          { includeGlobal: true, includeUnknown: true, archived: "all", sortBy: "activity", limit: 2, offset: 0, rowMode: "compact" },
          { timeoutMs: 15_000 },
        );
        expect(page1.ok, JSON.stringify(page1)).toBe(true);
        expect(page1.body.sessions.length).toBe(2);
        expect(page1.body.hasMore).toBe(true);
        expect(page1.body.nextOffset).toBe(2);

        const page2 = await callGateway(
          clawCmd,
          "sessions.list",
          { includeGlobal: true, includeUnknown: true, archived: "all", sortBy: "activity", limit: 2, offset: page1.body.nextOffset, rowMode: "compact" },
          { timeoutMs: 15_000 },
        );
        expect(page2.ok, JSON.stringify(page2)).toBe(true);
        const combined = [...page1.body.sessions, ...page2.body.sessions];
        const keys = combined.map((r) => r.key);
        expect(keys).toEqual(expect.arrayContaining([kNewActive, kMidArchived, kOldPinned]));

        // Verify strict monotonic non-increasing sessionActivityTimestamp across pages
        // and that the newest active session sorts ahead of the older pinned session.
        const tsList = combined.map(computeSessionActivityTimestamp);
        for (let i = 1; i < tsList.length; i += 1) {
          expect(tsList[i], JSON.stringify({ keys, tsList })).toBeLessThanOrEqual(tsList[i - 1]);
        }
        expect(keys.indexOf(kNewActive), JSON.stringify({ keys, tsList })).toBeLessThan(keys.indexOf(kOldPinned));

        // Live proof of OpenClaw 2026.12.4 sessions.get transcript-tail contract:
        // 1. Newly created session has an empty transcript ({ messages: [] }), so
        //    readDeferredRestartProbe fails closed and blocks with recent_human_activity.
        const emptyTail = await callGateway(
          clawCmd,
          "sessions.get",
          { key: kNewActive, limit: kTranscriptTailLimit },
          { timeoutMs: 15_000 },
        );
        expect(emptyTail.ok, JSON.stringify(emptyTail)).toBe(true);
        expect(Array.isArray(emptyTail.body?.messages), JSON.stringify(emptyTail.body)).toBe(true);
        expect(emptyTail.body.messages).toEqual([]);

        const busyProbe = await readDeferredRestartProbe(
          {
            clawCmd,
            isGatewayRunning: async () => true,
            isOnboarded: () => true,
            getChatActivityCounts: () => ({ live: 0 }),
          },
          { quietMs: 600_000, timeoutMs: 30_000 },
        );
        expect(busyProbe.available, JSON.stringify(busyProbe)).toBe(true);
        expect(busyProbe.quiet, JSON.stringify(busyProbe)).toBe(false);
        expect(busyProbe.blockedBy, JSON.stringify(busyProbe)).toContain("recent_human_activity");
        expect(busyProbe.lastHumanInteractionAt).toBeGreaterThan(0);
        expect(busyProbe.quietRemainingMs).toBeGreaterThan(0);

        // 2. Inject a real gateway assistant message and confirm sessions.get returns
        //    { messages: [...] } preserving role, provider, model, numeric ms timestamp,
        //    and __openclaw.seq, and that gateway-injected is NOT misclassified as a
        //    background-result/delivery-mirror artifact.
        const injected = await callGateway(
          clawCmd,
          "chat.inject",
          { sessionKey: kNewActive, message: "live transcript contract verification" },
          { timeoutMs: 15_000 },
        );
        expect(injected.ok, JSON.stringify(injected)).toBe(true);

        const populatedTail = await callGateway(
          clawCmd,
          "sessions.get",
          { key: kNewActive, limit: kTranscriptTailLimit },
          { timeoutMs: 15_000 },
        );
        expect(populatedTail.ok, JSON.stringify(populatedTail)).toBe(true);
        expect(Array.isArray(populatedTail.body?.messages), JSON.stringify(populatedTail.body)).toBe(true);
        expect(populatedTail.body.messages.length).toBeGreaterThanOrEqual(1);
        const liveMsg = populatedTail.body.messages[populatedTail.body.messages.length - 1];
        expect(liveMsg.role).toBe("assistant");
        expect(liveMsg.provider).toBe("openclaw");
        expect(liveMsg.model).toBe("gateway-injected");
        expect(typeof liveMsg.timestamp).toBe("number");
        const expectedLiveTs = Math.max(
          liveMsg.timestamp,
          Number(liveMsg.__openclaw?.recordTimestampMs) || 0,
        );
        expect(extractTranscriptMessageTimestampMs(liveMsg)).toBe(expectedLiveTs);
        expect(liveMsg.__openclaw?.seq).toBe(1);
        expect(isOpenClawBackgroundArtifactMessage(liveMsg)).toBe(false);

        const postInjectProbe = await readDeferredRestartProbe(
          {
            clawCmd,
            isGatewayRunning: async () => true,
            isOnboarded: () => true,
            getChatActivityCounts: () => ({ live: 0 }),
          },
          { quietMs: 600_000, timeoutMs: 30_000 },
        );
        expect(postInjectProbe.available, JSON.stringify(postInjectProbe)).toBe(true);
        expect(postInjectProbe.quiet, JSON.stringify(postInjectProbe)).toBe(false);
        expect(postInjectProbe.blockedBy, JSON.stringify(postInjectProbe)).toContain("recent_human_activity");

        // 3. Reset the same session key and inject a fresh post-reset message; confirm
        //    readDeferredRestartProbe stays fail-closed (never discounts a post-reset short tail).
        const resetRes = await callGateway(
          clawCmd,
          "sessions.reset",
          { key: kNewActive, reason: "reset" },
          { timeoutMs: 15_000 },
        );
        expect(resetRes.ok, JSON.stringify(resetRes)).toBe(true);

        const postResetInject = await callGateway(
          clawCmd,
          "chat.inject",
          { sessionKey: kNewActive, message: "post-reset contract check" },
          { timeoutMs: 15_000 },
        );
        expect(postResetInject.ok, JSON.stringify(postResetInject)).toBe(true);

        const postResetTail = await callGateway(
          clawCmd,
          "sessions.get",
          { key: kNewActive, limit: kTranscriptTailLimit },
          { timeoutMs: 15_000 },
        );
        expect(postResetTail.ok, JSON.stringify(postResetTail)).toBe(true);
        expect(Array.isArray(postResetTail.body?.messages)).toBe(true);
        expect(postResetTail.body.messages.length).toBeGreaterThanOrEqual(1);
        expect(postResetTail.body.messages.length).toBeLessThanOrEqual(2);
        expect(postResetTail.body.messages[0]?.__openclaw?.seq).toBe(1);
        expect(JSON.stringify(postResetTail.body.messages)).toContain("post-reset contract check");
        expect(JSON.stringify(postResetTail.body.messages)).not.toContain("live transcript contract verification");

        const postResetProbe = await readDeferredRestartProbe(
          {
            clawCmd,
            isGatewayRunning: async () => true,
            isOnboarded: () => true,
            getChatActivityCounts: () => ({ live: 0 }),
          },
          { quietMs: 600_000, timeoutMs: 30_000 },
        );
        expect(postResetProbe.available, JSON.stringify(postResetProbe)).toBe(true);
        expect(postResetProbe.quiet, JSON.stringify(postResetProbe)).toBe(false);
        expect(postResetProbe.blockedBy, JSON.stringify(postResetProbe)).toContain("recent_human_activity");
      } finally {
        if (!child.killed) {
          try {
            child.kill("SIGTERM");
          } catch {}
          await new Promise((r) => setTimeout(r, 500));
          try {
            if (!child.killed) child.kill("SIGKILL");
          } catch {}
        }
      }
    },
    kTestTimeoutMs,
  );
});
