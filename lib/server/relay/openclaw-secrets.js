const fs = require("fs");
const path = require("path");
const { pathToFileURL } = require("url");
const { collectSecretValues, isSecretEnvKey, redactSecretText } = require("../utils/redact");
const { timingSafeStringEqual } = require("../utils/timing-safe");
const { resolveOpenclawConfigPath } = require("../openclaw-config");
const { withoutProviderAuthModes } = require("./not-secret");
const { openReadOnlySqlite } = require("../../plugin/relay-guard/sqlite");

// The credentials OpenClaw keeps in its own state, for the relay masker
// (mask.js). OpenClaw 2026.12.21 holds them in SQLite:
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
// this reader does not know, emptied since it was last read) is reported.
// Every value read stays masked until AlphaClaw restarts.

// Each reply is masked on the main thread, so a locked database gets a short
// wait and is then left alone for a second. A plain file has no lock, so one
// that failed is read again at once.
const kBusyTimeoutMs = 25;
const kRetryFailedAfterMs = 1000;
// A file written this recently can change again without its stat changing.
const kRacyStatWindowMs = 50;
const kReportAfterMs = 60 * 1000;
const kMaxDepth = 24;
const kMaxIncludeDepth = 10;
const kMaxRetired = 500;
const kSqliteBusyCodes = new Set([5, 6]);

const kCredentialFieldPattern =
  /^(?:api[-_]?key|token|access[-_]?token|refresh[-_]?token|id[-_]?token|secret|client[-_]?secret|password|passphrase|private[-_]?key|encrypt[-_]?key|service[-_]?account|registration[-_]?access[-_]?token|code[-_]?verifier|device[-_]?code)$/i;
// Names a credential has in a store, and an ordinary setting in openclaw.json.
const kStoreFieldPattern = /^(?:key|access|refresh)$/i;
// Names that mean a credential only inside this parent.
const kNestedCredentialFields = new Set(["tls.key", "auth.value", "postgres.connection", "ssh.identityData", "ssh.certificateData", "ssh.knownHostsData"]);
// Parents whose every entry is one: gateway.remote.edgeAuth holds the headers
// OpenClaw shows a sign-in proxy, under names the owner picks.
const kCredentialParents = new Set(["edgeAuth"]);
const isCredentialField = (key, parentKey, isConfig) =>
  kCredentialFieldPattern.test(key) ||
  (!isConfig && kStoreFieldPattern.test(key)) ||
  kNestedCredentialFields.has(parentKey + "." + key) ||
  kCredentialParents.has(parentKey);

// What OpenClaw stores as a provider's key when there is none: a marker word
// or the name of the variable that holds it. Masking those would blank
// ordinary text. Checked against the installed OpenClaw by a test.
const kNonSecretMarkers = new Set([
  "AWS_PROFILE",
  "apple-fm-local",
  "codex-app-server",
  "custom-local",
  "gcp-vertex-credentials",
  "llama-app-local",
  "llama-cpp-local",
  "lmstudio-local",
  "minimax-oauth",
  "ollama-local",
  "omlx-local",
  "openclaw:claude-cli-native-auth",
  "secretref-managed",
]);
const isVariableName = (value) => /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/.test(value) && isSecretEnvKey(value);
const isMarker = (value) => kNonSecretMarkers.has(value) || /^(?:oauth:|secretref-env:|\$\{)/.test(value) || isVariableName(value);

// A header or a variable is taken when its name or value looks like a
// credential, with and without its scheme ("Bearer <token>").
const namedCredentials = (entries) =>
  Object.entries(entries).flatMap(([name, value]) => {
    if (typeof value !== "string" || isMarker(value.trim())) return [];
    if (!isSecretEnvKey(name) && redactSecretText(value) === value) return [];
    return [value, value.trim().replace(/^[A-Za-z]+\s+/, "")].filter((text) => !isMarker(text));
  });
const parseObject = (text) => {
  if (!/^\s*[[{]/.test(text)) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};

// Every credential in an object, JSON kept as text inside it included.
const credentialsOf = (root, { isConfig = false, skipMarkers = true } = {}) => {
  const values = [];
  const walk = (value, key, parentKey, depth) => {
    if (depth > kMaxDepth || value == null) return;
    if (typeof value === "string") {
      if (skipMarkers && isMarker(value.trim())) return;
      if (isCredentialField(key, parentKey, isConfig) || redactSecretText(value) !== value) values.push(value);
      walk(parseObject(value), key, parentKey, depth + 1);
    } else if (Array.isArray(value)) {
      for (const item of value) walk(item, key, parentKey, depth + 1);
    } else if (typeof value === "object") {
      if (key === "headers" || key === "env") values.push(...namedCredentials(value));
      for (const [childKey, child] of Object.entries(value)) walk(child, childKey, key, depth + 1);
    }
  };
  walk(root, "", "", 0);
  return values;
};
const credentialsIn = (json, options) => {
  const parsed = JSON.parse(json);
  if (parsed === null) return [];
  if (typeof parsed !== "object") throw new Error("not an object");
  return credentialsOf(parsed, options);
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
    // OpenClaw keeps some sign-ins here as JSON: personal model accounts,
    // GitHub connections.
    take: (row) => [
      ...(row.kind === "secret" || isSecretEnvKey(row.name) || redactSecretText(row.value) !== row.value ? [row.value] : []),
      ...credentialsOf(parseObject(row.value)),
    ],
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
    const { ino, size, mtimeMs, ctimeMs } = fsModule.statSync(file);
    return { ino, size, mtimeMs, ctimeMs };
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
    const present = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => row.name));
    const isSetUp = Number(db.prepare("PRAGMA user_version").get().user_version) > 0 || tables.some(({ table }) => present.has(table));
    for (const { table, lazy = false, sql, take } of tables) {
      if (!present.has(table)) {
        if (!lazy && isSetUp) error ||= Object.assign(new Error("table missing"), { reason: "unsupported" });
        continue;
      }
      attempt(() => {
        for (const row of db.prepare(sql).all()) attempt(() => values.push(...take(row)));
      });
    }
    return { values, error, blank: !isSetUp };
  } finally {
    db.close();
  }
};
// auth-profiles.json keeps every value it always had masked, a word that marks
// a provider without a key included.
const readJsonFile = (options) => (file, { fsModule }) => {
  const raw = fsModule.readFileSync(file, "utf8");
  return raw.trim() ? { values: credentialsIn(raw, options), error: null } : { values: [], error: null, blank: true };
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
  if (file.endsWith(".sqlite") && held.failedAt !== null && now() - held.failedAt >= 0 && now() - held.failedAt < kRetryFailedAfterMs) return held;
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

// openclaw.json and the files it includes, kept like any other store: while
// one cannot be read, what it last held still counts. Read as it is on disk,
// because readOpenclawConfig turns agents.entries into a list and would lose
// an $include in it.
const readConfigFile = (file, { fsModule }) => {
  const config = JSON.parse(fsModule.readFileSync(file, "utf8"));
  if (!config || typeof config !== "object") throw new Error("not an object");
  return { values: [config], error: null };
};
const isPlainObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const mergeConfig = (base, over) => {
  if (Array.isArray(base) && Array.isArray(over)) return [...base, ...over];
  if (!isPlainObject(base) || !isPlainObject(over)) return over === undefined ? base : over;
  const merged = { ...base };
  for (const [key, value] of Object.entries(over)) merged[key] = mergeConfig(base[key], value);
  return merged;
};
// OpenClaw's $include: a file or a list of them, relative to the file that
// names it, merged under the keys beside it.
const withIncludes = (value, dir, load, chain = []) => {
  if (Array.isArray(value)) return value.map((item) => withIncludes(item, dir, load, chain));
  if (!isPlainObject(value)) return value;
  const { $include: names, ...rest } = value;
  const own = Object.fromEntries(Object.entries(rest).map(([key, child]) => [key, withIncludes(child, dir, load, chain)]));
  if (names === undefined || chain.length >= kMaxIncludeDepth) return own;
  let merged;
  for (const name of [names].flat().filter((item) => typeof item === "string")) {
    const file = path.resolve(dir, name);
    if (chain.includes(file)) continue;
    const [included] = load(file);
    merged = mergeConfig(merged, withIncludes(included, path.dirname(file), load, [...chain, file]));
  }
  return Object.keys(own).length ? mergeConfig(merged, own) : merged;
};
// openclawDir -> the config files as last read and the credentials found in
// them (inline: by their field names in AlphaClaw's own list). An unchanged file is the same object, so a large config is searched
// once, not on every reply.
const kConfigValues = new Map();
const configCredentials = (openclawDir, config, parts) => {
  const last = kConfigValues.get(openclawDir);
  if (last && last.parts.length === parts.length && last.parts.every((part, i) => part === parts[i])) return last;
  const inline = [...collectSecretValues({ env: {}, configObjects: [withoutProviderAuthModes(config)] })];
  const found = { parts, inline, values: [...inline, ...credentialsOf(config, { isConfig: true })] };
  kConfigValues.set(openclawDir, found);
  return found;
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

// openclawDir -> every value read since AlphaClaw started, the ones still
// there last. A value stays masked after its store is gone or no longer holds
// it: an agent's key works on after the agent is removed, and the brain
// archive writes a page again when its conversation goes on. The oldest go
// first once there are too many, as short-lived tokens add up.
const kSeen = new Map();
const keepSeen = (openclawDir, values) => {
  const seen = kSeen.get(openclawDir) || new Set();
  kSeen.set(openclawDir, seen);
  const current = new Set(values.filter((value) => typeof value === "string" && value));
  for (const value of current) {
    seen.delete(value);
    seen.add(value);
  }
  let extra = seen.size - current.size - kMaxRetired;
  for (const value of seen) {
    if (extra <= 0) break;
    seen.delete(value);
    extra -= 1;
  }
  return [...seen];
};

// { config, values, stores: [{ store, values }], strict, unreadable: [{ store, reason, since, lasting }] }
// stores: what each database or file of OpenClaw's holds now, by name.
// strict: the inline credentials of openclaw.json and what the agents'
// auth-profiles.json files hold now.
const readOpenclawSecrets = ({ openclawDir, fsModule = fs, now = Date.now, logger = console }) => {
  const nameOf = (file) => (file.startsWith(openclawDir + path.sep) ? path.relative(openclawDir, file) : file);
  // The first locked database uses up this call's wait.
  const wait = { busyTimeoutMs: kBusyTimeoutMs };
  const values = [];
  const stores = [];
  const unreadable = [];
  const valuesOf = (file, read) => {
    const held = readStore({ file, name: nameOf(file), read, wait, fsModule, now, logger });
    if (!held) return [];
    if (held.since !== null && !unreadable.some(({ store }) => store === nameOf(file))) unreadable.push({ store: nameOf(file), reason: held.reason, since: new Date(held.since).toISOString(), lasting: held.reported });
    return held.values;
  };
  const configPath = resolveOpenclawConfigPath({ openclawDir });
  const configParts = [];
  const loadConfig = (file) => {
    const loaded = valuesOf(file, readConfigFile);
    configParts.push(loaded[0]);
    return loaded;
  };
  const config = withIncludes(loadConfig(configPath)[0], path.dirname(configPath), loadConfig);
  const inConfig = configCredentials(openclawDir, config, configParts);
  values.push(...inConfig.values);
  const strict = [...inConfig.inline];
  const collect = (file, read) => {
    const found = valuesOf(file, read);
    values.push(...found);
    stores.push({ store: nameOf(file), values: found });
    return found;
  };
  collect(path.join(openclawDir, "state", "openclaw.sqlite"), readDatabase(kStateTables));
  collect(path.join(openclawDir, "client", "credentials.sqlite"), readDatabase(kClientTables));
  const agentsRoot = path.join(openclawDir, "agents");
  const agentDirs = valuesOf(agentsRoot, readAgentNames).map((name) => path.join(agentsRoot, name, "agent"));
  for (const dir of new Set([...agentDirs, ...configuredAgentDirs(config, path.dirname(openclawDir))])) {
    collect(path.join(dir, "openclaw-agent.sqlite"), readDatabase(kAgentTables));
    const profiles = collect(path.join(dir, "auth-profiles.json"), readJsonFile({ skipMarkers: false }));
    if (agentDirs.includes(dir)) strict.push(...profiles);
    collect(path.join(dir, "models.json"), readJsonFile());
  }
  return { config, values: keepSeen(openclawDir, values), stores, strict, unreadable };
};

const resetOpenclawSecretsForTests = () => {
  kStores.clear();
  kSeen.clear();
  kConfigValues.clear();
};

// Where a value readOpenclawSecrets returned is kept: the stores that hold it,
// then its openclaw.json fields, by path. A field that only has it somewhere
// inside counts when nothing holds it as it is. Names only.
const settingsHolding = (secret, { config, stores }) => {
  const same = [];
  const inside = [];
  const walk = (value, trail) => {
    if (trail.length > kMaxDepth || value == null) return;
    if (typeof value === "string") {
      if (timingSafeStringEqual(value.trim(), secret)) same.push(trail);
      else if (value.includes(secret)) inside.push(trail);
    } else if (typeof value === "object") {
      for (const [key, child] of Object.entries(value)) walk(child, [...trail, key]);
    }
  };
  walk(withoutProviderAuthModes(config), []);
  const held = stores
    .filter(({ values }) => values.some((value) => timingSafeStringEqual(String(value ?? "").trim(), secret)))
    .map(({ store }) => "OpenClaw's " + store);
  const fields = same.length || held.length ? same : inside;
  return [...held, ...fields.map((trail) => trail.join(".") + " in openclaw.json")];
};

module.exports = { settingsHolding, readOpenclawSecrets, readDatabase, configuredAgentDirs, resetOpenclawSecretsForTests, isMarker, kReportAfterMs, kStateTables, kAgentTables, kClientTables };
