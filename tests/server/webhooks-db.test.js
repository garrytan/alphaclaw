const fs = require("fs");
const os = require("os");
const path = require("path");
const { DatabaseSync } = require("node:sqlite");

const loadWebhooksDb = () => {
  const modulePath = require.resolve("../../lib/server/db/webhooks");
  delete require.cache[modulePath];
  return require(modulePath);
};

let currentWebhooksDb = null;
let currentRootDir = "";
let currentDbPath = "";

const createWebhooksDbContext = (prefix, options = {}) => {
  currentRootDir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  currentWebhooksDb = loadWebhooksDb();
  const { path: dbPath } = currentWebhooksDb.initWebhooksDb({
    rootDir: currentRootDir,
    ...options,
  });
  currentDbPath = dbPath;
  return currentWebhooksDb;
};

describe("server/webhooks-db", () => {
  afterEach(() => {
    vi.useRealTimers();
    if (currentWebhooksDb?.closeWebhooksDb) {
      currentWebhooksDb.closeWebhooksDb();
      currentWebhooksDb = null;
    }
    if (currentRootDir) {
      fs.rmSync(currentRootDir, { recursive: true, force: true });
      currentRootDir = "";
    }
    currentDbPath = "";
  });

  it("syncs an OAuth alias confirmation clear to disk, then goes back to the normal sync level", () => {
    const webhooksDb = createWebhooksDbContext("alphaclaw-webhooks-sync-");
    webhooksDb.createOauthCallback({ hookName: "crm", ownerConfirmed: true });
    const calls = [];
    const realExec = DatabaseSync.prototype.exec;
    const realPrepare = DatabaseSync.prototype.prepare;
    DatabaseSync.prototype.exec = function (sql) {
      calls.push(String(sql).trim());
      return realExec.call(this, sql);
    };
    DatabaseSync.prototype.prepare = function (sql) {
      if (/UPDATE oauth_callbacks/.test(sql)) calls.push("update");
      return realPrepare.call(this, sql);
    };
    try {
      expect(webhooksDb.clearOauthCallbackConfirmation("crm")).toBe(1);
    } finally {
      DatabaseSync.prototype.exec = realExec;
      DatabaseSync.prototype.prepare = realPrepare;
    }
    expect(calls).toEqual(["PRAGMA synchronous=FULL;", "update", "PRAGMA synchronous=NORMAL;"]);
    expect(webhooksDb.getOauthCallbackByHook("crm").ownerConfirmedAt).toBeNull();
  });

  it("creates, rotates, marks usage, and deletes oauth callbacks", () => {
    const {
      createOauthCallback,
      getOauthCallbackByHook,
      getOauthCallbackById,
      rotateOauthCallback,
      markOauthCallbackUsed,
      deleteOauthCallback,
    } = createWebhooksDbContext("webhooks-db-oauth-");

    const created = createOauthCallback({ hookName: "schwab-oauth" });
    expect(created).toBeTruthy();
    expect(created.hookName).toBe("schwab-oauth");
    expect(String(created.callbackId || "")).toHaveLength(32);

    const byHook = getOauthCallbackByHook("schwab-oauth");
    expect(byHook?.callbackId).toBe(created.callbackId);

    const byId = getOauthCallbackById(created.callbackId);
    expect(byId?.hookName).toBe("schwab-oauth");

    const rotated = rotateOauthCallback("schwab-oauth");
    expect(rotated).toBeTruthy();
    expect(rotated.callbackId).not.toBe(created.callbackId);
    expect(rotated.rotatedAt).toBeTruthy();
    expect(getOauthCallbackById(created.callbackId)).toBeNull();

    const markedRows = markOauthCallbackUsed(rotated.callbackId);
    expect(markedRows).toBe(1);
    const afterMarked = getOauthCallbackByHook("schwab-oauth");
    expect(afterMarked?.lastUsedAt).toBeTruthy();

    const deletedRows = deleteOauthCallback("schwab-oauth");
    expect(deletedRows).toBe(1);
    expect(getOauthCallbackByHook("schwab-oauth")).toBeNull();
  });

  it("tracks recent health counts separately from all-time totals", () => {
    const {
      insertRequest,
      getHookSummaries,
    } = createWebhooksDbContext("webhooks-db-health-");

    for (let index = 0; index < 30; index += 1) {
      insertRequest({
        hookName: "recent-health",
        method: "POST",
        headers: {},
        payload: `{"index":${index}}`,
        payloadTruncated: false,
        payloadSize: 12,
        sourceIp: "127.0.0.1",
        gatewayStatus: index < 5 ? 500 : 200,
        gatewayBody: "",
      });
    }

    const summary = getHookSummaries().find(
      (item) => item.hookName === "recent-health",
    );

    expect(summary).toBeTruthy();
    expect(summary.totalCount).toBe(30);
    expect(summary.errorCount).toBe(5);
    expect(summary.recentTotalCount).toBe(25);
    expect(summary.recentSuccessCount).toBe(25);
    expect(summary.recentErrorCount).toBe(0);
    expect(summary.healthWindowSize).toBe(25);
  });

  it("throws when used before initialization", () => {
    currentWebhooksDb = loadWebhooksDb();
    expect(() => currentWebhooksDb.getHookSummaries()).toThrow(
      /Webhooks DB not initialized/,
    );
    expect(() =>
      currentWebhooksDb.insertRequest({ hookName: "x" }),
    ).toThrow(/Webhooks DB not initialized/);
  });

  it("lists requests with status filters, paging, and model mapping", () => {
    const { insertRequest, getRequests, getRequestById } =
      createWebhooksDbContext("webhooks-db-requests-");

    const insertedIds = [];
    const rowsToInsert = [
      { gatewayStatus: 200 },
      { gatewayStatus: 204 },
      { gatewayStatus: 500 },
      { gatewayStatus: "not-a-number" },
    ];
    for (const [index, row] of rowsToInsert.entries()) {
      insertedIds.push(
        insertRequest({
          hookName: "filter-hook",
          method: "POST",
          headers: { "x-index": String(index) },
          payload: `{"index":${index}}`,
          payloadTruncated: index === 0,
          payloadSize: 12,
          sourceIp: "10.0.0.1",
          gatewayStatus: row.gatewayStatus,
          gatewayBody: `body-${index}`,
        }),
      );
    }
    expect(insertedIds.every((id) => id > 0)).toBe(true);

    const all = getRequests("filter-hook");
    expect(all).toHaveLength(4);
    const successRows = getRequests("filter-hook", { status: "success" });
    expect(successRows).toHaveLength(2);
    expect(successRows.every((row) => row.status === "success")).toBe(true);
    const errorRows = getRequests("filter-hook", { status: "error" });
    expect(errorRows).toHaveLength(2);
    expect(errorRows.some((row) => row.gatewayStatus === null)).toBe(true);
    const paged = getRequests("filter-hook", { limit: 2, offset: 1 });
    expect(paged).toHaveLength(2);
    expect(getRequests("filter-hook", { limit: 100000 })).toHaveLength(4);

    const byId = getRequestById("filter-hook", insertedIds[0]);
    expect(byId).toBeTruthy();
    expect(byId.headers).toEqual({ "x-index": "0" });
    expect(byId.payload).toBeUndefined();
    expect(byId.gatewayBody).toBeUndefined();
    expect(byId.payloadSize).toBe(12);
    expect(byId.method).toBe("POST");
    expect(byId.sourceIp).toBe("10.0.0.1");
    expect(getRequestById("filter-hook", 999999)).toBeNull();
    expect(getRequestById("filter-hook", "junk")).toBeNull();
  });

  it("falls back to empty headers for malformed stored header JSON", () => {
    const { getRequests } = createWebhooksDbContext("webhooks-db-bad-headers-");
    const database = new DatabaseSync(currentDbPath);
    try {
      database.exec(`
        INSERT INTO webhook_requests (hook_name, headers, payload, gateway_status)
        VALUES ('bad-headers', 'not json', '', 200);
      `);
      database.exec(`
        INSERT INTO webhook_requests (hook_name, headers, payload, gateway_status)
        VALUES ('bad-headers', NULL, NULL, 200);
      `);
    } finally {
      database.close();
    }

    const rows = getRequests("bad-headers");
    expect(rows).toHaveLength(2);
    expect(rows[0].headers).toEqual({});
    expect(rows[1].headers).toEqual({});
    expect(rows.every((row) => row.payload === undefined && row.gatewayBody === undefined)).toBe(true);
  });

  it("deletes all requests for a hook", () => {
    const { insertRequest, deleteRequestsByHook, getRequests } =
      createWebhooksDbContext("webhooks-db-delete-");
    insertRequest({ hookName: "doomed", gatewayStatus: 200 });
    insertRequest({ hookName: "doomed", gatewayStatus: 200 });
    insertRequest({ hookName: "kept", gatewayStatus: 200 });

    expect(deleteRequestsByHook("doomed")).toBe(2);
    expect(getRequests("doomed")).toHaveLength(0);
    expect(getRequests("kept")).toHaveLength(1);
    expect(deleteRequestsByHook("")).toBe(0);
  });

  it("validates oauth callback inputs", () => {
    const {
      createOauthCallback,
      getOauthCallbackByHook,
      getOauthCallbackById,
      rotateOauthCallback,
      deleteOauthCallback,
      markOauthCallbackUsed,
    } = createWebhooksDbContext("webhooks-db-oauth-validate-");

    expect(() => createOauthCallback({ hookName: "  " })).toThrow(
      /hookName is required/,
    );
    expect(getOauthCallbackByHook("  ")).toBeNull();
    expect(getOauthCallbackById("  ")).toBeNull();
    expect(() => rotateOauthCallback("")).toThrow(/hookName is required/);
    expect(() => rotateOauthCallback("missing-hook")).toThrow(
      /OAuth callback not found/,
    );
    expect(deleteOauthCallback("")).toBe(0);
    expect(markOauthCallbackUsed("")).toBe(0);
  });

  it("prunes old requests immediately and on the recurring timer", () => {
    vi.useFakeTimers();
    const { pruneOldEntries, getRequests } = createWebhooksDbContext(
      "webhooks-db-prune-",
    );
    const database = new DatabaseSync(currentDbPath);
    try {
      database.exec(`
        INSERT INTO webhook_requests (hook_name, payload, gateway_status, created_at)
        VALUES ('prune-hook', '', 200, '2020-01-01T00:00:00.000Z');
      `);
    } finally {
      database.close();
    }
    expect(getRequests("prune-hook")).toHaveLength(1);

    expect(pruneOldEntries("junk")).toBe(1);
    expect(getRequests("prune-hook")).toHaveLength(0);

    // The recurring prune timer runs without error on a healthy database.
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.advanceTimersByTime(12 * 60 * 60 * 1000);
    expect(errorSpy).not.toHaveBeenCalled();

    // Breaking the schema behind the timer's back surfaces the prune error log.
    const saboteur = new DatabaseSync(currentDbPath);
    try {
      saboteur.exec("DROP TABLE webhook_requests;");
    } finally {
      saboteur.close();
    }
    vi.advanceTimersByTime(12 * 60 * 60 * 1000);
    expect(errorSpy).toHaveBeenCalledWith(
      "[webhooks-db] prune error:",
      expect.any(String),
    );
  });

  it("keeps only the newest kMaxRequestsPerHook rows per hook on insert (fix wave F155)", () => {
    const { insertRequest, getHookSummaries, kMaxRequestsPerHook } =
      createWebhooksDbContext("webhooks-db-keepn-");
    expect(kMaxRequestsPerHook).toBe(500);
    const total = kMaxRequestsPerHook + 20;
    for (let index = 0; index < total; index += 1) {
      insertRequest({
        hookName: "chatty",
        method: "POST",
        headers: {},
        payload: `{"index":${index}}`,
        payloadTruncated: false,
        payloadSize: 1000 + index,
        sourceIp: "127.0.0.1",
        gatewayStatus: 200,
        gatewayBody: "",
      });
    }
    for (let index = 0; index < 3; index += 1) {
      insertRequest({
        hookName: "quiet",
        method: "POST",
        headers: {},
        payload: `{"index":${index}}`,
        payloadTruncated: false,
        payloadSize: 1000 + index,
        sourceIp: "127.0.0.1",
        gatewayStatus: 200,
        gatewayBody: "",
      });
    }
    const summaries = getHookSummaries();
    expect(summaries.find((item) => item.hookName === "chatty").totalCount).toBe(kMaxRequestsPerHook);
    // Another hook's retention is independent.
    expect(summaries.find((item) => item.hookName === "quiet").totalCount).toBe(3);
    // The NEWEST rows survive, and raw payload bodies are never persisted.
    const database = new DatabaseSync(currentDbPath, { readOnly: true });
    const kept = database
      .prepare("SELECT payload, payload_size FROM webhook_requests WHERE hook_name = 'chatty' ORDER BY id ASC LIMIT 1")
      .get();
    database.close();
    expect(kept.payload).toBe("");
    expect(kept.payload_size).toBe(1020);
  });

  it("keeps only the newest kMaxRequestsTotal rows across all hook names (GST-1743)", () => {
    const { insertRequest, kMaxRequestsTotal } = createWebhooksDbContext("webhooks-db-global-");
    expect(kMaxRequestsTotal).toBe(2500);
    const total = kMaxRequestsTotal + 30;
    for (let index = 0; index < total; index += 1) {
      insertRequest({
        hookName: `random-${index}`,
        method: "POST",
        headers: {},
        payload: `{"index":${index}}`,
        payloadTruncated: false,
        payloadSize: 1000 + index,
        sourceIp: "127.0.0.1",
        gatewayStatus: 401,
        gatewayBody: "",
      });
    }
    const database = new DatabaseSync(currentDbPath, { readOnly: true });
    const { count } = database.prepare("SELECT COUNT(*) AS count FROM webhook_requests").get();
    const kept = database
      .prepare("SELECT payload, payload_size FROM webhook_requests ORDER BY id ASC LIMIT 1")
      .get();
    database.close();
    expect(count).toBe(kMaxRequestsTotal);
    expect(kept.payload).toBe("");
    expect(kept.payload_size).toBe(1030);
  });

  const insertRow = (insertRequest, hookName, index) =>
    insertRequest({
      hookName,
      method: "POST",
      headers: {},
      payload: `{"index":${index}}`,
      payloadTruncated: false,
      payloadSize: 1000 + index,
      sourceIp: "127.0.0.1",
      gatewayStatus: 200,
      gatewayBody: "",
    });

  it("keeps a quiet hook's newest rows when busy hooks fill the global cap (ALPH-71)", () => {
    const { insertRequest, kMaxRequestsTotal, kMaxRequestsPerHook, getRequests } =
      createWebhooksDbContext("webhooks-db-floor-");
    for (let index = 0; index < 30; index += 1) insertRow(insertRequest, "quiet", index);
    const busyHooks = Math.ceil(kMaxRequestsTotal / kMaxRequestsPerHook) + 1;
    for (let index = 0; index < busyHooks * kMaxRequestsPerHook; index += 1) {
      insertRow(insertRequest, `busy-${index % busyHooks}`, index);
    }
    const quiet = getRequests("quiet", { limit: 200 });
    const keptIndexes = quiet.map((row) => row.payloadSize - 1000).sort((a, b) => a - b);
    expect(keptIndexes).toEqual(Array.from({ length: 25 }, (_, index) => index + 5));
    const database = new DatabaseSync(currentDbPath, { readOnly: true });
    const { count } = database.prepare("SELECT COUNT(*) AS count FROM webhook_requests").get();
    database.close();
    expect(count).toBe(kMaxRequestsTotal);
  });

  it("trims an over-cap table once at open, not on the first insert (ALPH-71)", () => {
    const { kMaxRequestsTotal, closeWebhooksDb } = createWebhooksDbContext("webhooks-db-open-trim-");
    closeWebhooksDb();
    const seed = new DatabaseSync(currentDbPath);
    const stmt = seed.prepare(
      "INSERT INTO webhook_requests (hook_name, method, payload, gateway_status) VALUES (?, 'POST', '{}', 200)",
    );
    for (let index = 0; index < kMaxRequestsTotal + 400; index += 1) {
      stmt.run(`legacy-${index % 4}`);
    }
    seed.close();

    currentWebhooksDb = loadWebhooksDb();
    currentWebhooksDb.initWebhooksDb({ rootDir: currentRootDir });
    const database = new DatabaseSync(currentDbPath, { readOnly: true });
    const { count } = database.prepare("SELECT COUNT(*) AS count FROM webhook_requests").get();
    database.close();
    expect(count).toBe(kMaxRequestsTotal);
  });

  it("adds the auth_key column to an older webhooks.db and records which signing key matched", () => {
    currentRootDir = fs.mkdtempSync(path.join(os.tmpdir(), "webhooks-db-auth-key-"));
    fs.mkdirSync(path.join(currentRootDir, "db"), { recursive: true });
    currentDbPath = path.join(currentRootDir, "db", "webhooks.db");
    const seed = new DatabaseSync(currentDbPath);
    seed.exec(
      "CREATE TABLE webhook_requests (id INTEGER PRIMARY KEY AUTOINCREMENT, hook_name TEXT NOT NULL, method TEXT, headers TEXT, payload TEXT, " +
        "payload_truncated INTEGER DEFAULT 0, payload_size INTEGER, source_ip TEXT, gateway_status INTEGER, gateway_body TEXT, " +
        "created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')), auth_method TEXT, gateway_ms INTEGER)",
    );
    seed.prepare("INSERT INTO webhook_requests (hook_name, method, payload, gateway_status, auth_method) VALUES ('phone', 'POST', '{}', 200, 'signed')").run();
    seed.close();

    currentWebhooksDb = loadWebhooksDb();
    currentWebhooksDb.initWebhooksDb({ rootDir: currentRootDir });
    currentWebhooksDb.insertRequest({ hookName: "phone", method: "POST", payload: "{}", gatewayStatus: 200, authMethod: "signed", authKey: 3 });
    currentWebhooksDb.insertRequest({ hookName: "phone", method: "POST", payload: "{}", gatewayStatus: 200, authMethod: "signed", authKey: "x" });
    const rows = currentWebhooksDb.getRequests("phone", { limit: 10 });
    expect(rows.map((row) => row.authKey).sort()).toEqual([3, null, null].sort());
  });

  it("never stores private inbound or outbound webhook bodies and scrubs legacy DB rows on open", () => {
    const { insertRequest, getRequests, getRequestById, closeWebhooksDb } =
      createWebhooksDbContext("webhooks-db-no-bodies-");
    const rowId = insertRequest({
      hookName: "health-sync",
      method: "POST",
      headers: { "content-type": "application/json" },
      payload: JSON.stringify({ heartRate: 58, gps: "37.77,-122.41", transcript: "private-note" }),
      payloadTruncated: true,
      payloadSize: 92,
      sourceIp: "198.51.100.10",
      gatewayStatus: 200,
      gatewayBody: '{"echo":"private-gateway-response"}',
      authMethod: "signed",
      gatewayMs: 42,
    });
    const durableWarnId = insertRequest({
      hookName: "health-sync",
      method: "POST",
      headers: {},
      payload: '{"secret":"drop-me"}',
      payloadSize: 20,
      sourceIp: "198.51.100.10",
      gatewayStatus: 200,
      gatewayBody: "[NOT DURABLY ACCEPTED] private-upstream-echo",
    });

    const rawDb = new DatabaseSync(currentDbPath, { readOnly: true });
    const rawRow = rawDb
      .prepare("SELECT payload, payload_truncated, payload_size, gateway_body FROM webhook_requests WHERE id = ?")
      .get(rowId);
    const rawWarn = rawDb
      .prepare("SELECT payload, gateway_body FROM webhook_requests WHERE id = ?")
      .get(durableWarnId);
    rawDb.close();
    expect(rawRow).toEqual({
      payload: "",
      payload_truncated: 0,
      payload_size: 92,
      gateway_body: "",
    });
    expect(rawWarn).toEqual({
      payload: "",
      gateway_body: "[NOT DURABLY ACCEPTED]",
    });

    const readOne = getRequestById("health-sync", rowId);
    expect(readOne).toMatchObject({
      id: rowId,
      hookName: "health-sync",
      payloadSize: 92,
      gatewayStatus: 200,
      authMethod: "signed",
      gatewayMs: 42,
      notDurablyAccepted: false,
      diagnosticNote: "",
    });
    expect(readOne.payload).toBeUndefined();
    expect(readOne.gatewayBody).toBeUndefined();
    expect(JSON.stringify(getRequests("health-sync"))).not.toContain("private-note");
    expect(JSON.stringify(getRequests("health-sync"))).not.toContain("private-gateway-response");
    expect(JSON.stringify(getRequests("health-sync"))).not.toContain("private-upstream-echo");

    // Seed a legacy row directly on disk, then reopen and verify it is scrubbed.
    closeWebhooksDb();
    const legacy = new DatabaseSync(currentDbPath);
    const legacyInsert = legacy.prepare(
      "INSERT INTO webhook_requests (hook_name, method, payload, payload_truncated, payload_size, gateway_status, gateway_body) VALUES (?, 'POST', ?, 1, 44, 200, ?)",
    );
    // Construct a >256-char local refusal whose 256th character is a space so
    // the scrub predicate must stay idempotent across subsequent boots.
    const longRefusalWithSpaceAt256 = `AlphaClaw refused ${"x".repeat(237)} trailing detail beyond 256`;
    expect(longRefusalWithSpaceAt256[255]).toBe(" ");
    legacyInsert.run("health-sync", '{"legacy":"private-body"}', longRefusalWithSpaceAt256);
    legacyInsert.run("health-sync", '{"legacy":"private-body"}', "[UPSTREAM ERROR] private-upstream-secret");
    legacyInsert.run("health-sync", '{"legacy":"private-body"}', "[NOT DURABLY ACCEPTED] legacy-secret-reply");
    legacy.close();

    const execSpy = vi.spyOn(DatabaseSync.prototype, "exec");
    try {
      currentWebhooksDb = loadWebhooksDb();
      currentWebhooksDb.initWebhooksDb({ rootDir: currentRootDir });
      const execCalls = execSpy.mock.calls.map(([sql]) => String(sql));
      expect(execCalls).toContain("PRAGMA secure_delete = ON");
      expect(execCalls).toContain("PRAGMA secure_delete = OFF");
      expect(execCalls).toContain("PRAGMA wal_checkpoint(TRUNCATE)");
    } finally {
      execSpy.mockRestore();
    }
    const afterReopen = new DatabaseSync(currentDbPath, { readOnly: true });
    const scrubbed = afterReopen
      .prepare("SELECT payload, payload_truncated, gateway_body FROM webhook_requests ORDER BY id DESC LIMIT 1")
      .get();
    afterReopen.close();
    expect(scrubbed).toEqual({
      payload: "",
      payload_truncated: 0,
      gateway_body: "[NOT DURABLY ACCEPTED]",
    });
    const listAfterReopen = currentWebhooksDb.getRequests("health-sync");
    expect(JSON.stringify(listAfterReopen)).not.toContain("private-body");
    expect(JSON.stringify(listAfterReopen)).not.toContain("legacy-secret-reply");
    expect(JSON.stringify(listAfterReopen)).not.toContain("private-upstream-secret");
    expect(listAfterReopen.some((r) => r.diagnosticNote === "[UPSTREAM ERROR]")).toBe(true);

    // Reopening a second time must be a no-op (no repeat VACUUM loop on 256-char boundary rows).
    const secondBootExecSpy = vi.spyOn(DatabaseSync.prototype, "exec");
    try {
      currentWebhooksDb.closeWebhooksDb();
      currentWebhooksDb = loadWebhooksDb();
      currentWebhooksDb.initWebhooksDb({ rootDir: currentRootDir });
      const secondCalls = secondBootExecSpy.mock.calls.map(([sql]) => String(sql));
      expect(secondCalls).not.toContain("VACUUM");
    } finally {
      secondBootExecSpy.mockRestore();
    }

    // Verify freed SQLite pages were wiped and vacuumed on disk (not recoverable via raw bytes).
    closeWebhooksDb();
    const rawMain = fs.readFileSync(currentDbPath);
    expect(rawMain.includes(Buffer.from("private-body"))).toBe(false);
    expect(rawMain.includes(Buffer.from("legacy-secret-reply"))).toBe(false);
    expect(rawMain.includes(Buffer.from("private-upstream-secret"))).toBe(false);
    if (fs.existsSync(`${currentDbPath}-wal`)) {
      const rawWal = fs.readFileSync(`${currentDbPath}-wal`);
      expect(rawWal.includes(Buffer.from("private-body"))).toBe(false);
      expect(rawWal.includes(Buffer.from("legacy-secret-reply"))).toBe(false);
    }
  });
});
