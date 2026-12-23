// Required plugins, the pure half (lib/server/required-plugins.js): the list
// from ALPHACLAW_REQUIRED_PLUGINS, the pre-launch check that says "missing"
// only when OpenClaw would certainly not load a plugin, and the two readers
// of what the running gateway actually loaded.
const fs = require("fs");
const os = require("os");
const path = require("path");
const {
  parseRequiredPlugins,
  staticPreflight,
  parseListeningLine,
  parseBlockedHookDiagnosticLine,
  parsePluginProblemLine,
  judgeLoadedIds,
  judgePluginsList,
  findUnhealthyAllowlistedPlugins,
  computeInputHash,
  describeMissing,
} = require("../../lib/server/required-plugins");

const roots = [];
const tmp = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "required-plugins-"));
  roots.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of roots.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});
const write = (file, text) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};
// A plugin folder under plugins.load.paths: its manifest, and optionally a
// package.json and entry files.
const makePlugin = (base, { id, dir = id, pkg, files = ["index.js"] }) => {
  const root = path.join(base, dir);
  write(path.join(root, "openclaw.plugin.json"), JSON.stringify({ id }));
  if (pkg) write(path.join(root, "package.json"), JSON.stringify(pkg));
  for (const file of files) write(path.join(root, file), "export default {};\n");
  return root;
};
const list = (raw) => parseRequiredPlugins(raw);

describe("parseRequiredPlugins", () => {
  it("reads ids split by commas or spaces, lowercased and deduplicated", () => {
    expect(list(" Guard-A, guard-b\nGUARD-A  guard_c.v2 ")).toEqual({ ids: ["guard-a", "guard-b", "guard_c.v2"], malformed: [] });
  });
  it("keeps a malformed token so a typo holds the gateway instead of dropping a guard", () => {
    expect(list("guard-a, bad!id, -lead")).toEqual({ ids: ["guard-a"], malformed: ["bad!id", "-lead"] });
  });
  it("an empty or unset value configures nothing", () => {
    expect(list("")).toEqual({ ids: [], malformed: [] });
    expect(list(undefined)).toEqual({ ids: [], malformed: [] });
  });
});

describe("staticPreflight says missing only when OpenClaw would certainly skip the plugin", () => {
  const check = (cfg, raw = "guard-a", baseDir = tmp()) =>
    staticPreflight({ cfg, list: list(raw), baseDir }).results;

  it("plugins turned off, a deny entry, a disabled entry and an allow list without the id are missing", () => {
    expect(check({ plugins: { enabled: false } })).toEqual([{ id: "guard-a", state: "missing", reason: "plugins_disabled" }]);
    expect(check({ plugins: { deny: ["Guard-A"] } })).toEqual([{ id: "guard-a", state: "missing", reason: "denied" }]);
    expect(check({ plugins: { entries: { "GUARD-A": { enabled: false } } } })).toEqual([{ id: "guard-a", state: "missing", reason: "entry_disabled" }]);
    expect(check({ plugins: { allow: ["other"] } })).toEqual([{ id: "guard-a", state: "missing", reason: "not_allowed" }]);
  });

  it("an empty allow list, no entries row at all, or no plugins block is not a miss", () => {
    expect(check({ plugins: { allow: [] } })).toEqual([{ id: "guard-a", state: "unknown" }]);
    expect(check({ plugins: {} })).toEqual([{ id: "guard-a", state: "unknown" }]);
    expect(check({})).toEqual([{ id: "guard-a", state: "unknown" }]);
    expect(check(null)).toEqual([{ id: "guard-a", state: "unknown" }]);
  });

  it("a plugin installed somewhere this check does not read (workspace, bundled, extensions) is never missing", () => {
    const base = tmp();
    makePlugin(base, { id: "other-plugin" });
    expect(check({ plugins: { load: { paths: [path.join(base, "other-plugin"), path.join(base, "nope")] } } }, "guard-a", base)).toEqual([
      { id: "guard-a", state: "unknown" },
    ]);
  });

  it("a load path whose manifest has the id: ok with an index entry (TypeScript included), missing without one", () => {
    const base = tmp();
    for (const entry of ["index.ts", "index.js", "index.mjs", "index.cjs"]) {
      const dir = "p-" + entry.replace(".", "-");
      makePlugin(base, { id: "guard-a", dir, files: [entry] });
      expect(check({ plugins: { load: { paths: [path.join(base, dir)] } } }, "guard-a", base)).toEqual([{ id: "guard-a", state: "ok" }]);
    }
    makePlugin(base, { id: "guard-a", dir: "empty", files: [] });
    expect(check({ plugins: { load: { paths: ["empty"] } } }, "guard-a", base)).toEqual([
      { id: "guard-a", state: "missing", reason: "entry_file_missing" },
    ]);
  });

  it("package.json openclaw.extensions: every listed file present is ok; an absent one is left to the post-boot check", () => {
    const base = tmp();
    makePlugin(base, { id: "guard-a", dir: "ext-ok", pkg: { openclaw: { extensions: ["./dist/main.js"] } }, files: ["dist/main.js"] });
    makePlugin(base, { id: "guard-a", dir: "ext-gone", pkg: { openclaw: { extensions: ["./dist/main.js"] } }, files: ["index.js"] });
    makePlugin(base, { id: "guard-a", dir: "ext-odd", pkg: { openclaw: { extensions: "dist/main.js" } }, files: [] });
    expect(check({ plugins: { load: { paths: ["ext-ok"] } } }, "guard-a", base)[0].state).toBe("ok");
    expect(check({ plugins: { load: { paths: ["ext-gone"] } } }, "guard-a", base)[0]).toEqual({ id: "guard-a", state: "unknown" });
    expect(check({ plugins: { load: { paths: ["ext-odd"] } } }, "guard-a", base)[0].state).toBe("unknown");
  });

  it("a TypeScript source entry that ships only its built dist/ is never a certain miss (OpenClaw loads the built file)", () => {
    const base = tmp();
    makePlugin(base, { id: "guard-a", dir: "ts-dist", pkg: { openclaw: { extensions: ["./src/index.ts"] } }, files: ["dist/index.js"] });
    makePlugin(base, { id: "guard-a", dir: "ts-runtime", pkg: { openclaw: { extensions: ["./src/index.ts"], runtimeExtensions: ["./build/index.js"] } }, files: ["build/index.js"] });
    expect(check({ plugins: { load: { paths: ["ts-dist"] } } }, "guard-a", base)).toEqual([{ id: "guard-a", state: "unknown" }]);
    expect(check({ plugins: { load: { paths: ["ts-runtime"] } } }, "guard-a", base)).toEqual([{ id: "guard-a", state: "unknown" }]);
  });

  it("reads plugin metadata only from bounded regular files: a FIFO manifest never hangs, an oversized one is ignored", () => {
    const base = tmp();
    const fifoRoot = path.join(base, "fifo");
    fs.mkdirSync(fifoRoot, { recursive: true });
    require("child_process").execFileSync("mkfifo", [path.join(fifoRoot, "openclaw.plugin.json")]);
    const bigRoot = makePlugin(base, { id: "guard-a", dir: "big", files: [] });
    fs.writeFileSync(path.join(bigRoot, "openclaw.plugin.json"), JSON.stringify({ id: "guard-a", pad: "x".repeat(2 * 1024 * 1024) }));
    const started = Date.now();
    expect(check({ plugins: { load: { paths: ["fifo", "big"] } } }, "guard-a", base)).toEqual([{ id: "guard-a", state: "unknown" }]);
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it("one good copy among several load paths is enough", () => {
    const base = tmp();
    makePlugin(base, { id: "guard-a", dir: "broken", files: [] });
    makePlugin(base, { id: "guard-a", dir: "good" });
    expect(check({ plugins: { load: { paths: ["broken", "good"] } } }, "guard-a", base)).toEqual([{ id: "guard-a", state: "ok" }]);
  });

  it("a broken copy beside one this check cannot decide is left to the post-boot check, never a certain miss", () => {
    const base = tmp();
    makePlugin(base, { id: "guard-a", dir: "broken", files: [] });
    makePlugin(base, { id: "guard-a", dir: "built", pkg: { openclaw: { extensions: ["./src/index.ts"], runtimeExtensions: ["./build/index.js"] } }, files: ["build/index.js"] });
    expect(check({ plugins: { load: { paths: ["broken", "built"] } } }, "guard-a", base)).toEqual([{ id: "guard-a", state: "unknown" }]);
    expect(check({ plugins: { load: { paths: ["built", "broken"] } } }, "guard-a", base)).toEqual([{ id: "guard-a", state: "unknown" }]);
  });

  it("a workspace plugin with the id is not the required one, unless plugins.load.paths names it", () => {
    const base = tmp();
    const cfg = { agents: { defaults: { workspace: path.join(base, "team") }, entries: { main: {}, ops: { workspace: path.join(base, "ops") } } } };
    for (const workspace of ["team/main", "ops"]) {
      const before = computeInputHash({ cfg, list: list("guard-a"), baseDir: base });
      const root = makePlugin(path.join(base, workspace, ".openclaw", "extensions"), { id: "guard-a", dir: "any-name" });
      expect(check(cfg, "guard-a guard-b", base)).toEqual([
        { id: "guard-a", state: "missing", reason: "workspace_copy" },
        { id: "guard-b", state: "unknown" },
      ]);
      expect(computeInputHash({ cfg, list: list("guard-a"), baseDir: base })).not.toBe(before);
      makePlugin(base, { id: "guard-a", dir: "own" });
      expect(check({ ...cfg, plugins: { load: { paths: ["own"] } } }, "guard-a", base)).toEqual([{ id: "guard-a", state: "ok" }]);
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("counts a workspace plugin only in a workspace an agent uses, under a folder name OpenClaw scans", () => {
    const missing = (cfg, workspace, dir = "guard-a") => {
      const base = tmp();
      makePlugin(path.join(base, workspace, ".openclaw", "extensions"), { id: "guard-a", dir });
      const at = (name) => path.join(base, name);
      return check(cfg(at), "guard-a", base)[0].state === "missing";
    };
    const none = () => ({});
    const moved = (at) => ({ agents: { defaults: { workspace: at("live") } } });
    const two = () => ({ agents: { ownership: "explicit", entries: { main: {}, ops: {} } } });
    const listed = (at) => ({ agents: { defaults: { workspace: at("live") }, list: [{ id: "main", default: true }, { id: "Ops" }] } });
    expect(missing(none, "workspace")).toBe(true);
    expect(missing(moved, "live")).toBe(true);
    expect(missing(moved, "workspace")).toBe(false);
    expect(missing(two, "workspace-ops")).toBe(true);
    expect(missing(two, "workspace")).toBe(false);
    expect(missing(listed, "live")).toBe(true);
    expect(missing(listed, "live/ops")).toBe(true);
    const inFolder = (at) => {
      makePlugin(at("plugins"), { id: "guard-a" });
      return { plugins: { load: { paths: [at("plugins")] } } };
    };
    expect(missing(inFolder, "workspace")).toBe(false);
    for (const dir of ["guard-a.disabled", "guard-a.bak", "node_modules"]) expect(missing(none, "workspace", dir)).toBe(false);
  });

  it("reads the id of a workspace manifest OpenClaw accepts as JSON5", () => {
    for (const text of ["// note\n{ id: 'Guard-A', }\n", "{ 'id' /* the id */ : \"guard-\\u0061\", }", "{ id: 'guard-\\\na' }"]) {
      const base = tmp();
      write(path.join(base, "workspace/.openclaw/extensions/a/openclaw.plugin.json"), text);
      expect(check({}, "guard-a guard-b", base)).toEqual([
        { id: "guard-a", state: "missing", reason: "workspace_copy" },
        { id: "guard-b", state: "unknown" },
      ]);
    }
  });

  it("takes a workspace bundle's id from its name, or its folder's when it has none", () => {
    const state = (files, cfg = {}, base = tmp()) => {
      for (const [file, text] of Object.entries(files)) write(path.join(base, file), text);
      return check(cfg, "guard-a", base)[0].state;
    };
    const at = "workspace/.openclaw/extensions/";
    for (const dir of [".claude-plugin", ".codex-plugin", ".cursor-plugin"]) {
      expect(state({ [at + "x/" + dir + "/plugin.json"]: '{ name: "Guard A" }' })).toBe("missing");
    }
    expect(state({ [at + "guard-a/skills/one/SKILL.md"]: "" })).toBe("missing");
    expect(state({ [at + "guard-a/README.md"]: "" })).toBe("unknown");
    expect(state({ [at + "x/.claude-plugin/plugin.json"]: '{ "name": "other" }' })).toBe("unknown");
    const base = tmp();
    const cfg = (file) => ({ plugins: { load: { paths: [path.join(base, file)] } } });
    const copy = { [at + "x/openclaw.plugin.json"]: '{ "id": "guard-a" }', "tools/other.js": "", "tools/guard-a.js": "" };
    expect(state(copy, cfg("tools/other.js"), base)).toBe("missing");
    expect(state(copy, cfg("tools/guard-a.js"), base)).toBe("unknown");
  });

  it("follows OPENCLAW_WORKSPACE_DIR and a variable in a workspace path", () => {
    const base = tmp();
    makePlugin(path.join(base, "elsewhere", ".openclaw", "extensions"), { id: "guard-a" });
    const previous = process.env.OPENCLAW_WORKSPACE_DIR;
    process.env.OPENCLAW_WORKSPACE_DIR = path.join(base, "elsewhere");
    try {
      expect(check({}, "guard-a", base)[0].state).toBe("missing");
      expect(check({ agents: { defaults: { workspace: "${OPENCLAW_WORKSPACE_DIR}" } } }, "guard-a", base)[0].state).toBe("missing");
      expect(check({ agents: { defaults: { workspace: path.join(base, "live") } } }, "guard-a", base)[0].state).toBe("unknown");
    } finally {
      if (previous === undefined) delete process.env.OPENCLAW_WORKSPACE_DIR;
      else process.env.OPENCLAW_WORKSPACE_DIR = previous;
    }
  });

  it("a malformed token is always missing", () => {
    const { missing } = staticPreflight({ cfg: {}, list: list("guard-a bad!id"), baseDir: tmp() });
    expect(missing).toEqual([{ id: "bad!id", state: "missing", reason: "malformed_id" }]);
  });
});

describe("parseListeningLine reads the ids OpenClaw loaded", () => {
  it("reads the pinned build's line", () => {
    expect(parseListeningLine("2026-11-29T10:00:00.000Z [gateway] http server listening (3 plugins: relay-guard, Telegram, guard-a; 2.1s)")).toEqual({
      ids: ["relay-guard", "telegram", "guard-a"],
    });
    expect(parseListeningLine("http server listening (1 plugin: guard-a; 0.4s)")).toEqual({ ids: ["guard-a"] });
    expect(parseListeningLine("http server listening (0 plugins; 1.0s)")).toEqual({ ids: [] });
  });
  it("returns null for a line that does not carry the list, or whose count disagrees", () => {
    expect(parseListeningLine("http server listening on 127.0.0.1")).toBeNull();
    expect(parseListeningLine("http server listening (2 plugins; 1.0s)")).toBeNull();
    expect(parseListeningLine("")).toBeNull();
  });
});

describe("judging what the running gateway loaded", () => {
  it("judgeLoadedIds: every required id must be in the loaded set", () => {
    expect(judgeLoadedIds({ loadedIds: ["Guard-A", "x"], list: list("guard-a") })).toEqual({ verdict: "active", missing: [] });
    expect(judgeLoadedIds({ loadedIds: ["x"], list: list("guard-a, bad!") })).toEqual({
      verdict: "missing",
      missing: [{ id: "bad!", state: "malformed_id" }, { id: "guard-a", state: "not_loaded" }],
    });
  });
  it("judgePluginsList: only runtime.state active counts, an absent plugin is missing, a malformed answer is unverified", () => {
    const required = list("guard-a, guard-b, guard-c");
    const body = {
      plugins: [
        { id: "guard-a", runtime: { state: "active" } },
        { id: "GUARD-B", runtime: { state: "service-failed", error: "boom" } },
      ],
    };
    expect(judgePluginsList({ body, list: required })).toEqual({
      verdict: "missing",
      missing: [{ id: "guard-b", state: "service-failed" }, { id: "guard-c", state: "absent" }],
    });
    expect(judgePluginsList({ body: { plugins: [{ id: "guard-a", runtime: { state: "active" } }] }, list: list("guard-a") }).verdict).toBe("active");
    expect(judgePluginsList({ body: null, list: required })).toEqual({ verdict: "unverified", missing: [] });
    expect(judgePluginsList({ body: { error: "nope" }, list: required })).toEqual({ verdict: "unverified", missing: [] });
  });

  it("reads the gateway's line about a workspace plugin taken in place of an installed one", () => {
    const line = (winner, loser = "global") =>
      "2026-12-23T15:34:03.911+00:00 [gateway] [plugins] duplicate plugin id detected; " + loser + " plugin will be overridden by " + winner + " plugin (/w/a/index.js); ignored plugin source: /s/a/index.js (plugin=Guard-A, source=/s/a/index.js)";
    const problem = parsePluginProblemLine(line("workspace"));
    expect(problem).toEqual({ pluginId: "guard-a", state: "workspace_copy" });
    expect(parsePluginProblemLine(line("bundled", "workspace"))).toBeNull();
    for (const unclear of [line("workspace").split("(/w/a")[0] + "(/w/a", line("workspace").replace("/s/a/index.js)", "/s/(plugin=b/index.js)")]) {
      const any = parsePluginProblemLine(unclear);
      expect(judgeLoadedIds({ loadedIds: ["guard-a", "guard-b"], blockedHookIds: [{ id: any.pluginId, state: any.state }], list: list("guard-a guard-b") }).missing).toEqual([
        { id: "guard-a", state: "workspace_copy" },
        { id: "guard-b", state: "workspace_copy" },
      ]);
    }
    expect(judgeLoadedIds({ loadedIds: ["guard-a"], blockedHookIds: [{ id: problem.pluginId, state: problem.state }], list: list("guard-a") })).toEqual({
      verdict: "missing",
      missing: [{ id: "guard-a", state: "workspace_copy" }],
    });
  });

  it("judgePluginsList: an active plugin that came from an agent workspace is not the required one", () => {
    const from = (origin) => judgePluginsList({ body: { plugins: [{ id: "guard-a", origin, runtime: { state: "active" } }] }, list: list("guard-a") });
    expect(from("workspace")).toEqual({ verdict: "missing", missing: [{ id: "guard-a", state: "workspace_copy" }] });
    for (const origin of ["config", "global", "bundled"]) expect(from(origin).verdict).toBe("active");
  });

  it("judgePluginsList: fails closed when an active plugin has blocked hooks (OpenClaw 2026.12 diagnostic or structured field)", () => {
    const bodyWarnDiag = {
      plugins: [{ id: "guard-a", state: "enabled", runtime: { state: "active" } }],
      diagnostics: [
        {
          level: "warn",
          pluginId: "guard-a",
          message:
            'typed hook "before_agent_run" blocked because non-bundled plugins need conversation access: declare contracts.conversationAccess ["read"] and approve the plugin\'s capabilities, or set plugins.entries.guard-a.hooks.allowConversationAccess=true',
        },
      ],
    };
    expect(judgePluginsList({ body: bodyWarnDiag, list: list("guard-a") })).toEqual({
      verdict: "missing",
      missing: [{ id: "guard-a", state: "hooks_blocked" }],
    });

    const bodyPromptBlock = {
      plugins: [{ id: "guard-a", runtime: { state: "active" } }],
      registry: {
        diagnostics: [
          {
            level: "warn",
            pluginId: "GUARD-A",
            message: 'typed hook "before_prompt_build" blocked by plugins.entries.guard-a.hooks.allowPromptModification=false',
          },
        ],
      },
    };
    expect(judgePluginsList({ body: bodyPromptBlock, list: list("guard-a") })).toEqual({
      verdict: "missing",
      missing: [{ id: "guard-a", state: "hooks_blocked" }],
    });

    const bodyStructured = {
      plugins: [{ id: "guard-a", runtime: { state: "active" }, blockedHooks: ["before_prompt_build"] }],
    };
    expect(judgePluginsList({ body: bodyStructured, list: list("guard-a") })).toEqual({
      verdict: "missing",
      missing: [{ id: "guard-a", state: "hooks_blocked" }],
    });
  });

  it("judgePluginsList: fails closed when an active plugin has error diagnostics or an error state", () => {
    const bodyDiagError = {
      plugins: [{ id: "guard-a", state: "enabled", runtime: { state: "active" } }],
      diagnostics: [
        { level: "error", pluginId: "guard-a", message: "plugin config invalid" },
      ],
    };
    expect(judgePluginsList({ body: bodyDiagError, list: list("guard-a") })).toEqual({
      verdict: "missing",
      missing: [{ id: "guard-a", state: "diagnostic_error" }],
    });

    const bodyStateError = {
      plugins: [{ id: "guard-a", state: "error", error: "broken manifest", runtime: { state: "active" } }],
    };
    expect(judgePluginsList({ body: bodyStateError, list: list("guard-a") })).toEqual({
      verdict: "missing",
      missing: [{ id: "guard-a", state: "diagnostic_error" }],
    });

    const bodyRuntimeError = {
      plugins: [{ id: "guard-a", runtime: { state: "active", error: "init failed" } }],
    };
    expect(judgePluginsList({ body: bodyRuntimeError, list: list("guard-a") })).toEqual({
      verdict: "missing",
      missing: [{ id: "guard-a", state: "diagnostic_error" }],
    });
  });

  it("judgePluginsList: passes a healthy active plugin with zero blocked hooks and zero errors", () => {
    const bodyHealthy = {
      plugins: [
        { id: "guard-a", state: "enabled", runtime: { state: "active" }, blockedHooks: [] },
        { id: "other-plugin", state: "error", runtime: { state: "active" } },
      ],
      diagnostics: [
        { level: "info", pluginId: "guard-a", message: "loaded cleanly" },
        { level: "warn", pluginId: "guard-a", message: "minor deprecation notice" },
        { level: "warn", pluginId: "guard-a", message: "hook x not blocked" },
        { level: "error", pluginId: "other-plugin", message: "unrelated failure" },
      ],
    };
    expect(judgePluginsList({ body: bodyHealthy, list: list("guard-a") })).toEqual({
      verdict: "active",
      missing: [],
    });
  });

  it("parseBlockedHookDiagnosticLine parses OpenClaw 2026.12 gateway plugin log lines and feeds judgeLoadedIds / judgePluginsList", () => {
    // Exact formats emitted by pinned OpenClaw 2026.12.4 server-plugin-bootstrap + subsystem logger
    // including compact ISO numeric offsets (+00:00 / -07:00), pretty HH:MM:SS, ANSI, and JSON console styles.
    const compactOffsetLine =
      '2026-12-09T17:21:47.123+00:00 [gateway] [plugins] typed hook "before_prompt_build" blocked by plugins.entries.guard-a.hooks.allowPromptModification=false (plugin=guard-a, source=/data/guard-a/index.js)';
    const negativeOffsetLine =
      '2026-12-09T09:21:47.123-08:00 [gateway] [plugins] typed hook "before_prompt_build" blocked by plugins.entries.guard-a.hooks.allowPromptModification=false (plugin=guard-a, source=/data/guard-a/index.js)';
    const prettyTimeLine =
      '17:21:47 [gateway] [plugins] typed hook "before_agent_run" blocked by plugins.entries.guard-a.hooks.allowConversationAccess=false (plugin=guard-a)';
    const ansiConvoLine =
      '\x1b[90m2026-12-09T17:21:47.123+00:00\x1b[39m \x1b[36m[gateway]\x1b[39m [plugins] typed hook "message_received" blocked because non-bundled plugins need conversation access: declare contracts.conversationAccess ["read"] (plugin=Relay-Guard)';
    const jsonLine = JSON.stringify({
      time: "2026-12-09T17:21:47.123Z",
      level: "warn",
      message: '[plugins] typed hook "before_prompt_build" blocked by plugins.entries.guard-a.hooks.allowPromptModification=false (plugin=guard-a, source=/data/guard-a/index.js)',
    });
    expect(parseBlockedHookDiagnosticLine(compactOffsetLine)).toEqual({
      pluginId: "guard-a",
      hookName: "before_prompt_build",
    });
    expect(parseBlockedHookDiagnosticLine(negativeOffsetLine)).toEqual({
      pluginId: "guard-a",
      hookName: "before_prompt_build",
    });
    expect(parseBlockedHookDiagnosticLine(prettyTimeLine)).toEqual({
      pluginId: "guard-a",
      hookName: "before_agent_run",
    });
    expect(parseBlockedHookDiagnosticLine(ansiConvoLine)).toEqual({
      pluginId: "relay-guard",
      hookName: "message_received",
    });
    expect(parseBlockedHookDiagnosticLine(jsonLine)).toEqual({
      pluginId: "guard-a",
      hookName: "before_prompt_build",
    });
    expect(parseBlockedHookDiagnosticLine("[plugins] hook x not blocked (plugin=guard-a)")).toBeNull();
    // Anchored start/end prevents mid-line untrusted text from spoofing a blocked-hook hold.
    expect(
      parseBlockedHookDiagnosticLine(
        'user message: [plugins] typed hook "before_prompt_build" blocked (plugin=guard-a)',
      ),
    ).toBeNull();

    expect(
      judgeLoadedIds({
        loadedIds: ["guard-a", "telegram"],
        blockedHookIds: ["guard-a"],
        list: list("guard-a"),
      }),
    ).toEqual({
      verdict: "missing",
      missing: [{ id: "guard-a", state: "hooks_blocked" }],
    });

    // Even when plugins.list omits live registry diagnostics (OpenClaw 2026.12.4 contract),
    // passing blockedHookIds captured from gateway logs fails closed.
    expect(
      judgePluginsList({
        body: { plugins: [{ id: "guard-a", state: "enabled", runtime: { state: "active" } }] },
        blockedHookIds: ["guard-a"],
        list: list("guard-a"),
      }),
    ).toEqual({
      verdict: "missing",
      missing: [{ id: "guard-a", state: "hooks_blocked" }],
    });

    expect(
      findUnhealthyAllowlistedPlugins({
        body: null,
        cfg: { plugins: { allow: ["guard-a", "telegram"] } },
        blockedHookIds: ["guard-a"],
      }),
    ).toEqual([{ id: "guard-a", state: "hooks_blocked" }]);
  });

  it("findUnhealthyAllowlistedPlugins reports allowlisted plugins in error or with blocked hooks", () => {
    const body = {
      plugins: [
        { id: "healthy-p", state: "enabled", runtime: { state: "active" } },
        { id: "blocked-p", state: "enabled", runtime: { state: "active" } },
        { id: "broken-p", state: "error", error: "secret=xyz", runtime: { state: "active" } },
        { id: "unlisted-p", state: "error", runtime: { state: "active" } },
      ],
      diagnostics: [
        { level: "warn", pluginId: "blocked-p", message: 'typed hook "before_prompt_build" blocked by policy' },
      ],
    };
    expect(
      findUnhealthyAllowlistedPlugins({
        body,
        cfg: { plugins: { allow: ["healthy-p", "blocked-p", "broken-p"] } },
      }),
    ).toEqual([
      { id: "blocked-p", state: "hooks_blocked" },
      { id: "broken-p", state: "diagnostic_error" },
    ]);
  });
});

describe("computeInputHash changes when a fix lands", () => {
  it("moves with the plugin's files, its config entry and the OpenClaw version, and not otherwise", () => {
    const base = tmp();
    const root = makePlugin(base, { id: "guard-a" });
    const cfg = { plugins: { load: { paths: [root] }, entries: { "guard-a": { enabled: true } } } };
    const hash = (overrides = {}) => computeInputHash({ cfg, list: list("guard-a"), openclawVersion: "2026.11.10", fsImpl: fs, baseDir: base, ...overrides });
    const first = hash();
    expect(hash()).toBe(first);
    write(path.join(root, "index.js"), "export default { fixed: true };\n");
    const afterFile = hash();
    expect(afterFile).not.toBe(first);
    expect(hash({ cfg: { ...cfg, plugins: { ...cfg.plugins, entries: { "guard-a": { enabled: true, config: { x: 1 } } } } } })).not.toBe(afterFile);
    expect(hash({ openclawVersion: "2026.11.11" })).not.toBe(afterFile);
  });
});

it("describeMissing names each plugin and why, never a plugin's own error text", () => {
  expect(describeMissing([{ id: "guard-a", state: "missing", reason: "entry_file_missing" }, { id: "guard-b", state: "service-failed", error: "boom" }])).toBe(
    "guard-a (entry_file_missing), guard-b (service-failed)",
  );
});
