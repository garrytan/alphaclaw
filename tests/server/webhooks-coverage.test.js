const nodeFs = require("fs");
const os = require("os");
const path = require("path");

const {
  createWebhook,
  deleteWebhook,
  ensureWebhookMappingIds,
  getWebhookDetail,
  listWebhooks,
  updateWebhookDestination,
  validateWebhookName,
  getTransformRelativePath,
} = require("../../lib/server/webhooks");

const openclawDir = "/tmp/openclaw-webhooks-unit";
const configPath = path.join(openclawDir, "openclaw.json");
const constants = { OPENCLAW_DIR: openclawDir };

const createMemoryFs = (initialFiles = {}, { rmWorks = true } = {}) => {
  const files = new Map(
    Object.entries(initialFiles).map(([filePath, contents]) => [
      filePath,
      String(contents),
    ]),
  );

  return {
    files,
    existsSync: (filePath) => files.has(filePath),
    readFileSync: (filePath) => {
      if (!files.has(filePath)) throw new Error(`File not found: ${filePath}`);
      return files.get(filePath);
    },
    writeFileSync: (filePath, contents) => {
      files.set(filePath, String(contents));
    },
    mkdirSync: () => {},
    rmSync: (dirPath) => {
      if (!rmWorks) return;
      for (const filePath of [...files.keys()]) {
        if (filePath === dirPath || filePath.startsWith(`${dirPath}/`)) {
          files.delete(filePath);
        }
      }
    },
    statSync: (filePath) => {
      if (!files.has(filePath)) throw new Error(`File not found: ${filePath}`);
      return {
        birthtime: { toISOString: () => "2026-03-08T00:00:00.000Z" },
        ctime: { toISOString: () => "2026-03-08T00:00:00.000Z" },
      };
    },
  };
};

const createConfigFs = (config = { agents: { list: [{ id: "main", default: true }] } }) =>
  createMemoryFs({ [configPath]: JSON.stringify(config) });

const readStoredConfig = (fs) => JSON.parse(fs.files.get(configPath));

describe("server/webhooks coverage", () => {
  describe("validateWebhookName", () => {
    it("normalizes case and whitespace", () => {
      expect(validateWebhookName("  My-Hook ")).toBe("my-hook");
    });

    it("rejects blank and malformed names", () => {
      expect(() => validateWebhookName("  ")).toThrow("Webhook name is required");
      expect(() => validateWebhookName("bad_name")).toThrow(
        "lowercase letters, numbers, and hyphens",
      );
    });
  });

  describe("createWebhook", () => {
    it("throws when the config cannot be read", () => {
      expect(() =>
        createWebhook({ fs: createMemoryFs(), constants, name: "x-hook" }),
      ).toThrow("Could not read openclaw.json");
    });

    it("rejects destinations with a channel but no target", () => {
      const fs = createConfigFs();
      expect(() =>
        createWebhook({
          fs,
          constants,
          name: "half-dest",
          destination: { channel: "telegram" },
        }),
      ).toThrow("destination.channel and destination.to are required");
    });

    it("refuses managed webhook names unless explicitly allowed", () => {
      const fs = createConfigFs({ hooks: { presets: ["gmail"] } });
      expect(() => createWebhook({ fs, constants, name: "gmail" })).toThrow(
        'Webhook "gmail" is managed and cannot be created manually',
      );

      const detail = createWebhook({
        fs,
        constants,
        name: "gmail",
        allowManagedName: true,
      });
      expect(detail.managed).toBe(true);
      expect(detail.transformExists).toBe(true);
      expect(detail.managedReason).toContain("Gmail Watch");
    });

    it("throws for duplicates and updates in place with upsert", () => {
      const fs = createConfigFs();
      createWebhook({ fs, constants, name: "dupe" });
      expect(() => createWebhook({ fs, constants, name: "dupe" })).toThrow(
        'Webhook "dupe" already exists',
      );

      const updated = createWebhook({
        fs,
        constants,
        name: "dupe",
        upsert: true,
        mapping: { wakeMode: "next-heartbeat", channel: "telegram", to: "123" },
      });
      expect(updated.channel).toBe("telegram");
      expect(updated.to).toBe("123");
      const mapping = readStoredConfig(fs).hooks.mappings.find(
        (entry) => entry?.match?.path === "dupe",
      );
      expect(mapping.wakeMode).toBe("next-heartbeat");

      // Re-upserting the identical mapping keeps everything unchanged.
      const unchanged = createWebhook({
        fs,
        constants,
        name: "dupe",
        upsert: true,
        mapping: { wakeMode: "next-heartbeat", channel: "telegram", to: "123" },
      });
      expect(unchanged.channel).toBe("telegram");
    });

    it("overwrites the transform only when requested", () => {
      const fs = createConfigFs();
      const transformPath = path.join(
        openclawDir,
        getTransformRelativePath("source-hook"),
      );
      createWebhook({ fs, constants, name: "source-hook" });
      const original = fs.files.get(transformPath);
      expect(original).toContain("export default async function transform");

      createWebhook({
        fs,
        constants,
        name: "source-hook",
        upsert: true,
        transformSource: "export default () => ({ message: 'custom' });   ",
      });
      expect(fs.files.get(transformPath)).toBe(original);

      createWebhook({
        fs,
        constants,
        name: "source-hook",
        upsert: true,
        transformSource: "export default () => ({ message: 'custom' });   ",
        overwriteTransform: true,
      });
      expect(fs.files.get(transformPath)).toBe(
        "export default () => ({ message: 'custom' });\n",
      );
    });

    it("normalizes hooks root defaults and preserves custom prefixes", () => {
      const fs = createConfigFs({
        hooks: {
          enabled: false,
          path: "  ",
          token: 42,
          defaultSessionKey: "",
          allowRequestSessionKey: "yes",
          allowedSessionKeyPrefixes: ["custom:"],
        },
      });
      createWebhook({ fs, constants, name: "root-hook" });
      const stored = readStoredConfig(fs);
      expect(stored.hooks.enabled).toBe(false);
      expect(stored.hooks.path).toBe("/hooks");
      expect(stored.hooks.token).toBe("${WEBHOOK_TOKEN}");
      expect(stored.hooks.defaultSessionKey).toBe("hook:ingress");
      expect(stored.hooks.allowRequestSessionKey).toBe(false);
      expect(stored.hooks.allowedSessionKeyPrefixes).toEqual([
        "custom:",
        "hook:",
      ]);
    });

    it("falls back to the first agent and then to main", () => {
      const noDefaultFs = createConfigFs({
        agents: { list: [{ id: "alpha" }, { id: "beta" }] },
      });
      createWebhook({ fs: noDefaultFs, constants, name: "first-agent" });
      expect(
        readStoredConfig(noDefaultFs).hooks.mappings[0].agentId,
      ).toBe("alpha");

      const emptyFs = createConfigFs({});
      createWebhook({ fs: emptyFs, constants, name: "main-agent" });
      expect(readStoredConfig(emptyFs).hooks.mappings[0].agentId).toBe("main");
    });
  });

  describe("listWebhooks and getWebhookDetail", () => {
    it("lists synthetic managed webhooks alongside mapping webhooks", () => {
      const fs = createConfigFs({
        agents: { list: [{ id: "main", default: true }] },
        hooks: { presets: ["gmail"] },
      });
      createWebhook({ fs, constants, name: "regular-hook" });
      const hooks = listWebhooks({ fs, constants });
      expect(hooks.map((hook) => hook.name)).toEqual(["gmail", "regular-hook"]);
      const gmail = hooks.find((hook) => hook.name === "gmail");
      expect(gmail).toEqual(
        expect.objectContaining({
          managed: true,
          transformPath: null,
          transformExists: true,
          path: "/hooks/gmail",
        }),
      );
    });

    it("does not duplicate managed webhooks that also have mappings", () => {
      const fs = createConfigFs({
        agents: { list: [{ id: "main", default: true }] },
        hooks: { presets: ["gmail"] },
      });
      createWebhook({ fs, constants, name: "gmail", allowManagedName: true });
      const hooks = listWebhooks({ fs, constants });
      expect(hooks.filter((hook) => hook.name === "gmail")).toHaveLength(1);
      expect(hooks[0].managed).toBe(true);
      expect(hooks[0].transformPath).toBe(getTransformRelativePath("gmail"));
    });

    it("marks missing transform files with a null createdAt", () => {
      const fs = createConfigFs({
        hooks: {
          mappings: [{ id: "manual", match: { path: "manual" }, action: "agent" }],
        },
      });
      const hooks = listWebhooks({ fs, constants });
      expect(hooks).toHaveLength(1);
      expect(hooks[0].createdAt).toBe(null);
      expect(hooks[0].transformExists).toBe(false);

      const detail = getWebhookDetail({ fs, constants, name: "manual" });
      expect(detail.transformExists).toBe(false);
    });

    it("returns null for unknown webhook details", () => {
      const fs = createConfigFs();
      expect(getWebhookDetail({ fs, constants, name: "ghost" })).toBe(null);
    });
  });

  describe("updateWebhookDestination", () => {
    it("refuses to update managed webhooks", () => {
      const fs = createConfigFs({ hooks: { presets: ["gmail"] } });
      expect(() =>
        updateWebhookDestination({ fs, constants, name: "gmail" }),
      ).toThrow('Webhook "gmail" is managed and cannot be updated manually');
    });

    it("throws when the webhook is missing", () => {
      const fs = createConfigFs();
      expect(() =>
        updateWebhookDestination({ fs, constants, name: "ghost" }),
      ).toThrow("Webhook not found");
    });

    it("skips writes when nothing changed", () => {
      const fs = createConfigFs();
      createWebhook({
        fs,
        constants,
        name: "stable",
        destination: { channel: "direct", to: "sess" },
      });
      const first = updateWebhookDestination({
        fs,
        constants,
        name: "stable",
        destination: { channel: "direct", to: "sess" },
      });
      const writeSpy = vi.fn(fs.writeFileSync);
      fs.writeFileSync = writeSpy;
      const second = updateWebhookDestination({
        fs,
        constants,
        name: "stable",
        destination: { channel: "direct", to: "sess" },
      });
      expect(first.to).toBe("sess");
      expect(second.to).toBe("sess");
      expect(writeSpy).not.toHaveBeenCalled();
    });

    it("normalizes legacy transform module paths while updating", () => {
      const fs = createConfigFs({
        agents: { list: [{ id: "main", default: true }] },
        hooks: {
          mappings: [
            {
              id: "legacy",
              match: { path: "legacy" },
              action: "agent",
              transform: { module: "hooks/transforms/legacy/legacy-transform.mjs" },
            },
          ],
        },
      });
      const detail = updateWebhookDestination({
        fs,
        constants,
        name: "legacy",
        destination: null,
      });
      expect(detail.transformPath).toBe(getTransformRelativePath("legacy"));
      const stored = readStoredConfig(fs);
      expect(stored.hooks.mappings[0].transform.module).toBe(
        "legacy/legacy-transform.mjs",
      );
    });
  });

  describe("deleteWebhook", () => {
    it("reports managed webhooks without removing them", () => {
      const fs = createConfigFs({ hooks: { presets: ["gmail"] } });
      expect(deleteWebhook({ fs, constants, name: "gmail" })).toEqual({
        removed: false,
        managed: true,
        deletedTransformDir: false,
      });
    });

    it("returns false and persists normalization when the mapping is missing", () => {
      const fs = createConfigFs({
        hooks: {
          mappings: [
            {
              id: "other",
              match: { path: "other" },
              action: "agent",
              transform: { module: "hooks/transforms/other/other-transform.mjs" },
            },
          ],
        },
      });
      expect(deleteWebhook({ fs, constants, name: "missing" })).toBe(false);
      expect(readStoredConfig(fs).hooks.mappings[0].transform.module).toBe(
        "other/other-transform.mjs",
      );

      // Second call: no normalization left, still missing, no write.
      const writeSpy = vi.fn(fs.writeFileSync);
      fs.writeFileSync = writeSpy;
      expect(deleteWebhook({ fs, constants, name: "missing" })).toBe(false);
      expect(writeSpy).not.toHaveBeenCalled();
    });

    it("keeps the transform directory by default", () => {
      const fs = createConfigFs();
      createWebhook({ fs, constants, name: "keep-dir" });
      const result = deleteWebhook({ fs, constants, name: "keep-dir" });
      expect(result).toEqual({ removed: true, deletedTransformDir: false });
      const transformPath = path.join(
        openclawDir,
        getTransformRelativePath("keep-dir"),
      );
      expect(fs.files.has(transformPath)).toBe(true);
    });

    it("removes the transform directory when requested", () => {
      const fs = createConfigFs();
      createWebhook({ fs, constants, name: "rm-dir" });
      const transformDir = path.join(openclawDir, "hooks/transforms/rm-dir");
      fs.files.set(transformDir, "");
      const result = deleteWebhook({
        fs,
        constants,
        name: "rm-dir",
        deleteTransformDir: true,
      });
      expect(result).toEqual({ removed: true, deletedTransformDir: true });
      expect(fs.files.has(transformDir)).toBe(false);
      expect(readStoredConfig(fs).hooks.mappings).toEqual([]);
    });

    it("skips directory removal when the directory does not exist", () => {
      const fs = createConfigFs();
      createWebhook({ fs, constants, name: "no-dir" });
      const result = deleteWebhook({
        fs,
        constants,
        name: "no-dir",
        deleteTransformDir: true,
      });
      expect(result).toEqual({ removed: true, deletedTransformDir: false });
    });

    it("reports partial cleanup failure instead of throwing when the transform directory cannot be deleted", () => {
      const fs = createMemoryFs(
        { [configPath]: JSON.stringify({}) },
        { rmWorks: false },
      );
      createWebhook({ fs, constants, name: "stuck-dir" });
      const transformDir = path.join(openclawDir, "hooks/transforms/stuck-dir");
      fs.files.set(transformDir, "");
      const result = deleteWebhook({
        fs,
        constants,
        name: "stuck-dir",
        deleteTransformDir: true,
      });
      expect(result).toEqual(
        expect.objectContaining({
          removed: true,
          deletedTransformDir: false,
          transformDirCleanupFailed: true,
          transformDirCleanupError:
            "Failed to delete transform directory: hooks/transforms/stuck-dir",
          transformDirPath: "hooks/transforms/stuck-dir",
        }),
      );
      expect(typeof result.cleanupToken).toBe("string");
      expect(result.cleanupToken.length).toBeGreaterThan(0);
      expect(readStoredConfig(fs).hooks.mappings).toEqual([]);
      expect(fs.files.has(transformDir)).toBe(true);
    });

    it("retries failed transform directory removal after a one-shot EBUSY and stops after cleanup succeeds", () => {
      const fs = createConfigFs();
      createWebhook({ fs, constants, name: "busy-hook" });
      const transformDir = path.join(openclawDir, "hooks/transforms/busy-hook");
      fs.files.set(transformDir, "");
      const realRmSync = fs.rmSync;
      let failOnce = true;
      fs.rmSync = (targetPath, opts) => {
        if (failOnce && targetPath === transformDir) {
          failOnce = false;
          throw Object.assign(new Error("busy"), { code: "EBUSY" });
        }
        return realRmSync(targetPath, opts);
      };

      const first = deleteWebhook({
        fs,
        constants,
        name: "busy-hook",
        deleteTransformDir: true,
      });
      expect(first).toEqual(
        expect.objectContaining({
          removed: true,
          deletedTransformDir: false,
          transformDirCleanupFailed: true,
          transformDirCleanupError: "EBUSY: busy",
          transformDirPath: "hooks/transforms/busy-hook",
        }),
      );
      expect(readStoredConfig(fs).hooks.mappings).toEqual([]);
      expect(fs.files.has(transformDir)).toBe(true);

      // A wrong cleanupToken never deletes the directory or clears the pending marker.
      expect(
        deleteWebhook({
          fs,
          constants,
          name: "busy-hook",
          deleteTransformDir: true,
          cleanupToken: "wrong-token",
        }),
      ).toBe(false);
      expect(fs.files.has(transformDir)).toBe(true);

      // Retrying removes the leftover transform directory cleanly.
      const retry = deleteWebhook({
        fs,
        constants,
        name: "busy-hook",
        deleteTransformDir: true,
      });
      expect(retry).toEqual({
        removed: true,
        deletedTransformDir: true,
        retriedTransformDirCleanup: true,
      });
      expect(fs.files.has(transformDir)).toBe(false);

      // A third call now sees neither mapping nor pending cleanup.
      expect(
        deleteWebhook({
          fs,
          constants,
          name: "busy-hook",
          deleteTransformDir: true,
        }),
      ).toBe(false);
    });

    it("never deletes a retained or recreated webhook transform directory on retry", () => {
      // 1. Explicitly retaining the directory with deleteTransformDir: false
      // must not allow a later deleteTransformDir: true call to wipe it.
      const keepFs = createConfigFs();
      createWebhook({ fs: keepFs, constants, name: "kept-hook" });
      const keptDir = path.join(openclawDir, "hooks/transforms/kept-hook");
      keepFs.files.set(keptDir, "");
      expect(
        deleteWebhook({ fs: keepFs, constants, name: "kept-hook", deleteTransformDir: false }),
      ).toEqual({ removed: true, deletedTransformDir: false });
      expect(
        deleteWebhook({ fs: keepFs, constants, name: "kept-hook", deleteTransformDir: true }),
      ).toBe(false);
      expect(keepFs.files.has(keptDir)).toBe(true);

      // 2. Recreating via createWebhook clears the pending marker so neither
      // token retry nor a later delete-with-keep + retry touches the new dir.
      const recreateFs = createConfigFs();
      createWebhook({ fs: recreateFs, constants, name: "reborn-hook" });
      const rebornDir = path.join(openclawDir, "hooks/transforms/reborn-hook");
      const rebornFile = path.join(openclawDir, getTransformRelativePath("reborn-hook"));
      recreateFs.files.set(rebornDir, "");
      const baseRm = recreateFs.rmSync;
      let busy = true;
      recreateFs.rmSync = (targetPath, opts) => {
        if (busy && targetPath === rebornDir) {
          throw Object.assign(new Error("busy"), { code: "EBUSY" });
        }
        return baseRm(targetPath, opts);
      };
      const partial = deleteWebhook({
        fs: recreateFs,
        constants,
        name: "reborn-hook",
        deleteTransformDir: true,
      });
      expect(partial.transformDirCleanupFailed).toBe(true);
      busy = false;

      createWebhook({
        fs: recreateFs,
        constants,
        name: "reborn-hook",
        transformSource: "export default () => ({ message: 'new' });",
        overwriteTransform: true,
      });

      // Stale cleanup retry with the old token or cleanupOnly is refused.
      expect(
        deleteWebhook({
          fs: recreateFs,
          constants,
          name: "reborn-hook",
          cleanupToken: partial.cleanupToken,
        }),
      ).toEqual({ removed: false, recreated: true, deletedTransformDir: false });
      expect(
        deleteWebhook({
          fs: recreateFs,
          constants,
          name: "reborn-hook",
          cleanupOnly: true,
        }),
      ).toEqual({ removed: false, recreated: true, deletedTransformDir: false });
      expect(readStoredConfig(recreateFs).hooks.mappings).toHaveLength(1);
      expect(recreateFs.files.get(rebornFile)).toContain("new");

      // Even if the recreated mapping is later deleted with deleteTransformDir: false,
      // retrying the earlier cleanup must NOT delete the retained directory.
      expect(
        deleteWebhook({
          fs: recreateFs,
          constants,
          name: "reborn-hook",
          deleteTransformDir: false,
        }),
      ).toEqual({ removed: true, deletedTransformDir: false });
      expect(
        deleteWebhook({
          fs: recreateFs,
          constants,
          name: "reborn-hook",
          deleteTransformDir: true,
        }),
      ).toBe(false);
      expect(recreateFs.files.get(rebornFile)).toContain("new");
    });

    it("refuses stale cleanup on a real filesystem when the transform directory inode was replaced", () => {
      const tmpDir = nodeFs.mkdtempSync(
        path.join(os.tmpdir(), "alphaclaw-webhooks-inode-"),
      );
      try {
        const realConstants = { OPENCLAW_DIR: tmpDir };
        nodeFs.writeFileSync(
          path.join(tmpDir, "openclaw.json"),
          JSON.stringify({ agents: { list: [{ id: "main", default: true }] } }),
        );
        createWebhook({ fs: nodeFs, constants: realConstants, name: "swap-hook" });
        const transformDir = path.join(tmpDir, "hooks/transforms/swap-hook");
        const failingFs = Object.create(nodeFs);
        failingFs.rmSync = (targetPath, opts) => {
          if (targetPath === transformDir) {
            throw Object.assign(new Error("busy"), { code: "EBUSY" });
          }
          return nodeFs.rmSync(targetPath, opts);
        };
        const partial = deleteWebhook({
          fs: failingFs,
          constants: realConstants,
          name: "swap-hook",
          deleteTransformDir: true,
        });
        expect(partial.transformDirCleanupFailed).toBe(true);

        // Allocate the replacement directory before removing the old one so
        // ext4/tmpfs cannot immediately recycle the freed inode number.
        const oldIno = nodeFs.lstatSync(transformDir).ino;
        const replacementDir = path.join(tmpDir, "hooks/transforms/swap-hook-replacement");
        nodeFs.mkdirSync(replacementDir, { recursive: true });
        const freshMarker = path.join(transformDir, "fresh.mjs");
        nodeFs.writeFileSync(
          path.join(replacementDir, "fresh.mjs"),
          "export default () => ({});\n",
        );
        nodeFs.rmSync(transformDir, { recursive: true, force: true });
        nodeFs.renameSync(replacementDir, transformDir);
        expect(nodeFs.lstatSync(transformDir).ino).not.toBe(oldIno);

        const retry = deleteWebhook({
          fs: nodeFs,
          constants: realConstants,
          name: "swap-hook",
          deleteTransformDir: true,
        });
        expect(retry).toEqual({
          removed: false,
          recreated: true,
          deletedTransformDir: false,
        });
        expect(nodeFs.existsSync(freshMarker)).toBe(true);
      } finally {
        nodeFs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it("refuses stale cleanup on a real filesystem when the transform directory is replaced by a live or dangling symlink", () => {
      const tmpDir = nodeFs.mkdtempSync(
        path.join(os.tmpdir(), "alphaclaw-webhooks-symlink-"),
      );
      try {
        const realConstants = { OPENCLAW_DIR: tmpDir };
        nodeFs.writeFileSync(
          path.join(tmpDir, "openclaw.json"),
          JSON.stringify({ agents: { list: [{ id: "main", default: true }] } }),
        );
        const outsideDir = path.join(tmpDir, "outside-target");
        nodeFs.mkdirSync(outsideDir, { recursive: true });
        const outsideFile = path.join(outsideDir, "keep.txt");
        nodeFs.writeFileSync(outsideFile, "important");

        const makePartial = (hookName) => {
          createWebhook({ fs: nodeFs, constants: realConstants, name: hookName });
          const transformDir = path.join(tmpDir, "hooks/transforms", hookName);
          const failingFs = Object.create(nodeFs);
          failingFs.rmSync = (targetPath, opts) => {
            if (targetPath === transformDir) {
              throw Object.assign(new Error("busy"), { code: "EBUSY" });
            }
            return nodeFs.rmSync(targetPath, opts);
          };
          const partial = deleteWebhook({
            fs: failingFs,
            constants: realConstants,
            name: hookName,
            deleteTransformDir: true,
          });
          expect(partial.transformDirCleanupFailed).toBe(true);
          return { transformDir, partial };
        };

        // 1. Live symlink replacement -> refused as recreated, target untouched.
        const live = makePartial("live-link");
        nodeFs.rmSync(live.transformDir, { recursive: true, force: true });
        nodeFs.symlinkSync(outsideDir, live.transformDir);
        expect(
          deleteWebhook({
            fs: nodeFs,
            constants: realConstants,
            name: "live-link",
            cleanupToken: live.partial.cleanupToken,
          }),
        ).toEqual({
          removed: false,
          recreated: true,
          deletedTransformDir: false,
        });
        expect(nodeFs.readFileSync(outsideFile, "utf8")).toBe("important");
        expect(nodeFs.lstatSync(live.transformDir).isSymbolicLink()).toBe(true);

        // 2. Dangling symlink replacement -> lstat detects symlink, never treated as missing.
        const dangling = makePartial("dangling-link");
        nodeFs.rmSync(dangling.transformDir, { recursive: true, force: true });
        nodeFs.symlinkSync(path.join(tmpDir, "does-not-exist"), dangling.transformDir);
        expect(
          deleteWebhook({
            fs: nodeFs,
            constants: realConstants,
            name: "dangling-link",
            cleanupToken: dangling.partial.cleanupToken,
          }),
        ).toEqual({
          removed: false,
          recreated: true,
          deletedTransformDir: false,
        });
        expect(nodeFs.lstatSync(dangling.transformDir).isSymbolicLink()).toBe(true);
      } finally {
        nodeFs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it("preserves pending marker and never reports deleted on non-ENOENT lstatSync errors", () => {
      const tmpDir = nodeFs.mkdtempSync(
        path.join(os.tmpdir(), "alphaclaw-webhooks-eacces-"),
      );
      try {
        const realConstants = { OPENCLAW_DIR: tmpDir };
        nodeFs.writeFileSync(
          path.join(tmpDir, "openclaw.json"),
          JSON.stringify({ agents: { list: [{ id: "main", default: true }] } }),
        );
        createWebhook({ fs: nodeFs, constants: realConstants, name: "perm-hook" });
        const transformDir = path.join(tmpDir, "hooks/transforms/perm-hook");

        // Initial delete: both rmSync and post-error lstatSync fail with EACCES.
        const denyFs = Object.create(nodeFs);
        let denyLstat = false;
        denyFs.lstatSync = (targetPath, opts) => {
          if (denyLstat && targetPath === transformDir) {
            throw Object.assign(new Error("permission denied"), { code: "EACCES" });
          }
          return nodeFs.lstatSync(targetPath, opts);
        };
        denyFs.rmSync = (targetPath, opts) => {
          if (targetPath === transformDir) {
            denyLstat = true;
            throw Object.assign(new Error("permission denied"), { code: "EACCES" });
          }
          return nodeFs.rmSync(targetPath, opts);
        };
        const first = deleteWebhook({
          fs: denyFs,
          constants: realConstants,
          name: "perm-hook",
          deleteTransformDir: true,
        });
        expect(first).toEqual(
          expect.objectContaining({
            removed: true,
            deletedTransformDir: false,
            transformDirCleanupFailed: true,
            transformDirCleanupError: "EACCES: permission denied",
          }),
        );
        expect(first.cleanupToken).toBeTruthy();

        // Retry while lstatSync still throws EACCES -> marker stays active, error surfaced.
        const second = deleteWebhook({
          fs: denyFs,
          constants: realConstants,
          name: "perm-hook",
          cleanupToken: first.cleanupToken,
        });
        expect(second).toEqual(
          expect.objectContaining({
            removed: true,
            deletedTransformDir: false,
            retriedTransformDirCleanup: true,
            transformDirCleanupFailed: true,
            transformDirCleanupError: "EACCES: permission denied",
            cleanupToken: first.cleanupToken,
          }),
        );

        // Once EACCES clears, the preserved marker allows the retry to succeed.
        const third = deleteWebhook({
          fs: nodeFs,
          constants: realConstants,
          name: "perm-hook",
          cleanupToken: first.cleanupToken,
        });
        expect(third).toEqual({
          removed: true,
          deletedTransformDir: true,
          retriedTransformDirCleanup: true,
        });
        expect(nodeFs.existsSync(transformDir)).toBe(false);
      } finally {
        nodeFs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it("refuses to record a retryable marker when lstatSync fails throughout initial delete and never mutates unrelated mappings on cleanup retries", () => {
      const tmpDir = nodeFs.mkdtempSync(
        path.join(os.tmpdir(), "alphaclaw-webhooks-noidentity-"),
      );
      try {
        const realConstants = { OPENCLAW_DIR: tmpDir };
        const cfgPath = path.join(tmpDir, "openclaw.json");
        nodeFs.writeFileSync(
          cfgPath,
          JSON.stringify({ agents: { list: [{ id: "main", default: true }] } }),
        );
        createWebhook({ fs: nodeFs, constants: realConstants, name: "blind-hook" });
        const transformDir = path.join(tmpDir, "hooks/transforms/blind-hook");

        // 1. lstatSync fails BEFORE and AFTER initial delete -> no dirStat identity, no cleanupToken saved.
        const blindFs = Object.create(nodeFs);
        blindFs.lstatSync = (targetPath, opts) => {
          if (targetPath === transformDir) {
            throw Object.assign(new Error("permission denied"), { code: "EACCES" });
          }
          return nodeFs.lstatSync(targetPath, opts);
        };
        const first = deleteWebhook({
          fs: blindFs,
          constants: realConstants,
          name: "blind-hook",
          deleteTransformDir: true,
        });
        expect(first).toEqual(
          expect.objectContaining({
            removed: true,
            deletedTransformDir: false,
            transformDirCleanupFailed: true,
            transformDirCleanupError: "EACCES: permission denied",
          }),
        );
        expect(first.cleanupToken).toBeUndefined();
        // Later retry cannot blindly wipe the directory because no marker was persisted.
        expect(
          deleteWebhook({
            fs: nodeFs,
            constants: realConstants,
            name: "blind-hook",
            cleanupOnly: true,
          }),
        ).toBe(false);
        expect(nodeFs.existsSync(transformDir)).toBe(true);

        // 2. Cleanup-only retry never normalizes or rewrites unrelated mappings in openclaw.json.
        createWebhook({ fs: nodeFs, constants: realConstants, name: "retry-clean" });
        const retryDir = path.join(tmpDir, "hooks/transforms/retry-clean");
        const busyFs = Object.create(nodeFs);
        busyFs.rmSync = (targetPath, opts) => {
          if (targetPath === retryDir) {
            throw Object.assign(new Error("busy"), { code: "EBUSY" });
          }
          return nodeFs.rmSync(targetPath, opts);
        };
        const partial = deleteWebhook({
          fs: busyFs,
          constants: realConstants,
          name: "retry-clean",
          deleteTransformDir: true,
        });
        expect(partial.cleanupToken).toBeTruthy();

        // Add an unrelated mapping without transform.module directly in openclaw.json.
        const cfg = JSON.parse(nodeFs.readFileSync(cfgPath, "utf8"));
        cfg.hooks.mappings.push({
          id: "other-hook",
          match: { path: "other-hook" },
          action: "agent",
        });
        const rawBeforeRetry = JSON.stringify(cfg, null, 2);
        nodeFs.writeFileSync(cfgPath, rawBeforeRetry);

        // Wrong-token retry and successful cleanup retry must leave openclaw.json byte-identical.
        expect(
          deleteWebhook({
            fs: nodeFs,
            constants: realConstants,
            name: "retry-clean",
            cleanupToken: "bad-token",
          }),
        ).toBe(false);
        expect(nodeFs.readFileSync(cfgPath, "utf8")).toBe(rawBeforeRetry);

        const cleaned = deleteWebhook({
          fs: nodeFs,
          constants: realConstants,
          name: "retry-clean",
          cleanupToken: partial.cleanupToken,
        });
        expect(cleaned).toEqual({
          removed: true,
          deletedTransformDir: true,
          retriedTransformDirCleanup: true,
        });
        expect(nodeFs.readFileSync(cfgPath, "utf8")).toBe(rawBeforeRetry);
      } finally {
        nodeFs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it("handles persistent EBUSY across retries, already-removed directories, and out-of-band config recreation", () => {
      // 1. Persistent EBUSY keeps the pending marker & token retryable until EBUSY clears.
      const persistentFs = createConfigFs();
      createWebhook({ fs: persistentFs, constants, name: "persist-hook" });
      const persistDir = path.join(openclawDir, "hooks/transforms/persist-hook");
      persistentFs.files.set(persistDir, "");
      const baseRm = persistentFs.rmSync;
      let failuresRemaining = 2;
      persistentFs.rmSync = (targetPath, opts) => {
        if (targetPath === persistDir && failuresRemaining > 0) {
          failuresRemaining -= 1;
          throw Object.assign(new Error("still busy"), { code: "EBUSY" });
        }
        return baseRm(targetPath, opts);
      };

      const attempt1 = deleteWebhook({
        fs: persistentFs,
        constants,
        name: "persist-hook",
        deleteTransformDir: true,
      });
      expect(attempt1.transformDirCleanupFailed).toBe(true);
      const token = attempt1.cleanupToken;

      const attempt2 = deleteWebhook({
        fs: persistentFs,
        constants,
        name: "persist-hook",
        cleanupToken: token,
      });
      expect(attempt2).toEqual(
        expect.objectContaining({
          removed: true,
          deletedTransformDir: false,
          retriedTransformDirCleanup: true,
          transformDirCleanupFailed: true,
          transformDirCleanupError: "EBUSY: still busy",
          cleanupToken: token,
        }),
      );

      const attempt3 = deleteWebhook({
        fs: persistentFs,
        constants,
        name: "persist-hook",
        cleanupToken: token,
      });
      expect(attempt3).toEqual({
        removed: true,
        deletedTransformDir: true,
        retriedTransformDirCleanup: true,
      });
      expect(persistentFs.files.has(persistDir)).toBe(false);

      // 2. If the operator already deleted the directory manually before retrying,
      // retry settles cleanly and clears the pending marker so later calls return false.
      const manualFs = createConfigFs();
      createWebhook({ fs: manualFs, constants, name: "manual-rm-hook" });
      const manualDir = path.join(openclawDir, "hooks/transforms/manual-rm-hook");
      manualFs.files.set(manualDir, "");
      const manualBaseRm = manualFs.rmSync;
      let manualBusy = true;
      manualFs.rmSync = (targetPath, opts) => {
        if (manualBusy && targetPath === manualDir) {
          throw Object.assign(new Error("busy"), { code: "EBUSY" });
        }
        return manualBaseRm(targetPath, opts);
      };
      const manualFirst = deleteWebhook({
        fs: manualFs,
        constants,
        name: "manual-rm-hook",
        deleteTransformDir: true,
      });
      expect(manualFirst.transformDirCleanupFailed).toBe(true);
      manualBusy = false;
      manualBaseRm(manualDir);

      expect(
        deleteWebhook({
          fs: manualFs,
          constants,
          name: "manual-rm-hook",
          cleanupToken: manualFirst.cleanupToken,
        }),
      ).toEqual({
        removed: true,
        deletedTransformDir: false,
        retriedTransformDirCleanup: true,
      });
      expect(
        deleteWebhook({
          fs: manualFs,
          constants,
          name: "manual-rm-hook",
          deleteTransformDir: true,
        }),
      ).toBe(false);

      // 3. Out-of-band recreation directly in openclaw.json (bypassing createWebhook)
      // still blocks stale cleanupToken / cleanupOnly retries.
      const outOfBandFs = createConfigFs();
      createWebhook({ fs: outOfBandFs, constants, name: "hand-edit-hook" });
      const handDir = path.join(openclawDir, "hooks/transforms/hand-edit-hook");
      outOfBandFs.files.set(handDir, "");
      const handBaseRm = outOfBandFs.rmSync;
      let handBusy = true;
      outOfBandFs.rmSync = (targetPath, opts) => {
        if (handBusy && targetPath === handDir) {
          throw Object.assign(new Error("busy"), { code: "EBUSY" });
        }
        return handBaseRm(targetPath, opts);
      };
      const handPartial = deleteWebhook({
        fs: outOfBandFs,
        constants,
        name: "hand-edit-hook",
        deleteTransformDir: true,
      });
      expect(handPartial.transformDirCleanupFailed).toBe(true);
      handBusy = false;

      // Directly write the mapping back into openclaw.json without calling createWebhook.
      const cfg = readStoredConfig(outOfBandFs);
      cfg.hooks.mappings.push({
        id: "hand-edit-hook",
        match: { path: "hand-edit-hook" },
        action: "agent",
      });
      outOfBandFs.files.set(configPath, JSON.stringify(cfg));

      expect(
        deleteWebhook({
          fs: outOfBandFs,
          constants,
          name: "hand-edit-hook",
          cleanupToken: handPartial.cleanupToken,
        }),
      ).toEqual({
        removed: false,
        recreated: true,
        deletedTransformDir: false,
      });
      expect(readStoredConfig(outOfBandFs).hooks.mappings).toHaveLength(1);
      expect(outOfBandFs.files.has(handDir)).toBe(true);
    });
  });

  describe("ensureWebhookMappingIds", () => {
    it("skips non-object mapping entries", () => {
      const fs = createConfigFs({
        hooks: {
          mappings: [
            null,
            "junk",
            [1, 2],
            { match: { path: "real" }, action: "agent" },
          ],
        },
      });
      expect(ensureWebhookMappingIds({ fs, constants })).toEqual({
        changed: true,
        updatedIds: ["real"],
      });
    });
  });
});

describe("server/webhooks fail-closed, shape-preserving config writes (fix wave F150)", () => {
  it("refuses to rewrite an unparseable openclaw.json (code OPENCLAW_CONFIG_UNREADABLE, bytes untouched)", () => {
    const torn = '{"agents":{"list":[{"id":"main","default":true}]},"hooks":{"mappings":[';
    const fs = createMemoryFs({ [configPath]: torn });
    expect(() =>
      createWebhook({ fs, constants, name: "alerts", mapping: { action: "agent" } }),
    ).toThrow(expect.objectContaining({ code: "OPENCLAW_CONFIG_UNREADABLE" }));
    expect(fs.files.get(configPath)).toBe(torn);
    expect(() => ensureWebhookMappingIds({ fs, constants })).toThrow(
      expect.objectContaining({ code: "OPENCLAW_CONFIG_UNREADABLE" }),
    );
    expect(() => deleteWebhook({ fs, constants, name: "alerts" })).toThrow(
      expect.objectContaining({ code: "OPENCLAW_CONFIG_UNREADABLE" }),
    );
    expect(fs.files.get(configPath)).toBe(torn);
  });

  it("a missing openclaw.json is still the onboarding error, never created from {}", () => {
    const fs = createMemoryFs();
    expect(() =>
      createWebhook({ fs, constants, name: "alerts", mapping: { action: "agent" } }),
    ).toThrow("Could not read openclaw.json");
    expect(fs.files.has(configPath)).toBe(false);
  });

  it("keeps a beta agents.entries config in the entries shape across create/update/delete", () => {
    const fs = createMemoryFs({
      [configPath]: JSON.stringify({
        agents: { entries: { main: { default: true, name: "Main" } } },
      }),
    });
    createWebhook({ fs, constants, name: "alerts", mapping: { action: "agent" } });
    let stored = readStoredConfig(fs);
    expect(stored.agents.entries).toEqual({ main: { default: true, name: "Main" } });
    expect(stored.agents.list).toBeUndefined();
    expect(stored.hooks.mappings.map((m) => m.id)).toEqual(["alerts"]);

    updateWebhookDestination({
      fs,
      constants,
      name: "alerts",
      destination: { channel: "telegram", to: "123456" },
    });
    stored = readStoredConfig(fs);
    expect(stored.agents.entries).toBeTruthy();
    expect(stored.hooks.mappings[0].channel).toBe("telegram");

    expect(deleteWebhook({ fs, constants, name: "alerts" })).toEqual(
      expect.objectContaining({ removed: true }),
    );
    stored = readStoredConfig(fs);
    expect(stored.agents.entries).toBeTruthy();
    expect(stored.hooks.mappings).toEqual([]);
  });

  it("an unchanged mutation does not round-trip the file", () => {
    const original = JSON.stringify({ agents: { list: [{ id: "main", default: true }] }, hooks: { mappings: [{ id: "x", name: "x", action: "agent" }] } });
    const fs = createMemoryFs({ [configPath]: original });
    const writes = [];
    const rawWrite = fs.writeFileSync;
    fs.writeFileSync = (target, contents) => {
      writes.push(target);
      rawWrite(target, contents);
    };
    expect(ensureWebhookMappingIds({ fs, constants })).toEqual({ changed: false, updatedIds: [] });
    expect(writes).toEqual([]);
    expect(fs.files.get(configPath)).toBe(original);
  });
});
