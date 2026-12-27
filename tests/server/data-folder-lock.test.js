const { spawn, spawnSync } = require("child_process");
const { once } = require("events");
const fs = require("fs");
const net = require("net");
const os = require("os");
const path = require("path");

const kRepo = path.resolve(__dirname, "..", "..");
const kLockModule = path.join(kRepo, "lib", "server", "data-folder-lock.js");
const kServer = path.join(kRepo, "lib", "server.js");
const kBin = path.join(kRepo, "bin", "alphaclaw.js");

// An owner that listens and then never answers HTTP.
const kSilentOwner = `
const [lockModule, rootDir] = process.argv.slice(1);
require(lockModule).lockDataFolderOrExit(rootDir);
const server = require("http").createServer(() => {});
server.listen(0, "127.0.0.1", () => {
  console.log("locked");
});
`;

// Waits for a line on stdin, tries the folder, and keeps it until killed.
const kContender = `
const [lockModule, rootDir, timeoutMs] = process.argv.slice(1);
const { lockDataFolderOrExit } = require(lockModule);
process.stdin.once("data", () => {
  console.log("waiting");
  const started = Date.now();
  lockDataFolderOrExit(rootDir, { timeoutMs: Number(timeoutMs) });
  console.log("locked " + (Date.now() - started));
  process.stdin.on("data", () => setTimeout(() => process.exit(0), 1000));
});
console.log("ready");
`;

// The bin tests must reach \`start\` on every host and run no shell command.
const kStartPreload = `
Object.defineProperty(process, "platform", { value: "linux" });
Object.defineProperty(process.versions, "node", { value: "24.24.0" });
require("child_process").execSync = () => "";
`;

describe("server/data-folder-lock", () => {
  let tmp;
  let dir;
  let env;
  let children;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "alphaclaw-lock-"));
    dir = path.join(tmp, "data");
    const home = path.join(tmp, "home");
    fs.mkdirSync(home);
    env = {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      ALPHACLAW_ROOT_DIR: dir,
      ALPHACLAW_BIND_HOST: "127.0.0.1",
      ALPHACLAW_GIT_SHIM_PATH: path.join(tmp, "shim", "git"),
      ALPHACLAW_GIT_ASKPASS_PATH: path.join(tmp, "shim", "askpass.sh"),
      ALPHACLAW_OPENCLAW_WRAPPER_PATH: path.join(tmp, "shim", "openclaw"),
      ALPHACLAW_PROFILE_SNIPPET_PATH: path.join(tmp, "shim", "profile.sh"),
      ALPHACLAW_SKIP_SYSTEM_CRON_INSTALL: "1",
      SETUP_PASSWORD: "test-password",
    };
    children = [];
  });

  afterEach(async () => {
    await Promise.all(children.map((child) => child.kill()));
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  const run = (args, extraEnv = {}) => {
    const proc = spawn(process.execPath, args, { env: { ...env, ...extraEnv }, cwd: tmp });
    let output = "";
    proc.stdout.on("data", (chunk) => (output += chunk));
    proc.stderr.on("data", (chunk) => (output += chunk));
    const exited = once(proc, "close").then(([code]) => code);
    const child = {
      output: () => output,
      exited,
      send: () => proc.stdin.write("\n"),
      kill: () => {
        proc.kill("SIGKILL");
        return exited;
      },
      /** The first match, or a failure that shows what the process printed instead. */
      until: (pattern, timeoutMs = 20000) =>
        new Promise((resolve, reject) => {
          const fail = () => reject(new Error(`no ${pattern} in output:\n${output}`));
          const timer = setTimeout(fail, timeoutMs);
          const check = () => {
            const match = pattern.exec(output);
            if (!match) return;
            clearTimeout(timer);
            resolve(match);
          };
          proc.stdout.on("data", check);
          proc.stderr.on("data", check);
          exited.then(() => {
            check();
            clearTimeout(timer);
            fail();
          });
          check();
        }),
    };
    children.push(child);
    return child;
  };

  const exitCode = async (child, timeoutMs = 20000) => {
    let timer;
    const late = new Promise((resolve) => {
      timer = setTimeout(() => resolve("still running"), timeoutMs);
    });
    const code = await Promise.race([child.exited, late]);
    clearTimeout(timer);
    return code;
  };

  const startOwner = async () => {
    const owner = run(["-e", kSilentOwner, kLockModule, dir]);
    await owner.until(/locked/);
    return owner;
  };

  const contender = async (rootDir = dir, timeoutMs = 500) => {
    const child = run(["-e", kContender, kLockModule, rootDir, String(timeoutMs)]);
    await child.until(/ready/);
    return child;
  };

  const freePort = async () => {
    const probe = net.createServer().listen(0, "127.0.0.1");
    await once(probe, "listening");
    const { port } = probe.address();
    await new Promise((resolve) => probe.close(resolve));
    return String(port);
  };

  /** Every entry under `root` with what would change if something wrote to it. */
  const snapshot = (root) =>
    fs.readdirSync(root, { recursive: true }).sort().map((name) => {
      const stat = fs.lstatSync(path.join(root, name));
      return stat.isDirectory() ? name : `${name} ${stat.size} ${stat.mtimeMs}`;
    });

  const startArgs = () => {
    const preload = path.join(tmp, "start-preload.js");
    fs.writeFileSync(preload, kStartPreload);
    return ["--require", preload, kBin, "start"];
  };

  it.each([
    ["the server", () => [kServer]],
    ["bin start", startArgs],
  ])(
    "refuses %s while a silent owner lives, and writes nothing",
    async (_name, args) => {
      await startOwner();
      const before = snapshot(dir);
      const newcomer = run(args(), { PORT: await freePort() });
      expect(await exitCode(newcomer)).toBe(1);
      expect(newcomer.output()).toContain(`already uses ${dir}`);
      expect(snapshot(dir)).toEqual(before);
      expect(fs.readdirSync(env.HOME)).toEqual([]);
    },
    60000,
  );

  // bin start takes the folder and then loads the server, which asks again in the same process.
  it.each([
    ["the server", () => [kServer]],
    ["bin start", startArgs],
  ])("lets %s hold a free folder while it runs", async (_name, args) => {
    const port = await freePort();
    const server = run(args(), { PORT: port });
    await server.until(/Awaiting onboarding/, 60000);
    if (process.platform !== "win32") {
      expect(fs.statSync(path.join(dir, "alphaclaw.lock")).mode & 0o777).toBe(0o600);
    }
    const late = await contender();
    late.send();
    expect(await exitCode(late)).toBe(1);
  }, 90000);

  it("gives the folder to the next start at once after the owner is killed", async () => {
    const owner = await startOwner();
    await owner.kill();
    const next = await contender(dir, 5000);
    next.send();
    const [, waited] = await next.until(/locked (\d+)/);
    expect(Number(waited)).toBeLessThan(2000);
  });

  it("waits for an owner that is about to exit, as after an update", async () => {
    const owner = await contender();
    owner.send();
    await owner.until(/locked/);
    const next = await contender(dir, 10000);
    next.send();
    await next.until(/waiting/);
    owner.send();
    const [, waited] = await next.until(/locked (\d+)/);
    expect(Number(waited)).toBeGreaterThanOrEqual(500);
    expect(await exitCode(owner)).toBe(0);
  });

  it("leaves the folder to exactly one of two starts at the same moment", async () => {
    for (let round = 0; round < 8; round += 1) {
      const rootDir = path.join(tmp, `round-${round}`);
      const pair = await Promise.all([contender(rootDir), contender(rootDir)]);
      for (const child of pair) child.send();
      const results = await Promise.all(
        pair.map((child) =>
          Promise.race([child.until(/locked \d+/).then(() => "owner", () => child.exited)]),
        ),
      );
      expect(results.sort()).toEqual([1, "owner"]);
      await Promise.all(pair.map((child) => child.kill()));
    }
  }, 90000);

  it("keeps different folders independent, and one process may ask twice", async () => {
    await startOwner();
    const other = run([
      "-e",
      `const { lockDataFolderOrExit: lock } = require(process.argv[1]);
       lock(process.argv[2]);
       lock(process.argv[2], { timeoutMs: 100 });
       console.log("twice");`,
      kLockModule,
      path.join(tmp, "other"),
    ]);
    expect(await exitCode(other)).toBe(0);
    expect(other.output()).toContain("twice");
  });

  it("refuses with its own message when the folder cannot be locked", async () => {
    fs.mkdirSync(path.join(dir, "alphaclaw.lock"), { recursive: true });
    const next = await contender();
    next.send();
    expect(await exitCode(next)).toBe(1);
    expect(next.output()).toContain(`Cannot lock the data folder ${dir}`);
    expect(next.output()).not.toContain("already uses");
  });

  it("lets the short commands run beside the owner", async () => {
    await startOwner();
    fs.mkdirSync(path.join(dir, ".openclaw"));
    fs.writeFileSync(
      path.join(dir, ".openclaw", "openclaw.json"),
      JSON.stringify({ channels: { telegram: { groups: { "-100": {} } } } }),
    );
    const short = (...args) => {
      const result = spawnSync(process.execPath, [kBin, ...args], {
        env,
        encoding: "utf8",
        timeout: 20000,
      });
      return { status: result.status, output: `${result.stdout}${result.stderr}` };
    };
    expect(short("version").status).toBe(0);
    expect(short("git-sync").output).toContain("Missing --message");
    expect(short("telegram", "topic", "add", "--thread", "1", "--name", "a").output).toContain(
      "Topic mapped",
    );
    const finding = short("doctor", "finding", "complete", "--id", "1", "--run", "x", "--token", "y");
    expect(finding.output).not.toContain("already uses");
    expect(finding.output).toContain("Doctor fix completion");
  }, 90000);
});
