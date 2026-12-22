const crypto = require("crypto");
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");
const { DatabaseSync } = require("node:sqlite");
const { monitorEventLoopDelay } = require("perf_hooks");
const { Worker } = require("worker_threads");
const { createRelayBrainArchive } = require("../../lib/server/relay/brain-archive");
const { createRelayMasker, collectRelaySecrets } = require("../../lib/server/relay/mask");

// Render restarts a service whose /health check takes 5,000 ms. An archive
// pass shares the thread that answers it, so its longest block has to stay
// far below that on a slow, shared CI runner too.
const kMaxBlockMs = 500;
const kMinParts = 130;
const kMinBytes = 20 * 1024 * 1024;
const kMessageChars = 8 * 1024;
const kMessageCount = 4000;
// sha256 over every page v0.10.425 (54cd69a2) wrote for this conversation.
// A deliberate change to masking or page layout changes it.
const kPagesDigest = "381671e42214eac87fa02157d464e057b3a885da591c2e294ff3c2d630b5d754";
const kT0 = Date.parse("2026-01-05T00:00:00Z");

const fakeValue = (label, index) => label + "-" + String(index).padStart(4, "0") + "-" + "q7w8e9r0t1y2u3i4".repeat(2);

// A made-up AlphaClaw root with every secret store the masker reads, at the
// size a long-running box reaches.
const makeRoot = () => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-archive-responsive-"));
  const openclawDir = path.join(rootDir, ".openclaw");
  fs.mkdirSync(path.join(rootDir, "relay"), { recursive: true });
  fs.mkdirSync(path.join(openclawDir, ".alphaclaw"), { recursive: true });
  fs.writeFileSync(path.join(rootDir, ".env"), Array.from({ length: 100 }, (_, i) => "SETTING_" + i + "=" + fakeValue("env", i)).join("\n") + "\n");
  fs.writeFileSync(
    path.join(openclawDir, "openclaw.json"),
    JSON.stringify({
      gateway: { auth: { token: fakeValue("gateway", 1) } },
      agents: { entries: Object.fromEntries(Array.from({ length: 12 }, (_, i) => ["agent-" + i, { workspace: "/data/agent-" + i, note: "n".repeat(2000) }])) },
      channels: { telegram: { accounts: Object.fromEntries(Array.from({ length: 12 }, (_, i) => ["bot-" + i, { botToken: fakeValue("bot", i) }])) } },
    }),
  );
  fs.writeFileSync(path.join(openclawDir, ".alphaclaw", "agent-admin-token"), fakeValue("admin", 1));
  for (let i = 0; i < 12; i += 1) {
    const dir = path.join(openclawDir, "agents", "agent-" + i, "agent");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, "auth-profiles.json"),
      JSON.stringify({ profiles: { default: { type: "oauth", access: fakeValue("access" + i, i), refresh: fakeValue("refresh" + i, i) } } }),
    );
  }
  fs.writeFileSync(
    path.join(rootDir, "relay", "secrets.json"),
    JSON.stringify({ workspaceKey: fakeValue("workspace", 1), agents: { "box-agent": { token: fakeValue("boxtoken", 1) } } }),
  );
  fs.writeFileSync(path.join(rootDir, "relay", "internal.secret"), fakeValue("internal", 1) + "\n");
  const db = new DatabaseSync(path.join(rootDir, "relay", "remote.db"));
  db.exec("CREATE TABLE relay_bindings (agent_token TEXT, webhook_url TEXT)");
  const insert = db.prepare("INSERT INTO relay_bindings VALUES (?, ?)");
  for (let i = 0; i < 40; i += 1) insert.run(fakeValue("binding", i), "https://hooks.example.com/wake/" + fakeValue("cap", i));
  db.close();
  return rootDir;
};

const message = (index, chars) => {
  const head = "Message " + index + ": the job reported " + (index % 7) + " results. Its key was " + fakeValue("env", index % 100) + ".\n";
  const line = "Step " + index + " finished and the worker wrote down what it saw in the log.\n";
  return {
    id: String(index),
    from: index % 2 ? "box-agent" : "capy-peer",
    text: (head + line.repeat(Math.ceil(chars / line.length))).slice(0, chars),
    createdAt: new Date(kT0 + index * 1000).toISOString(),
  };
};

const startHealthProbe = async () => {
  const server = http.createServer((req, res) => res.end("ok"));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const worker = new Worker(path.join(__dirname, "..", "fixtures", "health-probe-worker.js"), { workerData: { port: server.address().port, intervalMs: 20 } });
  const next = (type) =>
    new Promise((resolve, reject) => {
      worker.on("message", (event) => event.type === type && resolve(event));
      worker.once("error", reject);
    });
  await next("ready");
  return async () => {
    const result = next("result");
    worker.postMessage("stop");
    const { count, failed, maxMs } = await result;
    await worker.terminate();
    await new Promise((resolve) => server.close(resolve));
    return { count, failed, maxMs };
  };
};

// The longest stretch the main thread did not run a timer while fn ran, and
// what another thread saw asking /health at the same time.
const measure = async (fn) => {
  const stopProbe = await startHealthProbe();
  const delay = monitorEventLoopDelay({ resolution: 5 });
  delay.enable();
  let last = performance.now();
  let longestMs = 0;
  const beat = () => {
    const at = performance.now();
    longestMs = Math.max(longestMs, at - last);
    last = at;
  };
  const timer = setInterval(beat, 5);
  const startedAt = performance.now();
  await fn();
  const totalMs = performance.now() - startedAt;
  await new Promise((resolve) => setTimeout(resolve, 20));
  beat();
  clearInterval(timer);
  delay.disable();
  const health = await stopProbe();
  return { totalMs, blockMs: Math.max(longestMs, delay.max / 1e6), health };
};

const digestPages = (pages) => {
  const hash = crypto.createHash("sha256");
  for (const [slug, page] of [...pages].sort(([a], [b]) => a.localeCompare(b))) hash.update(slug + "\n" + page + "\n");
  return hash.digest("hex");
};

const setup = ({ count = kMessageCount, chars = kMessageChars } = {}) => {
  const rootDir = makeRoot();
  let secretReads = 0;
  const fsModule = {
    ...fs,
    readFileSync: (file, ...args) => {
      if (file === path.join(rootDir, ".env")) secretReads += 1;
      return fs.readFileSync(file, ...args);
    },
  };
  const env = {};
  let t = kT0 + 30 * 24 * 60 * 60 * 1000;
  const messages = Array.from({ length: count }, (_, index) => message(index + 1, chars));
  const pages = new Map();
  const puts = [];
  const warnings = [];
  const maskedTexts = [];
  const masker = createRelayMasker({ rootDir, env, fsModule });
  const runner = {
    listSources: async () => ({ exitCode: 0, json: { sources: [{ id: "relay", local_path: path.join(rootDir, "relay-src"), federated: false }] } }),
    putPage: async ({ slug, markdown }) => {
      puts.push(slug);
      pages.set(slug, markdown);
      return { exitCode: 0, json: { state: "committed", revision: "rev-" + slug } };
    },
    getPage: async () => ({ exitCode: 1, json: null }),
    readWriteRequest: async () => ({ exitCode: 1, json: { code: "not_found" } }),
    commitPush: async () => ({ exitCode: 0, json: { outcome: "ok" } }),
  };
  const createArchive = () => createRelayBrainArchive({
    config: { brainMode: "auto", brainPeerDailyBytes: 1024 ** 3, brainPeerTotalBytes: 1024 ** 3 },
    paths: { dir: path.join(rootDir, "relay"), archiveDb: path.join(rootDir, "relay", "archive.db") },
    engine: {
      conversations: async () => [
        { id: "conv1", participants: ["box-agent", "capy-peer"], message_count: messages.length, last_message: { id: messages.at(-1).id, created_at: messages.at(-1).createdAt } },
      ],
    },
    getAuth: () => ({ workspaceKey: "wk", agentName: "box-agent" }),
    conversations: {
      transcript: async (_id, { before, limit }) => {
        const end = before ? Number(before) : messages.length;
        const start = Math.max(0, end - limit);
        return { messages: messages.slice(start, end), nextBefore: start > 0 ? String(start) : null };
      },
    },
    requestGateway: async () => ({ messages: [] }),
    maskText: Object.assign((text) => masker(text), {
      forPass: () => {
        const pass = masker.forPass();
        return { ...pass, maskText: (text) => maskedTexts.push(text) && pass.maskText(text) };
      },
    }),
    collectSecrets: () => Array.from(collectRelaySecrets({ rootDir, env, fsModule })),
    runner,
    env,
    now: () => t,
    sleep: async () => {},
    logger: { log: () => {}, warn: (line) => warnings.push(line) },
  });
  let archive = createArchive();
  const ctx = {
    rootDir,
    messages,
    pages,
    puts,
    maskedTexts,
    runner,
    warnings,
    advance: (ms) => (t += ms),
    archive: () => archive,
    tick: () => archive._internal.tick(),
    // A pass over the conversation after its debounce, and how many times it
    // read the secret files.
    pass: async () => {
      await archive._internal.tick();
      t += 3 * 60 * 1000;
      const before = secretReads;
      puts.length = 0;
      await archive._internal.tick();
      return { puts: [...puts], secretReads: secretReads - before };
    },
    say: () => messages.push(message(messages.length + 1, chars)),
    restart: () => {
      archive.stop();
      archive = createArchive();
    },
    cleanup: () => {
      archive.stop();
      fs.rmSync(rootDir, { recursive: true, force: true });
    },
  };
  return ctx;
};

const kBaseSlug = "relay/box-agent/capy-peer/conv1";
const partSlugOf = (part) => (part > 1 ? kBaseSlug + "-part-" + part : kBaseSlug);

describe("relay brain archive: /health stays responsive during a pass", () => {
  let ctx;
  afterEach(() => ctx?.cleanup());

  it("saves a conversation of 130+ parts and 20+ MB without holding the main thread", { timeout: 300000 }, async () => {
    ctx = setup();
    await ctx.tick();
    ctx.advance(3 * 60 * 1000);
    const cold = await measure(ctx.tick);
    const bytes = [...ctx.pages.values()].reduce((sum, page) => sum + Buffer.byteLength(page), 0);
    console.log(
      "[relay-archive-responsive] cold parts=" + ctx.pages.size + " MB=" + (bytes / 1024 / 1024).toFixed(1) + " messages=" + ctx.messages.length +
        " total_ms=" + Math.round(cold.totalMs) + " longest_block_ms=" + Math.round(cold.blockMs) + " health_max_ms=" + Math.round(cold.health.maxMs) + " health_failed=" + cold.health.failed,
    );
    expect(ctx.warnings).toEqual([]);
    expect(ctx.pages.size).toBeGreaterThanOrEqual(kMinParts);
    expect(bytes).toBeGreaterThanOrEqual(kMinBytes);
    expect(cold.health.failed).toBe(0);
    expect(cold.blockMs).toBeLessThan(kMaxBlockMs);
    expect(cold.health.maxMs).toBeLessThan(kMaxBlockMs);
    expect(digestPages(ctx.pages)).toBe(kPagesDigest);

    ctx.say();
    let next;
    const warm = await measure(async () => (next = await ctx.pass()));
    console.log("[relay-archive-responsive] one more message: puts=" + next.puts.length + " total_ms=" + Math.round(warm.totalMs) + " longest_block_ms=" + Math.round(warm.blockMs) + " health_max_ms=" + Math.round(warm.health.maxMs));
    expect(next.puts).toEqual([partSlugOf(ctx.pages.size)]);
    expect(next.secretReads).toBe(2);
    expect(warm.health.failed).toBe(0);
    expect(warm.blockMs).toBeLessThan(kMaxBlockMs);
    expect(warm.health.maxMs).toBeLessThan(kMaxBlockMs);
  });
});

describe("relay brain archive: closed parts are left alone while nothing they were made from changed", () => {
  let ctx;
  afterEach(() => ctx?.cleanup());

  // Four messages of 60 KB fill a part, so 14 messages make three closed
  // parts and an open one.
  const kLong = { count: 14, chars: 60 * 1024 };
  const closedParts = () => ctx.archive()._internal.store().listParts("conv1").filter((row) => row.closed);

  it("reads the secrets once to mask a pass, and once more before each page it writes", async () => {
    ctx = setup(kLong);
    const first = await ctx.pass();
    expect(first.puts).toEqual([1, 2, 3, 4].map(partSlugOf));
    expect(first.secretReads).toBe(1 + 4);
    expect(closedParts().map((row) => [row.part, Boolean(row.sourceDigest)])).toEqual([[1, true], [2, true], [3, true]]);
    ctx.say();
    expect(await ctx.pass()).toEqual({ puts: [partSlugOf(4)], secretReads: 2 });
  });

  it("masks only the open part's messages again, after a restart too", async () => {
    ctx = setup(kLong);
    await ctx.pass();
    ctx.restart();
    ctx.maskedTexts.length = 0;
    ctx.say();
    const { puts } = await ctx.pass();
    expect(puts).toEqual([partSlugOf(4)]);
    expect(ctx.maskedTexts.map((text) => Number(/^Message (\d+):/.exec(text)[1]))).toEqual([13, 14, 15]);
  });

  it("a value that becomes a secret is masked on the closed page that holds it at the next pass, without a restart", async () => {
    ctx = setup(kLong);
    const value = "a-plain-word-until-today-4411";
    ctx.messages[5].text = "The code is " + value + ".\n" + ctx.messages[5].text.slice(100);
    await ctx.pass();
    expect(ctx.pages.get(partSlugOf(2))).toContain(value);
    fs.appendFileSync(path.join(ctx.rootDir, ".env"), "ROTATED_SETTING=" + value + "\n");
    ctx.say();
    const { puts } = await ctx.pass();
    expect(puts).toEqual([partSlugOf(2), partSlugOf(4)]);
    expect(ctx.pages.get(partSlugOf(2))).toContain("The code is ***.");
    for (const page of ctx.pages.values()) expect(page).not.toContain(value);
  });

  it("a message on a closed page whose status changed is written again", async () => {
    ctx = setup(kLong);
    await ctx.pass();
    ctx.messages[1].bridge = { state: "answered", code: null };
    ctx.say();
    const { puts } = await ctx.pass();
    expect(puts).toEqual([partSlugOf(1), partSlugOf(4)]);
    expect(ctx.pages.get(partSlugOf(1))).toContain(" · answered\n");
  });

  it("a secret that appears after the pass masked its texts still refuses the page (masked_refused)", async () => {
    ctx = setup(kLong);
    const value = "a-plain-word-until-now-7722";
    ctx.messages[13].text = "The code is " + value + ".";
    const put = ctx.runner.putPage;
    ctx.runner.putPage = async (page) => {
      if (page.slug === kBaseSlug) fs.appendFileSync(path.join(ctx.rootDir, ".env"), "LATE_SETTING=" + value + "\n");
      return put(page);
    };
    const { puts } = await ctx.pass();
    expect(puts).toEqual([1, 2, 3].map(partSlugOf));
    expect(ctx.archive()._internal.store().getConversation("conv1")).toMatchObject({ state: "parked", code: "masked_refused" });
  });

  it("stopping during a pass writes nothing more, and the next start finishes it", async () => {
    ctx = setup(kLong);
    const put = ctx.runner.putPage;
    ctx.runner.putPage = async (page) => {
      const result = await put(page);
      ctx.archive().stop();
      return result;
    };
    expect((await ctx.pass()).puts).toEqual([kBaseSlug]);
    ctx.runner.putPage = put;
    ctx.restart();
    await ctx.tick();
    expect(ctx.puts).toEqual([1, 2, 3, 4].map(partSlugOf));
    expect(ctx.warnings).toEqual([]);
  });
});
