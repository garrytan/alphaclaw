const { execFileSync } = require("node:child_process");
const fs = require("fs");
const os = require("node:os");
const path = require("node:path");

const {
  looksLikeGitDependency,
  resolveSelfDependency,
} = require("../../lib/server/self-dependency");

describe("server/self-dependency", () => {
  describe("looksLikeGitDependency", () => {
    it("flags git URL specs", () => {
      for (const spec of [
        "git+https://github.com/garrytan/alphaclaw.git#main",
        "github:garrytan/alphaclaw#main",
        "git+ssh://git@github.com/garrytan/alphaclaw.git",
        "https://github.com/garrytan/alphaclaw",
        "git://example.com/alphaclaw.git",
      ]) {
        expect(looksLikeGitDependency(spec)).toBe(true);
      }
    });

    it("does not flag npm version specs", () => {
      for (const spec of ["0.9.18", "^0.9.0", "latest", "~1.2.3", ""]) {
        expect(looksLikeGitDependency(spec)).toBe(false);
      }
    });
  });

  describe("resolveSelfDependency", () => {
    const makeFs = (pkgByPath) => ({
      ...fs,
      existsSync: (p) => Object.prototype.hasOwnProperty.call(pkgByPath, p),
      readFileSync: (p) => {
        if (!pkgByPath[p]) throw new Error(`no such file: ${p}`);
        return JSON.stringify(pkgByPath[p]);
      },
    });

    it("resolves a git-pinned consumer dependency under the alphaclaw alias", () => {
      const fsImpl = makeFs({
        "/app/package.json": {
          dependencies: {
            alphaclaw: "git+https://github.com/garrytan/alphaclaw.git#main",
          },
        },
      });
      const result = resolveSelfDependency({
        fsImpl,
        startDir: "/app/node_modules/alphaclaw/lib/server",
      });
      expect(result).toEqual({
        installDir: "/app",
        key: "alphaclaw",
        spec: "git+https://github.com/garrytan/alphaclaw.git#main",
        isGit: true,
      });
    });

    it("resolves a legacy npm-pinned @chrysb/alphaclaw dependency", () => {
      const fsImpl = makeFs({
        "/app/package.json": {
          dependencies: { "@chrysb/alphaclaw": "0.9.18" },
        },
      });
      const result = resolveSelfDependency({
        fsImpl,
        startDir: "/app/node_modules/@chrysb/alphaclaw/lib/server",
      });
      expect(result.key).toBe("@chrysb/alphaclaw");
      expect(result.spec).toBe("0.9.18");
      expect(result.isGit).toBe(false);
      expect(result.installDir).toBe("/app");
    });

    it("returns no dependency when none is declared", () => {
      const fsImpl = makeFs({
        "/app/package.json": { dependencies: { express: "^4.0.0" } },
      });
      const result = resolveSelfDependency({
        fsImpl,
        startDir: "/app/node_modules/alphaclaw/lib/server",
      });
      expect(result.key).toBeNull();
      expect(result.spec).toBeNull();
      expect(result.isGit).toBe(false);
    });

    it("skips FIFO and oversized ancestor package.json files without blocking", () => {
      const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "alphaclaw-self-dep-"));
      try {
        // Real parent manifest declares alphaclaw above a poisoned child directory.
        fs.writeFileSync(
          path.join(tmpRoot, "package.json"),
          JSON.stringify({ dependencies: { alphaclaw: "0.10.369" } }),
        );
        const oversizedDir = path.join(tmpRoot, "oversized");
        const fifoDir = path.join(oversizedDir, "fifo-child");
        const startDir = path.join(fifoDir, "node_modules", "alphaclaw", "lib", "server");
        fs.mkdirSync(startDir, { recursive: true });
        fs.writeFileSync(path.join(oversizedDir, "package.json"), " ".repeat(300 * 1024));
        if (process.platform !== "win32") {
          execFileSync("mkfifo", [path.join(fifoDir, "package.json")]);
        }

        const result = resolveSelfDependency({ startDir });
        expect(result).toEqual({
          installDir: tmpRoot,
          key: "alphaclaw",
          spec: "0.10.369",
          isGit: false,
        });
      } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
      }
    });
  });
});
