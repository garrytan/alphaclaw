const fs = require("fs");
const os = require("os");
const path = require("path");

const {
  resolveOpenclawConfigPath,
  OpenclawConfigReadError,
  readOpenclawConfig,
  readOpenclawConfigForWrite,
  updateOpenclawConfig,
  writeOpenclawConfig,
} = require("../../lib/server/openclaw-config");
// readOpenclawConfig is used by the agents-shape tests below.

// A config only openclaw itself can parse (JSON5 comments, trailing commas,
// ${ENV} substitution). alphaclaw must refuse to rewrite it — anything else
// would wipe the operator's config (E2).
const kJson5Fixture = `{
  // operator-maintained config
  gateway: {
    auth: { token: "\${GATEWAY_AUTH_TOKEN}" },
  },
  channels: {
    telegram: { botToken: "\${TELEGRAM_BOT_TOKEN}", },
  },
}
`;

describe("server/openclaw-config", () => {
  let openclawDir = "";

  beforeEach(() => {
    openclawDir = fs.mkdtempSync(path.join(os.tmpdir(), "alphaclaw-config-"));
  });

  afterEach(() => {
    if (openclawDir) fs.rmSync(openclawDir, { recursive: true, force: true });
  });

  const configPath = () => resolveOpenclawConfigPath({ openclawDir });

  describe("readOpenclawConfigForWrite", () => {
    it("treats a missing file as a legitimate empty config", () => {
      expect(readOpenclawConfigForWrite({ openclawDir })).toEqual({});
    });

    it("throws OpenclawConfigReadError on a JSON5-style file and leaves it untouched", () => {
      fs.writeFileSync(configPath(), kJson5Fixture);
      let caught = null;
      try {
        readOpenclawConfigForWrite({ openclawDir });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(OpenclawConfigReadError);
      expect(caught.code).toBe("OPENCLAW_CONFIG_UNREADABLE");
      expect(caught.configPath).toBe(configPath());
      expect(fs.readFileSync(configPath(), "utf8")).toBe(kJson5Fixture);
    });

    it("throws when the root is not an object", () => {
      fs.writeFileSync(configPath(), "[1, 2]");
      expect(() => readOpenclawConfigForWrite({ openclawDir })).toThrow(
        OpenclawConfigReadError,
      );
      fs.writeFileSync(configPath(), '"just a string"');
      expect(() => readOpenclawConfigForWrite({ openclawDir })).toThrow(
        OpenclawConfigReadError,
      );
    });

    it("wraps non-ENOENT read errors in OpenclawConfigReadError", () => {
      const fsModule = {
        readFileSync: () => {
          throw Object.assign(new Error("permission denied"), { code: "EACCES" });
        },
      };
      expect(() =>
        readOpenclawConfigForWrite({ fsModule, openclawDir }),
      ).toThrow(OpenclawConfigReadError);
    });

    it("parses a valid config", () => {
      fs.writeFileSync(configPath(), JSON.stringify({ channels: {} }));
      expect(readOpenclawConfigForWrite({ openclawDir })).toEqual({
        channels: {},
      });
    });
  });

  describe("readOpenclawConfig (legacy read-only fallback)", () => {
    it("returns the fallback on parse failure instead of throwing", () => {
      fs.writeFileSync(configPath(), kJson5Fixture);
      expect(readOpenclawConfig({ openclawDir })).toEqual({});
      expect(readOpenclawConfig({ openclawDir, fallback: { a: 1 } })).toEqual({
        a: 1,
      });
    });

    it("returns the fallback when the file is missing", () => {
      expect(readOpenclawConfig({ openclawDir })).toEqual({});
    });

    it("returns the parsed config when readable", () => {
      fs.writeFileSync(configPath(), '{"x": 2}');
      expect(readOpenclawConfig({ openclawDir })).toEqual({ x: 2 });
    });
  });

  describe("updateOpenclawConfig", () => {
    it("writes atomically and returns the mutate result", () => {
      fs.writeFileSync(configPath(), JSON.stringify({ keep: true }));
      const result = updateOpenclawConfig({
        openclawDir,
        mutate: (cfg) => {
          cfg.added = "yes";
          return { custom: 42 };
        },
      });
      expect(result.custom).toBe(42);
      expect(result.configPath).toBe(configPath());
      expect(result.config).toEqual({ keep: true, added: "yes" });

      const written = JSON.parse(fs.readFileSync(configPath(), "utf8"));
      expect(written).toEqual({ keep: true, added: "yes" });
      // No torn temp files or leftover locks.
      const leftovers = fs
        .readdirSync(openclawDir)
        .filter((name) => name.endsWith(".tmp") || name.endsWith(".lock"));
      expect(leftovers).toEqual([]);
    });

    it("keeps a 0600 openclaw.json at 0600 and creates a new one at 0600", () => {
      if (process.platform === "win32") return;
      fs.writeFileSync(configPath(), JSON.stringify({ keep: true }));
      fs.chmodSync(configPath(), 0o600);
      updateOpenclawConfig({ openclawDir, mutate: (cfg) => { cfg.added = "yes"; } });
      expect(fs.statSync(configPath()).mode & 0o777).toBe(0o600);
      fs.rmSync(configPath());
      updateOpenclawConfig({ openclawDir, mutate: (cfg) => { cfg.created = true; } });
      expect(fs.statSync(configPath()).mode & 0o777).toBe(0o600);
    });

    it("bootstraps a missing config through the mutate callback", () => {
      const result = updateOpenclawConfig({
        openclawDir,
        mutate: (cfg) => {
          cfg.fresh = true;
        },
      });
      expect(result.config).toEqual({ fresh: true });
      expect(JSON.parse(fs.readFileSync(configPath(), "utf8"))).toEqual({
        fresh: true,
      });
    });

    describe("file permissions (GST-2299)", () => {
      let previousUmask;
      beforeEach(() => {
        previousUmask = process.umask(0o022);
      });
      afterEach(() => {
        process.umask(previousUmask);
      });

      it.skipIf(process.platform === "win32")("tightens a world-readable openclaw.json back to 0600 on the next write", () => {
        fs.writeFileSync(configPath(), JSON.stringify({ keep: true }), { mode: 0o644 });
        writeOpenclawConfig({ openclawDir, config: { keep: true } });
        expect(fs.statSync(configPath()).mode & 0o777).toBe(0o600);
      });
    });

    it("fails closed on an unparseable config: throws and never writes", () => {
      fs.writeFileSync(configPath(), kJson5Fixture);
      const mutate = vi.fn();
      expect(() => updateOpenclawConfig({ openclawDir, mutate })).toThrow(
        OpenclawConfigReadError,
      );
      expect(mutate).not.toHaveBeenCalled();
      // Byte-identical: nothing was wiped or rewritten.
      expect(fs.readFileSync(configPath(), "utf8")).toBe(kJson5Fixture);
      // The lock is released even on failure.
      expect(fs.existsSync(`${configPath()}.lock`)).toBe(false);
    });
  });

  describe("writeOpenclawConfig", () => {
    it("writes the config atomically with default spacing", () => {
      writeOpenclawConfig({ openclawDir, config: { a: 1 } });
      expect(fs.readFileSync(configPath(), "utf8")).toBe(
        JSON.stringify({ a: 1 }, null, 2),
      );
      const leftovers = fs
        .readdirSync(openclawDir)
        .filter((name) => name.endsWith(".tmp"));
      expect(leftovers).toEqual([]);
    });
  });

  describe("agents shape preservation (OpenClaw 2026.8 agents.entries)", () => {
    const writeRaw = (obj) =>
      fs.writeFileSync(configPath(), JSON.stringify(obj, null, 2));

    it("reads keyed agents.entries as agents.list for every consumer", () => {
      writeRaw({ agents: { entries: { main: { model: { id: "opus" } } } } });
      const cfg = readOpenclawConfig({ openclawDir });
      expect(cfg.agents.list).toEqual([{ id: "main", model: { id: "opus" } }]);
      expect("entries" in cfg.agents).toBe(false);
    });

    it("preserves the entries shape when writing back a list-shaped config", () => {
      writeRaw({ agents: { entries: { main: {} } } });
      // Simulate the read-modify-write cycle AlphaClaw performs.
      const cfg = readOpenclawConfig({ openclawDir });
      cfg.agents.list.push({ id: "work", model: { id: "sonnet" } });
      writeOpenclawConfig({ openclawDir, config: cfg });

      const onDisk = JSON.parse(fs.readFileSync(configPath(), "utf8"));
      expect(onDisk.agents.entries).toEqual({
        main: {},
        work: { model: { id: "sonnet" } },
      });
      expect("list" in onDisk.agents).toBe(false);
    });

    it("keeps a legacy list-shaped config as a list", () => {
      writeRaw({ agents: { list: [{ id: "main" }] } });
      const cfg = readOpenclawConfig({ openclawDir });
      writeOpenclawConfig({ openclawDir, config: cfg });
      const onDisk = JSON.parse(fs.readFileSync(configPath(), "utf8"));
      expect(onDisk.agents.list).toEqual([{ id: "main" }]);
      expect("entries" in onDisk.agents).toBe(false);
    });

    it("updateOpenclawConfig preserves the entries shape under lock", () => {
      writeRaw({ agents: { entries: { main: {} } } });
      updateOpenclawConfig({
        openclawDir,
        mutate: (config) => {
          // The mutate closure sees the normalized list shape.
          expect(Array.isArray(config.agents.list)).toBe(true);
          config.agents.list.push({ id: "extra" });
        },
      });
      const onDisk = JSON.parse(fs.readFileSync(configPath(), "utf8"));
      expect(Object.keys(onDisk.agents.entries).sort()).toEqual(["extra", "main"]);
    });
  });

  describe("stat-validated cache and single-parse updateOpenclawConfig", () => {
    it("caches repeated readOpenclawConfig calls without re-reading disk and isolates caller mutations", async () => {
      fs.writeFileSync(configPath(), JSON.stringify({ gateway: { port: 18789 }, nested: { a: 1 } }));
      // Wait past the 50ms coarse-tick racy-stat window so both mtime and ctime settle.
      await new Promise((resolve) => setTimeout(resolve, 65));
      const readSpy = vi.spyOn(fs, "readFileSync");
      try {
        const first = readOpenclawConfig({ openclawDir });
        expect(first).toEqual({ gateway: { port: 18789 }, nested: { a: 1 } });
        expect(readSpy).toHaveBeenCalledTimes(1);

        // Mutating the returned object must never corrupt the cache.
        first.gateway.port = 99999;
        first.nested.a = 999;

        const second = readOpenclawConfig({ openclawDir });
        expect(second).toEqual({ gateway: { port: 18789 }, nested: { a: 1 } });
        expect(readSpy).toHaveBeenCalledTimes(1);
      } finally {
        readSpy.mockRestore();
      }
    });

    it("invalidates the cache on writeOpenclawConfig, updateOpenclawConfig, and external stat changes", () => {
      fs.writeFileSync(configPath(), JSON.stringify({ v: 1 }));
      expect(readOpenclawConfig({ openclawDir })).toEqual({ v: 1 });

      writeOpenclawConfig({ openclawDir, config: { v: 2 } });
      expect(readOpenclawConfig({ openclawDir })).toEqual({ v: 2 });

      updateOpenclawConfig({
        openclawDir,
        mutate: (cfg) => {
          cfg.v = 3;
        },
      });
      expect(readOpenclawConfig({ openclawDir })).toEqual({ v: 3 });

      // External write changing size/mtime invalidates cache immediately.
      fs.writeFileSync(configPath(), JSON.stringify({ v: 4, extra: "changed" }));
      expect(readOpenclawConfig({ openclawDir })).toEqual({ v: 4, extra: "changed" });
    });

    it("does not serve stale cache for same-tick equal-length overwrites within the racy-stat window", () => {
      fs.writeFileSync(configPath(), JSON.stringify({ token: "aaaa" }));
      expect(readOpenclawConfig({ openclawDir })).toEqual({ token: "aaaa" });
      // Same-length overwrite inside the coarse filesystem tick window must not hit stale cache.
      fs.writeFileSync(configPath(), JSON.stringify({ token: "bbbb" }));
      expect(readOpenclawConfig({ openclawDir })).toEqual({ token: "bbbb" });
    });

    it("updateOpenclawConfig reads and parses openclaw.json only once under lock", () => {
      fs.writeFileSync(
        configPath(),
        JSON.stringify({ agents: { entries: { main: { model: { id: "opus" } } } } }),
      );
      const readSpy = vi.spyOn(fs, "readFileSync");
      try {
        updateOpenclawConfig({
          openclawDir,
          mutate: (cfg) => {
            cfg.touched = true;
          },
        });
        const configReads = readSpy.mock.calls.filter(([p]) => p === configPath());
        expect(configReads).toHaveLength(1);
      } finally {
        readSpy.mockRestore();
      }
    });
  });
});
