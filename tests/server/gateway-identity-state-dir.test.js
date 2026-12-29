// Whose gateway is it? Real processes and the real /proc: another install's
// gateway on the same machine must never be taken for ours (ALPH-469).
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");

const { usesStateDir } = require("../../lib/server/gateway-identity");

describe.runIf(process.platform === "linux")("gateway-identity usesStateDir", () => {
  let root;
  let ours;
  let other;
  const children = [];

  beforeAll(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "alphaclaw-state-dir-"));
    ours = path.join(root, "ours", ".openclaw");
    other = path.join(root, "other", ".openclaw");
    fs.mkdirSync(ours, { recursive: true });
    fs.mkdirSync(other, { recursive: true });
    fs.symlinkSync(ours, path.join(root, "link"));
  });
  afterAll(() => {
    for (const child of children) child.kill("SIGKILL");
    fs.rmSync(root, { recursive: true, force: true });
  });

  // OpenClaw renames its process; the environment has to stay readable.
  const start = (env, args = []) =>
    new Promise((resolve, reject) => {
      const child = spawn(
        process.execPath,
        ["-e", 'process.title = "openclaw-gateway"; process.stdout.write("up"); setInterval(() => {}, 1000);', "gateway", "run", ...args],
        { env, stdio: ["ignore", "pipe", "ignore"] },
      );
      children.push(child);
      child.once("error", reject);
      child.stdout.once("data", () => resolve(child.pid));
    });
  const home = (dir) => path.dirname(dir);

  it.each([
    ["OPENCLAW_STATE_DIR names our folder", () => ({ OPENCLAW_STATE_DIR: ours, HOME: home(other) }), true],
    ["OPENCLAW_STATE_DIR is a link to our folder", () => ({ OPENCLAW_STATE_DIR: path.join(root, "link") }), true],
    ["only HOME is set, and it holds our folder", () => ({ HOME: home(ours) }), true],
    ["OPENCLAW_HOME wins over HOME", () => ({ OPENCLAW_HOME: home(ours), HOME: home(other) }), true],
    ["OPENCLAW_STATE_DIR names another folder", () => ({ OPENCLAW_STATE_DIR: other, HOME: home(ours) }), false],
    ["HOME holds another folder", () => ({ HOME: home(other) }), false],
    ["a profile picks the folder", () => ({ HOME: home(ours), OPENCLAW_PROFILE: "work" }), false],
    ["the environment says nothing", () => ({}), false],
    ["the folder is gone", () => ({ OPENCLAW_STATE_DIR: path.join(root, "gone") }), false],
  ])("%s", async (_name, env, expected) => {
    expect(usesStateDir(await start(env()), ours)).toBe(expected);
  });

  it("can't be proven for a process that has exited", () => {
    expect(usesStateDir(2 ** 22 + 1, ours)).toBe(false);
  });
});
