const fs = require("fs");
const os = require("node:os");
const path = require("node:path");

const {
  looksLikeGitDependency,
  resolveSelfDependency,
  resolveSelfUpdatePackage,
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

  describe("resolveSelfUpdatePackage", () => {
    it("updates the published package under its own name or an alias", () => {
      expect(resolveSelfUpdatePackage({ key: "@chrysb/alphaclaw", spec: "0.9.18" })).toEqual({
        key: "@chrysb/alphaclaw",
        spec: "latest",
      });
      for (const spec of ["npm:@chrysb/alphaclaw", "npm:@chrysb/alphaclaw@^0.9.0"]) {
        expect(resolveSelfUpdatePackage({ key: "alphaclaw", spec })).toEqual({
          key: "alphaclaw",
          spec: "npm:@chrysb/alphaclaw@latest",
        });
      }
    });

    it("never names the unrelated npm package called alphaclaw", () => {
      for (const selfDep of [
        undefined,
        { key: null, spec: null },
        { key: "alphaclaw", spec: "0.7.2" },
        { key: "alphaclaw", spec: "latest" },
        { key: "alphaclaw", spec: "file:../alphaclaw.tgz" },
        { key: "alphaclaw", spec: "npm:@chrysb/alphaclaw-other@1.0.0" },
      ]) {
        expect(resolveSelfUpdatePackage(selfDep)).toBeNull();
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

    it("follows a symlinked consumer package.json by default", () => {
      const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "alphaclaw-self-dep-"));
      try {
        const realManifest = path.join(tmpRoot, "real-package.json");
        fs.writeFileSync(
          realManifest,
          JSON.stringify({
            dependencies: {
              alphaclaw: "git+https://github.com/garrytan/alphaclaw.git#main",
            },
          }),
        );
        const appDir = path.join(tmpRoot, "app");
        const startDir = path.join(appDir, "node_modules", "alphaclaw", "lib", "server");
        fs.mkdirSync(startDir, { recursive: true });
        fs.symlinkSync(realManifest, path.join(appDir, "package.json"));

        const result = resolveSelfDependency({ startDir });
        expect(result).toEqual({
          installDir: appDir,
          key: "alphaclaw",
          spec: "git+https://github.com/garrytan/alphaclaw.git#main",
          isGit: true,
        });
      } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
      }
    });

    it("uses an optional readFile override when supplied", () => {
      const seen = [];
      const fsImpl = makeFs({
        "/app/package.json": { dependencies: { alphaclaw: "0.10.369" } },
      });
      const result = resolveSelfDependency({
        fsImpl,
        startDir: "/app/node_modules/alphaclaw/lib/server",
        readFile: (pkgPath) => {
          seen.push(pkgPath);
          return JSON.stringify({ dependencies: { alphaclaw: "0.10.369" } });
        },
      });
      expect(seen).toEqual(["/app/package.json"]);
      expect(result).toEqual({
        installDir: "/app",
        key: "alphaclaw",
        spec: "0.10.369",
        isGit: false,
      });
    });
  });
});
