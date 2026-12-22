const fs = require("fs");
const path = require("path");
const { pathToFileURL } = require("url");
const { isSecretEnvKey, redactSecretText } = require("../utils/redact");
const { readOpenclawConfig, resolveOpenclawConfigPath } = require("../openclaw-config");
const { openReadOnlySqlite } = require("../../plugin/relay-guard/sqlite");

// The credentials OpenClaw keeps in its own state, for the relay masker
// (mask.js). OpenClaw 2026.12.4 holds them in SQLite:
//   state/openclaw.sqlite              the main agent's model auth profiles,
//                                      MCP sign-in tokens, the secret store,
//                                      paired devices, web push keys
//   agents/<id>/agent/openclaw-agent.sqlite  every other agent's profiles
//   client/credentials.sqlite          this box's own device keys and tokens
// An agent's models.json, and its auth-profiles.json from before OpenClaw
// imported it, are read too, and openclaw.json for the inline credentials
// and the agents kept elsewhere. Always read-only, never through OpenClaw.
//
// A store that is not there holds nothing: a fresh install, an agent with no
// database. One that is there and cannot be read (locked, corrupt, a layout
// this reader does not know, emptied since it was last read) is reported, and
// what it held when it was last read keeps being masked.

// Each reply is masked on the main thread, so a locked database gets a short
// wait and is then left alone for a second.
const kBusyTimeoutMs = 25;
const kRetryFailedAfterMs = 1000;
// A file written this recently can change again without its stat changing.
const kRacyStatWindowMs = 50;
const kReportAfterMs = 60 * 1000;
const kMaxDepth = 8;
const kSqliteBusyCodes = new Set([5, 6]);

const kCredentialFieldPattern =
  /^(?:key|api[-_]?key|token|access|refresh|access[-_]?token|refresh[-_]?token|id[-_]?token|secret|client[-_]?secret|password|private[-_]?key|registration[-_]?access[-_]?token|code[-_]?verifier)$/i;

// What OpenClaw stores as a provider's key when there is none: a marker word
// or the name of the variable that holds it. Masking those would blank
// ordinary text. Checked against the installed OpenClaw by a test.
const kNonSecretMarkers = new Set([
  "AWS_PROFILE",
  "apple-fm-local",
  "codex-app-server",
  "custom-local",
  "gcp-vertex-credentials",
  "lmstudio-local",
  "minimax-oauth",
  "ollama-local",
  "omlx-local",
  "openclaw:claude-cli-native-auth",
  "secretref-managed",
]);
const isVariableName = (value) => /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/.test(value) && isSecretEnvKey(value);
const isMarker = (value) => kNonSecretMarkers.has(value) || /^(?:oauth:|secretref-env:|\$\{)/.test(value) || isVariableName(value);

// A header is taken when its name or value looks like a credential, with and
// without its scheme ("Bearer <token>").
const headerCredentials = (headers) =>
  Object.entries(headers).flatMap(([name, value]) => {
    if (typeof value !== "string" || isMarker(value.trim())) return [];
    if (!isSecretEnvKey(name) && redactSecretText(value) === value) return [];
    return [value, value.trim().replace(/^[A-Za-z]+\s+/, "")];
  });

const credentialsIn = (json) => {
  const parsed = JSON.parse(json);
  if (parsed === null) return [];
  if (typeof parsed !== "object") throw new Error("not an object");
  const values = [];
  const walk = (value, key, depth) => {
    if (depth > kMaxDepth || value == null) return;
    if (typeof value === "string") {
      if (kCredentialFieldPattern.test(key) && !isMarker(value.trim())) values.push(value);
    } else if (typeof value === "object") {
      if (key === "headers") values.push(...headerCredentials(value));
      for (const [childKey, child] of Object.entries(value)) walk(child, childKey, depth + 1);
    }
  };
  walk(parsed, "", 0);
  return values;
};
const pemBody = (pem) => String(pem || "").replace(/-----[A-Z ]+-----/g, "").replace(/\s+/g, "");

// table, its query, what a row gives. OpenClaw creates a "lazy" table on its
// first use, so only those may be missing from a database it has set up.
const kClientTables = Object.freeze([
  { table: "device_identities", sql: "SELECT private_key_pem AS pem FROM device_identities", take: (row) => [pemBody(row.pem)] },
  { table: "device_auth_tokens", sql: "SELECT token FROM device_auth_tokens", take: (row) => [row.token] },
  { table: "gateway_origin_device_tokens", sql: "SELECT token FROM gateway_origin_device_tokens", take: (row) => [row.token] },
  { table: "native_exec_socket_credentials", sql: "SELECT socket_token AS token FROM native_exec_socket_credentials", take: (row) => [row.token] },
]);
const kStateTables = Object.freeze([
  {
    table: "config_machine_state",
    sql: "SELECT value_json AS json FROM config_machine_state WHERE state_key IN ('authProfiles.store', 'webPush.vapidKeys', 'nodeHost.config')",
    take: (row) => credentialsIn(row.json),
  },
  { table: "mcp_oauth_stores", sql: "SELECT store_json AS json FROM mcp_oauth_stores", take: (row) => credentialsIn(row.json) },
  {
    table: "secret_store_entries",
    lazy: true,
    sql: "SELECT name, value, kind FROM secret_store_entries",
    take: (row) => (row.kind === "secret" || isSecretEnvKey(row.name) || redactSecretText(row.value) !== row.value ? [row.value] : []),
  },
  { table: "device_pairing_paired", sql: "SELECT tokens_json AS json FROM device_pairing_paired WHERE tokens_json IS NOT NULL", take: (row) => credentialsIn(row.json) },
  { table: "device_bootstrap_tokens", sql: "SELECT token FROM device_bootstrap_tokens", take: (row) => [row.token] },
  { table: "web_push_subscriptions", sql: "SELECT auth, endpoint FROM web_push_subscriptions", take: (row) => [row.auth, row.endpoint] },
  // Here until OpenClaw's doctor moves them to client/credentials.sqlite.
  { table: "exec_approvals_config", lazy: true, sql: "SELECT raw_json AS json FROM exec_approvals_config", take: (row) => credentialsIn(row.json) },
  ...kClientTables.map((entry) => ({ ...entry, lazy: true })),
]);
const kAgentTables = Object.freeze([
  { table: "auth_profile_store", sql: "SELECT store_json AS json FROM auth_profile_store", take: (row) => credentialsIn(row.json) },
  {
    table: "cache_entries",
    sql: "SELECT value_json AS json FROM cache_entries WHERE scope IN ('plugin-model-catalog-v1', 'plugin-model-catalog-migration-v1') AND value_json IS NOT NULL",
    take: (row) => credentialsIn(row.json),
  },
]);

const statOf = (file, fsModule) => {
  try {
    const { ino, size, mtimeMs } = fsModule.statSync(file);
    return { ino, size, mtimeMs };
  } catch (error) {
    if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return null;
    throw error;
  }
};

// A write-ahead-log database nobody has open has no -wal file, and opening it
// normally would leave one behind. SQLite's immutable flag reads the file as
// it is and creates nothing.
const kSqliteWalVersion = 2;
const isIdleWalDatabase = (file, fsModule) => {
  if (statOf(file + "-wal", fsModule)) return false;
  const fd = fsModule.openSync(file, "r");
  try {
    const header = Buffer.alloc(20);
    return fsModule.readSync(fd, header, 0, 20, 0) === 20 && header[19] === kSqliteWalVersion;
  } finally {
    fsModule.closeSync(fd);
  }
};
const openDatabase = (file, { fsModule, busyTimeoutMs }) => {
  if (!isIdleWalDatabase(file, fsModule)) return openReadOnlySqlite(file, { busyTimeoutMs });
  const url = pathToFileURL(file);
  url.searchParams.set("immutable", "1");
  return openReadOnlySqlite(url, { busyTimeoutMs });
};

// Each reader returns what it could read and the first error it met, so one
// bad row or missing table does not hide the rest of a store, and says when
// nothing has been set up in it.
const readDatabase = (tables) => (file, options) => {
  const db = openDatabase(file, options);
  const values = [];
  let error = null;
  const attempt = (fn) => {
    try {
      fn();
    } catch (caught) {
      error ||= caught;
    }
  };
  try {
    if (!Number(db.prepare("PRAGMA user_version").get().user_version)) return { values, error, blank: true };
    const present = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => row.name));
    for (const { table, lazy = false, sql, take } of tables) {
      if (!present.has(table)) {
        if (!lazy) error ||= Object.assign(new Error("table missing"), { reason: "unsupported" });
        continue;
      }
      attempt(() => {
        for (const row of db.prepare(sql).all()) attempt(() => values.push(...take(row)));
      });
    }
    return { values, error };
  } finally {
    db.close();
  }
};
const readJsonFile = (file, { fsModule }) => {
  const raw = fsModule.readFileSync(file, "utf8");
  return raw.trim() ? { values: credentialsIn(raw), error: null } : { values: [], error: null, blank: true };
};

// file -> what it held when it was last read, that read's stat, and since
// when it cannot be read. In memory only.
const kStores = new Map();

const signatureOf = (file, fsModule) => {
  const main = statOf(file, fsModule);
  if (!main) return null;
  const wal = statOf(file + "-wal", fsModule);
  return { key: JSON.stringify([main, wal?.size ? wal : null]), mtimeMs: Math.max(main.mtimeMs, wal?.size ? wal.mtimeMs : 0) };
};
const reasonOf = (error) => error?.reason || (kSqliteBusyCodes.has(Number(error?.errcode) & 0xff) ? "busy" : "unreadable");

const readStore = ({ file, name, read, wait, fsModule, now, logger }) => {
  const held = kStores.get(file) || { key: null, values: [], failedAt: null, since: null, reason: null, reported: false };
  const fail = (error) => {
    if (held.since === null) held.since = now();
    held.failedAt = now();
    held.reason = reasonOf(error);
    if (held.reason === "busy") wait.busyTimeoutMs = 0;
    held.key = null;
    if (!held.reported && now() - held.since >= kReportAfterMs) {
      held.reported = true;
      logger.warn("[relay] cannot read OpenClaw's " + name + " (" + held.reason + "): secrets it gained since it was last read are not masked, and the brain archive waits");
    }
    kStores.set(file, held);
    return held;
  };
  if (held.failedAt !== null && now() - held.failedAt >= 0 && now() - held.failedAt < kRetryFailedAfterMs) return held;
  try {
    const signature = signatureOf(file, fsModule);
    if (!signature) {
      kStores.delete(file);
      return null;
    }
    if (held.key !== signature.key) {
      const { values, error, blank = false } = read(file, { fsModule, busyTimeoutMs: wait.busyTimeoutMs });
      if (blank && held.values.length) return fail(new Error("emptied since it was last read"));
      if (error) {
        held.values = [...new Set([...held.values, ...values])];
        return fail(error);
      }
      held.values = values;
      held.key = Math.abs(Date.now() - signature.mtimeMs) < kRacyStatWindowMs ? null : signature.key;
    }
  } catch (error) {
    return fail(error);
  }
  if (held.reported) logger.log("[relay] OpenClaw's " + name + " can be read again");
  Object.assign(held, { failedAt: null, since: null, reason: null, reported: false });
  kStores.set(file, held);
  return held;
};

// openclaw.json, kept like any other store: while it cannot be read, its last
// inline credentials and agentDirs still count.
const readConfigFile = (openclawDir) => (_file, { fsModule }) => {
  const config = readOpenclawConfig({ fsModule, openclawDir, fallback: null });
  if (!config) throw new Error("not JSON");
  return { values: [config], error: null };
};
// An agent keeps its state in agents/<id>/agent unless its config entry
// names another agentDir, read here as OpenClaw reads it: ~ is OPENCLAW_HOME,
// which AlphaClaw sets to its own root.
const configuredAgentDirs = (config, homeDir) =>
  [...Object.values(config?.agents?.entries || {}), ...Object.values(config?.agents?.list || [])]
    .map((agent) => agent?.agentDir)
    .filter((dir) => typeof dir === "string" && dir.trim())
    .map((dir) => dir.trim().replace(/\$\{([A-Z_][A-Z0-9_]*)\}/g, (match, name) => process.env[name] || match))
    .map((dir) => path.resolve(dir.replace(/^~(?=$|[\\/])/, () => homeDir)));
const readAgentNames = (dir, { fsModule }) => ({ values: fsModule.readdirSync(dir), error: null });

// { config, values, unreadable: [{ store, reason, since, lasting }] }
const readOpenclawSecrets = ({ openclawDir, fsModule = fs, now = Date.now, logger = console }) => {
  const nameOf = (file) => (file.startsWith(openclawDir + path.sep) ? path.relative(openclawDir, file) : file);
  // The first locked database uses up this call's wait.
  const wait = { busyTimeoutMs: kBusyTimeoutMs };
  const values = [];
  const unreadable = [];
  const valuesOf = (file, read) => {
    const held = readStore({ file, name: nameOf(file), read, wait, fsModule, now, logger });
    if (!held) return [];
    if (held.since !== null) unreadable.push({ store: nameOf(file), reason: held.reason, since: new Date(held.since).toISOString(), lasting: held.reported });
    return held.values;
  };
  const [config = null] = valuesOf(resolveOpenclawConfigPath({ openclawDir }), readConfigFile(openclawDir));
  const collect = (file, read) => values.push(...valuesOf(file, read));
  collect(path.join(openclawDir, "state", "openclaw.sqlite"), readDatabase(kStateTables));
  collect(path.join(openclawDir, "client", "credentials.sqlite"), readDatabase(kClientTables));
  const agentsRoot = path.join(openclawDir, "agents");
  const agentDirs = valuesOf(agentsRoot, readAgentNames).map((name) => path.join(agentsRoot, name, "agent"));
  for (const dir of new Set([...agentDirs, ...configuredAgentDirs(config, path.dirname(openclawDir))])) {
    collect(path.join(dir, "openclaw-agent.sqlite"), readDatabase(kAgentTables));
    collect(path.join(dir, "auth-profiles.json"), readJsonFile);
    collect(path.join(dir, "models.json"), readJsonFile);
  }
  return { config, values, unreadable };
};

const resetOpenclawSecretsForTests = () => kStores.clear();

module.exports = { readOpenclawSecrets, readDatabase, configuredAgentDirs, resetOpenclawSecretsForTests, isMarker, kReportAfterMs, kStateTables, kAgentTables, kClientTables };
