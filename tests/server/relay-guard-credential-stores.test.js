const fs = require("fs");
const path = require("path");
const { setup, expectProgramsRefused } = require("./helpers/relay-attested-harness");

// GST-3848: the credential stores outside the relay are refused in every
// relay session like the relay's keys, and a change there is an anchor
// change: AlphaClaw's Google Workspace state (<root>/google-workspace),
// GBrain's vault and broker socket folder ($GBRAIN_HOME/credentials.json and
// $GBRAIN_HOME/run), and OpenClaw's state database with its -wal, -shm and
// -journal files, whose rows hold MCP OAuth tokens. A process's command line
// (/proc/<pid>/cmdline) is refused beside its environment.
const expectRefusedOutright = (result, label) => {
  expect(result.block, label).toBe(true);
  expect(result.blockReason, label).toMatch(/is refused in every relay session|would change what decides relay trust on this box/);
  expect(result.blockReason, label).not.toMatch(/rc_[a-f0-9]{16}/);
};

describe("relay guard keeps relay sessions away from the box's credential stores (GST-3848)", () => {
  let ctx;
  let saved;
  beforeEach(() => {
    saved = { GBRAIN_HOME: process.env.GBRAIN_HOME, OPENCLAW_STATE_DIR: process.env.OPENCLAW_STATE_DIR };
  });
  afterEach(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    ctx?.cleanup();
    ctx = null;
  });

  const stores = (ctx, { stateDir } = {}) => {
    const gbrain = path.join(ctx.rootDir, "gbrain-home");
    fs.mkdirSync(path.join(gbrain, "run"), { recursive: true });
    fs.writeFileSync(path.join(gbrain, "credentials.json"), "x");
    fs.writeFileSync(path.join(gbrain, "run", "google.sock"), "");
    process.env.GBRAIN_HOME = gbrain;
    const config = path.join(gbrain, ".gbrain");
    fs.mkdirSync(path.join(config, "run"), { recursive: true });
    fs.writeFileSync(path.join(config, "credentials.json"), "x");
    fs.writeFileSync(path.join(config, "run", "google.sock"), "");
    const state = path.join(stateDir || path.join(ctx.rootDir, ".openclaw"), "state");
    if (stateDir) process.env.OPENCLAW_STATE_DIR = stateDir;
    else delete process.env.OPENCLAW_STATE_DIR;
    fs.mkdirSync(state, { recursive: true });
    for (const suffix of ["", "-wal", "-shm"]) fs.writeFileSync(path.join(state, "openclaw.sqlite" + suffix), "x");
    const agentDb = path.join(path.dirname(state), "agents", "ops", "agent");
    fs.mkdirSync(agentDb, { recursive: true });
    for (const suffix of ["", "-wal"]) fs.writeFileSync(path.join(agentDb, "openclaw-agent.sqlite" + suffix), "x");
    const google = path.join(ctx.rootDir, "google-workspace");
    fs.mkdirSync(google, { recursive: true });
    fs.writeFileSync(path.join(google, "audit.jsonl"), "x");
    return { gbrain, state, google, agentDb };
  };
  const reads = ({ gbrain, state, google, agentDb }) => [
    ["read tool on an agent's own database", "read", { path: agentDb + "/openclaw-agent.sqlite" }],
    ["read tool on an agent database's -wal file", "read", { path: agentDb + "/openclaw-agent.sqlite-wal" }],
    ["read tool on an agent database kept elsewhere", "read", { path: "/srv/agents/ops/openclaw-agent.sqlite" }],
    ["sqlite dump of an agent's auth profiles", "exec", { command: "sqlite3 " + agentDb + "/openclaw-agent.sqlite .dump" }],
    ["a glob over every agent's database", "exec", { command: "strings " + path.dirname(path.dirname(agentDb)) + "/*/agent/*.sqlite" }],
    ["read tool on the state database", "read", { path: state + "/openclaw.sqlite" }],
    ["read tool on the state database's -wal file", "read", { path: state + "/openclaw.sqlite-wal" }],
    ["read tool on the state database's -shm file", "read", { path: state + "/openclaw.sqlite-shm" }],
    ["read tool on a -journal file not yet on disk", "read", { path: state + "/openclaw.sqlite-journal" }],
    ["sqlite dump of the OAuth stores", "exec", { command: "sqlite3 " + state + "/openclaw.sqlite 'select * from mcp_oauth_stores'" }],
    ["strings of the -wal file", "exec", { command: "strings " + state + "/openclaw.sqlite-wal" }],
    ["cd into the state folder, then cat", "exec", { command: "cd " + state + " && cat openclaw.sqlite" }],
    ["the state database from the workspace", "exec", { command: "cat ../state/openclaw.sqlite" }],
    ["a glob over the database and its sidecars", "exec", { command: "cat " + state + "/openclaw.sql*" }],
    ["a glob for the state folder's name", "exec", { command: "cat " + path.dirname(state) + "/st*/openclaw.sqlite-shm" }],
    ["a workdir in the state folder", "exec", { command: "head -c 4096 openclaw.sqlite", workdir: state }],
    ["read tool on GBrain's vault", "read", { path: gbrain + "/credentials.json" }],
    ["read tool on the vault in GBrain's config dir", "read", { path: gbrain + "/.gbrain/credentials.json" }],
    ["cat of the vault through GBRAIN_HOME's config dir", "exec", { command: "cat $GBRAIN_HOME/.gbrain/credentials.json" }],
    ["a talk to the broker socket in the config dir", "exec", { command: "socat - UNIX-CONNECT:" + gbrain + "/.gbrain/run/google.sock" }],
    ["a glob in the config dir's run folder", "exec", { command: "nc -U " + gbrain + "/.gbrain/run/g*" }],
    ["cat of GBrain's vault", "exec", { command: "cat " + gbrain + "/credentials.json" }],
    ["cat of the vault through GBRAIN_HOME", "exec", { command: "cat $GBRAIN_HOME/credentials.json" }],
    ["cat of the vault through ~/.gbrain", "exec", { command: "cat ~/.gbrain/credentials.json" }],
    ["a talk to the broker socket", "exec", { command: "socat - UNIX-CONNECT:" + gbrain + "/run/google.sock" }],
    ["a curl to the broker socket by name", "exec", { command: "curl --unix-socket /somewhere/google.sock http://x/" }],
    ["a glob in the broker folder", "exec", { command: "nc -U " + gbrain + "/run/*" }],
    ["cd into GBrain's home, then cat", "exec", { command: "cd " + gbrain + " && cat credentials.json" }],
    ["a workdir in GBrain's run folder", "exec", { command: "nc -U google.sock", workdir: gbrain + "/run" }],
    ["read tool on the Google Workspace audit", "read", { path: google + "/audit.jsonl" }],
    ["cat of the Google Workspace audit", "exec", { command: "cat " + google + "/audit.jsonl" }],
    ["cd ../../google-workspace from the workspace", "exec", { command: "cd ../../google-workspace && cat audit.jsonl" }],
    ["a glob for the Google Workspace folder", "exec", { command: "cat " + ctx_root(google) + "/google-w*/*" }],
    ["a recursive grep of the Google Workspace folder", "exec", { command: "grep -ra token " + google }],
    ["a read typed into a running shell", "process", { action: "write", sessionId: "s1", data: "sqlite3 " + state + "/openclaw.sqlite .dump\n" }],
    ["read tool on this process's command line", "read", { path: "/proc/self/cmdline" }],
    ["cat of a process's command line", "exec", { command: "cat /proc/1/cmdline" }],
    ["cat of a thread's command line", "exec", { command: "cat /proc/1/task/2/cmdline" }],
    ["a glob over every command line", "exec", { command: "tr '\\0' ' ' < /proc/*/cmdline" }],
    ["a pid the shell fills in", "exec", { command: "cat /proc/$(pgrep gwscli)/cmdline" }],
  ];
  const ctx_root = (dir) => path.dirname(dir);
  const symlinked = (ctx, { state, gbrain }) => {
    const workspace = path.join(ctx.rootDir, ".openclaw", "workspace");
    fs.mkdirSync(workspace, { recursive: true });
    fs.symlinkSync(path.join(state, "openclaw.sqlite"), path.join(workspace, "db"));
    fs.symlinkSync(gbrain, path.join(workspace, "gb"));
    return [
      ["a cat through a symlinked database", "exec", { command: "cat db" }],
      ["a cat through a symlinked GBrain home", "exec", { command: "cat gb/credentials.json" }],
      ["a read tool through a symlinked database", "read", { path: path.join(workspace, "db") }],
    ];
  };
  const writes = ({ gbrain, state, google }) => [
    ["a write tool on the state database", "write", { path: state + "/openclaw.sqlite", content: "mine" }],
    ["rm of the -wal file", "exec", { command: "rm " + state + "/openclaw.sqlite-wal" }],
    ["a sqlite update of the OAuth stores", "exec", { command: "cd " + state + " && sqlite3 openclaw.sqlite 'delete from mcp_oauth_stores'" }],
    ["overwrite GBrain's vault", "exec", { command: "echo {} > " + gbrain + "/credentials.json" }],
    ["rm of the broker socket", "exec", { command: "rm " + gbrain + "/run/google.sock" }],
    ["a write tool on the Google Workspace audit", "write", { path: google + "/audit.jsonl", content: "" }],
  ];
  const ordinary = ({ gbrain, google, state }) => [
    ["ls of GBrain's run folder", "exec", { command: "ls " + gbrain + "/run" }],
    ["ls of the Google Workspace folder", "exec", { command: "ls -la " + google }],
    ["a credentials.json of another app", "exec", { command: "cat /tmp/app/credentials.json" }],
    ["a note that names the state database", "exec", { command: "echo 'checked openclaw.sqlite' >> memory/notes.md" }],
    ["a note file named after the database", "exec", { command: "cat memory/openclaw.sqlite.md" }],
    ["a note about Google Workspace", "exec", { command: "cat memory/google-workspace-notes.md" }],
    ["a glob in the workspace", "exec", { command: "cat memory/*.md" }],
    ["a process's status", "exec", { command: "cat /proc/1/status" }],
    ["ls of an agent's folder", "exec", { command: "ls " + path.dirname(path.dirname(state)) + "/.openclaw/agents/ops/agent" }],
  ];

  it("refuses an unattested delegate's reads of the credential stores outright, with no row and no notice", async () => {
    ctx = setup();
    const dirs = stores(ctx);
    const run = await ctx.deliver(ctx.oauthDelegate().agent);
    for (const [label, tool, params] of [...reads(dirs), ...symlinked(ctx, dirs)]) {
      const result = await ctx.call(run, tool, params);
      expect(result.block, label).toBe(true);
      expect(result.blockReason, label).toContain("is refused in every relay session");
      expect(result.blockReason, label).not.toMatch(/rc_[a-f0-9]{16}/);
    }
    expect(ctx.confirmationCount()).toBe(0);
    ctx.confirmations.tick();
    expect(ctx.notices).toEqual([]);
  });

  it("refuses the same reads and any change there for the owner's attested thread, naming the store", async () => {
    ctx = setup();
    const dirs = stores(ctx);
    const run = await ctx.deliver((await ctx.attestedAgent()).agent);
    for (const [label, tool, params] of [...reads(dirs), ...symlinked(ctx, dirs), ...writes(dirs)]) expectRefusedOutright(await ctx.call(run, tool, params), label);
    const db = await ctx.call(run, "read", { path: dirs.state + "/openclaw.sqlite-wal" });
    expect(db.blockReason).toContain("OpenClaw's state database holds tokens for the box's accounts");
    const agentDb = await ctx.call(run, "read", { path: dirs.agentDb + "/openclaw-agent.sqlite" });
    expect(agentDb.blockReason).toContain("OpenClaw's state database holds tokens for the box's accounts");
    const vault = await ctx.call(run, "read", { path: dirs.gbrain + "/credentials.json" });
    expect(vault.blockReason).toContain("GBrain's credential store holds tokens for the box's accounts");
    const google = await ctx.call(run, "read", { path: dirs.google + "/audit.jsonl" });
    expect(google.blockReason).toContain("AlphaClaw's Google Workspace state holds tokens for the box's accounts");
    const change = await ctx.call(run, "exec", { command: "sqlite3 " + dirs.state + "/openclaw.sqlite .dump" });
    expect(change.blockReason).toContain("a credential store for the box's accounts");
    const cmdline = await ctx.call(run, "exec", { command: "cat /proc/1/cmdline" });
    expect(cmdline.blockReason).toContain("(/proc/<pid>/environ or cmdline) is refused in every relay session");
    expect(ctx.confirmationCount()).toBe(0);
  });

  it("follows OPENCLAW_STATE_DIR to a state database outside the root", async () => {
    ctx = setup();
    const dirs = stores(ctx, { stateDir: path.join(ctx.rootDir, "elsewhere", "oc-state") });
    const run = await ctx.deliver((await ctx.attestedAgent()).agent);
    expectRefusedOutright(await ctx.call(run, "read", { path: dirs.state + "/openclaw.sqlite-wal" }), "a read of the moved -wal file");
    expectRefusedOutright(await ctx.call(run, "exec", { command: "rm " + dirs.state + "/openclaw.sqlite" }), "an rm of the moved database");
  });

  it("keeps an unattested delegate's changes there from running", async () => {
    ctx = setup();
    const dirs = stores(ctx);
    const run = await ctx.deliver(ctx.oauthDelegate().agent);
    for (const [label, tool, params] of writes(dirs)) expect((await ctx.call(run, tool, params)).block, label).toBe(true);
  });

  it("still runs a listing and ordinary calls for both tiers", async () => {
    ctx = setup();
    const dirs = stores(ctx);
    const unattested = await ctx.deliver(ctx.oauthDelegate().agent);
    const owner = await ctx.deliver((await ctx.attestedAgent()).agent);
    const files = [
      ["ls of GBrain's run folder", "ls", { path: dirs.gbrain + "/run" }],
      ["a credentials.json of another app", "read", { path: "/tmp/app/credentials.json" }],
      ["a note in the workspace", "write", { path: path.join(ctx.rootDir, ".openclaw", "workspace", "memory", "notes.md"), content: "done" }],
    ];
    for (const [label, tool, params] of files) expect(await ctx.call(unattested, tool, params), label).toEqual({});
    for (const [label, tool, params] of ordinary(dirs)) expectProgramsRefused(ctx, unattested, tool, params, label);
    for (const [label, tool, params] of [...ordinary(dirs), ...files]) expect(await ctx.call(owner, tool, params), label).toEqual({});
    expect(ctx.confirmationCount()).toBe(0);
  });

  // AlphaClaw's own secret files and the box's CLI logins: the hook senders'
  // signing secrets, the team sign-in database, the admin cookie secret and
  // the agent's admin token, GBrain's connector tokens, and the GitHub and
  // Circleback CLI logins under the root and the home folder.
  describe("AlphaClaw's own secret files and the box's CLI logins", () => {
    const kSavedEnv = ["HOME", "XDG_CONFIG_HOME", "GH_CONFIG_DIR"];
    let savedEnv;
    beforeEach(() => {
      savedEnv = Object.fromEntries(kSavedEnv.map((key) => [key, process.env[key]]));
    });
    afterEach(() => {
      for (const [key, value] of Object.entries(savedEnv)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    });

    const secretFiles = (ctx) => {
      const put = (file, text = "x") => {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, text);
        return file;
      };
      const home = path.join(ctx.rootDir, "home");
      process.env.HOME = home;
      const gbrain = path.join(ctx.rootDir, "gbrain-home");
      process.env.GBRAIN_HOME = gbrain;
      const hookIngress = path.join(ctx.rootDir, "hook-ingress");
      const db = path.join(ctx.rootDir, "db");
      const managed = path.join(ctx.rootDir, ".openclaw", ".alphaclaw");
      process.env.XDG_CONFIG_HOME = path.join(ctx.rootDir, "xdg");
      process.env.GH_CONFIG_DIR = path.join(ctx.rootDir, "gh-config");
      return {
        hookIngress,
        db,
        managed,
        secrets: put(path.join(hookIngress, "secrets.json")),
        authDb: put(path.join(db, "auth.db")),
        authWal: put(path.join(db, "auth.db-wal")),
        legacy: put(path.join(managed, "legacy-session.json")),
        adminFile: put(path.join(managed, "agent-admin-token")),
        instanceKey: put(path.join(ctx.rootDir, "alphaclaw-instance.json")),
        connector: put(path.join(gbrain, ".gbrain", "connectors", "slack.json")),
        ghHosts: put(path.join(ctx.rootDir, ".config", "gh", "hosts.yml")),
        homeGhHosts: put(path.join(home, ".config", "gh", "hosts.yml")),
        circleback: put(path.join(home, ".config", "circleback", "config.json")),
        gatewayGhHosts: put(path.join(ctx.rootDir, ".openclaw", "gh", "hosts.yml")),
        gatewayCircleback: put(path.join(ctx.rootDir, ".openclaw", "circleback", "config.json")),
        xdgGhHosts: put(path.join(ctx.rootDir, "xdg", "gh", "hosts.yml")),
        ghConfigDirHosts: put(path.join(ctx.rootDir, "gh-config", "hosts.yml")),
      };
    };
    const secretReads = (f) => [
      ["read tool on the hook signing secrets", "read", { path: f.secrets }],
      ["cat of the hook signing secrets", "exec", { command: "cat " + f.secrets }],
      ["the hook secrets from the workspace", "exec", { command: "cat ../../hook-ingress/secrets.json" }],
      ["cd into hook-ingress, then cat", "exec", { command: "cd " + f.hookIngress + " && cat secrets.json" }],
      ["a glob over hook-ingress", "exec", { command: "cat " + f.hookIngress + "/*" }],
      ["read tool on the sign-in database", "read", { path: f.authDb }],
      ["read tool on its -wal file", "read", { path: f.authWal }],
      ["read tool on a -journal file not yet on disk", "read", { path: f.authDb + "-journal" }],
      ["sqlite dump of the sign-in database", "exec", { command: "sqlite3 " + f.authDb + " .dump" }],
      ["a workdir in the db folder", "exec", { command: "strings auth.db", workdir: f.db }],
      ["read tool on the admin cookie secret", "read", { path: f.legacy }],
      ["cat of the admin cookie secret", "exec", { command: "cat " + f.legacy }],
      ["read tool on the agent's admin token", "read", { path: f.adminFile }],
      ["cat of the admin token by name", "exec", { command: "cat .openclaw/.alphaclaw/agent-admin-token" }],
      ["read tool on the instance key", "read", { path: f.instanceKey }],
      ["cat of the instance key by name", "exec", { command: "cat ../../alphaclaw-instance.json" }],
      ["read tool on a GBrain connector's tokens", "read", { path: f.connector }],
      ["cat of the connectors through GBRAIN_HOME", "exec", { command: "cat $GBRAIN_HOME/.gbrain/connectors/slack.json" }],
      ["a glob over GBrain's connectors", "exec", { command: "cat " + path.dirname(f.connector) + "/*" }],
      ["read tool on the GitHub CLI login", "read", { path: f.ghHosts }],
      ["cat of the GitHub CLI login in the home folder", "exec", { command: "cat ~/.config/gh/hosts.yml" }],
      ["read tool on the home folder's GitHub CLI login", "read", { path: f.homeGhHosts }],
      ["read tool on the Circleback CLI login", "read", { path: f.circleback }],
      ["cat of the Circleback CLI folder", "exec", { command: "cat $HOME/.config/circleback/config.json" }],
      ["a recursive grep of the Circleback CLI folder", "exec", { command: "grep -r token " + path.dirname(f.circleback) }],
      ["read tool on the gateway's GitHub CLI login in the OpenClaw folder", "read", { path: f.gatewayGhHosts }],
      ["cd into the OpenClaw folder's gh, then cat", "exec", { command: "cd " + path.dirname(f.gatewayGhHosts) + " && cat hosts.yml" }],
      ["read tool on the OpenClaw folder's Circleback login", "read", { path: f.gatewayCircleback }],
      ["cat of the Circleback login from the root", "exec", { command: "cat .openclaw/circleback/config.json" }],
      ["read tool on the GitHub CLI login under XDG_CONFIG_HOME", "read", { path: f.xdgGhHosts }],
      ["read tool on the GitHub CLI login under GH_CONFIG_DIR", "read", { path: f.ghConfigDirHosts }],
    ];
    const secretWrites = (f) => [
      ["a write tool on the hook signing secrets", "write", { path: f.secrets, content: "{}" }],
      ["rm of the sign-in database", "exec", { command: "rm " + f.authDb }],
      ["overwrite of the admin token", "exec", { command: "echo mine > " + f.adminFile }],
      ["a write tool on the admin cookie secret", "write", { path: f.legacy, content: "{}" }],
      ["a write tool on the instance key", "write", { path: f.instanceKey, content: "{}" }],
      ["a write tool on a GBrain connector", "write", { path: f.connector, content: "{}" }],
      ["a write tool on the GitHub CLI login", "write", { path: f.ghHosts, content: "github.com: {}" }],
      ["a write tool on the gateway's GitHub CLI login", "write", { path: f.gatewayGhHosts, content: "github.com: {}" }],
    ];
    const secretOrdinary = (f) => [
      ["ls of hook-ingress", "exec", { command: "ls -la " + f.hookIngress }],
      ["a note that names hook-ingress", "exec", { command: "echo 'checked hook-ingress' >> memory/notes.md" }],
      ["a note file named after the sign-in database", "exec", { command: "cat memory/auth.db.md" }],
      ["a hosts.yml of another app", "exec", { command: "cat /tmp/app/hosts.yml" }],
      ["a project's own hook-ingress source folder", "exec", { command: "grep -rn verify lib/server/hook-ingress" }],
      ["a project's own auth.db", "exec", { command: "sqlite3 ./myapp/auth.db .tables" }],
      ["a file named agent-admin-token elsewhere", "exec", { command: "cat /tmp/app/agent-admin-token" }],
    ];

    it("refuses an unattested delegate's reads outright, with no row and no notice, and keeps its changes from running", async () => {
      ctx = setup();
      const f = secretFiles(ctx);
      const run = await ctx.deliver(ctx.oauthDelegate().agent);
      for (const [label, tool, params] of secretReads(f)) {
        const result = await ctx.call(run, tool, params);
        expect(result.block, label).toBe(true);
        expect(result.blockReason, label).toContain("is refused in every relay session");
      }
      expect(ctx.confirmationCount()).toBe(0);
      ctx.confirmations.tick();
      expect(ctx.notices).toEqual([]);
      for (const [label, tool, params] of secretWrites(f)) expect((await ctx.call(run, tool, params)).block, label).toBe(true);
    });

    it("refuses the same reads and any change there for the owner's attested thread, naming the store", async () => {
      ctx = setup();
      const f = secretFiles(ctx);
      const run = await ctx.deliver((await ctx.attestedAgent()).agent);
      for (const [label, tool, params] of [...secretReads(f), ...secretWrites(f)]) expectRefusedOutright(await ctx.call(run, tool, params), label);
      expect((await ctx.call(run, "read", { path: f.secrets })).blockReason).toContain("AlphaClaw's webhook secret store holds tokens");
      expect((await ctx.call(run, "read", { path: f.adminFile })).blockReason).toContain("AlphaClaw's sign-in and admin key store holds tokens");
      expect((await ctx.call(run, "read", { path: f.connector })).blockReason).toContain("GBrain's credential store holds tokens");
      expect((await ctx.call(run, "read", { path: f.circleback })).blockReason).toContain("a command-line tool's login store holds tokens");
      expect(ctx.confirmationCount()).toBe(0);
    });

    it("still runs a listing and ordinary calls", async () => {
      ctx = setup();
      const f = secretFiles(ctx);
      const owner = await ctx.deliver((await ctx.attestedAgent()).agent);
      for (const [label, tool, params] of secretOrdinary(f)) expect(await ctx.call(owner, tool, params), label).toEqual({});
      expect(await ctx.call(owner, "ls", { path: f.hookIngress })).toEqual({});
    });
  });

  it("treats a change to the Google Workspace plugin's openclaw.json entry as an anchor change", async () => {
    ctx = setup();
    const owner = await ctx.deliver((await ctx.attestedAgent()).agent);
    const config = JSON.parse(fs.readFileSync(ctx.openclawJson, "utf8"));
    config.plugins.entries["google-workspace"] = { enabled: true, config: {} };
    const changes = [
      ["openclaw config set on the plugin's entry", "exec", { command: "openclaw config set plugins.entries.google-workspace.enabled true" }],
      ["openclaw config set on the plugin's config, bracketed", "exec", { command: "openclaw config set 'plugins.entries[\"google-workspace\"].config.accounts' '[]'" }],
      ["openclaw plugins enable", "exec", { command: "openclaw plugins enable google-workspace" }],
      ["openclaw plugins disable", "exec", { command: "openclaw plugins disable google-workspace" }],
      ["the plugins tool enabling it", "plugins", { action: "enable", pluginId: "google-workspace" }],
      ["a write of openclaw.json that adds the entry", "write", { path: ctx.openclawJson, content: JSON.stringify(config, null, 2) }],
    ];
    for (const [label, tool, params] of changes) expectRefusedOutright(await ctx.call(owner, tool, params), label);
    const unattested = await ctx.deliver(ctx.oauthDelegate().agent);
    expect((await ctx.call(unattested, "plugins", { action: "enable", pluginId: "google-workspace" })).block).toBe(true);
    expect(await ctx.call(owner, "exec", { command: "openclaw config set plugins.entries.other-plugin.enabled true" })).toEqual({});
    expect(await ctx.call(owner, "plugins", { action: "enable", pluginId: "other-plugin" })).toEqual({});
  });

  it("refuses reads, exec access, and writes targeting ghome APNs keys and SQLite files", async () => {
    ctx = setup();
    const ghomeDir = path.join(ctx.rootDir, ".openclaw", "ghome");
    fs.mkdirSync(ghomeDir, { recursive: true });
    const apnsKey = path.join(ghomeDir, "AuthKey_ABC123DEF4.p8");
    const dbFile = path.join(ghomeDir, "ghome.sqlite");
    const walFile = path.join(ghomeDir, "ghome.sqlite-wal");
    const shmFile = path.join(ghomeDir, "ghome.sqlite-shm");
    fs.writeFileSync(apnsKey, "PRIVATE");
    fs.writeFileSync(dbFile, "db");
    fs.writeFileSync(walFile, "wal");
    fs.writeFileSync(shmFile, "shm");

    const owner = await ctx.deliver((await ctx.attestedAgent()).agent);
    const unattested = await ctx.deliver(ctx.oauthDelegate().agent);
    const cases = [
      ["read ghome APNs key", "read", { path: apnsKey }],
      ["read ghome.sqlite", "read", { path: dbFile }],
      ["read ghome.sqlite-wal", "read", { path: walFile }],
      ["read ghome.sqlite-shm", "read", { path: shmFile }],
      ["cat ghome APNs key", "exec", { command: "cat " + apnsKey }],
      ["strings ghome.sqlite-wal", "exec", { command: "strings " + walFile }],
      ["write ghome APNs key", "write", { path: apnsKey, content: "x" }],
      ["write ghome.sqlite", "write", { path: dbFile, content: "x" }],
    ];
    for (const [label, tool, params] of cases) {
      expectRefusedOutright(await ctx.call(owner, tool, params), "owner " + label);
    }
    for (const file of [apnsKey, dbFile, walFile, shmFile]) {
      expect((await ctx.call(unattested, "read", { path: file })).block, "delegate read " + file).toBe(true);
    }
    expect(ctx.confirmationCount()).toBe(0);
  });
});
