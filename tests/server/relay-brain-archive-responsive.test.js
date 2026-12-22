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
// The longest conversation seen on a live box, on 2026-12-22, had 25,818
// entries on 131 parts, about 20 MB.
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
  const puts = [];
  const reads = [];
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
      const end = cursor ? Number(cursor) : session.length;
      const start = Math.max(0, end - limit);
      return { messages: session.slice(start, end), ...(start > 0 ? { olderCursor: String(start) } : {}) };
    },
    maskText: Object.assign((text) => masker(text), {
      forPass: () => {
        const pass = masker.forPass();
        return {
          ...pass,
          maskText: (text) => {
            maskedTexts.push(text);
            ctx.onMask?.();
            return pass.maskText(text);
          },
        };
      },
    }),
    collectSecrets: () => Array.from(collectRelaySecrets({ rootDir, env, fsModule })),
    runner,
    env,
    now: () => t,
    sleep: async () => {},
    logger: { log: () => {}, warn: (line) => warnings.push(line) },
  });
  let archive = null;
  const ctx = {
    rootDir,
    messages,
    pages,
    puts,
    reads,
    events,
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
    // The rows as v0.10.425 left them: without the columns added since.
    asOlderVersion: () => {
      for (const { part } of ctx.parts()) archive._internal.store().updatePart("conv1", part, { savedEntries: null, pendingEntries: null, sourceDigest: null });
    },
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

  const report = (label, { totalMs, blockMs, health }) =>
    console.log("[relay-archive-responsive] " + label + " total_ms=" + Math.round(totalMs) + " longest_block_ms=" + Math.round(blockMs) + " health_max_ms=" + Math.round(health.maxMs) + " health_failed=" + health.failed + "/" + health.count);
  const expectResponsive = ({ blockMs, health }) => {
    expect(health.failed).toBe(0);
    expect(blockMs).toBeLessThan(kMaxBlockMs);
    expect(health.maxMs).toBeLessThan(kMaxBlockMs);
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
    expect(next.secretReads).toBe(3);
    expectResponsive(warm);

    fs.appendFileSync(path.join(ctx.rootDir, ".env"), "ROTATED_SETTING=" + fakeValue("rotated", 1) + "\n");
    ctx.say();
    const rotated = await measure(async () => (next = await ctx.pass()));
    report("rotated secret puts=" + next.puts.length, rotated);
    expect(next.puts).toEqual([partSlugOf(ctx.pages.size)]);
    expectResponsive(rotated);

    // The first pass after an update from v0.10.425, at its slowest: every
    // closed part has lost a message, so every page is read back.
    const closed = ctx.parts().filter((row) => row.closed);
    const lost = new Set(closed.map((row) => row.entryIds.filter((id) => id.startsWith("m:"))[1]));
    ctx.messages.splice(0, ctx.messages.length, ...ctx.messages.filter((entry) => !lost.has("m:" + entry.id)));
    ctx.asOlderVersion();
    ctx.restart();
    ctx.say();
    const upgraded = await measure(async () => (next = await ctx.pass()));
    report("first pass after an update pages_read=" + ctx.reads.length + " puts=" + next.puts.length, upgraded);
    expect(ctx.reads).toEqual(closed.map((row) => row.slug));
    expect(next.puts).toEqual([partSlugOf(ctx.pages.size)]);
    expect(ctx.parts().slice(0, closed.length).map((row) => row.entryIds)).toEqual(closed.map((row) => row.entryIds));
    expectResponsive(upgraded);
  });
});

describe("relay brain archive: closed parts are left alone while nothing they were made from changed", () => {
  let ctx;
  afterEach(() => ctx?.cleanup());

  // Four messages of 60 KB fill a part, so 14 messages make three closed
  // parts and an open one.
  const kLong = { count: 14, chars: 60 * 1024 };
  const closedParts = () => ctx.parts().filter((row) => row.closed);

  it("reads the secrets once to mask a pass, and again only before each page it writes", async () => {
    ctx = setup(kLong);
    const first = await ctx.pass();
    expect(first.puts).toEqual([1, 2, 3, 4].map(partSlugOf));
    expect(first.secretReads).toBe(1 + 4 * 2);
    expect(closedParts().map((row) => [row.part, Boolean(row.sourceDigest)])).toEqual([[1, true], [2, true], [3, true]]);
    ctx.say();
    expect(await ctx.pass()).toEqual({ puts: [partSlugOf(4)], secretReads: 3 });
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


  it("an encoded copy of a secret that appears after the pass began refuses the page too", async () => {
    ctx = setup(kLong);
    const value = "late-setting-value-7722";
    const encoded = Buffer.from(value).toString("base64");
    ctx.messages[13].text = "It is " + encoded + ".";
    ctx.onMask = () => ctx.maskedTexts.length === 1 && fs.appendFileSync(path.join(ctx.rootDir, ".env"), "LATE_SETTING=" + value + "\n");
    const { puts } = await ctx.pass();
    expect(puts).toEqual([1, 2, 3].map(partSlugOf));
    expect(ctx.archive()._internal.store().getConversation("conv1")).toMatchObject({ state: "parked", code: "masked_refused" });
    expect([...ctx.pages.values()].join("")).not.toContain(encoded);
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

  it("stopped while it still cleans the messages, it has written nothing and the next start saves everything", async () => {
    const uncut = await saveAll(kLong);
    ctx = setup(kLong);
    await ctx.tick();
    ctx.advance(3 * 60 * 1000);
    ctx.onMask = () => ctx.maskedTexts.length === 5 && ctx.archive().stop();
    await ctx.tick();
    expect(ctx.maskedTexts.length).toBeLessThan(14);
    expect(ctx.events).toEqual([]);
    ctx.onMask = null;
    ctx.restart();
    await ctx.tick();
    expect(ctx.pages).toEqual(uncut);
    expect(ctx.warnings).toEqual([]);
  });

  it("messages planned onto parts it never wrote are not lost when retention removes one of them before the restart", async () => {
    ctx = setup(kLong);
    const resume = stopAtPut(1);
    await ctx.pass();
    expect(ctx.savedMessages()).toEqual(range(1, 4));
    resume();
    ctx.restart();
    ctx.messages.splice(0, 5);
    await ctx.pass();
    expect(ctx.savedMessages()).toEqual([...range(1, 4), ...range(6, 14)]);
    ctx.say();
    await ctx.pass();
    expect(ctx.savedMessages()).toEqual([...range(1, 4), ...range(6, 15)]);
    const ids = ctx.parts().flatMap((row) => row.entryIds);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it.each([
    ["saved by this version", false],
    ["saved before the entry counts were kept", true],
  ])("messages added to an open part %s and not written again are not lost either", async (_label, fromOlderVersion) => {
    ctx = setup({ count: 5, chars: 60 * 1024 });
    await ctx.pass();
    if (fromOlderVersion) ctx.asOlderVersion();
    ctx.messages[0].bridge = { state: "answered", code: null };
    ctx.say();
    ctx.say();
    const resume = stopAtPut(1);
    await ctx.pass();
    expect(ctx.puts).toEqual([partSlugOf(1)]);
    resume();
    ctx.restart();
    ctx.messages.splice(0, 5);
    await ctx.pass();
    expect(ctx.savedMessages()).toEqual(range(1, 7));
  });

  it("a message on a page that was refused is saved after Retry, retention of an older one included", async () => {
    ctx = setup({ count: 1, chars: 1024 });
    await ctx.pass();
    const value = "a-plain-word-until-now-7722";
    ctx.say();
    ctx.messages[1].text = "Message 2: the code is " + value + ".";
    const masked = ctx.maskedTexts.length;
    ctx.onMask = () => ctx.maskedTexts.length === masked + 2 && fs.appendFileSync(path.join(ctx.rootDir, ".env"), "LATE_SETTING=" + value + "\n");
    await ctx.pass();
    expect(ctx.conversation()).toMatchObject({ state: "parked", code: "masked_refused" });
    ctx.onMask = null;
    ctx.messages.splice(0, 1);
    ctx.archive().retry();
    await ctx.pass();
    expect(ctx.savedMessages()).toEqual([1, 2]);
    expect(ctx.pages.get(partSlugOf(2))).toContain("the code is ***.");
  });

  // v0.10.425 planned a message onto a saved page before the peer's daily
  // budget or a restart stopped the write, and kept no count of what the
  // page holds.
  const planWithoutWriting = async () => {
    const put = ctx.runner.putPage;
    ctx.runner.putPage = async () => ({ exitCode: 75, json: { code: "gbrain_busy" } });
    await ctx.pass();
    ctx.runner.putPage = put;
    ctx.archive()._internal.store().updatePart("conv1", 1, { pendingMarkdown: null, pendingHash: null, requestId: null });
    ctx.asOlderVersion();
    ctx.advance(60 * 60 * 1000);
  };

  it.each([
    ["an open", false],
    ["a closed", true],
  ])("a message an older version planned onto %s page and never wrote is found missing on that page and saved", async (_label, closed) => {
    ctx = setup({ count: 2, chars: 1024 });
    await ctx.pass();
    ctx.say();
    ctx.say();
    await planWithoutWriting();
    if (closed) ctx.archive()._internal.store().updatePart("conv1", 1, { closed: true });
    ctx.messages.splice(0, 1);
    await ctx.pass();
    expect(ctx.reads).toEqual([partSlugOf(1)]);
    expect(ctx.savedMessages()).toEqual([1, 2, 3, 4]);
    expect(ctx.parts().map((row) => [row.entryIds, row.savedEntries])).toEqual([
      [["m:1", "m:2"], 2],
      [["m:3", "m:4"], 2],
    ]);
    ctx.say();
    await ctx.pass();
    expect(ctx.reads).toHaveLength(1);
    expect(ctx.savedMessages()).toEqual([1, 2, 3, 4, 5]);
  });

  it("a message on an older version's page whose text is masked now is still found there, not saved twice", async () => {
    ctx = setup({ count: 2, chars: 1024 });
    const value = "a-plain-word-until-now-7722";
    ctx.messages[1].text = "Message 2: the code is " + value + ".";
    await ctx.pass();
    ctx.asOlderVersion();
    fs.appendFileSync(path.join(ctx.rootDir, ".env"), "ROTATED_SETTING=" + value + "\n");
    ctx.messages.splice(0, 1);
    ctx.say();
    await ctx.pass();
    expect(ctx.reads).toEqual([partSlugOf(1)]);
    expect(ctx.savedMessages()).toEqual([1, 2, 3]);
  });

  it("the page an older version saved is not counted while it cannot be read, and the conversation is not idle meanwhile", async () => {
    ctx = setup({ count: 2, chars: 1024 });
    await ctx.pass();
    ctx.say();
    await planWithoutWriting();
    ctx.messages.splice(0, 1);
    const getPage = ctx.runner.getPage;
    ctx.runner.getPage = async () => ({ exitCode: 75, json: { code: "writer_busy" } });
    await ctx.pass();
    expect(ctx.conversation()).toMatchObject({ state: "backoff", code: "gbrain_failed" });
    expect(ctx.parts().map((row) => [row.entryIds, row.savedEntries])).toEqual([[["m:1", "m:2", "m:3"], null]]);
    ctx.runner.getPage = getPage;
    ctx.advance(60 * 60 * 1000);
    await ctx.tick();
    expect(ctx.savedMessages()).toEqual([1, 2, 3]);
    expect(ctx.conversation()).toMatchObject({ state: "idle" });
  });

  it("a page an older version saved that is gone from the brain does not hold the conversation up", async () => {
    ctx = setup({ count: 2, chars: 1024 });
    await ctx.pass();
    ctx.asOlderVersion();
    ctx.pages.clear();
    ctx.messages.splice(0, 1);
    ctx.say();
    await ctx.pass();
    expect([...ctx.pages.keys()]).toEqual([partSlugOf(2)]);
    expect(ctx.savedMessages()).toEqual([2, 3]);
    expect(ctx.conversation()).toMatchObject({ state: "idle" });
  });

  it.each([
    ["a page an older version had rendered but not saved", true],
    ["a page this version had rendered but not saved", false],
  ])("messages planned after %s are saved on the next page", async (_label, fromOlderVersion) => {
    ctx = setup({ count: 2, chars: 1024 });
    const put = ctx.runner.putPage;
    ctx.runner.putPage = async () => ({ exitCode: 75, json: { code: "gbrain_busy" } });
    await ctx.pass();
    ctx.archive()._internal.store().upsertPart({ conversationId: "conv1", part: 1, slug: partSlugOf(1), entryIds: ["m:1", "m:2", "m:3"], closed: false });
    if (fromOlderVersion) ctx.asOlderVersion();
    ctx.runner.putPage = put;
    ctx.say();
    ctx.messages.splice(0, 1);
    ctx.advance(60 * 60 * 1000);
    await ctx.pass();
    expect(ctx.reads).toEqual([]);
    expect(ctx.savedMessages()).toEqual([1, 2, 3]);
  });

  // A put of messages 1 and 2 that gbrain may have accepted, and a secret in
  // message 2 that only appears while the next pass runs.
  const kLateValue = "late-setting-value-7722";
  const kLateEncoded = Buffer.from(kLateValue).toString("base64");
  const addLateSecret = () => fs.appendFileSync(path.join(ctx.rootDir, ".env"), "LATE_SETTING=" + kLateValue + "\n");
  const withOutstandingPut = async (answer) => {
    ctx = setup({ count: 1, chars: 1024 });
    await ctx.pass();
    ctx.say();
    const put = ctx.runner.putPage;
    const requests = [];
    ctx.runner.putPage = async (page) => (requests.push(page), answer);
    await ctx.pass();
    ctx.runner.putPage = async (page) => (requests.push(page), put(page));
    const polls = [];
    ctx.answerPolls = (json) => (ctx.runner.readWriteRequest = async (id) => (polls.push(id), { exitCode: json.code ? 1 : 0, json }));
    return { requests, polls };
  };

  it.each([
    ["queued (exit 10)", { exitCode: 10, json: { state: "queued" } }],
    ["cut off (exit 124)", { exitCode: 124, json: null }],
  ])("a put that was %s is read back before a page that would be refused, and its request id outlives the refusal", async (_label, answer) => {
    const { requests, polls } = await withOutstandingPut(answer);
    const { requestId } = requests[0];
    ctx.answerPolls({ state: "queued" });
    ctx.say();
    ctx.messages[2].text = "It is " + kLateEncoded + ".";
    const masked = ctx.maskedTexts.length;
    ctx.onMask = () => ctx.maskedTexts.length === masked + 1 && addLateSecret();
    ctx.advance(60 * 60 * 1000);
    await ctx.tick();
    ctx.onMask = null;
    ctx.archive().retry();
    await ctx.pass();
    expect(new Set(polls)).toEqual(new Set([requestId]));
    expect(polls.length).toBeGreaterThanOrEqual(2);
    expect(requests).toHaveLength(1);
    expect(ctx.conversation()).toMatchObject({ state: "backoff", code: "write_pending" });
    expect(ctx.parts()).toMatchObject([{ requestPending: true, requestId, pendingEntries: 2 }]);

    ctx.answerPolls({ code: "not_found" });
    ctx.messages.splice(0, 1);
    ctx.advance(60 * 60 * 1000);
    await ctx.pass();
    expect(ctx.savedMessages()).toEqual([1, 2]);
    expect([...ctx.pages.values()].join("")).not.toContain(kLateEncoded);
    expect(ctx.parts().flatMap((row) => row.entryIds)).toEqual(["m:1", "m:2", "m:3"]);
    expect(ctx.parts().every((row) => row.savedHash && !row.requestPending && !row.requestId)).toBe(true);
    expect(ctx.conversation()).toMatchObject({ state: "idle", code: null });
  });

  it("a request id an older version's refusal erased: the page is read to see what landed, and the rest is saved", async () => {
    await withOutstandingPut({ exitCode: 10, json: { state: "queued" } });
    ctx.archive()._internal.store().updatePart("conv1", 1, { pendingMarkdown: null, pendingHash: null, requestId: null });
    ctx.asOlderVersion();
    ctx.messages.splice(0, 1);
    ctx.archive().retry();
    await ctx.pass();
    expect(ctx.savedMessages()).toEqual([1, 2]);
    expect(ctx.parts().some((row) => row.requestPending)).toBe(false);
    expect(ctx.conversation()).toMatchObject({ state: "idle" });
  });

  it.each([
    ["landed", true, [1, 2]],
    ["never landed", false, [2]],
  ])("a first page whose request id an older version's refusal erased and that %s: no message is lost or saved twice", async (_label, landed, saved) => {
    ctx = setup({ count: 2, chars: 1024 });
    const put = ctx.runner.putPage;
    ctx.runner.putPage = async (page) => (landed && (await put(page)), { exitCode: 10, json: { state: "queued" } });
    await ctx.pass();
    ctx.runner.putPage = put;
    ctx.archive()._internal.store().updatePart("conv1", 1, { pendingMarkdown: null, pendingHash: null, requestId: null });
    ctx.asOlderVersion();
    ctx.messages.splice(0, 1);
    ctx.archive().retry();
    await ctx.pass();
    expect(ctx.savedMessages()).toEqual(saved);
    ctx.say();
    await ctx.pass();
    expect(ctx.savedMessages()).toEqual([...saved, 3]);
    expect(ctx.conversation()).toMatchObject({ state: "idle" });
  });

  // A page waiting to be sent again whose first message the engine no longer
  // has, so the page is the only copy of it.
  const withStoredPage = async (secondText) => {
    ctx = setup({ count: 3, chars: 1024 });
    ctx.messages[1].text = secondText;
    const put = ctx.runner.putPage;
    const sent = [];
    ctx.runner.putPage = async (page) => (sent.push(page), { exitCode: 75, json: { code: "gbrain_busy" } });
    await ctx.pass();
    ctx.runner.putPage = async (page) => (sent.push(page), put(page));
    ctx.messages.splice(0, 1);
    ctx.advance(60 * 60 * 1000);
    return sent;
  };

  it("a stored page is sent again as it was, under the same request id, while the secrets are the same", async () => {
    const sent = await withStoredPage("Message 2: nothing to hide.");
    await ctx.tick();
    expect(sent).toHaveLength(2);
    expect(sent[1]).toEqual(sent[0]);
    expect(ctx.conversation()).toMatchObject({ state: "idle" });
  });

  it.each([
    ["an encoded copy", "between two passes", kLateEncoded],
    ["a plain copy", "between two passes", kLateValue],
    ["an encoded copy", "during the pass", kLateEncoded],
  ])("a stored page with %s of a secret that appeared %s is masked again and saved, not sent as it was or parked", async (_label, when, copy) => {
    const sent = await withStoredPage("It is " + copy + ".");
    if (when === "between two passes") addLateSecret();
    else {
      const masked = ctx.maskedTexts.length;
      ctx.onMask = () => ctx.maskedTexts.length === masked + 2 && addLateSecret();
    }
    await ctx.tick();
    expect(sent).toHaveLength(2);
    expect(sent[1].markdown).not.toContain(copy);
    expect(sent[1].requestId).not.toBe(sent[0].requestId);
    expect(ctx.savedMessages()).toEqual([1, 3]);
    expect(ctx.pages.get(partSlugOf(1))).toMatch(/^### .* · @capy-peer \(peer\)\n\n\x60\x60\x60text\n.+\n\x60\x60\x60$/m);
    expect(ctx.conversation()).toMatchObject({ state: "idle", code: null });
    ctx.say();
    await ctx.pass();
    expect(ctx.savedMessages()).toEqual([1, 3, 4]);
  });

  it("a stored page that needs the page's revision first is checked again before its second put", async () => {
    const sent = await withStoredPage("It is " + kLateEncoded + ".");
    ctx.archive()._internal.store().updatePart("conv1", 1, { savedHash: "an-earlier-page", savedEntries: 0 });
    const put = ctx.runner.putPage;
    ctx.runner.putPage = async (page) => {
      if (sent.length > 1) return put(page);
      sent.push(page);
      return { exitCode: 1, json: { code: "revision_required" } };
    };
    ctx.runner.getPage = async () => {
      addLateSecret();
      return { exitCode: 0, json: { revision: "rev-found", frontmatter: { conversation_id: "conv1" }, compiled_truth: "" } };
    };
    await ctx.tick();
    expect(sent).toHaveLength(3);
    expect(sent[2].markdown).not.toContain(kLateEncoded);
    expect(sent[2].requestId).not.toBe(sent[1].requestId);
    expect(ctx.savedMessages()).toEqual([1, 3]);
  });

  it("stopped before its first put, with retention taking a message meanwhile, it still starts at the first page", async () => {
    ctx = setup(kLong);
    const store = ctx.archive()._internal.store();
    const upsertPart = store.upsertPart;
    store.upsertPart = (row) => {
      upsertPart(row);
      if (row.part === 4) ctx.archive().stop();
    };
    await ctx.pass();
    expect(ctx.events).toEqual([]);
    ctx.restart();
    expect(ctx.parts().map((row) => row.entryIds.length)).toEqual([4, 4, 4, 2]);
    ctx.messages.splice(0, 1);
    await ctx.pass();
    expect([...ctx.pages.keys()]).toEqual([1, 2, 3, 4].map(partSlugOf));
    expect(ctx.savedMessages()).toEqual(range(2, 14));
  });

  it("stopped while a put answers revision_required, it does not read the page until the next start", async () => {
    ctx = setup(kLong);
    let reads = 0;
    ctx.runner.getPage = async () => ((reads += 1), { exitCode: 1, json: null });
    const put = ctx.runner.putPage;
    ctx.runner.putPage = async () => {
      ctx.archive().stop();
      return { exitCode: 1, json: { code: "revision_required" } };
    };
    await ctx.pass();
    expect(reads).toBe(0);
    ctx.runner.putPage = put;
    ctx.restart();
    await ctx.tick();
    expect(ctx.savedMessages()).toEqual(range(1, 14));
    expect(ctx.warnings).toEqual([]);
  });

  it("a first put that was busy, then a lost archive.db's page and retention: what the page holds is booked to it and only the rest is saved", async () => {
    ctx = setup({ count: 5, chars: 60 * 1024 });
    await ctx.pass();
    const found = ctx.pages.get(partSlugOf(1));
    ctx.cleanup();
    ctx = setup({ count: 5, chars: 60 * 1024 });
    const put = ctx.runner.putPage;
    ctx.runner.putPage = async () => ({ exitCode: 75, json: { code: "gbrain_busy" } });
    await ctx.pass();
    ctx.runner.putPage = async (page) => (page.slug === partSlugOf(1) ? { exitCode: 1, json: { code: "revision_required" } } : put(page));
    ctx.runner.getPage = async () => ({ exitCode: 0, json: { revision: "rev-found", frontmatter: { conversation_id: "conv1" }, compiled_truth: found } });
    ctx.messages.splice(0, 1);
    ctx.advance(60 * 60 * 1000);
    await ctx.tick();
    expect(ctx.parts().map((row) => [row.part, row.frozen, row.entryIds])).toEqual([
      [1, true, ["m:2", "m:3", "m:4"]],
      [2, false, ["m:5"]],
    ]);
    expect(ctx.savedMessages()).toEqual([5]);
  });
});
