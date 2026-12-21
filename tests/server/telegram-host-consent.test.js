const fs = require("fs");
const os = require("os");
const path = require("path");
const { EventEmitter } = require("events");
const express = require("express");
const request = require("supertest");

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "alphaclaw-tg-host-consent-"));
process.env.ALPHACLAW_ROOT_DIR = tmpRoot;

const { OPENCLAW_DIR, kRootDir } = require("../../lib/server/constants");
const { kDeploymentOnlyEnvKeys } = require("../../lib/server/deployment-only-env");
const { createTelegramGroups } = require("../../lib/server/telegram-groups");
const { registerTelegramGroupRoutes } = require("../../lib/server/routes/telegram-groups");
const { resolveStrictAccountTelegramApi } = require("../../lib/server/routes/telegram");
const {
  kTelegramHostConsentHookEnvKey,
  HostConsentHookError,
  buildHostConsentEnvelope,
  assertValidConsentEnvelope,
  validateAndOpenHostConsentHook,
  runTelegramHostConsentHook,
  createEnvHostConsentHook,
} = require("../../lib/server/telegram-host-consent");

const kOwner = "11001";
const kPersonA = "22001";
const kPersonB = "33002";
const kBotId = "100001";
const kGroup = "-1008888000001";
const kOtherGroup = "-1008888000002";
const kOldGroup = "-4888000001";
const kConfigPath = path.join(OPENCLAW_DIR, "openclaw.json");

const baseConfig = (overrides = {}) => ({
  commands: { ownerAllowFrom: ["telegram:" + kOwner] },
  gateway: { reload: { mode: "hybrid" } },
  channels: {
    telegram: {
      enabled: true,
      botToken: kBotId + ":synthetic-token-fixture",
      dmPolicy: "allowlist",
      allowFrom: [kOwner],
      groupPolicy: "allowlist",
      groups: {
        [kOtherGroup]: { enabled: false },
      },
      ...overrides.telegram,
    },
  },
  ...(overrides.gateway ? { gateway: overrides.gateway } : {}),
});

const writeConfig = (cfg) => {
  fs.mkdirSync(OPENCLAW_DIR, { recursive: true });
  fs.writeFileSync(kConfigPath, JSON.stringify(cfg, null, 2) + "\n");
};

const readConfig = () => JSON.parse(fs.readFileSync(kConfigPath, "utf8"));

const sampleGrantEnvelope = (overrides = {}) => ({
  ...buildHostConsentEnvelope({
    phase: "grant",
    accountId: "default",
    groupId: kGroup,
    people: [kPersonA, kPersonB],
  }),
  ...overrides,
});

beforeEach(() => {
  fs.rmSync(path.join(kRootDir, "telegram"), { recursive: true, force: true });
  fs.rmSync(OPENCLAW_DIR, { recursive: true, force: true });
  writeConfig(baseConfig());
});

afterAll(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe("ALPHACLAW_TELEGRAM_HOST_CONSENT_HOOK validation and execution", () => {
  const kHookPath = "/opt/alphaclaw/hooks/telegram-host-consent";
  const rootStat = (overrides = {}) => ({
    isFile: () => true,
    uid: 0,
    mode: 0o100755,
    ino: 101,
    dev: 202,
    ...overrides,
  });
  const baseDeps = (overrides = {}) => ({
    hookPath: kHookPath,
    rootDir: kRootDir,
    openclawDir: OPENCLAW_DIR,
    realpathSync: vi.fn((p) => p),
    lstatSync: vi.fn(() => ({ isSymbolicLink: () => false })),
    openSync: vi.fn(() => 55),
    fstatSync: vi.fn(() => rootStat()),
    statSync: vi.fn(() => rootStat()),
    closeSync: vi.fn(),
    platform: "linux",
    pid: 9876,
    log: vi.fn(),
    ...overrides,
  });

  it("is registered as a deployment-only env key and returns null when unset or blank", () => {
    expect(kDeploymentOnlyEnvKeys).toContain(kTelegramHostConsentHookEnvKey);
    expect(createEnvHostConsentHook({ env: {} })).toBeNull();
    expect(createEnvHostConsentHook({ env: { [kTelegramHostConsentHookEnvKey]: "   " } })).toBeNull();
    expect(typeof createEnvHostConsentHook({ env: { [kTelegramHostConsentHookEnvKey]: kHookPath } })).toBe("function");
  });

  it.each([
    ["relative path", { hookPath: "hooks/consent.sh" }, "not_absolute"],
    ["control characters", { hookPath: "/opt/hooks/consent\n--evil" }, "invalid_path"],
    ["null byte", { hookPath: "/opt/hooks/consent\0" }, "invalid_path"],
    ["missing file", { lstatSync: vi.fn(() => { throw Object.assign(new Error("ENOENT"), { code: "ENOENT" }); }) }, "not_found"],
    ["leaf symlink", { lstatSync: vi.fn(() => ({ isSymbolicLink: () => true })) }, "symlink"],
    ["symlinked parent component", { realpathSync: vi.fn((p) => (p === kHookPath ? "/real/other/consent" : p)) }, "symlink"],
    ["inside rootDir", { hookPath: path.join(kRootDir, "hooks", "consent"), realpathSync: vi.fn((p) => p) }, "in_tree"],
    ["inside openclawDir", { hookPath: path.join(OPENCLAW_DIR, "consent"), realpathSync: vi.fn((p) => p) }, "in_tree"],
    ["symlinked rootDir containment", {
      hookPath: "/mnt/data/alphaclaw/hook",
      realpathSync: vi.fn((p) => (p === kRootDir ? "/mnt/data/alphaclaw" : p)),
    }, "in_tree"],
    ["open ELOOP race", { openSync: vi.fn(() => { throw Object.assign(new Error("ELOOP"), { code: "ELOOP" }); }) }, "symlink"],
    ["directory (not regular file)", { fstatSync: vi.fn(() => rootStat({ isFile: () => false })) }, "not_regular_file"],
    ["non-root uid", { fstatSync: vi.fn(() => rootStat({ uid: 1000 })) }, "not_root_owned"],
    ["not executable", { fstatSync: vi.fn(() => rootStat({ mode: 0o100644 })) }, "not_executable"],
    ["group-writable", { fstatSync: vi.fn(() => rootStat({ mode: 0o100775 })) }, "writable_by_others"],
    ["world-writable", { fstatSync: vi.fn(() => rootStat({ mode: 0o100757 })) }, "writable_by_others"],
    ["off-Linux inode swap", {
      platform: "darwin",
      statSync: vi.fn(() => rootStat({ ino: 999 })),
    }, "changed_during_check"],
  ])("refuses %s and closes fd when opened", (_label, overrides, expectedCode) => {
    const deps = baseDeps(overrides);
    let caught = null;
    try {
      validateAndOpenHostConsentHook(deps);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(HostConsentHookError);
    expect(caught.code).toBe(expectedCode);
    if (deps.openSync.mock.results[0]?.type === "return") {
      expect(deps.closeSync).toHaveBeenCalledWith(55);
    }
  });

  it("refuses non-human or non-chat-only envelopes before touching the filesystem or spawning", async () => {
    const deps = baseDeps({ execFileImpl: vi.fn() });
    const badEnvelopes = [
      sampleGrantEnvelope({ actor: { type: "agent" } }),
      sampleGrantEnvelope({ scope: "actions" }),
      sampleGrantEnvelope({ grants: { chat: true, tools: true, privateData: false, directMessages: false, inherited: false } }),
      sampleGrantEnvelope({ grants: { chat: true, tools: false, privateData: true, directMessages: false, inherited: false } }),
      sampleGrantEnvelope({ grants: { chat: true, tools: false, privateData: false, directMessages: true, inherited: false } }),
      sampleGrantEnvelope({ grants: { chat: true, tools: false, privateData: false, directMessages: false, inherited: true } }),
    ];
    for (const envelope of badEnvelopes) {
      await expect(runTelegramHostConsentHook({ ...deps, envelope })).rejects.toMatchObject({ code: "invalid_envelope" });
    }
    expect(deps.lstatSync).not.toHaveBeenCalled();
    expect(deps.openSync).not.toHaveBeenCalled();
    expect(deps.execFileImpl).not.toHaveBeenCalled();
  });

  it("executes a real out-of-tree script via execFile with JSON on stdin, minimal env, and never logs people or env values", async () => {
    const hookDir = fs.mkdtempSync(path.join(os.tmpdir(), "alphaclaw-hook-real-"));
    const scriptPath = path.join(hookDir, "consent-hook.sh");
    const capturePath = path.join(hookDir, "captured.json");
    fs.writeFileSync(
      scriptPath,
      [
        "#!/usr/bin/env node",
        "const fs = require(\"fs\");",
        "let raw = \"\";",
        "process.stdin.setEncoding(\"utf8\");",
        "process.stdin.on(\"data\", (c) => (raw += c));",
        "process.stdin.on(\"end\", () => {",
        "  fs.writeFileSync(" + JSON.stringify(capturePath) + ", JSON.stringify({ envelope: JSON.parse(raw), env: process.env }));",
        "  process.stdout.write(JSON.stringify({ ok: true }) + \"\\n\");",
        "});",
      ].join("\n") + "\n",
      { mode: 0o755 },
    );

    const prevSecret = process.env.SYNTHETIC_PARENT_SECRET;
    process.env.SYNTHETIC_PARENT_SECRET = "parent-secret-must-not-pass";
    const logs = [];
    try {
      const realFstat = fs.fstatSync.bind(fs);
      const result = await runTelegramHostConsentHook({
        hookPath: scriptPath,
        envelope: sampleGrantEnvelope(),
        rootDir: kRootDir,
        openclawDir: OPENCLAW_DIR,
        // Override only uid to 0 so the real kernel execFile + /proc/<pid>/fd/<fd>
        // path runs in unprivileged test containers while keeping every other fstat check real.
        fstatSync: (fd) => {
          const st = realFstat(fd);
          return Object.assign(Object.create(Object.getPrototypeOf(st)), st, { uid: 0 });
        },
        log: (line) => logs.push(String(line)),
      });

      expect(result).toEqual({ ok: true });
      const captured = JSON.parse(fs.readFileSync(capturePath, "utf8"));
      expect(captured.envelope).toEqual({
        version: 1,
        kind: "telegram.group.consent",
        phase: "grant",
        actor: { type: "human" },
        accountId: "default",
        groupId: kGroup,
        scope: "chat-only",
        people: [{ id: kPersonA }, { id: kPersonB }],
        grants: { chat: true, tools: false, privateData: false, directMessages: false, inherited: false },
      });
      expect(captured.env.SYNTHETIC_PARENT_SECRET).toBeUndefined();
      expect(captured.env.ALPHACLAW_ROOT_DIR).toBe(kRootDir);
      expect(captured.env.OPENCLAW_STATE_DIR).toBe(OPENCLAW_DIR);

      const allLogs = logs.join("\n");
      expect(allLogs).toContain(kTelegramHostConsentHookEnvKey);
      expect(allLogs).not.toContain(kPersonA);
      expect(allLogs).not.toContain(kPersonB);
      expect(allLogs).not.toContain(scriptPath);
      expect(allLogs).not.toContain("parent-secret-must-not-pass");
    } finally {
      if (prevSecret === undefined) delete process.env.SYNTHETIC_PARENT_SECRET;
      else process.env.SYNTHETIC_PARENT_SECRET = prevSecret;
      fs.rmSync(hookDir, { recursive: true, force: true });
    }
  });

  it("handles non-zero exit, stdout ok:false refusal, timeout kill, and max_buffer cleanly", async () => {
    const failDeps = baseDeps({
      execFileImpl: vi.fn((file, args, opts, cb) => {
        expect(file).toBe("/proc/9876/fd/55");
        expect(args).toEqual([]);
        expect(opts.shell).toBeUndefined();
        const child = new EventEmitter();
        child.stdin = { on: vi.fn(), end: vi.fn() };
        queueMicrotask(() => cb(Object.assign(new Error("exit 1"), { code: 1 }), "", "denied"));
        return child;
      }),
    });
    await expect(runTelegramHostConsentHook({ ...failDeps, envelope: sampleGrantEnvelope() })).rejects.toMatchObject({
      code: "nonzero_exit",
      exitCode: 1,
    });
    expect(failDeps.closeSync).toHaveBeenCalledWith(55);

    const refuseDeps = baseDeps({
      execFileImpl: vi.fn((_file, _args, _opts, cb) => {
        const child = new EventEmitter();
        child.stdin = { on: vi.fn(), end: vi.fn() };
        queueMicrotask(() => cb(null, JSON.stringify({ ok: false, error: "group quota exceeded" }), ""));
        return child;
      }),
    });
    await expect(runTelegramHostConsentHook({ ...refuseDeps, envelope: sampleGrantEnvelope() })).rejects.toMatchObject({
      code: "refused_by_hook",
    });

    const killProcess = vi.fn();
    const timeoutDeps = baseDeps({
      timeoutMs: 15,
      graceMs: 15,
      killProcess,
      execFileImpl: vi.fn(() => {
        const child = new EventEmitter();
        child.pid = 4242;
        child.stdin = { on: vi.fn(), end: vi.fn(), destroy: vi.fn() };
        child.stdout = { destroy: vi.fn() };
        child.stderr = { destroy: vi.fn() };
        return child;
      }),
    });
    await expect(runTelegramHostConsentHook({ ...timeoutDeps, envelope: sampleGrantEnvelope() })).rejects.toMatchObject({
      code: "timeout",
    });
    expect(killProcess).toHaveBeenCalledWith(4242, "SIGKILL");
    expect(timeoutDeps.closeSync).toHaveBeenCalledWith(55);

    const maxBufDeps = baseDeps({
      execFileImpl: vi.fn((_file, _args, _opts, cb) => {
        const child = new EventEmitter();
        child.stdin = { on: vi.fn(), end: vi.fn() };
        queueMicrotask(() =>
          cb(
            Object.assign(new Error("stdout maxBuffer exceeded"), {
              code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER",
              killed: true,
              signal: "SIGKILL",
            }),
            "",
            "",
          ),
        );
        return child;
      }),
    });
    await expect(runTelegramHostConsentHook({ ...maxBufDeps, envelope: sampleGrantEnvelope() })).rejects.toMatchObject({
      code: "max_buffer",
    });
  });
});

describe("atomic rollback across OpenClaw write, state write, and runtime activation", () => {
  const makeHost = () => {
    const consents = new Map();
    const calls = [];
    let failOnPhase = null;
    const hook = vi.fn(async (envelope) => {
      calls.push(structuredClone(envelope));
      assertValidConsentEnvelope(envelope);
      if (failOnPhase && envelope.phase === failOnPhase) throw new Error("synthetic " + failOnPhase + " failure");
      if (envelope.phase === "revoke") {
        consents.delete(envelope.groupId);
        return { ok: true };
      }
      consents.set(envelope.groupId, envelope.people.map((p) => p.id));
      return { ok: true };
    });
    return {
      hook,
      calls,
      grantsFor: (id) => consents.get(id) || [],
      failOn: (phase) => { failOnPhase = phase; },
    };
  };

  it("revokes host consent when openclaw.json write fails after grant (sideEffects: none, or partial if revoke fails)", async () => {
    const host = makeHost();
    let failNextConfigWrite = true;
    const wrappedFs = new Proxy(fs, {
      get(target, prop) {
        if (prop === "renameSync") {
          return (src, dest) => {
            if (failNextConfigWrite && String(dest) === kConfigPath) {
              failNextConfigWrite = false;
              throw Object.assign(new Error("EIO synthetic config write failure"), { code: "EIO" });
            }
            return target.renameSync(src, dest);
          };
        }
        const val = target[prop];
        return typeof val === "function" ? val.bind(target) : val;
      },
    });
    const groups = createTelegramGroups({
      fsModule: wrappedFs,
      openclawDir: OPENCLAW_DIR,
      rootDir: kRootDir,
      validatePatch: async () => ({ ok: true, errors: [] }),
      hostConsent: host.hook,
      log: () => {},
    });
    const rev = groups.plan({ groupId: kGroup, body: { mode: "trusted", trusted: [{ id: kPersonA }] } }).revision;
    const beforeBytes = fs.readFileSync(kConfigPath, "utf8");

    await expect(
      groups.setPolicy({ groupId: kGroup, body: { mode: "trusted", trusted: [{ id: kPersonA }] }, ifMatch: rev }),
    ).rejects.toMatchObject({ sideEffects: "none" });

    expect(fs.readFileSync(kConfigPath, "utf8")).toBe(beforeBytes);
    expect(groups.readState().groups[kGroup]).toBeUndefined();
    expect(host.calls.map((c) => c.phase)).toEqual(["grant", "revoke"]);
    expect(host.grantsFor(kGroup)).toEqual([]);

    failNextConfigWrite = true;
    host.failOn("revoke");
    await expect(
      groups.setPolicy({ groupId: kGroup, body: { mode: "trusted", trusted: [{ id: kPersonA }] }, ifMatch: rev }),
    ).rejects.toMatchObject({ sideEffects: "partial" });
  });

  it("rolls back both openclaw.json and host consent when group-rules.json write fails", async () => {
    const host = makeHost();
    const statePath = path.join(kRootDir, "telegram", "group-rules.json");
    let failStateWrite = true;
    const wrappedFs = new Proxy(fs, {
      get(target, prop) {
        if (prop === "renameSync") {
          return (src, dest) => {
            if (failStateWrite && String(dest) === statePath) {
              failStateWrite = false;
              throw Object.assign(new Error("EIO synthetic state failure"), { code: "EIO" });
            }
            return target.renameSync(src, dest);
          };
        }
        const val = target[prop];
        return typeof val === "function" ? val.bind(target) : val;
      },
    });
    const groups = createTelegramGroups({
      fsModule: wrappedFs,
      openclawDir: OPENCLAW_DIR,
      rootDir: kRootDir,
      validatePatch: async () => ({ ok: true, errors: [] }),
      hostConsent: host.hook,
      log: () => {},
    });
    const rev = groups.plan({ groupId: kGroup, body: { mode: "trusted", trusted: [{ id: kPersonA }] } }).revision;

    await expect(
      groups.setPolicy({ groupId: kGroup, body: { mode: "trusted", trusted: [{ id: kPersonA }] }, ifMatch: rev }),
    ).rejects.toMatchObject({ sideEffects: "none" });

    expect(readConfig().channels.telegram.groups[kGroup]).toBeUndefined();
    expect(groups.readState().groups[kGroup]).toBeUndefined();
    expect(host.calls.map((c) => c.phase)).toEqual(["grant", "revoke"]);
    expect(host.grantsFor(kGroup)).toEqual([]);
  });

  it("rolls back openclaw.json, group-rules.json, and host consent when runtime activation fails (gateway_unreachable or hot_reload_disabled)", async () => {
    const host = makeHost();
    const groups = createTelegramGroups({
      openclawDir: OPENCLAW_DIR,
      rootDir: kRootDir,
      validatePatch: async () => ({ ok: true, errors: [] }),
      hostConsent: host.hook,
      readGatewayRpc: async () => {
        throw new Error("gateway socket closed");
      },
      activationWaitMs: 20,
      activationPollMs: 5,
      sleep: async () => {},
      log: () => {},
    });
    const rev = groups.plan({ groupId: kGroup, body: { mode: "trusted", trusted: [{ id: kPersonA, scope: "conversation" }] } }).revision;

    await expect(
      groups.setPolicy({
        groupId: kGroup,
        body: { mode: "trusted", trusted: [{ id: kPersonA, scope: "conversation" }] },
        ifMatch: rev,
      }),
    ).rejects.toMatchObject({ code: "activation_failed", status: 502, sideEffects: "none" });

    expect(readConfig().channels.telegram.groups[kGroup]).toBeUndefined();
    expect(groups.readState().groups[kGroup]).toBeUndefined();
    expect(host.calls.map((c) => c.phase)).toEqual(["grant", "revoke"]);
    expect(host.grantsFor(kGroup)).toEqual([]);

    writeConfig(baseConfig({ gateway: { reload: { mode: "off" } } }));
    const host2 = makeHost();
    const groups2 = createTelegramGroups({
      openclawDir: OPENCLAW_DIR,
      rootDir: kRootDir,
      validatePatch: async () => ({ ok: true, errors: [] }),
      hostConsent: host2.hook,
      activationWaitMs: 20,
      activationPollMs: 5,
      sleep: async () => {},
      log: () => {},
    });
    const rev2 = groups2.plan({ groupId: kGroup, body: { mode: "trusted", trusted: [{ id: kPersonA }] } }).revision;
    await expect(
      groups2.setPolicy({ groupId: kGroup, body: { mode: "trusted", trusted: [{ id: kPersonA }] }, ifMatch: rev2 }),
    ).rejects.toMatchObject({ code: "activation_failed", status: 502, sideEffects: "none" });

    expect(readConfig().channels.telegram.groups[kGroup]).toBeUndefined();
    expect(groups2.readState().groups[kGroup]).toBeUndefined();
    expect(host2.calls.map((c) => c.phase)).toEqual(["grant", "revoke"]);
    expect(host2.grantsFor(kGroup)).toEqual([]);
  });

  it("restores prior granted people (instead of wiping) when updating an already-granted group fails mid-save", async () => {
    const host = makeHost();
    let failConfigWrite = false;
    const wrappedFs = new Proxy(fs, {
      get(target, prop) {
        if (prop === "renameSync") {
          return (src, dest) => {
            if (failConfigWrite && String(dest) === kConfigPath) {
              failConfigWrite = false;
              throw Object.assign(new Error("EIO synthetic update failure"), { code: "EIO" });
            }
            return target.renameSync(src, dest);
          };
        }
        const val = target[prop];
        return typeof val === "function" ? val.bind(target) : val;
      },
    });
    const groups = createTelegramGroups({
      fsModule: wrappedFs,
      openclawDir: OPENCLAW_DIR,
      rootDir: kRootDir,
      validatePatch: async () => ({ ok: true, errors: [] }),
      hostConsent: host.hook,
      log: () => {},
    });
    const rev1 = groups.plan({ groupId: kGroup, body: { mode: "trusted", trusted: [{ id: kPersonA }] } }).revision;
    const saved = await groups.setPolicy({
      groupId: kGroup,
      body: { mode: "trusted", trusted: [{ id: kPersonA }] },
      ifMatch: rev1,
    });
    expect(saved.downstream).toMatchObject({ state: "granted", scope: "chat-only", people: [kPersonA] });
    expect(host.grantsFor(kGroup)).toEqual([kPersonA]);

    failConfigWrite = true;
    await expect(
      groups.setPolicy({
        groupId: kGroup,
        body: { mode: "trusted", trusted: [{ id: kPersonA }, { id: kPersonB }] },
        ifMatch: saved.revision,
      }),
    ).rejects.toMatchObject({ sideEffects: "none" });

    expect(host.grantsFor(kGroup)).toEqual([kPersonA]);
    expect(groups.list().groups.find((g) => g.groupId === kGroup).downstream).toMatchObject({
      state: "granted",
      people: [kPersonA],
    });
  });

  it("revokes host consent when moving a granted group to silent or blocked, and grants on re-approval after connecting a hook", async () => {
    const groupsNoHook = createTelegramGroups({
      openclawDir: OPENCLAW_DIR,
      rootDir: kRootDir,
      validatePatch: async () => ({ ok: true, errors: [] }),
      log: () => {},
    });
    const rev0 = groupsNoHook.plan({ groupId: kGroup, body: { mode: "trusted", trusted: [{ id: kPersonA }] } }).revision;
    const savedNoHook = await groupsNoHook.setPolicy({
      groupId: kGroup,
      body: { mode: "trusted", trusted: [{ id: kPersonA }] },
      ifMatch: rev0,
    });
    expect(savedNoHook.downstream).toMatchObject({ state: "not_connected", authorized: false });

    const host = makeHost();
    const groupsWithHook = createTelegramGroups({
      openclawDir: OPENCLAW_DIR,
      rootDir: kRootDir,
      telegramApi: { leaveChat: async () => true },
      validatePatch: async () => ({ ok: true, errors: [] }),
      hostConsent: host.hook,
      log: () => {},
    });
    const granted = await groupsWithHook.setPolicy({
      groupId: kGroup,
      body: { mode: "trusted", trusted: [{ id: kPersonA }] },
      ifMatch: savedNoHook.revision,
    });
    expect(granted.downstream).toMatchObject({ state: "granted", scope: "chat-only", people: [kPersonA] });
    expect(host.grantsFor(kGroup)).toEqual([kPersonA]);

    const silenced = await groupsWithHook.setPolicy({
      groupId: kGroup,
      body: { mode: "silent" },
      ifMatch: granted.revision,
    });
    expect(silenced.downstream).toBeNull();
    expect(host.grantsFor(kGroup)).toEqual([]);

    const grantedAgain = await groupsWithHook.setPolicy({
      groupId: kGroup,
      body: { mode: "trusted", trusted: [{ id: kPersonA }] },
      ifMatch: silenced.revision,
    });
    host.failOn("revoke");
    const blocked = await groupsWithHook.setPolicy({
      groupId: kGroup,
      body: { mode: "blocked" },
      ifMatch: grantedAgain.revision,
    });
    expect(blocked.mode).toBe("blocked");
    expect(blocked.downstream).toMatchObject({ state: "not_connected", authorized: false });
    expect(host.grantsFor(kGroup)).toEqual([kPersonA]);
  });

  it("revokes the host grant and warns when a granted group moves to approved", async () => {
    const host = makeHost();
    const groups = createTelegramGroups({
      openclawDir: OPENCLAW_DIR,
      rootDir: kRootDir,
      validatePatch: async () => ({ ok: true, errors: [] }),
      hostConsent: host.hook,
      log: () => {},
    });
    const body = { mode: "trusted", trusted: [{ id: kPersonA }] };
    const granted = await groups.setPolicy({
      groupId: kGroup,
      body,
      ifMatch: groups.plan({ groupId: kGroup, body }).revision,
    });
    expect(granted.downstream).toMatchObject({ state: "granted", scope: "chat-only", people: [kPersonA] });

    const approved = await groups.setPolicy({
      groupId: kGroup,
      body: { mode: "approved" },
      ifMatch: granted.revision,
    });

    expect(approved.mode).toBe("approved");
    expect(host.calls.map((c) => c.phase)).toEqual(["grant", "revoke"]);
    expect(host.grantsFor(kGroup)).toEqual([]);
    expect(approved.downstream).toMatchObject({ state: "not_connected", authorized: false });
    expect(approved.downstream.humanStep).toMatch(/only told about Trusted people/);
    expect(groups.list().groups.find((g) => g.groupId === kGroup)).toMatchObject({
      mode: "approved",
      downstream: { state: "not_connected", authorized: false, humanStep: approved.downstream.humanStep },
    });
  });

  it("still revokes the host grant when a block cannot leave the group", async () => {
    const host = makeHost();
    const groups = createTelegramGroups({
      openclawDir: OPENCLAW_DIR,
      rootDir: kRootDir,
      telegramApi: {
        leaveChat: async () => {
          throw new Error("synthetic leave failure");
        },
      },
      validatePatch: async () => ({ ok: true, errors: [] }),
      hostConsent: host.hook,
      sleep: async () => {},
      log: () => {},
    });
    const body = { mode: "trusted", trusted: [{ id: kPersonA }] };
    const granted = await groups.setPolicy({
      groupId: kGroup,
      body,
      ifMatch: groups.plan({ groupId: kGroup, body }).revision,
    });
    expect(host.grantsFor(kGroup)).toEqual([kPersonA]);

    await expect(
      groups.setPolicy({ groupId: kGroup, body: { mode: "blocked" }, ifMatch: granted.revision }),
    ).rejects.toMatchObject({ code: "leave_failed", status: 502, sideEffects: "partial" });

    expect(host.calls.map((c) => c.phase)).toEqual(["grant", "revoke"]);
    expect(host.grantsFor(kGroup)).toEqual([]);
    expect(groups.list().groups.find((g) => g.groupId === kGroup)).toMatchObject({
      mode: "blocked",
      downstream: null,
    });
  });

  it("warns on a blocked group whose host revoke failed and sends the revoke again on a repeated block", async () => {
    const host = makeHost();
    const groups = createTelegramGroups({
      openclawDir: OPENCLAW_DIR,
      rootDir: kRootDir,
      telegramApi: { leaveChat: async () => true },
      validatePatch: async () => ({ ok: true, errors: [] }),
      hostConsent: host.hook,
      log: () => {},
    });
    const body = { mode: "trusted", trusted: [{ id: kPersonA }] };
    const granted = await groups.setPolicy({
      groupId: kGroup,
      body,
      ifMatch: groups.plan({ groupId: kGroup, body }).revision,
    });

    host.failOn("revoke");
    const blocked = await groups.setPolicy({
      groupId: kGroup,
      body: { mode: "blocked" },
      ifMatch: granted.revision,
    });
    expect(blocked.mode).toBe("blocked");
    expect(readConfig().channels.telegram.groups[kGroup]).toEqual({ enabled: false });
    expect(host.grantsFor(kGroup)).toEqual([kPersonA]);
    expect(blocked.downstream).toMatchObject({ state: "not_connected", authorized: false });
    expect(blocked.downstream.humanStep).toMatch(/Block the group again/);
    const warnedRow = groups.list().groups.find((g) => g.groupId === kGroup);
    expect(warnedRow).toMatchObject({
      mode: "blocked",
      downstream: { state: "not_connected", authorized: false },
    });
    expect(warnedRow.revision).toBe(blocked.revision);

    const stillFailing = await groups.setPolicy({
      groupId: kGroup,
      body: { mode: "blocked" },
      ifMatch: blocked.revision,
    });
    expect(stillFailing.downstream).toMatchObject({ state: "not_connected", authorized: false });
    expect(host.calls.map((c) => c.phase)).toEqual(["grant", "revoke", "revoke"]);
    expect(host.grantsFor(kGroup)).toEqual([kPersonA]);

    host.failOn(null);
    const retried = await groups.setPolicy({
      groupId: kGroup,
      body: { mode: "blocked" },
      ifMatch: blocked.revision,
    });
    expect(retried.mode).toBe("blocked");
    expect(host.calls.map((c) => c.phase)).toEqual(["grant", "revoke", "revoke", "revoke"]);
    expect(host.grantsFor(kGroup)).toEqual([]);
    expect(retried.downstream).toBeNull();
    expect(groups.list().groups.find((g) => g.groupId === kGroup).downstream).toBeNull();

    await groups.setPolicy({ groupId: kGroup, body: { mode: "blocked" }, ifMatch: retried.revision });
    expect(host.calls).toHaveLength(4);
  });

  it("revokes a pending host grant before a blocked group whose revoke failed is made silent", async () => {
    const host = makeHost();
    const groups = createTelegramGroups({
      openclawDir: OPENCLAW_DIR,
      rootDir: kRootDir,
      telegramApi: { leaveChat: async () => true },
      validatePatch: async () => ({ ok: true, errors: [] }),
      hostConsent: host.hook,
      log: () => {},
    });
    const body = { mode: "trusted", trusted: [{ id: kPersonA }] };
    const granted = await groups.setPolicy({
      groupId: kGroup,
      body,
      ifMatch: groups.plan({ groupId: kGroup, body }).revision,
    });
    host.failOn("revoke");
    const blocked = await groups.setPolicy({
      groupId: kGroup,
      body: { mode: "blocked" },
      ifMatch: granted.revision,
    });
    expect(host.grantsFor(kGroup)).toEqual([kPersonA]);

    host.failOn(null);
    const silenced = await groups.setPolicy({
      groupId: kGroup,
      body: { mode: "silent" },
      ifMatch: blocked.revision,
    });
    expect(silenced.mode).toBe("silent");
    expect(silenced.downstream).toBeNull();
    expect(host.calls.map((c) => c.phase)).toEqual(["grant", "revoke", "revoke"]);
    expect(host.grantsFor(kGroup)).toEqual([]);
  });

  it("leaves an account that had no groups key without one when a first approval is rolled back", async () => {
    writeConfig({
      commands: { ownerAllowFrom: ["telegram:" + kOwner] },
      gateway: { reload: { mode: "off" } },
      channels: {
        telegram: {
          enabled: true,
          groupPolicy: "allowlist",
          groups: { [kOtherGroup]: { enabled: false } },
          accounts: {
            "bot-a": {
              botToken: kBotId + ":synthetic-token-fixture-a",
              dmPolicy: "allowlist",
              allowFrom: [kOwner],
              groupPolicy: "allowlist",
            },
            "bot-b": {
              botToken: "100002:synthetic-token-fixture-b",
              dmPolicy: "allowlist",
              allowFrom: [kOwner],
              groupPolicy: "allowlist",
              groups: { [kOtherGroup]: { enabled: false } },
            },
          },
        },
      },
    });
    const host = makeHost();
    const groups = createTelegramGroups({
      openclawDir: OPENCLAW_DIR,
      rootDir: kRootDir,
      validatePatch: async () => ({ ok: true, errors: [] }),
      hostConsent: host.hook,
      activationWaitMs: 20,
      activationPollMs: 5,
      sleep: async () => {},
      log: () => {},
    });
    const body = { mode: "trusted", trusted: [{ id: kPersonA }] };

    await expect(
      groups.setPolicy({
        accountId: "bot-a",
        groupId: kGroup,
        body,
        ifMatch: groups.plan({ accountId: "bot-a", groupId: kGroup, body }).revision,
      }),
    ).rejects.toMatchObject({ code: "activation_failed", status: 502, sideEffects: "none" });

    const telegram = readConfig().channels.telegram;
    expect(Object.prototype.hasOwnProperty.call(telegram.accounts["bot-a"], "groups")).toBe(false);
    expect(telegram.accounts["bot-b"].groups).toEqual({ [kOtherGroup]: { enabled: false } });
    expect(telegram.groups).toEqual({ [kOtherGroup]: { enabled: false } });
    expect(host.calls.map((c) => c.phase)).toEqual(["grant", "revoke"]);
  });

  it("does not say the change was saved when a failed activation was rolled back", async () => {
    const body = { mode: "trusted", trusted: [{ id: kPersonA }] };
    const attempt = async (groups) =>
      groups
        .setPolicy({ groupId: kGroup, body, ifMatch: groups.plan({ groupId: kGroup, body }).revision })
        .then(
          () => null,
          (error) => error,
        );

    const unreachable = await attempt(
      createTelegramGroups({
        openclawDir: OPENCLAW_DIR,
        rootDir: kRootDir,
        validatePatch: async () => ({ ok: true, errors: [] }),
        hostConsent: makeHost().hook,
        readGatewayRpc: async () => {
          throw new Error("gateway socket closed");
        },
        activationWaitMs: 20,
        activationPollMs: 5,
        sleep: async () => {},
        log: () => {},
      }),
    );
    expect(unreachable).toMatchObject({ code: "activation_failed", sideEffects: "none" });
    expect(unreachable.message).toMatch(/^Rolled back because AlphaClaw could not reach the OpenClaw gateway/);
    expect(unreachable.message).not.toMatch(/Saved to openclaw\.json/);
    expect(unreachable.extra.activation).toMatchObject({ state: "failed", reason: "gateway_unreachable" });
    expect(unreachable.extra.activation.detail).not.toMatch(/Saved to openclaw\.json/);

    writeConfig(baseConfig({ gateway: { reload: { mode: "off" } } }));
    const hotReloadOff = await attempt(
      createTelegramGroups({
        openclawDir: OPENCLAW_DIR,
        rootDir: kRootDir,
        validatePatch: async () => ({ ok: true, errors: [] }),
        hostConsent: makeHost().hook,
        activationWaitMs: 20,
        activationPollMs: 5,
        sleep: async () => {},
        log: () => {},
      }),
    );
    expect(hotReloadOff).toMatchObject({ code: "activation_failed", sideEffects: "none" });
    expect(hotReloadOff.message).toMatch(/^Rolled back because gateway\.reload\.mode is "off"/);
    expect(hotReloadOff.message).not.toMatch(/Saved to openclaw\.json/);
    expect(hotReloadOff.extra.activation.detail).not.toMatch(/Saved to openclaw\.json/);
    expect(readConfig().channels.telegram.groups[kGroup]).toBeUndefined();
  });

  it("rolls back all three layers when activation wait throws unexpectedly, and fails closed when env hook path is invalid", async () => {
    const host = makeHost();
    let sleepCalls = 0;
    const groups = createTelegramGroups({
      openclawDir: OPENCLAW_DIR,
      rootDir: kRootDir,
      validatePatch: async () => ({ ok: true, errors: [] }),
      hostConsent: host.hook,
      readGatewayRpc: async (method) => {
        if (method === "group-guard.telegramGroupsState") {
          return { ok: true, reloadMode: "hybrid", groupPolicy: "allowlist", groups: {} };
        }
        return {};
      },
      activationWaitMs: 50,
      activationPollMs: 10,
      sleep: async () => {
        sleepCalls += 1;
        throw new Error("synthetic activation wait error");
      },
      log: () => {},
    });
    const rev = groups.plan({ groupId: kGroup, body: { mode: "trusted", trusted: [{ id: kPersonA }] } }).revision;
    await expect(
      groups.setPolicy({ groupId: kGroup, body: { mode: "trusted", trusted: [{ id: kPersonA }] }, ifMatch: rev }),
    ).rejects.toMatchObject({ code: "activation_failed", status: 502, sideEffects: "none" });
    expect(sleepCalls).toBeGreaterThan(0);
    expect(readConfig().channels.telegram.groups[kGroup]).toBeUndefined();
    expect(groups.readState().groups[kGroup]).toBeUndefined();
    expect(host.calls.map((c) => c.phase)).toEqual(["grant", "revoke"]);
    expect(host.grantsFor(kGroup)).toEqual([]);

    const envHook = createEnvHostConsentHook({
      env: { [kTelegramHostConsentHookEnvKey]: "relative/not-allowed-hook" },
      rootDir: kRootDir,
      openclawDir: OPENCLAW_DIR,
      log: () => {},
    });
    expect(typeof envHook).toBe("function");
    const groupsBadEnv = createTelegramGroups({
      openclawDir: OPENCLAW_DIR,
      rootDir: kRootDir,
      validatePatch: async () => ({ ok: true, errors: [] }),
      hostConsent: envHook,
      log: () => {},
    });
    const app = express();
    app.use(express.json());
    registerTelegramGroupRoutes({ app, telegramGroups: groupsBadEnv });
    const revBad = groupsBadEnv.plan({ groupId: kGroup, body: { mode: "trusted", trusted: [{ id: kPersonA }] } }).revision;
    const res = await request(app)
      .put("/api/telegram/groups/" + kGroup + "/policy")
      .set("If-Match", '"' + revBad + '"')
      .send({ mode: "trusted", trusted: [{ id: kPersonA }] });
    expect(res.status).toBe(502);
    expect(res.body).toMatchObject({ code: "host_consent_failed", sideEffects: "none" });
    expect(readConfig().channels.telegram.groups[kGroup]).toBeUndefined();
  });

  it("refuses agent actor directly on setPolicy and listPeople before reading config or calling hooks", async () => {
    const host = makeHost();
    const telegramApi = { getMe: vi.fn(), getChatAdministrators: vi.fn(), getChatMember: vi.fn() };
    const groups = createTelegramGroups({
      openclawDir: OPENCLAW_DIR,
      rootDir: kRootDir,
      telegramApi,
      validatePatch: vi.fn(async () => ({ ok: true, errors: [] })),
      hostConsent: host.hook,
      log: () => {},
    });

    await expect(
      groups.setPolicy({
        groupId: kGroup,
        body: { mode: "trusted", trusted: [{ id: kPersonA }] },
        actor: { type: "agent" },
      }),
    ).rejects.toMatchObject({ code: "humans_only", status: 403 });
    await expect(
      groups.listPeople({ groupId: kGroup, actor: { type: "agent" } }),
    ).rejects.toMatchObject({ code: "humans_only", status: 403 });
    expect(host.hook).not.toHaveBeenCalled();
    expect(telegramApi.getMe).not.toHaveBeenCalled();
    expect(telegramApi.getChatAdministrators).not.toHaveBeenCalled();
    expect(telegramApi.getChatMember).not.toHaveBeenCalled();
  });

  it("compensates a host grant with a revoke when backup fails on a fresh group, and leaves no files on host refusal", async () => {
    const backupsDir = path.join(kRootDir, "telegram", "group-rules-backups");
    const statePath = path.join(kRootDir, "telegram", "group-rules.json");

    // Host refusal leaves zero files modified or created (including no backup file).
    const refusingHost = makeHost();
    refusingHost.failOn("grant");
    const refusingGroups = createTelegramGroups({
      openclawDir: OPENCLAW_DIR,
      rootDir: kRootDir,
      validatePatch: async () => ({ ok: true, errors: [] }),
      hostConsent: refusingHost.hook,
      log: () => {},
    });
    const revRefuse = refusingGroups.plan({ groupId: kGroup, body: { mode: "trusted", trusted: [{ id: kPersonA }] } }).revision;
    const beforeRefuseConfig = fs.readFileSync(kConfigPath, "utf8");
    await expect(
      refusingGroups.setPolicy({
        groupId: kGroup,
        body: { mode: "trusted", trusted: [{ id: kPersonA }] },
        ifMatch: revRefuse,
      }),
    ).rejects.toMatchObject({ code: "host_consent_failed", sideEffects: "none" });
    expect(fs.readFileSync(kConfigPath, "utf8")).toBe(beforeRefuseConfig);
    expect(fs.existsSync(statePath)).toBe(false);
    expect(fs.existsSync(backupsDir)).toBe(false);

    // Backup throw (ENOSPC from mkdirSync) after grant triggers compensating revoke.
    const host = makeHost();
    let failBackupMkdir = true;
    const wrappedFs = new Proxy(fs, {
      get(target, prop) {
        if (prop === "mkdirSync") {
          return (targetPath, opts) => {
            if (failBackupMkdir && String(targetPath) === backupsDir) {
              failBackupMkdir = false;
              throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
            }
            return target.mkdirSync(targetPath, opts);
          };
        }
        const val = target[prop];
        return typeof val === "function" ? val.bind(target) : val;
      },
    });
    const groups = createTelegramGroups({
      fsModule: wrappedFs,
      openclawDir: OPENCLAW_DIR,
      rootDir: kRootDir,
      validatePatch: async () => ({ ok: true, errors: [] }),
      hostConsent: host.hook,
      log: () => {},
    });
    const rev = groups.plan({ groupId: kGroup, body: { mode: "trusted", trusted: [{ id: kPersonA }] } }).revision;
    const beforeConfigBytes = fs.readFileSync(kConfigPath, "utf8");
    expect(fs.existsSync(statePath)).toBe(false);

    await expect(
      groups.setPolicy({
        groupId: kGroup,
        body: { mode: "trusted", trusted: [{ id: kPersonA }] },
        ifMatch: rev,
      }),
    ).rejects.toMatchObject({
      code: "internal_error",
      message: expect.stringContaining("ENOSPC"),
      sideEffects: "none",
    });

    expect(fs.readFileSync(kConfigPath, "utf8")).toBe(beforeConfigBytes);
    expect(fs.existsSync(statePath)).toBe(false);
    expect(host.calls.map((c) => c.phase)).toEqual(["grant", "revoke"]);
    expect(host.grantsFor(kGroup)).toEqual([]);
  });

  it("compensates a non-blocking revoke with a re-grant when backup fails moving a granted group to silent", async () => {
    const backupsDir = path.join(kRootDir, "telegram", "group-rules-backups");
    const statePath = path.join(kRootDir, "telegram", "group-rules.json");
    const host = makeHost();
    let failBackupReaddir = false;
    const wrappedFs = new Proxy(fs, {
      get(target, prop) {
        if (prop === "readdirSync") {
          return (targetPath, opts) => {
            if (failBackupReaddir && String(targetPath) === backupsDir) {
              failBackupReaddir = false;
              throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
            }
            return target.readdirSync(targetPath, opts);
          };
        }
        const val = target[prop];
        return typeof val === "function" ? val.bind(target) : val;
      },
    });
    const groups = createTelegramGroups({
      fsModule: wrappedFs,
      openclawDir: OPENCLAW_DIR,
      rootDir: kRootDir,
      validatePatch: async () => ({ ok: true, errors: [] }),
      hostConsent: host.hook,
      log: () => {},
    });
    const rev1 = groups.plan({
      groupId: kGroup,
      body: { mode: "trusted", trusted: [{ id: kPersonA }, { id: kPersonB }] },
    }).revision;
    const saved = await groups.setPolicy({
      groupId: kGroup,
      body: { mode: "trusted", trusted: [{ id: kPersonA }, { id: kPersonB }] },
      ifMatch: rev1,
    });
    expect(host.grantsFor(kGroup)).toEqual([kPersonA, kPersonB]);

    const beforeConfigBytes = fs.readFileSync(kConfigPath, "utf8");
    const beforeStateBytes = fs.readFileSync(statePath, "utf8");
    failBackupReaddir = true;

    await expect(
      groups.setPolicy({
        groupId: kGroup,
        body: { mode: "silent" },
        ifMatch: saved.revision,
      }),
    ).rejects.toMatchObject({
      code: "internal_error",
      message: expect.stringContaining("EACCES"),
      sideEffects: "none",
    });

    expect(fs.readFileSync(kConfigPath, "utf8")).toBe(beforeConfigBytes);
    expect(fs.readFileSync(statePath, "utf8")).toBe(beforeStateBytes);
    expect(host.calls.map((c) => c.phase)).toEqual(["grant", "revoke", "grant"]);
    expect(host.calls[2].people).toEqual([{ id: kPersonA }, { id: kPersonB }]);
    expect(host.grantsFor(kGroup)).toEqual([kPersonA, kPersonB]);
  });

  it("tracks host consent per bot account and group without reusing or clobbering another account's grant, and reads legacy plain record.downstream safely", async () => {
    const multiCfg = {
      commands: { ownerAllowFrom: ["telegram:" + kOwner] },
      gateway: { reload: { mode: "hybrid" } },
      channels: {
        telegram: {
          enabled: true,
          groupPolicy: "allowlist",
          accounts: {
            "bot-a": {
              botToken: kBotId + ":synthetic-token-fixture-a",
              dmPolicy: "allowlist",
              allowFrom: [kOwner],
              groupPolicy: "allowlist",
              groups: { [kOtherGroup]: { enabled: false } },
            },
            "bot-b": {
              botToken: "100002:synthetic-token-fixture-b",
              dmPolicy: "allowlist",
              allowFrom: [kOwner],
              groupPolicy: "allowlist",
              groups: { [kOtherGroup]: { enabled: false } },
            },
          },
        },
      },
    };
    writeConfig(multiCfg);

    const consents = new Map();
    const calls = [];
    const hostHook = vi.fn(async (envelope) => {
      calls.push(structuredClone(envelope));
      assertValidConsentEnvelope(envelope);
      const key = envelope.accountId + ":" + envelope.groupId;
      if (envelope.phase === "revoke") {
        consents.delete(key);
        return { ok: true };
      }
      consents.set(key, envelope.people.map((p) => p.id));
      return { ok: true };
    });
    const grantsFor = (accountId, groupId) => consents.get(accountId + ":" + groupId) || [];

    const groups = createTelegramGroups({
      openclawDir: OPENCLAW_DIR,
      rootDir: kRootDir,
      telegramApi: { leaveChat: async () => true },
      validatePatch: async () => ({ ok: true, errors: [] }),
      hostConsent: hostHook,
      log: () => {},
    });

    // Grant group G with Person A for bot-a.
    const revA1 = groups.plan({
      accountId: "bot-a",
      groupId: kGroup,
      body: { mode: "trusted", trusted: [{ id: kPersonA }] },
    }).revision;
    const savedA = await groups.setPolicy({
      accountId: "bot-a",
      groupId: kGroup,
      body: { mode: "trusted", trusted: [{ id: kPersonA }] },
      ifMatch: revA1,
    });
    expect(savedA.downstream).toMatchObject({ state: "granted", scope: "chat-only", people: [kPersonA] });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ phase: "grant", accountId: "bot-a", groupId: kGroup, people: [{ id: kPersonA }] });
    expect(groups.list({ accountId: "bot-b" }).groups.find((g) => g.groupId === kGroup).downstream).toBeNull();

    // Grant the same group and people for bot-b: must call the hook for bot-b.
    const revB1 = groups.plan({
      accountId: "bot-b",
      groupId: kGroup,
      body: { mode: "trusted", trusted: [{ id: kPersonA }] },
    }).revision;
    const savedB = await groups.setPolicy({
      accountId: "bot-b",
      groupId: kGroup,
      body: { mode: "trusted", trusted: [{ id: kPersonA }] },
      ifMatch: revB1,
    });
    expect(savedB.downstream).toMatchObject({ state: "granted", scope: "chat-only", people: [kPersonA] });
    expect(calls).toHaveLength(2);
    expect(calls[1]).toMatchObject({ phase: "grant", accountId: "bot-b", groupId: kGroup, people: [{ id: kPersonA }] });

    // Both accounts' rows read granted independently.
    expect(groups.list({ accountId: "bot-a" }).groups.find((g) => g.groupId === kGroup)).toMatchObject({
      mode: "trusted",
      downstream: { state: "granted", scope: "chat-only", people: [kPersonA] },
    });
    expect(groups.list({ accountId: "bot-b" }).groups.find((g) => g.groupId === kGroup)).toMatchObject({
      mode: "trusted",
      downstream: { state: "granted", scope: "chat-only", people: [kPersonA] },
    });

    // Move bot-b to silent: sends one revoke with bot-b's accountId; bot-a stays granted.
    const silencedB = await groups.setPolicy({
      accountId: "bot-b",
      groupId: kGroup,
      body: { mode: "silent" },
      ifMatch: savedB.revision,
    });
    expect(silencedB.downstream).toBeNull();
    expect(calls).toHaveLength(3);
    expect(calls[2]).toMatchObject({ phase: "revoke", accountId: "bot-b", groupId: kGroup });
    expect(grantsFor("bot-b", kGroup)).toEqual([]);
    expect(grantsFor("bot-a", kGroup)).toEqual([kPersonA]);

    const rowAAfterB = groups.list({ accountId: "bot-a" }).groups.find((g) => g.groupId === kGroup);
    expect(rowAAfterB).toMatchObject({
      mode: "trusted",
      downstream: { state: "granted", scope: "chat-only", people: [kPersonA] },
    });

    // Repeat identical save for bot-a: sends no hook call.
    const repeatA = await groups.setPolicy({
      accountId: "bot-a",
      groupId: kGroup,
      body: { mode: "trusted", trusted: [{ id: kPersonA }] },
      ifMatch: rowAAfterB.revision,
    });
    expect(repeatA.changed).toBe(false);
    expect(repeatA.downstream).toMatchObject({ state: "granted", scope: "chat-only", people: [kPersonA] });
    expect(calls).toHaveLength(3);

    // Blocking bot-b (which is silent and has no host grant) must not revoke bot-a.
    const blockedB = await groups.setPolicy({
      accountId: "bot-b",
      groupId: kGroup,
      body: { mode: "blocked" },
      ifMatch: silencedB.revision,
    });
    expect(blockedB.mode).toBe("blocked");
    expect(calls).toHaveLength(3);
    expect(grantsFor("bot-a", kGroup)).toEqual([kPersonA]);

    // A legacy PR-head plain record.downstream on disk must not crash list() or grant another account.
    const statePath = path.join(kRootDir, "telegram", "group-rules.json");
    const rawState = JSON.parse(fs.readFileSync(statePath, "utf8"));
    const legacyRec = { ...rawState.groups[kGroup] };
    delete legacyRec.accounts;
    legacyRec.mode = "trusted";
    legacyRec.trusted = [{ id: kPersonA, scope: "conversation" }];
    legacyRec.downstream = { state: "granted", authorized: true, scope: "chat-only", people: [kPersonA] };
    rawState.groups[kGroup] = legacyRec;
    fs.writeFileSync(statePath, JSON.stringify(rawState, null, 2) + "\n");

    const listedLegacyA = groups.list({ accountId: "bot-a" }).groups.find((g) => g.groupId === kGroup);
    const listedLegacyB = groups.list({ accountId: "bot-b" }).groups.find((g) => g.groupId === kGroup);
    expect(listedLegacyA).toBeDefined();
    expect(listedLegacyA.downstream?.state).not.toBe("granted");
    expect(listedLegacyB).toBeDefined();
    expect(listedLegacyB.downstream?.state).not.toBe("granted");
  });

  it("fences and serializes a block's best-effort host revoke so it never erases a newer Trusted grant", async () => {
    const consents = new Map();
    const calls = [];
    let releaseRevoke = null;
    let pauseNextRevoke = false;
    let revokeStarted = null;

    const hostHook = vi.fn(async (envelope) => {
      calls.push(structuredClone(envelope));
      assertValidConsentEnvelope(envelope);
      const key = envelope.accountId + ":" + envelope.groupId;
      if (envelope.phase === "revoke") {
        if (pauseNextRevoke) {
          pauseNextRevoke = false;
          if (revokeStarted) revokeStarted();
          await new Promise((resolve) => {
            releaseRevoke = resolve;
          });
        }
        consents.delete(key);
        return { ok: true };
      }
      consents.set(key, envelope.people.map((p) => p.id));
      return { ok: true };
    });
    const grantsFor = (accountId, groupId) => consents.get(accountId + ":" + groupId) || [];

    let releaseLeave = null;
    let pauseNextLeave = false;
    let leaveStarted = null;
    const telegramApi = {
      leaveChat: vi.fn(async () => {
        if (pauseNextLeave) {
          pauseNextLeave = false;
          if (leaveStarted) leaveStarted();
          await new Promise((resolve) => {
            releaseLeave = resolve;
          });
        }
        return true;
      }),
    };

    const groups = createTelegramGroups({
      openclawDir: OPENCLAW_DIR,
      rootDir: kRootDir,
      telegramApi,
      validatePatch: async () => ({ ok: true, errors: [] }),
      hostConsent: hostHook,
      log: () => {},
    });

    // Seed an initial Trusted grant for Person A.
    const rev0 = groups.plan({ groupId: kGroup, body: { mode: "trusted", trusted: [{ id: kPersonA }] } }).revision;
    const seeded = await groups.setPolicy({
      groupId: kGroup,
      body: { mode: "trusted", trusted: [{ id: kPersonA }] },
      ifMatch: rev0,
    });
    expect(grantsFor("default", kGroup)).toEqual([kPersonA]);
    calls.length = 0;

    // Interleaving 1: block is in flight with leaveChat pending; a Trusted save lands and grants before leave finishes.
    pauseNextLeave = true;
    const leaveEntered = new Promise((resolve) => {
      leaveStarted = resolve;
    });
    const blockPromise = groups.setPolicy({
      groupId: kGroup,
      body: { mode: "blocked" },
      ifMatch: seeded.revision,
    });
    await leaveEntered;

    const blockedRow = groups.list().groups.find((g) => g.groupId === kGroup);
    expect(blockedRow.mode).toBe("blocked");
    const trustedDuringLeave = await groups.setPolicy({
      groupId: kGroup,
      body: { mode: "trusted", trusted: [{ id: kPersonA }, { id: kPersonB }] },
      ifMatch: blockedRow.revision,
    });
    expect(trustedDuringLeave.downstream).toMatchObject({
      state: "granted",
      scope: "chat-only",
      people: [kPersonA, kPersonB],
    });

    releaseLeave();
    await blockPromise;

    // No revoke was sent after the newer grant; host and saved row both hold the new grant.
    expect(calls.map((c) => c.phase)).toEqual(["grant"]);
    expect(calls[0].people).toEqual([{ id: kPersonA }, { id: kPersonB }]);
    expect(grantsFor("default", kGroup)).toEqual([kPersonA, kPersonB]);
    expect(groups.list().groups.find((g) => g.groupId === kGroup)).toMatchObject({
      mode: "trusted",
      downstream: { state: "granted", scope: "chat-only", people: [kPersonA, kPersonB] },
    });

    // Interleaving 2: block's revoke is in flight under mutationLock; a concurrent Trusted save waits until revoke finishes.
    calls.length = 0;
    pauseNextRevoke = true;
    const revokeEntered = new Promise((resolve) => {
      revokeStarted = resolve;
    });
    const blockPromise2 = groups.setPolicy({
      groupId: kGroup,
      body: { mode: "blocked" },
      ifMatch: trustedDuringLeave.revision,
    });
    await revokeEntered;
    const blockedRev2 = groups.list().groups.find((g) => g.groupId === kGroup).revision;
    const trustedDuringRevokePromise = groups.setPolicy({
      groupId: kGroup,
      body: { mode: "trusted", trusted: [{ id: kPersonA }] },
      ifMatch: blockedRev2,
    });
    releaseRevoke();
    await blockPromise2;
    const trustedDuringRevoke = await trustedDuringRevokePromise;
    expect(calls.map((c) => c.phase)).toEqual(["revoke", "grant"]);
    expect(grantsFor("default", kGroup)).toEqual([kPersonA]);
    expect(trustedDuringRevoke.downstream).toMatchObject({ state: "granted", people: [kPersonA] });

    // Plain order: block completes first, then Trusted save -> one revoke then one grant.
    calls.length = 0;
    const plainBlocked = await groups.setPolicy({
      groupId: kGroup,
      body: { mode: "blocked" },
      ifMatch: trustedDuringRevoke.revision,
    });
    expect(plainBlocked.mode).toBe("blocked");
    expect(plainBlocked.downstream).toBeNull();
    expect(grantsFor("default", kGroup)).toEqual([]);

    const plainGranted = await groups.setPolicy({
      groupId: kGroup,
      body: { mode: "trusted", trusted: [{ id: kPersonB }] },
      ifMatch: plainBlocked.revision,
    });
    expect(plainGranted.downstream).toMatchObject({ state: "granted", people: [kPersonB] });
    expect(calls.map((c) => c.phase)).toEqual(["revoke", "grant"]);
    expect(grantsFor("default", kGroup)).toEqual([kPersonB]);
  });
});

describe("a host grant belongs to the chat it was made for", () => {
  const kTrustA = { mode: "trusted", trusted: [{ id: kPersonA }] };

  const makeHost = () => {
    const consents = new Map();
    const calls = [];
    const hook = vi.fn(async (envelope) => {
      calls.push(structuredClone(envelope));
      assertValidConsentEnvelope(envelope);
      const key = envelope.accountId + ":" + envelope.groupId;
      if (envelope.phase === "revoke") {
        consents.delete(key);
        return { ok: true };
      }
      consents.set(key, envelope.people.map((p) => p.id));
      return { ok: true };
    });
    return { hook, calls, grantsFor: (accountId, groupId) => consents.get(accountId + ":" + groupId) || [] };
  };

  const makeGroups = (host) =>
    createTelegramGroups({
      openclawDir: OPENCLAW_DIR,
      rootDir: kRootDir,
      telegramApi: { leaveChat: async () => true },
      validatePatch: async () => ({ ok: true, errors: [] }),
      hostConsent: host.hook,
      log: () => {},
    });

  const moveConfigEntry = (pickGroups) => {
    const cfg = readConfig();
    const map = pickGroups(cfg);
    map[kGroup] = map[kOldGroup];
    delete map[kOldGroup];
    writeConfig(cfg);
  };

  const rowFor = (groups, accountId = "default") =>
    groups.list({ accountId }).groups.find((g) => g.groupId === kGroup);

  const expectNotGrantedThenGrantOnSave = async ({ groups, host, accountId = "default" }) => {
    const migrated = rowFor(groups, accountId);
    expect(migrated).toMatchObject({
      mode: "trusted",
      trusted: [{ id: kPersonA }],
      downstream: { state: "not_connected", authorized: false },
    });
    expect(migrated.downstream.humanStep).toMatch(/approve it again/);
    expect(host.grantsFor(accountId, kGroup)).toEqual([]);

    const callsBefore = host.calls.length;
    const saved = await groups.setPolicy({ accountId, groupId: kGroup, body: kTrustA, ifMatch: migrated.revision });
    expect(host.calls).toHaveLength(callsBefore + 1);
    expect(host.calls.at(-1)).toMatchObject({ phase: "grant", accountId, groupId: kGroup, people: [{ id: kPersonA }] });
    expect(host.grantsFor(accountId, kGroup)).toEqual([kPersonA]);
    expect(saved.downstream).toMatchObject({ state: "granted", scope: "chat-only", people: [kPersonA] });
    expect(rowFor(groups, accountId).downstream).toMatchObject({ state: "granted", people: [kPersonA] });
  };

  it("reads not connected for the new chat when the saved rule is carried over by a supergroup migration, and grants on the next save", async () => {
    const host = makeHost();
    const groups = makeGroups(host);
    const rev = groups.plan({ groupId: kOldGroup, body: kTrustA }).revision;
    const first = await groups.setPolicy({ groupId: kOldGroup, body: kTrustA, ifMatch: rev });
    expect(first.downstream).toMatchObject({ state: "granted", people: [kPersonA] });
    expect(host.grantsFor("default", kOldGroup)).toEqual([kPersonA]);

    moveConfigEntry((cfg) => cfg.channels.telegram.groups);
    groups.noteMigration({ oldGroupId: kOldGroup, newGroupId: kGroup });
    expect(groups.readState().groups[kGroup]).toMatchObject({ mode: "trusted", migratedFrom: kOldGroup });

    await expectNotGrantedThenGrantOnSave({ groups, host });
  });

  it("reads not connected for the new chat while the saved rule still sits under the old chat ID", async () => {
    const host = makeHost();
    const groups = makeGroups(host);
    const rev = groups.plan({ groupId: kOldGroup, body: kTrustA }).revision;
    await groups.setPolicy({ groupId: kOldGroup, body: kTrustA, ifMatch: rev });

    groups.noteMigration({ oldGroupId: kOldGroup, newGroupId: kGroup });
    moveConfigEntry((cfg) => cfg.channels.telegram.groups);
    expect(groups.readState().groups[kOldGroup]).toMatchObject({ mode: "trusted" });
    expect(groups.readState().groups[kGroup]).toBeUndefined();

    await expectNotGrantedThenGrantOnSave({ groups, host });
  });

  it("keeps another bot account's own grant on the new chat when a migrated rule is merged into it", async () => {
    const account = (token) => ({
      botToken: token,
      dmPolicy: "allowlist",
      allowFrom: [kOwner],
      groupPolicy: "allowlist",
      groups: { [kOtherGroup]: { enabled: false } },
    });
    writeConfig({
      commands: { ownerAllowFrom: ["telegram:" + kOwner] },
      gateway: { reload: { mode: "hybrid" } },
      channels: {
        telegram: {
          enabled: true,
          groupPolicy: "allowlist",
          accounts: {
            "bot-a": account(kBotId + ":synthetic-token-fixture-a"),
            "bot-b": account("100002:synthetic-token-fixture-b"),
          },
        },
      },
    });
    const host = makeHost();
    const groups = makeGroups(host);
    const trustB = { mode: "trusted", trusted: [{ id: kPersonB }] };

    const revA = groups.plan({ accountId: "bot-a", groupId: kOldGroup, body: kTrustA }).revision;
    await groups.setPolicy({ accountId: "bot-a", groupId: kOldGroup, body: kTrustA, ifMatch: revA });
    const revB = groups.plan({ accountId: "bot-b", groupId: kGroup, body: trustB }).revision;
    await groups.setPolicy({ accountId: "bot-b", groupId: kGroup, body: trustB, ifMatch: revB });
    expect(host.grantsFor("bot-a", kOldGroup)).toEqual([kPersonA]);
    expect(host.grantsFor("bot-b", kGroup)).toEqual([kPersonB]);

    moveConfigEntry((cfg) => cfg.channels.telegram.accounts["bot-a"].groups);
    groups.noteMigration({ oldGroupId: kOldGroup, newGroupId: kGroup });
    expect(Object.keys(groups.readState().groups[kGroup].accounts).sort()).toEqual(["bot-a", "bot-b"]);

    expect(rowFor(groups, "bot-b")).toMatchObject({
      mode: "trusted",
      downstream: { state: "granted", scope: "chat-only", people: [kPersonB] },
    });
    await expectNotGrantedThenGrantOnSave({ groups, host, accountId: "bot-a" });
    expect(host.grantsFor("bot-b", kGroup)).toEqual([kPersonB]);
    expect(rowFor(groups, "bot-b").downstream).toMatchObject({ state: "granted", people: [kPersonB] });
  });
});

describe("a block keeps track of the host grant and leaves another bot account's row readable", () => {
  const kTrustA = { mode: "trusted", trusted: [{ id: kPersonA }] };
  const kBlock = { mode: "blocked" };
  const kSilent = { mode: "silent" };

  const makeHost = () => {
    const consents = new Map();
    const calls = [];
    let failOnPhase = null;
    const hook = vi.fn(async (envelope) => {
      calls.push(structuredClone(envelope));
      assertValidConsentEnvelope(envelope);
      if (failOnPhase && envelope.phase === failOnPhase) {
        throw new Error("synthetic " + failOnPhase + " failure");
      }
      const key = envelope.accountId + ":" + envelope.groupId;
      if (envelope.phase === "revoke") {
        consents.delete(key);
        return { ok: true };
      }
      consents.set(key, envelope.people.map((p) => p.id));
      return { ok: true };
    });
    return {
      hook,
      calls,
      grantsFor: (accountId, groupId) => consents.get(accountId + ":" + groupId) || [],
      failOn: (phase) => {
        failOnPhase = phase;
      },
      sent: () => calls.map((c) => [c.phase, c.accountId, c.groupId]),
    };
  };

  const makeLeaveGate = () => {
    let pauseNext = false;
    let onEntered = null;
    let release = null;
    const leaveChat = vi.fn(async () => {
      if (pauseNext) {
        pauseNext = false;
        onEntered();
        await new Promise((resolve) => {
          release = resolve;
        });
      }
      return true;
    });
    return {
      leaveChat,
      pause: () => {
        pauseNext = true;
        return new Promise((resolve) => {
          onEntered = resolve;
        });
      },
      release: () => release(),
    };
  };

  const migratingLeave = async (id) => {
    if (String(id) === kOldGroup) {
      const error = new Error("Bad Request: group chat was upgraded to a supergroup chat");
      error.parameters = { migrate_to_chat_id: Number(kGroup) };
      throw error;
    }
    return true;
  };

  const makeGroups = (host, telegramApi = { leaveChat: async () => true }) =>
    createTelegramGroups({
      openclawDir: OPENCLAW_DIR,
      rootDir: kRootDir,
      telegramApi,
      validatePatch: async () => ({ ok: true, errors: [] }),
      hostConsent: host.hook,
      log: () => {},
    });

  const writeTwoBotConfig = () => {
    const account = (token) => ({
      botToken: token,
      dmPolicy: "allowlist",
      allowFrom: [kOwner],
      groupPolicy: "allowlist",
      groups: { [kOtherGroup]: { enabled: false } },
    });
    writeConfig({
      commands: { ownerAllowFrom: ["telegram:" + kOwner] },
      gateway: { reload: { mode: "hybrid" } },
      channels: {
        telegram: {
          enabled: true,
          groupPolicy: "allowlist",
          accounts: {
            "bot-a": account(kBotId + ":synthetic-token-fixture-a"),
            "bot-b": account("100002:synthetic-token-fixture-b"),
          },
        },
      },
    });
  };

  const rowFor = (groups, accountId = "default", groupId = kGroup) =>
    groups.list({ accountId }).groups.find((g) => g.groupId === groupId);

  const warningCodes = (row) => row.warnings.map((warning) => warning.code);

  const save = (groups, { accountId = "default", groupId = kGroup, body }) =>
    groups.setPolicy({
      accountId,
      groupId,
      body,
      ifMatch: groups.plan({ accountId, groupId, body }).revision,
    });

  const savedDownstream = (groups, accountId = "default", groupId = kGroup) =>
    groups.readState().groups[groupId]?.accounts?.[accountId]?.downstream ?? null;

  const botGroups = (accountId) => readConfig().channels.telegram.accounts[accountId].groups;

  it("lets a bot account with no saved rule block a group on the first try while another bot account trusts it", async () => {
    writeTwoBotConfig();
    const host = makeHost();
    const groups = makeGroups(host);
    await save(groups, { accountId: "bot-a", body: kTrustA });

    const blocked = await save(groups, { accountId: "bot-b", body: kBlock });

    expect(blocked).toMatchObject({ mode: "blocked", changed: true });
    expect(groups.readState().groups[kGroup].pendingBlockAt).toBeUndefined();
    expect(botGroups("bot-b")[kGroup]).toEqual({ enabled: false });
    expect(botGroups("bot-a")[kGroup]).toMatchObject({ enabled: true });
    expect(host.sent()).toEqual([["grant", "bot-a", kGroup]]);
    expect(host.grantsFor("bot-a", kGroup)).toEqual([kPersonA]);
  });

  it("keeps a bot account's own rule, people and host note on its row when another bot account blocks the group, and says so", async () => {
    writeTwoBotConfig();
    const host = makeHost();
    const groups = makeGroups(host);
    await save(groups, { accountId: "bot-a", body: kTrustA });
    const before = rowFor(groups, "bot-a");
    expect(warningCodes(before)).not.toContain("blocked_by_other_account");
    await save(groups, { accountId: "bot-b", body: kSilent });

    await save(groups, { accountId: "bot-b", body: kBlock });

    const during = rowFor(groups, "bot-a");
    expect(during).toMatchObject({
      mode: "trusted",
      trusted: [{ id: kPersonA }],
      downstream: { state: "granted", people: [kPersonA] },
    });
    expect(warningCodes(during)).toContain("blocked_by_other_account");
    expect(during.revision).not.toBe(before.revision);
    expect(botGroups("bot-a")[kGroup].allowFrom).toContain(kPersonA);
    expect(host.grantsFor("bot-a", kGroup)).toEqual([kPersonA]);
    expect(host.sent()).toEqual([["grant", "bot-a", kGroup]]);

    await expect(
      groups.setPolicy({
        accountId: "bot-a",
        groupId: kGroup,
        body: { mode: "trusted", trusted: [{ id: kPersonA }, { id: kPersonB }] },
        ifMatch: before.revision,
      }),
    ).rejects.toMatchObject({ code: "revision_mismatch", status: 412 });
    expect(host.sent()).toEqual([["grant", "bot-a", kGroup]]);

    await save(groups, { accountId: "bot-b", body: kSilent });
    const lifted = rowFor(groups, "bot-a");
    expect(lifted).toMatchObject({ mode: "trusted", downstream: { state: "granted", people: [kPersonA] } });
    expect(warningCodes(lifted)).not.toContain("blocked_by_other_account");
    expect(lifted.revision).toBe(before.revision);

    await save(groups, { accountId: "bot-b", body: kBlock });
    const again = rowFor(groups, "bot-a");
    expect(warningCodes(again)).toContain("blocked_by_other_account");
    const blockedA = await groups.setPolicy({
      accountId: "bot-a",
      groupId: kGroup,
      body: kBlock,
      ifMatch: again.revision,
    });
    expect(blockedA.mode).toBe("blocked");
    expect(host.calls.at(-1)).toMatchObject({ phase: "revoke", accountId: "bot-a", groupId: kGroup });
    expect(host.grantsFor("bot-a", kGroup)).toEqual([]);
    const after = rowFor(groups, "bot-a");
    expect(after).toMatchObject({ mode: "blocked", downstream: null });
    expect(warningCodes(after)).not.toContain("blocked_by_other_account");
  });

  it("records the host grant as still to be revoked before a block starts leaving the group", async () => {
    const host = makeHost();
    const gate = makeLeaveGate();
    const groups = makeGroups(host, { leaveChat: gate.leaveChat });
    const trusted = await save(groups, { body: kTrustA });

    const entered = gate.pause();
    const blockPromise = groups.setPolicy({ groupId: kGroup, body: kBlock, ifMatch: trusted.revision });
    await entered;

    expect(savedDownstream(groups)).toEqual({ state: "revoke_pending", groupId: kGroup, groupIds: [kGroup] });
    expect(host.grantsFor("default", kGroup)).toEqual([kPersonA]);

    gate.release();
    const blocked = await blockPromise;
    expect(host.sent()).toEqual([
      ["grant", "default", kGroup],
      ["revoke", "default", kGroup],
    ]);
    expect(host.grantsFor("default", kGroup)).toEqual([]);
    expect(savedDownstream(groups)).toBeNull();
    expect(blocked.downstream).toBeNull();
    expect(rowFor(groups)).toMatchObject({ mode: "blocked", downstream: null });
  });

  it("does not lose a failed host revoke when the group is saved Silent while the block is still leaving", async () => {
    const host = makeHost();
    const gate = makeLeaveGate();
    const groups = makeGroups(host, { leaveChat: gate.leaveChat });
    const trusted = await save(groups, { body: kTrustA });
    host.failOn("revoke");

    const entered = gate.pause();
    const blockPromise = groups.setPolicy({ groupId: kGroup, body: kBlock, ifMatch: trusted.revision });
    await entered;
    const leaving = rowFor(groups);
    expect(leaving.mode).toBe("blocked");
    await expect(
      groups.setPolicy({ groupId: kGroup, body: kSilent, ifMatch: leaving.revision }),
    ).rejects.toMatchObject({ code: "host_consent_failed", status: 502 });

    gate.release();
    await blockPromise;
    const warned = rowFor(groups);
    expect(warned).toMatchObject({ mode: "blocked", downstream: { state: "not_connected", authorized: false } });
    expect(savedDownstream(groups)).toEqual({ state: "revoke_pending", groupId: kGroup, groupIds: [kGroup] });
    expect(host.grantsFor("default", kGroup)).toEqual([kPersonA]);

    host.failOn(null);
    const retried = await groups.setPolicy({ groupId: kGroup, body: kBlock, ifMatch: warned.revision });
    expect(host.calls.map((c) => c.phase)).toEqual(["grant", "revoke", "revoke", "revoke"]);
    expect(host.grantsFor("default", kGroup)).toEqual([]);
    expect(savedDownstream(groups)).toBeNull();
    expect(retried.downstream).toBeNull();
  });

  it("revokes the supergroup's host grant when a block of the old basic group finds it has migrated", async () => {
    const host = makeHost();
    const groups = makeGroups(host, { leaveChat: migratingLeave });
    await save(groups, { body: kTrustA });

    const blocked = await save(groups, { groupId: kOldGroup, body: kBlock });

    expect(blocked.mode).toBe("blocked");
    expect(host.sent()).toEqual([
      ["grant", "default", kGroup],
      ["revoke", "default", kGroup],
    ]);
    expect(host.grantsFor("default", kGroup)).toEqual([]);
    expect(savedDownstream(groups)).toBeNull();
    expect(rowFor(groups)).toMatchObject({ mode: "blocked", downstream: null });
  });

  it("keeps the supergroup's host grant on record when that revoke fails, and sends it again on the next block", async () => {
    const host = makeHost();
    const groups = makeGroups(host, { leaveChat: migratingLeave });
    await save(groups, { body: kTrustA });
    host.failOn("revoke");

    await save(groups, { groupId: kOldGroup, body: kBlock });

    expect(host.grantsFor("default", kGroup)).toEqual([kPersonA]);
    expect(savedDownstream(groups)).toEqual({ state: "revoke_pending", groupId: kGroup, groupIds: [kGroup] });
    const warned = rowFor(groups);
    expect(warned).toMatchObject({ mode: "blocked", downstream: { state: "not_connected", authorized: false } });
    expect(warned.downstream.humanStep).toMatch(/Block the group again/);

    host.failOn(null);
    const retried = await groups.setPolicy({ groupId: kGroup, body: kBlock, ifMatch: warned.revision });
    expect(host.sent()).toEqual([
      ["grant", "default", kGroup],
      ["revoke", "default", kGroup],
      ["revoke", "default", kGroup],
    ]);
    expect(host.grantsFor("default", kGroup)).toEqual([]);
    expect(savedDownstream(groups)).toBeNull();
    expect(retried.downstream).toBeNull();
  });
});

describe("GET /api/telegram/groups/:groupId/people edge cases", () => {
  const buildApp = ({ telegramApi, resolveTelegramApi = null, actor = null } = {}) => {
    const groups = createTelegramGroups({
      openclawDir: OPENCLAW_DIR,
      rootDir: kRootDir,
      telegramApi,
      ...(typeof resolveTelegramApi === "function" ? { resolveTelegramApi } : {}),
      validatePatch: async () => ({ ok: true, errors: [] }),
      log: () => {},
    });
    const app = express();
    app.use(express.json());
    if (actor) app.use((req, _res, next) => ((req.alphaclawActor = actor), next()));
    registerTelegramGroupRoutes({ app, telegramApi, telegramGroups: groups });
    return { app, groups };
  };

  it("excludes bots, anonymous admin bot, non-members, and blocked senders, and sets Cache-Control: private, no-store", async () => {
    const cfg = baseConfig({
      telegram: {
        groups: {
          [kOtherGroup]: {
            enabled: true,
            groupPolicy: "allowlist",
            allowFrom: [kOwner, kPersonB, "44004", "55005", "66006"],
          },
        },
      },
    });
    writeConfig(cfg);
    const telegramApi = {
      getMe: vi.fn(async () => ({ id: Number(kBotId), is_bot: true, first_name: "Bot" })),
      getChatAdministrators: vi.fn(async () => [
        { status: "creator", user: { id: Number(kOwner), is_bot: false, first_name: "Owner", last_name: "One" } },
        { status: "administrator", user: { id: Number(kPersonA), is_bot: false, first_name: "Alex", last_name: "Admin" } },
        { status: "administrator", user: { id: Number(kBotId), is_bot: true, first_name: "Bot" } },
        { status: "administrator", user: { id: 999999, is_bot: true, first_name: "OtherBot" } },
        { status: "administrator", user: { id: 1087968824, is_bot: false, first_name: "GroupAnonymousBot" } },
      ]),
      getChatMember: vi.fn(async (_chatId, userId) => {
        const id = String(userId);
        if (id === kPersonB) return { status: "member", user: { id: Number(kPersonB), is_bot: false, username: "morgan_member" } };
        if (id === "44004") return { status: "left", user: { id: 44004, is_bot: false, first_name: "Left" } };
        if (id === "55005") return { status: "restricted", is_member: false, user: { id: 55005, is_bot: false, first_name: "RestrictedOut" } };
        if (id === "66006") return { status: "restricted", is_member: true, user: { id: 66006, is_bot: false, first_name: "RestrictedIn" } };
        return { status: "kicked", user: { id: Number(id), is_bot: false, first_name: "" } };
      }),
    };
    const { app, groups } = buildApp({ telegramApi });
    groups.setBlockedSenders({ senders: [{ id: "66006" }] });

    const res = await request(app).get("/api/telegram/groups/" + kGroup + "/people");
    expect(res.status).toBe(200);
    expect(res.headers["cache-control"]).toBe("private, no-store");
    expect(res.body.people).toHaveLength(3);
    expect(res.body.people).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: kPersonA, name: "Alex Admin", verified: true, isOwner: false }),
        expect.objectContaining({ id: kPersonB, name: "@morgan_member", verified: true, isOwner: false }),
        expect.objectContaining({ id: kOwner, name: "Owner One", verified: true, isOwner: true }),
      ]),
    );
  });

  it("refuses invalid groupId, invalid accountId, migrated groupId, and agent actor", async () => {
    const telegramApi = { getMe: vi.fn(), getChatAdministrators: vi.fn(), getChatMember: vi.fn() };
    const { app, groups } = buildApp({ telegramApi });
    groups.noteMigration({ oldGroupId: kOldGroup, newGroupId: kGroup });

    expect((await request(app).get("/api/telegram/groups/not-an-id/people")).status).toBe(400);
    expect((await request(app).get("/api/telegram/groups/" + kGroup + "/people?accountId=__proto__")).status).toBe(400);
    const mig = await request(app).get("/api/telegram/groups/" + kOldGroup + "/people");
    expect(mig.status).toBe(409);
    expect(mig.body).toMatchObject({ code: "group_migrated", migratedTo: kGroup });

    const { app: agentApp } = buildApp({ telegramApi, actor: { type: "agent" } });
    const denied = await request(agentApp).get("/api/telegram/groups/" + kGroup + "/people");
    expect(denied.status).toBe(403);
    expect(denied.body.code).toBe("humans_only");
    expect(telegramApi.getMe).not.toHaveBeenCalled();
  });

  it("uses each account's own Telegram client, excludes that account's bot id, and refuses unresolvable named accounts without calling default", async () => {
    const kNamedOwner = "10001";
    const kAvery = "20001";
    const kBlake = "30002";
    const kDefaultBotId = "100000";
    const kBotBId = "200000";
    const kBotBToken = kBotBId + ":syntheticTokenValueForBotB000000";

    writeConfig({
      commands: { ownerAllowFrom: ["telegram:" + kNamedOwner] },
      gateway: { reload: { mode: "hybrid" } },
      channels: {
        telegram: {
          enabled: true,
          groupPolicy: "allowlist",
          accounts: {
            default: {
              dmPolicy: "allowlist",
              allowFrom: [kNamedOwner],
              groupPolicy: "allowlist",
              groups: { [kOtherGroup]: { enabled: true, groupPolicy: "allowlist", allowFrom: [kNamedOwner, kBlake] } },
            },
            "bot-b": {
              botToken: kBotBToken,
              dmPolicy: "allowlist",
              allowFrom: [kNamedOwner],
              groupPolicy: "allowlist",
              groups: { [kOtherGroup]: { enabled: true, groupPolicy: "allowlist", allowFrom: [kNamedOwner, kBlake] } },
            },
            "bot-missing": {
              dmPolicy: "allowlist",
              allowFrom: [kNamedOwner],
              groupPolicy: "allowlist",
              groups: { [kOtherGroup]: { enabled: false } },
            },
            "bot-bad": {
              botToken: "${NOT_A_TELEGRAM_TOKEN}",
              dmPolicy: "allowlist",
              allowFrom: [kNamedOwner],
              groupPolicy: "allowlist",
              groups: { [kOtherGroup]: { enabled: false } },
            },
          },
        },
      },
    });

    const defaultClient = {
      getMe: vi.fn(async () => ({ id: Number(kDefaultBotId), is_bot: true, first_name: "Synthetic Bot" })),
      getChatAdministrators: vi.fn(async () => [
        { status: "creator", user: { id: Number(kNamedOwner), is_bot: false, first_name: "Owner" } },
        { status: "administrator", user: { id: Number(kDefaultBotId), is_bot: false, first_name: "Default Self" } },
      ]),
      getChatMember: vi.fn(async (_chatId, userId) => {
        if (String(userId) === kBlake) {
          return { status: "member", user: { id: Number(kBlake), is_bot: false, first_name: "Blake", last_name: "Example" } };
        }
        return { status: "left", user: { id: Number(userId), is_bot: false } };
      }),
    };
    const botBClient = {
      getMe: vi.fn(async () => ({ id: Number(kBotBId), is_bot: true, first_name: "Synthetic Bot B" })),
      getChatAdministrators: vi.fn(async () => [
        { status: "administrator", user: { id: Number(kAvery), is_bot: false, first_name: "Avery", last_name: "Example" } },
        // Deliberately omit is_bot:true to verify bot-b's own botId exclusion comes from bot-b's getMe().
        { status: "administrator", user: { id: Number(kBotBId), is_bot: false, first_name: "Bot B Self" } },
      ]),
      getChatMember: vi.fn(async (_chatId, userId) => {
        if (String(userId) === kBlake) {
          return { status: "member", user: { id: Number(kBlake), is_bot: false, first_name: "Blake", last_name: "Example" } };
        }
        return { status: "left", user: { id: Number(userId), is_bot: false } };
      }),
    };

    const resolveTelegramApi = (acctId, { cfg } = {}) =>
      resolveStrictAccountTelegramApi(acctId, defaultClient, {
        readConfig: () => cfg,
        env: {},
        createApi: (getToken) => {
          if (getToken() === kBotBToken) return botBClient;
          throw new Error("unexpected token passed to createApi");
        },
      });

    const { app } = buildApp({ telegramApi: defaultClient, resolveTelegramApi });

    // Named account bot-b calls only bot-b's client and excludes bot-b's own bot id.
    const resB = await request(app).get("/api/telegram/groups/" + kGroup + "/people?accountId=bot-b");
    expect(resB.status).toBe(200);
    expect(resB.headers["cache-control"]).toBe("private, no-store");
    expect(resB.body.accountId).toBe("bot-b");
    expect(resB.body.people.map((p) => p.id)).toEqual([kAvery, kBlake]);
    expect(resB.body.people.some((p) => p.id === kBotBId)).toBe(false);
    expect(botBClient.getMe).toHaveBeenCalledTimes(1);
    expect(botBClient.getChatAdministrators).toHaveBeenCalledWith(kGroup);
    expect(defaultClient.getMe).not.toHaveBeenCalled();
    expect(defaultClient.getChatAdministrators).not.toHaveBeenCalled();
    expect(defaultClient.getChatMember).not.toHaveBeenCalled();

    // Default account still uses the default client and excludes the default bot id.
    botBClient.getMe.mockClear();
    botBClient.getChatAdministrators.mockClear();
    botBClient.getChatMember.mockClear();
    const resDefault = await request(app).get("/api/telegram/groups/" + kGroup + "/people");
    expect(resDefault.status).toBe(200);
    expect(resDefault.body.accountId).toBe("default");
    expect(resDefault.body.people.map((p) => p.id).sort()).toEqual([kNamedOwner, kBlake].sort());
    expect(resDefault.body.people.some((p) => p.id === kDefaultBotId)).toBe(false);
    expect(defaultClient.getMe).toHaveBeenCalledTimes(1);
    expect(botBClient.getMe).not.toHaveBeenCalled();

    // Named accounts whose bot cannot be resolved fail closed with 409 telegram_not_configured
    // and never call the default client or another account's client.
    defaultClient.getMe.mockClear();
    defaultClient.getChatAdministrators.mockClear();
    defaultClient.getChatMember.mockClear();
    for (const unresolvable of ["bot-missing", "bot-bad", "bot-unknown"]) {
      const resUnresolved = await request(app).get(
        "/api/telegram/groups/" + kGroup + "/people?accountId=" + unresolvable,
      );
      expect(resUnresolved.status).toBe(409);
      expect(resUnresolved.headers["cache-control"]).toBe("private, no-store");
      expect(resUnresolved.body).toMatchObject({
        code: "telegram_not_configured",
        sideEffects: "none",
      });
    }
    expect(defaultClient.getMe).not.toHaveBeenCalled();
    expect(defaultClient.getChatAdministrators).not.toHaveBeenCalled();
    expect(defaultClient.getChatMember).not.toHaveBeenCalled();
    expect(botBClient.getMe).not.toHaveBeenCalled();

    // Even without an explicit resolveTelegramApi injected, a named account never falls back to defaultClient.
    const { app: noResolverApp } = buildApp({ telegramApi: defaultClient });
    const resNoResolver = await request(noResolverApp).get("/api/telegram/groups/" + kGroup + "/people?accountId=bot-b");
    expect(resNoResolver.status).toBe(409);
    expect(resNoResolver.body).toMatchObject({ code: "telegram_not_configured", sideEffects: "none" });
    expect(defaultClient.getMe).not.toHaveBeenCalled();
  });
});
