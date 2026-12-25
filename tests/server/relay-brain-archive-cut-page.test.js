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
  let [, head, body] = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(markdown) || [];
  if (head === undefined) {
    // A cut inside the frontmatter: gbrain keeps the keys it can still read,
    // or, cut inside a value, all of it as the page's text.
    head = markdown.slice(4).trimEnd();
    body = "";
    if (!head.split("\n").every((line) => /^[a-z_]+: ("[^"]*"|[^"]+)$/.test(line))) return { frontmatter: {}, body: markdown };
  }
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
      return { exitCode: 0, json: { slug, type, title: title ?? slug, tags: page.tags || [], revision: page.revision, frontmatter: { ...frontmatter, trust_tier: "agent_written", source_kind: "put_page", ingested_via: "put_page", ingested_at: "2026-12-01T00:00:00.000Z", ...page.extra }, compiled_truth: body.trim(), timeline: "" } };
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
        paths: { archiveDb: path.join(ctx.dir, "archive.db") },
        engine: { conversations: async () => [{ id: "c1", participants: ["capy-x", "capy-y"], message_count: ctx.messages.length }] },
        getAuth: () => ({ agentName: "box" }),
        conversations: { transcript: async () => ({ messages: [...ctx.messages], nextBefore: null }) },
        maskText: (text) => (ctx.mask ? ctx.mask(text) : text),
        collectSecrets: () => ctx.secrets || [],
        config: ctx.config || { brainMode: "auto" },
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

  it("an update cut short is repaired also when the page to send is again the one saved before it", async () => {
    setup();
    ctx.messages = four;
    await ctx.save();
    ctx.mask = (text) => text.replaceAll("ordinary", "***");
    ctx.at += 55 * 60000;
    await ctx.exitDuringPut();
    expect(ctx.brain.pages.get(kSlug).markdown).not.toContain("[End-4]");
    ctx.mask = null;
    await ctx.settle();
    expect(ctx.whole()).toEqual([1, 1, 1, 1]);
    expect(ctx.state()).toMatchObject({ state: "idle", code: null });
    expect(ctx.parts()).toMatchObject([{ pendingMarkdown: null, requestId: null, revision: ctx.brain.pages.get(kSlug).revision }]);
  });

  it("a write whose cut start reaches gbrain only after the restart asked for it is repaired without a Retry", async () => {
    setup();
    ctx.messages = four.slice(0, 1);
    await ctx.save();
    ctx.messages = four;
    const { accept } = ctx.brain;
    let late = null;
    ctx.brain.accept = (write) => (late ? accept(write) : (late = write));
    await ctx.exitDuringPut();
    const { readWriteRequest } = ctx.brain.runner;
    ctx.brain.runner.readWriteRequest = async (id) => {
      const answer = await readWriteRequest(id);
      if (ctx.brain.accept !== accept) {
        ctx.brain.accept = accept;
        accept(late);
      }
      return answer;
    };
    await ctx.settle();
    expect(ctx.whole()).toEqual([1, 1, 1, 1]);
    expect(ctx.starts(3)).toBe(1);
    expect(ctx.state()).toMatchObject({ state: "idle", code: null });
  });

  it("a cut write that lands long after the restart does not replace the page, also when that one reads as it did before", async () => {
    setup();
    ctx.messages = four;
    await ctx.save();
    ctx.mask = (text) => text.replaceAll("ordinary", "***");
    ctx.at += 55 * 60000;
    const { accept } = ctx.brain;
    let late = null;
    ctx.brain.accept = (write) => (late ? accept(write) : (late = write));
    await ctx.exitDuringPut();
    ctx.brain.accept = accept;
    ctx.mask = null;
    await ctx.settle();
    accept(late);
    await ctx.settle();
    expect(ctx.whole()).toEqual([1, 1, 1, 1]);
    expect(ctx.state()).toMatchObject({ state: "idle", code: null });
  });

  it("a message only partly on a cut page this box forgot is saved whole on the next page", async () => {
    setup();
    ctx.messages = four;
    await ctx.exitDuringPut();
    // What 0.10.417 leaves of the row when it refuses the page at the next pass.
    const store = ctx.archive._internal.store();
    store.updatePart("c1", 1, { pendingMarkdown: null, pendingHash: null, requestId: null, requestPending: false, pageProof: null });
    await ctx.settle();
    expect(ctx.whole()).toEqual([1, 1, 1, 1]);
    expect([...ctx.brain.pages.keys()]).toEqual([kSlug, kSlug + "-part-2"]);
    expect(ctx.state().state).toBe("idle");
  });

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

  it("the copy is kept until a write gbrain only queued reads back whole", async () => {
    setup();
    ctx.messages = four.slice(0, 1);
    await ctx.save();
    ctx.messages = four;
    await ctx.exitDuringPut();
    ctx.brain.answersLater = true;
    await ctx.tick(5);
    expect(ctx.brain.reads).toBe(1);
    ctx.brain.getAnswer = { exitCode: 75, json: { code: "lock_busy" } };
    await ctx.tick(10);
    expect(ctx.brain.reads).toBe(2);
    expect(ctx.parts()[0].pendingMarkdown).toContain("[End-4]");
    expect(ctx.state().state).toBe("backoff");
    ctx.brain.getAnswer = null;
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

  // Each of these lost, exposed or held up a message in an earlier repair.
  const cutUpdate = async (bytes) => {
    setup();
    ctx.messages = four.slice(0, 1);
    await ctx.save();
    ctx.messages = four;
    await ctx.exitDuringPut(bytes);
  };
  const isWhole = () => {
    expect(ctx.state()).toMatchObject({ state: "idle", code: null });
    expect(ctx.parts().every((row) => !row.pendingMarkdown && !row.requestId)).toBe(true);
    for (const page of ctx.brain.pages.values()) expect(page.markdown.endsWith("\x60\x60\x60\n")).toBe(true);
  };

  it("a message new since the restart is stored before the write that carries it, and so is that write", async () => {
    for (const dropped of [false, true]) {
      for (const landed of ["not at all", "cut", "whole"]) {
        setup();
        ctx.messages = four.slice(0, 1);
        await ctx.save();
        ctx.messages = four;
        ctx.brain.queueOnExit = true;
        await ctx.exitDuringPut();
        const five = [...four, message(5, 200)];
        ctx.messages = five;
        ctx.brain.dropQueued = dropped;
        await ctx.tick(1);
        const { putPage } = ctx.brain.runner;
        let died;
        const death = new Promise((resolve) => (died = resolve));
        ctx.brain.runner.putPage = async (write) => {
          if (landed !== "not at all") ctx.brain.accept(landed === "whole" ? write : { ...write, markdown: Buffer.from(write.markdown).subarray(0, kPipeBytes).toString("utf8") });
          died();
          return new Promise(() => {});
        };
        ctx.at += 5 * 60000;
        void ctx.archive._internal.tick();
        await death;
        expect(ctx.parts()[0]).toMatchObject({ pendingMarkdown: expect.stringContaining("[End-5]"), requestId: expect.any(String), requestPending: true });
        ctx.archive.stop();
        ctx.brain.runner.putPage = putPage;
        ctx.start();
        ctx.brain.dropQueued = true;
        ctx.messages = [];
        await ctx.settle();
        ctx.messages = five;
        const where = [dropped, landed].join(" ");
        expect([where, ctx.whole()]).toEqual([where, [1, 1, 1, 1, 1]]);
        expect([where, [...ctx.brain.pages.keys()]]).toEqual([where, [kSlug]]);
        isWhole();
        ctx.archive.stop();
        fs.rmSync(ctx.dir, { recursive: true, force: true });
      }
    }
    setup();
  });

  it("a value that becomes a secret while a page is sent again, or while its write is read back, is not on what goes out next", async () => {
    for (const expired of [false, true]) {
      for (const [name, method] of [["masked", "putPage"], ["masked", "getPage"], ["masked", "readWriteRequest"], ["refused", "putPage"]]) {
        await cutUpdate();
        const secret = "[End-4]";
        if (expired) ctx.messages = [];
        const live = ctx.brain.runner[method];
        const sent = ctx.brain.puts.length;
        let from = null;
        ctx.brain.runner[method] = async (value) => {
          const answer = await live(value);
          if (from === null) {
            from = ctx.brain.puts.length;
            if (name === "masked") ctx.mask = (text) => text.replaceAll(secret, "***");
            else ctx.secrets = [secret];
          }
          return answer;
        };
        // The page changes under the first write after the restart, so it goes out twice.
        if (method === "putPage") ctx.brain.runner.readWriteRequest = async (id) => (from === null ? { exitCode: 1, json: null } : { exitCode: 0, json: { state: "committed", revision: "rev-" + id } });
        await ctx.settle();
        const where = [expired, name, method].join(" ");
        expect([where, from === null]).toEqual([where, false]);
        const later = ctx.brain.puts.slice(from);
        expect([where, later.some((put) => put.markdown.includes(secret))]).toEqual([where, false]);
        if (name === "masked") {
          expect([where, ctx.brain.puts.length > sent]).toEqual([where, true]);
          expect([where, ctx.brain.pages.get(kSlug).markdown.includes(secret)]).toEqual([where, false]);
          isWhole();
        } else {
          expect(ctx.state()).toMatchObject({ state: "parked", code: "masked_refused" });
        }
        ctx.archive.stop();
        fs.rmSync(ctx.dir, { recursive: true, force: true });
      }
    }
    setup();
  });

  it("one read that fails after a restart does not park the conversation, whichever read it is", async () => {
    for (const bytes of [kPipeBytes, 10 ** 7]) {
      for (const method of ["getPage", "readWriteRequest"]) {
        for (const failure of [{ exitCode: 75, json: { code: "lock_busy" } }, { exitCode: 1, json: null }, { exitCode: null, timedOut: true, json: null }]) {
          await cutUpdate(bytes);
          const live = ctx.brain.runner[method];
          let failed = false;
          ctx.brain.runner[method] = async (value) => {
            if (failed) return live(value);
            failed = true;
            return failure;
          };
          await ctx.tick(5);
          ctx.messages = [...four, message(5, 200)];
          await ctx.settle();
          const where = [bytes, method, JSON.stringify(failure)].join(" ");
          expect([where, ctx.state().state, ctx.whole()]).toEqual([where, "idle", [1, 1, 1, 1, 1]]);
          isWhole();
          ctx.archive.stop();
          fs.rmSync(ctx.dir, { recursive: true, force: true });
        }
      }
    }
    setup();
  });

  it("a write that reached gbrain although its run failed without an answer does not hold up what comes after it", async () => {
    setup();
    ctx.messages = four.slice(0, 1);
    await ctx.save();
    ctx.messages = four;
    const { putPage } = ctx.brain.runner;
    ctx.brain.runner.putPage = async (write) => {
      await putPage(write);
      ctx.brain.runner.putPage = putPage;
      return { exitCode: 1, json: null };
    };
    await ctx.save();
    ctx.messages = [...four, message(5, 200)];
    await ctx.settle();
    expect(ctx.whole()).toEqual([1, 1, 1, 1, 1]);
    isWhole();
  });

  it("a cut write left in the queue under the id the page goes out with again is not waited for without end", async () => {
    await cutUpdate();
    const { readWriteRequest } = ctx.brain.runner;
    let asked = 0;
    ctx.brain.runner.readWriteRequest = async (id) => ((asked += 1) === 1 ? { exitCode: 1, json: { code: "not_found" } } : asked < 3 ? { exitCode: 0, json: { state: "queued" } } : readWriteRequest(id));
    await ctx.settle();
    expect(ctx.whole()).toEqual([1, 1, 1, 1]);
    isWhole();
  });

  it("a receipt is no proof of a whole page when the write that timed out went out under the id of a cut one", async () => {
    for (const expired of [false, true]) {
      await cutUpdate();
      if (expired) ctx.messages = [];
      const { putPage, readWriteRequest } = ctx.brain.runner;
      ctx.brain.runner.readWriteRequest = async () => ({ exitCode: 1, json: { code: "not_found" } });
      ctx.brain.runner.putPage = async (write) => (await putPage(write), { exitCode: null, timedOut: true, json: null });
      await ctx.tick(5);
      expect(ctx.parts()[0]).toMatchObject({ requestPending: true, requestId: ctx.brain.puts.at(-1).requestId });
      Object.assign(ctx.brain.runner, { putPage, readWriteRequest });
      await ctx.settle();
      ctx.messages = four;
      expect(ctx.whole()).toEqual([1, 1, 1, 1]);
      isWhole();
      ctx.archive.stop();
      fs.rmSync(ctx.dir, { recursive: true, force: true });
    }
    setup();
  });

  it("a page that grew past the byte budget since the restart is not sent, and is kept", async () => {
    await cutUpdate();
    ctx.archive.stop();
    ctx.config = { brainMode: "auto", brainPeerTotalBytes: Buffer.byteLength(ctx.brain.puts.at(-1).markdown) + 50 };
    ctx.start();
    ctx.messages = [...four, message(5, 200)];
    const sent = ctx.brain.puts.length;
    await ctx.settle();
    expect(ctx.brain.puts.length).toBe(sent);
    expect(ctx.state()).toMatchObject({ state: "parked", code: "peer_budget_total" });
    expect(ctx.parts()[0].pendingMarkdown).toContain("[End-5]");
  });

  // 0.10.417 knew neither of the two columns and never read a page back.
  const asOlderRow = (fields) => ctx.archive._internal.store().updatePart("c1", 1, { pageProof: null, earlierRequests: null, ...fields });
  const parkedByOlderVersion = async (bytes) => {
    await cutUpdate(bytes);
    asOlderRow({ requestId: null, requestPending: false });
    ctx.archive._internal.store().updateConversation("c1", { state: "parked", code: "revision_conflict", nextAttemptAt: 0 });
    ctx.archive.stop();
    ctx.start();
  };

  it("a conversation 0.10.417 parked over a cut page is repaired at the start, without a Retry", async () => {
    for (const expired of [false, true]) {
      await parkedByOlderVersion();
      if (expired) ctx.messages = [];
      await ctx.settle();
      ctx.messages = four;
      expect(ctx.whole()).toEqual([1, 1, 1, 1]);
      expect(ctx.starts(3)).toBe(1);
      isWhole();
      ctx.archive.stop();
      fs.rmSync(ctx.dir, { recursive: true, force: true });
    }
    setup();
  });

  it("such a conversation stays parked when anyone can have changed the page, and is looked at again when it could not be read", async () => {
    for (const [name, change] of [
      ["text", (page) => (page.markdown = page.markdown.replace("[End-1]", "[End-1] edited"))],
      ["added text", (page) => (page.markdown += "\nadded by someone\n")],
      ["shortened to whole messages", (page) => (page.markdown = page.markdown.slice(0, page.markdown.indexOf("### " + four[2].createdAt)))],
      ["a new key", (page) => (page.extra = { reviewed: "yes" })],
      ["a changed key", (page) => (page.extra = { trust: "internal" })],
    ]) {
      await parkedByOlderVersion();
      const page = ctx.brain.pages.get(kSlug);
      change(page);
      const { markdown, revision } = page;
      await ctx.settle();
      expect([name, ctx.brain.pages.get(kSlug).markdown === markdown, ctx.brain.pages.get(kSlug).revision]).toEqual([name, true, revision]);
      expect(ctx.state()).toMatchObject({ state: "parked", code: "revision_conflict" });
      expect(ctx.parts()[0].pendingMarkdown).toContain("[End-4]");
      ctx.archive.stop();
      fs.rmSync(ctx.dir, { recursive: true, force: true });
    }
    await parkedByOlderVersion();
    ctx.brain.getAnswer = { exitCode: 75, json: { code: "lock_busy" } };
    await ctx.settle();
    expect(ctx.state().state).toBe("parked");
    ctx.brain.getAnswer = null;
    await ctx.settle();
    expect(ctx.whole()).toEqual([1, 1, 1, 1]);
    isWhole();
  });

  it("a cut page 0.10.417 counted as saved is sent again whole once its conversation moves, or gets the rest of its messages", async () => {
    for (const how of ["a new message", "nothing new", "a new message, one gone"]) {
      await cutUpdate();
      const [row] = ctx.parts();
      asOlderRow({ requestId: null, requestPending: false, savedHash: row.pendingHash, pendingMarkdown: null, pendingHash: null, revision: ctx.brain.pages.get(kSlug).revision });
      ctx.archive._internal.store().updateConversation("c1", { state: "idle", code: null, dirtySince: null });
      ctx.archive.stop();
      ctx.start();
      const all = how === "nothing new" ? four : [...four, message(5, 200)];
      ctx.messages = how === "a new message, one gone" ? all.slice(1) : all;
      if (how === "nothing new") ctx.at += 48 * 60 * 60000;
      await ctx.settle();
      ctx.messages = all;
      expect([how, ctx.whole()]).toEqual([how, all.map(() => 1)]);
      expect(ctx.state().state).toBe("idle");
      if (how !== "a new message, one gone") isWhole();
      const reads = ctx.brain.reads;
      ctx.archive.stop();
      ctx.start();
      await ctx.settle();
      expect([how, ctx.brain.reads]).toEqual([how, reads]);
      ctx.archive.stop();
      fs.rmSync(ctx.dir, { recursive: true, force: true });
    }
    setup();
  });

  // Where a page of three short messages can break off.
  const three = [message(1, 220), message(2, 220), message(3, 220)];
  const cuts = {
    "inside a value of the frontmatter": (page) => page.indexOf('capy-y"\nconversation_id'),
    "after a key of the frontmatter": (page) => page.indexOf("relay_agent: "),
    "after its conversation_id": (page) => page.indexOf("started_at: "),
    "after the title": (page) => page.indexOf("> Archived"),
    "right after the frontmatter": (page) => page.indexOf("\n---\n") + 5,
    "inside the header": (page) => page.indexOf("Tool calls are listed"),
    "inside the last time of the frontmatter": (page) => page.indexOf(three[2].createdAt) + 8,
    "inside a time": (page) => page.lastIndexOf(three[2].createdAt) + 8,
    "inside an author": (page) => page.lastIndexOf("@capy-x") + 4,
    "inside a message's opening marks": (page) => page.indexOf("text\n[Start-3]") + 2,
    "inside a message": (page) => page.indexOf("[End-3]"),
    "inside a message's closing marks": (page) => page.lastIndexOf("\x60\x60\x60") + 2,
    "between two messages": (page) => page.indexOf("### " + three[2].createdAt),
  };
  const cutThree = async (cutAt, { saved = 0 } = {}) => {
    setup();
    ctx.messages = three.slice(0, saved);
    if (saved) await ctx.save();
    ctx.messages = three;
    const { putPage } = ctx.brain.runner;
    ctx.brain.runner.putPage = (write) => ((ctx.brain.exitBytes = Buffer.byteLength(write.markdown.slice(0, cutAt(write.markdown)))), putPage(write));
    await ctx.exitDuringPut();
    ctx.brain.runner.putPage = putPage;
  };
  // 0.10.417 took gbrain's receipt for the page as it was sent.
  const countedAsSaved = (fields) => {
    const [row] = ctx.parts();
    asOlderRow({ requestId: null, requestPending: false, savedHash: row.pendingHash, pendingMarkdown: null, pendingHash: null, revision: ctx.brain.pages.get(kSlug).revision, ...fields });
    ctx.archive._internal.store().updateConversation("c1", { state: "idle", code: null, dirtySince: null });
    ctx.archive.stop();
    ctx.start();
  };

  it.each(Object.entries(cuts))("a page cut %s is made whole, whatever this box knows of its write", async (where, cutAt) => {
    for (const saved of [0, 1]) {
      await cutThree(cutAt, { saved });
      ctx.messages = [];
      await ctx.settle();
      ctx.messages = three;
      expect(["not answered", saved, ctx.whole()]).toEqual(["not answered", saved, [1, 1, 1]]);
      isWhole();
      ctx.archive.stop();
      fs.rmSync(ctx.dir, { recursive: true, force: true });

      await cutThree(cutAt, { saved });
      countedAsSaved();
      ctx.messages = [...three, message(4, 220)];
      await ctx.settle();
      expect(["counted as saved", saved, ctx.whole()]).toEqual(["counted as saved", saved, [1, 1, 1, 1]]);
      isWhole();
      ctx.archive.stop();
      fs.rmSync(ctx.dir, { recursive: true, force: true });
    }
    await cutThree(cutAt, { saved: 1 });
    asOlderRow({ requestId: null, requestPending: false });
    ctx.archive._internal.store().updateConversation("c1", { state: "parked", code: "revision_conflict", nextAttemptAt: 0 });
    ctx.archive.stop();
    ctx.start();
    ctx.messages = [];
    await ctx.settle();
    if (["between two messages", "right after the frontmatter"].includes(where)) {
      // Someone can have removed what is missing: that waits for Retry.
      expect(ctx.state()).toMatchObject({ state: "parked", code: "revision_conflict" });
      expect(ctx.parts()[0].pendingMarkdown).toContain("[End-3]");
      ctx.archive.retry();
      await ctx.settle();
    }
    ctx.messages = three;
    expect(["parked", ctx.whole()]).toEqual(["parked", [1, 1, 1]]);
    isWhole();
  });

  const places = { ...cuts, "inside the last key": (page) => page.indexOf("facts_backstop"), "inside the title": (page) => page.indexOf("# Relay conv") + 9, "inside the notice": (page) => page.indexOf("> Archived") + 6, "inside the marks of a heading": (page) => page.indexOf("### " + three[1].createdAt) + 2 };
  // Only there it is sure that nobody took out what is missing: inside a
  // message, or before the frontmatter says when the last message was.
  const isSurelyCut = (where) => ["after its conversation_id", "inside an author", "inside a message's opening marks", "inside a message", "inside a message's closing marks"].includes(where);
  // Without its conversation_id a changed page can be anyone's, also for a Retry.
  const isNameless = (where) => ["inside a value of the frontmatter", "after a key of the frontmatter", "inside the last time of the frontmatter"].includes(where);

  it("a cut page counted as saved never passes for whole, also after a Retry or when someone changed it", async () => {
    const changes = {
      "after a Retry": null,
      changed: (page) => (page.extra = { reviewed: "yes" }),
      "with a note": (page) => (page.markdown = page.markdown.trimEnd() + "\n\nA note of mine.\n"),
    };
    for (const where of Object.keys(places).filter((name) => !["between two messages", "after the title", "right after the frontmatter"].includes(name))) {
      for (const quiet of [false, true]) {
        for (const [how, change] of Object.entries(changes)) {
          if (change && !isSurelyCut(where)) continue;
          await cutThree(places[where]);
          const page = ctx.brain.pages.get(kSlug);
          countedAsSaved(change ? {} : { revision: null });
          if (change) (page.revision = "rev-someone"), change(page);
          if (quiet) ctx.at += 48 * 60 * 60000;
          await ctx.settle();
          // The whole text without its closing marks counts as not whole.
          expect([where, how, quiet, ctx.whole()]).toEqual([where, how, quiet, [1, 1, change && where === "inside a message's closing marks" ? 2 : 1]]);
          expect(ctx.state().state).toBe("idle");
          if (change) expect(ctx.brain.pages.get(kSlug)).toBe(page);
          else expect([...ctx.brain.pages.keys()]).toEqual([kSlug]);
          ctx.archive.stop();
          fs.rmSync(ctx.dir, { recursive: true, force: true });
        }
      }
    }
    setup();
  });

  it("a changed page that lacks only its last messages waits for Retry once its conversation goes on, which sends them all", async () => {
    for (const where of [...Object.keys(places).filter((name) => !isSurelyCut(name)), "an earlier one that was only planned"]) {
      for (const quiet of [false, true]) {
        if (places[where]) await cutThree(places[where]);
        else {
          setup();
          ctx.messages = [three[0], three[2]];
          await ctx.save();
          ctx.messages = three;
        }
        const page = ctx.brain.pages.get(kSlug);
        if (places[where]) countedAsSaved();
        else {
          asOlderRow({ entryIds: ["m:1", "m:3", "m:2"] });
          ctx.archive.stop();
          ctx.start();
        }
        Object.assign(page, { revision: "rev-someone", extra: { reviewed: "yes" } });
        if (quiet) ctx.at += 48 * 60 * 60000;
        await ctx.settle();
        expect([where, quiet, ctx.brain.pages.get(kSlug), ctx.state().state]).toEqual([where, quiet, page, places[where] ? "idle" : "parked"]);
        ctx.messages = [...three, { ...message(4, 220), createdAt: new Date(ctx.at).toISOString() }];
        await ctx.settle();
        expect([where, quiet, ctx.brain.pages.get(kSlug), ctx.state().code]).toEqual([where, quiet, page, "revision_conflict"]);
        ctx.archive.retry();
        await ctx.settle();
        if (isNameless(where)) {
          expect([where, ctx.brain.pages.get(kSlug), ctx.state().code]).toEqual([where, page, "revision_conflict"]);
          expect(ctx.parts()[0].pendingMarkdown).toContain("[End-3]");
        } else {
          expect([where, quiet, ctx.whole()]).toEqual([where, quiet, [1, 1, 1, 1]]);
          isWhole();
        }
        ctx.archive.stop();
        fs.rmSync(ctx.dir, { recursive: true, force: true });
      }
    }
    setup();
  });

  const someoneChanges = (change) => {
    const page = ctx.brain.pages.get(kSlug);
    page.revision = "rev-someone";
    change(page);
    return page;
  };
  const without = (...ids) => (page) => {
    for (const id of ids) page.markdown = page.markdown.replace(new RegExp("### " + message(id).createdAt + "[^\\n]*\\n\\n(\x60+)text\\n[\\s\\S]*?\\n\\1\\n\\n?"), "");
  };

  it("what someone removed from the brain is not written there again", async () => {
    const removals = {
      "the first": [[1], without(1)],
      "the second": [[2], without(2)],
      "the last": [[3], without(3)],
      "every message": [[1, 2, 3], without(1, 2, 3)],
      "the text": [[1, 2, 3], (page) => (page.markdown = page.markdown.slice(0, page.markdown.indexOf("\n---\n") + 5))],
      "the text below the title": [[1, 2, 3], (page) => (page.markdown = page.markdown.slice(0, page.markdown.indexOf("> Archived")) + "Emptied.\n")],
      "the text and the keys": [[1, 2, 3], (page) => (page.markdown = "---\n---\nremoved\n")],
      "the page": [[1, 2, 3], () => ctx.brain.pages.delete(kSlug)],
    };
    for (const [what, [ids, remove]] of Object.entries(removals)) {
      for (const moment of ["days later", "with a new message", "after one expired", "after a Retry in 0.10.417"]) {
        setup();
        ctx.messages = three;
        await ctx.save();
        const page = someoneChanges(remove);
        const left = { ...page };
        asOlderRow({ closed: true, ...(moment.startsWith("after a Retry") ? { revision: null } : {}) });
        ctx.archive.stop();
        ctx.start();
        if (moment === "days later") ctx.at += 48 * 60 * 60000;
        else ctx.messages = [...(moment === "after one expired" ? three.slice(1) : three), ...(moment === "days later" ? [] : [{ ...message(4, 220), createdAt: new Date(ctx.at).toISOString() }])];
        await ctx.settle();
        ctx.messages = three;
        const isLeft = what === "the page" ? !ctx.brain.pages.has(kSlug) : ctx.brain.pages.get(kSlug).markdown === left.markdown;
        expect([what, moment, ctx.whole(), isLeft]).toEqual([what, moment, [1, 2, 3].map((id) => (ids.includes(id) ? 0 : 1)), true]);
        ctx.archive.stop();
        fs.rmSync(ctx.dir, { recursive: true, force: true });
      }
    }
    setup();
  });

  it("what someone removed before gbrain answered the write that saved it is not written again", async () => {
    for (const isFirst of [true, false]) {
      setup();
      ctx.messages = three.slice(0, 2);
      if (!isFirst) await ctx.save();
      ctx.messages = three;
      ctx.brain.answersLater = true;
      await ctx.save();
      ctx.brain.answersLater = false;
      const page = someoneChanges(without(2));
      const { markdown } = page;
      await ctx.settle();
      expect([isFirst, ctx.whole(), ctx.state().state]).toEqual([isFirst, [1, 0, 1], "idle"]);
      expect(ctx.brain.pages.get(kSlug)).toMatchObject({ markdown, revision: "rev-someone" });
      expect(ctx.parts()).toHaveLength(1);
      ctx.archive.stop();
      fs.rmSync(ctx.dir, { recursive: true, force: true });
    }
    setup();
  });

  it("a write cut short that someone tagged before it was read back keeps its copy, wherever it broke off", async () => {
    for (const saved of [0, 1]) {
      for (const where of Object.keys(places).filter((name) => !["between two messages", "right after the frontmatter"].includes(name))) {
        await cutThree(places[where], { saved });
        const page = someoneChanges((found) => (found.tags = ["follow-up"]));
        ctx.messages = [];
        await ctx.settle();
        expect([saved, where, ctx.brain.pages.get(kSlug)]).toEqual([saved, where, page]);
        expect([saved, where, Boolean(ctx.parts()[0].pendingMarkdown?.includes("[End-3]"))]).toEqual([saved, where, true]);
        ctx.archive.retry();
        await ctx.settle();
        ctx.messages = three;
        // A first page is kept as found, also after a Retry.
        if (saved) expect([where, ctx.whole()]).toEqual([where, [1, 1, 1]]);
        else expect(ctx.parts()[0].pendingMarkdown).toContain("[End-3]");
        ctx.archive.stop();
        fs.rmSync(ctx.dir, { recursive: true, force: true });
      }
    }
    setup();
  });

  it("a page someone rewrote stays as it is when a message of it is gone from the relay, also after a Retry", async () => {
    const rewrites = {
      summary: (page) => (page.markdown = page.markdown.slice(0, page.markdown.indexOf("# Relay")) + "# Summary\n\n" + three.map((item) => item.text).join("\n") + "\n"),
      headings: (page) => (page.markdown = page.markdown.replace(/^### .*$/gm, "## A message")),
      "last messages": without(2, 3),
      note: (page) => (page.markdown += "\nA note of mine.\n"),
    };
    for (const [how, rewrite] of Object.entries(rewrites)) {
      for (const gone of [1, 2, 3]) {
        for (const quiet of [false, true]) {
          setup();
          ctx.messages = three;
          await ctx.save();
          asOlderRow({});
          const page = someoneChanges(rewrite);
          const { markdown } = page;
          ctx.archive.stop();
          ctx.start();
          ctx.messages = three.slice(gone);
          if (quiet) ctx.at += 48 * 60 * 60000;
          await ctx.settle();
          const next = { ...message(4, 220), createdAt: new Date(ctx.at).toISOString() };
          ctx.messages = [...three.slice(gone), next];
          await ctx.settle();
          ctx.archive.retry();
          await ctx.settle();
          ctx.messages = [next];
          expect([how, gone, quiet, ctx.brain.pages.get(kSlug).markdown === markdown, ctx.whole(), ctx.state().state]).toEqual([how, gone, quiet, true, [1], "idle"]);
          ctx.archive.stop();
          fs.rmSync(ctx.dir, { recursive: true, force: true });
        }
      }
    }
    setup();
  });

  it("a page someone emptied or made is never taken for one that was cut", async () => {
    const emptied = (page) => (page.markdown = page.markdown.slice(0, page.markdown.indexOf("\n---\n") + 5));
    for (const change of [emptied, (page) => (page.markdown = "---\n---\n"), (page) => (page.markdown = "---"), (page) => (page.markdown = '---\nreviewed: "yes"\n---\n')]) {
      for (const parked of change === emptied ? [true] : [true, false]) {
        setup();
        ctx.messages = three;
        if (parked) {
          ctx.messages = three.slice(0, 1);
          await ctx.save();
          ctx.messages = three;
          await ctx.exitDuringPut(700);
          asOlderRow({ requestId: null, requestPending: false });
          ctx.archive._internal.store().updateConversation("c1", { state: "parked", code: "revision_conflict", nextAttemptAt: 0 });
          ctx.archive.stop();
          ctx.start();
        } else {
          ctx.brain.pages.set(kSlug, { markdown: "---\n---\n", extra: {} });
        }
        const { markdown } = someoneChanges(change);
        await ctx.settle();
        expect(ctx.brain.pages.get(kSlug)).toMatchObject({ markdown, revision: "rev-someone" });
        expect(ctx.state()).toMatchObject({ state: "parked", code: "revision_conflict" });
        ctx.archive.stop();
        fs.rmSync(ctx.dir, { recursive: true, force: true });
      }
    }
    setup();
  });

  it("a write an older version forgot is gone on from only when nobody changed its page, the frontmatter included", async () => {
    for (const change of [null, (page) => (page.extra = { visibility: "private" }), (page) => (page.markdown = page.markdown.replace(/^title: .*$/m, 'title: "Mine"')), (page) => (page.markdown = page.markdown.replace(/^type: .*$/m, "type: decision")), (page) => (page.tags = ["follow-up"])]) {
      setup();
      ctx.messages = three.slice(0, 2);
      await ctx.save();
      const { revision } = ctx.parts()[0];
      ctx.messages = three;
      await ctx.save();
      asOlderRow({ requestPending: true, revision });
      const page = change ? someoneChanges(change) : null;
      ctx.archive.stop();
      ctx.start();
      ctx.messages = [...three, message(4, 220)];
      await ctx.settle();
      if (change) {
        expect(ctx.brain.pages.get(kSlug)).toBe(page);
        expect(ctx.state()).toMatchObject({ state: "parked", code: "revision_conflict" });
      } else {
        expect(ctx.whole()).toEqual([1, 1, 1, 1]);
        isWhole();
      }
      ctx.archive.stop();
      fs.rmSync(ctx.dir, { recursive: true, force: true });
    }
    setup();
  });

  it("of two messages with the same time and author, the one that is gone from its source keeps what the page has of it", async () => {
    for (const [cutAt, gone] of [["[End-b]", "a"], ["[End-b]", "b"]]) {
      setup();
      const twin = (id) => ({ ...message(1, 220), id, text: message(1, 220).text.replaceAll("-1]", "-" + id + "]") });
      // Planned b first, then a; the page has a first. With b gone, nothing says
      // whose block that is, so a is saved once more.
      ctx.messages = [twin("b")];
      await ctx.save();
      ctx.messages = [twin("b"), twin("a")];
      await ctx.exitDuringPut();
      const page = ctx.brain.pages.get(kSlug);
      page.markdown = page.markdown.slice(0, page.markdown.indexOf(cutAt));
      countedAsSaved();
      ctx.messages = [twin(gone === "a" ? "b" : "a"), message(4, 220)];
      await ctx.settle();
      expect([gone, ctx.starts(gone), ctx.whole()]).toEqual([gone, 1, [gone === "a" ? 1 : 2, 1]]);
      ctx.archive.stop();
      fs.rmSync(ctx.dir, { recursive: true, force: true });
    }
    setup();
  });

  it("what a cut page has of a message that is gone from its source stays there", async () => {
    for (const closed of [false, true]) {
      await cutThree((page) => page.indexOf("[End-1]"));
      countedAsSaved({ closed });
      ctx.messages = [...three.slice(1), message(4, 220)];
      await ctx.settle();
      expect([closed, ctx.whole(), ctx.starts(1)]).toEqual([closed, [1, 1, 1], 1]);
      expect(ctx.state().state).toBe("idle");
      ctx.archive.stop();
      fs.rmSync(ctx.dir, { recursive: true, force: true });
    }
    setup();
  });

  it("a page this version stored and an older one sent cut is made whole after the return", async () => {
    setup();
    ctx.messages = three;
    ctx.brain.runner.putPage = ((putPage) => async (write) => (ctx.brain.puts.length ? putPage(write) : (ctx.brain.puts.push(write), { exitCode: 75, json: { code: "lock_busy" } })))(ctx.brain.runner.putPage);
    await ctx.save();
    const [row] = ctx.parts();
    expect(row).toMatchObject({ savedHash: null, pageProof: expect.any(String) });
    ctx.brain.pages.set(kSlug, { markdown: row.pendingMarkdown.slice(0, cuts["inside a message"](row.pendingMarkdown)), revision: "rev-older", extra: {} });
    ctx.archive._internal.store().updatePart("c1", 1, { savedHash: row.pendingHash, revision: "rev-older", pendingMarkdown: null, pendingHash: null, requestId: null, requestPending: false });
    ctx.archive.stop();
    ctx.start();
    await ctx.settle();
    expect(ctx.whole()).toEqual([1, 1, 1]);
    isWhole();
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
