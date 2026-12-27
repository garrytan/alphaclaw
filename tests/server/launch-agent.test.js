const { resolveOpenclawChildConfigPath } = require("../../lib/server/openclaw-config-path");
const fs = require("fs");
const os = require("os");
const path = require("path");
const {
  buildLaunchAgentPlist,
  reconcileLaunchAgent,
  removeLaunchAgent,
  resolveLaunchAgentPath,
} = require("../../lib/cli/launch-agent");

const kParams = {
  scriptPath: "/data/a & b/hourly-git-sync.sh",
  logPath: "/data/.openclaw/hourly-sync.log",
  rootDir: "/data",
  openclawDir: "/data/.openclaw",
  pathValue: "/data/bin:/usr/bin",
};

describe("cli/launch-agent", () => {
  it("gives the hourly sync the same data folder and PATH as the server", () => {
    const plist = buildLaunchAgentPlist(kParams);
    for (const [key, value] of [
      ["ALPHACLAW_ROOT_DIR", "/data"],
      ["OPENCLAW_STATE_DIR", "/data/.openclaw"],
      ["OPENCLAW_CONFIG_PATH", resolveOpenclawChildConfigPath("/data/.openclaw")],
      ["PATH", "/data/bin:/usr/bin"],
    ]) {
      expect(plist).toContain(`<key>${key}</key><string>${value}</string>`);
    }
    expect(plist).toContain("<key>StartInterval</key><integer>3600</integer>");
  });

  it("escapes characters that XML reserves", () => {
    expect(buildLaunchAgentPlist(kParams)).toContain("<string>/data/a &amp; b/hourly-git-sync.sh</string>");
  });

  it("leaves out values that are not set", () => {
    expect(buildLaunchAgentPlist({ ...kParams, pathValue: "" })).not.toContain("<key>PATH</key>");
  });

  describe("with a data folder", () => {
    let rootDir;
    let plistPath;
    beforeEach(() => {
      rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "alphaclaw-launch-agent-"));
      plistPath = resolveLaunchAgentPath(rootDir);
    });
    afterEach(() => fs.rmSync(rootDir, { recursive: true, force: true }));

    const reconcile = (config, execFileSync) =>
      reconcileLaunchAgent({ ...kParams, fs, rootDir, execFileSync, config });
    const verbs = (execFileSync) => execFileSync.mock.calls.map(([, args]) => args[0]);

    it("keeps the job only while the sync is on and hourly", () => {
      const execFileSync = vi.fn();
      for (const [config, outcome, exists] of [
        [{ enabled: true, schedule: "0 3 * * *" }, "absent", false],
        [{ enabled: true, schedule: "7 * * * *" }, "installed", true],
        [{ enabled: true, schedule: "0 3 * * *" }, "removed", false],
        [{ enabled: true, schedule: "0 * * * *" }, "installed", true],
        [{ enabled: false, schedule: "0 * * * *" }, "removed", false],
      ]) {
        expect(reconcile(config, execFileSync)).toBe(outcome);
        expect(fs.existsSync(plistPath)).toBe(exists);
      }
      expect(verbs(execFileSync)).toEqual(["load", "unload", "load", "unload"]);
    });

    it("keeps the file while a failed unload leaves the job loaded", () => {
      reconcile({ enabled: true, schedule: "0 * * * *" }, vi.fn());
      const failing = (loaded) =>
        vi.fn((_command, [verb]) => {
          if (verb === "unload" || !loaded) throw new Error("launchctl failed");
        });
      const remove = (execFileSync) => removeLaunchAgent({ fs, homeDir: rootDir, execFileSync });
      expect(() => remove(failing(true))).toThrow("launchctl failed");
      expect(fs.existsSync(plistPath)).toBe(true);
      expect(remove(failing(false))).toBe(true);
      expect(fs.existsSync(plistPath)).toBe(false);
    });
  });
});
