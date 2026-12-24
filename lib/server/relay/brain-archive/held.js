const crypto = require("crypto");
const { comparePage } = require("./render");

// What the archive may count as saved: the entries a page holds, never the
// entries planned onto it (GST-7118). A row's plan and its page are written
// together with a proof that ties the two; when the proof does not fit (a row
// from before 0.10.448, or one an older version changed after a rollback),
// the page itself is counted. The proof of a page still to be sent is another
// one: an older version that sends it does not see whether all of it arrived.
const proofOf = (entryIds, pageHash, isToSend = false) => crypto.createHash("sha256").update(JSON.stringify([entryIds, pageHash, isToSend])).digest("hex");
const proofOfRow = (row) => proofOf(row.entryIds, row.pendingHash || row.savedHash, Boolean(row.pendingHash));
const isProven = (row) => Boolean(row.pageProof) && row.pageProof === proofOfRow(row);

const kWorkingNote = " (this box, working)";
const kToolLine = /^- \S+ · @.* used tool \x60[^\x60]*\x60$/;
const isSessionId = (id) => id.startsWith("s:");
const keyOf = (line) => (line.startsWith("### ") ? line.split(" · ").slice(0, 2).join(" · ") : line);

// The page's entries, in order: a tool line, or a heading with the whole fence
// below it, outside every other fence. A message that quotes another entry
// carries that copy inside its own fence. gbrain can hold only the start of a
// page (an exit cut its write short): isCut is true when it ends in anything
// but a whole entry or the page's header, and broken is the message it breaks
// off in, once some of its text can be there. isBrokenOff looks past what
// someone wrote below: the last of the page's own lines is not whole.
const kHeaderEnd = "were removed before saving.";
const kTitle = "# Relay conversation: ";
const kEntryStart = /^(?:#{1,3}|-|(?:###|-) \d[\dTZ:.-]*(?: [·\ufffd]?)?|- \d\S* · @.*)$/;
const parsePage = (page) => {
  const blocks = [];
  let fenceMarks = "";
  let open = null;
  let isLoose = false;
  let isPartial = false;
  const add = ({ key, session, lines }) => {
    blocks.push({ key, session, at: key.split(" ")[1], text: lines.join("\n") });
    isPartial = false;
  };
  for (const line of String(page).split("\n")) {
    if (fenceMarks) {
      open?.lines.push(line);
      if (line !== fenceMarks) continue;
      fenceMarks = "";
      if (open) add(open);
      open = null;
      continue;
    }
    if (kToolLine.test(line) || /^### \S+ · @/.test(line)) {
      isLoose = false;
      open = { key: keyOf(line), session: !line.startsWith("### ") || line.endsWith(kWorkingNote), lines: [line] };
      if (line.startsWith("### ")) continue;
      add(open);
      open = null;
      continue;
    }
    open?.lines.push(line);
    fenceMarks = /^(\x60{3,})text$/.exec(line)?.[1] || "";
    if (fenceMarks || !line.trim()) continue;
    isLoose = !line.endsWith(kHeaderEnd);
    isPartial = isLoose && (isPartial || line.startsWith(kTitle) || kTitle.startsWith(line) || kEntryStart.test(line));
  }
  return { blocks, isCut: Boolean(open) || Boolean(fenceMarks) || isLoose, isBrokenOff: Boolean(open) || isPartial, broken: open && fenceMarks ? open : null };
};
// A block without its heading, whose status can change.
const bodyOf = (block) => block.slice(block.indexOf("\n"));

const kGbrainKeys = new Set(["type", "title", "trust_tier", "source_kind", "ingested_at", "ingested_via"]);
const readHead = (markdown) => {
  const sent = new Map();
  for (const line of markdown.slice(4, markdown.indexOf("\n---\n")).split("\n")) {
    const [, key, value] = /^([a-z_]+): (.*)$/.exec(line) || [];
    if (key && !kGbrainKeys.has(key)) sent.set(key, value.startsWith('"') ? JSON.parse(value) : value);
  }
  return sent;
};
const kHeadStart = "---\ntype: relay-conversation\n";
const keysOf = (page) => Object.entries(page.frontmatter).filter(([key]) => !kGbrainKeys.has(key));

// Whether gbrain's page is a copy cut inside its frontmatter: a page without
// text and with only the first of its keys or, cut inside a line, that part of
// the frontmatter as its text. A page with all of its keys or none of them can
// be one that someone emptied or made.
const isCutInHead = (page, markdown) => {
  const text = page.body.replace(/[\ufffd\s]+$/, "");
  const found = keysOf(page);
  if (page.tags?.length) return false;
  if (text) return !found.length && text.startsWith(kHeadStart) && markdown.slice(0, markdown.indexOf("\n---\n") + 4).startsWith(text);
  const sent = [...readHead(markdown)];
  const values = new Map(found);
  return found.length > 0 && found.length < sent.length && sent.slice(0, found.length).every(([key, value]) => values.has(key) && value.startsWith(String(values.get(key) ?? "")));
};

// Whether a page's type, title and frontmatter are the copy's plus what gbrain
// adds itself, and nobody tagged it.
const hasHeadOf = (page, markdown) => {
  const sent = readHead(markdown);
  const found = keysOf(page);
  const [, type, title] = /^type: (.*)\ntitle: (.*)$/m.exec(markdown);
  const isSame = (value, own) => value === undefined || value === own;
  return isSame(page.type, type) && isSame(page.title, JSON.parse(title)) && !page.tags?.length && found.length === sent.size && found.every(([key, value]) => sent.get(key) === String(value));
};

// Whether gbrain's page is a copy that was cut short while it was sent, and
// nobody changed it since: it is the start of that copy and does not end in a
// whole entry.
const isCutCopy = (page, markdown) => isCutInHead(page, markdown) || (comparePage(page, markdown) === "start" && parsePage(page.body).isCut && hasHeadOf(page, markdown));

// Whether a page that someone changed since broke off in its frontmatter.
const isCutHeadChanged = (page) => page.body?.startsWith(kHeadStart) || Boolean(page.frontmatter?.trust && page.frontmatter.facts_backstop === undefined && !parsePage(page.body).blocks.length);

// Whether a page that someone changed had the messages of a time when it was
// sent. One that is missing now was removed by a person, and is not brought
// back. A page that breaks off had those before its last whole entry only.
const hadUpTo = (page) => {
  const { blocks, isBrokenOff } = parsePage(page.body);
  if (isCutHeadChanged(page)) return () => false;
  const last = isBrokenOff ? blocks.at(-1)?.at : page.frontmatter.last_message_at;
  return (at) => Boolean(last) && (at < String(last) || (!isBrokenOff && at === String(last)));
};

// Whether every entry of a stored copy is on a page that someone changed, or
// was until then.
const hadEveryBlock = (page, markdown) => {
  const had = hadUpTo(page);
  const left = new Map();
  for (const { text } of parsePage(page.body).blocks) left.set(text, (left.get(text) || 0) + 1);
  return parsePage(markdown).blocks.every(({ text, at }) => {
    const count = left.get(text) || 0;
    left.set(text, count - 1);
    return count > 0 || had(at);
  });
};

// Which of a part's planned entries its page holds. A page is made from the
// plan as it was then, sorted by time, and a plan only grows at its end; a cut
// page is the start of that. So the page's blocks say how far the plan went at
// least: the entries up to there (counted) were on the page as it was sent,
// and are on it now up to the time of its last block. A message is held only
// if the page also has a block with its time and author. A session row may
// have no block: its answer is on the page as the message it became. An entry
// further down the plan is held when no other one can own its block, or, for a
// session row, when the text is the same. What cannot be told apart is not
// held: a duplicate is better than a loss. An entry that is gone from its
// source stays listed when it may be on the page, so the page is kept.
const heldEntries = ({ entryIds, sources, blockOf, page }) => {
  const { blocks, broken } = parsePage(page);
  const lastAt = blocks.at(-1)?.at || "";
  const left = { true: blocks.filter((block) => block.session).length, false: blocks.filter((block) => !block.session).length };
  let counted = 0;
  let end = entryIds.length;
  for (const [index, id] of entryIds.entries()) {
    const kind = isSessionId(id);
    if (left[kind] > 0) counted = index + 1;
    else if (!kind) {
      end = index;
      break;
    }
    left[kind] -= 1;
  }
  const held = new Set();
  for (const kind of [false, true]) {
    const free = blocks.filter((block) => block.session === kind);
    const rows = entryIds.map((id, index) => ({ id, index, ...sources.get(id), isGone: !sources.has(id) })).filter(({ id }) => isSessionId(id) === kind);
    const gone = rows.filter((row) => row.isGone);
    const live = rows.filter((row) => !row.isGone && row.block !== "");
    const keys = new Set(live.map((row) => row.key));
    const isBroken = broken?.session === kind;
    const unplaced = Math.max(0, gone.length - (isBroken && !keys.has(broken.key) ? 1 : 0) - free.filter((block) => !keys.has(block.key)).length);
    const claim = (row, body) => {
      const at = free.findIndex((block) => block.key === row.key && (body === undefined || bodyOf(block.text) === body));
      if (at !== -1) free.splice(at, 1);
      if (at !== -1) held.add(row.id);
    };
    // spare: how many more blocks of one key it takes to be sure of them.
    const claimAll = (list, spare, mayCompare) => {
      for (const key of new Set(list.map((row) => row.key))) {
        const same = list.filter((row) => row.key === key);
        const found = free.filter((block) => block.key === key).length;
        if (found >= same.length + spare) for (const row of same) claim(row);
        else if (found) for (const row of same.filter(mayCompare)) claim(row, bodyOf(blockOf(row.id) || ""));
      }
    };
    const planned = live.filter((row) => row.index < counted);
    claimAll(planned.filter((row) => row.at < lastAt), 0, () => true);
    claimAll(planned.filter((row) => row.at === lastAt), unplaced, () => true);
    claimAll(live.filter((row) => row.index >= counted), unplaced, (row) => kind && row.index < end);
    for (const row of rows) if (row.block === "" || (kind && row.index < counted && row.at < lastAt)) held.add(row.id);
    const sent = gone.filter((row) => row.index < counted);
    for (const row of isBroken || free.length > sent.length ? gone : sent) held.add(row.id);
  }
  return entryIds.filter((id) => held.has(id));
};

module.exports = { proofOf, proofOfRow, isProven, heldEntries, hadEveryBlock, isCutInHead, hasHeadOf, isCutCopy, isCutHeadChanged, hadUpTo, keyOf };
