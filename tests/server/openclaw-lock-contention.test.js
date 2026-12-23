// Read-only lock-contention diagnostics (replaces the destructive stale-lock
// sweep after the openclaw 2026.9.1-beta.1 tarball showed the coordinator is
// an exclusive SQLite transaction held by a LIVE process — never a stale file).
const fs = require("fs");
const {
  kStateContentionPattern,
  kGatewayProcessPattern,
  kGatewayServingCmdlinePattern,
  kGatewayOwnershipConflictPattern,
  kOwnerLeaseHeldPattern,
  classifyOwnershipConflict,
  parseProcStat,
  readProcStartTicks,
  readProcParentPid,
  readProcTgid,
  isProcessThreadGroupLeader,
  readContainerStartTicks,
  readContainerStartMs,
  describeLockContention,
  listLiveOpenclawProcesses,
  listLockDirs,
  looksLikeLockContention,
  isOpenclawArgv,
  parseProcCmdline,
} = require("../../lib/server/openclaw-lock-contention");
const { kOpenclawArgvFixtures } = require("./fixtures/openclaw-argv-fixtures");

const hasProc = process.platform === "linux" && fs.existsSync(`/proc/${process.pid}/status`);
// A Node process always has V8/libuv sibling threads, but the real-TID cases
// are only meaningful when /proc/self/task lists more than the leader (CEO
// amendment 1b/6.1): skip, never fake, when it does not.
const hasSiblingThreads = hasProc && fs.readdirSync("/proc/self/task").length > 1;

const fakeProc = (table) => ({
  fsModule: {
    readdirSync: (p) =>
      p === "/proc" ? [...Object.keys(table), "self", "cpuinfo"] : [],
  },
  readCmdline: (pid) => table[String(pid)]?.cmdline ?? null,
  isZombie: (pid) => table[String(pid)]?.zombie === true,
});

describe("isOpenclawArgv (program-position rule, v0.9.81 — shared truth table)", () => {
  // Every row of the shared table carries both expectations; gateway.test.js
  // consumes the same rows for listGatewayPids so the four consumers of the
  // one matcher cannot drift apart.
  for (const row of kOpenclawArgvFixtures) {
    it(`${row.openclaw ? "matches" : "does not match"}: ${row.name}`, () => {
      expect(isOpenclawArgv(row.argv)).toBe(row.openclaw);
    });
  }
  it("the table has both shapes and pins the production false positive", () => {
    expect(kOpenclawArgvFixtures.some((row) => row.openclaw && row.gateway)).toBe(true);
    expect(kOpenclawArgvFixtures.some((row) => row.openclaw && !row.gateway)).toBe(true);
    const tail = kOpenclawArgvFixtures.find((row) => row.argv[0] === "tail");
    expect(tail).toMatchObject({ openclaw: false, gateway: false });
    expect(tail.argv.join(" ")).toContain("/tmp/openclaw/openclaw-2026-09-08.log");
    // A `gateway: true` row is always an OpenClaw process — the table cannot
    // describe a gateway that the matcher would not see.
    for (const row of kOpenclawArgvFixtures) {
      if (row.gateway) expect(row.openclaw).toBe(true);
    }
  });
  it("skips the value of a space-separated value-taking runtime flag and honours `--`", () => {
    expect(isOpenclawArgv(["node", "--import", "/opt/preload.mjs", "/srv/other/app.js"])).toBe(false);
    expect(
      isOpenclawArgv(["node", "--import", "/opt/preload.mjs", "/app/node_modules/openclaw/dist/entry.js"]),
    ).toBe(true);
    // Upstream parity (rule 3): the entry script anywhere in argv still counts
    // — a wrapper that passes it as a flag value is an OpenClaw process.
    expect(
      isOpenclawArgv(["node", "--import", "/app/node_modules/openclaw/dist/entry.js", "/srv/other/app.js"]),
    ).toBe(true);
    expect(isOpenclawArgv(["node", "--", "/app/node_modules/openclaw/dist/entry.js", "status"])).toBe(true);
    expect(isOpenclawArgv(["node", "--inspect", "/app/node_modules/openclaw/dist/entry.js"])).toBe(true);
  });
  it("parses NUL-separated /proc cmdline", () => {
    expect(parseProcCmdline("openclaw\0gateway\0run\0")).toEqual(["openclaw", "gateway", "run"]);
  });
});

describe("listLiveOpenclawProcesses", () => {
  it("lists live non-zombie openclaw-ish processes, skipping self, kernel threads, zombies, and non-openclaw", () => {
    const table = {
      1: { cmdline: "node\0/app/bin/alphaclaw.js\0start\0" },
      57: { cmdline: "openclaw\0gateway\0run\0" },
      91: { cmdline: "node\0/app/node_modules/openclaw/dist/entry.js\0doctor\0--fix\0--yes\0" },
      92: { cmdline: "openclaw\0doctor\0--json\0", zombie: true },
      200: { cmdline: "" }, // kernel thread
      300: { cmdline: "/usr/sbin/crond\0-n\0" },
      4242: { cmdline: "openclaw\0status\0" }, // self
    };
    const live = listLiveOpenclawProcesses({ ...fakeProc(table), selfPid: 4242 });
    expect(live.map((p) => p.pid).sort()).toEqual([57, 91]);
    expect(live.find((p) => p.pid === 91).cmdline).toContain("doctor --fix --yes");
  });
  it("the production false positive: a `tail -F` on OpenClaw's log file is NOT a live openclaw process; a real gateway beside it is", () => {
    const table = {
      348161: { cmdline: "tail\0-c\0+1\0-F\0/tmp/openclaw/openclaw-2026-09-08.log\0" },
      348200: { cmdline: "less\0/data/openclaw/x.log\0" },
      348300: { cmdline: "openclaw\0gateway\0run\0" },
    };
    expect(listLiveOpenclawProcesses({ ...fakeProc(table), selfPid: 1 })).toEqual([
      { pid: 348300, cmdline: "openclaw gateway run" },
    ]);
    delete table[348300];
    expect(listLiveOpenclawProcesses({ ...fakeProc(table), selfPid: 1 })).toEqual([]);
  });
  it("over the shared fixture table, lists exactly the `openclaw: true` rows", () => {
    const table = {};
    kOpenclawArgvFixtures.forEach((row, index) => {
      table[String(1000 + index)] = { cmdline: row.argv.map((a) => `${a}\0`).join("") };
    });
    const live = listLiveOpenclawProcesses({ ...fakeProc(table), selfPid: 1, limit: Infinity });
    const expected = kOpenclawArgvFixtures
      .map((row, index) => (row.openclaw ? 1000 + index : null))
      .filter((pid) => pid !== null);
    expect(live.map((p) => p.pid)).toEqual(expected);
  });
  it("returns [] when /proc is unavailable (non-Linux) — never throws", () => {
    expect(
      listLiveOpenclawProcesses({
        fsModule: { readdirSync: () => { throw new Error("ENOENT"); } },
      }),
    ).toEqual([]);
  });

  // C12: /proc lists pids ascending, so the default 12-entry cap over every
  // openclaw-ish process drops the NEWEST pids — the just-spawned gateway a
  // restart verdict needs. `match` narrows before the cap; `limit` lifts it.
  describe("14 openclaw-ish processes with the gateways at the highest pids", () => {
    const table = {};
    // 12 lower-pid one-shot CLI children (doctor/status/tools under the
    // openclaw package) fill the default cap on a busy host.
    for (let i = 0; i < 12; i += 1) {
      table[String(100 + i)] = {
        cmdline: `node\0/app/node_modules/openclaw/dist/entry.js\0doctor\0--json\0`,
      };
    }
    table["5000"] = { cmdline: "openclaw\0gateway\0--force\0" };
    table["5001"] = { cmdline: "node\0/app/node_modules/openclaw/dist/entry.js\0gateway\0run\0" };
    const isGatewayArgv = (argv) => /(^|\s)gateway(\s|$)/.test(argv.join(" "));

    it("the default (human evidence) scan stays capped at 12 and misses both gateways", () => {
      const live = listLiveOpenclawProcesses({ ...fakeProc(table), selfPid: 1 });
      expect(live).toHaveLength(12);
      expect(live.map((p) => p.pid)).not.toContain(5000);
      expect(live.map((p) => p.pid)).not.toContain(5001);
    });

    it("`match` filters BEFORE the cap so the gateway pids are found under the default cap", () => {
      const live = listLiveOpenclawProcesses({
        ...fakeProc(table),
        selfPid: 1,
        match: isGatewayArgv,
      });
      expect(live.map((p) => p.pid).sort()).toEqual([5000, 5001]);
    });

    it("`limit: Infinity` lifts the cap; a junk limit falls back to the default", () => {
      expect(
        listLiveOpenclawProcesses({ ...fakeProc(table), selfPid: 1, limit: Infinity }),
      ).toHaveLength(14);
      expect(
        listLiveOpenclawProcesses({ ...fakeProc(table), selfPid: 1, limit: "all" }),
      ).toHaveLength(12);
      expect(
        listLiveOpenclawProcesses({ ...fakeProc(table), selfPid: 1, limit: 3 }),
      ).toHaveLength(3);
    });
  });
});

describe("describeLockContention", () => {
  it("names the live holder candidates and the lock dirs, and NEVER deletes anything", () => {
    const table = { 57: { cmdline: "openclaw\0gateway\0run\0" } };
    const fsModule = {
      readdirSync: (p) => {
        if (p === "/proc") return ["57"];
        if (p === "/tmp-fake") return ["openclaw-state-locks-0", "other", "openclaw-state-locks"];
        return [];
      },
      rmSync: () => { throw new Error("must never be called"); },
      unlinkSync: () => { throw new Error("must never be called"); },
    };
    const report = describeLockContention({
      site: "restart",
      tmpDir: "/tmp-fake",
      fsModule,
      readCmdline: fakeProc(table).readCmdline,
      isZombie: () => false,
      selfPid: 1,
    });
    expect(report.live).toEqual([{ pid: 57, cmdline: "openclaw gateway run" }]);
    expect(report.lockDirs).toEqual(["openclaw-state-locks-0", "openclaw-state-locks"]);
    expect(report.lines[0]).toContain("pid 57 (openclaw gateway run)");
    expect(report.lines[1]).toContain("must never be deleted while a holder may be live");
  });
  it("says so when no live openclaw process exists (holder already exited — retry should succeed)", () => {
    const report = describeLockContention({
      site: "boot",
      tmpDir: "/nope",
      fsModule: { readdirSync: () => [] },
      readCmdline: () => null,
      isZombie: () => false,
    });
    expect(report.live).toEqual([]);
    expect(report.lines[0]).toContain("no live openclaw processes found");
  });
});

describe("looksLikeLockContention", () => {
  it("matches 2026.10.2's state-owner contention refusal (GatewayStateOwnerContentionError, verbatim prefix) and not an unrelated busy text", () => {
    const text =
      "Gateway failed to start: failed to acquire gateway state ownership; waited 30012ms for Gateway state ownership: OpenClaw state database is busy at /data/.openclaw/openclaw.sqlite. holder 312 at gw-host, last renewed 2 s ago. The holder 312 is alive on this host, stop it first. Wait for the other OpenClaw process to finish, then retry.";
    expect(looksLikeLockContention(text)).toBe(true);
    expect(looksLikeLockContention("OpenClaw state database is busy at /tmp/x.sqlite.")).toBe(true);
    expect(kStateContentionPattern.test("openclaw STATE DATABASE IS BUSY AT /x")).toBe(true);
    expect(looksLikeLockContention("the build server is busy at the moment")).toBe(false);
  });

  it("matches upstream's contention refusals and SQLite busy signatures", () => {
    expect(looksLikeLockContention("ERROR another OpenClaw process owns state-lifecycle")).toBe(true);
    expect(looksLikeLockContention("failed: another OpenClaw process owns gateway-lifecycle")).toBe(true);
    expect(looksLikeLockContention("SqliteError: database is locked")).toBe(true);
    expect(looksLikeLockContention("bind: address already in use")).toBe(false);
    expect(looksLikeLockContention("")).toBe(false);
  });

  // Issue #54 lease-failure texts, verified against the 2026.9.1-beta.1 dist.
  it("matches every state-lease failure text (LOST / TIMEOUT / STORAGE_FAILED / lock wait)", () => {
    const fixtures = [
      "SQLite transaction lock wait failed",
      "Error: lease migration.legacy-audit/filesystem-sqlite-boundary was lost",
      "OPENCLAW_STATE_LEASE_LOST",
      "timed out waiting for lease migration.legacy-audit/filesystem-sqlite-boundary",
      "OPENCLAW_STATE_LEASE_TIMEOUT: acquire gave up after 5000ms",
      "failed to acquire lease migration.legacy-audit/filesystem-sqlite-boundary",
      "OPENCLAW_STATE_LEASE_STORAGE_FAILED",
      // Verbatim from the real CLIs (2026.8.2 and 2026.9.1-beta.1, captured
      // live): the label is four words, so a one-token label slot misses it.
      "timed out waiting for legacy audit migration lease migration.legacy-audit/filesystem-sqlite-boundary",
      "failed to acquire legacy audit migration lease migration.legacy-audit/filesystem-sqlite-boundary",
      "legacy audit migration lease migration.legacy-audit/filesystem-sqlite-boundary was lost",
      // 2026.9.8 replaced the acquire timeout with OPENCLAW_STATE_LEASE_HELD.
      "OPENCLAW_STATE_LEASE_HELD",
      "legacy audit migration lease migration.legacy-audit/filesystem-sqlite-boundary is held by 4242:5f0c (lease epoch 7)",
    ];
    for (const text of fixtures) {
      expect(looksLikeLockContention(text), text).toBe(true);
      expect(kStateContentionPattern.test(text), text).toBe(true);
    }
  });

  it("does not over-match unrelated acquire/lost wording without the <scope>/<key> token", () => {
    for (const text of [
      "failed to acquire the network interface",
      "connection was lost",
      "timed out waiting for the gateway to answer",
      "ENOENT: no such file or directory, lstat '/data/x.lock'",
      // URLs and file paths carry a slash too; only a lease token counts
      // (a false verdict would retry inside the quiesce and make the failure
      // reuse-eligible).
      "timed out waiting for https://registry.npmjs.org/openclaw",
      "failed to acquire artifact /tmp/openclaw-prepare-x/pkg.tgz",
      "download of /data/backups/openclaw/x.tar.gz was lost",
      "/data/backups/openclaw/x.tar.gz is held by another process",
    ]) {
      expect(looksLikeLockContention(text), text).toBe(false);
    }
  });

  it("exports ONE combined pattern that both consumers share (case-insensitive)", () => {
    expect(kStateContentionPattern).toBeInstanceOf(RegExp);
    expect(kStateContentionPattern.flags).toContain("i");
    expect(kStateContentionPattern.test("sqlite TRANSACTION LOCK WAIT FAILED")).toBe(true);
    expect(kStateContentionPattern.test("Another OpenClaw Process Owns State-Lifecycle")).toBe(true);
  });
});

describe("gateway process patterns (evidence vs serving)", () => {
  const kServing = [
    "openclaw gateway run",
    "node /app/node_modules/openclaw/dist/entry.js gateway run --dev",
    "openclaw gateway --force",
    "/opt/x/openclaw-gateway",
  ];
  const kCliVerbs = [
    "openclaw gateway status",
    "openclaw gateway stop --force",
    "openclaw gateway restart",
    "openclaw gateway call health",
    "openclaw gateway --help",
  ];

  it("the EVIDENCE pattern matches every gateway-ish process, CLI verbs included (unchanged after the move from gateway.js)", () => {
    expect(kGatewayProcessPattern.source).toBe("(^|\\s)gateway(\\s|$)|openclaw-gateway");
    for (const cmdline of [...kServing, ...kCliVerbs]) {
      expect(kGatewayProcessPattern.test(cmdline), cmdline).toBe(true);
    }
    expect(kGatewayProcessPattern.test("openclaw doctor --json")).toBe(false);
    expect(kGatewayProcessPattern.test("node /app/bin/alphaclaw.js start")).toBe(false);
  });

  it("the SERVING pattern accepts only processes that can own the port and rejects the CLI verbs", () => {
    for (const cmdline of kServing) {
      expect(kGatewayServingCmdlinePattern.test(cmdline), cmdline).toBe(true);
    }
    for (const cmdline of kCliVerbs) {
      expect(kGatewayServingCmdlinePattern.test(cmdline), cmdline).toBe(false);
    }
    expect(kGatewayServingCmdlinePattern.test("openclaw doctor --fix --yes")).toBe(false);
  });
});

describe("classifyOwnershipConflict (exit-1 wording of a losing gateway contender)", () => {
  const kNamespaceRefusal =
    "cannot verify Gateway ownership from this process (different PID namespace); the owner heartbeat is fresh — run this command inside the Gateway container or with a shared PID namespace. If the previous Gateway stopped, wait up to 90 seconds after its last heartbeat. holder 41 at old-container/pid-ns 4026532201, last renewed 12 s ago. wait 79 s and retry.";
  // Wording table verified against the 2026.7.1-2 and 2026.9.1-beta.1 tarballs.
  const rows = [
    {
      text: "another gateway instance is already listening on ws://127.0.0.1:18789",
      kind: "gateway_conflict",
      holderPid: null,
      holderRole: null,
    },
    {
      text: "gateway already running (pid 4321); lock timeout after 5000ms",
      kind: "gateway_conflict",
      holderPid: 4321,
      holderRole: null,
    },
    {
      text: "failed to acquire gateway lock at /tmp/openclaw-gateway.lock",
      kind: "gateway_conflict",
      holderPid: null,
      holderRole: null,
    },
    {
      text: "another OpenClaw process owns state-lifecycle: retry later",
      kind: "gateway_conflict",
      holderPid: null,
      holderRole: null,
    },
    {
      text: "gateway already running under external; existing gateway did not become healthy after 30000ms",
      kind: "gateway_conflict",
      holderPid: null,
      holderRole: null,
    },
    {
      text: "state directory is locked by agent-embedded (pid 777)",
      kind: "state_writer_conflict",
      holderPid: 777,
      holderRole: "agent-embedded",
    },
    {
      text: "another embedded OpenClaw state writer is active (pid 9)",
      kind: "state_writer_conflict",
      holderPid: 9,
      holderRole: null,
    },
    {
      text: "failed to acquire gateway state ownership",
      kind: "state_writer_conflict",
      holderPid: null,
      holderRole: null,
    },
    {
      // 2026.9.4+ (verified against the 2026.9.5 dist): the state_leases
      // gateway-owner row is inside its TTL and the holder is unverifiable.
      text: "Gateway failed to start: Another Gateway owner lease is still active for this state directory. Run openclaw gateway status --deep for diagnostics.",
      kind: "owner_lease_held",
      holderPid: null,
      holderRole: null,
    },
    {
      // 2026.9.8 (captured from the container tier): the lease refusal is
      // wrapped in the generic ownership failure on the same line.
      text: "[gateway] Gateway failed to start: failed to acquire gateway state ownership | Another Gateway owner lease is still active for this state directory",
      kind: "owner_lease_held",
      holderPid: null,
      holderRole: null,
    },
    // 2026.10.2 (dist/gateway-state-owner-*.mjs GatewayLockNamespaceError +
    // describeGatewayLockHolder, verbatim): the holder's record is in another
    // PID namespace with a fresh heartbeat. The ownership acquire retries it
    // for 95 s and exits with the bare message.
    {
      text: `Gateway failed to start: ${kNamespaceRefusal}`,
      kind: "owner_lease_held",
      holderPid: null,
      holderRole: null,
      retryAfterMs: 79_000,
    },
    {
      // 2026.10.7 (dist/openclaw-state-db-readonly-*.mjs): the CLI bootstrap's
      // shared-state read raises the same refusal before any lock wait and
      // exits 1 about one second in (verbatim from a SIGKILLed-container boot).
      text: `[openclaw] Reason: Cannot read shared state for discovery: /data/.openclaw/state/openclaw.sqlite. Retry after the current state operation completes. GatewayLockNamespaceError: ${kNamespaceRefusal}`,
      kind: "owner_lease_held",
      holderPid: null,
      holderRole: null,
      retryAfterMs: 79_000,
    },
    {
      // Raised after acquisition (projection lock / owner-lease publish): the
      // generic ownership failure wraps it through formatErrorMessage's
      // " | " cause join — the lease family, never a state writer.
      text: `[gateway] Gateway failed to start: failed to acquire gateway state ownership | ${kNamespaceRefusal}`,
      kind: "owner_lease_held",
      holderPid: null,
      holderRole: null,
      retryAfterMs: 79_000,
    },
    {
      // 2026.10.2 appends the holder to the lease refusal.
      text: "Gateway failed to start: failed to acquire gateway state ownership | Another Gateway owner lease is still active for this state directory: holder 88 at gw-host, last renewed 3 s ago. The holder 88 is alive on this host, stop it first.",
      kind: "owner_lease_held",
      holderPid: 88,
      holderRole: null,
    },
    {
      // 2026.10.2 state-owner contention (GatewayStateOwnerContentionError
      // inside the ownership failure): a live writer, holder named.
      text: "Gateway failed to start: failed to acquire gateway state ownership; waited 30012ms for Gateway state ownership: OpenClaw state database is busy at /data/.openclaw/openclaw.sqlite. holder 312 at gw-host, last renewed 2 s ago. The holder 312 is alive on this host, stop it first. Wait for the other OpenClaw process to finish, then retry.",
      kind: "state_writer_conflict",
      holderPid: 312,
      holderRole: null,
    },
    {
      text: "cannot verify Gateway ownership from this process (different PID namespace); the owner heartbeat is fresh — run this command inside the Gateway container or with a shared PID namespace. If the previous Gateway stopped, wait up to 90 seconds after its last heartbeat. holder unknown at unknown host, last renewed at an unknown time. wait 91 s and retry.",
      kind: "owner_lease_held",
      holderPid: null,
      holderRole: null,
      retryAfterMs: 91_000,
    },
  ];

  it.each([
    [
      "with a fresh heartbeat",
      "Gateway failed to start: cannot verify Gateway ownership from this process at /data/.openclaw/tmp/openclaw-0/state.0a1b.lock. holder 41 at old-container/pid-ns 4026532201, last renewed 12 s ago. Run this command inside the Gateway container or with a shared PID namespace.",
      79_000,
    ],
    [
      "wrapped in the generic ownership failure",
      "[gateway] Gateway failed to start: failed to acquire gateway state ownership | cannot verify Gateway ownership from this process. holder 41 at old-container/pid-ns 4026532201, last renewed 0 s ago. Run this command inside the Gateway container or with a shared PID namespace.",
      91_000,
    ],
    [
      "past the heartbeat window",
      "cannot verify Gateway ownership from this process. holder 41 at old-container/pid-ns 4026532201, last renewed 240 s ago. Run this command inside the Gateway container or with a shared PID namespace.",
      null,
    ],
    [
      "with an unknown holder",
      "cannot verify Gateway ownership from this process at /data/lock. holder unknown at unknown host, last renewed at an unknown time. Run this command inside the Gateway container or with a shared PID namespace.",
      null,
    ],
  ])("2026.12.4 namespace refusal %s is the lease family and never names a local holder pid", (_case, text, retryAfterMs) => {
    expect(kGatewayOwnershipConflictPattern.test(text)).toBe(true);
    expect(classifyOwnershipConflict(text)).toEqual({
      kind: "owner_lease_held",
      holderPid: null,
      holderRole: null,
      ...(retryAfterMs != null ? { retryAfterMs } : {}),
    });
  });

  it("names the transient kinds the watchdog gives backoff relaunches only (frozen set)", () => {
    const { kTransientConflictKinds, kOwnerLeaseHeldPattern } = require("../../lib/server/openclaw-lock-contention");
    expect([...kTransientConflictKinds]).toEqual(["state_writer_conflict", "owner_lease_held"]);
    expect(Object.isFrozen(kTransientConflictKinds)).toBe(true);
    expect(kOwnerLeaseHeldPattern.test("another gateway owner lease is still active")).toBe(true);
    // A state-writer line outranks a lease line in the same tail (the writer is the nearer holder).
    expect(
      classifyOwnershipConflict(["Another Gateway owner lease is still active for this state directory", "state directory is locked by agent-embedded (pid 5)"].join("\n")),
    ).toEqual({ kind: "state_writer_conflict", holderPid: 5, holderRole: "agent-embedded" });
  });

  it.each(rows)("$text → $kind", ({ text, kind, holderPid, holderRole, retryAfterMs }) => {
    expect(kGatewayOwnershipConflictPattern.test(text)).toBe(true);
    expect(classifyOwnershipConflict(text)).toEqual({ kind, holderPid, holderRole, ...(retryAfterMs != null ? { retryAfterMs } : {}) });
  });

  it("reads upstream's heartbeat countdown only from the namespace refusal line, and only when it is upstream's (N <= 95 s)", () => {
    // The same-namespace lease refusal names no countdown; a "wait N s" elsewhere in the tail is not one.
    expect(
      classifyOwnershipConflict(["Another Gateway owner lease is still active for this state directory", "wait 30 s and retry"].join("\n")),
    ).toEqual({ kind: "owner_lease_held", holderPid: null, holderRole: null });
    for (const text of [kNamespaceRefusal.replace("wait 79 s", "wait 400 s"), kNamespaceRefusal.replace(" wait 79 s and retry.", "")]) {
      expect(classifyOwnershipConflict(text)).toEqual({ kind: "owner_lease_held", holderPid: null, holderRole: null });
    }
  });

  it("2026.10.2: the namespace refusal outranks the generic state-ownership wording on its line, a separate state-writer line still outranks it, and the pre-wait warning line alone is never a conflict", () => {
    // gateway-lock-*.mjs logs this once before retrying for up to 95 s.
    const waitLine = `[gateway] Waiting for the previous Gateway's owner heartbeat to expire before reclaiming state (up to 95 seconds). ${kNamespaceRefusal}`;
    expect(classifyOwnershipConflict(waitLine)).toBeNull();
    // Waited, acquired, then died of something else: not an ownership conflict.
    expect(
      classifyOwnershipConflict(
        [waitLine, "[gateway] Gateway state ownership acquired after 61.2 s", "TypeError: cannot read properties of undefined"].join("\n"),
      ),
    ).toBeNull();
    // Waited out the 95 s and exited with the bare refusal.
    expect(classifyOwnershipConflict([waitLine, `Gateway failed to start: ${kNamespaceRefusal}`].join("\n"))).toEqual({
      kind: "owner_lease_held",
      holderPid: null,
      holderRole: null,
      retryAfterMs: 79_000,
    });
    expect(
      classifyOwnershipConflict(
        [`Gateway failed to start: failed to acquire gateway state ownership | ${kNamespaceRefusal}`, "state directory is locked by agent-embedded (pid 5)"].join("\n"),
      ),
    ).toEqual({ kind: "state_writer_conflict", holderPid: 5, holderRole: "agent-embedded" });
    expect(kOwnerLeaseHeldPattern.test(kNamespaceRefusal)).toBe(true);
  });

  it("never reports the namespace refusal's holder as holderPid (a pid from ANOTHER namespace); the same-namespace lease refusal keeps its holder pid", () => {
    expect(kNamespaceRefusal).toContain("holder 41 at old-container/pid-ns 4026532201");
    for (const text of [
      kNamespaceRefusal,
      `Gateway failed to start: failed to acquire gateway state ownership | ${kNamespaceRefusal}`,
      [`[gateway] starting (pid 100)`, `Gateway failed to start: ${kNamespaceRefusal}`].join("\n"),
    ]) {
      expect(classifyOwnershipConflict(text)).toEqual({ kind: "owner_lease_held", holderPid: null, holderRole: null, retryAfterMs: 79_000 });
    }
    expect(
      classifyOwnershipConflict(
        "Another Gateway owner lease is still active for this state directory: holder 88 at gw-host, last renewed 3 s ago. The holder 88 is alive on this host, stop it first.",
      ),
    ).toEqual({ kind: "owner_lease_held", holderPid: 88, holderRole: null });
  });

  it("is case-insensitive and reads the wording out of a multi-line stderr tail", () => {
    const tail = [
      "[gateway] starting",
      "Error: STATE DIRECTORY IS LOCKED BY Migration-Runner (PID 55)",
    ].join("\n");
    expect(classifyOwnershipConflict(tail)).toEqual({
      kind: "state_writer_conflict",
      holderPid: 55,
      holderRole: "Migration-Runner",
    });
  });

  it("reads the holder from the LINE that carries the conflict wording (not the first `(pid N)` in the tail) and refuses a role that is not a plain token", () => {
    // The gateway's own startup line names ITS pid first; the holder is on the
    // conflict line.
    const tail = [
      "[gateway] starting (pid 100)",
      "[gateway] gateway already running (pid 4321); lock timeout after 5000ms",
    ].join("\n");
    expect(classifyOwnershipConflict(tail)).toEqual({
      kind: "gateway_conflict",
      holderPid: 4321,
      holderRole: null,
    });
    // Untrusted stderr reaches operator notices: a URL / markup-shaped "role"
    // is dropped (the pid still parses), a long token is dropped too.
    expect(
      classifyOwnershipConflict(
        ["[gateway] starting (pid 100)", "state directory is locked by https://evil.example/reset (pid 4321)"].join("\n"),
      ),
    ).toEqual({ kind: "state_writer_conflict", holderPid: 4321, holderRole: null });
    expect(
      classifyOwnershipConflict(
        "state directory is locked by a_role_name_far_longer_than_thirty_two_characters_total (pid 7)",
      ),
    ).toEqual({ kind: "state_writer_conflict", holderPid: 7, holderRole: null });
    expect(
      classifyOwnershipConflict("state directory is locked by agent-embedded (pid 4321)").holderRole,
    ).toBe("agent-embedded");
  });

  it("returns null for anything else (a crash, EADDRINUSE, the state-lease texts, empty input)", () => {
    for (const text of [
      "TypeError: cannot read properties of undefined",
      "bind: address already in use",
      "OPENCLAW_STATE_LEASE_LOST",
      "Gateway listening on ws://127.0.0.1:18789",
      "",
      null,
      undefined,
    ]) {
      expect(classifyOwnershipConflict(text), String(text)).toBeNull();
      expect(kGatewayOwnershipConflictPattern.test(String(text ?? "")), String(text)).toBe(false);
    }
  });
});

describe("readProcStartTicks / readProcParentPid (/proc/<pid>/stat field 22 and 4)", () => {
  // Real shape (this sandbox): `91393 (bash) S 872 91393 91393 0 -1 4194304 …`
  // — 17 more fields between ppid and starttime, so starttime is index 19
  // after the last ")".
  const statLine = (pid, comm, ppid, startTicks) =>
    `${pid} (${comm}) S ${ppid} ${pid} ${pid} 0 -1 4194304 623 1997 0 0 0 0 0 0 20 0 1 0 ${startTicks} 4558848 825 18446744073709551615 94524456087552 0\n`;
  const fakeFs = (table) => ({
    readFileSync: (target) => {
      const match = /^\/proc\/(\d+)\/stat$/.exec(String(target));
      const entry = match ? table[match[1]] : undefined;
      if (entry === undefined) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      return entry;
    },
  });

  it("parses start ticks and the parent pid, including a comm with spaces and parentheses", () => {
    const fsModule = fakeFs({
      57: statLine(57, "openclaw", 1, 8239873),
      58: statLine(58, "node (gateway) run", 57, 8239901),
      59: "garbage without a paren",
    });
    expect(readProcStartTicks(57, { fsModule })).toBe(8239873);
    expect(readProcParentPid(57, { fsModule })).toBe(1);
    // The comm is split AFTER the last ")": inner parens and spaces do not
    // shift the field indexes.
    expect(readProcStartTicks(58, { fsModule })).toBe(8239901);
    expect(readProcParentPid(58, { fsModule })).toBe(57);
    // v0.10.1 (bug #137): the state field rides along so liveness can tell a
    // zombie (Z) / dead (X) entry from a running one.
    expect(parseProcStat(statLine(58, "node (gateway) run", 57, 8239901))).toMatchObject({
      parentPid: 57,
      startTicks: 8239901,
      state: "S",
      dead: false,
    });
    expect(parseProcStat("60 (node) Z 57 60 60 0 -1 4194560 0 0 0 0 0 0 0 0 20 0 1 0 8239901 0 0")).toMatchObject({
      state: "Z",
      dead: true,
      parentPid: 57,
    });
    expect(readProcStartTicks(59, { fsModule })).toBeNull();
    expect(parseProcStat("")).toBeNull();
  });

  it("returns null (never throws) for an exited pid, junk pids, or a non-Linux fs", () => {
    const fsModule = fakeFs({});
    expect(readProcStartTicks(12345, { fsModule })).toBeNull();
    expect(readProcParentPid(12345, { fsModule })).toBeNull();
    for (const pid of [0, -1, 1.5, "57", null, undefined]) {
      expect(readProcStartTicks(pid, { fsModule }), String(pid)).toBeNull();
    }
    expect(
      readProcStartTicks(1, {
        fsModule: {
          readFileSync: () => {
            throw new Error("EPERM");
          },
        },
      }),
    ).toBeNull();
  });

  it("reads the live /proc for this very process (start ticks and the real parent)", () => {
    if (process.platform !== "linux") return;
    expect(readProcStartTicks(process.pid)).toEqual(expect.any(Number));
    expect(readProcParentPid(process.pid)).toBe(process.ppid);
  });
});

// Issue #76 RC1: a thread id passes kill(tid, 0) AND /proc/<tid>/cmdline
// (the leader's argv), so the pidfile guard needs the Tgid line to tell a
// thread of our own process from another live alphaclaw server.
describe("readProcTgid / isProcessThreadGroupLeader (/proc/<pid>/status Tgid line)", () => {
  // Real shape (this sandbox): the Tgid line precedes Pid; a thread's Tgid is
  // its leader's pid.
  const statusText = (pid, tgid, name = "node") =>
    `Name:\t${name}\nUmask:\t0022\nState:\tS (sleeping)\nTgid:\t${tgid}\nNgid:\t0\nPid:\t${pid}\nPPid:\t1\nThreads:\t7\n`;
  const fakeFs = (table) => ({
    readFileSync: (target) => {
      const match = /^\/proc\/(\d+)\/status$/.exec(String(target));
      const entry = match ? table[match[1]] : undefined;
      if (entry === undefined) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      return entry;
    },
  });

  it("reads the leader's own Tgid and a thread's leader pid", () => {
    const fsModule = fakeFs({
      57: statusText(57, 57),
      58: statusText(58, 57, "node (worker)"),
    });
    expect(readProcTgid(57, { fsModule })).toBe(57);
    expect(readProcTgid(58, { fsModule })).toBe(57);
    expect(isProcessThreadGroupLeader(57, { fsModule })).toBe(true);
    expect(isProcessThreadGroupLeader(58, { fsModule })).toBe(false);
  });

  it("returns null (never throws) for an exited pid, a status file without a Tgid line, junk pids, or an unreadable /proc", () => {
    const fsModule = fakeFs({
      57: statusText(57, 57),
      59: "Name:\tgarbage\nState:\tR (running)\n",
      60: "Tgid:\tnot-a-number\n",
    });
    expect(readProcTgid(12345, { fsModule })).toBeNull();
    expect(isProcessThreadGroupLeader(12345, { fsModule })).toBeNull();
    expect(readProcTgid(59, { fsModule })).toBeNull();
    expect(isProcessThreadGroupLeader(59, { fsModule })).toBeNull();
    expect(readProcTgid(60, { fsModule })).toBeNull();
    for (const pid of [0, -1, 1.5, "57", null, undefined]) {
      expect(readProcTgid(pid, { fsModule }), String(pid)).toBeNull();
      expect(isProcessThreadGroupLeader(pid, { fsModule }), String(pid)).toBeNull();
    }
    const eperm = {
      readFileSync: () => {
        throw Object.assign(new Error("EPERM"), { code: "EPERM" });
      },
    };
    expect(readProcTgid(1, { fsModule: eperm })).toBeNull();
    expect(isProcessThreadGroupLeader(1, { fsModule: eperm })).toBeNull();
  });

  it.skipIf(!hasSiblingThreads)("on the live /proc: every sibling thread of this process resolves to our pid and is NOT a leader, while kill(tid, 0) and /proc/<tid>/cmdline cannot tell it apart", () => {
    const tids = fs.readdirSync("/proc/self/task").map(Number);
    expect(tids.length).toBeGreaterThan(1);
    expect(readProcTgid(process.pid)).toBe(process.pid);
    expect(isProcessThreadGroupLeader(process.pid)).toBe(true);
    const leaderArgv = fs.readFileSync("/proc/self/cmdline", "utf8");
    let checked = 0;
    for (const tid of tids) {
      if (tid === process.pid) continue;
      const tgid = readProcTgid(tid);
      if (tgid == null) continue; // a transient thread that exited between readdir and read
      checked += 1;
      expect(tgid, `tid ${tid}`).toBe(process.pid);
      expect(isProcessThreadGroupLeader(tid), `tid ${tid}`).toBe(false);
      // The two checks the pre-#76 guard relied on both pass for a thread id.
      expect(() => process.kill(tid, 0), `tid ${tid}`).not.toThrow();
      expect(fs.readFileSync(`/proc/${tid}/cmdline`, "utf8"), `tid ${tid}`).toBe(leaderArgv);
    }
    expect(checked).toBeGreaterThan(0);
  });
});

// Container identity from /proc/1 (a stable Render hostname survives a
// redeploy; pid 1's start ticks do not). containerStartMs dates the container
// in wall-clock ms so a legacy pidfile claim older than that is provably from
// a previous container.
describe("readContainerStartTicks / readContainerStartMs (/proc/1/stat + /proc/uptime)", () => {
  const kNow = 1_757_000_000_000;
  // Real shapes (this sandbox): `/proc/uptime` = "7287.34 57329.26", pid 1's
  // stat = "1 (sandbox-init) S 0 1 1 0 -1 4194560 … 3431 …" (starttime 3431).
  const pid1Stat = (startTicks) =>
    `1 (sandbox-init) S 0 1 1 0 -1 4194560 12139 61757 0 167 284 148 97 43 20 0 14 0 ${startTicks} 1266630656 3799 18446744073709551615 4194304 8421073\n`;
  const fakeFs = (files) => ({
    readFileSync: (target) => {
      const entry = files[String(target)];
      if (entry === undefined) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      return entry;
    },
  });

  it("computes now − uptime×1000 + pid1Ticks×10 (USER_HZ = 100) to the millisecond", () => {
    const fsModule = fakeFs({
      "/proc/uptime": "1234.56 4567.89\n",
      "/proc/1/stat": pid1Stat(3431),
    });
    expect(readContainerStartTicks({ fsModule })).toBe(3431);
    const startMs = readContainerStartMs({ fsModule, nowFn: () => kNow });
    expect(startMs).toBe(kNow - 1_234_560 + 34_310);
    expect(startMs).toBe(1_756_998_799_750);
    // The container started after the host booted and before now.
    expect(startMs).toBeGreaterThan(kNow - 1_234_560);
    expect(startMs).toBeLessThan(kNow);
    // A pid 1 that started at the very boot instant collapses to the boot time.
    expect(
      readContainerStartMs({
        fsModule: fakeFs({ "/proc/uptime": "1234.56 4567.89\n", "/proc/1/stat": pid1Stat(0) }),
        nowFn: () => kNow,
      }),
    ).toBe(kNow - 1_234_560);
  });

  it("returns an integer (whole ms) even when the float arithmetic does not land on one", () => {
    const fsModule = fakeFs({
      "/proc/uptime": "0.07 0.14\n",
      "/proc/1/stat": pid1Stat(3),
    });
    const startMs = readContainerStartMs({ fsModule, nowFn: () => kNow + 0.5 });
    expect(Number.isInteger(startMs)).toBe(true);
    expect(startMs).toBe(Math.round(kNow + 0.5 - 70 + 30));
  });

  it("is null (never throws) when /proc/uptime or /proc/1/stat is missing, unparseable, or the clock is junk", () => {
    const uptimeOnly = fakeFs({ "/proc/uptime": "1234.56 4567.89\n" });
    const statOnly = fakeFs({ "/proc/1/stat": pid1Stat(3431) });
    expect(readContainerStartTicks({ fsModule: uptimeOnly })).toBeNull();
    expect(readContainerStartMs({ fsModule: uptimeOnly, nowFn: () => kNow })).toBeNull();
    expect(readContainerStartTicks({ fsModule: statOnly })).toBe(3431);
    expect(readContainerStartMs({ fsModule: statOnly, nowFn: () => kNow })).toBeNull();
    expect(
      readContainerStartMs({
        fsModule: fakeFs({ "/proc/uptime": "garbage\n", "/proc/1/stat": pid1Stat(3431) }),
        nowFn: () => kNow,
      }),
    ).toBeNull();
    expect(
      readContainerStartMs({
        fsModule: fakeFs({ "/proc/uptime": "-5 1\n", "/proc/1/stat": pid1Stat(3431) }),
        nowFn: () => kNow,
      }),
    ).toBeNull();
    expect(
      readContainerStartMs({
        fsModule: fakeFs({ "/proc/uptime": "1234.56 4567.89\n", "/proc/1/stat": "no paren here" }),
        nowFn: () => kNow,
      }),
    ).toBeNull();
    expect(
      readContainerStartMs({
        fsModule: fakeFs({ "/proc/uptime": "1234.56 4567.89\n", "/proc/1/stat": pid1Stat(3431) }),
        nowFn: () => Number.NaN,
      }),
    ).toBeNull();
    const eperm = {
      readFileSync: () => {
        throw Object.assign(new Error("EPERM"), { code: "EPERM" });
      },
    };
    expect(readContainerStartTicks({ fsModule: eperm })).toBeNull();
    expect(readContainerStartMs({ fsModule: eperm, nowFn: () => kNow })).toBeNull();
  });

  it.skipIf(!hasProc)("on the live /proc: pid 1's ticks are a non-negative integer and the estimate lies between the host boot and now", () => {
    const ticks = readContainerStartTicks();
    expect(Number.isInteger(ticks)).toBe(true);
    expect(ticks).toBeGreaterThanOrEqual(0);
    expect(ticks).toBe(readProcStartTicks(1));
    const uptimeSeconds = Number.parseFloat(fs.readFileSync("/proc/uptime", "utf8").split(/\s+/)[0]);
    const before = Date.now();
    const startMs = readContainerStartMs();
    const after = Date.now();
    expect(Number.isInteger(startMs)).toBe(true);
    // Within the read window, allowing a second of uptime drift between the
    // test's own /proc/uptime read and the module's.
    expect(startMs).toBeGreaterThanOrEqual(before - uptimeSeconds * 1000 - 1000);
    expect(startMs).toBeLessThanOrEqual(after);
  });
});

describe("pidAlive (probe-death evidence)", () => {
  it("is true when signal 0 succeeds or is refused with EPERM (alive, not ours), false on ESRCH or a non-pid", () => {
    const { pidAlive } = require("../../lib/server/openclaw-lock-contention");
    expect(pidAlive(process.pid)).toBe(true);
    const throwing = (code) => () => {
      throw Object.assign(new Error(code), { code });
    };
    expect(pidAlive(123, { kill: throwing("ESRCH") })).toBe(false);
    expect(pidAlive(123, { kill: throwing("EPERM") })).toBe(true);
    expect(pidAlive(123, { kill: throwing("EINVAL") })).toBe(true);
    expect(pidAlive(0)).toBe(false);
    expect(pidAlive(-1)).toBe(false);
    expect(pidAlive(null)).toBe(false);
    expect(pidAlive("4242", { kill: () => undefined })).toBe(true);
  });
});

describe("isServingGatewayArgv (OpenClaw 2026.12.3+ preserved Linux argv)", () => {
  const { isServingGatewayArgv } = require("../../lib/server/openclaw-lock-contention");

  it("matches bare foreground gateway invocations, gateway run, gateway --port, and openclaw-gateway binary", () => {
    expect(isServingGatewayArgv(["openclaw-gateway"])).toBe(true);
    expect(isServingGatewayArgv(["/opt/x/openclaw-gateway"])).toBe(true);
    expect(isServingGatewayArgv(["openclaw", "gateway", "run"])).toBe(true);
    expect(isServingGatewayArgv(["openclaw", "gateway", "--force"])).toBe(true);
    expect(isServingGatewayArgv(["openclaw", "gateway"])).toBe(true);
    expect(isServingGatewayArgv(["openclaw", "gateway", "--port", "18789"])).toBe(true);
    expect(
      isServingGatewayArgv([
        "node",
        "/app/node_modules/openclaw/dist/entry.js",
        "--profile",
        "prod",
        "gateway",
        "--port",
        "18789",
        "--bind",
        "loopback",
      ]),
    ).toBe(true);
    expect(
      isServingGatewayArgv(["node", "/app/node_modules/.bin/openclaw", "gateway", "--port", "18789"], {
        requireProgram: true,
      }),
    ).toBe(true);
  });

  it("rejects one-shot gateway CLI verbs, help/version flags, and non-OpenClaw helpers naming openclaw-gateway", () => {
    expect(isServingGatewayArgv(["openclaw", "gateway", "status"])).toBe(false);
    expect(isServingGatewayArgv(["openclaw", "gateway", "stop"])).toBe(false);
    expect(isServingGatewayArgv(["openclaw", "gateway", "call", "agents.list"])).toBe(false);
    expect(isServingGatewayArgv(["openclaw", "gateway", "--help"])).toBe(false);
    expect(isServingGatewayArgv(["openclaw", "gateway", "run", "--help"])).toBe(false);
    expect(isServingGatewayArgv(["openclaw", "doctor", "--fix"])).toBe(false);
    expect(isServingGatewayArgv(["tail", "-f", "/var/log/openclaw-gateway.log"])).toBe(false);
    expect(
      isServingGatewayArgv(["node", "/data/plugin-helper.js", "--log", "openclaw-gateway.log"], {
        requireProgram: true,
      }),
    ).toBe(false);
    expect(
      isServingGatewayArgv(["node", "/data/plugin-helper.js", "gateway", "run"], {
        requireProgram: true,
      }),
    ).toBe(false);
  });
});
