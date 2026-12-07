const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");

const kShimPath = path.resolve(__dirname, "../../lib/scripts/systemctl");
const kGatewayPattern = "openclaw[^ ]* gateway";

// Stand-in for `pgrep -f <pattern>`: pgrep -f matches the pattern as an
// extended regex against the full command line, exactly like grep -E.
const grepMatches = (cmdline) => {
  const result = spawnSync("bash", [
    "-c",
    `printf '%s' '${cmdline}' | grep -qE '${kGatewayPattern}'`,
  ]);
  return result.status === 0;
};

describe("lib/scripts/systemctl gateway-process pattern", () => {
  it("uses the release-channel-aware pattern for pgrep and pkill", () => {
    const source = fs.readFileSync(kShimPath, "utf8");

    expect(source).toContain(`pgrep -f "${kGatewayPattern}"`);
    expect(source).toContain(`pkill -TERM -f "${kGatewayPattern}"`);
    expect(source).toContain(`pkill -9 -f "${kGatewayPattern}"`);
    // The literal-space pattern would miss the dev-checkout launch shape.
    expect(source).not.toMatch(/p(grep|kill)[^\n]*-f "openclaw gateway"/);
  });

  it("matches both pinned-npm and dev-checkout gateway command lines", () => {
    const matching = [
      "/app/node_modules/.bin/openclaw gateway run",
      "node /data/openclaw/openclaw.mjs gateway run",
      "openclaw gateway run",
    ];
    for (const cmdline of matching) {
      expect(grepMatches(cmdline), `should match: ${cmdline}`).toBe(true);
    }
  });

  it("does not match unrelated gateway-ish command lines", () => {
    const nonMatching = [
      "node something-else gateway run",
      "node /data/other/tool.mjs gateway run",
    ];
    for (const cmdline of nonMatching) {
      expect(grepMatches(cmdline), `should NOT match: ${cmdline}`).toBe(false);
    }
  });

  it("status action invokes pgrep -f with the exact pattern and reports active", () => {
    const fakeBinDir = fs.mkdtempSync(path.join(os.tmpdir(), "systemctl-shim-bin-"));
    const argsFile = path.join(fakeBinDir, "pgrep-args.txt");
    const fakePgrep = path.join(fakeBinDir, "pgrep");
    fs.writeFileSync(
      fakePgrep,
      `#!/bin/sh\nprintf '%s\\n' "$@" > "\${PGREP_ARGS_FILE}"\nexit 0\n`,
    );
    fs.chmodSync(fakePgrep, 0o755);

    const result = spawnSync("bash", [kShimPath, "status", "openclaw-gateway.service"], {
      env: {
        ...process.env,
        PATH: `${fakeBinDir}:${process.env.PATH}`,
        PGREP_ARGS_FILE: argsFile,
      },
      encoding: "utf8",
    });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("● openclaw-gateway.service");
    expect(result.stdout).toContain("Active: active");
    const recordedArgs = fs
      .readFileSync(argsFile, "utf8")
      .split("\n")
      .filter((line) => line !== "");
    expect(recordedArgs).toEqual(["-f", kGatewayPattern]);
  });

  it("status action reports inactive with exit 3 when no gateway process matches", () => {
    const fakeBinDir = fs.mkdtempSync(path.join(os.tmpdir(), "systemctl-shim-bin-"));
    const fakePgrep = path.join(fakeBinDir, "pgrep");
    fs.writeFileSync(fakePgrep, "#!/bin/sh\nexit 1\n");
    fs.chmodSync(fakePgrep, 0o755);

    const result = spawnSync("bash", [kShimPath, "status", "openclaw-gateway.service"], {
      env: { ...process.env, PATH: `${fakeBinDir}:${process.env.PATH}` },
      encoding: "utf8",
    });

    expect(result.status).toBe(3);
    expect(result.stdout).toContain("● openclaw-gateway.service");
    expect(result.stdout).toContain("Active: inactive (dead)");
  });
});

describe("lib/scripts/systemctl unit scoping", () => {
  const makeInstrumentedShimEnv = ({ pgrepExit = 0 } = {}) => {
    const fakeBinDir = fs.mkdtempSync(path.join(os.tmpdir(), "systemctl-shim-iso-"));
    const logFile = path.join(fakeBinDir, "calls.log");
    const writeStub = (name, exitCode = 0) => {
      const binPath = path.join(fakeBinDir, name);
      fs.writeFileSync(
        binPath,
        `#!/bin/sh\nprintf '%s' "${name}" >> "${logFile}"\nfor a in "$@"; do printf ' |%s|' "$a" >> "${logFile}"; done\nprintf '\\n' >> "${logFile}"\nexit ${exitCode}\n`,
      );
      fs.chmodSync(binPath, 0o755);
    };
    writeStub("pkill", 0);
    writeStub("pgrep", pgrepExit);
    writeStub("sleep", 0);
    writeStub("rm", 0);
    const run = (args) => {
      const result = spawnSync("bash", [kShimPath, ...args], {
        env: { ...process.env, PATH: `${fakeBinDir}:${process.env.PATH}` },
        encoding: "utf8",
      });
      const calls = fs.existsSync(logFile)
        ? fs.readFileSync(logFile, "utf8").split("\n").filter(Boolean)
        : [];
      return { result, calls };
    };
    return { run, fakeBinDir };
  };

  it("rejects non-gateway units (tailscaled, cron, docker, unknown) without killing OpenClaw or removing lock/pid files", () => {
    const cases = [
      ["restart", "tailscaled.service"],
      ["--no-block", "restart", "tailscaled.service"],
      ["restart", "--no-block", "tailscaled.service"],
      ["--system", "stop", "cron.service"],
      ["reload", "docker.service"],
      ["try-restart", "tailscaled.service"],
      ["start", "tailscaled.service"],
      ["status", "tailscaled.service"],
      ["is-active", "tailscaled.service"],
      ["--user", "-q", "is-active", "my-unit"],
      ["enable", "--runtime", "tailscaled.service"],
      ["reset-failed", "tailscaled.service"],
      ["restart", "openclaw-gateway-foo.timer"],
      ["restart", "openclaw-gateway-.service"],
      ["restart", "openclaw-gateway.service", "tailscaled.service"],
    ];

    for (const args of cases) {
      const { run } = makeInstrumentedShimEnv();
      const { result, calls } = run(args);
      expect(result.status, `args=${args.join(" ")}`).toBe(1);
      expect(result.stderr, `args=${args.join(" ")}`).toMatch(/systemctl shim: unsupported unit '/);
      expect(calls, `args=${args.join(" ")} must not invoke pkill/pgrep/sleep/rm`).toEqual([]);
    }
  });

  it("rejects missing unit on restart/stop/start/is-active without killing OpenClaw", () => {
    for (const args of [["restart"], ["--user", "stop"], ["start"], ["is-active"], ["--no-block", "restart"]]) {
      const { run } = makeInstrumentedShimEnv();
      const { result, calls } = run(args);
      expect(result.status, `args=${args.join(" ")}`).toBe(1);
      expect(result.stderr, `args=${args.join(" ")}`).toMatch(/systemctl shim: missing unit/);
      expect(calls).toEqual([]);
    }
  });

  it("allows bare systemctl --user status and daemon-reload for OpenClaw availability checks", () => {
    const { run } = makeInstrumentedShimEnv();
    const statusRes = run(["--user", "status"]);
    expect(statusRes.result.status).toBe(0);
    expect(statusRes.result.stdout).toContain("user-session");
    expect(statusRes.calls).toEqual([]);

    const reloadRes = run(["--user", "daemon-reload"]);
    expect(reloadRes.result.status).toBe(0);
    expect(reloadRes.calls).toEqual([]);

    for (const roArgs of [
      ["--version"],
      ["--help"],
      ["--help", "restart", "openclaw-gateway.service"],
      ["--user", "list-units", "--all", "--type=service", "--plain", "--no-legend"],
      ["--user", "list-unit-files", "--type=service"],
      ["--user", "show-environment"],
      ["--user", "show", "openclaw-gateway.service", "--no-page", "--property", "LoadState"],
    ]) {
      const roRes = run(roArgs);
      expect(roRes.result.status, `args=${roArgs.join(" ")}`).toBe(0);
      expect(roRes.calls, `args=${roArgs.join(" ")} must not signal processes`).toEqual([]);
    }
  });

  it("rejects remote targeting and unknown options (--host, --machine, --root) without killing the local gateway", () => {
    const cases = [
      ["-H", "remote.host", "restart", "openclaw-gateway.service"],
      ["--host=remote.host", "restart", "openclaw-gateway.service"],
      ["-M", "other-container", "stop", "openclaw-gateway.service"],
      ["--machine=other-container", "reload", "openclaw-gateway.service"],
      ["--root=/mnt/other", "restart", "openclaw-gateway.service"],
      ["--unknown-flag", "restart", "openclaw-gateway.service"],
    ];
    for (const args of cases) {
      const { run } = makeInstrumentedShimEnv();
      const { result, calls } = run(args);
      expect(result.status, `args=${args.join(" ")}`).toBe(1);
      expect(result.stderr, `args=${args.join(" ")}`).toMatch(/systemctl shim: unsupported option/);
      expect(calls, `args=${args.join(" ")} must not kill local gateway`).toEqual([]);
    }
  });

  it("allows valid OpenClaw and AlphaClaw gateway units with flags before or after the verb", () => {
    const validUnits = [
      "openclaw",
      "openclaw.service",
      "openclaw-gateway",
      "openclaw-gateway.service",
      "openclaw-gateway-dev",
      "openclaw-gateway-dev.service",
      "alphaclaw",
      "alphaclaw.service",
    ];

    for (const unit of validUnits) {
      const { run } = makeInstrumentedShimEnv();
      const { result, calls } = run(["--user", "restart", "--no-block", unit]);
      expect(result.status, `unit=${unit}`).toBe(0);
      expect(calls).toEqual([
        `pkill |-TERM| |-f| |${kGatewayPattern}|`,
        "sleep |1|",
        `pkill |-9| |-f| |${kGatewayPattern}|`,
        "rm |-f| |/data/.openclaw/gateway.lock| |/data/.openclaw/gateway.pid|",
      ]);
    }

    const { run: runQuiet } = makeInstrumentedShimEnv({ pgrepExit: 0 });
    const quietRes = runQuiet(["--user", "-q", "is-active", "openclaw-gateway.service"]);
    expect(quietRes.result.status).toBe(0);
    expect(quietRes.result.stdout).toBe("");
    expect(quietRes.calls).toEqual([`pgrep |-f| |${kGatewayPattern}|`]);

    const { run: runEnable } = makeInstrumentedShimEnv();
    const enableRes = runEnable(["--user", "enable", "--runtime", "openclaw-gateway.service"]);
    expect(enableRes.result.status).toBe(0);
    expect(enableRes.calls).toEqual([]);
  });
});
