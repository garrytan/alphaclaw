const fs = require("fs");
const os = require("os");
const path = require("path");

const {
  promoteCloneToTarget,
  alignHookTransforms,
  applySecretExtraction,
} = require("../../lib/server/onboarding/import/import-applier");

const kTempDirs = [];

const createTempDir = () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "alphaclaw-import-applier-"));
  kTempDirs.push(tempDir);
  return tempDir;
};

afterEach(() => {
  while (kTempDirs.length > 0) {
    fs.rmSync(kTempDirs.pop(), { recursive: true, force: true });
  }
});

describe("import-applier", () => {
  it("merges imported files into an existing target directory", () => {
    const tempDir = createTempDir();
    const targetDir = createTempDir();

    fs.writeFileSync(
      path.join(tempDir, "openclaw.json"),
      JSON.stringify({ channels: { telegram: { enabled: true } } }, null, 2),
      "utf8",
    );
    fs.mkdirSync(path.join(tempDir, "workspace"), { recursive: true });
    fs.writeFileSync(
      path.join(tempDir, "workspace", "AGENTS.md"),
      "# imported workspace\n",
      "utf8",
    );

    fs.writeFileSync(
      path.join(targetDir, "openclaw.json"),
      JSON.stringify({ channels: { telegram: { enabled: false } } }, null, 2),
      "utf8",
    );
    fs.writeFileSync(
      path.join(targetDir, "exec-approvals.json"),
      JSON.stringify({ version: 1, defaults: { security: "full" } }, null, 2),
      "utf8",
    );

    const result = promoteCloneToTarget({
      fs,
      tempDir,
      targetDir,
    });

    expect(result).toEqual({ ok: true });
    expect(
      JSON.parse(fs.readFileSync(path.join(targetDir, "openclaw.json"), "utf8")),
    ).toEqual({
      channels: { telegram: { enabled: true } },
    });
    expect(
      fs.readFileSync(path.join(targetDir, "workspace", "AGENTS.md"), "utf8"),
    ).toBe("# imported workspace\n");
    expect(fs.existsSync(path.join(targetDir, "exec-approvals.json"))).toBe(true);
    expect(fs.existsSync(tempDir)).toBe(false);
  });

  it("relocates mismatched hook transforms into _backup and writes a shim", () => {
    const baseDir = createTempDir();
    const legacyTransformDir = path.join(
      baseDir,
      "hooks",
      "transforms",
      "fathom-webhook",
      "scripts",
    );
    fs.mkdirSync(legacyTransformDir, { recursive: true });
    fs.writeFileSync(
      path.join(legacyTransformDir, "fathom-transform.mjs"),
      "export default async function transform(payload) {\n  return payload;\n}\n",
      "utf8",
    );
    fs.writeFileSync(
      path.join(legacyTransformDir, "helper.mjs"),
      "export const helper = true;\n",
      "utf8",
    );
    fs.writeFileSync(
      path.join(baseDir, "openclaw.json"),
      JSON.stringify(
        {
          hooks: {
            mappings: [
              {
                name: "Fathom",
                match: { path: "/fathom" },
                transform: {
                  module: "fathom-webhook/scripts/fathom-transform.mjs",
                },
              },
            ],
          },
        },
        null,
        2,
      ),
      "utf8",
    );

    const result = alignHookTransforms({
      fs,
      baseDir,
      configFiles: ["openclaw.json"],
    });

    expect(result).toEqual({ alignedCount: 1 });
    expect(
      fs.existsSync(
        path.join(baseDir, "hooks", "transforms", "fathom-webhook"),
      ),
    ).toBe(false);
    expect(
      fs.existsSync(
        path.join(
          baseDir,
          "hooks",
          "transforms",
          "_backup",
          "fathom-webhook",
          "scripts",
          "fathom-transform.mjs",
        ),
      ),
    ).toBe(true);
    expect(
      fs.existsSync(
        path.join(
          baseDir,
          "hooks",
          "transforms",
          "_backup",
          "fathom-webhook",
          "scripts",
          "helper.mjs",
        ),
      ),
    ).toBe(true);

    const shimPath = path.join(
      baseDir,
      "hooks",
      "transforms",
      "fathom",
      "fathom-transform.mjs",
    );
    expect(fs.existsSync(shimPath)).toBe(true);
    expect(fs.readFileSync(shimPath, "utf8")).toContain(
      '../_backup/fathom-webhook/scripts/fathom-transform.mjs',
    );

    const updatedConfig = JSON.parse(
      fs.readFileSync(path.join(baseDir, "openclaw.json"), "utf8"),
    );
    expect(updatedConfig.hooks.mappings[0].match.path).toBe("fathom");
    expect(updatedConfig.hooks.mappings[0].transform.module).toBe(
      "fathom/fathom-transform.mjs",
    );
  });

  it("normalizes imported hook paths with leading slashes", () => {
    const baseDir = createTempDir();
    const configPath = path.join(baseDir, "openclaw.json");
    fs.writeFileSync(
      configPath,
      JSON.stringify(
        {
          hooks: {
            mappings: [
              {
                name: "Notion",
                match: { path: "//notion-comments" },
                transform: {
                  module: "notion-comments/notion-comments-transform.mjs",
                },
              },
            ],
          },
        },
        null,
        2,
      ),
      "utf8",
    );

    const result = alignHookTransforms({
      fs,
      baseDir,
      configFiles: ["openclaw.json"],
    });

    expect(result).toEqual({ alignedCount: 0 });
    const updatedConfig = JSON.parse(fs.readFileSync(configPath, "utf8"));
    expect(updatedConfig.hooks.mappings[0].match.path).toBe("notion-comments");
    expect(updatedConfig.hooks.mappings[0].transform.module).toBe(
      "notion-comments/notion-comments-transform.mjs",
    );
  });

  it("rewrites approved config secrets by config path before fallback replacement", () => {
    const baseDir = createTempDir();
    const configPath = path.join(baseDir, "openclaw.json");
    fs.writeFileSync(
      configPath,
      JSON.stringify(
        {
          channels: {
            discord: {
              token: "discord-live-secret",
            },
          },
          notes: {
            repeatedToken: "discord-live-secret",
          },
        },
        null,
        2,
      ),
      "utf8",
    );

    const result = applySecretExtraction({
      fs,
      baseDir,
      approvedSecrets: [
        {
          file: "openclaw.json",
          configPath: "channels.discord.token",
          value: "discord-live-secret",
          suggestedEnvVar: "DISCORD_BOT_TOKEN",
        },
      ],
    });

    expect(result).toEqual({
      envVars: [
        {
          key: "DISCORD_BOT_TOKEN",
          value: "discord-live-secret",
        },
      ],
    });

    const updatedConfig = JSON.parse(fs.readFileSync(configPath, "utf8"));
    expect(updatedConfig.channels.discord.token).toBe("${DISCORD_BOT_TOKEN}");
    expect(updatedConfig.notes.repeatedToken).toBe("${DISCORD_BOT_TOKEN}");
  });
});

const {
  canonicalizeConfigEnvRefs,
} = require("../../lib/server/onboarding/import/import-applier");

describe("import-applier promoteCloneToTarget edge cases", () => {
  it("rejects invalid temp directories", () => {
    const result = promoteCloneToTarget({
      fs,
      tempDir: "/etc/not-a-temp-dir",
      targetDir: createTempDir(),
    });
    expect(result).toEqual({ ok: false, error: "Invalid temp directory" });
  });

  it("rejects missing import source directories", () => {
    const tempDir = createTempDir();
    const result = promoteCloneToTarget({
      fs,
      tempDir,
      targetDir: path.join(tempDir, "target"),
      sourceSubdir: "missing-subdir",
    });
    expect(result).toEqual({
      ok: false,
      error: "Import source directory not found",
    });
  });

  it("merges a source subdir into a non-empty target and removes the temp dir", () => {
    const tempDir = createTempDir();
    const targetDir = createTempDir();
    fs.mkdirSync(path.join(tempDir, "workspace"), { recursive: true });
    fs.writeFileSync(
      path.join(tempDir, "workspace", "AGENTS.md"),
      "# imported\n",
      "utf8",
    );
    fs.writeFileSync(path.join(targetDir, "existing.md"), "keep\n", "utf8");

    const result = promoteCloneToTarget({
      fs,
      tempDir,
      targetDir,
      sourceSubdir: "workspace",
    });

    expect(result).toEqual({ ok: true });
    expect(fs.readFileSync(path.join(targetDir, "AGENTS.md"), "utf8")).toBe(
      "# imported\n",
    );
    expect(fs.existsSync(path.join(targetDir, "existing.md"))).toBe(true);
    expect(fs.existsSync(tempDir)).toBe(false);
  });

  it("replaces an existing empty target directory", () => {
    const tempDir = createTempDir();
    const parentDir = createTempDir();
    const targetDir = path.join(parentDir, "target");
    fs.mkdirSync(targetDir, { recursive: true });
    fs.writeFileSync(path.join(tempDir, "openclaw.json"), "{}", "utf8");

    const result = promoteCloneToTarget({ fs, tempDir, targetDir });

    expect(result).toEqual({ ok: true });
    expect(fs.existsSync(path.join(targetDir, "openclaw.json"))).toBe(true);
    expect(fs.existsSync(tempDir)).toBe(false);
  });

  it("cleans up replaceable bootstrap artifacts and their empty parents", () => {
    const tempDir = createTempDir();
    const targetDir = createTempDir();
    fs.writeFileSync(path.join(tempDir, "openclaw.json"), "{}", "utf8");
    fs.mkdirSync(path.join(targetDir, "workspace", "hooks", "bootstrap"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(targetDir, "workspace", "hooks", "bootstrap", "AGENTS.md"),
      "managed\n",
      "utf8",
    );
    fs.writeFileSync(path.join(targetDir, ".env"), "SECRET=1\n", "utf8");
    fs.writeFileSync(path.join(targetDir, "keep.md"), "keep\n", "utf8");

    const result = promoteCloneToTarget({
      fs,
      tempDir,
      targetDir,
      cleanupBootstrap: true,
    });

    expect(result).toEqual({ ok: true });
    expect(fs.existsSync(path.join(targetDir, "workspace", "hooks"))).toBe(false);
    expect(fs.existsSync(path.join(targetDir, ".env"))).toBe(false);
    expect(fs.existsSync(path.join(targetDir, "keep.md"))).toBe(true);
    expect(fs.existsSync(path.join(targetDir, "openclaw.json"))).toBe(true);
  });

  it("falls back to a recursive copy on cross-device rename errors", () => {
    const tempDir = path.join(os.tmpdir(), "alphaclaw-import-exdev-src");
    const targetDir = "/mnt/other-device/openclaw";
    const copies = [];
    const removed = [];
    const mockFs = {
      existsSync: (p) => p === tempDir,
      mkdirSync: vi.fn(),
      renameSync: () => {
        throw Object.assign(new Error("cross-device link"), { code: "EXDEV" });
      },
      readdirSync: (p) => {
        if (p === tempDir) {
          return [
            { name: "sub", isDirectory: () => true },
            { name: "a.txt", isDirectory: () => false },
          ];
        }
        if (p === path.join(tempDir, "sub")) {
          return [{ name: "b.txt", isDirectory: () => false }];
        }
        return [];
      },
      copyFileSync: (src, dest) => copies.push([src, dest]),
      rmSync: (p) => removed.push(p),
    };

    const result = promoteCloneToTarget({
      fs: mockFs,
      tempDir,
      targetDir,
    });

    expect(result).toEqual({ ok: true });
    expect(copies).toEqual([
      [path.join(tempDir, "sub", "b.txt"), path.join(targetDir, "sub", "b.txt")],
      [path.join(tempDir, "a.txt"), path.join(targetDir, "a.txt")],
    ]);
    expect(removed).toContain(tempDir);
  });

  it("reports cross-device copy failures", () => {
    const tempDir = path.join(os.tmpdir(), "alphaclaw-import-exdev-fail");
    const mockFs = {
      existsSync: (p) => p === tempDir,
      mkdirSync: vi.fn(),
      renameSync: () => {
        throw Object.assign(new Error("cross-device link"), { code: "EXDEV" });
      },
      readdirSync: () => [{ name: "a.txt", isDirectory: () => false }],
      copyFileSync: () => {
        throw new Error("disk full");
      },
      rmSync: vi.fn(),
    };

    const result = promoteCloneToTarget({
      fs: mockFs,
      tempDir,
      targetDir: "/mnt/other-device/openclaw",
    });

    expect(result).toEqual({
      ok: false,
      error: "Failed to copy clone: disk full",
    });
  });

  it("reports non-EXDEV rename failures", () => {
    const tempDir = path.join(os.tmpdir(), "alphaclaw-import-rename-fail");
    const mockFs = {
      existsSync: (p) => p === tempDir,
      mkdirSync: vi.fn(),
      renameSync: () => {
        throw new Error("EPERM: operation not permitted");
      },
    };

    const result = promoteCloneToTarget({
      fs: mockFs,
      tempDir,
      targetDir: "/opt/openclaw",
    });

    expect(result).toEqual({
      ok: false,
      error: "Failed to promote clone: EPERM: operation not permitted",
    });
  });

  it("merges entries via copy when per-entry renames hit EXDEV", () => {
    const tempDir = path.join(os.tmpdir(), "alphaclaw-import-exdev-merge");
    const targetDir = "/opt/openclaw-target";
    const copies = [];
    const removed = [];
    const mockFs = {
      existsSync: (p) => p === tempDir || p === targetDir,
      mkdirSync: vi.fn(),
      renameSync: () => {
        throw Object.assign(new Error("cross-device link"), { code: "EXDEV" });
      },
      readdirSync: (p, opts) => {
        if (p === targetDir) return ["existing.txt"];
        if (p === tempDir) {
          return [
            {},
            { name: "dir1", isDirectory: () => true },
            { name: "file1.txt", isDirectory: () => false },
          ];
        }
        if (p === path.join(tempDir, "dir1")) {
          return [{ name: "inner.txt", isDirectory: () => false }];
        }
        return [];
      },
      statSync: (p) => ({
        isDirectory: () => p === path.join(tempDir, "dir1"),
      }),
      copyFileSync: (src, dest) => copies.push([src, dest]),
      rmSync: (p) => removed.push(p),
    };

    const result = promoteCloneToTarget({ fs: mockFs, tempDir, targetDir });

    expect(result).toEqual({ ok: true });
    expect(copies).toEqual([
      [
        path.join(tempDir, "dir1", "inner.txt"),
        path.join(targetDir, "dir1", "inner.txt"),
      ],
      [path.join(tempDir, "file1.txt"), path.join(targetDir, "file1.txt")],
    ]);
    expect(removed).toContain(path.join(tempDir, "dir1"));
    expect(removed).toContain(path.join(tempDir, "file1.txt"));
    expect(removed).toContain(tempDir);
  });

  it("fails the merge when a per-entry rename raises a non-EXDEV error", () => {
    const tempDir = path.join(os.tmpdir(), "alphaclaw-import-merge-fail");
    const targetDir = "/opt/openclaw-target";
    const mockFs = {
      existsSync: (p) => p === tempDir || p === targetDir,
      mkdirSync: vi.fn(),
      renameSync: () => {
        throw new Error("EACCES: permission denied");
      },
      readdirSync: (p) => {
        if (p === targetDir) return ["existing.txt"];
        if (p === tempDir) {
          return [{ name: "file1.txt", isDirectory: () => false }];
        }
        return [];
      },
      rmSync: vi.fn(),
    };

    const result = promoteCloneToTarget({ fs: mockFs, tempDir, targetDir });

    expect(result).toEqual({
      ok: false,
      error: "Failed to promote clone: EACCES: permission denied",
    });
  });
});

describe("import-applier alignHookTransforms edge cases", () => {
  it("skips config files that are not valid JSON", () => {
    const tempDir = createTempDir();
    fs.writeFileSync(path.join(tempDir, "openclaw.json"), "not json", "utf8");

    const result = alignHookTransforms({
      fs,
      baseDir: tempDir,
      configFiles: ["openclaw.json"],
    });

    expect(result).toEqual({ alignedCount: 0 });
  });

  it("writes shims with non-relative-looking import paths for _backup hooks", () => {
    const baseDir = "/tmp/align-backup-hook";
    const configPath = path.join(baseDir, "openclaw.json");
    const files = new Map([
      [
        configPath,
        JSON.stringify({
          hooks: {
            mappings: [
              {
                match: { path: "_backup" },
                transform: { module: "_backup/legacy.mjs" },
              },
            ],
          },
        }),
      ],
    ]);
    const writes = new Map();
    const actualAbsolutePath = path.join(
      baseDir,
      "hooks",
      "transforms",
      "_backup",
      "legacy.mjs",
    );
    const sourceRoot = path.join(baseDir, "hooks", "transforms", "_backup");
    const mockFs = {
      readFileSync: (p) => {
        if (files.has(p)) return files.get(p);
        throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      },
      existsSync: (p) => p === actualAbsolutePath || p === sourceRoot,
      mkdirSync: vi.fn(),
      renameSync: vi.fn((from, to) => {
        if (writes.has(from)) {
          writes.set(to, writes.get(from));
          writes.delete(from);
        }
      }),
      writeFileSync: (p, content) => writes.set(p, content),
    };

    const result = alignHookTransforms({
      fs: mockFs,
      baseDir,
      configFiles: ["openclaw.json"],
    });

    expect(result).toEqual({ alignedCount: 1 });
    const shimPath = path.join(
      baseDir,
      "hooks",
      "transforms",
      "_backup",
      "_backup-transform.mjs",
    );
    expect(writes.get(shimPath)).toContain('from "./_backup/legacy.mjs"');
    const updatedConfig = JSON.parse(writes.get(configPath));
    expect(updatedConfig.hooks.mappings[0].transform.module).toBe(
      "_backup/_backup-transform.mjs",
    );
  });

  it("treats existence check failures as missing transform modules", () => {
    const baseDir = "/tmp/align-throwing-fs";
    const configPath = path.join(baseDir, "openclaw.json");
    const mockFs = {
      readFileSync: (p) => {
        if (p === configPath) {
          return JSON.stringify({
            hooks: {
              mappings: [
                {
                  match: { path: "gmail" },
                  transform: { module: "old-gmail/transform.mjs" },
                },
              ],
            },
          });
        }
        throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      },
      existsSync: () => {
        throw new Error("stat failure");
      },
      writeFileSync: vi.fn(),
    };

    const result = alignHookTransforms({
      fs: mockFs,
      baseDir,
      configFiles: ["openclaw.json"],
    });

    expect(result).toEqual({ alignedCount: 0 });
  });
});

describe("import-applier applySecretExtraction edge cases", () => {
  it("skips rewrites for files that escape the import directory", () => {
    const writeFileSync = vi.fn();
    const mockFs = {
      readFileSync: vi.fn(),
      writeFileSync,
    };

    const result = applySecretExtraction({
      fs: mockFs,
      baseDir: "/tmp/import-base",
      approvedSecrets: [
        {
          file: "nested/../../evil.json",
          configPath: "models.providers.openai.apiKey",
          value: "sk-escape-secret",
          suggestedEnvVar: "OPENAI_API_KEY",
        },
      ],
    });

    expect(result.envVars).toEqual([
      { key: "OPENAI_API_KEY", value: "sk-escape-secret" },
    ]);
    expect(writeFileSync).not.toHaveBeenCalled();
  });

  it("falls back to string replacement when config paths do not resolve", () => {
    const tempDir = createTempDir();
    fs.writeFileSync(
      path.join(tempDir, "config.json"),
      JSON.stringify({ token: "secret-value-one", other: "secret-value-two" }),
      "utf8",
    );

    const result = applySecretExtraction({
      fs,
      baseDir: tempDir,
      approvedSecrets: [
        {
          file: "config.json",
          configPath: "",
          value: "secret-value-one",
          suggestedEnvVar: "TOKEN_ONE",
        },
        {
          file: "config.json",
          configPath: "missing.branch.path",
          value: "secret-value-two",
          suggestedEnvVar: "TOKEN_TWO",
        },
      ],
    });

    expect(result.envVars).toEqual([
      { key: "TOKEN_ONE", value: "secret-value-one" },
      { key: "TOKEN_TWO", value: "secret-value-two" },
    ]);
    const content = fs.readFileSync(path.join(tempDir, "config.json"), "utf8");
    expect(content).toContain('"${TOKEN_ONE}"');
    expect(content).toContain('"${TOKEN_TWO}"');
    expect(content).not.toContain("secret-value-one");
    expect(content).not.toContain("secret-value-two");
  });

  it("rewrites secrets in non-JSON files via string replacement", () => {
    const tempDir = createTempDir();
    fs.writeFileSync(
      path.join(tempDir, "notes.txt"),
      'token: "plain-text-secret"\n',
      "utf8",
    );

    const result = applySecretExtraction({
      fs,
      baseDir: tempDir,
      approvedSecrets: [
        {
          file: "notes.txt",
          configPath: "token",
          value: "plain-text-secret",
          suggestedEnvVar: "PLAIN_TOKEN",
        },
      ],
    });

    expect(result.envVars).toEqual([
      { key: "PLAIN_TOKEN", value: "plain-text-secret" },
    ]);
    expect(fs.readFileSync(path.join(tempDir, "notes.txt"), "utf8")).toBe(
      'token: "${PLAIN_TOKEN}"\n',
    );
  });

  it("logs rewrite errors without throwing", () => {
    const mockFs = {
      readFileSync: () => {
        throw new Error("EACCES: read denied");
      },
      writeFileSync: vi.fn(),
    };
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const result = applySecretExtraction({
      fs: mockFs,
      baseDir: "/tmp/import-base",
      approvedSecrets: [
        {
          file: "config.json",
          configPath: "token",
          value: "some-secret",
          suggestedEnvVar: "SOME_TOKEN",
        },
      ],
    });

    expect(result.envVars).toEqual([{ key: "SOME_TOKEN", value: "some-secret" }]);
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining("[import] Rewrite error for"),
    );
  });
});

describe("import-applier canonicalizeConfigEnvRefs env var remapping", () => {
  it("drops empty keys and keeps the last value for duplicate keys", () => {
    const result = canonicalizeConfigEnvRefs({
      fs,
      baseDir: "/tmp/never-used",
      configFiles: [],
      envVars: [
        { key: "", value: "ignored" },
        { key: "SHARED_KEY", value: "first" },
        { key: "SHARED_KEY", value: "second" },
      ],
    });

    expect(result.envVars).toEqual([{ key: "SHARED_KEY", value: "second" }]);
    expect(result.rewrittenRefs).toBe(0);
    expect(result.renamedEnvVars).toBe(0);
  });
});

// H3: match.path / transform.module come from the imported (untrusted) config.
// A `../` module path must not move a host file into _backup (arb read/exfil)
// or write a shim outside baseDir (arb write) — both later git-synced.
describe("import-applier alignHookTransforms traversal containment (H3)", () => {
  it("skips a transform module that escapes the import base", () => {
    const baseDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "alphaclaw-h3-base-"),
    );
    kTempDirs.push(baseDir);
    const outsideDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "alphaclaw-h3-outside-"),
    );
    kTempDirs.push(outsideDir);

    const outsideFile = path.join(outsideDir, "host-transform.mjs");
    fs.writeFileSync(outsideFile, "// host secret\n", "utf8");

    // Relative path from the transforms root out to the planted host file.
    const escapingModule = path
      .relative(path.join(baseDir, "hooks", "transforms"), outsideFile)
      .split(path.sep)
      .join("/");
    expect(escapingModule.startsWith("../")).toBe(true);

    fs.writeFileSync(
      path.join(baseDir, "openclaw.json"),
      JSON.stringify({
        hooks: {
          mappings: [
            {
              match: { path: "evilhook" },
              transform: { module: escapingModule },
            },
          ],
        },
      }),
      "utf8",
    );

    const result = alignHookTransforms({
      fs,
      baseDir,
      configFiles: ["openclaw.json"],
    });

    // Nothing aligned; the host file was neither moved nor backed up.
    expect(result).toEqual({ alignedCount: 0 });
    expect(fs.readFileSync(outsideFile, "utf8")).toBe("// host secret\n");
    expect(
      fs.existsSync(path.join(baseDir, "hooks", "transforms", "_backup")),
    ).toBe(false);
    // No shim escaped the base either.
    expect(fs.existsSync(path.join(outsideDir, "evilhook"))).toBe(false);
  });

  it("still aligns a legitimate in-base transform module (allow-legit)", () => {
    const baseDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "alphaclaw-h3-legit-"),
    );
    kTempDirs.push(baseDir);
    const actualDir = path.join(baseDir, "hooks", "transforms", "old-gmail");
    fs.mkdirSync(actualDir, { recursive: true });
    fs.writeFileSync(path.join(actualDir, "transform.mjs"), "// t\n", "utf8");

    fs.writeFileSync(
      path.join(baseDir, "openclaw.json"),
      JSON.stringify({
        hooks: {
          mappings: [
            {
              match: { path: "gmail" },
              transform: { module: "old-gmail/transform.mjs" },
            },
          ],
        },
      }),
      "utf8",
    );

    const result = alignHookTransforms({
      fs,
      baseDir,
      configFiles: ["openclaw.json"],
    });

    expect(result.alignedCount).toBe(1);
    const shimPath = path.join(
      baseDir,
      "hooks",
      "transforms",
      "gmail",
      "gmail-transform.mjs",
    );
    expect(fs.existsSync(shimPath)).toBe(true);
  });

  describe("EXDEV cross-device symlink safety", () => {
    const createExdevFs = () => {
      const wrapped = Object.create(fs);
      wrapped.renameSync = () => {
        const err = new Error("EXDEV: cross-device link not permitted");
        err.code = "EXDEV";
        throw err;
      };
      return wrapped;
    };

    it("preserves valid internal relative symlinks without dereferencing on EXDEV copy and merge", () => {
      const exdevFs = createExdevFs();

      // Case 1: promoteCloneToTarget EXDEV -> copyDirRecursive
      const tempDir = createTempDir();
      const targetRoot = createTempDir();
      const targetDir = path.join(targetRoot, "promoted");
      fs.mkdirSync(path.join(tempDir, "shared"), { recursive: true });
      fs.mkdirSync(path.join(tempDir, "skills"), { recursive: true });
      fs.writeFileSync(path.join(tempDir, "shared", "note.txt"), "internal-content");
      fs.symlinkSync("../shared/note.txt", path.join(tempDir, "skills", "note-link.txt"));

      const res = promoteCloneToTarget({ fs: exdevFs, tempDir, targetDir });
      expect(res).toEqual({ ok: true });
      const copiedLink = path.join(targetDir, "skills", "note-link.txt");
      expect(fs.lstatSync(copiedLink).isSymbolicLink()).toBe(true);
      expect(fs.readlinkSync(copiedLink)).toBe("../shared/note.txt");

      // Case 2: promoteCloneContentsToExistingTarget EXDEV -> movePath on top-level symlink
      const tempDir2 = createTempDir();
      const existingTarget = createTempDir();
      fs.writeFileSync(path.join(existingTarget, "keep.txt"), "keep");
      fs.writeFileSync(path.join(tempDir2, "real.txt"), "hello");
      fs.symlinkSync("./real.txt", path.join(tempDir2, "top-link.txt"));

      const res2 = promoteCloneToTarget({
        fs: exdevFs,
        tempDir: tempDir2,
        targetDir: existingTarget,
      });
      expect(res2).toEqual({ ok: true });
      const mergedLink = path.join(existingTarget, "top-link.txt");
      expect(fs.lstatSync(mergedLink).isSymbolicLink()).toBe(true);
      expect(fs.readlinkSync(mergedLink)).toBe("./real.txt");
    });

    it("refuses escaping relative, absolute, and chained symlinks on EXDEV copy and merge without copying host bytes", () => {
      const exdevFs = createExdevFs();
      const outsideDir = createTempDir();
      const hostSecret = path.join(outsideDir, "host-secret.txt");
      fs.writeFileSync(hostSecret, "TOP_SECRET_HOST_BYTES");

      // 1. Absolute symlink inside directory tree (copyDirRecursive)
      const tempAbs = createTempDir();
      const targetAbs = path.join(createTempDir(), "dest");
      fs.mkdirSync(path.join(tempAbs, "sub"), { recursive: true });
      fs.symlinkSync(hostSecret, path.join(tempAbs, "sub", "leak.txt"));
      const absResult = promoteCloneToTarget({
        fs: exdevFs,
        tempDir: tempAbs,
        targetDir: targetAbs,
      });
      expect(absResult.ok).toBe(false);
      expect(absResult.error).toContain("Refusing symlink escaping import root");
      expect(fs.existsSync(path.join(targetAbs, "sub", "leak.txt"))).toBe(false);

      // 2. Relative escaping symlink in top-level merge (movePath)
      const tempRel = createTempDir();
      const existingTarget = createTempDir();
      fs.writeFileSync(path.join(existingTarget, "marker"), "1");
      const relEscape = path.relative(tempRel, hostSecret);
      fs.symlinkSync(relEscape, path.join(tempRel, "escape.txt"));
      const relResult = promoteCloneToTarget({
        fs: exdevFs,
        tempDir: tempRel,
        targetDir: existingTarget,
      });
      expect(relResult.ok).toBe(false);
      expect(relResult.error).toContain("Refusing symlink escaping import root");
      expect(fs.existsSync(path.join(existingTarget, "escape.txt"))).toBe(false);

      // 3. Chained symlink (a -> b -> outside)
      const tempChain = createTempDir();
      const targetChain = path.join(createTempDir(), "dest");
      fs.symlinkSync(path.relative(tempChain, hostSecret), path.join(tempChain, "hop2"));
      fs.symlinkSync("./hop2", path.join(tempChain, "hop1"));
      const chainResult = promoteCloneToTarget({
        fs: exdevFs,
        tempDir: tempChain,
        targetDir: targetChain,
      });
      expect(chainResult.ok).toBe(false);
      expect(chainResult.error).toContain("Refusing symlink escaping import root");
    });

    it("refuses intermediate-symlink .. escape (a/sub -> .. and a/escape -> sub/../outside) on both same-FS rename and EXDEV without leaving partial target", () => {
      const exdevFs = createExdevFs();
      const outsideParent = createTempDir();
      fs.writeFileSync(path.join(outsideParent, "outside-secret.txt"), "OUTSIDE");

      // Same-filesystem rename path must reject before moving anything.
      const tempSameFs = createTempDir();
      const targetSameFs = path.join(createTempDir(), "promoted");
      fs.mkdirSync(path.join(tempSameFs, "a"), { recursive: true });
      fs.symlinkSync("..", path.join(tempSameFs, "a", "sub"));
      fs.symlinkSync("sub/../outside-secret.txt", path.join(tempSameFs, "a", "escape"));
      const sameFsRes = promoteCloneToTarget({
        fs,
        tempDir: tempSameFs,
        targetDir: targetSameFs,
      });
      expect(sameFsRes.ok).toBe(false);
      expect(sameFsRes.error).toContain("Refusing symlink escaping import root");
      expect(fs.existsSync(targetSameFs)).toBe(false);

      // EXDEV copy path must reject before touching targetDir.
      const tempExdev = createTempDir();
      const targetExdev = path.join(createTempDir(), "promoted");
      fs.mkdirSync(path.join(tempExdev, "a"), { recursive: true });
      fs.writeFileSync(path.join(tempExdev, "safe.txt"), "ok");
      fs.symlinkSync("..", path.join(tempExdev, "a", "sub"));
      fs.symlinkSync("sub/../outside-secret.txt", path.join(tempExdev, "a", "escape"));
      const exdevRes = promoteCloneToTarget({
        fs: exdevFs,
        tempDir: tempExdev,
        targetDir: targetExdev,
      });
      expect(exdevRes.ok).toBe(false);
      expect(exdevRes.error).toContain("Refusing symlink escaping import root");
      expect(fs.existsSync(targetExdev)).toBe(false);

      // EXDEV merge into existing target must validate intact tree before deleting/moving any entry.
      const tempMerge = createTempDir();
      const existingTarget = createTempDir();
      fs.writeFileSync(path.join(existingTarget, "keep.txt"), "keep");
      fs.mkdirSync(path.join(tempMerge, "a"), { recursive: true });
      fs.symlinkSync("..", path.join(tempMerge, "a", "sub"));
      fs.symlinkSync("a/sub/../outside-secret.txt", path.join(tempMerge, "z-escape"));
      const mergeRes = promoteCloneToTarget({
        fs: exdevFs,
        tempDir: tempMerge,
        targetDir: existingTarget,
      });
      expect(mergeRes.ok).toBe(false);
      expect(mergeRes.error).toContain("Refusing symlink escaping import root");
      expect(fs.existsSync(path.join(existingTarget, "a"))).toBe(false);
      expect(fs.readFileSync(path.join(existingTarget, "keep.txt"), "utf8")).toBe("keep");
    });

    it("refuses intermediate-symlink .. escape after a missing-dir/.. step and POSIX backslash filename segments", () => {
      // Missing-dir + .. step back into existing symlink during merge into existing target
      const sourceDir = createTempDir();
      const parentDir = createTempDir();
      const targetDir = path.join(parentDir, "target");
      fs.writeFileSync(path.join(parentDir, "outside-secret.txt"), "TOP_SECRET");
      fs.mkdirSync(path.join(targetDir, "keep-dir"), { recursive: true });
      fs.mkdirSync(path.join(sourceDir, "a"), { recursive: true });
      fs.symlinkSync("..", path.join(sourceDir, "a", "sub"));
      fs.symlinkSync("../keep-dir/../a/sub/../outside-secret.txt", path.join(sourceDir, "a", "escape"));
      const missingDirRes = promoteCloneToTarget({ fs, tempDir: sourceDir, targetDir });
      expect(missingDirRes.ok).toBe(false);
      expect(missingDirRes.error).toContain("Refusing symlink escaping import root");

      // POSIX literal backslash in directory name (a\b is depth 1, not 2)
      if (process.platform !== "win32") {
        const bsSource = createTempDir();
        const bsTargetBase = createTempDir();
        const bsTarget = path.join(bsTargetBase, ".openclaw");
        fs.mkdirSync(path.join(bsTargetBase, "relay"), { recursive: true });
        fs.writeFileSync(path.join(bsTargetBase, "relay", "secrets.json"), "SECRET");
        fs.mkdirSync(path.join(bsSource, "a\\b"), { recursive: true });
        fs.symlinkSync("a\\b/../../relay/secrets.json", path.join(bsSource, "escape.txt"));
        const bsRes = promoteCloneToTarget({ fs, tempDir: bsSource, targetDir: bsTarget });
        expect(bsRes.ok).toBe(false);
        expect(bsRes.error).toContain("Refusing symlink escaping import root");
        expect(fs.existsSync(bsTarget)).toBe(false);
      }
    });

    it("refuses when sourceSubdir is a symlink escaping tempDir or traverses with ..", () => {
      const outside = createTempDir();
      fs.writeFileSync(path.join(outside, "secret.txt"), "HOST_SECRET");

      // Direct symlink sourceSubdir (workspace -> outside) on same-FS rename
      const tempDir = createTempDir();
      fs.symlinkSync(outside, path.join(tempDir, "workspace"));
      const targetDir = path.join(createTempDir(), "promoted");
      const res = promoteCloneToTarget({ fs, tempDir, targetDir, sourceSubdir: "workspace" });
      expect(res.ok).toBe(false);
      expect(res.error).toContain("Refusing symlink escaping import root");
      expect(fs.existsSync(targetDir)).toBe(false);

      // Same attack under EXDEV fallback
      const exdevFs = createExdevFs();
      const targetExdev = path.join(createTempDir(), "promoted-exdev");
      const exdevRes = promoteCloneToTarget({
        fs: exdevFs,
        tempDir,
        targetDir: targetExdev,
        sourceSubdir: "workspace",
      });
      expect(exdevRes.ok).toBe(false);
      expect(exdevRes.error).toContain("Refusing symlink escaping import root");
      expect(fs.existsSync(targetExdev)).toBe(false);

      // Lexical .. traversal in sourceSubdir
      const travTemp = createTempDir();
      const travTarget = path.join(createTempDir(), "promoted-trav");
      const travRes = promoteCloneToTarget({
        fs,
        tempDir: travTemp,
        targetDir: travTarget,
        sourceSubdir: "../outside",
      });
      expect(travRes.ok).toBe(false);
      expect(travRes.error).toContain("Refusing import sourceSubdir escaping temp directory");
      expect(fs.existsSync(travTarget)).toBe(false);

      // Valid sourceSubdir with a trailing slash on tempDir still succeeds
      const slashTemp = createTempDir();
      fs.mkdirSync(path.join(slashTemp, "workspace"), { recursive: true });
      fs.writeFileSync(path.join(slashTemp, "workspace", "README.md"), "ok");
      const slashTarget = path.join(createTempDir(), "promoted-slash");
      const slashRes = promoteCloneToTarget({
        fs,
        tempDir: slashTemp + path.sep,
        targetDir: slashTarget,
        sourceSubdir: "workspace",
      });
      expect(slashRes.ok).toBe(true);
      expect(fs.readFileSync(path.join(slashTarget, "README.md"), "utf8")).toBe("ok");
    });

    it("fails closed when lstatSync throws EACCES during symlink target validation", () => {
      const tempDir = createTempDir();
      fs.mkdirSync(path.join(tempDir, "a"), { recursive: true });
      fs.writeFileSync(path.join(tempDir, "a", "ok.txt"), "ok");
      fs.symlinkSync("a/ok.txt", path.join(tempDir, "link.txt"));
      const targetDir = path.join(createTempDir(), "promoted-eacces");
      const failingFs = {
        ...fs,
        lstatSync: (p, ...rest) => {
          if (String(p).endsWith(path.join("a", "ok.txt"))) {
            throw Object.assign(new Error("permission denied"), { code: "EACCES" });
          }
          return fs.lstatSync(p, ...rest);
        },
      };
      const res = promoteCloneToTarget({ fs: failingFs, tempDir, targetDir });
      expect(res.ok).toBe(false);
      expect(res.error).toContain("permission denied");
      expect(fs.existsSync(targetDir)).toBe(false);
    });
  });
});
