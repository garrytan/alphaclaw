// LIVE TIER — deferred idle-restart RPC contract against the REAL pinned
// OpenClaw gateway (GST-6700):
//   1. Boots a real loopback OpenClaw gateway from package.json's pinned build.
//   2. Drives lib/server/gateway-activity.js's real readDeferredRestartProbe()
//      against the live gateway (paginated sessions.list with archived:"all" +
//      rowMode:"compact", followed LAST by gateway.restart.preflight).
//   3. Verifies exact OpenClaw preflight counts + quiet verdict with zero
//      mocking so upstream OpenClaw RPC drift is caught immediately.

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
const { readDeferredRestartProbe } = require("../../lib/server/gateway-activity");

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
    "parses live sessions.list (archived:all, compact) and gateway.restart.preflight via readDeferredRestartProbe",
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

        // Gateway /readyz can turn 200 slightly before startup tasks settle on loaded CI runners;
        // wait briefly for the freshly-booted idle gateway to settle quiet before asserting the contract.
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
            return probe.available && probe.quiet;
          },
          45_000,
          () => `idle live gateway deferred-restart probe (last: ${JSON.stringify(probe)})`,
        );

        expect(probe.available, JSON.stringify(probe)).toBe(true);
        expect(probe.quiet, JSON.stringify(probe)).toBe(true);
        expect(probe.blockedBy, JSON.stringify(probe)).toEqual([]);
        expect(probe.preflightActiveWorkCount).toBe(0);
        expect(probe.sessionActiveRunCount).toBe(0);
        expect(probe.chatBridgeLiveCount).toBe(0);
        expect(probe.preflightCounts).toEqual(expect.objectContaining({ totalActive: 0 }));
        expect(probe.probeTransport).toBe("cli");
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
