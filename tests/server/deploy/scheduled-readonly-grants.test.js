const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");

const {
  applyScheduledReadOnlyGrantsOnce,
  resolveOpenclawBin,
  kMarkerBasename,
  kBackupBasename,
  grantsEqual,
} = require("../../../lib/server/deploy/scheduled-readonly-grants");

// Synthetic, value-agnostic grants. The real jobIds and Garry's private
// Telegram topic live only in the operator-dropped spec at deploy time and are
// deliberately never committed to any repo (public template or this one).
const kEntries = [
  {
    jobId: "job-synthetic-0001",
    scope: "health.read",
    channel: "telegram",
    to: "-100000000001",
    threadId: "100",
    enabled: true,
  },
  {
    jobId: "job-synthetic-0002",
    scope: "health.read",
    channel: "telegram",
    to: "-100000000001",
    threadId: "100",
    enabled: true,
  },
];

const sha256 = (buf) => crypto.createHash("sha256").update(buf).digest("hex");

const silentLogger = { log: () => {}, warn: () => {} };

// Build a scratch openclaw dir with a base config and a matching spec file.
const scaffold = (baseConfig, { entries = kEntries, specOverrides = {} } = {}) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sched-grants-test-"));
  const openclawDir = path.join(root, ".openclaw");
  fs.mkdirSync(openclawDir, { recursive: true });
  const configPath = path.join(openclawDir, "openclaw.json");
  fs.writeFileSync(configPath, JSON.stringify(baseConfig, null, 2));
  const expectedSha256 = sha256(fs.readFileSync(configPath));
  const specPath = path.join(root, "spec.json");
  fs.writeFileSync(
    specPath,
    JSON.stringify(
      { pluginId: "ghome", expectedSha256, entries, ...specOverrides },
      null,
      2,
    ),
  );
  return { root, openclawDir, configPath, specPath, expectedSha256 };
};

const readConfig = (configPath) => JSON.parse(fs.readFileSync(configPath, "utf8"));
const grantsAt = (cfg, pluginId = "ghome") =>
  cfg?.plugins?.entries?.[pluginId]?.config?.health?.scheduledReadOnlyGrants;
const markerExists = (openclawDir) =>
  fs.existsSync(path.join(openclawDir, kMarkerBasename));

const okValidate = () => undefined;
const failValidate = () => {
  const err = new Error("rejected");
  err.stderr = "gateway: Invalid input";
  throw err;
};

const kBaseWithGhome = {
  gateway: {},
  plugins: { entries: { ghome: { config: { health: {} } } } },
};

// A minimal real OpenClaw plugin whose manifest declares the load-bearing
// subset of ghome's health.scheduledReadOnlyGrants schema: scope is locked to
// "health.read", channel to "telegram", and each grant is a closed object.
// Dropped on disk and referenced via plugins.load.paths so the real
// `openclaw config validate` actually inspects the candidate grants against
// this schema. Proving the strict validator: a widened grant (scope outside
// the enum) and a stale/absent plugin (grants never inspected) must BOTH fail
// open, and only a schema-valid grant with a loaded plugin applies.
const kFixturePluginManifest = {
  id: "ghome",
  name: "GHome Fixture",
  description: "fixture plugin for scheduled-readonly-grants validation tests",
  categories: ["other"],
  activation: { onStartup: false },
  configSchema: {
    type: "object",
    additionalProperties: true,
    properties: {
      health: {
        type: "object",
        additionalProperties: true,
        properties: {
          scheduledReadOnlyGrants: {
            type: "array",
            items: {
              type: "object",
              additionalProperties: false,
              required: ["jobId", "channel", "to"],
              properties: {
                jobId: { type: "string", pattern: "^[A-Za-z0-9._-]+$" },
                enabled: { type: "boolean" },
                scope: { type: "string", enum: ["health.read"] },
                channel: { type: "string", enum: ["telegram"] },
                to: { type: "string", minLength: 1 },
                threadId: {
                  anyOf: [
                    { type: "integer", minimum: 1 },
                    { type: "string", pattern: "^[1-9][0-9]{0,19}$" },
                  ],
                },
              },
            },
          },
        },
      },
    },
  },
};

const writeFixturePlugin = (root) => {
  const dir = path.join(root, "ghome-fixture-plugin");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "package.json"),
    JSON.stringify(
      {
        name: "@fixture/openclaw-ghome",
        version: "1.0.0",
        type: "module",
        peerDependencies: { openclaw: "*" },
        openclaw: { extensions: ["./index.mjs"] },
      },
      null,
      2,
    ),
  );
  fs.writeFileSync(
    path.join(dir, "index.mjs"),
    'export default { id: "ghome", name: "GHome Fixture", register() {} };\n',
  );
  fs.writeFileSync(
    path.join(dir, "openclaw.plugin.json"),
    JSON.stringify(kFixturePluginManifest, null, 2),
  );
  return dir;
};

const cleanup = (root) => {
  try {
    fs.rmSync(root, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
};

describe("deploy/scheduled-readonly-grants", () => {
  const roots = [];
  const make = (...args) => {
    const built = scaffold(...args);
    roots.push(built.root);
    return built;
  };
  afterEach(() => {
    while (roots.length) cleanup(roots.pop());
  });

  // Scaffold a config whose ghome plugin is really present on disk (via
  // plugins.load.paths) so the installed `openclaw config validate` inspects
  // the candidate grants against the fixture schema.
  const makeFixtureScaffold = (entries = kEntries) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "sched-grants-fixture-"));
    roots.push(root);
    const fixtureDir = writeFixturePlugin(root);
    const openclawDir = path.join(root, ".openclaw");
    fs.mkdirSync(openclawDir, { recursive: true });
    const configPath = path.join(openclawDir, "openclaw.json");
    const baseConfig = {
      gateway: {},
      plugins: {
        load: { paths: [fixtureDir] },
        entries: { ghome: { config: { health: {} } } },
      },
    };
    fs.writeFileSync(configPath, JSON.stringify(baseConfig, null, 2));
    const expectedSha256 = sha256(fs.readFileSync(configPath));
    const specPath = path.join(root, "spec.json");
    fs.writeFileSync(
      specPath,
      JSON.stringify({ pluginId: "ghome", expectedSha256, entries }, null, 2),
    );
    return { root, openclawDir, configPath, specPath };
  };

  it("applies the grants once when the config check passes, writes a 0600 backup and a one-shot marker", () => {
    const { openclawDir, configPath } = make(kBaseWithGhome);
    const result = applyScheduledReadOnlyGrantsOnce({
      openclawDir,
      specPath: path.join(openclawDir, "..", "spec.json"),
      logger: silentLogger,
      validate: okValidate,
    });
    expect(result.outcome).toBe("applied");
    expect(grantsAt(readConfig(configPath))).toEqual(kEntries);
    expect(markerExists(openclawDir)).toBe(true);
    // backup exists and is 0600
    const backup = path.join(openclawDir, kBackupBasename);
    expect(fs.existsSync(backup)).toBe(true);
    expect(fs.statSync(backup).mode & 0o777).toBe(0o600);
    // live config stays 0600
    expect(fs.statSync(configPath).mode & 0o777).toBe(0o600);
  });

  it("is a no-op on a second run (consumed marker) so watchdog relaunches do nothing", () => {
    const { openclawDir } = make(kBaseWithGhome);
    const specPath = path.join(openclawDir, "..", "spec.json");
    expect(
      applyScheduledReadOnlyGrantsOnce({ openclawDir, specPath, logger: silentLogger, validate: okValidate }).outcome,
    ).toBe("applied");
    const second = applyScheduledReadOnlyGrantsOnce({
      openclawDir,
      specPath,
      logger: silentLogger,
      validate: () => {
        throw new Error("validate must not run when the marker is present");
      },
    });
    expect(second.outcome).toBe("already_applied");
  });

  it("FAILS OPEN on a failed config check: leaves openclaw.json byte-exact, writes no marker (gateway still boots)", () => {
    const { openclawDir, configPath } = make(kBaseWithGhome);
    const before = fs.readFileSync(configPath);
    const result = applyScheduledReadOnlyGrantsOnce({
      openclawDir,
      specPath: path.join(openclawDir, "..", "spec.json"),
      logger: silentLogger,
      validate: failValidate,
    });
    expect(result.outcome).toBe("validate_failed");
    // The live config was never changed — original bytes exactly.
    expect(Buffer.compare(before, fs.readFileSync(configPath))).toBe(0);
    expect(grantsAt(readConfig(configPath))).toBeUndefined();
    expect(markerExists(openclawDir)).toBe(false);
  });

  it("FAILS OPEN on a hash mismatch: never touches a drifted config and writes no marker", () => {
    const { openclawDir, configPath, specPath } = make(kBaseWithGhome);
    // Drift the config after the spec hash was recorded.
    fs.writeFileSync(
      configPath,
      JSON.stringify({ ...kBaseWithGhome, drifted: true }, null, 2),
    );
    const before = fs.readFileSync(configPath);
    const result = applyScheduledReadOnlyGrantsOnce({
      openclawDir,
      specPath,
      logger: silentLogger,
      validate: okValidate,
    });
    expect(result.outcome).toBe("hash_mismatch");
    expect(Buffer.compare(before, fs.readFileSync(configPath))).toBe(0);
    expect(markerExists(openclawDir)).toBe(false);
  });

  it("is inert when no spec path is configured", () => {
    const { openclawDir } = make(kBaseWithGhome);
    expect(
      applyScheduledReadOnlyGrantsOnce({ openclawDir, specPath: null, logger: silentLogger, validate: okValidate }).outcome,
    ).toBe("disabled");
    expect(markerExists(openclawDir)).toBe(false);
  });

  it("fails open when the spec file is missing or malformed", () => {
    const { openclawDir } = make(kBaseWithGhome);
    expect(
      applyScheduledReadOnlyGrantsOnce({
        openclawDir,
        specPath: path.join(openclawDir, "nope.json"),
        logger: silentLogger,
        validate: okValidate,
      }).outcome,
    ).toBe("no_spec_file");

    const badSpec = path.join(openclawDir, "bad.json");
    fs.writeFileSync(badSpec, "{ not json");
    expect(
      applyScheduledReadOnlyGrantsOnce({ openclawDir, specPath: badSpec, logger: silentLogger, validate: okValidate }).outcome,
    ).toBe("spec_invalid");
  });

  it("rejects a spec whose expectedSha256 or entries are malformed", () => {
    const { openclawDir } = make(kBaseWithGhome, { specOverrides: {} });
    const specDir = path.join(openclawDir, "..");
    const badHash = path.join(specDir, "badhash.json");
    fs.writeFileSync(
      badHash,
      JSON.stringify({ pluginId: "ghome", expectedSha256: "xyz", entries: kEntries }),
    );
    expect(
      applyScheduledReadOnlyGrantsOnce({ openclawDir, specPath: badHash, logger: silentLogger, validate: okValidate }).outcome,
    ).toBe("spec_invalid");

    const noEntries = path.join(specDir, "noentries.json");
    fs.writeFileSync(
      noEntries,
      JSON.stringify({ pluginId: "ghome", expectedSha256: "a".repeat(64), entries: [] }),
    );
    expect(
      applyScheduledReadOnlyGrantsOnce({ openclawDir, specPath: noEntries, logger: silentLogger, validate: okValidate }).outcome,
    ).toBe("spec_invalid");
  });

  it("fails open when the target plugin is not configured (never invents a plugin entry)", () => {
    const { openclawDir, configPath, specPath } = make({ gateway: {}, plugins: { entries: {} } });
    const before = fs.readFileSync(configPath);
    const result = applyScheduledReadOnlyGrantsOnce({
      openclawDir,
      specPath,
      logger: silentLogger,
      validate: okValidate,
    });
    expect(result.outcome).toBe("plugin_absent");
    expect(Buffer.compare(before, fs.readFileSync(configPath))).toBe(0);
    expect(markerExists(openclawDir)).toBe(false);
  });

  it("marks and skips the write when the grants already match (idempotent)", () => {
    const base = {
      gateway: {},
      plugins: { entries: { ghome: { config: { health: { scheduledReadOnlyGrants: kEntries } } } } },
    };
    const { openclawDir, configPath, specPath } = make(base);
    const before = fs.readFileSync(configPath);
    const result = applyScheduledReadOnlyGrantsOnce({
      openclawDir,
      specPath,
      logger: silentLogger,
      validate: () => {
        throw new Error("validate must not run when grants already match");
      },
    });
    expect(result.outcome).toBe("already_present");
    expect(Buffer.compare(before, fs.readFileSync(configPath))).toBe(0);
    expect(markerExists(openclawDir)).toBe(true);
  });

  it("restores the 0600 backup when the live write cannot be verified", () => {
    const { openclawDir, configPath, specPath } = make(kBaseWithGhome);
    const before = fs.readFileSync(configPath);
    // A validate that passes but a mutator-independent corruption: wrap fs so
    // the post-write verify read returns a config without the grants.
    const realReadFileSync = fs.readFileSync;
    let verifyReads = 0;
    const fsModule = new Proxy(fs, {
      get(target, prop) {
        if (prop === "readFileSync") {
          return (p, ...rest) => {
            const out = realReadFileSync.call(target, p, ...rest);
            // Corrupt only the verify read of the live config (after the write).
            if (String(p) === configPath && typeof out === "string" && out.includes("scheduledReadOnlyGrants")) {
              verifyReads += 1;
              return JSON.stringify({ ...kBaseWithGhome });
            }
            return out;
          };
        }
        return target[prop];
      },
    });
    const result = applyScheduledReadOnlyGrantsOnce({
      openclawDir,
      specPath,
      logger: silentLogger,
      validate: okValidate,
      fsModule,
    });
    expect(result.outcome).toBe("verify_failed");
    expect(verifyReads).toBeGreaterThan(0);
    // Backup restored the original bytes.
    expect(Buffer.compare(before, realReadFileSync(configPath))).toBe(0);
    expect(markerExists(openclawDir)).toBe(false);
  });

  describe("real `openclaw config validate` integration (installed CLI)", () => {
    const bin = resolveOpenclawBin();
    const maybe = bin ? it : it.skip;

    // The installed OpenClaw CLI mutes its own stdout (including `--json`) when
    // it sees VITEST in the environment — it is itself vitest-tested. The real
    // deploy box never sets VITEST, so these integration tests spawn the probe
    // with a production-like env (VITEST cleared for the synchronous applier
    // call only) so the child actually emits its verdict and we exercise the
    // real schema/warning rejection rather than a muted-output parse failure.
    const applyReal = (args) => {
      const saved = process.env.VITEST;
      delete process.env.VITEST;
      try {
        return applyScheduledReadOnlyGrantsOnce(args);
      } finally {
        if (saved !== undefined) process.env.VITEST = saved;
      }
    };

    maybe("applies against a config the real OpenClaw validates (good check on a copy)", () => {
      // The ghome plugin is really loaded (plugins.load.paths), so the real
      // `config validate` inspects the grants against its schema and passes.
      const { openclawDir, configPath, specPath } = makeFixtureScaffold();
      const result = applyReal({ openclawDir, specPath, logger: silentLogger });
      expect(result.outcome).toBe("applied");
      expect(grantsAt(readConfig(configPath))).toEqual(kEntries);
      expect(markerExists(openclawDir)).toBe(true);
    });

    maybe("fails open when the real schema rejects a widened grant (scope outside health.read)", () => {
      // A grant that widens access beyond the fixed read-only scope. The real
      // schema (scope enum = ["health.read"]) rejects it (valid:false), so the
      // applier must never commit it.
      const widened = [{ ...kEntries[0], scope: "admin.write" }];
      const { openclawDir, configPath, specPath } = makeFixtureScaffold(widened);
      const before = fs.readFileSync(configPath);
      const result = applyReal({ openclawDir, specPath, logger: silentLogger });
      expect(result.outcome).toBe("validate_failed");
      expect(Buffer.compare(before, fs.readFileSync(configPath))).toBe(0);
      expect(markerExists(openclawDir)).toBe(false);
    });

    maybe("fails open when the configured plugin never loads (grants left uninspected)", () => {
      // ghome entry present but NO plugin on disk: the real `config validate`
      // exits 0 with only a `plugins.entries.ghome` "plugin not found" warning.
      // The strict validator must treat that as a failure — the grants were
      // never schema-checked — rather than letting an unvetted grant commit.
      const { openclawDir, configPath, specPath } = make(kBaseWithGhome);
      const before = fs.readFileSync(configPath);
      const result = applyReal({ openclawDir, specPath, logger: silentLogger });
      expect(result.outcome).toBe("validate_failed");
      expect(Buffer.compare(before, fs.readFileSync(configPath))).toBe(0);
      expect(markerExists(openclawDir)).toBe(false);
    });

    maybe("fails open when the real OpenClaw rejects the candidate (failed check on a copy)", () => {
      // A config the real OpenClaw rejects (gateway must be an object), with
      // the ghome entry present so the applier reaches the validate step.
      const base = {
        gateway: "not-an-object",
        plugins: { entries: { ghome: { config: { health: {} } } } },
      };
      const { openclawDir, configPath, specPath } = make(base);
      const before = fs.readFileSync(configPath);
      const result = applyReal({ openclawDir, specPath, logger: silentLogger });
      expect(result.outcome).toBe("validate_failed");
      // Live config untouched — the gateway would still boot on the original.
      expect(Buffer.compare(before, fs.readFileSync(configPath))).toBe(0);
      expect(markerExists(openclawDir)).toBe(false);
    });
  });

  it("keeps the backup under a protected openclaw.json rotation name (not readable via browse)", () => {
    // The browse secret guard only protects openclaw.json and its `.pre-`/.bak
    // rotations; a copy under any other name would leak inline credentials.
    expect(kBackupBasename.startsWith("openclaw.json.pre-")).toBe(true);
  });

  it("re-checks the hash immediately before the live write and never writes over a late change", () => {
    const { openclawDir, configPath, specPath } = make(kBaseWithGhome);
    const realReadFileSync = fs.readFileSync;
    let binaryConfigReads = 0;
    const fsModule = new Proxy(fs, {
      get(target, prop) {
        if (prop === "readFileSync") {
          return (p, opts) => {
            const isBinaryConfig =
              String(p) === configPath &&
              (opts === undefined || (opts && typeof opts !== "string" && opts.encoding == null));
            if (isBinaryConfig) {
              binaryConfigReads += 1;
              // First binary read is the initial hash; simulate a concurrent
              // writer mutating the file before the late re-check and write.
              if (binaryConfigReads >= 2) {
                return Buffer.from(JSON.stringify({ ...kBaseWithGhome, changed: true }, null, 2));
              }
            }
            return realReadFileSync.call(target, p, opts);
          };
        }
        return target[prop];
      },
    });
    const before = fs.readFileSync(configPath);
    const result = applyScheduledReadOnlyGrantsOnce({
      openclawDir,
      specPath,
      logger: silentLogger,
      validate: okValidate,
      fsModule,
    });
    expect(result.outcome).toBe("hash_mismatch");
    expect(Buffer.compare(before, fs.readFileSync(configPath))).toBe(0);
    expect(markerExists(openclawDir)).toBe(false);
  });

  it("grantsEqual is order-sensitive on the array and key-order-insensitive per entry", () => {
    expect(grantsEqual(kEntries, kEntries)).toBe(true);
    expect(grantsEqual(kEntries, [kEntries[1], kEntries[0]])).toBe(false);
    const reordered = { enabled: true, scope: "health.read", jobId: "job-synthetic-0001", channel: "telegram", to: "-100000000001", threadId: "100" };
    expect(grantsEqual([kEntries[0]], [reordered])).toBe(true);
  });
});
