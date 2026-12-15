const fs = require("fs");
const { spawn } = require("child_process");
const { findStaleEnvProcesses } = require("../../lib/server/env-stale-processes");

const kLinux = process.platform === "linux";
const suffix = `${process.pid}_${Date.now()}`;
const kChanged = `ALPH_STALE_CHANGED_${suffix}`;
const kDeleted = `ALPH_STALE_DELETED_${suffix}`;
const kAdded = `ALPH_STALE_ADDED_${suffix}`;
const kNextStart = `ALPH_STALE_NEXT_START_${suffix}`;
const kNextStartClean = `ALPH_STALE_NEXT_START_CLEAN_${suffix}`;
const kAdmittedEmpty = `ALPH_STALE_ADMITTED_${suffix}_API_KEY`;
const kBlankedKey = "SETUP_PASSWORD";
const kOldValue = "old-synthetic-value-1";
const kNewValue = "new-synthetic-value-2";

const children = [];
const perTestChildren = [];
const perTestPids = [];
const startSleeper = (extraEnv) => {
  const child = spawn("sleep", ["60"], { env: { PATH: process.env.PATH, ...extraEnv }, stdio: "ignore" });
  children.push(child);
  return child.pid;
};

const waitForSleeperReady = async (pid) => {
  for (let i = 0; i < 100; i += 1) {
    try {
      if (fs.readFileSync(`/proc/${pid}/comm`, "utf8").trim() === "sleep") return;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
};

// Spawns a gateway-root launcher process with child sleeper workers so
// listProcessTree(rootPid) sees a real multi-process tree in /proc.
const startGatewayTree = async (rootEnv, workerEnvs) => {
  const script = [
    'const { spawn } = require("child_process");',
    "const specs = JSON.parse(process.argv[1]);",
    'const kids = specs.map((extra) => spawn("sleep", ["60"], { env: { PATH: process.env.PATH, ...extra }, stdio: "ignore" }));',
    "console.log(JSON.stringify(kids.map((c) => c.pid)));",
    "setTimeout(() => {}, 60000);",
  ].join(" ");
  const root = spawn(process.execPath, ["-e", script, JSON.stringify(workerEnvs)], {
    env: { PATH: process.env.PATH, ...rootEnv },
    stdio: ["ignore", "pipe", "pipe"],
  });
  perTestChildren.push(root);
  const workerPids = await new Promise((resolve, reject) => {
    let buffer = "";
    let stderr = "";
    const timer = setTimeout(() => reject(new Error(`timed out waiting for gateway tree children: ${stderr}`)), 5000);
    root.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });
    root.stdout.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      const newline = buffer.indexOf("\n");
      if (newline === -1) return;
      clearTimeout(timer);
      try {
        resolve(JSON.parse(buffer.slice(0, newline)));
      } catch (err) {
        reject(err);
      }
    });
    root.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`gateway tree helper exited early with code ${code}: ${stderr}`));
    });
  });
  perTestPids.push(...workerPids);
  await Promise.all(workerPids.map(waitForSleeperReady));
  return { rootPid: root.pid, workerPids };
};

afterEach(() => {
  while (perTestPids.length) {
    const pid = perTestPids.pop();
    try {
      process.kill(pid, "SIGKILL");
    } catch {}
  }
  while (perTestChildren.length) {
    perTestChildren.pop().kill("SIGKILL");
  }
});

afterAll(() => {
  for (const child of children) child.kill("SIGKILL");
});

describe.runIf(kLinux)("findStaleEnvProcesses (real /proc)", () => {
  it("lists a process that still holds the old value, by pid and command, with no value in the result", async () => {
    const stalePid = startSleeper({ [kChanged]: kOldValue });
    const currentPid = startSleeper({ [kChanged]: kNewValue });
    await new Promise((resolve) => setTimeout(resolve, 100));

    const result = findStaleEnvProcesses({
      keys: [kChanged],
      envFileValues: new Map([[kChanged, kNewValue]]),
    });

    expect(result.available).toBe(true);
    expect(result.scannedProcesses).toBeGreaterThan(0);
    const entry = result.stale.find((row) => row.key === kChanged);
    expect(entry.processes).toEqual([{ pid: stalePid, command: "sleep", gateway: false, state: "differs" }]);
    expect(entry.processes.some((row) => row.pid === currentPid)).toBe(false);
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain(kOldValue);
    expect(serialized).not.toContain(kNewValue);
  });

  it("reports a deleted key a process still has as still_set", async () => {
    const pid = startSleeper({ [kDeleted]: kOldValue });
    await new Promise((resolve) => setTimeout(resolve, 100));

    const result = findStaleEnvProcesses({ keys: [kDeleted], envFileValues: new Map() });

    expect(result.stale).toEqual([
      { key: kDeleted, processes: [{ pid, command: "sleep", gateway: false, state: "still_set" }] },
    ]);
  });

  it("judges the gateway tree against the launch env and reports a key it lacks as missing", async () => {
    const gatewayPid = startSleeper({});
    const otherPid = startSleeper({});
    await new Promise((resolve) => setTimeout(resolve, 100));

    const result = findStaleEnvProcesses({
      keys: [kAdded],
      envFileValues: new Map([[kAdded, kNewValue]]),
      gatewayEnv: { [kAdded]: kNewValue },
      getGatewayRootPid: () => gatewayPid,
    });

    const processes = result.stale.find((row) => row.key === kAdded).processes;
    expect(processes).toEqual([{ pid: gatewayPid, command: "sleep", gateway: true, state: "missing" }]);
    expect(processes.some((row) => row.pid === otherPid)).toBe(false);
  });

  it("does not report a gateway process missing a key the launch env strips", async () => {
    const gatewayPid = startSleeper({});
    await new Promise((resolve) => setTimeout(resolve, 100));

    const result = findStaleEnvProcesses({
      keys: [kAdded],
      envFileValues: new Map([[kAdded, kNewValue]]),
      gatewayEnv: {},
      getGatewayRootPid: () => gatewayPid,
    });

    expect(result.stale).toEqual([]);
  });

  it("keeps next_gateway_start fresh workers, root, and pre-dotenv children clean while flagging stale workers as differs", async () => {
    const { rootPid, workerPids } = await startGatewayTree({}, [
      {},
      { [kNextStart]: kNewValue, [kNextStartClean]: kNewValue },
      { [kNextStart]: kOldValue, [kNextStartClean]: kNewValue },
    ]);
    const [preDotenvPid, freshWorkerPid, staleWorkerPid] = workerPids;

    const result = findStaleEnvProcesses({
      keys: [kNextStart, kNextStartClean],
      envFileValues: new Map([
        [kNextStart, kNewValue],
        [kNextStartClean, kNewValue],
      ]),
      gatewayEnv: {},
      stateDirEnvLinked: true,
      getGatewayRootPid: () => rootPid,
    });

    expect(result.stale).toEqual([
      {
        key: kNextStart,
        processes: [{ pid: staleWorkerPid, command: "sleep", gateway: true, state: "differs" }],
      },
    ]);
    const reportedPids = result.stale[0].processes.map((row) => row.pid);
    expect(reportedPids).not.toContain(rootPid);
    expect(reportedPids).not.toContain(preDotenvPid);
    expect(reportedPids).not.toContain(freshWorkerPid);
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain(kOldValue);
    expect(serialized).not.toContain(kNewValue);
  });

  it("reports a gateway worker still holding a deleted next_gateway_start key as still_set", async () => {
    const { rootPid, workerPids } = await startGatewayTree({}, [
      {},
      { [kNextStart]: kOldValue },
    ]);
    const [cleanWorkerPid, leftoverWorkerPid] = workerPids;

    const result = findStaleEnvProcesses({
      keys: [kNextStart],
      envFileValues: new Map(),
      gatewayEnv: {},
      stateDirEnvLinked: true,
      getGatewayRootPid: () => rootPid,
    });

    const entry = result.stale.find((row) => row.key === kNextStart);
    expect(entry.processes.filter((row) => row.gateway)).toEqual([
      { pid: leftoverWorkerPid, command: "sleep", gateway: true, state: "still_set" },
    ]);
    expect(entry.processes.some((row) => row.pid === cleanWorkerPid || row.pid === rootPid)).toBe(false);
  });

  it("reports a gateway worker carrying a withheld key as still_set when state-dir .env is unlinked", async () => {
    const { rootPid, workerPids } = await startGatewayTree({}, [
      { [kNextStart]: kNewValue },
    ]);
    const [workerPid] = workerPids;

    const result = findStaleEnvProcesses({
      keys: [kNextStart],
      envFileValues: new Map([[kNextStart, kNewValue]]),
      gatewayEnv: {},
      stateDirEnvLinked: false,
      getGatewayRootPid: () => rootPid,
    });

    const entry = result.stale.find((row) => row.key === kNextStart);
    expect(entry.processes.filter((row) => row.gateway)).toEqual([
      { pid: workerPid, command: "sleep", gateway: true, state: "still_set" },
    ]);
  });

  it("preserves blanked-key leak detection in both production blanked and omitted synthetic gatewayEnv shapes", async () => {
    const prodTree = await startGatewayTree({ [kBlankedKey]: "" }, [
      { [kBlankedKey]: "" },
      { [kBlankedKey]: kOldValue },
      {},
    ]);
    const [cleanBlankPid, leakedProdPid, missingBlankPid] = prodTree.workerPids;

    const prodResult = findStaleEnvProcesses({
      keys: [kBlankedKey],
      envFileValues: new Map([[kBlankedKey, kOldValue]]),
      gatewayEnv: { [kBlankedKey]: "" },
      stateDirEnvLinked: true,
      getGatewayRootPid: () => prodTree.rootPid,
    });
    const prodGatewayRows = (prodResult.stale.find((row) => row.key === kBlankedKey)?.processes || []).filter(
      (row) => row.gateway,
    );
    expect(prodGatewayRows).toEqual(
      expect.arrayContaining([
        { pid: leakedProdPid, command: "sleep", gateway: true, state: "differs" },
        { pid: missingBlankPid, command: "sleep", gateway: true, state: "missing" },
      ]),
    );
    expect(prodGatewayRows).toHaveLength(2);
    expect(prodGatewayRows.some((row) => row.pid === prodTree.rootPid || row.pid === cleanBlankPid)).toBe(false);

    const syntheticTree = await startGatewayTree({}, [
      { [kBlankedKey]: kOldValue },
    ]);
    const [leakedSyntheticPid] = syntheticTree.workerPids;

    const syntheticResult = findStaleEnvProcesses({
      keys: [kBlankedKey],
      envFileValues: new Map([[kBlankedKey, kOldValue]]),
      gatewayEnv: {},
      stateDirEnvLinked: true,
      getGatewayRootPid: () => syntheticTree.rootPid,
    });
    const syntheticGatewayRows = (syntheticResult.stale.find((row) => row.key === kBlankedKey)?.processes || []).filter(
      (row) => row.gateway,
    );
    expect(syntheticGatewayRows).toEqual([
      { pid: leakedSyntheticPid, command: "sleep", gateway: true, state: "still_set" },
    ]);
  });

  it("honors an injected resolveEnvKeyReach callback once per absent key", async () => {
    const { rootPid, workerPids } = await startGatewayTree({}, [
      { [kNextStart]: kNewValue },
      { [kNextStart]: kOldValue },
    ]);
    const [freshWorkerPid, staleWorkerPid] = workerPids;
    const resolveEnvKeyReach = vi.fn(() => "next_gateway_start");

    const result = findStaleEnvProcesses({
      keys: [kNextStart],
      envFileValues: new Map([[kNextStart, kNewValue]]),
      gatewayEnv: {},
      stateDirEnvLinked: false,
      resolveEnvKeyReach,
      getGatewayRootPid: () => rootPid,
    });

    expect(resolveEnvKeyReach).toHaveBeenCalledTimes(1);
    expect(resolveEnvKeyReach).toHaveBeenCalledWith(kNextStart);
    const entry = result.stale.find((row) => row.key === kNextStart);
    expect(entry.processes.filter((row) => row.gateway)).toEqual([
      { pid: staleWorkerPid, command: "sleep", gateway: true, state: "differs" },
    ]);
    expect(entry.processes.some((row) => row.pid === freshWorkerPid)).toBe(false);
  });

  it("keeps fresh gateway workers clean for empty admitted (KEY=) .env entries when linked, while flagging stale, deleted, and unlinked cases", async () => {
    const { rootPid, workerPids } = await startGatewayTree({}, [
      {},
      { [kAdmittedEmpty]: "" },
      { [kAdmittedEmpty]: kOldValue },
    ]);
    const [preDotenvPid, freshBlankPid, staleValuePid] = workerPids;

    const linkedResult = findStaleEnvProcesses({
      keys: [kAdmittedEmpty],
      envFileValues: new Map([[kAdmittedEmpty, ""]]),
      gatewayEnv: {},
      stateDirEnvLinked: true,
      getGatewayRootPid: () => rootPid,
    });
    const linkedRows = (linkedResult.stale.find((row) => row.key === kAdmittedEmpty)?.processes || []).filter(
      (row) => row.gateway,
    );
    expect(linkedRows).toEqual([{ pid: staleValuePid, command: "sleep", gateway: true, state: "differs" }]);
    expect(linkedRows.some((row) => row.pid === rootPid || row.pid === preDotenvPid || row.pid === freshBlankPid)).toBe(
      false,
    );

    const deletedResult = findStaleEnvProcesses({
      keys: [kAdmittedEmpty],
      envFileValues: new Map(),
      gatewayEnv: {},
      stateDirEnvLinked: true,
      getGatewayRootPid: () => rootPid,
    });
    const deletedRows = (deletedResult.stale.find((row) => row.key === kAdmittedEmpty)?.processes || []).filter(
      (row) => row.gateway,
    );
    expect(deletedRows).toEqual(
      expect.arrayContaining([
        { pid: freshBlankPid, command: "sleep", gateway: true, state: "still_set" },
        { pid: staleValuePid, command: "sleep", gateway: true, state: "still_set" },
      ]),
    );
    expect(deletedRows).toHaveLength(2);

    const unlinkedResult = findStaleEnvProcesses({
      keys: [kAdmittedEmpty],
      envFileValues: new Map([[kAdmittedEmpty, ""]]),
      gatewayEnv: {},
      stateDirEnvLinked: false,
      getGatewayRootPid: () => rootPid,
    });
    const unlinkedRows = (unlinkedResult.stale.find((row) => row.key === kAdmittedEmpty)?.processes || []).filter(
      (row) => row.gateway,
    );
    expect(unlinkedRows).toEqual(
      expect.arrayContaining([
        { pid: freshBlankPid, command: "sleep", gateway: true, state: "still_set" },
        { pid: staleValuePid, command: "sleep", gateway: true, state: "still_set" },
      ]),
    );
    expect(unlinkedRows).toHaveLength(2);
  });

  it("auto-detects state-dir .env linkage via fsModule when stateDirEnvLinked and resolveEnvKeyReach are omitted", () => {
    const procFiles = {
      "/proc/100/stat": "100 (node) S 1 100 100 0 0 0 0 0 0 0 0 0 0 0 0 0 1 0 10",
      "/proc/101/stat": "101 (sleep) S 100 100 100 0 0 0 0 0 0 0 0 0 0 0 0 0 1 0 11",
      "/proc/100/environ": Buffer.from("PATH=/usr/bin\0"),
      "/proc/101/environ": Buffer.from(`${kNextStart}=${kNewValue}\0${kAdmittedEmpty}=\0`),
      "/proc/101/comm": "sleep\n",
    };
    const makeFs = (linked) => ({
      readdirSync: (p) => (p === "/proc" ? ["100", "101"] : []),
      statSync: () => ({ uid: 1000 }),
      readFileSync: (p) => {
        if (!Object.prototype.hasOwnProperty.call(procFiles, p)) {
          throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        }
        const value = procFiles[p];
        return Buffer.isBuffer(value) ? Buffer.from(value) : value;
      },
      realpathSync: (p) => (linked ? "/data/.env" : p),
    });
    const base = {
      keys: [kNextStart, kAdmittedEmpty],
      envFileValues: new Map([
        [kNextStart, kNewValue],
        [kAdmittedEmpty, ""],
      ]),
      gatewayEnv: {},
      getGatewayRootPid: () => 100,
      selfPid: 999,
      uid: 1000,
    };

    expect(findStaleEnvProcesses({ ...base, fsModule: makeFs(true) }).stale).toEqual([]);
    const unlinked = findStaleEnvProcesses({ ...base, fsModule: makeFs(false) }).stale;
    expect(unlinked).toEqual([
      { key: kNextStart, processes: [{ pid: 101, command: "sleep", gateway: true, state: "still_set" }] },
      { key: kAdmittedEmpty, processes: [{ pid: 101, command: "sleep", gateway: true, state: "still_set" }] },
    ]);
  });

  it("skips its own process, whose env reloadEnv updates in place", () => {
    process.env[kChanged] = kOldValue;
    try {
      const result = findStaleEnvProcesses({ keys: [kChanged], envFileValues: new Map([[kChanged, kNewValue]]) });
      const pids = (result.stale.find((row) => row.key === kChanged)?.processes || []).map((row) => row.pid);
      expect(pids).not.toContain(process.pid);
    } finally {
      delete process.env[kChanged];
    }
  });
});

describe("findStaleEnvProcesses (no /proc)", () => {
  it("answers available:false when /proc cannot be listed", () => {
    const fsModule = { readdirSync: () => { throw Object.assign(new Error("nope"), { code: "ENOENT" }); } };
    const result = findStaleEnvProcesses({ keys: ["A"], envFileValues: new Map(), fsModule });
    expect(result.available).toBe(false);
    expect(result.reason).toBe("no_proc");
  });

  it("checks nothing for an empty key list", () => {
    expect(findStaleEnvProcesses({ keys: [], envFileValues: new Map() })).toEqual({
      available: true,
      checkedKeys: 0,
      scannedProcesses: 0,
      unreadableProcesses: 0,
      stale: [],
    });
  });
});
