const fs = require("fs");
const http = require("http");
const { EventEmitter, once } = require("events");
const {
  createServerLifecycle,
} = require("../../lib/server/init/server-lifecycle");
const { resolveListenHost } = require("../../lib/listen-host");

const kPlainLinux = "0::/init.scope\n";

describe("server listen address", () => {
  let inDocker;
  let platform;
  let server;
  let isOnboarded;
  let runOnboardedBootSequence;

  beforeEach(() => {
    inDocker = false;
    const existsSync = fs.existsSync;
    vi.spyOn(fs, "existsSync").mockImplementation((file) => {
      if (file === "/.dockerenv") return inDocker;
      if (file === "/run/.containerenv") return false;
      return existsSync(file);
    });
    // The tests decide what the host is, wherever they run themselves.
    const readFileSync = fs.readFileSync;
    vi.spyOn(fs, "readFileSync").mockImplementation((file, ...rest) =>
      file === "/proc/1/cgroup" ? kPlainLinux : readFileSync(file, ...rest),
    );
    platform = Object.getOwnPropertyDescriptor(process, "platform");
    Object.defineProperty(process, "platform", { ...platform, value: "linux" });
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.stubEnv("ALPHACLAW_BIND_HOST", "");
    for (const key of ["ALPHACLAW_ROOT_DIR", "RAILWAY_ENVIRONMENT", "RENDER", "FLY_APP_NAME"]) vi.stubEnv(key, "");
    server = Object.assign(new EventEmitter(), { listen: vi.fn() });
    isOnboarded = vi.fn(() => true);
    runOnboardedBootSequence = vi.fn();
  });

  afterEach(() => {
    Object.defineProperty(process, "platform", platform);
    vi.unstubAllEnvs();
  });

  const start = (target = server, port = 3000) =>
    createServerLifecycle({
      server: target,
      PORT: port,
      isOnboarded,
      runOnboardedBootSequence,
    }).startListening();

  it("binds bare metal to loopback, even with a /data root", () => {
    vi.stubEnv("ALPHACLAW_ROOT_DIR", "/data");
    start();
    expect(server.listen).toHaveBeenCalledWith(
      3000, "127.0.0.1",
    );
  });

  const hostFor = ({ files = [], cgroup = kPlainLinux, platform: os = "linux", env = {} } = {}) =>
    resolveListenHost({
      env,
      platform: os,
      fsModule: {
        existsSync: (file) => files.includes(file),
        readFileSync: () => {
          if (cgroup === null) throw new Error("ENOENT");
          return cgroup;
        },
      },
    });

  it.each([
    ["Podman", { files: ["/run/.containerenv"] }],
    ["Kubernetes", { cgroup: "0::/\n" }],
    ["containerd", { cgroup: "0::/system.slice/containerd.service\n" }],
    ["a Linux host without a readable cgroup", { cgroup: null }],
  ])("stays reachable in %s", (_name, host) => {
    expect(hostFor(host)).toBe("0.0.0.0");
  });

  it("listens on loopback on macOS and on a plain Linux host", () => {
    expect(hostFor({ platform: "darwin", cgroup: null })).toBe("127.0.0.1");
    expect(hostFor()).toBe("127.0.0.1");
  });

  it("keeps Docker bridge deployments reachable", () => {
    inDocker = true;
    start();
    expect(server.listen).toHaveBeenCalledWith(
      3000, "0.0.0.0",
    );
  });

  it.each(["RAILWAY_ENVIRONMENT", "RENDER", "FLY_APP_NAME"])("stays reachable on a platform host (%s)", (key) => {
    vi.stubEnv(key, "production");
    start();
    expect(server.listen).toHaveBeenCalledWith(3000, "0.0.0.0");
  });

  it.each([false, true])("honors a trimmed host override (Docker=%s)", (docker) => {
    inDocker = docker;
    vi.stubEnv("ALPHACLAW_BIND_HOST", "  ::1  ");
    start();
    expect(server.listen).toHaveBeenCalledWith(
      3000, "::1",
    );
  });

  it.each([false, true])("ignores a blank override (Docker=%s)", (docker) => {
    inDocker = docker;
    vi.stubEnv("ALPHACLAW_BIND_HOST", " \t ");
    start();
    expect(server.listen).toHaveBeenCalledWith(
      3000, docker ? "0.0.0.0" : "127.0.0.1",
    );
  });

  it("reads the override at startup rather than module load", () => {
    vi.stubEnv("ALPHACLAW_BIND_HOST", "0.0.0.0");
    start();
    vi.stubEnv("ALPHACLAW_BIND_HOST", "127.0.0.1");
    start();
    expect(server.listen.mock.calls.map((call) => call[1])).toEqual([
      "0.0.0.0", "127.0.0.1",
    ]);
  });

  it("runs onboarded boot only after listening and logs the bound host", async () => {
    start();
    expect(isOnboarded).not.toHaveBeenCalled();
    expect(runOnboardedBootSequence).not.toHaveBeenCalled();
    server.emit("listening");
    await new Promise((resolve) => setImmediate(resolve));
    expect(runOnboardedBootSequence).toHaveBeenCalledOnce();
    expect(console.log).toHaveBeenCalledWith(
      "[alphaclaw] Express listening on :3000 (127.0.0.1)",
    );
  });

  it("still waits for onboarding on a fresh install", async () => {
    isOnboarded.mockReturnValue(false);
    start();
    server.emit("listening");
    await new Promise((resolve) => setImmediate(resolve));
    expect(runOnboardedBootSequence).not.toHaveBeenCalled();
    expect(console.log).toHaveBeenCalledWith(
      "[alphaclaw] Awaiting onboarding via Setup UI",
    );
  });

  it.each([
    [false, "", "127.0.0.1"],
    [true, "", "0.0.0.0"],
    [false, "0.0.0.0", "0.0.0.0"],
    [true, "127.0.0.1", "127.0.0.1"],
  ])("opens a real HTTP socket (Docker=%s, override=%s)", async (docker, override, expected) => {
    inDocker = docker;
    vi.stubEnv("ALPHACLAW_BIND_HOST", override);
    const target = http.createServer((req, res) => res.end("ok"));
    try {
      const listening = once(target, "listening");
      start(target, 0);
      await listening;
      expect(target.address().address).toBe(expected);
      const response = await fetch(`http://127.0.0.1:${target.address().port}`);
      expect(await response.text()).toBe("ok");
    } finally {
      await new Promise((resolve, reject) => {
        target.close((error) => error ? reject(error) : resolve());
        target.closeAllConnections();
      });
    }
  });
});
