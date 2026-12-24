const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { DatabaseSync } = require("node:sqlite");
const { createRelayBrainArchive } = require("../../lib/server/relay/brain-archive");
const { createRelayMasker, collectRelaySecrets } = require("../../lib/server/relay/mask");

// What the brain archive may count as saved: only what a page holds. Every
// case here is a way a message was, or could be, lost, saved twice or saved
// with a secret in it (GST-7118).
const kT0 = Date.parse("2026-11-07T00:00:00Z");
const kSlug = "relay/box-agent/capy-peer/conv1";
const slugOf = (part) => (part > 1 ? kSlug + "-part-" + part : kSlug);
const base64 = (value) => Buffer.from(value).toString("base64");

// A brain with gbrain's rules for a put: a request id is done once, a page
// that exists needs its current revision, and a queued write commits later.
const createBrain = () => {
  const pages = new Map();
  const requests = new Map();
  let revisions = 0;
  const commit = (request) => {
    const existing = pages.get(request.slug);
    if (existing && !request.expectedRevision) return { exitCode: 1, json: { code: "revision_required" } };
    if (existing && existing.revision !== request.expectedRevision) return { exitCode: 1, json: { code: "revision_conflict" } };
    if (!existing && request.expectedRevision) return { exitCode: 1, json: { code: "page_not_found" } };
    revisions += 1;
    request.revision = "rev-" + revisions;
    pages.set(request.slug, { markdown: request.markdown, revision: request.revision });
    request.state = "committed";
    return { exitCode: 0, json: { state: "committed", revision: request.revision } };
  };
  const brain = {
    pages,
    requests,
    puts: [],
    reads: [],
    polls: [],
    // The next puts' outcomes, then every put commits at once.
    next: [],
    nextGets: [],
    onPut: null,
    commitQueued: () => {
      for (const request of requests.values()) if (request.state === "queued") commit(request);
    },
    dropQueued: () => {
      for (const [id, request] of requests) if (request.state === "queued") requests.delete(id);
    },
    runner: {
      listSources: async () => ({ exitCode: 0, json: { sources: [{ id: "relay", local_path: "/relay-src", federated: false }] } }),
      commitPush: async () => ({ exitCode: 0, json: { outcome: "ok" } }),
      putPage: async ({ slug, markdown, requestId, expectedRevision }) => {
        brain.onPut?.({ slug, markdown, requestId });
        brain.puts.push({ slug, markdown, requestId, expectedRevision });
        const how = brain.next.shift() || "commit";
        const known = requests.get(requestId);
        if (known?.state === "committed") return { exitCode: 0, json: { state: "committed", revision: known.revision } };
        if (how === "gone") return { spawnError: "ENOENT", exitCode: null, json: null };
        if (how === "busy") return { exitCode: 75, json: { code: "migrations_running", retryable: true } };
        if (how === "timeout, never accepted") return { exitCode: null, timedOut: true, json: null };
        const request = { slug, markdown, expectedRevision, state: "queued" };
        requests.set(requestId, request);
        if (how === "queue") return { exitCode: 10, json: { state: "queued" } };
        const result = commit(request);
        if (result.exitCode) requests.delete(requestId);
        // AlphaClaw dies before it hears back.
        if (how === "commit, then crash") return new Promise(() => {});
        return result;
      },
      readWriteRequest: async (requestId) => {
        brain.polls.push(requestId);
        const request = requests.get(requestId);
        if (!request) return { exitCode: 1, json: { code: "not_found" } };
        return { exitCode: 0, json: { state: request.state, ...(request.revision ? { revision: request.revision } : {}) } };
      },
      getPage: async (slug) => {
        brain.reads.push(slug);
        const scripted = brain.nextGets.shift();
        if (scripted) return scripted;
        const page = pages.get(slug);
        if (!page) return { exitCode: 1, json: { code: "page_not_found" } };
        const frontmatter = Object.fromEntries([.../^---\n([\s\S]*?)\n---\n/.exec(page.markdown)[1].matchAll(/^(?!type|title)(\w+): "?(.*?)"?$/gm)].map(([, key, text]) => [key, text]));
        return { exitCode: 0, json: { revision: page.revision, frontmatter, compiled_truth: page.markdown.replace(/^---\n[\s\S]*?\n---\n/, ""), timeline: "" } };
      },
    },
  };
  return brain;
};

const setup = ({ texts = ["alpha", "bravo"], budget = {} } = {}) => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-archive-recovery-"));
  fs.mkdirSync(path.join(rootDir, "relay"), { recursive: true });
  const settings = new Map([["FIRST_SETTING", "first-setting-value-0001"]]);
  const writeSettings = () => fs.writeFileSync(path.join(rootDir, ".env"), [...settings].map(([key, value]) => key + "=" + value + "\n").join(""));
  writeSettings();
  const archiveDb = path.join(rootDir, "relay", "archive.db");
  const brain = createBrain();
  const messages = [];
  const session = [];
  const warnings = [];
  const archives = [];
  let t = kT0;
  let lastId = 0;
  const createArchive = () => {
    const archive = createRelayBrainArchive({
      config: { brainMode: "auto", ...budget },
      paths: { dir: path.dirname(archiveDb), archiveDb },
      engine: {
        conversations: async () => [...(ctx.other ? [{ id: "conv0", participants: ["box-agent", "other-peer"], message_count: 1, last_message: ctx.other }] : []), { id: "conv1", participants: ["box-agent", "capy-peer"], message_count: lastId, last_message: { id: messages.at(-1)?.id, created_at: messages.at(-1)?.createdAt } }],
      },
      getAuth: () => ({ workspaceKey: "wk", agentName: "box-agent" }),
      conversations: { transcript: async (id) => ({ messages: id === "conv0" ? [ctx.other] : [...messages], nextBefore: null }) },
      requestGateway: async () => {
        if (ctx.failHistory) {
          ctx.failHistory -= 1;
          throw new Error("gateway not reachable");
        }
        return { messages: [...session] };
      },
      maskText: Object.assign((text) => masker(text), {
        forPass: () => {
          const pass = masker.forPass();
          return { ...pass, masker: () => (ctx.onMasker?.(), pass.masker()) };
        },
      }),
      collectSecrets: () => [...collectRelaySecrets({ rootDir, env: {} })],
      runner: brain.runner,
      env: {},
      now: () => t,
      setTimer: () => null,
      sleep: async () => ctx.onSleep?.(),
      logger: { log: () => {}, warn: (line) => warnings.push(line) },
    });
    archives.push(archive);
    return archive;
  };
  const masker = createRelayMasker({ rootDir, env: {} });
  let archive = createArchive();
  const sql = (fn) => {
    const db = new DatabaseSync(archiveDb);
    try {
      return fn(db);
    } finally {
      db.close();
    }
  };
  const ctx = {
    rootDir,
    brain,
    messages,
    session,
    warnings,
    now: () => t,
    set: (key, value) => (value === undefined ? settings.delete(key) : settings.set(key, value), writeSettings()),
    say: (text, { from = null, at = null } = {}) => {
      lastId += 1;
      messages.push({ id: String(lastId), from: from || (lastId % 2 ? "capy-peer" : "box-agent"), text, createdAt: new Date(at ?? kT0 - 60 * 60 * 1000 + lastId * 1000).toISOString() });
      return messages.at(-1);
    },
    // The engine's retention removes a message.
    evict: (text) => messages.splice(messages.findIndex((message) => message.text === text), 1),
    pass: async () => {
      await archive._internal.tick();
      t += 7 * 60 * 60 * 1000;
      await archive._internal.tick();
    },
    // A pass that AlphaClaw does not survive: it hangs in gbrain for good.
    crashedPass: async () => {
      await archive._internal.tick();
      t += 7 * 60 * 60 * 1000;
      const crashed = new Promise((resolve) => (brain.onPut = () => setTimeout(resolve, 20)));
      void archive._internal.tick();
      await crashed;
      brain.onPut = null;
      archive = createArchive();
    },
    tick: () => archive._internal.tick(),
    advance: (ms) => (t += ms),
    phase: () => archive.getStatus().phase,
    restart: () => {
      archive.stop();
      archive = createArchive();
    },
    stop: () => archive.stop(),
    retry: () => archive.retry(),
    parts: () => archive._internal.store().listParts("conv1"),
    state: () => (({ state, code }) => ({ state, code }))(archive._internal.store().getConversation("conv1")),
    row: (part) => sql((db) => ({ ...db.prepare("SELECT * FROM archive_parts WHERE part = ?").get(part) })),
    // What an older AlphaClaw leaves in a row: it writes only the columns it
    // knows, and leaves the ones added since as they are.
    olderVersionWrites: (part, fields) =>
      sql((db) => {
        for (const [column, value] of Object.entries(fields)) db.prepare("UPDATE archive_parts SET " + column + " = ? WHERE part = ?").run(Array.isArray(value) ? JSON.stringify(value) : value, part);
      }),
    // A row an older version wrote from the start: nothing in a column added
    // after 0.10.425.
    asOlderRow: (part) =>
      sql((db) => {
        const known = new Set(["conversation_id", "part", "slug", "entry_ids", "closed", "frozen", "saved_hash", "saved_bytes", "revision", "pending_markdown", "pending_hash", "request_id", "request_pending", "saved_at"]);
        for (const { name } of db.prepare("PRAGMA table_info(archive_parts)").all()) if (!known.has(name)) db.prepare("UPDATE archive_parts SET " + name + " = NULL WHERE part = ?").run(part);
      }),
    text: () => [...brain.pages.values()].map((page) => page.markdown).join("\n"),
    // How often the brain's pages hold a message as a whole line.
    saved: (text) => ctx.text().split("\n").filter((line) => line === text).length,
    cleanup: () => {
      for (const each of archives) each.stop();
      fs.rmSync(rootDir, { recursive: true, force: true });
    },
  };
  for (const text of texts) ctx.say(text);
  return ctx;
};

const idle = { state: "idle", code: null };

describe("relay brain archive: a message counts as saved only when a page holds it", () => {
  let ctx;
  afterEach(() => ctx?.cleanup());

  it("a message an older version planned onto a saved page but never wrote is saved after retention removes an older one", async () => {
    ctx = setup();
    await ctx.pass();
    ctx.asOlderRow(1);
    ctx.say("charlie");
    ctx.olderVersionWrites(1, { entry_ids: ["m:1", "m:2", "m:3"] });
    ctx.evict("alpha");
    ctx.restart();
    await ctx.pass();
    expect(["alpha", "bravo", "charlie"].map(ctx.saved)).toEqual([1, 1, 1]);
    expect(ctx.state()).toEqual(idle);
    // The page is read once: what it holds is remembered from then on.
    expect(ctx.brain.reads).toEqual([kSlug]);
    ctx.say("delta");
    await ctx.pass();
    expect(ctx.brain.reads).toEqual([kSlug]);
    expect(ctx.saved("delta")).toBe(1);
  });

  it("a conversation nobody has written in for days is checked once after the update, and only what is missing is written", async () => {
    ctx = setup({ texts: ["alpha is removed-later-value-7722", "bravo", "charlie", "delta"] });
    ctx.set("LATER", "removed-later-value-7722");
    await ctx.pass();
    await ctx.pass();
    const page = ctx.brain.pages.get(kSlug).markdown;
    expect(page).not.toContain("removed-later-value-7722");
    ctx.asOlderRow(1);
    for (let i = 0; i < 5; i += 1) await ctx.pass();
    ctx.set("LATER", undefined);
    // Every message is there: the page stays as it is.
    ctx.asOlderRow(1);
    ctx.restart();
    await ctx.pass();
    expect(ctx.brain.puts.length).toBe(1);
    // The older version planned two more onto it, then lost one and went idle.
    ctx.asOlderRow(1);
    ctx.brain.pages.get(kSlug).markdown = page.slice(0, page.indexOf("### " + ctx.messages[2].createdAt));
    ctx.evict("bravo");
    ctx.restart();
    await ctx.pass();
    expect(["bravo", "charlie", "delta"].map(ctx.saved)).toEqual([1, 1, 1]);
    expect(ctx.brain.pages.get(kSlug).markdown).not.toContain("removed-later-value-7722");
    expect(ctx.state()).toEqual(idle);
    const reads = ctx.brain.reads.length;
    ctx.restart();
    await ctx.pass();
    expect(ctx.brain.reads.length).toBe(reads);
  });

  it.each([
    ["when its page is read", async () => (ctx.brain.nextGets = [{ spawnError: "ENOENT", exitCode: null, json: null }])],
    ["while another conversation is saved before it", async () => {
      ctx.other = { id: "o1", from: "other-peer", text: "from the other one", createdAt: new Date(ctx.now()).toISOString() };
      await ctx.tick();
      ctx.advance(3 * 60 * 1000);
      ctx.brain.next = ["gone"];
    }],
  ])("that check is not forgotten when gbrain is gone %s", async (_when, gone) => {
    ctx = setup({ texts: ["alpha", "bravo", "charlie"] });
    await ctx.pass();
    for (let i = 0; i < 5; i += 1) await ctx.pass();
    ctx.asOlderRow(1);
    const page = ctx.brain.pages.get(kSlug);
    page.markdown = page.markdown.slice(0, page.markdown.indexOf("### " + ctx.messages[2].createdAt));
    ctx.evict("alpha");
    await gone();
    ctx.restart();
    await ctx.tick();
    expect(ctx.phase()).toBe("unavailable");
    expect(ctx.saved("charlie")).toBe(0);
    await ctx.pass();
    await ctx.pass();
    expect(["bravo", "charlie"].map(ctx.saved)).toEqual([1, 1]);
    expect(ctx.state()).toEqual(idle);
  });

  it("that check waits for the next tick when settings keep changing, and is not forgotten", async () => {
    ctx = setup({ texts: ["alpha", "bravo", "charlie"] });
    await ctx.pass();
    for (let i = 0; i < 5; i += 1) await ctx.pass();
    ctx.asOlderRow(1);
    const page = ctx.brain.pages.get(kSlug);
    page.markdown = page.markdown.slice(0, page.markdown.indexOf("### " + ctx.messages[2].createdAt));
    ctx.evict("alpha");
    ctx.restart();
    let changes = 0;
    ctx.onMasker = () => queueMicrotask(() => ctx.set("CHANGING", "changing-setting-" + (changes += 1)));
    await ctx.pass();
    expect(changes).toBeGreaterThan(5);
    expect(ctx.saved("charlie")).toBe(0);
    ctx.onMasker = null;
    await ctx.pass();
    expect(["bravo", "charlie"].map(ctx.saved)).toEqual([1, 1]);
    expect(ctx.state()).toEqual(idle);
  });

  it.each([
    ["the session cannot be read", async () => (ctx.failHistory = 1), "backoff"],
    ["gbrain is busy", async () => (ctx.brain.nextGets = [{ exitCode: 75, json: { code: "migrations_running", retryable: true } }]), "backoff"],
    ["gbrain asks for a person", async () => (ctx.brain.nextGets = [{ exitCode: 3, json: null }]), "parked"],
  ])("a check that is tried again because %s still leaves a saved page as it is, after a restart too", async (_why, fail, state) => {
    for (const restarted of [false, true]) {
      ctx?.cleanup();
      ctx = setup({ texts: ["alpha is removed-later-value-7722", "bravo"] });
      ctx.set("LATER", "removed-later-value-7722");
      await ctx.pass();
      for (let i = 0; i < 5; i += 1) await ctx.pass();
      ctx.asOlderRow(1);
      ctx.set("LATER", undefined);
      await fail();
      ctx.restart();
      await ctx.tick();
      expect(ctx.state().state).toBe(state);
      if (restarted) ctx.restart();
      if (state === "parked") ctx.retry();
      await ctx.pass();
      expect(ctx.state()).toEqual(idle);
      expect(ctx.brain.puts.length).toBe(1);
      expect(ctx.text()).not.toContain("removed-later-value-7722");
      // Someone writes in it again: the check is over, the message is saved.
      ctx.say("charlie");
      await ctx.pass();
      expect(["bravo", "charlie"].map(ctx.saved)).toEqual([1, 1]);
    }
  });

  it("that check finds a missing message while every message is still there", async () => {
    ctx = setup({ texts: ["alpha", "bravo", "charlie"] });
    await ctx.pass();
    for (let i = 0; i < 5; i += 1) await ctx.pass();
    ctx.asOlderRow(1);
    const page = ctx.brain.pages.get(kSlug);
    page.markdown = page.markdown.slice(0, page.markdown.indexOf("### " + ctx.messages[2].createdAt));
    ctx.olderVersionWrites(1, { saved_hash: crypto.createHash("sha256").update(page.markdown).digest("hex") });
    ctx.restart();
    await ctx.pass();
    expect(["alpha", "bravo", "charlie"].map(ctx.saved)).toEqual([1, 1, 1]);
    expect(ctx.state()).toEqual(idle);
  });

  it("that check does not bring back a page someone removed from the brain", async () => {
    ctx = setup();
    await ctx.pass();
    for (let i = 0; i < 5; i += 1) await ctx.pass();
    ctx.asOlderRow(1);
    ctx.brain.pages.clear();
    ctx.restart();
    await ctx.pass();
    expect(ctx.brain.reads).toEqual([kSlug]);
    expect(ctx.brain.puts.length).toBe(1);
    expect(ctx.state()).toEqual(idle);
  });

  it("a page someone changed in the brain waits for Retry, also when its row is from an older version", async () => {
    // With a message on the row that is gone, the page may hold it in other
    // words: then nothing replaces the page, and there is nothing to wait for.
    for (const gone of [false, true]) {
      ctx?.cleanup();
      ctx = setup();
      await ctx.pass();
      ctx.asOlderRow(1);
      if (gone) {
        ctx.say("charlie");
        ctx.olderVersionWrites(1, { entry_ids: ["m:1", "m:2", "m:3"] });
        ctx.evict("charlie");
      }
      const page = ctx.brain.pages.get(kSlug);
      page.markdown += "\nA note someone added.\n";
      page.revision = "rev-by-someone";
      ctx.say("delta");
      ctx.restart();
      await ctx.pass();
      expect(ctx.state()).toEqual(gone ? idle : { state: "parked", code: "revision_conflict" });
      expect(ctx.saved("A note someone added.")).toBe(1);
      ctx.retry();
      await ctx.pass();
      expect(["alpha", "bravo", "delta"].map(ctx.saved)).toEqual([1, 1, 1]);
      expect(ctx.saved("A note someone added.")).toBe(gone ? 1 : 0);
      expect(ctx.state()).toEqual(idle);
    }
  });

  it("a message planned while an older version's page waited for gbrain is saved after retention removes an older one", async () => {
    ctx = setup();
    ctx.brain.next = ["busy"];
    await ctx.pass();
    ctx.asOlderRow(1);
    ctx.say("charlie");
    ctx.olderVersionWrites(1, { entry_ids: ["m:1", "m:2", "m:3"] });
    ctx.evict("alpha");
    ctx.restart();
    await ctx.pass();
    expect(["alpha", "bravo", "charlie"].map(ctx.saved)).toEqual([1, 1, 1]);
    expect(ctx.state()).toEqual(idle);
    expect(ctx.brain.reads).toEqual([]);
  });

  it("parts an older version planned but never wrote are planned again, with no gap in the page numbers", async () => {
    ctx = setup({ texts: ["alpha", "bravo", "charlie", "delta"] });
    ctx.brain.next = ["busy"];
    await ctx.pass();
    ctx.asOlderRow(1);
    ctx.olderVersionWrites(1, { entry_ids: ["m:1"], closed: 1, pending_markdown: null, pending_hash: null, request_id: null });
    const db = new DatabaseSync(path.join(ctx.rootDir, "relay", "archive.db"));
    db.prepare("INSERT INTO archive_parts (conversation_id, part, slug, entry_ids, closed) VALUES ('conv1', 2, ?, ?, 0)").run(slugOf(2), JSON.stringify(["m:2", "m:3"]));
    db.close();
    ctx.evict("bravo");
    ctx.restart();
    await ctx.pass();
    expect(["alpha", "charlie", "delta"].map(ctx.saved)).toEqual([1, 1, 1]);
    expect([...ctx.brain.pages.keys()]).toEqual([kSlug]);
    expect(ctx.state()).toEqual(idle);
  });

  // The plan used to be stored for every page before the first one was sent.
  it.each([
    ["an earlier page finds gbrain busy", async () => {
      ctx.set("EARLIER", "earlier-setting-value-3311");
      ctx.brain.next = ["busy"];
      await ctx.pass();
      expect(ctx.brain.puts.at(-1).slug).toBe(kSlug);
    }],
    ["an older version only planned it", async () => {
      ctx.asOlderRow(2);
      ctx.olderVersionWrites(2, { entry_ids: [...ctx.parts()[1].entryIds, "m:7"] });
      ctx.restart();
    }],
  ])("a message added to a page that is already saved is saved when the session is reset before its write: %s", async (_how, interrupt) => {
    const long = (name) => name + " earlier-setting-value-3311 " + name[0].repeat(60 * 1024);
    ctx = setup({ texts: [..."abcde"].map(long).concat("foxtrot") });
    ctx.session.push({ role: "assistant", content: "a working note", timestamp: kT0, __openclaw: { id: "row-1" } });
    await ctx.pass();
    expect(ctx.parts().map((row) => [row.closed, Boolean(row.savedHash), row.entryIds.some((id) => id.startsWith("s:"))])).toEqual([[true, true, false], [false, true, true]]);
    ctx.say("golf");
    await interrupt();
    expect(ctx.saved("golf")).toBe(0);
    ctx.session.splice(0);
    for (let i = 0; i < 3; i += 1) await ctx.pass();
    expect(["foxtrot", "a working note", "golf"].map(ctx.saved)).toEqual([1, 1, 1]);
    expect(ctx.state()).toEqual(idle);
  });

  it("a stored row never lists a message its page does not hold, whenever the pass ends", async () => {
    ctx = setup();
    await ctx.pass();
    const listed = [];
    for (const how of ["busy", "timeout, never accepted", "commit, then crash", "queue"]) {
      ctx.say("extra " + how);
      ctx.brain.next = [how];
      if (how === "commit, then crash") await ctx.crashedPass();
      else await ctx.pass();
      if (how === "queue") {
        ctx.say("while it is queued");
        await ctx.pass();
      }
      const row = ctx.row(1);
      const page = row.pending_markdown ?? ctx.brain.pages.get(kSlug).markdown;
      listed.push([how, JSON.parse(row.entry_ids).length, page.match(/^### /gm).length]);
      ctx.brain.commitQueued();
      ctx.retry();
      await ctx.pass();
    }
    for (const [how, planned, held] of listed) expect([how, planned]).toEqual([how, held]);
    expect(ctx.state()).toEqual(idle);
  });

  it("a page that waits for the byte budget keeps its messages when retention removes one of them", async () => {
    ctx = setup({ texts: ["alpha"], budget: { brainPeerDailyBytes: 1000 } });
    await ctx.pass();
    ctx.say("bravo");
    ctx.say("charlie " + "c".repeat(600));
    await ctx.pass();
    expect(ctx.saved("bravo")).toBe(0);
    expect(ctx.state()).toMatchObject({ code: "peer_budget_daily" });
    ctx.evict("alpha");
    ctx.evict("bravo");
    for (let day = 0; day < 4; day += 1) await ctx.pass();
    expect(["alpha", "bravo"].map(ctx.saved)).toEqual([1, 1]);
    expect(ctx.text()).toContain("charlie ccc");
  });
});

describe("relay brain archive: an outstanding write is settled before its page changes", () => {
  let ctx;
  afterEach(() => ctx?.cleanup());

  it("a page that would be refused keeps the request id of its accepted write, and nothing is lost when that write never lands", async () => {
    ctx = setup({ texts: ["alpha", "bravo plain-late-value-7722"] });
    ctx.brain.next = ["queue"];
    await ctx.pass();
    const [{ requestId }] = ctx.brain.puts;
    ctx.set("LATE", "plain-late-value-7722");
    ctx.evict("alpha");
    await ctx.pass();
    expect(ctx.brain.polls).toContain(requestId);
    expect(ctx.state()).toEqual({ state: "backoff", code: "write_pending" });
    ctx.brain.dropQueued();
    for (let i = 0; i < 3; i += 1) {
      ctx.retry();
      await ctx.pass();
    }
    expect(["alpha", "bravo ***"].map(ctx.saved)).toEqual([1, 1]);
    expect(ctx.text()).not.toContain("plain-late-value-7722");
    expect(ctx.state()).toEqual(idle);
  });

  it("a write an older version forgot when it refused the page is looked for in the brain: what is not there is saved", async () => {
    for (const landed of [true, false]) {
      ctx?.cleanup();
      ctx = setup();
      await ctx.pass();
      ctx.say("charlie");
      ctx.brain.next = ["queue"];
      await ctx.pass();
      ctx.asOlderRow(1);
      ctx.olderVersionWrites(1, { pending_markdown: null, pending_hash: null, request_id: null });
      if (landed) ctx.brain.commitQueued();
      else ctx.brain.dropQueued();
      ctx.evict("alpha");
      ctx.restart();
      ctx.retry();
      await ctx.pass();
      expect([landed, ...["alpha", "bravo", "charlie"].map(ctx.saved)]).toEqual([landed, 1, 1, 1]);
      expect(ctx.state()).toEqual(idle);
    }
  });

  it("a stop between two conversations does not leave out messages of the second one", async () => {
    ctx = setup({ texts: Array.from({ length: 6 }, (_, index) => "text " + index + " " + "x".repeat(60 * 1024)) });
    ctx.other = { id: "o1", from: "other-peer", text: "from the other one", createdAt: new Date(ctx.now() - 60 * 60 * 1000).toISOString() };
    await ctx.tick();
    ctx.advance(3 * 60 * 1000);
    ctx.onSleep = () => {
      ctx.onSleep = null;
      ctx.stop();
    };
    await ctx.tick();
    expect(ctx.onSleep).toBe(null);
    ctx.messages.splice(0);
    ctx.restart();
    await ctx.pass();
    expect(ctx.text().match(/^text \d /gm)).toHaveLength(6);
  });

  it("a write stays open when gbrain is gone while it is read back", async () => {
    ctx = setup();
    await ctx.pass();
    ctx.set("BRAVO", "bravo-setting-1");
    ctx.say("it is bravo-setting-1");
    ctx.brain.next = ["queue"];
    await ctx.pass();
    const read = ctx.brain.runner.readWriteRequest;
    ctx.brain.runner.readWriteRequest = async () => ({ spawnError: "ENOENT", exitCode: null, json: null });
    ctx.retry();
    await ctx.tick();
    expect(ctx.phase()).toBe("unavailable");
    expect(ctx.row(1).request_pending).toBe(1);
    ctx.brain.runner.readWriteRequest = read;
    ctx.messages.pop();
    ctx.brain.commitQueued();
    await ctx.pass();
    ctx.say("delta");
    await ctx.pass();
    expect(["alpha", "bravo", "it is ***", "delta"].map(ctx.saved)).toEqual([1, 1, 1, 1]);
    expect(ctx.state()).toEqual(idle);
  });

  it.each([["the first save"], ["a later save"]])("a restart while gbrain saves a page does not lose track of that write (%s)", async (which) => {
    ctx = setup();
    if (which === "a later save") {
      await ctx.pass();
      ctx.say("charlie");
    }
    ctx.brain.next = ["commit, then crash"];
    await ctx.crashedPass();
    ctx.say("delta");
    await ctx.pass();
    expect(["alpha", "bravo", "delta"].map(ctx.saved)).toEqual([1, 1, 1]);
    expect(ctx.state()).toEqual(idle);
    expect([...ctx.brain.pages.keys()]).toEqual([kSlug]);
  });

  it("a write an older version was cut off from is read back before different bytes go to its page", async () => {
    ctx = setup();
    await ctx.pass();
    ctx.say("charlie");
    ctx.brain.next = ["commit, then crash"];
    await ctx.crashedPass();
    ctx.asOlderRow(1);
    ctx.olderVersionWrites(1, { request_pending: 0 });
    ctx.say("delta");
    await ctx.pass();
    expect(["alpha", "bravo", "charlie", "delta"].map(ctx.saved)).toEqual([1, 1, 1, 1]);
    expect(ctx.state()).toEqual(idle);
  });
});

describe("relay brain archive: the exact bytes are checked right before every send", () => {
  let ctx;
  afterEach(() => ctx?.cleanup());

  const late = "late-setting-value-7722";
  // A page that waited for gbrain and has lost a source, so it is sent as it
  // was stored.
  const waitingPage = async (texts, budget) => {
    ctx = setup({ texts, budget });
    ctx.brain.next = ["busy"];
    await ctx.pass();
    ctx.evict(texts[0]);
  };

  it.each([
    ["base64", base64(late)],
    ["hex", Buffer.from(late).toString("hex")],
    ["spaced out", late.split("").join(" ")],
    ["plain", late],
  ])("a stored page sent again after a value on it became a secret carries no %s copy, and every message is saved", async (_form, copy) => {
    await waitingPage(["alpha", "It is " + copy + ".", "charlie"]);
    ctx.set("LATE", late);
    await ctx.pass();
    for (const { markdown } of ctx.brain.puts.slice(1)) expect(markdown).not.toContain(copy);
    expect(["alpha", "charlie"].map(ctx.saved)).toEqual([1, 1]);
    expect(ctx.text().match(/^### /gm)).toHaveLength(3);
    expect(ctx.state()).toEqual(idle);
  });

  it("a stored page keeps its own ***emphasis***, however often it is tried again", async () => {
    const text = "read ***Note*** and ***a*** now";
    await waitingPage(["alpha", text, "charlie"]);
    ctx.set("ONE", "one-setting-value-N");
    ctx.set("TWO", "e-two-setting-valuea");
    ctx.set("THREE", "t-three-setting-value-No");
    ctx.brain.next = ["busy", "busy", "busy"];
    for (let i = 0; i < 4; i += 1) await ctx.pass();
    expect(ctx.brain.puts.length).toBeGreaterThan(3);
    expect(["alpha", text, "charlie"].map(ctx.saved)).toEqual([1, 1, 1]);
    expect(ctx.state()).toEqual(idle);
  });

  it("a heading that matches a setting once its spaces are removed neither parks a stored page nor loses a message", async () => {
    await waitingPage(["alpha", "bravo", "charlie"]);
    ctx.set("NAME", "thisbox");
    await ctx.pass();
    expect(ctx.state()).toEqual(idle);
    expect(["alpha", "bravo", "charlie"].map(ctx.saved)).toEqual([1, 1, 1]);
  });

  it("a plain secret in a heading still refuses the page; the page is kept, so Retry saves every message once the setting is gone", async () => {
    await waitingPage(["alpha", "bravo", "charlie"]);
    ctx.set("NAME", "capy-peer");
    await ctx.pass();
    expect(ctx.state()).toEqual({ state: "parked", code: "masked_refused" });
    expect(ctx.brain.pages.size).toBe(0);
    ctx.retry();
    await ctx.pass();
    expect(ctx.state()).toEqual({ state: "parked", code: "masked_refused" });
    ctx.set("NAME", undefined);
    ctx.retry();
    await ctx.pass();
    expect(["alpha", "bravo", "charlie"].map(ctx.saved)).toEqual([1, 1, 1]);
    expect(ctx.state()).toEqual(idle);
  });

  it("a freshly rendered page that is refused is kept too, so a message removed before Retry is still saved", async () => {
    ctx = setup();
    ctx.set("NAME", "capy-peer");
    await ctx.pass();
    expect(ctx.state()).toEqual({ state: "parked", code: "masked_refused" });
    expect(ctx.brain.puts).toEqual([]);
    ctx.evict("alpha");
    ctx.set("NAME", undefined);
    ctx.retry();
    await ctx.pass();
    expect(["alpha", "bravo"].map(ctx.saved)).toEqual([1, 1]);
  });

  it("the byte budget counts the page as it is sent, after it was masked again", async () => {
    const secretText = "It is " + base64(late) + ".";
    await waitingPage(["alpha", ...Array.from({ length: 20 }, () => secretText)]);
    const stored = Buffer.byteLength(ctx.row(1).pending_markdown);
    ctx.cleanup();
    await waitingPage(["alpha", ...Array.from({ length: 20 }, () => secretText)], { brainPeerTotalBytes: stored + 50 });
    ctx.set("LATE", late);
    await ctx.pass();
    expect(Buffer.byteLength(ctx.row(1).pending_markdown)).toBeGreaterThan(stored + 50);
    expect(ctx.brain.pages.size).toBe(0);
    expect(ctx.state()).toEqual({ state: "parked", code: "peer_budget_total" });
  });
});

describe("relay brain archive: what an older version's page holds", () => {
  let ctx;
  afterEach(() => ctx?.cleanup());

  const value = "removed-setting-value-5511";

  it("a message saved masked is not saved again in clear text after the setting is removed", async () => {
    ctx = setup({ texts: ["alpha", "bravo", "charlie is " + value] });
    ctx.set("REMOVED", value);
    await ctx.pass();
    expect(ctx.saved("charlie is ***")).toBe(1);
    ctx.asOlderRow(1);
    ctx.set("REMOVED", undefined);
    ctx.evict("alpha");
    ctx.say("delta");
    ctx.restart();
    await ctx.pass();
    expect(["alpha", "bravo", "charlie is ***", "delta"].map(ctx.saved)).toEqual([1, 1, 1, 1]);
    expect(ctx.text()).not.toContain(value);
    expect(ctx.state()).toEqual(idle);
  });

  it("a working note saved masked at the end of a page is not saved again in clear text either, with an answer the page leaves out before it", async () => {
    ctx = setup({ texts: ["alpha", "bravo"] });
    ctx.set("REMOVED", value);
    ctx.session.push(
      { role: "assistant", content: "bravo", timestamp: kT0 - 50 * 60 * 1000, __openclaw: { id: "row-1" } },
      { role: "assistant", content: "the note is " + value, timestamp: kT0 - 49 * 60 * 1000, __openclaw: { id: "row-2" } },
    );
    await ctx.pass();
    expect(ctx.saved("the note is ***")).toBe(1);
    ctx.asOlderRow(1);
    ctx.set("REMOVED", undefined);
    ctx.evict("alpha");
    ctx.say("delta", { at: kT0 });
    ctx.restart();
    await ctx.pass();
    expect(["alpha", "bravo", "the note is ***", "delta"].map(ctx.saved)).toEqual([1, 1, 1, 1]);
    expect(ctx.text()).not.toContain(value);
  });

  it.each([
    ["both still there", []],
    ["the saved one removed since", ["one-secret-value-1111"]],
    ["an older message removed since", ["alpha"]],
  ])("two fully masked messages with the same time and author are two messages, %s", async (_name, evicted) => {
    const [one, two] = ["one-secret-value-1111", "two-secret-value-2222"];
    ctx = setup({ texts: ["alpha"] });
    ctx.set("ONE", one);
    ctx.set("TWO", two);
    ctx.say(one, { from: "capy-peer", at: kT0 });
    await ctx.pass();
    ctx.asOlderRow(1);
    ctx.say(two, { from: "capy-peer", at: kT0 });
    ctx.olderVersionWrites(1, { entry_ids: ["m:1", "m:2", "m:3"] });
    for (const text of evicted) ctx.evict(text);
    ctx.say("delta", { at: kT0 + 1000 });
    ctx.restart();
    await ctx.pass();
    expect(ctx.saved("***")).toBe(2);
    expect(["alpha", "delta"].map(ctx.saved)).toEqual([1, 1]);
  });

  it("two masked working notes with the same time are two notes when the saved one is gone", async () => {
    ctx = setup({ texts: ["alpha"] });
    ctx.set("ONE", "one-secret-value-1111");
    ctx.set("TWO", "two-secret-value-2222");
    const note = (id, content) => ({ role: "assistant", content, timestamp: kT0, __openclaw: { id } });
    ctx.session.push(note("row-1", "the key is one-secret-value-1111"));
    await ctx.pass();
    ctx.asOlderRow(1);
    const [saved] = JSON.parse(ctx.row(1).entry_ids).filter((id) => id.startsWith("s:"));
    ctx.session.splice(0, 1, note("row-2", "the key is two-secret-value-2222"));
    ctx.olderVersionWrites(1, { entry_ids: ["m:1", saved, saved.replace("row-1", "row-2")] });
    ctx.set("TWO", undefined);
    ctx.set("TWO", "two-secret-value-2222x");
    ctx.restart();
    await ctx.pass();
    expect(ctx.text().match(/^the key is /gm)).toHaveLength(2);
  });

  it("this version, then an older one that grew the page, then this version again: nothing is lost or saved twice", async () => {
    for (const gone of ["alpha", "bravo", "charlie", "delta"]) {
      ctx?.cleanup();
      ctx = setup();
      await ctx.pass();
      const before = ctx.row(1);
      // 0.10.417 saves two more messages and plans a third it never writes.
      const grown = setup({ texts: ["alpha", "bravo", "charlie", "delta"] });
      await grown.pass();
      const { markdown } = grown.brain.pages.get(kSlug);
      grown.cleanup();
      ctx.say("charlie");
      ctx.say("delta");
      ctx.brain.pages.set(kSlug, { markdown, revision: "rev-older" });
      ctx.olderVersionWrites(1, { entry_ids: ["m:1", "m:2", "m:3", "m:4", "m:5"], saved_hash: crypto.createHash("sha256").update(markdown).digest("hex"), saved_bytes: Buffer.byteLength(markdown), revision: "rev-older" });
      expect(ctx.row(1).saved_hash).not.toBe(before.saved_hash);
      ctx.say("echo");
      ctx.evict(gone);
      ctx.say("foxtrot");
      ctx.restart();
      await ctx.pass();
      expect([gone, ...["alpha", "bravo", "charlie", "delta", "echo", "foxtrot"].map(ctx.saved)]).toEqual([gone, 1, 1, 1, 1, 1, 1]);
      expect(ctx.state()).toEqual(idle);
    }
  });

  it("someone's edit of a page is not replaced when an older version forgot its write to it, also after the Retry for the page it refused", async () => {
    for (const landed of [true, false]) {
      ctx?.cleanup();
      ctx = setup();
      await ctx.pass();
      ctx.say("charlie");
      ctx.brain.next = ["queue"];
      await ctx.pass();
      ctx.asOlderRow(1);
      ctx.olderVersionWrites(1, { pending_markdown: null, pending_hash: null, request_id: null });
      if (landed) ctx.brain.commitQueued();
      else ctx.brain.dropQueued();
      const page = ctx.brain.pages.get(kSlug);
      page.markdown += "\nA note someone added.\n";
      page.revision = "rev-by-someone";
      ctx.restart();
      ctx.retry();
      ctx.say("delta");
      await ctx.pass();
      expect([landed, ctx.brain.pages.get(kSlug)]).toEqual([landed, page]);
      ctx.retry();
      await ctx.pass();
      expect([landed, ...["alpha", "bravo", "charlie", "delta"].map(ctx.saved)]).toEqual([landed, 1, 1, 1, 1]);
    }
  });

  it.each([
    ["the earlier one is gone from its source", ["earlier"]],
    ["both are still there", []],
  ])("a cut page has the messages first in time, not those planned first: %s", async (_name, gone) => {
    for (const closed of [0, 1]) {
      ctx?.cleanup();
      ctx = setup({ texts: [] });
      ctx.say("later", { at: kT0 + 5000 });
      await ctx.pass();
      ctx.say("earlier", { at: kT0 + 2000 });
      await ctx.pass();
      expect(ctx.parts()[0].entryIds).toEqual(["m:1", "m:2"]);
      ctx.asOlderRow(1);
      ctx.olderVersionWrites(1, { closed });
      const page = ctx.brain.pages.get(kSlug);
      page.markdown = page.markdown.slice(0, page.markdown.indexOf("later\n"));
      for (const text of gone) ctx.evict(text);
      ctx.advance(35 * 60 * 60 * 1000);
      ctx.restart();
      await ctx.pass();
      expect([closed, ...["earlier", "later"].map(ctx.saved)]).toEqual([closed, 1, 1]);
      expect(ctx.state()).toEqual(idle);
    }
  });

  it("a masked working note is recognized when a later one with the same time is gone", async () => {
    ctx = setup({ texts: ["alpha"] });
    ctx.say("the answer", { from: "box-agent" });
    ctx.set("KEPT", value);
    const at = Date.parse(ctx.messages[1].createdAt);
    ctx.session.push(
      { role: "assistant", content: "the answer", timestamp: at - 100, __openclaw: { id: "row-0" } },
      { role: "assistant", content: "the note is " + value, timestamp: at + 1000, __openclaw: { id: "row-1" } },
    );
    await ctx.pass();
    ctx.asOlderRow(1);
    const ids = JSON.parse(ctx.row(1).entry_ids);
    ctx.olderVersionWrites(1, { entry_ids: [...ids, ids.at(-1).replace("row-1", "row-2")] });
    ctx.restart();
    await ctx.pass();
    expect(ctx.saved("the note is ***")).toBe(1);
  });

  it("a value that became a setting is masked on its page also when the pass for it comes more than a day after the last message", async () => {
    ctx = setup({ texts: ["alpha is " + value, "bravo"] });
    await ctx.tick();
    ctx.advance(5 * 60 * 1000);
    await ctx.tick();
    expect(ctx.saved("alpha is " + value)).toBe(1);
    ctx.set("LATER", value);
    ctx.failHistory = 1000;
    ctx.advance(2 * 60 * 60 * 1000);
    await ctx.tick();
    expect(ctx.state().state).toBe("backoff");
    ctx.advance(30 * 60 * 60 * 1000);
    await ctx.tick();
    ctx.failHistory = 0;
    ctx.restart();
    await ctx.pass();
    expect([ctx.saved("alpha is " + value), ctx.saved("alpha is ***")]).toEqual([0, 1]);
    expect(ctx.state()).toEqual(idle);
  });

  // A page an older version saved, with one more message planned and one gone.
  const unknownPage = async () => {
    ctx = setup();
    await ctx.pass();
    ctx.asOlderRow(1);
    ctx.say("charlie");
    ctx.olderVersionWrites(1, { entry_ids: ["m:1", "m:2", "m:3"] });
    ctx.evict("alpha");
    ctx.restart();
  };

  it("a gbrain get that asks for a person parks the conversation until Retry", async () => {
    await unknownPage();
    ctx.brain.nextGets = [{ exitCode: 3, json: { code: "confirmation_required" } }];
    await ctx.pass();
    expect(ctx.state()).toEqual({ state: "parked", code: "gbrain_stopped" });
    await ctx.pass();
    expect(ctx.brain.reads).toHaveLength(1);
    ctx.retry();
    await ctx.pass();
    expect(["bravo", "charlie"].map(ctx.saved)).toEqual([1, 1]);
    expect(ctx.state()).toEqual(idle);
  });

  it("a gbrain get that fails is tried again later, and nothing is planned from a guess meanwhile", async () => {
    await unknownPage();
    ctx.brain.nextGets = [{ exitCode: 75, json: { code: "migrations_running" } }, { exitCode: null, timedOut: true, json: null }];
    ctx.brain.puts.length = 0;
    await ctx.pass();
    expect(ctx.state()).toMatchObject({ state: "backoff" });
    expect(ctx.brain.puts).toEqual([]);
    for (let i = 0; i < 3; i += 1) await ctx.pass();
    expect(["bravo", "charlie"].map(ctx.saved)).toEqual([1, 1]);
    expect(ctx.state()).toEqual(idle);
  });

  it("a page that now belongs to another conversation holds none of this one's messages, is left alone, and holds nothing up", async () => {
    await unknownPage();
    const foreign = { markdown: '---\nconversation_id: "other"\n---\n\nsomething else\n', revision: "rev-foreign" };
    ctx.brain.pages.set(kSlug, foreign);
    ctx.say("delta");
    await ctx.pass();
    expect(["bravo", "charlie", "delta"].map(ctx.saved)).toEqual([1, 1, 1]);
    expect(ctx.brain.pages.get(kSlug)).toBe(foreign);
    expect(ctx.state()).toEqual(idle);
  });
});
