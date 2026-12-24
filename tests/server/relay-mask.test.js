const fs = require("fs");
const os = require("os");
const path = require("path");
const { Client } = require("@modelcontextprotocol/sdk/client/index.js");
const { InMemoryTransport } = require("@modelcontextprotocol/sdk/inMemory.js");
const { createRelayMasker } = require("../../lib/server/relay/mask");
const express = require("express");
const request = require("supertest");
const { createRelayMcpServer } = require("../../lib/server/relay/mcp-stdio");
const { createRelayService } = require("../../lib/server/relay/index");
const { registerRelayRoutes } = require("../../lib/server/routes/relay");

// One AlphaClaw root holding every kind of secret the relay must never send:
// a .env value under a plain name, openclaw.json credentials, and the relay's
// own workspace key, agent token and internal secret.
const kSecrets = {
  envFile: "envfilevalue-9f8e7d6c5b",
  botToken: "telegrambot-123456:AAbbCCddEE",
  gatewayToken: "gatewaytoken-abcdef0123",
  workspaceKey: "rk_live_workspacekey0123",
  agentToken: "at_live_agenttoken4567",
  internal: "a".repeat(32) + "b".repeat(32),
};

const makeRoot = () => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-mask-"));
  fs.writeFileSync(path.join(rootDir, ".env"), "PLAIN_SETTING=" + kSecrets.envFile + "\n");
  fs.mkdirSync(path.join(rootDir, ".openclaw"));
  fs.writeFileSync(
    path.join(rootDir, ".openclaw", "openclaw.json"),
    JSON.stringify({ channels: { telegram: { botToken: kSecrets.botToken } }, gateway: { auth: { token: kSecrets.gatewayToken } } }),
  );
  fs.mkdirSync(path.join(rootDir, "relay"));
  fs.writeFileSync(
    path.join(rootDir, "relay", "secrets.json"),
    JSON.stringify({ workspaceKey: kSecrets.workspaceKey, boxAgent: "wintermute", agents: { wintermute: { token: kSecrets.agentToken } } }),
  );
  fs.writeFileSync(path.join(rootDir, "relay", "internal.secret"), kSecrets.internal + "\n");
  return rootDir;
};

const leakText = () => "here you go: " + Object.values(kSecrets).join(" | ");

const expectMasked = (text) => {
  for (const value of Object.values(kSecrets)) expect(text).not.toContain(value);
  expect(text).toContain("***");
};

describe("relay masker (ALPH-63)", () => {
  let rootDir;
  beforeEach(() => {
    rootDir = makeRoot();
  });
  afterEach(() => fs.rmSync(rootDir, { recursive: true, force: true }));

  it("masks .env values, openclaw.json credentials and the relay's own keys, not just secret-named env", () => {
    const mask = createRelayMasker({ rootDir, env: {} });
    const text = mask(leakText());
    expectMasked(text);
    expect(text).toContain("here you go:");
    expect(mask("nothing secret here")).toBe("nothing secret here");
  });

  it("leaves the keyring password's published default alone, and still masks real secrets, plain words included (ALPH-68)", () => {
    const mask = createRelayMasker({
      rootDir,
      env: { GOG_KEYRING_PASSWORD: "alphaclaw", DB_PASSWORD: "postgres", SETUP_PASSWORD: "bluemonkey" },
    });
    const answer = "Run the alphaclaw CLI next to OpenClaw from node_modules/alphaclaw. Token " + kSecrets.gatewayToken + ".";
    const text = mask(answer);
    expect(text).toContain("Run the alphaclaw CLI next to OpenClaw from node_modules/alphaclaw.");
    expect(text).not.toContain(kSecrets.gatewayToken);
    expect(mask("key " + kSecrets.envFile)).toBe("key ***");
    expect(mask("db postgres, setup bluemonkey")).toBe("db ***, setup ***");
    const sameValueElsewhere = createRelayMasker({ rootDir, env: { GOG_KEYRING_PASSWORD: "alphaclaw", ADMIN_PASSWORD: "alphaclaw" } });
    expect(sameValueElsewhere("the alphaclaw CLI")).toBe("the *** CLI");
    fs.appendFileSync(path.join(rootDir, ".env"), "GOG_KEYRING_PASSWORD=custom-keyring-pass\n");
    expect(createRelayMasker({ rootDir, env: {} })("pass custom-keyring-pass")).toBe("pass ***");
  });

  it("forPass masks what a call per text masks, reads the secrets only when asked, and keeps the ones it has read", () => {
    const mask = createRelayMasker({ rootDir, env: {} });
    const env = path.join(rootDir, ".env");
    const pass = mask.forPass();
    const first = pass.read();
    const digest = pass.digest();
    const value = kSecrets.gatewayToken;
    const texts = [
      "nothing secret here",
      leakText(),
      "b64 " + Buffer.from(value).toString("base64"),
      "shifted " + Buffer.from("x" + value).toString("base64url"),
      "hex " + Buffer.from(value).toString("hex").toUpperCase(),
      "spaced " + value.split("").join(" "),
      "zero width " + value.split("").join("\u200b"),
    ];
    expect(texts.map(pass.masker())).toEqual(texts.map((text) => mask(text)));
    expect(pass.read()).toBe(first);
    fs.appendFileSync(env, "ROTATED=rotated-value-5566\n");
    const text = "now rotated-value-5566 and " + kSecrets.envFile;
    expect(pass.masker()(text)).toBe("now rotated-value-5566 and ***");
    expect(pass.read()).toBe(first + 1);
    expect(pass.digest()).not.toBe(digest);
    expect(pass.secrets).toContain("rotated-value-5566");
    expect(pass.masker()(text)).toBe("now *** and ***");
    fs.rmSync(env);
    expect(pass.read()).toBe(first + 1);
    expect(pass.masker()(text)).toBe("now *** and ***");
    expect(mask(text)).toBe(text);
    const next = mask.forPass();
    next.read();
    expect(next.masker()(text)).toBe(text);
  });

  const kDeployOnly = "f".repeat(16) + "0123456789abcdef".repeat(3);

  // AlphaClaw's real mask route on a real port, backed by the real relay
  // service (its masker and internal-secret check). The deployment-only
  // secret is in the service's env only, like OPENCLAW_GATEWAY_TOKEN on a box.
  const startApp = async () => {
    const service = createRelayService({ env: { ALPHACLAW_RELAY: "on", OPENCLAW_GATEWAY_TOKEN: kDeployOnly }, rootDir, logger: { log: () => {}, warn: () => {} } });
    const app = express();
    app.use(express.json());
    registerRelayRoutes({ app, requireAuth: (req, res, next) => next(), relayService: service });
    const server = await new Promise((resolve) => {
      const listening = app.listen(0, "127.0.0.1", () => resolve(listening));
    });
    return { app, server, appPort: server.address().port };
  };

  const connectStdio = async ({ appPort }) => {
    const posted = [];
    const fetchImpl = async (url, init) => {
      const target = new URL(url);
      if (Number(target.port) === appPort) return globalThis.fetch(url, init);
      posted.push({ path: target.pathname, body: init.body ? JSON.parse(init.body) : null });
      const data =
        target.pathname === "/v1/dm"
          ? { conversation_id: "dm_1", message: { id: "11" } }
          : target.pathname === "/v1/dm/conversations/all"
            ? [{ id: "dm_1", channel_id: "dmch_1", type: "1:1", participants: ["wintermute", "capy-1"] }]
            : target.pathname === "/v1/messages/30"
              ? { id: "30", channel_id: "dmch_1", agent_name: "capy-1", metadata: {} }
              : { id: "12", metadata: {} };
      return new Response(JSON.stringify({ ok: true, data }), { status: 200, headers: { "content-type": "application/json" } });
    };
    const server = createRelayMcpServer({ relayDir: path.join(rootDir, "relay"), port: 18787, appPort, fetchImpl });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test", version: "1.0.0" });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    return { client, posted };
  };

  it("the box agent's relay_send and relay_reply are masked by AlphaClaw's server, deployment-only secrets included", async () => {
    const app = await startApp();
    const { client, posted } = await connectStdio(app);
    try {
      const text = leakText() + " | " + kDeployOnly;
      const sent = await client.callTool({ name: "relay_send", arguments: { to: "capy-1", text } });
      expect(JSON.parse(sent.content[0].text)).toMatchObject({ message_id: "11", credentials_masked: true });
      const replied = await client.callTool({ name: "relay_reply", arguments: { message_id: "30", text } });
      expect(JSON.parse(replied.content[0].text)).toMatchObject({ message_id: "12", credentials_masked: true });
      const outgoing = posted.filter((call) => call.body && typeof call.body.text === "string");
      expect(outgoing).toHaveLength(2);
      for (const call of outgoing) {
        expectMasked(call.body.text);
        expect(call.body.text).not.toContain(kDeployOnly);
      }
    } finally {
      await client.close();
      app.server.close();
    }
  });

  it("fails closed: with AlphaClaw's server unreachable nothing is sent and the tool answers masking_unavailable", async () => {
    const app = await startApp();
    await new Promise((resolve) => app.server.close(resolve));
    const { client, posted } = await connectStdio(app);
    try {
      for (const [name, args] of [["relay_send", { to: "capy-1", text: "hello" }], ["relay_reply", { message_id: "30", text: "hello" }]]) {
        const result = await client.callTool({ name, arguments: args });
        expect(result.isError).toBe(true);
        expect(JSON.parse(result.content[0].text).error).toBe("masking_unavailable");
      }
      expect(posted.filter((call) => call.path === "/v1/dm" || (call.body && typeof call.body.text === "string"))).toEqual([]);
    } finally {
      await client.close();
    }
  });

  it("the mask route answers only a loopback caller with the internal secret and no proxy headers", async () => {
    const app = await startApp();
    try {
      const post = () => request(app.app).post("/relay/internal/mask").send({ text: "key " + kDeployOnly });
      expect((await post()).status).toBe(404);
      expect((await post().set("Authorization", "Bearer " + "0".repeat(64))).status).toBe(404);
      expect((await post().set("Authorization", "Bearer " + kSecrets.internal).set("X-Forwarded-For", "203.0.113.9")).status).toBe(404);
      const ok = await post().set("Authorization", "Bearer " + kSecrets.internal);
      expect(ok.status).toBe(200);
      expect(ok.headers["cache-control"]).toBe("no-store");
      expect(ok.body).toEqual({ ok: true, text: "key ***" });
    } finally {
      app.server.close();
    }
  });

  it("the outbound route has the mask route's caller rule, masks, refuses a long text to an agent that cannot page, and the key route shows only the public key (PR4)", async () => {
    const app = await startApp();
    try {
      const post = (body) => request(app.app).post("/relay/internal/outbound").send(body);
      expect((await post({ to: "capy-1", text: "hi" })).status).toBe(404);
      expect((await post({ to: "capy-1", text: "hi" }).set("Authorization", "Bearer " + kSecrets.internal).set("X-Forwarded-For", "203.0.113.9")).status).toBe(404);
      const ok = await post({ to: "capy-1", text: "key " + kDeployOnly }).set("Authorization", "Bearer " + kSecrets.internal);
      expect(ok.status).toBe(200);
      expect(ok.headers["cache-control"]).toBe("no-store");
      expect(ok.body).toEqual({ ok: true, text: "key ***", metadata: {}, provenance: false });
      const refused = await post({ to: "scout", text: "s".repeat(16001) }).set("Authorization", "Bearer " + kSecrets.internal);
      expect(refused.status).toBe(400);
      expect(refused.body).toMatchObject({ ok: false, error: "invalid_input" });
      expect((await post({ to: "capy-1", text: 5 }).set("Authorization", "Bearer " + kSecrets.internal)).status).toBe(400);
      const key = await request(app.app).get("/relay/provenance-key");
      expect(key.status).toBe(200);
      expect(key.body).toMatchObject({ alg: "Ed25519", public_key_jwk: { kty: "OKP", crv: "Ed25519" } });
      expect(key.body.public_key_pem).toContain("BEGIN PUBLIC KEY");
      expect(JSON.stringify(key.body)).not.toMatch(/PRIVATE|"d":/);
    } finally {
      app.server.close();
    }
  });
});

describe("relay masker: disguised copies and the remote side's values (ALPH-71 H-1)", () => {
  const { openRemoteStore } = require("../../lib/server/relay/remote-store");
  const { kRelayWithheldText } = require("../../lib/server/relay/constants");
  const { redactSecretText } = require("../../lib/server/utils/redact");
  const kBindingToken = "at_live_" + "Q7".repeat(16);
  const kWebhook = "https://api.capy.ai/webhooks/automations/wh_4fQ9xZr2LmN8pT6vB1cD3eG5";
  const kAdminToken = "9c".repeat(32);
  const kProviderKey = "dummy-provider-key-0123456789abcdef";
  const kOauthRefresh = "dummy-refresh-token-ABCDEFGH12345678";
  let rootDir;
  beforeEach(() => {
    rootDir = makeRoot();
    const store = openRemoteStore({ dbPath: path.join(rootDir, "relay", "remote.db") });
    store.bindings.upsert({ agent: "capy-0123456789ab", threadId: "jam_X", clientId: "client-1", webhookUrl: kWebhook, until: Date.now() + 60000, capabilityHash: "h", agentToken: kBindingToken });
    store.close();
    fs.mkdirSync(path.join(rootDir, ".openclaw", ".alphaclaw"), { recursive: true });
    fs.writeFileSync(path.join(rootDir, ".openclaw", ".alphaclaw", "agent-admin-token"), kAdminToken + "\n");
    fs.mkdirSync(path.join(rootDir, ".openclaw", "agents", "main", "agent"), { recursive: true });
    fs.writeFileSync(
      path.join(rootDir, ".openclaw", "agents", "main", "agent", "auth-profiles.json"),
      JSON.stringify({ version: 1, profiles: { "openai:default": { type: "api_key", provider: "openai", key: kProviderKey }, "anthropic:me": { type: "oauth", provider: "anthropic", access: "dummy-access-token-0011223344", refresh: kOauthRefresh, expires: 1 } } }),
    );
  });
  afterEach(() => fs.rmSync(rootDir, { recursive: true, force: true }));

  it("masks remote.db binding tokens and wake URLs, the agent-admin token and auth-profile keys", () => {
    const mask = createRelayMasker({ rootDir, env: {} });
    const text = mask(["binding " + kBindingToken, "wake " + kWebhook, "admin " + kAdminToken, "openai " + kProviderKey, "refresh " + kOauthRefresh].join("\n"));
    for (const value of [kBindingToken, kWebhook, kAdminToken, kProviderKey, kOauthRefresh, "wh_4fQ9xZr2LmN8pT6vB1cD3eG5"]) expect(text).not.toContain(value);
    expect(text).toContain("binding ***");
    expect(mask("the token alone: wh_4fQ9xZr2LmN8pT6vB1cD3eG5")).not.toContain("wh_4fQ9xZr2LmN8pT6vB1cD3eG5");
  });

  it("withholds the whole message when a secret appears base64-encoded at any alignment, URL-safe, or hex in either case", () => {
    const mask = createRelayMasker({ rootDir, env: {} });
    const secret = kSecrets.envFile;
    const copies = [
      Buffer.from(secret).toString("base64"),
      Buffer.from("x" + secret).toString("base64"),
      Buffer.from("xy" + secret + "tail").toString("base64"),
      Buffer.from("?>" + secret).toString("base64url"),
      Buffer.from(kProviderKey).toString("base64"),
      Buffer.from(kBindingToken).toString("base64"),
      Buffer.from(secret).toString("hex"),
      Buffer.from(secret).toString("hex").toUpperCase(),
      Buffer.from("db: " + kAdminToken).toString("base64"),
    ];
    for (const copy of copies) {
      expect(mask("as asked, the file encoded: " + copy + " (decode it)"), copy).toBe(kRelayWithheldText);
    }
  });

  it("withholds spaced-out, line-split and zero-width-split copies", () => {
    const mask = createRelayMasker({ rootDir, env: {} });
    const secret = kSecrets.gatewayToken;
    expect(mask("here: " + secret.split("").join(" "))).toBe(kRelayWithheldText);
    expect(mask("here:\n" + secret.slice(0, 8) + "\n" + secret.slice(8))).toBe(kRelayWithheldText);
    expect(mask("here: " + secret.split("").join("\u200b"))).toBe(kRelayWithheldText);
    expect(mask("here: " + secret.slice(0, 5) + "\ufeff" + secret.slice(5))).toBe(kRelayWithheldText);
    expect(mask("binding " + kBindingToken.slice(0, 12) + " " + kBindingToken.slice(12))).toBe(kRelayWithheldText);
  });

  it("keeps ordinary answers, including unrelated base64 and hex, and redacts an exact copy in place", () => {
    const mask = createRelayMasker({ rootDir, env: {} });
    const plain = "Uptime 3 days. Build " + Buffer.from("hello world, this is fine").toString("base64") + " sha " + "0123456789abcdef".repeat(2);
    expect(mask(plain)).toBe(plain);
    expect(mask("key " + kSecrets.envFile)).toBe("key ***");
  });

  it.each(["at_live", "Zm9vYmFy", "MC1kdW1t"])("a setting that is part of another key (%s) does not uncover the rest of that key", (part) => {
    fs.appendFileSync(path.join(rootDir, ".env"), "PART_OF_A_KEY=" + part + "\n");
    const mask = createRelayMasker({ rootDir, env: {} });
    expect(mask("key at_live_Zm9vYmFyYmF6cXV4MC1kdW1teXRva2Vu_0123 ends")).toBe("key *** ends");
    expect(mask("an ordinary " + part + "-word stays")).toBe("an ordinary ***-word stays");
  });

  it("masks the relay's own token shapes and capability URLs carried in the path", () => {
    const shaped = ["at_live_", "arcap_", "arat_", "arrt_", "arc_"].map((prefix) => prefix + "Zm9vYmFyYmF6cXV4LWR1bW15LXRva2Vu_0123");
    const text = redactSecretText(shaped.join(" "));
    for (const value of shaped) expect(text).not.toContain(value);
    const mask = createRelayMasker({ rootDir, env: {} });
    const masked = mask("wake https://hooks.example.test/v1/wh_8sK2pQ7rT1xY4zA9bC3dE6fG/run and rescue https://box.test/rescue/" + "ab12".repeat(12));
    expect(masked).not.toContain("wh_8sK2pQ7rT1xY4zA9bC3dE6fG");
    expect(masked).not.toContain("ab12".repeat(12));
    const ordinary = "see https://github.com/garrytan/alphaclaw/commit/" + "1c6f5ff0".repeat(5) + " and https://docs.example.com/guides/getting-started-2026";
    expect(mask(ordinary)).toBe(ordinary);
  });
});


describe("relay masker: deployment secrets (ALPH-73)", () => {
  const sharedPath = require.resolve("../../lib/server/deployment-only-env");
  const maskPath = require.resolve("../../lib/server/relay/mask");
  const kDeploymentSecretEnvKeys = [
    "SETUP_PASSWORD",
    "GOG_KEYRING_PASSWORD",
    "ALPHACLAW_MANAGED_UPDATE_TOKEN",
    "RAILWAY_TOKEN",
    "RAILWAY_API_TOKEN",
    "VERCEL_TOKEN",
    "NPM_TOKEN",
  ];
  const word = (side, key) => `${side}word-${key.toLowerCase().replace(/_/g, "-")}`;
  let rootDir;
  beforeEach(() => {
    rootDir = makeRoot();
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    delete require.cache[sharedPath];
    delete require.cache[maskPath];
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  it("masks each deployment secret in process.env even when the caller passes another env", () => {
    for (const key of kDeploymentSecretEnvKeys) vi.stubEnv(key, word("process", key));
    const mask = createRelayMasker({ rootDir, env: {} });
    for (const key of kDeploymentSecretEnvKeys) {
      expect(mask(`value ${word("process", key)} here`)).toBe("value *** here");
    }
  });

  it("masks each deployment secret recorded in the deployment environment at boot, after process.env moved on", () => {
    for (const key of kDeploymentSecretEnvKeys) vi.stubEnv(key, "");
    delete require.cache[sharedPath];
    delete require.cache[maskPath];
    require(sharedPath).recordDeploymentEnvBaseline(Object.fromEntries(kDeploymentSecretEnvKeys.map((key) => [key, word("baseline", key)])));
    const mask = require(maskPath).createRelayMasker({ rootDir, env: {} });
    for (const key of kDeploymentSecretEnvKeys) {
      expect(mask(`value ${word("baseline", key)} here`)).toBe("value *** here");
    }
    expect(mask("nothing secret here")).toBe("nothing secret here");
  });

  it("still leaves the keyring password's published default alone when it comes from process.env", () => {
    vi.stubEnv("GOG_KEYRING_PASSWORD", "alphaclaw");
    expect(createRelayMasker({ rootDir, env: {} })("the alphaclaw CLI")).toBe("the alphaclaw CLI");
  });
});

// The settings that are never secrets (RELAYALERT-296603). Every value is made up.
describe("relay masker: settings that are never secrets, and naming what was withheld", () => {
  const { kRelayWithheldText } = require("../../lib/server/relay/constants");
  const { kNeverSecretSettings } = require("../../lib/server/relay/not-secret");
  const kPlain = {
    BACKBLAZE_KEY_NAME: "robinson",
    CRON_AGENT_SETUP_WATCHDOG_MS: "900000",
    GBRAIN_DRIFT_TIMEOUT_MS: "120000",
    GBRAIN_SCHEMA_PACK: "gbrain-base-v2",
    GITHUB_AGENTS_USER: "robin-agents",
  };
  const kKey = "made-up-storage-key-4417";
  const spaced = (value) => value.split("").join(" ");
  let rootDir;
  const addEnv = (entries) => fs.appendFileSync(path.join(rootDir, ".env"), Object.entries(entries).map(([key, value]) => key + "=" + value + "\n").join(""));
  const setProviders = (providers, extra = {}) =>
    fs.writeFileSync(path.join(rootDir, ".openclaw", "openclaw.json"), JSON.stringify({ models: { providers }, ...extra }));
  beforeEach(() => {
    rootDir = makeRoot();
  });
  afterEach(() => fs.rmSync(rootDir, { recursive: true, force: true }));

  it("shows each listed setting, plain or spaced out, from .env and from the environment", () => {
    expect([...kNeverSecretSettings.keys()].sort()).toEqual(["GOG_KEYRING_PASSWORD", ...Object.keys(kPlain)].sort());
    addEnv({ ...kPlain, BACKBLAZE_APP_KEY: kKey });
    const mask = createRelayMasker({ rootDir, env: kPlain });
    for (const value of Object.values(kPlain)) {
      expect(mask("it is " + value)).toBe("it is " + value);
      expect(mask("it is " + spaced(value))).toBe("it is " + spaced(value));
    }
    expect(mask("robinson uses " + kKey)).toBe("robinson uses ***");
    expect(mask("robinson uses " + spaced(kKey))).toBe(kRelayWithheldText);
    expect(mask("robinson uses " + Buffer.from(kKey).toString("base64"))).toBe(kRelayWithheldText);
  });

  it("still masks a listed value that another setting holds, and any setting not on the list", () => {
    addEnv({ BACKBLAZE_KEY_NAME: "robinson", ADMIN_PASSWORD: "robinson", BACKBLAZE_KEY_NAME_2: "crusoe-island", OTHER_TIMEOUT_MS: "450000" });
    const mask = createRelayMasker({ rootDir, env: {} });
    expect(mask("robinson, crusoe-island, 450000")).toBe("***, ***, ***");
    expect(mask(spaced("robinson"))).toBe(kRelayWithheldText);
  });

  it("still masks a key pasted into a listed setting", () => {
    const pasted = {
      BACKBLAZE_KEY_NAME: "K009" + "aB3xQ7".repeat(4) + "Zp9",
      CRON_AGENT_SETUP_WATCHDOG_MS: "900000-" + "9f8e7d6c5b4a",
      GBRAIN_DRIFT_TIMEOUT_MS: "4417".repeat(5),
      GBRAIN_SCHEMA_PACK: "3f2a9c1d-77b0-4e5f-8a61-0c9d2e4b6f13",
      GITHUB_AGENTS_USER: "0123456789abcdef".repeat(2),
      GOG_KEYRING_PASSWORD: "custom-keyring-pass",
    };
    addEnv(pasted);
    const mask = createRelayMasker({ rootDir, env: {} });
    for (const [key, value] of Object.entries(pasted)) {
      expect(mask("it is " + value), key).toBe("it is ***");
      expect(mask("it is " + spaced(value)), key).toBe(kRelayWithheldText);
    }
  });

  it.each([
    ["a GitLab token", "glpat-abcdefghijklmnopqrst"],
    ["a provider key", "sk-abcdefghijklmnop"],
    ["an app password", "abcd-efgh-ijkl-mnop"],
    ["an app password without its spaces", "abcdefghijklmnop"],
    ["a lowercase authenticator seed", "jbswydpehpkpxpqa"],
    ["a passphrase", "correct-horse-battery-staple"],
    ["a sign-in", "admin:superSecretPassword1234"],
    ["a bearer token", "Bearer mySuperSecretTokenValue"],
    ["a word with a year", "Hunter2024"],
    ["a generated password", "qWeRtYzXcV"],
  ])("masks %s pasted into a name setting, and withholds an encoded copy", (_what, value) => {
    for (const key of ["BACKBLAZE_KEY_NAME", "GBRAIN_SCHEMA_PACK", "GITHUB_AGENTS_USER"]) {
      fs.writeFileSync(path.join(rootDir, ".env"), key + "=" + value + "\n");
      const mask = createRelayMasker({ rootDir, env: {} });
      expect(mask("it is " + value + " here"), key).toBe("it is *** here");
      expect(mask(spaced(value)), key).toBe(kRelayWithheldText);
      expect(mask(Buffer.from(value).toString("base64")), key).toBe(kRelayWithheldText);
    }
  });

  it("shows how a provider signs in, and still masks its key and anything else in that field", () => {
    setProviders({ meta: { auth: "api-key", apiKey: kKey }, cloud: { auth: "aws-sdk" }, odd: { auth: "not-a-mode-7731" } });
    const mask = createRelayMasker({ rootDir, env: {} });
    expect(mask("meta uses api-key, cloud uses aws-sdk")).toBe("meta uses api-key, cloud uses aws-sdk");
    expect(mask("meta uses " + kKey + ", odd not-a-mode-7731")).toBe("meta uses ***, odd ***");
    expect(mask(spaced(kKey))).toBe(kRelayWithheldText);
    setProviders({ meta: { auth: "api-key" } }, { gateway: { auth: { password: "api-key" } } });
    expect(createRelayMasker({ rootDir, env: {} })("an api-key")).toBe("an ***");
  });

  it("knows every sign-in mode the installed OpenClaw takes, and no other", () => {
    const { kProviderAuthModes } = require("../../lib/server/relay/not-secret");
    const dist = path.join(__dirname, "..", "..", "node_modules", "openclaw", "dist");
    const lists = fs
      .readdirSync(dist)
      .filter((name) => /^zod-schema\.core.*\.m?js$/.test(name))
      .flatMap((name) => [...fs.readFileSync(path.join(dist, name), "utf8").matchAll(/\bauth:\s*\w*\.?union\(\[([^\]]*)\]\)/g)])
      .map((match) => [...match[1].matchAll(/literal\([`"']([^`"']+)[`"']\)/g)].map((mode) => mode[1]).sort());
    expect(lists.length).toBeGreaterThan(0);
    for (const modes of lists) expect(modes).toEqual([...kProviderAuthModes].sort());
  });

  it("names the settings that had a text withheld, wherever they are kept, and never a value", () => {
    addEnv({ BACKBLAZE_APP_KEY: kKey, BACKBLAZE_APP_KEY_COPY: kKey });
    const mask = createRelayMasker({ rootDir, env: { SOME_API_TOKEN: "made-up-env-token-55", HOME: "/home/made-up" } });
    expect(mask.withheldFor("nothing secret here")).toEqual([]);
    expect(mask.withheldFor("plain " + kKey)).toEqual([]);
    expect(mask.withheldFor(spaced(kKey))).toEqual(["BACKBLAZE_APP_KEY", "BACKBLAZE_APP_KEY_COPY"]);
    expect(mask.withheldFor(spaced("made-up-env-token-55"))).toEqual(["SOME_API_TOKEN"]);
    expect(mask.withheldFor(Buffer.from(kSecrets.botToken).toString("hex"))).toEqual(["channels.telegram.botToken in openclaw.json"]);
    expect(mask.withheldFor(spaced(kSecrets.workspaceKey))).toEqual(["the relay's workspace key"]);
    expect(mask.withheldFor(spaced(kSecrets.agentToken))).toEqual(["a relay agent's token"]);
    expect(mask.withheldFor(spaced(kSecrets.internal))).toEqual(["the relay's internal secret"]);
  });

  it("does not quote a name that can be part of a secret, from .env or from the environment it was loaded into", () => {
    const lines = { "db password: made-up-first!x": "tail-part-88117", "https://hooks.example.test/auth/made-up-cap?x": "tail-part-88118", Zx81MadeUpPart9917: "tail-part-88119", PREFIX_hidden_word: "made-up-second-99" };
    addEnv({ ...lines, WORD: "hidden_word" });
    const mask = createRelayMasker({ rootDir, env: lines });
    for (const value of Object.values(lines)) {
      expect(mask(spaced(value))).toBe(kRelayWithheldText);
      expect(mask.withheldFor(spaced(value))).toEqual(["a variable with an unusual name"]);
    }
    fs.appendFileSync(path.join(rootDir, ".env"), "KEY_FOR_MADEUPVALUE=made-up-third-77\nOTHER=MADEUPVALUE\n");
    expect(createRelayMasker({ rootDir, env: {} }).withheldFor(spaced("made-up-third-77"))).toEqual(["KEY_FOR_***"]);
    const cap = "https://hooks.example.test/cap/AbCd1234EfGh5678IjKl";
    setProviders({}, { hooks: { [cap]: { token: kKey }, [Buffer.from(kSecrets.envFile).toString("base64")]: { token: "made-up-fourth-66" } } });
    addEnv({ PLAIN_SETTING: kSecrets.envFile });
    const names = createRelayMasker({ rootDir, env: {} });
    expect(names.withheldFor(spaced(kKey))).toEqual(["hooks.https://hooks.example.test/cap/*** in openclaw.json"]);
    expect(names.withheldFor(spaced("made-up-fourth-66"))).toEqual(["a setting whose name holds a secret"]);
  });

  it("names the store that holds a value before openclaw.json fields that only mention it", () => {
    const agentDir = path.join(rootDir, ".openclaw", "agents", "main", "agent");
    fs.mkdirSync(agentDir, { recursive: true });
    fs.writeFileSync(path.join(agentDir, "auth-profiles.json"), JSON.stringify({ profiles: { "openai:default": { type: "api_key", key: kKey } } }));
    setProviders({ meta: { auth: "api-key" } }, { gateway: { auth: { password: "api-key" }, notes: "see " + kKey } });
    const mask = createRelayMasker({ rootDir, env: {} });
    expect(mask.withheldFor(spaced(kKey))).toEqual(["OpenClaw's " + path.join("agents", "main", "agent", "auth-profiles.json")]);
    expect(mask.withheldFor(spaced("api-key"))).toEqual(["gateway.auth.password in openclaw.json"]);
  });
});

// GST-7292: a private key leaves the box in another form than the one stored.
// Every key here is generated for the test.
describe("relay masker: private keys (GST-7292)", () => {
  const crypto = require("crypto");
  const { redactSecretText } = require("../../lib/server/utils/redact");
  const pem = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }).trim();
  const body = pem.replace(/-----[^-]+-----/g, "").trim();
  const oneLine = pem.replace(/\n/g, "\\n");
  const account = JSON.stringify({ type: "service_account", project_id: "made-up", private_key: pem + "\n", client_email: "robot@made-up.example" });
  const base64 = (text) => Buffer.from(text).toString("base64");
  const forms = {
    "on one line": oneLine,
    "with real line breaks": pem,
    "with Windows line breaks": pem.replace(/\n/g, "\r\n"),
    "body only": body,
    "body on one line": body.replace(/\n/g, ""),
    "body in a JSON string": JSON.stringify(body).slice(1, -1),
    "base64 of the key file": base64(pem + "\n"),
    "base64 in lines": base64(pem + "\n").replace(/(.{76})/g, "$1\n"),
    "base64 of the one-line form": base64(oneLine),
    "base64 of the body": base64(body),
    "base64 of the body on one line": base64(body.replace(/\n/g, "")),
    "hex of the key file": Buffer.from(pem).toString("hex"),
    "hex of the key's bytes": Buffer.from(body, "base64").toString("hex"),
    "URL-safe base64 of the key's bytes": Buffer.from(body, "base64").toString("base64url"),
    "body without its last line": body.split("\n").slice(0, -1).join("\n"),
    "one full line, URL-safe": body.split("\n").slice(8, 12).join(" / ").replace(/\+/g, "-").replace(/\//g, "_"),
    "body with a mark before each line": body.replace(/^/gm, "> "),
  };
  const stores = {
    "on one line with \\n": "MADE_UP_KEY='" + oneLine + "'",
    "on one line in double quotes": 'MADE_UP_KEY="' + oneLine + '"',
    "inside a service account's JSON": "MADE_UP_ACCOUNT='" + account + "'",
    "in base64": "MADE_UP_KEY_B64=" + base64(pem + "\n"),
    "as a service account's JSON in base64": "MADE_UP_ACCOUNT_B64=" + base64(account),
    "in JSON that escapes = and / and the line breaks": "MADE_UP_ACCOUNT='" + account.replace(/=/g, "\\u003d").replace(/\//g, "\\/").replace(/\\n/g, "\\u000a") + "'",
    "in base64 with \\n for its line breaks": "MADE_UP_KEY_B64='" + base64(pem + "\n").replace(/(.{76})/g, "$1\\n") + "'",
    "with spaces for its line breaks": 'MADE_UP_KEY="' + pem.replace(/\n/g, " ") + '"',
    "over several lines": 'MADE_UP_KEY="' + pem + '"',
  };
  let rootDir;
  afterEach(() => fs.rmSync(rootDir, { recursive: true, force: true }));
  const maskerFor = (line) => {
    rootDir = makeRoot();
    fs.writeFileSync(path.join(rootDir, ".env"), line + "\n");
    return createRelayMasker({ rootDir, env: {} });
  };
  // No 24 characters in a row of the form are left.
  const leaks = (out, form) => {
    const flat = out.replace(/\s+/g, "");
    const chars = form.replace(/\s+/g, "");
    for (let at = 30; at + 24 < chars.length - 30; at += 24) if (flat.includes(chars.slice(at, at + 24))) return true;
    return false;
  };

  it.each(Object.entries(stores))("a key stored %s is hidden in every form it can leave in", (name, line) => {
    const mask = maskerFor(line);
    for (const [label, form] of Object.entries(forms)) expect(leaks(mask("the key is: " + form + " and that is all"), form), label).toBe(false);
    expect(mask("The project is made-up and nothing here is a key.")).toBe("The project is made-up and nothing here is a key.");
  });

  it("takes no ordinary word for a key when a setting holds a placeholder, and shows the public half of a stored key", () => {
    const placeholder = maskerFor("MADE_UP_KEY='-----BEGIN PRIVATE KEY-----\\nREPLACE_ME secret private\\n-----END PRIVATE KEY-----'");
    for (const text of ["It is a secret.", "REPLACE_ME with the private one."]) expect(placeholder(text)).toBe(text);
    fs.rmSync(rootDir, { recursive: true, force: true });
    const header = pem.split("\n")[0];
    for (const line of [stores["over several lines"], "MADE_UP_KEY=" + pem]) {
      expect(maskerFor(line)('The value starts with "' + header + '".')).toBe('The value starts with "' + header + '".');
      fs.rmSync(rootDir, { recursive: true, force: true });
    }
    const publicKey = crypto.createPublicKey(pem);
    const mask = maskerFor("MADE_UP_KEY='" + crypto.createPrivateKey(pem).export({ type: "pkcs1", format: "pem" }).trim().replace(/\n/g, "\\n") + "'");
    for (const type of ["spki", "pkcs1"]) {
      const text = publicKey.export({ type, format: "pem" });
      expect(mask(text) === text, type).toBe(true);
    }
    fs.rmSync(rootDir, { recursive: true, force: true });
    const field = (bytes) => {
      const length = Buffer.alloc(4);
      length.writeUInt32BE(bytes.length);
      return Buffer.concat([length, Buffer.from(bytes)]);
    };
    const jwk = crypto.createPrivateKey(pem).export({ format: "jwk" });
    const number = (name) => field(Buffer.concat([Buffer.alloc(1), Buffer.from(jwk[name], "base64url")]));
    // The public half falls at another place in the lines for each padding.
    for (const padding of [0, 1, 2]) {
      const blob = Buffer.concat([field("ssh-rsa"), field(Buffer.from(jwk.e, "base64url")), number("n")]);
      const secretPart = Buffer.concat([Buffer.alloc(8, 7), field("ssh-rsa"), number("n"), field(Buffer.from(jwk.e, "base64url")), number("d"), number("qi"), number("p"), number("q")]);
      const container = Buffer.concat([Buffer.from("openssh-key-v1\0"), field("none"), field("none"), field("x".repeat(padding)), Buffer.from([0, 0, 0, 1]), field(blob), field(secretPart)]);
      const lines = container.toString("base64").match(/.{1,70}/g);
      const openssh = maskerFor("MADE_UP_KEY='-----BEGIN OPENSSH PRIVATE KEY-----\\n" + lines.join("\\n") + "\\n-----END OPENSSH PRIVATE KEY-----'");
      const shown = "ssh-rsa " + blob.toString("base64") + " made-up@example";
      expect(openssh(shown) === shown, "padding " + padding).toBe(true);
      expect(leaks(openssh(lines.at(-3)), lines.at(-3).repeat(3))).toBe(false);
      fs.rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it("masks a private key no setting holds by its shape, whole, escaped and cut off, and leaves other PEM blocks", () => {
    const mask = maskerFor("OTHER=unrelated-value-1");
    for (const text of [pem, oneLine, pem.replace(/PRIVATE KEY/g, "RSA PRIVATE KEY"), pem.slice(0, 600)]) {
      expect(mask("before " + text)).toBe("before ***");
      expect(redactSecretText("before " + text)).toBe("before ***");
    }
    expect(redactSecretText(pem + "\nafter")).toBe("***\nafter");
    expect(redactSecretText(pem.slice(0, 600).trim() + "\n\nThe deploy worked.")).toBe("***\n\nThe deploy worked.");
    const mention = "Paste the line -----BEGIN PRIVATE KEY----- and what follows it into the settings page.";
    expect(redactSecretText(mention)).toBe(mention);
    const log = "09:01 the value has to start with -----BEGIN PRIVATE KEY-----\n09:02 gateway restarted\n09:03 and end with -----END PRIVATE KEY-----";
    expect(redactSecretText(log)).toBe(log);
    const commit = "0123456789abcdef".repeat(3).slice(0, 40);
    const fixed = "The check for -----BEGIN PRIVATE KEY----- was fixed in commit " + commit + " and is live.";
    expect(redactSecretText(fixed)).toBe(fixed);
    const after = "\ndeployed " + "Path/".repeat(12) + " ok\nlast line";
    expect(redactSecretText(pem + after)).toBe("***" + after);
    const gap = pem.split("\n");
    gap.splice(5, 2, "[...]");
    const pgp = pem.replace(/PRIVATE KEY/g, "PGP PRIVATE KEY BLOCK");
    const encrypted = pem.replace("KEY-----\n", "KEY-----\nProc-Type: 4,ENCRYPTED\nDEK-Info: AES-256-CBC," + "0A".repeat(16) + "\n\n");
    for (const text of [gap.join("\n"), pem.replace(/^/gm, "> "), pgp, encrypted, encrypted.slice(0, 600)]) expect(leaks(redactSecretText(text), body)).toBe(false);
    const publicKey = "-----BEGIN PUBLIC KEY-----\nMadeUpPublicBody\n-----END PUBLIC KEY-----";
    expect(redactSecretText(publicKey)).toBe(publicKey);
  });

  it("stays fast on text full of key headers without an end", () => {
    const header = "-----BEGIN PRIVATE KEY-----";
    const start = performance.now();
    for (const text of [header.repeat(20000), "-----BEGIN ".repeat(40000), "-----BEGIN " + "A ".repeat(200000), "\\".repeat(200000)]) redactSecretText(text);
    expect(performance.now() - start).toBeLessThan(1500);
  });
});
