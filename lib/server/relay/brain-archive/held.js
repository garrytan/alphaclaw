const crypto = require("crypto");

// What the archive may count as saved: the entries a page holds, never the
// entries planned onto it (GST-7118). A row's plan and its page are written
// together with a proof that ties the two; when the proof does not fit (a row
// from before 0.10.442, or one an older version changed after a rollback),
// the page itself is counted.
const proofOf = (entryIds, pageHash) => crypto.createHash("sha256").update(JSON.stringify([entryIds, pageHash])).digest("hex");
const isProven = (row) => Boolean(row.pageProof) && row.pageProof === proofOf(row.entryIds, row.pendingHash || row.savedHash);

const kWorkingNote = " (this box, working)";
const kToolLine = /^- \S+ · @.* used tool \x60[^\x60]*\x60$/;
const isSessionId = (id) => id.startsWith("s:");
const keyOf = (line) => (line.startsWith("### ") ? line.split(" · ").slice(0, 2).join(" · ") : line);

// The page's entries, in order: a heading or a tool line at the start of a
// line outside every fence, up to the next one. A message that quotes another
// entry carries that copy inside its own fence. gbrain can hold only the start
// of a page (an exit cut its write short), so a message it breaks off in is
// left out, and isCut is true.
const parsePage = (page) => {
  const blocks = [];
  let fenceMarks = "";
  for (const line of String(page).split("\n")) {
    if (fenceMarks) {
      if (line === fenceMarks) fenceMarks = "";
    } else {
      const open = /^(\x60{3,})text$/.exec(line);
      const heading = /^### \S+ · @/.test(line);
      if (open) fenceMarks = open[1];
      else if (heading || kToolLine.test(line)) {
        blocks.push({ key: keyOf(line), session: !heading || line.endsWith(kWorkingNote), lines: [] });
      }
    }
    blocks.at(-1)?.lines.push(line);
  }
  const isCut = Boolean(fenceMarks) || Boolean(blocks.at(-1)?.key.startsWith("### ") && !blocks.at(-1).lines.slice(1).some(Boolean));
  if (isCut) blocks.pop();
  return { isCut, blocks: blocks.map(({ key, session, lines }) => ({ key, session, text: lines.join("\n").trimEnd() })) };
};
const readBlocks = (page) => parsePage(page).blocks;

// Whether a page holds every entry of another one, word for word.
const holdsEveryBlock = (page, markdown) => {
  const left = new Map();
  for (const { text } of readBlocks(page)) left.set(text, (left.get(text) || 0) + 1);
  return readBlocks(markdown).every(({ text }) => {
    const count = left.get(text) || 0;
    left.set(text, count - 1);
    return count > 0;
  });
};

// Whether gbrain's page, which holds only the start of a copy, was cut short
// while it was sent: it breaks off inside a message, and its frontmatter is the
// copy's plus what gbrain adds itself.
const kGbrainKeys = new Set(["type", "title", "trust_tier", "source_kind", "ingested_at", "ingested_via"]);
const isCutCopy = (page, markdown) => {
  const sent = new Map();
  for (const line of markdown.slice(4, markdown.indexOf("\n---\n")).split("\n")) {
    const [, key, value] = /^([a-z_]+): (.*)$/.exec(line) || [];
    if (key && !kGbrainKeys.has(key)) sent.set(key, value.startsWith('"') ? JSON.parse(value) : value);
  }
  const found = Object.entries(page.frontmatter).filter(([key]) => !kGbrainKeys.has(key));
  return parsePage(page.body).isCut && found.length === sent.size && found.every(([key, value]) => sent.has(key) && String(value) === sent.get(key));
};

// Which of a part's planned entries its page holds. A page is always made
// from the plan as it was then, and a plan only grows at its end, so the page
// holds a first stretch of entryIds. Every engine message has one block, so
// counting those blocks says exactly which messages are in it, whatever was
// masked then or would be now. A session row may have no block (its answer is
// on the page as the message it became), so the rows after the last counted
// block are looked up one by one: by time, and by text or, when the text
// differs (a setting came or went), only if no row that is gone could own that
// block. What cannot be told apart is not held: a duplicate is better than a
// loss. A row that is gone stays listed when it may be on the page.
const heldEntries = ({ entryIds, sources, blockOf, page }) => {
  const blocks = readBlocks(page);
  const session = blocks.filter((block) => block.session);
  const messages = blocks.length - session.length;
  let counted = 0;
  let end = entryIds.length;
  let seenMessages = 0;
  let seenRows = 0;
  for (const [index, id] of entryIds.entries()) {
    if (isSessionId(id)) {
      seenRows += 1;
      if (seenRows === session.length) counted = Math.max(counted, index + 1);
    } else if (seenMessages === messages) {
      end = index;
      break;
    } else {
      seenMessages += 1;
      counted = index + 1;
    }
  }
  const held = new Set(entryIds.slice(0, counted));
  const unclaimed = [...session];
  const claim = (key, text, anyText) => {
    let at = unclaimed.findIndex((block) => block.key === key && block.text === text);
    if (at === -1 && anyText) at = unclaimed.findIndex((block) => block.key === key);
    if (at !== -1) unclaimed.splice(at, 1);
    return at !== -1;
  };
  const rows = entryIds.map((id, index) => ({ id, index, source: isSessionId(id) ? sources.get(id) : null })).filter(({ source }) => source);
  const keys = new Set(rows.map(({ source }) => source.key));
  const ownerless = session.filter((block) => !keys.has(block.key)).length;
  const gone = entryIds.filter((id) => isSessionId(id) && !sources.has(id)).length;
  for (const { id, index, source } of rows) {
    if (source.block === "") held.add(id);
    else if (index < counted) claim(source.key, null, true);
    else if (index < end && claim(source.key, blockOf(id), ownerless >= gone)) held.add(id);
  }
  return entryIds.filter((id, index) => held.has(id) || (index < end && !sources.has(id)));
};

module.exports = { proofOf, isProven, heldEntries, holdsEveryBlock, isCutCopy, keyOf };
