const childProcess = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

const {
  kNpmPackageRoot,
  kOpenclawUpdateCopyTimeoutMs,
  kRootDir,
} = require("../../lib/server/constants");
const { writeNpmInstallPreload } = require("./helpers/npm-install-preload");
const modulePath = require.resolve("../../lib/server/alphaclaw-version");
const originalExec = childProcess.exec;
const originalExecFile = childProcess.execFile;

const createFetchResponse = ({ ok = true, status = 200, body = {} } = {}) => ({
  ok,
  status,
  text: vi.fn(async () =>
    typeof body === "string" ? body : JSON.stringify(body),
  ),
});

const createFsMock = (overrides = {}) => ({
  ...fs,
  writeFileSync: vi.fn(),
  ...overrides,
});

const loadVersionModule = ({ execMock, execFileMock } = {}) => {
  if (execMock) childProcess.exec = execMock;
  if (execFileMock) childProcess.execFile = execFileMock;
  delete require.cache[modulePath];
  return require(modulePath);
};

const {
  resolveSelfDependency: readSelfDependency,
} = require("../../lib/server/self-dependency");

const createService = ({
  env = {},
  readOpenclawVersion = () => "2026.4.1",
  fetchMock = vi.fn(),
  execMock = vi.fn(),
  // The staged-install copy runs `cp` through execFile. Always stubbed: a real
  // copy would target the checkout's own node_modules.
  execFileMock = vi.fn((file, args, opts, callback) => callback(null, "", "")),
  fsImpl = fs,
  drain,
  markExiting,
  onRestart,
  killGatewayNow,
  drainTimeoutMs,
  // The checkout these tests run in is not an npm install: unless a test's own
  // fsImpl declares AlphaClaw, it stands for an install of the published package.
  resolveSelfDependency = (options) => {
    const selfDep = readSelfDependency(options);
    return selfDep.key ? selfDep : { ...selfDep, key: "@chrysb/alphaclaw", spec: "0.9.18" };
  },
} = {}) => {
  const { createAlphaclawVersionService } = loadVersionModule({ execMock, execFileMock });
  const service = createAlphaclawVersionService({
    env,
    readOpenclawVersion,
    fetchImpl: fetchMock,
    fsImpl,
    managedAttemptStore: require("../../lib/server/managed-update-attempts").createManagedUpdateAttempts({
      managedDir: fs.mkdtempSync(path.join(os.tmpdir(), "version-managed-attempt-")),
    }),
    ...(drain ? { drain } : {}),
    ...(markExiting ? { markExiting } : {}),
    ...(onRestart ? { onRestart } : {}),
    ...(killGatewayNow ? { killGatewayNow } : {}),
    ...(drainTimeoutMs !== undefined ? { drainTimeoutMs } : {}),
    resolveSelfDependency,
  });
  return { service, fetchMock, execMock, execFileMock };
};

describe("server/alphaclaw-version", () => {
  afterEach(() => {
    childProcess.exec = originalExec;
    childProcess.execFile = originalExecFile;
    delete require.cache[modulePath];
  });

  it("reads current version from package.json", () => {
    const { service } = createService();
    const version = service.readAlphaclawVersion();

    const expectedPkg = JSON.parse(
      fs.readFileSync(path.join(kNpmPackageRoot, "package.json"), "utf8"),
    );
    expect(version).toBe(expectedPkg.version);
  });

  it("returns local self-update status from npm", async () => {
    const fetchMock = vi.fn(async (url) => {
      expect(url).toBe("https://registry.npmjs.org/@chrysb%2falphaclaw");
      return createFetchResponse({
        body: {
          "dist-tags": { latest: "99.0.0" },
        },
      });
    });
    const { service } = createService({
      env: {},
      readOpenclawVersion: () => "2026.4.10",
      fetchMock,
      fsImpl: { ...fs, existsSync: vi.fn(() => false) },
    });

    const status = await service.getVersionStatus(false);

    expect(status).toEqual(
      expect.objectContaining({
        ok: true,
        currentVersion: expect.any(String),
        currentOpenclawVersion: "2026.4.10",
        latestVersion: "99.0.0",
        hasUpdate: true,
        updateStrategy: expect.objectContaining({
          action: "self-update",
          provider: "self-hosted",
        }),
      }),
    );
  });

  it.each([
    ["a git clone", { key: null, spec: null }],
    ["a plain alphaclaw version", { key: "alphaclaw", spec: "0.7.2" }],
    ["a tarball", { key: "@chrysb/alphaclaw", spec: "file:../alphaclaw.tgz" }],
  ])("refuses the npm update of %s and says how to update from its source", async (name, selfDep) => {
    const fetchMock = vi.fn();
    const execMock = vi.fn();
    const { service } = createService({
      fetchMock,
      execMock,
      fsImpl: createFsMock({ existsSync: vi.fn(() => false) }),
      resolveSelfDependency: () => ({ installDir: "/app", isGit: false, ...selfDep }),
    });

    const status = await service.getVersionStatus(true);
    expect(status).toMatchObject({
      ok: true,
      hasUpdate: false,
      latestVersion: null,
      updateStrategy: { action: "instructions", provider: "source" },
    });
    expect(status.updateStrategy.steps.join(" ")).toContain("git pull");

    const result = await service.updateAlphaclaw();
    expect(result.status).toBe(409);
    expect(result.body).toMatchObject({ ok: false, updateStrategy: { provider: "source" } });
    expect(service.isUpdateInProgress()).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(execMock).not.toHaveBeenCalled();
  });

  it("asks npm for the published package when it is installed under an alias", async () => {
    const execMock = vi.fn((cmd, opts, callback) => callback(new Error("stop here"), "", ""));
    const fsImpl = createFsMock({ existsSync: vi.fn(() => false) });
    const { service } = createService({
      execMock,
      fsImpl,
      resolveSelfDependency: () => ({ installDir: "/app", key: "alphaclaw", spec: "npm:@chrysb/alphaclaw@^0.9.0", isGit: false }),
    });
    await service.updateAlphaclaw();
    const manifest = fsImpl.writeFileSync.mock.calls.find(([file]) => String(file).endsWith("package.json"));
    expect(JSON.parse(manifest[1]).dependencies).toEqual({ alphaclaw: "npm:@chrysb/alphaclaw@latest" });
    expect(execMock).toHaveBeenCalledTimes(1);
  });

  it("returns git-source instructions and skips the npm registry for git installs", async () => {
    const fetchMock = vi.fn();
    const gitPkg = JSON.stringify({
      dependencies: {
        alphaclaw: "git+https://github.com/garrytan/alphaclaw.git#main",
      },
    });
    const { service } = createService({
      env: {},
      fetchMock,
      fsImpl: {
        ...fs,
        // /.dockerenv absent (so we reach the self-hosted fallback) but the
        // consumer package.json is found by resolveSelfDependency.
        existsSync: vi.fn((p) => String(p).endsWith("package.json")),
        readFileSync: vi.fn(() => gitPkg),
      },
    });

    const status = await service.getVersionStatus(false);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(status.hasUpdate).toBe(false);
    expect(status.updateStrategy).toEqual(
      expect.objectContaining({ action: "instructions", provider: "git" }),
    );
  });

  it("refuses an in-place update for git installs", async () => {
    const gitPkg = JSON.stringify({
      dependencies: {
        alphaclaw: "git+https://github.com/garrytan/alphaclaw.git#main",
      },
    });
    const execMock = vi.fn();
    const { service } = createService({
      env: {},
      execMock,
      fsImpl: {
        ...fs,
        existsSync: vi.fn((p) => String(p).endsWith("package.json")),
        readFileSync: vi.fn(() => gitPkg),
      },
    });

    const result = await service.updateAlphaclaw();

    expect(result.status).toBe(409);
    expect(result.body.ok).toBe(false);
    expect(execMock).not.toHaveBeenCalled();
  });

  it("returns template-managed status for railway deployments", async () => {
    const fetchMock = vi.fn(async (url) => {
      expect(url).toContain(
        "https://raw.githubusercontent.com/chrysb/openclaw-railway-template/main/package.json",
      );
      return createFetchResponse({
        body: {
          dependencies: {
            "@chrysb/alphaclaw": "0.8.10",
            openclaw: "2026.4.10",
          },
        },
      });
    });
    const { service } = createService({
      env: { RAILWAY_ENVIRONMENT: "production" },
      readOpenclawVersion: () => "2026.4.5",
      fetchMock,
    });

    const status = await service.getVersionStatus(true);

    expect(status).toEqual(
      expect.objectContaining({
        ok: true,
        latestVersion: "0.8.10",
        latestOpenclawVersion: "2026.4.10",
        hasUpdate: true,
        updateStrategy: expect.objectContaining({
          action: "instructions",
          provider: "railway",
          templateRepoUrl:
            "https://github.com/chrysb/openclaw-railway-template.git",
        }),
      }),
    );
  });

  it("derives the OpenClaw version from the template-pinned AlphaClaw package when the template omits a direct openclaw pin", async () => {
    const fetchMock = vi.fn(async (url) => {
      if (
        String(url).includes(
          "https://raw.githubusercontent.com/chrysb/openclaw-railway-template/main/package.json",
        )
      ) {
        return createFetchResponse({
          body: {
            dependencies: {
              "@chrysb/alphaclaw": "0.9.2",
            },
          },
        });
      }

      expect(url).toBe("https://registry.npmjs.org/@chrysb%2falphaclaw");
      return createFetchResponse({
        body: {
          "dist-tags": { latest: "0.9.6" },
          versions: {
            "0.9.2": {
              dependencies: {
                openclaw: "2026.4.11",
              },
            },
            "0.9.6": {
              dependencies: {
                openclaw: "2026.4.14",
              },
            },
          },
        },
      });
    });
    const { service } = createService({
      env: { RAILWAY_ENVIRONMENT: "production" },
      readOpenclawVersion: () => "2026.4.5",
      fetchMock,
    });

    const status = await service.getVersionStatus(true);

    expect(status).toEqual(
      expect.objectContaining({
        ok: true,
        latestVersion: "0.9.2",
        latestOpenclawVersion: "2026.4.11",
      }),
    );
  });

  it("includes a direct Railway dashboard link when project metadata is available", async () => {
    const fetchMock = vi.fn(async () =>
      createFetchResponse({
        body: {
          dependencies: {
            "@chrysb/alphaclaw": "0.8.10",
            openclaw: "2026.4.10",
          },
        },
      }),
    );
    const { service } = createService({
      env: {
        RAILWAY_ENVIRONMENT: "production",
        RAILWAY_PROJECT_ID: "582da512-0510-4844-9ffb-efe89b88e1e9",
        RAILWAY_SERVICE_ID: "b3ea8fbd-9727-4b5c-adbe-8a3a8ab2dd2c",
        RAILWAY_ENVIRONMENT_ID: "181e3f67-233a-41b9-9485-f64235eb764d",
      },
      fetchMock,
    });

    const status = await service.getVersionStatus(true);

    expect(status.updateStrategy).toEqual(
      expect.objectContaining({
        provider: "railway",
        primaryActionLabel: "Update on Railway",
        primaryActionUrl:
          "https://railway.com/project/582da512-0510-4844-9ffb-efe89b88e1e9/service/b3ea8fbd-9727-4b5c-adbe-8a3a8ab2dd2c?environmentId=181e3f67-233a-41b9-9485-f64235eb764d",
      }),
    );
  });

  it("includes a direct Render dashboard link when service metadata is available", async () => {
    const fetchMock = vi.fn(async () =>
      createFetchResponse({
        body: {
          dependencies: {
            "@chrysb/alphaclaw": "0.8.10",
            openclaw: "2026.4.10",
          },
        },
      }),
    );
    const { service } = createService({
      env: {
        RENDER: "true",
        RENDER_SERVICE_ID: "srv-d776lrvpm1nc73e08c9g",
      },
      fetchMock,
    });

    const status = await service.getVersionStatus(true);

    expect(status.updateStrategy).toEqual(
      expect.objectContaining({
        provider: "render",
        primaryActionLabel: "Update on Render",
        primaryActionUrl:
          "https://dashboard.render.com/web/srv-d776lrvpm1nc73e08c9g",
      }),
    );
  });

  it("triggers the managed deployment bridge for apex containers", async () => {
    const fetchMock = vi.fn(async (url, options = {}) => {
      if (String(url).includes("raw.githubusercontent.com")) {
        return createFetchResponse({
          body: {
            dependencies: {
              "@chrysb/alphaclaw": "0.8.7",
              openclaw: "2026.4.10",
            },
          },
        });
      }
      if (String(url).includes("/commits/main")) {
        return createFetchResponse({
          body: { sha: "aded043defd05bba6787bca75ac6ed8dffd43c6e" },
        });
      }
      expect(url).toBe("http://host.docker.internal:3180/update");
      expect(options.method).toBe("POST");
      expect(options.headers.Authorization).toBe("Bearer bridge-token");
      expect(JSON.parse(options.body)).toEqual({
        repo: "https://github.com/chrysb/openclaw-apex-template.git",
        ref: "aded043defd05bba6787bca75ac6ed8dffd43c6e",
        alphaclawVersion: "0.8.7",
        openclawVersion: "2026.4.10",
      });
      return createFetchResponse({
        body: { ok: true, phase: "queued", noop: false },
      });
    });
    const { service } = createService({
      env: {
        ALPHACLAW_MANAGED_UPDATE_URL: "http://host.docker.internal:3180/update",
        ALPHACLAW_MANAGED_UPDATE_TOKEN: "bridge-token",
        ALPHACLAW_TEMPLATE_REPO_URL:
          "https://github.com/chrysb/openclaw-apex-template.git",
      },
      readOpenclawVersion: () => "2026.4.5",
      fetchMock,
    });

    const result = await service.updateAlphaclaw();

    expect(result.status).toBe(200);
    expect(result.body).toEqual(
      expect.objectContaining({
        ok: true,
        managedUpdate: true,
        restarting: false,
        latestVersion: "0.8.7",
        latestOpenclawVersion: "2026.4.10",
      }),
    );
  });

  it("returns Apex migration instructions when the deployment provider is apex but the bridge is missing", async () => {
    const fetchMock = vi.fn(async (url) => {
      if (String(url).includes("raw.githubusercontent.com")) {
        return createFetchResponse({
          body: {
            dependencies: {
              "@chrysb/alphaclaw": "0.8.7",
              openclaw: "2026.4.10",
            },
          },
        });
      }
      if (String(url).includes("/commits/main")) {
        return createFetchResponse({
          body: { sha: "aded043defd05bba6787bca75ac6ed8dffd43c6e" },
        });
      }
      throw new Error(`Unexpected fetch call: ${String(url)}`);
    });
    const { service } = createService({
      env: {
        ALPHACLAW_DEPLOYMENT_PROVIDER: "apex",
        ALPHACLAW_TEMPLATE_REPO_URL:
          "https://github.com/chrysb/openclaw-apex-template.git",
      },
      fetchMock,
    });

    const status = await service.getVersionStatus(true);

    expect(status.updateStrategy).toEqual(
      expect.objectContaining({
        provider: "apex",
        action: "instructions",
        primaryActionLabel: "Done",
      }),
    );

    const result = await service.updateAlphaclaw();
    expect(result.status).toBe(409);
    expect(result.body.updateStrategy).toEqual(
      expect.objectContaining({
        provider: "apex",
        action: "instructions",
        primaryActionLabel: "Done",
      }),
    );
  });

  it("returns instructions-only rejection for railway deployments", async () => {
    const fetchMock = vi.fn(async () =>
      createFetchResponse({
        body: {
          dependencies: {
            "@chrysb/alphaclaw": "0.8.10",
            openclaw: "2026.4.10",
          },
        },
      }),
    );
    const { service } = createService({
      env: { RAILWAY_ENVIRONMENT: "production" },
      fetchMock,
    });

    const result = await service.updateAlphaclaw();

    expect(result.status).toBe(409);
    expect(result.body.ok).toBe(false);
    expect(result.body.updateStrategy).toEqual(
      expect.objectContaining({
        provider: "railway",
        action: "instructions",
      }),
    );
  });

  it("returns 409 while another self-update is in progress", async () => {
    const callbacks = [];
    const execMock = vi.fn().mockImplementation((cmd, opts, callback) => {
      callbacks.push(callback);
    });
    const execFileMock = vi.fn((file, args, opts, callback) => {
      callbacks.push(callback);
    });
    const fetchMock = vi.fn(async () =>
      createFetchResponse({
        body: {
          "dist-tags": { latest: "99.0.0" },
        },
      }),
    );
    const { service } = createService({
      fetchMock,
      execMock,
      execFileMock,
      fsImpl: createFsMock({ existsSync: vi.fn(() => false) }),
    });

    const firstPromise = service.updateAlphaclaw();
    await new Promise((resolve) => setImmediate(resolve));

    const secondResult = await service.updateAlphaclaw();
    expect(secondResult.status).toBe(409);
    expect(secondResult.body).toEqual({
      ok: false,
      error: "AlphaClaw update already in progress",
    });

    callbacks[0](null, "installed", "");
    await new Promise((resolve) => {
      setImmediate(resolve);
    });
    callbacks[1](null, "", "");
    await firstPromise;
  });

  it("isUpdateInProgress tracks the self-update latch across the lifecycle", async () => {
    // The OpenClaw channel apply gate (isSelfUpdateInProgress) is wired to
    // this accessor: it must be false at rest, true while an update is in
    // flight, and release after a FAILED update so a recoverable error never
    // blocks version changes forever.
    const callbacks = [];
    const execMock = vi.fn().mockImplementation((cmd, opts, callback) => {
      callbacks.push(callback);
    });
    const execFileMock = vi.fn((file, args, opts, callback) => {
      callbacks.push(callback);
    });
    const { service } = createService({
      fetchMock: vi.fn(),
      execMock,
      execFileMock,
      fsImpl: createFsMock({ existsSync: vi.fn(() => false) }),
    });

    expect(service.isUpdateInProgress()).toBe(false);

    const pending = service.updateAlphaclaw();
    await new Promise((resolve) => setImmediate(resolve));
    expect(service.isUpdateInProgress()).toBe(true);

    callbacks[0](new Error("npm ERR! network down"), "", "npm ERR! network down");
    const failed = await pending;
    expect(failed.status).toBe(500);
    expect(service.isUpdateInProgress()).toBe(false);

    // After a SUCCESSFUL update the latch intentionally stays held: the
    // process is about to restart, and a second concurrent update mid-restart
    // must stay blocked until the new process comes up with a fresh latch.
    const secondPending = service.updateAlphaclaw();
    await new Promise((resolve) => setImmediate(resolve));
    expect(service.isUpdateInProgress()).toBe(true);
    callbacks[1](null, "installed", "");
    await new Promise((resolve) => setImmediate(resolve));
    callbacks[2](null, "", "");
    const succeeded = await secondPending;
    expect(succeeded.status).toBe(200);
    expect(service.isUpdateInProgress()).toBe(true);
  });

  it("returns successful self-update result with restarting flag", async () => {
    const execMock = vi.fn().mockImplementation((cmd, opts, callback) => {
      callback(null, "added 1 package", "");
    });
    const { service, execFileMock } = createService({
      execMock,
      fetchMock: vi.fn(),
      fsImpl: createFsMock({ existsSync: vi.fn(() => false) }),
    });

    const result = await service.updateAlphaclaw();

    expect(result.status).toBe(200);
    expect(result.body.ok).toBe(true);
    expect(result.body.restarting).toBe(true);
    expect(result.body.previousVersion).toBeTruthy();
    expect(execMock).toHaveBeenCalledTimes(1);
    expect(execMock).toHaveBeenNthCalledWith(
      1,
      "npm install --omit=dev --prefer-online --package-lock=false",
      expect.objectContaining({
        cwd: expect.stringContaining(path.join(os.tmpdir(), "alphaclaw-update-")),
        env: expect.objectContaining({
          npm_config_update_notifier: "false",
          npm_config_fund: "false",
          npm_config_audit: "false",
        }),
        timeout: 180000,
      }),
      expect.any(Function),
    );
    // argv, no shell: the staged tree's contents (dotfiles included, via
    // "<src>/.") are copied over the install's node_modules.
    const stagedDir = execMock.mock.calls[0][1].cwd;
    expect(execFileMock).toHaveBeenCalledTimes(1);
    expect(execFileMock).toHaveBeenCalledWith(
      "cp",
      [
        "-af",
        `${path.join(stagedDir, "node_modules")}/.`,
        expect.stringMatching(/\/node_modules\/$/),
      ],
      expect.objectContaining({ timeout: kOpenclawUpdateCopyTimeoutMs }),
      expect.any(Function),
    );
  });

  it("copies the staged tree with the argv cp: dotfiles, symlinks and an existing dest (real fs)", async () => {
    const execMock = vi.fn((cmd, opts, callback) => {
      callback(null, "added 1 package", "");
    });
    const { service, execFileMock } = createService({
      execMock,
      fetchMock: vi.fn(),
      fsImpl: createFsMock({ existsSync: vi.fn(() => false) }),
    });
    expect((await service.updateAlphaclaw()).status).toBe(200);
    const [file, args] = execFileMock.mock.calls[0];
    const stagedModules = path.join(execMock.mock.calls[0][1].cwd, "node_modules");

    // Replay the exact argv against a scratch tree whose path a shell string
    // would have expanded or split ($HOME, quotes, spaces).
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'alphaclaw cp $HOME "q" '));
    try {
      const src = path.join(root, "staged", "node_modules");
      const dest = path.join(root, "app", "node_modules");
      fs.mkdirSync(path.join(src, "alphaclaw"), { recursive: true });
      fs.mkdirSync(path.join(src, ".bin"), { recursive: true });
      fs.writeFileSync(path.join(src, "alphaclaw", "package.json"), '{"version":"2"}');
      fs.writeFileSync(path.join(src, ".package-lock.json"), "{}");
      fs.symlinkSync("../alphaclaw/bin.js", path.join(src, ".bin", "alphaclaw"));
      fs.mkdirSync(path.join(dest, "alphaclaw"), { recursive: true });
      fs.mkdirSync(path.join(dest, "other"), { recursive: true });
      fs.writeFileSync(path.join(dest, "alphaclaw", "package.json"), '{"version":"1"}');
      fs.writeFileSync(path.join(dest, "other", "keep.txt"), "kept");

      expect(args[0]).toBe("-af");
      expect(args[1]).toBe(`${stagedModules}/.`);
      const replayed = ["-af", `${src}/.`, `${dest}/`];
      await new Promise((resolve, reject) => {
        originalExecFile(file, replayed, (err) => (err ? reject(err) : resolve()));
      });

      expect(fs.readFileSync(path.join(dest, "alphaclaw", "package.json"), "utf8")).toBe('{"version":"2"}');
      expect(fs.existsSync(path.join(dest, ".package-lock.json"))).toBe(true);
      expect(fs.lstatSync(path.join(dest, ".bin", "alphaclaw")).isSymbolicLink()).toBe(true);
      expect(fs.readlinkSync(path.join(dest, ".bin", "alphaclaw"))).toBe("../alphaclaw/bin.js");
      expect(fs.readFileSync(path.join(dest, "other", "keep.txt"), "utf8")).toBe("kept");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("returns 500 when npm install fails", async () => {
    const execMock = vi.fn().mockImplementation((cmd, opts, callback) => {
      callback(
        new Error("npm ERR! network timeout"),
        "",
        "npm ERR! network timeout",
      );
    });
    const { service } = createService({
      execMock,
      fsImpl: { ...fs, existsSync: vi.fn(() => false) },
    });

    const result = await service.updateAlphaclaw();

    expect(result.status).toBe(500);
    expect(result.body.ok).toBe(false);
    expect(result.body.error).toContain("npm ERR!");
  });

  it("treats a stable release as an update over a prerelease of the same version", async () => {
    const fetchMock = vi.fn(async () =>
      createFetchResponse({ body: { "dist-tags": { latest: "1.0.0" } } }),
    );
    const { service } = createService({
      fetchMock,
      fsImpl: {
        ...fs,
        existsSync: vi.fn(() => false),
        readFileSync: vi.fn(() => JSON.stringify({ version: "1.0.0-beta.1" })),
      },
    });

    const status = await service.getVersionStatus(false);

    expect(status.currentVersion).toBe("1.0.0-beta.1");
    expect(status.latestVersion).toBe("1.0.0");
    expect(status.hasUpdate).toBe(true);
  });

  it("reports no update when the registry matches the current version", async () => {
    const fetchMock = vi.fn(async () =>
      createFetchResponse({ body: { "dist-tags": { latest: "1.0.0" } } }),
    );
    const { service } = createService({
      fetchMock,
      readOpenclawVersion: () => null,
      fsImpl: {
        ...fs,
        existsSync: vi.fn(() => false),
        readFileSync: vi.fn(() => JSON.stringify({ version: "1.0.0" })),
      },
    });

    const status = await service.getVersionStatus(false);

    expect(status.hasUpdate).toBe(false);
    expect(status.ok).toBe(true);
  });

  it("surfaces raw registry text when the response is not JSON", async () => {
    const fetchMock = vi.fn(async () =>
      createFetchResponse({ body: "garbage not-json {" }),
    );
    const { service } = createService({
      fetchMock,
      fsImpl: { ...fs, existsSync: vi.fn(() => false) },
    });

    const status = await service.getVersionStatus(false);

    expect(status.ok).toBe(false);
    expect(status.error).toBe("garbage not-json {");
  });

  it("surfaces registry error messages for non-2xx responses", async () => {
    const fetchMock = vi.fn(async () =>
      createFetchResponse({
        ok: false,
        status: 429,
        body: { message: "rate limited" },
      }),
    );
    const { service } = createService({
      fetchMock,
      fsImpl: { ...fs, existsSync: vi.fn(() => false) },
    });

    const status = await service.getVersionStatus(false);

    expect(status.ok).toBe(false);
    expect(status.error).toBe("rate limited");
  });

  it("reports an error when fetch is unavailable for registry checks", async () => {
    const { service } = createService({
      fetchMock: null,
      fsImpl: { ...fs, existsSync: vi.fn(() => false) },
    });

    const status = await service.getVersionStatus(false);

    expect(status.ok).toBe(false);
    expect(status.error).toBe(
      "Fetch is not available for AlphaClaw version checks",
    );
  });

  it("reports an error when fetch is unavailable for template checks", async () => {
    const { service } = createService({
      env: { RAILWAY_ENVIRONMENT: "production" },
      fetchMock: null,
    });

    const status = await service.getVersionStatus(false);

    expect(status.ok).toBe(false);
    expect(status.error).toBe(
      "Fetch is not available for template version checks",
    );
  });

  it("reports an error when the template repository is not configured", async () => {
    const fetchMock = vi.fn();
    const { service } = createService({
      env: {
        ALPHACLAW_DEPLOYMENT_PROVIDER: "apex",
        ALPHACLAW_TEMPLATE_REPO_URL: "https://github.com/",
      },
      fetchMock,
    });

    const status = await service.getVersionStatus(false);

    expect(status.ok).toBe(false);
    expect(status.error).toBe("Template repository is not configured");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("serves the template status from cache within the TTL", async () => {
    const fetchMock = vi.fn(async () =>
      createFetchResponse({
        body: {
          dependencies: {
            "@chrysb/alphaclaw": "0.8.10",
            openclaw: "2026.4.10",
          },
        },
      }),
    );
    const { service } = createService({
      env: { RAILWAY_ENVIRONMENT: "production" },
      readOpenclawVersion: () => "2026.4.10",
      fetchMock,
    });

    const first = await service.getVersionStatus(false);
    const second = await service.getVersionStatus(false);

    expect(first.latestVersion).toBe("0.8.10");
    expect(second.latestVersion).toBe("0.8.10");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("serves the registry status from cache within the TTL", async () => {
    const fetchMock = vi.fn(async () =>
      createFetchResponse({ body: { "dist-tags": { latest: "99.0.0" } } }),
    );
    const { service } = createService({
      fetchMock,
      fsImpl: { ...fs, existsSync: vi.fn(() => false) },
    });

    const first = await service.getVersionStatus(false);
    const second = await service.getVersionStatus(false);

    expect(first.latestVersion).toBe("99.0.0");
    expect(second.latestVersion).toBe("99.0.0");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("falls back to the cached template status when a refresh fails", async () => {
    const fetchMock = vi
      .fn()
      .mockImplementationOnce(async () =>
        createFetchResponse({
          body: {
            dependencies: {
              "@chrysb/alphaclaw": "0.8.10",
              openclaw: "2026.4.10",
            },
          },
        }),
      )
      .mockRejectedValueOnce(new Error("network down"));
    const { service } = createService({
      env: { RAILWAY_ENVIRONMENT: "production" },
      readOpenclawVersion: () => "2026.4.10",
      fetchMock,
    });

    const first = await service.getVersionStatus(true);
    expect(first.ok).toBe(true);

    const second = await service.getVersionStatus(true);
    expect(second.ok).toBe(false);
    expect(second.error).toBe("network down");
    expect(second.latestVersion).toBe("0.8.10");
    expect(second.latestOpenclawVersion).toBe("2026.4.10");
  });

  it("detects the managed apex strategy when the provider is explicit", () => {
    const { detectUpdateStrategy } = loadVersionModule({});

    const strategy = detectUpdateStrategy({
      env: {
        ALPHACLAW_DEPLOYMENT_PROVIDER: "apex",
        ALPHACLAW_MANAGED_UPDATE_URL: "http://bridge:3180/update",
        ALPHACLAW_MANAGED_UPDATE_TOKEN: "bridge-token",
      },
    });

    expect(strategy).toEqual(
      expect.objectContaining({
        action: "managed-update",
        provider: "apex",
        templateRepoUrl: "https://github.com/chrysb/openclaw-apex-template.git",
        managedUpdateUrl: "http://bridge:3180/update",
        managedUpdateToken: "bridge-token",
      }),
    );
  });

  it("detects container deployments through /.dockerenv", () => {
    const { detectUpdateStrategy } = loadVersionModule({});

    const strategy = detectUpdateStrategy({
      env: {},
      fsImpl: {
        ...fs,
        existsSync: vi.fn((target) => String(target) === "/.dockerenv"),
      },
    });

    expect(strategy).toEqual(
      expect.objectContaining({
        action: "instructions",
        provider: "container",
        primaryActionLabel: "Done",
      }),
    );
  });

  it("sends a GitHub token when fetching the template head ref", async () => {
    const fetchMock = vi.fn(async (url, options = {}) => {
      if (String(url).includes("raw.githubusercontent.com")) {
        return createFetchResponse({
          body: {
            dependencies: {
              "@chrysb/alphaclaw": "0.8.7",
              openclaw: "2026.4.10",
            },
          },
        });
      }
      if (String(url).includes("/commits/main")) {
        expect(options.headers.Authorization).toBe("Bearer gh-token");
        return createFetchResponse({ body: { sha: "abc123" } });
      }
      return createFetchResponse({ body: { ok: true, phase: "queued", noop: false } });
    });
    const { service } = createService({
      env: {
        ALPHACLAW_MANAGED_UPDATE_URL: "http://bridge:3180/update",
        ALPHACLAW_MANAGED_UPDATE_TOKEN: "bridge-token",
        GITHUB_TOKEN: "gh-token",
      },
      fetchMock,
    });

    const result = await service.updateAlphaclaw();

    expect(result.status).toBe(200);
    expect(
      fetchMock.mock.calls.some(([url]) => String(url).includes("/commits/main")),
    ).toBe(true);
  });

  it("returns 502 when the managed update bridge fails", async () => {
    const fetchMock = vi.fn(async () => {
      throw new Error("bridge unreachable");
    });
    const { service } = createService({
      env: {
        ALPHACLAW_MANAGED_UPDATE_URL: "http://bridge:3180/update",
        ALPHACLAW_MANAGED_UPDATE_TOKEN: "bridge-token",
      },
      fetchMock,
    });

    const result = await service.updateAlphaclaw();

    expect(result.status).toBe(502);
    expect(result.body.ok).toBe(false);
    expect(result.body.code).toBe("managed_update_preflight_failed");
    expect(result.body.error).toContain("No update was submitted");
    expect(result.body.updateStrategy).toEqual(
      expect.objectContaining({ action: "managed-update" }),
    );
  });

  it("returns 500 when copying updated AlphaClaw files fails", async () => {
    const execMock = vi.fn((cmd, opts, callback) => {
      callback(null, "added 1 package", "");
    });
    const execFileMock = vi.fn((file, args, opts, callback) => {
      callback(new Error("disk full"));
    });
    const { service } = createService({
      execMock,
      execFileMock,
      fsImpl: createFsMock({ existsSync: vi.fn(() => false) }),
    });

    const result = await service.updateAlphaclaw();

    expect(result.status).toBe(500);
    expect(result.body.error).toBe(
      "Failed to copy updated AlphaClaw files: disk full",
    );
    expect(execMock).toHaveBeenCalledTimes(1);
    expect(execFileMock).toHaveBeenCalledTimes(1);
  });

  it("still succeeds when the update marker cannot be written", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const execMock = vi.fn().mockImplementation((cmd, opts, callback) => {
      callback(null, "added 1 package", "");
    });
    const fsMock = createFsMock({
      existsSync: vi.fn(() => false),
      writeFileSync: vi.fn((target) => {
        if (String(target).includes(".alphaclaw-update-pending")) {
          throw new Error("read-only filesystem");
        }
      }),
    });
    const { service } = createService({ execMock, fsImpl: fsMock });

    const result = await service.updateAlphaclaw();

    expect(result.status).toBe(200);
    expect(result.body.ok).toBe(true);
    expect(
      logSpy.mock.calls.some(([message]) =>
        String(message).includes(
          "Could not write update marker: read-only filesystem",
        ),
      ),
    ).toBe(true);
  });

  it("exits with the intentional-restart code (75) on container platforms, draining first", async () => {
    const exitSpy = vi.spyOn(process, "exit").mockImplementation((code) => {
      throw new Error(`exit ${code}`);
    });
    const drain = vi.fn(async () => {});
    const { service } = createService({ env: { RENDER: "true" }, drain });

    // 75 = EX_TEMPFAIL: the supervising wrapper relaunches immediately
    // without counting it toward crash thresholds; old wrappers treat it
    // like any other nonzero exit (no worse than the old exit 1).
    await expect(service.restartProcess()).rejects.toThrow("exit 75");
    expect(drain).toHaveBeenCalledTimes(1);
    expect(exitSpy).toHaveBeenCalledWith(75);
  });

  it("latches the lifecycle exiting state before draining", async () => {
    vi.spyOn(process, "exit").mockImplementation((code) => {
      throw new Error(`exit ${code}`);
    });
    const calls = [];
    const markExiting = vi.fn((code) => calls.push(["markExiting", code]));
    const drain = vi.fn(async () => calls.push(["drain"]));
    const onRestart = vi.fn(() => calls.push(["onRestart"]));

    // Container path: the latch carries the intentional-restart code so a
    // SIGTERM inside the ≤10s drain window exits 75 instead of double-draining.
    // The restart record is written before the drain, so the next boot reads
    // as an AlphaClaw restart.
    const { service } = createService({
      env: { RENDER: "true" },
      drain,
      markExiting,
      onRestart,
    });
    await expect(service.restartProcess()).rejects.toThrow("exit 75");
    expect(calls).toEqual([["markExiting", 75], ["onRestart"], ["drain"]]);

    // Respawn (VPS) path: the latch carries the clean-exit code.
    const originalSpawn = childProcess.spawn;
    childProcess.spawn = vi.fn(() => ({ unref: vi.fn() }));
    try {
      calls.length = 0;
      const { service: vpsService } = createService({
        env: {},
        fsImpl: { ...fs, existsSync: vi.fn(() => false) },
        drain,
        markExiting,
      });
      await expect(vpsService.restartProcess()).rejects.toThrow("exit 0");
      expect(calls).toEqual([["markExiting", 0], ["drain"]]);
    } finally {
      childProcess.spawn = originalSpawn;
    }
  });

  it("the respawned process boots from the recorded deployment env, not this process's .env-merged env", async () => {
    const { recordDeploymentEnvBaseline, getDeploymentEnvBaseline } = require("../../lib/server/deployment-only-env");
    recordDeploymentEnvBaseline({ PATH: "/usr/bin", SETUP_PASSWORD: "from-platform" });
    vi.spyOn(process, "exit").mockImplementation((code) => {
      throw new Error(`exit ${code}`);
    });
    const originalSpawn = childProcess.spawn;
    childProcess.spawn = vi.fn(() => ({ unref: vi.fn() }));
    const savedFileValue = process.env.ALPH50_FROM_DOTENV;
    process.env.ALPH50_FROM_DOTENV = "loaded-from-env-file";
    try {
      const { service } = createService({ env: {}, fsImpl: { ...fs, existsSync: vi.fn(() => false) }, drain: vi.fn(async () => {}) });
      await expect(service.restartProcess()).rejects.toThrow("exit 0");
      const spawnOptions = childProcess.spawn.mock.calls[0][2];
      expect(spawnOptions.env).toBe(getDeploymentEnvBaseline());
      expect(spawnOptions.env).toEqual({ PATH: "/usr/bin", SETUP_PASSWORD: "from-platform" });
    } finally {
      childProcess.spawn = originalSpawn;
      if (savedFileValue === undefined) delete process.env.ALPH50_FROM_DOTENV;
      else process.env.ALPH50_FROM_DOTENV = savedFileValue;
    }
  });

  it("spawns a detached replacement process outside containers, draining first", async () => {
    const exitSpy = vi.spyOn(process, "exit").mockImplementation((code) => {
      throw new Error(`exit ${code}`);
    });
    const originalSpawn = childProcess.spawn;
    const unref = vi.fn();
    childProcess.spawn = vi.fn(() => ({ unref }));
    const drain = vi.fn(async () => {});
    try {
      const { service } = createService({
        env: {},
        fsImpl: { ...fs, existsSync: vi.fn(() => false) },
        drain,
      });

      await expect(service.restartProcess()).rejects.toThrow("exit 0");
      expect(drain).toHaveBeenCalledTimes(1);
      // NOT stdio:"inherit": an inherited pipe loses its reader when this
      // process exits and the child dies on EPIPE at its first log line —
      // output goes to the respawn log (fd array) or "ignore" as fallback.
      expect(childProcess.spawn).toHaveBeenCalledWith(
        process.argv[0],
        process.argv.slice(1),
        expect.objectContaining({ detached: true }),
      );
      const spawnOptions = childProcess.spawn.mock.calls[0][2];
      expect(
        spawnOptions.stdio === "ignore" ||
          (Array.isArray(spawnOptions.stdio) &&
            spawnOptions.stdio[0] === "ignore"),
      ).toBe(true);
      expect(spawnOptions.stdio).not.toBe("inherit");
      expect(unref).toHaveBeenCalledTimes(1);
      expect(exitSpy).toHaveBeenCalledWith(0);
    } finally {
      childProcess.spawn = originalSpawn;
    }
  });

  it("exits even when drain rejects (bounded restart path)", async () => {
    const exitSpy = vi.spyOn(process, "exit").mockImplementation((code) => {
      throw new Error(`exit ${code}`);
    });
    const drain = vi.fn(async () => {
      throw new Error("drain failed");
    });
    const { service } = createService({ env: { RENDER: "true" }, drain });

    await expect(service.restartProcess()).rejects.toThrow("exit 75");
    expect(exitSpy).toHaveBeenCalledWith(75);
  });

  it("writes update marker to kRootDir on successful self-update", async () => {
    const execMock = vi.fn().mockImplementation((cmd, opts, callback) => {
      callback(null, "added 1 package", "");
    });
    const fsMock = createFsMock({ existsSync: vi.fn(() => false) });
    const { service } = createService({
      execMock,
      fsImpl: fsMock,
    });

    const result = await service.updateAlphaclaw();

    expect(result.status).toBe(200);
    const markerPath = path.join(kRootDir, ".alphaclaw-update-pending");
    const markerCall = fsMock.writeFileSync.mock.calls.find(
      (call) => call[0] === markerPath,
    );
    expect(markerCall).toBeTruthy();
    const markerData = JSON.parse(markerCall[1]);
    expect(markerData).toHaveProperty("from");
    expect(markerData).toHaveProperty("ts");
  });

  it("never sends GITHUB_TOKEN or GH_TOKEN to registry.npmjs.org on direct or template-fallback checks", async () => {
    vi.stubEnv("GITHUB_TOKEN", "gh-token");
    vi.stubEnv("GH_TOKEN", "gh-alt");
    try {
      const seen = [];
      const fetchMock = vi.fn(async (url, options = {}) => {
        seen.push({ url: String(url), headers: options.headers || {} });
        if (String(url).includes("raw.githubusercontent.com")) {
          return createFetchResponse({
            body: { dependencies: { "@chrysb/alphaclaw": "0.9.2" } },
          });
        }
        return createFetchResponse({
          body: {
            "dist-tags": { latest: "99.0.0" },
            versions: { "0.9.2": { dependencies: { openclaw: "2026.4.11" } } },
          },
        });
      });

      const { service: selfHosted } = createService({
        env: { GITHUB_TOKEN: "gh-token" },
        fetchMock,
        fsImpl: { ...fs, existsSync: vi.fn(() => false) },
      });
      await selfHosted.getVersionStatus(true);

      const { service: templateFallback } = createService({
        env: { RAILWAY_ENVIRONMENT: "production", GITHUB_TOKEN: "gh-token" },
        fetchMock,
      });
      await templateFallback.getVersionStatus(true);

      const npmCalls = seen.filter((entry) => entry.url.startsWith("https://registry.npmjs.org/"));
      expect(npmCalls.length).toBe(2);
      for (const call of npmCalls) {
        expect(call.headers).toEqual({
          Accept: "application/vnd.npm.install-v1+json",
          "User-Agent": "alphaclaw",
        });
        expect(call.headers.Authorization).toBeUndefined();
      }
      const rawCalls = seen.filter((entry) => entry.url.startsWith("https://raw.githubusercontent.com/"));
      expect(rawCalls.length).toBe(1);
      expect(rawCalls[0].headers.Authorization).toBe("Bearer gh-token");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("calls killGatewayNow after restartProcess drain on timeout, rejection, and completion (reaping any survivor)", async () => {
    const exitSpy = vi.spyOn(process, "exit").mockImplementation((code) => {
      throw new Error(`exit ${code}`);
    });
    const killOnTimeout = vi.fn();
    const { service: slowService } = createService({
      env: { RENDER: "true" },
      drain: () => new Promise(() => {}),
      killGatewayNow: killOnTimeout,
      drainTimeoutMs: 25,
    });
    await expect(slowService.restartProcess()).rejects.toThrow("exit 75");
    expect(killOnTimeout).toHaveBeenCalledTimes(1);

    const killOnFast = vi.fn();
    const { service: fastService } = createService({
      env: { RENDER: "true" },
      drain: async () => {},
      killGatewayNow: killOnFast,
      drainTimeoutMs: 500,
    });
    await expect(fastService.restartProcess()).rejects.toThrow("exit 75");
    expect(killOnFast).toHaveBeenCalledTimes(1);

    const killOnReject = vi.fn();
    const { service: failingService } = createService({
      env: { RENDER: "true" },
      drain: async () => {
        throw new Error("drain boom");
      },
      killGatewayNow: killOnReject,
      drainTimeoutMs: 500,
    });
    await expect(failingService.restartProcess()).rejects.toThrow("exit 75");
    expect(killOnReject).toHaveBeenCalledTimes(1);
    expect(exitSpy).toHaveBeenCalledTimes(3);

    const serverSource = fs.readFileSync(
      path.join(__dirname, "..", "..", "lib", "server.js"),
      "utf8",
    );
    const wireStart = serverSource.indexOf("const alphaclawVersionService = createAlphaclawVersionService({");
    expect(wireStart).toBeGreaterThan(-1);
    const wireBlock = serverSource.slice(wireStart, serverSource.indexOf("\n});", wireStart));
    expect(wireBlock).toContain("killGatewayNow: killManagedGatewayChildNow");
  });

  it("passes only an allowlisted environment to npm install, excluding production secrets", async () => {
    const execMock = vi.fn((cmd, opts, callback) => {
      callback(null, "added 1 package", "");
    });
    const { service } = createService({
      env: {
        PATH: "/usr/local/bin:/usr/bin",
        HOME: "/home/tester",
        TMPDIR: "/tmp/custom",
        NODE_ENV: "production",
        HTTPS_PROXY: "http://proxy.example:8080",
        no_proxy: "localhost,127.0.0.1",
        npm_config_registry: "https://registry.npmjs.org/",
        npm_config_cache: "/tmp/npm-cache",
        npm_config__authToken: "dummy-npm-auth",
        "npm_config_//registry.npmjs.org/:_authToken": "dummy-scoped-auth",
        NPM_CONFIG_OTP: "123456",
        NPM_CONFIG_KEY: "dummy-client-key",
        NPM_CONFIG_USERCONFIG: "/tmp/evil.npmrc",
        SETUP_PASSWORD: "dummy-setup-password",
        OPENCLAW_GATEWAY_TOKEN: "dummy-gateway-token",
        OPENAI_API_KEY: "dummy-openai-key",
        ANTHROPIC_API_KEY: "dummy-anthropic-key",
        GITHUB_TOKEN: "dummy-github-token",
        ALPHACLAW_MANAGED_UPDATE_TOKEN: "dummy-managed-token",
        NPM_TOKEN: "dummy-npm-token",
      },
      execMock,
      fsImpl: createFsMock({ existsSync: vi.fn(() => false) }),
    });

    const result = await service.updateAlphaclaw();
    expect(result.status).toBe(200);
    const npmEnv = execMock.mock.calls[0][1].env;
    expect(npmEnv).toMatchObject({
      PATH: "/usr/local/bin:/usr/bin",
      HOME: "/home/tester",
      TMPDIR: "/tmp/custom",
      NODE_ENV: "production",
      HTTPS_PROXY: "http://proxy.example:8080",
      no_proxy: "localhost,127.0.0.1",
      npm_config_registry: "https://registry.npmjs.org/",
      npm_config_cache: "/tmp/npm-cache",
      npm_config_update_notifier: "false",
      npm_config_fund: "false",
      npm_config_audit: "false",
    });
    for (const secretKey of [
      "SETUP_PASSWORD",
      "OPENCLAW_GATEWAY_TOKEN",
      "OPENAI_API_KEY",
      "ANTHROPIC_API_KEY",
      "GITHUB_TOKEN",
      "ALPHACLAW_MANAGED_UPDATE_TOKEN",
      "NPM_TOKEN",
      "npm_config__authToken",
      "npm_config_//registry.npmjs.org/:_authToken",
      "NPM_CONFIG_OTP",
      "NPM_CONFIG_KEY",
      "NPM_CONFIG_USERCONFIG",
    ]) {
      expect(npmEnv).not.toHaveProperty(secretKey);
    }
  });

  it("stages into a sibling directory on cross-device installs and cleans up on stage copy failure", async () => {
    const installRoot = fs.mkdtempSync(path.join(os.tmpdir(), "alphaclaw-xdev-install-"));
    const originalWriteMarker = path.join(kRootDir, ".alphaclaw-update-pending");
    try {
      const destModules = path.join(installRoot, "node_modules");
      fs.mkdirSync(path.join(destModules, "alphaclaw"), { recursive: true });
      fs.writeFileSync(path.join(destModules, "alphaclaw", "package.json"), '{"version":"1.0.0"}');

      const makeXdevFs = () => ({
        ...fs,
        existsSync: (p) => (p === "/.dockerenv" ? false : fs.existsSync(p)),
        statSync: (p, opts) => {
          const st = fs.statSync(p, opts);
          if (String(p).includes("alphaclaw-update-")) {
            return Object.assign(Object.create(Object.getPrototypeOf(st)), st, { dev: st.dev + 1 });
          }
          return st;
        },
        writeFileSync: (p, data, opts) => {
          if (p === originalWriteMarker) return;
          return fs.writeFileSync(p, data, opts);
        },
      });

      const populateStaged = (cwd, version) => {
        const staged = path.join(cwd, "node_modules");
        fs.mkdirSync(path.join(staged, "alphaclaw"), { recursive: true });
        fs.writeFileSync(path.join(staged, "alphaclaw", "package.json"), JSON.stringify({ version }));
      };

      // Stage copy failure must leave dest intact and clean up .node_modules-stage-*.
      const failExec = vi.fn((cmd, opts, cb) => {
        populateStaged(opts.cwd, "2.0.0");
        cb(null, "", "");
      });
      const failCp = vi.fn((file, args, opts, cb) => cb(new Error("ENOSPC")));
      const { service: failSvc } = createService({
        execMock: failExec,
        execFileMock: failCp,
        fsImpl: makeXdevFs(),
        resolveSelfDependency: () => ({ installDir: installRoot, key: "alphaclaw", spec: "npm:@chrysb/alphaclaw@1.0.0", isGit: false }),
      });
      const failed = await failSvc.updateAlphaclaw();
      expect(failed.status).toBe(500);
      expect(failed.body.error).toContain("Failed to stage");
      expect(fs.readFileSync(path.join(destModules, "alphaclaw", "package.json"), "utf8")).toBe('{"version":"1.0.0"}');
      expect(fs.readdirSync(installRoot)).toEqual(["node_modules"]);

      // Successful cross-device stage + swap updates dest and leaves no stage/backup dirs.
      const okExec = vi.fn((cmd, opts, cb) => {
        populateStaged(opts.cwd, "2.1.0");
        cb(null, "", "");
      });
      const okCp = vi.fn((file, args, opts, cb) => originalExecFile(file, args, opts, cb));
      const { service: okSvc } = createService({
        execMock: okExec,
        execFileMock: okCp,
        fsImpl: makeXdevFs(),
        resolveSelfDependency: () => ({ installDir: installRoot, key: "alphaclaw", spec: "npm:@chrysb/alphaclaw@1.0.0", isGit: false }),
      });
      const ok = await okSvc.updateAlphaclaw();
      expect(ok.status).toBe(200);
      expect(okCp).toHaveBeenCalledTimes(1);
      expect(okCp.mock.calls[0][1][2]).toMatch(/\.node_modules-stage-/);
      expect(fs.readFileSync(path.join(destModules, "alphaclaw", "package.json"), "utf8")).toBe('{"version":"2.1.0"}');
      expect(fs.readdirSync(installRoot)).toEqual(["node_modules"]);
    } finally {
      fs.rmSync(installRoot, { recursive: true, force: true });
    }
  });

  it("atomically swaps node_modules on the same filesystem while preserving sibling packages and rolling back on rename failure", async () => {
    const installRoot = fs.mkdtempSync(path.join(os.tmpdir(), "alphaclaw-atomic-install-"));
    const originalWriteMarker = path.join(kRootDir, ".alphaclaw-update-pending");
    try {
      const destModules = path.join(installRoot, "node_modules");
      fs.mkdirSync(path.join(destModules, "alphaclaw"), { recursive: true });
      fs.mkdirSync(path.join(destModules, "other"), { recursive: true });
      fs.mkdirSync(path.join(destModules, ".bin"), { recursive: true });
      fs.writeFileSync(path.join(destModules, "alphaclaw", "package.json"), '{"version":"1.0.0"}');
      fs.writeFileSync(path.join(destModules, "other", "keep.txt"), "kept");
      fs.symlinkSync("../alphaclaw/bin.js", path.join(destModules, ".bin", "alphaclaw"));
      fs.symlinkSync("../other/cli.js", path.join(destModules, ".bin", "other-cli"));

      const populateStaged = (cwd, version) => {
        const staged = path.join(cwd, "node_modules");
        fs.mkdirSync(path.join(staged, "alphaclaw"), { recursive: true });
        fs.mkdirSync(path.join(staged, ".bin"), { recursive: true });
        fs.writeFileSync(path.join(staged, "alphaclaw", "package.json"), JSON.stringify({ version }));
        fs.writeFileSync(path.join(staged, ".package-lock.json"), "{}");
        fs.symlinkSync("../alphaclaw/new-bin.js", path.join(staged, ".bin", "alphaclaw"));
      };

      const fsWithSafeMarker = {
        ...fs,
        existsSync: (p) => (p === "/.dockerenv" ? false : fs.existsSync(p)),
        writeFileSync: (p, data, opts) => {
          if (p === originalWriteMarker) return;
          return fs.writeFileSync(p, data, opts);
        },
      };

      const execMock = vi.fn((cmd, opts, callback) => {
        populateStaged(opts.cwd, "2.0.0");
        callback(null, "added 1 package", "");
      });
      const execFileMock = vi.fn((file, args, opts, callback) => callback(null, "", ""));

      const { service } = createService({
        execMock,
        execFileMock,
        fsImpl: fsWithSafeMarker,
        resolveSelfDependency: () => ({ installDir: installRoot, key: "alphaclaw", spec: "npm:@chrysb/alphaclaw@1.0.0", isGit: false }),
      });

      const res = await service.updateAlphaclaw();
      expect(res.status).toBe(200);
      expect(execFileMock).not.toHaveBeenCalled();
      expect(fs.readFileSync(path.join(destModules, "alphaclaw", "package.json"), "utf8")).toBe('{"version":"2.0.0"}');
      expect(fs.readFileSync(path.join(destModules, "other", "keep.txt"), "utf8")).toBe("kept");
      expect(fs.existsSync(path.join(destModules, ".package-lock.json"))).toBe(true);
      expect(fs.readlinkSync(path.join(destModules, ".bin", "alphaclaw"))).toBe("../alphaclaw/new-bin.js");
      expect(fs.readlinkSync(path.join(destModules, ".bin", "other-cli"))).toBe("../other/cli.js");
      expect(fs.readdirSync(installRoot)).toEqual(["node_modules"]);

      // Simulate a failure on the second rename (stage -> dest): backup must roll back to dest.
      let renameCalls = 0;
      const fsRollback = {
        ...fsWithSafeMarker,
        renameSync: (from, to) => {
          renameCalls += 1;
          if (renameCalls === 2) {
            throw Object.assign(new Error("simulated swap failure"), { code: "EIO" });
          }
          return fs.renameSync(from, to);
        },
      };
      const execMockFail = vi.fn((cmd, opts, callback) => {
        populateStaged(opts.cwd, "3.0.0");
        callback(null, "added 1 package", "");
      });
      const { service: rollbackService } = createService({
        execMock: execMockFail,
        execFileMock,
        fsImpl: fsRollback,
        resolveSelfDependency: () => ({ installDir: installRoot, key: "alphaclaw", spec: "npm:@chrysb/alphaclaw@2.0.0", isGit: false }),
      });

      const failed = await rollbackService.updateAlphaclaw();
      expect(failed.status).toBe(500);
      expect(fs.readFileSync(path.join(destModules, "alphaclaw", "package.json"), "utf8")).toBe('{"version":"2.0.0"}');
      expect(fs.readFileSync(path.join(destModules, "other", "keep.txt"), "utf8")).toBe("kept");
      expect(fs.readdirSync(installRoot)).toEqual(["node_modules"]);
    } finally {
      fs.rmSync(installRoot, { recursive: true, force: true });
    }
  });

  it("preserves directory permission modes on sibling packages during atomic node_modules swap", async () => {
    const installRoot = fs.mkdtempSync(path.join(os.tmpdir(), "alphaclaw-dirmode-"));
    const destModules = path.join(installRoot, "node_modules");
    const privateDir = path.join(destModules, "other", "restricted");
    fs.mkdirSync(path.join(destModules, "alphaclaw"), { recursive: true });
    fs.writeFileSync(path.join(destModules, "alphaclaw", "package.json"), '{"version":"1.0.0"}');
    fs.mkdirSync(privateDir, { recursive: true, mode: 0o700 });
    fs.chmodSync(privateDir, 0o700);
    fs.writeFileSync(path.join(privateDir, "item.txt"), "data", { mode: 0o600 });

    const originalWriteMarker = path.join(kRootDir, ".alphaclaw-update-pending");
    const fsWithSafeMarker = {
      ...fs,
      writeFileSync: (target, data, ...rest) => {
        if (target === originalWriteMarker) return;
        return fs.writeFileSync(target, data, ...rest);
      },
    };
    const execMock = vi.fn((_cmd, opts, callback) => {
      const stagedPkg = path.join(opts.cwd, "node_modules", "alphaclaw");
      fs.mkdirSync(stagedPkg, { recursive: true });
      fs.writeFileSync(path.join(stagedPkg, "package.json"), '{"version":"2.0.0"}');
      callback(null, "added 1 package", "");
    });
    const execFileMock = vi.fn((_file, _args, _opts, cb) => cb(null, "", ""));

    try {
      const { service } = createService({
        execMock,
        execFileMock,
        fsImpl: fsWithSafeMarker,
        resolveSelfDependency: () => ({ installDir: installRoot, key: "alphaclaw", spec: "npm:@chrysb/alphaclaw@1.0.0", isGit: false }),
      });
      const result = await service.updateAlphaclaw();
      expect(result.status).toBe(200);
      expect(fs.statSync(privateDir).mode & 0o777).toBe(0o700);
      expect(fs.statSync(path.join(privateDir, "item.txt")).mode & 0o777).toBe(0o600);
    } finally {
      fs.rmSync(installRoot, { recursive: true, force: true });
    }
  });

  it("aborts without overwriting live node_modules when cross-device staging mkdtempSync fails with ENOSPC", async () => {
    const installRoot = fs.mkdtempSync(path.join(os.tmpdir(), "alphaclaw-enospc-"));
    const destModules = path.join(installRoot, "node_modules");
    fs.mkdirSync(path.join(destModules, "alphaclaw"), { recursive: true });
    fs.writeFileSync(path.join(destModules, "alphaclaw", "package.json"), '{"version":"1.0.0"}');

    const originalWriteMarker = path.join(kRootDir, ".alphaclaw-update-pending");
    const fsEnospc = {
      ...fs,
      writeFileSync: (target, data, ...rest) => {
        if (target === originalWriteMarker) return;
        return fs.writeFileSync(target, data, ...rest);
      },
      statSync: (target, ...rest) => {
        const st = fs.statSync(target, ...rest);
        if (String(target) === installRoot) {
          return Object.assign(Object.create(Object.getPrototypeOf(st)), st, { dev: st.dev + 999 });
        }
        return st;
      },
      lstatSync: (target, ...rest) => {
        const st = fs.lstatSync(target, ...rest);
        if (String(target) === destModules) {
          return Object.assign(Object.create(Object.getPrototypeOf(st)), st, { dev: st.dev + 999 });
        }
        return st;
      },
      mkdtempSync: (prefix, ...rest) => {
        if (String(prefix).startsWith(path.join(installRoot, ".node_modules-stage-"))) {
          throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
        }
        return fs.mkdtempSync(prefix, ...rest);
      },
    };
    const execMock = vi.fn((_cmd, opts, callback) => {
      const stagedPkg = path.join(opts.cwd, "node_modules", "alphaclaw");
      fs.mkdirSync(stagedPkg, { recursive: true });
      fs.writeFileSync(path.join(stagedPkg, "package.json"), '{"version":"2.0.0"}');
      callback(null, "added 1 package", "");
    });
    const execFileMock = vi.fn((_file, _args, _opts, cb) => cb(null, "", ""));

    try {
      const { service } = createService({
        execMock,
        execFileMock,
        fsImpl: fsEnospc,
        resolveSelfDependency: () => ({ installDir: installRoot, key: "alphaclaw", spec: "npm:@chrysb/alphaclaw@1.0.0", isGit: false }),
      });
      const result = await service.updateAlphaclaw();
      expect(result.status).toBe(500);
      expect(result.body.error).toMatch(/staging directory/i);
      expect(execFileMock).not.toHaveBeenCalled();
      expect(fs.readFileSync(path.join(destModules, "alphaclaw", "package.json"), "utf8")).toBe('{"version":"1.0.0"}');
    } finally {
      fs.rmSync(installRoot, { recursive: true, force: true });
    }
  });

  it("strips production secrets from the pending-update boot npm install subprocess in bin/alphaclaw.js", () => {
    const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), "alphaclaw-pending-env-"));
    const rootDir = path.join(scratchDir, "root");
    const fakeNpmDir = path.join(scratchDir, "fake-npm");
    const capturedPath = path.join(scratchDir, "captured-env.json");
    fs.mkdirSync(rootDir, { recursive: true });
    fs.mkdirSync(fakeNpmDir, { recursive: true });
    fs.writeFileSync(path.join(rootDir, ".alphaclaw-update-pending"), JSON.stringify({ from: "0.10.363" }));
    fs.writeFileSync(
      path.join(fakeNpmDir, "npm"),
      [
        `#!${process.execPath}`,
        'const fs = require("fs");',
        `fs.writeFileSync(${JSON.stringify(capturedPath)}, JSON.stringify({ args: process.argv.slice(2), keys: Object.keys(process.env).sort(), registry: process.env.npm_config_registry || null, updateNotifier: process.env.npm_config_update_notifier || null }));`,
      ].join("\n") + "\n",
      { mode: 0o755 },
    );

    const binPath = path.resolve(__dirname, "../../bin/alphaclaw.js");
    const preloadPath = writeNpmInstallPreload(scratchDir);
    try {
      const result = childProcess.spawnSync(
        process.execPath,
        ["--require", preloadPath, binPath, "--root-dir", rootDir, "admin", "manifest", "--json"],
        {
          encoding: "utf8",
          env: {
            PATH: `${fakeNpmDir}${path.delimiter}${process.env.PATH || ""}`,
            HOME: rootDir,
            SETUP_PASSWORD: "secret-setup-password",
            GITHUB_TOKEN: "ghp_secret_boot_token",
            ANTHROPIC_API_KEY: "sk-ant-boot-secret",
            npm_config__authToken: "npm_secret_boot_token",
            npm_config_registry: "https://registry.npmjs.org/",
          },
          timeout: 30000,
        },
      );
      expect(result.status).toBe(0);
      expect(fs.existsSync(capturedPath)).toBe(true);
      const captured = JSON.parse(fs.readFileSync(capturedPath, "utf8"));
      expect(captured.args.slice(0, 2)).toEqual(["install", "@chrysb/alphaclaw@latest"]);
      expect(captured.keys).not.toContain("SETUP_PASSWORD");
      expect(captured.keys).not.toContain("GITHUB_TOKEN");
      expect(captured.keys).not.toContain("ANTHROPIC_API_KEY");
      expect(captured.keys).not.toContain("npm_config__authToken");
      expect(captured.keys).toContain("PATH");
      expect(captured.registry).toBe("https://registry.npmjs.org/");
      expect(captured.updateNotifier).toBe("false");
    } finally {
      fs.rmSync(scratchDir, { recursive: true, force: true });
    }
  });
});
