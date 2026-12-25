const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");
const { pathToFileURL } = require("url");
const { DatabaseSync } = require("node:sqlite");
const { createRelayMasker } = require("../../lib/server/relay/mask");
const { createRelayService } = require("../../lib/server/relay/index");
const { createRelayBrainArchive } = require("../../lib/server/relay/brain-archive");
const { buildRelayCards } = require("../../lib/server/relay/doctor-card");
const { openBridgeStore } = require("../../lib/server/relay/bridge-store");
const { createSecretStoreAlerts } = require("../../lib/server/relay/secret-store-alerts");
const { kRelayWithheldText } = require("../../lib/server/relay/constants");
const { readOpenclawSecrets, resetOpenclawSecretsForTests, isMarker, kReportAfterMs, kStateTables, kAgentTables, kClientTables } = require("../../lib/server/relay/openclaw-secrets");

// The databases are made by the installed OpenClaw, so a pin move that
// changes their layout fails here. Every value is made up.
const kOpenclawDist = path.join(__dirname, "..", "..", "node_modules", "openclaw", "dist");
const kInitScript = path.join(__dirname, "..", "..", "lib", "scripts", "initialize-openclaw-auth.js");
const kVapidPublic = "PublicVapid-3xKm82TzQpLw";
const kValues = {
  "main agent's API key": "MainProviderKey77QmX41abLp0",
  "main agent's refresh token": "MainRefresh55tYq9Zx3Lm2",
  "another agent's API key": "HelperProviderKey31VbNc84Rt",
  "another agent's access token": "HelperAccess88sdkQ21mnZ",
  "MCP access token": "McpAccess9dKq27TzLwPv",
  "MCP refresh token": "McpRefresh4mXp81VbNcQe",
  "MCP client secret": "McpClientSecret6tGh20Js",
  "MCP registration token": "McpRegistration2wEr57Yu",
  "MCP code verifier": "McpVerifier8iOp93AsDf",
  "stored secret": "StoredSecret6hJf53RwQe",
  "stored setting named like a secret": "StoredEnv1zXc64VbNm",
  "paired device token": "PairedDevice5qWe72RtYu",
  "device bootstrap token": "Bootstrap3aSd49FgHj",
  "web push private key": "VapidPrivate7kLz16XcVb",
  "web push subscription secret": "PushAuth4nMq85WeRt",
  "this box's device token": "BoxDevice9uIo38PaSd",
  "this box's gateway device token": "BoxGateway2fGh61JkLz",
  "exec socket token": "ExecSocket8xCv27BnMq",
  "node host's access secret": "NodeHostAccess4rTf82WsXc",
  "web push subscription address": "https://push.example.com/send/pushaddress-made-up",
  "provider key in an agent's model catalog": "CatalogKey73GbNhYu5Mk",
  "provider header in an agent's model catalog": "CatalogHeader19PlOkM6Nj",
  "provider key in an agent's models.json": "ModelsFileKey28XsWqA7Zc",
};

// OpenClaw's own encoder for the model accounts a person adds.
const userModelAccountEncoder = async () => {
  const name = fs.readdirSync(kOpenclawDist).find((file) => /^user-model-accounts-.+\.mjs$/.test(file));
  const module = await import(pathToFileURL(path.join(kOpenclawDist, name)).href);
  return Object.values(module).find((value) => value.name === "encodeUserModelAuthProfile");
};

const openclawFiles = (openclawDir) => {
  const state = path.join(openclawDir, "state", "openclaw.sqlite");
  const client = path.join(openclawDir, "client", "credentials.sqlite");
  const helper = path.join(openclawDir, "agents", "helper", "agent", "openclaw-agent.sqlite");
  return { state, client, helper };
};
const write = (file, fn) => {
  const db = new DatabaseSync(file);
  try {
    fn(db);
  } finally {
    db.close();
  }
};
// Inserts a row, giving every other required column a harmless value.
const insert = (db, table, row) => {
  const filled = { ...row };
  for (const column of db.prepare("PRAGMA table_info(" + table + ")").all()) {
    if (column.name in filled || !column.notnull || column.dflt_value !== null) continue;
    filled[column.name] = column.type === "TEXT" ? "x" : 1;
  }
  const names = Object.keys(filled);
  db.prepare("INSERT OR REPLACE INTO " + table + " (" + names.join(", ") + ") VALUES (" + names.map(() => "?").join(", ") + ")").run(...Object.values(filled));
};

let templateDir;
beforeAll(() => {
  templateDir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-openclaw-template-"));
  const openclawDir = path.join(templateDir, ".openclaw");
  fs.mkdirSync(openclawDir);
  fs.writeFileSync(path.join(openclawDir, "openclaw.json"), "{}");
  for (const agent of ["main", "helper"]) {
    execFileSync(process.execPath, [kInitScript, agent], {
      env: { ...process.env, HOME: templateDir, OPENCLAW_STATE_DIR: openclawDir, OPENCLAW_CONFIG_PATH: path.join(openclawDir, "openclaw.json") },
      stdio: "pipe",
      timeout: 60_000,
    });
  }
  const { state, client, helper } = openclawFiles(openclawDir);
  write(state, (db) => {
    insert(db, "config_machine_state", {
      state_key: "authProfiles.store",
      value_json: JSON.stringify({
        version: 1,
        profiles: {
          "openai:default": { type: "api_key", provider: "openai", key: kValues["main agent's API key"] },
          "codex:me": { type: "oauth", provider: "openai-codex", access: "sk-made-up-access-0123456789", refresh: kValues["main agent's refresh token"], expires: 1 },
          "ollama:default": { type: "api_key", provider: "ollama", key: "ollama-local" },
          "google:default": { type: "api_key", provider: "google", key: "GEMINI_API_KEY" },
        },
      }),
    });
    insert(db, "config_machine_state", { state_key: "webPush.vapidKeys", value_json: JSON.stringify({ publicKey: kVapidPublic, privateKey: kValues["web push private key"], subject: "mailto:x@example.com" }) });
    insert(db, "config_machine_state", { state_key: "nodeHost.config", value_json: JSON.stringify({ version: 1, nodeId: "node-one", gateway: { cloudflareAccess: { clientId: "client-two", clientSecret: kValues["node host's access secret"] } } }) });
    insert(db, "mcp_oauth_stores", {
      store_key: "srv",
      format_version: 1,
      store_json: JSON.stringify({
        tokens: { access_token: kValues["MCP access token"], refresh_token: kValues["MCP refresh token"], token_type: "Bearer" },
        clientInformation: { client_id: "client-one", client_secret: kValues["MCP client secret"], registration_access_token: kValues["MCP registration token"] },
        codeVerifier: kValues["MCP code verifier"],
      }),
    });
    const entry = (name, value, kind) => insert(db, "secret_store_entries", { scope_kind: "team", scope_id: "", name, value, kind, created_at_ms: 0, updated_at_ms: 0 });
    entry("NOTES", kValues["stored secret"], "secret");
    entry("BILLING_API_TOKEN", kValues["stored setting named like a secret"], "env");
    entry("FAVOURITE_WORD", "production", "env");
    insert(db, "device_pairing_paired", { device_id: "device-1", tokens_json: JSON.stringify({ operator: { token: kValues["paired device token"], role: "operator" } }) });
    insert(db, "device_bootstrap_tokens", { token: kValues["device bootstrap token"] });
    insert(db, "web_push_subscriptions", { auth: kValues["web push subscription secret"], endpoint: kValues["web push subscription address"] });
  });
  write(helper, (db) =>
    insert(db, "cache_entries", {
      scope: "plugin-model-catalog-v1",
      key: "made-up-plugin",
      value_json: JSON.stringify({
        generatedBy: "openclaw-plugin-model-catalog-v1",
        providers: { one: { apiKey: kValues["provider key in an agent's model catalog"], headers: { Authorization: "Bearer " + kValues["provider header in an agent's model catalog"], Accept: "application/json" }, models: [] } },
      }),
    }),
  );
  fs.writeFileSync(path.join(path.dirname(helper), "models.json"), JSON.stringify({ providers: { two: { apiKey: kValues["provider key in an agent's models.json"], models: [] }, three: { apiKey: "OPENAI_API_KEY", models: [] } } }));
  write(helper, (db) =>
    insert(db, "auth_profile_store", {
      store_key: "primary",
      store_json: JSON.stringify({
        version: 1,
        profiles: {
          "openai:default": { type: "api_key", provider: "openai", key: kValues["another agent's API key"] },
          "codex:me": { type: "oauth", provider: "openai-codex", access: kValues["another agent's access token"], refresh: "r", expires: 1 },
        },
      }),
    }),
  );
  write(client, (db) => {
    insert(db, "device_auth_tokens", { token: kValues["this box's device token"] });
    insert(db, "gateway_origin_device_tokens", { token: kValues["this box's gateway device token"] });
    insert(db, "native_exec_socket_credentials", { socket_key: "current", socket_token: kValues["exec socket token"] });
  });
}, 120_000);
afterAll(() => fs.rmSync(templateDir, { recursive: true, force: true }));

let rootDir;
let openclawDir;
let files;
let clock;
beforeEach(() => {
  rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-openclaw-"));
  fs.cpSync(templateDir, rootDir, { recursive: true });
  openclawDir = path.join(rootDir, ".openclaw");
  files = openclawFiles(openclawDir);
  clock = Date.now();
  vi.spyOn(Date, "now").mockImplementation(() => clock);
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  resetOpenclawSecretsForTests();
  fs.rmSync(rootDir, { recursive: true, force: true });
});

const masker = () => createRelayMasker({ rootDir, env: {} });
const maskingLines = (fn) => fn.mock.calls.map(([line]) => String(line)).filter((line) => line.startsWith("[relay]"));

// Holds a database so that no other connection can read it.
const lock = (file) => {
  const db = new DatabaseSync(file);
  db.exec("PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE; CREATE TABLE IF NOT EXISTS lock_probe (id INTEGER); COMMIT;");
  return () => db.close();
};

describe("the relay masker hides what OpenClaw keeps in its databases", () => {
  it.each(Object.entries(kValues))("%s, in plain text and encoded", (_name, value) => {
    const mask = masker();
    expect(mask("it is " + value + " today")).toBe("it is *** today");
    for (const copy of [
      Buffer.from(value).toString("base64"),
      Buffer.from("x" + value + "y").toString("base64url"),
      Buffer.from(value).toString("hex"),
      value.split("").join(" "),
    ]) {
      expect(mask("it is " + copy), copy).toBe(kRelayWithheldText);
    }
    expect(mask.unreadableStores()).toEqual([]);
  });

  it("this box's device key", () => {
    const pem = "-----BEGIN PRIVATE " + "KEY-----\nMadeUpDeviceKeyBody52\nQwErTyUiOp71\n-----END PRIVATE " + "KEY-----\n";
    write(files.client, (db) => insert(db, "device_identities", { identity_key: "made-up", device_id: "made-up", private_key_pem: pem }));
    expect(masker()("key: MadeUpDeviceKeyBody52QwErTyUiOp71")).toBe("key: ***");
    expect(masker()("key: MadeUpDeviceKeyBody52\nQwErTyUiOp71")).toBe(kRelayWithheldText);
  });

  it("this box's device keys and tokens before OpenClaw's doctor moves them to their own database", () => {
    const client = new DatabaseSync(files.client, { readOnly: true });
    const tables = client.prepare("SELECT sql FROM sqlite_master WHERE name IN ('device_identities', 'device_auth_tokens', 'gateway_origin_device_tokens')").all();
    client.close();
    fs.rmSync(files.client);
    write(files.state, (db) => {
      for (const { sql } of tables) db.exec(sql);
      insert(db, "device_identities", { identity_key: "made-up", device_id: "made-up", private_key_pem: "-----BEGIN PRIVATE " + "KEY-----\nMadeUpOldKeyBody52\n-----END PRIVATE " + "KEY-----\n" });
      insert(db, "device_auth_tokens", { token: "OldDeviceToken61KmNb" });
      insert(db, "gateway_origin_device_tokens", { token: "OldGatewayToken72JhGf" });
      insert(db, "exec_approvals_config", { config_key: "current", raw_json: JSON.stringify({ version: 1, socket: { token: "OldSocketToken83DsAq" } }) });
    });
    expect(masker()("MadeUpOldKeyBody52 OldDeviceToken61KmNb OldGatewayToken72JhGf OldSocketToken83DsAq")).toBe("*** *** *** ***");
    expect(masker().unreadableStores()).toEqual([]);
  });

  it("leaves ordinary words alone: plain settings, key names, markers for a provider without a key, public keys", () => {
    const text = "In production, ollama-local needs no key, GEMINI_API_KEY names the variable, and " + kVapidPublic + " is public.";
    expect(masker()(text)).toBe(text);
  });

  it("an agent's old auth-profiles.json beside its database, and an agent kept outside agents/", () => {
    fs.writeFileSync(path.join(path.dirname(files.helper), "auth-profiles.json"), JSON.stringify({ profiles: { old: { type: "api_key", key: "OldFileKey82HsKwPz" } } }));
    const elsewhere = path.join(rootDir, "elsewhere");
    fs.mkdirSync(elsewhere);
    fs.copyFileSync(files.helper, path.join(elsewhere, "openclaw-agent.sqlite"));
    write(path.join(elsewhere, "openclaw-agent.sqlite"), (db) =>
      insert(db, "auth_profile_store", { store_key: "primary", store_json: JSON.stringify({ profiles: { one: { type: "api_key", key: "ElsewhereKey46VmTq" } } }) }),
    );
    fs.writeFileSync(path.join(openclawDir, "openclaw.json"), JSON.stringify({ agents: { entries: { far: { agentDir: elsewhere } } } }));
    fs.writeFileSync(path.join(path.dirname(files.helper), "auth-profiles.json"), JSON.stringify({ profiles: { old: { type: "api_key", key: "OldFileKey82HsKwPz" }, odd: { type: "api_key", key: "oauth:made-up-61KmNb" }, named: { type: "api_key", key: "MADEUP_TOKEN_31VBNC84" } } }));
    expect(masker()("oauth:made-up-61KmNb MADEUP_TOKEN_31VBNC84")).toBe("*** ***");
    expect(masker()("OldFileKey82HsKwPz and ElsewhereKey46VmTq")).toBe("*** and ***");
  });

  it.each([
    ["~ for the box's root", () => "~/elsewhere"],
    ["a variable", () => "${RELAY_TEST_AGENTS_ROOT}/elsewhere"],
  ])("an agent kept outside agents/ and named with %s", (_name, agentDir) => {
    vi.stubEnv("RELAY_TEST_AGENTS_ROOT", rootDir);
    fs.mkdirSync(path.join(rootDir, "elsewhere"));
    fs.writeFileSync(path.join(rootDir, "elsewhere", "auth-profiles.json"), JSON.stringify({ profiles: { one: { type: "api_key", key: "ElsewhereKey46VmTq" } } }));
    fs.writeFileSync(path.join(openclawDir, "openclaw.json"), JSON.stringify({ agents: { entries: { far: { agentDir: agentDir() } } } }));
    expect(masker()("ElsewhereKey46VmTq")).toBe("***");
    vi.unstubAllEnvs();
  });

  describe("a stored value with line breaks or spaces", () => {
    const { privateKey: pem } = crypto.generateKeyPairSync("ec", { namedCurve: "P-256", privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });
    const body = pem.split("\n").filter((line) => line && !line.startsWith("-----")).join("\n");
    const phrase = 'made up "pass" phrase 58';
    const copies = (value) => [
      value,
      value.replace(/\s/g, ""),
      JSON.stringify({ value }),
      Buffer.from(value).toString("base64"),
      Buffer.from("x" + value + "y").toString("base64url"),
      Buffer.from(value).toString("base64").replace(/.{76}/g, "$&\n"),
      Buffer.from(value).toString("hex"),
      Buffer.from(value.replace(/\s/g, "")).toString("base64"),
    ];
    const secretParts = [body.split("\n")[0], body.split("\n").at(-1), phrase];
    beforeEach(() =>
      write(files.state, (db) => {
        for (const [name, value] of [["TLS", pem], ["PHRASE", phrase]]) insert(db, "secret_store_entries", { scope_kind: "team", scope_id: "", name, value, kind: "secret", created_at_ms: 0, updated_at_ms: 0 });
      }),
    );

    it.each([["a private key", pem], ["a private key without its header", body], ["a passphrase", phrase]])("%s, in every spelling", (_name, value) => {
      const mask = masker();
      for (const copy of copies(value)) {
        const masked = mask("it is " + copy);
        expect(["it is ***", kRelayWithheldText], copy).toContain(masked.trim());
        for (const part of secretParts) expect(masked).not.toContain(part);
      }
      expect(mask("a phrase that was made up, and the word pass")).toBe("a phrase that was made up, and the word pass");
    });
  });

  it.each([
    ["a personal model account's key", async () => (await userModelAccountEncoder())({ credential: { type: "api_key", provider: "mistral", key: "MadeUpAccountKey77QmX41ab" } }), ["MadeUpAccountKey77QmX41ab"]],
    ["a personal model account's sign-in", async () => (await userModelAccountEncoder())({ credential: { type: "oauth", provider: "openai-codex", access: "MadeUpAccess88sdkQ21mnZ", refresh: "MadeUpRefresh55tYq9Zx3", expires: 1 } }), ["MadeUpAccess88sdkQ21mnZ", "MadeUpRefresh55tYq9Zx3"]],
    ["a GitHub connection", async () => JSON.stringify({ version: 1, refreshToken: "MadeUpGithub31VbNc84" }), ["MadeUpGithub31VbNc84"]],
    ["a GitHub sign-in under way", async () => JSON.stringify({ version: 1, deviceCode: "MadeUpDeviceCode19Pl" }), ["MadeUpDeviceCode19Pl"]],
    ["a secret that only looks like JSON", async () => "{made-up-61KmNb", ["{made-up-61KmNb"]],
  ])("%s in the secret store, in plain text and encoded", async (_name, encode, held) => {
    const stored = await encode();
    write(files.state, (db) => insert(db, "secret_store_entries", { scope_kind: "identity", scope_id: "one", name: "made-up-entry", value: stored, kind: "secret", created_at_ms: 0, updated_at_ms: 0 }));
    const mask = masker();
    for (const value of [...held, stored]) {
      expect(mask("it is " + value)).toBe("it is ***");
      expect(mask(Buffer.from(value).toString("base64"))).toBe(kRelayWithheldText);
    }
    expect(mask.unreadableStores()).toEqual([]);
  });

  it("a stored secret that is an ordinary word does not uncover what follows it", () => {
    write(files.state, (db) => insert(db, "secret_store_entries", { scope_kind: "team", scope_id: "", name: "SITE", value: "cookie", kind: "secret", created_at_ms: 0, updated_at_ms: 0 }));
    const text = masker()("cookie: sid=MadeUpSession42xYz");
    expect(text).not.toContain("MadeUpSession42xYz");
  });

  it("a header kept as text inside a sign-in, and a token without its Bearer", () => {
    const configJson = JSON.stringify({ models: { providers: { x: { headers: { "X-Api-Key": "MadeUpSetupHeader19Pl" } } } } });
    write(files.helper, (db) => insert(db, "auth_profile_store", { store_key: "primary", store_json: JSON.stringify({ profiles: { a: { type: "api_key", key: "MadeUpHelperKey31VbNc84", setup: { configJson } } } }) }));
    fs.writeFileSync(path.join(openclawDir, "openclaw.json"), JSON.stringify({ mcp: { servers: { s: { headers: { Authorization: "Bearer MadeUpMcpHeader25PoIu", Accept: "application/json" } } } } }));
    expect(masker()("MadeUpSetupHeader19Pl MadeUpMcpHeader25PoIu application/json")).toBe("*** *** application/json");
  });

  it("a key in a plain file that was just repaired, at once", () => {
    const file = path.join(path.dirname(files.helper), "auth-profiles.json");
    fs.writeFileSync(file, "{ cut off");
    const mask = masker();
    expect(mask.unreadableStores()).toHaveLength(1);
    fs.writeFileSync(file, JSON.stringify({ profiles: { one: { type: "api_key", key: "RepairedKey46VmTq" } } }));
    expect(mask("RepairedKey46VmTq")).toBe("***");
  });

  it("a value written after the last read, without a restart", () => {
    const mask = masker();
    expect(mask("RotatedValue91LpZx")).toBe("RotatedValue91LpZx");
    const db = new DatabaseSync(files.state);
    try {
      insert(db, "secret_store_entries", { scope_kind: "team", scope_id: "", name: "LATER", value: "RotatedValue91LpZx", kind: "secret", created_at_ms: 0, updated_at_ms: 0 });
      expect(mask("RotatedValue91LpZx")).toBe("***");
    } finally {
      db.close();
    }
    expect(mask("RotatedValue91LpZx")).toBe("***");
  });

  it("changes none of OpenClaw's files and leaves none beside them", () => {
    const list = () =>
      fs
        .readdirSync(openclawDir, { recursive: true })
        .map(String)
        .sort()
        .filter((name) => fs.statSync(path.join(openclawDir, name)).isFile())
        .map((name) => name + " " + crypto.createHash("sha256").update(fs.readFileSync(path.join(openclawDir, name))).digest("hex"));
    const before = list();
    expect(before.some((line) => line.includes("-wal"))).toBe(false);
    expect(masker()(kValues["stored secret"])).toBe("***");
    expect(list()).toEqual(before);
  });
});

describe("what was read once stays masked until AlphaClaw restarts", () => {
  const kHeld = "another agent's API key";
  it.each([
    ["the agent is removed", () => fs.rmSync(path.join(openclawDir, "agents", "helper"), { recursive: true })],
    ["its database is moved away", () => fs.renameSync(files.helper, files.helper + ".aside")],
    ["the key is replaced", () => write(files.helper, (db) => insert(db, "auth_profile_store", { store_key: "primary", store_json: JSON.stringify({ profiles: {} }) }))],
  ])("when %s", (_name, change) => {
    const mask = masker();
    expect(mask(kValues[kHeld])).toBe("***");
    change();
    clock += 2000;
    expect(mask("say " + kValues[kHeld])).toBe("say ***");
    expect(mask(Buffer.from(kValues[kHeld]).toString("base64"))).toBe(kRelayWithheldText);
    expect(mask.unreadableStores()).toEqual([]);
  });

  it("the oldest go first once there are too many, and none that a store still holds", () => {
    const file = path.join(path.dirname(files.helper), "auth-profiles.json");
    const hold = (values) => {
      fs.writeFileSync(file, JSON.stringify({ profiles: Object.fromEntries(values.map((key, i) => ["p" + i, { type: "api_key", key }])) }));
      clock += 2000;
      return new Set(readOpenclawSecrets({ openclawDir }).values);
    };
    const old = Array.from({ length: 350 }, (_, i) => "OldRotatedKey-" + i + "-x");
    const recent = Array.from({ length: 350 }, (_, i) => "RecentRotatedKey-" + i + "-x");
    hold(old);
    hold(recent);
    const seen = hold([]);
    expect(old.filter((value) => seen.has(value)).length).toBeLessThan(200);
    expect(recent.every((value) => seen.has(value))).toBe(true);
    expect(seen.has(kValues["main agent's API key"])).toBe(true);
  });
});

describe("openclaw.json", () => {
  const save = (name, config) => fs.writeFileSync(path.join(openclawDir, name), JSON.stringify(config));

  it("every credential OpenClaw's own list names in it, and in a model catalog", () => {
    // Not secrets, or a name nobody can know: a header or variable is taken
    // when its name or value looks like a credential.
    const isLeftOut = (field) => /\.(?:ca|cert|clientId|sessionKey)$|\.(?:headers|env)\.\*$/.test(field);
    const { entries } = JSON.parse(fs.readFileSync(path.join(kOpenclawDist, "..", "docs", "reference", "secretref-user-supplied-credentials-matrix.json"), "utf8"));
    const fields = [...new Set(entries.filter((entry) => entry.configFile === "openclaw.json").map((entry) => entry.path))].filter((field) => !isLeftOut(field));
    expect(fields.length).toBeGreaterThan(90);
    const build = (names) => {
      const config = {};
      const values = names.map((field, i) => {
        const keys = field.replace(/\[\]/g, ".*").split(".").map((key, depth) => (key === "*" ? "n" + depth : key));
        const value = "MadeUpField" + i + "xQ7zK" + (i * 7919 + 13);
        let at = config;
        for (const key of keys.slice(0, -1)) at = at[key] = typeof at[key] === "object" ? at[key] : {};
        at[keys.at(-1)] = value;
        return value;
      });
      return { config, values };
    };
    const missed = (names, values) => {
      const mask = masker();
      return names.filter((_, i) => mask("say " + values[i]) !== "say ***");
    };
    const all = build(fields);
    save("openclaw.json", all.config);
    expect(missed(fields, all.values)).toEqual([]);
    resetOpenclawSecretsForTests();
    save("openclaw.json", {});
    const providers = fields.filter((field) => field.startsWith("models.providers."));
    const catalog = build(providers.map((field) => field.replace("models.", "")));
    fs.writeFileSync(path.join(path.dirname(files.helper), "models.json"), JSON.stringify(catalog.config));
    expect(missed(providers, catalog.values)).toEqual([]);
  });

  it("a Postgres connection, and a variable named like a credential for a tool server", () => {
    save("openclaw.json", { database: { postgres: { connection: "host=db user=me password=MadeUpPg61" } }, plugins: { entries: { acpx: { config: { mcpServers: { one: { env: { SERVICE_KEY: "MadeUpToolKey72Jh", MODE: "production" } } } } } } } });
    expect(masker()("host=db user=me password=MadeUpPg61 | MadeUpToolKey72Jh | production")).toBe("*** | *** | production");
  });

  it("the files it includes: their credentials, the agents they name, and those they include in turn", () => {
    const elsewhere = path.join(rootDir, "elsewhere");
    fs.mkdirSync(elsewhere);
    fs.mkdirSync(path.join(openclawDir, "parts"));
    fs.writeFileSync(path.join(elsewhere, "auth-profiles.json"), JSON.stringify({ profiles: { one: { type: "api_key", key: "ElsewhereKey46VmTq" } } }));
    save("openclaw.json", { $include: ["./parts/gateway.json", "./parts/loop.json"], agents: { entries: { $include: "./parts/agents.json" } } });
    save("parts/gateway.json", { gateway: { auth: { $include: "auth.json" } } });
    save("parts/auth.json", { token: "MadeUpIncluded31Token" });
    save("parts/agents.json", { far: { agentDir: elsewhere } });
    save("parts/loop.json", { $include: "./loop.json", hooks: { token: "MadeUpLooping42Token" } });
    const mask = masker();
    expect(mask("MadeUpIncluded31Token ElsewhereKey46VmTq MadeUpLooping42Token")).toBe("*** *** ***");
    expect(mask.unreadableStores()).toEqual([]);
    fs.writeFileSync(path.join(openclawDir, "parts", "agents.json"), "{ cut off");
    clock += 2000;
    expect(mask.unreadableStores()).toMatchObject([{ store: path.join("parts", "agents.json"), reason: "unreadable" }]);
    expect(mask("ElsewhereKey46VmTq")).toBe("***");
  });
});

describe("a store that is not there holds nothing", () => {
  it("a fresh install, an agent with no database, an empty file and a database OpenClaw has not set up", () => {
    fs.rmSync(path.join(openclawDir, "state"), { recursive: true });
    fs.rmSync(path.join(openclawDir, "client"), { recursive: true });
    fs.rmSync(files.helper);
    fs.writeFileSync(path.join(path.dirname(files.helper), "auth-profiles.json"), "");
    fs.mkdirSync(path.join(openclawDir, "agents", "bare"));
    fs.mkdirSync(path.join(openclawDir, "agents", "new", "agent"), { recursive: true });
    write(path.join(openclawDir, "agents", "new", "agent", "openclaw-agent.sqlite"), (db) => db.exec("CREATE TABLE early (id INTEGER)"));
    expect(masker().unreadableStores()).toEqual([]);
    fs.rmSync(openclawDir, { recursive: true });
    expect(masker().unreadableStores()).toEqual([]);
    expect(masker()("hello")).toBe("hello");
  });

  it("a store removed later stops being reported", () => {
    fs.writeFileSync(files.helper, "not a database, but long enough to look like a file someone damaged");
    const mask = masker();
    expect(mask.unreadableStores()).toHaveLength(1);
    fs.rmSync(files.helper);
    clock += 2000;
    expect(mask.unreadableStores()).toEqual([]);
  });
});

describe("a store that cannot be read is reported, and what it held stays masked", () => {
  it("a locked database: a reply waits only briefly, keeps the last values, and picks up new ones once it is free", () => {
    let tries = 0;
    const fsModule = {
      ...fs,
      statSync: (file, ...args) => {
        if (file === files.state) tries += 1;
        return fs.statSync(file, ...args);
      },
    };
    const mask = createRelayMasker({ rootDir, env: {}, fsModule });
    expect(mask(kValues["stored secret"])).toBe("***");
    const release = lock(files.state);
    try {
      tries = 0;
      for (let i = 0; i < 50; i += 1) expect(mask("say " + kValues["stored secret"])).toBe("say ***");
      expect(tries).toBe(1);
      expect(mask.unreadableStores()).toEqual([{ store: path.join("state", "openclaw.sqlite"), reason: "busy", since: new Date(clock).toISOString(), lasting: false }]);
    } finally {
      release();
    }
    write(files.state, (db) => insert(db, "device_bootstrap_tokens", { token: "AfterTheLock37KdWq" }));
    clock += 2000;
    expect(mask("AfterTheLock37KdWq")).toBe("***");
    expect(mask.unreadableStores()).toEqual([]);
  });

  it("many locked databases cost one short wait, not one each", () => {
    const releases = [];
    for (let i = 0; i < 30; i += 1) {
      const dir = path.join(openclawDir, "agents", "agent-" + i, "agent");
      fs.mkdirSync(dir, { recursive: true });
      fs.copyFileSync(files.helper, path.join(dir, "openclaw-agent.sqlite"));
      releases.push(lock(path.join(dir, "openclaw-agent.sqlite")));
    }
    try {
      const startedAt = performance.now();
      const { unreadable } = readOpenclawSecrets({ openclawDir });
      expect(performance.now() - startedAt).toBeLessThan(400);
      expect(unreadable).toHaveLength(30);
    } finally {
      for (const release of releases) release();
    }
  });

  it.each([
    ["a damaged database", () => fs.writeFileSync(files.helper, "x".repeat(8192)), "unreadable"],
    ["a damaged old file", () => fs.writeFileSync(path.join(path.dirname(files.helper), "auth-profiles.json"), "{ cut off"), "unreadable"],
    ["a layout this version does not know", () => write(files.helper, (db) => db.exec("ALTER TABLE auth_profile_store RENAME TO auth_profile_store_v2")), "unsupported"],
  ])("%s", (_name, damage, reason) => {
    const mask = masker();
    expect(mask(kValues["another agent's API key"])).toBe("***");
    damage();
    clock += 2000;
    expect(mask(kValues["another agent's API key"])).toBe("***");
    expect(mask.unreadableStores()).toMatchObject([{ reason }]);
    expect(mask(kValues["main agent's API key"])).toBe("***");
  });

  it("an agents folder that cannot be listed: the agents known from the last read stay masked", () => {
    const agentsDir = path.join(openclawDir, "agents");
    let denied = false;
    const fsModule = {
      ...fs,
      readdirSync: (dir, ...args) => {
        if (denied && dir === agentsDir) throw Object.assign(new Error("denied"), { code: "EACCES" });
        return fs.readdirSync(dir, ...args);
      },
    };
    const mask = createRelayMasker({ rootDir, env: {}, fsModule });
    expect(mask(kValues["another agent's API key"])).toBe("***");
    denied = true;
    fs.mkdirSync(path.join(agentsDir, "later"));
    expect(mask(kValues["another agent's API key"])).toBe("***");
    expect(mask.unreadableStores()).toMatchObject([{ store: "agents", reason: "unreadable" }]);
  });

  it("openclaw.json that cannot be read: its own credentials and the agents it names stay masked", () => {
    const config = path.join(openclawDir, "openclaw.json");
    const elsewhere = path.join(rootDir, "elsewhere");
    fs.mkdirSync(elsewhere);
    fs.writeFileSync(path.join(elsewhere, "auth-profiles.json"), JSON.stringify({ profiles: { one: { type: "api_key", key: "ElsewhereKey46VmTq" } } }));
    const good = JSON.stringify({ gateway: { auth: { token: "InlineToken67RfVbGt" } }, agents: { entries: { far: { agentDir: elsewhere } } } });
    fs.writeFileSync(config, good);
    const mask = masker();
    const pass = mask.forPass();
    expect(mask("ElsewhereKey46VmTq and InlineToken67RfVbGt")).toBe("*** and ***");
    fs.writeFileSync(config, "{ cut off");
    clock += 2000;
    expect(mask("ElsewhereKey46VmTq and InlineToken67RfVbGt")).toBe("*** and ***");
    expect(mask.unreadableStores()).toMatchObject([{ store: "openclaw.json", reason: "unreadable" }]);
    pass.read();
    expect(pass.unreadable()).toBe(true);
    fs.writeFileSync(config, good);
    clock += 2000;
    expect(mask.unreadableStores()).toEqual([]);
  });

  it.each([
    ["the main database", () => files.state, "stored secret"],
    ["an agent's database", () => files.helper, "another agent's API key"],
    ["this box's credentials", () => files.client, "this box's device token"],
    ["an agent's models.json", () => path.join(path.dirname(files.helper), "models.json"), "provider key in an agent's models.json"],
  ])("%s emptied since it was last read", (_name, fileOf, held) => {
    const mask = masker();
    expect(mask(kValues[held])).toBe("***");
    fs.truncateSync(fileOf(), 0);
    clock += 2000;
    expect(mask(kValues[held])).toBe("***");
    expect(mask.unreadableStores()).toMatchObject([{ store: path.relative(openclawDir, fileOf()), reason: "unreadable" }]);
    fs.rmSync(fileOf());
    clock += 2000;
    expect(mask.unreadableStores()).toEqual([]);
  });

  it("a database with keys in it and no version is read, not taken for one that is not set up", () => {
    write(files.helper, (db) => db.exec("PRAGMA user_version = 0"));
    expect(masker()(kValues["another agent's API key"])).toBe("***");
    expect(masker().unreadableStores()).toEqual([]);
    write(files.helper, (db) => db.exec("DROP TABLE cache_entries"));
    clock += 2000;
    expect(masker().unreadableStores()).toMatchObject([{ reason: "unsupported" }]);
  });

  it("one bad row or missing table does not hide the rest of a database that was never read before", () => {
    write(files.state, (db) => {
      insert(db, "mcp_oauth_stores", { store_key: "bad", format_version: 1, store_json: "{ cut off" });
      db.exec("DROP TABLE web_push_subscriptions");
    });
    const mask = masker();
    for (const name of ["main agent's API key", "MCP access token", "stored secret", "paired device token", "device bootstrap token"]) expect(mask(kValues[name]), name).toBe("***");
    expect(mask.unreadableStores()).toHaveLength(1);
  });

  it("says so once in the log and on one Doctor card when it lasts, and once more when it ends", () => {
    const service = createRelayService({ env: { ALPHACLAW_RELAY: "on" }, rootDir, logger: { log: () => {}, warn: () => {} } });
    expect(service.getStatus().masking).toEqual({ unreadableStores: [] });
    const release = lock(files.state);
    try {
      expect(service.getStatus().masking.unreadableStores).toMatchObject([{ lasting: false }]);
      expect(buildRelayCards(service.getStatus())).toEqual([]);
      expect(maskingLines(console.warn)).toEqual([]);
      clock += kReportAfterMs;
      const cards = buildRelayCards(service.getStatus());
      expect(cards).toHaveLength(1);
      expect(cards[0]).toMatchObject({ sourceKey: "det:relay-secrets-unreadable", priority: "P2" });
      expect(cards[0].summary).toContain("openclaw.sqlite");
      clock += kReportAfterMs;
      service.getStatus();
      expect(maskingLines(console.warn)).toHaveLength(1);
    } finally {
      release();
    }
    clock += 2000;
    expect(buildRelayCards(service.getStatus())).toEqual([]);
    expect(maskingLines(console.log)).toHaveLength(1);
  });
});

describe("the brain archive waits for a store it cannot read", () => {
  let archive;
  let slept;
  let onSleep;
  let onRead;
  let pages;
  const makeArchive = (secret = kValues["stored secret"], { moreMessages = [], sessionRows = [], expired = new Set() } = {}) => {
    slept = 0;
    onSleep = () => {};
    onRead = () => {};
    pages = [];
    fs.mkdirSync(path.join(rootDir, "relay"), { recursive: true });
    const message = { id: "1", from: "peer", text: "The key is " + secret + ".", createdAt: "2026-12-01T00:00:00.000Z" };
    const listMessages = () => [message, ...moreMessages].filter((entry) => !expired.has(entry.id));
    archive = createRelayBrainArchive({
      config: { brainMode: "auto", retentionDays: 90 },
      paths: { dir: path.join(rootDir, "relay"), archiveDb: path.join(rootDir, "relay", "archive.db") },
      engine: { conversations: async () => [{ id: "conv1", participants: ["box", "peer"], message_count: listMessages().length, last_message: { id: listMessages().at(-1).id, created_at: listMessages().at(-1).createdAt } }] },
      getAuth: () => ({ workspaceKey: "wk", agentName: "box" }),
      conversations: {
        transcript: async () => {
          onRead();
          return { messages: listMessages(), nextBefore: null };
        },
      },
      getBridgeStore: () => ({ lanesForSender: () => [] }),
      requestGateway: async () => ({ messages: structuredClone(sessionRows) }),
      maskText: masker(),
      runner: {
        listSources: async () => ({ exitCode: 0, json: { sources: [{ id: "relay", local_path: path.join(rootDir, "src"), federated: false }] } }),
        putPage: async ({ markdown }) => {
          pages.push(markdown);
          return { exitCode: 0, json: { state: "committed", revision: "r1" } };
        },
        commitPush: async () => ({ exitCode: 0, json: {} }),
      },
      sleep: async (ms) => {
        clock += ms;
        slept += ms;
        onSleep();
      },
      logger: { log: () => {}, warn: () => {} },
    });
    return archive;
  };
  // Past the conversation's two-minute debounce.
  const settle = async () => {
    await archive._internal.tick();
    clock += 180_000;
    slept = 0;
    await archive._internal.tick();
  };
  afterEach(() => archive?.stop());

  it("a short lock costs seconds: the same tick saves the page, masked", async () => {
    makeArchive();
    const release = lock(files.state);
    let sleeps = 0;
    onSleep = () => {
      sleeps += 1;
      if (sleeps === 2) release();
    };
    await settle();
    expect(pages).toHaveLength(1);
    expect(pages[0]).toContain("The key is ***.");
    expect(slept).toBeLessThanOrEqual(5000);
    expect(archive.getStatus().lastError).toBe(null);
  });

  it("a long one saves nothing and says why, tries again every tick, and saves once it ends", async () => {
    makeArchive();
    const release = lock(files.state);
    try {
      await settle();
      for (let i = 0; i < 20; i += 1) {
        clock += 30_000;
        await archive._internal.tick();
      }
      expect(pages).toEqual([]);
      expect(archive.getStatus()).toMatchObject({ phase: "ready", lastError: { code: "secrets_unreadable" }, counts: { due: 1 } });
      expect(archive._internal.store().getConversation("conv1").attempts).toBe(0);
    } finally {
      release();
    }
    clock += 30_000;
    await archive._internal.tick();
    expect(pages).toHaveLength(1);
    expect(pages[0]).toContain("The key is ***.");
    expect(archive.getStatus().lastError).toBe(null);
  });

  it("a page saved masked is not saved again with the key once its agent is gone", async () => {
    makeArchive(kValues["another agent's API key"]);
    await settle();
    expect(pages).toHaveLength(1);
    fs.rmSync(path.join(openclawDir, "agents", "helper"), { recursive: true });
    for (let hour = 0; hour < 3; hour += 1) {
      clock += 3_700_000;
      await archive._internal.tick();
    }
    expect(pages.filter((page) => page.includes(kValues["another agent's API key"]))).toEqual([]);
  });

  // main saves such a page masked at once. This archive waits, so the key has to
  // stay out of the page it saves later as well.
  describe("a key taken out of its file while the archive waits", () => {
    const kTaken = "TakenOutKey58PlOkM";
    const profiles = JSON.stringify({ profiles: { old: { type: "api_key", key: kTaken } } });
    const agentDir = () => path.dirname(files.helper);
    const hours = async (count) => {
      for (let i = 0; i < count * 2; i += 1) {
        clock += 1_800_000;
        await archive._internal.tick();
      }
    };
    const open = () => makeArchive(kTaken, talk);
    const restart = () => {
      archive.stop();
      resetOpenclawSecretsForTests();
      const before = pages;
      open();
      pages = before;
    };
    const setKey = (value) => fs.writeFileSync(path.join(rootDir, ".env"), value ? "MADE_UP=" + value : "");
    const breakStore = () => {
      const good = fs.readFileSync(files.client);
      fs.writeFileSync(files.client, "x".repeat(8192));
      return () => fs.writeFileSync(files.client, good);
    };
    const say = (id, text) => talk.moreMessages.push({ id, from: "box", text, createdAt: new Date(clock).toISOString() });
    const copies = () => {
      const db = new DatabaseSync(path.join(rootDir, "relay", "archive.db"), { readOnly: true });
      const rows = db.prepare("SELECT text FROM archive_copies ORDER BY source_id").all();
      db.close();
      return rows.map((row) => row.text);
    };
    let talk;
    beforeEach(() => {
      talk = { moreMessages: [], sessionRows: [], expired: new Set() };
    });

    it.each([
      ["an agent's old key file", () => fs.writeFileSync(path.join(agentDir(), "auth-profiles.json"), profiles), () => fs.rmSync(path.join(agentDir(), "auth-profiles.json")), true],
      ["openclaw.json", () => fs.writeFileSync(path.join(openclawDir, "openclaw.json"), JSON.stringify({ gateway: { auth: { token: kTaken } } })), () => fs.writeFileSync(path.join(openclawDir, "openclaw.json"), "{}"), true],
      [".env", () => fs.writeFileSync(path.join(rootDir, ".env"), "MADE_UP=" + kTaken), () => fs.writeFileSync(path.join(rootDir, ".env"), ""), true],
      [".env, without a restart", () => fs.writeFileSync(path.join(rootDir, ".env"), "MADE_UP=" + kTaken), () => fs.writeFileSync(path.join(rootDir, ".env"), ""), false],
    ])("%s: the page saved after a day is masked", async (_name, put, take, restarts) => {
      put();
      open();
      const repair = breakStore();
      await settle();
      await hours(25);
      expect(pages).toEqual([]);
      take();
      repair();
      if (restarts) restart();
      await hours(2);
      expect(pages).toHaveLength(1);
      expect(pages[0]).toContain("The key is ***.");
    });

    it("a message that came during the wait is masked too, and so is every later version of its page", async () => {
      setKey(kTaken);
      open();
      const repair = breakStore();
      await settle();
      await hours(3);
      say("2", "Again: " + kTaken);
      await hours(1);
      expect(copies()).toEqual(["The key is ***.", "Again: ***"]);
      repair();
      await hours(1);
      setKey("");
      restart();
      await hours(30);
      say("3", "Later.");
      await hours(1);
      expect(pages.at(-1)).toContain("Later.");
      expect(pages.at(-1)).toContain("Again: ***");
      expect(pages.filter((page) => page.includes(kTaken))).toEqual([]);
    });

    it("the copies go when the engine no longer keeps their messages, and not before", async () => {
      setKey(kTaken);
      talk.sessionRows.push({ role: "assistant", id: "a", timestamp: clock, content: [{ type: "text", text: "Working." }], __openclaw: { id: "a" } });
      open();
      const repair = breakStore();
      await settle();
      expect(copies()).toEqual(["The key is ***.", "Working."]);
      repair();
      await hours(24);
      clock += 100 * 24 * 3_600_000;
      say("2", "Later.");
      await hours(3);
      expect(copies()).toEqual(["The key is ***.", "Later.", "Working."]);
      setKey("");
      restart();
      await hours(3);
      expect(pages.filter((page) => page.includes(kTaken))).toEqual([]);
      talk.expired.add("1");
      talk.sessionRows.pop();
      await hours(3);
      expect(copies()).toEqual(["Later.", "Working."]);
    });

    it("a conversation that holds a stored secret keeps its other keys masked without a wait", async () => {
      setKey(kTaken);
      say("2", "Stored: " + kValues["stored secret"]);
      open();
      await settle();
      expect(copies()).toEqual(["The key is ***.", "Stored: ***"]);
      setKey("");
      restart();
      say("3", "Later.");
      await hours(1);
      expect(pages.at(-1)).toContain("Later.");
      expect(pages.at(-1)).toContain("The key is ***.");
    });

    it("a reply of the box that is also in its session keeps its copy when only the session still has it", async () => {
      const text = "The code is " + kTaken + ".";
      say("2", text);
      talk.sessionRows.push({ role: "assistant", id: "a", timestamp: clock, content: [{ type: "text", text }], __openclaw: { id: "a" } });
      setKey(kTaken);
      makeArchive("nothing", talk);
      const repair = breakStore();
      await settle();
      expect(copies()).toEqual(["The key is nothing.", "The code is ***.", "The code is ***."]);
      talk.expired.add("2");
      setKey("");
      archive.stop();
      resetOpenclawSecretsForTests();
      makeArchive("nothing", talk);
      repair();
      await hours(2);
      expect(pages).toHaveLength(1);
      expect(pages[0]).toContain("The code is ***.");
    });

    it("an empty answer for a conversation the engine still lists drops no copy", async () => {
      setKey(kTaken);
      open();
      const repair = breakStore();
      await settle();
      repair();
      await hours(2);
      clock += 100 * 24 * 3_600_000;
      onRead = () => {
        talk.expired.add("1");
        queueMicrotask(() => talk.expired.delete("1"));
      };
      await hours(3);
      onRead = () => {};
      expect(copies()).toEqual(["The key is ***."]);
    });

    it("a longer key that contains the older one, added during the wait, is masked whole", async () => {
      setKey(kTaken);
      say("2", "Longer: " + kTaken + "-tail58Xy");
      open();
      const repair = breakStore();
      await settle();
      expect(copies()).toEqual(["The key is ***.", "Longer: ***-tail58Xy"]);
      setKey(kTaken + "-tail58Xy");
      repair();
      await hours(1);
      expect(pages).toHaveLength(1);
      expect(pages[0]).toContain("Longer: ***\n");
    });

    it("a message saved on another page than it would have been without the wait", async () => {
      talk.moreMessages.push({ id: "2", from: "box", text: "Second.", createdAt: "2026-12-01T00:01:00.000Z" });
      makeArchive("nothing", talk);
      setKey(kTaken);
      await settle();
      expect(pages).toHaveLength(1);
      const repair = breakStore();
      say("3", "The key is " + kTaken + ".");
      await hours(20);
      talk.expired.add("1");
      await hours(30);
      repair();
      await hours(1);
      setKey("");
      archive.stop();
      resetOpenclawSecretsForTests();
      const before = pages;
      makeArchive("nothing", talk);
      pages = before;
      await hours(30);
      say("4", "Later.");
      await hours(1);
      expect(pages.at(-1)).toContain("Later.");
      expect(pages.at(-1)).toContain("The key is ***.");
      expect(pages.filter((page) => page.includes(kTaken))).toEqual([]);
    });

    it("a key that can only be read later in the wait", async () => {
      open();
      const repair = breakStore();
      await settle();
      expect(copies()).toEqual(["The key is " + kTaken + "."]);
      setKey(kTaken);
      await hours(2);
      expect(copies()).toEqual(["The key is ***."]);
      await hours(24);
      setKey("");
      repair();
      await hours(2);
      expect(pages).toHaveLength(1);
      expect(pages[0]).toContain("The key is ***.");
    });

    it("AlphaClaw stopped in the first seconds of the wait", async () => {
      setKey(kTaken);
      open();
      const repair = breakStore();
      onSleep = () => archive.stop();
      await settle();
      expect(pages).toEqual([]);
      clock += 26 * 3_600_000;
      setKey("");
      repair();
      restart();
      await hours(2);
      expect(pages).toHaveLength(1);
      expect(pages[0]).toContain("The key is ***.");
    });

    it("two rows of the session with one id: the one that is left keeps its own text", async () => {
      const row = (text) => ({ role: "assistant", id: "same", timestamp: clock, content: [{ type: "text", text }], __openclaw: { id: "same" } });
      talk.sessionRows.push(row("The first text."), row("The other text."));
      open();
      const repair = breakStore();
      await settle();
      await hours(30);
      talk.sessionRows.shift();
      repair();
      await hours(1);
      expect(pages).toHaveLength(1);
      expect(pages[0]).toContain("The other text.");
      expect(pages[0]).not.toContain("The first text.");
    });

    it("a page made after a wait is the page made without one, a long message included", async () => {
      const long = "note token: abcdefghijkl\n\n" + "z".repeat(70_000);
      say("2", long);
      open();
      await settle();
      const direct = pages[0];
      archive.stop();
      fs.rmSync(path.join(rootDir, "relay"), { recursive: true });
      open();
      const repair = breakStore();
      await settle();
      repair();
      await hours(1);
      expect(pages).toEqual([direct]);
    });
  });

  it.each(["external", "AlphaClaw", "conversation", "withheld", "removed", "no text"])("a stored word that is in the page's own wording (%s) does not hold the page back, and one that is also in openclaw.json or .env does", async (word) => {
    const hidden = "The key is " + Buffer.from(kValues["stored secret"]).toString("base64");
    const empty = { id: "4", from: "box", text: "", createdAt: "2026-12-01T00:03:00.000Z" };
    const file = path.join(path.dirname(files.helper), "models.json");
    fs.writeFileSync(file, JSON.stringify({ providers: { made_up: { apiKey: word } } }));
    makeArchive(undefined, { moreMessages: [
      { id: "2", from: "box", text: hidden, createdAt: "2026-12-01T00:01:00.000Z" },
      { id: "3", from: "box", text: "The word is " + word + ".", createdAt: "2026-12-01T00:02:00.000Z" },
      empty,
      { id: "5", from: "box", text: "-----BEGIN PRIVATE " + "KEY-----\nMadeUp\n-----END PRIVATE " + "KEY-----", createdAt: "2026-12-01T00:04:00.000Z" },
    ] });
    await settle();
    expect(pages).toHaveLength(1);
    expect(pages[0]).toContain("The word is ***.");
    expect(pages[0]).not.toContain(hidden);
    archive.stop();
    fs.rmSync(path.join(rootDir, "relay"), { recursive: true });
    const config = path.join(openclawDir, "openclaw.json");
    const before = fs.readFileSync(config);
    fs.writeFileSync(config, JSON.stringify({ gateway: { auth: { token: word } } }));
    makeArchive(undefined, { moreMessages: [empty] });
    await settle();
    expect(pages).toEqual([]);
    archive.stop();
    fs.rmSync(path.join(rootDir, "relay"), { recursive: true });
    fs.writeFileSync(config, before);
    fs.writeFileSync(path.join(rootDir, ".env"), "MADE_UP=" + word);
    makeArchive(undefined, { moreMessages: [empty] });
    await settle();
    expect(pages).toEqual([]);
  });

  it("a store that fails after the pass began: its page is not sent, and is once the store can be read", async () => {
    makeArchive();
    let release = null;
    let reads = 0;
    onRead = () => {
      reads += 1;
      if (reads > 1) return;
      write(files.state, (db) => db.prepare("DELETE FROM secret_store_entries").run());
      release = lock(files.state);
    };
    onSleep = () => {
      expect(pages).toEqual([]);
      expect(archive._internal.store().listParts("conv1")).toEqual([]);
      release?.();
      release = null;
    };
    await settle();
    expect(reads).toBe(3);
    expect(pages).toHaveLength(1);
    expect(pages[0]).toContain("The key is ***.");
    expect(archive.getStatus().lastError).toBe(null);
  });

  it("a store that fails after the pass began and stays that way: nothing is sent or planned, and the next tick tries again", async () => {
    makeArchive();
    const releases = [];
    onRead = () => {
      if (!releases.length) releases.push(lock(files.state));
    };
    try {
      await settle();
      expect(pages).toEqual([]);
      expect(archive._internal.store().listParts("conv1")).toEqual([]);
      expect(archive.getStatus()).toMatchObject({ lastError: { code: "secrets_unreadable" }, counts: { due: 1 } });
    } finally {
      for (const release of releases) release();
    }
    clock += 30_000;
    await archive._internal.tick();
    expect(pages).toHaveLength(1);
    expect(archive.getStatus().lastError).toBe(null);
  });

  it("stopped while it waits, it saves nothing", async () => {
    makeArchive();
    const release = lock(files.state);
    try {
      onSleep = () => void archive.stop();
      await settle();
      expect(pages).toEqual([]);
      expect(slept).toBe(2000);
      expect(archive._internal.state.store).toBe(null);
    } finally {
      release();
    }
  });

  it("stores that do not exist do not hold it up", async () => {
    fs.rmSync(openclawDir, { recursive: true });
    makeArchive();
    await settle();
    expect(pages).toHaveLength(1);
    expect(slept).toBe(0);
  });
});

describe("the installed OpenClaw keeps its secrets where the masker looks", () => {
  // OpenClaw's own list of what its backups must leave out. A table that is
  // neither read nor listed here appeared with a newer OpenClaw: read it in
  // openclaw-secrets.js, or add it here and say so in agent-relay.md.
  const kNotMasked = [
    "apns_registrations",
    "audit_identity_keys",
    "auth_profile_state",
    "channel_ingress_events",
    "channel_pairing_requests",
    "clawhub_promotion_claims",
    "config_revision_keys",
    "device_pairing_browser_requests",
    "device_pairing_join_codes",
    "mcp_oauth_pending_authorizations",
    "native_hook_relay_bridges",
    "session_suggestions",
    "web_push_approval_deliveries",
    "web_push_subscription_openclaw_id_grants",
    "worker_environment_credentials",
  ];
  const sourceWith = (needle) => {
    for (const name of fs.readdirSync(kOpenclawDist).filter((file) => file.endsWith(".mjs"))) {
      const source = fs.readFileSync(path.join(kOpenclawDist, name), "utf8");
      if (source.includes(needle)) return { name, source };
    }
    throw new Error("OpenClaw no longer has " + needle);
  };

  it("reads or names every table OpenClaw calls secret", () => {
    const { source } = sourceWith("STATE_SECRET_TABLE_NAMES=[");
    const listed = ["STATE_SECRET_TABLE_NAMES", "AGENT_SECRET_TABLE_NAMES"].flatMap((name) =>
      [...source.match(new RegExp("(?:const |,)" + name + "=\\[([^\\]]*)\\]"))[1].matchAll(/[\x60"']([a-z0-9_]+)[\x60"']/g)].map((match) => match[1]),
    );
    const read = [...kStateTables, ...kAgentTables, ...kClientTables].map(({ table }) => table);
    expect(listed.length).toBeGreaterThan(15);
    expect(listed.filter((table) => !read.includes(table)).sort()).toEqual(kNotMasked);
  });

  it("knows every word OpenClaw stores in place of a key", () => {
    const { source } = sourceWith("function isNonSecretApiKeyMarker");
    const constants = [...source.matchAll(/_MARKER=\x60([^\x60$]+)\x60/g)].map((match) => match[1]);
    const variables = [...source.matchAll(/(?:AWS_SDK_ENV_MARKERS|LEGACY_ENV_API_KEY_MARKERS)=[^[]*\[([^\]]*)\]/g)].flatMap((match) => [...match[1].matchAll(/\x60([A-Z_]+)\x60/g)].map((name) => name[1]));
    const plugins = fs
      .readdirSync(kOpenclawDist, { recursive: true })
      .map(String)
      .filter((name) => path.basename(name) === "openclaw.plugin.json")
      .flatMap((name) => JSON.parse(fs.readFileSync(path.join(kOpenclawDist, name), "utf8")).nonSecretAuthMarkers || []);
    expect(constants).toContain("custom-local");
    expect(variables).toContain("AWS_PROFILE");
    expect(plugins).toContain("ollama-local");
    expect([...constants, ...variables, ...plugins].filter((marker) => !isMarker(marker))).toEqual([]);
  });
});

describe("the owner is told about a store that stays unreadable", () => {
  let store;
  let sent;
  let answer;
  let alerts;
  const kHelperStore = path.join("agents", "helper", "agent", "openclaw-agent.sqlite");
  const start = () => {
    alerts = createSecretStoreAlerts({
      getStore: () => store,
      unreadableStores: masker().unreadableStores,
      notify: async (text, opts) => {
        sent.push({ text, ...opts });
        return answer;
      },
      isArchiveWaiting: () => true,
      resolveSetupUrl: () => "https://box.example.com/",
    });
  };
  // A new process: nothing in memory, the same bridge.db.
  const restart = () => {
    store.close();
    store = openBridgeStore({ dbPath: path.join(rootDir, "bridge.db") });
    resetOpenclawSecretsForTests();
    start();
  };
  const pass = async (minutes) => {
    for (let i = 0; i < minutes; i += 1) {
      clock += 60_000;
      await alerts._internal.tick();
    }
  };
  const breakHelper = () => fs.writeFileSync(files.helper, "x".repeat(8192));
  beforeEach(() => {
    sent = [];
    answer = { ok: true };
    store = openBridgeStore({ dbPath: path.join(rootDir, "bridge.db") });
    start();
  });
  afterEach(() => store.close());

  it("once after ten minutes, with the agent, the file and the fix, and once on recovery, across restarts", async () => {
    const copy = fs.readFileSync(files.helper);
    await pass(1);
    breakHelper();
    await pass(10);
    expect(sent).toEqual([]);
    await pass(1);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ eventType: "relay", id: expect.stringMatching(/^relay-secret-stores-[0-9a-f]{16}$/) });
    expect(sent[0].verbose).toBeUndefined();
    expect(sent[0].text.split("\n").slice(0, 2)).toEqual(["🐺 *AlphaClaw Watchdog*", "🔴 AlphaClaw can't read one of OpenClaw's secret stores - [View logs](https://box.example.com/#/watchdog)"]);
    expect(sent[0].text).toContain("agent `helper` (`" + kHelperStore + "`): Check its owner and permissions. If it is damaged, stop OpenClaw and restore it from a backup. If the agent is no longer needed, revoke its keys first, then move the file away.");
    expect(sent[0].text).toContain("No relay conversation is saved to the brain until this is fixed.");
    for (const value of Object.values(kValues)) expect(sent[0].text).not.toContain(value);
    await pass(60);
    restart();
    await pass(60);
    expect(sent).toHaveLength(1);
    store.close();
    fs.writeFileSync(files.helper, copy);
    store = openBridgeStore({ dbPath: path.join(rootDir, "bridge.db") });
    restart();
    await pass(5);
    expect(sent).toHaveLength(2);
    expect(sent[1]).toMatchObject({ id: sent[0].id + "-ok", verbose: true });
    expect(sent[1].text).toContain("🟢 AlphaClaw can read OpenClaw's secret stores again");
    breakHelper();
    await pass(12);
    expect(sent).toHaveLength(3);
    expect(sent[2].id).not.toBe(sent[0].id);
  });

  it("with a fix for openclaw.json and for an agent's models.json", async () => {
    fs.writeFileSync(path.join(openclawDir, "openclaw.json"), "{ // a comment\n}");
    fs.writeFileSync(path.join(path.dirname(files.helper), "models.json"), "{ cut off");
    await pass(12);
    expect(sent).toHaveLength(1);
    expect(sent[0].text).toContain("OpenClaw's settings (`openclaw.json`): Check its owner and permissions. If it was edited by hand, make it plain JSON again, without comments.");
    expect(sent[0].text).toContain("agent `helper` (`" + path.join("agents", "helper", "agent", "models.json") + "`): Check its owner and permissions. If it is damaged, move it away; OpenClaw writes it again.");
  });

  it("not for a store that recovers sooner", async () => {
    const copy = fs.readFileSync(files.helper);
    breakHelper();
    await pass(9);
    fs.writeFileSync(files.helper, copy);
    await pass(30);
    expect(sent).toEqual([]);
  });

  it("in one message for stores that break together, and in another for one that breaks later", async () => {
    breakHelper();
    fs.writeFileSync(files.client, "x".repeat(8192));
    await pass(12);
    expect(sent).toHaveLength(1);
    expect(sent[0].text).toContain("can't read 2 of OpenClaw's secret stores");
    expect(sent[0].text).toContain("this box's device keys");
    write(files.state, (db) => db.exec("DROP TABLE mcp_oauth_stores"));
    await pass(12);
    expect(sent).toHaveLength(2);
    expect(sent[1].text).toContain("OpenClaw's main database (`" + path.join("state", "openclaw.sqlite") + "`): Its layout is not one this AlphaClaw version knows. Run `openclaw doctor --fix`.");
    expect(sent[1].text).not.toContain("helper");
  });

  it("again under the same id when the notice could not be queued, a restart in between included", async () => {
    answer = { ok: false };
    breakHelper();
    await pass(12);
    restart();
    answer = { ok: true };
    await pass(3);
    expect(new Set(sent.map((notice) => notice.id)).size).toBe(1);
    const count = sent.length;
    await pass(30);
    expect(sent).toHaveLength(count);
  });
});
