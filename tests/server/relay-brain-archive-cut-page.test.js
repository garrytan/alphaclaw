const fs = require("fs");
const os = require("os");
const path = require("path");
const { createRelayBrainArchive } = require("../../lib/server/relay/brain-archive");
const { comparePage, renderPage } = require("../../lib/server/relay/brain-archive/render");

const kT0 = Date.parse("2026-12-01T00:00:00Z");
const kSlug = "relay/capy-x/capy-y/c1";
// What gbrain gets of a page when AlphaClaw exits while it is reading.
const kPipeBytes = 146176;

const message = (id, chars = 61000) => ({
  id: String(id),
  from: "capy-x",
  createdAt: new Date(kT0 + id * 1000).toISOString(),
  text: "[Start-" + id + "] " + "ordinary fixture line ".repeat(chars / 22) + "[End-" + id + "]",
});

const splitPage = (markdown) => {
  const [, head, body] = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(markdown);
  const values = Object.fromEntries(head.split("\n").map((line) => [line.slice(0, line.indexOf(": ")), line.slice(line.indexOf(": ") + 2)]));
  for (const key of Object.keys(values)) values[key] = JSON.parse(/^["\d]|^(true|false)$/.test(values[key]) ? values[key] : JSON.stringify(values[key]));
  const { type, title, ...frontmatter } = values;
  return { type, title, frontmatter, body };
};

// gbrain 0.60.875's rules for a put: a request id answers only for the content
// it came with, a page is replaced only with its current revision, and a write
// left in the queue lands before the next one.
const createBrain = () => {
  const requests = new Map();
  const pages = new Map();
  const queue = [];
  const brain = { pages, puts: [], reads: 0, getAnswer: null, queueOnExit: false };
  const land = ({ slug, markdown, requestId, expectedRevision }) => {
    const page = pages.get(slug);
    if ((page?.revision ?? null) !== (expectedRevision ?? null)) return { exitCode: 1, json: { code: page && !expectedRevision ? "revision_required" : "revision_conflict", state: "conflict" } };
    const revision = "rev-" + requestId;
    pages.set(slug, { markdown, revision, extra: {} });
    return { exitCode: 0, json: { state: "committed", revision } };
  };
  brain.accept = (write) => {
    if (requests.has(write.requestId)) {
      const earlier = requests.get(write.requestId);
      return earlier.markdown === write.markdown ? earlier.answer || (earlier.answer = land(earlier)) : { exitCode: 1, json: { code: "idempotency_conflict" } };
    }
    while (queue.length) {
      const waiting = queue.shift();
      waiting.answer = brain.dropQueued ? { exitCode: 1, json: { code: "cancelled", state: "cancelled" } } : land(waiting);
    }
    const request = { ...write };
    requests.set(write.requestId, request);
    request.answer = land(request);
    return request.answer;
  };
  brain.queueWrite = (write) => {
    const request = { ...write };
    requests.set(write.requestId, request);
    queue.push(request);
  };
  brain.runner = {
    listSources: async () => ({ exitCode: 0, json: { sources: [{ id: "relay", local_path: "/brain/relay", federated: false }] } }),
    commitPush: async () => ({ exitCode: 0, json: { outcome: "committed_local" } }),
    readWriteRequest: async (id) => {
      if (!requests.has(id)) return { exitCode: 1, json: { code: "not_found" } };
      return requests.get(id).answer || { exitCode: 0, json: { state: "queued", retry_after_ms: 1000 } };
    },
    getPage: async (slug) => {
      brain.reads += 1;
      if (brain.getAnswer) return brain.getAnswer;
      const page = pages.get(slug);
      if (!page) return { exitCode: 1, json: { code: "page_not_found" } };
      const { type, title, frontmatter, body } = splitPage(page.markdown);
      return { exitCode: 0, json: { slug, type, title, tags: [], revision: page.revision, frontmatter: { ...frontmatter, trust_tier: "agent_written", source_kind: "put_page", ...page.extra }, compiled_truth: body.trim(), timeline: "" } };
    },
    putPage: async (write) => {
      brain.puts.push(write);
      if (!brain.exitBytes) {
        const answer = brain.accept(write);
        return brain.answersLater ? { exitCode: 10, json: { state: "queued", retry_after_ms: 1000 } } : answer;
      }
      // AlphaClaw is gone before gbrain read the rest, and never hears back.
      const cut = { ...write, markdown: Buffer.from(write.markdown).subarray(0, brain.exitBytes).toString("utf8") };
      if (brain.queueOnExit) brain.queueWrite(cut);
      else brain.accept(cut);
      return new Promise(() => {});
    },
  };
  return brain;
};

describe("relay brain archive: a page gbrain got cut short when AlphaClaw exited", () => {
  let ctx;
  afterEach(() => {
    ctx.archive?.stop();
    fs.rmSync(ctx.dir, { recursive: true, force: true });
  });

  const setup = () => {
    ctx = { dir: fs.mkdtempSync(path.join(os.tmpdir(), "relay-archive-cut-")), brain: createBrain(), messages: [], at: kT0 + 3600000, warnings: [] };
    ctx.start = () => {
      ctx.archive = createRelayBrainArchive({
        config: { brainMode: "auto" },
        paths: { archiveDb: path.join(ctx.dir, "archive.db") },
        engine: { conversations: async () => [{ id: "c1", participants: ["capy-x", "capy-y"], message_count: ctx.messages.length }] },
        getAuth: () => ({ agentName: "box" }),
        conversations: { transcript: async () => ({ messages: [...ctx.messages], nextBefore: null }) },
        maskText: (text) => text,
        runner: ctx.brain.runner,
        now: () => ctx.at,
        sleep: async () => {},
        logger: { log: () => {}, warn: (line) => ctx.warnings.push(line) },
      });
    };
    ctx.tick = async (minutes = 3) => {
      ctx.at += minutes * 60000;
      await ctx.archive._internal.tick();
    };
    ctx.save = async () => {
      await ctx.tick();
      await ctx.tick();
    };
    // The process dies during the put; the next one has only archive.db.
    ctx.exitDuringPut = async (bytes = kPipeBytes) => {
      ctx.brain.exitBytes = bytes;
      const before = ctx.brain.puts.length;
      await ctx.tick();
      ctx.at += 3 * 60000;
      void ctx.archive._internal.tick();
      await vi.waitFor(() => expect(ctx.brain.puts.length).toBe(before + 1));
      ctx.archive.stop();
      ctx.brain.exitBytes = 0;
      ctx.start();
    };
    ctx.settle = async () => {
      for (let i = 0; i < 6; i += 1) await ctx.tick(5);
    };
    ctx.state = () => ctx.archive._internal.store().getConversation("c1");
    ctx.parts = () => ctx.archive._internal.store().listParts("c1");
    ctx.whole = () => ctx.messages.map((item) => [...ctx.brain.pages.values()].filter((page) => page.markdown.includes(item.text)).length);
    ctx.starts = (id) => [...ctx.brain.pages.values()].filter((page) => page.markdown.includes("[Start-" + id + "]")).length;
    ctx.start();
    return ctx;
  };
  const four = [message(1), message(2), message(3), message(4)];

  for (const queued of [false, true]) {
    const when = queued ? ", still in gbrain's queue at the restart" : "";

    it("an update cut short is sent again whole at the next start, without a Retry" + when, async () => {
      setup();
      ctx.messages = four.slice(0, 1);
      await ctx.save();
      expect(ctx.whole()).toEqual([1]);
      ctx.messages = four;
      ctx.brain.queueOnExit = queued;
      await ctx.exitDuringPut();
      await ctx.settle();
      expect(ctx.whole()).toEqual([1, 1, 1, 1]);
      expect(ctx.starts(3)).toBe(1);
      expect(ctx.state()).toMatchObject({ state: "idle", code: null });
      expect(ctx.parts()).toMatchObject([{ part: 1, pendingMarkdown: null, requestId: null }]);
    });

    it("a first write cut short becomes the whole page, not a second page with a partial copy" + when, async () => {
      setup();
      ctx.messages = four;
      ctx.brain.queueOnExit = queued;
      await ctx.exitDuringPut();
      await ctx.settle();
      expect(ctx.whole()).toEqual([1, 1, 1, 1]);
      expect([...ctx.brain.pages.keys()]).toEqual([kSlug]);
      expect(ctx.state().state).toBe("idle");
    });

    it("messages that expired before the restart are saved from the copy in archive.db" + when, async () => {
      setup();
      ctx.messages = four;
      ctx.brain.queueOnExit = queued;
      await ctx.exitDuringPut();
      ctx.messages = [];
      await ctx.settle();
      ctx.messages = four;
      expect(ctx.whole()).toEqual([1, 1, 1, 1]);
      expect(ctx.state().state).toBe("idle");
      expect(ctx.parts()[0].pendingMarkdown).toBeNull();
    });

    it("a message that arrives before the restart does not stop the repair" + when, async () => {
      setup();
      ctx.messages = four.slice(0, 1);
      await ctx.save();
      ctx.messages = four;
      ctx.brain.queueOnExit = queued;
      await ctx.exitDuringPut();
      ctx.messages = [...four, message(5, 200)];
      const sent = ctx.brain.puts.length;
      await ctx.settle();
      expect(ctx.whole()).toEqual([1, 1, 1, 1, 1]);
      // The older copy may lack a mask that is needed by now.
      for (const put of ctx.brain.puts.slice(sent)) expect(put.markdown).toContain("[End-5]");
      expect(ctx.state().state).toBe("idle");
    });
  }

  it("a refusal that gbrain reports only when its write request is read back leads to the same repair", async () => {
    setup();
    ctx.messages = four.slice(0, 1);
    await ctx.save();
    ctx.messages = four;
    await ctx.exitDuringPut();
    ctx.messages = [...four, message(5, 200)];
    ctx.brain.answersLater = true;
    for (let i = 0; i < 6; i += 1) await ctx.tick(10);
    expect(ctx.state()).toMatchObject({ state: "idle", code: null });
    expect(ctx.whole()).toEqual([1, 1, 1, 1, 1]);
  });

  it("a cut page someone changed is left alone, and the whole copy stays in archive.db", async () => {
    for (const change of [
      (page) => (page.markdown = page.markdown.replace("[End-1]", "[End-1] edited")),
      (page) => (page.markdown += "\nadded by someone\n"),
      (page) => (page.extra = { reviewed: "yes" }),
    ]) {
      setup();
      ctx.messages = four.slice(0, 1);
      await ctx.save();
      ctx.messages = four;
      await ctx.exitDuringPut();
      const page = ctx.brain.pages.get(kSlug);
      change(page);
      page.revision = "rev-someone";
      const { markdown } = page;
      await ctx.settle();
      expect(ctx.brain.pages.get(kSlug)).toMatchObject({ revision: "rev-someone", markdown });
      expect(ctx.state()).toMatchObject({ state: "parked", code: "revision_conflict" });
      for (const item of four) expect(ctx.parts()[0].pendingMarkdown).toContain(item.text);
      ctx.archive.stop();
      fs.rmSync(ctx.dir, { recursive: true, force: true });
    }
    setup();
  });

  it("a first page someone changed keeps the copy of messages that are gone from their source", async () => {
    setup();
    ctx.messages = four;
    await ctx.exitDuringPut();
    const page = ctx.brain.pages.get(kSlug);
    page.markdown = page.markdown.replace("[End-1]", "[End-1] edited");
    page.revision = "rev-someone";
    ctx.messages = [];
    await ctx.settle();
    expect(ctx.brain.pages.get(kSlug).revision).toBe("rev-someone");
    for (const item of four) expect(ctx.parts()[0].pendingMarkdown).toContain(item.text);
    expect(ctx.warnings.join("\n")).toContain("stay in archive.db only");
  });

  it("a cut page is left alone when only its revision moved, before the repair reads it or right before it writes", async () => {
    for (const moment of ["before the restart", "between the read and the write"]) {
      setup();
      ctx.messages = four.slice(0, 1);
      await ctx.save();
      ctx.messages = four;
      await ctx.exitDuringPut();
      const { getPage } = ctx.brain.runner;
      const { markdown } = ctx.brain.pages.get(kSlug);
      const touch = () => (ctx.brain.pages.get(kSlug).revision = "rev-someone");
      if (moment === "before the restart") touch();
      else
        ctx.brain.runner.getPage = async (slug) => {
          const answer = await getPage(slug);
          touch();
          return answer;
        };
      await ctx.settle();
      expect(ctx.brain.pages.get(kSlug)).toMatchObject({ revision: "rev-someone", markdown });
      expect(ctx.state()).toMatchObject({ state: "parked", code: "revision_conflict" });
      for (const item of four) expect(ctx.parts()[0].pendingMarkdown).toContain(item.text);
      ctx.archive.stop();
      fs.rmSync(ctx.dir, { recursive: true, force: true });
    }
    setup();
  });

  for (const expired of [false, true]) {
    it("a repair interrupted at any of its gbrain runs, before or after gbrain acts, ends with every message once" + (expired ? ", messages expired" : ""), async () => {
      for (const kind of ["update", "first"]) {
        for (const queued of [false, true]) {
          for (const death of ["before", "cut", "after"]) {
            for (let at = 1; ; at += 1) {
              setup();
              if (kind === "update") {
                ctx.messages = four.slice(0, 1);
                await ctx.save();
              }
              ctx.messages = four;
              ctx.brain.queueOnExit = queued;
              await ctx.exitDuringPut();
              if (expired) ctx.messages = [];
              let calls = 0;
              let dead = null;
              const died = new Promise((resolve) => (dead = resolve));
              const live = { ...ctx.brain.runner };
              for (const name of ["putPage", "getPage", "readWriteRequest"]) {
                ctx.brain.runner[name] = async (value) => {
                  calls += 1;
                  if (calls !== at) return live[name](value);
                  if (death === "after") await live[name](value);
                  if (death === "cut" && name === "putPage") ctx.brain.accept({ ...value, markdown: Buffer.from(value.markdown).subarray(0, kPipeBytes).toString("utf8") });
                  dead(true);
                  return new Promise(() => {});
                };
              }
              ctx.at += 5 * 60000;
              const ended = await Promise.race([died, ctx.archive._internal.tick().then(() => false)]);
              ctx.archive.stop();
              Object.assign(ctx.brain.runner, live);
              ctx.start();
              await ctx.settle();
              const where = [kind, queued, death, at].join(" ");
              const pages = [...ctx.brain.pages.values()];
              expect([where, four.map((item) => pages.filter((page) => page.markdown.includes(item.text)).length)]).toEqual([where, [1, 1, 1, 1]]);
              expect([where, four.map((item) => ctx.starts(item.id))]).toEqual([where, [1, 1, 1, 1]]);
              expect([where, ctx.state().state, ctx.parts()[0].pendingMarkdown]).toEqual([where, "idle", null]);
              ctx.archive.stop();
              fs.rmSync(ctx.dir, { recursive: true, force: true });
              if (!ended) break;
            }
          }
        }
      }
      setup();
    });
  }

  it("a cut write that gbrain gave up on is replaced by the write that would have let it through", async () => {
    setup();
    ctx.messages = four.slice(0, 1);
    await ctx.save();
    ctx.messages = four;
    ctx.brain.queueOnExit = true;
    await ctx.exitDuringPut();
    ctx.brain.dropQueued = true;
    await ctx.settle();
    expect(ctx.whole()).toEqual([1, 1, 1, 1]);
    expect(ctx.state().state).toBe("idle");
    expect(ctx.parts()[0]).toMatchObject({ pendingMarkdown: null, revision: ctx.brain.pages.get(kSlug).revision });
  });

  it("the copy is kept until the repaired page reads back whole", async () => {
    setup();
    ctx.messages = four.slice(0, 1);
    await ctx.save();
    ctx.messages = four;
    await ctx.exitDuringPut();
    const { getPage } = ctx.brain.runner;
    let reads = 0;
    ctx.brain.runner.getPage = async (slug) => ((reads += 1) === 2 ? { exitCode: 75, json: { code: "lock_busy" } } : getPage(slug));
    await ctx.tick(5);
    expect(reads).toBe(2);
    expect(ctx.parts()[0].pendingMarkdown).toContain("[End-4]");
    expect(ctx.state().state).toBe("backoff");
    await ctx.settle();
    expect(ctx.state().state).toBe("idle");
    expect(ctx.parts()[0].pendingMarkdown).toBeNull();
    expect(ctx.whole()).toEqual([1, 1, 1, 1]);
  });

  it("a gbrain that cannot be read back yet is asked again later instead of parking", async () => {
    setup();
    ctx.messages = four.slice(0, 1);
    await ctx.save();
    ctx.messages = four;
    await ctx.exitDuringPut();
    ctx.brain.getAnswer = { exitCode: 75, json: { code: "lock_busy" } };
    await ctx.settle();
    expect(ctx.state().state).toBe("backoff");
    ctx.brain.getAnswer = null;
    for (let i = 0; i < 4; i += 1) await ctx.tick(120);
    expect(ctx.state().state).toBe("idle");
    expect(ctx.whole()).toEqual([1, 1, 1, 1]);
  });

  it("comparePage tells a whole page from a cut one at every length, and from any other text", () => {
    setup();
    const conversation = { conversationId: "c1", relayAgent: "capy-x", relayPeer: "capy-y" };
    const entry = (id, text) => ({ id: "m:" + id, at: new Date(kT0 + id * 1000).toISOString(), block: "### " + id + " · @capy-x\n\n\x60\x60\x60text\n" + text + "\n\x60\x60\x60" });
    const entries = [entry(1, "héllo ✓ wörld \ud800 \0"), entry(2, "a\n\n---\n\n## Timeline\n\n- 2026-01-01: b"), entry(3, "last")];
    const sent = renderPage({ conversation, part: 1, entries });
    const found = (markdown, extra = {}) => ({ text: splitPage(Buffer.from(markdown).toString("utf8")).body.trim(), timeline: "", ...extra });
    expect(comparePage(found(sent), sent)).toBe("whole");
    const bytes = Buffer.from(sent);
    const headBytes = Buffer.byteLength(sent.slice(0, sent.indexOf("# Relay conversation")));
    for (let length = headBytes + 1; length < bytes.length - 1; length += 1) expect(comparePage(found(bytes.subarray(0, length)), sent)).toBe("start");
    const [text, timeline] = found(sent).text.split("\n---\n");
    expect(comparePage(found(sent, { text, timeline }), sent)).toBe("whole");
    expect(comparePage(found(sent, { text, timeline: timeline.slice(0, 20) }), sent)).toBe("start");
    expect(comparePage(found(sent, { text, timeline: "another text" }), sent)).toBeNull();
    expect(comparePage(found(sent + "\nmore"), sent)).toBeNull();
    expect(comparePage(found(sent.replace("\nlast\n", "\nchanged\n")), sent)).toBeNull();
    expect(comparePage(found(sent, { text: "" }), sent)).toBeNull();
  });
});
