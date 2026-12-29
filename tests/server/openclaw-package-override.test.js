// OpenClaw from a sha-pinned package (lib/server/openclaw-package-override.js):
// real temp trees and real tarballs (node-tar), the package's own postinstall
// run for real, and the launch, watchdog and notification paths it feeds.
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const tar = require("tar");
const override = require("../../lib/server/openclaw-package-override");
const { createWatchdog, createGatewayPrelaunchHookHandler } = require("../../lib/server/watchdog");

const kVersion = "2026.11.4";
const kSchemas = { state: 22, agent: 27 };
const kDeps = { express: "^5.0.0", tar: "8.0.5", "@scope/lib": "1.2.3" };
const kOptional = { sharp: "0.34.0" };
const kPostinstall = [
  'import { rmSync, writeFileSync } from "node:fs";',
  'import { join, dirname } from "node:path";',
  'import { fileURLToPath } from "node:url";',
  'const root = join(dirname(fileURLToPath(import.meta.url)), "..");',
  'if (process.env.POSTINSTALL_MODE === "fail") { console.error("boom"); process.exit(3); }',
  'if (process.env.POSTINSTALL_MODE !== "keep") rmSync(join(root, ".openclaw-lifecycle-pending"), { force: true });',
  'writeFileSync(join(root, "dist", "postinstall-ran.txt"), "yes\\n");',
].join("\n");

const roots = [];
const tmp = (prefix) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  roots.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of roots.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

const writeJson = (file, value) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2));
};
const write = (file, text) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};

const packageJson = (overrides = {}) => ({
  name: "openclaw",
  version: kVersion,
  bin: { openclaw: "openclaw.mjs" },
  dependencies: kDeps,
  optionalDependencies: kOptional,
  bundleDependencies: ["chrome-devtools-mcp"],
  engines: { node: ">=24.16.0 <25 || >=26.1.0" },
  openclaw: { schemaVersions: kSchemas },
  scripts: { postinstall: "node scripts/postinstall-bundled-plugins.mjs" },
  ...overrides,
});

// An install dir with the image's stock openclaw: package.json, a bin, the
// bundled dependency and two npm-nested dependencies (one scoped).
const makeInstall = () => {
  const installDir = tmp("pkg-install-");
  const stock = path.join(installDir, "node_modules", "openclaw");
  writeJson(path.join(stock, "package.json"), packageJson());
  write(path.join(stock, "openclaw.mjs"), "#!/usr/bin/env node\nconsole.log('stock');\n");
  write(path.join(stock, "dist", "index.js"), "export const build = 'stock';\n");
  writeJson(path.join(stock, "node_modules", "chrome-devtools-mcp", "package.json"), { name: "chrome-devtools-mcp", version: "1.0.0" });
  writeJson(path.join(stock, "node_modules", "nested-dep", "package.json"), { name: "nested-dep", version: "2.0.0" });
  writeJson(path.join(stock, "node_modules", "@scope", "nested", "package.json"), { name: "@scope/nested", version: "3.0.0" });
  const rootDir = tmp("pkg-root-");
  const openclawDir = path.join(rootDir, ".openclaw");
  const managedDir = path.join(openclawDir, ".alphaclaw");
  fs.mkdirSync(managedDir, { recursive: true });
  return { installDir, stock, rootDir, openclawDir, managedDir };
};

// A tarball the way npm packs one: everything under package/.
const makePackage = ({ dir, pkg = packageJson(), files = {}, extraBundled = {}, lifecycleMarker = true, symlink = false, mode = 0o644 } = {}) => {
  const src = tmp("pkg-src-");
  const root = path.join(src, "package");
  writeJson(path.join(root, "package.json"), pkg);
  write(path.join(root, "openclaw.mjs"), "#!/usr/bin/env node\nconsole.log('patched');\n");
  write(path.join(root, "dist", "index.js"), "export const build = 'patched';\n");
  write(path.join(root, "scripts", "postinstall-bundled-plugins.mjs"), kPostinstall);
  writeJson(path.join(root, "node_modules", "chrome-devtools-mcp", "package.json"), { name: "chrome-devtools-mcp", version: "1.0.0" });
  for (const [name, version] of Object.entries(extraBundled)) {
    writeJson(path.join(root, "node_modules", ...name.split("/"), "package.json"), { name, version });
  }
  if (lifecycleMarker) write(path.join(root, ".openclaw-lifecycle-pending"), "pending\n");
  for (const [rel, text] of Object.entries(files)) write(path.join(root, rel), text);
  if (symlink) fs.symlinkSync("/etc/passwd", path.join(root, "dist", "escape"));
  const outDir = dir || tmp("pkg-out-");
  const file = path.join(outDir, "openclaw-patched.tgz");
  tar.createSync({ gzip: true, file, cwd: src, portable: true }, ["package"]);
  fs.chmodSync(file, mode);
  const sha256 = crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
  return { file, sha256 };
};

const settingOf = (...entries) => entries.map(({ version = kVersion, file, sha256 }) => `${version}:${file}:${sha256}`).join(",");

const apply = (install, env, extra = {}) =>
  override.applyOpenclawPackageAtBoot({
    installDir: install.installDir,
    managedDir: install.managedDir,
    openclawDir: install.openclawDir,
    env: { ...env, HOME: os.tmpdir(), TMPDIR: os.tmpdir() },
    gatewayRunning: () => false,
    logger: { log: () => {}, warn: () => {}, error: () => {} },
    ...extra,
  });

const launchCheck = (install, env) =>
  override.checkOpenclawPackageBeforeLaunch({ installDir: install.installDir, managedDir: install.managedDir, env });

const expectStockIntact = (install) => {
  expect(JSON.parse(fs.readFileSync(path.join(install.stock, "package.json"), "utf8")).version).toBe(kVersion);
  expect(fs.readFileSync(path.join(install.stock, "dist", "index.js"), "utf8")).toContain("stock");
  expect(fs.existsSync(path.join(install.stock, override.kPackageMarkerName))).toBe(false);
  expect(fs.existsSync(path.join(install.stock, "node_modules", "nested-dep", "package.json"))).toBe(true);
  expect(fs.existsSync(path.join(install.stock, "node_modules", "@scope", "nested", "package.json"))).toBe(true);
  const leftovers = fs.readdirSync(path.join(install.installDir, "node_modules")).filter((name) => name.startsWith(".openclaw-next-"));
  expect(leftovers).toEqual([]);
};

const expectRefused = (install, env, verdict, reason) => {
  expect(verdict).toMatchObject({ status: "refused", reason });
  expect(verdict.message).toBe(override.kRefusalCopy[reason]);
  expectStockIntact(install);
  let thrown = null;
  try {
    launchCheck(install, env);
  } catch (error) {
    thrown = error;
  }
  expect(thrown).toBeInstanceOf(override.OpenclawPackageRefusal);
  expect(thrown.reason).toBe(reason);
};

describe("parseOpenclawPackagesSetting", () => {
  it("reads <version>:<absolute path>:<sha256> entries split by commas or newlines", () => {
    const sha = "A".repeat(64);
    expect(override.parseOpenclawPackagesSetting("")).toEqual({ set: false, entries: [], errors: [] });
    expect(override.parseOpenclawPackagesSetting(` 2026.11.4:/data/openclaw-packages/a b.tgz:${sha}\n2026.11.5:/data/p/c.tgz:${"b".repeat(64)} `)).toEqual({
      set: true,
      entries: [
        { name: "openclaw", version: "2026.11.4", file: "/data/openclaw-packages/a b.tgz", sha256: "a".repeat(64) },
        { name: "openclaw", version: "2026.11.5", file: "/data/p/c.tgz", sha256: "b".repeat(64) },
      ],
      errors: [],
    });
  });

  it("rejects relative paths, short shas, non-normal paths and a second entry for the same version", () => {
    const sha = "c".repeat(64);
    const parsed = override.parseOpenclawPackagesSetting(
      [`2026.11.4:data/a.tgz:${sha}`, `2026.11.4:/data/a.tgz:abc`, `2026.11.4:/data/../a.tgz:${sha}`, `2026.11.4:/data/a.tgz:${sha}`, `2026.11.4:/data/b.tgz:${sha}`].join(","),
    );
    expect(parsed.entries).toEqual([{ name: "openclaw", version: "2026.11.4", file: "/data/a.tgz", sha256: sha }]);
    expect(parsed.errors).toHaveLength(4);
  });

  it("reads an @openclaw/codex entry beside the OpenClaw entry for the same version, and only that plugin", () => {
    const sha = "d".repeat(64);
    const parsed = override.parseOpenclawPackagesSetting(
      [`2026.11.4:/data/a.tgz:${sha}`, `@openclaw/codex@2026.11.4:/data/c.tgz:${sha}`, `@openclaw/codex@2026.11.4:/data/d.tgz:${sha}`, `@openclaw/discord@2026.11.4:/data/e.tgz:${sha}`].join("\n"),
    );
    expect(parsed.entries).toEqual([
      { name: "openclaw", version: "2026.11.4", file: "/data/a.tgz", sha256: sha },
      { name: "@openclaw/codex", version: "2026.11.4", file: "/data/c.tgz", sha256: sha },
    ]);
    expect(parsed.errors).toHaveLength(2);
  });
});

describe("applyOpenclawPackageAtBoot", () => {
  it("applies the package: verified, unpacked, postinstall run, nested dependencies carried over, launch check passes", () => {
    const install = makeInstall();
    const pkgFile = makePackage();
    const env = { ALPHACLAW_OPENCLAW_PACKAGES: settingOf(pkgFile) };
    const verdict = apply(install, env);
    expect(verdict).toMatchObject({ status: "applied", version: kVersion, file: "openclaw-patched.tgz", sha256: pkgFile.sha256, stockVersion: kVersion, bundledExtras: [] });
    const live = install.stock;
    expect(fs.readFileSync(path.join(live, "dist", "index.js"), "utf8")).toContain("patched");
    expect(fs.readFileSync(path.join(live, "dist", "postinstall-ran.txt"), "utf8")).toBe("yes\n");
    expect(fs.existsSync(path.join(live, ".openclaw-lifecycle-pending"))).toBe(false);
    expect(fs.existsSync(path.join(live, "node_modules", "nested-dep", "package.json"))).toBe(true);
    expect(fs.existsSync(path.join(live, "node_modules", "@scope", "nested", "package.json"))).toBe(true);
    const marker = JSON.parse(fs.readFileSync(path.join(live, override.kPackageMarkerName), "utf8"));
    expect(marker).toMatchObject({ sha256: pkgFile.sha256, stockVersion: kVersion, movedNested: ["@scope/nested", "nested-dep"] });
    expect(launchCheck(install, env)).toMatchObject({ status: "applied", sha256: pkgFile.sha256 });
    expect(override.describeOpenclawPackage({ installDir: install.installDir, managedDir: install.managedDir, env })).toMatchObject({
      set: true,
      build: "pinned_package",
      packageSha256: pkgFile.sha256,
      packageFile: "openclaw-patched.tgz",
      stockVersion: kVersion,
      entries: [{ version: kVersion, file: "openclaw-patched.tgz", sha256: pkgFile.sha256 }],
    });
    const { describeExecutingBuild } = require("../../lib/server/openclaw-build");
    expect(describeExecutingBuild({ installDir: install.installDir })).toMatchObject({
      version: kVersion,
      build: "pinned_package",
      buildId: `${kVersion}+${pkgFile.sha256.slice(0, 12)}`,
      packageSha256: pkgFile.sha256,
    });
  });

  it("a second start in the same container reuses the applied tree after re-verifying the file and the manifest", () => {
    const install = makeInstall();
    const pkgFile = makePackage();
    const env = { ALPHACLAW_OPENCLAW_PACKAGES: settingOf(pkgFile) };
    apply(install, env);
    const postinstall = vi.fn(() => ({ ok: true }));
    expect(apply(install, env, { runPostinstall: postinstall })).toMatchObject({ status: "applied", reused: true });
    expect(postinstall).not.toHaveBeenCalled();
  });

  it("accepts an extra bundled dependency only when it is declared and shipped in the package", () => {
    const install = makeInstall();
    const extra = makePackage({
      pkg: packageJson({ bundleDependencies: ["chrome-devtools-mcp", "@scope/lib"] }),
      extraBundled: { "@scope/lib": "1.2.3" },
    });
    expect(apply(install, { ALPHACLAW_OPENCLAW_PACKAGES: settingOf(extra) })).toMatchObject({ status: "applied", bundledExtras: ["@scope/lib"] });

    const install2 = makeInstall();
    const undeclared = makePackage({
      pkg: packageJson({ bundleDependencies: ["chrome-devtools-mcp", "left-pad"] }),
      extraBundled: { "left-pad": "1.0.0" },
    });
    const env2 = { ALPHACLAW_OPENCLAW_PACKAGES: settingOf(undeclared) };
    expectRefused(install2, env2, apply(install2, env2), "dependencies_differ");

    const install3 = makeInstall();
    const absent = makePackage({ pkg: packageJson({ bundleDependencies: ["chrome-devtools-mcp", "@scope/lib"] }) });
    const env3 = { ALPHACLAW_OPENCLAW_PACKAGES: settingOf(absent) };
    expectRefused(install3, env3, apply(install3, env3), "dependencies_differ");
  });

  it("refuses with the stock tree untouched for every file, archive and package problem", () => {
    const cases = [
      ["missing", (install) => ({ file: path.join(install.rootDir, "openclaw-packages", "gone.tgz"), sha256: "d".repeat(64) })],
      ["sha_mismatch", () => ({ ...makePackage(), sha256: "e".repeat(64) })],
      ["unsafe_mode", () => makePackage({ mode: 0o666 })],
      ["unsafe_location", (install) => makePackage({ dir: fs.mkdirSync(path.join(install.openclawDir, "workspace"), { recursive: true }) || path.join(install.openclawDir, "workspace") })],
      ["not_regular_file", (install) => {
        const real = makePackage();
        const link = path.join(install.rootDir, "link.tgz");
        fs.symlinkSync(real.file, link);
        return { file: link, sha256: real.sha256 };
      }],
      ["unsafe_archive", () => makePackage({ symlink: true })],
      ["unsafe_archive", () => {
        const file = path.join(tmp("pkg-out-"), "setuid.tar");
        const hdr = new tar.Header({ path: "package/bin", mode: 0o4755, type: "File", size: 0 });
        hdr.encode();
        fs.writeFileSync(file, Buffer.concat([hdr.block, Buffer.alloc(1024)]), { mode: 0o600 });
        return { file, sha256: crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex") };
      }],
      ["unsafe_archive", () => {
        const file = path.join(tmp("pkg-out-"), "traversal.tar");
        const hdr = new tar.Header({ path: "package/../escape.txt", mode: 0o644, type: "File", size: 0 });
        hdr.encode();
        fs.writeFileSync(file, Buffer.concat([hdr.block, Buffer.alloc(1024)]), { mode: 0o600 });
        return { file, sha256: crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex") };
      }],
      ["unpack_failed", () => {
        const file = path.join(tmp("pkg-out-"), "corrupt.tgz");
        fs.writeFileSync(file, "not a tar archive", { mode: 0o600 });
        return { file, sha256: crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex") };
      }],
      ["version_mismatch", () => makePackage({ pkg: packageJson({ version: "2026.11.3" }) })],
      ["dependencies_differ", () => makePackage({ pkg: packageJson({ dependencies: { ...kDeps, express: "^4.0.0" } }) })],
      ["schema_differs", () => makePackage({ pkg: packageJson({ openclaw: { schemaVersions: { state: 23, agent: 27 } } }) })],
      ["node_unsupported", () => makePackage({ pkg: packageJson({ engines: { node: ">=99.0.0" } }) })],
    ];
    for (const [reason, build] of cases) {
      const install = makeInstall();
      const entry = build(install);
      const env = { ALPHACLAW_OPENCLAW_PACKAGES: settingOf(entry) };
      const verdict = apply(install, env);
      expect({ reason, verdict: verdict.reason }).toEqual({ reason, verdict: reason });
      expectRefused(install, env, verdict, reason);
    }
  });

  it("refuses when the package's own postinstall fails or leaves its lifecycle marker", () => {
    const install = makeInstall();
    const pkgFile = makePackage();
    const env = { ALPHACLAW_OPENCLAW_PACKAGES: settingOf(pkgFile), POSTINSTALL_MODE: "fail" };
    const failRun = (args) => {
      const result = require("child_process").spawnSync(process.execPath, [path.join(args.packageDir, "scripts", "postinstall-bundled-plugins.mjs")], {
        cwd: args.packageDir,
        env: { ...process.env, POSTINSTALL_MODE: env.POSTINSTALL_MODE },
        encoding: "utf8",
      });
      return result.status === 0 ? { ok: true } : { ok: false, detail: `exit ${result.status}: ${result.stderr.trim()}` };
    };
    const verdict = apply(install, env, { runPostinstall: failRun });
    expect(verdict.detail).toContain("exit 3: boom");
    expectRefused(install, env, verdict, "postinstall_failed");

    const install2 = makeInstall();
    const env2 = { ALPHACLAW_OPENCLAW_PACKAGES: settingOf(pkgFile) };
    expectRefused(install2, env2, apply(install2, env2, { runPostinstall: () => ({ ok: true }) }), "lifecycle_pending");
  });

  it("refuses an invalid setting, a setting with no entry for the stock version, and a running gateway (deferred)", () => {
    const install = makeInstall();
    const pkgFile = makePackage();
    const invalid = { ALPHACLAW_OPENCLAW_PACKAGES: "2026.11.4:relative.tgz:abc" };
    expectRefused(install, invalid, apply(install, invalid), "invalid_setting");

    const otherPin = { ALPHACLAW_OPENCLAW_PACKAGES: settingOf({ ...pkgFile, version: "2026.11.5" }) };
    const verdict = apply(install, otherPin);
    expect(verdict.detail).toBe("runs 2026.11.4; entries for 2026.11.5");
    expectRefused(install, otherPin, verdict, "no_entry_for_pin");

    const env = { ALPHACLAW_OPENCLAW_PACKAGES: settingOf(pkgFile) };
    expectRefused(install, env, apply(install, env, { gatewayRunning: () => true }), "deferred");
  });

  it("ignores entries for other versions so the next build can be staged before the pin moves", () => {
    const install = makeInstall();
    const pkgFile = makePackage();
    const env = { ALPHACLAW_OPENCLAW_PACKAGES: settingOf(pkgFile, { version: "2026.11.5", file: "/data/openclaw-packages/next.tgz", sha256: "f".repeat(64) }) };
    expect(apply(install, env)).toMatchObject({
      status: "applied",
      others: [{ version: "2026.11.5", file: "next.tgz", sha256: "f".repeat(64) }],
    });
  });

  it("removing the setting puts the stock build back, nested dependencies included", () => {
    const install = makeInstall();
    const pkgFile = makePackage();
    apply(install, { ALPHACLAW_OPENCLAW_PACKAGES: settingOf(pkgFile) });
    const verdict = apply(install, {});
    expect(verdict).toMatchObject({ status: "stock", restored: true, previous: { status: "applied", file: "openclaw-patched.tgz", sha256: pkgFile.sha256 } });
    expectStockIntact(install);
    expect(fs.readdirSync(path.join(install.installDir, "node_modules")).filter((name) => name.startsWith(".openclaw-stock-"))).toEqual([]);
    expect(launchCheck(install, {})).toBe(null);
  });

  it("recovers a start that died between the two renames: stock goes back and staging is discarded", () => {
    const install = makeInstall();
    const nodeModules = path.join(install.installDir, "node_modules");
    const aside = path.join(nodeModules, ".openclaw-stock-2026.11.4");
    const staging = path.join(nodeModules, ".openclaw-next-abc");
    fs.mkdirSync(path.join(staging, "node_modules"), { recursive: true });
    fs.renameSync(path.join(install.stock, "node_modules", "nested-dep"), path.join(staging, "node_modules", "nested-dep"));
    fs.renameSync(install.stock, aside);
    writeJson(path.join(nodeModules, ".openclaw-package-swap.json"), { stagingDir: staging, stockAsideDir: aside, movedNested: ["nested-dep"] });
    expect(apply(install, {})).toMatchObject({ status: "stock" });
    expectStockIntact(install);
    expect(fs.existsSync(path.join(nodeModules, ".openclaw-package-swap.json"))).toBe(false);
  });
});

const overlayFs = (install) => {
  const lower = new Set();
  const walk = (dir) => {
    const stat = fs.statSync(dir, { bigint: true });
    lower.add(`${stat.ino}:${stat.birthtimeNs}`);
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) if (entry.isDirectory()) walk(path.join(dir, entry.name));
  };
  walk(install.stock);
  return Object.assign(Object.create(fs), {
    renameSync: (from, to) => {
      const stat = fs.lstatSync(from, { bigint: true });
      if (stat.isDirectory() && lower.has(`${stat.ino}:${stat.birthtimeNs}`)) throw Object.assign(new Error(`EXDEV: cross-device link not permitted, rename '${from}'`), { code: "EXDEV" });
      return fs.renameSync(from, to);
    },
  });
};

describe("on a filesystem that cannot rename the image's directories (Docker overlayfs, EXDEV)", () => {
  it("applies by copying the image's directories, and restores stock the same way", () => {
    const install = makeInstall();
    const pkgFile = makePackage();
    const env = { ALPHACLAW_OPENCLAW_PACKAGES: settingOf(pkgFile) };
    const fsModule = overlayFs(install);
    const verdict = apply(install, env, { fsModule });
    expect(verdict, JSON.stringify(verdict)).toMatchObject({ status: "applied" });
    expect(fs.readFileSync(path.join(install.stock, "dist", "index.js"), "utf8")).toContain("patched");
    expect(fs.existsSync(path.join(install.stock, "node_modules", "@scope", "nested", "package.json"))).toBe(true);
    expect(launchCheck(install, env)).toMatchObject({ status: "applied" });
    expect(fs.readdirSync(path.join(install.installDir, "node_modules")).filter((name) => name.endsWith(".partial"))).toEqual([]);
    expect(apply(install, {}, { fsModule })).toMatchObject({ status: "stock", restored: true });
    expectStockIntact(install);
  });

  it("recovers a start that died while removing the stock tree after its copy was set aside", () => {
    const install = makeInstall();
    const nodeModules = path.join(install.installDir, "node_modules");
    const aside = path.join(nodeModules, ".openclaw-stock-2026.11.4");
    fs.cpSync(install.stock, aside, { recursive: true });
    fs.rmSync(path.join(install.stock, "dist"), { recursive: true });
    fs.mkdirSync(path.join(nodeModules, ".openclaw-next-abc"));
    fs.mkdirSync(path.join(nodeModules, ".openclaw-stock-2026.11.4x.partial"));
    writeJson(path.join(nodeModules, ".openclaw-package-swap.json"), { stagingDir: path.join(nodeModules, ".openclaw-next-abc"), stockAsideDir: aside, movedNested: [], sha256: "a".repeat(64) });
    expect(apply(install, {})).toMatchObject({ status: "stock" });
    expectStockIntact(install);
    expect(fs.readdirSync(nodeModules).filter((name) => name.startsWith(".openclaw-"))).toEqual([]);
  });
});

describe("a start killed in the middle of applying or restoring", () => {
  // The process dies at the chosen call: that call and every later one fail,
  // so no in-process cleanup runs. The next start uses the real filesystem.
  const crashable = (base, killAt = () => false) => {
    let dead = false;
    const fsModule = Object.create(base);
    for (const key of Object.keys(fs)) {
      if (typeof fs[key] !== "function" || !key.endsWith("Sync")) continue;
      fsModule[key] = (...args) => {
        if (!dead && killAt(key, args)) dead = true;
        if (dead) throw new Error("killed");
        return base[key](...args);
      };
    }
    return { fsModule, kill: () => { dead = true; } };
  };
  const startKilled = (install, env, extra) => {
    try {
      apply(install, env, extra);
    } catch {}
  };
  const asideOf = (install) => path.join(install.installDir, "node_modules", ".openclaw-stock-" + kVersion);

  it("during the postinstall, after the stock tree's nested dependencies moved to staging", () => {
    const install = makeInstall();
    const pkgFile = makePackage();
    const env = { ALPHACLAW_OPENCLAW_PACKAGES: settingOf(pkgFile) };
    const crash = crashable(fs);
    startKilled(install, env, { fsModule: crash.fsModule, runPostinstall: () => { crash.kill(); throw new Error("killed"); } });
    expect(fs.existsSync(path.join(install.stock, "node_modules", "nested-dep"))).toBe(false);
    expect(apply(install, {})).toMatchObject({ status: "stock" });
    expectStockIntact(install);
    expect(apply(install, env)).toMatchObject({ status: "applied" });
  });

  it("while copying the stock tree aside on overlayfs, after its nested dependencies moved", () => {
    const install = makeInstall();
    const pkgFile = makePackage();
    const crash = crashable(overlayFs(install), (key, args) => key === "cpSync" && args[0] === install.stock);
    startKilled(install, { ALPHACLAW_OPENCLAW_PACKAGES: settingOf(pkgFile) }, { fsModule: crash.fsModule });
    expect(apply(install, {})).toMatchObject({ status: "stock" });
    expectStockIntact(install);
  });

  it("while removing a nested dependency from the stock tree after its copy reached staging on overlayfs", () => {
    const install = makeInstall();
    const pkgFile = makePackage();
    const nested = path.join(install.stock, "node_modules", "nested-dep");
    const crash = crashable(overlayFs(install), (key, args) => key === "rmSync" && args[0] === nested);
    startKilled(install, { ALPHACLAW_OPENCLAW_PACKAGES: settingOf(pkgFile) }, { fsModule: crash.fsModule });
    expect(apply(install, {})).toMatchObject({ status: "stock" });
    expectStockIntact(install);
    expect(fs.readdirSync(path.join(install.stock, "node_modules")).filter((name) => name.endsWith(".moved") || name.endsWith(".partial"))).toEqual([]);
  });

  it("while restoring, between moving the package out and moving stock back in", () => {
    const install = makeInstall();
    const pkgFile = makePackage();
    const env = { ALPHACLAW_OPENCLAW_PACKAGES: settingOf(pkgFile) };
    expect(apply(install, env)).toMatchObject({ status: "applied" });
    const aside = asideOf(install);
    const crash = crashable(fs, (key, args) => key === "renameSync" && args[0] === aside);
    startKilled(install, {}, { fsModule: crash.fsModule });
    expect(fs.existsSync(install.stock)).toBe(false);
    expect(apply(install, {})).toMatchObject({ status: "stock" });
    expectStockIntact(install);
    expect(fs.existsSync(aside)).toBe(false);
    expect(apply(install, env)).toMatchObject({ status: "applied" });
  });

  it("while restoring on overlayfs, during the copy of stock back in and during the removal of its aside copy", () => {
    for (const killAt of [
      (aside) => (key, args) => key === "cpSync" && args[0] === aside,
      (aside) => (key, args) => key === "rmSync" && args[0] === aside,
    ]) {
      const install = makeInstall();
      const pkgFile = makePackage();
      expect(apply(install, { ALPHACLAW_OPENCLAW_PACKAGES: settingOf(pkgFile) })).toMatchObject({ status: "applied" });
      const aside = asideOf(install);
      const crash = crashable(overlayFs({ stock: aside }), killAt(aside));
      startKilled(install, {}, { fsModule: crash.fsModule });
      expect(apply(install, {})).toMatchObject({ status: "stock" });
      expectStockIntact(install);
      expect(fs.readdirSync(path.join(install.installDir, "node_modules")).filter((name) => name.startsWith(".openclaw-") || name.endsWith(".moved") || name.endsWith(".partial"))).toEqual([]);
    }
  });
});

describe("an error partway through applying or restoring is undone at once", () => {
  const failOnce = (base, when, code = "EIO") => {
    let fired = false;
    const fsModule = Object.create(base);
    for (const key of ["cpSync", "renameSync"]) {
      fsModule[key] = (...args) => {
        if (!fired && when(key, args)) {
          fired = true;
          throw Object.assign(new Error(code + ": injected"), { code });
        }
        return base[key](...args);
      };
    }
    return fsModule;
  };
  const journalOf = (install) => path.join(install.installDir, "node_modules", ".openclaw-package-swap.json");

  it("a nested dependency that fails to copy after another one moved puts both back", () => {
    const install = makeInstall();
    const pkgFile = makePackage();
    const nested = path.join(install.stock, "node_modules", "nested-dep");
    const fsModule = failOnce(overlayFs(install), (key, args) => key === "cpSync" && args[0] === nested, "ENOSPC");
    const verdict = apply(install, { ALPHACLAW_OPENCLAW_PACKAGES: settingOf(pkgFile) }, { fsModule });
    expect(verdict).toMatchObject({ status: "refused" });
    expectStockIntact(install);
    expect(fs.existsSync(journalOf(install))).toBe(false);
  });

  it("a swap that fails moving the package in puts stock back", () => {
    const install = makeInstall();
    const pkgFile = makePackage();
    const fsModule = failOnce(fs, (key, args) => key === "renameSync" && path.basename(args[0]).startsWith(".openclaw-next-"));
    const verdict = apply(install, { ALPHACLAW_OPENCLAW_PACKAGES: settingOf(pkgFile) }, { fsModule });
    expect(verdict).toMatchObject({ status: "refused", reason: "swap_failed" });
    expectStockIntact(install);
    expect(fs.existsSync(journalOf(install))).toBe(false);
  });

  it("a restore that fails moving stock back in still ends on the complete stock tree", () => {
    const install = makeInstall();
    const pkgFile = makePackage();
    expect(apply(install, { ALPHACLAW_OPENCLAW_PACKAGES: settingOf(pkgFile) })).toMatchObject({ status: "applied" });
    const aside = path.join(install.installDir, "node_modules", ".openclaw-stock-" + kVersion);
    const verdict = apply(install, {}, { fsModule: failOnce(fs, (key, args) => key === "renameSync" && args[0] === aside) });
    expect(verdict).toMatchObject({ status: "refused", reason: "restore_failed" });
    expectStockIntact(install);
    expect(apply(install, {})).toMatchObject({ status: "stock" });
  });

  it("a start that finds the applied files changed applies the package again", () => {
    const install = makeInstall();
    const pkgFile = makePackage();
    const env = { ALPHACLAW_OPENCLAW_PACKAGES: settingOf(pkgFile) };
    expect(apply(install, env)).toMatchObject({ status: "applied" });
    write(path.join(install.stock, "dist", "index.js"), "export const build = 'changed';\n");
    expect(() => launchCheck(install, env)).toThrow(expect.objectContaining({ reason: "tree_changed" }));
    const verdict = apply(install, env);
    expect(verdict).toMatchObject({ status: "applied" });
    expect(verdict.reused).toBeUndefined();
    expect(fs.readFileSync(path.join(install.stock, "dist", "index.js"), "utf8")).toContain("patched");
    expect(launchCheck(install, env)).toMatchObject({ status: "applied" });
  });
});

describe("an OpenClaw update copied over an applied package (host installs)", () => {
  it("drops the old package's marker and keeps the new version instead of reverting to the old stock tree", () => {
    const install = makeInstall();
    const pkgFile = makePackage();
    const env = { ALPHACLAW_OPENCLAW_PACKAGES: settingOf(pkgFile) };
    expect(apply(install, env)).toMatchObject({ status: "applied" });
    writeJson(path.join(install.stock, "package.json"), packageJson({ version: "2026.11.5" }));
    write(path.join(install.stock, "dist", "index.js"), "export const build = 'new stock';\n");
    expect(apply(install, env)).toMatchObject({ status: "refused", reason: "no_entry_for_pin" });
    expect(JSON.parse(fs.readFileSync(path.join(install.stock, "package.json"), "utf8")).version).toBe("2026.11.5");
    expect(fs.readFileSync(path.join(install.stock, "dist", "index.js"), "utf8")).toContain("new stock");
    expect(fs.existsSync(path.join(install.stock, override.kPackageMarkerName))).toBe(false);
    expect(apply(install, {})).toMatchObject({ status: "stock" });
    expect(JSON.parse(fs.readFileSync(path.join(install.stock, "package.json"), "utf8")).version).toBe("2026.11.5");
    expect(fs.readFileSync(path.join(install.stock, "dist", "index.js"), "utf8")).toContain("new stock");
  });
});

describe("a pinned @openclaw/codex next to the pinned OpenClaw", () => {
  const makeCodex = ({ name = "@openclaw/codex", version = kVersion, openclaw = { extensions: ["./dist/index.js"] }, entryFile = "dist/index.js", bundled = {} } = {}) => {
    const src = tmp("codex-src-");
    writeJson(path.join(src, "package", "package.json"), { name, version, openclaw, ...(Object.keys(bundled).length ? { bundleDependencies: Object.keys(bundled) } : {}) });
    write(path.join(src, "package", entryFile), "export const harness = 'patched';\n");
    for (const [dep, text] of Object.entries(bundled)) write(path.join(src, "package", "node_modules", dep, "index.js"), text);
    write(path.join(src, "package", "openclaw.plugin.json"), "{}\n");
    const file = path.join(tmp("codex-out-"), "openclaw-codex-patched.tgz");
    tar.createSync({ gzip: true, file, cwd: src, portable: true }, ["package"]);
    fs.chmodSync(file, 0o600);
    return { file, sha256: crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex") };
  };
  const codexSetting = (core, codex) => ({ ALPHACLAW_OPENCLAW_PACKAGES: `${settingOf(core)}\n@openclaw/codex@${kVersion}:${codex.file}:${codex.sha256}` });
  const fakeInstaller = () =>
    vi.fn(({ archivePath, openclawDir }) => {
      const dir = path.join(openclawDir, "extensions", "codex");
      fs.rmSync(dir, { recursive: true, force: true });
      fs.mkdirSync(dir, { recursive: true });
      tar.extractSync({ file: archivePath, cwd: dir, strip: 1 });
      write(path.join(dir, "node_modules", "ws", "index.js"), "runtime dependency\n");
      return { ok: true };
    });

  it("installs it when absent, then only verifies it at the next start, and the launch check covers its files", () => {
    const install = makeInstall();
    const env = codexSetting(makePackage(), makeCodex());
    const runPluginInstall = fakeInstaller();
    const verdict = apply(install, env, { runPluginInstall });
    expect(verdict).toMatchObject({ status: "applied", codex: { name: "@openclaw/codex", installed: true, files: 3, dir: path.join(install.openclawDir, "extensions", "codex") } });
    expect(runPluginInstall).toHaveBeenCalledTimes(1);
    expect(apply(install, env, { runPluginInstall })).toMatchObject({ status: "applied", reused: true, codex: { installed: false } });
    expect(runPluginInstall).toHaveBeenCalledTimes(1);
    expect(launchCheck(install, env)).toMatchObject({ status: "applied" });

    const shipped = path.join(install.openclawDir, "extensions", "codex", "dist", "index.js");
    const stat = fs.statSync(shipped);
    fs.writeFileSync(shipped, "export const harness = 'stock!!';\n");
    fs.utimesSync(shipped, stat.atime, new Date(stat.mtimeMs + 5000));
    expect(() => launchCheck(install, env)).toThrow(expect.objectContaining({ reason: "tree_changed", detail: "extensions/codex: 1 file(s), first dist/index.js (modified)" }));
    expect(apply(install, env, { runPluginInstall })).toMatchObject({ status: "applied", codex: { installed: true } });
    expect(launchCheck(install, env)).toMatchObject({ status: "applied" });
  });

  it("refuses the gateway when the plugin cannot be installed or is not @openclaw/codex", () => {
    const install = makeInstall();
    const env = codexSetting(makePackage(), makeCodex());
    const failed = apply(install, env, { runPluginInstall: () => ({ ok: false, detail: "exit 1: npm ERR! network" }) });
    expect(failed).toMatchObject({ status: "refused", reason: "plugin_install_failed", plugin: "@openclaw/codex", detail: "exit 1: npm ERR! network" });
    expect(() => launchCheck(install, env)).toThrow(expect.objectContaining({ reason: "plugin_install_failed" }));

    const install2 = makeInstall();
    const env2 = codexSetting(makePackage(), makeCodex({ name: "@openclaw/discord" }));
    expect(apply(install2, env2, { runPluginInstall: fakeInstaller() })).toMatchObject({ status: "refused", reason: "plugin_mismatch" });

    const install3 = makeInstall();
    const env3 = codexSetting(makePackage(), { file: "/nonexistent/codex.tgz", sha256: "e".repeat(64) });
    const missing = apply(install3, env3, { runPluginInstall: fakeInstaller() });
    expect(missing).toMatchObject({ status: "refused", reason: "missing", pluginFile: "codex.tgz" });
  });
  it("refuses a Codex package packed from source without a build before OpenClaw is asked to install it", () => {
    const install = makeInstall();
    const sourceOnly = makeCodex({ openclaw: { extensions: ["./index.ts"] }, entryFile: "index.ts" });
    const runPluginInstall = fakeInstaller();
    const refused = apply(install, codexSetting(makePackage(), sourceOnly), { runPluginInstall, readInstalledCodex: () => ({ ok: true, version: null }) });
    expect(refused).toMatchObject({ status: "refused", reason: "plugin_not_built", plugin: "@openclaw/codex", detail: "./index.ts: expected ./dist/index.js, ./dist/index.mjs, ./dist/index.cjs" });
    expect(runPluginInstall).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(install.openclawDir, "extensions", "codex"))).toBe(false);

    const install2 = makeInstall();
    const missingRuntime = makeCodex({ openclaw: { extensions: ["./index.ts"], runtimeExtensions: ["./dist/index.js"] }, entryFile: "index.ts" });
    expect(apply(install2, codexSetting(makePackage(), missingRuntime), { runPluginInstall: fakeInstaller() })).toMatchObject({ status: "refused", reason: "plugin_not_built", detail: "./index.ts: expected ./dist/index.js" });

    const install3 = makeInstall();
    const built = makeCodex({ openclaw: { extensions: ["./index.ts"], runtimeExtensions: ["./dist/index.js"] } });
    expect(apply(install3, codexSetting(makePackage(), built), { runPluginInstall: fakeInstaller(), readInstalledCodex: () => ({ ok: true, version: null }) })).toMatchObject({ status: "applied", codex: { installed: true } });
  });

  it("leaves the plugin's dependencies to OpenClaw's installer, which replaces a bundled one", () => {
    const install = makeInstall();
    const env = codexSetting(makePackage(), makeCodex({ bundled: { acorn: "patched acorn\n" } }));
    const registryCopy = () =>
      vi.fn((args) => {
        const result = fakeInstaller()(args);
        write(path.join(args.openclawDir, "extensions", "codex", "node_modules", "acorn", "index.js"), "registry acorn\n");
        return result;
      });
    const runPluginInstall = registryCopy();
    const logger = { log: vi.fn(), warn: vi.fn(), error: vi.fn() };
    expect(apply(install, env, { runPluginInstall, readInstalledCodex: () => ({ ok: true, version: null }), logger })).toMatchObject({ status: "applied", codex: { installed: true, files: 3, bundledReplaced: ["acorn"] } });
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("replaced the copy of acorn that openclaw-codex-patched.tgz bundles"));
    expect(launchCheck(install, env)).toMatchObject({ status: "applied" });
    expect(apply(install, env, { runPluginInstall })).toMatchObject({ status: "applied", codex: { installed: false } });
    expect(runPluginInstall).toHaveBeenCalledTimes(1);
  });

  it("waits for Doctor when OpenClaw will not install over data it has not migrated, and still refuses an unbuilt package up front", () => {
    const install = makeInstall();
    const env = codexSetting(makePackage(), makeCodex());
    const custody = vi.fn(() => ({ ok: false, detail: "exit 1: Client credentials require backed-up migration custody; stop the app and run openclaw doctor --fix." }));
    const readInstalledCodex = vi.fn(() => ({ ok: true, version: "2026.11.3" }));
    const waiting = apply(install, env, { runPluginInstall: custody, readInstalledCodex, codexWaitsForDoctor: () => true });
    expect(waiting).toMatchObject({ status: "applied", codex: { name: "@openclaw/codex", installed: false, pending: "doctor" } });
    expect(waiting.codex.version).toBeUndefined();
    expect(custody).toHaveBeenCalledTimes(1);
    expect(() => launchCheck(install, env)).toThrow(expect.objectContaining({ reason: "codex_after_doctor" }));
    expect(apply(install, env, { runPluginInstall: custody, codexWaitsForDoctor: () => false })).toMatchObject({ status: "refused", reason: "plugin_install_failed" });
    const runPluginInstall = fakeInstaller();
    expect(apply(install, env, { runPluginInstall, readInstalledCodex, codexWaitsForDoctor: () => false })).toMatchObject({ status: "applied", codex: { installed: true } });
    expect(launchCheck(install, env)).toMatchObject({ status: "applied" });
    expect(apply(install, env, { runPluginInstall, codexWaitsForDoctor: () => true })).toMatchObject({ status: "applied", codex: { installed: false } });
    expect(runPluginInstall).toHaveBeenCalledTimes(1);

    const installed = makeInstall();
    const fine = fakeInstaller();
    expect(apply(installed, env, { runPluginInstall: fine, readInstalledCodex, codexWaitsForDoctor: () => true })).toMatchObject({ status: "applied", codex: { installed: true } });

    const install2 = makeInstall();
    const sourceOnly = codexSetting(makePackage(), makeCodex({ openclaw: { extensions: ["./index.ts"] }, entryFile: "index.ts" }));
    expect(apply(install2, sourceOnly, { runPluginInstall: fakeInstaller(), codexWaitsForDoctor: () => true })).toMatchObject({ status: "refused", reason: "plugin_not_built" });
  });

  it("never rolls back a Codex plugin that only waited for Doctor when the setting goes", () => {
    const install = makeInstall();
    const env = codexSetting(makePackage(), makeCodex());
    const failing = () => ({ ok: false, detail: "exit 1: migration custody" });
    expect(apply(install, env, { runPluginInstall: failing, readInstalledCodex: () => ({ ok: false, detail: "exit 1" }), codexWaitsForDoctor: () => true })).toMatchObject({ codex: { pending: "doctor" } });
    const restore = vi.fn(() => ({ ok: true }));
    const stock = apply(install, {}, { runPluginRestore: restore });
    expect(stock).toMatchObject({ status: "stock", restored: true });
    expect(stock.codexRollback).toBeUndefined();
    expect(restore).not.toHaveBeenCalled();
  });

  it("waits only while openclaw.json exists and the last completed Doctor was for another version", () => {
    const env = codexSetting(makePackage(), makeCodex());
    const failing = () => ({ ok: false, detail: "exit 1: migration custody" });
    const waits = (setup) => {
      const install = makeInstall();
      setup(install);
      return apply(install, env, { runPluginInstall: failing, readInstalledCodex: () => ({ ok: true, version: null }) });
    };
    const config = (install) => write(path.join(install.openclawDir, "openclaw.json"), "{}\n");
    const doctorFor = (version) => (install) => writeJson(path.join(install.managedDir, "openclaw-boot-migration.json"), { completedForVersion: version });
    expect(waits(() => {})).toMatchObject({ status: "refused", reason: "plugin_install_failed" });
    expect(waits(config)).toMatchObject({ status: "applied", codex: { pending: "doctor" } });
    expect(waits((install) => (config(install), doctorFor("2026.11.3")(install)))).toMatchObject({ status: "applied", codex: { pending: "doctor" } });
    expect(waits((install) => (config(install), doctorFor(kVersion)(install)))).toMatchObject({ status: "refused", reason: "plugin_install_failed" });
  });

  it("names OpenClaw's error line when its plugin install fails, not its progress lines", () => {
    const install = makeInstall();
    const failing = [
      'const long = "/data/packages/" + "x".repeat(200) + ".tgz";',
      'if (process.argv[3] === "list") { console.log(JSON.stringify({ plugins: [] })); process.exit(0); }',
      'console.log("WARNING - Installing plugin from local archive: " + long);',
      'console.log("Extracting " + long + "…");',
      'console.log("Extracting " + long + "…");',
      'console.error("\\u001b[31mpackage install requires compiled runtime output for TypeScript entry ./index.ts: expected ./dist/index.js\\u001b[39m");',
      "process.exit(1);",
    ].join("\n");
    write(path.join(install.stock, "openclaw.mjs"), failing);
    const env = codexSetting(makePackage({ files: { "openclaw.mjs": failing } }), makeCodex());
    const refused = apply(install, env, { runPluginInstall: undefined, readInstalledCodex: undefined });
    expect(refused).toMatchObject({ status: "refused", reason: "plugin_install_failed", detail: "exit 1: package install requires compiled runtime output for TypeScript entry ./index.ts: expected ./dist/index.js" });
  });

  it("with no rollback record (OpenClaw could not list its plugins, or v0.10.307 pinned it), removal puts back npm's release of the pinned version", () => {
    const install = makeInstall();
    const core = makePackage();
    expect(apply(install, codexSetting(core, makeCodex()), { runPluginInstall: fakeInstaller(), readInstalledCodex: () => ({ ok: false, detail: "exit 1" }) })).toMatchObject({ status: "applied" });
    expect(fs.existsSync(path.join(install.managedDir, "codex-before.json"))).toBe(false);
    const restore = vi.fn(() => ({ ok: true }));
    expect(apply(install, {}, { runPluginRestore: restore })).toMatchObject({ status: "stock", restored: true, codexRollback: { ok: true, spec: "@openclaw/codex@" + kVersion } });
    expect(restore).toHaveBeenCalledWith(expect.objectContaining({ spec: "@openclaw/codex@" + kVersion }));
    const again = vi.fn(() => ({ ok: true }));
    apply(install, {}, { runPluginRestore: again });
    expect(again).not.toHaveBeenCalled();
  });

  it("leaves the Codex plugin alone while a gateway runs, and that gateway's launch check still passes", () => {
    const install = makeInstall();
    const core = makePackage();
    const env = codexSetting(core, makeCodex());
    expect(apply(install, env, { runPluginInstall: fakeInstaller(), readInstalledCodex: () => ({ ok: true, version: kVersion }) })).toMatchObject({ status: "applied" });
    const restore = vi.fn(() => ({ ok: true }));
    expect(apply(install, { ALPHACLAW_OPENCLAW_PACKAGES: settingOf(core) }, { runPluginRestore: restore, gatewayRunning: () => true })).toMatchObject({ status: "refused", reason: "deferred", inPlace: { status: "applied" } });
    expect(restore).not.toHaveBeenCalled();
    expect(launchCheck(install, env)).toMatchObject({ status: "applied" });

    const install2 = makeInstall();
    const runPluginInstall = fakeInstaller();
    expect(apply(install2, { ALPHACLAW_OPENCLAW_PACKAGES: settingOf(core) })).toMatchObject({ status: "applied" });
    expect(apply(install2, env, { runPluginInstall, gatewayRunning: () => true })).toMatchObject({ status: "refused", reason: "deferred" });
    expect(runPluginInstall).not.toHaveBeenCalled();
  });

  it("asks the OpenClaw it runs for the installed plugin, and reinstalls that version with it", () => {
    const install = makeInstall();
    const fakeCli = [
      'import fs from "node:fs";',
      'fs.appendFileSync(process.env.OPENCLAW_STATE_DIR + "/calls.log", JSON.stringify(process.argv.slice(2)) + "\\n");',
      'if (process.argv[3] === "list") console.log("[plugins] loading {cache: warm}\\n" + JSON.stringify({ plugins: [{ id: "codex", version: "2026.11.3" }] }));',
    ].join("\n");
    write(path.join(install.stock, "openclaw.mjs"), fakeCli);
    const env = codexSetting(makePackage({ files: { "openclaw.mjs": fakeCli } }), makeCodex());
    expect(apply(install, env, { runPluginInstall: fakeInstaller(), readInstalledCodex: undefined })).toMatchObject({ status: "applied" });
    expect(apply(install, {}, { runPluginRestore: undefined })).toMatchObject({ status: "stock", codexRollback: { ok: true, spec: "@openclaw/codex@2026.11.3" } });
    const calls = fs.readFileSync(path.join(install.openclawDir, "calls.log"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
    expect(calls).toEqual([
      ["plugins", "list", "--json"],
      ["plugins", "install", "@openclaw/codex@2026.11.3", "--force", "--accept-capabilities"],
    ]);
  });

  it("uses OpenClaw's own uninstall when nothing was installed before, and writes no record when the plugin list is unreadable", () => {
    const cli = (listOutput) => [
      'import fs from "node:fs";',
      'fs.appendFileSync(process.env.OPENCLAW_STATE_DIR + "/calls.log", JSON.stringify(process.argv.slice(2)) + "\\n");',
      `if (process.argv[3] === "list") console.log(${JSON.stringify(listOutput)});`,
    ].join("\n");
    const install = makeInstall();
    const empty = cli(JSON.stringify({ plugins: [] }));
    write(path.join(install.stock, "openclaw.mjs"), empty);
    const env = codexSetting(makePackage({ files: { "openclaw.mjs": empty } }), makeCodex());
    expect(apply(install, env, { runPluginInstall: fakeInstaller(), readInstalledCodex: undefined })).toMatchObject({ status: "applied" });
    expect(apply(install, {}, { runPluginRestore: undefined })).toMatchObject({ status: "stock", codexRollback: { ok: true, spec: null } });
    const calls = fs.readFileSync(path.join(install.openclawDir, "calls.log"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
    expect(calls).toEqual([
      ["plugins", "list", "--json"],
      ["plugins", "uninstall", "codex", "--force"],
    ]);

    const install2 = makeInstall();
    const noise = cli("loading plugins, no json today");
    const env2 = codexSetting(makePackage({ files: { "openclaw.mjs": noise } }), makeCodex());
    expect(apply(install2, env2, { runPluginInstall: fakeInstaller(), readInstalledCodex: undefined })).toMatchObject({ status: "applied" });
    expect(fs.existsSync(path.join(install2.managedDir, "codex-before.json"))).toBe(false);
  });

  it("never turns a malformed recorded version into an npm spec", () => {
    const install = makeInstall();
    const env = codexSetting(makePackage(), makeCodex());
    expect(apply(install, env, { runPluginInstall: fakeInstaller(), readInstalledCodex: () => ({ ok: true, version: kVersion }) })).toMatchObject({ status: "applied" });
    writeJson(path.join(install.managedDir, "codex-before.json"), { version: "1.0.0 --registry=http://evil" });
    const restore = vi.fn(() => ({ ok: true }));
    expect(apply(install, {}, { runPluginRestore: restore })).toMatchObject({ status: "stock", codexRollback: { ok: false, spec: null, detail: "codex-before.json names no valid version" } });
    expect(restore).not.toHaveBeenCalled();
  });

  it("a start with the setting removed defers the Codex rollback while a gateway runs on the stock build", () => {
    const install = makeInstall();
    const env = codexSetting(makePackage(), makeCodex());
    expect(apply(install, env, { runPluginInstall: fakeInstaller(), readInstalledCodex: () => ({ ok: true, version: kVersion }) })).toMatchObject({ status: "applied" });
    expect(apply(install, {}, { runPluginRestore: () => ({ ok: false, detail: "offline" }) })).toMatchObject({ status: "stock", restored: true, codexRollback: { ok: false } });
    const restore = vi.fn(() => ({ ok: true }));
    expect(apply(install, {}, { runPluginRestore: restore, gatewayRunning: () => true, nowFn: () => Date.now() + 31 * 60 * 1000 })).toMatchObject({ status: "refused", reason: "deferred" });
    expect(restore).not.toHaveBeenCalled();
    expectStockIntact(install);
  });

  it("a refused Codex entry leaves the stock OpenClaw in place, not the freshly applied package", () => {
    const install = makeInstall();
    const env = codexSetting(makePackage(), makeCodex({ name: "@openclaw/discord" }));
    expect(apply(install, env, { runPluginInstall: fakeInstaller() })).toMatchObject({ status: "refused", reason: "plugin_mismatch" });
    expectStockIntact(install);
    expect(() => launchCheck(install, env)).toThrow(expect.objectContaining({ reason: "plugin_mismatch" }));
  });

  it("removing the setting puts back the Codex plugin that was there before the pinned one, and retries a failure", () => {
    const install = makeInstall();
    const env = codexSetting(makePackage(), makeCodex());
    const readInstalledCodex = vi.fn(() => ({ ok: true, version: kVersion }));
    expect(apply(install, env, { runPluginInstall: fakeInstaller(), readInstalledCodex })).toMatchObject({ status: "applied", codex: { installed: true } });
    expect(readInstalledCodex).toHaveBeenCalledTimes(1);

    const failing = vi.fn(() => ({ ok: false, detail: "exit 1: npm ERR! network" }));
    expect(apply(install, {}, { runPluginRestore: failing })).toMatchObject({ status: "stock", restored: true, codexRollback: { ok: false, spec: "@openclaw/codex@" + kVersion } });
    expectStockIntact(install);
    expect(launchCheck(install, {})).toBe(null);

    const soon = vi.fn(() => ({ ok: true }));
    expect(apply(install, {}, { runPluginRestore: soon })).toMatchObject({ status: "stock", codexRollback: { ok: false, spec: "@openclaw/codex@" + kVersion } });
    expect(soon).not.toHaveBeenCalled();

    const restore = vi.fn(() => ({ ok: true }));
    const later = () => Date.now() + 31 * 60 * 1000;
    expect(apply(install, {}, { runPluginRestore: restore, nowFn: later })).toMatchObject({ status: "stock", codexRollback: { ok: true, spec: "@openclaw/codex@" + kVersion } });
    expect(restore).toHaveBeenCalledWith(expect.objectContaining({ spec: "@openclaw/codex@" + kVersion, openclawDir: install.openclawDir }));
    const again = vi.fn(() => ({ ok: true }));
    apply(install, {}, { runPluginRestore: again });
    expect(again).not.toHaveBeenCalled();
  });

  it("dropping only the Codex entry uninstalls a pinned plugin that had nothing before it", () => {
    const install = makeInstall();
    const core = makePackage();
    expect(apply(install, codexSetting(core, makeCodex()), { runPluginInstall: fakeInstaller(), readInstalledCodex: () => ({ ok: true, version: null }) })).toMatchObject({ status: "applied" });
    const restore = vi.fn(() => ({ ok: true }));
    expect(apply(install, { ALPHACLAW_OPENCLAW_PACKAGES: settingOf(core) }, { runPluginRestore: restore })).toMatchObject({ status: "applied", codexRollback: { ok: true, spec: null } });
    expect(restore).toHaveBeenCalledWith(expect.objectContaining({ spec: null }));
  });

  it("snapshots openclaw.json.pre-<pin> with a verified receipt before bin-phase Codex CLI runs and Doctor reuses the kept copy", async () => {
    const {
      kBootMigrationFileName,
      readMigrationRecord,
      recordDoctorCompletedForPin,
      runBootMigration,
    } = require("../../lib/server/openclaw-boot-migration");
    const install = makeInstall();
    const oldConfig = '{"meta":{"lastTouchedVersion":"2026.11.3"},"gateway":{"mode":"local"}}\n';
    const stampedConfig = `{"meta":{"lastTouchedVersion":"${kVersion}"},"gateway":{"mode":"local"}}\n`;
    const configPath = path.join(install.openclawDir, "openclaw.json");
    const copyPath = path.join(install.managedDir, `openclaw.json.pre-${kVersion}`);
    write(configPath, oldConfig);
    recordDoctorCompletedForPin({ managedDir: install.managedDir, version: "2026.11.3", nowFn: () => 1_788_681_500_000 });

    const seenBeforeList = [];
    const seenBeforeInstall = [];
    const readInstalledCodex = vi.fn(() => {
      seenBeforeList.push({
        exists: fs.existsSync(copyPath),
        bytes: fs.existsSync(copyPath) ? fs.readFileSync(copyPath, "utf8") : null,
        record: readMigrationRecord({ managedDir: install.managedDir }).preUpgradeConfig,
      });
      return { ok: true, version: "2026.11.3" };
    });
    const baseInstaller = fakeInstaller();
    const runPluginInstall = vi.fn((args) => {
      seenBeforeInstall.push({
        exists: fs.existsSync(copyPath),
        bytes: fs.existsSync(copyPath) ? fs.readFileSync(copyPath, "utf8") : null,
        record: readMigrationRecord({ managedDir: install.managedDir }).preUpgradeConfig,
      });
      write(configPath, stampedConfig);
      return baseInstaller(args);
    });

    const env = codexSetting(makePackage(), makeCodex());
    const verdict = apply(install, env, {
      runPluginInstall,
      readInstalledCodex,
      nowFn: () => 1_788_681_600_000,
    });
    expect(verdict).toMatchObject({ status: "applied", codex: { installed: true } });
    expect(seenBeforeList).toHaveLength(1);
    expect(seenBeforeList[0].exists).toBe(true);
    expect(seenBeforeList[0].bytes).toBe(oldConfig);
    expect(seenBeforeList[0].record).toMatchObject({
      path: copyPath,
      fromVersion: "2026.11.3",
      toVersion: kVersion,
      bytes: Buffer.byteLength(oldConfig),
      sha256: crypto.createHash("sha256").update(oldConfig).digest("hex"),
    });
    expect(seenBeforeInstall[0].exists).toBe(true);
    expect(fs.statSync(copyPath).mode & 0o777).toBe(0o600);
    expect(fs.readFileSync(configPath, "utf8")).toBe(stampedConfig);

    // Later Doctor-phase runBootMigration sees openclaw.json already stamped by kVersion,
    // trusts the verified bin-phase copy via the kept branch, and never overwrites it.
    const onDoctorStart = vi.fn();
    const doctorLogger = { log: vi.fn(), warn: vi.fn() };
    await runBootMigration({
      managedDir: install.managedDir,
      openclawDir: install.openclawDir,
      installedVersion: kVersion,
      runDoctorFix: async () => ({ ok: true }),
      onDoctorStart,
      nowFn: () => 1_788_681_700_000,
      logger: doctorLogger,
    });
    expect(onDoctorStart).toHaveBeenCalledWith({
      fromVersion: "2026.11.3",
      toVersion: kVersion,
      preUpgradeConfigPath: copyPath,
    });
    expect(fs.readFileSync(copyPath, "utf8")).toBe(oldConfig);
    expect(doctorLogger.log).toHaveBeenCalledWith(
      `[alphaclaw] openclaw.json from before the upgrade to OpenClaw ${kVersion} is kept at ${copyPath}`,
    );
    expect(fs.existsSync(path.join(install.managedDir, kBootMigrationFileName))).toBe(true);
  });

  it("rewrites torn or mismatched-sha pre-upgrade copies and corrupt preUpgradeConfig metadata while openclaw.json is still unstamped", () => {
    const {
      kBootMigrationFileName,
      readMigrationRecord,
      recordDoctorCompletedForPin,
    } = require("../../lib/server/openclaw-boot-migration");
    const oldConfig = '{"meta":{"lastTouchedVersion":"2026.11.3"}}\n';
    const expectedSha = crypto.createHash("sha256").update(oldConfig).digest("hex");

    for (const seed of [
      (copyPath) => write(copyPath, ""),
      (copyPath, recordPath) => {
        write(copyPath, '{"truncated":');
        const rec = JSON.parse(fs.readFileSync(recordPath, "utf8"));
        writeJson(recordPath, { ...rec, preUpgradeConfig: { path: copyPath, toVersion: kVersion, sha256: "0".repeat(64) } });
      },
      (copyPath, recordPath) => {
        write(copyPath, oldConfig);
        const rec = JSON.parse(fs.readFileSync(recordPath, "utf8"));
        writeJson(recordPath, { ...rec, preUpgradeConfig: { path: copyPath, toVersion: "2026.11.1", sha256: expectedSha } });
      },
      (copyPath, recordPath) => {
        write(copyPath, oldConfig);
        const rec = JSON.parse(fs.readFileSync(recordPath, "utf8"));
        writeJson(recordPath, { ...rec, preUpgradeConfig: "corrupt-metadata" });
      },
    ]) {
      const install = makeInstall();
      const copyPath = path.join(install.managedDir, `openclaw.json.pre-${kVersion}`);
      const recordPath = path.join(install.managedDir, kBootMigrationFileName);
      write(path.join(install.openclawDir, "openclaw.json"), oldConfig);
      recordDoctorCompletedForPin({ managedDir: install.managedDir, version: "2026.11.3", nowFn: () => 1_788_681_500_000 });
      seed(copyPath, recordPath);

      const env = codexSetting(makePackage(), makeCodex());
      const verdict = apply(install, env, {
        runPluginInstall: fakeInstaller(),
        readInstalledCodex: () => ({ ok: true, version: null }),
      });
      expect(verdict).toMatchObject({ status: "applied", codex: { installed: true } });
      expect(fs.readFileSync(copyPath, "utf8")).toBe(oldConfig);
      expect(fs.statSync(copyPath).mode & 0o777).toBe(0o600);
      expect(readMigrationRecord({ managedDir: install.managedDir }).preUpgradeConfig).toMatchObject({
        path: copyPath,
        fromVersion: "2026.11.3",
        toVersion: kVersion,
        sha256: expectedSha,
      });
    }
  });

  it("writes no false verified receipt when openclaw.json is already stamped, and skips snapshot on first install or non-upgrade", async () => {
    const {
      kBootMigrationFileName,
      readMigrationRecord,
      recordDoctorCompletedForPin,
      runBootMigration,
    } = require("../../lib/server/openclaw-boot-migration");

    // Already stamped by kVersion before bin phase ran: leaves unverified file untouched, records no receipt.
    const stamped = makeInstall();
    const copyPath = path.join(stamped.managedDir, `openclaw.json.pre-${kVersion}`);
    write(path.join(stamped.openclawDir, "openclaw.json"), `{"meta":{"lastTouchedVersion":"${kVersion}"}}\n`);
    write(copyPath, '{"stale":');
    recordDoctorCompletedForPin({ managedDir: stamped.managedDir, version: "2026.11.3", nowFn: () => 1_788_681_500_000 });
    expect(
      apply(stamped, codexSetting(makePackage(), makeCodex()), {
        runPluginInstall: fakeInstaller(),
        readInstalledCodex: () => ({ ok: true, version: null }),
      }),
    ).toMatchObject({ status: "applied", codex: { installed: true } });
    expect(fs.readFileSync(copyPath, "utf8")).toBe('{"stale":');
    expect(readMigrationRecord({ managedDir: stamped.managedDir }).preUpgradeConfig).toBeUndefined();
    const onDoctorStart = vi.fn();
    await runBootMigration({
      managedDir: stamped.managedDir,
      openclawDir: stamped.openclawDir,
      installedVersion: kVersion,
      runDoctorFix: async () => ({ ok: true }),
      onDoctorStart,
      logger: { log: vi.fn(), warn: vi.fn() },
    });
    expect(onDoctorStart).toHaveBeenCalledWith(expect.objectContaining({ preUpgradeConfigPath: null }));

    // First install (config present, no completedForVersion): no snapshot kept, install succeeds.
    const first = makeInstall();
    write(path.join(first.openclawDir, "openclaw.json"), '{"meta":{"lastTouchedVersion":"2026.11.3"}}\n');
    expect(
      apply(first, codexSetting(makePackage(), makeCodex()), {
        runPluginInstall: fakeInstaller(),
        readInstalledCodex: () => ({ ok: true, version: null }),
      }),
    ).toMatchObject({ status: "applied", codex: { installed: true } });
    expect(fs.readdirSync(first.managedDir).filter((name) => name.startsWith("openclaw.json.pre-"))).toEqual([]);

    // Non-upgrade (downgrade from 2026.11.5 to 2026.11.4): leaves prior preUpgradeConfig untouched, install succeeds.
    const downgrade = makeInstall();
    const newerCopy = path.join(downgrade.managedDir, "openclaw.json.pre-2026.11.5");
    write(newerCopy, '{"meta":{"lastTouchedVersion":"2026.11.4"}}\n');
    const kept = {
      path: newerCopy,
      fromVersion: "2026.11.4",
      toVersion: "2026.11.5",
      bytes: 44,
      sha256: crypto.createHash("sha256").update('{"meta":{"lastTouchedVersion":"2026.11.4"}}\n').digest("hex"),
      at: 1_788_681_500_000,
    };
    write(path.join(downgrade.openclawDir, "openclaw.json"), '{"meta":{"lastTouchedVersion":"2026.11.5"}}\n');
    writeJson(path.join(downgrade.managedDir, kBootMigrationFileName), {
      completedForVersion: "2026.11.5",
      preUpgradeConfig: kept,
    });
    expect(
      apply(downgrade, codexSetting(makePackage(), makeCodex()), {
        runPluginInstall: fakeInstaller(),
        readInstalledCodex: () => ({ ok: true, version: null }),
      }),
    ).toMatchObject({ status: "applied", codex: { installed: true } });
    expect(fs.existsSync(path.join(downgrade.managedDir, `openclaw.json.pre-${kVersion}`))).toBe(false);
    expect(readMigrationRecord({ managedDir: downgrade.managedDir }).preUpgradeConfig).toEqual(kept);
  });

  it("fails closed before invoking Codex CLI when pre-upgrade copy, migration-record write, or migration-record parse fails", () => {
    const {
      kBootMigrationFileName,
      readMigrationRecord,
      recordDoctorCompletedForPin,
    } = require("../../lib/server/openclaw-boot-migration");
    const oldConfig = '{"meta":{"lastTouchedVersion":"2026.11.3"}}\n';

    // 1. Copy write failure (EROFS on openclaw.json.pre-<pin>)
    const copyFail = makeInstall();
    const copyFailConfig = path.join(copyFail.openclawDir, "openclaw.json");
    write(copyFailConfig, oldConfig);
    recordDoctorCompletedForPin({ managedDir: copyFail.managedDir, version: "2026.11.3", nowFn: () => 1_788_681_500_000 });
    const listSpy1 = vi.fn(() => ({ ok: true, version: null }));
    const installSpy1 = vi.fn(fakeInstaller());
    const env1 = codexSetting(makePackage(), makeCodex());
    const verdict1 = apply(copyFail, env1, {
      runPluginInstall: installSpy1,
      readInstalledCodex: listSpy1,
      fsModule: {
        ...fs,
        renameSync: (from, to) => {
          if (String(to).includes("openclaw.json.pre-")) throw new Error("EROFS: read-only file system");
          return fs.renameSync(from, to);
        },
      },
    });
    expect(verdict1).toMatchObject({ status: "refused", reason: "pre_upgrade_config_failed" });
    expect(override.readPreUpgradeConfigHold({ managedDir: copyFail.managedDir, env: env1 })).toMatchObject({ reason: "pre_upgrade_config_failed" });
    expect(override.readPreUpgradeConfigHold({ managedDir: copyFail.managedDir, env: {} })).toMatchObject({ reason: "pre_upgrade_config_failed" });
    expect(() => launchCheck(copyFail, env1)).toThrow(expect.objectContaining({ reason: "pre_upgrade_config_failed" }));
    expect(() => launchCheck(copyFail, {})).toThrow(expect.objectContaining({ reason: "pre_upgrade_config_failed" }));
    expect(listSpy1).not.toHaveBeenCalled();
    expect(installSpy1).not.toHaveBeenCalled();
    expect(fs.readFileSync(copyFailConfig, "utf8")).toBe(oldConfig);
    expect(readMigrationRecord({ managedDir: copyFail.managedDir }).preUpgradeConfig).toBeUndefined();

    // 2. Receipt-write failure (copy succeeds, openclaw-boot-migration.json write fails):
    // copy bytes stay recoverable on disk without a false verified receipt, CLI is never invoked,
    // openclaw.json stays unstamped, and a subsequent writable boot recovers cleanly.
    const receiptFail = makeInstall();
    const receiptFailConfig = path.join(receiptFail.openclawDir, "openclaw.json");
    const receiptCopyPath = path.join(receiptFail.managedDir, `openclaw.json.pre-${kVersion}`);
    write(receiptFailConfig, oldConfig);
    recordDoctorCompletedForPin({ managedDir: receiptFail.managedDir, version: "2026.11.3", nowFn: () => 1_788_681_500_000 });
    const listSpy2 = vi.fn(() => ({ ok: true, version: null }));
    const installSpy2 = vi.fn(fakeInstaller());
    const env2 = codexSetting(makePackage(), makeCodex());
    const verdict2 = apply(receiptFail, env2, {
      runPluginInstall: installSpy2,
      readInstalledCodex: listSpy2,
      fsModule: {
        ...fs,
        renameSync: (from, to) => {
          if (String(to).endsWith(kBootMigrationFileName)) throw new Error("EROFS: record write failed");
          return fs.renameSync(from, to);
        },
      },
    });
    expect(verdict2).toMatchObject({ status: "refused", reason: "pre_upgrade_config_failed" });
    expect(() => launchCheck(receiptFail, env2)).toThrow(expect.objectContaining({ reason: "pre_upgrade_config_failed" }));
    expect(listSpy2).not.toHaveBeenCalled();
    expect(installSpy2).not.toHaveBeenCalled();
    expect(fs.readFileSync(receiptFailConfig, "utf8")).toBe(oldConfig);
    expect(fs.readFileSync(receiptCopyPath, "utf8")).toBe(oldConfig);
    expect(readMigrationRecord({ managedDir: receiptFail.managedDir }).preUpgradeConfig).toBeUndefined();

    // Next boot with writable fs succeeds and persists the verified receipt.
    expect(
      apply(receiptFail, env2, {
        runPluginInstall: fakeInstaller(),
        readInstalledCodex: () => ({ ok: true, version: null }),
      }),
    ).toMatchObject({ status: "applied", codex: { installed: true } });
    expect(override.readPreUpgradeConfigHold({ managedDir: receiptFail.managedDir, env: env2 })).toBeNull();
    expect(readMigrationRecord({ managedDir: receiptFail.managedDir }).preUpgradeConfig).toMatchObject({
      path: receiptCopyPath,
      toVersion: kVersion,
    });

    // 3. Corrupt openclaw-boot-migration.json fails closed rather than acting like a first install.
    const corrupt = makeInstall();
    const corruptConfig = path.join(corrupt.openclawDir, "openclaw.json");
    write(corruptConfig, oldConfig);
    write(path.join(corrupt.managedDir, kBootMigrationFileName), "{corrupt");
    const listSpy3 = vi.fn(() => ({ ok: true, version: null }));
    const installSpy3 = vi.fn(fakeInstaller());
    const env3 = codexSetting(makePackage(), makeCodex());
    const verdict3 = apply(corrupt, env3, { runPluginInstall: installSpy3, readInstalledCodex: listSpy3 });
    expect(verdict3).toMatchObject({ status: "refused", reason: "pre_upgrade_config_failed" });
    expect(listSpy3).not.toHaveBeenCalled();
    expect(installSpy3).not.toHaveBeenCalled();
    expect(fs.readFileSync(corruptConfig, "utf8")).toBe(oldConfig);
  });

  it("snapshots openclaw.json.pre-<pin> before bin-phase Codex rollback on an upgrade and aborts restore on snapshot failure", () => {
    const {
      kBootMigrationFileName,
      readMigrationRecord,
      recordDoctorCompletedForPin,
    } = require("../../lib/server/openclaw-boot-migration");
    const oldConfig = '{"meta":{"lastTouchedVersion":"2026.11.3"}}\n';

    // Happy upgrade path when removing Codex entry: snapshot created before runPluginRestore.
    const okBox = makeInstall();
    const okConfig = path.join(okBox.openclawDir, "openclaw.json");
    const okCopy = path.join(okBox.managedDir, `openclaw.json.pre-${kVersion}`);
    write(okConfig, oldConfig);
    recordDoctorCompletedForPin({ managedDir: okBox.managedDir, version: "2026.11.3", nowFn: () => 1_788_681_500_000 });
    writeJson(path.join(okBox.managedDir, "codex-before.json"), { version: "2026.11.3" });
    let sawCopyBeforeRestore = false;
    const restoreOk = vi.fn(() => {
      sawCopyBeforeRestore = fs.existsSync(okCopy) && fs.readFileSync(okCopy, "utf8") === oldConfig;
      write(okConfig, `{"meta":{"lastTouchedVersion":"${kVersion}"}}\n`);
      return { ok: true };
    });
    expect(apply(okBox, {}, { runPluginRestore: restoreOk })).toMatchObject({
      status: "stock",
      codexRollback: { ok: true, spec: "@openclaw/codex@2026.11.3" },
    });
    expect(sawCopyBeforeRestore).toBe(true);
    expect(readMigrationRecord({ managedDir: okBox.managedDir }).preUpgradeConfig).toMatchObject({
      path: okCopy,
      toVersion: kVersion,
    });

    // Failure path (setting removed): snapshot receipt write fails -> refuses with pre_upgrade_config_failed,
    // activates readPreUpgradeConfigHold and blocks launchCheck even with ALPHACLAW_OPENCLAW_PACKAGES unset.
    const failBox = makeInstall();
    const failConfig = path.join(failBox.openclawDir, "openclaw.json");
    write(failConfig, oldConfig);
    recordDoctorCompletedForPin({ managedDir: failBox.managedDir, version: "2026.11.3", nowFn: () => 1_788_681_500_000 });
    writeJson(path.join(failBox.managedDir, "codex-before.json"), { version: "2026.11.3" });
    const restoreBlocked = vi.fn(() => ({ ok: true }));
    const verdict = apply(failBox, {}, {
      runPluginRestore: restoreBlocked,
      fsModule: {
        ...fs,
        renameSync: (from, to) => {
          if (String(to).endsWith(kBootMigrationFileName)) throw new Error("EROFS: record write failed");
          return fs.renameSync(from, to);
        },
      },
    });
    expect(verdict).toMatchObject({ status: "refused", reason: "pre_upgrade_config_failed" });
    expect(override.readPreUpgradeConfigHold({ managedDir: failBox.managedDir, env: {} })).toMatchObject({ reason: "pre_upgrade_config_failed" });
    expect(() => launchCheck(failBox, {})).toThrow(expect.objectContaining({ reason: "pre_upgrade_config_failed" }));
    expect(restoreBlocked).not.toHaveBeenCalled();
    expect(fs.readFileSync(failConfig, "utf8")).toBe(oldConfig);

    // Failure path (only Codex entry removed while openclaw entry remains): also refuses with pre_upgrade_config_failed.
    const partialBox = makeInstall();
    const partialConfig = path.join(partialBox.openclawDir, "openclaw.json");
    const pkgOnlyEnv = { ALPHACLAW_OPENCLAW_PACKAGES: settingOf(makePackage()) };
    write(partialConfig, oldConfig);
    recordDoctorCompletedForPin({ managedDir: partialBox.managedDir, version: "2026.11.3", nowFn: () => 1_788_681_500_000 });
    writeJson(path.join(partialBox.managedDir, "codex-before.json"), { version: "2026.11.3" });
    const restorePartialBlocked = vi.fn(() => ({ ok: true }));
    const partialVerdict = apply(partialBox, pkgOnlyEnv, {
      runPluginRestore: restorePartialBlocked,
      fsModule: {
        ...fs,
        renameSync: (from, to) => {
          if (String(to).includes("openclaw.json.pre-")) throw new Error("EROFS: read-only");
          return fs.renameSync(from, to);
        },
      },
    });
    expect(partialVerdict).toMatchObject({ status: "refused", reason: "pre_upgrade_config_failed" });
    expect(override.readPreUpgradeConfigHold({ managedDir: partialBox.managedDir })).toMatchObject({ reason: "pre_upgrade_config_failed" });
    expect(() => launchCheck(partialBox, pkgOnlyEnv)).toThrow(expect.objectContaining({ reason: "pre_upgrade_config_failed" }));
    expect(restorePartialBlocked).not.toHaveBeenCalled();
    expect(fs.readFileSync(partialConfig, "utf8")).toBe(oldConfig);

    // Recovery when managedDir is writable again clears the hold and records stock.
    expect(apply(failBox, {}, { runPluginRestore: () => ({ ok: true }) })).toMatchObject({
      status: "stock",
      codexRollback: { ok: true, spec: "@openclaw/codex@2026.11.3" },
    });
    expect(override.readPreUpgradeConfigHold({ managedDir: failBox.managedDir })).toBeNull();
    expect(launchCheck(failBox, {})).toBeNull();
  });

  it("latches pre_upgrade_config_failed in memory when managedDir is read-only and verdict write fails over a stale applied verdict", () => {
    const { recordDoctorCompletedForPin } = require("../../lib/server/openclaw-boot-migration");
    const roBox = makeInstall();
    const roConfig = path.join(roBox.openclawDir, "openclaw.json");
    const oldConfig = '{"meta":{"lastTouchedVersion":"2026.11.3"}}\n';
    write(roConfig, oldConfig);
    recordDoctorCompletedForPin({ managedDir: roBox.managedDir, version: "2026.11.3", nowFn: () => 1_788_681_400_000 });
    const pkg = makePackage();
    const codex = makeCodex();
    const pkgOnlyEnv = { ALPHACLAW_OPENCLAW_PACKAGES: settingOf(pkg) };
    const env = codexSetting(pkg, codex);

    // Earlier boot applied the pinned OpenClaw package cleanly (leaving an "applied" verdict on disk,
    // even with a future wall-clock timestamp to verify clock rollback cannot clear the in-memory refusal).
    expect(apply(roBox, pkgOnlyEnv, { nowFn: () => 1_788_689_999_000 })).toMatchObject({ status: "applied" });

    // Simulate read-only .alphaclaw: snapshot write AND verdict write BOTH fail.
    const roFs = {
      ...fs,
      writeFileSync: (filePath, ...rest) => {
        if (String(filePath).startsWith(roBox.managedDir)) throw new Error("EROFS: read-only .alphaclaw");
        return fs.writeFileSync(filePath, ...rest);
      },
      renameSync: (from, to) => {
        if (String(to).startsWith(roBox.managedDir)) throw new Error("EROFS: read-only .alphaclaw");
        return fs.renameSync(from, to);
      },
    };
    const installSpy = vi.fn(fakeInstaller());
    const verdict = apply(roBox, env, {
      fsModule: roFs,
      runPluginInstall: installSpy,
      readInstalledCodex: () => ({ ok: true, version: null }),
      nowFn: () => 1_788_681_600_000,
    });
    expect(verdict).toMatchObject({ status: "refused", reason: "pre_upgrade_config_failed" });
    expect(installSpy).not.toHaveBeenCalled();

    // Even though disk still holds the stale "applied" verdict, in-process hold and launch check fail closed.
    expect(override.readPreUpgradeConfigHold({ managedDir: roBox.managedDir })).toMatchObject({
      reason: "pre_upgrade_config_failed",
    });
    expect(() => launchCheck(roBox, env)).toThrow(expect.objectContaining({ reason: "pre_upgrade_config_failed" }));
    expect(override.describeOpenclawPackage({ installDir: roBox.installDir, managedDir: roBox.managedDir, env }).verdict)
      .toMatchObject({ status: "refused", reason: "pre_upgrade_config_failed" });

    // Once a newer verdict is persisted on disk (e.g. after permissions are fixed), the in-memory latch clears.
    writeJson(path.join(roBox.managedDir, "openclaw-package.json"), {
      at: new Date(1_788_681_700_000).toISOString(),
      status: "stock",
      restored: false,
    });
    expect(override.readPreUpgradeConfigHold({ managedDir: roBox.managedDir })).toBeNull();
  });
});

describe("a refused package before this version's Doctor holds everything that would upgrade the data", () => {
  const { recordDoctorCompletedForPin } = require("../../lib/server/openclaw-boot-migration");
  const upgrade = ({ completedFor = "2026.11.3" } = {}) => {
    const install = makeInstall();
    write(path.join(install.openclawDir, "state", "openclaw.sqlite"), "db");
    if (completedFor) recordDoctorCompletedForPin({ managedDir: install.managedDir, version: completedFor, nowFn: () => 1_788_681_500_000 });
    return install;
  };
  const hold = (install) => override.readPreUpgradeConfigHold({ managedDir: install.managedDir });

  it("holds for a missing entry, a wrong sha256, a missing file and an unreadable setting", () => {
    const pkgFile = makePackage();
    const settings = {
      no_entry_for_pin: settingOf({ ...pkgFile, version: "2026.11.3" }),
      sha_mismatch: settingOf({ ...pkgFile, sha256: "0".repeat(64) }),
      missing: settingOf({ ...pkgFile, file: `${pkgFile.file}.gone` }),
      invalid_setting: "nonsense",
    };
    for (const [reason, setting] of Object.entries(settings)) {
      const install = upgrade();
      expect(apply(install, { ALPHACLAW_OPENCLAW_PACKAGES: setting })).toMatchObject({ status: "refused", reason, stockVersion: kVersion });
      expect(hold(install), reason).toMatchObject({ package: true, reason });
    }
  });

  it("answers every OpenClaw command but --version with the refusal while it holds", () => {
    const install = upgrade();
    const read = (args) => override.readHeldOpenclawCommand({ args, managedDir: install.managedDir });
    expect(read(["plugins", "list"])).toBeNull();
    apply(install, { ALPHACLAW_OPENCLAW_PACKAGES: "nonsense" });
    expect(read(["plugins", "list"])).toMatchObject({ ok: false, code: "openclaw_package_refused", stderr: expect.stringContaining("was refused") });
    expect(read("models status --json")).not.toBeNull();
    expect(read(["--version"])).toBeNull();
    expect(() => override.assertOpenclawCommandAllowed({ managedDir: install.managedDir })).toThrow("was refused");
  });

  it("ends once a corrected entry applies, or the setting is removed", () => {
    const pkgFile = makePackage();
    const install = upgrade();
    apply(install, { ALPHACLAW_OPENCLAW_PACKAGES: "nonsense" });
    expect(hold(install)).not.toBeNull();
    expect(apply(install, { ALPHACLAW_OPENCLAW_PACKAGES: settingOf(pkgFile) })).toMatchObject({ status: "applied" });
    expect(hold(install)).toBeNull();
    apply(install, { ALPHACLAW_OPENCLAW_PACKAGES: "nonsense" });
    apply(install, {});
    expect(hold(install)).toBeNull();
  });

  it("does not hold when Doctor already completed for this version, or on a new server without data", () => {
    const done = upgrade({ completedFor: kVersion });
    apply(done, { ALPHACLAW_OPENCLAW_PACKAGES: "nonsense" });
    expect(hold(done)).toBeNull();
    const fresh = makeInstall();
    apply(fresh, { ALPHACLAW_OPENCLAW_PACKAGES: "nonsense" });
    expect(hold(fresh)).toBeNull();
    const unrecorded = upgrade({ completedFor: null });
    apply(unrecorded, { ALPHACLAW_OPENCLAW_PACKAGES: "nonsense" });
    expect(hold(unrecorded)).toMatchObject({ package: true });
  });

  it("does not hold for a deferral that leaves the applied package in place", () => {
    const pkgFile = makePackage();
    const install = upgrade();
    apply(install, { ALPHACLAW_OPENCLAW_PACKAGES: settingOf(pkgFile) });
    expect(apply(install, {}, { gatewayRunning: () => true })).toMatchObject({ reason: "deferred", inPlace: { status: "applied" } });
    expect(hold(install)).toBeNull();
  });

  it("refuses doctor --fix from every caller, and nothing is spawned", async () => {
    const { createDoctorFixRunner } = require("../../lib/server/doctor-fix-runner");
    const { summarizeDoctorResult } = require("../../lib/server/doctor-outcome");
    const install = upgrade();
    apply(install, { ALPHACLAW_OPENCLAW_PACKAGES: "nonsense" });
    const runStream = { runStreamed: vi.fn(async () => ({ ok: true, tail: "" })) };
    const run = createDoctorFixRunner({
      openclawDir: install.openclawDir,
      managedDir: install.managedDir,
      doctorGuard: { withDoctorRestoreGuard: async ({ run: inner }) => inner() },
      runStream,
      gatewayEnv: () => ({}),
      notifier: { notify: vi.fn() },
      logger: { log: vi.fn(), warn: vi.fn(), error: vi.fn() },
    });
    const result = await run({ source: "manual" });
    expect(runStream.runStreamed).not.toHaveBeenCalled();
    expect(result).toMatchObject({ ok: false, code: "openclaw_package_refused" });
    expect(summarizeDoctorResult(result)).toMatchObject({ class: "transient", reason: "openclaw_package_refused", detail: expect.stringContaining("OpenClaw's data was not upgraded") });
  });
});

describe("a second start, a failed restore and an unreadable package.json", () => {
  it("a start without the setting leaves the tree alone while a gateway runs from it, and that gateway's launch check still passes", () => {
    const install = makeInstall();
    const pkgFile = makePackage();
    const env = { ALPHACLAW_OPENCLAW_PACKAGES: settingOf(pkgFile) };
    expect(apply(install, env)).toMatchObject({ status: "applied" });
    expect(apply(install, {}, { gatewayRunning: () => true })).toMatchObject({ status: "refused", reason: "deferred", inPlace: { status: "applied", sha256: pkgFile.sha256 } });
    expect(fs.readFileSync(path.join(install.stock, "dist", "index.js"), "utf8")).toContain("patched");
    expect(launchCheck(install, env)).toMatchObject({ status: "applied", sha256: pkgFile.sha256 });
    expect(() => launchCheck(install, {})).toThrow(expect.objectContaining({ reason: "deferred" }));
    expect(apply(install, env)).toMatchObject({ status: "applied", reused: true });
  });

  it("with the setting unset, a launch refuses while the restore of stock has failed", () => {
    const install = makeInstall();
    const env = { ALPHACLAW_OPENCLAW_PACKAGES: settingOf(makePackage()) };
    expect(apply(install, env)).toMatchObject({ status: "applied" });
    fs.rmSync(path.join(install.installDir, "node_modules", ".openclaw-stock-" + kVersion), { recursive: true });
    expect(apply(install, {})).toMatchObject({ status: "refused", reason: "restore_failed" });
    expect(() => launchCheck(install, {})).toThrow(expect.objectContaining({ reason: "restore_failed" }));
  });

  it("an unreadable package.json does not make the package's marker stale", () => {
    const install = makeInstall();
    expect(apply(install, { ALPHACLAW_OPENCLAW_PACKAGES: settingOf(makePackage()) })).toMatchObject({ status: "applied" });
    fs.writeFileSync(path.join(install.stock, "package.json"), "{");
    expect(apply(install, {})).toMatchObject({ status: "stock", restored: true });
    expectStockIntact(install);
  });

  it("a start that refuses an applied package's file puts the stock build back", () => {
    const install = makeInstall();
    const dir = tmp("pkg-file-");
    const pkgFile = makePackage({ dir });
    const env = { ALPHACLAW_OPENCLAW_PACKAGES: settingOf(pkgFile) };
    expect(apply(install, env)).toMatchObject({ status: "applied" });
    fs.renameSync(pkgFile.file, pkgFile.file + ".gone");
    expect(apply(install, env)).toMatchObject({ status: "refused", reason: "missing" });
    expectStockIntact(install);
    fs.renameSync(pkgFile.file + ".gone", pkgFile.file);
    expect(apply(install, env)).toMatchObject({ status: "applied" });
  });
});

describe("owner notices and a gateway OpenClaw renamed with process.title", () => {
  it("one notice for the removed setting (naming a failed Codex rollback), one for a failed Codex-only rollback, none otherwise", () => {
    const removed = override.describeOpenclawPackageNotices({ status: "stock", previous: { file: "p.tgz", sha256: "0f1e2d3c4b5a69788796a5b4" }, codexRollback: { ok: false, spec: "@openclaw/codex@2026.11.4", detail: "offline" } });
    expect(removed).toHaveLength(1);
    expect(removed[0].id).toBe("openclaw-package-removed-0f1e2d3c4b5a");
    expect(removed[0].message).toContain("ALPHACLAW_OPENCLAW_PACKAGES was removed, so the pinned package p.tgz (0f1e2d3c4b5a…)");
    expect(removed[0].message).toContain("The pinned @openclaw/codex is still installed: putting back @openclaw/codex@2026.11.4 failed (offline)");
    const codexOnly = override.describeOpenclawPackageNotices({ status: "applied", sha256: "a".repeat(64), codexRollback: { ok: false, spec: null, detail: "exit 1" } });
    expect(codexOnly).toEqual([{ id: "openclaw-package-codex-rollback-none", message: expect.stringContaining("The Codex entry was removed from ALPHACLAW_OPENCLAW_PACKAGES, but the pinned @openclaw/codex is still installed: putting back the state without it failed (exit 1)") }]);
    expect(override.describeOpenclawPackageNotices({ status: "stock", previous: null, codexRollback: { ok: true, spec: null } })).toEqual([]);
    expect(override.describeOpenclawPackageNotices(null)).toEqual([]);
  });

  it("counts a gateway whose argv OpenClaw replaced with its title, and ignores one running from another install", async () => {
    const { spawn } = require("child_process");
    const install = makeInstall();
    const start = (args) =>
      new Promise((resolve) => {
        const child = spawn(process.execPath, args, { stdio: ["ignore", "pipe", "ignore"] });
        child.stdout.once("data", () => resolve(child));
      });
    const other = path.join(tmp("other-install-"), "node_modules", "openclaw");
    const script = 'if (process.argv[1] === "title") process.title = "openclaw-gateway"; console.log("ready"); setInterval(() => {}, 1000);';
    const ours = [];
    const onlyOurs = Object.assign(Object.create(fs), {
      readdirSync: (dir, ...rest) => (dir === "/proc" ? ours.map(String) : fs.readdirSync(dir, ...rest)),
    });
    const running = (packageDir) => override.isGatewayRunningFrom({ packageDir, fsModule: onlyOurs });
    const foreign = await start(["-e", script, "plain", path.join(other, "openclaw.mjs"), "gateway", "run"]);
    const lookalike = await start(["-e", script, "plain", "openclaw-gateway"]);
    ours.push(foreign.pid, lookalike.pid);
    try {
      expect(running(install.stock)).toBe(false);
      expect(running(other)).toBe(true);
      // Bare foreground invocation without `run` (OpenClaw 2026.12.3+ preserves
      // Linux argv for `openclaw gateway --port 18789`), while one-shot CLI verbs
      // such as `gateway status` stay excluded.
      const barePort = await start(["-e", script, "plain", path.join(install.stock, "openclaw.mjs"), "gateway", "--port", "18789"]);
      const statusVerb = await start(["-e", script, "plain", path.join(install.stock, "openclaw.mjs"), "gateway", "status"]);
      ours.push(statusVerb.pid);
      try {
        expect(running(install.stock)).toBe(false);
        ours.push(barePort.pid);
        expect(running(install.stock)).toBe(true);
      } finally {
        barePort.kill("SIGKILL");
        statusVerb.kill("SIGKILL");
        ours.splice(ours.indexOf(barePort.pid), 1);
        ours.splice(ours.indexOf(statusVerb.pid), 1);
      }
      const titled = await start(["-e", script, "title", path.join(install.stock, "openclaw.mjs"), "gateway", "run"]);
      ours.push(titled.pid);
      try {
        expect(fs.readFileSync(`/proc/${titled.pid}/cmdline`, "utf8")).not.toContain(install.stock);
        expect(running(install.stock)).toBe(true);
      } finally {
        titled.kill("SIGKILL");
      }
    } finally {
      foreign.kill("SIGKILL");
      lookalike.kill("SIGKILL");
    }
  });

  it("a refusal whose stock restore fails still records the refusal", () => {
    const install = makeInstall();
    const dir = tmp("pkg-file-");
    const pkgFile = makePackage({ dir });
    const env = { ALPHACLAW_OPENCLAW_PACKAGES: settingOf(pkgFile) };
    expect(apply(install, env)).toMatchObject({ status: "applied" });
    fs.rmSync(path.join(install.installDir, "node_modules", ".openclaw-stock-" + kVersion), { recursive: true });
    fs.rmSync(pkgFile.file);
    expect(apply(install, env)).toMatchObject({ status: "refused", reason: "missing" });
    expect(() => launchCheck(install, env)).toThrow(expect.objectContaining({ reason: "missing" }));
  });
});

describe("checkOpenclawPackageBeforeLaunch", () => {
  it("refuses a modified or missing shipped file but not files OpenClaw adds at runtime", () => {
    const install = makeInstall();
    const pkgFile = makePackage();
    const env = { ALPHACLAW_OPENCLAW_PACKAGES: settingOf(pkgFile) };
    apply(install, env);
    write(path.join(install.stock, "dist", "extensions", "telegram", "node_modules", "grammy", "index.js"), "x");
    write(path.join(install.stock, "dist", "extensions", "telegram", ".openclaw-install-stage-1", "a"), "y");
    expect(launchCheck(install, env)).toMatchObject({ status: "applied" });

    const target = path.join(install.stock, "dist", "index.js");
    const stat = fs.statSync(target);
    fs.writeFileSync(target, "export const build = 'stock';\n");
    fs.utimesSync(target, stat.atime, new Date(stat.mtimeMs + 5000));
    expect(() => launchCheck(install, env)).toThrow(expect.objectContaining({ reason: "tree_changed", detail: "1 file(s), first dist/index.js (modified)" }));

    fs.rmSync(target);
    expect(() => launchCheck(install, env)).toThrow(expect.objectContaining({ reason: "tree_changed", detail: "1 file(s), first dist/index.js (missing)" }));
  });

  it("is a no-op with the setting unset and refuses when the start did not apply the package", () => {
    const install = makeInstall();
    expect(launchCheck(install, {})).toBe(null);
    const pkgFile = makePackage();
    expect(() => launchCheck(install, { ALPHACLAW_OPENCLAW_PACKAGES: settingOf(pkgFile) })).toThrow(expect.objectContaining({ reason: "not_applied" }));
  });
});

describe("a launch after something edited the applied files (GST-3061)", () => {
  const kRepo = path.resolve(__dirname, "../..");
  // gateway.js reads its state dir from ALPHACLAW_ROOT_DIR at load, so each
  // launch runs in its own node process rooted at the install's root dir.
  // That process and the re-apply it spawns see only the gateways this file
  // started in /proc: a bare "openclaw-gateway" title anywhere on the machine
  // (another test file's fake gateway under a parallel run) counts as a
  // gateway running from every install.
  const ourGatewayPids = new Set();
  const procViewPreload = () => {
    const file = path.join(tmp("pkg-proc-view-"), "proc-view.js");
    write(
      file,
      [
        `const fs = require("fs"); const readdirSync = fs.readdirSync; const visible = new Set(${JSON.stringify([...ourGatewayPids])});`,
        'fs.readdirSync = (dir, ...rest) => (dir === "/proc" ? readdirSync(dir, ...rest).filter((name) => visible.has(name)) : readdirSync(dir, ...rest));',
      ].join("\n"),
    );
    return `--require ${JSON.stringify(file)}`;
  };
  const prepareLaunch = (install, env, args) => {
    const script = [
      `require(${JSON.stringify(path.join(kRepo, "lib/server/self-dependency"))}).resolveSelfDependency = () => ({ installDir: ${JSON.stringify(install.installDir)} });`,
      `const gateway = require(${JSON.stringify(path.join(kRepo, "lib/server/gateway"))});`,
      "const outcomes = [];",
      "gateway.setGatewayPrelaunchHookHandler((outcome) => outcomes.push(outcome));",
      "const done = (body) => { process.stdout.write('\\nRESULT ' + JSON.stringify({ ...body, outcomes }) + '\\n'); process.exit(0); };",
      `gateway.prepareGatewayLaunch(${JSON.stringify(args)}).then((result) => done({ result }), (error) => done({ error: { name: error.name, reason: error.reason, message: error.message } }));`,
    ].join("\n");
    const run = require("child_process").spawnSync(process.execPath, ["-e", script], {
      env: { ...process.env, ...env, ALPHACLAW_ROOT_DIR: install.rootDir, HOME: install.rootDir, ALPHACLAW_GATEWAY_PRELAUNCH_HOOK: "", NODE_OPTIONS: `${process.env.NODE_OPTIONS || ""} ${procViewPreload()}`.trim() },
      encoding: "utf8",
      timeout: 120000,
    });
    const line = String(run.stdout || "").split("\n").find((text) => text.startsWith("RESULT "));
    if (!line) throw new Error(`launch process printed no result (exit ${run.status}): ${String(run.stderr || "").slice(-2000)}`);
    return JSON.parse(line.slice("RESULT ".length));
  };
  const appliedInstall = () => {
    const install = makeInstall();
    const pkg = makePackage();
    const env = { ALPHACLAW_OPENCLAW_PACKAGES: settingOf(pkg) };
    expect(apply(install, env)).toMatchObject({ status: "applied" });
    return { install, pkg, env };
  };
  const editShipped = (install, rel = "dist/index.js") => {
    const file = path.join(install.stock, rel);
    const stat = fs.statSync(file);
    fs.appendFileSync(file, "import './abort-signal-any-shim.js';\n");
    fs.utimesSync(file, stat.atime, new Date(stat.mtimeMs + 5000));
  };
  const startGatewayFrom = (packageDir) =>
    new Promise((resolve) => {
      const child = require("child_process").spawn(process.execPath, ["-e", 'console.log("ready"); setInterval(() => {}, 1000);', path.join(packageDir, "openclaw.mjs"), "gateway", "run"], { stdio: ["ignore", "pipe", "ignore"] });
      ourGatewayPids.add(String(child.pid));
      child.stdout.once("data", () => resolve(child));
    });

  it("applies the package again from the verified file and the launch proceeds, naming the edited file", () => {
    const { install, pkg, env } = appliedInstall();
    editShipped(install);
    expect(() => launchCheck(install, env)).toThrow(expect.objectContaining({ reason: "tree_changed" }));
    const { result, error, outcomes } = prepareLaunch(install, env, { site: "managed launch" });
    expect(error).toBeUndefined();
    expect(result).toEqual({ hookRan: false, reapplyOpenclawPackageAfterStop: false });
    expect(outcomes).toEqual([
      expect.objectContaining({
        step: "openclaw_package",
        status: "ran",
        site: "managed launch",
        packageFile: path.basename(pkg.file),
        packageSha256: pkg.sha256,
        reappliedFiles: ["dist/index.js (modified)"],
        reappliedFileCount: 1,
      }),
    ]);
    expect(fs.readFileSync(path.join(install.stock, "dist", "index.js"), "utf8")).toBe("export const build = 'patched';\n");
    expect(launchCheck(install, env)).toMatchObject({ status: "applied", sha256: pkg.sha256, editedFiles: ["dist/index.js (modified)"], editedCount: 1 });
    expect(fs.existsSync(path.join(install.stock, "node_modules", "nested-dep", "package.json"))).toBe(true);
    expect(fs.readdirSync(path.join(install.installDir, "node_modules")).filter((name) => name.startsWith(".openclaw-next-"))).toEqual([]);
  });

  it("installs a pinned @openclaw/codex that waited for Doctor at the launch, with no edited-files notice", () => {
    const install = makeInstall();
    const cli = [
      'import fs from "node:fs";',
      'import { execFileSync } from "node:child_process";',
      'if (process.argv[3] === "list") console.log(JSON.stringify({ plugins: [] }));',
      'if (process.argv[3] === "install" && !fs.existsSync(process.env.OPENCLAW_STATE_DIR + "/migrated")) { console.log("Extracting the archive…"); console.error("Client credentials require backed-up migration custody; stop the app and run openclaw doctor --fix."); process.exit(1); }',
      'if (process.argv[3] === "install") { const dir = process.env.OPENCLAW_STATE_DIR + "/extensions/codex"; fs.mkdirSync(dir, { recursive: true }); execFileSync("tar", ["-xzf", process.argv[4], "-C", dir, "--strip-components=1"]); }',
    ].join("\n");
    const pkg = makePackage({ files: { "openclaw.mjs": cli } });
    const src = tmp("codex-src-");
    writeJson(path.join(src, "package", "package.json"), { name: "@openclaw/codex", version: kVersion, openclaw: { extensions: ["./dist/index.js"] } });
    write(path.join(src, "package", "dist", "index.js"), "export {};\n");
    const codexFile = path.join(tmp("codex-out-"), "openclaw-codex.tgz");
    tar.createSync({ gzip: true, file: codexFile, cwd: src, portable: true }, ["package"]);
    fs.chmodSync(codexFile, 0o600);
    const codexSha = crypto.createHash("sha256").update(fs.readFileSync(codexFile)).digest("hex");
    const env = { ALPHACLAW_OPENCLAW_PACKAGES: `${settingOf(pkg)}\n@openclaw/codex@${kVersion}:${codexFile}:${codexSha}` };
    write(path.join(install.openclawDir, "openclaw.json"), "{}\n");
    expect(apply(install, env)).toMatchObject({ status: "applied", codex: { pending: "doctor" } });
    const early = prepareLaunch(install, env, { site: "managed launch" });
    expect(early.error).toMatchObject({ reason: "codex_after_doctor" });
    expect(early.outcomes).toEqual([expect.objectContaining({ step: "openclaw_package", status: "refused", reason: "codex_after_doctor" })]);
    expect(fs.existsSync(path.join(install.openclawDir, "extensions", "codex"))).toBe(false);
    write(path.join(install.openclawDir, "migrated"), "yes\n");
    writeJson(path.join(install.managedDir, "openclaw-boot-migration.json"), { completedForVersion: kVersion });
    const { result, error, outcomes } = prepareLaunch(install, env, { site: "managed launch" });
    expect(error).toBeUndefined();
    expect(result).toEqual({ hookRan: false, reapplyOpenclawPackageAfterStop: false });
    expect(outcomes).toEqual([expect.objectContaining({ step: "openclaw_package", status: "ran", packageSha256: pkg.sha256 })]);
    expect(outcomes[0].reappliedFiles).toBeUndefined();
    expect(launchCheck(install, env)).toMatchObject({ status: "applied", codex: { installed: true } });
    expect(fs.readFileSync(path.join(install.openclawDir, "extensions", "codex", "dist", "index.js"), "utf8")).toBe("export {};\n");
  });

  it("refuses the launch when applying again fails, and leaves the stock build in place", () => {
    for (const breakFile of [(pkg) => fs.rmSync(pkg.file), (pkg) => fs.writeFileSync(pkg.file, "not the package")]) {
      const { install, pkg, env } = appliedInstall();
      editShipped(install);
      breakFile(pkg);
      const { result, error, outcomes } = prepareLaunch(install, env, { site: "managed launch" });
      expect(result).toBeUndefined();
      const reason = fs.existsSync(pkg.file) ? "sha_mismatch" : "missing";
      expect(error).toMatchObject({ name: "GatewayOpenclawPackageError", reason });
      expect(outcomes).toEqual([expect.objectContaining({ step: "openclaw_package", status: "refused", code: `openclaw_package_${reason}` })]);
      expectStockIntact(install);
      expect(() => launchCheck(install, env)).toThrow(expect.objectContaining({ reason }));
    }
  });

  it("a restart verifies the file before its stop and applies again after it; a gateway that keeps running from the tree still refuses", async () => {
    const { install, pkg, env } = appliedInstall();
    editShipped(install);
    let serving = await startGatewayFrom(install.stock);
    try {
      const beforeStop = prepareLaunch(install, env, { site: "restart", beforeStop: true });
      expect(beforeStop).toMatchObject({ result: { reapplyOpenclawPackageAfterStop: true }, outcomes: [] });
      expect(fs.readFileSync(path.join(install.stock, "dist", "index.js"), "utf8")).toContain("abort-signal-any-shim");
      const stillRunning = prepareLaunch(install, env, { site: "restart" });
      expect(stillRunning.error).toMatchObject({ name: "GatewayOpenclawPackageError", reason: "tree_changed" });
    } finally {
      serving.kill("SIGKILL");
    }
    await new Promise((resolve) => serving.once("exit", resolve));
    const afterStop = prepareLaunch(install, env, { site: "restart" });
    expect(afterStop.error).toBeUndefined();
    expect(afterStop.outcomes).toEqual([expect.objectContaining({ status: "ran", reappliedFiles: ["dist/index.js (modified)"] })]);
    expect(launchCheck(install, env)).toMatchObject({ status: "applied" });

    editShipped(install);
    fs.rmSync(pkg.file);
    serving = await startGatewayFrom(install.stock);
    try {
      const refused = prepareLaunch(install, env, { site: "restart", beforeStop: true });
      expect(refused.error).toMatchObject({ name: "GatewayOpenclawPackageError", reason: "missing" });
      expect(fs.existsSync(path.join(install.stock, override.kPackageMarkerName))).toBe(true);
    } finally {
      serving.kill("SIGKILL");
    }
  });

  it("the owner hears once a day which files were edited, from a launch or a start", () => {
    const watchdog = { recordOperationEvent: vi.fn(), onPrelaunchHook: vi.fn() };
    const notify = vi.fn(async () => ({ ok: true }));
    let now = Date.parse("2026-11-17T20:00:00Z");
    const handler = createGatewayPrelaunchHookHandler({ watchdog, notify, nowFn: () => now });
    const sha256 = "0f1e2d3c4b5a69788796a5b4c3d2e1f00f1e2d3c4b5a69788796a5b4c3d2e1f0";
    const outcome = {
      step: "openclaw_package",
      status: "ran",
      code: null,
      site: "managed launch",
      packageFile: "openclaw-2026.11.4-patched.tgz",
      packageSha256: sha256,
      reappliedFiles: ["dist/entry.js (modified)"],
      reappliedFileCount: 1,
    };
    handler({ ...outcome, reappliedFiles: undefined, reappliedFileCount: undefined });
    expect(notify).not.toHaveBeenCalled();
    handler(outcome);
    handler(outcome);
    now = Date.parse("2026-11-18T00:30:00Z");
    handler(outcome);
    expect(notify.mock.calls.map(([, opts]) => opts)).toEqual([
      { eventType: "openclaw_package", id: "openclaw-package-edited-0f1e2d3c4b5a-2026-11-17" },
      { eventType: "openclaw_package", id: "openclaw-package-edited-0f1e2d3c4b5a-2026-11-17" },
      { eventType: "openclaw_package", id: "openclaw-package-edited-0f1e2d3c4b5a-2026-11-18" },
    ]);
    const [message] = notify.mock.calls[0];
    expect(message).toContain("Something edited the pinned OpenClaw files");
    expect(message).toContain("Changed: dist/entry.js (modified)");
    expect(message).toContain("Package: openclaw-2026.11.4-patched.tgz (0f1e2d3c4b5a…)");
    expect(watchdog.recordOperationEvent).toHaveBeenCalledWith(expect.objectContaining({ kind: "openclaw_package", status: "ran", details: expect.objectContaining({ reappliedFiles: ["dist/entry.js (modified)"] }) }));

    const many = override.describeEditedPackageNotice({ files: Array.from({ length: 20 }, (_, i) => `dist/f${i}.js (modified)`), fileCount: 31, sha256, atMs: now });
    expect(many.message).toContain("dist/f4.js (modified), and 26 more");
    const fromStart = override.describeOpenclawPackageNotices({ status: "applied", at: "2026-11-17T21:00:00.000Z", file: "openclaw-2026.11.4-patched.tgz", sha256, editedFiles: ["dist/entry.js (modified)"], editedCount: 1 });
    expect(fromStart).toEqual([{ message: notify.mock.calls[0][0], id: "openclaw-package-edited-0f1e2d3c4b5a-2026-11-17" }]);
    expect(override.describeOpenclawPackageNotices({ status: "applied", at: "2026-11-17T21:00:00.000Z", sha256 })).toEqual([]);
    const withRollback = override.describeOpenclawPackageNotices({
      status: "applied",
      at: "2026-11-17T21:00:00.000Z",
      sha256,
      editedFiles: ["dist/entry.js (modified)"],
      codexRollback: { ok: false, spec: "@openclaw/codex@2026.11.4", detail: "npm unreachable" },
    });
    expect(withRollback.map((notice) => notice.id)).toEqual(["openclaw-package-edited-0f1e2d3c4b5a-2026-11-17", "openclaw-package-codex-rollback-@openclaw/codex@2026.11.4"]);
  });

  it("a second launch while a re-apply runs waits for it instead of starting another", async () => {
    const install = makeInstall();
    writeJson(path.join(install.managedDir, "openclaw-package.json"), { status: "refused", reason: "missing", detail: "p.tgz" });
    let release;
    const runReapply = vi.fn(() => new Promise((resolve) => {
      release = resolve;
    }));
    const gatewayRunning = vi.fn(() => false);
    const refusal = Object.assign(new override.OpenclawPackageRefusal("tree_changed", "1 file(s)"), { files: ["dist/index.js (modified)"], fileCount: 1 });
    const args = { installDir: install.installDir, managedDir: install.managedDir, openclawDir: install.openclawDir, refusal, env: {}, runReapply, gatewayRunning, logger: { warn: () => {} } };
    const first = override.reapplyOpenclawPackageForLaunch(args);
    const second = override.reapplyOpenclawPackageForLaunch(args);
    await new Promise((resolve) => setImmediate(resolve));
    expect(runReapply).toHaveBeenCalledTimes(1);
    expect(gatewayRunning).toHaveBeenCalledTimes(1);
    release({ ok: true });
    for (const settled of await Promise.allSettled([first, second])) {
      expect(settled.reason).toMatchObject({ reason: "missing", detail: "p.tgz" });
    }
    runReapply.mockResolvedValueOnce({ ok: false, detail: "timed out after 600 s" });
    await expect(override.reapplyOpenclawPackageForLaunch(args)).rejects.toMatchObject({ reason: "reapply_failed", detail: "timed out after 600 s" });
    expect(runReapply).toHaveBeenCalledTimes(2);

    const preAborted = new AbortController();
    preAborted.abort("lease_expired");
    await expect(
      override.reapplyOpenclawPackageForLaunch({ ...args, signal: preAborted.signal }),
    ).rejects.toMatchObject({ reason: "aborted" });
    expect(runReapply).toHaveBeenCalledTimes(2);

    const midController = new AbortController();
    let releaseMidChild;
    let observedChildSignal = null;
    runReapply.mockImplementationOnce(({ signal }) => {
      observedChildSignal = signal;
      return new Promise((resolve) => {
        releaseMidChild = resolve;
      });
    });
    let soleWaiterSettled = false;
    const soleWaiter = override
      .reapplyOpenclawPackageForLaunch({ ...args, signal: midController.signal })
      .catch((err) => {
        soleWaiterSettled = true;
        throw err;
      });
    await new Promise((resolve) => setImmediate(resolve));
    expect(observedChildSignal).toBeInstanceOf(AbortSignal);
    midController.abort("lease_expired");
    expect(observedChildSignal.aborted).toBe(true);
    await new Promise((resolve) => setImmediate(resolve));
    // Sole waiter must wait for the killed child to exit before rejecting and
    // freeing the reapplyInFlight slot.
    expect(soleWaiterSettled).toBe(false);
    releaseMidChild({ ok: false, detail: "aborted", aborted: true });
    await expect(soleWaiter).rejects.toMatchObject({ reason: "aborted" });
    expect(runReapply).toHaveBeenCalledTimes(3);

    // Concurrent waiters: when caller A aborts while live caller B is waiting
    // on the same in-flight apply, A unblocks immediately without aborting the
    // shared child or failing B.
    const firstCtrl = new AbortController();
    const secondCtrl = new AbortController();
    let sharedSignal = null;
    let releaseShared;
    runReapply.mockImplementationOnce(({ signal }) => {
      sharedSignal = signal;
      return new Promise((resolve) => {
        releaseShared = resolve;
      });
    });
    const firstWaiter = override.reapplyOpenclawPackageForLaunch({ ...args, signal: firstCtrl.signal });
    const secondWaiter = override.reapplyOpenclawPackageForLaunch({ ...args, signal: secondCtrl.signal });
    await new Promise((resolve) => setImmediate(resolve));
    expect(runReapply).toHaveBeenCalledTimes(4);
    firstCtrl.abort("lease_expired");
    await expect(firstWaiter).rejects.toMatchObject({ reason: "aborted" });
    expect(sharedSignal.aborted).toBe(false);
    releaseShared({ ok: true });
    await expect(secondWaiter).rejects.toMatchObject({ reason: "missing", detail: "p.tgz" });

    // Rejecting runReapply during sole-waiter abort (and while a follow-up waiter
    // observes the aborting slot) must emit zero unhandledRejection and report aborted.
    const unhandled = [];
    const onUnhandled = (reason) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      const rejectCtrl = new AbortController();
      const lateCtrl = new AbortController();
      let rejectRun;
      runReapply.mockImplementationOnce(() => new Promise((_resolve, reject) => {
        rejectRun = reject;
      }));
      const sole = override.reapplyOpenclawPackageForLaunch({ ...args, signal: rejectCtrl.signal });
      await new Promise((resolve) => setImmediate(resolve));
      rejectCtrl.abort("lease_expired");
      const late = override.reapplyOpenclawPackageForLaunch({ ...args, signal: lateCtrl.signal });
      lateCtrl.abort("lease_expired");
      rejectRun(new Error("reapply child boom"));
      await expect(sole).rejects.toMatchObject({ reason: "aborted" });
      await expect(late).rejects.toMatchObject({ reason: "aborted" });
      await new Promise((resolve) => setImmediate(resolve));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("defaultRunReapply kills the process group on abort and waits for child exit and group drain before resolving", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const { EventEmitter } = require("node:events");
      const preAborted = new AbortController();
      preAborted.abort("lease_expired");
      const unusedSpawn = vi.fn();
      const fakeRoot = path.join(os.tmpdir(), "reapply-abort-test");
      await expect(
        override.defaultRunReapply({
          installDir: path.join(fakeRoot, "i"),
          managedDir: path.join(fakeRoot, "m"),
          openclawDir: path.join(fakeRoot, "o"),
          signal: preAborted.signal,
          spawnImpl: unusedSpawn,
        }),
      ).resolves.toEqual({ ok: false, detail: "aborted", aborted: true });
      expect(unusedSpawn).not.toHaveBeenCalled();

      const child = Object.assign(new EventEmitter(), { pid: 7331 });
      const killCalls = [];
      const killProcess = vi.fn((pid, sig) => killCalls.push([pid, sig]));
      let groupAlive = true;
      const controller = new AbortController();
      const removeListenerSpy = vi.spyOn(controller.signal, "removeEventListener");

      let settled = false;
      const pending = override
        .defaultRunReapply({
          installDir: path.join(fakeRoot, "i"),
          managedDir: path.join(fakeRoot, "m"),
          openclawDir: path.join(fakeRoot, "o"),
          signal: controller.signal,
          spawnImpl: vi.fn(() => child),
          killProcess,
          processGroupAlive: () => groupAlive,
          groupPollMs: 5,
        })
        .then((res) => {
          settled = true;
          return res;
        });

      controller.abort("lease_expired");
      expect(killCalls).toEqual([
        [-7331, "SIGKILL"],
        [7331, "SIGKILL"],
      ]);
      await vi.advanceTimersByTimeAsync(20);
      expect(settled).toBe(false);

      child.emit("exit", null, "SIGKILL");
      await vi.advanceTimersByTimeAsync(15);
      expect(settled).toBe(false);

      groupAlive = false;
      await vi.advanceTimersByTimeAsync(10);
      await expect(pending).resolves.toEqual({ ok: false, detail: "aborted", aborted: true });
      expect(removeListenerSpy).toHaveBeenCalledWith("abort", expect.any(Function));
    } finally {
      vi.useRealTimers();
    }
  });

  it("a refused package check asks the server to re-arm the file watch; a passing one does not", () => {
    const watchdog = { recordOperationEvent: vi.fn(), onPrelaunchHook: vi.fn() };
    const onOpenclawPackageRefused = vi.fn();
    const handler = createGatewayPrelaunchHookHandler({ watchdog, notify: vi.fn(async () => ({ ok: true })), onOpenclawPackageRefused });
    handler({ step: "openclaw_package", status: "ran", site: "restart" });
    handler({ status: "refused", code: "not_root_owned", site: "restart" });
    expect(onOpenclawPackageRefused).not.toHaveBeenCalled();
    handler({ step: "openclaw_package", status: "refused", code: "openclaw_package_missing", reason: "missing", site: "restart" });
    expect(onOpenclawPackageRefused).toHaveBeenCalledWith(expect.objectContaining({ reason: "missing" }));
  });
});

describe("watchForPackageRestore", () => {
  it("after a file refusal, runs onRestorable once when the file at the path verifies again", () => {
    const install = makeInstall();
    const pkgFile = makePackage();
    const target = path.join(install.rootDir, "openclaw-packages", "patched.tgz");
    const env = { ALPHACLAW_OPENCLAW_PACKAGES: settingOf({ file: target, sha256: pkgFile.sha256 }) };
    expect(apply(install, env)).toMatchObject({ status: "refused", reason: "missing" });
    let tick = null;
    const onRestorable = vi.fn();
    override.watchForPackageRestore({
      managedDir: install.managedDir,
      openclawDir: install.openclawDir,
      env,
      onRestorable,
      setIntervalFn: (fn) => {
        tick = fn;
        return { unref: () => {} };
      },
      clearIntervalFn: () => {},
      logger: { log: () => {} },
    });
    tick();
    expect(onRestorable).not.toHaveBeenCalled();
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, "not the package");
    tick();
    expect(onRestorable).not.toHaveBeenCalled();
    fs.copyFileSync(pkgFile.file, target);
    fs.chmodSync(target, 0o600);
    tick();
    tick();
    expect(onRestorable).toHaveBeenCalledTimes(1);
    expect(onRestorable).toHaveBeenCalledWith({ version: kVersion, file: "patched.tgz", sha256: pkgFile.sha256 });
  });

  it("does nothing for refusals a file cannot clear", () => {
    const install = makeInstall();
    const pkgFile = makePackage({ pkg: packageJson({ openclaw: { schemaVersions: { state: 1, agent: 1 } } }) });
    const env = { ALPHACLAW_OPENCLAW_PACKAGES: settingOf(pkgFile) };
    apply(install, env);
    const setIntervalFn = vi.fn();
    override.watchForPackageRestore({ managedDir: install.managedDir, openclawDir: install.openclawDir, env, setIntervalFn });
    expect(setIntervalFn).not.toHaveBeenCalled();
  });
});

describe("checkOpenclawPackageSetting (alphaclaw openclaw-package check)", () => {
  it("verifies without touching the tree, and names the checks a not-yet-installed version cannot run", () => {
    const install = makeInstall();
    const pkgFile = makePackage();
    const env = { ALPHACLAW_OPENCLAW_PACKAGES: settingOf(pkgFile) };
    expect(override.checkOpenclawPackageSetting({ installDir: install.installDir, openclawDir: install.openclawDir, env })).toMatchObject({
      ok: true,
      version: kVersion,
      notChecked: [],
    });
    expectStockIntact(install);
    const next = makePackage({ pkg: packageJson({ version: "2026.11.5", openclaw: { schemaVersions: { state: 36, agent: 38 } } }) });
    const nextEnv = { ALPHACLAW_OPENCLAW_PACKAGES: settingOf(pkgFile, { ...next, version: "2026.11.5" }) };
    expect(override.checkOpenclawPackageSetting({ installDir: install.installDir, openclawDir: install.openclawDir, env: nextEnv, pin: "2026.11.5" })).toMatchObject({
      ok: true,
      version: "2026.11.5",
      notChecked: ["dependencies", "schemas"],
    });
    expect(override.checkOpenclawPackageSetting({ installDir: install.installDir, openclawDir: install.openclawDir, env, pin: "2026.11.6" })).toMatchObject({
      ok: false,
      reason: "no_entry_for_pin",
    });
    expect(override.checkOpenclawPackageSetting({ installDir: install.installDir, openclawDir: install.openclawDir, env: {} })).toMatchObject({ ok: true, set: false });
    expect(override.checkOpenclawPackageSetting({ installDir: install.installDir, openclawDir: install.openclawDir, env, pin: "latest" })).toMatchObject({ ok: false, usage: true });
  });

  it("fails a Codex package that OpenClaw would refuse to install for lacking built JavaScript", () => {
    const install = makeInstall();
    const core = makePackage();
    const codexOf = (openclaw, entryFile) => {
      const src = tmp("codex-src-");
      writeJson(path.join(src, "package", "package.json"), { name: "@openclaw/codex", version: kVersion, openclaw });
      write(path.join(src, "package", entryFile), "export {};\n");
      const file = path.join(tmp("codex-out-"), "openclaw-codex.tgz");
      tar.createSync({ gzip: true, file, cwd: src, portable: true }, ["package"]);
      fs.chmodSync(file, 0o600);
      const sha = crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
      return { ALPHACLAW_OPENCLAW_PACKAGES: `${settingOf(core)}\n@openclaw/codex@${kVersion}:${file}:${sha}` };
    };
    const check = (env) => override.checkOpenclawPackageSetting({ installDir: install.installDir, openclawDir: install.openclawDir, env });
    expect(check(codexOf({ extensions: ["./index.ts"] }, "index.ts"))).toMatchObject({ ok: false, reason: "plugin_not_built", detail: "./index.ts: expected ./dist/index.js, ./dist/index.mjs, ./dist/index.cjs" });
    expect(check(codexOf({ extensions: ["./src/index.ts"] }, "dist/index.mjs"))).toMatchObject({ ok: true, plugin: { name: "@openclaw/codex" } });
    expect(check(codexOf({ extensions: ["./index.ts"], runtimeExtensions: ["./dist/index.js"] }, "dist/index.js"))).toMatchObject({ ok: true, plugin: { name: "@openclaw/codex" } });
    expectStockIntact(install);
  });

  it("readVerifiedPackage streams to destPath with 0600 permissions and unlinks destPath on sha_mismatch", () => {
    const install = makeInstall();
    const pkg = makePackage({ files: { "dist/payload.txt": "x".repeat(200 * 1024) } });
    const destOk = path.join(tmp("stream-dest-"), "verified.tgz");
    const ok = override.readVerifiedPackage({
      entry: { file: pkg.file, sha256: pkg.sha256 },
      openclawDir: install.openclawDir,
      destPath: destOk,
    });
    expect(ok).toEqual({ size: fs.statSync(pkg.file).size, sha256: pkg.sha256 });
    expect(fs.statSync(destOk).mode & 0o777).toBe(0o600);
    expect(fs.readFileSync(destOk).equals(fs.readFileSync(pkg.file))).toBe(true);

    const destBad = path.join(tmp("stream-dest-bad-"), "bad.tgz");
    expect(() =>
      override.readVerifiedPackage({
        entry: { file: pkg.file, sha256: "f".repeat(64) },
        openclawDir: install.openclawDir,
        destPath: destBad,
      }),
    ).toThrow(/expected .* file /i);
    expect(fs.existsSync(destBad)).toBe(false);
  });
});

describe("the launch, watchdog and notification paths", () => {
  const packageOutcome = (overrides = {}) => ({
    step: "openclaw_package",
    status: "refused",
    code: "openclaw_package_sha_mismatch",
    reason: "sha_mismatch",
    hookPath: null,
    message: "the package file's sha256 is not the one in the setting (expected 0f1e2d3c4b5a…, file 0123456789ab…)",
    site: "managed launch",
    packageFile: "openclaw-2026.11.4-patched.tgz",
    packageSha256: "0f1e2d3c4b5a69788796a5b4c3d2e1f00f1e2d3c4b5a69788796a5b4c3d2e1f0",
    durationMs: 4,
    exitCode: null,
    signal: null,
    ...overrides,
  });

  const makeWatchdog = () => {
    const insertWatchdogEvent = vi.fn();
    const watchdog = createWatchdog({
      clawCmd: vi.fn(async () => ({ ok: true })),
      launchGatewayProcess: vi.fn(async () => null),
      insertWatchdogEvent,
      notifier: { notify: vi.fn(async () => ({ ok: true })) },
      readEnvFile: vi.fn(() => ""),
      writeEnvFile: vi.fn(),
      reloadEnv: vi.fn(),
      resolveSetupUrl: () => "http://localhost",
      resolveGatewayHealthUrl: () => "http://gateway/health",
      resolveGatewayReadyzUrl: () => "",
      sleepImpl: () => Promise.resolve(),
      supervisorModeActive: () => false,
    });
    return { watchdog, insertWatchdogEvent };
  };

  it("the watchdog narrates a refusal as openclaw_package_refused and a later passing check clears it", () => {
    const { watchdog, insertWatchdogEvent } = makeWatchdog();
    watchdog.onPrelaunchHook(packageOutcome());
    const status = watchdog.getStatus();
    expect(status.degradedReason).toBe("openclaw_package_refused");
    expect(status.prelaunchHook).toMatchObject({ step: "openclaw_package", status: "refused", packageFile: "openclaw-2026.11.4-patched.tgz", code: "openclaw_package_sha_mismatch" });
    const rows = insertWatchdogEvent.mock.calls.map(([row]) => row).filter((row) => row.eventType === "health_check" && row.status === "failed");
    expect(rows).toHaveLength(1);
    expect(rows[0].source).toBe("openclaw_package");
    watchdog.onPrelaunchHook(packageOutcome({ status: "ran", code: null, message: null }));
    expect(watchdog.getStatus()).toMatchObject({ degradedReason: null, prelaunchHook: null });
  });

  it("the handler sends one important notice per reason, sha and day, naming the two ways out", () => {
    const watchdog = { recordOperationEvent: vi.fn(), onPrelaunchHook: vi.fn() };
    const notify = vi.fn(async () => ({ ok: true }));
    const handler = createGatewayPrelaunchHookHandler({ watchdog, notify, nowFn: () => Date.parse("2026-11-17T20:00:00Z") });
    handler(packageOutcome());
    handler(packageOutcome({ status: "ran", code: null, message: null }));
    expect(watchdog.recordOperationEvent).toHaveBeenCalledWith(expect.objectContaining({ kind: "openclaw_package", status: "refused" }));
    expect(notify).toHaveBeenCalledTimes(1);
    const [message, opts] = notify.mock.calls[0];
    expect(opts).toEqual({ eventType: "openclaw_package", id: "openclaw-package-sha_mismatch-0f1e2d3c4b5a-2026-11-17" });
    expect(message).toContain("Gateway not started: the pinned OpenClaw package was refused");
    expect(message).toContain("Package: openclaw-2026.11.4-patched.tgz (0f1e2d3c4b5a…)");
    expect(message).toContain("remove ALPHACLAW_OPENCLAW_PACKAGES");
    expect(watchdog.onPrelaunchHook).toHaveBeenCalledTimes(2);
  });

  it("a restart the package check refuses before the stop says nothing was stopped", () => {
    const { classifyRestartFailure } = require("../../lib/server/restart-failure-copy");
    const { GatewayOpenclawPackageError } = require("../../lib/server/gateway");
    const failure = classifyRestartFailure(new GatewayOpenclawPackageError("refused", { reason: "missing" }));
    expect(failure.code).toBe("openclaw_package_refused");
    expect(failure.error).toContain("nothing was stopped");
    expect(classifyRestartFailure({ code: "stop_refused" }).code).toBe("stop_refused");
  });

  it("with the setting unset, requestGatewayLaunch aborts while a pinned package is still in place", async () => {
    const gateway = require("../../lib/server/gateway");
    const selfDependency = require("../../lib/server/self-dependency");
    const original = process.env.ALPHACLAW_OPENCLAW_PACKAGES;
    delete process.env.ALPHACLAW_OPENCLAW_PACKAGES;
    const install = makeInstall();
    expect(apply(install, { ALPHACLAW_OPENCLAW_PACKAGES: settingOf(makePackage()) })).toMatchObject({ status: "applied" });
    vi.spyOn(selfDependency, "resolveSelfDependency").mockReturnValue({ installDir: install.installDir });
    const spawn = vi.spyOn(require("child_process"), "spawn").mockImplementation(() => {
      throw new Error("spawned");
    });
    const outcomes = [];
    gateway.setGatewayPrelaunchHookHandler((outcome) => outcomes.push(outcome));
    try {
      const result = await gateway.requestGatewayLaunch({ site: "managed launch", reconcileIncumbent: false });
      expect(result).toMatchObject({ outcome: "launch_aborted", detail: "openclaw_package" });
      expect(outcomes).toEqual([expect.objectContaining({ step: "openclaw_package", status: "refused", code: "openclaw_package_restore_failed" })]);
      expect(spawn).not.toHaveBeenCalled();
    } finally {
      gateway.setGatewayPrelaunchHookHandler(null);
      if (original != null) process.env.ALPHACLAW_OPENCLAW_PACKAGES = original;
    }
  });

  it("with the setting unset and no package marker, requestGatewayLaunch still aborts while pre_upgrade_config_failed hold is active", async () => {
    const gateway = require("../../lib/server/gateway");
    const constants = require("../../lib/server/constants");
    const selfDependency = require("../../lib/server/self-dependency");
    const original = process.env.ALPHACLAW_OPENCLAW_PACKAGES;
    delete process.env.ALPHACLAW_OPENCLAW_PACKAGES;
    const install = makeInstall();
    const managedDir = path.join(constants.OPENCLAW_DIR, ".alphaclaw");
    const verdictFile = path.join(managedDir, "openclaw-package.json");
    const hadVerdict = fs.existsSync(verdictFile);
    const priorVerdict = hadVerdict ? fs.readFileSync(verdictFile, "utf8") : null;
    fs.mkdirSync(managedDir, { recursive: true });
    writeJson(verdictFile, {
      at: new Date().toISOString(),
      status: "refused",
      reason: "pre_upgrade_config_failed",
      detail: "rollback snapshot failed",
    });
    vi.spyOn(selfDependency, "resolveSelfDependency").mockReturnValue({ installDir: install.installDir });
    const spawn = vi.spyOn(require("child_process"), "spawn").mockImplementation(() => {
      throw new Error("spawned");
    });
    const outcomes = [];
    gateway.setGatewayPrelaunchHookHandler((outcome) => outcomes.push(outcome));
    try {
      const result = await gateway.requestGatewayLaunch({ site: "managed launch", reconcileIncumbent: false });
      expect(result).toMatchObject({ outcome: "launch_aborted", detail: "openclaw_package" });
      expect(outcomes).toEqual([
        expect.objectContaining({
          step: "openclaw_package",
          status: "refused",
          code: "openclaw_package_pre_upgrade_config_failed",
          reason: "pre_upgrade_config_failed",
        }),
      ]);
      expect(spawn).not.toHaveBeenCalled();
    } finally {
      gateway.setGatewayPrelaunchHookHandler(null);
      if (hadVerdict) fs.writeFileSync(verdictFile, priorVerdict);
      else fs.rmSync(verdictFile, { force: true });
      if (original != null) process.env.ALPHACLAW_OPENCLAW_PACKAGES = original;
    }
  });

  it("requestGatewayLaunch aborts a launch the package check refuses, before anything is spawned", async () => {
    const gateway = require("../../lib/server/gateway");
    const original = process.env.ALPHACLAW_OPENCLAW_PACKAGES;
    process.env.ALPHACLAW_OPENCLAW_PACKAGES = `${kVersion}:/data/openclaw-packages/p.tgz:${"a".repeat(64)}`;
    const spawn = vi.spyOn(require("child_process"), "spawn");
    vi.spyOn(override, "checkOpenclawPackageBeforeLaunch").mockImplementation(() => {
      throw new override.OpenclawPackageRefusal("missing", "p.tgz");
    });
    const outcomes = [];
    gateway.setGatewayPrelaunchHookHandler((outcome) => outcomes.push(outcome));
    try {
      const result = await gateway.requestGatewayLaunch({ site: "managed launch", reconcileIncumbent: false });
      expect(result).toMatchObject({ outcome: "launch_aborted", detail: "openclaw_package" });
      expect(outcomes).toEqual([expect.objectContaining({ step: "openclaw_package", status: "refused", code: "openclaw_package_missing", reason: "missing", site: "managed launch" })]);
      expect(gateway.getLastGatewayPrelaunchHookOutcome()).toMatchObject({ step: "openclaw_package", status: "refused" });
      expect(spawn).not.toHaveBeenCalled();
    } finally {
      gateway.setGatewayPrelaunchHookHandler(null);
      if (original == null) delete process.env.ALPHACLAW_OPENCLAW_PACKAGES;
      else process.env.ALPHACLAW_OPENCLAW_PACKAGES = original;
    }
  });
});

describe("streaming tar worker (openclaw-package-tar-worker.js)", () => {
  const kTarWorkerPath = path.resolve(__dirname, "../../lib/server/openclaw-package-tar-worker.js");
  const runWorker = (payload) => {
    const res = require("child_process").spawnSync(process.execPath, [kTarWorkerPath], {
      input: JSON.stringify(payload),
      encoding: "utf8",
      env: { PATH: process.env.PATH || "", HOME: os.tmpdir(), TMPDIR: os.tmpdir() },
    });
    expect(res.status).toBe(0);
    return JSON.parse(res.stdout);
  };

  it("streams multi-chunk incompressible archives (>128 KiB) without corrupting bytes", () => {
    const install = makeInstall();
    const payload = crypto.randomBytes(192 * 1024);
    const pkgFile = makePackage({ files: { "dist/incompressible.bin": payload } });
    const verdict = apply(install, { ALPHACLAW_OPENCLAW_PACKAGES: settingOf(pkgFile) });
    expect(verdict).toMatchObject({ status: "applied", sha256: pkgFile.sha256 });
    const extracted = fs.readFileSync(path.join(install.stock, "dist", "incompressible.bin"));
    expect(Buffer.compare(extracted, payload)).toBe(0);
  });

  it("enforces fail-closed worker validation for missing args, unsafe archives, and plugin-manifest filtering", () => {
    expect(runWorker({})).toMatchObject({ ok: false, reason: "unpack_failed" });

    const unsafePkg = makePackage({ symlink: true });
    const unsafeOut = path.join(tmp("worker-unsafe-"), "out");
    expect(runWorker({ archivePath: unsafePkg.file, cwd: unsafeOut })).toMatchObject({
      ok: false,
      reason: "unsafe_archive",
    });
    expect(fs.existsSync(unsafeOut)).toBe(false);

    const validPkg = makePackage({ files: { "dist/extra.js": "export const ok = 1;\n" } });
    const manifestOut = path.join(tmp("worker-manifest-"), "out");
    const result = runWorker({ archivePath: validPkg.file, cwd: manifestOut, filterMode: "plugin-manifest" });
    expect(result.ok).toBe(true);
    expect(result.shipped).toEqual(expect.arrayContaining(["package.json", "dist/extra.js"]));
    expect(fs.existsSync(path.join(manifestOut, "package.json"))).toBe(true);
    expect(fs.existsSync(path.join(manifestOut, "dist", "extra.js"))).toBe(false);
  });
});
