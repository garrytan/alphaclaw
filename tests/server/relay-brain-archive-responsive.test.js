const crypto = require("crypto");
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");
const { DatabaseSync } = require("node:sqlite");
const { monitorEventLoopDelay } = require("perf_hooks");
const { Worker } = require("worker_threads");
const { createDisposableRegistry } = require("../../lib/server/init/disposable-registry");
const { createServerLifecycle } = require("../../lib/server/init/server-lifecycle");
const { createRelayBrainArchive } = require("../../lib/server/relay/brain-archive");
const { renderPage } = require("../../lib/server/relay/brain-archive/render");
const { buildEntries } = require("./helpers/relay-archive-entries");
const { createRelayMasker, collectRelaySecrets } = require("../../lib/server/relay/mask");

// Render restarts a service whose /health check takes 5,000 ms. An archive
// pass shares the thread that answers it, so the longest stretch it computes
// without a turn has to stay far below that. That is measured in the main
// thread's CPU time: storing a page also waits for the disk, which took
// 600 ms once on a CI runner. /health has to be answered in half of Render's
// limit with that wait included.
const kMaxBlockMs = 500;
const kMaxHealthMs = 2500;
// Larger than any conversation seen so far.
const kMinEntries = 30000;
const kMinParts = 140;
const kMinBytes = 20 * 1024 * 1024;
const kLarge = { count: 12000, chars: 3000, sessionCount: 9000 };
// sha256 over every page v0.10.425 (54cd69a2) wrote for this conversation.
// A deliberate change to masking or page layout changes it.
const kPagesDigest = "1fbd949a2fa525f517a65c661a237cb22d886952cf30b5bfb29af4051cf2e86f";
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

// One step of the box agent's session: a short note and a tool call, which
// become two entries.
const sessionStep = (index) => ({
  role: "assistant",
  content: [
    { type: "text", text: "Working note " + index + ": " + "checked the next file and moved on. ".repeat(4) },
    { type: "toolCall", id: "call-" + index, name: "exec", arguments: { command: "true" } },
  ],
  timestamp: kT0 + index * 1300 + 500,
  __openclaw: { id: "row-" + index },
});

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

// The longest stretch the main thread did not run a timer while fn ran, the
// most CPU time it used in one, and what another thread saw asking /health
// at the same time.
const measure = async (fn) => {
  const stopProbe = await startHealthProbe();
  const delay = monitorEventLoopDelay({ resolution: 5 });
  delay.enable();
  let last = performance.now();
  let lastCpu = process.threadCpuUsage();
  let longestMs = 0;
  let longestCpuMs = 0;
  const beat = () => {
    const at = performance.now();
    const { user, system } = process.threadCpuUsage(lastCpu);
    longestMs = Math.max(longestMs, at - last);
    longestCpuMs = Math.max(longestCpuMs, (user + system) / 1000);
    last = at;
    lastCpu = process.threadCpuUsage();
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
  return { totalMs, blockMs: Math.max(longestMs, delay.max / 1e6), cpuMs: longestCpuMs, health };
};

const digestPages = (pages) => {
  const hash = crypto.createHash("sha256");
  for (const [slug, page] of [...pages].sort(([a], [b]) => a.localeCompare(b))) hash.update(slug + "\n" + page + "\n");
  return hash.digest("hex");
};

const setup = ({ count, chars, sessionCount = 0 }) => {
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
  const session = Array.from({ length: sessionCount }, (_, index) => sessionStep(index + 1));
  const pages = new Map();
  const events = [];
  const reads = [];
  const puts = [];
  const warnings = [];
  const maskedTexts = [];
  const masker = createRelayMasker({ rootDir, env, fsModule });
  const runner = {
    listSources: async () => ({ exitCode: 0, json: { sources: [{ id: "relay", local_path: path.join(rootDir, "relay-src"), federated: false }] } }),
    putPage: async ({ slug, markdown }) => {
      puts.push(slug);
      events.push("put " + slug);
      pages.set(slug, markdown);
      return { exitCode: 0, json: { state: "committed", revision: "rev-" + slug } };
    },
    getPage: async (slug) => {
      reads.push(slug);
      const page = pages.get(slug);
      if (!page) return { exitCode: 1, json: { code: "page_not_found" } };
      return { exitCode: 0, json: JSON.parse(JSON.stringify({ revision: "rev-" + slug, frontmatter: { conversation_id: "conv1" }, compiled_truth: page.replace(/^---\n[\s\S]*?\n---\n/, "") })) };
    },
    readWriteRequest: async () => ({ exitCode: 1, json: { code: "not_found" } }),
    commitPush: async () => {
      events.push("commit");
      return { exitCode: 0, json: { outcome: "ok" } };
    },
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
    requestGateway: async (_method, { limit, cursor }) => {
      ctx.onHistory?.();
      const end = cursor ? Number(cursor) : session.length;
      const start = Math.max(0, end - limit);
      return { messages: session.slice(start, end), ...(start > 0 ? { olderCursor: String(start) } : {}) };
    },
    maskText: Object.assign((text) => masker(text), {
      forPass: () => {
        const pass = masker.forPass();
        ctx.secrets = pass.secrets;
        return {
          ...pass,
          read: () => {
            ctx.onSecretsRead?.();
            return pass.read();
          },
          masker: () => {
            const mask = pass.masker();
            return (text) => {
              maskedTexts.push(text);
              ctx.onMask?.();
              return mask(text);
            };
          },
        };
      },
    }),
    collectSecrets: () => Array.from(collectRelaySecrets({ rootDir, env, fsModule })),
    runner,
    env,
    now: () => t,
    sleep: async () => ctx.onSleep?.(),
    logger: { log: () => {}, warn: (line) => warnings.push(line) },
  });
  let archive = null;
  const ctx = {
    rootDir,
    messages,
    pages,
    puts,
    events,
    reads,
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
    say: () => messages.push(message(Number(messages.at(-1).id) + 1, chars)),
    parts: () => archive._internal.store().listParts("conv1"),
    conversation: () => archive._internal.store().getConversation("conv1"),
    // Every message as often as a page holds it, by its number.
    savedMessages: () => [...pages.values()].flatMap((page) => [...page.matchAll(/^Message (\d+):/gm)].map((match) => Number(match[1]))).sort((a, b) => a - b),
    restart: () => {
      archive.stop();
      archive = createArchive();
    },
    cleanup: () => {
      archive.stop();
      fs.rmSync(rootDir, { recursive: true, force: true });
    },
  };
  archive = createArchive();
  return ctx;
};

const kBaseSlug = "relay/box-agent/capy-peer/conv1";
const partSlugOf = (part) => (part > 1 ? kBaseSlug + "-part-" + part : kBaseSlug);

describe("relay brain archive: /health stays responsive during a pass", () => {
  let ctx;
  afterEach(() => ctx?.cleanup());

  const report = (label, { totalMs, blockMs, cpuMs, health }) =>
    console.log("[relay-archive-responsive] " + label + " total_ms=" + Math.round(totalMs) + " longest_block_ms=" + Math.round(blockMs) + " longest_cpu_ms=" + Math.round(cpuMs) + " health_max_ms=" + Math.round(health.maxMs) + " health_failed=" + health.failed + "/" + health.count);
  const expectResponsive = ({ cpuMs, health }) => {
    expect(health.failed).toBe(0);
    expect(cpuMs).toBeLessThan(kMaxBlockMs);
    expect(health.maxMs).toBeLessThan(kMaxHealthMs);
  };

  it("saves a conversation longer than any live one without holding the main thread, then a new message, then a rotated secret", { timeout: 300000 }, async () => {
    ctx = setup(kLarge);
    await ctx.tick();
    ctx.advance(3 * 60 * 1000);
    const cold = await measure(ctx.tick);
    const bytes = [...ctx.pages.values()].reduce((sum, page) => sum + Buffer.byteLength(page), 0);
    const entries = ctx.parts().reduce((sum, row) => sum + row.entryIds.length, 0);
    report("first save parts=" + ctx.pages.size + " entries=" + entries + " MB=" + (bytes / 1024 / 1024).toFixed(1), cold);
    expect(ctx.warnings).toEqual([]);
    expect(entries).toBeGreaterThanOrEqual(kMinEntries);
    expect(ctx.pages.size).toBeGreaterThanOrEqual(kMinParts);
    expect(bytes).toBeGreaterThanOrEqual(kMinBytes);
    expectResponsive(cold);
    expect(digestPages(ctx.pages)).toBe(kPagesDigest);

    ctx.say();
    let next;
    const warm = await measure(async () => (next = await ctx.pass()));
    report("one more message puts=" + next.puts.length, warm);
    expect(next.puts).toEqual([partSlugOf(ctx.pages.size)]);
    expect(next.secretReads).toBeLessThan(100);
    expectResponsive(warm);

    fs.appendFileSync(path.join(ctx.rootDir, ".env"), "ROTATED_SETTING=" + fakeValue("rotated", 1) + "\n");
    ctx.say();
    const rotated = await measure(async () => (next = await ctx.pass()));
    report("rotated secret puts=" + next.puts.length, rotated);
    expect(next.puts).toEqual([partSlugOf(ctx.pages.size)]);
    expectResponsive(rotated);

    // What closed pages were made from is kept in memory, so the first pass
    // after a start or an update renders every part again and writes none.
    const pages = new Map(ctx.pages);
    const forgetProofs = () => {
      for (const { part } of ctx.parts()) ctx.archive()._internal.store().updatePart("conv1", part, { pageProof: null });
    };
    forgetProofs();
    ctx.restart();
    ctx.say();
    const upgraded = await measure(async () => (next = await ctx.pass()));
    report("first pass after an update puts=" + next.puts.length, upgraded);
    expect(next.puts).toEqual([partSlugOf(ctx.pages.size)]);
    for (const slug of pages.keys()) if (slug !== next.puts[0]) expect(ctx.pages.get(slug)).toBe(pages.get(slug));
    expectResponsive(upgraded);

    // An update from before 0.10.427 at its slowest: every closed part has
    // lost a message and no row says what its page holds, so each is read.
    const closed = ctx.parts().filter((row) => row.closed);
    const lost = new Set(closed.map((row) => row.entryIds.filter((id) => id.startsWith("m:"))[1]));
    ctx.messages.splice(0, ctx.messages.length, ...ctx.messages.filter((entry) => !lost.has("m:" + entry.id)));
    forgetProofs();
    ctx.restart();
    ctx.say();
    const checked = await measure(async () => (next = await ctx.pass()));
    report("first pass after an update pages_read=" + ctx.reads.length + " puts=" + next.puts.length, checked);
    expect(ctx.reads).toEqual(closed.map((row) => row.slug));
    expect(next.puts).toEqual([partSlugOf(ctx.pages.size)]);
    expect(ctx.parts().slice(0, closed.length).map((row) => row.entryIds)).toEqual(closed.map((row) => row.entryIds));
    expectResponsive(checked);
  });

  it("masks a full stored page again before it is sent without holding the main thread", { timeout: 60000 }, async () => {
    ctx = setup({ count: 860, chars: 220 });
    const value = "late-setting-value-7722";
    const encoded = Buffer.from(value).toString("base64");
    ctx.messages[1].text = "It is " + encoded + ".";
    const put = ctx.runner.putPage;
    ctx.runner.putPage = async () => ({ exitCode: 75, json: { code: "gbrain_busy" } });
    await ctx.pass();
    expect(Buffer.byteLength(ctx.parts()[0].pendingMarkdown)).toBeGreaterThan(200 * 1024);
    ctx.runner.putPage = put;
    fs.appendFileSync(path.join(ctx.rootDir, ".env"), "LATE_SETTING=" + value + "\n");
    ctx.messages.splice(0, 1);
    ctx.advance(60 * 60 * 1000);
    const sent = await measure(ctx.tick);
    report("stored page masked again", sent);
    expect(ctx.pages.size).toBeGreaterThan(0);
    expect([...ctx.pages.values()].join("")).not.toContain(encoded);
    expectResponsive(sent);
  });

  // A withheld message takes about 200 bytes on a page however long it was,
  // so one page can be made from more than a thousand of the longest ones.
  it("saves a page of over a thousand very long withheld messages while a setting changes, without holding the main thread", { timeout: 300000 }, async () => {
    ctx = setup({ count: 1150, chars: 59000 });
    for (const entry of ctx.messages) entry.text += Buffer.from(fakeValue("env", 1)).toString("base64");
    ctx.onMask = () => ctx.maskedTexts.length === 2 && fs.appendFileSync(path.join(ctx.rootDir, ".env"), "EXTRA_SETTING=" + fakeValue("extra", 1) + "\n");
    const dense = await measure(ctx.pass);
    report("one page of withheld messages, setting changed bytes=" + Buffer.byteLength(ctx.pages.get(kBaseSlug)) + " masked=" + ctx.maskedTexts.length, dense);
    expect([...ctx.pages.keys()]).toEqual([kBaseSlug]);
    expect(ctx.parts()[0].entryIds).toHaveLength(1150);
    expect(ctx.maskedTexts.length).toBeGreaterThan(2 * 1150);
    expect(ctx.conversation()).toMatchObject({ state: "idle", code: null });
    expectResponsive(dense);
  });
});

describe("relay brain archive: closed parts are left alone while nothing they were made from changed", () => {
  let ctx;
  afterEach(() => ctx?.cleanup());

  // Four messages of 60 KB fill a part, so 14 messages make three closed
  // parts and an open one.
  const kLong = { count: 14, chars: 60 * 1024 };

  it("reads the secrets once to mask a pass, and again only around each page it writes and at its end, however many messages there are", async () => {
    ctx = setup(kLong);
    const clock = vi.spyOn(performance, "now").mockReturnValue(0);
    try {
      const first = await ctx.pass();
      expect(first.puts).toEqual([1, 2, 3, 4].map(partSlugOf));
      expect(first.secretReads).toBe(1 + 4 * 2 + 1);
      ctx.say();
      expect(await ctx.pass()).toEqual({ puts: [partSlugOf(4)], secretReads: 1 + 2 + 1 });
    } finally {
      clock.mockRestore();
    }
  });

  it("masks only the open part's messages again, and every message once more after a restart", async () => {
    ctx = setup(kLong);
    const masked = async () => {
      ctx.maskedTexts.length = 0;
      ctx.say();
      const { puts } = await ctx.pass();
      expect(puts).toEqual([partSlugOf(4)]);
      return ctx.maskedTexts.map((text) => Number(/^Message (\d+):/.exec(text)[1]));
    };
    await ctx.pass();
    expect(await masked()).toEqual([13, 14, 15]);
    ctx.restart();
    expect(await masked()).toEqual(Array.from({ length: 16 }, (_, index) => index + 1));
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

  const kLateValue = "late-setting-value-7722";
  const kLateEncoded = Buffer.from(kLateValue).toString("base64");
  const addSetting = (value) => fs.appendFileSync(path.join(ctx.rootDir, ".env"), "LATE_SETTING=" + value + "\n");

  it.each([
    ["a plain copy", kLateValue],
    ["an encoded copy", kLateEncoded],
  ])("a page with %s of a secret that appears while the pass still masks is masked again before it is sent", async (_label, copy) => {
    ctx = setup(kLong);
    ctx.messages[0].text = "First " + copy + ".";
    ctx.messages[13].text = "Last " + copy + ".";
    ctx.onMask = () => ctx.maskedTexts.length === 2 && addSetting(kLateValue);
    const put = vi.spyOn(ctx.runner, "putPage");
    await ctx.pass();
    expect(ctx.pages.size).toBe(3);
    for (const [page] of put.mock.calls) expect(page.markdown).not.toContain(copy);
    expect(ctx.conversation()).toMatchObject({ state: "idle", code: null });
    expect(ctx.warnings).toEqual([]);
  });

  it("a secret that appears while a page waits for its turn is masked on it, and on the page already sent by the same tick's end", async () => {
    ctx = setup(kLong);
    ctx.messages[0].text = "First " + kLateEncoded + ".";
    ctx.messages[5].text = "Second " + kLateEncoded + ".";
    const sent = [];
    const put = ctx.runner.putPage;
    ctx.runner.putPage = async (page) => (sent.push(page), put(page));
    ctx.onSleep = () => sent.length === 1 && addSetting(kLateValue);
    await ctx.pass();
    expect(sent.map((page) => page.slug)).toEqual([1, 2, 3, 1].map(partSlugOf));
    expect(sent[1].markdown).not.toContain(kLateEncoded);
    expect([...ctx.pages.values()].join("")).not.toContain(kLateEncoded);
    expect(ctx.conversation()).toMatchObject({ state: "idle" });
  });

  it("a setting that changes before every page does not keep a conversation from being saved", async () => {
    ctx = setup(kLong);
    let changes = 0;
    ctx.onSleep = () => addSetting("changing-setting-" + (changes += 1));
    await ctx.pass();
    expect(changes).toBeGreaterThan(2);
    expect(ctx.savedMessages()).toEqual(Array.from({ length: 14 }, (_, index) => index + 1));
    expect(ctx.conversation()).toMatchObject({ state: "idle", code: null });
  });

  it("settings that change with every message cleaned leave the conversation to the next tick, with nothing sent or planned", async () => {
    ctx = setup(kLong);
    let changes = 0;
    ctx.onMask = () => addSetting("changing-setting-" + (changes += 1));
    await ctx.pass();
    expect(changes).toBeLessThan(100);
    expect(ctx.events).toEqual([]);
    expect(ctx.parts()).toEqual([]);
    expect(ctx.conversation()).toMatchObject({ state: "due", code: null });
    ctx.onMask = null;
    await ctx.tick();
    expect(ctx.savedMessages()).toEqual(Array.from({ length: 14 }, (_, index) => index + 1));
    expect(ctx.conversation()).toMatchObject({ state: "idle", code: null });
    expect(ctx.warnings).toEqual(["[relay-archive] page " + kBaseSlug + " waits for the next tick: the settings changed again each of the 5 times it was cleaned"]);
  });

  it.each([
    ["while the messages are cleaned", (add) => (ctx.onMask = () => ctx.maskedTexts.length === 2 && add())],
    ["while a page waits for its turn", (add, sent) => (ctx.onSleep = () => sent.length === 1 && add())],
  ])("a new setting that contains an older one, added %s, is masked whole on every page sent after it", async (_label, when) => {
    ctx = setup(kLong);
    addSetting(kLateValue);
    ctx.messages[5].text = "Message 6: the code is " + kLateValue + "-private-tail.";
    const sent = [];
    const put = ctx.runner.putPage;
    ctx.runner.putPage = async (page) => (sent.push(page.markdown), put(page));
    when(() => addSetting(kLateValue + "-private-tail"), sent);
    await ctx.pass();
    expect(sent.length).toBeGreaterThan(2);
    for (const page of sent) expect(page).not.toContain("private-tail");
    expect(ctx.pages.get(partSlugOf(2))).toContain("Message 6: the code is ***.");
  });

  // Each of the four pages holds the value, the last one an encoded copy too.
  // sent has every page handed to gbrain, not only the ones there at the end.
  const setupLateValueEverywhere = () => {
    ctx = setup(kLong);
    for (const [index, entry] of ctx.messages.entries()) {
      if (index % 4 === 0) entry.text = "Message " + entry.id + ": the code is " + kLateValue + ".\n" + entry.text.slice(200);
    }
    ctx.messages[13].text += kLateEncoded;
    const sent = [];
    const put = ctx.runner.putPage;
    ctx.runner.putPage = async (page) => (sent.push(page), put(page));
    return sent;
  };
  const expectNeverSent = (sent) => {
    for (const page of sent) {
      expect(page.markdown, page.slug).not.toContain(kLateValue);
      expect(page.markdown, page.slug).not.toContain(kLateEncoded);
    }
    expect(ctx.conversation()).toMatchObject({ state: "idle", code: null });
    expect(ctx.warnings).toEqual([]);
  };
  const envFile = () => path.join(ctx.rootDir, ".env");
  const removeSetting = () => fs.writeFileSync(envFile(), fs.readFileSync(envFile(), "utf8").replace("LATE_SETTING=" + kLateValue + "\n", ""));

  it.each([
    ["is removed", { 1: removeSetting }],
    ["is removed and put back", { 1: removeSetting, 2: () => addSetting(kLateValue) }],
    ["is removed while another one is added, so one more pass follows", { 1: () => (removeSetting(), addSetting("another-late-value-9911")) }],
    ["cannot be read any more", { 1: () => fs.renameSync(envFile(), envFile() + ".away") }],
    ["cannot be read for a moment", { 1: () => fs.renameSync(envFile(), envFile() + ".away"), 2: () => fs.renameSync(envFile() + ".away", envFile()) }],
  ])("a secret that %s between two pages stays masked on every page of the tick", async (_label, changes) => {
    const sent = setupLateValueEverywhere();
    addSetting(kLateValue);
    ctx.onSleep = () => {
      changes[sent.length]?.();
      delete changes[sent.length];
    };
    await ctx.pass();
    expect(sent.map((page) => page.slug)).toEqual([1, 2, 3, 4].map(partSlugOf));
    expectNeverSent(sent);
  });

  it("a page kept for a retry is masked again when it holds a secret that appeared after the pass started", async () => {
    ctx = setup({ count: 2, chars: 1024 });
    ctx.messages[1].text = "Message 2: the code is " + kLateValue + ".";
    const put = ctx.runner.putPage;
    ctx.runner.putPage = async () => ({ exitCode: 75, json: { code: "gbrain_busy" } });
    await ctx.pass();
    ctx.runner.putPage = put;
    ctx.messages.splice(0, 1);
    ctx.say();
    ctx.onMask = () => {
      ctx.onMask = null;
      addSetting(kLateValue);
    };
    ctx.advance(60 * 60 * 1000);
    await ctx.tick();
    expect([...ctx.pages.values()].join("")).toContain("Message 2: the code is ***.");
    expect([...ctx.pages.values()].join("")).not.toContain(kLateValue);
    expect(ctx.conversation()).toMatchObject({ state: "idle", code: null });
  });

  it("a secret added and removed again before the last page is masked on every page after it appeared, and on the first one by the same tick's end", async () => {
    const sent = setupLateValueEverywhere();
    const changes = { 1: () => addSetting(kLateValue), 2: removeSetting };
    ctx.onSleep = () => changes[sent.length]?.();
    await ctx.pass();
    expect(sent.map((page) => page.slug)).toEqual([1, 2, 3, 4, 1].map(partSlugOf));
    expectNeverSent(sent.slice(1));
  });

  it("the tick after one that kept a removed secret masked starts from the settings as they are", async () => {
    const sent = setupLateValueEverywhere();
    addSetting(kLateValue);
    ctx.onSleep = () => sent.length === 1 && removeSetting();
    await ctx.pass();
    expectNeverSent(sent);
    ctx.onSleep = null;
    ctx.say();
    await ctx.pass();
    expect(ctx.pages.get(kBaseSlug)).toContain("the code is " + kLateValue + ".");
  });

  it("a setting that matches a page's heading once spaces are removed does not hold the page back", async () => {
    ctx = setup({ count: 3, chars: 1024 });
    const put = ctx.runner.putPage;
    ctx.runner.putPage = async () => ({ exitCode: 75, json: { code: "gbrain_busy" } });
    await ctx.pass();
    ctx.runner.putPage = put;
    ctx.messages.splice(0, 1);
    addSetting("AgentRelay");
    ctx.advance(60 * 60 * 1000);
    await ctx.tick();
    expect(ctx.savedMessages()).toEqual([1, 2, 3]);
    expect(ctx.conversation()).toMatchObject({ state: "idle" });
  });

  it("a masked message on a page that lost another one is not written again when its setting is removed", async () => {
    ctx = setup({ count: 2, chars: 1024 });
    const env = path.join(ctx.rootDir, ".env");
    const before = fs.readFileSync(env);
    addSetting(kLateValue);
    ctx.messages[1].text = "Message 2: the code is " + kLateValue + ".";
    await ctx.pass();
    fs.writeFileSync(env, before);
    ctx.restart();
    ctx.messages.splice(0, 1);
    ctx.say();
    await ctx.pass();
    expect(ctx.savedMessages()).toEqual([1, 2, 3]);
    expect([...ctx.pages.values()].join("")).not.toContain(kLateValue);
  });
});

// Settings are added, removed and put back at every kind of turn a pass takes
// (each slice, read, wait and write), and contain or overlap one another. A
// page is right when it is what cleaning its messages in one go gives, with
// the settings of that moment and every one the archive has read this tick.
describe("relay brain archive: settings that change at any turn", () => {
  const conversation = { relayAgent: "box-agent", relayPeer: "capy-peer", conversationId: "conv1" };
  const values = ["amber-river-11", "amber-river-11-stone-22", "stone-22-cobalt-33", "xx-amber-river-11-stone-22-yy", "violet-44"];

  it.each([0, 1])("sends only pages cleaned with every setting there is (group %i)", { timeout: 120000 }, async (group) => {
    const setImmediateBefore = globalThis.setImmediate;
    let clock = 0;
    const now = vi.spyOn(performance, "now").mockImplementation(() => (clock += 1000));
    let sent = 0;
    try {
      for (let seed = group * 6 + 1; seed <= group * 6 + 6; seed += 1) {
        let random = seed;
        const below = (limit) => (random = (random * 48271) % 2147483647) % limit;
        const ctx = setup({ count: 7, chars: 60 * 1024 });
        const file = path.join(ctx.rootDir, ".env");
        const base = fs.readFileSync(file, "utf8");
        const current = new Set(values.filter(() => below(3) === 0));
        const write = () => fs.writeFileSync(file, base + [...current].map((value, index) => "CHANGING_" + index + "=" + value + "\n").join(""));
        const change = () => {
          const value = values[below(values.length)];
          if (!current.delete(value)) current.add(value);
          write();
        };
        write();
        for (const entry of ctx.messages) {
          const value = values[below(values.length)];
          entry.text = "Message " + entry.id + ": " + (below(4) ? value : Buffer.from(value).toString("base64")) + " and " + values[below(values.length)] + "\n" + entry.text.slice(200);
        }
        let calm = false;
        let every = 0;
        const turn = () => !calm && below(every) === 0 && change();
        const put = ctx.runner.putPage;
        ctx.runner.putPage = async (page) => {
          const mask = createRelayMasker({ rootDir: ctx.rootDir, env: Object.fromEntries(ctx.secrets.map((value, index) => ["OLD_TOKEN_" + index, value])) });
          const { entries } = buildEntries({ boxAgent: "box-agent", messages: ctx.messages, sessionRows: [], maskText: mask });
          const row = ctx.parts().find((part) => part.slug === page.slug);
          expect(page.markdown === renderPage({ conversation, part: row.part, entries: entries.filter((entry) => row.entryIds.includes(entry.id)) }), "seed " + seed + " " + page.slug).toBe(true);
          sent += 1;
          const result = await put(page);
          turn();
          return result;
        };
        ctx.onSleep = turn;
        globalThis.setImmediate = (fn, ...args) => (turn(), setImmediateBefore(fn, ...args));
        for (let round = 0; round < 3; round += 1) {
          every = 2 + below(12);
          ctx.say();
          await ctx.pass();
        }
        calm = true;
        ctx.say();
        await ctx.pass();
        globalThis.setImmediate = setImmediateBefore;
        const saved = ctx.parts().flatMap((part) => part.entryIds.filter((id) => ctx.pages.get(part.slug).includes(ctx.messages[Number(id.slice(2)) - 1].createdAt)));
        expect(saved.map((id) => Number(id.slice(2))).sort((a, b) => a - b)).toEqual(ctx.messages.map((entry) => Number(entry.id)));
        expect(ctx.conversation()).toMatchObject({ state: "idle", code: null });
        expect(ctx.warnings).toEqual([]);
        ctx.cleanup();
      }
    } finally {
      globalThis.setImmediate = setImmediateBefore;
      now.mockRestore();
    }
    expect(sent).toBeGreaterThan(20);
  });
});

describe("relay brain archive: a pass cut short by a restart", () => {
  let ctx;
  afterEach(() => ctx?.cleanup());

  const kLong = { count: 14, chars: 60 * 1024 };
  const range = (from, to) => Array.from({ length: to - from + 1 }, (_, index) => from + index);
  const saveAll = async (options) => {
    const whole = setup(options);
    await whole.pass();
    const pages = new Map(whole.pages);
    whole.cleanup();
    return pages;
  };
  const stopAtPut = (part) => {
    const put = ctx.runner.putPage;
    ctx.runner.putPage = async (page) => {
      const result = await put(page);
      if (page.slug === partSlugOf(part)) ctx.archive().stop();
      return result;
    };
    return () => (ctx.runner.putPage = put);
  };

  it("runs gbrain no more once stopped, and the next start saves the same pages an uncut pass does, each message once", async () => {
    const uncut = await saveAll(kLong);
    ctx = setup(kLong);
    const resume = stopAtPut(2);
    await ctx.pass();
    expect(ctx.events).toEqual(["put " + partSlugOf(1), "put " + partSlugOf(2)]);
    resume();
    ctx.restart();
    await ctx.tick();
    expect(ctx.events.slice(2)).toEqual(["put " + partSlugOf(3), "put " + partSlugOf(4), "commit"]);
    expect(ctx.pages).toEqual(uncut);
    expect(ctx.savedMessages()).toEqual(range(1, 14));
    ctx.say();
    await ctx.pass();
    expect(ctx.savedMessages()).toEqual(range(1, 15));
    expect(ctx.warnings).toEqual([]);
  });

  // Runs fn with a turn at every place a pass can give one. onTurn gets the
  // number of each turn, inside it; when it returns false the turn never ends.
  const withEveryTurn = async (onTurn, fn) => {
    const setImmediateBefore = globalThis.setImmediate;
    let clock = 0;
    let turn = 0;
    const now = vi.spyOn(performance, "now").mockImplementation(() => (clock += 1000));
    globalThis.setImmediate = (callback, ...args) =>
      setImmediateBefore(() => {
        turn += 1;
        if (onTurn(turn) !== false) callback(...args);
      });
    try {
      await fn();
    } finally {
      globalThis.setImmediate = setImmediateBefore;
      now.mockRestore();
    }
    return turn;
  };
  const pageOf = (id) => Math.ceil(id / 4);
  const setupDue = async (options) => {
    ctx = setup(options);
    await ctx.tick();
    ctx.advance(3 * 60 * 1000);
  };
  const addSetting = (value) => fs.appendFileSync(path.join(ctx.rootDir, ".env"), "LATE_SETTING=" + value + "\n");

  it.each([1, 2, 3])("stopped while it waits to send the page after put %i, it still sends that page and no other", async (sent) => {
    ctx = setup(kLong);
    ctx.onSleep = () => ctx.events.length === sent && ctx.archive().stop();
    await ctx.pass();
    expect(ctx.archive()._internal.state).toMatchObject({ stopped: true, store: null });
    expect(ctx.events).toEqual(range(1, sent + 1).map((part) => "put " + partSlugOf(part)));
    ctx.onSleep = null;
    ctx.restart();
    expect(ctx.parts().map((part) => part.savedHash !== null && part.pendingMarkdown === null)).toEqual(range(1, sent + 1).map(() => true));
    const saved = range(1, 14).filter((id) => pageOf(id) <= sent + 1);
    ctx.messages.splice(0, 14 - 1);
    await ctx.pass();
    expect(ctx.savedMessages()).toEqual([...new Set([...saved, 14])]);
    expect(ctx.warnings).toEqual([]);
  });

  it("stopped at any turn, it sends the page it is making and no other, and what expires before the next start is on it", { timeout: 120000 }, async () => {
    const stops = [];
    for (let stopAt = 1; ; stopAt += 1) {
      await setupDue({ count: 10, chars: 60 * 1024 });
      let historyRead = false;
      ctx.onHistory = () => (historyRead = true);
      let stop = null;
      await withEveryTurn(
        (turn) => {
          if (turn === stopAt) stop = { sent: ctx.puts.length, historyRead, done: ctx.archive().stop() };
        },
        () => ctx.tick(),
      );
      if (!stop) break;
      await stop.done;
      expect(ctx.archive()._internal.state).toMatchObject({ stopped: true, store: null });
      // Before the session is read the pass still waits for that, and ends.
      const pages = stop.historyRead ? Math.min(stop.sent + 1, 3) : 0;
      expect(ctx.puts, "turn " + stopAt).toEqual(range(1, pages).map(partSlugOf));
      ctx.restart();
      expect(ctx.parts().map((part) => part.slug)).toEqual(ctx.puts);
      ctx.messages.splice(0, 9);
      await ctx.pass();
      expect(ctx.savedMessages(), "turn " + stopAt).toEqual(range(1, 10).filter((id) => pageOf(id) <= pages || id === 10));
      expect(ctx.warnings).toEqual([]);
      stops.push(stop.sent);
      ctx.cleanup();
    }
    expect(stops.length).toBeGreaterThan(20);
    expect(new Set(stops)).toEqual(new Set([0, 1, 2]));
  });

  it("ended without a stop at any turn before its first put, it has planned and written nothing, so retention meanwhile strands no message", async () => {
    for (let endAt = 1; ; endAt += 1) {
      await setupDue({ count: 5, chars: 60 * 1024 });
      let sent = 0;
      const ended = Promise.withResolvers();
      await withEveryTurn(
        (turn) => {
          if (turn !== endAt) return true;
          sent = ctx.puts.length;
          ended.resolve();
          return false;
        },
        () => Promise.race([ctx.tick(), ended.promise]),
      );
      if (sent) {
        expect(endAt).toBeGreaterThan(10);
        break;
      }
      ctx.restart();
      expect(ctx.parts()).toEqual([]);
      ctx.messages.splice(0, 2);
      await ctx.pass();
      expect(ctx.savedMessages()).toEqual([3, 4, 5]);
      ctx.cleanup();
    }
  });

  it("the server's shutdown waits until the page a pass is making is stored, however long it takes", async () => {
    await setupDue(kLong);
    const { registerDisposable, disposeAll } = createDisposableRegistry({ defaultTimeoutMs: 1 });
    registerDisposable("relayService", () => ctx.archive().stop());
    ctx.runner.putPage = () => new Promise(() => {});
    let disposed = null;
    const errors = await new Promise((resolve) => {
      ctx.onMask = () => {
        const until = Date.now() + 5;
        while (Date.now() < until);
        if (disposed || ctx.maskedTexts.length < 6) return;
        disposed = new Promise((next) => setImmediate(next)).then(disposeAll).then(resolve);
      };
      void ctx.tick();
    });
    expect(errors).toEqual([]);
    ctx.restart();
    expect(ctx.parts()).toEqual([expect.objectContaining({ entryIds: ["m:1", "m:2", "m:3", "m:4"], pendingMarkdown: expect.stringContaining("Message 4:") })]);
  });

  it.each([
    ["one signal", 1],
    ["two signals handled back to back, the second of which ends the process at once", 2],
  ])("a shutdown that starts while the messages are cleaned (%s) stores the page before the process ends", async (_label, signals) => {
    await setupDue(kLong);
    ctx.runner.putPage = () => new Promise(() => {});
    const exited = Promise.withResolvers();
    // As lib/server.js sets it up.
    const lifecycle = createServerLifecycle({
      stopRestartScheduler: () => ctx.archive().beginShutdown(),
      stopGateway: () => new Promise((resolve) => setTimeout(resolve, signals > 1 ? 60000 : 1)),
      disposeServices: () => ctx.archive().stop(),
      exitImpl: () => setImmediate(() => exited.resolve(ctx.parts())),
      logger: { log: () => {}, error: () => {} },
    });
    let started = false;
    ctx.onMask = () => {
      const until = Date.now() + 5;
      while (Date.now() < until);
      if (started || ctx.maskedTexts.length < 6) return;
      started = true;
      setImmediate(() => {
        for (let signal = 0; signal < signals; signal += 1) void lifecycle.gracefulExit(0, "SIGTERM");
      });
    };
    void ctx.tick();
    expect(await exited.promise).toEqual([expect.objectContaining({ entryIds: ["m:1", "m:2", "m:3", "m:4"], pendingMarkdown: expect.stringContaining("Message 4:") })]);
  });

  it("a setting that changes while a page waits to be sent, then a stop while it is cleaned again: the page is sent, cleaned", async () => {
    ctx = setup(kLong);
    ctx.messages[4].text = "Message 5: the code is orchard-lamp-7741.\n" + ctx.messages[4].text.slice(200);
    let stopping = false;
    ctx.onSleep = () => {
      if (ctx.puts.length !== 1) return;
      addSetting("orchard-lamp-7741");
      stopping = true;
    };
    let masked = 0;
    await withEveryTurn(
      () => {
        if (!stopping) return;
        masked = ctx.maskedTexts.length;
        stopping = false;
        ctx.archive().stop();
      },
      () => ctx.pass(),
    );
    expect(ctx.maskedTexts.length).toBeGreaterThan(masked);
    expect(ctx.puts).toEqual([1, 2].map(partSlugOf));
    expect(ctx.pages.get(partSlugOf(2))).toContain("Message 5: the code is ***.");
  });

  it("a setting that changes while a page's plan is being stored, then a stop: the page is planned and sent once cleaned again", async () => {
    await setupDue({ count: 3, chars: 400 });
    let stopping = false;
    ctx.onSecretsRead = () => {
      if (!ctx.parts().length) return;
      ctx.onSecretsRead = null;
      addSetting("orchard-lamp-7741");
      stopping = true;
    };
    await withEveryTurn(
      () => {
        if (!stopping) return;
        stopping = false;
        expect(ctx.parts()).toEqual([]);
        ctx.archive().stop();
      },
      () => ctx.tick(),
    );
    expect(ctx.onSecretsRead).toBe(null);
    expect(ctx.archive()._internal.state.stopped).toBe(true);
    expect(ctx.puts).toEqual([kBaseSlug]);
    ctx.restart();
    ctx.messages.shift();
    await ctx.pass();
    expect(ctx.savedMessages()).toEqual([1, 2, 3]);
  });

  it.each([
    ["committed", { exitCode: 0, json: { state: "committed", revision: "rev-" + kBaseSlug } }],
    ["not found", { exitCode: 1, json: { code: "not_found" } }],
  ])("stopped while it asks about a write gbrain had queued (%s), it still sends the page with what is new, each message once", async (_label, answer) => {
    ctx = setup({ count: 3, chars: 400 });
    const put = ctx.runner.putPage;
    ctx.runner.putPage = async (page) => {
      await put(page);
      return { exitCode: 10, json: { state: "queued" } };
    };
    await ctx.pass();
    expect(ctx.puts).toEqual([kBaseSlug]);
    ctx.runner.putPage = put;
    ctx.runner.readWriteRequest = async () => {
      ctx.archive().stop();
      return answer;
    };
    ctx.say();
    await ctx.pass();
    expect(ctx.archive()._internal.state.stopped).toBe(true);
    expect(ctx.puts).toEqual([kBaseSlug]);
    ctx.restart();
    ctx.messages.splice(0, 4);
    ctx.messages.push(message(5, 400));
    await ctx.pass();
    expect(ctx.savedMessages()).toEqual([1, 2, 3, 4, 5]);
  });

  it.each([
    ["waits to send its last page", 3],
    ["waits to send the page that holds a new secret once more", 4],
  ])("stopped while a pass that saw a new secret %s, it sends that page only, and the next start masks the first page", async (_label, sent) => {
    const value = "late-setting-value-7722";
    ctx = setup(kLong);
    ctx.messages[0].text = "Message 1: the code is " + value + ".";
    const wait = { 1: () => addSetting(value), [sent]: () => ctx.archive().stop() };
    ctx.onSleep = () => wait[ctx.events.length]?.();
    await ctx.pass();
    expect(ctx.events).toEqual([1, 2, 3, 4, 1].slice(0, sent + 1).map((part) => "put " + partSlugOf(part)));
    expect(ctx.archive()._internal.state.store).toBe(null);
    ctx.onSleep = null;
    ctx.restart();
    await ctx.tick();
    expect(ctx.pages.get(kBaseSlug)).toContain("the code is ***.");
    expect(ctx.savedMessages()).toEqual(range(1, 14));
    expect(ctx.warnings).toEqual([]);
  });
});

describe("relay brain archive: a page that grows when it is cleaned again", () => {
  it("sends what still fits and leaves the rest to the next page", async () => {
    const ctx = setup({ count: 12, chars: 60 * 1024 });
    // A key without its end takes the rest of the message with it, until a
    // new setting hides where it begins.
    for (const entry of ctx.messages.slice(5)) entry.text = "Message " + entry.id + ":\n-----BEGIN PRIVATE KEY-----\n" + entry.text;
    const sizes = [];
    const put = ctx.runner.putPage;
    ctx.runner.putPage = async (page) => (sizes.push(Buffer.byteLength(page.markdown)), put(page));
    ctx.onSleep = () => ctx.events.length === 1 && fs.appendFileSync(path.join(ctx.rootDir, ".env"), "LATE_SETTING=BEGIN PRIVATE\n");
    await ctx.pass();
    expect(ctx.pages.get(partSlugOf(2))).toContain("-----*** KEY-----");
    expect(Math.max(...sizes)).toBeLessThanOrEqual(256 * 1024);
    expect(ctx.parts().map((part) => part.entryIds.length)).toEqual([4, 4, 4]);
    expect([...new Set(ctx.savedMessages())]).toEqual(Array.from({ length: 12 }, (_, index) => index + 1));
    expect(ctx.conversation()).toMatchObject({ state: "idle", code: null });
    expect(ctx.warnings).toEqual([]);
    ctx.cleanup();
  });
});
